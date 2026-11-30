"""Local Parakeet for Scribe: a live stream plus a chunk decoder, one port.

Scribe's Node server spawns this with
`uv run --with transcribe-cpp==0.5.2 --with websockets --with numpy` and the
env var TRANSCRIBE_LIBRARY pointing at the Metal build of transcribe.cpp
(stt/build_transcribe.sh). It sits beside stt/whisper_server.py; only one of
the two runs at a time.

  GET  /health   -> {"ready", "state": "loading"|"ready"|"error",
                     "footprintMb", "behindMs", "model", "error"}
  POST /transcribe?language=en&vocabulary=a,b   body: 16 kHz mono 16-bit WAV
                 -> {"text": str, "duration": float}       (503 while loading)
  WS   /stream   first text message {"sessionId", "startSample", "vocabulary"},
                 then binary float32 LE frames. Each frame gets one reply:
                 {"committedWords": [{"text", "startMs", "endMs"}],
                  "committedThroughMs": int, "tentative": str}
                 Times are on the recording clock (startSample / 16 added).
                 Only one stream at a time; a second gets close code 4409.
                 A text {"type": "finish"} finalises the stream, sends one last
                 update with "final": true and committedThroughMs at all audio
                 received, then closes 1000. A plain close drops the tail.

`run()` raises Busy on a model whose stream is live, so /transcribe decodes on
a second Model loaded from the same file (the weights are memory-mapped and
shared; it costs about 80 MB). The native stream keeps its whole history and
its footprint grows about 4.3 MB a minute, so after --restart-after-ms of
audio the stream is finalised and a fresh one opened at the current sample
offset, inside the same WebSocket.

The stdlib HTTP server serves everything. websockets' own servers only accept
GET handshakes, so they can't also take POST /transcribe on the same port;
instead the /stream handler hands its socket to websockets' sans-I/O
ServerProtocol, which does the handshake and framing.
"""

from __future__ import annotations

import argparse
import ctypes
import io
import json
import os
import sys
import threading
import time
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import numpy as np

DEFAULT_REPO = "handy-computer/parakeet-unified-en-0.6b-gguf"
DEFAULT_FILE = "parakeet-unified-en-0.6b-Q8_0.gguf"
DEFAULT_REVISION = "7e948f21b7bdbac698d3318db9d350f1096f3b6c"
SAMPLE_RATE = 16000
SAMPLES_PER_MS = SAMPLE_RATE // 1000
# The model's tokens are 80 ms frames. A committed word whose end is this far
# behind the horizon gets no more sub-word tokens appended, so it can be sent.
WORD_SETTLE_MS = 320
CLOSE_BUSY = 4409

state = {"ready": False, "state": "loading", "error": None, "model": DEFAULT_FILE}
live = {"received_ms": 0, "committed_ms": 0, "active": False}
stream_slot = threading.Lock()  # held by the one live /stream
decode_lock = threading.Lock()  # the second model decodes one chunk at a time
engine = None  # RealEngine or FakeEngine, set in main()
restart_after_ms = 1_200_000


def log(message: str) -> None:
    print(f"[scribe-stt] {message}", file=sys.stderr, flush=True)


_libproc = ctypes.CDLL("/usr/lib/libproc.dylib")


def footprint_mb() -> float:
    """This process's phys_footprint, the figure Activity Monitor shows. RSS
    leaves out most of what Metal allocates."""
    buf = ctypes.create_string_buffer(512)
    if _libproc.proc_pid_rusage(os.getpid(), 2, buf) != 0:  # RUSAGE_INFO_V2
        return 0.0
    # rusage_info_v2: uuid[16], then u64 fields; ri_phys_footprint is the 8th.
    return round(int.from_bytes(buf.raw[72:80], "little") / 1048576, 1)


def decode_wav(data: bytes) -> np.ndarray:
    with wave.open(io.BytesIO(data), "rb") as wav:
        if wav.getframerate() != SAMPLE_RATE:
            raise ValueError(f"expected {SAMPLE_RATE} Hz, got {wav.getframerate()}")
        if wav.getsampwidth() != 2:
            raise ValueError(f"expected 16-bit samples, got {wav.getsampwidth() * 8}-bit")
        frames = wav.readframes(wav.getnframes())
        channels = wav.getnchannels()
    samples = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples


def tokens_to_words(tokens) -> list[dict]:
    """Join sub-word tokens into words: a token starting with a space opens a
    new word. The model's own word rows are empty while streaming."""
    words: list[dict] = []
    for t in tokens:
        if not t.text:
            continue
        if t.text.startswith(" ") or not words:
            words.append({"text": t.text.strip(), "t0": t.t0_ms, "t1": t.t1_ms})
        else:
            words[-1]["text"] += t.text
            words[-1]["t1"] = t.t1_ms
    return [w for w in words if w["text"]]


# --- engines -----------------------------------------------------------------


def resolve_model(repo: str, filename: str, revision: str) -> str:
    """Path of the model in the Hugging Face cache, downloading it there on
    first use. Done by hand so the sidecar needs no huggingface_hub."""
    hub = os.environ.get("HF_HUB_CACHE") or os.path.join(
        os.environ.get("HF_HOME") or os.path.expanduser("~/.cache/huggingface"), "hub")
    snapshot = Path(hub) / f"models--{repo.replace('/', '--')}" / "snapshots" / revision
    path = snapshot / filename
    if path.exists():
        return str(path)
    url = f"https://huggingface.co/{repo}/resolve/{revision}/{filename}"
    log(f"downloading {url} (about 650 MB, once)")
    snapshot.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(path.suffix + ".part")
    with urllib.request.urlopen(url) as r, open(part, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    part.rename(path)
    return str(path)


class RealStream:
    def __init__(self, model, vocabulary: list[str]):
        import transcribe_cpp as tc

        self._tc = tc
        self.session = model.session()
        self.stream = self.session.stream(timestamps="token", vocabulary=vocabulary or None)
        self.words: list[dict] = []
        self.committed_ms = 0

    def _refresh(self, update) -> None:
        self.committed_ms = update.audio_committed_ms
        if not update.committed_changed and not update.is_final:
            return
        tokens = self.stream.snapshot().tokens
        # Private: the C API's committed-token count isn't wrapped in Python.
        # Tentative text is always empty for this model, so every token is
        # committed when it's missing.
        n_committed = getattr(self._tc._lib, "transcribe_stream_n_committed_tokens", None)
        if n_committed is not None:
            tokens = tokens[:n_committed(self.session._h)]
        self.words = tokens_to_words(tokens)

    def feed(self, pcm: np.ndarray) -> None:
        self._refresh(self.stream.feed(pcm))

    def finalize(self) -> None:
        self._refresh(self.stream.finalize())

    def tentative(self) -> str:
        return self.stream.text().tentative

    def close(self) -> None:
        self.stream.reset()
        self.session.close()


class RealEngine:
    def __init__(self, repo: str, filename: str, revision: str):
        self.repo, self.filename, self.revision = repo, filename, revision
        self.model = None
        self.solo = None

    def load(self) -> None:
        import transcribe_cpp as tc

        # The native library logs every Metal buffer resize at info level, a
        # few hundred lines a minute that Node would echo; keep warn and error.
        # The streaming API ignores vocabulary and warns so on every stream
        # it opens, which is every reconnect and every 20-minute restart.
        # Once per sidecar says it; the terms still reach /transcribe.
        said_once: set[str] = set()

        def native_log(level: int, msg: str) -> None:
            if level not in (2, 3):
                return
            text = msg.strip()
            if "not applied on the streaming API" in text:
                if "vocabulary" in said_once:
                    return
                said_once.add("vocabulary")
            log(f"native: {text}")

        tc.set_log_callback(native_log)
        path = resolve_model(self.repo, self.filename, self.revision)
        self.model = tc.Model(path)
        # run() raises Busy on a model whose stream is live, so chunk decodes
        # get their own instance. It shares the mmapped weights.
        self.solo = tc.Model(path)
        log(f"loaded {path} on {self.model.backend}")
        # Warm the Metal pipelines so the first real chunk isn't slow.
        with self.solo.session() as s:
            s.run(np.zeros(SAMPLE_RATE, dtype=np.float32))

    def open_stream(self, vocabulary: list[str]) -> RealStream:
        return RealStream(self.model, vocabulary)

    def transcribe(self, samples: np.ndarray, language: str | None, vocabulary: list[str]) -> str:
        # Parakeet Unified is English-only, so `language` is accepted and unused.
        with self.solo.session() as s:
            result = s.run(samples, vocabulary=vocabulary or None)
        return result.text.strip()


class FakeStream:
    """Commits one word, w<n>, per 0.5 s block that isn't silent, timed at
    that block; the horizon is everything fed."""

    BLOCK = SAMPLE_RATE // 2

    def __init__(self, owner: "FakeEngine"):
        self.owner = owner
        self.pending = np.zeros(0, dtype=np.float32)
        self.fed = 0
        self.words: list[dict] = []
        self.committed_ms = 0

    def feed(self, pcm: np.ndarray) -> None:
        self.pending = np.concatenate([self.pending, pcm])
        while len(self.pending) >= self.BLOCK:
            block, self.pending = self.pending[:self.BLOCK], self.pending[self.BLOCK:]
            if np.abs(block).max() > 1e-3:
                self.owner.count += 1
                t0 = self.fed // SAMPLES_PER_MS
                self.words.append({"text": f"w{self.owner.count}", "t0": t0, "t1": t0 + 400})
            self.fed += self.BLOCK
        self.committed_ms = self.fed // SAMPLES_PER_MS

    def finalize(self) -> None:
        self.fed += len(self.pending)
        self.pending = np.zeros(0, dtype=np.float32)
        self.committed_ms = self.fed // SAMPLES_PER_MS

    def tentative(self) -> str:
        return ""

    def close(self) -> None:
        if os.environ.get("SCRIBE_FAKE_CLOSE_FAILS"):  # tests: a native close that raises
            raise RuntimeError("fake close failed")


class FakeEngine:
    def __init__(self):
        self.count = 0

    def load(self) -> None:
        pass

    def open_stream(self, vocabulary: list[str]) -> FakeStream:
        return FakeStream(self)

    def transcribe(self, samples: np.ndarray, language: str | None, vocabulary: list[str]) -> str:
        # Decodes on the "second model", so a live stream doesn't block it.
        return f"fake {len(samples) / SAMPLE_RATE:.1f}s"


# --- the stream protocol -------------------------------------------------------


class LiveStream:
    """One /stream connection's state across native stream restarts. Sends a
    word once it can no longer grow, and never reports a horizon past a word
    it is still holding back, so a line cut at committedThroughMs has every
    word before it."""

    def __init__(self, start_sample: int, vocabulary: list[str]):
        self.vocabulary = vocabulary
        self.base_sample = start_sample  # recording sample where this native stream began
        self.stream_samples = 0
        self.sent = 0
        self.through_ms = start_sample // SAMPLES_PER_MS
        self.native = engine.open_stream(vocabulary)

    def _base_ms(self) -> int:
        return self.base_sample // SAMPLES_PER_MS

    def _collect(self, final: bool) -> list[dict]:
        words, horizon = self.native.words, self.native.committed_ms
        ready = len(words)
        if not final and words and horizon - words[-1]["t1"] < WORD_SETTLE_MS:
            ready -= 1  # the last word may still gain a sub-word token
        base = self._base_ms()
        out = [{"text": w["text"], "startMs": base + w["t0"], "endMs": base + w["t1"]}
               for w in words[self.sent:ready]]
        self.sent = max(self.sent, ready)
        through = base + horizon
        if ready < len(words):
            through = min(through, base + words[ready]["t0"])
        self.through_ms = max(self.through_ms, through)
        return out

    def feed(self, pcm: np.ndarray) -> dict:
        self.native.feed(pcm)
        self.stream_samples += len(pcm)
        out = self._collect(final=False)
        tentative = self.native.tentative()
        if self.stream_samples >= restart_after_ms * SAMPLES_PER_MS:
            out += self.restart()
            tentative = ""
        live["received_ms"] = (self.base_sample + self.stream_samples) // SAMPLES_PER_MS
        live["committed_ms"] = self.through_ms
        return {"committedWords": out, "committedThroughMs": self.through_ms,
                "tentative": tentative}

    def restart(self) -> list[dict]:
        self.native.finalize()
        out = self._collect(final=True)
        self.through_ms = max(self.through_ms,
                              (self.base_sample + self.stream_samples) // SAMPLES_PER_MS)
        # Dropped before closing, so a close or reopen that raises leaves
        # nothing for close() to free twice.
        native, self.native = self.native, None
        native.close()
        self.base_sample += self.stream_samples
        log(f"stream restarted at {self.base_sample // SAMPLE_RATE}s to cap its memory")
        self.stream_samples = 0
        self.sent = 0
        self.native = engine.open_stream(self.vocabulary)
        return out

    def finish(self) -> dict:
        """The client's {"type": "finish"}: flush the right context and the
        held-back word, and commit every sample received."""
        self.native.finalize()
        out = self._collect(final=True)
        self.through_ms = max(self.through_ms,
                              (self.base_sample + self.stream_samples) // SAMPLES_PER_MS)
        live["committed_ms"] = self.through_ms
        return {"committedWords": out, "committedThroughMs": self.through_ms,
                "tentative": "", "final": True}

    def close(self) -> None:
        native, self.native = self.native, None
        if native is not None:
            native.close()


def serve_stream(handler: "Handler") -> None:
    from websockets.frames import Frame, Opcode
    from websockets.http11 import Request
    from websockets.server import ServerProtocol

    sock = handler.connection
    proto = ServerProtocol()
    raw = handler.raw_requestline + b"".join(
        f"{k}: {v}\r\n".encode("latin-1") for k, v in handler.headers.items()) + b"\r\n"
    proto.receive_data(raw)
    request = next((e for e in proto.events_received() if isinstance(e, Request)), None)
    if request is None:
        return
    response = proto.accept(request)
    proto.send_response(response)
    if response.status_code != 101:  # a bad handshake gets its HTTP error and no more
        for data in proto.data_to_send():
            if data:
                sock.sendall(data)
        return

    def flush() -> None:
        for data in proto.data_to_send():
            if data:
                sock.sendall(data)

    def send_json(body: dict) -> None:
        proto.send_text(json.dumps(body).encode())
        flush()

    flush()
    if not state["ready"]:
        proto.send_close(1013, "model still loading")
        flush()
        return
    if not stream_slot.acquire(blocking=False):
        proto.send_close(CLOSE_BUSY, "a stream is already live")
        flush()
        return

    current: LiveStream | None = None
    message = bytearray()
    message_op = None
    try:
        while True:
            data = handler.rfile.read1(65536)
            if data:
                proto.receive_data(data)
            else:
                proto.receive_eof()
            for frame in proto.events_received():
                if not isinstance(frame, Frame):
                    continue
                if frame.opcode in (Opcode.TEXT, Opcode.BINARY):
                    message, message_op = bytearray(frame.data), frame.opcode
                elif frame.opcode == Opcode.CONT:
                    message += frame.data
                else:
                    continue  # ping/pong/close are handled by the protocol
                if not frame.fin:
                    continue
                if message_op == Opcode.TEXT:
                    config = json.loads(message)
                    if current is not None:
                        if config.get("type") == "finish":
                            send_json(current.finish())
                            proto.send_close(1000, "finished")
                            break
                        continue  # a second config means nothing
                    current = LiveStream(int(config.get("startSample") or 0),
                                         [str(t) for t in config.get("vocabulary") or []])
                    live.update(active=True, received_ms=current.through_ms,
                                committed_ms=current.through_ms)
                    log(f"stream open for {config.get('sessionId')} at sample {config.get('startSample')}")
                elif current is None:
                    proto.send_close(1008, "send the config message first")
                    break
                else:
                    pcm = np.frombuffer(bytes(message), dtype="<f4")
                    send_json(current.feed(pcm))
            flush()
            if not data or proto.close_expected() or proto.state.name == "CLOSED":
                break
    except (ConnectionError, OSError) as error:
        log(f"stream connection lost: {error}")
    except Exception as error:  # noqa: BLE001 - tell the client, then free the slot
        log(f"stream failed: {error}")
        try:
            proto.send_close(1011, str(error)[:120])
            flush()
        except OSError:
            pass
    finally:
        try:
            if current is not None:
                current.close()
        except Exception as error:  # noqa: BLE001 - the slot must still be freed
            log(f"stream close failed: {error}")
        finally:
            live.update(active=False, received_ms=0, committed_ms=0)
            stream_slot.release()


# --- HTTP ----------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args) -> None:
        pass

    def send_json(self, status: int, body: dict) -> None:
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def refuse_browser(self) -> bool:
        """Any web page can reach 127.0.0.1. Scribe's server (Node's ws client
        and fetch) sends no Origin header; a browser always does. Refusing one
        stops a page from holding the single stream slot or decoding on us."""
        if self.headers.get("Origin") is None:
            return False
        self.close_connection = True
        self.send_json(403, {"error": "browser requests are not accepted"})
        return True

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/stream" and self.headers.get("Upgrade", "").lower() == "websocket":
            if self.refuse_browser():
                return
            self.close_connection = True
            return serve_stream(self)
        if path != "/health":
            return self.send_json(404, {"error": "not found"})
        behind = max(0, live["received_ms"] - live["committed_ms"]) if live["active"] else 0
        self.send_json(200, {"ready": state["ready"], "state": state["state"],
                             "footprintMb": footprint_mb(), "behindMs": behind,
                             "model": state["model"], "error": state["error"]})

    def do_POST(self) -> None:  # noqa: N802
        url = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        if url.path != "/transcribe":
            return self.send_json(404, {"error": "not found"})
        if self.refuse_browser():
            return
        if not state["ready"]:
            return self.send_json(503, {"error": "model still loading", "detail": state["error"]})
        query = parse_qs(url.query)
        language = (query.get("language") or [None])[0]
        vocabulary = [t for t in (query.get("vocabulary") or [""])[0].split(",") if t.strip()]
        try:
            samples = decode_wav(body)
        except Exception as error:  # noqa: BLE001
            return self.send_json(400, {"error": f"bad wav: {error or type(error).__name__}"})
        started = time.time()
        with decode_lock:
            try:
                text = engine.transcribe(samples, language, vocabulary)
            except Exception as error:  # noqa: BLE001
                log(f"transcription failed: {error}")
                return self.send_json(500, {"error": str(error)})
        self.send_json(200, {"text": text, "duration": round(time.time() - started, 3)})


def watch_parent(parent_pid: int | None) -> None:
    """Exit when the Scribe server is gone. `uv run` sits between us and Node,
    so Node passes its own pid; without one, fall back to our parent."""
    parent = os.getppid()
    while True:
        time.sleep(2)
        if parent_pid is not None:
            try:
                os.kill(parent_pid, 0)
                continue
            except ProcessLookupError:
                pass
            except PermissionError:
                continue
        elif os.getppid() == parent:
            continue
        try:
            log("parent server gone; exiting")
        except OSError:
            pass  # stderr was the dead parent's pipe; exit regardless
        os._exit(0)


def warm_up() -> None:
    started = time.time()
    log(f"loading {state['model']}")
    try:
        engine.load()
    except Exception as error:  # noqa: BLE001 - reported over /health
        state.update(state="error", error=str(error))
        log(f"model failed to load: {error}")
        return
    state.update(ready=True, state="ready")
    log(f"ready in {time.time() - started:.1f}s, footprint {footprint_mb()} MB")


def main() -> None:
    global engine, restart_after_ms
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--model-repo", default=DEFAULT_REPO)
    parser.add_argument("--model-file", default=DEFAULT_FILE)
    parser.add_argument("--revision", default=DEFAULT_REVISION)
    parser.add_argument("--parent-pid", type=int)
    parser.add_argument("--restart-after-ms", type=int, default=1_200_000)
    parser.add_argument("--fake", action="store_true", help="test model; no native library")
    args = parser.parse_args()

    restart_after_ms = args.restart_after_ms
    if args.fake:
        engine = FakeEngine()
        state["model"] = "fake"
    else:
        engine = RealEngine(args.model_repo, args.model_file, args.revision)
        state["model"] = args.model_file

    threading.Thread(target=watch_parent, args=(args.parent_pid,), daemon=True).start()
    threading.Thread(target=warm_up, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    log(f"listening on http://127.0.0.1:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
