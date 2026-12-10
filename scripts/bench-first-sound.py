#!/usr/bin/env python3
"""Measure first audio bytes from isolated VoiceLayer daemons. Writes files only."""

import argparse
import base64
import http.client
import json
import os
import re
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

TEXTS = (
    "The build is ready to review.",
    "A blue bicycle is parked by the garden gate.",
    "We can try again after lunch.",
    "The timer will ring when the tea is ready.",
    "Please leave the window open for a few minutes.",
)
REFERENCE_TEXT = (
    "The sun came out after lunch, so we took a walk around the park. "
    "We stopped by a bench to watch the birds."
)


def run_daemon(source, model, reference, secret, fd, transcript_file="", verify_audio=""):
    with socket.socket(fileno=int(fd)) as listener:
        import uvicorn

        sys.path.insert(0, str(Path(source).parent))
        options = {}
        if transcript_file:
            options = {
                "preload_model": True,
                "prewarm_reference": (reference, Path(transcript_file).read_text()),
            }
        app = runpy.run_path(source)["create_app"](
            model, port=listener.getsockname()[1], auth_token_file=secret,
            voices_root=str(Path(reference).parent),
            **options,
        )
        if verify_audio:
            verify_kept_audio()
        uvicorn.Server(uvicorn.Config(app, fd=listener.fileno(), log_level="warning")).run()


def verify_kept_audio():
    """Compare the two decoders on the exact same generated codec frames."""
    import logging
    from functools import wraps
    import tts_clone_runtime as runtime

    @wraps(runtime.decode_without_discarded_reference)
    def checked(mx, tokenizer, codes, reference_tokens, original, stages):
        actual, actual_lengths = decode(mx, tokenizer, codes, reference_tokens, original, stages)
        mx.eval(actual, actual_lengths)
        mx.clear_cache()
        expected, expected_lengths = original(codes)
        assert actual.shape == expected.shape
        length = int(expected_lengths[0])
        assert int(actual_lengths[0]) == length
        samples = length if 0 < length < expected.shape[-1] else expected.shape[-1]
        cut = int(reference_tokens / codes.shape[1] * samples)
        delta = float(mx.max(mx.abs(actual[..., cut:samples] - expected[..., cut:samples])))
        logging.getLogger("tts-daemon").info("kept_audio_delta=%.9g", delta)
        assert delta <= 1e-5, f"Kept decoder audio differs by {delta}"
        return actual, actual_lengths

    decode = runtime.decode_without_discarded_reference
    runtime.decode_without_discarded_reference = checked


def ensure_ignored_secret(path):
    # Outside a repo the secret is already outside the publication boundary.
    probe = subprocess.run(
        ["git", "-C", str(path.parent), "rev-parse", "--show-toplevel"],
        capture_output=True, text=True, check=False,
    )
    if probe.returncode == 0:
        subprocess.run(
            ["git", "-C", str(path.parent), "check-ignore", "--quiet", str(path)],
            check=True,
        )
    elif "not a git repository" not in probe.stderr:
        raise RuntimeError("Could not verify the benchmark secret path")


@contextmanager
def isolated_daemon(args, log_path):
    with tempfile.TemporaryDirectory(dir=args.output, prefix="daemon-") as scratch:
        secret = Path(scratch) / "token"
        ensure_ignored_secret(secret)
        reference = Path(scratch) / "voices" / "stock.wav"
        reference.parent.mkdir(mode=0o700)
        shutil.copyfile(args.reference, reference)
        preload = getattr(args, "preload", False)
        transcript_file = Path(scratch) / "reference.txt"
        if preload:
            transcript_file.write_text(args.reference_text)
        with socket.socket() as listener, log_path.open("xb") as log:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            started = time.perf_counter()
            process = subprocess.Popen(
                [sys.executable, "-Bu", __file__, "--serve", str(args.daemon),
                 str(args.model), str(reference), str(secret), str(listener.fileno()),
                 str(transcript_file) if preload else "", "verify" if getattr(args, "verify_audio", False) else ""],
                pass_fds=(listener.fileno(),),
                stdout=log, stderr=subprocess.STDOUT,
                env={**os.environ, "HF_HUB_OFFLINE": "1"},
            )
        try:
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError(f"Daemon exited during startup. See {log_path}")
                if secret.is_file():
                    try:
                        headers = {"Authorization": "Bearer " + secret.read_text().strip()}
                        with connection(port, timeout=0.5) as client:
                            client.request("GET", "/health", headers=headers)
                            response = client.getresponse()
                            if response.status == 200 and json.loads(response.read())["model_loaded"] == preload:
                                break
                    except (OSError, http.client.HTTPException):
                        pass
                time.sleep(0.05)
            else:
                raise RuntimeError(f"Isolated daemon did not become ready. See {log_path}")
            yield port, headers, reference, time.perf_counter() - started, started
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


@contextmanager
def connection(port, timeout=180):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        yield client
    finally:
        client.close()


def mp3_audio_present(data):
    match = re.search(rb'"audio_b64"\s*:\s*"([A-Za-z0-9+/=]+)', data)
    if not match:
        return False
    encoded = match.group(1)
    mp3 = base64.b64decode(encoded[:len(encoded) // 4 * 4])
    offset = 0
    if mp3.startswith(b"ID3"):
        if len(mp3) < 10:
            return False
        offset = 10 + sum(size << shift for size, shift in zip(mp3[6:10], (21, 14, 7, 0)))
    return len(mp3) >= offset + 4 and mp3[offset] == 0xFF and mp3[offset + 1] & 0xE0 == 0xE0


def measure(args, port, headers, reference, text, out):
    payload = json.dumps({
        "text": text,
        "reference_wav": str(reference),
        "reference_text": args.reference_text,
    })
    with connection(port) as client:
        start = time.perf_counter()
        client.request("POST", "/synthesize", payload,
                       {**headers, "Content-Type": "application/json"})
        response = client.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Synthesis returned HTTP {response.status}")
        data = bytearray()
        first = None
        while chunk := response.read1(4096):
            received = time.perf_counter()
            data.extend(chunk)
            if first is None and mp3_audio_present(data):
                first = received
        end = time.perf_counter()
    if first is None:
        raise RuntimeError("No MP3 frame in response")
    with out.open("xb") as file:
        file.write(base64.b64decode(json.loads(data)["audio_b64"], validate=True))
    return first - start, end - start


def verify_fast_path(log, preloaded=False):
    lines = [line for line in log.read_text().splitlines() if "synthesis_stages " in line]
    if len(lines) != 2 or not all(re.search(r"skipped_reference_tokens=[1-9]\d*", line) for line in lines):
        raise RuntimeError("Expected both requests to skip discarded reference chunks")
    if f"prompt_cache_hit={preloaded}" not in lines[0] or "prompt_cache_hit=True" not in lines[1]:
        raise RuntimeError("Expected the warm request to reuse the reference prompt")
    if any(f"{stage}=0.00" not in lines[1] for stage in ("wav_ms", "speaker_ms", "reference_embed_ms")):
        raise RuntimeError("Warm synthesis repeated reference preparation")


def benchmark(args, texts):
    args.reference = args.reference.expanduser().resolve(strict=True)
    args.model = args.model.expanduser().resolve(strict=True)
    args.daemon = args.daemon.resolve(strict=True)
    args.output.mkdir(mode=0o700, parents=True)
    args.output = args.output.resolve()
    print("case\tstate\tfirst_audio_s\tresponse_end_s\tstartup_s\tfrom_process_start_s", flush=True)
    for case, text in enumerate(texts, 1):
        log = args.output / f"{case}-daemon.log"
        with isolated_daemon(args, log) as (port, headers, reference, startup, process_start):
            for state in ("first-after-prewarm" if args.preload else "cold", "warm"):
                request_start = time.perf_counter()
                first, end = measure(
                    args, port, headers, reference, text, args.output / f"{case}-{state}.mp3",
                )
                since_start = request_start - process_start + first
                print(f"{case}\t{state}\t{first:.3f}\t{end:.3f}\t{startup:.3f}\t{since_start:.3f}", flush=True)
        if args.require_fast_path:
            verify_fast_path(log, args.preload)
        if args.verify_audio and len(re.findall(r"kept_audio_delta=", log.read_text())) != 2:
            raise RuntimeError("Both requests must compare kept decoder samples")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--daemon", type=Path, default=Path(__file__).resolve().parents[1] / "src/tts_daemon.py")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True, help="Reference WAV to copy into the isolated daemon.")
    parser.add_argument("--reference-text-file", type=Path,
                        help="Transcript file. Defaults to the built-in stock reference transcript.")
    parser.add_argument("--texts-json", type=Path, help="JSON array of synthesis texts.")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--preload", action="store_true", help="Load the model and prewarm the reference before timing requests.")
    parser.add_argument("--verify-audio", action="store_true",
                        help="Compare kept samples against the stock decoder. Disregard timings from this check.")
    parser.add_argument("--require-fast-path", action="store_true",
                        help="Assert reference reuse and omitted vocoder chunks. Use a reference of 30 seconds or more.")
    args = parser.parse_args()
    args.reference_text = args.reference_text_file.read_text().strip() if args.reference_text_file else REFERENCE_TEXT
    texts = json.loads(args.texts_json.read_text()) if args.texts_json else list(TEXTS)
    if not isinstance(texts, list) or not texts or any(not isinstance(text, str) or not text.strip() for text in texts):
        parser.error("provide a non-empty JSON list of non-empty texts")
    benchmark(args, texts)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        run_daemon(*sys.argv[2:])
    else:
        main()
