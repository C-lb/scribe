import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import { createEngine, EngineLocked, engineFilePath } from "../src/server/engine.js";
import { loadConfig } from "../src/server/config.js";

function config(env: Record<string, string> = {}) {
  return loadConfig({
    GROQ_API_KEY: "gsk_test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    SCRIBE_SESSIONS_DIR: "/tmp/scribe-engine-test/sessions",
    ...env,
  } as NodeJS.ProcessEnv);
}

/** In-memory disk plus fake sidecars that record start/stop order. */
function harness(opts: { libraryBuilt?: boolean; files?: Record<string, string>; stopMs?: number } = {}) {
  const files: Record<string, string> = { ...(opts.files ?? {}) };
  const order: string[] = [];
  const sidecars = new Map<string, { start: () => void; stop: () => Promise<void>; running: () => boolean }>();
  const sidecarFor = vi.fn((kind: "whisper" | "parakeet") => {
    let existing = sidecars.get(kind);
    if (existing) return existing;
    let up = false;
    existing = {
      start: () => {
        order.push(`start ${kind}`);
        up = true;
      },
      stop: async () => {
        order.push(`stop ${kind}`);
        // Exit lands a tick later, as a real child's would.
        await new Promise((r) => setTimeout(r, opts.stopMs ?? 5));
        up = false;
        order.push(`exited ${kind}`);
      },
      running: () => up,
    };
    sidecars.set(kind, existing);
    return existing;
  });
  return {
    files,
    order,
    sidecarFor,
    deps: {
      sidecarFor,
      exists: () => opts.libraryBuilt ?? true,
      readFile: (p: string) => (p in files ? files[p] : null),
      writeFile: async (p: string, data: string) => {
        files[p] = data;
      },
      log: () => {},
    },
  };
}

describe("createEngine", () => {
  it("engine.json sits beside the sessions folder", () => {
    expect(engineFilePath(config())).toBe(path.join("/tmp/scribe-engine-test", "engine.json"));
  });

  it("engine: defaults to parakeet when the library exists, whisper otherwise", () => {
    const built = createEngine({ config: config(), sessionsLive: () => false, ...harness().deps });
    expect(built.current()).toBe("parakeet");
    const missing = createEngine({
      config: config(),
      sessionsLive: () => false,
      ...harness({ libraryBuilt: false }).deps,
    });
    expect(missing.current()).toBe("whisper");
    const parakeet = missing.options().find((o) => o.id === "parakeet")!;
    expect(parakeet.available).toBe(false);
    expect(parakeet.reason).toMatch(/build_transcribe\.sh/);
  });

  it("engine: saved choice survives a restart", async () => {
    const h = harness();
    const first = createEngine({ config: config(), sessionsLive: () => false, ...h.deps });
    await first.set("whisper");
    expect(JSON.parse(h.files[engineFilePath(config())])).toEqual({ engine: "whisper" });

    const second = createEngine({
      config: config(),
      sessionsLive: () => false,
      ...harness({ files: h.files }).deps,
    });
    expect(second.current()).toBe("whisper");
  });

  it("engine: SCRIBE_STT=groq forces groq and marks the others unavailable", () => {
    const h = harness({ files: { [engineFilePath(config())]: JSON.stringify({ engine: "parakeet" }) } });
    const engine = createEngine({ config: config({ SCRIBE_STT: "groq" }), sessionsLive: () => false, ...h.deps });
    expect(engine.current()).toBe("groq");
    const byId = Object.fromEntries(engine.options().map((o) => [o.id, o]));
    expect(byId.groq.available).toBe(true);
    expect(byId.parakeet.available).toBe(false);
    expect(byId.whisper.available).toBe(false);
    expect(byId.whisper.reason).toMatch(/SCRIBE_STT=groq/);
  });

  it("engine: SCRIBE_STT=local marks groq unavailable even with a key", async () => {
    const engine = createEngine({ config: config({ SCRIBE_STT: "local" }), sessionsLive: () => false, ...harness().deps });
    const groq = engine.options().find((o) => o.id === "groq")!;
    expect(groq.available).toBe(false);
    expect(groq.reason).toMatch(/SCRIBE_STT=local/);
    await expect(engine.set("groq")).rejects.toThrow(/SCRIBE_STT=local/);
    expect(engine.current()).toBe("parakeet");
  });

  it("engine: SCRIBE_STT=local ignores a saved groq choice", () => {
    const h = harness({ files: { [engineFilePath(config())]: JSON.stringify({ engine: "groq" }) } });
    const engine = createEngine({ config: config({ SCRIBE_STT: "local" }), sessionsLive: () => false, ...h.deps });
    expect(engine.current()).toBe("parakeet");
  });

  // A missing key is only allowed under SCRIBE_STT=local (loadConfig refuses
  // it otherwise), so the local reason is the one shown.
  it("engine: groq is unavailable without a key", async () => {
    const engine = createEngine({
      config: loadConfig({
        ANTHROPIC_API_KEY: "sk-ant-test",
        SCRIBE_STT: "local",
        SCRIBE_SESSIONS_DIR: "/tmp/scribe-engine-test/sessions",
      } as NodeJS.ProcessEnv),
      sessionsLive: () => false,
      ...harness().deps,
    });
    const groq = engine.options().find((o) => o.id === "groq")!;
    expect(groq.available).toBe(false);
    expect(groq.reason).toMatch(/SCRIBE_STT=local/);
    await expect(engine.set("groq")).rejects.toThrow(/unavailable/);
  });

  it("engine: set(same engine) starts its sidecar when it is not running", async () => {
    const h = harness();
    const engine = createEngine({ config: config(), sessionsLive: () => false, ...h.deps });
    engine.start();
    const sidecar = h.sidecarFor.mock.results[0].value;
    await sidecar.stop(); // crashed, or gave up
    await engine.set("parakeet");
    expect(h.order).toEqual(["start parakeet", "stop parakeet", "exited parakeet", "start parakeet"]);
    // Running: picking it again does nothing.
    await engine.set("parakeet");
    expect(h.order).toHaveLength(4);
  });

  it("engine: set stops the old sidecar before starting the new one", async () => {
    const h = harness();
    const engine = createEngine({ config: config(), sessionsLive: () => false, ...h.deps });
    engine.start();
    await engine.set("whisper");
    expect(h.order).toEqual(["start parakeet", "stop parakeet", "exited parakeet", "start whisper"]);

    await engine.set("groq");
    expect(h.order.slice(4)).toEqual(["stop whisper", "exited whisper"]);
    expect(engine.current()).toBe("groq");
    expect(engine.streaming()).toBe(false);

    await engine.set("parakeet");
    expect(h.order.at(-1)).toBe("start parakeet");
    expect(engine.streaming()).toBe(true);
  });

  it("engine: streaming() is off when SCRIBE_STREAM=false", () => {
    const engine = createEngine({
      config: config({ SCRIBE_STREAM: "false" }),
      sessionsLive: () => false,
      ...harness().deps,
    });
    expect(engine.current()).toBe("parakeet");
    expect(engine.streaming()).toBe(false);
  });

  it("engine: set while a session is live throws EngineLocked", async () => {
    const h = harness();
    const engine = createEngine({ config: config(), sessionsLive: () => true, ...h.deps });
    engine.start();
    await expect(engine.set("whisper")).rejects.toBeInstanceOf(EngineLocked);
    expect(engine.current()).toBe("parakeet");
    expect(h.order).toEqual(["start parakeet"]);
  });

  it("engine: rejects an unknown engine", async () => {
    const engine = createEngine({ config: config(), sessionsLive: () => false, ...harness().deps });
    await expect(engine.set("voicebox" as never)).rejects.toThrow(/unknown engine/);
  });

  it("engine: a session cannot start while a switch is in flight", async () => {
    const h = harness({ stopMs: 50 });
    const engine = createEngine({ config: config(), sessionsLive: () => false, ...h.deps });
    engine.start();
    const switching = engine.set("whisper");
    // The old sidecar is still stopping: a session reserved now would
    // capture parakeet and then record on whisper.
    expect(engine.reserve()).toBeNull();
    await switching;
    const release = engine.reserve();
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("engine: a held session start blocks a switch", async () => {
    const h = harness();
    const engine = createEngine({ config: config(), sessionsLive: () => false, ...h.deps });
    const release = engine.reserve()!;
    await expect(engine.set("whisper")).rejects.toBeInstanceOf(EngineLocked);
    release();
    await engine.set("whisper");
    expect(engine.current()).toBe("whisper");
  });

  it("engine: a queued set re-checks the lock when it runs, not when it was called", async () => {
    const h = harness({ stopMs: 50 });
    let live = false;
    const engine = createEngine({ config: config(), sessionsLive: () => live, ...h.deps });
    engine.start();
    const first = engine.set("whisper");
    const second = engine.set("groq");
    // A session goes live (restored, or started by some other path) while
    // the first switch is still waiting for parakeet to exit.
    await new Promise((r) => setTimeout(r, 10));
    expect(h.order).toContain("stop parakeet");
    live = true;
    await first;
    await expect(second).rejects.toBeInstanceOf(EngineLocked);
    expect(engine.current()).toBe("whisper");
    expect(h.order).not.toContain("stop whisper");
  });
});

describe("sidecar()", () => {
  /** A /health that answers `answers` times with the body, then hangs, as a
   *  single-threaded sidecar does while it decodes a chunk. */
  async function healthThatStalls(body: Record<string, unknown>, answers: number) {
    const { createServer } = await import("node:http");
    let served = 0;
    const server = createServer((_req, res) => {
      if (served++ >= answers) return; // never answers; the client times out
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return { server, port: (server.address() as { port: number }).port };
  }

  it(
    "a timed-out /health on a running sidecar keeps the last good reading",
    async () => {
      const fake = await healthThatStalls({ ready: true, model: "m", footprintMb: 900, error: null }, 1);
      const h = harness({
        files: { [engineFilePath(config())]: JSON.stringify({ engine: "whisper" }) },
      });
      const engine = createEngine({
        config: config({ SCRIBE_LOCAL_STT_PORT: String(fake.port) }),
        sessionsLive: () => false,
        ...h.deps,
      });
      engine.start();
      expect(await engine.sidecar()).toEqual({ state: "ready", footprintMb: 900, behindMs: null });
      // Mid-decode: the fetch times out, but the process is still running.
      expect(await engine.sidecar()).toEqual({ state: "ready", footprintMb: 900, behindMs: null });

      // A different sidecar never inherits the old one's reading.
      await engine.set("parakeet");
      expect((await engine.sidecar())?.state).toBe("starting");
      expect((await engine.sidecar())?.footprintMb).toBeNull();
      fake.server.closeAllConnections();
      fake.server.close();
    },
    15_000,
  );

  it("a sidecar that has stopped reads as stopped, not its last reading", async () => {
    const fake = await healthThatStalls({ ready: true, model: "m", footprintMb: 900, error: null }, 1);
    const h = harness({
      files: { [engineFilePath(config())]: JSON.stringify({ engine: "whisper" }) },
    });
    const engine = createEngine({
      config: config({ SCRIBE_LOCAL_STT_PORT: String(fake.port) }),
      sessionsLive: () => false,
      ...h.deps,
    });
    engine.start();
    expect((await engine.sidecar())?.footprintMb).toBe(900);
    fake.server.closeAllConnections();
    fake.server.close();
    await engine.stop();
    expect(await engine.sidecar()).toEqual({ state: "stopped", footprintMb: null, behindMs: null });
  });
});
