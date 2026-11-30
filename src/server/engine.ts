import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile as writeFileAsync } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";
import { createGroqClient } from "./groq.js";
import {
  createLocalSttClient,
  createLocalSttSidecar,
  TRANSCRIBE_LIBRARY_PATH,
  type LocalKind,
  type Sidecar,
} from "./local-stt.js";
import { createTranscriber, type SttRouter } from "./stt.js";

/**
 * The engine picker: which of Parakeet, Whisper or Groq transcribes, and the
 * one local sidecar that choice needs. 8 GB cannot hold both models next to
 * Chrome, so switching stops the running sidecar and waits for it to exit
 * before the other starts on the same port.
 */

export type Engine = "parakeet" | "whisper" | "groq";

export const ENGINES: readonly Engine[] = ["parakeet", "whisper", "groq"];

export interface EngineOption {
  id: Engine;
  available: boolean;
  reason?: string;
}

/** A recording is live; the engine it started with stays until it stops. */
export class EngineLocked extends Error {
  constructor() {
    super("the engine cannot change while a recording is live");
    this.name = "EngineLocked";
  }
}

/** Not an engine, or one this machine cannot run right now. */
export class EngineUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineUnavailable";
  }
}

export interface EngineDeps {
  config: Config;
  /** True while any session is recording. */
  sessionsLive: () => boolean;
  sidecarFor?: (kind: LocalKind) => Sidecar;
  /** Whether a file exists; decides if Parakeet's library is built. */
  exists?: (p: string) => boolean;
  /** engine.json's text, or null when there is none. */
  readFile?: (p: string) => string | null;
  writeFile?: (p: string, data: string) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * The running sidecar as the readout shows it. "starting" is a sidecar that
 * has been spawned but does not answer /health yet (uv resolving, Python
 * importing); "stopped" is one that is not running at all.
 */
export type SidecarState = "starting" | "loading" | "ready" | "error" | "stopped";

export interface SidecarReport {
  state: SidecarState;
  /** Its own phys_footprint, from /health; null when it does not answer. */
  footprintMb: number | null;
  /** Parakeet's gap between audio received and the commit horizon; null
   *  from Whisper, which has no stream. */
  behindMs: number | null;
}

export interface EngineManager {
  current(): Engine;
  /** The current engine's sidecar, or null on Groq, which runs nothing. */
  sidecar(): Promise<SidecarReport | null>;
  /** Parakeet's live stream is on: Tasks 6-8 open the WebSocket only then. */
  streaming(): boolean;
  options(): EngineOption[];
  set(engine: Engine): Promise<void>;
  /**
   * Holds the engine still while a session is being created, so a switch
   * cannot land between the session reading current() and it going live.
   * Returns a release function, or null while a switch is in flight (the
   * caller should refuse the session start). A switch requested while any
   * hold is out throws EngineLocked.
   */
  reserve(): (() => void) | null;
  /** Starts the current engine's sidecar, if it has one. */
  start(): void;
  /** Stops whichever sidecar is running and waits for it to exit. */
  stop(): Promise<void>;
  transcriber: SttRouter;
  /** One chunk through the Parakeet sidecar's /transcribe, which honours
   *  vocabulary where its stream does not. Rejects when Parakeet is not the
   *  current engine. Never Groq. */
  redecode(input: { audio: Buffer; vocabulary?: string[] }, signal?: AbortSignal): Promise<string>;
}

/** Beside the sessions folder, not in it: the library code treats every
 *  folder entry in sessionsDir as a candidate session. */
export function engineFilePath(config: Pick<Config, "sessionsDir">): string {
  return path.join(path.dirname(config.sessionsDir), "engine.json");
}

function isEngine(value: unknown): value is Engine {
  return typeof value === "string" && (ENGINES as readonly string[]).includes(value);
}

function readSaved(p: string, readFile: (p: string) => string | null): Engine | null {
  try {
    const raw = readFile(p);
    if (raw === null) return null;
    const engine = (JSON.parse(raw) as { engine?: unknown }).engine;
    return isEngine(engine) ? engine : null;
  } catch {
    // A corrupt engine.json is a lost preference, not a reason to refuse to start.
    return null;
  }
}

function defaultReadFile(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function defaultWriteFile(p: string, data: string): Promise<void> {
  await mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  await writeFileAsync(tmp, data, "utf8");
  await rename(tmp, p);
}

export function createEngine(deps: EngineDeps): EngineManager {
  const { config, sessionsLive } = deps;
  const log = deps.log ?? ((m: string) => console.info(`[scribe] ${m}`));
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? defaultReadFile;
  const writeFile = deps.writeFile ?? defaultWriteFile;
  const file = engineFilePath(config);

  const sidecars = new Map<LocalKind, Sidecar>();
  const sidecarFor = (kind: LocalKind): Sidecar => {
    let sidecar = sidecars.get(kind);
    if (!sidecar) {
      sidecar = deps.sidecarFor ? deps.sidecarFor(kind) : createLocalSttSidecar(kind, config, { log });
      sidecars.set(kind, sidecar);
    }
    return sidecar;
  };

  function options(): EngineOption[] {
    const forcedGroq = config.sttEngine === "groq";
    const libraryBuilt = exists(TRANSCRIBE_LIBRARY_PATH);
    const parakeet: EngineOption = forcedGroq
      ? { id: "parakeet", available: false, reason: "SCRIBE_STT=groq runs nothing locally" }
      : libraryBuilt
        ? { id: "parakeet", available: true }
        : {
            id: "parakeet",
            available: false,
            reason: "transcribe.cpp is not built; run stt/build_transcribe.sh",
          };
    const whisper: EngineOption = forcedGroq
      ? { id: "whisper", available: false, reason: "SCRIBE_STT=groq runs nothing locally" }
      : { id: "whisper", available: true };
    // SCRIBE_STT=local means audio never leaves the machine, key or no key.
    const groq: EngineOption =
      config.sttEngine === "local"
        ? { id: "groq", available: false, reason: "SCRIBE_STT=local keeps audio on this Mac" }
        : config.groqApiKey
          ? { id: "groq", available: true }
          : { id: "groq", available: false, reason: "no GROQ_API_KEY is set" };
    return [parakeet, whisper, groq];
  }

  function initial(): Engine {
    if (config.sttEngine === "groq") return "groq";
    const available = new Set(options().filter((o) => o.available).map((o) => o.id));
    const saved = readSaved(file, readFile);
    // A saved choice that is no longer on offer (groq under SCRIBE_STT=local,
    // parakeet with the library gone) is ignored, not honoured.
    if (saved && available.has(saved)) return saved;
    return available.has("parakeet") ? "parakeet" : "whisper";
  }

  let chosen = initial();
  /** The last answer from the running sidecar, kept so a /health that
   *  times out mid-decode does not wipe the readout. Cleared on a switch and
   *  whenever the sidecar is found stopped, so it only ever describes the
   *  process that is running now. */
  let lastGood: { engine: LocalKind; report: SidecarReport } | null = null;
  let started = false;
  // Switches run one at a time, so two quick PUTs cannot interleave a stop
  // and a start and leave two sidecars fighting over the port.
  let switching: Promise<void> = Promise.resolve();
  /** Accepted set() calls whose swap has not finished. */
  let inFlight = 0;
  /** Session starts in progress (see reserve()). */
  let holds = 0;
  const locked = () => holds > 0 || sessionsLive();

  const isLocal = (e: Engine): e is LocalKind => e !== "groq";

  async function swap(next: Engine): Promise<void> {
    // Checked again here, not only in set(): a queued switch runs after the
    // one ahead of it, and a session may have gone live in between.
    if (locked()) throw new EngineLocked();
    if (next !== chosen) {
      const previous = chosen;
      if (isLocal(previous)) await sidecarFor(previous).stop();
      lastGood = null;
      chosen = next;
      if (started && isLocal(next)) sidecarFor(next).start();
      log(`speech-to-text switched to ${engineLabel(next)}`);
    } else if (started && isLocal(next) && !sidecarFor(next).running()) {
      // Picking the engine already chosen brings back a sidecar that died
      // and is not coming back on its own.
      sidecarFor(next).start();
      log(`${engineLabel(next)} was not running; starting it`);
    }
    try {
      await writeFile(file, `${JSON.stringify({ engine: next })}\n`);
    } catch (error) {
      log(`could not save the engine choice to ${file}: ${(error as Error).message}`);
    }
  }

  function set(next: Engine): Promise<void> {
    if (!isEngine(next)) {
      return Promise.reject(new EngineUnavailable(`unknown engine ${JSON.stringify(next)}`));
    }
    if (locked()) return Promise.reject(new EngineLocked());
    const option = options().find((o) => o.id === next)!;
    if (!option.available) {
      return Promise.reject(new EngineUnavailable(`${next} is unavailable: ${option.reason}`));
    }
    inFlight += 1;
    const run = switching.then(() => swap(next)).finally(() => {
      inFlight -= 1;
    });
    switching = run.catch(() => {});
    return run;
  }

  function reserve(): (() => void) | null {
    if (inFlight > 0) return null;
    holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holds -= 1;
    };
  }

  const clients: Record<LocalKind, ReturnType<typeof createLocalSttClient>> = {
    whisper: createLocalSttClient(config, "whisper"),
    parakeet: createLocalSttClient(config, "parakeet"),
  };
  const current = () => chosen;

  const transcriber = createTranscriber(config, {
    groq: config.groqApiKey ? createGroqClient(config) : null,
    local: {
      transcribe: (input) => {
        const engine = current();
        // stt.ts never asks for local while Groq is chosen.
        return clients[isLocal(engine) ? engine : "whisper"].transcribe(input);
      },
    },
    current,
    log,
  });

  async function sidecar(): Promise<SidecarReport | null> {
    const engine = current();
    if (!isLocal(engine)) return null;
    const health = await clients[engine].health();
    // Asked after the fetch, so a sidecar that exits mid-request reads as
    // stopped rather than starting.
    if (!health) {
      if (!sidecarFor(engine).running()) {
        lastGood = null;
        return { state: "stopped", footprintMb: null, behindMs: null };
      }
      // Running but not answering: still starting if it has never answered,
      // otherwise busy, and its last reading still stands.
      if (lastGood && lastGood.engine === engine && current() === engine) return lastGood.report;
      return { state: "starting", footprintMb: null, behindMs: null };
    }
    const state: SidecarState =
      health.state ?? (health.error ? "error" : health.ready === true ? "ready" : "loading");
    const report: SidecarReport = {
      state,
      footprintMb: typeof health.footprintMb === "number" ? health.footprintMb : null,
      behindMs: typeof health.behindMs === "number" ? health.behindMs : null,
    };
    // Only a switch can change current() between the fetch and here; a
    // reading taken across one belongs to neither sidecar.
    if (current() === engine) lastGood = { engine, report };
    return report;
  }

  return {
    current,
    sidecar,
    streaming: () => chosen === "parakeet" && config.streamEnabled,
    options,
    set,
    reserve,
    start() {
      started = true;
      if (isLocal(chosen)) sidecarFor(chosen).start();
    },
    async stop() {
      started = false;
      await Promise.all([...sidecars.values()].map((s) => s.stop()));
    },
    transcriber,
    redecode(input, signal) {
      if (chosen !== "parakeet") return Promise.reject(new Error(`re-decode needs Parakeet, not ${chosen}`));
      return clients.parakeet.redecode(input, signal);
    },
  };
}

/** For log lines and the start-up banner. */
export function engineLabel(engine: Engine): string {
  switch (engine) {
    case "parakeet":
      return "local Parakeet";
    case "whisper":
      return "local Whisper";
    case "groq":
      return "Groq (cloud)";
  }
}
