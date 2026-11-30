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
