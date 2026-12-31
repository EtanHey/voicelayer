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
# Reference tokens the incremental decoder hears before the first new one, so that the opening
# sounds like the whole decode's, which has the reference on its left.
STREAM_CONTEXT_TOKENS = DECODE_CONTEXT_TOKENS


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
    # Streams only, from the start of the first attempt: the delivered take's first decoded frame,
    # its first frame sent, and its last token. released - first_frame is what holding a take costs.
    attempts: int = 0
    first_frame_ms: float | None = None
    released_ms: float | None = None
    generated_ms: float | None = None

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

    @property
    def token_ms(self):
        return max(
            0, self.iteration_ms - self.conditioning_ms - self.prefill_ms
            - self.decode_ms - self.clear_cache_ms,
        )

    def stream_figures(self):
        """Numbers only: the contract's end.stages."""
        figures = {
            "queue_ms": self.queue_ms, "load_ms": self.load_ms,
            "reference_ms": self.reference_ms + self.conditioning_ms, "prefill_ms": self.prefill_ms,
            "token_ms": self.token_ms, "decode_ms": self.decode_ms, "attempts": self.attempts,
            "first_frame_ms": self.first_frame_ms, "released_ms": self.released_ms,
            "generated_ms": self.generated_ms,
        }
        return {name: round(value, 2) for name, value in figures.items() if value is not None}

    def log_stream(self, text, status, reason):
        logger.info(
            "synthesis_stream hash=%s status=%s reason=%s %s",
            hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:12], status, reason,
            " ".join(f"{name}={value}" for name, value in self.stream_figures().items()),
        )

    def log(self, text):
        logger.info(
            "synthesis_stages hash=%s len=%d queue_ms=%.2f load_ms=%.2f "
            "reference_ms=%.2f wav_ms=%.2f speaker_ms=%.2f reference_embed_ms=%.2f prefill_ms=%.2f "
            "token_ms=%.2f decode_ms=%.2f clear_cache_ms=%.2f encode_ms=%.2f "
            "detailed=%s prompt_cache_hit=%s skipped_reference_tokens=%d fixed_decode_windows=%d",
            hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:12], len(text),
            self.queue_ms, self.load_ms, self.reference_ms + self.conditioning_ms,
            self.wav_ms, self.speaker_ms, self.reference_embed_ms, self.prefill_ms, self.token_ms,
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


def add_bias_once(step):
    """Fix DecoderBlockUpsample.step in mlx-audio 0.4.4, which clicks at every chunk join.

    Its transposed convolution adds the bias to every output sample. The overlap it carries into
    the next step already has the bias, and that step's own output adds it a second time.
    """
    @wraps(step)
    def run(layer, x):
        out = step(layer, x)
        if layer._overflow is not None and "bias" in layer.conv:
            layer._overflow = layer._overflow - layer.conv.bias
        return out
    return run


def stateful_decoder(decoder):
    """The decoder module itself, which holds the streaming state and can be wrapped.

    mlx-audio replaces the decoder it loads with mx.compile(decoder). That function passes
    attribute reads on to the module but refuses to have any set.
    """
    return decoder.reset_streaming_state.__self__


def primed_streaming_step(mx, decoder, reference_codes, stages):
    """Wrap decoder.streaming_step: the first call of a take also decodes the end of the reference
    and drops that sound, so no frame contains reference audio."""
    def wrap(step):
        @wraps(step)
        def run(codes):
            with stages.measure("decode_ms"):
                # reset_streaming_state() clears this cache at the start of every take.
                reference = reference_codes() if decoder._transformer_cache is None else None
                context = 0
                if reference is not None and STREAM_CONTEXT_TOKENS:
                    lead = reference[..., -STREAM_CONTEXT_TOKENS:]
                    context = lead.shape[-1]
                    codes = mx.concatenate([lead.astype(codes.dtype), codes], axis=-1)
                audio = step(codes)[..., context * decoder.total_upsample:]
                mx.eval(audio)
                return audio
        return run
    return wrap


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
    def condition(self, path, transcript, stages, stream=False):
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
        reference_codes = None

        def timed_icl_preparation(method):
            @wraps(method)
            def run(text, ref_audio, ref_text, language="auto"):
                nonlocal reference_tokens, reference_codes
                with stages.measure("conditioning_ms"):
                    result = self.prepare_icl(mx, entry, method, text, ref_audio, ref_text, language, stages)
                    mx.eval(*result)
                    reference_codes = result[3]
                    reference_tokens = reference_codes.shape[-1]
                    return result
            return run

        def plain_preparation(method):
            @wraps(method)
            def run(*args, **kwargs):
                # A speaker-embedding take carries no reference codes, so the decoder
                # must not cut the length an earlier ICL take in this request left.
                nonlocal reference_tokens, reference_codes
                reference_tokens = 0
                reference_codes = None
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
            if stream:
                from mlx_audio.tts.models.qwen3_tts.speech_tokenizer import DecoderBlockUpsample

                decoder = stateful_decoder(tokenizer.decoder)
                # A take that is cut or cancelled leaves its decoder state behind.
                stack.callback(decoder.reset_streaming_state)
                stack.enter_context(replace_method(DecoderBlockUpsample, "step", add_bias_once))
                stack.enter_context(replace_method(decoder, "streaming_step", primed_streaming_step(
                    mx, decoder, lambda: reference_codes, stages)))
            yield entry.audio
