import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamLines, type StreamUpdate } from "../src/server/stream-lines";

const w = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });
const upd = (words: ReturnType<typeof w>[], through: number, extra: Partial<StreamUpdate> = {}): StreamUpdate => ({
  committedWords: words,
  committedThroughMs: through,
  tentative: "",
  ...extra,
});

describe("StreamLines", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("take resolves immediately when the horizon is already past endMs", async () => {
    const s = new StreamLines();
    s.apply(upd([w("hello", 100, 400), w("world.", 500, 900)], 20000));
    await expect(s.take(0, 20000, 5000)).resolves.toBe("hello world.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("take waits for a later update", async () => {
    const s = new StreamLines();
    s.apply(upd([w("one", 100, 300)], 10000));
    const p = s.take(0, 20000, 5000);
    await vi.advanceTimersByTimeAsync(2000);
    s.apply(upd([w("two", 15000, 15400)], 20000));
    await expect(p).resolves.toBe("one two");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("take returns null after waitMs", async () => {
    const s = new StreamLines();
    const p = s.take(0, 20000, 5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('take returns "" for a silent span once the horizon passes', async () => {
    const s = new StreamLines();
    const p = s.take(0, 20000, 5000);
    s.apply(upd([], 20000));
    await expect(p).resolves.toBe("");
  });

  it("straddling word goes to the line its start falls in", async () => {
    const s = new StreamLines();
    s.apply(upd([w("before", 19000, 19500), w("straddle", 19900, 20300), w("after", 20500, 21000)], 40000));
    await expect(s.take(0, 20000, 5000)).resolves.toBe("before straddle");
    await expect(s.take(20000, 40000, 5000)).resolves.toBe("after");
  });

  it("reset makes pending takes return null and keeps already-committed words", async () => {
    const s = new StreamLines();
    s.apply(upd([w("kept", 100, 300)], 5000));
    const p = s.take(0, 20000, 5000);
    s.reset();
    await expect(p).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(s.live.committed).toBe("kept");
  });

  it("apply after reset accepts a lower horizon", async () => {
    const s = new StreamLines();
    s.apply(upd([w("a", 100, 300)], 30000));
    s.reset();
    s.begin(30000);
    s.apply(upd([w("b", 31000, 31200)], 31500));
    const p = s.take(30000, 40000, 5000);
    s.apply(upd([w("c", 32000, 32100)], 40000));
    await expect(p).resolves.toBe("b c");
  });

  it("ignores a horizon that goes backwards (words still added)", async () => {
    const s = new StreamLines();
    s.apply(upd([w("a", 100, 300)], 30000));
    s.apply(upd([w("b", 400, 600)], 10000));
    await expect(s.take(0, 30000, 5000)).resolves.toBe("a b");
  });

  it("live.committed excludes words already taken", async () => {
    const s = new StreamLines();
    s.apply(upd([w("a", 100, 300), w("b", 21000, 21200)], 25000, { tentative: "tent" }));
    await s.take(0, 20000, 5000);
    expect(s.live).toEqual({ committed: "b", tentative: "tent" });
  });

  it("keeps words sorted when updates arrive out of order, and accepts final", async () => {
    const s = new StreamLines();
    s.apply(upd([w("late", 5000, 5200)], 6000));
    s.apply(upd([w("early", 100, 200)], 7000, { final: true } as Partial<StreamUpdate>));
    await expect(s.take(0, 7000, 5000)).resolves.toBe("early late");
  });

  it("resolves multiple pending takes each at its own horizon", async () => {
    const s = new StreamLines();
    const p1 = s.take(0, 20000, 5000);
    const p2 = s.take(20000, 40000, 5000);
    s.apply(upd([w("x", 100, 200), w("y", 21000, 21100)], 20000));
    await expect(p1).resolves.toBe("x");
    s.apply(upd([], 40000));
    await expect(p2).resolves.toBe("y");
  });

  it("a repeated take of an already-taken span returns null, not an empty line", async () => {
    const s = new StreamLines();
    s.apply(upd([w("a", 100, 300)], 20000));
    await expect(s.take(0, 20000, 5000)).resolves.toBe("a");
    await expect(s.take(0, 20000, 5000)).resolves.toBeNull();
  });

  it("an older span taken after a newer one returns null", async () => {
    const s = new StreamLines();
    s.apply(upd([w("a", 100, 300), w("b", 21000, 21200)], 40000));
    await expect(s.take(20000, 40000, 5000)).resolves.toBe("b");
    await expect(s.take(0, 20000, 5000)).resolves.toBeNull();
  });

  it("a newer take resolving does not prune words an older pending take needs", async () => {
    const s = new StreamLines();
    const older = s.take(0, 40000, 5000);
    const newer = s.take(20000, 30000, 5000);
    s.apply(upd([w("x", 100, 200), w("y", 21000, 21100)], 30000));
    await expect(newer).resolves.toBe("y");
    s.apply(upd([], 40000));
    await expect(older).resolves.toBe("x y");
  });

  describe("coverage", () => {
    it("a restored session's fresh stream that opens mid-chunk sends that chunk to the fallback", async () => {
      // Server restarted at 20 s, browser reopened the stream at 28.8 s.
      const s = new StreamLines();
      s.begin(28800);
      s.apply(upd([w("Yeah,", 30100, 30400)], 31000));
      await expect(s.take(15000, 30000, 5000)).resolves.toBeNull();
    });

    it("a pending take whose span the new stream cannot cover returns null at begin", async () => {
      const s = new StreamLines();
      const p = s.take(15000, 30000, 5000);
      s.begin(28800);
      await expect(p).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a reset mid-chunk leaves a gap: the straddling chunk falls back", async () => {
      const s = new StreamLines();
      s.begin(0);
      s.apply(upd([w("before", 21000, 21400)], 22000));
      s.reset();
      s.begin(26000);
      s.apply(upd([w("after", 27000, 27400)], 41000));
      await expect(s.take(20000, 40000, 5000)).resolves.toBeNull();
    });

    it("a chunk wholly after the gap still comes off the stream", async () => {
      const s = new StreamLines();
      s.begin(0);
      s.apply(upd([w("before", 1000, 1400)], 22000));
      s.reset();
      s.begin(26000);
      s.apply(upd([w("after", 41000, 41400)], 61000));
      await expect(s.take(40000, 60000, 5000)).resolves.toBe("after");
    });

    it("a chunk wholly before the loss point still comes off the stream", async () => {
      const s = new StreamLines();
      s.begin(0);
      s.apply(upd([w("one", 1000, 1400)], 22000));
      s.reset();
      s.begin(26000);
      await expect(s.take(0, 20000, 5000)).resolves.toBe("one");
    });

    it("allows up to a second of leading slack before the first stream begins", async () => {
      const s = new StreamLines();
      s.begin(300); // the socket took 300 ms to open
      s.apply(upd([w("hi", 500, 800)], 20000));
      await expect(s.take(0, 20000, 5000)).resolves.toBe("hi");
    });

    it("slack does not cover a restored session's first segment", async () => {
      // Restored at 20 s; the browser's stream reopened 300 ms later. That
      // 300 ms was never heard by anyone, so the chunk falls back.
      const s = new StreamLines();
      s.begin(20300);
      s.apply(upd([w("hi", 20500, 20800)], 40000));
      await expect(s.take(20000, 40000, 5000)).resolves.toBeNull();
    });

    it("more than a second of leading slack falls back", async () => {
      const s = new StreamLines();
      s.begin(1500);
      s.apply(upd([w("hi", 1600, 1800)], 20000));
      await expect(s.take(0, 20000, 5000)).resolves.toBeNull();
    });

    it("a clean reconnect that picks up where the last stream committed is contiguous", async () => {
      const s = new StreamLines();
      s.begin(0);
      s.apply(upd([w("a", 1000, 1200)], 25000));
      s.begin(25000); // previous stream finished cleanly at 25 s
      s.apply(upd([w("b", 26000, 26200)], 40000));
      await expect(s.take(20000, 40000, 5000)).resolves.toBe("b");
    });

    it("a reconnect inside the finish window (no final reply) sends the tail chunk to the fallback", async () => {
      const s = new StreamLines();
      s.begin(0);
      s.apply(upd([w("a", 1000, 1200)], 18000));
      const p = s.take(0, 20000, 5000);
      // Finish sent, browser reconnected before the final reply: the relay
      // resets and begins the new stream at the recording position.
      s.reset();
      s.begin(20500);
      await expect(p).resolves.toBeNull();
      await expect(s.take(0, 20000, 5000)).resolves.toBeNull();
    });
  });

  it("a take after an earlier timeout still gets the words", async () => {
    const s = new StreamLines();
    const first = s.take(0, 20000, 5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(first).resolves.toBeNull();
    s.apply(upd([w("a", 100, 300)], 20000));
    await expect(s.take(0, 20000, 5000)).resolves.toBe("a");
  });
});
