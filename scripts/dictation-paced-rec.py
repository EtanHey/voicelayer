"""Fake `rec` for the real-time dictation bench: no device, one clip at real-time pace.

The product capture loop spawns this in place of sox, with the environment the bench
worker started with (Bun spawns with its startup snapshot), so the current take is read
from the control file named by DICTATION_BENCH_CONTROL: {"clip": WAV path, "receipt": path}.
It plays the clip (16 kHz mono s16, 44-byte header) to stdout against a monotonic sample
clock, then keeps emitting silence like an open microphone until SIGTERM. The receipt records wall-clock milliseconds for the first
clip byte and the last clip byte, so the bench releases the key only after the whole clip
was heard and the receipt check can prove the pace. Numbers only, never audio.
"""
import json
import os
from pathlib import Path
import signal
import sys
import time

if "-n" in sys.argv or "trim" in sys.argv:
    # Device probe: report the format the capture loop expects, open nothing.
    print("Channels       : 1\nSample Rate    : 16000", file=sys.stderr)
    sys.exit(0)

BYTES_PER_SECOND, FRAME = 32000, 640  # 20 ms frames
control = json.loads(Path(os.environ["DICTATION_BENCH_CONTROL"]).read_text())
clip = Path(control["clip"]).read_bytes()[44:]
receipt_path = Path(control["receipt"])
parent, stopping = os.getppid(), False
state = dict(first_pcm_wall_ms=None, clip_end_wall_ms=None, clip_bytes_emitted=0,
             emitted_bytes=0, stopped_wall_ms=None)


def write_receipt():
    temporary = receipt_path.with_suffix(".new")
    temporary.write_text(json.dumps(state))
    temporary.replace(receipt_path)


def stop(*_):
    global stopping
    stopping = True


signal.signal(signal.SIGTERM, stop)
started = time.monotonic()
clip_end_due = None
try:
    while not stopping and os.getppid() == parent:
        # Catch up on the sample clock after a stall, never run ahead of it by more than a frame.
        due = (int((time.monotonic() - started) / .02) + 1) * FRAME
        while state["emitted_bytes"] < due and not stopping:
            offset = state["emitted_bytes"]
            chunk = clip[offset:offset + FRAME] if offset < len(clip) else b""
            chunk += b"\0" * (FRAME - len(chunk))
            os.write(1, chunk)
            if state["first_pcm_wall_ms"] is None:
                state["first_pcm_wall_ms"] = time.time() * 1000
                write_receipt()
            state["emitted_bytes"] += FRAME
            if offset < len(clip):
                state["clip_bytes_emitted"] = min(len(clip), state["emitted_bytes"])
                if state["clip_bytes_emitted"] == len(clip):
                    # The clip has played once its last frame's 20 ms slot has passed, not when it is written.
                    clip_end_due = started + state["emitted_bytes"] / BYTES_PER_SECOND
        time.sleep(max(0, started + state["emitted_bytes"] / BYTES_PER_SECOND - time.monotonic()))
        if clip_end_due is not None and state["clip_end_wall_ms"] is None and time.monotonic() >= clip_end_due:
            state["clip_end_wall_ms"] = time.time() * 1000
            write_receipt()
except BrokenPipeError:
    pass
finally:
    state["stopped_wall_ms"] = time.time() * 1000
    write_receipt()
