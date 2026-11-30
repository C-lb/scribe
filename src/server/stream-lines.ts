export interface StreamWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface StreamUpdate {
  committedWords: StreamWord[];
  committedThroughMs: number;
  tentative: string;
}

interface Pending {
  startMs: number;
  endMs: number;
  resolve: (text: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Buffers committed words from the streaming sidecar and cuts them into
 * chunk-shaped lines. A word belongs to the span its startMs falls in.
 * A span is complete once the commit horizon has passed its endMs.
 */
export class StreamLines {
  private words: StreamWord[] = [];
  private horizon = -Infinity;
  private tentative = "";
  private takenThrough = 0;
  private prunedBefore = 0;
  private pending = new Set<Pending>();
  private setTimer: typeof setTimeout;

  constructor(opts: { now?: () => number; setTimer?: typeof setTimeout } = {}) {
    // Resolved lazily so fake timers installed after import still apply.
    this.setTimer = opts.setTimer ?? ((...a: Parameters<typeof setTimeout>) => setTimeout(...a)) as typeof setTimeout;
  }

  apply(update: StreamUpdate): void {
    // Insert after any word with an equal or earlier start (stable, sorted).
    for (const word of update.committedWords) {
      let i = this.words.length;
      while (i > 0 && this.words[i - 1].startMs > word.startMs) i--;
      this.words.splice(i, 0, word);
    }
    this.tentative = update.tentative;
    if (update.committedThroughMs > this.horizon) this.horizon = update.committedThroughMs;
    for (const p of [...this.pending]) {
      if (this.horizon >= p.endMs) this.finish(p, this.slice(p.startMs, p.endMs));
    }
  }

  /** Stream lost: forget the horizon (a new stream may restart lower), keep words. */
  reset(): void {
    this.horizon = -Infinity;
    this.tentative = "";
    for (const p of [...this.pending]) this.finish(p, null);
  }

  get live(): { committed: string; tentative: string } {
    return { committed: this.slice(this.takenThrough, Infinity), tentative: this.tentative };
  }

  take(startMs: number, endMs: number, waitMs: number): Promise<string | null> {
    // Words for a span below the prune floor are gone; null lets the caller fall back.
    if (startMs < this.prunedBefore) return Promise.resolve(null);
    if (this.horizon >= endMs) return Promise.resolve(this.complete(startMs, endMs));
    return new Promise((resolve) => {
      const p: Pending = {
        startMs,
        endMs,
        resolve,
        timer: this.setTimer(() => this.finish(p, null), waitMs),
      };
      this.pending.add(p);
    });
  }

  private finish(p: Pending, text: string | null): void {
    clearTimeout(p.timer);
    this.pending.delete(p);
    p.resolve(text === null ? null : this.complete(p.startMs, p.endMs, text));
  }

  private complete(startMs: number, endMs: number, text = this.slice(startMs, endMs)): string {
    if (endMs > this.takenThrough) this.takenThrough = endMs;
    // Prune only what no pending or future in-order take needs.
    let floor = this.takenThrough;
    for (const p of this.pending) floor = Math.min(floor, p.startMs);
    if (floor > this.prunedBefore) this.prunedBefore = floor;
    this.words = this.words.filter((w) => w.startMs >= floor);
    return text;
  }

  private slice(startMs: number, endMs: number): string {
    return this.words
      .filter((w) => w.startMs >= startMs && w.startMs < endMs)
      .map((w) => w.text)
      .join(" ");
  }
}
