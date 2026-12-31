"""Copy-ahead greedy decoding for VoiceLayer's installed mlx_lm.server."""
from contextvars import ContextVar
import ast
from copy import copy, deepcopy
import select
import importlib
import importlib.metadata
import importlib.util
import math
import os
import hmac
import io
import json
import sys
import threading
import platform
import time

try:
    from polish_fast_start import begin
except ImportError:  # Python was told not to look beside the script.
    def begin(versions):
        return lambda: None

# MLX-LM and MLX pairs, each checked token for token against stock generation.
# Any other pair may score words differently, so it turns the whole feature off.
CHECKED = ("0.31.3", "0.31.2"), ("0.31.3", "0.32.0")


def propose(source, output, cursor, width):
    """Follow the longest matching suffix, preferring nearby repeated phrases."""
    cursor = min(cursor, len(source))
    for n in range(min(8, len(output)), 0, -1):
        suffix = output[-n:]
        ends = [i for i in range(n, len(source) + 1) if source[i-n:i] == suffix]
        if ends:
            cursor = min(ends, key=lambda i: abs(i - cursor))
            break
    else:
        if output:
            return cursor, []
    return cursor, source[cursor:cursor+width]


def verify(draft, winners):
    # Row i predicts draft[i] only if every earlier input was right. The
    # first disagreement (or the extra row after a perfect match) is usable.
    if len(winners) != len(draft) + 1:
        raise ValueError()
    for i, token in enumerate(draft):
        if winners[i] != token:
            return winners[:i+1]
    return winners


def prefix(cache, end):
    """KVCache appends past offset. Share its arrays but publish independent cursors."""
    result = [copy(layer) for layer in cache]
    for layer in result:
        excess = layer.offset - end
        if excess < 0 or (excess and layer.trim(excess) != excess) or layer.offset != end:
            raise ValueError()
    return result


def say(message):
    # The daemon adds its own [voicelayer-polish] prefix to piped stderr.
    print(f"copy-ahead {message}", file=sys.stderr, flush=True)


def fallback():
    say("unavailable, using stock generation")


# Never forward a partial speculative reply. The server catches exceptions
# in _serve_single and puts them on the reply queue before any LRU insertion.
class RetryStock(Exception):
    pass


def require_margin(gap):
    if not math.isfinite(gap) or gap < 2.0:
        raise RetryStock()


def decode(source, prompt, cache, limit, eos, forward):
    """Only check rows that can be emitted, including the correction or bonus."""
    end = cache[0].offset
    output = []
    cursor = 0
    pending = None
    inputs = prompt
    while True:
        history = output if pending is None else output + [pending[0]]
        remaining = limit - len(history)
        terminal = pending is not None and (remaining == 0 or pending[0] in eos)
        pos, draft = (cursor, []) if terminal else propose(
            source, history, cursor, min(31, remaining - 1)
        )
        # The working cache may contain unverified rows. Only publish
        # prefixes of it, never the working cursors themselves.
        work = [copy(layer) for layer in cache]
        winners, rows, gaps = forward(inputs, draft, work, terminal)
        end += len(inputs)
        if any(layer.offset != end + len(draft) for layer in work):
            raise ValueError()
        # The previous correction/bonus wasn't a model input until now.
        # Feeding it with this draft avoids a separate call between blocks.
        cache[:] = prefix(work, end)
        if pending is not None:
            output.append(pending[0])
            yield pending
            if terminal:
                return
        tokens = verify(draft, winners)
        if len(rows) != len(winners) or len(gaps) != len(winners):
            raise ValueError()
        cursor = pos + len(tokens)
        for i, token in enumerate(tokens[:-1]):
            require_margin(gaps[i])
            row = rows[i]
            end += 1
            cache[:] = prefix(work, end)
            output.append(token)
            yield token, row
            if token in eos:
                return
        require_margin(gaps[len(tokens)-1])
        pending = tokens[-1], rows[len(tokens)-1]
        inputs = [tokens[-1]]


def prefill(mx, model, cache, inputs, step, progress):
    done = 0
    while len(inputs) - done > 1:
        n = min(step, len(inputs) - done - 1)
        check_connection()
        model(mx.array([inputs[done:done+n]], dtype=mx.uint32), cache=cache)
        mx.eval([layer.state for layer in cache])
        done += n
        progress(done, len(inputs))
        mx.clear_cache()
    return inputs[done:]


class Disconnected(Exception):
    pass


pause_socket = ContextVar("pause_socket", default=None)


def check_connection():
    sock = pause_socket.get()
    # Dedicated HTTP connection. EOF, reset or a closed descriptor ends this job.
    if sock is not None:
        try:
            if not select.select([sock], [], [], 0)[0]:
                return
        except (ValueError, OSError):
            pass
        raise Disconnected()


def pause_request(run, owner, item):
    sock = getattr(item[1], "_pause_socket", None)
    if sock is None:
        return run(owner, item)
    # A shorter/exact prefix normally consumes the LRU entry. Borrow a private
    # copy instead, and never evict the last real request, even on completion.
    worker = copy(owner)
    cache = worker.prompt_cache = copy(owner.prompt_cache)
    cache._extract = lambda model, tokens: deepcopy(cache._get(model, tokens))
    cache.insert_cache = lambda *args: None
    token = pause_socket.set(sock)
    try:
        return run(worker, item)
    finally:
        pause_socket.reset(token)


def generate(mx, gen, source, eos, prompt, model, options):
    cache = options["prompt_cache"]
    limit = options["max_tokens"]
    progress = options["prompt_progress_callback"]
    step = options["prefill_step_size"]
    first = True

    def forward(inputs, draft, work, terminal):
        nonlocal first
        with mx.stream(gen.generation_stream):
            if first:
                progress(0, len(inputs))
                inputs = prefill(mx, model, work, inputs, step, progress)
            check_connection()
            logits = model(mx.array([inputs + draft], dtype=mx.uint32), cache=work)
            if terminal:
                mx.async_eval([layer.state for layer in work])
                return [], [], []
            if logits.shape != (1, len(inputs) + len(draft), model.args.vocab_size):
                raise ValueError()
            logits = logits[0, -1-len(draft):]
            rows = logits - mx.logsumexp(logits, axis=-1, keepdims=True)
            winners = mx.argmax(rows, axis=-1)
            top = mx.topk(rows, 2, axis=-1)
            mx.eval(winners, rows, top)
            if first:
                progress(len(prompt), len(prompt))
                first = False
            # topk does not promise a sorted result.
            gaps = [abs(a - b) for a, b in top.tolist()]
            return winners.tolist(), rows, gaps

    try:
        yield from decode(source, prompt.tolist(), cache, limit, eos, forward)
    except (RetryStock, Disconnected):
        raise
    except Exception as error:
        fallback()
        raise RetryStock() from error


def request_source(owner, item):
    _, request, args = item
    provider = owner.model_provider
    if (getattr(request, "_voicelayer_stream", None) is not False
            or type(args.seed) is not int or args.sampling.temperature != 0 or args.max_tokens <= 1
            or request.request_type != "chat" or provider.draft_model is not None
            or owner._is_distributed):
        return None
    content = request.messages[-1]["content"]
    marker = "\nVoiceLayer cleaned text to fix:\n"
    if not isinstance(content, str):
        raise ValueError()
    if marker not in content:
        return None
    tokenizer = provider.tokenizer
    ids = tokenizer.encode(content.rsplit(marker, 1)[1], add_special_tokens=False)
    if not isinstance(ids, list) or not ids or not all(type(i) is int for i in ids):
        raise ValueError()
    return ids, tokenizer.eos_token_ids


current = ContextVar("polish_source", default=None)


class BufferedReply:
    """Hold compact server responses, not full vocabulary tensors."""
    def __init__(self, client, settle):
        self.client = client
        self.settle = settle
        self.messages = []
        self.retry = False

    def put(self, message):
        if isinstance(message, Exception):
            self.messages.clear()
            if isinstance(message, RetryStock):
                self.retry = True
            else:
                self.client.put(message)
                if isinstance(message, Disconnected):
                    self.settle()
            return
        self.messages.append(message)
        if message is None:
            self.settle()
            for packet in self.messages:
                self.client.put(packet)
            self.messages.clear()


def serve_single(single, owner, item, settle):
    try:
        source = request_source(owner, item)
    except Exception:
        fallback()
        source = None
    if source is None:
        return single(owner, item)

    queue, request, args = item
    reply = BufferedReply(queue, settle)
    token = current.set(source)
    try:
        single(owner, (reply, request, args))
    finally:
        current.reset(token)
    if reply.retry:
        say("replaying this reply with stock generation")
        settle()
        # fetch_nearest_cache returned a private copy. The failed attempt
        # never inserted it. Stock now reconstructs the prompt from the
        # untouched LRU and starts at output token zero with a fresh sampler.
        single(owner, item)


def serve_request(single, owner, item, settle):
    try:
        return pause_request(lambda worker, job: serve_single(single, worker, job, settle), owner, item)
    finally:
        # A request holds its own copy of the saved prompt until it returns, after
        # the reply has left. Hand that back too, or each early start leaves one.
        settle()


def share_table(detokenizer):
    """MLX-LM 0.31.3 rebuilds its id-to-text table for every request.

    The table is only read after it is built, so one tokenizer needs it once.
    """
    build = detokenizer.__init__
    shared = None

    def init(self, tokenizer):
        nonlocal shared
        if shared is None or shared[0] is not tokenizer:
            build(self, tokenizer)
            shared = tokenizer, self.clean_spaces, self.tokenmap
        else:
            _, self.clean_spaces, self.tokenmap = shared
            self.reset()

    detokenizer.__init__ = init


def install_hold(generator, mx):
    """MLX-LM 0.31.3 runs all three methods on its generation thread."""
    recovery = os.environ.pop("VOICELAYER_POLISH_PRESSURE_RECOVERY", "") == "1"
    generate_loop = generator._generate
    single = generator._serve_single
    take = generator._next_request

    def release(owner):
        # server.main sets the entire recommended working set at startup.
        # Restoring that value here would rewire the model on expiry.
        if owner._hold_until:
            mx.set_wired_limit(0)
            owner._hold_until = 0

    def disable(owner):
        if owner._hold_failed:
            return  # Subsequent idle waits retry release once each.
        owner._hold_failed = True
        say("memory hold unavailable")
        try:
            release(owner)
        except Exception:
            pass

    def loop(owner):
        owner._hold_until = 0
        owner._hold_limit = None
        owner._hold_failed = owner._is_distributed
        try:
            return generate_loop(owner)
        finally:
            try:
                release(owner)
            except Exception:
                disable(owner)

    def serve(owner, item):
        result = single(owner, item)
        # The first prompt sizes the hold. Later one-token probes aren't takes.
        if owner._hold_failed or (owner._hold_limit is not None and item[2].max_tokens == 1):
            return result
        try:
            if owner._hold_limit is None:
                # Drop unused warm-up buffers before MLX shrinks the set.
                mx.clear_cache()
                cap = mx.device_info()["max_recommended_working_set_size"] // 8
                active = mx.get_active_memory()
                if min(active, cap) <= 0:
                    raise ValueError()
                owner._hold_limit = min(active + (64 << 20), cap)
                if recovery and item[2].max_tokens == 1:
                    # Drop server.main's startup wiring. Mark it pending first
                    # so a failed reset follows the usual idle release retries.
                    owner._hold_until = -1
                    release(owner)
                    return result
            if not owner._hold_until:
                mx.set_wired_limit(owner._hold_limit)
            owner._hold_until = time.monotonic() + 600
        except Exception:
            disable(owner)
        return result

    def wait(owner, timeout=None):
        # None is a nonblocking check within a live batch. Only replace
        # the idle queue wait. A put wakes it immediately, even at expiry.
        if timeout is None or not owner._hold_until:
            return take(owner, timeout)
        delay = .5 if owner._hold_failed else max(0, min(.5, owner._hold_until - time.monotonic()))
        item = take(owner, delay)
        if item is None and not owner._stop and owner.requests.empty():
            try:
                if owner._hold_failed or time.monotonic() >= owner._hold_until:
                    release(owner)
                else:
                    mx.eval(mx.array([1]) + 1)
            except Exception:
                disable(owner)
        return item

    generator._generate = loop
    generator._serve_single = serve
    generator._next_request = wait


def install(hold=False):
    from mlx_lm import server
    from mlx_lm.models.cache import KVCache
    from mlx_lm.models.qwen3 import Model
    from mlx_lm.tokenizer_utils import BPEStreamingDetokenizer
    import mlx.core as mx
    gen = importlib.import_module("mlx_lm.generate")
    single = server.ResponseGenerator._serve_single
    standard = gen.generate_step
    chat = server.APIHandler.handle_chat_completions

    def chat_request(handler):
        request = chat(handler)
        # MLX-LM 0.31.3 otherwise leaves this flag on the HTTP thread.
        request._voicelayer_stream = getattr(handler, "stream", None)
        if getattr(handler, "headers", {}).get("X-VoiceLayer-Pause") == "1":
            request._pause_socket = handler.connection
        return request

    def settle():
        # MLX keeps the wide passes' buffers for reuse. The daemon measures this
        # process shortly after a reply and restarts it past a limit, so hand
        # them back before the reply leaves. macOS counts them for some 20 ms more.
        try:
            mx.clear_cache()
        except Exception:
            pass

    def serve(owner, item):
        return serve_request(single, owner, item, settle)

    def step(prompt, model, **options):
        source = current.get()
        if source is not None:
            try:
                cache = options["prompt_cache"]
                if (options.keys() == {"max_tokens", "sampler", "logits_processors",
                                       "prompt_cache", "prefill_step_size", "prompt_progress_callback"}
                        and not options["logits_processors"] and type(model) is Model
                        and type(options["max_tokens"]) is int and options["max_tokens"] > 1
                        and isinstance(prompt, mx.array) and prompt.ndim == 1 and prompt.size > 0
                        and options["prefill_step_size"] > 0 and callable(options["prompt_progress_callback"])
                        and type(cache) is list and cache and len(cache) == len(model.layers)
                        and all(type(c) is KVCache and c.offset == cache[0].offset for c in cache)):
                    return generate(mx, gen, *source, prompt, model, options)
            except Exception:
                pass
            fallback()
        if pause_socket.get() is None:
            return standard(prompt, model, **options)

        def cancellable():
            check_connection()
            progress = options["prompt_progress_callback"]
            def checked_progress(*args):
                check_connection()
                return progress(*args)
            options["prompt_progress_callback"] = checked_progress
            for row in standard(prompt, model, **options):
                yield row
                check_connection()
        return cancellable()

    share_table(BPEStreamingDetokenizer)
    server.APIHandler.handle_chat_completions = chat_request
    server.ResponseGenerator._serve_single = serve
    gen.generate_step = step
    if hold:
        install_hold(server.ResponseGenerator, mx)


def unique_object(pairs):
    obj = dict(pairs)
    if len(pairs) != len(obj):
        raise ValueError()
    return obj


def accepts(handler, authorization):
    headers = handler.headers
    host, port = handler.server.server_address[:2]
    auth = headers.get_all("Authorization", [])
    if (headers.defects or headers.get_all("Host") != [f"{host}:{port}"]
            or handler.requestline.split()[1] != handler.path
            or "Origin" in headers or "Transfer-Encoding" in headers
            or len(auth) != 1 or not auth[0].isascii()
            or not hmac.compare_digest(auth[0], authorization)):
        return False
    if handler.command == "GET":
        return handler.path in ("/v1/models", "/health")
    if handler.command != "POST" or handler.path != "/v1/chat/completions":
        return False
    lengths = headers.get_all("Content-Length", [])
    if len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit():
        return False
    try:
        size = int(lengths[0])
        raw = handler.rfile.read(size)
        body = json.loads(raw.decode(), object_pairs_hook=unique_object)
    except (ValueError, OverflowError, RecursionError, OSError):
        return False
    if (len(raw) != size or not isinstance(body, dict) or not body.get("model")
            or body.get("model") != handler.response_generator.cli_args.model
            or any(key.startswith(("adapter", "draft", "num_draft")) for key in body)):
        return False
    handler.rfile = io.BytesIO(raw)
    return True


def start_server(credential):
    from mlx_lm import server
    handler = server.APIHandler
    parse = handler.parse_request
    send = handler.send_header
    authorization = "Bearer " + credential

    def parse_request(self):
        if not parse(self):
            return False
        if accepts(self, authorization):
            return True
        self.close_connection = True
        self.send_response(403)
        self.send_header("Content-Length", "0")
        self.end_headers()
        return False

    def send_header(self, keyword, value):
        if not keyword.lower().startswith("access-control-"):
            send(self, keyword, value)

    handler.parse_request = parse_request
    handler.send_header = send_header
    handler.log_message = lambda *args: None
    server.main()


def drop_unknown_limits(args):
    """The daemon always passes both. An option MLX-LM does not know would end the server.

    Read from the package this launch will run, so an update leaves no old answer.
    """
    try:
        folder = importlib.util.find_spec("mlx_lm").submodule_search_locations[0]
        with open(os.path.join(folder, "server.py"), encoding="utf-8") as file:
            tree = ast.parse(file.read())
        declared = {
            arg.value for call in ast.walk(tree)
            if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
            and call.func.attr == "add_argument"
            for arg in call.args if isinstance(arg, ast.Constant) and isinstance(arg.value, str)
        }
    except Exception:
        if "--prompt-cache-size" in args or "--prompt-cache-bytes" in args:
            say("cannot read cache options from server.py, omitting prompt cache limits")
        declared = set()
    for option in ("--prompt-cache-size", "--prompt-cache-bytes"):
        if option in args and option not in declared:
            at = args.index(option)
            del args[at:at+2]


def main():
    credential = os.environ.pop("VOICELAYER_POLISH_CREDENTIAL", "")
    if not credential:
        raise SystemExit("Polish launch credential required")
    generation = os.environ.pop("VOICELAYER_POLISH_GENERATION", "copy")
    sys.argv = sys.argv[1:]
    # Match direct execution of the console script before importing MLX.
    if not getattr(sys.flags, "safe_path", False):
        sys.path[0] = os.path.dirname(os.path.realpath(sys.argv[0]))
    if generation == "stock":
        say("stock generation, memory hold off")
        return start_server(credential)
    drop_unknown_limits(sys.argv)
    try:
        versions = importlib.metadata.version("mlx-lm"), importlib.metadata.version("mlx")
        if versions in CHECKED:
            attach_fast_start = begin(versions)
            hold = (os.environ.get("VOICELAYER_STT_HOLD_MEMORY") != "0"
                    and int(platform.mac_ver()[0].split(".")[0] or 0) >= 15)
            install(hold)
            say("installed")
            attach_fast_start()
        else:
            say("off: MLX-LM {} with MLX {} is not a checked pair, using stock generation".format(*versions))
    except Exception:
        fallback()
    start_server(credential)


def watch_daemon():
    try:
        while os.read(0, 1):
            pass
    finally:
        os._exit(0)


def report_listener():
    from http.server import HTTPServer
    report = os.fdopen(os.dup(1), "w")
    with open(os.devnull, "w") as sink:
        os.dup2(sink.fileno(), 1)
    activate = HTTPServer.server_activate

    def listening(httpd):
        activate(httpd)
        if httpd.server_address[0] != "127.0.0.1":
            raise RuntimeError("Expected a loopback listener")
        HTTPServer.server_activate = activate
        # MLX keeps the socket open. Close the report pipe after one line.
        with report:
            print(httpd.server_port, file=report)

    HTTPServer.server_activate = listening


if __name__ == "__main__":
    threading.Thread(target=watch_daemon, daemon=True).start()
    report_listener()
    try:
        from mlx_start import tokenizer_only
    except ImportError:  # As above, the script directory may be off the path.
        pass
    else:
        tokenizer_only()
    main()
