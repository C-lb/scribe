import type http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { Config } from "./config.js";
import type { EventBroker } from "./events.js";
import type { StreamLines, StreamUpdate } from "./stream-lines.js";
import { isSameOrigin } from "./same-origin.js";

/**
 * The browser <-> relay protocol, on ws://<host>/api/sessions/:id/stream.
 *
 *   browser -> relay  text   {"startSample": n}   first message, exactly once;
 *                                                  n = samples (16 kHz) already
 *                                                  recorded before this frame
 *   browser -> relay  binary float32 LE mono 16 kHz PCM, any frame size
 *   browser -> relay  text   {"type": "finish"}   recording over: flush the tail
 *   relay -> browser  close  1000 finished (after the sidecar's final reply)
 *                            1001 server shutting down
 *                            1008 protocol error (binary before start, bad start)
 *                            1011 sidecar lost, or its final reply never came
 *                            4000 superseded by a newer stream for this session
 *
 * A browser close of any kind is treated as a finish: the sidecar has the
 * audio, so asking it for the tail costs nothing and keeps the last words.
 * Upgrades are refused with HTTP 403 (foreign origin) or 404 (no such
 * session, session not recording or not streaming, streaming off).
 */
export const CLOSE = {
  finished: 1000,
  goingAway: 1001,
  protocol: 1008,
  sidecarLost: 1011,
  superseded: 4000,
} as const;

const PATH = /^\/api\/sessions\/([^/]+)\/stream$/;
/** Audio held while the sidecar socket is still connecting: 10 s at 16 kHz float32. */
const MAX_BUFFER_BYTES = 16_000 * 4 * 10;
const LIVE_INTERVAL_MS = 250;
const FINISH_TIMEOUT_MS = 3000;
/** The sidecar's "a stream is already live" close code. */
const SIDECAR_BUSY = 4409;
const BUSY_RETRIES = 3;
const BUSY_RETRY_MS = 250;
/** How long a new stream waits for the one it superseded to let go of the sidecar. */
const RELEASE_WAIT_MS = 2000;

/** What the relay needs from a Session. Session satisfies it structurally. */
export interface RelaySession {
  readonly stream: StreamLines | undefined;
  readonly events: EventBroker;
  readonly vocabulary: string[];
  readonly isRecording: boolean;
}

export interface StreamRelayOptions {
  sessions: Map<string, RelaySession>;
  config: Pick<Config, "localSttWsUrl">;
  streaming: () => boolean;
  connectSidecar?: (url: string) => WebSocket;
  /** Test seam: how long a finish waits for the sidecar's final reply. */
  finishTimeoutMs?: number;
}

export interface StreamRelay {
  /** Finish this session's stream, if it has one: resolves once the final
   *  words are applied, or after the timeout. The stop route awaits it. */
  finish(sessionId: string): Promise<void>;
  /** Close every stream and stop handling upgrades. */
  close(): Promise<void>;
}

export function attachStreamRelay(server: http.Server, opts: StreamRelayOptions): StreamRelay {
  const wss = new WebSocketServer({ noServer: true });
  const connect = opts.connectSidecar ?? ((url: string) => new WebSocket(url));
  const finishTimeoutMs = opts.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
  const current = new Map<string, Connection>();
  const generations = new Map<string, number>();
  const live = new Map<string, { last: number; timer: ReturnType<typeof setTimeout> | null }>();

  /** At most one live event per LIVE_INTERVAL_MS per session, plus a trailing
   *  one so the newest text is never left unpublished. */
  const publishLive = (id: string, session: RelaySession) => {
    const state = live.get(id) ?? { last: -Infinity, timer: null };
    live.set(id, state);
    if (state.timer) return;
    const fire = () => {
      state.timer = null;
      state.last = Date.now();
      if (!session.stream) return;
      const { committed, tentative } = session.stream.live;
      session.events.publish({ type: "live", committed, tentative });
    };
    const wait = state.last + LIVE_INTERVAL_MS - Date.now();
    if (wait <= 0) fire();
    else state.timer = setTimeout(fire, wait);
  };

  class Connection {
    readonly gen: number;
    private sidecar: WebSocket | null = null;
    private buffered: Buffer[] = [];
    private bufferedBytes = 0;
    /** Frames sent since the sidecar socket opened and before its first
     *  reply. A 4409 comes right after the handshake, so these went into a
     *  socket that was already refusing; the retry sends them again. */
    private unacked: Buffer[] = [];
    private unackedBytes = 0;
    private acked = false;
    private finishing: Promise<void> | null = null;
    private finishTimer: ReturnType<typeof setTimeout> | null = null;
    private done = false;
    private busyRetries = 0;
    private resolveEnded!: () => void;
    /** Settles when this connection is over, sidecar included. */
    readonly ended = new Promise<void>((r) => (this.resolveEnded = r));
    private sidecarClosed: Promise<void> = Promise.resolve();

    constructor(
      readonly id: string,
      private readonly session: RelaySession & { stream: StreamLines },
      private readonly browser: WebSocket,
      private readonly startSample: number,
    ) {
      this.gen = (generations.get(id) ?? 0) + 1;
      generations.set(id, this.gen);
    }

    private get isCurrent(): boolean {
      return !this.done && current.get(this.id) === this && generations.get(this.id) === this.gen;
    }

    open(after: Promise<void>): void {
      const waited = Promise.race([after, new Promise((r) => setTimeout(r, RELEASE_WAIT_MS))]);
      void waited.then(() => {
        if (!this.done) this.connectSidecar();
      });
    }

    private connectSidecar(): void {
      const sidecar = connect(opts.config.localSttWsUrl);
      this.sidecar = sidecar;
      this.acked = false;
      this.unacked = [];
      this.unackedBytes = 0;
      this.sidecarClosed = new Promise((r) => sidecar.once("close", () => r()));
      sidecar.on("open", () => {
        if (this.done || sidecar !== this.sidecar) return sidecar.close(CLOSE.finished);
        sidecar.send(
          JSON.stringify({ sessionId: this.id, startSample: this.startSample, vocabulary: this.session.vocabulary }),
        );
        for (const frame of this.buffered) this.send(sidecar, frame);
        this.buffered = [];
        this.bufferedBytes = 0;
        if (this.finishing) sidecar.send(JSON.stringify({ type: "finish" }));
      });
      // Listeners stay attached after a supersede on purpose: whatever the old
      // socket still delivers is dropped by the generation check, not by luck.
      sidecar.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary || !this.isCurrent) return;
        if (sidecar === this.sidecar) {
          this.acked = true;
          this.unacked = [];
          this.unackedBytes = 0;
        }
        let message: StreamUpdate & { final?: boolean };
        try {
          message = JSON.parse(String(data));
        } catch {
          console.error(`[scribe] stream ${this.id}: unparseable sidecar message`);
          return;
        }
        if (!Array.isArray(message.committedWords) || !Number.isFinite(message.committedThroughMs)) return;
        this.session.stream.apply({
          committedWords: message.committedWords,
          committedThroughMs: message.committedThroughMs,
          tentative: typeof message.tentative === "string" ? message.tentative : "",
        });
        publishLive(this.id, this.session);
        if (message.final) this.complete();
      });
      sidecar.on("error", (error) => {
        // A close always follows; that is where the stream is torn down.
        console.error(`[scribe] stream ${this.id}: sidecar socket error: ${error.message}`);
      });
      sidecar.on("close", (code) => {
        if (this.done || sidecar !== this.sidecar) return;
        if (code === SIDECAR_BUSY && this.busyRetries < BUSY_RETRIES && !this.acked) {
          // The stream this one superseded has not let go of the sidecar yet.
          // Everything sent since the handshake went nowhere: it goes first
          // in the retry's buffer, or the sidecar's sample clock would skip it.
          const frames = [...this.unacked, ...this.buffered];
          const bytes = this.unackedBytes + this.bufferedBytes;
          if (bytes > MAX_BUFFER_BYTES) {
            console.error(`[scribe] stream ${this.id}: too much audio held across a busy retry`);
            this.lost();
            return;
          }
          this.buffered = frames;
          this.bufferedBytes = bytes;
          this.unacked = [];
          this.unackedBytes = 0;
          this.busyRetries += 1;
          setTimeout(() => !this.done && this.connectSidecar(), BUSY_RETRY_MS);
          return;
        }
        console.error(`[scribe] stream ${this.id}: sidecar closed (${code}) before its final reply`);
        this.lost();
      });
    }

    private send(sidecar: WebSocket, frame: Buffer): void {
      sidecar.send(frame);
      if (!this.acked && this.unackedBytes <= MAX_BUFFER_BYTES) {
        this.unacked.push(frame);
        this.unackedBytes += frame.length;
      }
    }

    /** A binary frame from the browser. Never dropped: the sidecar times
     *  words by samples received, so one missing frame would shift every
     *  later word. Audio that cannot be held ends the stream instead, and
     *  the browser reconnects with a true startSample. */
    audio(frame: Buffer): void {
      if (this.done || this.finishing) return;
      const sidecar = this.sidecar;
      if (sidecar?.readyState === WebSocket.OPEN) {
        if (sidecar.bufferedAmount >= MAX_BUFFER_BYTES) {
          console.error(`[scribe] stream ${this.id}: sidecar not keeping up; ending the stream`);
          return this.lost();
        }
        return this.send(sidecar, frame);
      }
      if (this.bufferedBytes + frame.length > MAX_BUFFER_BYTES) {
        console.error(`[scribe] stream ${this.id}: sidecar not open after 10 s of audio; ending the stream`);
        return this.lost();
      }
      this.buffered.push(frame);
      this.bufferedBytes += frame.length;
    }

    /** Ask the sidecar for its tail. Resolves on the final reply or the timeout. */
    finish(): Promise<void> {
      if (this.done) return Promise.resolve();
      if (this.finishing) return this.finishing;
      this.finishing = this.ended;
      if (!this.sidecar) {
        // Still waiting on a superseded stream: nothing was sent anywhere.
        this.end(CLOSE.finished, "finished");
        return this.finishing;
      }
      if (this.sidecar.readyState === WebSocket.OPEN) this.sidecar.send(JSON.stringify({ type: "finish" }));
      // CONNECTING: the open handler sends it after the buffered audio.
      this.finishTimer = setTimeout(() => {
        console.error(`[scribe] stream ${this.id}: no final reply in ${finishTimeoutMs} ms`);
        this.lost();
      }, finishTimeoutMs);
      return this.finishing;
    }

    /** Replaced by a newer stream for the same session. */
    supersede(): Promise<void> {
      this.end(CLOSE.superseded, "superseded by a newer stream");
      return this.sidecarClosed;
    }

    shutdown(): void {
      this.end(CLOSE.goingAway, "server shutting down");
    }

    /** The final reply landed: every word the sidecar heard is in StreamLines
     *  and the horizon is truthful, so it stays. A reset here would send a
     *  chunk still queued behind a slow summary to the fallback. */
    private complete(): void {
      this.end(CLOSE.finished, "finished");
    }

    /** The stream died without its final reply. */
    private lost(): void {
      if (this.isCurrent) this.session.stream.reset();
      this.end(CLOSE.sidecarLost, "sidecar stream lost");
    }

    private end(code: number, reason: string): void {
      if (this.done) return;
      this.done = true;
      if (this.finishTimer) clearTimeout(this.finishTimer);
      if (current.get(this.id) === this) current.delete(this.id);
      this.buffered = [];
      if (this.browser.readyState === WebSocket.OPEN || this.browser.readyState === WebSocket.CONNECTING) {
        this.browser.close(code, reason);
      }
      const sidecar = this.sidecar;
      if (sidecar && sidecar.readyState !== WebSocket.CLOSED) {
        if (sidecar.readyState === WebSocket.CONNECTING) sidecar.terminate();
        else sidecar.close(CLOSE.finished);
      }
      this.resolveEnded();
    }
  }

  const refuse = (socket: Duplex, status: number, text: string) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node takes its own error listener off the socket before emitting
    // "upgrade". Without one, a client resetting mid-refusal (a closed tab, a
    // reconnect loop against a stopped session) is an uncaught ECONNRESET.
    socket.on("error", (error) => {
      console.error(`[scribe] stream upgrade socket error: ${error.message}`);
    });
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const match = PATH.exec(pathname);
    if (!match) return refuse(socket, 404, "Not Found");
    // WebSocket upgrades never pass through Express, so sameOriginOnly() does
    // not see them: the same rule is applied here by hand.
    if (!isSameOrigin(req.headers)) return refuse(socket, 403, "Forbidden");
    let id: string;
    try {
      id = decodeURIComponent(match[1]);
    } catch {
      return refuse(socket, 404, "Not Found");
    }
    const session = opts.sessions.get(id);
    if (!opts.streaming() || !session?.stream || !session.isRecording) {
      return refuse(socket, 404, "Not Found");
    }
    wss.handleUpgrade(req, socket, head, (browser) => accept(id, session as RelaySession & { stream: StreamLines }, browser));
  };

  const accept = (id: string, session: RelaySession & { stream: StreamLines }, browser: WebSocket) => {
    let conn: Connection | null = null;
    browser.on("message", (data: RawData, isBinary: boolean) => {
      const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      if (conn) {
        if (isBinary) return conn.audio(buffer);
        let message: unknown;
        try {
          message = JSON.parse(buffer.toString("utf8"));
        } catch {
          return;
        }
        if ((message as { type?: unknown })?.type === "finish") void conn.finish();
        return;
      }
      if (isBinary) return browser.close(CLOSE.protocol, "send the start message first");
      let startSample: unknown;
      try {
        startSample = JSON.parse(buffer.toString("utf8"))?.startSample;
      } catch {
        // falls through to the check below
      }
      if (typeof startSample !== "number" || !Number.isInteger(startSample) || startSample < 0) {
        return browser.close(CLOSE.protocol, "start message needs a non-negative integer startSample");
      }
      const previous = current.get(id);
      conn = new Connection(id, session, browser, startSample);
      let released: Promise<void> = Promise.resolve();
      if (previous) {
        released = previous.supersede();
        // The old stream's uncommitted tail is gone and the new one may start
        // lower: pending takes go to the fallback rather than wait it out.
        session.stream.reset();
      }
      // Coverage starts where this stream starts. Anything between the last
      // stream's horizon and here was never heard: a chunk spanning it goes
      // to the fallback instead of coming back short.
      session.stream.begin(startSample / 16);
      current.set(id, conn);
      conn.open(released);
    });
    browser.on("close", () => {
      // A clean finish, a closed tab and a dropped network all end here; in
      // every case the sidecar already has the audio, so ask for its tail.
      if (conn) void conn.finish();
    });
    browser.on("error", (error) => {
      console.error(`[scribe] stream ${id}: browser socket error: ${error.message}`);
    });
  };

  server.on("upgrade", onUpgrade);

  return {
    finish(sessionId) {
      return current.get(sessionId)?.finish() ?? Promise.resolve();
    },
    async close() {
      server.off("upgrade", onUpgrade);
      const conns = [...current.values()];
      for (const conn of conns) conn.shutdown();
      for (const state of live.values()) if (state.timer) clearTimeout(state.timer);
      live.clear();
      await Promise.all(conns.map((c) => c.ended));
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}
