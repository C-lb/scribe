# Live Parakeet streaming for Scribe

Date: 2026-11-29. Status: draft for Caleb's review.

## Why

Caleb wants two things from Scribe, and named both on 29 Nov 2026:

1. **Words while the lecturer speaks.** Today a line appears only after its ~20 s chunk has been cut, uploaded and transcribed, so the transcript runs 20 to 30 s behind the room.
2. **Better accuracy.** In particular the proper-noun drift seen on the first real run, where "RAFT" became "raft" and then "RAF" within one lecture. That drift happens because each chunk is decoded with no audio on either side of it, and the wrong spelling then feeds the next chunk's bias prompt.

He asked for the model that Handy (github.com/cjpais/Handy) uses for live transcription. That is **Parakeet Unified English 0.6B**, an NVIDIA model that Handy recommends by default and that supports streaming. Streaming means the model accepts audio a fraction of a second at a time and returns text as it goes, split into *committed* words (final) and *tentative* words (its current guess for the last moment, which may still change). Whisper cannot do this, because it only transcribes a finished clip.

## Goals

- Live text appears in the transcript view within about 2 s of being spoken.
- One continuous stream decodes the whole lecture, so a term spelled one way stays spelled that way.
- Lines in the saved transcript keep their current shape: one line per chunk, with `index`, `startMs`, `endMs` and `text`. Everything built on lines keeps working unchanged: per-line audio playback, flags, line edits, captions, summaries, Obsidian mirroring, export and the session library.
- Groq stays as the fallback, and `SCRIBE_STT=groq` still means "never run anything locally".

## Non-goals

- Speaker diarisation, system-audio capture and re-transcribing old sessions.
- Changes to the summary, export or library features.
- Live text when the local model is unavailable. In that case Scribe behaves exactly as it does today, on Groq.

## Anti-goals

These would make the work a failure even if it technically runs:

- **Losing audio or lines compared with today.** The chunk upload and saved chunk audio stay as they are, so a stream failure can never cost a line.
- **Final lines worse than today's.** If the stream's text for a chunk is missing or late, that chunk is decoded on its own instead, so a line is never emptier than the current pipeline would make it.
- **Live text that drifts further and further behind.** If the model can't keep up in real time on Caleb's 8 GB M3, the live view is a fake, and the spike (below) must show this before anything else is built.

## Constraints

- **Hardware:** an 8 GB Apple Silicon M3, with Chrome open alongside. Only one local speech model may be loaded at once.
- **Engine availability:** Handy runs Parakeet through transcribe.cpp (github.com/handy-computer/transcribe.cpp), a C/C++ library built on ggml with Metal support. Its Python bindings are on PyPI as `transcribe-cpp` 0.5.2, but the package says it is still in development and has no compiled wheels. A locally built `libtranscribe` must be supplied through `TRANSCRIBE_LIBRARY`, so Scribe needs a one-off build step. This needs CMake and the Xcode command-line tools.
- **Model file:** `handy-computer/parakeet-unified-en-0.6b-gguf`, file `parakeet-unified-en-0.6b-Q8_0.gguf` (731 MB), pinned to revision `7e948f21b7bdbac698d3318db9d350f1096f3b6c`, the revision Handy's catalogue pins. Weights are memory-mapped, so they sit in reclaimable page cache rather than in the process's own memory.
- **Existing conventions:** a Python sidecar started by the Node server through `uv run --with ...`, watching its parent pid so it never outlives the server, with `/health` reporting `loading` or `ready`. The new sidecar follows the same pattern.

## Approaches considered

- **A. Live preview over today's chunks.** Stream for display only and keep decoding each chunk separately for the saved line. This is the smallest change, but the drift stays and every second of audio is decoded twice.
- **B. Stream only.** The stream's committed text becomes the transcript and chunks become audio storage only. This fixes drift, but it means rewriting the line model that playback, flags and edits are keyed to, and live text disappears whenever Groq is in use.
- **C. One stream, cut into chunk-shaped lines.** Caleb picked this on 29 Nov 2026. The stream drives the live view, and when a chunk closes, the committed words that fall inside that chunk's time span become its line. A gets the live view without fixing drift, and B fixes drift but costs the line model, whereas C gets both and keeps lines as they are. It costs more than A because words must be matched to chunk spans, and because each chunk needs a fallback.

## The design

### Phase 0: spike before building (gate)

Before any product code, a throwaway script checks that the plan can work on this Mac. The script builds transcribe.cpp with Metal, loads the Q8_0 model, and streams at least one hour of real lecture audio through `session.stream()` in ~0.5 s frames, at real-time pace. The audio comes from an existing session's `audio.wav` under `~/scribe/sessions/`. The spike answers these questions and writes the numbers to `docs/superpowers/specs/2026-11-29-parakeet-spike-results.md`:

1. Does it keep up? Record the lag between audio fed and committed text, at the start, at 30 min and at 60 min.
2. Does memory stay flat? Record the sidecar's RSS over the hour, and say whether the stream needs resetting periodically to stay flat.
3. Do committed words carry start and end times *during* the stream, or only in the final `snapshot()`? This decides how lines are cut (see Cutting lines).
4. Does transcribe.cpp expose how far through the audio the stream has finalised (its commit horizon), or only the words? Lines are cut against this position, as explained in Cutting lines.
5. Does `model.supports("vocabulary")` hold for this model?
6. What does a solo `session.run()` decode of a 20 s chunk cost while the stream is running: its own time, and how much it adds to the stream's lag? This decides whether a local fallback can run during a live stream at all.
7. How does the transcript compare with what local Whisper produced for the same session? Note in particular whether proper nouns hold their spelling.

If the model falls behind real time, or memory grows without bound, the work stops there and Caleb is told, with the numbers. Phase 1 starts only after he has seen the results.

### Pieces

**Build script, `stt/build_transcribe.sh`.** Clones transcribe.cpp at a pinned commit into a git-ignored folder, builds it with Metal into a shared library, and prints the library path. The server finds the library at that fixed path. If the library is missing, the server logs one line saying how to build it and runs on Groq, the same way it handles a missing `uv` today.

**Sidecar, `stt/parakeet_server.py`.** Replaces `stt/whisper_server.py`, because two local models won't fit alongside Chrome in 8 GB. It loads the model once and exposes:

- `GET /health`, returning `loading` or `ready`, as today.
- `POST /transcribe`, which takes one chunk as a 16 kHz mono WAV and runs it through `session.run()`. Its request and response match the current sidecar, so `local-stt.ts` and the chunk-by-chunk fallback barely change.
- `WS /stream`, a WebSocket that takes binary frames of 16 kHz mono float32 PCM. The first message is JSON: `{ "sessionId", "startSample", "vocabulary": [...] }`. The sidecar sends back JSON updates of the form `{ committedWords: [{ text, startMs, endMs }], committedThroughMs, tentative: "..." }`, where `committedWords` holds only the words committed since the previous update. `committedThroughMs` is the point in the recording up to which the stream's text is final, including stretches of silence with no words in them. One stream at a time is enough, because Scribe records one session at a time.

**Browser, `src/web/audio/recorder.js` and a new `src/web/stream.js`.** The worklet and downsampler already produce 16 kHz samples. Alongside the existing chunker, the recorder now also sends those samples in ~0.5 s frames to a new server WebSocket at `/api/sessions/:id/stream`. Every frame carries its sample offset from the start of recording. The chunk path is not changed: chunks are still cut at quiet moments, uploaded and saved.

**Server.** A new WebSocket route relays browser frames to the sidecar's `/stream`, and the sidecar's updates feed two things:

- A new SSE event, `{ type: "live", committed: string, tentative: string }`, carrying the committed text since the last finished line plus the tentative tail.
- A per-session buffer of committed words with their times, which is used to cut lines.

**Transcript view, `src/web/app.js`.** Shows one grey "live" line under the last finished line: committed words in normal grey and tentative words lighter. When a finished line arrives over SSE, the words it covers leave the live line.

### Cutting lines

Chunk times and stream times come from the same 16 kHz sample count in the browser, so they share a clock. When chunk *i* arrives with `[startMs, endMs)`:

1. Wait until `committedThroughMs` passes `endMs`, for at most 5 s. The wait is on the stream's position rather than on word times, because chunks are cut at quiet moments, so there is usually no word just after `endMs` to wait for.
2. Take the committed words whose start time falls in `[startMs, endMs)`, join them, and apply the existing glossary `correct()` and the hallucination filter. The result becomes line *i*, and it may be empty if the chunk held no speech.
3. If the stream didn't get past `endMs` in time, or the stream is down, the chunk is decoded on its own by the fallback below.

If spike question 3 finds that committed words carry no times during the stream, the builder uses the sample count fed so far as the time of each commit, and says how far off that is. Similarly, if spike question 4 finds no commit horizon, the builder estimates it as the samples fed minus the span still tentative, and reports the error.

**Fallback route.** A chunk that misses the stream goes to Groq whenever a Groq key is set, and to the local `POST /transcribe` only when there is no key (`SCRIBE_STT=local`). There are two reasons. First, a local decode competes with the live stream for the same GPU on the same sidecar, so a late stream would make the next chunk later still. Second, Groq runs Whisper with the rolling bias prompt (the previous line's tail), so fallback lines match today's quality. Parakeet is a transducer model and takes no free-text prompt, so a solo Parakeet decode could only take the glossary as `vocabulary`. When the local route is used, the sidecar serialises `/transcribe` behind the stream with a lock, and spike question 6 says what that costs. The rolling bias prompt is kept for the Groq path only, because the stream keeps its own context. Glossary terms go into the stream as `vocabulary` if spike question 4 says the model supports it. Otherwise they only feed `correct()`.

### Failure and restart

- If the stream drops mid-lecture (sidecar crash, or a server restart), the browser reconnects with backoff and sends a fresh start message with the current sample offset, so times stay on the recording's clock. Chunks recorded during the gap go through the chunk-by-chunk fallback.
- If the browser tab reloads, the stream simply restarts. The chunk path already handles reloads.
- On `SCRIBE_STT=groq`, the browser never opens the stream WebSocket and no sidecar starts.

### Configuration

- `SCRIBE_LOCAL_MODEL` now names the GGUF repo and file, and defaults to the pinned Parakeet Unified Q8_0 above.
- `SCRIBE_STREAM=false` turns streaming off and keeps Parakeet chunk-by-chunk only. This exists for measuring and for emergencies.
- The meanings of `SCRIBE_STT` (`auto`, `local`, `groq`) are unchanged.

### Docs

Update `docs/ARCHITECTURE.md`, which currently describes Whisper on Groq as the main path, and the README's setup section with the build step.

## Amendment, 29 Nov 2026: engine picker, memory readout and spike findings

The spike (`2026-11-29-parakeet-spike-results.md`) found Parakeet fast enough but no more accurate than Whisper. Caleb then asked to choose between the two in the app, and to see how much memory transcription uses and whether the load is heavy. This section replaces the earlier parts of this spec where they conflict.

**Parakeet sits beside Whisper instead of replacing it.** `stt/whisper_server.py` stays. Both sidecars listen on the same loopback port, and only one runs at a time, because 8 GB cannot hold both models next to Chrome.

**The picker.** The app has a setting with three choices:

- **Parakeet (live text):** the stream design in this spec.
- **Whisper (chunk by chunk):** Scribe exactly as it worked before this work, with no live line.
- **Groq (cloud):** no local model runs.

The server saves the choice to `<sessionsDir>/../engine.json`, so it survives restarts. It defaults to Parakeet when the transcribe.cpp library is built and to Whisper otherwise. The choice is locked while a recording is live. When it changes, the server stops the running sidecar, waits for it to exit and starts the other one, and the new model takes a few seconds to load. Groq is offered only when a Groq key is set. `SCRIBE_STT=groq` still means nothing runs locally, so it forces the Groq choice and disables the other two. Each session records which engine it used in `session.json`.

**The readout.** The recording bar shows the engine, its memory and the load, for example `Parakeet · 410 MB · Load: normal`.

- **Memory** is the running sidecar's own `phys_footprint`, which it reports in `/health`. That figure includes Metal GPU buffers and matches the Memory column in Activity Monitor, whereas RSS undercounts it by more than half. It reads "–" on Groq.
- **Load** combines macOS's memory pressure level (`sysctl kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical) with how far transcription has fallen behind. It reads **normal** when pressure is normal and transcription is under 5 s behind, **heavy** when pressure is at warning or transcription is more than 5 s behind, and **critical** when pressure is critical. Critical adds one line suggesting Groq for the next recording. On Parakeet, "behind" is the gap between audio received and the stream's commit horizon. On Whisper and Groq it is the age of the oldest chunk still waiting for a line.
- The browser reads both from `GET /api/engine` every 5 s.

**Spike findings folded in.**

- `run()` raises `Busy` on a model that is streaming, so the lock described under Fallback route is replaced. The Parakeet sidecar loads a second model instance for `POST /transcribe`. It shares the memory-mapped weights, costs about 80 MB and decodes a 15 s chunk in about 0.4 s without slowing the stream.
- The stream's footprint grows about 4.3 MB per minute, so the sidecar finishes the stream and opens a fresh one after every 20 minutes of audio. The new stream takes the current sample offset, so times stay on the recording's clock.
- The model returns no word list. Words are built by joining committed sub-word tokens, which carry start and end times.
- Tentative text is always empty for this model, so the live line shows committed text only.

## Calls I made that Caleb didn't

- Parakeet replaces local Whisper outright rather than sitting beside it, because 8 GB can't hold both.
- The 5 s wait before falling back to chunk-by-chunk decoding.
- Chunks that miss the stream go to Groq when a key is set, rather than to local Parakeet. This sends those chunks' audio to the cloud, as `auto` already does today while the model loads.
- Lines are cut against the stream's commit horizon (`committedThroughMs`) rather than against word times.
- A spike that gates everything else, with Caleb seeing the numbers before Phase 1.
- Q8_0 as the model file, because it is the quantisation Handy recommends.

## Left to the builder

- The WebSocket library on the Node and Python sides.
- Frame size, within 0.25 to 1 s.
- The exact styling of the live line, within the anti-vibecode standards.
- How the reconnect backoff is tuned.
