"""The Whisper sidecar's /health carries footprintMb. Its model never loads
here (no mlx-whisper in the test env), but /health answers regardless."""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SERVER = Path(__file__).resolve().parents[1] / "whisper_server.py"


def test_health_reports_footprint():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    proc = subprocess.Popen([sys.executable, str(SERVER), "--port", str(port)],
                            stderr=subprocess.DEVNULL)
    try:
        deadline = time.time() + 10
        while True:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                    health = json.load(r)
                break
            except (urllib.error.URLError, ConnectionError):
                if time.time() > deadline:
                    raise
                time.sleep(0.05)
        assert health["footprintMb"] > 0
        assert "ready" in health
    finally:
        proc.kill()
        proc.wait()


def test_health_answers_while_a_transcription_is_in_progress(monkeypatch):
    """Scribe polls /health every 5 s with a 1.5 s timeout. A decode takes
    seconds, so /health must not queue behind /transcribe, or the readout
    drops its figure mid-recording."""
    import io
    import threading
    import wave

    sys.path.insert(0, str(SERVER.parent))
    import whisper_server

    entered = threading.Event()
    release = threading.Event()

    def slow_transcribe(samples, language, prompt):
        entered.set()
        release.wait(10)
        return "held"

    monkeypatch.setattr(whisper_server, "transcribe", slow_transcribe)
    monkeypatch.setitem(whisper_server.state, "ready", True)

    server = whisper_server.make_server(0)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\0\0" * 1600)
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/transcribe?language=en", data=buf.getvalue(),
        headers={"Content-Type": "audio/wav"}, method="POST")
    poster = threading.Thread(target=lambda: urllib.request.urlopen(request, timeout=15).read())
    poster.start()
    try:
        assert entered.wait(5), "the transcription never started"
        started = time.time()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as r:
                health = json.load(r)
        except (urllib.error.URLError, TimeoutError, socket.timeout) as error:
            raise AssertionError(f"/health blocked behind /transcribe: {error}") from error
        assert time.time() - started < 0.2
        assert health["ready"] is True
        assert health["footprintMb"] > 0
    finally:
        release.set()
        poster.join(15)
        server.shutdown()
        server.server_close()


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_exits_when_the_parent_pid_is_gone():
    """`uv run` sits between Node and Python, so getppid() watches uv. Node
    passes its own pid; when that pid is gone the sidecar exits."""
    parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    # stderr is a pipe whose reader goes away with the parent, as Node's does:
    # the "parent gone" log line then hits a broken pipe, and that must not
    # stop the exit.
    proc = subprocess.Popen([sys.executable, str(SERVER), "--port", str(_free_port()),
                             "--parent-pid", str(parent.pid)], stderr=subprocess.PIPE)
    try:
        time.sleep(0.5)
        assert proc.poll() is None
        proc.stderr.close()
        parent.kill()
        parent.wait()
        assert proc.wait(timeout=10) == 0
    finally:
        parent.kill()
        proc.kill()
        proc.wait()


def test_transcribe_refuses_a_request_with_an_origin(monkeypatch):
    """A web page can POST to 127.0.0.1; Scribe's server (Node fetch) sends no
    Origin, a browser always does."""
    import threading

    sys.path.insert(0, str(SERVER.parent))
    import whisper_server

    monkeypatch.setattr(whisper_server, "transcribe", lambda *a: "text")
    monkeypatch.setitem(whisper_server.state, "ready", True)
    server = whisper_server.make_server(0)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}/transcribe", data=b"x",
            headers={"Content-Type": "audio/wav", "Origin": "http://evil.example"}, method="POST")
        try:
            urllib.request.urlopen(request, timeout=5)
            raise AssertionError("a request with an Origin was accepted")
        except urllib.error.HTTPError as error:
            assert error.code == 403
    finally:
        server.shutdown()
        server.server_close()
