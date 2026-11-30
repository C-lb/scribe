import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "./config.js";
import { Session, restoreLiveSessions, type SessionDeps } from "./session.js";
import { createEngine, engineLabel, EngineLocked, EngineUnavailable, type EngineManager } from "./engine.js";
import { createSummariser } from "./claude.js";
import { createLibraryRouter } from "./library-routes.js";
import { createAudioRouter } from "./audio-routes.js";
import { sameOriginOnly } from "./same-origin.js";
import { snapshotLibrary, defaultTitle, readLibrary, writeLibrary, setEntry } from "./library.js";
import { exportSessionQuietly } from "./obsidian.js";
import { attachStreamRelay, type StreamRelay } from "./stream-relay.js";
import { loadLevel, readPressure as readSystemPressure, type Pressure } from "./load.js";

// __dirname does not exist in ES modules.
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..", "web");
// src/shared holds the few modules the browser and the server both import.
// The server reaches them through the filesystem, but a web module asking for
// "../shared/filename.js" resolves to /shared/... in the browser, which is
// outside webRoot and would 404 -- taking the whole ES module graph, and so
// every listener on the page, down with it. Mounted, not copied, so the two
// sides can never drift.
const sharedRoot = path.resolve(here, "..", "shared");

export interface AppOptions {
  /** The engine picker. Without one, /api/engine is not served. */
  engine?: EngineManager;
  /** The live session map, passed in when something outside the routes (the
   *  engine's lock) needs to see the same sessions. Restored sessions are
   *  added to it. */
  sessions?: Map<string, Session>;
  /** Flushes the session's Parakeet stream (the relay's finish()), awaited
   *  before Session.stop() so the stream's last words reach StreamLines
   *  while the final chunk's take() is still waiting for them. */
  finishStream?: (sessionId: string) => Promise<void>;
  /** macOS memory pressure for the load readout; injectable for tests. */
  readPressure?: () => Promise<Pressure | null>;
}

export function createApp(
  config: Config,
  deps: SessionDeps,
  restoredSessions: Session[] = [],
  options: AppOptions = {},
): express.Express {
  const app = express();
  // Ahead of every route, including the two routers mounted below, so a state
  // changing request from another site is refused before it reaches anything
  // that can act on it.
  app.use(sameOriginOnly());
  // Seeded with whatever restoreLiveSessions() found at boot, before the
  // first request is ever served, so a chunk the browser sends right after a
  // restart finds its session here instead of a 404.
  const sessions = options.sessions ?? new Map<string, Session>();
  for (const s of restoredSessions) sessions.set(s.id, s);

  app.post("/api/sessions", express.json(), async (req, res) => {
    // Held from here until the session is in the Map (and so counts as
    // live): Session.create reads the engine, and a switch landing in
    // between would leave it recording on an engine it did not record.
    const release = options.engine ? options.engine.reserve() : () => {};
    if (!release) {
      return res.status(409).json({ error: "the engine is switching; try again in a moment" });
    }
    try {
      // categoryId is optional: recording with no course picked stays exactly
      // as it was before this task, an unfiled session with an empty term list.
      const rawCategoryId = req.body?.categoryId;
      let categoryId: string | undefined;
      let terms: string[] = [];
      if (rawCategoryId !== undefined && rawCategoryId !== null) {
        categoryId = String(rawCategoryId);
        const file = await readLibrary(config.sessionsDir);
        const category = file.categories.find((c) => c.id === categoryId);
        // An unknown categoryId is the caller's mistake (a stale drawer, a
        // deleted category raced against a start-recording click), not a
        // reason to silently record without the terms the user thinks are
        // bound in.
        if (!category) return res.status(400).json({ error: "unknown category" });
        terms = category.terms ?? [];
      }

      // Scribe records one lecture at a time, the rule restoreLiveSessions()
      // applies at boot. Any session still live here lost its browser (a
      // reload, a crash) and will never get its stop; left live it would
      // lock the engine picker for good and be restored on every boot.
      for (const other of sessions.values()) {
        if (!other.isRecording) continue;
        await other.abandon();
        console.log(`[scribe] closed ${other.id}, left recording with no browser; a new recording started`);
      }

      const session = await Session.create(config, deps, terms, categoryId ?? null);
      sessions.set(session.id, session);

      if (categoryId) {
        // Filed straight away so the drawer shows it under its course from
        // the first render, rather than in Uncategorised until the user
        // happens to move it. Best-effort: a library write failure here must
        // not fail session creation, since the recording itself already
        // exists and losing the filing is recoverable by hand later.
        try {
          const file = await readLibrary(config.sessionsDir);
          const next = setEntry(file, session.id, { categoryId });
          // Every key already in next.entries is passed as "known", so this
          // write only adds the new entry and never prunes an existing one --
          // pruning belongs to the routes in library-routes.ts, which have
          // the full folder listing this handler does not.
          await writeLibrary(config.sessionsDir, next, Object.keys(next.entries));
        } catch (error) {
          console.error(`[scribe] failed to file session ${session.id} into its category:`, error);
        }
      }

      // The title goes back with the id so the browser never has to invent a
      // name for the recording it just started: the export filename mid-record
      // then matches the one the drawer gives the same session afterwards.
      // hasAudio reflects config.keepAudio rather than a disk check: no chunk
      // has been written yet, but whether one ever will is already decided.
      // streaming tells the page whether to open the audio WebSocket at all.
      // It needs both halves the relay checks on upgrade: this session was
      // built with a stream, and the engine streams right now.
      const streaming =
        session.stream !== undefined && (options.engine ? options.engine.streaming() : true);
      res.json({
        id: session.id,
        title: defaultTitle(session.id),
        hasAudio: config.keepAudio,
        streaming,
      });
    } catch (error) {
      console.error("[scribe] failed to create session:", error);
      res.status(500).json({ error: "internal error" });
    } finally {
      release();
    }
  });

  app.post(
    "/api/sessions/:id/chunk",
    express.raw({ type: "audio/wav", limit: "25mb" }),
    (req, res) => {
      const session = sessions.get(req.params.id);
      if (!session) return res.status(404).json({ error: "unknown session" });

      const index = Number(req.get("X-Chunk-Index"));
      const startMs = Number(req.get("X-Chunk-Start-Ms"));
      const endMs = Number(req.get("X-Chunk-End-Ms"));
      if (![index, startMs, endMs].every(Number.isFinite)) {
        return res.status(400).json({ error: "missing or invalid chunk headers" });
      }

      // Answer before transcribing. The browser's upload queue must never wait
      // on Groq — results come back over SSE.
      res.status(202).json({});
      void session.ingestChunk({ index, startMs, endMs, audio: req.body as Buffer });
    },
  );

  app.post("/api/sessions/:id/flag", express.json(), (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: "unknown session" });

    // Same shape of guard as the chunk headers above: a flag with no usable
    // timestamp is the caller's mistake, not something to record as zero.
    const atMs = req.body?.atMs;
    if (!(Number.isFinite(atMs) && atMs >= 0)) {
      return res.status(400).json({ error: "missing or invalid atMs" });
    }

    const flag = session.flag(atMs);
    res.json({ flag });
  });

  app.get("/api/sessions/:id/events", (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: "unknown session" });

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    // writeHead() only queues the headers; Node doesn't put them on the wire
    // until the first body write. Without this, a subscriber with no history
    // and no immediate event sees its request hang until the next heartbeat.
    res.flushHeaders();

    const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    session.events.replay(send);
    const unsubscribe = session.events.subscribe(send);

    // Proxies and browsers drop an idle stream; a comment line keeps it warm.
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.post("/api/sessions/:id/stop", async (req, res) => {
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: "unknown session" });
    try {
      // Bounded by the relay's own timeout, and it never rejects; a session
      // with no stream resolves at once.
      await options.finishStream?.(session.id);
      const markdown = await session.stop();
      // After stop(), so summary.md, transcript.md and meta.json are all on
      // disk and the note is complete. Quietly: a vault on an unmounted disk
      // must not turn a finished lecture into a 500.
      await exportSessionQuietly({
        sessionsDir: config.sessionsDir,
        obsidianDir: config.obsidianDir,
        id: session.id,
      });
      res.json({ markdown });
    } catch (error) {
      console.error(`[scribe] failed to stop session ${req.params.id}:`, error);
      res.status(500).json({ error: "internal error" });
    }
  });

  // Only one recording runs at a time in practice; take the most recent one
  // still marked as recording so the drawer can flag the live row.
  //
  // Compared by id rather than by position in the Map: ids are the ISO-ish
  // timestamp Session.create() mints, so the greatest string is the newest
  // session whatever order the Map happens to be in. Iterating insertion
  // order was wrong the moment restoreLiveSessions() seeded it newest first,
  // and it returned the OLDEST live session instead.
  const liveSessionId = () => {
    let newest: string | null = null;
    for (const [id, session] of sessions) {
      if (!session.isRecording) continue;
      if (newest === null || id > newest) newest = id;
    }
    return newest;
  };

  // The question a guard about writing to a session's files actually means is
  // "is THIS session recording", not "which single session is the live one".
  // Answering it per id means a second live session (a crash remnant not yet
  // closed) cannot make a genuinely live session look editable.
  const isRecording = (id: string) => sessions.get(id)?.isRecording === true;

  const engine = options.engine;
  if (engine) {
    const engineState = () => ({
      current: engine.current(),
      options: engine.options(),
      locked: liveSessionId() !== null,
    });

    const readPressure = options.readPressure ?? (() => readSystemPressure());

    // The readout's figures. Read per request: one /health fetch and one
    // sysctl, run side by side, at the browser's 5 s poll.
    const metrics = async () => {
      const [sidecar, pressure] = await Promise.all([engine.sidecar(), readPressure()]);
      const live = liveSessionId();
      // On the stream, the sidecar knows how far its commit horizon trails
      // the audio. The oldest chunk still waiting for a line says the same
      // thing off it, and on it catches a fallback backlog the sidecar never
      // sees (a stream that dropped and left chunks to re-decode).
      const sessionBehind = live !== null ? sessions.get(live)!.behindMs : 0;
      const behindMs =
        engine.streaming() && sidecar?.behindMs != null
          ? Math.max(sidecar.behindMs, sessionBehind)
          : sessionBehind;
      return {
        sidecar: sidecar?.state ?? null,
        footprintMb: sidecar?.footprintMb ?? null,
        behindMs,
        pressure,
        load: loadLevel({ pressure, behindMs }),
      };
    };

    app.get("/api/engine", async (_req, res) => {
      try {
        res.json({ ...engineState(), ...(await metrics()) });
      } catch (error) {
        console.error("[scribe] failed to read the engine state:", error);
        res.status(500).json({ error: "internal error" });
      }
    });

    app.put("/api/engine", express.json(), async (req, res) => {
      try {
        await engine.set(req.body?.engine);
        res.json(engineState());
      } catch (error) {
        if (error instanceof EngineLocked) return res.status(409).json({ error: error.message });
        if (error instanceof EngineUnavailable) return res.status(400).json({ error: error.message });
        console.error("[scribe] failed to switch engine:", error);
        res.status(500).json({ error: "internal error" });
      }
    });
  }

  app.use(createLibraryRouter({ config, liveSessionId, isRecording }));
  app.use(createAudioRouter({ config }));

  app.use("/shared", express.static(sharedRoot));
  app.use(express.static(webRoot));
  return app;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  // Express 4 does not catch rejections thrown by async route handlers, so an
  // uncaught one would otherwise crash the process and take down every
  // in-progress recording at once. Staying alive can mask a bug that a crash
  // would have surfaced loudly, but for a lecture recorder a live process
  // with one broken request beats a dead process that loses the recording —
  // so we log and keep going rather than let Node's default behaviour kill us.
  process.on("unhandledRejection", (reason) => {
    console.error("[scribe] unhandled rejection:", reason);
  });

  const config = loadConfig();
  // Created here rather than inside createApp so the engine's lock and the
  // routes read the same sessions.
  const sessions = new Map<string, Session>();
  const engine = createEngine({
    config,
    sessionsLive: () => [...sessions.values()].some((s) => s.isRecording),
  });
  engine.start();
  // Attached once the HTTP server exists, below; the stop route reaches it
  // through this variable.
  let relay: StreamRelay | null = null;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // Wait for the sidecar to exit so nothing is left holding the port.
      void Promise.resolve(relay?.close())
        .catch(() => {})
        .then(() => engine.stop())
        .finally(() => process.exit(0));
    });
  }
  const summariser = createSummariser(config);

  const deps: SessionDeps = {
    transcribe: (input) => engine.transcriber.transcribe(input),
    fallback: (input) => engine.transcriber.fallback(input),
    // Local Parakeet only. Engine switches are locked while a session is
    // live, so a streaming session always finds Parakeet here.
    redecode: (input, signal) => engine.redecode(input, signal),
    // Read per session, inside POST /api/sessions' engine reservation.
    streaming: () => engine.streaming(),
    running: (transcript, previous) => summariser.running(transcript, previous),
    final: (transcript) => summariser.final(transcript),
    engine: () => engine.current(),
  };

  void (async () => {
    // The restore point is the library as it was when Scribe was opened.
    // Taken before the first request is served, so nothing can change
    // underneath it. A failure here (permissions, full disk) must not stop
    // the recorder from starting — a missing backup is recoverable, a lost
    // recording is not.
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await snapshotLibrary(config.sessionsDir, stamp);
    } catch (error) {
      console.error(
        "[scribe] could not take a library restore point; starting recorder without one:",
        error,
      );
    }

    // Runs before listen() so nothing can hit /api/sessions/:id/chunk before
    // the Map is seeded. A restart mid-lecture would otherwise 404 every
    // chunk the browser's queue sends until the recording is stopped by hand.
    const restoredSessions = await restoreLiveSessions(config, deps);
    if (restoredSessions.length > 0) {
      console.log(
        `[scribe] restored ${restoredSessions.length} recording(s) still marked live: ` +
          restoredSessions.map((s) => s.id).join(", "),
      );
    }

    // Loopback only, deliberately. This server has no authentication, reads and
    // writes a directory of the user's lecture recordings, and has one route
    // that asks the OS to open a folder. Express's default binds every
    // interface, which on a café network hands all of that to whoever else is
    // on the wifi. Nothing here is meant to leave the machine.
    const finishStream = (id: string) => relay?.finish(id) ?? Promise.resolve();
    const server = createApp(config, deps, restoredSessions, { engine, sessions, finishStream });
    const httpServer = server.listen(config.port, "127.0.0.1", async () => {
      console.log(`[scribe] listening on http://localhost:${config.port}`);
      // Informational only: the per-chunk decision lives in stt.ts.
      const current = engine.current();
      const model =
        current === "parakeet"
          ? `${config.parakeetModel.repo}/${config.parakeetModel.file}`
          : config.whisperModel;
      if (current === "groq") {
        console.log("[scribe] speech-to-text: Groq (cloud)");
      } else if (config.sttEngine === "local") {
        console.log(
          `[scribe] speech-to-text: ${engineLabel(current)} only (${model}); chunks fail until it is ready`,
        );
      } else {
        console.log(
          `[scribe] speech-to-text: ${engineLabel(current)} (${model}) once loaded, Groq until then`,
        );
      }
    });
    // The Parakeet stream: browser audio in over a WebSocket, relayed to the
    // sidecar, its words into each session's StreamLines. Refuses upgrades
    // (404) whenever the engine is not streaming.
    relay = attachStreamRelay(httpServer, { sessions, config, streaming: () => engine.streaming() });
  })();
}
