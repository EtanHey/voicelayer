"""The incremental decoder against mlx-audio's own code. Needs mlx-audio 0.4.4, so CI skips it.

Uses a tiny decoder with random weights on the CPU: no model file is read and nothing is played.
"""

import inspect
import sys
from contextlib import nullcontext
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from types import SimpleNamespace

import pytest

try:
    installed = version("mlx-audio")
except PackageNotFoundError:
    installed = None
if installed != "0.4.4":
    pytest.skip(f"needs mlx-audio 0.4.4, found {installed}", allow_module_level=True)

import mlx.core as mx  # noqa: E402
from mlx.utils import tree_flatten, tree_unflatten  # noqa: E402
from mlx_audio.tts import generate  # noqa: E402
from mlx_audio.tts.models.qwen3_tts import speech_tokenizer  # noqa: E402
from mlx_audio.tts.models.qwen3_tts.config import Qwen3TTSTokenizerDecoderConfig  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import tts_clone_runtime as runtime  # noqa: E402
import tts_daemon  # noqa: E402

NEW, REFERENCE = 24, 30


@pytest.fixture(scope="module")
def decoder():
    device = mx.default_device()
    mx.set_default_device(mx.cpu)
    config = Qwen3TTSTokenizerDecoderConfig(
        latent_dim=32, codebook_dim=16, codebook_size=64, decoder_dim=32, hidden_size=32,
        intermediate_size=64, num_hidden_layers=2, num_attention_heads=2, num_key_value_heads=2,
        head_dim=16, num_quantizers=4)
    mx.random.seed(1)
    tiny = speech_tokenizer.Qwen3TTSSpeechTokenizerDecoder(config)
    tiny.update(tree_unflatten(
        [(name, mx.random.normal(value.shape) * 0.05) for name, value in tree_flatten(tiny.parameters())]))
    yield tiny
    mx.set_default_device(device)


def codes(count, seed):
    mx.random.seed(seed)
    return mx.random.randint(1, 64, (1, 4, count))


def stream(decoder, new, reference=None, *, fixed=True, step=4):
    decoder.reset_streaming_state()
    fix = (runtime.replace_method(speech_tokenizer.DecoderBlockUpsample, "step", runtime.add_bias_once)
           if fixed else nullcontext())
    starts = range(0, new.shape[-1], step)
    with fix, runtime.replace_method(decoder, "streaming_step", runtime.primed_streaming_step(
            mx, decoder, lambda: reference, runtime.SynthesisStages())):
        parts = [decoder.streaming_step(new[..., start:start + step]) for start in starts]
    assert [part.shape[-1] for part in parts] == [
        min(step, new.shape[-1] - start) * decoder.total_upsample for start in starts]
    return mx.concatenate(parts, axis=-1)


def gap(a, b):
    return float(mx.max(mx.abs(a - b)))


@pytest.mark.parametrize("step", (1, 3, 4))
def test_streamed_sound_equals_the_whole_decode(decoder, step):
    new = codes(NEW, 2)
    assert gap(stream(decoder, new, step=step), decoder(new)) < 1e-6


def test_the_library_alone_clicks_at_every_join(decoder):
    # Fails when the library fixes DecoderBlockUpsample.step: then remove add_bias_once.
    new = codes(NEW, 2)
    assert gap(stream(decoder, new, fixed=False), decoder(new)) > 1e-3


def test_the_opening_hears_the_reference_but_never_plays_it(decoder):
    new, reference = codes(NEW, 2), codes(REFERENCE, 3)
    lead = reference[..., -runtime.STREAM_CONTEXT_TOKENS:]
    hop = decoder.total_upsample
    whole = decoder(mx.concatenate([lead, new], axis=-1))[..., lead.shape[-1] * hop:]
    assert gap(stream(decoder, new, reference), whole) < 1e-6
    assert gap(stream(decoder, new), whole) > 1e-3


@pytest.mark.parametrize("loaded", (mx.compile, lambda module: module), ids=("as_loaded", "plain"))
def test_a_take_that_is_cut_leaves_nothing_behind(decoder, loaded, monkeypatch, tmp_path):
    """as_loaded: the library compiles the decoder it loads, and a compiled function takes no attributes."""
    import mlx_audio.utils

    class Talker:
        def __call__(self):
            return []

    clip = tmp_path / "clip.wav"
    clip.write_bytes(b"stand-in")
    monkeypatch.setattr(mlx_audio.utils, "load_audio", lambda *args, **kwargs: mx.zeros(24_000))
    tokenizer = SimpleNamespace(decoder=loaded(decoder), decode=lambda codes: codes)
    model = SimpleNamespace(speech_tokenizer=tokenizer, talker=Talker(), sample_rate=24_000)
    clone = runtime.QwenCloneRuntime(model)
    library_step = speech_tokenizer.DecoderBlockUpsample.step
    decoder.reset_streaming_state()
    with pytest.raises(RuntimeError):
        with clone.condition(clip, "r", runtime.SynthesisStages(), stream=True):
            assert speech_tokenizer.DecoderBlockUpsample.step is not library_step
            assert "streaming_step" in vars(decoder)
            tokenizer.decoder.streaming_step(codes(4, 2))
            assert decoder._transformer_cache is not None
            raise RuntimeError("cut")
    assert decoder._transformer_cache is None
    assert speech_tokenizer.DecoderBlockUpsample.step is library_step
    assert "streaming_step" not in vars(decoder)


def test_the_model_gets_the_arguments_the_file_path_passes(monkeypatch, tmp_path):
    """generate_audio() plays what it streams, so the daemon calls the model itself."""

    class Recorder:
        sample_rate = 24_000

        def generate(self, **kwargs):
            self.kwargs = kwargs
            yield SimpleNamespace(audio=mx.zeros(1920), samples=1920, sample_rate=24_000, token_count=1)

    model = Recorder()
    monkeypatch.setattr(generate, "write_joined_audio", lambda *args, **kwargs: None)
    generate.generate_audio(
        text="hello", model=model, ref_audio=mx.zeros(24_000), ref_text="r", output_path=str(tmp_path),
        file_prefix="x", audio_format="mp3", join_audio=True, verbose=False, max_tokens=7)
    source = inspect.getsource(tts_daemon.create_app)
    call = source[source.index("yield from model.generate("):]
    call = call[:call.index("\n                    )")]
    ours = ("text", "ref_audio", "ref_text", "stream", "streaming_interval", "max_tokens")
    for name, value in model.kwargs.items():
        assert f"{name}=" in call, name
        if name not in ours:
            assert f"{name}={value!r}".replace("'", '"') in call, (name, value)


# --- The library's whole model, tiny and random, behind the engine's own socket


class Words:
    """Encodes as the real tokenizer is used here: 3 role tokens, the words, 2 end tokens."""

    def encode(self, chat):
        ids = []
        for part in chat.split("<|im_start|>assistant\n")[1:]:
            words, _, end = part.partition("<|im_end|>\n")
            ids += [1, 2, 3, *(4 + len(word) for word in words.split()), *([4, 5] if "<|im_end|>" in part else [])]
        return ids


@pytest.fixture
def small_voice(decoder):
    """A model as mlx-audio leaves it after loading: compiled decoder, voice cloning from a clip."""
    from mlx_audio.tts.models.qwen3_tts import config as c, qwen3_tts

    part = dict(hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2,
                num_key_value_heads=2, head_dim=16, num_code_groups=4)
    mx.random.seed(3)
    model = qwen3_tts.Model(c.ModelConfig(
        talker_config=c.Qwen3TTSTalkerConfig(
            code_predictor_config=c.Qwen3TTSTalkerCodePredictorConfig(vocab_size=64, **part),
            text_hidden_size=32, text_vocab_size=64,
            rope_scaling={"interleaved": True, "mrope_section": [4, 2, 2], "rope_type": "default"}, **part),
        speaker_encoder_config=c.Qwen3TTSSpeakerEncoderConfig(
            enc_dim=32, enc_channels=[16, 16, 16, 16, 48], enc_attention_channels=8, enc_se_channels=8),
        tts_pad_token_id=60, tts_bos_token_id=61, tts_eos_token_id=62))
    tokenizer = speech_tokenizer.Qwen3TTSSpeechTokenizer(c.Qwen3TTSTokenizerConfig(decoder_config=decoder.config))
    reference = codes(20, 5)
    tokenizer.encoder_model = SimpleNamespace(encode=lambda audio: reference)
    tokenizer.decoder = mx.compile(decoder)
    model.load_speech_tokenizer(tokenizer)
    model.tokenizer = Words()
    sample, eos = model._sample_token, model.config.talker_config.codec_eos_token_id
    model.tokens_left = None

    def sampled(*args, **kwargs):  # random weights never say they are done
        token = sample(*args, **kwargs)
        if kwargs.get("eos_token_id") is None:
            return token
        model.tokens_left -= 1
        # The codebook here has 64 entries, the talker's vocabulary 2048.
        return mx.array([[eos]]) if model.tokens_left < 0 else token % 63 + 1

    model._sample_token = sampled
    # The wrappers stay, compiling stops: mlx 0.31.2 can crash when a thread that compiled exits
    # while the process lives on, which only a test does.
    mx.disable_compile()
    yield model
    mx.enable_compile()


@pytest.mark.parametrize(("tokens", "conditioning"), ((3, "icl"), (10, "icl"), (16, "icl"), (10, "speaker")))
def test_the_library_model_streams_what_it_speaks_whole(small_voice, tokens, conditioning, monkeypatch, tmp_path):
    import socket
    import threading
    import wave

    import numpy as np
    import uvicorn
    from mlx_audio.tts import utils
    from test_tts_stream import Engine, assert_contract, eventually, pcm

    monkeypatch.setenv("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS", "600")
    clip = tmp_path / "voices/speaker/clip.wav"
    clip.parent.mkdir(parents=True)
    with wave.open(str(clip), "wb") as out:
        out.setparams((1, 2, 24_000, 0, "NONE", ""))
        out.writeframes((np.sin(np.arange(24_000) / 20) * 9_000).astype("<i2").tobytes())
    monkeypatch.setattr(utils, "load", lambda _: small_voice)

    clone = runtime.QwenCloneRuntime.for_model(small_voice)
    assert clone is not None
    small_voice.tokens_left = tokens
    mx.random.seed(9)
    speaker = conditioning == "speaker"
    with (clone.condition(clip, "a reference", runtime.SynthesisStages()) as waveform,
          tts_daemon.speaker_conditioning(small_voice) if speaker else nullcontext()):
        whole = np.concatenate([np.array(part.audio) for part in small_voice.generate(
            text="hello there", voice="af_heart", lang_code="en", ref_audio=waveform,
            ref_text="a reference", temperature=0.7, max_tokens=200)])
    assert len(whole) == tokens * 1_920

    budget = tts_daemon.clone_attempt_limits

    def seeded(text):  # on the worker, before the first token
        small_voice.tokens_left = tokens
        mx.random.seed(9)
        return budget(text)

    monkeypatch.setattr(tts_daemon, "clone_attempt_limits", seeded)
    if speaker:
        monkeypatch.setattr(tts_daemon, "CLONE_ICL_ATTEMPTS", 0)
    listener = socket.create_server(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    app = tts_daemon.create_app("tiny", port=port, auth_token_file=str(tmp_path / "secret"),
                                voices_root=str(tmp_path / "voices"))
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    thread.start()
    assert eventually(lambda: server.started)
    try:
        engine = Engine(port, small_voice, clip, (tmp_path / "secret").read_text().strip())
        stream = engine.stream(text="hello there", reference_text="a reference")
        frames = stream.rest()
    finally:
        server.should_exit = True
        thread.join(5)
    assert frames[-1]["status"] == "ok", frames[-1]
    assert_contract(stream, tmp_path)
    heard = pcm(frames) / 32767
    assert len(heard) == len(whole)
    assert float(np.max(np.abs(whole))) > 0.01
    assert float(np.max(np.abs(heard - np.clip(whole, -1, 1)))) < 1e-3
