import type { TranscriptLine } from "./transcript.js";
import type { RunningSummary } from "./claude.js";
import type { TranscriptFlag } from "./transcript-file.js";

export type ScribeEvent =
  | { type: "transcript"; line: TranscriptLine }
  | { type: "summary"; summary: RunningSummary }
  | {
      type: "status";
      failedChunks: number;
      /** Chunks dropped as Whisper silence artefacts. Not failures: nothing was lost. */
      silenceArtefacts: number;
      audioSeconds: number;
      estimatedCostUsd: number;
    }
  | { type: "final"; markdown: string }
  | { type: "flag"; flag: TranscriptFlag }
  /** The stream's text not yet cut into a line, plus its unsettled guess.
   *  Throttled by the relay to at most one every 250 ms. */
  | { type: "live"; committed: string; tentative: string };

export class EventBroker {
  private listeners = new Set<(event: ScribeEvent) => void>();
  private history: ScribeEvent[] = [];
  /** live events arrive several times a second for the whole lecture and
   *  each one supersedes the last, so only the newest is kept for replay. */
  private latestLive: ScribeEvent | null = null;
  /** After the final summary there is no live text: every word is in a line. */
  private finished = false;

  subscribe(listener: (event: ScribeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: ScribeEvent): void {
    if (event.type === "live") {
      // A trailing throttle timer can fire after stop; the words it carries
      // are already lines, and replaying them would show them twice.
      if (this.finished) return;
      this.latestLive = event;
    } else {
      if (event.type === "final") {
        this.finished = true;
        this.latestLive = null;
      }
      this.history.push(event);
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // A dead SSE connection must not stop the pipeline or the other tabs.
        console.error("[scribe] event listener failed:", error);
      }
    }
  }

  replay(listener: (event: ScribeEvent) => void): void {
    const events = this.latestLive ? [...this.history, this.latestLive] : this.history;
    for (const event of events) {
      try {
        listener(event);
      } catch (error) {
        console.error("[scribe] replay to listener failed:", error);
      }
    }
  }
}
