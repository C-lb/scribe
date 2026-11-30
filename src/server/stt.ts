import type { Config } from "./config.js";
import type { TranscribeInput } from "./groq.js";
import { LocalSttUnavailable, localLabel } from "./local-stt.js";
import type { Engine } from "./engine.js";

export interface Transcriber {
  transcribe(input: TranscribeInput): Promise<string>;
}

/** What createTranscriber returns: the per-chunk router plus the stream's fallback. */
export interface SttRouter extends Transcriber {
  /**
   * For a chunk the Parakeet stream did not cover in time. Groq when a key
   * is set (the local sidecar may be the thing that just died) and
   * SCRIBE_STT is not "local", otherwise whichever local sidecar is current.
   */
  fallback(input: TranscribeInput): Promise<string>;
  /** Engine that handled the most recent chunk, or null before the first. */
  lastEngine(): SttResolved | null;
}

export interface SttDeps {
  /** null when SCRIBE_STT=local and no Groq key was given. */
  groq: Transcriber | null;
  /** Whichever local sidecar is current; engine.ts swaps what is behind it. */
  local: Transcriber;
  /** The engine picker's choice, read per chunk. Absent, it follows
   *  SCRIBE_STT alone with Whisper as the local engine, as before. */
  current?: () => Engine;
  log?: (message: string) => void;
}

/** Which engine actually transcribed the last chunk. */
export type SttResolved = "groq" | "local";

/**
 * Routes each chunk. The picked engine comes first: "groq" goes straight to
 * Groq. "whisper" and "parakeet" go to the local sidecar, and SCRIBE_STT
 * then says what happens when it can't take the chunk.
 *
 * "auto" tries the local sidecar first every time. Only "unavailable" (sidecar
 * not running, or still loading its model) sends the chunk to Groq: the check
 * costs microseconds, and doing it per chunk means the first minute of a
 * lecture goes to the cloud while the model loads and the rest comes home
 * without a restart. Any other local failure propagates, because session.ts
 * already counts a failed chunk and carries on, and quietly re-sending audio
 * to the cloud after a real local error is not this file's call to make.
 */
export function createTranscriber(config: Pick<Config, "sttEngine">, deps: SttDeps): SttRouter {
  const log = deps.log ?? ((m: string) => console.info(`[scribe] ${m}`));
  const current = deps.current ?? ((): Engine => (config.sttEngine === "groq" ? "groq" : "whisper"));
  let last: SttResolved | null = null;
  let lastLocal: Engine | null = null;
  let announcedFallback = false;

  function requireGroq(label: string): Transcriber {
    if (!deps.groq) {
      throw new Error(`${label} is unavailable and no GROQ_API_KEY is set to fall back to`);
    }
    return deps.groq;
  }

  async function transcribe(input: TranscribeInput): Promise<string> {
    const engine = current();
    if (engine === "groq") {
      // engine.ts never offers groq under SCRIBE_STT=local; this is the
      // backstop, so no path through the picker can ship audio off the Mac.
      if (config.sttEngine === "local") throw new Error("Groq is the chosen engine but SCRIBE_STT=local keeps audio on this Mac");
      if (!deps.groq) throw new Error("Groq is the chosen engine but no GROQ_API_KEY is set");
      last = "groq";
      return deps.groq.transcribe(input);
    }
    const label = localLabel(engine);
    switch (config.sttEngine) {
      case "groq": {
        // engine.ts pins the choice to groq under SCRIBE_STT=groq, so this
        // only runs without a picker.
        last = "groq";
        return requireGroq(label).transcribe(input);
      }
      case "local": {
        last = "local";
        return deps.local.transcribe(input);
      }
      case "auto": {
        try {
          const text = await deps.local.transcribe(input);
          if (last !== "local" || lastLocal !== engine) log(`transcribing with ${label}`);
          last = "local";
          lastLocal = engine;
          announcedFallback = false;
          return text;
        } catch (error) {
          if (!(error instanceof LocalSttUnavailable)) throw error;
          const groq = requireGroq(label);
          if (!announcedFallback) {
            log(`${error.message}; transcribing through Groq`);
            announcedFallback = true;
          }
          last = "groq";
          return groq.transcribe(input);
        }
      }
    }
  }

  async function fallback(input: TranscribeInput): Promise<string> {
    // SCRIBE_STT=local means audio never leaves the machine, key or no key.
    if (deps.groq && config.sttEngine !== "local") {
      last = "groq";
      return deps.groq.transcribe(input);
    }
    last = "local";
    return deps.local.transcribe(input);
  }

  return {
    transcribe,
    fallback,
    lastEngine: (): SttResolved | null => last,
  };
}
