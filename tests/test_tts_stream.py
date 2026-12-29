"""POST /synthesize with stream: true, over a real socket, with the model replaced by a stand-in.

Each stand-in take plays one constant level, so the level of a frame says which take it came from.
The library's own decoder is covered by test_tts_stream_library.py.
"""

import asyncio
import base64
import http.client
import json
import logging
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
import wave
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

np = pytest.importorskip("numpy")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import tts_clone_runtime  # noqa: E402
import tts_daemon  # noqa: E402
from test_tts_daemon_security import install_fake_mlx_audio  # noqa: E402

TOKEN = 1_920
FRAME = 4 * TOKEN
EOS = 1
LIMIT_MESSAGE = "Qwen synthesis exceeded its limits on both attempts"
TEXT = "hello there world"


def level(take):
    return (take + 1) / 10


class StandInModel:
    """Same call shape as mlx-audio 0.4.4: one _sample_token per token with the EOS id, and a
    segment every four tokens when streaming."""

    def __init__(self, takes=(10,)):
        self.takes = list(takes)  # tokens before EOS; None never stops
        self.calls = []
        self.closed = 0
        self.gate_at = None
        self.gate = threading.Event()
        self.at_gate = threading.Event()
        self.pace = 0

    def _sample_token(self, token, *, eos_token_id=None):
        time.sleep(self.pace)
        return token

    def segment(self, take, tokens):
        samples = tokens * TOKEN
        return SimpleNamespace(audio=np.full(samples, level(take), dtype=np.float32),
                               samples=samples, sample_rate=24_000, token_count=tokens)

    def generate(self, *, text, max_tokens=1200, stream=False, ref_text=None, **kwargs):
        take = len(self.calls)
        self.calls.append({"text": text, "stream": stream, "ref_text": ref_text, **kwargs})
        length = self.takes[min(take, len(self.takes) - 1)]
        made = sent = 0
        try:
            for step in range(max_tokens):
                if step == self.gate_at:
                    self.at_gate.set()
                    while not self.gate.wait(0.01):
                        self._sample_token(0)
                if self._sample_token(EOS if step == length else 7, eos_token_id=EOS) == EOS:
                    break
                made += 1
                if stream and made - sent == 4:
                    sent = made
                    yield self.segment(take, 4)
            if made > sent:
                yield self.segment(take, made - sent)
        finally:
            self.closed += 1


class StandInRuntime:
    def __init__(self, reference_seconds):
        self.reference_seconds = reference_seconds

    @contextmanager
    def condition(self, path, transcript, stages, stream=False):
        yield np.zeros(int(self.reference_seconds * 24_000), dtype=np.float32)


def generate_audio(model, text, output_path, ref_text=None, max_tokens=1200, **kwargs):
    list(model.generate(text=text, ref_text=ref_text, max_tokens=max_tokens))
    (Path(output_path) / "synthesis.mp3").write_bytes(getattr(model, "file_bytes", b"whole-mp3"))


class Stream:
    """One open response, read line by line as it arrives."""

    def __init__(self, engine, body):
        self.connection = http.client.HTTPConnection("127.0.0.1", engine.port, timeout=5)
        self.started_ms = time.monotonic() * 1000
        self.connection.request("POST", "/synthesize", json.dumps(body), engine.headers())
        self.response = self.connection.getresponse()
        self.request_id = body.get("request_id")
        self.events = []

    def frame(self):
        line = self.response.readline().decode()
        if not line:
            return None
        self.events.append({"line": line.rstrip("\n"), "atMs": time.monotonic() * 1000})
        return json.loads(line)

    def until(self, kind):
        deadline = time.monotonic() + 5  # heartbeats alone would keep this waiting
        while (frame := self.frame()) is not None and time.monotonic() < deadline:
            if frame["type"] == kind:
                return frame
        raise AssertionError(f"no {kind} frame")

    def rest(self):
        while self.frame() is not None:
            pass
        return self.frames()

    def frames(self):
        return [json.loads(event["line"]) for event in self.events]

    def leave(self):
        self.response.close()
        self.connection.close()


class StuckReader:
    def __init__(self, engine, body):
        self.request_id = body.get("request_id")
        self.socket = socket.socket()
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4_096)
        self.socket.settimeout(5)
        self.socket.connect(("127.0.0.1", engine.port))
        content = json.dumps(body).encode()
        headers = {"Host": f"127.0.0.1:{engine.port}", "Content-Length": len(content), **engine.headers()}
        self.socket.sendall(b"POST /synthesize HTTP/1.1\r\n" + b"".join(
            f"{name}: {value}\r\n".encode() for name, value in headers.items()) + b"\r\n" + content)

    def rest(self, pace=0):
        """Read to the end now; a connection closed early gives the frames that arrived."""
        response = http.client.HTTPResponse(self.socket)
        response.begin()
        content = b""
        try:
            while piece := response.read1(16_384):
                content += piece
                time.sleep(pace)
        except (http.client.IncompleteRead, ConnectionResetError):
            pass
        self.socket.close()
        return [json.loads(line) for line in content.split(b"\n")[:-1]]


class Engine:
    def __init__(self, port, model, sample, secret):
        self.port, self.model, self.sample, self.secret = port, model, sample, secret
        self.stopping = False
        self.loads = 0

    def headers(self):
        return {"Content-Type": "application/json", "Authorization": f"Bearer {self.secret}"}

    def body(self, **changes):
        return {"text": TEXT, "reference_wav": str(self.sample), "reference_text": "reference",
                "stream": True, "request_id": str(uuid.uuid4()), **changes}

    def stream(self, **changes):
        return Stream(self, self.body(**changes))

    def post(self, body, path="/synthesize", method="POST"):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.request(method, path, None if body is None else json.dumps(body), self.headers())
        response = connection.getresponse()
        content = response.read()
        connection.close()
        return response.status, content

    def stuck_reader(self, **changes):
        """A reader that stays connected and reads nothing until it is told to."""
        return StuckReader(self, self.body(**changes))

    def shut_down(self):
        """What SIGTERM does: the server's own flag, which the app reads too."""
        self.stopping = self.server.should_exit = True

    def health(self):
        return json.loads(self.post(None, "/health", "GET")[1])

    def wait_idle(self, seconds=2):
        assert eventually(lambda: self.health()["active_work"] == 0, seconds), self.health()


def eventually(check, seconds=2):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.01)
    return False


@pytest.fixture
def start(monkeypatch, tmp_path):
    import uvicorn

    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "600")
    servers = []

    def run(takes=(10,), reference_seconds=10, runtime=True, load=None, wrap=lambda app: app,
            **app_options):
        model = StandInModel(takes)
        install_fake_mlx_audio(monkeypatch, model, generate_audio)
        monkeypatch.setattr(
            tts_clone_runtime.QwenCloneRuntime, "for_model",
            classmethod(lambda cls, _: StandInRuntime(reference_seconds) if runtime else None))
        sample = tmp_path / "voices/speaker/clip.wav"
        sample.parent.mkdir(parents=True, exist_ok=True)
        sample.write_bytes(b"RIFF" + b"\0" * 128)
        listener = socket.create_server(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        engine = Engine(port, model, sample, None)

        def load_model(_):
            engine.loads += 1
            return load(model) if load else model

        monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", load_model)
        app = tts_daemon.create_app(
            "stand-in", port=port, auth_token_file=str(tmp_path / "secret"),
            voices_root=str(tmp_path / "voices"), server_stopping=lambda: engine.stopping,
            **app_options)
        engine.secret = (tmp_path / "secret").read_text().strip()
        server = uvicorn.Server(uvicorn.Config(wrap(app), log_level="error"))
        engine.server = server
        engine.thread = thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        servers.append((server, thread, model))
        assert eventually(lambda: server.started)
        return engine

    yield run
    for server, thread, model in servers:
        model.gate.set()
        server.should_exit = True
        thread.join(5)
        assert not thread.is_alive()


def audio(frames):
    return [frame for frame in frames if frame["type"] == "audio"]


def pcm(frames):
    return np.frombuffer(b"".join(base64.b64decode(f["pcm"]) for f in audio(frames)), "<i2")


def heard_levels(frames):
    return sorted({round(float(value) / 32767, 1) for value in np.unique(pcm(frames))})


def assert_contract(stream, tmp_path, *, left=False, deadlines=True):
    """The published TypeScript validators, not a copy of them."""
    bun = shutil.which("bun")
    assert bun, "bun runs the contract validators"
    capture = tmp_path / f"capture-{uuid.uuid4()}.json"
    capture.write_text(json.dumps({
        "requestStartMs": stream.started_ms, "requestId": stream.request_id,
        "clientDisconnected": left, "events": stream.events}))
    result = subprocess.run([bun, "scripts/check-clone-stream.ts", str(capture)],
                            cwd=ROOT, capture_output=True, text=True, timeout=30)
    assert result.stdout, result.stderr
    report = json.loads(result.stdout)
    assert report["grammarErrors"] == []
    if deadlines:
        assert report["deadlineErrors"] == []


# --- The point of it: sound leaves while the take is still being generated


def test_first_sound_leaves_before_the_take_is_finished(start, tmp_path):
    engine = start(takes=[10])
    engine.model.gate_at = 6
    stream = engine.stream()
    first = stream.until("audio")
    assert first["samples"] == FRAME
    assert stream.response.getheader("connection") == "close"
    assert not engine.model.gate.is_set() and engine.model.closed == 0
    engine.model.gate.set()
    frames = stream.rest()
    assert [f["samples"] for f in audio(frames)] == [FRAME, FRAME, 2 * TOKEN]
    assert np.array_equal(pcm(frames), np.full(10 * TOKEN, int(np.float32(level(0)) * 32767)))
    end = frames[-1]
    assert (end["status"], end["total_samples"], end["duration_ms"]) == ("ok", 10 * TOKEN, 800)
    assert end["stages"]["attempts"] == 1
    assert_contract(stream, tmp_path)


def test_a_cold_engine_announces_the_load(start, tmp_path):
    release = threading.Event()

    def slow_load(model):
        release.wait(5)
        return model

    engine = start(load=slow_load)
    stream = engine.stream()
    assert stream.frame()["type"] == "start"  # before any model work
    assert stream.until("state")["state"] == "loading"
    release.set()
    frames = stream.rest()
    assert [f["state"] for f in frames if f["type"] in ("start", "state")] == ["queued", "loading", "generating"]
    assert frames[-1]["status"] == "ok"
    assert_contract(stream, tmp_path)
    again = engine.stream().rest()
    assert "loading" not in [f.get("state") for f in again]


# --- 1. The runaway guard


def test_a_long_reference_take_is_held_until_it_finishes(start, tmp_path, monkeypatch):
    import tts_stream
    monkeypatch.setattr(tts_stream, "HEARTBEAT_SECONDS", 0.1)
    monkeypatch.setattr(tts_stream, "STOP_POLL_SECONDS", 0.05)
    engine = start(takes=[10], reference_seconds=90)
    engine.model.gate_at = 9
    stream = engine.stream()
    assert engine.model.at_gate.wait(2)  # two whole frames exist by now
    for _ in range(5):
        assert stream.frame()["type"] in ("start", "state")
    engine.model.gate.set()
    frames = stream.rest()
    assert len(pcm(frames)) == 10 * TOKEN
    stages = frames[-1]["stages"]
    assert stages["released_ms"] == stages["generated_ms"] > stages["first_frame_ms"]
    assert_contract(stream, tmp_path)


def test_a_discarded_take_is_never_heard(start, tmp_path):
    engine = start(takes=[None, 6], reference_seconds=90)
    stream = engine.stream()
    frames = stream.rest()
    assert frames[-1]["status"] == "ok"
    assert frames[-1]["stages"]["attempts"] == 2
    assert heard_levels(frames) == [level(1)]
    assert len(pcm(frames)) == 6 * TOKEN
    assert_contract(stream, tmp_path)


def test_two_discards_fall_back_to_the_speaker_embedding(start, caplog):
    engine = start(takes=[None, None, 6], reference_seconds=90)
    with caplog.at_level(logging.INFO, logger="tts-daemon"):
        frames = engine.stream().rest()
    assert heard_levels(frames) == [level(2)]
    assert [call["ref_text"] for call in engine.model.calls] == ["reference", "reference", None]
    assert "used speaker conditioning" in caplog.text


def test_a_heard_take_is_cut_and_not_retried(start, tmp_path):
    engine = start(takes=[None, 6], reference_seconds=10)
    stream = engine.stream()
    frames = stream.rest()
    end = frames[-1]
    assert end["status"] == "runaway_cut"
    # The token and duration caps are one limit; rounding decides which is met first.
    assert end["reason"] in ("token_cap", "duration_cap")
    assert end["cut_at_sample"] == end["total_samples"] == len(pcm(frames))
    budget = tts_daemon.clone_codec_token_budget(TEXT)
    assert budget - 4 <= end["total_samples"] / TOKEN <= budget
    assert len(engine.model.calls) == 1 and heard_levels(frames) == [level(0)]
    assert_contract(stream, tmp_path)


@pytest.fixture
def speech(monkeypatch):
    """stream_speech() alone, on a clock the test moves."""
    now = [0.0]
    monkeypatch.setattr(tts_daemon, "monotonic", lambda: now[0])

    def run(model, reference_seconds, stages=None, text=TEXT):
        sent = []
        outcome = tts_daemon.stream_speech(
            lambda max_tokens: model.generate(text=text, stream=True, ref_text="r", max_tokens=max_tokens),
            text=text, model=model, reference_seconds=reference_seconds,
            cancelled=threading.Event(), stages=stages or tts_clone_runtime.SynthesisStages(),
            emit=sent.append)
        return outcome, sent

    return now, run


class SlowModel(StandInModel):
    def __init__(self, takes, now, seconds, stages=None):
        super().__init__(takes)
        self.now, self.seconds, self.stages = now, seconds, stages

    def _sample_token(self, token, *, eos_token_id=None):
        self.now[0] += self.seconds
        if self.stages:  # the same time, spent decoding
            self.stages.decode_ms += self.seconds * 1000
        return token


def test_the_deadline_discards_unheard_takes_with_the_exact_message(speech):
    now, run = speech
    digits = "1" * 40  # two full attempts would outlast the shared allowance
    _, attempt_seconds, allowance = tts_daemon.clone_attempt_limits(digits)
    assert 2 * attempt_seconds > allowance + 2
    outcome, sent = run(SlowModel([100], now, 0.5), reference_seconds=90, text=digits)
    assert outcome == ("error", LIMIT_MESSAGE)
    assert sent == []
    assert now[0] <= allowance + 1


def test_the_deadline_cuts_a_heard_take(speech):
    now, run = speech
    outcome, sent = run(SlowModel([100], now, 2), reference_seconds=10)
    assert outcome == ("runaway_cut", "deadline")
    assert len(sent) == 1


def test_decoding_between_tokens_does_not_spend_the_deadline(speech):
    now, run = speech
    stages = tts_clone_runtime.SynthesisStages()
    outcome, sent = run(SlowModel([40], now, 2, stages), reference_seconds=10, stages=stages)
    assert outcome == ("ok", None)
    assert len(sent) == 10


def test_unknown_reference_length_is_held():
    import tts_stream
    assert tts_stream.holds_whole_take("icl", None)
    assert tts_stream.holds_whole_take("icl", 15.1)
    assert not tts_stream.holds_whole_take("icl", 15)
    assert not tts_stream.holds_whole_take("speaker", None)


# --- 2. Stop, cancel, unload, retirement


def test_a_client_that_leaves_frees_the_worker(start):
    engine = start(takes=[None])
    engine.model.pace = 0.02
    stream = engine.stream()
    stream.until("audio")
    stream.leave()
    assert eventually(lambda: engine.model.closed == 1, 1)
    engine.wait_idle()
    assert len(engine.model.calls) == 1
    engine.model.takes, engine.model.pace = [6], 0
    assert engine.stream().rest()[-1]["status"] == "ok"


def test_a_client_that_leaves_the_queue_is_never_generated(start, tmp_path):
    engine = start(takes=[6])
    engine.model.gate_at = 5
    running = engine.stream()
    running.until("audio")
    waiting = engine.stream(text="never spoken")
    first = waiting.frame()
    assert (first["state"], first["queue_position"]) == ("queued", 1)
    assert_contract(waiting, tmp_path, left=True)
    waiting.leave()
    assert eventually(lambda: engine.health()["active_work"] == 2)
    engine.model.gate.set()
    assert running.rest()[-1]["status"] == "ok"
    engine.wait_idle()
    assert [call["text"] for call in engine.model.calls] == [TEXT]


def test_requests_run_in_arrival_order_and_share_the_queue_with_file_requests(start, tmp_path):
    engine = start(takes=[6])
    engine.model.gate_at = 5
    running = engine.stream()
    running.until("audio")
    file_answer = []
    file_body = {key: value for key, value in engine.body(text="file").items()
                 if key not in ("stream", "request_id")}
    file_request = threading.Thread(target=lambda: file_answer.append(engine.post(file_body)))
    file_request.start()
    assert eventually(lambda: engine.health()["active_work"] == 4)
    last = engine.stream(text="last", priority="interactive")
    assert last.frame()["queue_position"] == 2
    engine.model.gate.set()
    assert last.rest()[-1]["status"] == "ok"
    file_request.join(5)
    assert file_answer[0][0] == 200
    assert [call["text"] for call in engine.model.calls] == [TEXT, "file", "last"]
    assert_contract(last, tmp_path)


def test_a_stopping_engine_ends_the_stream(start, tmp_path):
    engine = start(takes=[None])
    engine.model.pace = 0.02
    stream = engine.stream()
    stream.until("audio")
    engine.stopping = True
    end = stream.rest()[-1]
    assert (end["status"], end["reason"]) == ("cancelled", "engine_stopped")
    assert eventually(lambda: engine.model.closed == 1, 1)
    assert_contract(stream, tmp_path)
    assert engine.post(engine.body()) == (503, b'{"reason":"engine_unavailable"}')


def hold_frame(kind):
    """An app whose write of one kind of frame blocks, as it does when the socket is full."""
    blocked, release = threading.Event(), threading.Event()

    def wrap(app):
        async def held(scope, receive, send):
            async def slow_send(message):
                if f'"type":"{kind}"'.encode() in message.get("body", b""):
                    blocked.set()
                    while not release.is_set():
                        await asyncio.sleep(0.01)
                await send(message)
            await app(scope, receive, slow_send)
        return held

    return wrap, blocked, release


def fill_the_socket(engine, whole):
    """A stuck reader and a finished take: 5 MB, which no socket buffer holds. With `whole` the
    server accepts all of it, `end` included, so no write blocks and only the delivery does."""
    engine.model.gate_at = 0
    engine.model.gate.clear()
    reader = engine.stuck_reader(text="a" * 1_500)
    assert engine.model.at_gate.wait(2)
    connection, = [c for c in engine.server.server_state.connections if c.cycle and not c.cycle.response_complete]
    if whole:
        connection.transport.set_write_buffer_limits(high=2 ** 30)
    engine.model.gate.set()
    if whole:
        assert eventually(lambda: connection.cycle.response_complete, 5)
    else:
        assert eventually(lambda: connection.flow.write_paused, 5)
    assert connection.transport.get_write_buffer_size() > 0
    return reader


@pytest.mark.parametrize("whole", (False, True))
def test_a_reader_that_stopped_reading_does_not_hold_the_shutdown(start, whole):
    engine = start(takes=[1_000])
    reader = fill_the_socket(engine, whole)
    engine.shut_down()
    engine.thread.join(3)  # VoiceBar kills the engine after 3 s
    assert not engine.thread.is_alive()
    assert "end" not in [frame["type"] for frame in reader.rest()]
    assert eventually(lambda: engine.model.closed == 1)


@pytest.mark.parametrize("kind, heard", (("start", []), ("end", ["start", "state", "state", "audio", "audio"])))
def test_a_blocked_first_or_last_write_does_not_hold_the_shutdown(start, kind, heard):
    wrap, blocked, _ = hold_frame(kind)
    engine = start(takes=[6], wrap=wrap)
    stream = engine.stuck_reader()
    assert blocked.wait(2)
    engine.shut_down()
    engine.thread.join(3)
    assert not engine.thread.is_alive()
    assert [frame["type"] for frame in stream.rest()] == heard  # closed, with no end


def test_a_trickling_reader_gets_one_allowance_for_the_whole_stop(start, monkeypatch):
    import tts_stream
    monkeypatch.setattr(tts_stream, "STOP_POLL_SECONDS", 0.05)
    blocked = threading.Event()

    def wrap(app):
        async def trickle(scope, receive, send):
            async def slow_send(message):
                if b'"type":"audio"' in message.get("body", b"") or b'"type":"end"' in message.get("body", b""):
                    blocked.set()
                    await asyncio.sleep(0.7)  # each write is within the second, the two are not
                await send(message)
            await app(scope, receive, slow_send)
        return trickle

    engine = start(takes=[10], wrap=wrap)
    stream = engine.stuck_reader()
    assert blocked.wait(2)
    engine.stopping = True
    assert [frame["type"] for frame in stream.rest()][-1] == "audio"


def test_a_reader_that_resumes_during_the_stop_gets_its_end(start, monkeypatch):
    import tts_stream
    monkeypatch.setattr(tts_stream, "STOP_WRITE_SECONDS", 5, raising=False)
    engine = start(takes=[1_000])
    reader = engine.stuck_reader(text="a" * 1_500)
    assert eventually(lambda: engine.model.closed == 1, 5)
    engine.stopping = True
    time.sleep(0.7)  # the stop is polled every 0.5 s
    frames = reader.rest()
    end = frames[-1]
    assert (end["status"], end["reason"]) == ("cancelled", "engine_stopped")
    assert 0 < end["total_samples"] == len(pcm(frames)) < 1_000 * TOKEN


@pytest.mark.parametrize("whole", (False, True))
def test_a_reader_that_stopped_reading_is_disconnected(start, monkeypatch, whole):
    import tts_stream
    monkeypatch.setattr(tts_stream, "WRITE_LIMIT_SECONDS", 0.4, raising=False)
    engine = start(takes=[1_000, 6])
    reader = fill_the_socket(engine, whole)
    engine.wait_idle(3)
    assert "end" not in [frame["type"] for frame in reader.rest()]
    assert engine.stream().rest()[-1]["status"] == "ok"


def test_a_slow_reader_gets_everything(start, monkeypatch):
    import tts_stream
    monkeypatch.setattr(tts_stream, "WRITE_LIMIT_SECONDS", 1, raising=False)
    engine = start(takes=[600])
    started = time.monotonic()
    frames = engine.stuck_reader(text="a" * 1_500).rest(pace=0.005)
    assert time.monotonic() - started > 1  # the limit is for one write, not for the response
    assert frames[-1]["status"] == "ok" and len(pcm(frames)) == 600 * TOKEN


def test_no_model_work_before_start_is_sent(start):
    wrap, blocked, release = hold_frame("start")
    engine = start(wrap=wrap)
    reader = engine.stuck_reader()
    assert blocked.wait(2)
    time.sleep(0.2)
    assert (engine.loads, engine.model.calls) == (0, [])
    release.set()
    assert reader.rest()[-1]["status"] == "ok"
    assert engine.loads == 1


def test_a_stream_blocks_parking_and_counts_as_listening(start):
    engine = start(takes=[6])
    engine.model.gate_at = 5
    stream = engine.stream()
    stream.until("audio")
    assert json.loads(engine.post({}, "/unload")[1])["status"] == "busy"
    engine.model.gate.set()
    stream.rest()
    engine.wait_idle()
    assert json.loads(engine.post({"min_idle_s": 60}, "/unload")[1])["status"] == "recent"
    assert json.loads(engine.post({}, "/unload")[1])["status"] == "unloaded"


def test_the_idle_timer_releases_the_model_after_a_stream(start, monkeypatch):
    engine = start()
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "0.2")
    assert engine.stream().rest()[-1]["status"] == "ok"
    assert engine.health()["model_loaded"]
    assert eventually(lambda: not engine.health()["model_loaded"])
    assert engine.stream().rest()[-1]["status"] == "ok"
    assert engine.loads == 2


def test_the_idle_timer_starts_when_the_sound_has_been_delivered(start, monkeypatch):
    engine = start(takes=[1_000, 10])
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "0.2")
    reader = engine.stuck_reader(text="a" * 1_500)
    assert eventually(lambda: engine.model.closed == 1, 5)
    # A file request that finishes meanwhile must not start it either.
    file_body = {key: value for key, value in engine.body().items() if key not in ("stream", "request_id")}
    assert engine.post(file_body)[0] == 200
    time.sleep(0.6)
    assert engine.health()["model_loaded"]
    assert reader.rest()[-1]["status"] == "ok"
    assert eventually(lambda: not engine.health()["model_loaded"])


def test_retirement_waits_for_the_stream(start):
    memory = [tts_daemon.ProcessMemory(1, 1)]
    retired = []
    engine = start(takes=[6], read_memory=lambda: memory[0], retirement_idle_seconds=0.05,
                   request_retirement=lambda sample: retired.append(sample) or True)
    engine.stream().rest()  # the first take with a reference sets the baseline
    engine.wait_idle()
    engine.model.gate_at = 5
    stream = engine.stream()
    stream.until("audio")
    memory[0] = tts_daemon.ProcessMemory(tts_daemon.HIGH_WATER_BYTES + 1, tts_daemon.HIGH_WATER_BYTES + 1)
    time.sleep(0.2)
    assert retired == []
    engine.model.gate.set()
    stream.rest()
    assert eventually(lambda: len(retired) == 1)


# --- Failures


def test_a_failed_load_ends_the_stream(start, tmp_path):
    def broken(_):
        raise RuntimeError("no weights at /private/path")

    stream = start(load=broken).stream()
    end = stream.rest()[-1]
    assert (end["status"], end["reason"]) == ("error", "model could not be loaded")
    assert_contract(stream, tmp_path)


def test_a_failed_generation_does_not_leak_its_message(start, tmp_path):
    engine = start()

    def broken(**kwargs):
        raise RuntimeError(f"failed on {kwargs['text']}")
        yield

    engine.model.generate = broken
    stream = engine.stream()
    end = stream.rest()[-1]
    assert (end["status"], end["reason"]) == ("error", "synthesis failed")
    assert_contract(stream, tmp_path)
    engine.wait_idle()


def test_a_model_that_cannot_clone_is_named(start):
    engine = start()
    engine.model.config = SimpleNamespace(tts_model_type="custom_voice")
    end = engine.stream().rest()[-1]
    assert (end["status"], end["reason"]) == ("error", "clone_model_incompatible")


def test_without_the_matching_library_the_take_is_decoded_whole(start, tmp_path):
    engine = start(takes=[10], runtime=False)
    stream = engine.stream()
    frames = stream.rest()
    assert [call["stream"] for call in engine.model.calls] == [False]
    assert [f["samples"] for f in audio(frames)] == [FRAME, FRAME, 2 * TOKEN]
    assert_contract(stream, tmp_path)


@pytest.mark.parametrize("changes, status, reason", (
    ({"stream": "yes"}, 400, "stream must be a boolean"),
    ({"stream": 1}, 400, "stream must be a boolean"),
    ({"request_id": None}, 400, "request_id must be a UUIDv4"),
    ({"request_id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8"}, 400, "request_id must be a UUIDv4"),
    ({"priority": "urgent"}, 400, "priority must be one of interactive|prefetch|batch"),
    ({"priority": ["batch"]}, 400, "priority must be one of interactive|prefetch|batch"),
    ({"text": " "}, 400, "text must be a non-empty string"),
    ({"text": 7}, 400, "text, reference_wav and reference_text must be strings"),
    ({"model": "another-model"}, 400, "model does not match the loaded model"),
    ({"reference_wav": "/etc/hosts.wav"}, 403, "reference_wav is outside the voices directory"),
))
def test_bad_requests_get_a_reason_and_no_stream(start, changes, status, reason):
    engine = start()
    code, content = engine.post(engine.body(**changes))
    assert (code, json.loads(content)) == (status, {"reason": reason})
    assert engine.model.calls == [] and engine.health()["active_work"] == 0


def test_unreadable_reference_is_refused_before_stream_admission(tmp_path, monkeypatch):
    from tts_stream import StreamRequests

    sample = tmp_path.resolve() / "voices" / "clip.wav"
    sample.parent.mkdir()
    with wave.open(str(sample), "wb") as clip:
        clip.setparams((1, 2, 24_000, 0, "NONE", "not compressed"))
        clip.writeframes(b"\0\0" * 24_000)

    model = StandInModel(takes=[1])
    install_fake_mlx_audio(monkeypatch, model)
    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "0")
    secret = tmp_path / "secret"
    app = tts_daemon.create_app("stand-in", port=0, auth_token_file=str(secret),
                                voices_root=str(sample.parent))
    engine = Engine(0, model, sample, secret.read_text().strip())
    body = engine.body()
    original_open = Path.open

    def deny_clip(path, *args, **kwargs):
        if path == sample:
            raise PermissionError("cannot open clip")
        return original_open(path, *args, **kwargs)

    with TestClient(app, headers={"Host": "127.0.0.1:0", **engine.headers()}) as client:
        # Leave stat and path checks intact, even when tests run with elevated privileges.
        with patch.object(Path, "open", deny_clip), patch.object(
            StreamRequests, "admit", autospec=True, side_effect=StreamRequests.admit
        ) as admit:
            refused = client.post("/synthesize", json=body)
        assert refused.status_code == 400
        assert refused.json() == {"reason": "reference_wav is not a readable reference clip"}
        admit.assert_not_called()
        assert model.calls == []
        assert client.get("/health").json()["idle_s"] is None

        accepted = client.post("/synthesize", json=body)
        assert accepted.status_code == 200
        frames = [json.loads(line) for line in accepted.iter_lines()]
        assert frames[0]["request_id"] == body["request_id"]
        assert frames[-1]["status"] == "ok"
        assert client.post("/synthesize", json=body).status_code == 409
        assert len(model.calls) == 1


def test_an_id_is_used_once(start):
    engine = start(takes=[6])
    engine.model.gate_at = 5
    request_id = str(uuid.uuid4())
    refused = engine.body(request_id=request_id, reference_wav="/etc/hosts.wav")
    assert engine.post(refused)[0] == 403  # a refused request does not use up its id
    stream = engine.stream(request_id=request_id.upper())
    assert stream.frame()["request_id"] == request_id
    assert engine.post(engine.body(request_id=request_id))[0] == 409
    engine.model.gate.set()
    stream.rest()
    assert engine.post(engine.body(request_id=request_id))[0] == 409


def test_an_id_is_free_again_after_thirty_seconds():
    from tts_stream import StreamRefused, StreamRequests
    now = [0.0]
    requests = StreamRequests(clock=lambda: now[0])
    requests.admit("a")
    now[0] = 100
    with pytest.raises(StreamRefused):
        requests.admit("a")
    requests.release("a")
    now[0] = 129.9
    with pytest.raises(StreamRefused):
        requests.admit("a")
    now[0] = 130
    requests.admit("a")


# --- Requests without stream (these pass on the base too)


@pytest.mark.parametrize("extra", ({}, {"stream": False}, {"stream": None}, {"request_id": 5, "priority": "x"}))
def test_a_file_request_is_answered_as_before(start, monkeypatch, extra):
    engine = start()
    monkeypatch.setattr(tts_daemon.time, "time", lambda: 5.0)
    body = {"text": TEXT, "reference_wav": str(engine.sample), "reference_text": "reference", **extra}
    expected = json.dumps({"audio_b64": base64.b64encode(b"whole-mp3").decode(), "duration_ms": 0.0},
                          separators=(",", ":")).encode()
    assert engine.post(body) == (200, expected)
    assert engine.model.calls == [{"text": TEXT, "stream": False, "ref_text": "reference"}]


def large_file_reader(engine):
    engine.model.file_bytes = b"audio" * 1_000_000
    reader = StuckReader(engine, {"text": TEXT, "reference_wav": str(engine.sample),
                                  "reference_text": "reference"})
    assert eventually(lambda: any(c.flow.write_paused and c.cycle.response_complete
                                  for c in engine.server.server_state.connections))
    return reader


def test_stuck_file_reader_does_not_hold_shutdown(start):
    engine = start()
    reader = large_file_reader(engine)
    try:
        engine.shut_down()
        engine.thread.join(3)
        assert not engine.thread.is_alive()
    finally:
        reader.socket.close()


def test_slow_file_reader_receives_every_byte(start):
    engine = start()
    reader = large_file_reader(engine)
    with reader.socket, http.client.HTTPResponse(reader.socket) as response:
        response.begin()
        assert response.status == 200
        data = bytearray()
        while piece := response.read1(32_768):
            data.extend(piece)
            time.sleep(0.001)
        assert len(data) == int(response.getheader("content-length"))
        assert base64.b64decode(json.loads(data)["audio_b64"]) == engine.model.file_bytes


def test_a_bad_file_request_is_refused_as_before(start):
    engine = start()
    body = {"text": 7, "reference_wav": str(engine.sample), "reference_text": "reference"}
    expected = {"detail": [{"type": "string_type", "loc": ["body", "text"],
                            "msg": "Input should be a valid string", "input": 7}]}
    status, content = engine.post(body)
    assert (status, json.loads(content)) == (422, expected)
    assert engine.post({**body, "text": " "}) == (400, b'{"detail":"text must not be empty"}')
