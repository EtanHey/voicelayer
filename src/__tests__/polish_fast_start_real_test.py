"""The installed MLX-LM server code with a tiny random model on the CPU, started again and again.

No download, no HTTP, no port and no user state. Run it with the interpreter
of mlx_lm.server. The caller skips it when that is not installed.
"""
import contextlib
import importlib
import io
import os
from pathlib import Path
from queue import Queue
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import mlx.core as mx
mx.set_default_device(mx.cpu)
from mlx_lm import server, utils
from mlx_lm.models import qwen3
from mlx_lm.models.cache import KVCache, LRUPromptCache
from mlx_lm.tokenizer_utils import BPEStreamingDetokenizer, TokenizerWrapper

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import polish_copy_ahead as ahead
import polish_fast_start as fast

importlib.import_module("mlx_lm.generate").wired_limit = lambda *args: contextlib.nullcontext()
ALPHABET = sorted(set(map(chr, range(32, 127))) | set("\nשלום"))
SYSTEM = "You are a dictation finalizer. " * 12
TAKE = "Raw Whisper text:\n{0}\n\nVoiceLayer cleaned text to fix:\n{0}"
SECRET = "so um the parrot sings at noon"
PROBE = TAKE.format("Warm up.")
TAKES = SECRET, "שלום parrot", "1 2 3"
VERSIONS = "0.31.3", "0.32.0"
# The fields of the daemon's request. polish-fast-start.test.ts compares the module's list with a real one.
FIELDS = dict(model="tiny", temperature=0, seed=0, top_p=1, top_k=0, max_tokens=1, repetition_penalty=0, stream=False, stop=[])


def chat(content, system=SYSTEM):
    return [{"role": "system", "content": system}, {"role": "user", "content": content}]


class Letters:
    """One character per token."""
    vocab = {c: i for i, c in enumerate(ALPHABET)}
    eos_token_id = len(ALPHABET)
    chat_template = "letters"
    clean_up_tokenization_spaces = False

    def get_vocab(self):
        return self.vocab

    def encode(self, text, add_special_tokens=False):
        return [self.vocab[c] for c in text]


def tiny_model(kind=mx.bfloat16):
    mx.random.seed(7)
    model = qwen3.Model(qwen3.ModelArgs(
        model_type="qwen3", hidden_size=32, num_hidden_layers=2, intermediate_size=64, num_attention_heads=4,
        rms_norm_eps=1e-6, vocab_size=len(ALPHABET) + 1, num_key_value_heads=2, max_position_embeddings=2048,
        rope_theta=10000.0, head_dim=8, tie_word_embeddings=False))
    model.set_dtype(kind)
    model.lm_head.weight = model.lm_head.weight * 400
    mx.eval(model.parameters())
    return model


class Start:
    """One server process: fresh hooks, an empty prompt cache, the same model."""
    def __init__(self, test, copy_ahead=True, warmup=chat(PROBE)):
        self.test, self.lines, self.prefilled = test, [], []
        self.undo = [(where, name, getattr(where, name)) for where, name in (
            (server.ResponseGenerator, "_serve_single"), (LRUPromptCache, "fetch_nearest_cache"), (utils, "_download"),
            (server.APIHandler, "handle_chat_completions"), (BPEStreamingDetokenizer, "__init__"),
            (importlib.import_module("mlx_lm.generate"), "generate_step"))]
        self.start = fast.FastStart(test.path, VERSIONS, warmup, self.lines.append)
        if copy_ahead:
            ahead.install()
        self.start.attach()
        utils._download(str(test.model_folder))
        tokenizer = TokenizerWrapper(Letters(), BPEStreamingDetokenizer)
        machine = SimpleNamespace(make_state=lambda: None, match=lambda state, token: (None, None, "normal"))
        self.owner = SimpleNamespace(
            model_provider=SimpleNamespace(model=test.model, tokenizer=tokenizer, draft_model=None, model_key=("tiny", None, None)),
            prompt_cache=LRUPromptCache(max_size=1), _is_distributed=False, cli_args=SimpleNamespace(prefill_step_size=2048),
            _log_cache_stats=lambda: None, _make_state_machine=lambda *a, **kw: (machine, {}),
            _tokenize=self.tokenize)

    @staticmethod
    def tokenize(tokenizer, request, args):
        text = request.prompt if request.request_type == "text" else "".join(
            [str(part) for part in (request.tools, args.chat_template_kwargs) if part] + [m["role"][0] + m["content"] + "\n" for m in request.messages])
        return Letters().encode(text), None, None, None

    def __enter__(self):
        return self

    def __exit__(self, *error):
        for where, name, value in self.undo:
            setattr(where, name, value)

    def ask(self, content, limit=24, system=SYSTEM, messages=None, kind="chat", **more):
        """Every token of the reply with its score."""
        # The server's own step from the body to the request, with the hooks on it.
        handler = SimpleNamespace(stream=False, body={**FIELDS, "messages": messages or chat(content, system), "prompt": content, **more})
        if kind == "chat":
            del handler.body["prompt"]
        request = getattr(server.APIHandler, f"handle_{kind}_completions")(handler)
        args = SimpleNamespace(
            chat_template_kwargs=more.get("chat_template_kwargs"),
            seed=0, max_tokens=limit, stop_words=[], num_draft_tokens=0, top_logprobs=0,
            sampling=SimpleNamespace(temperature=0, top_p=1.0, top_k=0, min_p=0.0, xtc_probability=0.0, xtc_threshold=0.0),
            logits=SimpleNamespace(logit_bias=None, repetition_penalty=0.0, repetition_context_size=20, presence_penalty=0.0,
                                   presence_context_size=20, frequency_penalty=0.0, frequency_context_size=20))
        queue = Queue()
        with contextlib.redirect_stderr(io.StringIO()):
            server.ResponseGenerator._serve_single(self.owner, (queue, request, args))
        messages = [queue.get_nowait() for _ in range(queue.qsize())]
        self.test.assertEqual([m for m in messages if isinstance(m, Exception)], [])
        context = [m for m in messages if isinstance(m, server.GenerationContext)][0]
        self.prefilled.append(len(context.prompt) - context.prompt_cache_count)
        return [(m.token, m.logprob) for m in messages if isinstance(m, server.Response)]

    @contextlib.contextmanager
    def saving_nothing(self):
        """The writer is never even started."""
        with patch.object(threading, "Thread") as writer:
            yield
        writer.assert_not_called()

    def settled(self):
        """The writer's last word."""
        until = time.monotonic() + 10
        while time.monotonic() < until:
            if self.lines and self.lines[-1].startswith(("saved", "not saved")):
                return self.lines[-1]
            time.sleep(.01)
        self.test.fail(f"the writer never finished: {self.lines}")


class FastStarts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = tiny_model()

    def setUp(self):
        roomy = patch.object(fast.shutil, "disk_usage", return_value=SimpleNamespace(free=8 << 30))
        roomy.start()
        self.addCleanup(roomy.stop)
        folder = tempfile.TemporaryDirectory(dir=os.environ.get("VOICELAYER_STATE_DIR"))
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.path = os.path.join(self.folder, fast.NAME)
        self.model_folder = Path(self.folder, "model")
        self.model_folder.mkdir()
        (self.model_folder / "model.safetensors").write_bytes(b"weights")
        quiet = patch.object(fast, "QUIET_SECONDS", 0)
        quiet.start()
        self.addCleanup(quiet.stop)

    def save(self):
        with Start(self) as one:
            one.ask(PROBE, 1)
            self.assertEqual(one.settled(), "saved for the next start")
            return one.prefilled[0]

    def replies(self, copy_ahead=True, probe=True):
        with Start(self, copy_ahead) as one:
            if probe:
                one.ask(PROBE, 1)
            return [one.ask(TAKE.format(text)) for text in TAKES], one.prefilled, one.lines

    def test_the_next_start_reads_only_what_follows_the_instructions(self):
        ways = [(copy_ahead, probe) for copy_ahead in (True, False) for probe in (True, False)]
        with patch.object(fast, "write"):
            slow = {way: self.replies(*way) for way in ways}
        whole = self.save()
        fixed = len("s" + SYSTEM + "\nuRaw Whisper text:\n")
        for way in ways:
            with self.subTest(copy_ahead=way[0], probe=way[1]):
                (said, before, _), (now, after, lines) = slow[way], self.replies(*way)
                self.assertEqual(lines, ["used"])
                self.assertEqual(before[0] - after[0], fixed)
                self.assertEqual(after[1:], before[1:])
                self.assertEqual([[token for token, _ in reply] for reply in now], [[token for token, _ in reply] for reply in said])
                if way[1]:
                    # The file holds the very bits this start would have computed, so every score is equal too.
                    self.assertEqual(now, said)
                    self.assertEqual(after[0], whole - fixed)

    def test_the_state_takes_no_more_room_than_after_an_ordinary_start(self):
        def rooms():
            with Start(self) as one:
                one.ask(PROBE, 1)
                key = one.owner.model_provider.model_key
                entries = one.owner.prompt_cache._trie
                layers = entries.get(key, entries.search(key, Start.tokenize(None, SimpleNamespace(
                    request_type="chat", tools=None, messages=chat(PROBE)), SimpleNamespace(chat_template_kwargs=None))[0]).longer).prompt_cache
                return one.lines[0], [(layer.keys.shape, layer.values.shape) for layer in layers]

        with patch.object(fast, "write"):
            slow = rooms()
        self.save()
        now = rooms()
        self.assertEqual((slow[0][:8], now[0]), ("not used", "used"))
        self.assertEqual(now[1], slow[1])

    def test_the_file_has_the_instructions_and_nothing_else(self):
        self.save()
        head, body = fast.read(self.path)
        text = "".join(ALPHABET[i] for i in head["tokens"])
        self.assertEqual(text, "s" + SYSTEM + "\nuRaw Whisper text:\n")
        self.assertEqual(head["shape"], [1, 2, len(text), 8])
        size = 2 * 2 * len(text) * 8
        self.assertEqual(len(body), 4 * size)
        # A model that was only ever shown the instructions ends in the same state.
        cache = [KVCache() for _ in self.model.layers]
        self.model(mx.array([head["tokens"]]), cache=cache)
        for i, array in enumerate(array for layer in cache for array in layer.state):
            saved = mx.array(body[i * size:(i + 1) * size].cast("H", head["shape"])).view(mx.bfloat16)
            self.assertTrue(mx.allclose(saved.astype(mx.float32), array.astype(mx.float32), atol=.05, rtol=.05).item())

    def test_a_take_is_never_the_source(self):
        # The first request is a take: this process saves nothing, not even after a synthetic request.
        with Start(self) as one:
            for content in (TAKE.format(SECRET), PROBE, TAKE.format(SECRET)):
                one.ask(content, 1)
            time.sleep(.3)
            self.assertEqual(one.lines, ["not used (none saved), reading the instructions"])
        self.assertEqual(os.listdir(self.folder), ["model"])
        # A take that comes before the writing changes nothing in the file.
        self.save()
        clean = Path(self.path).read_bytes()
        os.unlink(self.path)
        with patch.object(fast, "QUIET_SECONDS", .5), Start(self) as one:
            one.ask(PROBE, 1)
            one.ask(TAKE.format(SECRET))
            self.assertEqual(os.listdir(self.folder), ["model"])
            one.settled()
        self.assertEqual(Path(self.path).read_bytes(), clean)

    def test_only_the_exact_warm_up_is_the_source(self):
        system, probe = chat(PROBE)
        earlier = [{"role": "user", "content": SECRET}, {"role": "assistant", "content": "Yes."}]
        cases = {
            "another system text": dict(system=SYSTEM.replace("finalizer", "translator", 1)),
            "more system text": dict(system=SYSTEM + SECRET),
            "an earlier turn": dict(messages=[system, *earlier, probe]),
            "an earlier turn first": dict(messages=[*earlier, system, probe]),
            "a second system message": dict(messages=[system, {"role": "system", "content": SECRET}, probe]),
            "no system message": dict(messages=[probe]),
            "another role": dict(messages=[system, {**probe, "role": "tool"}]),
            "a turn after it": dict(messages=[system, probe, *earlier]),
            "tools": dict(tools=[SECRET]),
            "a template setting": dict(chat_template_kwargs={"more": SECRET}),
            "plain text": dict(kind="text"),
            "a dictation": dict(content=TAKE.format(SECRET)),
            "a dictation that starts like it": dict(content=TAKE.format("Warm up. " + SECRET)),
        }
        for name, first in cases.items():
            with self.subTest(name), Start(self) as one:
                with one.saving_nothing():
                    one.ask(**{"content": PROBE, "limit": 1, **first})
                    one.ask(PROBE, 1)
                self.assertEqual(one.lines, ["not used (none saved), reading the instructions"])

    def test_a_request_with_more_fields_than_the_daemons_neither_saves_nor_loads(self):
        # Even where the tokens come out the same: a field nobody knows may shape the prompt in a later version.
        fields = dict(role_mapping={"user": SECRET}, tools=[], chat_template_kwargs={}, adapters=None, draft_model="other", never_heard_of=1)
        for name, value in fields.items():
            with self.subTest(name, file="none"), Start(self) as one:
                with one.saving_nothing():
                    one.ask(PROBE, 1, **{name: value})
                self.assertEqual(one.lines, ["not used (none saved), reading the instructions"])
        self.save()
        for name, value in fields.items():
            with self.subTest(name, file="saved"), Start(self) as one:
                with one.saving_nothing():
                    one.ask(PROBE, 1, **{name: value})
                self.assertEqual(one.lines, ["not used (other instructions), reading the instructions"])

    def test_a_tokenizer_without_a_chat_template_neither_saves_nor_loads(self):
        def plain(tokenizer, request, args):
            return Letters().encode(server.convert_chat(request.messages, request.role_mapping)), None, None, None

        mapping = {"system": "", "user": SECRET, "stop": "\n"}
        with patch.object(Letters, "chat_template", None):
            for more in ({}, {"role_mapping": mapping}):
                with self.subTest(**more), Start(self) as one:
                    one.owner._tokenize = plain
                    with one.saving_nothing():
                        one.ask(PROBE, 1, **more)
                    self.assertEqual(one.lines, ["not used (none saved), reading the instructions"])
        self.save()
        with patch.object(Letters, "chat_template", None), Start(self) as one:
            with one.saving_nothing():
                one.ask(PROBE, 1)
            self.assertEqual(one.lines, ["not used (other instructions), reading the instructions"])

    def test_a_file_made_from_other_messages_is_never_used(self):
        # A right checksum, this very model, and tokens the request really starts with.
        system, probe = chat(PROBE)
        longer = [system, {"role": "user", "content": SECRET}, {"role": "assistant", "content": "Yes."}, probe]

        def tokens(messages):
            return Start.tokenize(None, SimpleNamespace(request_type="chat", tools=None, messages=messages), SimpleNamespace(chat_template_kwargs=None))[0]

        for messages, warmup in ((longer, [system, {"role": "user", "content": SECRET + "Warm up."}]), (chat(PROBE), [system, {"role": "user", "content": "Raw Warm up."}])):
            with self.subTest(warmup[1]["content"]):
                with Start(self, warmup=warmup) as one:
                    one.ask("", 1, messages=warmup)
                    self.assertEqual(one.settled(), "saved for the next start")
                saved = fast.read(self.path)[0]["tokens"]
                self.assertEqual(tokens(messages)[:len(saved)], saved)
                with patch.object(fast, "write"), Start(self) as one:
                    one.ask("", 1, messages=messages)
                    self.assertEqual(one.lines[0], "not used (other instructions), reading the instructions")

    def test_without_usable_warm_up_messages_nothing_is_saved_or_used(self):
        self.save()
        for warmup in ([], chat(PROBE)[1:], [1, 2], "text", None, chat("no such words")):
            with self.subTest(str(warmup)[:20]), Start(self, warmup=warmup) as one:
                with one.saving_nothing():
                    one.ask(PROBE, 1)
                self.assertEqual(one.lines, ["not used (other instructions), reading the instructions"])

    def test_one_server_saves_once(self):
        with Start(self) as one:
            for content in (PROBE, TAKE.format(SECRET), PROBE):
                one.ask(content, 1)
                one.settled()
            time.sleep(.2)
            self.assertEqual(one.lines[1:], ["saved for the next start"])

    def test_writing_stops_while_a_request_runs(self):
        written, held, write = [], [], fast.write

        def watched(path, head, chunks):
            def each():
                for chunk in chunks:
                    written.append(one.start.busy)
                    if len(written) == 3:
                        one.start.busy = True
                        timer.start()
                    yield chunk
            write(path, head, each())

        def finish():
            held.append(len(written))
            one.start.busy = False

        timer = threading.Timer(.4, finish)
        with patch.object(fast, "write", watched), Start(self) as one:
            one.ask(PROBE, 1)
            self.assertEqual(one.settled(), "saved for the next start")
        self.assertEqual(held, [3])
        self.assertEqual(written, [False] * 8)

    def test_a_file_that_does_not_fit_is_refused_and_replaced(self):
        self.save()
        good = Path(self.path).read_bytes()
        gold = self.replies()[0]

        def head(cut=0, model=None, **changes):
            description, body = fast.read(self.path)
            description["models"][0].update(model or {})
            fast.write(self.path, {**description, **changes}, [bytes(body[:len(body) - cut])])

        def flip(at):
            Path(self.path).write_bytes(good[:at] + bytes([good[at] ^ 1]) + good[at + 1:])

        aside = tempfile.TemporaryDirectory(dir=os.environ.get("VOICELAYER_STATE_DIR"))
        self.addCleanup(aside.cleanup)

        def link():
            os.rename(self.path, os.path.join(aside.name, "moved"))
            os.symlink(os.path.join(aside.name, "moved"), self.path)

        version, damaged, unreadable = "made by another version", "damaged", "unreadable"
        cases = {
            "missing": (lambda: os.unlink(self.path), "none saved"),
            "empty": (lambda: Path(self.path).write_bytes(b""), damaged),
            "cut": (lambda: Path(self.path).write_bytes(good[:-9]), damaged),
            "bit in the head": (lambda: flip(9), damaged),
            "bit in the state": (lambda: flip(len(good) // 2), damaged),
            "bit in the checksum": (lambda: flip(len(good) - 1), damaged),
            "garbage": (lambda: Path(self.path).write_bytes(b"garbage" * 700), damaged),
            "rights": (lambda: os.chmod(self.path, 0o644), "not private"),
            "link": (link, unreadable),
            # From here on the checksum is right.
            "format": (lambda: head(model={"format": fast.FORMAT + 1}), version),
            "old format": (lambda: head(model={"format": 1}), version),
            "mlx": (lambda: head(model={"versions": ["0.31.3", "0.31.2"]}), version),
            "mlx-lm": (lambda: head(model={"versions": ["0.31.2", "0.32.0"]}), version),
            "chip": (lambda: head(model={"chip": "another chip"}), version),
            "system": (lambda: head(model={"system": "another system"}), version),
            "unknown entry": (lambda: head(model={"more": 1}), version),
            "instructions": (lambda: head(tokens=[1, 2, 3]), "other instructions"),
            "no such number type": (lambda: head(kind="nothing"), unreadable),
            "shape": (lambda: head(shape=[1, 2, 3, 8, 9]), unreadable),
            "other length": (lambda: head(shape=[1, 1, 2 * len(fast.read(self.path)[0]["tokens"]), 8]), unreadable),
            "short state": (lambda: head(cut=1), unreadable),
            "layer missing": (lambda: head(cut=len(fast.read(self.path)[1]) // 2), unreadable),
            "model": (lambda: (self.model_folder / "model.safetensors").write_bytes(b"other weights"), version),
        }
        for name, (spoil, reason) in cases.items():
            with self.subTest(name):
                spoil()
                with Start(self) as one:
                    one.ask(PROBE, 1)
                    self.assertEqual(one.lines[0], f"not used ({reason}), reading the instructions")
                    self.assertEqual([one.ask(TAKE.format(text)) for text in TAKES], gold)
                    self.assertEqual(one.settled(), "saved for the next start")
                self.assertEqual(sorted(os.listdir(self.folder)), ["model", fast.NAME])
                said, _, lines = self.replies()
                self.assertEqual((said, lines), (gold, ["used"]))

    def test_other_instructions_start_slow_and_right(self):
        other = SYSTEM.replace("finalizer", "translator", 1)
        with Start(self) as one:
            gold = one.ask(TAKE.format(SECRET), system=other)
        self.save()
        with Start(self) as one:
            self.assertEqual(one.ask(TAKE.format(SECRET), system=other), gold)
            self.assertEqual(one.lines, ["not used (other instructions), reading the instructions"])
            self.assertGreater(one.prefilled[0], len(other))

    def test_another_model_never_gets_this_state(self):
        # The same tokenizer and shapes, other weights: only the identity can tell.
        self.save()
        other = self.model_folder.parent / "other"
        other.mkdir()
        (other / "model.safetensors").write_bytes(b"weights")
        reason = "not used (made by another version), reading the instructions"
        for key, folder in ((("other", None, None), other), (("tiny", "adapter", None), None), (("tiny", None, "draft"), None)):
            with self.subTest(key), patch.object(fast, "write"), Start(self) as one:
                if folder:
                    utils._download(str(folder))
                one.owner.model_provider.model_key = key
                one.ask(TAKE.format(SECRET))
                self.assertEqual(one.lines, [reason])

    def test_other_number_types(self):
        for kind in (mx.float16, mx.float32):
            with self.subTest(str(kind)), patch.object(FastStarts, "model", tiny_model(kind)):
                with patch.object(fast, "write"):
                    gold = self.replies()[0]
                self.save()
                self.assertEqual(self.replies()[::2], (gold, ["used"]))
                os.unlink(self.path)

    def test_a_model_that_cannot_be_described_is_never_saved(self):
        with patch.object(fast, "identity", side_effect=OSError), Start(self) as one:
            one.ask(PROBE, 1)
            time.sleep(.2)
            self.assertEqual(one.lines, ["not used (none saved), reading the instructions"])
        self.assertEqual(os.listdir(self.folder), ["model"])


if __name__ == "__main__":
    unittest.main()
