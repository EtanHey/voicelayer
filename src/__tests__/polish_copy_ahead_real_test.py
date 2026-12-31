"""The installed MLX-LM server code with a tiny random model on the CPU.

No download, no HTTP, no port and no user state. Run it with the interpreter
of mlx_lm.server. The caller skips it when that is not installed.
"""
import contextlib
import importlib
import io
from pathlib import Path
from queue import Queue
import sys
from types import SimpleNamespace
import unittest

import mlx.core as mx
mx.set_default_device(mx.cpu)
from mlx_lm import server
from mlx_lm.models.cache import LRUPromptCache
from mlx_lm.models.qwen3 import Model, ModelArgs
from mlx_lm.tokenizer_utils import BPEStreamingDetokenizer, TokenizerWrapper

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_copy_ahead as ahead

VOCAB = 60
EOS = 59
MARKER = "\nVoiceLayer cleaned text to fix:\n"
# The memory limit exists only on the GPU.
importlib.import_module("mlx_lm.generate").wired_limit = lambda *args: contextlib.nullcontext()


class Letters:
    """One character per token, so any source can be written as text."""
    vocab = {chr(65 + i): i for i in range(VOCAB)}
    eos_token_id = EOS
    chat_template = None
    clean_up_tokenization_spaces = False

    def get_vocab(self):
        return self.vocab

    def convert_ids_to_tokens(self, token):
        return chr(65 + token)

    def encode(self, text, add_special_tokens=False):
        return [self.vocab.get(c, 0) for c in text]


def tiny_model():
    mx.random.seed(7)
    model = Model(ModelArgs(
        model_type="qwen3", hidden_size=32, num_hidden_layers=2, intermediate_size=64, num_attention_heads=4,
        rms_norm_eps=1e-6, vocab_size=VOCAB, num_key_value_heads=2, max_position_embeddings=512,
        rope_theta=10000.0, head_dim=8, tie_word_embeddings=False))
    # Random scores are nearly tied. Spread them so that most rows are clear.
    model.lm_head.weight = model.lm_head.weight * 400
    mx.eval(model.parameters())
    return model


class RealServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ahead.install()
        cls.model = tiny_model()
        cls.tokenizer = TokenizerWrapper(Letters(), BPEStreamingDetokenizer)

    def owner(self):
        machine = SimpleNamespace(make_state=lambda: None, match=lambda state, token: (None, None, "normal"))
        return SimpleNamespace(
            model_provider=SimpleNamespace(model=self.model, tokenizer=self.tokenizer, draft_model=None, model_key="tiny"),
            prompt_cache=LRUPromptCache(max_size=1), _is_distributed=False, cli_args=SimpleNamespace(prefill_step_size=16),
            _log_cache_stats=lambda: None, _make_state_machine=lambda *a, **kw: (machine, {}),
            _tokenize=lambda tokenizer, request, args: (list(request.prompt), None, None, None))

    def ask(self, owner, prompt, source=None, limit=48, stop_after=None):
        """Returns the reply tokens and the prompt cache entry it left behind."""
        text = "" if source is None else MARKER + "".join(chr(65 + i) for i in source)
        request = SimpleNamespace(request_type="chat", _voicelayer_stream=False, prompt=prompt, messages=[{"content": text}])
        args = SimpleNamespace(
            seed=0, max_tokens=limit, stop_words=[], num_draft_tokens=0, top_logprobs=0,
            sampling=SimpleNamespace(temperature=0, top_p=1.0, top_k=0, min_p=0.0, xtc_probability=0.0, xtc_threshold=0.0),
            logits=SimpleNamespace(logit_bias=None, repetition_penalty=0.0, repetition_context_size=20, presence_penalty=0.0,
                                   presence_context_size=20, frequency_penalty=0.0, frequency_context_size=20))
        queue = Queue()
        context = server.GenerationContext
        made = []

        class Stopped(context):
            """Stops the request from inside the server loop after some tokens."""
            count = 0

            @property
            def _should_stop(self):
                self.count += 1
                return stop_after is not None and self.count >= stop_after

            @_should_stop.setter
            def _should_stop(self, value):
                pass

        server.GenerationContext = lambda **kw: made.append(Stopped(**kw)) or made[-1]
        try:
            # The class attribute is what the generation thread calls.
            server.ResponseGenerator._serve_single(owner, (queue, request, args))
        finally:
            server.GenerationContext = context
        messages = [queue.get_nowait() for _ in range(queue.qsize())]
        errors = [m for m in messages if isinstance(m, Exception)]
        self.assertEqual(errors, [])
        self.assertIsNone(messages.pop())
        self.assertEqual(sum(isinstance(m, Stopped) for m in messages), 1)
        tokens = [m.token for m in messages if isinstance(m, server.Response)]
        self.attempts = len(made)
        entries = list(owner.prompt_cache._lru._lrus["assistant"])
        self.assertEqual(len(entries), 1)
        key = entries[0][1]
        saved = owner.prompt_cache._trie.get("tiny", key).prompt_cache
        self.assertEqual(key, prompt + tokens)
        self.assertEqual([layer.offset for layer in saved], [len(key)] * 2)
        return tokens, saved

    def test_same_reply_and_cache_as_stock(self):
        copied = replayed = 0
        for start in range(12):
            prompt = [(start * 7 + i * 5) % 58 for i in range(40)]
            gold, stock_cache = self.ask(self.owner(), prompt)
            self.assertEqual(self.attempts, 1)
            if len(gold) < 20:
                continue
            edited = gold[:9] + [3, 4] + gold[11:]
            for source in (gold, edited, gold[4:], [1, 2, 3]):
                with contextlib.redirect_stderr(io.StringIO()) as errors:
                    tokens, saved = self.ask(self.owner(), prompt, source)
                self.assertEqual(tokens, gold)
                for a, b in zip(saved, stock_cache):
                    self.assertTrue(mx.allclose(a.state[0], b.state[0], atol=1e-3).item())
                    self.assertTrue(mx.allclose(a.state[1], b.state[1], atol=1e-3).item())
                lines = errors.getvalue().splitlines()
                self.assertEqual(len(lines), self.attempts - 1)
                self.assertNotIn("copy-ahead unavailable, using stock generation", lines)
                copied += self.attempts == 1
                replayed += self.attempts == 2
        # Both paths must have run, or this proves nothing.
        self.assertGreater(copied, 0)
        self.assertGreater(replayed, 0)

    def test_cancel_inside_a_wide_pass_leaves_a_usable_cache(self):
        checked = 0
        for start in range(12):
            prompt = [(start * 7 + i * 5) % 58 for i in range(40)]
            gold, _ = self.ask(self.owner(), prompt)
            if len(gold) < 20:
                continue
            next_prompt = prompt + gold[:3] + [5, 6, 7]
            after, _ = self.ask(self.owner(), next_prompt)
            for stop in (1, 4, 17):
                owner = self.owner()
                with contextlib.redirect_stderr(io.StringIO()):
                    tokens, _ = self.ask(owner, prompt, gold, stop_after=stop)
                    if self.attempts != 1:
                        continue
                    checked += 1
                    self.assertEqual(tokens, gold[:stop])
                    # The next request reuses what the cancelled one left.
                    self.assertEqual(self.ask(owner, next_prompt, gold)[0], after)
        self.assertGreater(checked, 0)

    def clean_copy(self):
        """A prompt whose reply is copied without a replay and needs more than one wide pass."""
        for start in range(40):
            prompt = [(start * 7 + i * 5) % 58 for i in range(40)]
            gold, _ = self.ask(self.owner(), prompt)
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(self.ask(self.owner(), prompt, gold)[0], gold)
            if len(gold) > 33 and self.attempts == 1:
                return prompt, gold
        self.fail("no reply was copied cleanly")

    def test_a_fault_while_copying_still_gives_the_stock_reply(self):
        prompt, gold = self.clean_copy()
        next_prompt = prompt + gold[:3] + [5, 6, 7]
        after, _ = self.ask(self.owner(), next_prompt)
        call = Model.__call__

        def error(rows, cache):
            raise RuntimeError("model")

        def not_a_number(rows, cache):
            return rows * float("nan")

        def endless(rows, cache):
            return rows + float("inf")

        def short(rows, cache):
            return rows[:, 1:]

        def ahead_of_itself(rows, cache):
            cache[0].offset += 1
            return rows

        for fault in (error, not_a_number, endless, short, ahead_of_itself):
            # Calls 1 to 3 read the prompt, 4 is the first wide pass, 5 comes after accepted tokens.
            for bad in (4, 5):
                calls = 0

                def broken(model, inputs, cache=None, **options):
                    nonlocal calls
                    rows = call(model, inputs, cache=cache, **options)
                    if ahead.current.get() is not None:
                        calls += 1
                        if calls == bad:
                            return fault(rows, cache)
                    return rows

                with self.subTest(fault=fault.__name__, call=bad), contextlib.redirect_stderr(io.StringIO()) as errors:
                    owner = self.owner()
                    Model.__call__ = broken
                    try:
                        tokens, _ = self.ask(owner, prompt, gold)
                    finally:
                        Model.__call__ = call
                    self.assertEqual(calls, bad)
                    self.assertEqual(self.attempts, 2)
                    self.assertEqual(tokens, gold)
                    self.assertIn("copy-ahead replaying this reply with stock generation", errors.getvalue())
                    # The next take starts from a sound cache.
                    self.assertEqual(self.ask(owner, next_prompt, gold)[0], after)

    def test_spare_buffers_are_returned_with_a_copied_reply(self):
        prompt, gold = self.clean_copy()
        clear, calls = mx.clear_cache, []
        mx.clear_cache = lambda: calls.append(ahead.current.get() is not None) or clear()
        try:
            self.ask(self.owner(), prompt, gold)
        finally:
            mx.clear_cache = clear
        # Three while the 40-token prompt is read in steps of 16, as stock does, and one for the reply.
        # The last comes after the reply, when the request's own copies are gone.
        self.assertEqual(self.attempts, 1)
        self.assertEqual(calls, [True] * 4 + [False])

    def test_table_is_shared_between_requests(self):
        first, second = self.tokenizer.detokenizer, self.tokenizer.detokenizer
        self.assertIs(first.tokenmap, second.tokenmap)
        first.add_token(1)
        self.assertEqual((first.text, second.text), ("B", ""))
        self.assertEqual(second.tokens, [])


if __name__ == "__main__":
    unittest.main()
