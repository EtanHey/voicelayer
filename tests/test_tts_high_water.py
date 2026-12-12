import asyncio
import base64
import os
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from tts_daemon import (  # noqa: E402
    HIGH_WATER_BYTES,
    RESTART_OWNER_ENV,
    RESTART_OWNER_PID_ENV,
    ProcessMemory,
    _RusageInfoV2,
    create_app,
    current_process_memory,
    request_server_retirement,
    restart_owner_confirmed,
)
from test_tts_daemon_security import (  # noqa: E402
    FakeModel,
    install_fake_mlx_audio,
    synthesize_headers,
    synthesize_payload,
)


@pytest.mark.parametrize("platform, footprint, rss, over", (
    ("darwin", HIGH_WATER_BYTES, HIGH_WATER_BYTES + 1, False),
    ("darwin", HIGH_WATER_BYTES + 1, 0, True),
    ("darwin", None, HIGH_WATER_BYTES + 1, False),
    ("linux", None, HIGH_WATER_BYTES + 1, True),
    ("linux", None, None, False),
))
def test_threshold_uses_footprint_on_macos(monkeypatch, platform, footprint, rss, over):
    monkeypatch.setattr(sys, "platform", platform)
    assert ProcessMemory(footprint, rss).over_high_water() is over


def memory_at(size):
    return ProcessMemory(size, size)


def test_at_limit_rechecks_the_original_parent(monkeypatch, caplog):
    owner = os.getppid()
    monkeypatch.setenv(RESTART_OWNER_ENV, "voicebar")
    monkeypatch.setenv(RESTART_OWNER_PID_ENV, str(owner))
    server = SimpleNamespace(should_exit=False)
    retirement = threading.Event()
    memory = ProcessMemory(HIGH_WATER_BYTES + 1, HIGH_WATER_BYTES + 2)
    assert restart_owner_confirmed()  # initial admission
    with monkeypatch.context() as orphan:
        orphan.setattr(os, "getppid", lambda: 1)
        assert request_server_retirement(server, retirement, memory) is False
        assert not server.should_exit
        assert not retirement.is_set()
        assert not caplog.records
    assert request_server_retirement(server, retirement, memory) is True
    assert server.should_exit
    assert retirement.is_set()
    assert f"phys_footprint_bytes={memory.phys_footprint}" in caplog.text
    assert f"rss_bytes={memory.rss}" in caplog.text
    assert f"limit_bytes={HIGH_WATER_BYTES}" in caplog.text


def test_only_a_daemon_its_restart_owner_launched_may_retire():
    assert restart_owner_confirmed({}) is False
    assert restart_owner_confirmed({RESTART_OWNER_ENV: ""}) is False
    assert restart_owner_confirmed({RESTART_OWNER_ENV: "somebody"}) is False
    assert restart_owner_confirmed({RESTART_OWNER_ENV: "voicebar"}) is False
    assert restart_owner_confirmed({RESTART_OWNER_ENV: "voicebar", RESTART_OWNER_PID_ENV: "1"}) is False
    assert restart_owner_confirmed({
        RESTART_OWNER_ENV: "voicebar", RESTART_OWNER_PID_ENV: str(os.getppid()),
    }) is True


def test_retirement_authority_ends_when_the_launching_parent_exits(tmp_path):
    src = Path(__file__).resolve().parents[1] / "src"
    child_code = """
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from tts_daemon import restart_owner_confirmed

directory = Path(sys.argv[1])
owner = os.getppid()
(directory / "before").write_text(str(restart_owner_confirmed()))
deadline = time.monotonic() + 10
while os.getppid() == owner and time.monotonic() < deadline:
    time.sleep(0.01)
assert os.getppid() != owner, "launching parent still alive"
(directory / "after").write_text(str(restart_owner_confirmed()))
"""
    parent_code = """
import os
import subprocess
import sys

env = {**os.environ, "VOICELAYER_CLONE_RESTART_OWNER": "voicebar",
       "VOICELAYER_CLONE_RESTART_OWNER_PID": str(os.getpid())}
subprocess.Popen([sys.executable, "-B", "-c", sys.argv[1], sys.argv[2]], env=env)
sys.stdin.read()
"""

    def read_check(name):
        path = tmp_path / name
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if path.exists() and (value := path.read_text()):
                return value
            time.sleep(0.01)
        pytest.fail(f"Child did not report {name}")

    with subprocess.Popen(
        [sys.executable, "-B", "-c", parent_code, child_code, str(tmp_path)],
        env={**os.environ, "PYTHONPATH": str(src)},
        stdin=subprocess.PIPE,
    ) as parent:
        try:
            assert read_check("before") == "True"
        finally:
            parent.stdin.close()
            parent.wait(timeout=5)
        assert read_check("after") == "False"


def test_voicebar_launcher_names_itself_as_the_restart_owner():
    launcher = (Path(__file__).resolve().parents[1] / "flow-bar/Sources/VoiceBar/CloneEngineRuntime.swift").read_text()
    assert f'"{RESTART_OWNER_ENV}": "voicebar"' in launcher
    assert f'"{RESTART_OWNER_PID_ENV}": String(ownerPID)' in launcher
    assert "launchEnvironment(home: home, inherited: environment, ownerPID: getpid())" in launcher


def _serve(app):
    """Run the app on a real uvicorn server in a thread; return (server, thread, port)."""
    import uvicorn

    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen(16)
    server = uvicorn.Server(uvicorn.Config(app, fd=listener.fileno(), log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while not server.started:
        assert time.monotonic() < deadline
        time.sleep(0.01)
    return server, thread, listener


def _setup(monkeypatch, tmp_path, generate):
    install_fake_mlx_audio(monkeypatch, FakeModel(), generate)
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    return voices, sample, secret


def test_larger_reference_can_establish_its_own_retirement_baseline(monkeypatch, tmp_path, caplog):
    from fastapi.testclient import TestClient

    resident = 0
    retirement = threading.Event()
    samples = []

    def render(**kwargs):
        nonlocal resident
        if Path(kwargs["ref_audio"]).name == "large.wav":
            resident = HIGH_WATER_BYTES + 1
        (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(b"stub")

    def read_memory():
        samples.append(resident)
        return memory_at(resident)

    voices, sample, secret = _setup(monkeypatch, tmp_path, render)
    large = voices / "large.wav"
    large.write_bytes(b"RIFF")
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     request_retirement=lambda _: retirement.set(), read_memory=read_memory,
                     retirement_idle_seconds=0.01)
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        for clip in (sample, large, large):
            assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(clip))).status_code == 200
        assert not retirement.wait(0.08)
        assert "above its memory limit after first synthesis for reference" in caplog.text
        assert samples.count(HIGH_WATER_BYTES + 1) == 1


def test_retirement_waits_for_the_held_response_and_the_queued_one(monkeypatch, tmp_path):
    """Cross the limit with two admitted requests and the first body still unsent."""
    import httpx

    first_started = threading.Event()
    release_first = threading.Event()
    second_admitted = threading.Event()
    first_send_held = threading.Event()
    retirement_attempted = threading.Event()
    immediate_exits = []
    send_loop = None
    release_send = None
    calls = 0

    class ObservedExecutor(ThreadPoolExecutor):
        def submit(self, fn, *args, **kwargs):
            if len(args) == 3 and args[0].text == "second":
                def run_after_first_send():
                    assert first_send_held.wait(5)
                    return fn(*args, **kwargs)

                future = super().submit(run_after_first_send)
                second_admitted.set()
                return future
            return super().submit(fn, *args, **kwargs)

    monkeypatch.setattr("tts_daemon.ThreadPoolExecutor", ObservedExecutor)

    async def hold_first_body(scope, receive, send):
        async def gated_send(message):
            nonlocal send_loop, release_send
            if message["type"] == "http.response.body":
                send_loop = asyncio.get_running_loop()
                release_send = asyncio.Event()
                first_send_held.set()
                await asyncio.wait_for(release_send.wait(), timeout=10)
            await send(message)

        first = scope["type"] == "http" and (b"x-test-response", b"first") in scope["headers"]
        await app(scope, receive, gated_send if first else send)

    def generate(**kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            first_started.set()
            assert release_first.wait(5)
        output = Path(kwargs["output_path"]) / f"{kwargs['file_prefix']}.{kwargs['audio_format']}"
        output.write_bytes(b"audio-%d" % calls)

    voices, sample, secret = _setup(monkeypatch, tmp_path, generate)

    def immediate_exit(code):
        immediate_exits.append(code)
        retirement_attempted.set()
        raise SystemExit(code)

    monkeypatch.setattr(os, "_exit", immediate_exit)
    holder = []

    def request_retirement(_memory):
        holder[0].should_exit = True
        retirement_attempted.set()
        return True

    def read_memory():
        return memory_at(HIGH_WATER_BYTES + 1 if first_send_held.is_set() else 0)

    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     request_retirement=request_retirement, read_memory=read_memory, retirement_idle_seconds=0.03)
    server, thread, listener = _serve(hold_first_body)
    holder.append(server)
    port = listener.getsockname()[1]
    headers = synthesize_headers(secret.read_text().strip())

    def post(name):
        payload = {**synthesize_payload(str(sample)), "text": name}
        with httpx.Client(timeout=15) as client:
            return client.post(f"http://127.0.0.1:{port}/synthesize",
                               headers={**headers, "x-test-response": name}, json=payload)

    with ThreadPoolExecutor(max_workers=2) as clients:
        try:
            first = clients.submit(post, "first")
            assert first_started.wait(5)
            second = clients.submit(post, "second")
            assert second_admitted.wait(5)
            assert not retirement_attempted.is_set()
            release_first.set()
            assert first_send_held.wait(5)
            assert second.result(timeout=5).status_code == 200
            assert not retirement_attempted.wait(0.2)
            assert immediate_exits == [], "Immediate exit while the first response body is held"
            assert not first.done()
            assert thread.is_alive()
            send_loop.call_soon_threadsafe(release_send.set)
            assert retirement_attempted.wait(5)
        finally:
            release_first.set()
            if release_send is not None:
                send_loop.call_soon_threadsafe(release_send.set)
            server.should_exit = True
            thread.join(15)
            listener.close()

    for request in (first, second):
        response = request.result()
        assert response.status_code == 200
        assert response.json()["audio_b64"]
    assert not thread.is_alive()


def test_a_daemon_with_no_restart_owner_keeps_serving_over_the_limit(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    def generate(**kwargs):
        (Path(kwargs["output_path"]) / f"{kwargs['file_prefix']}.{kwargs['audio_format']}").write_bytes(b"audio")

    voices, sample, secret = _setup(monkeypatch, tmp_path, generate)
    exits = []
    monkeypatch.setattr("os._exit", lambda code: exits.append(code))
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     request_retirement=None, read_memory=lambda: memory_at(10 * HIGH_WATER_BYTES))
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        for _ in range(3):
            assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
    assert exits == []


def test_multi_request_read_crosses_limit_without_changing_voice(monkeypatch, tmp_path):
    """A gap between chunks can outlast the idle grace period, for example during pause."""
    import httpx

    calls = 0
    retired = threading.Event()

    def generate(**kwargs):
        nonlocal calls
        calls += 1
        output = Path(kwargs["output_path"]) / f"{kwargs['file_prefix']}.{kwargs['audio_format']}"
        output.write_bytes(b"same-clone-%d" % calls)

    voices, sample, secret = _setup(monkeypatch, tmp_path, generate)
    holder = []

    def retire(_memory):
        holder[0].should_exit = True
        retired.set()
        return True

    def read_memory():
        return memory_at(HIGH_WATER_BYTES + 1 if calls >= 2 else 0)

    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     request_retirement=retire, read_memory=read_memory, retirement_idle_seconds=0.03)
    server, thread, listener = _serve(app)
    holder.append(server)
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    headers = synthesize_headers(secret.read_text().strip())
    try:
        with httpx.Client(timeout=5, headers=headers) as client:
            # Warm the model below the limit before starting the read.
            assert client.post(f"{url}/synthesize", json=synthesize_payload(str(sample))).status_code == 200
            with client.stream("POST", f"{url}/synthesis-session") as session:
                assert session.status_code == 200
                session_chunks = session.iter_bytes()
                assert next(session_chunks) == b"ready"
                for index in range(1, 3):
                    response = client.post(f"{url}/synthesize", json=synthesize_payload(str(sample)))
                    assert response.status_code == 200
                    assert base64.b64decode(response.json()["audio_b64"]) == b"same-clone-%d" % (index + 1)
                    assert not retired.wait(0.2), f"daemon retired after piece {index} while the read was open"
        assert retired.wait(5), "daemon never retired after the read closed"
    finally:
        server.should_exit = True
        thread.join(10)
        listener.close()



@pytest.mark.parametrize("cross_at", ["model load", "first synthesis"])
def test_cold_model_over_limit_disables_retirement_for_this_daemon(monkeypatch, tmp_path, caplog, cross_at):
    from fastapi.testclient import TestClient

    generated = False

    def generate(**kwargs):
        nonlocal generated
        generated = True
        (Path(kwargs["output_path"]) / f"{kwargs['file_prefix']}.{kwargs['audio_format']}").write_bytes(b"audio")

    voices, sample, secret = _setup(monkeypatch, tmp_path, generate)
    memory = memory_at(2 * HIGH_WATER_BYTES)
    retired = threading.Event()

    def unexpected_retirement(_sample):
        retired.set()
        return True

    def read_memory():
        return memory if generated or cross_at == "model load" else memory_at(0)

    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     request_retirement=unexpected_retirement, read_memory=read_memory,
                     retirement_idle_seconds=0)
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        for _ in range(3):
            response = client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample)))
            assert response.status_code == 200
    assert not retired.is_set()
    warnings = [record.message for record in caplog.records if "above its memory limit" in record.message]
    assert len(warnings) == 1
    assert f"after {cross_at}" in warnings[0]
    assert memory.figures() in warnings[0]


@pytest.mark.skipif(sys.platform != "darwin", reason="proc_pid_rusage is macOS-only")
def test_real_rusage_struct_holds_everything_the_kernel_writes():
    import ctypes
    size = ctypes.sizeof(_RusageInfoV2)
    buf = (ctypes.c_uint8 * (size + 64))(*([0xAA] * (size + 64)))
    read_usage = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage
    read_usage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
    read_usage.restype = ctypes.c_int
    assert read_usage(os.getpid(), 2, ctypes.byref(buf)) == 0
    assert all(b == 0xAA for b in buf[size:]), "kernel wrote past the declared struct"
    assert size == 160
    memory = current_process_memory()
    assert memory.phys_footprint and memory.phys_footprint > 0
    assert memory.rss and memory.rss > 0
