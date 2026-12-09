"""Reference conditioning and discard-only decode for Qwen Base synthesis."""

import hashlib
import logging
import time
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from functools import wraps
from importlib.metadata import PackageNotFoundError, version

logger = logging.getLogger("tts-daemon")
# These are the chunked_decode defaults in the supported mlx-audio release.
DECODE_CHUNK_TOKENS = 300
DECODE_CONTEXT_TOKENS = 25


@dataclass
class SynthesisStages:
    queue_ms: float = 0
    load_ms: float = 0
    reference_ms: float = 0
    wav_ms: float = 0
    speaker_ms: float = 0
    conditioning_ms: float = 0
    iteration_ms: float = 0
    prefill_ms: float = 0
    decode_ms: float = 0
    clear_cache_ms: float = 0
    encode_ms: float = 0
    prompt_cache_hit: bool = False
    skipped_reference_tokens: int = 0
    fixed_decode_windows: int = 0
    detailed: bool = False

    @contextmanager
    def measure(self, field):
        start = time.perf_counter()
        try:
            yield
        finally:
            ms = (time.perf_counter() - start) * 1000
            setattr(self, field, getattr(self, field) + ms)

    def timed_segments(self, generate):
        @wraps(generate)
        def run(*args, **kwargs):
            segments = generate(*args, **kwargs)
            try:
                while True:
                    with self.measure("iteration_ms"):
                        segment = next(segments, None)
                    if segment is None:
                        break
                    yield segment
            finally:
                segments.close()
        return run

    def log(self, text):
        token_ms = max(
            0, self.iteration_ms - self.conditioning_ms - self.prefill_ms
            - self.decode_ms - self.clear_cache_ms,
        )
        logger.info(
            "synthesis_stages hash=%s len=%d queue_ms=%.2f load_ms=%.2f "
            "reference_ms=%.2f wav_ms=%.2f speaker_ms=%.2f prefill_ms=%.2f "
            "token_ms=%.2f decode_ms=%.2f clear_cache_ms=%.2f encode_ms=%.2f "
            "detailed=%s prompt_cache_hit=%s skipped_reference_tokens=%d fixed_decode_windows=%d",
            hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:12], len(text),
            self.queue_ms, self.load_ms, self.reference_ms + self.conditioning_ms,
            self.wav_ms, self.speaker_ms, self.prefill_ms, token_ms,
            self.decode_ms, self.clear_cache_ms, self.encode_ms, self.detailed,
            self.prompt_cache_hit, self.skipped_reference_tokens, self.fixed_decode_windows,
        )


@contextmanager
def replace_method(owner, name, wrap):
    """Restore the prior instance override or inherited method on exit."""
    original = getattr(owner, name, None)
    if not callable(original):
        yield
        return
    was_instance_attribute = name in vars(owner)
    setattr(owner, name, wrap(original))
    try:
        yield
    finally:
        if was_instance_attribute:
            setattr(owner, name, original)
        else:
            delattr(owner, name)


def decode_without_discarded_reference(mx, tokenizer, codes, reference_tokens, original, stages):
    """Return the original length and decoded suffix expected by Qwen's ICL trim."""
    if reference_tokens < DECODE_CHUNK_TOKENS or codes.shape[0] != 1:
        return original(codes)

    total_tokens = codes.shape[1]
    decoder = tokenizer.decoder
    hop = tokenizer.decode_upsample_rate
    if decoder.total_upsample != hop or not 0 < reference_tokens < total_tokens:
        return original(codes)

    # Mirror SpeechTokenizer.decode and Model._generate_icl in mlx-audio 0.4.4.
    # A zero codec ID can shorten valid_len; use the actual cut, not ref length
    # alone, so no synthesized silence can survive the upstream trim.
    lengths = (codes[..., 0] > 0).sum(axis=1) * hop
    full_samples = total_tokens * hop
    valid_len = int(lengths[0])
    usable_samples = valid_len if 0 < valid_len < full_samples else full_samples
    cut = int(reference_tokens / total_tokens * usable_samples)
    skip = cut // (DECODE_CHUNK_TOKENS * hop) * DECODE_CHUNK_TOKENS
    if skip == 0:
        return original(codes)

    channels_first = mx.transpose(codes, (0, 2, 1))
    raw_decoder = decoder.chunked_decode.__self__
    chunks = []
    for start in range(skip, total_tokens, DECODE_CHUNK_TOKENS):
        end = min(start + DECODE_CHUNK_TOKENS, total_tokens)
        window = channels_first[..., start - DECODE_CONTEXT_TOKENS:end]
        # The bound chunked_decode method bypasses mx.compile. Use the resident
        # compiled entry on full windows, all of which reuse the same shape.
        # A variable tail uses the raw entry to avoid first-call JIT per length.
        if end - start == DECODE_CHUNK_TOKENS:
            audio = decoder(window)
            stages.fixed_decode_windows += 1
        else:
            audio = raw_decoder(window)
        if audio.shape[-1] != (end - start + DECODE_CONTEXT_TOKENS) * hop:
            return original(codes)
        chunks.append(audio.squeeze(1)[..., DECODE_CONTEXT_TOKENS * hop:])
    # Upstream still trims and computes timestamps on a full-length waveform.
    # The prefix is a placeholder for samples it unconditionally discards.
    prefix = mx.zeros((codes.shape[0], skip * hop), dtype=chunks[0].dtype)
    stages.skipped_reference_tokens += skip
    return mx.concatenate([prefix, *chunks], axis=-1), lengths


class QwenCloneRuntime:
    """One cached reference and the decoder attached to a single resident model."""

    @classmethod
    def for_model(cls, model):
        if type(model).__module__ != "mlx_audio.tts.models.qwen3_tts.qwen3_tts":
            return None
        try:
            # The ICL prefix trim and decoder windows are private implementation
            # details. A different release keeps its stock reference/decode path.
            if version("mlx-audio") == "0.4.4" and isinstance(model._icl_cache, dict):
                return cls(model)
        except (PackageNotFoundError, AttributeError):
            pass
        return None

    def __init__(self, model):
        self.model = model
        self.reference_key = None
        self.reference_audio = None
        self.speaker_embedding = None

    @contextmanager
    def condition(self, path, transcript, stages):
        import mlx.core as mx
        from mlx_audio.utils import load_audio

        def cached_embedding(method):
            @wraps(method)
            def run(audio, *args, **kwargs):
                if audio is not self.reference_audio:
                    return method(audio, *args, **kwargs)
                if self.speaker_embedding is None:
                    with stages.measure("speaker_ms"):
                        self.speaker_embedding = method(audio, *args, **kwargs)
                return self.speaker_embedding
            return run

        reference_tokens = 0

        def timed_preparation(method):
            @wraps(method)
            def run(*args, **kwargs):
                nonlocal reference_tokens
                with stages.measure("conditioning_ms"):
                    result = method(*args, **kwargs)
                    mx.eval(*result)
                    if len(result) == 4:
                        reference_tokens = result[3].shape[-1]
                    return result
            return run

        tokenizer = self.model.speech_tokenizer
        talker = self.model.talker
        first_talker_call = True

        def timed_prefill(method):
            @wraps(method)
            def run(owner, *args, **kwargs):
                nonlocal first_talker_call
                if owner is not talker or not first_talker_call:
                    return method(owner, *args, **kwargs)
                first_talker_call = False
                with stages.measure("prefill_ms"):
                    result = method(owner, *args, **kwargs)
                    mx.eval(*result)
                    return result
            return run

        def timed_clear_cache(method):
            @wraps(method)
            def run():
                with stages.measure("clear_cache_ms"):
                    return method()
            return run

        def timed_decode(method):
            @wraps(method)
            def run(codes):
                with stages.measure("decode_ms"):
                    result = decode_without_discarded_reference(
                        mx, tokenizer, codes, reference_tokens, method, stages,
                    )
                    mx.eval(*result)
                    return result
            return run

        with stages.measure("reference_ms"):
            stat = path.stat()
            key = (path, stat.st_dev, stat.st_ino, stat.st_size,
                   stat.st_mtime_ns, stat.st_ctime_ns, transcript)
            stages.prompt_cache_hit = key == self.reference_key
            if not stages.prompt_cache_hit:
                with stages.measure("wav_ms"):
                    audio = load_audio(str(path), sample_rate=self.model.sample_rate, volume_normalize=False)
                    mx.eval(audio)
                # Bound upstream's codec/token cache to this validated reference.
                self.model._icl_cache.clear()
                self.reference_audio = audio
                self.speaker_embedding = None
                self.reference_key = key

        with ExitStack() as stack:
            stages.detailed = True
            stack.enter_context(replace_method(self.model, "extract_speaker_embedding", cached_embedding))
            for name in ("_prepare_icl_generation_inputs", "_prepare_generation_inputs"):
                stack.enter_context(replace_method(self.model, name, timed_preparation))
            if tokenizer is not None:
                stack.enter_context(replace_method(tokenizer, "decode", timed_decode))
            stack.enter_context(replace_method(type(talker), "__call__", timed_prefill))
            stack.enter_context(replace_method(mx, "clear_cache", timed_clear_cache))
            yield self.reference_audio
