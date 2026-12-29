"""Keeps the model's state after the fixed polish instructions from one server start to the next.

Every start reads the same 1,400 tokens of instructions, which takes most of the wait. This saves the
result once, in one file, and gives it to the first request after the next start. The daemon passes its
exact warm-up messages along. The file is only ever made from a first request that is this warm-up token
for token, and only up to where its text ("Warm up.") begins. Anything unexpected means an ordinary start.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import itertools
import json
import math
import mmap
import os
import re
import shutil
import stat
import sys
import threading
import time
from types import SimpleNamespace
import uuid

FORMAT = 2
NAME = "polish-fast-start.bin"
# Unfinished files of this module, and nothing else: writer's process ID, random part.
PRIVATE = re.compile(r"polish-fast-start\.(\d+)-[0-9a-f]{32}\.writing")
# The fields of the daemon's request. One with any other field, known or not, neither saves nor loads.
FIELDS = frozenset("model messages temperature seed top_p top_k max_tokens repetition_penalty stream stop".split())
MIN_FREE = 5 * 2**30
MAX_SIZE = 2**30
QUIET_SECONDS = 2


class Refused(ValueError):
    pass


def place(env):
    """The file's path, or None when switched off. A value that is not a yes is a no, as for copy-ahead."""
    if env.get("VOICELAYER_STT_POLISH_FAST_START", "").strip().lower() not in ("", "1", "true", "yes", "on"):
        return None
    folder = env.get("VOICELAYER_STATE_DIR", "").strip()
    if not folder:
        if env.get("VOICELAYER_TEST_ISOLATED") == "1":
            return None
        folder = os.path.join(env["HOME"], ".local/state/voicelayer")
    return os.path.join(folder, NAME)


def identity(folder, chip, versions):
    """Everything besides the instructions that the state depends on."""
    files = []
    for entry in sorted(os.scandir(folder), key=lambda entry: entry.name):
        info = entry.stat()
        # Downloaded models are links to files named by their checksum.
        files.append([entry.name, os.path.realpath(entry.path), info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino])
    return {"format": FORMAT, "versions": list(versions), "chip": chip, "system": os.uname().version, "files": files}


def read(path):
    """The description and the state. Nothing in the file is looked at before its checksum matches."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Refused("not private")
        if info.st_size > MAX_SIZE:
            raise Refused("over 1 GiB")
        # A mapping of its own goes back to the system when it is let go. Python would keep the memory of a bytes object.
        data = memoryview(mmap.mmap(-1, max(info.st_size, 1)))
        file.readinto(data)
    body, seal = data[:-32], data[-32:]
    if hashlib.sha256(body).digest() != seal:
        raise Refused("damaged")
    end = 4 + int.from_bytes(body[:4], "big")
    return json.loads(bytes(body[4:end])), body[end:]


def clear_unfinished(folder):
    """Removes what servers left that were stopped while writing, never a live writer's file."""
    for entry in list(os.scandir(folder)):
        name = PRIVATE.fullmatch(entry.name)
        if name and entry.is_file(follow_symlinks=False):
            try:
                os.kill(int(name[1]), 0)
            except ProcessLookupError:
                os.unlink(entry.path)
            except (OSError, OverflowError):
                pass


def write(path, head, chunks):
    """Moves a finished file into place, so a reader sees the old one or the new one."""
    folder = os.path.dirname(path)
    clear_unfinished(folder)
    if shutil.disk_usage(folder).free < MIN_FREE:
        raise Refused("less than 5 GiB free")
    private = os.path.join(folder, f"polish-fast-start.{os.getpid()}-{uuid.uuid4().hex}.writing")
    file = os.fdopen(os.open(private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")
    try:
        with file:
            seal = hashlib.sha256()
            text = json.dumps(head).encode()
            for data in itertools.chain((len(text).to_bytes(4, "big"), text), chunks):
                if file.tell() + len(data) + seal.digest_size > MAX_SIZE:
                    raise Refused("over 1 GiB")
                seal.update(data)
                file.write(data)
            file.write(seal.digest())
        os.replace(private, path)
    except BaseException:
        if os.path.exists(private):
            os.unlink(private)
        raise


def begin(versions):
    """Starts reading the file. Returns the step that hooks into MLX-LM once it is imported. Neither can fail."""
    def say(message):
        print(f"fast start {message}", file=sys.stderr, flush=True)

    try:
        path, messages = place(os.environ), os.environ.get("VOICELAYER_STT_POLISH_WARMUP_MESSAGES")
        start = path and messages and FastStart(path, versions, json.loads(messages), say)
    except Exception:
        start = None

    def attach():
        try:
            if start:
                start.attach()
        except Exception:
            say("unavailable")
    return attach


class FastStart:
    def __init__(self, path, versions, messages, say):
        self.path, self.versions, self.messages, self.say = path, versions, messages, say
        self.warmup, self.fixed = None, None
        self.models = []
        self.count = 0
        self.missed = self.exact = self.busy = False
        self.last = time.monotonic()
        # Read while Python loads the model.
        self.saved = ThreadPoolExecutor(1).submit(read, path)

    def attach(self):
        from mlx_lm import server, utils
        from mlx_lm.models.cache import KVCache, LRUPromptCache
        import mlx.core as mx
        self.mx, self.KVCache = mx, KVCache
        single, fetch, download = server.ResponseGenerator._serve_single, LRUPromptCache.fetch_nearest_cache, utils._download

        def downloaded(*args, **options):
            folder = download(*args, **options)
            # Every model this process loads, before its weights are read: a request can name another one.
            try:
                self.models.append(identity(folder, mx.device_info()["device_name"], self.versions))
            except Exception:
                self.models.append(None)
            return folder

        chat = server.APIHandler.handle_chat_completions

        def asked(handler):
            request = chat(handler)
            request._voicelayer_fields = frozenset(handler.body)
            return request

        server.APIHandler.handle_chat_completions = asked
        utils._download = downloaded
        LRUPromptCache.fetch_nearest_cache = lambda cache, model, tokens: self.fetch(fetch, cache, model, tokens)
        server.ResponseGenerator._serve_single = lambda owner, item: self.serve(single, owner, item)

    def fetch(self, stock, cache, model, tokens):
        """Only the first request can start from the file. Later ones find the server's own cache."""
        saved, self.saved = self.saved, None
        if saved is not None:
            self.exact = tokens == self.warmup
            try:
                return self.restore(*saved.result(), model, tokens)
            except Exception as error:
                self.missed = True
                reason = str(error) if type(error) is Refused else "none saved" if type(error) is FileNotFoundError else "unreadable"
                self.say(f"not used ({reason}), reading the instructions")
        return stock(cache, model, tokens)

    def known(self, model):
        path, adapter, draft = model
        return self.models and None not in self.models and adapter is None and draft is None

    def restore(self, head, body, model, tokens):
        fixed, shape, kind = (head[key] for key in ("tokens", "shape", "kind"))
        if not self.known(model) or head["models"] != self.models:
            raise Refused("made by another version")
        if fixed != self.fixed or tokens[:len(fixed)] != fixed or len(tokens) == len(fixed):
            raise Refused("other instructions")
        mx, kind = self.mx, getattr(self.mx, kind)
        size, raw = kind.size * math.prod(shape), {2: "H", 4: "I"}[kind.size]
        arrays = [mx.array(body[at:at+size].cast(raw, shape)).view(kind) for at in range(0, len(body), size)]
        mx.eval(arrays)
        if len(arrays) != 2 * self.count or shape[2] != len(fixed):
            raise ValueError()
        layers = []
        for state in zip(arrays[::2], arrays[1::2]):
            layers.append(self.KVCache())
            # As a prefill does it: the same room, which the rest of the prompt still fits in.
            layers[-1].update_and_fetch(*state)
        self.say("used")
        return layers, tokens[len(fixed):]

    def serve(self, single, owner, item):
        first = self.saved is not None
        self.count = len(owner.model_provider.model.layers)
        self.busy = True
        try:
            if first:
                self.expect(owner, item[1])
            single(owner, item)
            if first and self.missed and self.exact and self.known(owner.model_provider.model_key):
                self.keep(owner)
        finally:
            self.last = time.monotonic()
            self.busy = False

    def expect(self, owner, request):
        """The tokens of the daemon's own warm-up and of its instructions, with nothing taken from the request."""
        try:
            tokenizer = owner.model_provider.tokenizer
            if not tokenizer.has_chat_template or not request._voicelayer_fields <= FIELDS:
                return

            def tokens(text):
                system, user = self.messages
                messages = [dict(system), {**user, "content": user["content"].replace("Warm up.", text, 1)}]
                ours = SimpleNamespace(request_type="chat", messages=messages, tools=None, role_mapping=None)
                return owner._tokenize(tokenizer, ours, SimpleNamespace(chat_template_kwargs=None))[0]

            warmup, changed = tokens("Warm up."), tokens("-")
            # The instructions end where another text gives another token.
            self.fixed = warmup[:next(i for i, pair in enumerate(zip(warmup, changed)) if pair[0] != pair[1])]
            self.warmup = warmup
        except Exception:
            self.warmup, self.fixed = None, None

    def keep(self, owner):
        """Hands the state of the warm-up to a writer that waits for quiet."""
        try:
            count, key, entries = len(self.fixed), owner.model_provider.model_key, owner.prompt_cache._trie
            layers = entries.get(key, entries.search(key, self.warmup).longer).prompt_cache
            arrays = [array for layer in layers for array in (layer.keys, layer.values)]
            self.mx.eval(arrays)
            batch, heads, rows, width = arrays[0].shape
            if (batch != 1 or not 0 < count <= rows or arrays[0].dtype.size not in (2, 4) or any(type(layer) is not self.KVCache for layer in layers)
                    or any(a.shape != arrays[0].shape or a.dtype != arrays[0].dtype for a in arrays)):
                raise Refused("unknown cache")
            head = {"models": self.models, "tokens": self.fixed, "shape": [1, heads, count, width], "kind": str(arrays[0].dtype).split(".")[-1]}

            def chunks():
                # Reads the finished arrays in place: no model work, and nothing past the instructions.
                for array in arrays:
                    data = memoryview(array).cast("B")
                    for at in range(0, len(data), len(data) // heads):
                        self.wait()
                        yield data[at:at + arrays[0].dtype.size * count * width]

            threading.Thread(target=self.save, args=(head, chunks()), daemon=True).start()
        except Exception as error:
            self.not_saved(error)

    def not_saved(self, error):
        self.say(f"not saved ({error if type(error) is Refused else type(error).__name__})")

    def wait(self):
        while self.busy or time.monotonic() - self.last < QUIET_SECONDS:
            time.sleep(.1)

    def save(self, head, chunks):
        try:
            self.wait()
            write(self.path, head, chunks)
            self.say("saved for the next start")
        except Exception as error:
            self.not_saved(error)
