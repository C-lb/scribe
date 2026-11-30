import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { attachStreamRelay, type RelaySession, type StreamRelay } from "../src/server/stream-relay.js";
import { StreamLines } from "../src/server/stream-lines.js";
import { EventBroker, type ScribeEvent } from "../src/server/events.js";

interface SidecarConn {
  socket: WebSocket;
  /** The handshake's Origin header, if the relay sent one. */
  origin: string | undefined;
  config: Promise<Record<string, unknown>>;
  frames: Buffer[];
  texts: Record<string, unknown>[];
}

async function fakeSidecar(opts: { busyFirst?: boolean } = {}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const conns: SidecarConn[] = [];
  const waiters: Array<() => void> = [];
  wss.on("connection", (socket, req) => {
    let gotConfig!: (c: Record<string, unknown>) => void;
    const conn: SidecarConn = {
      socket,
      origin: req.headers.origin,
      config: new Promise((r) => (gotConfig = r)),
      frames: [],
      texts: [],
    };
    let first = true;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) conn.frames.push(Buffer.from(data as Buffer));
      else {
        const msg = JSON.parse(String(data));
        if (first) gotConfig(msg);
        else conn.texts.push(msg);
        first = false;
      }
    });
    conns.push(conn);
    // The real sidecar refuses a second stream straight after the handshake.
    if (opts.busyFirst && conns.length === 1) socket.close(4409, "a stream is already live");
    waiters.splice(0).forEach((w) => w());
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/stream`,
    conns,
    async nth(n: number): Promise<SidecarConn> {
      while (conns.length <= n) await new Promise<void>((r) => waiters.push(r));
      return conns[n];
    },
    close: () => new Promise<void>((r) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => r());
    }),
  };
}

function fakeSession(): RelaySession & { stream: StreamLines; published: ScribeEvent[] } {
  const events = new EventBroker();
  const published: ScribeEvent[] = [];
  events.subscribe((e) => published.push(e));
  return { stream: new StreamLines(), events, vocabulary: ["RAF", "Olkaria"], isRecording: true, published };
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(
  opts: {
    streaming?: () => boolean;
    created?: WebSocket[];
    finishTimeoutMs?: number;
    busyFirst?: boolean;
    connectSidecar?: (url: string) => WebSocket;
    beforeRelay?: (server: http.Server) => void;
    afterRelay?: (server: http.Server) => void;
  } = {},
) {
  const sidecar = await fakeSidecar({ busyFirst: opts.busyFirst });
  const sessions = new Map<string, RelaySession>();
  const session = fakeSession();
  sessions.set("s1", session);
  const server = http.createServer();
  opts.beforeRelay?.(server);
  const relay: StreamRelay = attachStreamRelay(server, {
    sessions,
    config: { localSttWsUrl: sidecar.url },
    streaming: opts.streaming ?? (() => true),
    finishTimeoutMs: opts.finishTimeoutMs,
    connectSidecar: opts.connectSidecar ?? (opts.created
      ? (url) => {
          const ws = new WebSocket(url);
          opts.created!.push(ws);
          return ws;
        }
      : undefined),
  });
  opts.afterRelay?.(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  cleanups.push(() => sidecar.close());
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  cleanups.push(() => relay.close());
  const browser = (id = "s1", headers: Record<string, string> = { Origin: origin }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${id}/stream`, { headers });
    ws.on("error", () => {}); // a refused upgrade errors on cleanup's terminate()
    cleanups.push(() => ws.terminate());
    return ws;
  };
  return { sidecar, session, sessions, relay, browser, origin };
}

const opened = (ws: WebSocket) =>
  new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
const refused = (ws: WebSocket) =>
  new Promise<number>((resolve) => {
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("open", () => resolve(101));
  });
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.once("close", (code) => r(code)));

const update = (words: Array<[string, number, number]>, through: number, tentative = "") => ({
  committedWords: words.map(([text, startMs, endMs]) => ({ text, startMs, endMs })),
  committedThroughMs: through,
  tentative,
});

describe("stream relay", () => {
  it("relay forwards frames and applies updates to the session's StreamLines", async () => {
    const { sidecar, session, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 16000 }));
    const conn = await sidecar.nth(0);
    expect(await conn.config).toEqual({ sessionId: "s1", startSample: 16000, vocabulary: ["RAF", "Olkaria"] });

    const pcm = Buffer.from(new Float32Array([0.1, -0.2, 0.3]).buffer);
    ws.send(pcm);
    await waitFor(() => conn.frames.length === 1);
    expect(conn.frames[0].equals(pcm)).toBe(true);

    conn.socket.send(JSON.stringify(update([["hello", 1000, 1300], ["world", 1300, 1600]], 1600, "and the")));
    await waitFor(() => session.stream.live.committed === "hello world");
    expect(session.stream.live.tentative).toBe("and the");
    await waitFor(() => session.published.some((e) => e.type === "live"));
    expect(session.published.filter((e) => e.type === "live").at(-1)).toEqual({
      type: "live",
      committed: "hello world",
      tentative: "and the",
    });
  });

  it("throttles live events to one per 250 ms and sends a trailing one", async () => {
    const { sidecar, session, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    for (let i = 0; i < 10; i++) {
      conn.socket.send(JSON.stringify(update([[`w${i}`, i * 100, i * 100 + 50]], i * 100 + 50)));
    }
    await waitFor(() => session.stream.live.committed.endsWith("w9"));
    await new Promise((r) => setTimeout(r, 400));
    const lives = session.published.filter((e) => e.type === "live");
    expect(lives.length).toBeGreaterThanOrEqual(1);
    expect(lives.length).toBeLessThanOrEqual(3);
    expect(lives.at(-1)).toMatchObject({ committed: "w0 w1 w2 w3 w4 w5 w6 w7 w8 w9" });
  });

  it("connects to the sidecar with no Origin header (the sidecar refuses one)", async () => {
    const { sidecar, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    expect(conn.origin).toBeUndefined();
  });

  it("relay refuses upgrades when streaming() is false", async () => {
    const { browser } = await setup({ streaming: () => false });
    expect(await refused(browser())).toBe(404);
  });

  it("refuses an unknown session and a session with no stream", async () => {
    const { browser, sessions } = await setup();
    expect(await refused(browser("nope"))).toBe(404);
    sessions.set("plain", { ...fakeSession(), stream: undefined } as RelaySession);
    expect(await refused(browser("plain"))).toBe(404);
  });

  it("refuses a foreign origin", async () => {
    const { browser, origin } = await setup();
    expect(await refused(browser("s1", { Origin: "http://evil.example" }))).toBe(403);
    expect(await refused(browser("s1", { Origin: origin, "Sec-Fetch-Site": "cross-site" }))).toBe(403);
  });

  it("closes 1008 when a binary frame comes before the start message", async () => {
    const { browser } = await setup();
    const ws = browser();
    await opened(ws);
    const code = closed(ws);
    ws.send(Buffer.alloc(8));
    expect(await code).toBe(1008);
  });

  it("relay resets StreamLines when the sidecar closes", async () => {
    const { sidecar, session, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    conn.socket.send(JSON.stringify(update([["one", 0, 500]], 500)));
    await waitFor(() => session.stream.live.committed === "one");
    // Pending until the horizon passes 10 s; a reset gives it null.
    const pending = session.stream.take(0, 10_000, 5000);
    const browserClosed = closed(ws);
    conn.socket.close(1011, "boom");
    expect(await pending).toBeNull();
    expect(await browserClosed).toBe(1011);
  });

  it("finish lands the final words before closing and leaves the horizon standing", async () => {
    const { sidecar, session, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    const take = session.stream.take(0, 2000, 5000);
    const browserClosed = closed(ws);
    ws.send(JSON.stringify({ type: "finish" }));
    await waitFor(() => conn.texts.some((t) => t.type === "finish"));
    conn.socket.send(JSON.stringify({ ...update([["tail", 1500, 1900]], 2000), final: true }));
    conn.socket.close(1000, "finished");
    expect(await take).toBe("tail");
    expect(await browserClosed).toBe(1000);
    // The horizon survives the close: a take reaching it resolves at once
    // ("" for this empty span) instead of timing out into null.
    expect(await session.stream.take(2000, 2000, 50)).toBe("");
  });

  it("relay.finish() finishes the session's stream (the stop route uses it)", async () => {
    const { sidecar, session, browser, relay } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    const done = relay.finish("s1");
    await waitFor(() => conn.texts.some((t) => t.type === "finish"));
    conn.socket.send(JSON.stringify({ ...update([["end", 100, 400]], 800), final: true }));
    await done;
    expect(session.stream.live.committed).toBe("end");
    await relay.finish("unknown"); // no stream: resolves at once
  });

  it("gives up on a finish that never gets its final reply, and resets", async () => {
    const { sidecar, session, browser, relay } = await setup({ finishTimeoutMs: 100 });
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    const pending = session.stream.take(0, 10_000, 5000);
    await relay.finish("s1");
    expect(await pending).toBeNull();
  });

  it("buffers frames sent before the sidecar is open, then forwards them in order", async () => {
    const { sidecar, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const a = Buffer.from(new Float32Array([1]).buffer);
    const b = Buffer.from(new Float32Array([2]).buffer);
    ws.send(a);
    ws.send(b);
    const conn = await sidecar.nth(0);
    await waitFor(() => conn.frames.length === 2);
    expect(conn.frames[0].equals(a) && conn.frames[1].equals(b)).toBe(true);
  });

  it("reconnect carries the new startSample through to the sidecar", async () => {
    const { sidecar, browser } = await setup();
    const first = browser();
    await opened(first);
    first.send(JSON.stringify({ startSample: 0 }));
    await (await sidecar.nth(0)).config;
    const firstClosed = closed(first);

    const second = browser();
    await opened(second);
    second.send(JSON.stringify({ startSample: 480_000 }));
    expect(await firstClosed).toBe(4000);
    const conn = await sidecar.nth(1);
    expect((await conn.config).startSample).toBe(480_000);
  });

  it("a stream opened mid-chunk (restored session) sends that chunk to the fallback", async () => {
    const { sidecar, session, browser } = await setup();
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 28_800 * 16 }));
    const conn = await sidecar.nth(0);
    await conn.config;
    conn.socket.send(JSON.stringify(update([["Yeah,", 30_100, 30_400]], 31_000)));
    await waitFor(() => session.stream.live.committed === "Yeah,");
    expect(await session.stream.take(15_000, 30_000, 5000)).toBeNull();
    expect(await session.stream.take(30_000, 31_000, 5000)).toBe("Yeah,");
  });

  it("a reconnect inside the finish window sends the tail chunk to the fallback", async () => {
    const { sidecar, session, browser } = await setup();
    const first = browser();
    await opened(first);
    first.send(JSON.stringify({ startSample: 0 }));
    const conn0 = await sidecar.nth(0);
    await conn0.config;
    conn0.socket.send(JSON.stringify(update([["early", 1000, 1300]], 18_000)));
    await waitFor(() => session.stream.live.committed === "early");
    const tail = session.stream.take(0, 20_000, 5000);
    first.send(JSON.stringify({ type: "finish" }));
    await waitFor(() => conn0.texts.some((t) => t.type === "finish"));
    // No final reply yet: the browser comes back at 20.5 s.
    const second = browser();
    await opened(second);
    second.send(JSON.stringify({ startSample: 20_500 * 16 }));
    const conn1 = await sidecar.nth(1);
    await conn1.config;
    conn1.socket.send(JSON.stringify(update([["later", 21_000, 21_300]], 41_000)));
    expect(await tail).toBeNull();
    expect(await session.stream.take(0, 20_000, 5000)).toBeNull();
  });

  it("updates from a closed stream are ignored after a reconnect", async () => {
    const created: WebSocket[] = [];
    const { sidecar, session, browser } = await setup({ created });
    const first = browser();
    await opened(first);
    first.send(JSON.stringify({ startSample: 0 }));
    await (await sidecar.nth(0)).config;

    const second = browser();
    await opened(second);
    second.send(JSON.stringify({ startSample: 32_000 }));
    const conn = await sidecar.nth(1);
    await conn.config;

    // A message the old sidecar socket had in flight when it was superseded.
    created[0].emit("message", Buffer.from(JSON.stringify(update([["stale", 100, 200]], 200))), false);
    conn.socket.send(JSON.stringify(update([["fresh", 2000, 2300]], 2300)));
    await waitFor(() => session.stream.live.committed.includes("fresh"));
    expect(session.stream.live.committed).toBe("fresh");
  });

  it("ends the stream rather than drop audio when the sidecar never opens", async () => {
    // A TCP listener that never answers the handshake: the sidecar socket
    // stays CONNECTING and the relay's pre-open buffer fills.
    const held: net.Socket[] = [];
    const silent = net.createServer((socket) => held.push(socket));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => {
      held.forEach((socket) => socket.destroy());
      return new Promise<void>((r) => silent.close(() => r()));
    });
    const url = `ws://127.0.0.1:${(silent.address() as AddressInfo).port}/stream`;
    const { session, browser } = await setup({ connectSidecar: () => new WebSocket(url) });
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    const pending = session.stream.take(0, 10_000, 5000);
    const code = closed(ws);
    const half = Buffer.alloc(16_000 * 4 * 0.5); // the browser's 0.5 s frame
    for (let i = 0; i < 21; i++) ws.send(half); // 10.5 s
    expect(await code).toBe(1011);
    expect(await pending).toBeNull();
  });

  it("ends the stream rather than drop audio when the open sidecar falls behind", async () => {
    const created: WebSocket[] = [];
    const { sidecar, session, browser } = await setup({ created });
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 0 }));
    await (await sidecar.nth(0)).config;
    Object.defineProperty(created[0], "bufferedAmount", { get: () => 10_000_000 });
    const pending = session.stream.take(0, 10_000, 5000);
    const code = closed(ws);
    ws.send(Buffer.alloc(32_000));
    expect(await code).toBe(1011);
    expect(await pending).toBeNull();
  });

  it("a busy retry resends every frame the refused socket swallowed", async () => {
    const { sidecar, browser } = await setup({ busyFirst: true });
    const ws = browser();
    await opened(ws);
    ws.send(JSON.stringify({ startSample: 16_000 }));
    const frames = [1, 2, 3].map((v) => Buffer.from(new Float32Array([v, v, v]).buffer));
    for (const f of frames) ws.send(f);
    const retry = await sidecar.nth(1);
    expect((await retry.config).startSample).toBe(16_000);
    await waitFor(() => retry.frames.length === 3);
    expect(retry.frames.map((f) => [...new Float32Array(f.buffer, f.byteOffset, 3)][0])).toEqual([1, 2, 3]);
  });

  it("404s a malformed percent escape instead of throwing", async () => {
    const { browser } = await setup();
    expect(await refused(browser("%E0%A4%A"))).toBe(404);
  });

  it("keeps an error listener on a socket it refuses", async () => {
    const listenerCounts: number[] = [];
    const { browser } = await setup({
      afterRelay: (server) =>
        server.on("upgrade", (_req, socket) => listenerCounts.push(socket.listenerCount("error"))),
    });
    expect(await refused(browser("nope"))).toBe(404);
    expect(listenerCounts[0]).toBeGreaterThan(0);
  });
});
