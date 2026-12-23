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
            # 115 + 0.75 x 11 spoken characters = 124 tokens, plus the step that stops a runaway.
            "max_tokens": 125,
        }
    ]
    assert Path(str(calls[0]["output_path"])).name.startswith("voicelayer-tts-")


def test_synthesize_discards_runaway_and_retries_with_fresh_samples(monkeypatch, tmp_path, caplog, capsys):
    text = "A short sentence."
    attempts = []

    class RunawayModel:
        def generate(self, *, max_tokens=1200, ref_text=None, **kwargs):
            attempts.append(max_tokens)
            model_reference_texts.append(ref_text)
            yield SimpleNamespace(token_count=max_tokens, samples=max_tokens * 1920,
                                  sample_rate=24000)

    reference_texts = []
    model_reference_texts = []

    def generate_audio(model, output_path, text, max_tokens=1200, **kwargs):
        print(text)
        reference_texts.append(kwargs.get("ref_text"))
        try:
            list(model.generate(max_tokens=max_tokens, ref_text=kwargs.get("ref_text")))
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
    assert len(attempts) == tts_daemon.CLONE_ATTEMPTS and len(set(attempts)) == 1 and attempts[0] < 1200
    assert caplog.text.count(hashlib.sha256(text.encode()).hexdigest()[:12]) == tts_daemon.CLONE_ATTEMPTS
    assert caplog.text.count("reason=codec token cap") == tts_daemon.CLONE_ATTEMPTS
    icl = tts_daemon.CLONE_ICL_ATTEMPTS
    # mlx-audio's file API always gets the transcript, so it never tries to transcribe the
    # reference; later attempts drop it where the model picks its conditioning.
    assert reference_texts == [payload["reference_text"]] * tts_daemon.CLONE_ATTEMPTS
    assert model_reference_texts[:icl] == [payload["reference_text"]] * icl
    assert model_reference_texts[icl:] == [None] * (tts_daemon.CLONE_ATTEMPTS - icl)
    assert caplog.text.count("conditioning=speaker") == tts_daemon.CLONE_ATTEMPTS - icl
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
                        yield SimpleNamespace(token_count=10, samples=76800, sample_rate=24000)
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
    assert f"attempt=1/{tts_daemon.CLONE_ATTEMPTS} conditioning=icl reason={reason}" in caplog.text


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


# The two pieces from the 2.4.16 report (synthetic harness text, recovered by sha256 prefix
# 2d15f72e6473 and 277af9336fc2), plus a three-word continuation, the worst case measured.
REPORTED_PIECES = [
    "by the porch. At first divers typically gather the remaining notes",
    "and review the next steps before lunch for examiners. Later on examiners typically bring the draft along",
    "by the workshop.",
]
QWEN_EOS = 2150


class IclLoopModel:
    """Mirror mlx-audio 0.4.4 _generate_icl: sample until EOS or max_tokens, then decode once."""

    def __init__(self, takes, speaker_take=None):
        self.takes = list(takes)  # tokens before EOS per ICL attempt; None never stops
        self.speaker_take = speaker_take  # tokens before EOS without a reference transcript
        self.reference_texts = []
        self.steps = []
        self.decoded = []

    def _sample_token(self, logits, *, eos_token_id=None, **kwargs):
        return logits

    def generate(self, *, max_tokens=1200, ref_text=None, **kwargs):
        self.reference_texts.append(ref_text)
        stop_after = self.takes.pop(0) if ref_text is not None or not self.speaker_take else self.speaker_take
        steps = 0
        for step in range(max_tokens):
            token = QWEN_EOS if step == stop_after else 7
            # The talker's first-codebook sample passes the EOS id; the code predictor's do not.
            if self._sample_token(token, eos_token_id=QWEN_EOS) == QWEN_EOS:
                break
            for _ in range(15):
                self._sample_token(0)
            steps += 1
        self.steps.append(steps)
        self.decoded.append(steps)
        yield SimpleNamespace(token_count=steps, samples=steps * 1920, sample_rate=24000)


def icl_generate_audio(model, output_path, max_tokens=1200, ref_text=None, **kwargs):
    assert ref_text is not None, "mlx-audio transcribes a reference passed without its text"
    list(model.generate(max_tokens=max_tokens, ref_text=ref_text))
    (Path(output_path) / "synthesis.mp3").write_bytes(b"complete")


@pytest.mark.parametrize("text", REPORTED_PIECES)
def test_reported_piece_survives_two_runaway_takes(text, caplog):
    """2.4.16 rejected a normal piece once two samples in a row failed to stop."""
    model = IclLoopModel([None, None, 4 * len(text.split())])

    result = synthesize_mp3_bytes(icl_generate_audio, text=text, model=model,
                                  ref_audio=Path("fixture.wav"), ref_text="fixture",
                                  cancelled=Event())

    assert result == b"complete"
    assert caplog.text.count("reason=codec token cap") == 2


def test_piece_that_runs_away_in_every_icl_take_is_delivered_with_speaker_conditioning(caplog):
    """Some pieces run away in most reference-prompted takes; fresh samples alone kept failing.

    With the live 90 s reference this read piece ran away in 8 of 12 ICL takes on the M4 and
    in none of 8 takes conditioned on the speaker embedding alone (docs.local/2.4.17/hotfix).
    """
    caplog.set_level("INFO", logger="tts-daemon")
    text = "on their list and explain any changes to the group with planners."
    # A literal count, so 2.4.16 (which has no retry constants) fails on synthesis itself.
    model = IclLoopModel([None] * 5, speaker_take=4 * len(text.split()))

    result = synthesize_mp3_bytes(icl_generate_audio, text=text, model=model,
                                  ref_audio=Path("fixture.wav"), ref_text="fixture",
                                  cancelled=Event())

    assert result == b"complete"
    assert model.reference_texts == ["fixture"] * tts_daemon.CLONE_ICL_ATTEMPTS + [None]
    assert model.decoded == [4 * len(text.split())]
    assert "used speaker conditioning" in caplog.text


def test_speaker_conditioning_keeps_every_line_of_a_multiline_piece():
    """Speaker conditioning must not split at newlines and silently drop a line.

    mlx-audio 0.4.4's speaker path splits on split_pattern="\\n" by default and skips a
    segment that samples EOS at once (`if not generated_codes: continue`), so a piece
    sliced from a multi-line read could come back 200 with words missing.
    """
    text = "Hello there.\nGoodbye."

    class SegmentingModel(IclLoopModel):
        def generate(self, *, text, max_tokens=1200, ref_text=None, split_pattern="\n"):
            if ref_text is not None:  # ICL: one segment, and it always runs away here
                self.takes = [None]
                yield from IclLoopModel.generate(self, max_tokens=max_tokens, ref_text=ref_text)
                return
            segments = [s.strip() for s in text.split(split_pattern) if s.strip()] if split_pattern else [text]
            for segment in segments:
                # The second line samples EOS at once when it is a segment of its own.
                self.takes = [0 if segment == "Goodbye." else 4 * len(segment.split())]
                for result in IclLoopModel.generate(self, max_tokens=max_tokens, ref_text="spoken"):
                    if result.token_count:
                        yield SimpleNamespace(**vars(result), words=segment)

    def generate_audio(model, output_path, text, max_tokens=1200, ref_text=None, **kwargs):
        spoken = [result.words for result in model.generate(text=text, max_tokens=max_tokens,
                                                            ref_text=ref_text)
                  if hasattr(result, "words")]
        (Path(output_path) / "synthesis.mp3").write_bytes(" ".join(spoken).encode())

    result = synthesize_mp3_bytes(generate_audio, text=text, model=SegmentingModel([]),
                                  ref_audio=Path("fixture.wav"), ref_text="fixture",
                                  cancelled=Event())

    assert b"Goodbye." in result


@pytest.mark.parametrize("text", REPORTED_PIECES)
def test_runaway_is_discarded_at_its_budget_before_decoding(text):
    """A runaway stops at the token budget; only the finished take reaches the decoder."""
    model = IclLoopModel([None, 4 * len(text.split())])

    synthesize_mp3_bytes(icl_generate_audio, text=text, model=model,
                         ref_audio=Path("fixture.wav"), ref_text="fixture", cancelled=Event())

    assert model.decoded == [4 * len(text.split())]
    assert len(model.steps) == 1  # the runaway never yielded a segment


# Worst codec tokens to EOS of a normal take (the requested words, no babble) per piece,
# n=12-32 takes each with the live 90 s reference on the M1 (docs.local/2.4.17/hotfix).
# Short pieces can carry three seconds of quiet around the words. The budget keeps 1.5x.
MEASURED_WORST_NEED = [
    ("by the platform.", 83),
    ("Florists normally review the schedule.", 92),
    ("by the porch. At first divers typically gather the remaining notes", 64),
    ("and review the next steps before lunch for examiners. Later on examiners typically "
     "bring the draft along", 84),
    ("At first hosts normally keep a copy of the outline and review the next steps before "
     "lunch for hosts and all their guests.", 89),
    ("At first hosts normally keep a copy of the outline and review the next steps before "
     "lunch for hosts. The next day hosts normally bring the draft along and explain how the "
     "recent changes affect the schedule for hosts. Later on hosts normally check the order "
     "of the tasks and write a short update for everyone in the group.", 224),
]


@pytest.mark.parametrize(("text", "worst"), MEASURED_WORST_NEED)
def test_budget_keeps_headroom_over_measured_need(text, worst):
    assert tts_daemon.clone_codec_token_budget(text) >= 1.5 * worst


def test_spoken_digits_and_symbols_widen_the_budget():
    assert (tts_daemon.clone_codec_token_budget("It cost 1,234,567 dollars.")
            > tts_daemon.clone_codec_token_budget("It cost a lot of dollars."))
    assert tts_daemon.clone_codec_token_budget("x" * 5000) == 1200


def test_retries_share_the_two_attempt_time_allowance(monkeypatch, caplog):
    """More retries never let a slow host fail later than 2.4.16's two attempts did."""
    now = 0.0
    monkeypatch.setattr(tts_daemon, "monotonic", lambda: now)

    class SlowModel:
        def _sample_token(self, logits, **kwargs):
            nonlocal now
            now += 5.0
            return logits

        def generate(self, *, max_tokens=1200, **kwargs):
            for _ in range(max_tokens):
                self._sample_token(7, eos_token_id=QWEN_EOS)
            yield SimpleNamespace(token_count=max_tokens, samples=0, sample_rate=24000)

    with pytest.raises(RuntimeError, match="exceeded its limits on both attempts"):
        synthesize_mp3_bytes(icl_generate_audio, text="Hello.", model=SlowModel(),
                             ref_audio=Path("fixture.wav"), ref_text="fixture", cancelled=Event())

    # 2.4.16 gave each of its two attempts 12 s, overshooting each by up to one 5 s step.
    assert now <= 2 * (12 + 5.0)
    assert caplog.text.count("reason=wall-clock deadline") == 2


@pytest.mark.parametrize("text", ["1234567890" * 10, "%$#@&" * 8])
def test_digit_heavy_text_keeps_the_two_attempt_time_allowance(monkeypatch, caplog, text):
    """Digits widen the token budget but not the time 2.4.16 allowed for two attempts."""
    now = 0.0
    monkeypatch.setattr(tts_daemon, "monotonic", lambda: now)

    class NeverEnds:
        def _sample_token(self, logits, **kwargs):
            nonlocal now
            now += 0.1
            return logits

        def generate(self, *, max_tokens=1200, **kwargs):
            for _ in range(max_tokens):
                self._sample_token(7, eos_token_id=QWEN_EOS)
            yield SimpleNamespace(token_count=max_tokens, samples=0, sample_rate=24000)

    with pytest.raises(RuntimeError, match="exceeded its limits on both attempts"):
        synthesize_mp3_bytes(icl_generate_audio, text=text, model=NeverEnds(),
                             ref_audio=Path("fixture.wav"), ref_text="fixture", cancelled=Event())

    # 2.4.16: two attempts of max(12, 8 + audio/3) s, audio = 4 + max(words, chars/4),
    # each overshooting by at most one 0.1 s step.
    audio = 4 + max(len(text.split()), len(text.strip()) / 4)
    assert now <= 2 * (max(12, 8 + audio / 3) + 0.1)


def test_failed_request_does_not_book_generation_as_encode_time(monkeypatch, tmp_path, caplog):
    """The synthesis_stages row of a failed request counts discarded generation as token time."""
    import tts_clone_runtime

    # Scope the clock to stage measurements. The request loop keeps its real clock.
    now = 0.0
    monkeypatch.setattr(tts_clone_runtime, "time", SimpleNamespace(perf_counter=lambda: now))

    class SlowRunaway:
        def generate(self, *, max_tokens=1200, **kwargs):
            nonlocal now
            now += 0.100
            yield SimpleNamespace(token_count=max_tokens, samples=0, sample_rate=24000)

    def generate_audio(**kwargs):
        nonlocal now
        now += 0.030  # File API overhead outside model iteration on each attempt.
        icl_generate_audio(**kwargs)

    install_fake_mlx_audio(monkeypatch, SlowRunaway(), generate_audio)
    voices_root = tmp_path / "voices"
    voices_root.mkdir()
    sample = voices_root / "clip.wav"
    sample.write_bytes(b"RIFF")
    secret_file = tmp_path / "daemon.secret"
    app = create_app(auth_token_file=str(secret_file), voices_root=str(voices_root))
    with caplog.at_level("INFO", logger="tts-daemon"), TestClient(app) as client:
        response = client.post("/synthesize", json=synthesize_payload(str(sample)),
                               headers=synthesize_headers(secret_file.read_text().strip()))

    assert response.status_code == 500
    stages = next(line for line in caplog.text.splitlines() if "synthesis_stages" in line)
    encode_ms = float(stages.split("encode_ms=")[1].split()[0])
    token_ms = float(stages.split("token_ms=")[1].split()[0])
    assert token_ms == 5 * 100, stages
    assert encode_ms == 5 * 30, stages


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
