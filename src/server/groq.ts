import type { Config } from "./config.js";
import { RetryableError, withRetry } from "./retry.js";

const ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";

export interface TranscribeInput {
  audio: Buffer;
  /** Trailing transcript text, used to keep proper nouns stable across chunks. */
  prompt?: string;
  /** The course's glossary terms. Parakeet's whole-chunk decode biases on
   *  these instead of a prompt (its live stream ignores vocabulary); Groq and
   *  Whisper ignore them (the terms already lead the prompt). */
  vocabulary?: string[];
}

export function createGroqClient(config: Config) {
  const apiKey = config.groqApiKey;
  if (!apiKey) {
    // Only reachable with SCRIBE_STT=voicebox and no key. The chooser never
    // asks for a Groq client in that mode, so this is a wiring bug, not a
    // user error, and it should fail at start-up rather than mid-lecture.
    throw new Error("createGroqClient called without a GROQ_API_KEY");
  }

  async function once(input: TranscribeInput): Promise<string> {
    const form = new FormData();
    form.append(
      "file",
      new Blob(
        [
          // Buffer.buffer is typed ArrayBufferLike (it may be a SharedArrayBuffer);
          // Blob wants a real ArrayBuffer, so we assert. offset/length are required,
          // not cosmetic: Buffer is a view into a pooled allocation and rarely starts at 0.
          new Uint8Array(
            input.audio.buffer as ArrayBuffer,
            input.audio.byteOffset,
            input.audio.byteLength,
          ),
        ],
        { type: "audio/wav" },
      ),
      "chunk.wav",
    );
    form.append("model", MODEL);
    form.append("response_format", "json");
    form.append("temperature", "0");
    form.append("language", config.language);
    if (input.prompt) form.append("prompt", input.prompt);

    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });

    if (response.status === 429 || response.status >= 500) {
      const retryAfter = response.headers.get("retry-after");
      throw new RetryableError(
        `Groq responded ${response.status}`,
        retryAfter ? Number(retryAfter) * 1000 : undefined,
      );
    }
    if (!response.ok) {
      // Deliberately not including the response body: it can echo request
      // headers, and the Authorization header carries the key.
      throw new Error(`Groq rejected the request with ${response.status}`);
    }

    const body = (await response.json()) as { text?: string };
    return (body.text ?? "").trim();
  }

  return {
    async transcribe(input: TranscribeInput): Promise<string> {
      return withRetry(() => once(input), { attempts: 3, baseDelayMs: 1000 });
    },
  };
}
