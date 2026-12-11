"""Reference conditioning and discard-only decode for Qwen Base synthesis."""

import hashlib
import logging
import time
from collections import OrderedDict
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from functools import wraps
from importlib.metadata import PackageNotFoundError, version

logger = logging.getLogger("tts-daemon")
# These are the chunked_decode defaults in the supported mlx-audio release.
DECODE_CHUNK_TOKENS = 300
DECODE_CONTEXT_TOKENS = 25
DECODE_BUCKET_TOKENS = (64, 128, 192, 256, 300, 325)
REFERENCE_CACHE_SIZE = 3


def reference_identity(path, transcript):
    stat = path.stat()
    return (path, stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, transcript)


@dataclass
class CachedReference:
    audio: object
    transcript: str
    speaker_embedding: object = None
    icl_prompt: tuple | None = None


def decode_bucket(mx, decoder, window):
    frames = window.shape[-1]
    bucket = next(size for size in DECODE_BUCKET_TOKENS if frames <= size)
    # Future tokens cannot contribute to earlier output in this causal decoder.
    # Preserve all the left context of the original window.
    padded = mx.pad(window, [(0, 0), (0, 0), (0, bucket - frames)]) if bucket != frames else window
    return decoder(padded)


@dataclass
class SynthesisStages:
    queue_ms: float = 0
    load_ms: float = 0
    reference_ms: float = 0
    wav_ms: float = 0
    speaker_ms: float = 0
    reference_embed_ms: float = 0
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
            "reference_ms=%.2f wav_ms=%.2f speaker_ms=%.2f reference_embed_ms=%.2f prefill_ms=%.2f "
            "token_ms=%.2f decode_ms=%.2f clear_cache_ms=%.2f encode_ms=%.2f "
            "detailed=%s prompt_cache_hit=%s skipped_reference_tokens=%d fixed_decode_windows=%d",
            hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:12], len(text),
            self.queue_ms, self.load_ms, self.reference_ms + self.conditioning_ms,
            self.wav_ms, self.speaker_ms, self.reference_embed_ms, self.prefill_ms, token_ms,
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
    if reference_tokens <= 0 or codes.shape[0] != 1:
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
    channels_first = mx.transpose(codes, (0, 2, 1))
    chunks = []
    for start in range(skip, total_tokens, DECODE_CHUNK_TOKENS):
        end = min(start + DECODE_CHUNK_TOKENS, total_tokens)
        context = min(start, DECODE_CONTEXT_TOKENS)
        window = channels_first[..., start - context:end]
        audio = decode_bucket(mx, decoder, window)
        if audio.shape[-1] < window.shape[-1] * hop:
            return original(codes)
        stages.fixed_decode_windows += 1
        chunks.append(audio.squeeze(1)[..., context * hop:window.shape[-1] * hop])
    # Upstream still trims and computes timestamps on a full-length waveform.
    # The prefix is a placeholder for samples it unconditionally discards.
    if skip:
        chunks.insert(0, mx.zeros((codes.shape[0], skip * hop), dtype=chunks[0].dtype))
    stages.skipped_reference_tokens += skip
    return mx.concatenate(chunks, axis=-1), lengths


class QwenCloneRuntime:
    """Reference prompts and the decoder attached to a single resident model."""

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
        self.references = OrderedDict()

    def target_ids(self, mx, text):
        chat = f"<|im_start|>assistant\n{text}<|im_end|>\n<|im_start|>assistant\n"
        return mx.array(self.model.tokenizer.encode(chat))[None, 3:-5]

    def prepare_icl(self, mx, entry, original, text, ref_audio, ref_text, language, stages):
        def native(target):
            # The library keys this dictionary by transcript and sum of samples.
            # Our file identity is stronger and owns the lifetime of cached arrays.
            original_cache = self.model._icl_cache
            self.model._icl_cache = {}
            try:
                return original(target, ref_audio, ref_text, language=language)
            finally:
                self.model._icl_cache = original_cache

        if language != "en" or ref_audio is not entry.audio or ref_text != entry.transcript:
            return native(text)

        talker = self.model.talker
        if entry.icl_prompt is None:
            if self.target_ids(mx, "").shape[1] != 0:
                return native(text)
            with stages.measure("reference_embed_ms"):
                inputs, trailing, pad, codes = native("")
                # v0.4.4 uses text then EOS, codec BOS, and reference codecs.
                # The target belongs between the projected reference text and EOS.
                target_start = inputs.shape[1] - codes.shape[-1] - 2
                prefix, suffix = inputs[:, :target_start], inputs[:, target_start:]
                pad_id = self.model.config.talker_config.codec_pad_id
                codec_pad = talker.get_input_embeddings()(mx.array([[pad_id]]))
                mx.eval(prefix, suffix, trailing, pad, codes, codec_pad)
                entry.icl_prompt = prefix, suffix, trailing, pad, codes, codec_pad

        prefix, suffix, trailing, pad, codes, codec_pad = entry.icl_prompt
        if not text:
            return mx.concatenate([prefix, suffix], axis=1), trailing, pad, codes
        target = talker.text_projection(talker.get_text_embeddings()(self.target_ids(mx, text)))
        return mx.concatenate([prefix, target + codec_pad, suffix], axis=1), trailing, pad, codes

    def prewarm(self, path, transcript, stages):
        import mlx.core as mx

        tokenizer = self.model.speech_tokenizer
        if tokenizer is None or not tokenizer.has_encoder:
            return
        with self.condition(path, transcript, stages) as audio:
            _, _, _, ref_codes = self.model._prepare_icl_generation_inputs(
                "", audio, transcript, language="en",
            )
            with stages.measure("decode_ms"):
                # Prime the window shape for an opening of roughly 2.5 seconds.
                total = ref_codes.shape[-1] + 32
                start = ((total - 1) // DECODE_CHUNK_TOKENS) * DECODE_CHUNK_TOKENS
                frames = total - start + min(start, DECODE_CONTEXT_TOKENS)
                window = ref_codes[..., -frames:]
                if window.shape[-1] != frames:
                    window = mx.pad(window, [(0, 0), (0, 0), (0, frames - window.shape[-1])])
                mx.eval(decode_bucket(mx, tokenizer.decoder, window))
                mx.clear_cache()

    @contextmanager
    def condition(self, path, transcript, stages):
        import mlx.core as mx
        from mlx_audio.utils import load_audio

        def cached_embedding(method):
            @wraps(method)
            def run(audio, *args, **kwargs):
                if audio is not entry.audio:
                    return method(audio, *args, **kwargs)
                if entry.speaker_embedding is None:
                    with stages.measure("speaker_ms"):
                        entry.speaker_embedding = method(audio, *args, **kwargs)
                return entry.speaker_embedding
            return run

        reference_tokens = 0

        def timed_icl_preparation(method):
            @wraps(method)
            def run(text, ref_audio, ref_text, language="auto"):
                nonlocal reference_tokens
                with stages.measure("conditioning_ms"):
                    result = self.prepare_icl(mx, entry, method, text, ref_audio, ref_text, language, stages)
                    mx.eval(*result)
                    reference_tokens = result[3].shape[-1]
                    return result
            return run

        def plain_preparation(method):
            @wraps(method)
            def run(*args, **kwargs):
                # A speaker-embedding take carries no reference codes, so the decoder
                # must not cut the length an earlier ICL take in this request left.
                nonlocal reference_tokens
                reference_tokens = 0
                return method(*args, **kwargs)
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
            key = reference_identity(path, transcript)
            entry = self.references.get(key)
            stages.prompt_cache_hit = entry is not None
            if entry is None:
                with stages.measure("wav_ms"):
                    audio = load_audio(str(path), sample_rate=self.model.sample_rate, volume_normalize=False)
                    mx.eval(audio)
                entry = self.references[key] = CachedReference(audio, transcript)
                if len(self.references) > REFERENCE_CACHE_SIZE:
                    self.references.popitem(last=False)
            self.references.move_to_end(key)

        with ExitStack() as stack:
            stages.detailed = True
            stack.enter_context(replace_method(self.model, "extract_speaker_embedding", cached_embedding))
            stack.enter_context(replace_method(self.model, "_prepare_icl_generation_inputs", timed_icl_preparation))
            stack.enter_context(replace_method(self.model, "_prepare_generation_inputs", plain_preparation))
            if tokenizer is not None:
                stack.enter_context(replace_method(tokenizer, "decode", timed_decode))
            stack.enter_context(replace_method(type(talker), "__call__", timed_prefill))
            stack.enter_context(replace_method(mx, "clear_cache", timed_clear_cache))
            yield entry.audio
