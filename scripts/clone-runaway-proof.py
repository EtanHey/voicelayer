#!/usr/bin/env python3
"""Synthesize a T3-style read against a clone daemon and count generation-limit failures.

Silent: audio stays in HTTP responses and is never played or kept. Prints one table.

    # Installed daemon (VoiceBar's clone daemon on 127.0.0.1:8880, its bearer token file):
    python3 scripts/clone-runaway-proof.py --installed --runs 3

    # Isolated daemon from a source file (any revision), like scripts/bench-first-sound.py:
    python3 scripts/clone-runaway-proof.py --daemon src/tts_daemon.py \\
        --model ~/.voicelayer/models/qwen3-tts-4bit --output .build.noindex/runaway-proof

The reference defaults to the live T3 voice: the 90 s theo-c5 clip and its transcript. A long
reference is what makes the clone miss EOS on short continuation pieces ("by the workshop.",
lowercase mid-sentence pieces). 2.4.16's installed bench used five capitalized 5-10-word
opening sentences, ten requests and no discard count, so it never met that case.
"""

import argparse
import hashlib
import http.client
import importlib.util
import json
import re
import statistics
import sys
import time
from pathlib import Path

# The pieces from the 2.4.16 report (synthetic harness text): 2d15f72e6473, 277af9336fc2.
REPORTED = (
    "by the porch. At first divers typically gather the remaining notes",
    "and review the next steps before lunch for examiners. Later on examiners typically bring the draft along",
)
# Three-word continuations: the highest runaway rate measured.
FRAGMENTS = ("by the workshop.", "by the platform.", "by the desk.")
# A 20-piece read cut the way the live reader cuts a selection: a short opening, then
# continuations of 5-24 words, many starting mid-sentence in lowercase.
READ = (
    "Planners sometimes check the morning records",
    "near the courtyard. At first planners sometimes gather the remaining notes",
    "and share the practical details with the whole team with planners.",
    "At first planners sometimes keep a copy of the outline and review the next steps before lunch with planners.",
    "At first planners sometimes bring the draft along",
    "and explain how the recent changes affect the schedule with planners.",
    "At first planners sometimes check the order of the tasks and write a short update for everyone with planners.",
    "At first planners sometimes start with the simplest example",
    "and explain how it applies to later work with planners.",
    "At first planners sometimes collect the questions before the meeting and group them by the main issue with planners.",
    "At first planners sometimes finish the first review",
    "and mark the parts that need a closer look with planners.",
    "At first planners sometimes leave clear instructions at the front desk and send a copy to colleagues with planners.",
    "At first planners sometimes confirm their next meeting and bring the notes from the previous discussion with planners. At first",
    "planners sometimes bring the instructions along",
    "and compare them with the examples on the board with planners.",
    "At first planners sometimes record the current options and ask the group to decide before the break with planners.",
    "At first planners sometimes practice the new routine and explain it to the people who need it with planners, and then they share it.",
    "At first planners sometimes check each item",
    "on their list and explain any changes to the group with planners.",
)
LIMIT_MESSAGE = "exceeded its limits"
LIVE_REFERENCE = Path.home() / ".voicelayer/voices/theo-c5/reference-clips/theo-c5-v2-style-full-corpus-theo-2026-05-21-09810-09900.wav"


def text_hash(text):
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def synthesize(port, headers, reference, reference_text, text):
    payload = json.dumps({"text": text, "reference_wav": str(reference), "reference_text": reference_text})
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=180)
    try:
        start = time.perf_counter()
        client.request("POST", "/synthesize", payload, {**headers, "Content-Type": "application/json"})
        response = client.getresponse()
        body = response.read()
        elapsed = time.perf_counter() - start
    finally:
        client.close()
    if response.status == 200:
        return "ok", elapsed
    detail = body.decode(errors="replace")
    return ("limit" if LIMIT_MESSAGE in detail else f"http-{response.status}"), elapsed


def log_counts(log_path, offset, hashes):
    """Runaway takes discarded, and pieces finished with speaker conditioning, in the daemon log."""
    if not log_path or not log_path.exists():
        return None
    with log_path.open("rb") as log:
        log.seek(offset)
        lines = log.read().decode(errors="replace").splitlines()

    def count(marker):
        return sum(1 for line in lines if marker in line
                   and re.search(r"text_sha256=(\w+)", line)[1] in hashes)
    return count("synthesis discarded"), count("used speaker conditioning")


def run(args, port, headers, reference, log_path):
    cases = [("reported", text) for text in REPORTED] + [("fragment", text) for text in FRAGMENTS]
    cases += [(f"read-{index:02d}", text) for index, text in enumerate(READ, 1)]
    hashes = {text_hash(text) for _, text in cases}
    offset = log_path.stat().st_size if log_path and log_path.exists() else 0
    rows = []
    for run_index in range(1, args.runs + 1):
        for label, text in cases:
            status, elapsed = synthesize(port, headers, reference, args.reference_text, text)
            rows.append({"run": run_index, "label": label, "words": len(text.split()),
                         "hash": text_hash(text), "status": status, "seconds": round(elapsed, 3)})
            print(json.dumps(rows[-1]), file=sys.stderr, flush=True)
    report(rows, log_counts(log_path, offset, hashes))
    return 1 if any(row["status"] != "ok" for row in rows) else 0


def report(rows, counts):
    def summary(selected):
        times = sorted(row["seconds"] for row in selected if row["status"] == "ok")
        limits = sum(row["status"] == "limit" for row in selected)
        other = sum(row["status"] not in ("ok", "limit") for row in selected)
        if not times:
            return limits, other, "-", "-", "-"
        p90 = times[min(len(times) - 1, int(0.9 * len(times)))]
        return limits, other, f"{statistics.median(times):.2f}", f"{p90:.2f}", f"{times[-1]:.2f}"

    print("| Cases | Requests | Generation-limit errors | Other errors | Median s | p90 s | Max s |")
    print("|---|---:|---:|---:|---:|---:|---:|")
    groups = [("Reported pieces (11, 17 words)", lambda r: r["label"] == "reported"),
              ("Three-word fragments", lambda r: r["label"] == "fragment"),
              ("20-piece read, all pieces", lambda r: r["label"].startswith("read-")),
              ("20-piece read, first piece (first audio)", lambda r: r["label"] == "read-01")]
    for name, keep in groups:
        selected = [row for row in rows if keep(row)]
        print(f"| {name} | {len(selected)} | " + " | ".join(str(value) for value in summary(selected)) + " |")
    total = summary(rows)
    print(f"\nTotal: {len(rows)} requests, {total[0]} generation-limit errors, {total[1]} other errors.")
    if counts is not None:
        print(f"Runaway takes discarded and retried inside the daemon: {counts[0]}.")
        print(f"Pieces finished with speaker conditioning after two runaway takes: {counts[1]}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--installed", action="store_true", help="Use the running daemon on --port.")
    target.add_argument("--daemon", type=Path, help="Start an isolated daemon from this tts_daemon.py.")
    parser.add_argument("--port", type=int, default=8880)
    parser.add_argument("--token-file", type=Path, default=Path.home() / ".voicelayer/daemon.secret")
    parser.add_argument("--daemon-log", type=Path, default=Path.home() / "Library/Logs/voicelayer/clone-engine.log",
                        help="Installed daemon log, read only to count discards.")
    parser.add_argument("--reference", type=Path, default=LIVE_REFERENCE)
    parser.add_argument("--reference-text-file", type=Path,
                        help="Transcript of --reference. Defaults to the .txt next to the clip.")
    parser.add_argument("--model", type=Path, help="Model for --daemon.")
    parser.add_argument("--output", type=Path, help="Scratch directory for --daemon (logs only).")
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be at least 1: zero runs would report a clean table with no requests")
    args.reference = args.reference.expanduser().resolve(strict=True)
    args.reference_text = (args.reference_text_file or args.reference.with_suffix(".txt")).read_text().strip()
    assert all(5 <= len(text.split()) <= 24 for text in READ[1:]), "continuations must be 5-24 words"

    if args.installed:
        headers = {"Host": f"127.0.0.1:{args.port}",
                   "Authorization": "Bearer " + args.token_file.expanduser().read_text().strip()}
        return run(args, args.port, headers, args.reference, args.daemon_log.expanduser())

    if not (args.model and args.output):
        parser.error("--daemon needs --model and --output")
    spec = importlib.util.spec_from_file_location("bench_first_sound", Path(__file__).with_name("bench-first-sound.py"))
    bench = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bench)
    args.daemon = args.daemon.resolve(strict=True)
    args.model = args.model.expanduser().resolve(strict=True)
    args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
    args.output = args.output.resolve()
    args.preload = True
    log_path = args.output / f"daemon-{time.strftime('%Y%m%dT%H%M%S')}.log"
    with bench.isolated_daemon(args, log_path) as (port, headers, reference, _, _):
        return run(args, port, {**headers, "Host": f"127.0.0.1:{port}"}, reference, log_path)


if __name__ == "__main__":
    sys.exit(main())
