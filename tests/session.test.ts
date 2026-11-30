import { describe, it, expect, vi } from "vitest";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Session } from "../src/server/session.js";
import type { SessionDeps } from "../src/server/session.js";
import type { ScribeEvent } from "../src/server/events.js";
import { testConfig, okDeps } from "./fixtures.js";
import { StreamLines } from "../src/server/stream-lines.js";

const chunk = (index: number) => ({
  index,
  startMs: (index - 1) * 20_000,
  endMs: index * 20_000,
  audio: Buffer.from("fake wav"),
});

// Interval defaults to 0 so a running summary fires on the very first chunk
// without needing tests to fast-forward a clock.
async function makeSession(depsOverrides: Partial<SessionDeps> = {}) {
  const config = await testConfig({ SCRIBE_SUMMARY_INTERVAL_MINUTES: "0" });
  const deps = { ...okDeps(), ...depsOverrides };
  const session = await Session.create(config, deps);
  return { session, dir: session.dir };
}

describe("Session", () => {
  it("transcribes a chunk and publishes a transcript event", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    const seen: ScribeEvent[] = [];
    session.events.subscribe((e) => seen.push(e));

    await session.ingestChunk(chunk(1));

    const line = seen.find((e) => e.type === "transcript");
    expect(line).toBeDefined();
    expect(line!.type === "transcript" && line!.line.text).toBe("hello world");
  });

  it("passes the previous transcript tail to Groq as a bias prompt", async () => {
    const deps = okDeps();
    const session = await Session.create(await testConfig(), deps);

    await session.ingestChunk(chunk(1));
    await session.ingestChunk(chunk(2));

    expect(deps.transcribe.mock.calls[0][0].prompt).toBeUndefined();
    expect(deps.transcribe.mock.calls[1][0].prompt).toContain("hello world");
  });

  it("records an inaudible marker when transcription fails, and keeps going", async () => {
    const deps = okDeps();
    deps.transcribe
      .mockRejectedValueOnce(new Error("groq down"))
      .mockResolvedValue("recovered");

    const session = await Session.create(await testConfig(), deps);
    await expect(session.ingestChunk(chunk(1))).resolves.toBeUndefined();
    await session.ingestChunk(chunk(2));

    const markdown = await readFile(path.join(session.dir, "transcript.md"), "utf8");
    expect(markdown).toContain("[inaudible ~00:00]");
    expect(markdown).toContain("recovered");
  });

  it("writes the audio chunk to disk", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    const written = await readFile(path.join(session.dir, "audio", "0001.wav"));
    expect(written.toString()).toBe("fake wav");
  });

  it("skips writing audio when keepAudio is false", async () => {
    const config = await testConfig({ SCRIBE_KEEP_AUDIO: "false" });
    const session = await Session.create(config, okDeps());
    await session.ingestChunk(chunk(1));
    await expect(
      readFile(path.join(session.dir, "audio", "0001.wav")),
    ).rejects.toThrow();
  });

  it("does not run a running summary before the interval has elapsed", async () => {
    const deps = okDeps();
    const session = await Session.create(await testConfig(), deps);
    await session.ingestChunk(chunk(1));
    expect(deps.running).not.toHaveBeenCalled();
  });

  it("runs a running summary once the interval has elapsed", async () => {
    const deps = okDeps();
    let clock = 0;
    const session = await Session.create(await testConfig(), {
      ...deps,
      now: () => clock,
    });

    await session.ingestChunk(chunk(1));
    clock = 6 * 60 * 1000;
    await session.ingestChunk(chunk(2));

    expect(deps.running).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous summary and keeps recording when a summary fails", async () => {
    const deps = okDeps();
    deps.running.mockRejectedValue(new Error("claude down"));
    let clock = 0;
    const session = await Session.create(await testConfig(), {
      ...deps,
      now: () => clock,
    });

    await session.ingestChunk(chunk(1));
    clock = 6 * 60 * 1000;
    await expect(session.ingestChunk(chunk(2))).resolves.toBeUndefined();

    const markdown = await readFile(path.join(session.dir, "transcript.md"), "utf8");
    expect(markdown).toContain("hello world");
  });

  it("writes summary.md and meta.json on stop", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    const markdown = await session.stop();

    expect(markdown).toBe("# Notes");
    expect(await readFile(path.join(session.dir, "summary.md"), "utf8")).toContain("# Notes");

    const meta = JSON.parse(await readFile(path.join(session.dir, "meta.json"), "utf8"));
    expect(meta.audioSeconds).toBeCloseTo(20, 1);
    expect(meta.runningModel).toBe("claude-opus-5");
  });

  it("never puts the audio buffer into a published transcript line", async () => {
    // Spreading the chunk input into Transcript.record would ship ~640KB of
    // WAV to the browser inside every SSE frame.
    const session = await Session.create(await testConfig(), okDeps());
    const seen: ScribeEvent[] = [];
    session.events.subscribe((e) => seen.push(e));

    await session.ingestChunk(chunk(1));

    const event = seen.find((e) => e.type === "transcript")!;
    expect(Object.keys(event.type === "transcript" ? event.line : {})).toEqual(
      ["index", "startMs", "endMs", "text", "failed"],
    );
  });

  it("never writes an API key into meta.json", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    await session.stop();
    const meta = await readFile(path.join(session.dir, "meta.json"), "utf8");
    expect(meta).not.toContain("gsk_test");
    expect(meta).not.toContain("sk-ant-test");
  });

  it("writes the running summary to disk so a failed final summary still has something to show", async () => {
    const { session, dir } = await makeSession({
      running: vi.fn().mockResolvedValue({
        topics: ["Raft"], keyPoints: [], definitions: [], flagged: [], openQuestions: [],
      }),
      final: vi.fn().mockRejectedValue(new Error("overloaded")),
    });

    await session.ingestChunk({ index: 1, startMs: 0, endMs: 20_000, audio: Buffer.from("wav") });
    await session.stop();

    const saved = JSON.parse(await readFile(path.join(dir, "running-summary.json"), "utf8"));
    expect(saved.topics).toEqual(["Raft"]);
  });

  it("reports that it is recording until stop resolves", async () => {
    const { session } = await makeSession();
    expect(session.isRecording).toBe(true);
    await session.stop();
    expect(session.isRecording).toBe(false);
  });

  it("resolves a flag to the chunk recording at that timestamp and persists it", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    const flag = session.flag(12_000);
    expect(flag).toEqual({ atMs: 12_000, chunkIndex: 1 });

    // flag() persists fire-and-forget (`void this.persist()`), so wait for
    // the write to land before reading it back.
    await vi.waitFor(async () => {
      const saved = JSON.parse(
        await readFile(path.join(session.dir, "transcript.json"), "utf8"),
      );
      expect(saved.flags).toEqual([{ atMs: 12_000, chunkIndex: 1 }]);
    });
  });

  it("leaves chunkIndex null for a flag with no line covering that timestamp yet", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    const flag = session.flag(5_000);
    expect(flag.chunkIndex).toBeNull();
  });

  it("backfills chunkIndex once the chunk covering an earlier flag's timestamp is transcribed", async () => {
    // The common case: a flag marks "right now", and the chunk covering that
    // moment is still being recorded, so it has no line to resolve against
    // yet. Flag first, transcribe after.
    const session = await Session.create(await testConfig(), okDeps());
    const flag = session.flag(12_000);
    expect(flag.chunkIndex).toBeNull();

    await session.ingestChunk(chunk(1));

    // flag() persists fire-and-forget, but processChunk's own persist() is
    // awaited inside ingestChunk, so no extra tick is needed here.
    const saved = JSON.parse(
      await readFile(path.join(session.dir, "transcript.json"), "utf8"),
    );
    expect(saved.flags).toEqual([{ atMs: 12_000, chunkIndex: 1 }]);
  });

  it("does not backfill a flag whose timestamp falls outside the chunk that just landed", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    const flag = session.flag(25_000);
    await session.ingestChunk(chunk(1)); // covers 0-20,000ms only
    const saved = JSON.parse(
      await readFile(path.join(session.dir, "transcript.json"), "utf8"),
    );
    expect(saved.flags).toEqual([{ atMs: 25_000, chunkIndex: null }]);
    expect(flag.chunkIndex).toBeNull();
  });

  it("quotes the real transcript line rather than the placeholder once a flag backfills", async () => {
    const session = await Session.create(await testConfig(), {
      ...okDeps(),
      transcribe: vi.fn().mockResolvedValue("what the lecturer actually said"),
    });

    session.flag(12_000);
    await session.ingestChunk(chunk(1));
    await session.stop();

    const markdown = await readFile(path.join(session.dir, "summary.md"), "utf8");
    expect(markdown).toContain("## Marked in the room");
    expect(markdown).toContain("what the lecturer actually said");
    expect(markdown).not.toContain("no transcript line at this moment");
  });

  it("keeps a flag dropped immediately before stop in transcript.json once stop returns", async () => {
    // flag() and stop() both persist through the same `this.queue` chain now
    // rather than each firing its own write, so a flag with no await between
    // it and stop() must still land on disk rather than losing a race
    // between two writers hitting transcript.json's one fixed temp path.
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    session.flag(12_000);
    await session.stop();

    const saved = JSON.parse(
      await readFile(path.join(session.dir, "transcript.json"), "utf8"),
    );
    expect(saved.flags).toEqual([{ atMs: 12_000, chunkIndex: 1 }]);
  });

  it("appends a Marked in the room section to summary.md when the session has flags", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    session.flag(12_000);
    await session.stop();

    const markdown = await readFile(path.join(session.dir, "summary.md"), "utf8");
    expect(markdown).toContain("## Marked in the room");
    expect(markdown).toContain("**00:12**");
  });

  it("gets no Marked in the room heading at all when the session has no flags", async () => {
    const session = await Session.create(await testConfig(), okDeps());
    await session.ingestChunk(chunk(1));
    await session.stop();

    const markdown = await readFile(path.join(session.dir, "summary.md"), "utf8");
    expect(markdown).not.toContain("Marked in the room");
  });

  it("puts the glossary in front of the bias prompt and corrects drift", async () => {
    const prompts: (string | undefined)[] = [];
    const config = await testConfig();
    const session = await Session.create(config, {
      ...okDeps(),
      transcribe: async ({ prompt }) => {
        prompts.push(prompt);
        return "makes RAF tolerant";
      },
    }, ["Raft"]);

    await session.ingestChunk(chunk(1));
    await session.ingestChunk(chunk(2));

    expect(prompts[0]).toBe("Raft.");
    // The second prompt carries the corrected tail, never the drifted one.
    expect(prompts[1]).toContain("Raft");
    expect(prompts[1]).not.toContain("RAF ");
  });
  // Critical A from the whole-branch review. Proven first with EACCES on
  // transcript.md; a directory in its place is the same failure (EISDIR) and
  // needs no chmod, which root would ignore anyway.
  it("keeps transcribing later chunks after a persist failure, and still stops cleanly", async () => {
    const deps = okDeps();
    const session = await Session.create(await testConfig(), deps);

    // transcript.md cannot be written from here on: exactly what a full disk
    // or a permissions change mid-lecture looks like to Transcript.flush().
    await mkdir(path.join(session.dir, "transcript.md"), { recursive: true });

    await session.ingestChunk(chunk(1));
    // A flag puts its own persist() on the same queue, and that one is not
    // wrapped in processChunk's catch: on the old code its rejection was
    // stored straight back into this.queue and every later .then() skipped
    // its work, so the recording went dead while the browser kept getting
    // its 202s.
    session.flag(1_000);
    await session.ingestChunk(chunk(2));
    await session.ingestChunk(chunk(3));

    expect(deps.transcribe).toHaveBeenCalledTimes(3);

    // And stop() used to throw before writing any of these.
    await expect(session.stop()).resolves.toBeTypeOf("string");
    const state = JSON.parse(await readFile(path.join(session.dir, "session.json"), "utf8"));
    expect(state.recording).toBe(false);
    expect(await readFile(path.join(session.dir, "summary.md"), "utf8")).toContain("# Notes");
  });

  // Important C. Deleting the session directory mid-recording is how the
  // reviewer proved it: flush()'s recursive mkdir brings the session
  // directory back but not audio/ inside it, so every later chunk failed at
  // the audio write and was never sent to Whisper at all.
  it("transcribes a chunk even when its audio cannot be written, and recreates audio/", async () => {
    const deps = okDeps();
    const session = await Session.create(await testConfig(), deps);
    await session.ingestChunk(chunk(1));

    await rm(session.dir, { recursive: true, force: true });

    await session.ingestChunk(chunk(2));

    expect(deps.transcribe).toHaveBeenCalledTimes(2);
    const lines = JSON.parse(
      await readFile(path.join(session.dir, "transcript.json"), "utf8"),
    ).lines as { index: number }[];
    expect(lines.map((l) => l.index)).toEqual([1, 2]);
    // The audio is kept too, once the directory is back: losing it is allowed,
    // losing it forever is not.
    expect((await stat(path.join(session.dir, "audio", "0002.wav"))).isFile()).toBe(true);
  });
});

describe("Session with a Parakeet stream", () => {
  // Fires the take() timeout on the next macrotask instead of after 5s, so a
  // stream that never answers falls back without fake timers.
  const quickStream = () =>
    new StreamLines({ setTimer: ((fn: () => void) => setTimeout(fn, 0)) as unknown as typeof setTimeout });

  // Commits one word per chunk at the chunk's start, horizon past its end.
  const commit = (stream: StreamLines, index: number, text: string) =>
    stream.apply({
      committedWords: [{ text, startMs: (index - 1) * 20_000 + 100, endMs: (index - 1) * 20_000 + 500 }],
      committedThroughMs: index * 20_000,
      tentative: "",
    });

  const transcriptLines = async (dir: string) =>
    JSON.parse(await readFile(path.join(dir, "transcript.json"), "utf8")).lines as {
      index: number;
      text: string;
      failed: boolean;
    }[];

  it("stream text becomes the line and transcribe is not called", async () => {
    const stream = quickStream();
    const fallback = vi.fn().mockResolvedValue("from fallback");
    const { session, dir } = await makeSession({ stream, fallback });
    commit(stream, 1, "streamed words");

    await session.ingestChunk(chunk(1));

    expect((await transcriptLines(dir)).map((l) => l.text)).toEqual(["streamed words"]);
    expect(session.stream).toBe(stream);
  });

  it("publishes fresh live text once a chunk takes its span", async () => {
    const stream = quickStream();
    const { session } = await makeSession({ stream });
    const events: unknown[] = [];
    session.events.subscribe((e) => events.push(e));
    commit(stream, 1, "streamed words");
    stream.apply({
      committedWords: [{ text: "next", startMs: 20_100, endMs: 20_400 }],
      committedThroughMs: 20_500,
      tentative: "and",
    });

    await session.ingestChunk(chunk(1));

    expect(events.filter((e) => (e as { type: string }).type === "live").at(-1)).toEqual({
      type: "live",
      committed: "next",
      tentative: "and",
    });
  });

  it("does not call transcribe or fallback when the stream answers", async () => {
    const stream = quickStream();
    const fallback = vi.fn().mockResolvedValue("from fallback");
    const transcribe = vi.fn().mockResolvedValue("from transcribe");
    const { session } = await makeSession({ stream, fallback, transcribe });
    commit(stream, 1, "streamed words");

    await session.ingestChunk(chunk(1));

    expect(transcribe).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("stream text still passes through correct() and filterChunkText()", async () => {
    const config = await testConfig({ SCRIBE_SUMMARY_INTERVAL_MINUTES: "0" });
    const stream = quickStream();
    const session = await Session.create(config, { ...okDeps(), stream }, ["EBITDA"]);
    commit(stream, 1, "the ebitda margin");
    // A whole-chunk silence artefact from the stream is dropped like Whisper's.
    commit(stream, 2, "Thank you.");
    commit(stream, 3, "next");

    await session.ingestChunk(chunk(1));
    await session.ingestChunk(chunk(2));
    await session.ingestChunk(chunk(3));

    const lines = await transcriptLines(session.dir);
    expect(lines.map((l) => [l.index, l.text])).toEqual([
      [1, "the EBITDA margin"],
      [3, "next"],
    ]);
  });

  it("take() null -> fallback() is called with the chunk audio and the rolling prompt", async () => {
    const config = await testConfig({ SCRIBE_SUMMARY_INTERVAL_MINUTES: "0" });
    const stream = quickStream();
    const fallback = vi.fn().mockResolvedValue("fell back");
    const transcribe = vi.fn().mockResolvedValue("never");
    const session = await Session.create(config, { ...okDeps(), stream, fallback, transcribe }, ["EBITDA"]);
    commit(stream, 1, "first line");
    await session.ingestChunk(chunk(1));

    // Nothing committed for chunk 2: take() times out with null.
    const audio = Buffer.from("chunk two wav");
    await session.ingestChunk({ ...chunk(2), audio });

    expect(transcribe).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
    const input = fallback.mock.calls[0][0];
    expect(input.audio).toBe(audio);
    expect(input.prompt).toContain("EBITDA");
    expect(input.prompt).toContain("first line");
    expect(input.vocabulary).toEqual(["EBITDA"]);
    expect((await transcriptLines(session.dir)).map((l) => l.text)).toEqual(["first line", "fell back"]);
  });

  it("sidecar dies mid-stream -> each later chunk gets exactly one line via fallback", async () => {
    const stream = quickStream();
    let n = 0;
    const fallback = vi.fn(async () => `fallback ${++n}`);
    const transcribe = vi.fn().mockResolvedValue("never");
    const { session, dir } = await makeSession({ stream, fallback, transcribe });
    commit(stream, 1, "live");
    await session.ingestChunk(chunk(1));

    stream.reset();
    await session.ingestChunk(chunk(2));
    await session.ingestChunk(chunk(3));
    await session.ingestChunk(chunk(4));

    expect(fallback).toHaveBeenCalledTimes(3);
    expect(transcribe).not.toHaveBeenCalled();
    expect((await transcriptLines(dir)).map((l) => [l.index, l.text])).toEqual([
      [1, "live"],
      [2, "fallback 1"],
      [3, "fallback 2"],
      [4, "fallback 3"],
    ]);
  });

  it("silent chunk with a healthy stream -> empty text, fallback not called", async () => {
    // Today an empty transcription becomes the inaudible placeholder without
    // counting as a failed chunk. A silent stream span must match that.
    const plain = await makeSession({ transcribe: vi.fn().mockResolvedValue("") });
    await plain.session.ingestChunk(chunk(1));
    const [expected] = await transcriptLines(plain.dir);
    const expectedState = JSON.parse(await readFile(path.join(plain.dir, "session.json"), "utf8"));

    const stream = quickStream();
    const fallback = vi.fn().mockResolvedValue("should not be used");
    const { session, dir } = await makeSession({ stream, fallback });
    stream.apply({ committedWords: [], committedThroughMs: 20_000, tentative: "" });

    await session.ingestChunk(chunk(1));

    expect(fallback).not.toHaveBeenCalled();
    expect(await transcriptLines(dir)).toEqual([expected]);
    const state = JSON.parse(await readFile(path.join(dir, "session.json"), "utf8"));
    expect(state.failedChunks).toBe(expectedState.failedChunks);
    expect(state.silenceArtefacts).toBe(expectedState.silenceArtefacts);
  });

  describe("glossary re-decode", () => {
    const glossarySession = async (deps: Partial<SessionDeps>, terms = ["Paydex"]) => {
      const config = await testConfig({ SCRIBE_SUMMARY_INTERVAL_MINUTES: "0" });
      return Session.create(config, { ...okDeps(), ...deps }, terms);
    };

    it("glossary session: stream text is replaced by the local re-decode", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValue("the paydex score");
      const fallback = vi.fn().mockResolvedValue("never");
      const transcribe = vi.fn().mockResolvedValue("never");
      const session = await glossarySession({ stream, redecode, fallback, transcribe });
      commit(stream, 1, "the payback score");
      const audio = Buffer.from("chunk one wav");

      await session.ingestChunk({ ...chunk(1), audio });

      expect(redecode).toHaveBeenCalledTimes(1);
      expect(redecode.mock.calls[0][0].audio).toBe(audio);
      expect(redecode.mock.calls[0][0].vocabulary).toEqual(["Paydex"]);
      expect(fallback).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      // correct() still runs on the re-decoded text.
      expect((await transcriptLines(session.dir)).map((l) => l.text)).toEqual(["the Paydex score"]);
    });

    it("re-decodes a silent stream span too, and keeps the silence filter", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValueOnce("Thank you.").mockResolvedValueOnce("a word");
      const session = await glossarySession({ stream, redecode });
      stream.apply({ committedWords: [], committedThroughMs: 40_000, tentative: "" });

      await session.ingestChunk(chunk(1));
      await session.ingestChunk(chunk(2));

      expect(redecode).toHaveBeenCalledTimes(2);
      // Chunk 1's artefact is dropped by filterChunkText(); chunk 2 recovers a word.
      expect((await transcriptLines(session.dir)).map((l) => [l.index, l.text])).toEqual([[2, "a word"]]);
    });

    it("re-decode returns empty where the stream had words -> stream text kept", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValue("");
      const session = await glossarySession({ stream, redecode });
      commit(stream, 1, "the payback score");

      await session.ingestChunk(chunk(1));

      const lines = await transcriptLines(session.dir);
      expect(lines.map((l) => [l.text, l.failed])).toEqual([["the payback score", false]]);
    });

    it("re-decode returns an artefact phrase where the stream had words -> stream text kept", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValue("Thank you.");
      const session = await glossarySession({ stream, redecode });
      commit(stream, 1, "the payback score");

      await session.ingestChunk(chunk(1));

      expect((await transcriptLines(session.dir)).map((l) => l.text)).toEqual(["the payback score"]);
      const state = JSON.parse(await readFile(path.join(session.dir, "session.json"), "utf8"));
      expect(state.silenceArtefacts).toBe(0);
    });

    it("a re-decode that never answers times out after 5 s -> stream text kept, signal aborted", async () => {
      // Stream words committed before fake timers, so take() resolves at once.
      const stream = new StreamLines();
      const signals: AbortSignal[] = [];
      let called!: () => void;
      const reached = new Promise<void>((r) => (called = r));
      const redecode = vi.fn((_input: unknown, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        called();
        return new Promise<string>(() => {});
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const session = await glossarySession({ stream, redecode });
      commit(stream, 1, "the payback score");
      vi.useFakeTimers();
      try {
        let done = false;
        const ingest = session.ingestChunk(chunk(1)).then(() => (done = true));
        // The chunk's file writes are real I/O; the deadline is armed before
        // the dep is called, so wait for the call, then move the fake clock.
        await reached;
        await vi.advanceTimersByTimeAsync(4900);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(200);
        vi.useRealTimers();
        await ingest;
        expect(signals).toHaveLength(1);
        expect(signals[0].aborted).toBe(true);
        expect((await transcriptLines(session.dir)).map((l) => [l.text, l.failed])).toEqual([
          ["the payback score", false],
        ]);
        expect(warn.mock.calls.filter((c) => String(c[0]).includes("re-decode")).length).toBe(1);
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    });

    it("no glossary: stream text used, local not called", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValue("never");
      const session = await glossarySession({ stream, redecode }, []);
      commit(stream, 1, "the payback score");

      await session.ingestChunk(chunk(1));

      expect(redecode).not.toHaveBeenCalled();
      expect((await transcriptLines(session.dir)).map((l) => l.text)).toEqual(["the payback score"]);
    });

    it("re-decode throws -> stream text kept, line not failed, Groq not called", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockRejectedValue(new Error("local Parakeet is unavailable: loading"));
      const fallback = vi.fn().mockResolvedValue("groq");
      const transcribe = vi.fn().mockResolvedValue("groq");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const session = await glossarySession({ stream, redecode, fallback, transcribe });
        commit(stream, 1, "the payback score");
        commit(stream, 2, "second");

        await session.ingestChunk(chunk(1));
        await session.ingestChunk(chunk(2));

        expect(redecode).toHaveBeenCalledTimes(2);
        expect(fallback).not.toHaveBeenCalled();
        expect(transcribe).not.toHaveBeenCalled();
        const lines = await transcriptLines(session.dir);
        expect(lines.map((l) => [l.text, l.failed])).toEqual([
          ["the payback score", false],
          ["second", false],
        ]);
        const state = JSON.parse(await readFile(path.join(session.dir, "session.json"), "utf8"));
        expect(state.failedChunks).toBe(0);
        // Logged once per session, not once per chunk.
        expect(warn.mock.calls.filter((c) => String(c[0]).includes("re-decode")).length).toBe(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("take() null with glossary -> fallback() as before, no re-decode", async () => {
      const stream = quickStream();
      const redecode = vi.fn().mockResolvedValue("never");
      const fallback = vi.fn().mockResolvedValue("fell back");
      const session = await glossarySession({ stream, redecode, fallback });

      // Nothing committed: take() times out with null.
      await session.ingestChunk(chunk(1));

      expect(redecode).not.toHaveBeenCalled();
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(fallback.mock.calls[0][0].vocabulary).toEqual(["Paydex"]);
      expect((await transcriptLines(session.dir)).map((l) => l.text)).toEqual(["fell back"]);
    });
  });

  it("gets its own StreamLines when the engine is streaming, and none otherwise", async () => {
    const on = await makeSession({ streaming: () => true });
    const on2 = await makeSession({ streaming: () => true });
    const off = await makeSession({ streaming: () => false });
    const absent = await makeSession();

    expect(on.session.stream).toBeInstanceOf(StreamLines);
    expect(on2.session.stream).toBeInstanceOf(StreamLines);
    expect(on.session.stream).not.toBe(on2.session.stream);
    expect(off.session.stream).toBeUndefined();
    expect(absent.session.stream).toBeUndefined();
  });

  it("without a stream, chunks still go through transcribe, not fallback", async () => {
    const fallback = vi.fn().mockResolvedValue("never");
    const transcribe = vi.fn().mockResolvedValue("plain");
    const { session } = await makeSession({ fallback, transcribe });
    await session.ingestChunk(chunk(1));
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });
});
