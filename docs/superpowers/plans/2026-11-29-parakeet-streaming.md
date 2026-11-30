# Live Parakeet streaming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Handy's Parakeet Unified model beside local Whisper, running as one continuous stream so words appear live and saved lines come from the stream, cut to today's chunk spans. An in-app picker chooses Parakeet, Whisper or Groq, and the recording bar shows the engine's memory and load.

**Architecture:** The browser keeps uploading 20 s chunks and also streams 16 kHz PCM frames over a WebSocket. The Node server relays the frames to a Python sidecar running transcribe.cpp. The sidecar's committed words go into a per-session buffer that cuts chunk-shaped lines, and its tentative text goes to the browser as a `live` SSE event. A chunk that misses the stream falls back to Groq, or to a local solo decode when no Groq key is set.

**Tech Stack:** Node 20 + Express + TypeScript (vitest), plain ES modules in the browser, Python 3.11+ under `uv run`, transcribe.cpp built with Metal, `transcribe-cpp` 0.5.2 Python bindings, `ws` (Node) and `websockets` (Python).

**Spec:** `docs/superpowers/specs/2026-11-29-parakeet-streaming-design.md` (read its 29 Nov amendment: it overrides earlier sections) and the spike results `docs/superpowers/specs/2026-11-29-parakeet-spike-results.md`.

## Global Constraints

- Model: `handy-computer/parakeet-unified-en-0.6b-gguf`, file `parakeet-unified-en-0.6b-Q8_0.gguf`, revision `7e948f21b7bdbac698d3318db9d350f1096f3b6c`.
- Python bindings pinned to `transcribe-cpp==0.5.2`. The library is loaded through `TRANSCRIBE_LIBRARY`.
- Two local sidecars exist, `stt/whisper_server.py` (kept) and `stt/parakeet_server.py` (new), on the same port (`localSttPort`, default 4748). Only one runs at a time.
- Engine choice is `"parakeet" | "whisper" | "groq"`, saved to `path.join(path.dirname(sessionsDir), "engine.json")`, locked while any session is live. Default: parakeet if the library exists, else whisper. `SCRIBE_STT=groq` forces groq.
- Parakeet stream restarts after 1,200,000 ms of audio (20 min). Parakeet `/transcribe` uses a second model instance, never the streaming one.
- Load: `normal` | `heavy` | `critical`. heavy = pressure level 2 or behind > 5000 ms; critical = pressure level 4. Pressure from `sysctl -n kern.memorystatus_vm_pressure_level` (1/2/4). Browser polls `GET /api/engine` every 5000 ms.
- Chunk upload, saved chunk audio and the line shape `{ index, startMs, endMs, text, failed, edited? }` do not change.
- Stream wait before fallback: 5000 ms. Browser frame size: 0.5 s (8000 samples at 16 kHz).
- Fallback route: Groq when `groqApiKey` is set, otherwise local `POST /transcribe`.
- No stream WebSocket unless the engine is parakeet. `SCRIBE_STREAM=false`: Parakeet chunk-by-chunk only.
- UI follows the `anti-vibecode` skill. Running text in docs follows `plain-prose`.

## Review Focus

1. **Server restart mid-lecture.** The browser reconnects the stream with its current sample offset, and lines after the gap keep correct times. Covered in Task 7's reconnect test and Task 5's offset test.
2. **A chunk with no speech while the stream is healthy.** The result must be an empty line from the stream, not a fallback decode, because silent chunks are common. Covered in Task 5 (`take` returns `""` once the horizon is past) and Task 6.
3. **Sidecar crash mid-stream.** Every following chunk still gets a line through the fallback, and no chunk is lost or duplicated. Covered in Task 6.
4. **A word straddling a chunk boundary.** It belongs to exactly one line, chosen by its start time. Covered in Task 5.
5. **Stale stream updates after a reconnect.** Updates from a closed stream must not land in the buffer of the new one. Covered in Task 7 (a generation counter).

---

### Task 1: Build script for transcribe.cpp

**Files:**
- Create: `stt/build_transcribe.sh`
- Modify: `.gitignore` (add `stt/vendor/`)

**Interfaces:**
- Produces: the shared library at `stt/vendor/transcribe.cpp/build/libtranscribe.dylib` (the exact name comes from the repo's CMake target, so record the real one in the script's header comment). The constant `TRANSCRIBE_LIBRARY_PATH` in Task 3 points at it.

- [ ] **Step 1:** Write the script. It clones `https://github.com/handy-computer/transcribe.cpp` into `stt/vendor/transcribe.cpp`, checks out a pinned commit (the newest tag at build time, written into the script), configures with Metal on and a shared-library build, builds in Release, and prints the library path. It fails with a one-line message if `cmake` or `xcrun` is missing.
- [ ] **Step 2:** Run `bash stt/build_transcribe.sh`. Expected: it ends by printing an existing `.dylib` path, and `python3 -c "import ctypes,sys; ctypes.CDLL(sys.argv[1])" <path>` exits 0.
- [ ] **Step 3:** Commit: `git add stt/build_transcribe.sh .gitignore && git commit -m "Add a pinned Metal build of transcribe.cpp"`

### Task 2: Spike (the gate)

**Files:**
- Create: `spike/parakeet_stream.py` (throwaway, no tests)
- Create: `docs/superpowers/specs/2026-11-29-parakeet-spike-results.md`

- [ ] **Step 1:** Write the script. It downloads the pinned model, picks the longest `audio.wav` under `~/scribe/sessions/` (at least 60 min, or concatenated sessions if none is that long), and feeds it to `session.stream()` in 8000-sample frames at real-time pace. Every 10 s it logs: seconds fed, the committed-text position, and sidecar RSS. At 5, 30 and 60 min it also times a solo `session.run()` on the next 20 s while the stream runs. At the end it writes the full committed text to a file.
- [ ] **Step 2:** Run it under `caffeinate -i`, with Chrome open as it normally is. This takes over an hour, so run it in the background.
- [ ] **Step 3:** Write the results doc. It answers the spec's seven spike questions with numbers, in the order the spec lists them, and lists three example proper nouns compared with the same session's Whisper transcript.
- [ ] **Step 4:** Commit the results doc only (`spike/` is git-ignored), then **stop and send Caleb the results**. Tasks 3 to 9 wait for his go-ahead. If lag grows across the hour or RSS climbs without bound, say so plainly, because the spec stops the work at that point.

### Task 3: Parakeet sidecar

**Files:**
- Create: `stt/parakeet_server.py`
- Create: `stt/tests/test_parakeet_server.py`
- Modify: `stt/whisper_server.py` (add `footprintMb` to `/health`)

**Interfaces:**
- Produces, on `127.0.0.1:<port>`:
  - `GET /health` returns `{"ready": bool, "state": "loading"|"ready"|"error", "footprintMb": number, "behindMs": number}`. `footprintMb` is the process `phys_footprint` (via `proc_pid_rusage`, as the spike did), `behindMs` is audio received minus the commit horizon (0 with no stream). The Whisper sidecar gains the same `footprintMb` field.
  - `POST /transcribe?language=en&vocabulary=a,b` takes a 16 kHz mono 16-bit WAV body and returns `{"text": str}`. It answers 503 while loading. It decodes on a second `Model` instance loaded from the same file, because `run()` raises `Busy` on a streaming model.
  - `WS /stream`: the first text message is `{"sessionId": str, "startSample": int, "vocabulary": [str]}`, then binary float32 LE frames. It replies with text messages `{"committedWords": [{"text": str, "startMs": int, "endMs": int}], "committedThroughMs": int, "tentative": str}`, where times are on the recording clock, so `startSample / 16` is added. A second concurrent stream is refused with close code 4409. After `--restart-after-ms` (default 1200000) of audio the sidecar finalises the stream, sends its last committed words, and opens a fresh stream with the current sample offset, so the WS stays open and times stay continuous.
  - Words are built by joining committed sub-word tokens (the model's `snapshot().words` is empty); see the spike script `spike/parakeet_stream.py` `tokens_to_words`.
- Flags: `--port`, `--model-repo`, `--model-file`, `--revision`, `--parent-pid` (kept from the old sidecar's parent watch), and `--fake` for tests, which swaps in a model whose stream commits one word, `w<n>`, per 0.5 s fed.
- Uses whatever the spike found for the commit horizon. If it isn't exposed, estimate it as samples fed minus the tentative span, as in the spec.

- [ ] **Step 1: Failing tests** (`uv run --with pytest --with websockets --with numpy pytest stt/tests`), each starting the server with `--fake` on a free port:
  - `test_health_reports_ready_after_load`: `/health` is `ready: true`.
  - `test_stream_times_include_start_sample`: start with `startSample=160000`, feed 1 s, and the first word has `startMs >= 10000`.
  - `test_horizon_advances_on_silence`: feed 2 s of zeros, and `committedThroughMs >= 1500` with no words.
  - `test_second_stream_refused`: a second WS gets close code 4409.
  - `test_transcribe_during_stream_uses_second_model`: a `/transcribe` during a live stream returns text and the stream keeps committing.
  - `test_stream_restart_keeps_times`: with `--restart-after-ms 2000`, feed 5 s; word times rise monotonically across the restart and the WS stays open.
  - `test_health_reports_footprint`: `footprintMb > 0`.
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement. Use `websockets` (asyncio) for the WS and keep the stdlib HTTP handler for the rest, either on one port through `websockets`' `process_request` hook or as one asyncio server. That choice is the builder's.
- [ ] **Step 4:** Run the tests and see them pass. Then run the real model once: `--port 4748` plus a 20 s WAV to `/transcribe` returns non-empty text.
- [ ] **Step 5:** Commit: `git commit -m "Parakeet sidecar with a live stream beside Whisper"`

### Task 4: Engine manager, both sidecars, and config

**Files:**
- Create: `src/server/engine.ts`
- Modify: `src/server/local-stt.ts`, `src/server/config.ts`, `src/server/stt.ts`, `src/server/index.ts`, `src/server/session.ts` (save `engine` in session.json), `.gitignore` (`engine.json`)
- Test: `tests/engine.test.ts`, `tests/local-stt.test.ts`, `tests/config.test.ts`, `tests/stt.test.ts`, `tests/server.test.ts`

**Interfaces:**
- Consumes: Task 1's library path and Task 3's flags.
- Produces:
  - Config: `whisperModel: string` (from `SCRIBE_LOCAL_MODEL`, default unchanged), `parakeetModel: { repo; file; revision }` (from `SCRIBE_PARAKEET_MODEL=repo/file.gguf@rev`, default the pinned values), `streamEnabled: boolean`, `localSttWsUrl` (`ws://127.0.0.1:<port>/stream`). `localSttModel` is removed.
  - `createLocalSttSidecar(kind: "whisper" | "parakeet", config, deps)`: same `{ start, stop, running }`, plus `stop(): Promise<void>` that resolves after the child exits. Parakeet spawns `stt/parakeet_server.py` with `--with transcribe-cpp==0.5.2 --with websockets --with numpy` and env `TRANSCRIBE_LIBRARY=<TRANSCRIBE_LIBRARY_PATH>`; Whisper spawns as today. `SidecarDeps.exists?: (p) => boolean`; a missing library logs one line naming `stt/build_transcribe.sh` and never spawns.
  - `createEngine({ config, sessionsLive: () => boolean, sidecarFor?, readFile?, writeFile? })` returning `{ current(): Engine; streaming(): boolean; options(): { id: Engine; available: boolean; reason?: string }[]; set(e: Engine): Promise<void>; transcriber: Transcriber }`. `set` throws `EngineLocked` while `sessionsLive()` is true; otherwise it stops the old sidecar, awaits its exit, starts the new one, and saves the choice. `streaming()` is `current() === "parakeet" && config.streamEnabled`. The transcriber routes per chunk: groq → Groq; whisper/parakeet → local first, Groq if `LocalSttUnavailable` and a key exists (today's "auto"), or local only when `SCRIBE_STT=local`.
  - Routes: `GET /api/engine` → `{ current, options, locked }` (Task 9 adds metrics); `PUT /api/engine {engine}` → 200, 409 when locked, 400 for unknown or unavailable.

- [ ] **Step 1: Failing tests:**
  - `config: SCRIBE_PARAKEET_MODEL defaults to the pinned Q8_0` and `parses repo/file.gguf@rev`; `SCRIBE_STREAM=false` disables streaming (default true).
  - `sidecar: missing library logs the build command and never spawns`; `sidecar: parakeet spawn passes TRANSCRIBE_LIBRARY and the pinned bindings`; `sidecar: whisper spawn is unchanged`.
  - `engine: defaults to parakeet when the library exists, whisper otherwise`; `engine: saved choice survives a restart`; `engine: SCRIBE_STT=groq forces groq and marks the others unavailable`; `engine: groq is unavailable without a key`.
  - `engine: set stops the old sidecar before starting the new one` (assert order) and `engine: set while a session is live throws EngineLocked`.
  - `server: PUT /api/engine returns 409 while recording`; `server: session.json records the engine`.
- [ ] **Step 2:** Run `npx vitest run tests/config.test.ts tests/local-stt.test.ts tests/engine.test.ts tests/server.test.ts` and see them FAIL.
- [ ] **Step 3:** Implement. Log lines name the running engine ("local Parakeet", "local Whisper").
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Engine manager: pick Parakeet, Whisper or Groq; one sidecar at a time"`

### Task 5: Stream word buffer and line cutter

**Files:**
- Create: `src/server/stream-lines.ts`
- Test: `tests/stream-lines.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface StreamWord { text: string; startMs: number; endMs: number }
  export interface StreamUpdate { committedWords: StreamWord[]; committedThroughMs: number; tentative: string }
  export class StreamLines {
    constructor(opts?: { now?: () => number; setTimer?: typeof setTimeout });
    apply(update: StreamUpdate): void;           // ignores a horizon that goes backwards
    reset(): void;                                // stream lost: drop the horizon, keep words
    get live(): { committed: string; tentative: string } // committed text after the last taken span
    /** Text of words with startMs in [startMs, endMs), or null if the horizon didn't pass endMs within waitMs. */
    take(startMs: number, endMs: number, waitMs: number): Promise<string | null>;
  }
  ```

- [ ] **Step 1: Failing tests:**
  - `take resolves immediately when the horizon is already past endMs`.
  - `take waits for a later update`: the horizon reaches `endMs` 2 s after the call, and it resolves with the text.
  - `take returns null after waitMs`, using fake timers at 5000.
  - `take returns "" for a silent span once the horizon passes` (Review Focus 2).
  - `straddling word goes to the line its start falls in`: word `{startMs: 19900, endMs: 20300}` goes in `[0, 20000)` and not in `[20000, 40000)` (Review Focus 4).
  - `reset makes pending takes return null and keeps already-committed words`.
  - `live.committed excludes words already taken`.
- [ ] **Step 2:** Run `npx vitest run tests/stream-lines.test.ts` and see them FAIL.
- [ ] **Step 3:** Implement. Words are kept sorted by `startMs`. Words before the last taken `endMs` may be pruned after a take.
- [ ] **Step 4:** Run the tests and see them PASS.
- [ ] **Step 5:** Commit: `git commit -m "Cut chunk-shaped lines from committed stream words"`

### Task 6: Session uses the stream first, then the fallback

**Files:**
- Modify: `src/server/session.ts` (`SessionDeps`, `processChunk`), `src/server/stt.ts`, `src/server/index.ts:223-245`
- Test: `tests/session.test.ts`, `tests/stt.test.ts`

**Interfaces:**
- Consumes: `StreamLines` (Task 5).
- Consumes also: `engine.streaming()` (Task 4).
- Produces: `SessionDeps.stream?: StreamLines`, set at session creation only when `engine.streaming()` is true. `createTranscriber` gains `fallback(input): Promise<string>`, which routes to Groq when `deps.groq` is set and to local otherwise. The existing `transcribe` stays for the non-stream path.

- [ ] **Step 1: Failing tests:**
  - `session: stream text becomes the line and transcribe is not called`.
  - `session: stream text still passes through correct() and filterChunkText()`.
  - `session: take() null → fallback() is called with the chunk audio and the rolling prompt`.
  - `session: sidecar dies mid-stream → each later chunk gets exactly one line via fallback` (Review Focus 3). Call `reset()`, then send three chunks: three lines, indexes in order.
  - `session: silent chunk with a healthy stream → empty text, fallback not called` (Review Focus 2). Check what the transcript does with empty text today and match it.
  - `stt: fallback prefers Groq when a key is set`, and `stt: fallback uses local when groq is null`.
- [ ] **Step 2:** Run `npx vitest run tests/session.test.ts tests/stt.test.ts` and see them FAIL.
- [ ] **Step 3:** Implement. In `processChunk`, when `deps.stream` exists, call `take(startMs, endMs, 5000)` first. The Groq bias-prompt tail is built only on the fallback path.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Lines come from the stream; late or missing chunks fall back"`

### Task 7: WebSocket relay and the `live` event

**Files:**
- Create: `src/server/stream-relay.ts`
- Modify: `src/server/index.ts` (attach the WS server to the HTTP server), `src/server/events.ts` (add `{ type: "live"; committed: string; tentative: string }`), `package.json` (`ws`, `@types/ws`)
- Test: `tests/stream-relay.test.ts`

**Interfaces:**
- Consumes: `Config.localSttWsUrl`, `engine.streaming()` and `StreamLines`.
- Produces: `attachStreamRelay(server: http.Server, opts: { sessions: Map<string, Session>; config: Config; streaming: () => boolean; connectSidecar?: (url: string) => WebSocket })`, which handles upgrades on `/api/sessions/:id/stream`. The browser's first text message is `{ startSample: number }` and binary frames follow. The relay opens one sidecar WS per browser WS, adds `sessionId` and the glossary `vocabulary` to the start message, applies the sidecar's updates to the session's `StreamLines`, and publishes `live` events at most every 250 ms. If either side closes, it calls `stream.reset()`.

- [ ] **Step 1: Failing tests,** against a fake sidecar WS server:
  - `relay forwards frames and applies updates to the session's StreamLines`.
  - `relay refuses upgrades when streaming() is false`, with HTTP 404.
  - `relay resets StreamLines when the sidecar closes`.
  - `reconnect carries the new startSample through to the sidecar` (Review Focus 1).
  - `updates from a closed stream are ignored after a reconnect` (Review Focus 5). Each connection gets a generation number, and updates carrying an old generation are dropped.
- [ ] **Step 2:** Run `npx vitest run tests/stream-relay.test.ts` and see them FAIL.
- [ ] **Step 3:** Implement it, and in `index.ts` build each session's `StreamLines` when streaming is on.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Relay the browser's audio stream to the sidecar; publish live text"`

### Task 8: Browser streaming and the live line

**Files:**
- Create: `src/web/stream.js`
- Modify: `src/web/audio/recorder.js` (add an `onSamples(samples: Float32Array, offset: number)` callback beside `onChunk`), `src/web/app.js` (live line), `src/web/styles.css`
- Test: `tests/stream.test.js`

**Interfaces:**
- Consumes: the relay's protocol (Task 7) and the `live` SSE event.
- Produces: `createStreamer({ sessionId, frameSamples = 8000, connect = (url) => new WebSocket(url), backoffMs = [500, 1000, 2000, 5000] })` returning `{ push(samples, offset), close() }`. It frames samples into exact 8000-sample Float32 buffers, sends `{ startSample }` on every (re)connect with the offset of the next unsent sample, and drops frames while disconnected (the chunk path covers that audio).

- [ ] **Step 1: Failing tests:**
  - `frames are exactly 8000 samples regardless of push sizes`.
  - `reconnect sends startSample equal to the next unsent sample`.
  - `backoff follows 500, 1000, 2000, 5000, then stays at 5000`.
  - `no WebSocket is opened when the server says streaming is off`. The page learns this from a `streaming: boolean` field (from `engine.streaming()`) added to `POST /api/sessions`' response, so add that field and assert it in `tests/server.test.ts`.
- [ ] **Step 2:** Run `npx vitest run tests/stream.test.js tests/server.test.ts` and see them FAIL.
- [ ] **Step 3:** Implement. The live line sits under the last finished line. Committed text uses the muted text token and tentative text a lighter one, with no animation beyond the existing transcript's. When a `transcript` event arrives, the live line re-renders from the next `live` event, so nothing is double-shown.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS. Then run `npm run dev`, play a lecture WAV into Chrome as a fake mic (the method used on 18 Aug), and check that the live line moves within about 2 s and that finished lines replace it. Record what was seen.
- [ ] **Step 5:** Commit: `git commit -m "Stream mic audio from the browser and show live text"`

### Task 9: Engine picker and the memory/load readout

**Files:**
- Create: `src/server/load.ts`, `src/web/engine.js`
- Modify: `src/server/engine.ts` / `index.ts` (metrics on `GET /api/engine`), `src/server/session.ts` (oldest pending chunk age), `src/web/app.js`, `src/web/index.html`, `src/web/styles.css`
- Test: `tests/load.test.ts`, `tests/engine-view.test.js`, `tests/server.test.ts`

**Interfaces:**
- Produces:
  - `readPressure(exec?): Promise<1 | 2 | 4 | null>` from `sysctl -n kern.memorystatus_vm_pressure_level` (null if it fails). `loadLevel({ pressure, behindMs }): "normal" | "heavy" | "critical"` with the Global Constraints thresholds.
  - `GET /api/engine` adds `{ footprintMb: number | null, behindMs: number, load, pressure }`. `footprintMb` comes from the sidecar's `/health` (null on groq or when unreachable). `behindMs` is the sidecar's on parakeet-with-stream, otherwise the live session's oldest-pending-chunk age (0 when idle).
  - Web: `formatReadout({ current, footprintMb, load }) -> string`, e.g. `Parakeet · 410 MB · Load: normal`, `Groq · – · Load: normal`. A picker control (three options, unavailable ones disabled with their reason, whole control disabled while `locked`). Critical adds one line: "Memory is tight. Groq would lighten the next recording."
- [ ] **Step 1: Failing tests:**
  - `loadLevel: normal at pressure 1 and 4000 ms`; `heavy at pressure 2`; `heavy at pressure 1 and 6000 ms`; `critical at pressure 4`; `null pressure treated as 1`.
  - `readPressure parses "2\n" to 2 and returns null on error`.
  - `server: GET /api/engine includes footprintMb from the sidecar health` and `footprintMb is null on groq`.
  - `formatReadout` cases above; `picker disables options marked unavailable and the whole control while locked`.
- [ ] **Step 2:** Run the new tests and see them FAIL.
- [ ] **Step 3:** Implement. The readout sits in the recording bar; the picker sits beside the record button and follows `anti-vibecode`. The browser polls every 5000 ms only while the page is visible. After a switch, the readout shows the sidecar's `loading` state until `/health` says ready.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS. Then `npm run dev`, switch Whisper → Parakeet in Chrome, and check the readout changes and Activity Monitor's figure for the sidecar is within 10% of the shown MB. Record both numbers.
- [ ] **Step 5:** Commit: `git commit -m "Engine picker and memory/load readout"`

### Task 10: Docs

**Files:**
- Modify: `docs/ARCHITECTURE.md`, `README.md`

- [ ] **Step 1:** Rewrite the "journey of your voice" section and its diagram for the stream-first path with the chunk fallback. Update the settings table (`SCRIBE_LOCAL_MODEL` now Whisper only, `SCRIBE_PARAKEET_MODEL`, `SCRIBE_STREAM`) and describe the picker and the load readout. Add the build step to the README setup, and list what is still unverified: a real microphone, and an hour-long live session (as opposed to the spike's file replay).
- [ ] **Step 2:** Run `npm test`. Expected: PASS (the module-graph test covers the new web module).
- [ ] **Step 3:** Commit and push: `git commit -m "Document the Parakeet stream" && git push origin main`

### Task 11: Re-decode stream lines with the glossary (Caleb, 30 Nov 2026)

The native streaming API ignores `vocabulary`, so stream lines are never biased by the course glossary. Caleb chose to re-decode them.

**Files:**
- Modify: `src/server/session.ts` (`processChunk` / `transcribeChunk`), `src/server/stream-lines.ts` (leading-slack scope), `docs/ARCHITECTURE.md`, `README.md`
- Test: `tests/session.test.ts`, `tests/stream-lines.test.ts`

**Behaviour:**
- Applies only when the session streams (`SessionDeps.stream` set) and the session's glossary has at least one term. Otherwise nothing changes.
- When `take()` returns text (including `""`), the chunk audio is decoded once more through the local client (`POST /transcribe` with `vocabulary`, which runs on the sidecar's second model). That text, after `filterChunkText()` and `correct()`, becomes the line.
- If the local decode throws or is unavailable, the stream text is the line. Never Groq on this path. A null `take()` still goes to `fallback()` as today.
- The live line is unchanged (still from the stream).
- Leading slack in `StreamLines` applies only when `startMs` is within the first 1000 ms of the recording, not to a restored session's first segment.

- [ ] **Step 1: Failing tests:** `glossary session: stream text is replaced by the local re-decode`; `no glossary: stream text used, local not called`; `re-decode throws → stream text kept, line not failed, Groq not called`; `take() null with glossary → fallback() as before`; `stream-lines: slack does not cover a restored session's first segment`.
- [ ] **Step 2:** Run them and see them FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run typecheck` PASS. Then one real check: a short Parakeet session with a glossary containing a term the stream gets wrong, and record before/after text.
- [ ] **Step 5:** Commit: `git commit -m "Re-decode stream lines with the course glossary"`
