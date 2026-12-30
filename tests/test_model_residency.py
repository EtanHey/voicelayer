import asyncio
import json
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from fastapi.testclient import TestClient
from test_tts_daemon_security import FakeModel, install_fake_mlx_audio, synthesize_headers, synthesize_payload
from tts_daemon import create_app, model_idle_seconds


def test_startup_selects_only_configured_clone_profile(monkeypatch, tmp_path):
    from tts_daemon import configured_clone_reference

    settings = tmp_path / "tts-settings.json"
    voices = tmp_path / "voices"
    chosen = voices / "chosen"
    chosen.mkdir(parents=True)
    clip = str(chosen / "sample.wav")
    (chosen / "profile.yaml").write_text(json.dumps({
        "engine": "qwen3-tts", "reference_clips": [{"path": clip, "text": "reference"}],
    }))
    settings.write_text(json.dumps({"profiles": {
        "short": {"engine": "edge", "voice": "unused"},
        "long": {"engine": "clone", "voice": "chosen"},
    }}))
    monkeypatch.setenv("VOICELAYER_TTS_SETTINGS_PATH", str(settings))
    monkeypatch.setitem(sys.modules, "yaml", SimpleNamespace(safe_load=json.loads))
    assert configured_clone_reference(voices, "stub") == (clip, "reference")
    settings.write_text(json.dumps({"profiles": {"short": {"engine": "clone", "voice": "../chosen"}}}))
    assert configured_clone_reference(voices, "stub") is None


def test_startup_prewarm_uses_the_same_legacy_voice_normalisation_as_settings(monkeypatch, tmp_path):
    # src/tts-settings.ts maps legacy names (theo, theo_*, huberman*, ben*) to the installed
    # theo-c4s clone, and ben/ben-c1 to ben-c1, on read without rewriting the file. Prewarm must
    # warm the profile synthesis will really use, or the first request prepares it cold.
    from tts_daemon import configured_clone_reference

    settings = tmp_path / "tts-settings.json"
    voices = tmp_path / "voices"
    def install(name):
        folder = voices / name
        folder.mkdir(parents=True)
        clip = str(folder / "sample.wav")
        (folder / "profile.yaml").write_text(json.dumps({
            "engine": "qwen3-tts", "reference_clips": [{"path": clip, "text": name}],
        }))
        return clip
    stale_theo = install("theo")
    theo = install("theo-c4s")
    monkeypatch.setenv("VOICELAYER_TTS_SETTINGS_PATH", str(settings))
    monkeypatch.setitem(sys.modules, "yaml", SimpleNamespace(safe_load=json.loads))

    settings.write_text(json.dumps({"profiles": {"short": {"engine": "clone", "voice": "theo"}}}))
    assert configured_clone_reference(voices, "stub") == (theo, "theo-c4s")
    assert stale_theo != theo
    settings.write_text(json.dumps({"profiles": {"short": {"engine": "qwen", "voice": "Huberman_v2"}}}))
    assert configured_clone_reference(voices, "stub") == (theo, "theo-c4s")
    settings.write_text(json.dumps({"profiles": {"short": {"engine": "edge", "voice": "theo"}}}))
    assert configured_clone_reference(voices, "stub") is None

    ben = install("ben-c1")
    settings.write_text(json.dumps({"profiles": {"short": {"engine": "clone", "voice": "Ben"}}}))
    assert configured_clone_reference(voices, "stub") == (ben, "ben-c1")


def test_cached_icl_prompt_splices_only_the_new_projected_target():
    from tts_clone_runtime import CachedReference, QwenCloneRuntime, SynthesisStages

    class Row:
        def __init__(self, values):
            self.values = tuple(values)
            self.shape = (1, len(self.values))

        def __getitem__(self, selection):
            return Row(self.values[selection[1]])

        def __add__(self, other):
            return Row(value + other.values[0] for value in self.values)

    mx = SimpleNamespace(
        array=lambda ids: Row(ids[0] if isinstance(ids[0], list) else ids),
        concatenate=lambda rows, axis: Row(value for row in rows for value in row.values),
        eval=lambda *args: None,
    )
    talker = SimpleNamespace(
        text_projection=lambda row: Row(value * 10 for value in row.values),
        get_text_embeddings=lambda: lambda row: row,
        get_input_embeddings=lambda: lambda row: row,
    )
    def tokenize(chat):
        target = chat.split("\n")[1].split("<|")[0]
        return [0] * 3 + [ord(char) for char in target] + [0] * 5

    model = SimpleNamespace(
        _icl_cache={"stock": None}, talker=talker, tokenizer=SimpleNamespace(encode=tokenize),
        config=SimpleNamespace(talker_config=SimpleNamespace(codec_pad_id=7)),
    )
    runtime = QwenCloneRuntime(model)
    entry = CachedReference(object(), "reference")
    original_calls = []
    codes = SimpleNamespace(shape=(1, 16, 3))

    def original(text, audio, transcript, *, language):
        original_calls.append(text)
        assert model._icl_cache == {}
        return Row([1, 2, 3, 4, 5, 6, 7, 8]), Row([0]), Row([0]), codes

    for text in ("A", "BC"):
        inputs, _, _, retained_codes = runtime.prepare_icl(
            mx, entry, original, text, entry.audio, entry.transcript, "en", SynthesisStages(),
        )
        assert inputs.values == (1, 2, 3, *(ord(char) * 10 + 7 for char in text), 4, 5, 6, 7, 8)
        assert retained_codes is codes
    assert original_calls == [""]
    assert model._icl_cache == {"stock": None}


def test_decoder_right_pads_reusable_shapes_without_losing_left_context():
    from itertools import accumulate
    from tts_clone_runtime import decode_bucket

    class Window(tuple):
        @property
        def shape(self):
            return (1, 16, len(self))

    shapes = []

    def decode(window):
        shapes.append(window.shape[-1])
        return tuple(accumulate(window))

    mx = SimpleNamespace(pad=lambda input, widths: Window((*input, *([0] * widths[-1][1]))))
    for frames in (224, 249):
        reference_then_generated = Window(range(1, frames + 1))
        output = decode_bucket(mx, decode, reference_then_generated)
        assert output[:frames] == tuple(accumulate(reference_then_generated))
    assert shapes == [256, 256]


def test_speaker_take_after_icl_take_decodes_without_a_reference_cut(monkeypatch):
    """A retry conditioned on the speaker embedding alone has no reference codes to drop."""
    import tts_clone_runtime
    from tts_clone_runtime import QwenCloneRuntime, SynthesisStages

    cuts = []

    class Talker:
        def __call__(self):
            return ()

    class CloneModel:
        sample_rate = 24000

        def __init__(self):
            self.talker = Talker()
            self.speech_tokenizer = SimpleNamespace(decode=lambda codes: codes)

        def extract_speaker_embedding(self, audio):
            return audio

        def _prepare_icl_generation_inputs(self, text, ref_audio, ref_text, language="auto"):
            raise AssertionError("prepare_icl is replaced below")

        def _prepare_generation_inputs(self, text, **kwargs):
            return ()

    core = SimpleNamespace(eval=lambda *args: None, clear_cache=lambda: None)
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=core))
    monkeypatch.setitem(sys.modules, "mlx.core", core)
    monkeypatch.setitem(sys.modules, "mlx_audio.utils", SimpleNamespace(load_audio=lambda *a, **k: b"ref"))
    monkeypatch.setattr(tts_clone_runtime, "reference_identity", lambda path, transcript: (path, transcript))
    monkeypatch.setattr(
        tts_clone_runtime, "decode_without_discarded_reference",
        lambda mx, tokenizer, codes, reference_tokens, original, stages: cuts.append(reference_tokens) or (),
    )
    model = CloneModel()
    runtime = QwenCloneRuntime(model)
    reference_codes = SimpleNamespace(shape=(1, 16, 900))
    monkeypatch.setattr(runtime, "prepare_icl", lambda *args: ((), (), (), reference_codes))

    with runtime.condition(Path("clip.wav"), "reference", SynthesisStages()) as audio:
        model._prepare_icl_generation_inputs("piece", audio, "reference")
        model.speech_tokenizer.decode("icl codes")
        model._prepare_generation_inputs("piece", ref_audio=audio)
        model.speech_tokenizer.decode("speaker codes")

    assert cuts == [900, 0]


def test_startup_prewarms_on_model_worker_before_reporting_ready(monkeypatch, tmp_path):
    import httpx
    from tts_clone_runtime import QwenCloneRuntime

    released = threading.Event()
    prewarm_started = threading.Event()
    calls = []
    voices = tmp_path / "voices"
    voices.mkdir()
    clip = voices / "clip.wav"
    clip.write_bytes(b"RIFF")
    secret = tmp_path / "secret"

    class Runtime:
        def prewarm(self, path, transcript, stages):
            calls.append(("prewarm", threading.get_ident()))
            assert (path, transcript) == (clip, "reference")
            prewarm_started.set()
            assert released.wait(5)

        def condition(self, path, transcript, stages):
            from contextlib import nullcontext
            return nullcontext()

    def load(_):
        calls.append(("load", threading.get_ident()))
        return FakeModel()

    def render(**kwargs):
        calls.append(("render", threading.get_ident()))
        (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(b"stub")

    install_fake_mlx_audio(monkeypatch, FakeModel(), render)
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", load)
    monkeypatch.setattr(QwenCloneRuntime, "for_model", lambda _: Runtime())
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     preload_model=True, prewarm_reference=(str(clip), "reference"))
    headers = synthesize_headers(secret.read_text().strip())

    async def exercise():
        started = asyncio.Event()
        stopping = asyncio.Event()

        async def lifespan():
            async with app.router.lifespan_context(app):
                started.set()
                await stopping.wait()

        running = asyncio.create_task(lifespan())
        try:
            assert await asyncio.to_thread(prewarm_started.wait, 5)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test") as client:
                assert not started.is_set()
                assert (await client.get("/health", headers=headers)).status_code == 503
                request = asyncio.create_task(client.post(
                    "/synthesize", headers=headers, json=synthesize_payload(str(clip)),
                ))
                await asyncio.sleep(0)
                assert not request.done()
                released.set()
                await asyncio.wait_for(started.wait(), 5)
                assert (await asyncio.wait_for(request, 5)).status_code == 200
                assert (await client.get("/health", headers=headers)).json()["model_loaded"]
        finally:
            released.set()
            stopping.set()
            await running

    asyncio.run(exercise())
    assert [name for name, _ in calls] == ["load", "prewarm", "render"]
    assert len({thread for _, thread in calls}) == 1


def test_clone_reuses_reference_conditioning_until_the_file_changes(monkeypatch, tmp_path):
    reads = []
    embeddings = []

    class Talker:
        def __call__(self):
            return ()

    class CloneModel:
        __module__ = "mlx_audio.tts.models.qwen3_tts.qwen3_tts"
        sample_rate = 24000
        speech_tokenizer = None

        def __init__(self):
            self._icl_cache = {}
            self.talker = Talker()

        def extract_speaker_embedding(self, audio):
            embeddings.append(audio)
            return audio

        def generate(self, *, ref_audio, **kwargs):
            audio = self.extract_speaker_embedding(ref_audio)
            yield SimpleNamespace(audio=audio, samples=1, sample_rate=24000, token_count=1)

    def load_reference(path, **kwargs):
        reads.append(path)
        return Path(path).read_bytes()

    def generate_file(**kwargs):
        reference = kwargs["ref_audio"]
        if isinstance(reference, str):
            # The stock mlx-audio file API loads a path on every request.
            reference = load_reference(reference)
        for segment in kwargs["model"].generate(ref_audio=reference):
            (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(segment.audio)

    install_fake_mlx_audio(monkeypatch, CloneModel(), generate_file)
    core = SimpleNamespace(eval=lambda *args: None, clear_cache=lambda: None)
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=core))
    monkeypatch.setitem(sys.modules, "mlx.core", core)
    monkeypatch.setitem(sys.modules, "mlx_audio.utils", SimpleNamespace(load_audio=load_reference))
    import tts_clone_runtime

    monkeypatch.setattr(tts_clone_runtime, "version", lambda _: "0.4.4")

    voices = tmp_path / "voices"
    voices.mkdir()
    clip = voices / "clip.wav"
    clip.write_bytes(b"first")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        def render():
            response = client.post("/synthesize", headers=headers, json=synthesize_payload(str(clip)))
            assert response.status_code == 200
            return response.json()["audio_b64"]

        first = render()
        assert render() == first
        assert reads == [str(clip)]
        assert embeddings == [b"first"]
        clip.write_bytes(b"second")
        assert render() != first
        assert reads == [str(clip), str(clip)]
        assert embeddings == [b"first", b"second"]
        other = voices / "other.wav"
        other.write_bytes(b"alternate")
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(other))).status_code == 200
        assert render() != first
        assert reads == [str(clip), str(clip), str(other)]
        assert embeddings == [b"first", b"second", b"alternate"]


def test_lazy_tts_concurrent_load_idle_reload(monkeypatch, tmp_path):
    loads = []
    started, release = threading.Event(), threading.Event()
    blocked = False

    def generate(**kwargs):
        if blocked:
            started.set()
            assert release.wait(2)
        (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(b"stub")

    install_fake_mlx_audio(monkeypatch, FakeModel(), generate)
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: loads.append(p) or FakeModel())
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "0.03")
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client, ThreadPoolExecutor(2) as pool:
        def synth():
            return client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample)))
        assert loads == []
        assert client.get("/health", headers=headers).json()["model_loaded"] is False
        assert loads == []
        requests = [pool.submit(synth) for _ in range(2)]
        assert [r.result().status_code for r in requests] == [200, 200]
        assert len(loads) == 1
        blocked = True
        request = pool.submit(synth)
        assert started.wait(2)
        time.sleep(0.07)
        assert len(loads) == 1
        release.set()
        assert request.result().status_code == 200
        deadline = time.monotonic() + 2
        while client.get("/health", headers=headers).json()["model_loaded"]:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        assert synth().status_code == 200
        assert len(loads) == 2


def test_request_waits_for_tts_unload_and_retries_failed_load(monkeypatch, tmp_path):
    unload_started, unload_release = threading.Event(), threading.Event()
    loads = []
    install_fake_mlx_audio(monkeypatch, FakeModel())

    def load(path):
        loads.append(path)
        if len(loads) == 1:
            raise RuntimeError("stub failure")
        return FakeModel()

    def clear_cache():
        unload_started.set()
        assert unload_release.wait(2)

    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", load)
    monkeypatch.setitem(sys.modules, "mlx.core", SimpleNamespace(clear_cache=clear_cache))
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "0.01")
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client, ThreadPoolExecutor(1) as pool:
        def synth():
            return client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample)))
        assert synth().status_code == 503
        assert synth().status_code == 200
        assert unload_started.wait(2)
        request = pool.submit(synth)
        time.sleep(0.03)
        assert not request.done()
        unload_release.set()
        assert request.result().status_code == 200
        assert len(loads) == 3


def test_persisted_idle_setting_matches_typescript_contract(monkeypatch, tmp_path):
    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    assert model_idle_seconds() == 600
    settings.write_text('{"version":1,"idle_unload_seconds":31}')
    assert model_idle_seconds() == 31
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "12")
    assert model_idle_seconds() == 12
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "")
    assert model_idle_seconds() == 600


def test_strict_decimal_idle_environment_matches_typescript(monkeypatch):
    for raw, expected in [("1_000", 600), ("0x10", 600), ("1e3", 600), ("+12", 600), (" 12.5 ", 12.5), ("0", 600), ("Infinity", 600)]:
        monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raw)
        assert model_idle_seconds() == expected


def test_explicit_clone_keep_warm_controls_timer(monkeypatch, tmp_path):
    loads = []
    install_fake_mlx_audio(monkeypatch, FakeModel())
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: loads.append(p) or FakeModel())
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    for opted_in, expected_loads in [(False, 1), (True, 2)]:
        loads.clear()
        body = {"version": 1, "idle_unload_seconds": 0.03}
        body["clone_keep_warm"] = not opted_in
        settings.write_text(json.dumps(body))
        secret = tmp_path / f"secret-{opted_in}"
        app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
        headers = synthesize_headers(secret.read_text().strip())
        with TestClient(app) as client:
            def synth():
                return client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample)))
            assert synth().status_code == 200
            time.sleep(0.15)
            assert client.get("/health", headers=headers).json()["model_loaded"] is (not opted_in)
            assert synth().status_code == 200
        assert len(loads) == expected_loads, (opted_in, loads)


def test_clone_idle_default_and_explicit_overrides(monkeypatch, tmp_path):
    from tts_daemon import model_idle_unload_enabled

    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    assert model_idle_unload_enabled() is True
    settings.write_text('{"version":1,"idle_unload_seconds":31}')
    assert model_idle_unload_enabled() is True
    settings.write_text('{"version":1,"unload_when_idle":true}')
    assert model_idle_unload_enabled() is True
    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "off")
    assert model_idle_unload_enabled() is False
    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", " Yes ")
    assert model_idle_unload_enabled() is True
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE")
    settings.write_text('{"version":1}')
    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "")
    assert model_idle_unload_enabled() is True


def _presence_app(monkeypatch, tmp_path, generate=None):
    loads = []
    install_fake_mlx_audio(monkeypatch, FakeModel(), generate)
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: loads.append(p) or FakeModel())
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(tmp_path / "model-residency.json"))
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
    return app, synthesize_headers(secret.read_text().strip()), sample, loads


def test_presence_unload_keeps_8880_answering_and_reloads_on_demand(monkeypatch, tmp_path):
    """2.4.18 outage (M4, 17:39): parking stopped the clone process, so nothing listened on 8880 and
    external clients (SpokenLayer read-aloud) could not speak. A presence park now unloads only the
    model: the listener stays, /health answers, and the next request admits, loads and synthesizes."""
    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path)
    with TestClient(app) as client:
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        assert len(loads) == 1
        parked = client.post("/unload", headers=headers, json={"min_idle_s": 0})
        assert parked.status_code == 200 and parked.json()["status"] == "unloaded"
        health = client.get("/health", headers=headers)
        assert health.status_code == 200 and health.json()["model_loaded"] is False
        assert client.post("/unload", headers=headers, json={"min_idle_s": 0}).json()["status"] == "not-loaded"
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        assert len(loads) == 2
        assert client.get("/health", headers=headers).json()["model_loaded"] is True


def test_presence_unload_refuses_recent_or_in_flight_synthesis(monkeypatch, tmp_path):
    """Someone listening to a read-aloud is present even with no keyboard: a synthesis inside the
    away window, or one in flight, refuses the unload and keeps the model warm."""
    started, release = threading.Event(), threading.Event()
    blocked = False

    def generate(**kwargs):
        if blocked:
            started.set()
            assert release.wait(2)
        (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(b"stub")

    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path, generate)
    with TestClient(app) as client, ThreadPoolExecutor(1) as pool:
        assert client.get("/health", headers=headers).json()["idle_s"] is None
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        health = client.get("/health", headers=headers).json()
        assert health["active_work"] == 0 and 0 <= health["idle_s"] < 5
        recent = client.post("/unload", headers=headers, json={"min_idle_s": 60}).json()
        assert recent["status"] == "recent"
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        blocked = True
        request = pool.submit(lambda: client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))))
        assert started.wait(2)
        assert client.get("/health", headers=headers).json()["active_work"] > 0
        assert client.post("/unload", headers=headers, json={"min_idle_s": 0}).json()["status"] == "busy"
        release.set()
        assert request.result().status_code == 200
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        assert len(loads) == 1


def test_synthesis_admitted_while_an_unload_is_queued_keeps_the_model(monkeypatch, tmp_path):
    """CodeRabbit on #1070: /unload checks active_work on the event loop, then queues the unload on
    the model worker. A synthesis admitted in that gap must cancel the unload, never have the model
    dropped in front of it. A latch holds the queued unload on the worker until the synthesis is
    admitted, which forces that interleaving."""
    import tts_daemon

    queued, gate = threading.Event(), threading.Event()

    class LatchedExecutor(ThreadPoolExecutor):
        def submit(self, fn, *args, **kwargs):
            if getattr(fn, "__name__", "") == "unload_for_presence":
                def held(*a, **k):
                    queued.set()
                    assert gate.wait(5)
                    return fn(*a, **k)
                return super().submit(held, *args, **kwargs)
            return super().submit(fn, *args, **kwargs)

    monkeypatch.setattr(tts_daemon, "ThreadPoolExecutor", LatchedExecutor)
    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path)
    with TestClient(app) as client, ThreadPoolExecutor(2) as pool:
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        assert len(loads) == 1
        unload = pool.submit(lambda: client.post("/unload", headers=headers, json={"min_idle_s": 0}))
        assert queued.wait(5)  # the checks passed and the unload sits on the worker
        speech = pool.submit(lambda: client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))))
        deadline = time.monotonic() + 5
        while client.get("/health", headers=headers).json()["active_work"] == 0:
            assert time.monotonic() < deadline, "synthesis was never admitted"
            time.sleep(0.01)
        gate.set()
        assert unload.result().json()["status"] == "busy"
        assert speech.result().status_code == 200
        assert len(loads) == 1  # never unloaded under the admitted synthesis, so no reload
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        assert client.post("/unload", headers=headers, json={"min_idle_s": 0}).json()["status"] == "unloaded"


def test_presence_load_warms_a_parked_model_without_a_synthesis(monkeypatch, tmp_path):
    """Return from away: /load brings the model back in the same process, before he asks for speech."""
    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path)
    with TestClient(app) as client:
        assert client.get("/health", headers=headers).json()["model_loaded"] is False
        warmed = client.post("/load", headers=headers)
        assert warmed.status_code == 200 and warmed.json()["status"] == "loaded"
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        assert client.post("/load", headers=headers).json()["status"] == "loaded"
        assert len(loads) == 1
        no_auth = {k: v for k, v in headers.items() if k.lower() != "authorization"}
        assert client.post("/unload", headers=no_auth, json={"min_idle_s": 0}).status_code == 401
        assert client.post("/load", headers=no_auth).status_code == 401


def test_engine_started_while_away_loads_nothing_until_load_or_a_request(monkeypatch, tmp_path):
    """Review r1 R2: a login with no input must leave zero model loaded. VoiceBar launches the clone
    eagerly, so the engine itself checks keyboard/mouse idle at startup: away means 8880 listens with
    no model load and no reference preparation (not even the profile read) until /load or a request.
    Present startup keeps the eager load; unreadable presence is treated as present."""
    import tts_daemon
    from tts_clone_runtime import QwenCloneRuntime

    calls = []
    voices = tmp_path / "voices"
    voices.mkdir()
    clip = voices / "clip.wav"
    clip.write_bytes(b"RIFF")
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(tmp_path / "model-residency.json"))
    monkeypatch.delenv("VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS", raising=False)
    monkeypatch.setattr(tts_daemon, "configured_clone_reference",
                        lambda root, model: calls.append("reference") or (str(clip), "reference"))

    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "0")
    assert tts_daemon.startup_model_plan(True, "stub", voices, hid_reader=lambda: 99_999) == (False, None)
    assert calls == []
    preload, reference = tts_daemon.startup_model_plan(False, "stub", voices, hid_reader=lambda: 5)
    assert preload is True and reference == (str(clip), "reference") and calls == ["reference"]
    calls.clear()
    assert tts_daemon.startup_model_plan(False, "stub", voices, hid_reader=lambda: None)[0] is True
    calls.clear()
    preload, reference = tts_daemon.startup_model_plan(False, "stub", voices, hid_reader=lambda: 1800)
    assert preload is False and callable(reference) and calls == []
    monkeypatch.setenv("VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS", "7200")
    assert tts_daemon.startup_model_plan(False, "stub", voices, hid_reader=lambda: 1800)[0] is True
    calls.clear()

    class Runtime:
        def prewarm(self, path, transcript, stages):
            calls.append("prewarm")

        def condition(self, path, transcript, stages):
            from contextlib import nullcontext
            return nullcontext()

    install_fake_mlx_audio(monkeypatch, FakeModel())
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: calls.append("load") or FakeModel())
    monkeypatch.setattr(QwenCloneRuntime, "for_model", lambda _: Runtime())
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices),
                     preload_model=preload, prewarm_reference=reference)
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        health = client.get("/health", headers=headers)
        assert health.status_code == 200 and health.json()["model_loaded"] is False
        assert calls == []  # away start: nothing loaded, nothing prepared
        assert client.post("/load", headers=headers).json()["status"] == "loaded"
        assert calls == ["load", "reference", "prewarm"]  # return warms eagerly, reference included


def test_cli_launch_uses_the_presence_startup_plan(monkeypatch, tmp_path):
    """VoiceBar's production launch (no --lazy-model) reaches create_app through startup_model_plan."""
    import tts_daemon

    seen = {}

    def plan(lazy_flag, model_path, *args, **kwargs):
        seen["plan"] = lazy_flag
        return False, "deferred-reference"

    def capture(*args, **kwargs):
        seen.update(preload=kwargs["preload_model"], reference=kwargs["prewarm_reference"])
        raise SystemExit("stop-before-serving")

    monkeypatch.setattr(tts_daemon, "startup_model_plan", plan)
    monkeypatch.setattr(tts_daemon, "create_app", capture)
    monkeypatch.setattr(sys, "argv", ["tts_daemon", "--port", "0", "--model", "stub",
                                      "--daemon-secret-file", str(tmp_path / "secret")])
    try:
        tts_daemon.main()
    except SystemExit as stop:
        assert str(stop) == "stop-before-serving"
    assert seen == {"plan": False, "preload": False, "reference": "deferred-reference"}


def test_out_of_range_saved_threshold_never_stops_the_clone_from_listening(monkeypatch, tmp_path):
    """Review r2 R4: a valid-JSON but absurd away_unload_seconds (10**400) made float() overflow inside
    the startup plan, unwinding main() and closing the reserved 8880 listener before uvicorn started.
    Any malformed saved value must fall back to 30 minutes and leave the listener serving."""
    import tts_daemon

    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS", raising=False)
    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "0")
    monkeypatch.setattr(tts_daemon, "configured_clone_reference", lambda root, model: None)
    for saved in ["1" + "0" * 400, "-" + "1" + "0" * 400, "1e400", "-1e400", '"600"', "true", "0", "NaN"]:
        settings.write_text('{"version":1,"away_unload_seconds":%s}' % saved)
        assert tts_daemon.startup_model_plan(False, "stub", tmp_path, hid_reader=lambda: 1799)[0] is True, saved
        assert tts_daemon.startup_model_plan(False, "stub", tmp_path, hid_reader=lambda: 1800)[0] is False, saved


def test_out_of_range_saved_threshold_keeps_the_cli_listener_open(monkeypatch, tmp_path):
    """Review r2 R4 through main(): the reserved listener is still open when the app is built."""
    import socket
    import tts_daemon

    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS", raising=False)
    monkeypatch.setenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", "0")
    monkeypatch.setattr(tts_daemon, "configured_clone_reference", lambda root, model: None)
    settings.write_text('{"version":1,"away_unload_seconds":1%s}' % ("0" * 400))
    opened = []
    real_socket = socket.socket

    class RecordingSocket(real_socket):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            opened.append(self)

    seen = {}

    def capture(*args, **kwargs):
        listener = opened[-1]
        seen.update(preload=kwargs["preload_model"], listening=listener.fileno() != -1 and listener.getsockname()[1] > 0)
        raise SystemExit("stop-before-serving")

    monkeypatch.setattr(tts_daemon.socket, "socket", RecordingSocket)
    monkeypatch.setattr(tts_daemon, "hid_idle_seconds", lambda: 1800)
    monkeypatch.setattr(tts_daemon, "create_app", capture)
    monkeypatch.setattr(sys, "argv", ["tts_daemon", "--port", "0", "--model", "stub",
                                      "--daemon-secret-file", str(tmp_path / "secret")])
    try:
        tts_daemon.main()
    except SystemExit as stop:
        assert str(stop) == "stop-before-serving"
    assert seen == {"preload": False, "listening": True}  # away at the default 1800 s, 8880 still reserved


def _swift_clone_residency_keys() -> list[str]:
    source = (Path(__file__).resolve().parents[1] / "flow-bar/Sources/VoiceBar/CloneEngineRuntime.swift").read_text()
    import re
    match = re.search(r"residencyEnvironmentKeys\s*=\s*\[([^\]]*)\]", source)
    return re.findall(r'"([A-Z0-9_]+)"', match.group(1)) if match else []


def test_clone_launch_and_mcp_daemon_reach_the_same_away_decision(monkeypatch, tmp_path):
    """Review r2 R2: VoiceBar starts the MCP daemon with its own environment but the clone with a small
    explicit one (CloneEngineController.launchEnvironment). The clone's environment is rebuilt here from
    the Swift allowlist, the daemon's is the whole parent, and the two must decide "away" identically
    for an override, a non-default settings path and a non-default state dir."""
    import shutil
    import subprocess
    import tts_daemon

    bun = shutil.which("bun") or next((p for p in ("/opt/homebrew/bin/bun", str(Path.home() / ".bun/bin/bun"))
                                       if Path(p).exists()), None)
    if bun is None:
        pytest.skip("bun is unavailable, so the TypeScript side cannot run")
    repo = Path(__file__).resolve().parents[1]
    home = tmp_path / "home"
    (home / ".local/state/voicelayer").mkdir(parents=True)
    (home / ".local/state/voicelayer/model-residency.json").write_text('{"version":1,"away_unload_seconds":5000}')
    custom = tmp_path / "custom.json"
    custom.write_text('{"version":1,"away_unload_seconds":600}')
    state = tmp_path / "state"
    state.mkdir()
    (state / "model-residency.json").write_text('{"version":1,"away_unload_seconds":600}')
    cases = [
        ("override", {"VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS": "600"}, 900),
        ("override-above-default", {"VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS": "7200"}, 5500),
        ("settings-path", {"VOICELAYER_MODEL_SETTINGS_PATH": str(custom)}, 900),
        ("state-dir", {"VOICELAYER_STATE_DIR": str(state)}, 900),
        ("default-home", {}, 2000),
    ]
    keys = _swift_clone_residency_keys()
    monkeypatch.setattr(tts_daemon, "configured_clone_reference", lambda root, model: None)
    monkeypatch.setenv("HOME", str(home))
    decisions = {}
    for name, residency, hid in cases:
        parent = {"HOME": str(home), "PATH": "/usr/bin:/bin", "OPENAI_API_KEY": "fixture", **residency}
        parent["VOICELAYER_MODEL_UNLOAD_WHEN_IDLE"] = "0"
        daemon = subprocess.run([bun, "-e", 'import { modelAwaySeconds } from "./src/model-residency.ts";'
                                 "console.log(modelAwaySeconds())"],
                                cwd=repo, env=parent, capture_output=True, text=True, timeout=60)
        assert daemon.returncode == 0, daemon.stderr[-400:]
        daemon_away = hid >= float(daemon.stdout.strip())
        _clone_environment(monkeypatch, keys, parent)
        clone_away = tts_daemon.startup_model_plan(False, "stub", tmp_path, hid_reader=lambda: hid)[0] is False
        decisions[name] = (daemon_away, clone_away)
    assert decisions == {"override": (True, True), "override-above-default": (False, False),
                         "settings-path": (True, True), "state-dir": (True, True), "default-home": (False, False)}
    assert keys == _RESIDENCY_KEYS


_RESIDENCY_KEYS = ["VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS", "VOICELAYER_MODEL_UNLOAD_WHEN_IDLE",
                   "VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "VOICELAYER_MODEL_SETTINGS_PATH", "VOICELAYER_STATE_DIR"]


def _clone_environment(monkeypatch, keys, parent):
    """The clone sees only the allowlisted residency keys VoiceBar forwards from its own environment."""
    for key in _RESIDENCY_KEYS:
        monkeypatch.delenv(key, raising=False)
    for key in keys:
        if key in parent:
            monkeypatch.setenv(key, parent[key])


def test_clone_launch_and_mcp_daemon_agree_on_the_request_idle_opt_in(monkeypatch, tmp_path):
    """CodeRabbit on #1070: the clone's request-idle timer reads VOICELAYER_MODEL_UNLOAD_WHEN_IDLE and
    VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS, the same residency settings the MCP daemon reports in Settings.
    With them dropped from the clone's environment, an env opt-in showed as on while the clone never
    unloaded, and an env opt-out lost to a saved opt-in. Same comparison as above, for the idle policy."""
    import shutil
    import subprocess
    import tts_daemon

    bun = shutil.which("bun") or next((p for p in ("/opt/homebrew/bin/bun", str(Path.home() / ".bun/bin/bun"))
                                       if Path(p).exists()), None)
    if bun is None:
        pytest.skip("bun is unavailable, so the TypeScript side cannot run")
    repo = Path(__file__).resolve().parents[1]
    home = tmp_path / "home"
    (home / ".local/state/voicelayer").mkdir(parents=True)
    (home / ".local/state/voicelayer/model-residency.json").write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":90}')
    cases = [
        ("env-opt-in", {"VOICELAYER_MODEL_UNLOAD_WHEN_IDLE": "1"}),
        ("env-opt-out-beats-saved", {"VOICELAYER_MODEL_UNLOAD_WHEN_IDLE": "0"}),
        ("env-seconds", {"VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS": "45"}),
        ("saved-only", {}),
    ]
    keys = _swift_clone_residency_keys()
    monkeypatch.setenv("HOME", str(home))
    policies = {}
    for name, residency in cases:
        parent = {"HOME": str(home), "PATH": "/usr/bin:/bin", "OPENAI_API_KEY": "fixture", **residency}
        daemon = subprocess.run([bun, "-e", 'import { modelIdlePolicy, modelIdleSeconds } from "./src/model-residency.ts";'
                                 "console.log(JSON.stringify([modelIdlePolicy().unload_when_idle, modelIdleSeconds()]))"],
                                cwd=repo, env=parent, capture_output=True, text=True, timeout=60)
        assert daemon.returncode == 0, daemon.stderr[-400:]
        enabled, seconds = json.loads(daemon.stdout)
        _clone_environment(monkeypatch, keys, parent)
        policies[name] = ((enabled, float(seconds)),
                          (tts_daemon.model_idle_unload_enabled(), float(tts_daemon.model_idle_seconds())))
    assert policies == {"env-opt-in": ((True, 90.0), (True, 90.0)),
                        "env-opt-out-beats-saved": ((False, 90.0), (False, 90.0)),
                        "env-seconds": ((True, 45.0), (True, 45.0)),
                        "saved-only": ((True, 90.0), (True, 90.0))}


def test_out_of_range_saved_idle_value_falls_back_and_never_raises(monkeypatch, tmp_path):
    """2.4.19 review finding 1: an opted-in idle_unload_seconds of 10**400 (valid JSON, unbounded int)
    made float() raise OverflowError when the idle timer was armed, after the eager preload, which ended
    startup and with it the 8880 listener. Mirror the away value: bounds first, then convert."""
    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    for saved in ["1" + "0" * 400, "-" + "1" + "0" * 400, "1e400", "-1e400", "NaN", "true", "0", '"31"']:
        settings.write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":%s}' % saved)
        assert model_idle_seconds() == 600, saved
    settings.write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":31}')
    assert model_idle_seconds() == 31


def test_out_of_range_saved_idle_value_keeps_the_preloaded_engine_serving(monkeypatch, tmp_path):
    """Finding 1 through the app: the eager preload arms the idle timer on leaving resident_model."""
    loads = []
    install_fake_mlx_audio(monkeypatch, FakeModel())
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: loads.append(p) or FakeModel())
    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    settings.write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":1%s}' % ("0" * 400))
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices), preload_model=True)
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
    assert len(loads) == 1


def test_switching_idle_unload_off_keeps_an_armed_clone_timer_from_dropping_the_model(monkeypatch, tmp_path):
    """2.4.19 review finding 2: the clone checked the opt-in only when arming its timer. Turning
    Unload when idle off before it fired still dropped the model, and the next read paid a cold load.
    The model worker rechecks the current policy before dropping, as the TypeScript timers do."""
    loads = []
    install_fake_mlx_audio(monkeypatch, FakeModel())
    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", lambda p: loads.append(p) or FakeModel())
    monkeypatch.delenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", raising=False)
    monkeypatch.delenv("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE", raising=False)
    settings = tmp_path / "model-residency.json"
    monkeypatch.setenv("VOICELAYER_MODEL_SETTINGS_PATH", str(settings))
    settings.write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":0.1}')
    voices = tmp_path / "voices"
    voices.mkdir()
    sample = voices / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret = tmp_path / "secret"
    app = create_app("stub", auth_token_file=str(secret), voices_root=str(voices))
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        settings.write_text('{"version":1,"unload_when_idle":false,"idle_unload_seconds":0.1}')  # the switch, turned off
        time.sleep(0.4)
        assert client.get("/health", headers=headers).json()["model_loaded"] is True
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        # Turned on again: the next request arms the timer and the model leaves after the window.
        settings.write_text('{"version":1,"unload_when_idle":true,"idle_unload_seconds":0.1}')
        assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        deadline = time.monotonic() + 2
        while client.get("/health", headers=headers).json()["model_loaded"]:
            assert time.monotonic() < deadline
            time.sleep(0.02)
    assert len(loads) == 1


def test_presence_load_is_maintenance_not_client_voice_activity(monkeypatch, tmp_path):
    """2.4.19 review r1 (F4, clone side): /load is the presence daemon's own warm-up. It still blocks
    /unload (busy) like before, but /health must not report it as client work: a /load that outlives
    its 90 s client timeout read as someone listening on every health sample, so the daemon never saw
    him leave. A client synthesis queued behind that load still reads as activity."""
    load_started, release_load = threading.Event(), threading.Event()
    loads = []
    app, headers, sample, _ = _presence_app(monkeypatch, tmp_path)

    def slow_load(path):
        loads.append(path)
        load_started.set()
        assert release_load.wait(5)
        return FakeModel()

    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", slow_load)
    with TestClient(app) as client, ThreadPoolExecutor(2) as pool:
        warming = pool.submit(lambda: client.post("/load", headers=headers))
        assert load_started.wait(2)
        health = client.get("/health", headers=headers).json()
        assert health["active_work"] == 0, health  # the daemon's maintenance, not a listener
        assert health["idle_s"] is None, health
        assert health["maintenance_work"] == 1, health
        assert client.post("/unload", headers=headers, json={"min_idle_s": 0}).json()["status"] == "busy"
        reading = pool.submit(lambda: client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))))
        deadline = time.monotonic() + 2
        while client.get("/health", headers=headers).json()["active_work"] == 0:  # a real client, queued behind the load
            assert time.monotonic() < deadline
            time.sleep(0.01)
        release_load.set()
        assert warming.result().json()["status"] == "loaded"
        assert reading.result().status_code == 200
        health = client.get("/health", headers=headers).json()
        assert health["active_work"] == 0 and health["maintenance_work"] == 0 and health["idle_s"] is not None
    assert len(loads) == 1


def test_clone_on_demand_startup_and_idle(monkeypatch, tmp_path):
    import tts_daemon
    timers = []
    now_ms = 0

    class ManualTimer(threading.Timer):
        def start(self):
            self.due_ms = now_ms + self.interval * 1000
            timers.append(self)

    def advance(ms):
        nonlocal now_ms
        now_ms += ms
        for timer in timers:
            if not timer.finished.is_set() and timer.due_ms <= now_ms:
                timer.function(*timer.args, **timer.kwargs)
                timer.finished.set()

    # Only intercept the daemon's timers. Keep the real single-worker queue
    # so a barrier after each callback observes completed cleanup.
    worker = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(tts_daemon, "ThreadPoolExecutor", lambda **kwargs: worker)
    monkeypatch.setattr(tts_daemon, "threading", SimpleNamespace(**{**vars(threading), "Timer": ManualTimer}))
    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path)
    settings = tmp_path / "model-residency.json"
    monkeypatch.setattr(tts_daemon, "configured_clone_reference", lambda *_: pytest.fail("read reference"))
    assert tts_daemon.startup_model_plan(False, "stub", hid_reader=lambda: 0) == (False, None)
    assert model_idle_seconds() == 600
    settings.write_text('{"idle_unload_seconds":0.2}')
    with TestClient(app) as client:
        def synth():
            assert client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample))).status_code == 200
        def loaded():
            worker.submit(lambda: None).result(timeout=3)
            return client.get("/health", headers=headers).json()["model_loaded"]

        for index in range(5):
            if index:
                advance(60)
            synth()
            assert len(timers) == index + 1
            assert timers[-1].interval == 0.2 and not timers[-1].finished.is_set()
            if index:
                stale = timers[-2]
                assert stale.finished.is_set()
                # A callback already dispatched when cancelled must be harmless.
                stale.function(*stale.args, **stale.kwargs)
                assert loaded()
        assert len(loads) == 1
        advance(199)
        assert loaded()
        advance(1)
        assert not loaded()
        synth()
        assert len(loads) == 2


def test_synthesis_admitted_during_idle_cleanup_reloads(monkeypatch, tmp_path):
    import tts_daemon
    app, headers, sample, loads = _presence_app(monkeypatch, tmp_path)
    (tmp_path / "model-residency.json").write_text('{"idle_unload_seconds":0.05}')
    dropping, resume = threading.Event(), threading.Event()

    def cleanup():
        dropping.set()
        assert resume.wait(5)

    monkeypatch.setattr(tts_daemon, "gc", SimpleNamespace(collect=cleanup))
    with TestClient(app) as client, ThreadPoolExecutor(1) as pool:
        def synth():
            return client.post("/synthesize", headers=headers, json=synthesize_payload(str(sample)))
        assert synth().status_code == 200
        assert dropping.wait(3)
        try:
            request = pool.submit(synth)
            deadline = time.monotonic() + 3
            while not client.get("/health", headers=headers).json()["active_work"]:
                assert time.monotonic() < deadline
                time.sleep(0.01)
            assert not request.done()
        finally:
            resume.set()
        assert request.result().status_code == 200
        assert len(loads) == 2
