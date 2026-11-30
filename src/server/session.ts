import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import type { Engine } from "./engine.js";
import { Transcript } from "./transcript.js";
import { writeTranscriptFile, readLines, type TranscriptFlag } from "./transcript-file.js";
import { EventBroker } from "./events.js";
import { filterChunkText } from "./hallucination.js";
import { promptPrefix, correct } from "./glossary.js";
import { joinWavs } from "./wav-join.js";
import type { RunningSummary } from "./claude.js";
import { appendFlagsSection } from "./claude.js";
import { chunkFileName, CHUNK_FILE_PATTERN } from "../shared/filename.js";
import { StreamLines } from "./stream-lines.js";

/** Groq whisper-large-v3-turbo list price, USD per hour of audio. */
const GROQ_USD_PER_AUDIO_HOUR = 0.04;

/** How long a chunk waits for the stream's commit horizon to pass its end
 *  before it is transcribed by the fallback instead. */
const STREAM_WAIT_MS = 5000;

/** How long a glossary re-decode may take before the stream's text is kept.
 *  The chunk queue is serial, so a hung sidecar request would otherwise hold
 *  every later line of the lecture. */
const REDECODE_DEADLINE_MS = 5000;

type TranscribeInput = { audio: Buffer; prompt?: string; vocabulary?: string[] };

export interface SessionDeps {
  transcribe(input: TranscribeInput): Promise<string>;
  /** For a chunk the stream did not cover (stt.ts routes it). Absent, a
   *  streaming session falls back to transcribe. */
  fallback?(input: TranscribeInput): Promise<string>;
  /** Read once per session, at create or restore: true gives the session its
   *  own StreamLines. index.ts wires it to engine.streaming(). */
  streaming?: () => boolean;
  /** Decodes a chunk once more on the local Parakeet sidecar, with the
   *  glossary as vocabulary, since the streaming API ignores vocabulary.
   *  Local only, never Groq: a failure keeps the stream's text. index.ts
   *  wires it to the engine's Parakeet client. The signal aborts at the
   *  session's deadline. */
  redecode?(input: TranscribeInput, signal?: AbortSignal): Promise<string>;
  /** A ready-made StreamLines, taking precedence over streaming(). Tests use
   *  it; the shared deps object in index.ts must never carry one, since every
   *  session would then share the same stream. */
  stream?: StreamLines;
  running(transcript: string, previous: RunningSummary | null): Promise<RunningSummary>;
  final(transcript: string): Promise<string>;
  now?: () => number;
  /** The engine picker's choice, read once when a session is created. */
  engine?: () => Engine;
}

/** session.json's on-disk shape. Written on every persist() so a crash
 *  mid-lecture leaves a snapshot restoreLiveSessions() can pick back up. */
export interface SessionStateV1 {
  version: 1;
  id: string;
  recording: boolean;
  audioSeconds: number;
  failedChunks: number;
  silenceArtefacts: number;
  lastSummarisedIndex: number;
  categoryId: string | null;
  terms: string[];
  /** Which engine the recording started on. Absent in sessions recorded
   *  before the engine picker existed; the picker is locked while a session
   *  is live, so one value covers the whole recording. */
  engine?: Engine | null;
}

export class Session {
  readonly events = new EventBroker();
  private readonly transcript: Transcript;
  private summary: RunningSummary | null = null;
  private lastSummaryAt: number;
  private lastSummarisedIndex = 0;
  private failedChunks = 0;
  /** Chunks whose whole transcript was a Whisper silence artefact, dropped unwritten. */
  private silenceArtefacts = 0;
  /** A failed glossary re-decode is logged once per session, not per chunk. */
  private redecodeFailureLogged = false;
  private audioSeconds = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private recording = true;
  /** Filled in Task 4. Persisted on every write so a flag survives a restart. */
  private flags: TranscriptFlag[] = [];
  private engine: Engine | null = null;
  /** This recording's Parakeet stream, when the engine streams. Task 7's
   *  WebSocket relay feeds it via sessions.get(id)?.stream. */
  readonly stream: StreamLines | undefined;

  get isRecording(): boolean {
    return this.recording;
  }

  /** When each chunk still waiting for its line arrived, oldest first. The
   *  queue is FIFO, so the first entry is always the oldest. */
  private readonly pendingSince: number[] = [];

  /** How long the oldest chunk still waiting for a line has waited; 0 when
   *  none is. The readout's "behind" off the Parakeet stream. */
  get behindMs(): number {
    return this.pendingSince.length === 0 ? 0 : Math.max(0, this.now() - this.pendingSince[0]);
  }

  /** The course terms, as the stream relay hands them to the sidecar. The
   *  same list correct() and the chunk fallback use. */
  get vocabulary(): string[] {
    return [...this.terms];
  }

  private constructor(
    readonly id: string,
    readonly dir: string,
    private readonly config: Config,
    private readonly deps: SessionDeps,
    /** The course's term list, bound in at creation and fixed for the whole
     *  recording -- the same "fixed once recording starts" rule the course
     *  picker in the header enforces on the browser side. */
    private readonly terms: string[],
    /** Filing is otherwise recorded only in library.json, keyed by session id.
     *  Carried here too, purely so a restored session's session.json round-trips
     *  it without a second read of the library file at restore time. */
    private readonly categoryId: string | null = null,
  ) {
    this.transcript = new Transcript(path.join(dir, "transcript.md"));
    this.lastSummaryAt = this.now();
    // A restored session gets a fresh, empty one too: the browser reopens the
    // stream after a restart, and until it does each take() times out into
    // the fallback. The reopened stream's begin() marks where it started, so
    // the chunk that straddles the restart falls back too.
    this.stream = deps.stream ?? (deps.streaming?.() ? new StreamLines() : undefined);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  static async create(
    config: Config,
    deps: SessionDeps,
    terms: string[] = [],
    categoryId: string | null = null,
  ): Promise<Session> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const id = `${stamp.slice(0, 10)}-${stamp.slice(11, 19)}`;
    const dir = path.join(config.sessionsDir, id);
    await mkdir(dir, { recursive: true });
    if (config.keepAudio) await mkdir(path.join(dir, "audio"), { recursive: true });
    const session = new Session(id, dir, config, deps, terms, categoryId);
    session.engine = deps.engine?.() ?? null;
    return session;
  }

  /**
   * Reads session.json and returns null unless it says the recording was
   * still live, so a session that stopped cleanly (recording: false) or a
   * directory that was never a session (no session.json at all) is left
   * alone. The transcript and flags are reloaded from transcript.json via
   * readLines(), the same reader the export routes use, rather than trusted
   * to session.json -- session.json only tracks counters, not the lines
   * themselves.
   */
  static async restore(dir: string, config: Config, deps: SessionDeps): Promise<Session | null> {
    let raw: string;
    try {
      raw = await readFile(path.join(dir, "session.json"), "utf8");
    } catch {
      return null;
    }

    let state: SessionStateV1;
    try {
      state = JSON.parse(raw) as SessionStateV1;
    } catch (error) {
      console.error(`[scribe] corrupt session.json in ${dir}, skipping restore:`, error);
      return null;
    }

    if (!state.recording) return null;

    const session = new Session(state.id, dir, config, deps, state.terms, state.categoryId);
    session.audioSeconds = state.audioSeconds;
    session.failedChunks = state.failedChunks;
    session.silenceArtefacts = state.silenceArtefacts;
    session.lastSummarisedIndex = state.lastSummarisedIndex;
    session.engine = state.engine ?? null;
    // A restart must not immediately fire a summary of the whole lecture so
    // far -- the clock starts now, exactly as it does for a brand new session.
    session.lastSummaryAt = session.now();

    const { lines, flags } = await readLines(dir);
    session.transcript.load(lines);
    session.flags = flags;

    // The running summary is accumulated, not recomputed from scratch: each
    // pass is handed the previous one. Without this, a restart threw that
    // accumulation away and the next running summary was built from `null`,
    // so everything the model had already worked out about the lecture was
    // silently dropped. Absent or corrupt is fine, it just starts over.
    try {
      const raw = await readFile(path.join(dir, "running-summary.json"), "utf8");
      session.summary = JSON.parse(raw) as RunningSummary;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[scribe] could not restore the running summary in ${dir}:`, error);
      }
    }

    return session;
  }

  /**
   * Chunks are serialised through a promise chain so the Whisper bias prompt
   * always reflects everything transcribed before this chunk. Never rejects —
   * a thrown error here would propagate to the upload handler and, through it,
   * to the browser's capture loop.
   */
  async ingestChunk(input: {
    index: number;
    startMs: number;
    endMs: number;
    audio: Buffer;
  }): Promise<void> {
    this.pendingSince.push(this.now());
    try {
      await this.enqueue(() => this.processChunk(input));
    } finally {
      this.pendingSince.shift();
    }
  }

  /**
   * The only way anything is put on this.queue. Whatever is stored back into
   * the chain is always a promise that settles fulfilled, so one failed
   * operation can never poison every later one: a rejected promise left in
   * this.queue would make every subsequent `.then()` skip its work and reject
   * too, and a recording would go silently dead while the browser kept
   * getting its 202s. A failure is logged here and the chain carries on.
   */
  private enqueue(work: () => Promise<unknown>): Promise<void> {
    const next = this.queue.then(work).then(
      () => undefined,
      (error) => {
        console.error("[scribe] queued session work failed:", error);
      },
    );
    this.queue = next;
    return next;
  }

  private async processChunk(input: {
    index: number;
    startMs: number;
    endMs: number;
    audio: Buffer;
  }): Promise<void> {
    const { index, startMs, endMs } = input;
    try {
      await this.keepChunkAudio(index, input.audio);

      this.audioSeconds += (endMs - startMs) / 1000;

      let line;
      try {
        const raw = await this.transcribeChunk(input);
        // Corrected here rather than at read time, so a drifted term never
        // reaches the next chunk's bias prompt. That feedback loop is what
        // turned one bad "RAF" into every later chunk saying "RAF".
        const text = correct(filterChunkText(raw), this.terms);

        // A chunk the filter emptied is a silence artefact, not a failure, and
        // not a line. Recording nothing is the whole point: an artefact written
        // down would go straight back out as the next chunk's bias prompt and
        // raise the odds of the same phrase again. See hallucination.ts.
        if (raw && !text) {
          console.info(`[scribe] chunk ${index} dropped a silence artefact: ${JSON.stringify(raw)}`);
          this.silenceArtefacts += 1;
          await this.persist();
          this.publishStatus();
          await this.maybeSummarise();
          return;
        }

        // Explicit fields, never `...input`: that would carry the WAV Buffer
        // into the TranscriptLine and out over SSE as JSON on every chunk.
        line = text
          ? this.transcript.record({ index, startMs, endMs, text })
          : this.transcript.recordFailure({ index, startMs, endMs });
      } catch (error) {
        console.error(`[scribe] chunk ${index} transcription failed:`, error);
        this.failedChunks += 1;
        line = this.transcript.recordFailure({ index, startMs, endMs });
      }

      // A flag pressed while this chunk was still recording had no line to
      // resolve against yet -- that's the common case, since a flag marks
      // "right now" and a chunk takes ~20s to come back transcribed. Now
      // that the line exists, any flag still sitting on `null` whose
      // timestamp falls inside it gets backfilled, before persist() writes
      // it out. Without this the flag would keep `chunkIndex: null` forever,
      // and the final document's "Marked in the room" section would quote
      // the placeholder instead of what the lecturer actually said -- the
      // common case, not the exception.
      for (const flag of this.flags) {
        if (flag.chunkIndex === null && flag.atMs >= line.startMs && flag.atMs < line.endMs) {
          flag.chunkIndex = line.index;
        }
      }

      await this.persist();
      this.events.publish({ type: "transcript", line });
      this.publishStatus();
      await this.maybeSummarise();
    } catch (error) {
      // Last line of defence. Recording continues regardless of what broke.
      console.error(`[scribe] chunk ${index} handling failed:`, error);
    }
  }

  /**
   * The stream's committed words for this span when it has them, else a
   * transcription. A null take() (stream late, lost or never connected) goes
   * to the fallback; "" is a genuinely silent span. With a glossary, a
   * streamed span (silent ones included) is decoded again with it; see
   * redecode().
   */
  private async transcribeChunk(input: { startMs: number; endMs: number; audio: Buffer }): Promise<string> {
    if (this.stream) {
      const streamed = await this.stream.take(input.startMs, input.endMs, STREAM_WAIT_MS);
      // The take moved these words out of the live text and into a line, so
      // the page's live text is stale until the next sidecar reply. Refresh it
      // now; after the final reply there may never be another.
      const { committed, tentative } = this.stream.live;
      this.events.publish({ type: "live", committed, tentative });
      if (streamed !== null) return this.redecode(input.audio, streamed);
    }
    // Built only here, off the stream path: the stream needs no bias prompt.
    // Terms go in front of the trailing transcript, not instead of it.
    // Whisper's prompt is a bias, not a rule, and the tail is what keeps a
    // sentence continuous across a chunk boundary.
    const prefix = promptPrefix(this.terms);
    const tail = this.transcript.tail(200);
    const prompt = [prefix, tail].filter(Boolean).join(" ") || undefined;
    // Parakeet takes no prompt; it gets the same terms as vocabulary.
    const vocabulary = this.terms.length > 0 ? this.terms : undefined;
    const request = { audio: input.audio, prompt, vocabulary };
    if (this.stream && this.deps.fallback) return this.deps.fallback(request);
    return this.deps.transcribe(request);
  }

  /**
   * The stream ignores vocabulary, so a session with glossary terms decodes
   * each streamed chunk again on the sidecar's second model, which honours it.
   * A silent span is re-decoded too: Parakeet does not invent speech on
   * silence the way Whisper does, filterChunkText() still runs on the result,
   * and the stream may have dropped a quiet word the full decode keeps. Any
   * failure, a timeout included, keeps the stream's text, and so does a
   * re-decode the silence filter would empty while the stream's text survives
   * it: the re-decode may add words but never erases the stream's. This path
   * never reaches Groq.
   */
  private async redecode(audio: Buffer, streamed: string): Promise<string> {
    const redecode = this.deps.redecode;
    if (!redecode || this.terms.length === 0) return streamed;
    // A plain timer rather than AbortSignal.timeout(), so fake timers drive it.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`re-decode took longer than ${REDECODE_DEADLINE_MS} ms`);
        controller.abort(error);
        reject(error);
      }, REDECODE_DEADLINE_MS);
    });
    try {
      const text = await Promise.race([redecode({ audio, vocabulary: this.terms }, controller.signal), deadline]);
      if (!filterChunkText(text) && filterChunkText(streamed)) return streamed;
      return text;
    } catch (error) {
      if (!this.redecodeFailureLogged) {
        this.redecodeFailureLogged = true;
        console.warn(
          `[scribe] glossary re-decode failed, keeping stream text (logged once per session): ${String(error)}`,
        );
      }
      return streamed;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Keeping the audio matters strictly less than transcribing it, so this
   * never throws: it used to be the first statement of processChunk's try,
   * where a full disk or a missing audio/ directory aborted the chunk before
   * it was ever sent to Whisper, and the line, the SSE event and the summary
   * all went with it. The directory really can go missing under a running
   * recording (the session folder deleted by hand, an external drive
   * remounting), so a first failure is retried once after recreating it --
   * Transcript.flush() already recreates the session directory the same way,
   * but not audio/ inside it.
   */
  private async keepChunkAudio(index: number, audio: Buffer): Promise<void> {
    if (!this.config.keepAudio) return;
    const dir = path.join(this.dir, "audio");
    const file = path.join(dir, chunkFileName(index));
    try {
      await writeFile(file, audio);
      return;
    } catch (error) {
      console.error(`[scribe] could not write audio for chunk ${index}, retrying:`, error);
    }
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(file, audio);
    } catch (error) {
      console.error(`[scribe] gave up keeping audio for chunk ${index}:`, error);
    }
  }

  /** transcript.md stays the human artefact; transcript.json is the one the app
   *  reads back, because Markdown loses the chunk index and the millisecond.
   *  session.json is the third write here, on the same schedule, because it is
   *  what restoreLiveSessions() needs to bring this recording back after a
   *  restart -- a session.json that lagged behind the other two could tell a
   *  restart to skip a session that was, in fact, still recording. */
  private async persist(): Promise<void> {
    // Guarded exactly like its two siblings below. Unguarded, one EACCES or
    // ENOSPC on transcript.md took the other two writes down with it and,
    // through the promise chain, every later chunk as well.
    await this.transcript
      .flush()
      .catch((error) => console.error("[scribe] failed to write transcript.md:", error));
    await writeTranscriptFile(this.dir, {
      version: 1,
      lines: this.transcript.lines(),
      flags: this.flags,
    }).catch((error) => console.error("[scribe] failed to write transcript.json:", error));
    await this.writeState().catch((error) => console.error("[scribe] failed to write session.json:", error));
  }

  /** Same temp-file-then-rename discipline as writeTranscriptFile(): a crash
   *  mid-write leaves either the previous session.json or the new one, never
   *  a half-written file for restoreLiveSessions() to choke on. Named fields
   *  only -- never a spread of `this.config`, which carries both API keys. */
  private async writeState(): Promise<void> {
    const state: SessionStateV1 = {
      version: 1,
      id: this.id,
      recording: this.recording,
      audioSeconds: this.audioSeconds,
      failedChunks: this.failedChunks,
      silenceArtefacts: this.silenceArtefacts,
      lastSummarisedIndex: this.lastSummarisedIndex,
      categoryId: this.categoryId,
      terms: this.terms,
      engine: this.engine,
    };
    const target = path.join(this.dir, "session.json");
    const tmp = `${target}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, target);
  }

  /** A flag is a timestamp, nothing more. Resolving it to a chunk is best
   *  effort: a flag dropped during the chunk still being recorded has no line
   *  yet, and chunkIndex stays null until the transcript catches up. It is
   *  backfilled in processChunk() the moment a line covering that timestamp
   *  is recorded, so the common case (a flag landing before its own chunk
   *  comes back transcribed) still resolves.
   *
   *  The persist below is routed through the same `this.queue` chain
   *  processChunk() serialises its own persist() calls through, rather than
   *  fired off on its own. writeTranscriptFile() always writes to one fixed
   *  temp path before renaming it into place, so two writers in flight at
   *  once can clobber each other's temp file and leave transcript.json
   *  stale against memory -- exactly one writer, strictly ordered, is what
   *  keeps that from happening. */
  flag(atMs: number): TranscriptFlag {
    const line = this.transcript.lines().find((l) => atMs >= l.startMs && atMs < l.endMs);
    const flag: TranscriptFlag = { atMs, chunkIndex: line?.index ?? null };
    this.flags.push(flag);
    this.events.publish({ type: "flag", flag });
    void this.enqueue(() => this.persist());
    return flag;
  }

  private publishStatus(): void {
    this.events.publish({
      type: "status",
      failedChunks: this.failedChunks,
      silenceArtefacts: this.silenceArtefacts,
      audioSeconds: this.audioSeconds,
      estimatedCostUsd: (this.audioSeconds / 3600) * GROQ_USD_PER_AUDIO_HOUR,
    });
  }

  private async maybeSummarise(): Promise<void> {
    const elapsedMs = this.now() - this.lastSummaryAt;
    if (elapsedMs < this.config.summaryIntervalMinutes * 60_000) return;
    if (this.transcript.lastIndex() === this.lastSummarisedIndex) return;

    this.lastSummaryAt = this.now();
    const lastIndex = this.transcript.lastIndex();

    try {
      this.summary = await this.deps.running(this.transcript.fullText(), this.summary);
      this.lastSummarisedIndex = lastIndex;
      this.events.publish({ type: "summary", summary: this.summary });

      // Persisted so a session whose final summary failed still has something
      // to display and to export. Failing to write it must not stop the
      // recording, so it is caught here rather than propagating.
      await writeFile(
        path.join(this.dir, "running-summary.json"),
        `${JSON.stringify(this.summary, null, 2)}\n`,
        "utf8",
      ).catch((error) => console.error("[scribe] failed to save running summary:", error));
    } catch (error) {
      // Leave the previous summary standing and try again next interval.
      console.error("[scribe] running summary failed:", error);
    }
  }

  /**
   * Marks a recording nobody will ever stop as over: a tab reloaded or
   * crashed mid-lecture leaves its session live with no browser behind it,
   * and while it is live the engine picker stays locked. No summary, no
   * meta.json, the same "recording: false and nothing else" that
   * closeStaleSession() does for a remnant on disk, but for the in-memory
   * session too.
   */
  async abandon(): Promise<void> {
    if (!this.recording) return;
    this.recording = false;
    await this.enqueue(() => this.writeState());
  }

  async stop(): Promise<string> {
    // Chained onto the queue, not awaited-then-called-directly. Awaiting the
    // queue only guarantees this persist starts after everything queued so
    // far -- it does not stop a chunk or flag that lands in the gap right
    // after that await from enqueueing its own persist() and racing this one.
    // Both share writeTranscriptFile's and writeState's one fixed temp path
    // per file, so two writers in flight at once can clobber each other's
    // temp file, exactly the bug flag() was already fixed for. Chaining
    // through this.queue, the same as flag() does, keeps this the only
    // writer in flight at any point.
    // enqueue() never hands back a rejected promise, so a persist that failed
    // (a full disk, an unwritable transcript.md) is logged and stop() carries
    // on to write summary.md, meta.json, full.wav and, in the finally below,
    // recording: false. A stop that threw here used to leave session.json
    // claiming the lecture was still running.
    try {
      await this.enqueue(() => this.persist());

      let markdown = "";
      try {
        const raw = await this.deps.final(this.transcript.fullText());
        // Appended after the model returns, never asked for in the prompt:
        // the flags are ground truth from the person in the room, and a
        // model handed them as prose might paraphrase or drop one.
        markdown = appendFlagsSection(raw, this.flags, this.transcript.lines());
        await writeFile(path.join(this.dir, "summary.md"), `${markdown}\n`, "utf8");
        this.events.publish({ type: "final", markdown });
      } catch (error) {
        console.error("[scribe] final summary failed:", error);
      }

      // Never serialise the config object itself — it holds both API keys.
      await writeFile(
        path.join(this.dir, "meta.json"),
        JSON.stringify(
          {
            id: this.id,
            audioSeconds: this.audioSeconds,
            failedChunks: this.failedChunks,
            silenceArtefacts: this.silenceArtefacts,
            chunks: this.transcript.lastIndex(),
            runningModel: this.config.runningModel,
            finalModel: this.config.finalModel,
            estimatedGroqCostUsd: (this.audioSeconds / 3600) * GROQ_USD_PER_AUDIO_HOUR,
          },
          null,
          2,
        ),
        "utf8",
      );

      // One file the whole lecture scrubs through. The chunk files stay: they
      // are what a single line plays, and joining them again is cheap.
      if (this.config.keepAudio) {
        try {
          const names = (await readdir(path.join(this.dir, "audio")))
            // The pattern matches exactly what chunkFileName() writes, so
            // full.wav (the join's own output, in the same directory) is
            // excluded by shape rather than by name.
            .filter((n) => CHUNK_FILE_PATTERN.test(n))
            .sort();
          const buffers = await Promise.all(
            names.map((n) => readFile(path.join(this.dir, "audio", n))),
          );
          await writeFile(path.join(this.dir, "audio", "full.wav"), joinWavs(buffers));
        } catch (error) {
          console.error("[scribe] could not write full.wav:", error);
        }
      }

      return markdown;
    } finally {
      // Whatever went wrong above — a transcript flush, the meta.json write —
      // this session has stopped. Letting the flag survive the throw would
      // leave the drawer showing it as "Recording" for the life of the
      // process, and a live row cannot be opened for reading.
      this.recording = false;
      // The persist() chained above ran while `recording` was still true, so
      // session.json on disk still says so. Write it again now that the flag
      // has flipped -- otherwise a restart right after a clean stop would read
      // recording: true and restore a session that has already finished.
      // Chained onto this.queue for the same reason the persist() above is:
      // a chunk or flag queued during the try block (the final summary call
      // above can take seconds) must finish and persist before this write,
      // never race it, so this is always the last word on session.json.
      await this.enqueue(() => this.writeState());
    }
  }
}

/**
 * Rewrites one session.json with recording: false, leaving every other field
 * as it was. Used for a directory left marked live by a crash: nothing else
 * ever clears that flag, so without this the row stays "Recording" forever,
 * cannot be opened for reading, cannot be hidden, and 409s every line edit.
 * Same temp-then-rename discipline as writeState().
 */
async function closeStaleSession(dir: string): Promise<void> {
  const target = path.join(dir, "session.json");
  const raw = await readFile(target, "utf8");
  const state = { ...(JSON.parse(raw) as SessionStateV1), recording: false };
  const tmp = `${target}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, target);
}

/**
 * Scans sessionsDir for a session.json that still says recording: true and
 * rebuilds the newest one. Called from the boot block in index.ts
 * before listen(), so it seeds the same Map the routes read and a chunk
 * arriving right after the restart finds its session instead of a 404.
 *
 * Directory names are the ISO-ish timestamp stamp Session.create() mints
 * them from, so a plain reverse string sort is already newest-first --
 * no need to stat anything.
 */
export async function restoreLiveSessions(config: Config, deps: SessionDeps): Promise<Session[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(config.sessionsDir, { withFileTypes: true });
  } catch (error) {
    console.error("[scribe] could not scan sessions dir for restore:", error);
    return [];
  }

  const dirNames = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort()
    .reverse();

  const restored: Session[] = [];
  for (const name of dirNames) {
    const dir = path.join(config.sessionsDir, name);
    try {
      const session = await Session.restore(dir, config, deps);
      if (!session) continue;

      // Scribe records one lecture at a time. Since the scan runs newest
      // first, the first live session found is the interrupted recording;
      // any older one still marked live is a crash remnant from a previous
      // run, not a second concurrent lecture. Left alone it would be
      // restored again on every future boot and could never be cleared, so
      // it is closed here rather than resurrected -- and said out loud,
      // because silently rewriting a session's state is not something to
      // discover later from a diff.
      if (restored.length === 0) {
        restored.push(session);
        continue;
      }

      await closeStaleSession(dir);
      console.log(
        `[scribe] closed ${session.id}, which was left marked as recording by an earlier run; ` +
          `only the newest live recording (${restored[0].id}) is resumed`,
      );
    } catch (error) {
      console.error(`[scribe] failed to restore session at ${dir}:`, error);
    }
  }
  return restored;
}
