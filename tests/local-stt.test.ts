import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import { EventEmitter } from "node:events";
import {
  createLocalSttClient,
  createLocalSttSidecar,
  LocalSttUnavailable,
  SIDECAR_SCRIPT,
  PARAKEET_SCRIPT,
  TRANSCRIBE_LIBRARY_PATH,
} from "../src/server/local-stt.js";

/** Same house pattern as the route tests: a real server on an ephemeral port,
 *  driven with fetch, standing in for stt/whisper_server.py. */
let server: http.Server | undefined;

function fakeSidecar(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
) {
  server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => handler(req, Buffer.concat(parts), res));
  });
  server.listen(0);
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}`;
}

afterEach(() => {
  server?.close();
  server = undefined;
});

const wav = Buffer.from("RIFF....WAVEfmt ");

describe("createLocalSttClient", () => {
  it("posts the raw wav with language and prompt in the query, returns trimmed text", async () => {
    let seenUrl = "";
    let seenBody: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let seenType = "";
    const base = fakeSidecar((req, body, res) => {
      seenUrl = req.url ?? "";
      seenBody = body;
      seenType = req.headers["content-type"] ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "  hello from whisper \n", duration: 1.2 }));
    });

    const client = createLocalSttClient({ localSttUrl: base, language: "en" });
    const text = await client.transcribe({ audio: wav, prompt: "Prof. Ng said" });

    expect(text).toBe("hello from whisper");
    const url = new URL(seenUrl, base);
    expect(url.pathname).toBe("/transcribe");
    expect(url.searchParams.get("language")).toBe("en");
    expect(url.searchParams.get("prompt")).toBe("Prof. Ng said");
    expect(seenType).toBe("audio/wav");
    expect(seenBody.equals(wav)).toBe(true);
  });

  it("is Unavailable when nothing listens and when the model is still loading (503)", async () => {
    const probe = http.createServer().listen(0);
    const port = (probe.address() as { port: number }).port;
    await new Promise((r) => probe.close(r));
    const down = createLocalSttClient({ localSttUrl: `http://127.0.0.1:${port}`, language: "en" });
    await expect(down.transcribe({ audio: wav })).rejects.toBeInstanceOf(LocalSttUnavailable);
    expect(await down.ready()).toBe(false);

    const base = fakeSidecar((req, _body, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ready: false }));
      res.statusCode = 503;
      res.end(JSON.stringify({ error: "model still loading" }));
    });
    const loading = createLocalSttClient({ localSttUrl: base, language: "en" });
    await expect(loading.transcribe({ audio: wav })).rejects.toBeInstanceOf(LocalSttUnavailable);
    expect(await loading.ready()).toBe(false);
  });

  it("retries a 500 once, then surfaces a plain error, not Unavailable", async () => {
    let calls = 0;
    const base = fakeSidecar((_req, _body, res) => {
      calls += 1;
      res.statusCode = 500;
      res.end("boom");
    });
    const client = createLocalSttClient({ localSttUrl: base, language: "en" });
    const err = await client.transcribe({ audio: wav }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LocalSttUnavailable);
    expect(calls).toBe(2);
  });

  it("parakeet: sends glossary terms as vocabulary and no prompt", async () => {
    let seenUrl = "";
    const base = fakeSidecar((req, _body, res) => {
      seenUrl = req.url ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "hi" }));
    });
    const client = createLocalSttClient({ localSttUrl: base, language: "en" }, "parakeet");
    await client.transcribe({ audio: wav, prompt: "Raft. tail", vocabulary: ["Raft", "Paxos"] });
    const url = new URL(seenUrl, base);
    expect(url.searchParams.get("vocabulary")).toBe("Raft,Paxos");
    expect(url.searchParams.has("prompt")).toBe(false);
  });

  it("redecode: no retry on a 500, and sends vocabulary", async () => {
    let calls = 0;
    let seenUrl = "";
    const base = fakeSidecar((req, _body, res) => {
      calls += 1;
      seenUrl = req.url ?? "";
      res.statusCode = 500;
      res.end("boom");
    });
    const client = createLocalSttClient({ localSttUrl: base, language: "en" }, "parakeet");
    await expect(client.redecode({ audio: wav, vocabulary: ["Paydex"] })).rejects.toBeInstanceOf(Error);
    expect(calls).toBe(1);
    expect(new URL(seenUrl, base).searchParams.get("vocabulary")).toBe("Paydex");
  });

  it("redecode: an aborted signal ends a request the sidecar never answers", async () => {
    // Never responds: without the signal this fetch would sit for minutes.
    const base = fakeSidecar(() => {});
    const client = createLocalSttClient({ localSttUrl: base, language: "en" }, "parakeet");
    const controller = new AbortController();
    const pending = client.redecode({ audio: wav, vocabulary: ["Paydex"] }, controller.signal);
    setTimeout(() => controller.abort(new Error("re-decode deadline")), 50);
    await expect(pending).rejects.toBeInstanceOf(LocalSttUnavailable);
    server?.closeAllConnections();
  });

  it("whisper: sends the prompt and no vocabulary", async () => {
    let seenUrl = "";
    const base = fakeSidecar((req, _body, res) => {
      seenUrl = req.url ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "hi" }));
    });
    const client = createLocalSttClient({ localSttUrl: base, language: "en" });
    await client.transcribe({ audio: wav, prompt: "Raft.", vocabulary: ["Raft"] });
    const url = new URL(seenUrl, base);
    expect(url.searchParams.get("prompt")).toBe("Raft.");
    expect(url.searchParams.has("vocabulary")).toBe(false);
  });

  it("reports ready only when /health says so", async () => {
    const base = fakeSidecar((_req, _body, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ready: true, model: "x" }));
    });
    expect(await createLocalSttClient({ localSttUrl: base, language: "en" }).ready()).toBe(true);
  });
});

const sidecarConfig = {
  localSttPort: 4748,
  whisperModel: "mlx-community/whisper-large-v3-turbo",
  parakeetModel: {
    repo: "handy-computer/parakeet-unified-en-0.6b-gguf",
    file: "parakeet-unified-en-0.6b-Q8_0.gguf",
    revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
  },
};

describe("createLocalSttSidecar", () => {
  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter & { setEncoding: () => void };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
    child.kill = vi.fn();
    return child;
  }

  it("sidecar: whisper spawn passes the pinned package and the parent pid", () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const sidecar = createLocalSttSidecar(
      "whisper",
      { ...sidecarConfig, localSttPort: 4748, whisperModel: "mlx-community/whisper-tiny" },
      { spawn: spawn as never, log: () => {} },
    );
    sidecar.start();
    sidecar.start(); // idempotent
    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args] = spawn.mock.calls[0] as unknown as [string, string[]];
    expect(cmd).toBe("uv");
    expect(args).toEqual([
      "run", "--quiet", "--with", "mlx-whisper==0.4.3", SIDECAR_SCRIPT,
      "--port", "4748", "--model", "mlx-community/whisper-tiny",
      "--parent-pid", String(process.pid),
    ]);
    expect(sidecar.running()).toBe(true);
    sidecar.stop();
    expect(child.kill).toHaveBeenCalled();
    expect(sidecar.running()).toBe(false);
  });

  it("sidecar: missing library logs the build command and never spawns", () => {
    const spawn = vi.fn();
    const log = vi.fn();
    const sidecar = createLocalSttSidecar("parakeet", sidecarConfig, {
      spawn: spawn as never,
      log,
      exists: () => false,
    });
    sidecar.start();
    expect(spawn).not.toHaveBeenCalled();
    expect(sidecar.running()).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/stt\/build_transcribe\.sh/);
  });

  it("sidecar: parakeet spawn passes TRANSCRIBE_LIBRARY and the pinned bindings", () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const seen: string[] = [];
    const sidecar = createLocalSttSidecar("parakeet", sidecarConfig, {
      spawn: spawn as never,
      log: () => {},
      exists: (p) => (seen.push(p), true),
    });
    sidecar.start();
    expect(seen).toContain(TRANSCRIBE_LIBRARY_PATH);
    expect(TRANSCRIBE_LIBRARY_PATH).toMatch(/stt\/vendor\/transcribe\.cpp\/build\/src\/libtranscribe\.dylib$/);
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [
      string, string[], { env: Record<string, string> },
    ];
    expect(cmd).toBe("uv");
    expect(args).toEqual([
      "run", "--quiet",
      "--with", "transcribe-cpp==0.5.2", "--with", "websockets", "--with", "numpy",
      PARAKEET_SCRIPT,
      "--port", "4748",
      "--model-repo", "handy-computer/parakeet-unified-en-0.6b-gguf",
      "--model-file", "parakeet-unified-en-0.6b-Q8_0.gguf",
      "--revision", "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
      "--parent-pid", String(process.pid),
    ]);
    expect(opts.env.TRANSCRIBE_LIBRARY).toBe(TRANSCRIBE_LIBRARY_PATH);
  });

  it("sidecar: stop() resolves only after the child has exited", async () => {
    const child = fakeChild();
    const sidecar = createLocalSttSidecar("whisper", sidecarConfig, {
      spawn: (() => child) as never,
      log: () => {},
    });
    sidecar.start();
    let done = false;
    const stopped = sidecar.stop().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(child.kill).toHaveBeenCalled();
    expect(done).toBe(false);
    child.emit("exit", null, "SIGTERM");
    await stopped;
    expect(done).toBe(true);
    // Not running, so stop() has nothing to wait for.
    await sidecar.stop();
  });

  it("forwards sidecar stderr lines with a readable prefix", () => {
    const child = fakeChild();
    const log = vi.fn();
    createLocalSttSidecar(
      "whisper",
      { ...sidecarConfig, localSttPort: 1, whisperModel: "m" },
      { spawn: (() => child) as never, log },
    ).start();
    child.stderr.emit("data", "[scribe-stt] ready in 3.2s\n\n");
    expect(log).toHaveBeenCalledWith("local Whisper: ready in 3.2s");
  });

  it("explains a missing uv instead of throwing, and reports an unexpected exit", () => {
    const child = fakeChild();
    const log = vi.fn();
    const sidecar = createLocalSttSidecar(
      "whisper",
      { ...sidecarConfig, localSttPort: 1, whisperModel: "m" },
      { spawn: (() => child) as never, log },
    );
    sidecar.start();
    child.emit("error", Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" }));
    expect(log.mock.calls.at(-1)?.[0]).toMatch(/needs `uv`/);
    expect(sidecar.running()).toBe(false);

    sidecar.start();
    child.emit("exit", 1, null);
    expect(log.mock.calls.at(-1)?.[0]).toMatch(/exited \(1\)/);
    expect(log.mock.calls.at(-1)?.[0]).not.toMatch(/until Scribe restarts/);
    void sidecar.stop();
  });

  describe("restart after a crash", () => {
    afterEach(() => vi.useRealTimers());

    function crashing() {
      vi.useFakeTimers();
      const children: ReturnType<typeof fakeChild>[] = [];
      const spawn = vi.fn(() => {
        const c = fakeChild();
        children.push(c);
        return c;
      });
      const log = vi.fn();
      const sidecar = createLocalSttSidecar("whisper", sidecarConfig, { spawn: spawn as never, log });
      return { spawn, children, log, sidecar };
    }

    it("restarts an unexpected exit with backoff 2 s, 5 s, 15 s, then 15 s", async () => {
      const { spawn, children, log, sidecar } = crashing();
      sidecar.start();
      for (const delay of [2000, 5000, 15000, 15000]) {
        const before = spawn.mock.calls.length;
        children.at(-1)!.emit("exit", 1, null);
        expect(sidecar.running()).toBe(false);
        expect(log.mock.calls.at(-1)?.[0]).toMatch(new RegExp(`restarting in ${delay / 1000} s`));
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(spawn.mock.calls.length).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(spawn.mock.calls.length).toBe(before + 1);
        expect(sidecar.running()).toBe(true);
      }
      void sidecar.stop();
    });

    it("resets the backoff once a sidecar has stayed up for a minute", async () => {
      const { spawn, children, sidecar } = crashing();
      sidecar.start();
      children.at(-1)!.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(2000);
      children.at(-1)!.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(5000);
      expect(spawn).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000); // healthy for a minute
      children.at(-1)!.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(2000);
      expect(spawn).toHaveBeenCalledTimes(4);
      void sidecar.stop();
    });

    it("does not restart after stop(), and stop() cancels a pending restart", async () => {
      const { spawn, children, sidecar } = crashing();
      sidecar.start();
      const stopped = sidecar.stop();
      children[0].emit("exit", null, "SIGTERM");
      await stopped;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(1);

      sidecar.start();
      children[1].emit("exit", 1, null);
      await sidecar.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
