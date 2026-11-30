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

/** Audio at the very start of the recording a span may begin before the
 *  first stream did and still count as covered. The browser's first 100-300 ms go nowhere while the socket opens;
 *  without this chunk 0 of every recording would fall back. */
const LEADING_SLACK_MS = 1000;

/** A stretch of the recording one stream connection heard: from where it
 *  began to its commit horizon. */
interface Segment {
  from: number;
  to: number;
}

/**
 * Buffers committed words from the streaming sidecar and cuts them into
 * chunk-shaped lines. A word belongs to the span its startMs falls in.
 * A span is complete once the commit horizon has passed its endMs, and only
 * if the streams between them heard all of it: each connection's begin() and
 * its horizon mark a covered segment, and a span that crosses a gap between
 * segments (an outage, a server restart) gets null so the caller falls back.
 */
export class StreamLines {
  private words: StreamWord[] = [];
  private segments: Segment[] = [];
  /** The segment the live connection is extending; null between a reset()
   *  and the next begin(). */
  private open: Segment | null = null;
  private tentative = "";
  private takenThrough = 0;
  private prunedBefore = 0;
  private pending = new Set<Pending>();
  private setTimer: typeof setTimeout;

  constructor(opts: { now?: () => number; setTimer?: typeof setTimeout } = {}) {
    // Resolved lazily so fake timers installed after import still apply.
    this.setTimer = opts.setTimer ?? ((...a: Parameters<typeof setTimeout>) => setTimeout(...a)) as typeof setTimeout;
  }

  /** A new stream connection starts at fromMs of the recording. Closes any
   *  segment still open at its horizon. */
  begin(fromMs: number): void {
    this.open = { from: fromMs, to: fromMs };
    this.segments.push(this.open);
    this.tentative = "";
    this.settle();
  }

  apply(update: StreamUpdate): void {
    // Unit tests and any caller that never calls begin(): the stream started
    // with the recording.
    if (!this.open && this.segments.length === 0) this.begin(0);
    // Insert after any word with an equal or earlier start (stable, sorted).
    for (const word of update.committedWords) {
      let i = this.words.length;
      while (i > 0 && this.words[i - 1].startMs > word.startMs) i--;
      this.words.splice(i, 0, word);
    }
    this.tentative = update.tentative;
    // An update with no open segment (after reset, before begin) adds words
    // but extends no coverage: nothing says where that stream began.
    if (this.open && update.committedThroughMs > this.open.to) this.open.to = update.committedThroughMs;
    this.settle();
  }

  /** Stream lost: the open segment ends at its horizon (the loss point; what
   *  the sidecar held past it is gone), pending takes fall back, words stay. */
  reset(): void {
    this.open = null;
    this.tentative = "";
    for (const p of [...this.pending]) this.finish(p, null);
  }

  get live(): { committed: string; tentative: string } {
    return { committed: this.slice(this.takenThrough, Infinity), tentative: this.tentative };
  }

  take(startMs: number, endMs: number, waitMs: number): Promise<string | null> {
    // Words for a span below the prune floor are gone; null lets the caller fall back.
    if (startMs < this.prunedBefore) return Promise.resolve(null);
    const state = this.coverage(startMs, endMs);
    if (state === "covered") return Promise.resolve(this.complete(startMs, endMs));
    if (state === "gap") return Promise.resolve(null);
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

  /** Resolve every pending take whose span is now covered, or now never can be. */
  private settle(): void {
    for (const p of [...this.pending]) {
      const state = this.coverage(p.startMs, p.endMs);
      if (state === "covered") this.finish(p, this.slice(p.startMs, p.endMs));
      else if (state === "gap") this.finish(p, null);
    }
  }

  /** Whether the segments heard all of [startMs, endMs): "covered", "gap"
   *  (part of it was never heard and never will be) or "wait" (the open
   *  segment, or the next begin(), may still reach endMs). */
  private coverage(startMs: number, endMs: number): "covered" | "gap" | "wait" {
    const segs = [...this.segments].sort((a, b) => a.from - b.from);
    if (segs.length === 0) return "wait";
    let cursor = startMs;
    // Only at the start of the recording. A restored session's first stream
    // also opens late, but what it missed was heard by no one.
    if (segs[0].from > cursor && segs[0].from <= LEADING_SLACK_MS) cursor = segs[0].from;
    for (const seg of segs) {
      if (seg.from > cursor) break;
      if (seg.to > cursor) cursor = seg.to;
    }
    if (cursor >= endMs) return "covered";
    // The open segment began at or before the cursor: its horizon may still
    // reach endMs.
    if (this.open && this.open.from <= cursor) return "wait";
    // Between a reset and the next begin, which may pick up right here.
    if (!this.open && !segs.some((seg) => seg.from > cursor)) return "wait";
    return "gap";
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
