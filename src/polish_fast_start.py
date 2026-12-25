"""Keeps the model's state after the fixed polish instructions from one server start to the next.

Every start reads the same 1,400 tokens of instructions, which takes most of the wait. This saves the
result once, in one file, and gives it to the first request after the next start. The file is only ever
made from the synthetic first request ("Warm up."), and only up to where that text begins. Anything
unexpected about the file means an ordinary start.
"""
from concurrent.futures import ThreadPoolExecutor
from copy import copy
import glob
import hashlib
import json
import math
import os
import shutil
import stat
import sys
import threading
import time

FORMAT = 1
NAME = "polish-fast-start.bin"
# The user message of requestPolishWarmupOverHttp() in stt-polish.ts. If the two ever differ, nothing is saved.
PROBE = "Raw Whisper text:\nWarm up.\n\nVoiceLayer cleaned text to fix:\nWarm up."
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
        files.append([entry.name, os.path.realpath(entry.path), info.st_size, info.st_mtime_ns])
    return {"format": FORMAT, "versions": list(versions), "chip": chip, "system": os.uname().release, "files": files}


def read(path):
    """The description and the state. Nothing in the file is looked at before its checksum matches."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > MAX_SIZE:
            raise Refused("not private")
        data = memoryview(file.read())
    body, seal = data[:-32], data[-32:]
    if hashlib.sha256(body).digest() != seal:
        raise Refused("damaged")
    end = 4 + int.from_bytes(body[:4], "big")
    return json.loads(bytes(body[4:end])), body[end:]


def write(path, head, chunks):
    """Moves a finished file into place, so a reader sees the old one or the new one."""
    if shutil.disk_usage(os.path.dirname(path)).free < MIN_FREE:
        raise Refused("less than 5 GiB free")
    # Left by servers that were stopped while writing. A second live writer only loses its turn.
    for old in glob.glob(glob.escape(path) + ".*"):
        os.unlink(old)
    private = f"{path}.{os.getpid()}"
    try:
        with os.fdopen(os.open(private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
            seal = hashlib.sha256()
            text = json.dumps(head).encode()
            for data in (len(text).to_bytes(4, "big"), text):
                seal.update(data)
                file.write(data)
            for data in chunks:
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
        path = place(os.environ)
        start = path and FastStart(path, versions, say)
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
    def __init__(self, path, versions, say):
        self.path, self.versions, self.say = path, versions, say
        self.models = []
        self.count = 0
        self.missed = self.busy = False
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

        utils._download = downloaded
        LRUPromptCache.fetch_nearest_cache = lambda cache, model, tokens: self.fetch(fetch, cache, model, tokens)
        server.ResponseGenerator._serve_single = lambda owner, item: self.serve(single, owner, item)

    def fetch(self, stock, cache, model, tokens):
        """Only the first request can start from the file. Later ones find the server's own cache."""
        saved, self.saved = self.saved, None
        if saved is not None:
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
        if tokens[:len(fixed)] != fixed or len(tokens) == len(fixed):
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
            layers[-1].state = state
        self.say("used")
        return layers, tokens[len(fixed):]

    def serve(self, single, owner, item):
        first = self.saved is not None
        self.count = len(owner.model_provider.model.layers)
        self.busy = True
        try:
            single(owner, item)
            if first and self.missed and self.known(owner.model_provider.model_key):
                self.keep(owner, *item[1:])
        finally:
            self.last = time.monotonic()
            self.busy = False

    def keep(self, owner, request, args):
        """Hands the state of the synthetic first request to a writer that waits for quiet."""
        try:
            message = request.messages[-1]
            if message["content"] != PROBE:
                return
            # The instructions end where another text would give another token.
            other = copy(request)
            other.messages = [*request.messages[:-1], {**message, "content": PROBE.replace("Warm up.", "-", 1)}]
            key, tokenizer = owner.model_provider.model_key, owner.model_provider.tokenizer
            tokens, changed = (owner._tokenize(tokenizer, r, args)[0] for r in (request, other))
            count = next(i for i, pair in enumerate(zip(tokens, changed)) if pair[0] != pair[1])
            entries = owner.prompt_cache._trie
            layers = entries.get(key, entries.search(key, tokens).longer).prompt_cache
            arrays = [array for layer in layers for array in (layer.keys, layer.values)]
            self.mx.eval(arrays)
            batch, heads, rows, width = arrays[0].shape
            if (batch != 1 or not 0 < count <= rows or arrays[0].dtype.size not in (2, 4) or any(type(layer) is not self.KVCache for layer in layers)
                    or any(a.shape != arrays[0].shape or a.dtype != arrays[0].dtype for a in arrays)):
                raise Refused("unknown cache")
            head = {"models": self.models, "tokens": tokens[:count], "shape": [1, heads, count, width], "kind": str(arrays[0].dtype).split(".")[-1]}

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
