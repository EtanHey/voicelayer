"""Standard library only. No server, model, HTTP or user state."""
import contextlib
import io
import json
import os
import secrets
from pathlib import Path
from queue import SimpleQueue
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import weakref

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_copy_ahead as ahead
import mlx_start


class Residency(unittest.TestCase):
    def test_pressure_prime_defers_hold_until_use(self):
        limits, clock = [], [0]
        mx = SimpleNamespace(device_info=lambda: {"max_recommended_working_set_size": 8 << 30},
                             get_active_memory=lambda: 128 << 20, clear_cache=lambda: None,
                             set_wired_limit=limits.append)

        class Generator:
            _is_distributed = False

            def _next_request(self, timeout=None):
                pass

            def _serve_single(self, item):
                pass

            def _generate(self):
                samples = []
                for n in (1, 1, 80):
                    clock[0] += 30
                    self._serve_single((None, None, SimpleNamespace(max_tokens=n)))
                    samples.append((self._hold_until, list(limits)))
                return samples

        with patch.dict(os.environ, {"VOICELAYER_POLISH_PRESSURE_RECOVERY": "1"}), patch("time.monotonic", lambda: clock[0]):
            ahead.install_hold(Generator, mx)
            self.assertEqual(Generator()._generate(), [(0, [0]), (0, [0]), (690, [0, 192 << 20])])

    def test_reset_failure_retries_without_renewing(self):
        for failures in (1, 3):
            limits, waits, clock = [], [], [0]

            def set_limit(value):
                limits.append(value)
                if value == 0 and limits.count(0) <= failures:
                    raise RuntimeError()

            mx = SimpleNamespace(device_info=lambda: {"max_recommended_working_set_size": 8 << 30},
                                 get_active_memory=lambda: 128 << 20, clear_cache=lambda: None,
                                 set_wired_limit=set_limit)

            class Generator:
                requests = SimpleQueue()
                _stop = _is_distributed = False

                def _next_request(self, timeout=None):
                    waits.append(timeout)

                def _serve_single(self, item):
                    pass

                def _generate(self):
                    item = (None, None, SimpleNamespace(max_tokens=80))
                    self._serve_single(item)
                    clock[0] = 601
                    self._next_request(.1)
                    self._serve_single(item)
                    self._next_request(.1)
                    self._next_request(.1)
                    self._serve_single(item)
                    return list(limits)

            with patch("time.monotonic", lambda: clock[0]), contextlib.redirect_stderr(io.StringIO()) as log:
                ahead.install_hold(Generator, mx)
                before_exit = Generator()._generate()
            self.assertEqual(before_exit, [192 << 20] + [0] * (failures + 1))
            self.assertEqual(limits, before_exit)
            self.assertEqual(len(log.getvalue().splitlines()), 1)
            if failures == 3:
                self.assertEqual(waits[1:], [.5, .5])

    def test_unreadable_server_reports_omitted_cache_limits(self):
        args = ["--model", "fixture", "--prompt-cache-size", "1", "--prompt-cache-bytes", "10"]
        with patch("importlib.util.find_spec", return_value=SimpleNamespace(submodule_search_locations=["."])), \
                patch("builtins.open", side_effect=OSError()), contextlib.redirect_stderr(io.StringIO()) as log:
            ahead.drop_unknown_limits(args)
        self.assertEqual(args, ["--model", "fixture"])
        self.assertEqual(log.getvalue(), "copy-ahead cannot read cache options from server.py, omitting prompt cache limits\n")

    def test_removed_flag_in_comment_is_not_an_argument(self):
        source = 'parser.add_argument("--prompt-cache-size")\n# parser.add_argument("--prompt-cache-bytes")'
        args = ["--prompt-cache-size", "1", "--prompt-cache-bytes", "10"]
        with patch("importlib.util.find_spec", return_value=SimpleNamespace(submodule_search_locations=["."])), \
                patch("builtins.open", return_value=io.StringIO(source)):
            ahead.drop_unknown_limits(args)
        self.assertEqual(args, ["--prompt-cache-size", "1"])

    def test_wait_only_between_requests(self):
        events = []
        clock = [0]
        mx = SimpleNamespace(device_info=lambda: {"max_recommended_working_set_size": 8 << 30},
                             get_active_memory=lambda: 128 << 20, clear_cache=lambda: None,
                             set_wired_limit=events.append, array=lambda x: x[0],
                             eval=lambda value: events.append("beat"))

        class Generator:
            requests = SimpleQueue()
            _stop = _is_distributed = False
            waiting = None

            def _next_request(self, timeout=None):
                return self.waiting

            def _serve_single(self, item):
                events.append("serve")

            def _generate(self):
                warm = (None, None, SimpleNamespace(max_tokens=1))
                self._serve_single(warm)
                clock[0] = 1
                self.waiting = warm
                self._next_request(.1)
                self.waiting = None
                self._next_request(None)  # active batch
                self._next_request(.1)
                clock[0] = 599
                self._serve_single(warm)
                clock[0] = 601
                self._next_request(.1)
                self._serve_single((None, None, SimpleNamespace(max_tokens=80)))

        with patch("time.monotonic", lambda: clock[0]):
            ahead.install_hold(Generator, mx)
            Generator()._generate()
        self.assertEqual(events, ["serve", 192 << 20, "beat", "serve", 0, "serve", 192 << 20, 0])


class Layer:
    def __init__(self):
        self.ids = [90]
        self.offset = 1

    def trim(self, count):
        self.offset -= count
        return count


class CopyAhead(unittest.TestCase):
    def test_disconnect_reaches_client_before_settling_once(self):
        client = SimpleQueue()
        stopped = ahead.Disconnected()
        settled = []

        def settle():
            settled.append(client.get_nowait())

        reply = ahead.BufferedReply(client, settle)
        reply.put("unfinished")
        reply.put(stopped)
        self.assertEqual(settled, [stopped])
        self.assertTrue(client.empty())

    def test_a_request_hands_back_its_own_copies(self):
        class Copy:
            pass
        client = SimpleQueue()
        alive = []
        settled = []

        def single(owner, item):
            own = Copy()
            alive.append(weakref.ref(own))
            item[0].put("reply")

        def settle():
            # The reply has left and nothing holds the request's copy any more.
            settled.append((client.get_nowait(), alive[-1]() is None))

        item = (client, SimpleNamespace(messages=[{"content": "synthetic"}]), SimpleNamespace(seed=None))
        ahead.serve_request(single, SimpleNamespace(model_provider=SimpleNamespace()), item, settle)
        self.assertEqual(settled, [("reply", True)])

        def broken(owner, item):
            single(owner, item)
            raise RuntimeError("synthetic")

        with self.assertRaisesRegex(RuntimeError, "synthetic"):
            ahead.serve_request(broken, SimpleNamespace(model_provider=SimpleNamespace()), item, settle)
        self.assertEqual(len(settled), 2)

    def test_only_checked_engines_skip_torch(self):
        versions = {"mlx": "0.31.2", "mlx-lm": "0.31.3", "transformers": "5.12.1", "mlx-audio": "0.4.4"}
        for voice in (False, True):
            for changed in [None, *versions]:
                with self.subTest(voice=voice, changed=changed), patch.dict(sys.modules), \
                        patch.object(mlx_start, "version", side_effect=lambda name: "unknown" if name == changed else versions[name]):
                    sys.modules.pop("torch", None)
                    mlx_start.tokenizer_only(voice=voice)
                    if changed is None or (changed == "mlx-audio" and not voice):
                        self.assertIsNone(sys.modules["torch"])
                    else:
                        self.assertNotIn("torch", sys.modules)

    def launch(self, lm, mlx, error=None, begin=None):
        argv = ["launcher", "/fixture/mlx_lm.server", "--port", "0"]
        versions = {"mlx-lm": lm, "mlx": mlx}
        errors = io.StringIO()
        with patch.object(sys, "argv", argv), patch.object(sys, "path", ["/launcher", "/other"]), \
                patch.object(ahead.importlib.metadata, "version", side_effect=versions.get), \
                patch.object(ahead, "install", side_effect=error) as install, patch.object(ahead, "start_server") as run, \
                patch.dict(os.environ, VOICELAYER_POLISH_CREDENTIAL=secrets.token_hex()), \
                patch.object(ahead, "begin", begin or (lambda versions: lambda: None)), \
                contextlib.redirect_stderr(errors):
            ahead.main()
            self.installed = install.call_args
            self.assertEqual(run.call_count, 1)
            self.assertNotIn("VOICELAYER_POLISH_CREDENTIAL", os.environ)
            self.assertEqual(sys.argv, argv[1:])
            return install.call_count, sys.path[:], errors.getvalue().splitlines()

    def test_hold_is_specific_to_the_checked_metal_queue(self):
        for version, mac, switch, enabled in [
            ("0.31.2", "15.0", "1", True), ("0.31.2", "14.6", "1", False),
            ("0.31.2", "26.0", "0", False), ("0.32.0", "26.0", "1", True),
            ("0.32.0", "14.6", "1", False), ("0.32.0", "26.0", "0", False),
        ]:
            with patch("platform.mac_ver", return_value=(mac, "", "")), patch.dict(
                    os.environ, VOICELAYER_STT_HOLD_MEMORY=switch):
                self.launch("0.31.3", version)
                self.assertEqual(self.installed.args, (enabled,))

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
        messages = [{"role": "system", "content": "Check spelling."}, {"role": "user", "content": "Warm up."}]
        with tempfile.TemporaryDirectory(dir=os.environ.get("VOICELAYER_STATE_DIR")) as folder, patch.dict(
                os.environ, VOICELAYER_STATE_DIR=folder, VOICELAYER_STT_POLISH_FAST_START="1",
                VOICELAYER_STT_POLISH_WARMUP_MESSAGES=json.dumps(messages)):
            for stage in ("place", "constructor", "attach"):
                with self.subTest(stage=stage), patch.object(fast, "place", wraps=fast.place) as place, \
                        patch.object(fast, "FastStart") as constructor:
                    fault, error = {"place": (place, OSError), "constructor": (constructor, RuntimeError),
                                    "attach": (constructor.return_value.attach, KeyError)}[stage]
                    fault.side_effect = error
                    count, path, lines = self.launch("0.31.3", "0.32.0", begin=ahead.begin)
                    fault.assert_called_once()
                    self.assertEqual((count, path), (1, ["/fixture", "/other"]))
                    expected = ["copy-ahead installed"]
                    if stage == "attach":
                        expected.append("fast start unavailable")
                    self.assertEqual(lines, expected)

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
