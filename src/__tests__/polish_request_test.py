"""Stock MLX HTTP on a private port with the CPU copy-ahead fixture."""
import http.client
import http.server
import io
import json
import os
import secrets
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from polish_copy_ahead_real_test import (
    BPEStreamingDetokenizer, Letters, MARKER, TokenizerWrapper, ahead, mx, server, tiny_model,
)


class Tiny:
    draft_model = None
    is_batchable = False
    model_key = "tiny"
    calls = 0

    def __init__(self, cli_args):
        self.cli_args = cli_args
        self.model = tiny_model()
        self.tokenizer = TokenizerWrapper(Letters(), BPEStreamingDetokenizer)

    def load_default(self):
        pass

    def load(self, *args, **kwargs):
        Tiny.calls += 1
        return self.model, self.tokenizer


CHAT = "/v1/chat/completions"


def request(text, limit=8):
    return dict(model="tiny", messages=[dict(role="user", content=text)],
                stream=False, seed=0, max_tokens=limit, temperature=0)


class LocalPolish(unittest.TestCase):
    def send(self, method="POST", path=CHAT, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest(method, path, skip_host=True)
            for name, value in (self.headers if headers is None else headers):
                conn.putheader(name, value)
            if body is not None:
                conn.putheader("Content-Length", str(len(body)))
            conn.endheaders(body)
            response = conn.getresponse()
            data = response.read()
            if self.guarded:
                self.assertFalse(any(k.lower().startswith("access-control-") for k in response.headers))
            return response.status, data
        finally:
            conn.close()

    def check_forms(self):
        valid = request("ABC")
        host, auth = self.headers
        raw = json.dumps(valid).encode()
        for name, overrides in [
            ("credential required", dict(headers=[host])),
            ("launch credential", dict(headers=[host, ("Authorization", "Bearer other")])),
            ("one credential", dict(headers=[host, auth, auth])),
            ("host required", dict(headers=[auth])),
            ("launch host", dict(headers=[("Host", "example.invalid"), auth])),
            ("one host", dict(headers=[host, host, auth])),
            ("origin", dict(headers=[host, auth, ("Origin", "https://example.invalid")])),
            ("empty origin", dict(headers=[host, auth, ("Origin", "")])),
            ("model required", dict(body=json.dumps({k: v for k, v in valid.items() if k != "model"}).encode())),
            ("model", dict(body=json.dumps(dict(valid, model="other")).encode())),
            ("one model", dict(body=b'{"model":"tiny","model":"tiny"}')),
            ("adapter", dict(body=json.dumps(dict(valid, adapter="other")).encode())),
            ("adapters", dict(body=json.dumps(dict(valid, adapters="other")).encode())),
            ("draft model", dict(body=json.dumps(dict(valid, draft_model="other")).encode())),
            ("draft tokens", dict(body=json.dumps(dict(valid, num_draft_tokens=1)).encode())),
            ("json", dict(body=b'{')),
            ("one length", dict(headers=[host, auth, ("Content-Length", str(len(raw)))])),
            ("length required", dict(body=None)),
            ("framing", dict(headers=[host, auth, ("Transfer-Encoding", "chunked")])),
            ("chat route", dict(path="/v1/completions")),
            ("exact path", dict(path="/" + CHAT)),
            ("chat method", dict(method="GET")),
            ("options", dict(method="OPTIONS")),
            ("health credential", dict(method="GET", path="/health", headers=[host], body=None)),
            ("models credential", dict(method="GET", path="/v1/models", headers=[host], body=None)),
            ("models route", dict(method="GET", path="/v1/models/tiny", body=None)),
        ]:
            with self.subTest(form=name):
                before = Tiny.calls
                self.assertEqual(self.send(**{"body": raw, **overrides}), (403, b""))
                self.assertEqual(Tiny.calls, before)
        for path in ("/health", "/v1/models"):
            self.assertEqual(self.send("GET", path)[0], 200)

    def run_server(self, mode):
        self.guarded = mode != "reference"
        replies = []
        secret = secrets.token_hex(32)
        serve = http.server.HTTPServer.serve_forever

        errors = []

        def check(httpd):
            self.port = httpd.server_port
            self.assertNotIn(self.port, (8080, 8880))
            self.headers = [("Host", f"127.0.0.1:{self.port}")]
            thread = threading.Thread(target=serve, args=(httpd, 0.01))
            thread.start()
            try:
                if self.guarded:
                    self.assertNotIn("VOICELAYER_POLISH_CREDENTIAL", os.environ)
                    self.headers.append(("Authorization", "Bearer " + secret))
                    with patch.object(server.ResponseGenerator, "generate", side_effect=AssertionError()) as generate:
                        self.check_forms()
                        self.assertEqual(generate.call_count, 0)
                for payload in (request("Warm up.", 1), request("ABC"), request(MARKER + "ABCDE", 32),
                                request(MARKER + "GHIJK", 4), request(MARKER + "MNOPQ", 8),
                                request(MARKER + "STUVW", 6)):
                    status, data = self.send(body=json.dumps(payload).encode())
                    self.assertEqual(status, 200)
                    self.assertTrue(json.loads(data)["choices"])
                    replies.append(data)
            except Exception as exc:
                errors.append(exc)
            finally:
                httpd.shutdown()
                thread.join()
                httpd.server_close()
            raise KeyboardInterrupt()

        argv = ["/fixture/mlx_lm.server", "--host", "127.0.0.1", "--port", "0", "--model", "tiny"]
        if self.guarded:
            argv.insert(0, "launcher")
        with patch.object(sys, "argv", argv), patch.object(sys, "path", sys.path[:]), \
                patch.dict(os.environ, VOICELAYER_POLISH_CREDENTIAL=secret, VOICELAYER_POLISH_GENERATION=mode), \
                patch.object(server, "ModelProvider", Tiny), patch.object(server, "get_system_fingerprint", return_value="tiny"), \
                patch.object(server, "scan_cache_dir", return_value=SimpleNamespace(repos=[])), \
                patch.object(server, "time", SimpleNamespace(time=lambda: 1000)), \
                patch.object(server.uuid, "uuid4", return_value="fixture"), \
                patch.object(mx.metal, "is_available", return_value=False), \
                patch.object(http.server.HTTPServer, "serve_forever", check), \
                patch.object(server.APIHandler, "parse_request", server.APIHandler.parse_request), \
                patch.object(server.APIHandler, "send_header", server.APIHandler.send_header), \
                patch.object(server.APIHandler, "log_message", server.APIHandler.log_message):
            if self.guarded:
                ahead.main()
            else:
                server.main()
        if errors:
            raise errors[0]
        return replies

    def test_launch_identity(self):
        reference = self.run_server("reference")
        self.assertEqual(self.run_server("stock"), reference)
        with patch.object(ahead, "generate", wraps=ahead.generate) as generate, \
                patch.object(ahead, "say", wraps=ahead.say) as say:
            self.assertEqual(self.run_server("copy"), reference)
            replays = sum("replaying" in call.args[0] for call in say.call_args_list)
            self.assertGreater(generate.call_count, replays)
            print(f"Matched {len(reference)} replies per mode, direct copies {generate.call_count - replays}, replays {replays}")

    def test_gate_time(self):
        data = json.dumps(request("A" * 12000)).encode()
        headers = http.client.HTTPMessage()
        headers["Host"] = "127.0.0.1:12345"
        auth = headers["Authorization"] = "Bearer " + secrets.token_hex()
        headers["Content-Length"] = str(len(data))
        handler = SimpleNamespace(command="POST", path=CHAT, headers=headers, requestline=f"POST {CHAT} HTTP/1.1",
                                  server=SimpleNamespace(server_address=("127.0.0.1", 12345)),
                                  response_generator=SimpleNamespace(cli_args=SimpleNamespace(model="tiny")))
        count = 1000
        start = time.perf_counter()
        for _ in range(count):
            handler.rfile = io.BytesIO(data)
            self.assertTrue(ahead.accepts(handler, auth))
            self.assertEqual(handler.rfile.read(), data)
        average_ms = (time.perf_counter() - start) * 1000 / count
        print(f"Gate with 12000 characters, {count} requests, mean {average_ms:.4f} ms")
        self.assertLess(average_ms, 1.0)


if __name__ == "__main__":
    unittest.main()
