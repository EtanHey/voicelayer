"""Greedy TDT decoding for the pinned worker. Keep the library's single-frame math."""
import hashlib
from pathlib import Path

SOURCE = "9cbe1bf0fb6e89dc36ccee60d4d475ab9ce5c501f0ee2aa457b49a17d2d59822"
BLOCK = 48


def apply_decode_bridge(model):
    try:
        from mlx_audio.version import __version__
    except ImportError:
        return
    if __version__ != "0.6.3":
        return
    from mlx_audio.stt.models.parakeet import parakeet as p
    if type(model) is not p.ParakeetTDT:
        return
    try:
        if hashlib.sha256(Path(p.__file__).read_bytes()).hexdigest() != SOURCE:
            return
    except (OSError, TypeError):
        return

    original = p.ParakeetTDT.decode
    mx = p.mx
    advance = _make_advance(model, mx)

    def decode(mel):
        if mel.ndim == 2:
            mel = mx.expand_dims(mel, 0)
        encoded = model.encoder(mel)
        mx.eval(*encoded)
        try:
            return _decode(model, p, advance, *encoded)
        except Exception:
            # Reuse the exact features, even on a failure in a later batch row.
            model._decode_fallback = True

        class Replay:
            def encoder(self, _):
                return encoded

            def __getattr__(self, name):
                return getattr(model, name)

        return original(Replay(), mel)

    # Only this worker's loaded instance. Leave subclasses and the library alone.
    object.__setattr__(model, "decode", decode)


def _make_advance(model, mx):
    blank = model.blank_id

    @mx.compile
    def advance(position, count, last, hidden, cell, token, choice, h, c, jumps, limit):
        emit = token != blank
        jump = jumps[choice]
        count = count + 1
        forced = (limit >= 0) & (count >= limit)
        moved = (jump != 0) | forced
        step = mx.where((jump == 0) & forced, 1, jump)
        return (position + step, mx.where(moved, 0, count), mx.where(emit, token, last),
                mx.where(emit, h, hidden), mx.where(emit, c, cell))

    return advance


def _decode(model, p, advance, batch, lengths):
    mx = p.mx
    durations = mx.array(model.durations, dtype=mx.int32)
    blank = model.blank_id
    limit = mx.array(-1 if model.max_symbols is None else max(0, model.max_symbols))

    def seconds(n):
        return (n * model.encoder_config.subsampling_factor
                / model.preprocessor_config.sample_rate * model.preprocessor_config.hop_length)

    results = []
    for b in range(batch.shape[0]):
        features = batch[b:b + 1]
        length = int(lengths[b])
        hidden, cell = model._make_initial_decoder_state(1, features.dtype)
        last = mx.array([[blank]], dtype=mx.int32)
        position = count = mx.array(0, dtype=mx.int32)
        remaining = length
        pieces = []
        while remaining > 0:
            rows = []
            # About two frames per decision. Clamp speculative reads after the
            # last jump and discard every such decision, including zero jumps.
            for _ in range(min(BLOCK, (remaining + 1) // 2)):
                index = mx.minimum(position, length - 1).reshape(1)
                feature = mx.take(features, index, axis=1)
                token, choice, h, c = model._compiled_tdt_step(feature, last, hidden, cell)
                rows.append(mx.stack([position, token, choice]))
                position, count, last, hidden, cell = advance(
                    position, count, last, hidden, cell, token, choice, h, c, durations, limit)
            decisions = mx.stack(rows)
            mx.eval(decisions, position, count, last, hidden, cell)
            remaining = length - int(position)
            for start, token, choice in decisions.tolist():
                if start >= length:
                    break
                if token != blank and not p.tokenizer.is_special_token(token, model.vocabulary):
                    pieces.append(p.AlignedToken(
                        token, start=seconds(start), duration=seconds(model.durations[choice]),
                        text=p.tokenizer.decode([token], model.vocabulary)))
        results.append(p.sentences_to_result(p.tokens_to_sentences(pieces)))
    return results
