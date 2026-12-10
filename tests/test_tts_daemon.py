import base64
import hashlib
import sys
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from test_tts_daemon_security import (  # noqa: E402
    FakeModel,
    install_fake_mlx_audio,
    synthesize_headers,
    synthesize_payload,
)
import tts_daemon  # noqa: E402
from tts_daemon import create_app, synthesize_mp3_bytes  # noqa: E402


def test_synthesize_uses_mlx_audio_generate_audio_file_api(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    fake_model = FakeModel()
    calls: list[dict[str, object]] = []

    def fake_generate_audio(**kwargs):
        calls.append(kwargs)
        output_dir = Path(str(kwargs["output_path"]))
        file_prefix = str(kwargs["file_prefix"])
        audio_format = str(kwargs["audio_format"])
        (output_dir / f"{file_prefix}.{audio_format}").write_bytes(b"fake-mp3")

    install_fake_mlx_audio(
        monkeypatch,
        fake_model,
        generate_audio=fake_generate_audio,
    )

    secret_file = tmp_path / "daemon.secret"
    secret_file.write_text("test-secret\n", encoding="utf-8")
    secret_file.chmod(0o600)

    voices_root = tmp_path / "voices"
    sample = voices_root / "speaker" / "samples" / "clip.wav"
    sample.parent.mkdir(parents=True)
    sample.write_bytes(b"RIFF" + b"\x00" * 128)

    app = create_app(
        model_path="fake-model",
        auth_token_file=str(secret_file),
        voices_root=str(voices_root),
    )

    with TestClient(app) as client:
        response = client.post(
            "/synthesize",
            headers=synthesize_headers("test-secret"),
            json=synthesize_payload(str(sample)),
        )

    assert response.status_code == 200
    assert base64.b64decode(response.json()["audio_b64"]) == b"fake-mp3"
    assert calls == [
        {
            "text": "hello world",
            "model": fake_model,
            "ref_audio": str(sample.resolve()),
            "ref_text": "hello world",
            "output_path": calls[0]["output_path"],
            "file_prefix": "synthesis",
            "audio_format": "mp3",
            "join_audio": True,
            "verbose": False,
            "max_tokens": 85,
        }
    ]
    assert Path(str(calls[0]["output_path"])).name.startswith("voicelayer-tts-")


def test_synthesize_discards_runaway_and_retries_once(monkeypatch, tmp_path, caplog, capsys):
    text = "A short sentence."
    attempts = []

    class RunawayModel:
        def generate(self, *, max_tokens=1200):
            attempts.append(max_tokens)
            yield SimpleNamespace(token_count=max_tokens, samples=max_tokens * 1920,
                                  sample_rate=24000)

    def generate_audio(model, output_path, text, max_tokens=1200, **kwargs):
        print(text)
        try:
            list(model.generate(max_tokens=max_tokens))
        except Exception:
            # mlx-audio catches ordinary exceptions inside its file API.
            return
        (Path(output_path) / "synthesis.mp3").write_bytes(b"uncut audio")

    voices_root = tmp_path / "voices"
    voices_root.mkdir()
    sample = voices_root / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret_file = tmp_path / "daemon.secret"
    install_fake_mlx_audio(monkeypatch, RunawayModel(), generate_audio)
    app = create_app(auth_token_file=str(secret_file), voices_root=str(voices_root))
    payload = {**synthesize_payload(str(sample)), "text": text}
    with TestClient(app) as client:
        response = client.post("/synthesize", json=payload,
                               headers=synthesize_headers(secret_file.read_text().strip()))

    assert response.status_code == 500, (
        f"Expected the runaway to be discarded, got HTTP {response.status_code} "
        f"after generating {[tokens / 12.5 for tokens in attempts]}s of audio"
    )
    assert "exceeded its limits on both attempts" in response.json()["detail"]
    assert len(attempts) == 2 and attempts[0] == attempts[1] < 1200
    assert caplog.text.count(hashlib.sha256(text.encode()).hexdigest()[:12]) == 2
    assert caplog.text.count("reason=codec token cap") == 2
    assert text not in caplog.text + capsys.readouterr().out


@pytest.mark.parametrize("reason", ["audio duration cap", "wall-clock deadline"])
def test_limit_stops_generation_and_returns_only_retry_audio(monkeypatch, caplog, reason):
    now = 0.0
    attempts = []
    closed = []

    monkeypatch.setattr(tts_daemon, "monotonic", lambda: now)

    class Model:
        def _sample_token(self):
            nonlocal now
            now += 13.0

        def generate(self):
            try:
                if len(attempts) == 1:
                    if reason == "wall-clock deadline":
                        self._sample_token()
                        pytest.fail("generation continued beyond the deadline")
                    for _ in range(4):
                        yield SimpleNamespace(token_count=40, samples=76800, sample_rate=24000)
                    pytest.fail("generation continued beyond the cumulative duration cap")
                yield SimpleNamespace(token_count=10, samples=19200, sample_rate=24000)
            finally:
                closed.append(len(attempts))

    def generate_audio(model, output_path, **kwargs):
        attempts.append(Path(output_path))
        output_file = Path(output_path) / "synthesis.mp3"
        output_file.write_bytes(b"partial")
        list(model.generate())
        output_file.write_bytes(b"complete")

    result = synthesize_mp3_bytes(generate_audio, text="Hello.", model=Model(),
                                  ref_audio=Path("fixture.wav"), ref_text="fixture",
                                  cancelled=Event())

    assert result == b"complete"
    assert closed == [1, 2]
    assert len(set(attempts)) == 2
    assert all(not directory.exists() for directory in attempts)
    assert f"attempt=1/2 reason={reason}" in caplog.text


@pytest.mark.parametrize("slow_stage", ["decode", "encode"])
def test_complete_clip_survives_render_work_past_token_deadline(monkeypatch, slow_stage):
    now = 0.0
    attempts = []
    monkeypatch.setattr(tts_daemon, "monotonic", lambda: now)

    class Model:
        def _sample_token(self):
            pass

        def generate(self):
            nonlocal now
            self._sample_token()
            if slow_stage == "decode":
                now += 13.0
            yield SimpleNamespace(token_count=2, samples=3840, sample_rate=24000)

    def generate_audio(model, output_path, **kwargs):
        nonlocal now
        attempts.append(output_path)
        assert len(list(model.generate())) == 1
        if slow_stage == "encode":
            now += 13.0
        (Path(output_path) / "synthesis.mp3").write_bytes(b"complete")

    result = synthesize_mp3_bytes(generate_audio, text="Hello.", model=Model(),
                                  ref_audio=Path("fixture.wav"), ref_text="fixture",
                                  cancelled=Event())
    assert result == b"complete"
    assert len(attempts) == 1


def test_synthesize_rejects_profile_model_mismatch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    fake_model = FakeModel()
    calls: list[dict[str, object]] = []

    def fake_generate_audio(**kwargs):
        calls.append(kwargs)
        output_dir = Path(str(kwargs["output_path"]))
        file_prefix = str(kwargs["file_prefix"])
        audio_format = str(kwargs["audio_format"])
        (output_dir / f"{file_prefix}.{audio_format}").write_bytes(b"fake-mp3")

    install_fake_mlx_audio(
        monkeypatch,
        fake_model,
        generate_audio=fake_generate_audio,
    )

    secret_file = tmp_path / "daemon.secret"
    secret_file.write_text("test-secret\n", encoding="utf-8")
    secret_file.chmod(0o600)

    voices_root = tmp_path / "voices"
    sample = voices_root / "speaker" / "samples" / "clip.wav"
    sample.parent.mkdir(parents=True)
    sample.write_bytes(b"RIFF" + b"\x00" * 128)

    app = create_app(
        model_path=str(tmp_path / "models" / "qwen3-tts-4bit"),
        auth_token_file=str(secret_file),
        voices_root=str(voices_root),
    )

    payload = synthesize_payload(str(sample))
    payload["model"] = str(tmp_path / "models" / "other-qwen3")

    with TestClient(app) as client:
        response = client.post(
            "/synthesize",
            headers=synthesize_headers("test-secret"),
            json=payload,
        )

    assert response.status_code == 409
    assert "model mismatch" in response.text
    assert calls == []


@pytest.mark.parametrize("model_type", ["custom_voice", "voice_design", "base"])
def test_clone_checks_loaded_model_type_not_directory_name(
    monkeypatch, tmp_path, model_type
):
    fake_model = FakeModel()
    fake_model.config = SimpleNamespace(tts_model_type=model_type)
    calls = []

    def generate_audio(**kwargs):
        calls.append(kwargs)
        (Path(kwargs["output_path"]) / "synthesis.mp3").write_bytes(b"fake-mp3")

    install_fake_mlx_audio(monkeypatch, fake_model, generate_audio)
    # A base-looking name must not disguise CustomVoice, and vice versa.
    model_name = "qwen3-tts-4bit" if model_type == "base" else "qwen3-tts-base-4bit"
    model_path = str(tmp_path / "models" / model_name)
    sample = tmp_path / "voices" / "speaker" / "clip.wav"
    sample.parent.mkdir(parents=True)
    sample.write_bytes(b"RIFF" + b"\x00" * 128)
    secret_file = tmp_path / "daemon.secret"
    app = create_app(
        model_path=model_path,
        auth_token_file=str(secret_file),
        voices_root=str(tmp_path / "voices"),
    )
    payload = synthesize_payload(str(sample))
    payload["model"] = model_path
    with TestClient(app) as client:
        response = client.post(
            "/synthesize",
            json=payload,
            headers=synthesize_headers(secret_file.read_text().strip()),
        )
    if model_type == "base":
        assert response.status_code == 200
        assert len(calls) == 1
    else:
        assert response.status_code == 409
        assert response.json()["code"] == "clone_model_incompatible"
        assert model_type in response.json()["detail"]
        assert model_path in response.json()["detail"]
        assert "needs a Qwen3-TTS Base model (tts_model_type=base)" in response.json()["detail"]
        assert "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit" in response.json()["detail"]
        assert "--local-dir" in response.json()["detail"]
        assert calls == []


@pytest.mark.parametrize("preload_model", [False, True])
def test_model_load_failure_names_provisioned_base_repo(monkeypatch, tmp_path, caplog, preload_model):
    install_fake_mlx_audio(monkeypatch, FakeModel())
    attempts = []

    def fail_load(path):
        attempts.append(path)
        raise RuntimeError("fixture model missing")

    monkeypatch.setattr(sys.modules["mlx_audio.tts.utils"], "load", fail_load)
    secret = tmp_path / "daemon.secret"
    app = create_app(model_path="fixture-model",
                     auth_token_file=str(secret),
                     voices_root=str(tmp_path / "voices"), preload_model=preload_model)
    headers = synthesize_headers(secret.read_text().strip())
    with TestClient(app) as client:
        health = client.get("/health", headers=headers)
        assert health.status_code == 200
        assert health.json()["model_loaded"] is False
        response = client.post("/synthesize", headers=headers,
                               json=synthesize_payload(str(tmp_path / "voices/clip.wav")))
        assert response.status_code == 503
    assert attempts == ["fixture-model"] * (2 if preload_model else 1)
    assert "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit" in caplog.text
    assert "hf download" in caplog.text
    assert "Qwen/Qwen3-TTS" not in caplog.text
