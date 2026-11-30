# Parakeet streaming spike: results

Date: 2026-11-29. This is the Phase 0 gate from `2026-11-29-parakeet-streaming-design.md`.

## What was run

The script `spike/parakeet_stream.py` (git-ignored) streamed the first 61 minutes of session `2026-09-23-18-59-09`, a BUSI 520 Excel lecture, through Parakeet Unified EN 0.6B Q8_0. It ran on the 8 GB M3 using transcribe.cpp v0.5.2 (`af4ea6d4`) built with Metal. Audio went in as 0.5 s frames at real-time pace, so the hour took an hour. The script logged a record every 10 s of audio and ran a solo `run()` decode of one 15 s chunk at minutes 5, 30 and 60. This session's chunks are 15 s long, not the 20 s the spec assumed.

The model reported its capabilities as streaming yes, vocabulary yes, timestamps at token level, and punctuation and inverse text normalisation no. The output was punctuated and cased anyway.

## Verdict

The model keeps up in real time across the full hour, so the gate passes on speed. Memory is the one open problem. The process footprint grew in a straight line, by about 4.3 MB per minute, so a three-hour lecture would reach roughly 1.2 GB. The fix is to restart the stream every 20 minutes or so, which the design's reconnect path already supports. Accuracy compared with Whisper is mixed, not better, and the spike could not test the glossary because this session has none.

## The seven questions

**1. Does it keep up?** Yes. Lag means the gap between the audio fed and the point the stream has finalised. It was flat for the whole hour:

| Window | Median lag | Worst lag | Worst time behind real time |
|---|---|---|---|
| 0 to 5 min | 1.52 s | 2.00 s | 1.73 s (model warm-up in the first 20 s) |
| 25 to 35 min | 1.52 s | 2.00 s | 0.17 s |
| 55 to 61 min | 1.52 s | 2.00 s | 0.16 s |

The 2.0 s ceiling is the model's own right-context buffer, which holds back text until it has heard what comes next. Feeding one frame took at most 244 ms after warm-up. Finalising the stream at the end took 0.15 s.

**2. Does memory stay flat?** RSS did, but the full footprint did not. RSS stayed between about 90 and 320 MB. However, macOS's `phys_footprint` also counts Metal buffers, and it rose steadily:

| Minute | 0 | 10 | 20 | 30 | 40 | 50 | 60 |
|---|---|---|---|---|---|---|---|
| Footprint (MB) | 216 | 269 | 314 | 352 | 393 | 435 | 478 |

Over the same hour, the time `snapshot()` took rose from 6 ms to about 48 ms, because each snapshot returns every token since the stream began. The native stream therefore appears to keep its whole history. A little of the growth may be the script's own word list, but 9,258 words cannot account for 260 MB. As a result, the sidecar should end the stream and start a fresh one at a chunk boundary about every 20 minutes. It would pass the current sample offset, as a reconnect already does, so times stay on the recording's clock. Task 3 should confirm that a reset returns the footprint to about 150 MB.

**3. Do committed words carry times during the stream?** Yes, but only at token level. `snapshot().words` is always empty for this model. Committed tokens carry start and end times, so the script joins sub-word tokens into words, and every word it built had times. This is the path Task 3 should use.

**4. Is there a commit horizon?** Yes. `StreamUpdate.audio_committed_ms` gives it, and it always equalled `input_received_ms - buffered_ms`. Lines can be cut against it as the design says.

**5. Does `supports("vocabulary")` hold?** The model reports true. The spike did not check whether it changes the output, because session `2026-09-23-18-59-09` has no glossary.

**6. What does a solo decode cost during the stream?** It cannot run on the same model. `run()` raises `Busy: a stream is active on this model` while a stream is live, so the design's plan to queue `/transcribe` behind the stream with a lock cannot work. A second model instance does work. It loaded in 0.04 s because it shares the memory-mapped weights, and it added about 80 MB of footprint. On that second instance, a 15 s chunk took 0.36 to 0.38 s, of which about 220 ms was encoding and 115 ms decoding. The stream's lag did not rise during or after any of the three solo decodes.

**7. How does it compare with Whisper?** Neither model is clearly better on this lecture. Whisper's local transcript of the same session has 9,982 words and Parakeet's has 9,258, but most of the gap is filler, because Parakeet drops "um" and repeated words. Parakeet also adds punctuation and capitals, which Whisper's local output lacks.

Here are the places where the two differ on a name or term:

| What the lecturer said | Whisper | Parakeet |
|---|---|---|
| Paydex score (a credit score) | paydex | payback (both times) |
| grit our teeth | grit | grid |
| return true | free (once) | true |
| two Carolines | two cairliners | two carolines |
| Roheel (a student) | roheel | rogill |
| Kenan-Flagler OneDrive | kena flagger | kingdom flag or |

Both models spelled the term consistently within the hour. "IFS" appeared 14 or 15 times in each transcript with the same spelling throughout, and Parakeet wrote "payback" both times rather than drifting. The design expected one continuous stream to stop a term changing spelling mid-lecture, and this fits that, but the session has no term that drifted under Whisper either, so the spike cannot show the improvement. Kenan-Flagler and Paydex are exactly what a glossary passed as `vocabulary` should fix, so testing that on a session with a glossary is the next accuracy check.

## Changes the design needs

1. **Fallback without a Groq key uses a second model instance**, not a lock. It shares the weights, costs about 80 MB and takes about 0.4 s per chunk without slowing the stream.
2. **The stream restarts about every 20 minutes** at a chunk boundary, with the current sample offset, to cap memory.
3. **Words come from tokens.** Committed tokens are joined into words with their times, because the model returns no word list.
4. **Tentative text is always empty** for this model with the default commit policy. The live line will show committed text only, about 1.5 s behind the speaker.

## Correction, 30 Nov 2026

The answer to question 7 assumed a glossary passed as `vocabulary` would reach the live stream, and it does not. The vendored transcribe.cpp applies vocabulary only in its offline decoders: its streaming API logs "vocabulary terms are not applied on the streaming API yet" and drops the terms (`src/arch/parakeet/model.cpp`, around line 3494). As a result, a glossary cannot fix Kenan-Flagler or Paydex on streamed lines. It reaches only the chunks that fall back to a whole-chunk `run()`, and every line still passes through Scribe's edit-distance term correction afterwards. Re-decoding each chunk with `run(vocabulary=...)` would bring the glossary back to every line, but it was not built.
