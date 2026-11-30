import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import type { TranscribeInput } from "./groq.js";
import { RetryableError, withRetry } from "./retry.js";

/**
 * The local sidecars, Whisper (`stt/whisper_server.py`) and Parakeet
 * (`stt/parakeet_server.py`). Both listen on the same loopback port and only
 * one runs at a time; engine.ts decides which. Two halves:
 *
 * - `createLocalSttClient` talks to either over HTTP on 127.0.0.1. Same
 *   `{ audio, prompt } -> text` shape as the Groq client, so session.ts
 *   cannot tell them apart. Whisper takes the prompt as its initial_prompt;
 *   Parakeet has no prompt and takes the glossary terms as its vocabulary.
 * - `createLocalSttSidecar` starts and stops one of those Python processes.
 *   Scribe owns it, so there is no separate app to open before a lecture.
 */

export type LocalKind = "whisper" | "parakeet";

/** The name every log line and error uses for a local engine. */
export function localLabel(kind: LocalKind): string {
  return kind === "parakeet" ? "local Parakeet" : "local Whisper";
}

/** The sidecar is not answering, or is answering "still loading". Either way
 *  this chunk cannot go local right now; the chooser sends it to Groq. Any
 *  other error from a running sidecar propagates instead. */
export class LocalSttUnavailable extends Error {
  constructor(reason: string, cause?: unknown, label = "local Whisper") {
    super(`${label} is unavailable: ${reason}`, { cause });
    this.name = "LocalSttUnavailable";
  }
}

export function createLocalSttClient(
  config: Pick<Config, "localSttUrl" | "language">,
  kind: LocalKind = "whisper",
) {
  const label = localLabel(kind);
  async function once(input: TranscribeInput, signal?: AbortSignal): Promise<string> {
    const url = new URL("/transcribe", config.localSttUrl);
    url.searchParams.set("language", config.language);
    if (kind === "parakeet") {
      // The sidecar splits on commas, so a term containing one would arrive
      // as two. Course terms are short names; dropping the comma is the
      // least surprising repair.
      const terms = (input.vocabulary ?? []).map((t) => t.replace(/,/g, " ").trim()).filter(Boolean);
      if (terms.length > 0) url.searchParams.set("vocabulary", terms.join(","));
    } else if (input.prompt) {
      url.searchParams.set("prompt", input.prompt);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: new Uint8Array(input.audio.buffer as ArrayBuffer, input.audio.byteOffset, input.audio.byteLength),
        signal,
      });
    } catch (error) {
      throw new LocalSttUnavailable(signal?.aborted ? "timed out" : "not running", error, label);
    }

    if (response.status === 503) throw new LocalSttUnavailable("model still loading", undefined, label);
    if (response.status >= 500) throw new RetryableError(`${label} responded ${response.status}`);
    if (!response.ok) throw new Error(`${label} rejected the request with ${response.status}`);

    const body = (await response.json()) as { text?: string };
    return (body.text ?? "").trim();
  }

  /** The sidecar's /health body, or null when it does not answer. */
  async function health(): Promise<SidecarHealth | null> {
    try {
      const res = await fetch(new URL("/health", config.localSttUrl), {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return null;
      return (await res.json()) as SidecarHealth;
    } catch {
      return null;
    }
  }

  return {
    async transcribe(input: TranscribeInput): Promise<string> {
      // One retry only: a local failure is not a network blip, and every
      // attempt holds the chunk queue for the rest of the lecture.
      return withRetry(() => once(input), { attempts: 2, baseDelayMs: 500 });
    },

    /** One attempt, no retry, ended by signal: the glossary re-decode of a
     *  chunk the stream already has words for, so waiting is never worth
     *  more than keeping those words. */
    async redecode(input: TranscribeInput, signal?: AbortSignal): Promise<string> {
      try {
        return await once(input, signal);
      } catch (error) {
        // An abort while reading the body lands here rather than in once()'s catch.
        if (signal?.aborted && !(error instanceof LocalSttUnavailable)) {
          throw new LocalSttUnavailable("timed out", error, label);
        }
        throw error;
      }
    },

    /** True once the sidecar has loaded its model. */
    async ready(): Promise<boolean> {
      return (await health())?.ready === true;
    },

    health,
  };
}

/** What both sidecars report on GET /health. Whisper has no state or
 *  behindMs; Parakeet has both. */
export interface SidecarHealth {
  ready?: boolean;
  state?: "loading" | "ready" | "error";
  footprintMb?: number | null;
  behindMs?: number;
  model?: string;
  error?: string | null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
/** src/server -> repo root -> stt/whisper_server.py */
export const SIDECAR_SCRIPT = path.join(REPO, "stt", "whisper_server.py");
export const PARAKEET_SCRIPT = path.join(REPO, "stt", "parakeet_server.py");
/** The Metal build of transcribe.cpp that stt/build_transcribe.sh produces.
 *  The Python bindings load it through the TRANSCRIBE_LIBRARY env var. */
export const TRANSCRIBE_LIBRARY_PATH = path.join(
  REPO, "stt", "vendor", "transcribe.cpp", "build", "src", "libtranscribe.dylib",
);

/** Pinned so a fresh `uv run` on another day resolves the same package. */
const MLX_WHISPER = "mlx-whisper==0.4.3";
const TRANSCRIBE_CPP = "transcribe-cpp==0.5.2";

/** How long stop() waits after SIGTERM before it sends SIGKILL. */
const KILL_AFTER_MS = 5000;
/** Waits before restarting a sidecar that exited on its own: one per crash
 *  in a row, the last repeating. */
const RESTART_BACKOFF_MS = [2000, 5000, 15000];
/** A sidecar up this long before it exits starts the backoff over. */
const HEALTHY_AFTER_MS = 60_000;

export interface SidecarDeps {
  spawn?: typeof spawn;
  log?: (message: string) => void;
  /** Whether a file exists; injectable so tests need no built library. */
  exists?: (p: string) => boolean;
}

export interface Sidecar {
  start(): void;
  /** Resolves once the child has exited, so the port is free for the next. */
  stop(): Promise<void>;
  running(): boolean;
}

type SidecarConfig = Pick<Config, "localSttPort" | "whisperModel" | "parakeetModel">;

function commandFor(kind: LocalKind, config: SidecarConfig): string[] {
  if (kind === "whisper") {
    return [
      "run", "--quiet", "--with", MLX_WHISPER, SIDECAR_SCRIPT,
      "--port", String(config.localSttPort),
      "--model", config.whisperModel,
      // As for Parakeet below: uv sits between us and Python.
      "--parent-pid", String(process.pid),
    ];
  }
  return [
    "run", "--quiet",
    "--with", TRANSCRIBE_CPP, "--with", "websockets", "--with", "numpy",
    PARAKEET_SCRIPT,
    "--port", String(config.localSttPort),
    "--model-repo", config.parakeetModel.repo,
    "--model-file", config.parakeetModel.file,
    "--revision", config.parakeetModel.revision,
    // uv sits between us and Python, so the sidecar's own getppid() would
    // watch uv rather than Scribe.
    "--parent-pid", String(process.pid),
  ];
}

/**
 * Runs one sidecar under `uv run` as a child of the Scribe server and
 * forwards its stderr to the console. uv resolves the environment on first
 * run (about a minute) and caches it after that; the model itself is a
 * separate first-run download that the sidecar reports.
 *
 * Nothing here waits for readiness. The chooser treats "still loading" like
 * "not running", so early chunks go to Groq and later ones come home once the
 * sidecar says it is ready.
 */
export function createLocalSttSidecar(
  kind: LocalKind,
  config: SidecarConfig,
  deps: SidecarDeps = {},
): Sidecar {
  const log = deps.log ?? ((m: string) => console.info(`[scribe] ${m}`));
  const doSpawn = deps.spawn ?? spawn;
  const exists = deps.exists ?? existsSync;
  const label = localLabel(kind);
  let child: ChildProcess | null = null;
  /** Resolves when the current child exits; stop() hands it out. */
  let exited: Promise<void> = Promise.resolve();
  let stopping = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Crashes in a row, for the backoff. */
  let crashes = 0;

  function start(): void {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (child) return;
    if (kind === "parakeet" && !exists(TRANSCRIBE_LIBRARY_PATH)) {
      log(`${label} needs the transcribe.cpp library; build it with stt/build_transcribe.sh`);
      return;
    }
    stopping = false;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // The Hugging Face download progress bar is a carriage-return
      // animation; forwarded line by line it is noise. The sidecar logs
      // "loading" and "ready" itself.
      HF_HUB_DISABLE_PROGRESS_BARS: "1",
    };
    if (kind === "parakeet") env.TRANSCRIBE_LIBRARY = TRANSCRIBE_LIBRARY_PATH;

    const current = doSpawn("uv", commandFor(kind, config), {
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });
    child = current;
    const spawnedAt = Date.now();
    exited = new Promise((resolve) => {
      current.once("exit", () => resolve());
      // A spawn that never started (no uv) emits error and no exit.
      current.once("error", () => resolve());
    });

    current.stderr?.setEncoding("utf8");
    current.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) log(line.replace(/^\[scribe-stt\] /, `${label}: `));
      }
    });

    current.on("error", (error: NodeJS.ErrnoException) => {
      if (child === current) child = null;
      if (error.code === "ENOENT") {
        log(`${label} needs \`uv\` (https://docs.astral.sh/uv/); not found, so chunks go to Groq`);
      } else {
        log(`${label} could not start: ${error.message}`);
      }
    });

    current.on("exit", (code, signal) => {
      if (child === current) child = null;
      if (stopping) return;
      // A crash mid-lecture: bring it back, or with no Groq key every later
      // chunk fails. Chunks in the gap take the usual unavailable path.
      if (Date.now() - spawnedAt >= HEALTHY_AFTER_MS) crashes = 0;
      const delay = RESTART_BACKOFF_MS[Math.min(crashes, RESTART_BACKOFF_MS.length - 1)];
      crashes += 1;
      log(`${label} exited (${signal ?? code}); restarting in ${delay / 1000} s`);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!stopping) start();
      }, delay);
      restartTimer.unref?.();
    });
  }

  function stop(): Promise<void> {
    stopping = true;
    crashes = 0;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    const current = child;
    child = null;
    if (!current) return exited;
    current.kill();
    const killer = setTimeout(() => current.kill("SIGKILL"), KILL_AFTER_MS);
    killer.unref?.();
    return exited.finally(() => clearTimeout(killer));
  }

  // Belt and braces with the sidecar's own parent watchdog: whatever path
  // this process leaves by, the child gets a SIGTERM on the way out.
  process.once("exit", () => void stop());

  return { start, stop, running: () => child !== null };
}
