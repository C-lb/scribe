import { describe, it, expect, vi } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/server/index.js";
import { Session } from "../src/server/session.js";
import { loadConfig } from "../src/server/config.js";
import { createEngine } from "../src/server/engine.js";
import { readFile } from "node:fs/promises";

async function app() {
  const dir = await mkdtemp(path.join(tmpdir(), "scribe-http-"));
  const config = loadConfig({
    GROQ_API_KEY: "gsk_test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    SCRIBE_SESSIONS_DIR: dir,
  } as NodeJS.ProcessEnv);

  const deps = {
    transcribe: vi.fn().mockResolvedValue("hello world"),
    running: vi.fn().mockResolvedValue({
      topics: [], keyPoints: [], definitions: [], flagged: [], openQuestions: [],
    }),
    final: vi.fn().mockResolvedValue("# Notes"),
  };

  const server = createApp(config, deps).listen(0);
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, server, deps };
}

describe("HTTP API", () => {
  it("creates a session", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/sessions`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()).id).toMatch(/^\d{4}-\d{2}-\d{2}-/);
    server.close();
  });

  it("says streaming is off when the session has no live stream", async () => {
    const { base, server } = await app();
    const body = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    expect(body.streaming).toBe(false);
    server.close();
  });

  it("accepts a chunk and answers immediately with 202", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();

    const res = await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    expect(res.status).toBe(202);
    server.close();
  });

  it("404s a chunk for an unknown session instead of crashing", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/sessions/nope/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    expect(res.status).toBe(404);
    server.close();
  });

  it("400s a chunk with missing index headers", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: Buffer.from("fake wav"),
    });
    expect(res.status).toBe(400);
    server.close();
  });

  it("streams transcript events over SSE", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();

    const events = await fetch(`${base}/api/sessions/${id}/events`);
    const reader = events.body!.getReader();

    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });

    let received = "";
    while (!received.includes("hello world")) {
      const { value, done } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    expect(received).toContain("hello world");

    await reader.cancel();
    server.close();
  }, 15_000);

  it("returns the final markdown on stop", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/stop`, { method: "POST" });
    expect((await res.json()).markdown).toBe("# Notes");
    server.close();
  });

  it("500s instead of crashing when session creation fails", async () => {
    // Point SCRIBE_SESSIONS_DIR at a path whose parent segment is a regular
    // file, so the recursive mkdir() inside Session.create() rejects with
    // ENOTDIR. This exercises the try/catch around the async handler rather
    // than the happy path Session.create already covers elsewhere.
    const dir = await mkdtemp(path.join(tmpdir(), "scribe-http-"));
    const blocker = path.join(dir, "not-a-directory");
    await writeFile(blocker, "x");
    const config = loadConfig({
      GROQ_API_KEY: "gsk_test",
      ANTHROPIC_API_KEY: "sk-ant-test",
      SCRIBE_SESSIONS_DIR: path.join(blocker, "sessions"),
    } as NodeJS.ProcessEnv);
    const deps = {
      transcribe: vi.fn(),
      running: vi.fn(),
      final: vi.fn(),
    };
    const server = createApp(config, deps).listen(0);
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const res = await fetch(`${base}/api/sessions`, { method: "POST" });
    expect(res.status).toBe(500);
    server.close();
  });

  it("never exposes an API key on any route", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const body = await (await fetch(`${base}/api/sessions/${id}/stop`, { method: "POST" })).text();
    expect(body).not.toContain("gsk_test");
    expect(body).not.toContain("sk-ant-test");
    server.close();
  });

  it("serves the library alongside the recording routes", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/library`);
    expect(res.status).toBe(200);
    expect((await res.json()).categories).toEqual([]);
    server.close();
  });

  it("marks the session it is currently recording as live", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();

    const before = await (await fetch(`${base}/api/library`)).json();
    expect(before.categories[0].sessions[0]).toMatchObject({ id, live: true });

    await fetch(`${base}/api/sessions/${id}/stop`, { method: "POST" });
    const after = await (await fetch(`${base}/api/library`)).json();
    expect(after.categories[0].sessions[0].live).toBe(false);
    server.close();
  });

  it("files a new session into its course and binds the course's terms into the bias prompt", async () => {
    const { base, server, deps } = await app();

    const category = await (
      await fetch(`${base}/api/categories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "BUSI 520" }),
      })
    ).json();
    const categoryId = category.categories[0].id;
    await fetch(`${base}/api/categories/${categoryId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ terms: ["Raft"] }),
    });

    const created = await (
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ categoryId }),
      })
    ).json();

    await fetch(`${base}/api/sessions/${created.id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(deps.transcribe.mock.calls[0][0].prompt).toBe("Raft.");
    // Parakeet takes no prompt; the same terms reach it as its vocabulary.
    expect(deps.transcribe.mock.calls[0][0].vocabulary).toEqual(["Raft"]);

    const library = await (await fetch(`${base}/api/library`)).json();
    expect(library.categories[0].sessions.map((s: { id: string }) => s.id)).toContain(created.id);
    server.close();
  });

  it("400s session creation for an unknown categoryId rather than recording unfiled", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ categoryId: "cat_nope" }),
    });
    expect(res.status).toBe(400);
    server.close();
  });

  it("records a flag against the chunk that was recording at the time", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();

    // Wait for the chunk to actually reach the transcript before flagging it:
    // the route answers 202 before transcription runs, so posting the flag
    // right away would race the very line it is supposed to land against.
    const events = await fetch(`${base}/api/sessions/${id}/events`);
    const reader = events.body!.getReader();

    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "0",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });

    let received = "";
    while (!received.includes('"type":"transcript"')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    await reader.cancel();

    const res = await fetch(`${base}/api/sessions/${id}/flag`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ atMs: 12_000 }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).flag).toEqual({ atMs: 12_000, chunkIndex: 0 });
    server.close();
  }, 15_000);

  it("rejects a flag with no usable timestamp", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/flag`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ atMs: "soon" }),
    });
    expect(res.status).toBe(400);
    server.close();
  });

  it("404s a flag for an unknown session instead of crashing", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/sessions/nope/flag`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ atMs: 1000 }),
    });
    expect(res.status).toBe(404);
    server.close();
  });
});

// Critical B and Important G from the whole-branch review, both of which need
// more than one session in the Map, so they build the app the way the boot
// block does rather than through POST /api/sessions.
describe("two sessions both marked live", () => {
  async function appWithTwoLiveSessions() {
    const dir = await mkdtemp(path.join(tmpdir(), "scribe-live-"));
    const config = loadConfig({
      GROQ_API_KEY: "gsk_test",
      ANTHROPIC_API_KEY: "sk-ant-test",
      SCRIBE_SESSIONS_DIR: dir,
    } as NodeJS.ProcessEnv);
    const deps = {
      transcribe: vi.fn().mockResolvedValue("hello world"),
      running: vi.fn(),
      final: vi.fn().mockResolvedValue("# Notes"),
    };

    const stale = "2026-08-27-09-00-00";
    const live = "2026-08-27-11-00-00";
    const sessions = [];
    // Newest first, which is the order restoreLiveSessions() hands back.
    for (const id of [live, stale]) {
      await mkdir(path.join(dir, id), { recursive: true });
      await writeFile(
        path.join(dir, id, "session.json"),
        JSON.stringify({
          version: 1,
          id,
          recording: true,
          audioSeconds: 0,
          failedChunks: 0,
          silenceArtefacts: 0,
          lastSummarisedIndex: 0,
          categoryId: null,
          terms: [],
        }),
        "utf8",
      );
      await writeFile(
        path.join(dir, id, "transcript.json"),
        JSON.stringify({
          version: 1,
          lines: [{ index: 0, startMs: 0, endMs: 20_000, text: "makes RAF tolerant", failed: false }],
          flags: [],
        }),
        "utf8",
      );
      sessions.push((await Session.restore(path.join(dir, id), config, deps))!);
    }

    const server = createApp(config, deps, sessions).listen(0);
    const port = (server.address() as { port: number }).port;
    return { base: `http://127.0.0.1:${port}`, server, live, stale, dir };
  }

  it("refuses a line edit on the session that is actually recording", async () => {
    const { base, server, live } = await appWithTwoLiveSessions();
    const res = await fetch(`${base}/api/sessions/${live}/lines/0`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "makes Raft tolerant" }),
    });
    // Used to be a 200 that rewrote the live session's files, because the
    // guard compared against liveSessionId(), which returned the OLDEST.
    expect(res.status).toBe(409);
    server.close();
  });

  it("a new recording closes every session left live, in memory and on disk", async () => {
    const { base, server, live, stale, dir } = await appWithTwoLiveSessions();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    for (const old of [live, stale]) {
      const state = JSON.parse(await readFile(path.join(dir, old, "session.json"), "utf8"));
      expect(state.recording).toBe(false);
    }
    const body = await (await fetch(`${base}/api/library`)).json();
    const rows: { id: string; live: boolean }[] = body.categories.flatMap(
      (c: { sessions: { id: string; live: boolean }[] }) => c.sessions,
    );
    expect(rows.filter((r) => r.live).map((r) => r.id)).toEqual([id]);
    server.close();
  });

  it("reports the newest live session as the live one", async () => {
    const { base, server, live } = await appWithTwoLiveSessions();
    const body = await (await fetch(`${base}/api/library`)).json();
    const rows: { id: string; live: boolean }[] = body.categories.flatMap(
      (c: { sessions: { id: string; live: boolean }[] }) => c.sessions,
    );
    expect(rows.filter((r) => r.live).map((r) => r.id)).toEqual([live]);
    server.close();
  });
});

// Important G. Both of these routes take no body, which makes them
// CORS-simple: any page in any tab could fire them off with mode: "no-cors"
// and stop a lecture that was still recording.
describe("same-origin gate on state-changing routes", () => {
  it("refuses a cross-site stop", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/stop`, {
      method: "POST",
      headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" },
    });
    expect(res.status).toBe(403);
    server.close();
  });

  it("refuses a cross-site request that carries only an Origin", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/reveal`, {
      method: "POST",
      headers: { Origin: "http://evil.example" },
    });
    expect(res.status).toBe(403);
    server.close();
  });

  it("allows the page's own same-origin request", async () => {
    const { base, server } = await app();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/stop`, {
      method: "POST",
      headers: { Origin: base, "Sec-Fetch-Site": "same-origin" },
    });
    expect(res.status).toBe(200);
    server.close();
  });

  it("leaves a GET alone, so the page and its audio still load", async () => {
    const { base, server } = await app();
    const res = await fetch(`${base}/api/library`, {
      headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" },
    });
    expect(res.status).toBe(200);
    server.close();
  });
});

describe("engine routes", () => {
  async function appWithEngine(
    stopMs = 0,
    {
      streams = false,
      sttPort = 1,
      readPressure = async () => 1 as const,
      transcribe = vi.fn().mockResolvedValue("hello world"),
    }: {
      streams?: boolean;
      sttPort?: number;
      readPressure?: () => Promise<1 | 2 | 4 | null>;
      transcribe?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const dir = await mkdtemp(path.join(tmpdir(), "scribe-engine-"));
    const config = loadConfig({
      GROQ_API_KEY: "gsk_test",
      ANTHROPIC_API_KEY: "sk-ant-test",
      SCRIBE_SESSIONS_DIR: dir,
      // Port 1 by default: nothing listens there, so /health is unreachable.
      SCRIBE_LOCAL_STT_PORT: String(sttPort),
    } as NodeJS.ProcessEnv);
    const sessions = new Map<string, Session>();
    /** One entry per sidecar stop() call, so a test can wait for a switch
     *  to be under way instead of sleeping. */
    const stops: number[] = [];
    const sidecar = () => ({
      start: () => {},
      stop: () => {
        stops.push(Date.now());
        return new Promise<void>((r) => setTimeout(r, stopMs));
      },
      running: () => false,
    });
    const files: Record<string, string> = {};
    const engine = createEngine({
      config,
      sessionsLive: () => [...sessions.values()].some((s) => s.isRecording),
      sidecarFor: sidecar,
      exists: () => true,
      readFile: (p) => files[p] ?? null,
      writeFile: async (p, data) => {
        files[p] = data;
      },
      log: () => {},
    });
    const deps = {
      transcribe,
      running: vi.fn().mockResolvedValue({
        topics: [], keyPoints: [], definitions: [], flagged: [], openQuestions: [],
      }),
      final: vi.fn().mockResolvedValue("# Notes"),
      engine: () => engine.current(),
      // Off by default: a session with a stream holds each chunk up to 5 s
      // waiting for it, which the other engine tests have no use for.
      ...(streams ? { streaming: () => engine.streaming() } : {}),
    };
    const server = createApp(config, deps, [], { engine, sessions, readPressure }).listen(0);
    const port = (server.address() as { port: number }).port;
    return { base: `http://127.0.0.1:${port}`, server, dir, sessions, config, deps, stops };
  }

  /** A stand-in sidecar that answers only /health, with whatever body the
   *  test hands it. */
  async function fakeHealth(body: Record<string, unknown>) {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      if (req.url !== "/health") {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return { server, port: (server.address() as { port: number }).port };
  }

  const put = (base: string, engine: unknown) =>
    fetch(`${base}/api/engine`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine }),
    });

  it("GET /api/engine reports the current engine, the options and the lock", async () => {
    const { base, server } = await appWithEngine();
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.current).toBe("parakeet");
    expect(body.locked).toBe(false);
    expect(body.options.map((o: { id: string }) => o.id)).toEqual(["parakeet", "whisper", "groq"]);
    server.close();
  });

  it("PUT /api/engine switches, and 400s an unknown engine", async () => {
    const { base, server } = await appWithEngine();
    const res = await put(base, "whisper");
    expect(res.status).toBe(200);
    expect((await res.json()).current).toBe("whisper");
    expect((await put(base, "voicebox")).status).toBe(400);
    expect((await put(base, undefined)).status).toBe(400);
    server.close();
  });

  it("server: PUT /api/engine returns 409 while recording", async () => {
    const { base, server } = await appWithEngine();
    await fetch(`${base}/api/sessions`, { method: "POST" });
    expect((await (await fetch(`${base}/api/engine`)).json()).locked).toBe(true);
    const res = await put(base, "whisper");
    expect(res.status).toBe(409);
    expect((await (await fetch(`${base}/api/engine`)).json()).current).toBe("parakeet");
    server.close();
  });

  it("server: an abandoned live session does not lock the picker past the next recording", async () => {
    const { base, server, dir, sessions, config, deps } = await appWithEngine();
    // A tab that crashed mid-recording: restored on every boot, never stopped.
    const abandoned = "2026-08-27-09-00-00";
    await mkdir(path.join(dir, abandoned), { recursive: true });
    await writeFile(
      path.join(dir, abandoned, "session.json"),
      JSON.stringify({
        version: 1, id: abandoned, recording: true, audioSeconds: 0, failedChunks: 0,
        silenceArtefacts: 0, lastSummarisedIndex: 0, categoryId: null, terms: [],
      }),
      "utf8",
    );
    sessions.set(abandoned, (await Session.restore(path.join(dir, abandoned), config, deps))!);
    expect((await (await fetch(`${base}/api/engine`)).json()).locked).toBe(true);

    const next = (await (await fetch(`${base}/api/sessions`, { method: "POST" })).json()).id;
    await fetch(`${base}/api/sessions/${next}/stop`, { method: "POST" });
    expect((await (await fetch(`${base}/api/engine`)).json()).locked).toBe(false);
    expect((await put(base, "whisper")).status).toBe(200);
    const state = JSON.parse(await readFile(path.join(dir, abandoned, "session.json"), "utf8"));
    expect(state.recording).toBe(false);
    server.close();
  });

  it("POST /api/sessions says whether this recording streams, from engine.streaming()", async () => {
    const { base, server } = await appWithEngine(0, { streams: true });
    const live = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    expect(live.streaming).toBe(true);
    await fetch(`${base}/api/sessions/${live.id}/stop`, { method: "POST" });
    expect((await put(base, "whisper")).status).toBe(200);
    const off = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    expect(off.streaming).toBe(false);
    server.close();
  });

  it("server: session.json records the engine", async () => {
    const { base, server, dir } = await appWithEngine();
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(path.join(dir, id, "session.json"), "utf8"));
      expect(state.engine).toBe("parakeet");
    });
    server.close();
  });

  it("server: POST /api/sessions 409s while an engine switch is in flight", async () => {
    const { base, server, dir, stops } = await appWithEngine(100);
    const switching = put(base, "whisper");
    await vi.waitFor(() => expect(stops).toHaveLength(1));
    const refused = await fetch(`${base}/api/sessions`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect((await switching).status).toBe(200);

    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(path.join(dir, id, "session.json"), "utf8"));
      expect(state.engine).toBe("whisper");
    });
    server.close();
  });

  it("server: GET /api/engine includes footprintMb from the sidecar health", async () => {
    const sidecar = await fakeHealth({
      ready: true, state: "ready", footprintMb: 412.4, behindMs: 0, model: "m", error: null,
    });
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port });
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.footprintMb).toBe(412.4);
    expect(body.sidecar).toBe("ready");
    expect(body.behindMs).toBe(0);
    expect(body.pressure).toBe(1);
    expect(body.load).toBe("normal");
    server.close();
    sidecar.server.close();
  });

  it("server: footprintMb is null on groq", async () => {
    const sidecar = await fakeHealth({ ready: true, model: "m", footprintMb: 900 });
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port });
    expect((await put(base, "groq")).status).toBe(200);
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.current).toBe("groq");
    expect(body.footprintMb).toBeNull();
    expect(body.sidecar).toBeNull();
    server.close();
    sidecar.server.close();
  });

  it("server: footprintMb is null when the sidecar does not answer", async () => {
    const { base, server } = await appWithEngine();
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.footprintMb).toBeNull();
    // The fake sidecar never runs, so this is a stopped engine, not one starting.
    expect(body.sidecar).toBe("stopped");
    server.close();
  });

  it("server: reports the sidecar loading until /health says ready", async () => {
    const sidecar = await fakeHealth({
      ready: false, state: "loading", footprintMb: 120, behindMs: 0, model: "m", error: null,
    });
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port });
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.sidecar).toBe("loading");
    server.close();
    sidecar.server.close();
  });

  it("server: behindMs and load come from the Parakeet sidecar while it streams", async () => {
    const sidecar = await fakeHealth({
      ready: true, state: "ready", footprintMb: 400, behindMs: 7200, model: "m", error: null,
    });
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port, streams: true });
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.behindMs).toBe(7200);
    expect(body.load).toBe("heavy");
    server.close();
    sidecar.server.close();
  });

  it("server: on the stream, a fallback backlog still shows in behindMs", async () => {
    const sidecar = await fakeHealth({
      ready: true, state: "ready", footprintMb: 400, behindMs: 0, model: "m", error: null,
    });
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port, streams: true });
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    // No stream ever connects: the chunk sits waiting on take(), then the fallback.
    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    await vi.waitFor(async () => {
      expect((await (await fetch(`${base}/api/engine`)).json()).behindMs).toBeGreaterThanOrEqual(100);
    });
    server.close();
    sidecar.server.close();
  });

  it("server: off the stream, behindMs is the live session's oldest waiting chunk", async () => {
    const sidecar = await fakeHealth({ ready: true, model: "m", footprintMb: 900 });
    let finish: (text: string) => void = () => {};
    const transcribe = vi.fn(() => new Promise<string>((r) => (finish = r)));
    const { base, server } = await appWithEngine(0, { sttPort: sidecar.port, transcribe });
    expect((await put(base, "whisper")).status).toBe(200);
    expect((await (await fetch(`${base}/api/engine`)).json()).behindMs).toBe(0);

    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    await fetch(`${base}/api/sessions/${id}/chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Chunk-Index": "1",
        "X-Chunk-Start-Ms": "0",
        "X-Chunk-End-Ms": "20000",
      },
      body: Buffer.from("fake wav"),
    });
    await vi.waitFor(async () => {
      expect((await (await fetch(`${base}/api/engine`)).json()).behindMs).toBeGreaterThanOrEqual(100);
    });

    finish("hello");
    await vi.waitFor(async () => {
      expect((await (await fetch(`${base}/api/engine`)).json()).behindMs).toBe(0);
    });
    server.close();
    sidecar.server.close();
  });

  it("server: critical pressure makes the load critical", async () => {
    const { base, server } = await appWithEngine(0, { readPressure: async () => 4 });
    const body = await (await fetch(`${base}/api/engine`)).json();
    expect(body.pressure).toBe(4);
    expect(body.load).toBe("critical");
    server.close();
  });
});

describe("stop route and the stream", () => {
  it("finishes the session's stream before stopping it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scribe-http-"));
    const config = loadConfig({
      GROQ_API_KEY: "gsk_test",
      ANTHROPIC_API_KEY: "sk-ant-test",
      SCRIBE_SESSIONS_DIR: dir,
    } as NodeJS.ProcessEnv);
    const order: string[] = [];
    const deps = {
      transcribe: vi.fn().mockResolvedValue("hello world"),
      running: vi.fn(),
      final: vi.fn(async () => {
        order.push("final");
        return "# Notes";
      }),
    };
    const finishStream = vi.fn(async (id: string) => {
      order.push(`finish ${id}`);
    });
    const server = createApp(config, deps, [], { finishStream }).listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { id } = await (await fetch(`${base}/api/sessions`, { method: "POST" })).json();
    const res = await fetch(`${base}/api/sessions/${id}/stop`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(order).toEqual([`finish ${id}`, "final"]);
    server.close();
  });
});
