# How Scribe works

This page explains how Scribe turns a lecture into notes. It is written to be readable
by someone who has never seen the code. There is a table of exact settings at the
bottom for people who want the numbers.

## The short version

You press record. Scribe listens through your microphone and turns the sound into words
in two ways at once. A live stream shows words within two or three seconds, and the sound is
also chopped into small pieces that become the saved transcript lines. Scribe glues the
words back together into a transcript. While that happens, it also keeps writing a summary of
what has been said so far. When you press stop, it writes the full notes.

Think of it like a friend sitting next to you in class. They listen, they scribble
down what the lecturer says, and every few minutes they jot a short summary in the
margin so you can see the shape of the lesson without rereading everything.

## The journey of your voice

```mermaid
flowchart TD
    A[Microphone] --> S[Stream every half second<br/>to the Parakeet sidecar]
    A --> B[Chop into pieces<br/>at quiet moments]
    S --> S2[Live words appear<br/>in the browser]
    S --> S3[Server keeps the words<br/>the stream has settled on]
    B --> C{Is this piece<br/>silent?}
    C -->|Yes| D[Throw it away.<br/>Never sent.]
    C -->|No| T{Did the stream<br/>cover this piece<br/>within 5 seconds?}
    T -->|Yes| S4[Cut the piece's words<br/>out of the stream]
    T -->|No| E[Shrink to 16kHz<br/>and save as WAV]
    E --> F[Send to Groq, or to<br/>the local model if no key]
    S4 --> G{Is the answer<br/>a known lie?}
    F --> G
    G -->|Yes| H[Drop it.<br/>Write nothing.]
    G -->|No| I[Fix course words,<br/>e.g. Nyquist]
    I --> J[Add a line to<br/>the transcript]
    J --> K[Show it in the<br/>browser instantly]
    J --> L[Every few minutes,<br/>Claude writes a summary]
```

This is the path when the engine is Parakeet. With Whisper or Groq there is no stream,
so every piece takes the bottom branch: it is shrunk, sent to that engine, and checked.
The stream is a bonus on top of the pieces, never a replacement for them. If the stream
is down, late or never connected, the pieces still carry every word.

### 1. Listening

The browser takes sound from your microphone. Sound is just numbers: thousands of
tiny measurements of air pressure every second.

### 2. Chopping it up

Scribe cannot send an entire hour of lecture at once, so it cuts the sound into
pieces of roughly twenty seconds.

Here is the clever part. It does **not** cut on a timer. A timer would often cut
right through the middle of a word, and half a word turns into either nothing or the
wrong word. Instead Scribe looks at the sound and finds the **quietest moment** in a
window between fifteen and twenty five seconds, which is almost always the tiny gap
between two words, and cuts there.

### 3. Throwing away silence

Before anything is sent, Scribe measures how loud the piece is. If it is basically
dead air, the piece is deleted and never sent.

The rule is deliberately strict about what counts as silent. Sending a quiet piece by
mistake only costs a fraction of a penny. Deleting a real piece by mistake loses a
chunk of your lecture forever. So a piece has to be genuinely, properly silent before
it gets dropped.

### 4. Turning sound into words

Scribe has three engines, and you pick one in the header before you press record. The
choice is locked while a recording is running.

- **Parakeet** is a speech to text model made by NVIDIA. It runs on your Mac in a small
  helper program (the "sidecar"), and it is the only engine that can work on a stream.
  While you speak, the browser sends the microphone sound to the server every half
  second, and the server passes it to the sidecar. The sidecar answers with words it has
  settled on, each with a start and end time, and with how far into the recording it is
  sure of. The browser shows these words as a live line within two or three seconds,
  long before the first twenty second piece is complete.
- **Whisper** is a model made by OpenAI. It also runs on your Mac, but it only reads
  whole pieces, so a line appears after the piece ends. This is how Scribe worked before
  Parakeet was added.
- **Groq** is a company whose chips run Whisper very fast in the cloud. It also reads
  whole pieces.

Only one local model runs at a time, because an 8 GB Mac cannot hold both next to a
browser. Changing the engine stops the running sidecar, waits for it to exit and starts
the other one, which takes a few seconds. The choice is saved to `engine.json`, in the
folder that holds the sessions folder, so it survives a restart. Without a saved choice,
Scribe uses Parakeet if its library has been built (see the README) and Whisper if not.

**How a Parakeet piece becomes a line.** The twenty second pieces still exist and still
decide where lines start and end. When a piece arrives, the server asks the stream for
the words that fall inside that piece's time span. A span counts as complete once the
stream's "settled" point has moved past its end. If that has not happened within five
seconds, the piece is transcribed the old way instead: by Groq when a key is set and
`SCRIBE_STT` is not `local`, and by the local sidecar otherwise.

**A gap in the stream sends its piece to the fallback.** The server records which
stretch of the recording each stream connection heard. A connection covers the span from
the sample it started at to its settled point. When a stream is lost (the sidecar
crashes, the network drops, the server restarts, or the browser reconnects before the
sidecar sent its last words), the audio between the old stream's settled point and the
new stream's starting sample was never turned into words. A piece whose span crosses
such a gap is therefore transcribed the old way, from the audio already in the piece,
instead of being cut short. The first stream of a recording may start up to a second
late without counting as a gap, because the browser's first 100 to 300 ms go nowhere
while the connection opens. That allowance covers only the first second of the
recording. A session restored after a server restart also opens its new stream a little
late, but nobody heard the audio it missed, so the piece that spans the restart still
goes to the fallback.

**The stream restarts itself.** Over the spike's one hour replay, the sidecar's memory
grew by about 4.3 MB a minute, because the native stream keeps its whole history. So after
every 20 minutes of audio the sidecar closes the stream and opens a new one, carrying on
from the current sample position so times stay on the recording's clock.

**Capitals and punctuation can change at a restart.** How each native stream begins
decides whether Parakeet writes cased, punctuated text or plain lowercase, and it keeps
that style for the life of the stream. As a result, each reconnect and each 20-minute
restart can switch the transcript between a cased stretch and a lowercase one. With a
glossary, the lines come from separate whole-piece decodes instead (see below), and each
of those picks its own style, so casing can change from one piece to the next.

**Stream lines are decoded again with the glossary.** The vendored transcribe.cpp
ignores vocabulary on its streaming API, so the stream itself is never biased toward the
course's terms. Its whole-clip decode does honour vocabulary, however, and the sidecar
runs that decode on a second copy of the model, so it can work while the stream keeps
going. When a session has at least one glossary term, each piece the stream covered is
therefore sent once more to the sidecar's `/transcribe` with the terms as vocabulary,
and that text becomes the line instead of the stream's. A silent span is decoded again
too, because Parakeet does not invent speech on silence the way Whisper does, the
silence filter still runs on the result, and the whole-clip decode can pick up a quiet
word the stream dropped. The cost is one extra local decode per piece. It took 0.3 to
0.8 s for a 15 second piece with the sidecar otherwise idle, and an estimated 2 s or so
while the stream is busy, a figure that has not been measured with a live stream
running. The re-decode gets one attempt and five seconds. If it fails or runs out of
time (the sidecar is loading, gone, hung, or returns an error), the stream's text stays
as the line, the piece is not marked failed, and Groq is never asked. The server logs
only the first such failure in each session. The stream's text also stays when the
re-decode comes back empty, or as a phrase the silence filter removes, while the stream
had real words, so the re-decode can add words but never erase the stream's. A session without glossary terms
skips this step and uses the stream's text as before. The live text on the page still
comes from the stream. Every line, streamed or not, then goes through the same term
correction, which swaps a word for a course term when the two are within a small edit
distance, so "paydex" becomes "Paydex" and a near miss such as "RAF" becomes "Raft".

On the 23 September session, the piece from 30 to 45 s came back as "payback score"
without vocabulary and "paydex score" with `Paydex,Kenan-Flagler`. The piece from 15 to
30 s already said "paydex" in the whole-clip decode without vocabulary, although the
stream had written "payback" there.

**A crashed sidecar comes back.** If a sidecar exits when nobody asked it to, Scribe
starts it again after 2 seconds, then 5, then 15, and every 15 seconds after that. The wait
goes back to 2 seconds once a sidecar has stayed up for a minute. Pieces that arrive while
it is down take the fallback path.

**The readout.** Next to the timer, the recording bar shows a line such as
`Parakeet · 410 MB · Load: normal`. The browser refreshes it every 5 seconds, but only
while the page is visible.

- **Memory** is the sidecar's own `phys_footprint`, which it reports on its `/health`
  address. This is the figure in the Memory column of Activity Monitor. It includes the
  GPU buffers that the plainer "resident memory" number leaves out, which in the spike
  was more than half of the total. It shows a dash on Groq, where nothing runs locally.
- **Load** combines macOS's memory pressure level with how far transcription is behind.
  It reads `normal` when pressure is normal and transcription is no more than 5 seconds
  behind. It reads `heavy` when the system reports warning pressure or transcription is
  more than 5 seconds behind. It reads `critical` when the system reports critical
  pressure, and then a second line suggests Groq for the next recording, if Groq is one
  of the engines on offer. "Behind" on Whisper and Groq is the age of the oldest piece
  still waiting for its line. On Parakeet it is the larger of that age and the gap
  between the audio received and the stream's settled point, so pieces queued for the
  fallback after a stream drop still count.

### 5. Whisper is a guesser, not a listener

This matters more than anything else on this page. It applies to Whisper, which runs on
Groq or locally. Parakeet works differently, and Scribe has not shown that it makes the
same mistake, but the checks below run on every line whichever engine wrote it.

Whisper does not "hear words and write them down". It writes the **most likely next
word**, over and over, using the sound as a hint. It is closer to a very good guesser
than to a tape recorder.

That is why it is so good at accents, mumbling and background noise. It is also why
it does something strange: **when it hears nothing at all, it does not return an
empty answer.** It still guesses. And because it learned from millions of hours of
YouTube videos with subtitles, its favourite guess for silence is whatever people say
at the end of YouTube videos:

> "Thank you."
> "Thanks for watching!"
> "[Music]"

It writes these confidently, in perfect grammar, when the room was completely quiet.

### 6. Why one small lie becomes a big one

When it sends a piece to Whisper, Scribe tells it what was said just before, so it keeps spelling names and
technical terms the same way through the whole lecture. That is genuinely useful. It
is how "Nyquist" stays "Nyquist" instead of becoming "nikeist" halfway through.

But it creates a trap. If a fake "Thank you." gets written down, it becomes part of
what Scribe tells Whisper next time. That makes "Thank you." more likely again. Which
gets written down. Which makes it more likely again.

One mistake can walk through an entire quiet stretch of a lecture and fill it with
dozens of fake "Thank you." lines.

Scribe stops this in two places:

1. **Before sending.** The silence check in step 3. If no sound goes out, no lie comes
   back.
2. **After receiving.** A list of about twenty five known fake phrases. If the *whole*
   piece is nothing but one of them, it is thrown away and never written down, so it
   can never be fed back in.

The second check is deliberately gentle. It only fires when the entire piece is the
suspicious phrase. If a lecturer says "thank you" in the middle of a real sentence,
that is a real thank you, and it is kept.

### 7. Writing it down

The text gets a last pass to fix course specific words, then becomes a line in the
transcript with a timestamp, and appears in your browser straight away.

Every few minutes, everything said so far is sent to **Claude**, which writes a
running summary in the side panel. When you press stop, Claude reads the whole
transcript once more and writes the final revision notes.

## Two design choices worth knowing

**The browser never waits.** When a piece of audio is uploaded, the server replies
"got it" immediately, before doing any transcription. Recording must never stutter
because the network is slow. Finished text is pushed to the page separately as it
becomes ready.

**Everything stays on your machine.** The server only accepts connections from your
own computer, and it refuses commands that come from other websites. Audio and
transcripts are written to a folder on your disk. The only things that leave are the
audio pieces going to Groq and the transcript text going to Claude. With Parakeet or
Whisper chosen, audio goes to Groq only for a piece the local engine could not handle in
time, and never at all when `SCRIBE_STT=local`.

## Exact settings

| Thing | Value | Where |
| --- | --- | --- |
| Groq transcription model | `whisper-large-v3-turbo` | `src/server/groq.ts` |
| Local Whisper weights | `SCRIBE_LOCAL_MODEL`, default `mlx-community/whisper-large-v3-turbo` | `src/server/config.ts` |
| Parakeet weights | `SCRIBE_PARAKEET_MODEL`, a `repo/file.gguf@revision` string, default the pinned Q8_0 file at revision `7e948f21b7bdbac698d3318db9d350f1096f3b6c` | `src/server/config.ts` |
| Live stream | `SCRIBE_STREAM`, default on; `false` keeps Parakeet piece by piece with no live line | `src/server/config.ts` |
| Engine rule | `SCRIBE_STT`: `auto`, `local` or `groq`; `groq` runs nothing locally and forces the Groq choice | `src/server/config.ts` |
| Saved engine choice | `engine.json`, beside the sessions folder | `src/server/engine.ts` |
| Stream frame | 0.5 s, 8000 samples of 16 kHz float32 | `src/web/stream.js` |
| Wait for the stream | 5 s, then the piece is transcribed the old way | `src/server/session.ts` |
| Stream restart | after 20 minutes of audio | `stt/parakeet_server.py` |
| Live line rate | at most one update every 250 ms | `src/server/stream-relay.ts` |
| Heavy load | system warning pressure, or more than 5 s behind | `src/server/load.ts` |
| Critical load | system critical pressure | `src/server/load.ts` |
| Summary model | `claude-opus-5` | `src/server/claude.ts` |
| Chunk length | ~20s, cut in a 15 to 25s window | `src/web/audio/chunker.js` |
| Quiet frame scanned | 100 ms | `src/web/audio/chunker.js` |
| Silence threshold | RMS 0.0025, about -52 dBFS | `src/web/audio/level.js` |
| Audio sent as | 16 kHz mono, 16-bit PCM WAV | `src/web/audio/resample.js`, `wav.js` |
| Randomness | temperature 0 on Groq, so the same audio gives the same text | `src/server/groq.ts` |
| Retries | 3 attempts, backoff, honours `retry-after` | `src/server/retry.ts` |
| Server address | `127.0.0.1:4747` | `src/server/index.ts` |

## Where the code lives

**Browser side, `src/web/`**

| File | Job |
| --- | --- |
| `audio/worklet.js` | Taps the microphone on the audio thread |
| `audio/level.js` | Measures loudness, decides what counts as silence |
| `audio/chunker.js` | Finds the quiet moment to cut at |
| `audio/resample.js` | Shrinks the audio to 16 kHz without losing samples |
| `audio/wav.js` | Writes the WAV file |
| `audio/recorder.js` | Runs the whole recording, handles the mic being taken away |
| `upload.js` | Queues pieces and sends them |
| `stream.js` | Sends the live audio stream to the server and reconnects if it drops |
| `engine.js` | The engine picker and the memory and load readout |
| `app.js` | The page itself |

**Server side, `src/server/`**

| File | Job |
| --- | --- |
| `groq.ts` | Calls Whisper on Groq |
| `engine.ts` | The engine picker: which sidecar runs, the saved choice, the readout's numbers |
| `local-stt.ts` | Starts and talks to the local sidecar |
| `stt.ts` | Sends each piece to the chosen engine and picks the fallback |
| `stream-relay.ts` | Passes the browser's audio stream to the Parakeet sidecar and the live words back |
| `stream-lines.ts` | Keeps the stream's words and cuts them into lines |
| `load.ts` | Reads macOS memory pressure and works out the load level |
| `hallucination.ts` | The list of known fake phrases |
| `session.ts` | Runs one recording, one piece at a time, in order |
| `transcript.ts` | Holds the lines |
| `claude.ts` | Running and final summaries |
| `index.ts` | Routes and static files |

**Shared, `src/shared/`**

Used by both sides. It is served to the browser at `/shared`, which is easy to
forget: a browser file importing from here will 404 and take the whole page down
with it if that mount is ever removed. See `tests/module-graph.test.ts`, which
exists to catch exactly that.

**Local sidecars, `stt/`**

| File | Job |
| --- | --- |
| `parakeet_server.py` | Runs Parakeet: the live stream, the single piece fallback, `/health` |
| `whisper_server.py` | Runs local Whisper, piece by piece |
| `build_transcribe.sh` | Builds the library Parakeet needs |
