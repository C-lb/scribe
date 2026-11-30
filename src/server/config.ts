import path from "node:path";
import os from "node:os";

/**
 * How the chosen local engine (Parakeet or Whisper, see engine.ts) is allowed
 * to fall back.
 * - "auto": the local sidecar once it has loaded its model, Groq until then
 *   and whenever the sidecar is down, decided per chunk.
 * - "local": local only. No Groq key needed, no cloud fallback.
 * - "groq": cloud only, the original behaviour. No sidecar is started and the
 *   engine picker is pinned to Groq.
 */
export type SttEngine = "auto" | "local" | "groq";

export interface ParakeetModel {
  repo: string;
  file: string;
  revision: string;
}

const DEFAULT_PARAKEET_MODEL: ParakeetModel = {
  repo: "handy-computer/parakeet-unified-en-0.6b-gguf",
  file: "parakeet-unified-en-0.6b-Q8_0.gguf",
  revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
};

export interface Config {
  /** null only when sttEngine is "local": nothing else can run without it. */
  groqApiKey: string | null;
  anthropicApiKey: string;
  sttEngine: SttEngine;
  /** Loopback port the Whisper sidecar (stt/whisper_server.py) listens on. */
  localSttPort: number;
  /** Derived from localSttPort; the client only ever needs the URL. */
  localSttUrl: string;
  /** The Parakeet sidecar's live stream, on the same port. Derived too. */
  localSttWsUrl: string;
  /** Hugging Face repo of the MLX Whisper weights the Whisper sidecar loads. */
  whisperModel: string;
  /** The GGUF the Parakeet sidecar loads, pinned to a revision so a re-upload
   *  upstream cannot change what Scribe runs. */
  parakeetModel: ParakeetModel;
  /** SCRIBE_STREAM=false keeps Parakeet chunk by chunk, with no live stream. */
  streamEnabled: boolean;
  chunkSeconds: number;
  summaryIntervalMinutes: number;
  runningModel: string;
  finalModel: string;
  keepAudio: boolean;
  port: number;
  language: string;
  sessionsDir: string;
  /**
   * The folder inside an Obsidian vault that finished sessions are mirrored
   * into, one folder per category beneath it. null when SCRIBE_OBSIDIAN_VAULT
   * is unset, which turns the whole export off rather than guessing at a
   * vault: writing notes into somebody's vault uninvited is not a default.
   */
  obsidianDir: string | null;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value || !value.trim()) {
    throw new Error(`${key} is not set. Copy .env.example to .env and fill it in.`);
  }
  return value.trim();
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${key} must be a number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  return raw.toLowerCase() !== "false" && raw !== "0";
}

function sttEngine(env: NodeJS.ProcessEnv): SttEngine {
  const raw = (env.SCRIBE_STT ?? "").trim().toLowerCase();
  if (raw === "" || raw === "auto") return "auto";
  if (raw === "local" || raw === "groq") return raw;
  throw new Error(`SCRIBE_STT must be auto, local or groq, got ${JSON.stringify(env.SCRIBE_STT)}`);
}

/** `owner/repo/file.gguf@revision`. All three parts are required: an
 *  unpinned revision is exactly what the default exists to avoid. */
function parakeetModel(env: NodeJS.ProcessEnv): ParakeetModel {
  const raw = env.SCRIBE_PARAKEET_MODEL?.trim();
  if (!raw) return { ...DEFAULT_PARAKEET_MODEL };
  const match = /^([^/@\s]+\/[^/@\s]+)\/([^@\s]+\.gguf)@([^@\s]+)$/.exec(raw);
  if (!match) {
    throw new Error(
      `SCRIBE_PARAKEET_MODEL must look like owner/repo/file.gguf@revision, got ${JSON.stringify(raw)}`,
    );
  }
  return { repo: match[1], file: match[2], revision: match[3] };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const engine = sttEngine(env);
  const localSttPort = num(env, "SCRIBE_LOCAL_STT_PORT", 4748);
  return {
    // "auto" still needs the key: it is the fallback while the local model
    // loads, and a lecture is the wrong time to find out there isn't one.
    groqApiKey:
      engine === "local" ? env.GROQ_API_KEY?.trim() || null : required(env, "GROQ_API_KEY"),
    anthropicApiKey: required(env, "ANTHROPIC_API_KEY"),
    sttEngine: engine,
    localSttPort,
    localSttUrl: `http://127.0.0.1:${localSttPort}`,
    localSttWsUrl: `ws://127.0.0.1:${localSttPort}/stream`,
    whisperModel: env.SCRIBE_LOCAL_MODEL?.trim() || "mlx-community/whisper-large-v3-turbo",
    parakeetModel: parakeetModel(env),
    streamEnabled: bool(env, "SCRIBE_STREAM", true),
    chunkSeconds: num(env, "SCRIBE_CHUNK_SECONDS", 20),
    summaryIntervalMinutes: num(env, "SCRIBE_SUMMARY_INTERVAL_MINUTES", 5),
    runningModel: env.SCRIBE_RUNNING_MODEL?.trim() || "claude-opus-5",
    finalModel: env.SCRIBE_FINAL_MODEL?.trim() || "claude-opus-5",
    keepAudio: bool(env, "SCRIBE_KEEP_AUDIO", true),
    port: num(env, "SCRIBE_PORT", 4747),
    language: env.SCRIBE_LANGUAGE?.trim() || "en",
    sessionsDir:
      env.SCRIBE_SESSIONS_DIR?.trim() ||
      path.join(os.homedir(), "scribe", "sessions"),
    // Resolved here so a relative path in .env cannot depend on the working
    // directory the server happened to start in.
    obsidianDir: env.SCRIBE_OBSIDIAN_VAULT?.trim()
      ? path.resolve(env.SCRIBE_OBSIDIAN_VAULT.trim())
      : null,
  };
}
