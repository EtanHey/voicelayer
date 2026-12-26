"""Standard library only. No server, model, HTTP or user state."""
import contextlib
import io
from pathlib import Path
from queue import SimpleQueue
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_copy_ahead as ahead


class Layer:
    def __init__(self):
        self.ids = [90]
        self.offset = 1

    def trim(self, count):
        self.offset -= count
        return count


class CopyAhead(unittest.TestCase):
    def launch(self, lm, mlx, error=None, begin=None):
        argv = ["launcher", "/fixture/mlx_lm.server", "--port", "0"]
        versions = {"mlx-lm": lm, "mlx": mlx}
        errors = io.StringIO()
        with patch.object(sys, "argv", argv), patch.object(sys, "path", ["/launcher", "/other"]), \
                patch.object(ahead.importlib.metadata, "version", side_effect=versions.get), \
                patch.object(ahead, "install", side_effect=error) as install, patch.object(ahead.runpy, "run_path") as run, \
                patch.object(ahead, "begin", begin or (lambda versions: lambda: None)), \
                contextlib.redirect_stderr(errors):
            ahead.main()
            run.assert_called_once_with(argv[1], run_name="__main__")
            self.assertEqual(sys.argv, argv[1:])
            return install.call_count, sys.path[:], errors.getvalue().splitlines()

    def test_only_checked_pairs_install(self):
        for lm, mlx, count in [("0.31.3", "0.31.2", 1), ("0.31.3", "0.32.0", 1),
                               ("0.31.3", "0.31.1", 0), ("0.31.3", "0.31.3", 0), ("0.31.3", "0.32.1", 0),
                               ("0.31.3", "0.33.0", 0), ("0.31.2", "0.31.2", 0), ("0.32.2", "0.32.0", 0),
                               ("0.31.2", "0.31.3", 0), ("unknown", "unknown", 0), (None, None, 0)]:
            with self.subTest(lm=lm, mlx=mlx):
                self.assertEqual(self.launch(lm, mlx)[0], count)

    def test_limits_go_when_the_package_cannot_be_read(self):
        for missing in (None, SimpleNamespace(submodule_search_locations=["/nowhere"])):
            args = ["server", "--prompt-cache-size", "1", "--port", "0", "--prompt-cache-bytes", "5"]
            with patch.object(ahead.importlib.util, "find_spec", return_value=missing):
                ahead.drop_unknown_limits(args)
            self.assertEqual(args, ["server", "--port", "0"])

    def test_console_import_path(self):
        for mlx in ("0.31.2", "0.32.0", "unknown"):
            self.assertEqual(self.launch("0.31.3", mlx)[1], ["/fixture", "/other"])

    def test_startup_message(self):
        for mlx in ("0.31.2", "0.32.0"):
            self.assertEqual(self.launch("0.31.3", mlx)[2], ["copy-ahead installed"])
        self.assertEqual(self.launch("0.31.3", "0.33.0")[2],
                         ["copy-ahead off: MLX-LM 0.31.3 with MLX 0.33.0 is not a checked pair, using stock generation"])
        self.assertEqual(self.launch("0.31.3", "0.32.0", RuntimeError())[2],
                         ["copy-ahead unavailable, using stock generation"])

    def test_fast_start_belongs_to_checked_pairs_and_its_faults_change_nothing(self):
        begun = []
        for mlx in ("0.31.2", "0.32.0", "0.33.0"):
            self.launch("0.31.3", mlx, begin=lambda versions: begun.append(versions) or (lambda: begun.append("attached")))
        self.assertEqual(begun, [("0.31.3", "0.31.2"), "attached", ("0.31.3", "0.32.0"), "attached"])
        fast = sys.modules["polish_fast_start"]
        for broken in (patch.object(fast, "place", side_effect=OSError()), patch.object(fast.FastStart, "attach", side_effect=KeyError()),
                       patch.object(fast, "FastStart", side_effect=RuntimeError())):
            with broken:
                count, path, lines = self.launch("0.31.3", "0.32.0", begin=ahead.begin)
            self.assertEqual((count, path), (1, ["/fixture", "/other"]))
            self.assertEqual([line for line in lines if line != "fast start unavailable"], ["copy-ahead installed"])

    def test_table_is_built_once_per_tokenizer(self):
        built = []

        class Detokenizer:
            def __init__(self, tokenizer):
                built.append(tokenizer)
                self.clean_spaces = False
                self.tokenmap = list(tokenizer)
                self.reset()

            def reset(self):
                self.text = ""

        ahead.share_table(Detokenizer)
        one, two = ["a", "b"], ["a", "b"]
        first, second = Detokenizer(one), Detokenizer(one)
        first.text += "said"
        self.assertEqual(second.text, "")
        self.assertIs(first.tokenmap, second.tokenmap)
        self.assertEqual(len(built), 1)
        # Equal is not enough: a reloaded model brings its own tokenizer.
        self.assertEqual(Detokenizer(two).tokenmap, two)
        self.assertEqual(len(built), 2)

    def test_proposal(self):
        self.assertEqual(ahead.propose([1, 2, 3], [], 0, 2), (0, [1, 2]))
        self.assertEqual(ahead.propose([1, 2, 1, 3], [1], 3, 4), (3, [3]))
        self.assertEqual(ahead.propose([2, 7, 3, 7, 5], [3, 7], 1, 8), (4, [5]))
        self.assertEqual(ahead.propose([1, 2], [7], 0, 4), (0, []))

    def test_first_mismatch(self):
        draft = list(range(31))
        for i in range(32):
            winners = draft[:i] + [99] + draft[i+1:] + ([0] if i < 31 else [])
            self.assertEqual(ahead.verify(draft, winners), draft[:i] + [99])
        with self.assertRaises(ValueError):
            ahead.verify([1], [1])

    def test_eligibility(self):
        provider = SimpleNamespace(draft_model=None, tokenizer=SimpleNamespace(
            encode=lambda *a, **kw: [1, 2], eos_token_ids={9}))
        owner = SimpleNamespace(model_provider=provider, _is_distributed=False)
        request = SimpleNamespace(request_type="chat", _voicelayer_stream=False, messages=[
            {"content": "input\nVoiceLayer cleaned text to fix:\noutput"}])
        for seed, temp, limit, enabled in [(0, 0, 12, True), (None, 0, 12, False),
                                           (1, 0.3, 12, False), (0, 0, 1, False)]:
            args = SimpleNamespace(seed=seed, max_tokens=limit, sampling=SimpleNamespace(temperature=temp))
            self.assertEqual(bool(ahead.request_source(owner, (None, request, args))), enabled)

        args = SimpleNamespace(seed=0, max_tokens=10, sampling=SimpleNamespace(temperature=0))
        for stream in (True, None):
            request._voicelayer_stream = stream
            self.assertIsNone(ahead.request_source(owner, (None, request, args)))

    def test_full_stock_replay_on_close_call(self):
        for position, gap in [(0, 0.25), (1, 1.999), (2, 0.25), (3, 0.25), (4, 0.0), (4, 2.0)]:
            with self.subTest(position=position, gap=gap), contextlib.redirect_stderr(io.StringIO()) as errors:
                self.replay(position, gap)
                self.assertEqual(errors.getvalue().splitlines(),
                                 ["copy-ahead replaying this reply with stock generation"] if gap < 2.0 else [])

    def test_late_model_failure_discards_partial_reply(self):
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.replay(0, 5.0, fail_after_first=True)
        self.assertEqual(errors.getvalue().splitlines(), ["copy-ahead unavailable, using stock generation",
                                                          "copy-ahead replaying this reply with stock generation"])

    def replay(self, position, gap, fail_after_first=False):
        client = SimpleQueue()
        saved = [90, 91, 92]
        attempts = []
        cache_rows = []
        candidate = [1, 2, 8, 4, 9]
        stock = [1, 2, 8, 6, 9]

        decode = ahead.decode

        def single(owner, item):
            queue, _, _ = item
            copying = ahead.current.get() is not None
            attempts.append(copying)
            self.assertTrue(client.empty())
            self.assertEqual(saved, [90, 91, 92])
            cache = [Layer()]
            def forward(inputs, draft, work, terminal):
                start = work[0].offset + len(inputs) - 3
                work[0].ids[work[0].offset:] = inputs + draft
                work[0].offset += len(inputs) + len(draft)
                rows = [candidate[i] if i < len(candidate) else 0
                        for i in range(start, start + len(draft) + 1)]
                gaps = [gap if i == position else 5.0 for i in range(start, start + len(rows))]
                return rows, rows, gaps
            try:
                if copying:
                    def trial(*args):
                        if fail_after_first:
                            yield candidate[0], None
                            raise ValueError()
                        yield from decode([1, 2, 3, 4], [91, 92], cache, 5, {9}, forward)

                    prompt = SimpleNamespace(tolist=lambda: [91, 92])
                    options = dict(prompt_cache=cache, max_tokens=5, prompt_progress_callback=None,
                                   prefill_step_size=128)
                    with patch.object(ahead, "decode", trial):
                        for token, _ in ahead.generate(None, None, [], {9}, prompt, None, options):
                            queue.put(token)
                    saved[:] = cache[0].ids[:cache[0].offset]
                    cache_rows.extend(("batch", t) for t in saved[3:])
                else:
                    for token in stock:
                        queue.put(token)
                    saved.extend(stock)
                    cache_rows.extend(("stock", t) for t in stock)
                queue.put(None)
            except Exception as error:
                queue.put(error)

        with patch.object(ahead, "request_source", return_value=([1], {9})):
            settled = []
            ahead.serve_single(single, None, (client, None, None), lambda: settled.append(client.empty()))
        # Once, and before anything reached the client.
        self.assertEqual(settled, [True])
        retry = fail_after_first or gap < 2.0
        expected = stock if retry else candidate
        self.assertEqual(attempts, [True, False] if retry else [True])
        self.assertEqual(list(iter(client.get_nowait, None)), expected)
        self.assertTrue(client.empty())
        self.assertEqual(saved, [90, 91, 92] + expected)
        self.assertEqual(cache_rows, [("stock" if retry else "batch", t) for t in expected])

    def exercise(self, source, gold, limit, close=None, fail_at=None):
        cache = [Layer(), Layer()]
        prompt = [91, 92]
        calls = 0
        delivered = []
        def forward(inputs, draft, work, terminal):
            nonlocal calls
            calls += 1
            for layer in work:
                layer.ids[layer.offset:] = inputs + draft
                layer.offset += len(inputs) + len(draft)
            if calls == fail_at:
                work[0].offset += 1
            # Rows following a wrong input are deliberately meaningless.
            start = work[0].offset - len(draft) - 3
            winners = []
            for i in range(len(draft) + 1):
                j = start + i
                winners.append(gold[j] if j < len(gold) and draft[:i] == gold[start:j] else 77)
            # Invalid rows after a rejection must never trigger a close call.
            gaps = [0.0 if token == 77 else 3.0 for token in winners]
            return winners, winners, gaps

        stream = ahead.decode(source, prompt, cache, limit, {9}, forward)
        for token, row in stream:
            self.assertEqual(token, row)
            delivered.append(token)
            self.assertEqual(delivered, gold[:len(delivered)])
            for c in cache:
                self.assertEqual(c.offset, 3 + len(delivered))
                self.assertEqual(c.ids[:c.offset], [90] + prompt + delivered)
            if len(delivered) == close:
                stream.close()
                break
        self.assertEqual(delivered, gold[:close or limit])

    def test_cache_at_every_stream_boundary(self):
        gold = [1, 2, 8, 4, 5, 9]
        for source in (gold, [1, 2, 3, 4, 5], [0], []):
            for i in range(1, len(gold) + 1):
                self.exercise(source, gold, i)
                self.exercise(source, gold, 12, close=i)
            self.exercise(source, gold, 12)

    def test_cancel_inside_a_wide_pass(self):
        # One pass proves 32 rows. The request stops after a few of them, and
        # the prompt cache must end at the last token that was handed over.
        gold = list(range(100, 140))
        for close in (1, 5, 31, 32, 33):
            self.exercise(gold, gold, 60, close=close)

    def test_misaligned_cache_aborts_copy(self):
        for i in (1, 2, 3):
            with self.assertRaises(ValueError):
                self.exercise([1, 2, 3, 4, 5], [1, 2, 8, 4, 5, 9], 6, fail_at=i)

    def test_multiple_full_blocks(self):
        gold = list(range(100, 201))
        self.exercise(gold, gold, len(gold))


if __name__ == "__main__":
    unittest.main()
