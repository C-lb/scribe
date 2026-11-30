"""Tests for stt/parakeet_server.py, run against the --fake model so they need
neither the native library nor Metal:

  uv run --with pytest --with websockets --with numpy pytest stt/tests
"""

from __future__ import annotations

import io
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import wave
from contextlib import contextmanager
from pathlib import Path

import numpy as np
import pytest
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

SERVER = Path(__file__).resolve().parents[1] / "parakeet_server.py"
SR = 16000
FRAME = SR // 2  # 0.5 s


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def get_json(port: int, path: str) -> dict:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as r:
        return json.load(r)


@pytest.fixture
def start_server():
    """Start the sidecar with --fake on a free port; returns the port."""
    procs = []

    def start(*extra: str, env: dict | None = None) -> int:
        port = free_port()
        proc = subprocess.Popen(
            [sys.executable, str(SERVER), "--fake", "--port", str(port), *extra],
            stderr=subprocess.PIPE,
            env={**os.environ, **(env or {})},
        )
        procs.append(proc)
        deadline = time.time() + 10
        while time.time() < deadline and proc.poll() is None:
            try:
                if get_json(port, "/health").get("ready"):
                    return port
            except (urllib.error.URLError, ConnectionError):
                pass
            time.sleep(0.05)
        proc.kill()
        raise RuntimeError(proc.stderr.read().decode()[-2000:])

    yield start
    for proc in procs:
        proc.kill()
        proc.wait()


@pytest.fixture
def server(start_server):
    return start_server()


def noise(seconds: float) -> np.ndarray:
    rng = np.random.default_rng(0)
    return (rng.standard_normal(int(seconds * SR)) * 0.1).astype("<f4")


def frames(samples: np.ndarray):
    for i in range(0, len(samples), FRAME):
        yield samples[i:i + FRAME].astype("<f4").tobytes()


@contextmanager
def open_stream(port: int, start_sample: int = 0, vocabulary=None):
    with connect(f"ws://127.0.0.1:{port}/stream", open_timeout=5) as ws:
        ws.send(json.dumps({"sessionId": "t", "startSample": start_sample,
                            "vocabulary": vocabulary or []}))
        yield ws


def feed(ws, samples: np.ndarray) -> list[dict]:
    """Send each frame and read the reply it produces."""
    replies = []
    for frame in frames(samples):
        ws.send(frame)
        replies.append(json.loads(ws.recv(timeout=5)))
    return replies


def words_of(replies: list[dict]) -> list[dict]:
    return [w for r in replies for w in r["committedWords"]]


def wav_bytes(samples: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


def test_health_reports_ready_after_load(server):
    health = get_json(server, "/health")
    assert health["ready"] is True
    assert health["state"] == "ready"
    assert health["behindMs"] == 0


def test_health_reports_footprint(server):
    assert get_json(server, "/health")["footprintMb"] > 0


def test_stream_times_include_start_sample(server):
    with open_stream(server, start_sample=160000) as ws:
        replies = feed(ws, noise(1.0))
    words = words_of(replies)
    assert words, replies
    assert words[0]["startMs"] >= 10000
    assert words[0]["endMs"] > words[0]["startMs"]
    assert replies[-1]["committedThroughMs"] >= 10000


def test_horizon_advances_on_silence(server):
    with open_stream(server) as ws:
        replies = feed(ws, np.zeros(2 * SR, dtype="<f4"))
    assert words_of(replies) == []
    assert replies[-1]["committedThroughMs"] >= 1500
    assert replies[-1]["tentative"] == ""


def test_second_stream_refused(server):
    with open_stream(server) as first:
        feed(first, noise(0.5))
        with connect(f"ws://127.0.0.1:{server}/stream", open_timeout=5) as second:
            with pytest.raises(ConnectionClosed) as closed:
                second.recv(timeout=5)
        assert closed.value.rcvd.code == 4409
        # The first stream is unaffected.
        assert feed(first, noise(0.5))


def test_transcribe_during_stream_uses_second_model(server):
    with open_stream(server) as ws:
        feed(ws, noise(1.0))
        body = wav_bytes(noise(2.0))
        req = urllib.request.Request(
            f"http://127.0.0.1:{server}/transcribe?language=en&vocabulary=a,b",
            data=body, method="POST", headers={"Content-Type": "audio/wav"})
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 200
            assert json.load(r)["text"]
        assert words_of(feed(ws, noise(1.0)))


def test_health_behind_ms_during_stream(server):
    with open_stream(server) as ws:
        feed(ws, noise(1.0))
        behind = get_json(server, "/health")["behindMs"]
    assert 0 <= behind <= 1000


def test_stream_restart_keeps_times(start_server):
    server = start_server("--restart-after-ms", "2000")
    with open_stream(server, start_sample=16000) as ws:
        replies = feed(ws, noise(5.0))
        words = words_of(replies)
        starts = [w["startMs"] for w in words]
        assert len(words) >= 8, words
        assert starts == sorted(starts) and len(set(starts)) == len(starts)
        assert starts[0] >= 1000
        # Words from the second and third streams sit past the restart.
        assert max(starts) >= 1000 + 4000
        horizons = [r["committedThroughMs"] for r in replies]
        assert horizons == sorted(horizons)
        # Still open after two restarts.
        assert feed(ws, noise(0.5))


def test_transcribe_rejects_bad_wav(server):
    req = urllib.request.Request(f"http://127.0.0.1:{server}/transcribe",
                                 data=b"nope", method="POST")
    with pytest.raises(urllib.error.HTTPError) as err:
        urllib.request.urlopen(req, timeout=5)
    assert err.value.code == 400


def test_finish_flushes_tail_and_closes(server):
    with open_stream(server) as ws:
        replies = feed(ws, noise(1.2))
        ws.send(json.dumps({"type": "finish"}))
        last = json.loads(ws.recv(timeout=5))
        with pytest.raises(ConnectionClosed) as closed:
            ws.recv(timeout=5)
    assert last["final"] is True
    assert last["committedThroughMs"] >= 1200
    words = words_of(replies) + last["committedWords"]
    assert [w["text"] for w in words] == ["w1", "w2"]
    assert last["committedWords"], "the held-back word comes with finish"
    assert closed.value.rcvd.code == 1000


def test_failed_close_frees_the_stream_slot(start_server):
    """A native close that raises must not leave the slot held, or every
    later /stream would get 4409 until the sidecar restarts."""
    server = start_server(env={"SCRIBE_FAKE_CLOSE_FAILS": "1"})
    with open_stream(server) as ws:
        feed(ws, noise(0.5))
    time.sleep(0.2)  # let the handler run its cleanup
    with open_stream(server) as ws:
        assert feed(ws, noise(0.5))


def test_stream_refuses_a_handshake_with_an_origin(server):
    """Any web page can open ws://127.0.0.1:<port>/stream and hold the single
    slot. Scribe's relay (Node's ws client) sends no Origin; a browser always
    does, so one carrying it is refused."""
    from websockets.exceptions import InvalidStatus

    with pytest.raises(InvalidStatus) as refused:
        with connect(f"ws://127.0.0.1:{server}/stream", open_timeout=5,
                     origin="http://evil.example"):
            pass
    assert refused.value.response.status_code == 403
    # The slot is still free for the relay.
    with open_stream(server) as ws:
        assert feed(ws, noise(0.5))


def test_transcribe_refuses_a_request_with_an_origin(server):
    request = urllib.request.Request(
        f"http://127.0.0.1:{server}/transcribe", data=wav_bytes(noise(0.5)),
        headers={"Content-Type": "audio/wav", "Origin": "http://evil.example"}, method="POST")
    with pytest.raises(urllib.error.HTTPError) as refused:
        urllib.request.urlopen(request, timeout=5)
    assert refused.value.code == 403


def test_exits_when_the_parent_pid_is_gone_even_with_stderr_closed():
    """Node passes its pid; when Node dies its end of our stderr pipe goes
    with it, so the "parent gone" log line raises BrokenPipeError. The
    watchdog must still exit, or the orphan holds the port and the next
    sidecar dies with EADDRINUSE."""
    parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    proc = subprocess.Popen([sys.executable, str(SERVER), "--fake", "--port", str(free_port()),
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
