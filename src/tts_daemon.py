#!/usr/bin/env python3
"""
VoiceLayer TTS Daemon — Qwen3-TTS zero-shot voice cloning via MLX.

FastAPI server on port 8880. Qwen3-TTS Base (4-bit MLX quantized)
loads before the server is ready and releases idle Metal/MPS memory.

Endpoints:
  POST /synthesize  — Generate speech from text + reference audio (cloned voice).
                      With stream: true, sends NDJSON sound frames as they are
                      generated (docs/streaming-contract.md)
  GET  /health      — Health check + model status
  POST /warmup      — Pre-warm model with a short synthesis
  POST /synthesis-session — Hold a clone read or prompt open across requests

Requirements:
  pip install mlx-audio fastapi uvicorn pyyaml

Usage:
  python3 src/tts_daemon.py                    # default model path
  python3 src/tts_daemon.py --model /path/to   # custom model path
  python3 src/tts_daemon.py --port 8880        # custom port
"""

# AIDEV-NOTE: This daemon runs as a separate process from the MCP server.
# TypeScript side calls it over HTTP (src/tts/qwen3.ts).

import gc
import asyncio
import contextlib
import json
import threading
from functools import wraps
from contextlib import asynccontextmanager, contextmanager, nullcontext, redirect_stdout
from concurrent.futures import ThreadPoolExecutor

import argparse
import ctypes
import base64
import hashlib
from collections import OrderedDict
import hmac
import logging
import math
import os
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from time import monotonic
from typing import Any, Mapping, NamedTuple

logging.basicConfig(level=logging.INFO, format="[tts-daemon] %(message)s")
logger = logging.getLogger("tts-daemon")


# This bounds retained memory at an idle boundary; a running utterance may exceed it.
HIGH_WATER_BYTES = 8 * 1024**3
RETIREMENT_IDLE_SECONDS = 5
RESTART_OWNER_ENV = "VOICELAYER_CLONE_RESTART_OWNER"
RESTART_OWNER_PID_ENV = "VOICELAYER_CLONE_RESTART_OWNER_PID"
RESTART_OWNER_EXIT_CODE = 75
RUSAGE_INFO_V2 = 2


class _RusageInfoV2(ctypes.Structure):
    # Darwin SDK sys/resource.h, struct rusage_info_v2 (160 bytes): the kernel writes
    # all of it, so a shorter buffer is overrun.
    _fields_ = [
        ("uuid", ctypes.c_uint8 * 16),
        ("through_wired_size", ctypes.c_uint64 * 6),
        ("resident_size", ctypes.c_uint64),
        ("phys_footprint", ctypes.c_uint64),
        ("through_diskio_byteswritten", ctypes.c_uint64 * 10),
    ]


class ProcessMemory(NamedTuple):
    phys_footprint: int | None
    rss: int | None

    def over_high_water(self):
        limit_metric = self.phys_footprint if sys.platform == "darwin" else self.rss
        return limit_metric is not None and limit_metric > HIGH_WATER_BYTES

    def figures(self):
        return (f"phys_footprint_bytes={self.phys_footprint} rss_bytes={self.rss} "
                f"limit_bytes={HIGH_WATER_BYTES}")


def current_process_memory(pid=None):
    pid = os.getpid() if pid is None else pid
    if sys.platform == "darwin":
        try:
            read_usage = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage
            read_usage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
            read_usage.restype = ctypes.c_int
            info = _RusageInfoV2()
            if read_usage(pid, RUSAGE_INFO_V2, ctypes.byref(info)) == 0:
                return ProcessMemory(info.phys_footprint, info.resident_size)
        except (OSError, AttributeError):
            pass
        # On macOS an unavailable footprint cannot authorize retirement.
        return ProcessMemory(None, None)

    try:
        result = subprocess.run(
            ["/bin/ps", "-o", "rss=", "-p", str(pid)],
            capture_output=True, text=True, timeout=2, check=True)
        return ProcessMemory(None, int(result.stdout.strip()) * 1024)
    except (OSError, ValueError, subprocess.SubprocessError):
        return ProcessMemory(None, None)


def restart_owner_confirmed(environ=None):
    """An orphan loses retirement authority even if a new controller adopts it."""
    env = os.environ if environ is None else environ
    parent = os.getppid()
    return (parent > 1 and env.get(RESTART_OWNER_ENV) == "voicebar"
            and env.get(RESTART_OWNER_PID_ENV) == str(parent))


def request_server_retirement(server, retirement, memory):
    # Startup authority is insufficient: the launching parent may have died while serving.
    if not restart_owner_confirmed():
        return False
    logger.warning("Retiring clone daemon above its memory limit: %s", memory.figures())
    retirement.set()
    server.should_exit = True  # uvicorn gracefully drains admitted responses
    return True

DEFAULT_MODEL_PATH = Path.home() / ".voicelayer" / "models" / "qwen3-tts-4bit"
DEFAULT_AUTH_TOKEN_FILE = Path.home() / ".voicelayer" / "daemon.secret"
DEFAULT_VOICES_DIR = Path.home() / ".voicelayer" / "voices"
DEFAULT_PORT = 8880
MAX_REFERENCE_WAV_BYTES = 5 * 1024 * 1024  # 24kHz mono PCM WAV, comfortably >60s
QWEN_CODEC_FRAMES_PER_SECOND = 12.5  # 24 kHz audio, 1,920 samples per frame
MLX_AUDIO_DEFAULT_MAX_TOKENS = 1200
# Clone runaway budget (2.4.17 hotfix). With the live 90 s reference, the clone sometimes
# never emits EOS: the take is babble or a loop ("Bye bye bye ..."), not slow speech.
# Normal takes measured up to about 77 tokens plus 0.5 per character (short pieces can
# carry three seconds of quiet around the words); the budget is 1.5x that, so a runaway
# stops early instead of burning several takes' worth.
CLONE_TOKEN_FLOOR = 115
CLONE_TOKENS_PER_SPOKEN_CHAR = 0.75
CLONE_ATTEMPTS = 5
# A fresh sample usually ends normally, but some pieces run away in most reference-prompted
# (ICL) takes. After two, the remaining attempts condition on the reference's speaker
# embedding alone: the same timbre, no reference transcript to wander into.
CLONE_ICL_ATTEMPTS = 2
PLAIN_SPOKEN_CHARS = frozenset(".,;:!?'\"-()")


def clone_codec_token_budget(text: str) -> int:
    """Codec tokens one clone attempt may generate before it counts as a runaway."""
    # Letters, spaces and punctuation are read about as written. Digits and symbols
    # expand when spoken ("1,234" or "%"), so each counts as four characters.
    spoken_chars = sum(
        1 if char.isalpha() or char.isspace() or char in PLAIN_SPOKEN_CHARS else 4
        for char in text.strip()
    )
    return min(
        MLX_AUDIO_DEFAULT_MAX_TOKENS,
        math.ceil(CLONE_TOKEN_FLOOR + CLONE_TOKENS_PER_SPOKEN_CHAR * spoken_chars),
    )


class SynthesisCancelled(BaseException):
    pass


class SynthesisLimitReached(BaseException):
    # mlx-audio's file API catches Exception and does not rethrow it.
    pass


def check_cancelled(cancelled):
    if cancelled.is_set():
        raise SynthesisCancelled("Synthesis client disconnected")


@contextmanager
def cancellable_generation(model, cancelled, *, deadline, max_tokens, clock=None):
    # clock is the time the deadline is written in; the default is the wall clock.
    originals = {}
    codec_steps = 0

    def check_generation():
        check_cancelled(cancelled)
        if (clock or monotonic)() >= deadline:
            raise SynthesisLimitReached("wall-clock deadline")

    def checked_step(step):
        @wraps(step)
        def run(*args, **kwargs):
            nonlocal codec_steps
            check_generation()
            # Only the talker's first-codebook sample passes the EOS id; the
            # code predictor's fifteen samples per frame do not. Reaching the
            # cap with no EOS stops a runaway before the take is decoded.
            if kwargs.get("eos_token_id") is not None:
                if codec_steps >= max_tokens:
                    raise SynthesisLimitReached("codec token cap")
                codec_steps += 1
            result = step(*args, **kwargs)
            check_generation()
            return result
        return run

    def checked_segments(generate):
        @wraps(generate)
        def run(*args, **kwargs):
            check_cancelled(cancelled)
            segments = generate(*args, **kwargs)
            audio_seconds = 0.0
            try:
                for segment in segments:
                    check_cancelled(cancelled)
                    if segment.token_count >= max_tokens:
                        raise SynthesisLimitReached("codec token cap")
                    audio_seconds += segment.samples / segment.sample_rate
                    if audio_seconds > max_tokens / QWEN_CODEC_FRAMES_PER_SECOND:
                        raise SynthesisLimitReached("audio duration cap")
                    yield segment
                    check_cancelled(cancelled)
            finally:
                segments.close()
        return run

    try:
        for name, wrap in (("_sample_token", checked_step), ("generate", checked_segments)):
            method = getattr(model, name, None)
            if callable(method):
                originals[name] = (name in vars(model), method)
                setattr(model, name, wrap(method))
        check_cancelled(cancelled)
        yield
        check_cancelled(cancelled)
    finally:
        for name, (was_instance_attribute, method) in originals.items():
            if was_instance_attribute:
                setattr(model, name, method)
            else:
                delattr(model, name)


def clear_generation_cache():
    gc.collect()
    if "mlx.core" in sys.modules:
        sys.modules["mlx.core"].clear_cache()


def resolve_auth_token_file(token_file: str | None = None) -> Path:
    """Resolve the daemon bearer token file from CLI/env/defaults."""
    raw = (
        token_file
        or os.environ.get("VOICELAYER_TTS_DAEMON_SECRET_FILE")
        or os.environ.get("VOICELAYER_TTS_AUTH_TOKEN_FILE")
    )
    if raw:
        return Path(raw).expanduser()
    return DEFAULT_AUTH_TOKEN_FILE


def ensure_private_directory(directory: Path, mode: int) -> Path:
    """Create or tighten a private directory used by the daemon."""
    directory.mkdir(parents=True, exist_ok=True, mode=mode)
    os.chmod(directory, mode)
    return directory


def ensure_bearer_token_file(token_file: Path) -> str:
    """Create or load the bearer token from a strict 0600 file."""
    ensure_private_directory(token_file.parent, 0o700)

    if token_file.is_symlink():
        raise ValueError(f"Auth token file must not be a symlink: {token_file}")

    if not token_file.exists():
        fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{secrets.token_hex(32)}\n")

    os.chmod(token_file, 0o600)

    token = token_file.read_text(encoding="utf-8").strip()
    if not token:
        raise ValueError(f"Auth token file is empty: {token_file}")
    return token


def build_allowed_hosts(port: int) -> set[str]:
    """Allowed Host header values for this daemon instance."""
    return {
        f"127.0.0.1:{port}",
        f"localhost:{port}",
    }


def build_allowed_origins(port: int) -> set[str]:
    """Allowed Origin header values for browser requests."""
    return {
        "null",
        f"http://127.0.0.1:{port}",
        f"http://localhost:{port}",
    }


def enforce_local_request(
    headers: Mapping[str, str],
    allowed_hosts: set[str],
    allowed_origins: set[str],
) -> None:
    """Reject requests that do not target the local daemon allowlist."""
    host = headers.get("host", "").strip().lower()
    if host not in allowed_hosts:
        raise PermissionError(
            "Host header must target the configured localhost daemon."
        )

    origin = headers.get("origin")
    if origin and origin.strip().lower() not in allowed_origins:
        raise PermissionError("Origin header is not allowed for this daemon.")


def is_valid_bearer_auth(authorization: str | None, expected_token: str) -> bool:
    """Constant-time bearer token validation."""
    if not authorization or not authorization.startswith("Bearer "):
        return False
    presented = authorization[len("Bearer ") :].strip()
    if not presented:
        return False
    return hmac.compare_digest(presented, expected_token)


def validate_reference_wav_path(
    reference_wav: str, voices_root: Path = DEFAULT_VOICES_DIR
) -> Path:
    """Allow only reference audio that resolves inside ~/.voicelayer/voices."""
    if "\x00" in reference_wav:
        raise ValueError("Reference audio path must not contain NUL.")
    requested = os.path.expanduser(reference_wav)
    resolved_path = os.path.realpath(requested)
    root = os.path.realpath(voices_root.expanduser())

    # Keep the equal-root branch separate: only the prefix branch uses caller data.
    # The filesystem root already ends with a separator.
    prefix = root if root == os.sep else root + os.sep
    if resolved_path == root:
        resolved = Path(root)
    elif resolved_path.startswith(prefix):
        resolved = Path(resolved_path)
    else:
        raise PermissionError(f"Reference audio must live under {root}.")

    if os.path.splitext(requested.rstrip(os.sep))[1].lower() != ".wav":
        raise ValueError("Reference audio must be a .wav file.")

    if not resolved.exists():
        raise FileNotFoundError("Reference audio not found.")

    if not resolved.is_file():
        raise ValueError("Reference audio must be a regular file.")

    stats = resolved.stat()
    if stats.st_size > MAX_REFERENCE_WAV_BYTES:
        raise ValueError(
            f"Reference audio exceeds {MAX_REFERENCE_WAV_BYTES // (1024 * 1024)} MB."
        )

    return resolved


def effective_clone_choice(profile, voices_root):
    """Mirror src/tts-settings.ts's read-time legacy voice normalisation (no file rewrite)."""
    engine, name = profile.get("engine"), profile.get("voice")
    if not isinstance(name, str) or not name or engine == "edge":
        return engine, name
    if re.fullmatch(r"(?i)ben|ben-c1", name) and (voices_root / "ben-c1" / "profile.yaml").is_file():
        return "clone", "ben-c1"
    if re.fullmatch(r"(?i)(?:theo|huberman|ben)(?:[-_].*)?", name) and name != "theo-c4s":
        if (voices_root / "theo-c4s" / "profile.yaml").is_file():
            return "clone", "theo-c4s"
        return None, None
    return engine, name


def configured_clone_reference(voices_root, model_path):
    """Read the explicitly selected local clone without touching other profiles."""
    state = Path(os.environ.get("VOICELAYER_STATE_DIR") or Path.home() / ".local/state/voicelayer")
    settings_path = Path(os.environ.get("VOICELAYER_TTS_SETTINGS_PATH") or state / "tts-settings.json")
    try:
        profiles = json.loads(settings_path.read_text()).get("profiles", {})
        for kind in ("short", "long"):
            profile = profiles.get(kind) or {}
            engine, name = effective_clone_choice(profile, voices_root)
            if engine != "clone" or not isinstance(name, str):
                continue
            if not re.fullmatch(r"[^/\\\x00-\x1f]+", name) or name in (".", ".."):
                continue
            profile_path = (voices_root / name / "profile.yaml").resolve()
            if not profile_path.is_relative_to(voices_root.resolve()) or not profile_path.is_file():
                continue
            import yaml

            data = yaml.safe_load(profile_path.read_text())
            if data.get("engine") != "qwen3-tts" or not model_pin_matches(data.get("model"), model_path):
                continue
            clips = data.get("reference_clips") or [{}]
            clip = data.get("reference_clip") or clips[0].get("path")
            transcript = data.get("reference_text") or clips[0].get("text")
            if isinstance(clip, str) and isinstance(transcript, str) and transcript.strip():
                return clip, transcript
    except FileNotFoundError:
        pass
    except Exception as exc:
        logger.warning("Cannot read clone prewarm settings (%s)", type(exc).__name__)
    return None


@contextmanager
def speaker_conditioning(model):
    """Condition generation on the reference's speaker embedding, without its transcript."""
    from tts_clone_runtime import replace_method

    def drop_reference_text(generate):
        @wraps(generate)
        def run(*args, **kwargs):
            # mlx-audio's file API transcribes a reference that comes without text (and
            # needs an STT model for it), so the text goes in and is dropped here, where
            # the model picks ICL or speaker-embedding conditioning. That path also splits
            # the text at newlines by default and silently skips a segment that samples EOS
            # at once, losing its words; ICL never splits, so neither does this.
            return generate(*args, **{**kwargs, "ref_text": None, "split_pattern": ""})
        return run

    with replace_method(model, "generate", drop_reference_text):
        yield


def clone_attempt_limits(text: str) -> tuple[int, float, float]:
    """(tokens per attempt, seconds per attempt, seconds for all attempts) for one request."""
    max_tokens = clone_codec_token_budget(text)
    attempt_seconds = max(12, 8 + max_tokens / QWEN_CODEC_FRAMES_PER_SECOND / 3)
    # Retries share 2.4.16's two-attempt allowance, so a slow host fails no later than
    # before. It is computed from 2.4.16's estimate, not the budget above, which grows
    # for digits and symbols.
    legacy_audio_seconds = 4 + max(len(text.split()), len(text.strip()) / 4)
    legacy_attempt_seconds = max(12, 8 + legacy_audio_seconds / 3)
    return max_tokens, attempt_seconds, 2 * min(attempt_seconds, legacy_attempt_seconds)


def log_discarded_take(text, attempt, conditioning, limit):
    logger.warning(
        "Qwen synthesis discarded: text_sha256=%s attempt=%d/%d conditioning=%s reason=%s",
        hashlib.sha256(text.encode()).hexdigest()[:12], attempt, CLONE_ATTEMPTS,
        conditioning, limit,
    )


def log_speaker_take(text, attempt):
    logger.info(
        "Qwen synthesis used speaker conditioning: text_sha256=%s attempt=%d/%d",
        hashlib.sha256(text.encode()).hexdigest()[:12], attempt, CLONE_ATTEMPTS,
    )


# SpokenLayer matches this exact message to treat the piece as a generation limit.
GENERATION_LIMIT_MESSAGE = "Qwen synthesis exceeded its limits on both attempts"


def synthesize_mp3_bytes(
    generate_audio_func,
    *,
    text: str,
    model,
    ref_audio: Path,
    ref_text: str,
    cancelled: threading.Event,
) -> bytes:
    """Return a complete MP3, retrying a runaway generation with a fresh sample, then speaker conditioning."""
    max_tokens, attempt_seconds, request_seconds = clone_attempt_limits(text)
    request_deadline = monotonic() + request_seconds

    for attempt in range(1, CLONE_ATTEMPTS + 1):
        conditioning = "icl" if attempt <= CLONE_ICL_ATTEMPTS else "speaker"
        try:
            with tempfile.TemporaryDirectory(prefix="voicelayer-tts-") as temp_dir:
                output_file = Path(temp_dir) / "synthesis.mp3"
                with cancellable_generation(
                    model, cancelled, max_tokens=max_tokens,
                    deadline=min(monotonic() + attempt_seconds, request_deadline),
                ), (speaker_conditioning(model) if conditioning == "speaker" else nullcontext()):
                    # The MLX CLI helper can print transcripts even with verbose=False.
                    # Synthesis runs on the daemon's single model executor.
                    with open(os.devnull, "w") as sink, redirect_stdout(sink):
                        generate_audio_func(
                            text=text,
                            model=model,
                            ref_audio=str(ref_audio),
                            ref_text=ref_text,
                            output_path=temp_dir,
                            file_prefix=output_file.stem,
                            audio_format="mp3",
                            join_audio=True,
                            verbose=False,
                            # One step past the budget lets the per-token check stop
                            # a runaway before mlx-audio decodes it.
                            max_tokens=max_tokens + 1,
                        )

                if not output_file.exists():
                    raise RuntimeError(f"mlx-audio did not write {output_file.name}")

                mp3_bytes = output_file.read_bytes()
                if not mp3_bytes:
                    raise RuntimeError(f"mlx-audio wrote empty {output_file.name}")
                if conditioning != "icl":
                    log_speaker_take(text, attempt)
                return mp3_bytes
        except SynthesisLimitReached as limit:
            log_discarded_take(text, attempt, conditioning, limit)

        clear_generation_cache()
        check_cancelled(cancelled)
        if monotonic() >= request_deadline:
            break

    raise RuntimeError(GENERATION_LIMIT_MESSAGE)


RUNAWAY_CUT_REASONS = {
    "codec token cap": "token_cap",
    "audio duration cap": "duration_cap",
    "wall-clock deadline": "deadline",
}


def stream_speech(generate, *, text, model, reference_seconds, cancelled, stages, emit):
    """Emit PCM frames as they are decoded; return the contract's (status, reason).

    The limits and retries are synthesize_mp3_bytes()'s. A take is retried only while none of it
    has been emitted. Once a frame is out, a limit ends the stream as runaway_cut.
    """
    from tts_stream import holds_whole_take, pcm_frames

    max_tokens, attempt_seconds, request_seconds = clone_attempt_limits(text)
    started = monotonic()

    def clock():
        # The file path decodes after its last token, outside every deadline. Decoding between
        # tokens must not spend the same allowance.
        return monotonic() - stages.decode_ms / 1000

    request_deadline = clock() + request_seconds

    def elapsed_ms():
        return (monotonic() - started) * 1000

    for attempt in range(1, CLONE_ATTEMPTS + 1):
        conditioning = "icl" if attempt <= CLONE_ICL_ATTEMPTS else "speaker"
        held = [] if holds_whole_take(conditioning, reference_seconds) else None
        emitted = False
        stages.attempts = attempt
        stages.first_frame_ms = None
        try:
            with cancellable_generation(
                model, cancelled, max_tokens=max_tokens, clock=clock,
                deadline=min(clock() + attempt_seconds, request_deadline),
            ), (speaker_conditioning(model) if conditioning == "speaker" else nullcontext()):
                # The model's own methods are restored before the wrappers around them.
                with contextlib.closing(generate(max_tokens=max_tokens + 1)) as segments:
                    for segment in segments:
                        for pcm in pcm_frames(segment.audio):
                            if stages.first_frame_ms is None:
                                stages.first_frame_ms = elapsed_ms()
                            if held is not None:
                                held.append(pcm)
                                continue
                            if not emitted:
                                stages.released_ms = elapsed_ms()
                            emitted = True
                            emit(pcm)
            stages.generated_ms = elapsed_ms()
            if held:
                stages.released_ms = stages.generated_ms
                for pcm in held:
                    emit(pcm)
            elif not emitted:
                raise RuntimeError("mlx-audio generated no audio")
            if conditioning != "icl":
                log_speaker_take(text, attempt)
            return "ok", None
        except SynthesisLimitReached as limit:
            if emitted:
                logger.warning("Qwen stream cut: text_sha256=%s attempt=%d/%d conditioning=%s reason=%s",
                               hashlib.sha256(text.encode()).hexdigest()[:12], attempt,
                               CLONE_ATTEMPTS, conditioning, limit)
                clear_generation_cache()
                return "runaway_cut", RUNAWAY_CUT_REASONS[str(limit)]
            log_discarded_take(text, attempt, conditioning, limit)

        clear_generation_cache()
        check_cancelled(cancelled)
        if clock() >= request_deadline:
            break

    return "error", GENERATION_LIMIT_MESSAGE


def model_pin_matches(requested_model: str | None, loaded_model_path: str) -> bool:
    """Return true when a profile-pinned model matches this daemon's loaded model."""
    if not requested_model:
        return True

    raw_requested = requested_model.strip()
    if not raw_requested:
        return True
    if "\x00" in raw_requested:
        return False

    loaded = Path(loaded_model_path).expanduser()
    loaded_candidates = {
        str(loaded),
        str(loaded.resolve(strict=False)),
        loaded.name,
    }
    try:
        # Request pins are identities: normalize lexically without filesystem access.
        requested = os.path.expanduser(raw_requested)
        requested_candidates = {
            raw_requested,
            requested,
            os.path.normpath(requested),
        }
    except (ValueError, RuntimeError):
        return False
    return not loaded_candidates.isdisjoint(requested_candidates)


def _model_settings() -> dict:
    path = os.environ.get("VOICELAYER_MODEL_SETTINGS_PATH", "").strip() or str(
        Path(os.environ.get("VOICELAYER_STATE_DIR", "").strip() or Path.home() / ".local/state/voicelayer") / "model-residency.json"
    )
    try:
        raw = json.loads(Path(path).read_text())
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def model_idle_unload_enabled() -> bool:
    """Clone-only default. Keep in sync with cloneKeepWarm in model-residency.ts."""
    flag = os.environ.get("VOICELAYER_MODEL_UNLOAD_WHEN_IDLE")
    if flag is not None:
        return re.fullmatch(r"(?i)(1|true|on|yes)", flag.strip()) is not None
    if os.environ.get("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS") is not None:
        return True
    settings = _model_settings()
    warm = settings.get("clone_keep_warm")
    if isinstance(warm, bool):
        return not warm
    return settings.get("unload_when_idle") is not False


DEFAULT_AWAY_SECONDS = 1800.0


def model_away_seconds() -> float:
    """Presence away threshold, matching modelAwaySeconds() in src/model-residency.ts:
    a defined VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS (strict decimal, else the default),
    then a saved away_unload_seconds, then 30 minutes. Never raises: JSON integers are unbounded
    in Python (10**400 would overflow a float), so the bounds are checked before any conversion."""
    raw = os.environ.get("VOICELAYER_MODEL_AWAY_UNLOAD_SECONDS")
    if raw is not None:
        value = float(raw) if re.fullmatch(r"\s*[0-9]+(\.[0-9]+)?\s*", raw) else math.nan
    else:
        value = _model_settings().get("away_unload_seconds")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            return DEFAULT_AWAY_SECONDS
    if not 0 < value <= 2_147_483:  # exact int/float comparison, no float(int) overflow; NaN fails too
        return DEFAULT_AWAY_SECONDS
    return float(value)


def hid_idle_seconds() -> float | None:
    """System keyboard/mouse idle (IOHIDSystem HIDIdleTime), the same read as the daemon's
    readHidIdleSeconds(). No permission prompt. None when unreadable."""
    try:
        result = subprocess.run(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"],
                                capture_output=True, text=True, timeout=5)
        match = re.search(r'"HIDIdleTime" = (\d+)', result.stdout) if result.returncode == 0 else None
        return int(match.group(1)) / 1e9 if match else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def startup_model_plan(lazy_flag: bool, model_path, voices_root=DEFAULT_VOICES_DIR, hid_reader=None):
    """(preload_model, prewarm_reference) for the CLI. Presence residency (2.4.18): an engine that
    starts while Etan is away (a login with no input, or a relaunch while parked) starts lazy:
    8880 listens, but nothing loads the model or prepares the reference until the first request
    or the daemon's return /load, which then prepares the configured reference too. Only keep-warm mode checks presence.
    It loads eagerly on present or unreadable input."""
    if lazy_flag or model_idle_unload_enabled():
        return False, None
    try:
        hid = (hid_reader or hid_idle_seconds)()
        away = hid is not None and hid >= model_away_seconds()
    except Exception as error:  # the presence check must never stop 8880 from serving
        logger.warning("presence: startup check failed (%s); loading eagerly", type(error).__name__)
        away = False
    if away:
        logger.info("presence: started while away (input idle %ds); the model loads on the first request or /load", hid)
        return False, (lambda: configured_clone_reference(Path(voices_root), model_path))
    return True, configured_clone_reference(Path(voices_root), model_path)


def model_idle_seconds() -> float:
    """Request-idle window, matching modelIdleSeconds() in src/model-residency.ts. Never raises:
    as in model_away_seconds(), a saved JSON integer is bounds-checked before float() (10**400
    would overflow), so an absurd saved value falls back to 600 instead of failing startup."""
    raw = os.environ.get("VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS")
    if raw is not None:
        value = float(raw) if re.fullmatch(r"\s*[0-9]+(\.[0-9]+)?\s*", raw) else math.nan
    else:
        value = _model_settings().get("idle_unload_seconds")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            return 600
    if not 0 < value <= 2_147_483:  # exact int/float comparison, no float(int) overflow; NaN fails too
        return 600
    return float(value)


def create_app(
    model_path: str = str(DEFAULT_MODEL_PATH),
    host: str = "127.0.0.1",
    port: int = DEFAULT_PORT,
    auth_token_file: str | None = None,
    voices_root: str = str(DEFAULT_VOICES_DIR),
    request_retirement=None,
    read_memory=current_process_memory,
    retirement_idle_seconds=RETIREMENT_IDLE_SECONDS,
    server_stopping=lambda: False,
    preload_model=False,
    prewarm_reference=None,
):
    """Create the HTTP daemon. Lifespan owns optional model startup.

    request_retirement starts a graceful stop with the triggering memory sample, once
    synthesis sessions, responses and model jobs are idle. None disables retirement.
    """
    from tts_clone_runtime import (
        QwenCloneRuntime, REFERENCE_CACHE_SIZE, SynthesisStages, reference_identity, replace_method,
    )
    from tts_stream import (
        SAMPLE_RATE, StreamFeed, StreamRefused, StreamRequests, TOKENS_PER_FRAME, WRITE_LIMIT_SECONDS,
        ReaderStalled, ResponseDelivery, make_stream_response, stream_request_id, wants_stream,
    )

    try:
        from fastapi import FastAPI, HTTPException, Request
        from fastapi.exception_handlers import request_validation_exception_handler
        from fastapi.exceptions import RequestValidationError
        from fastapi.middleware.cors import CORSMiddleware
        from fastapi.responses import JSONResponse, Response
        from pydantic import BaseModel
    except ImportError:
        logger.error("FastAPI not installed. Run: pip install fastapi uvicorn")
        sys.exit(1)

    token_file = resolve_auth_token_file(auth_token_file)
    try:
        auth_token = ensure_bearer_token_file(token_file)
    except Exception as exc:
        logger.critical(
            "FATAL: failed to load daemon secret from %s: %s",
            token_file,
            exc,
        )
        sys.exit(1)

    voices_root_path = Path(voices_root).expanduser()
    try:
        voices_root_path = ensure_private_directory(voices_root_path, 0o700)
    except Exception as exc:
        logger.critical(
            "FATAL: failed to prepare voices directory %s: %s",
            voices_root_path,
            exc,
        )
        sys.exit(1)

    allowed_hosts = build_allowed_hosts(port)
    allowed_origins = build_allowed_origins(port)
    startup = None
    startup_finished = not preload_model

    @asynccontextmanager
    async def lifespan(app):
        nonlocal startup, startup_finished
        try:
            if preload_model:
                startup = asyncio.wrap_future(model_executor.submit(preload))
                try:
                    await startup
                except HTTPException:
                    # A failed model load is logged by resident_model. Keep the
                    # listener available for adoption and retry on synthesis.
                    pass
                startup_finished = True
            yield
        finally:
            if retirement_timer is not None:
                retirement_timer.cancel()
            stop_model()

    app = FastAPI(title="VoiceLayer TTS Daemon", version="1.0.0", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[],
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )
    logger.info(f"Using bearer auth token file {token_file}")
    StreamResponse = make_stream_response(Response)
    stream_requests = StreamRequests()

    @app.exception_handler(StreamRefused)
    async def refuse_stream(request: Request, exc: StreamRefused):
        return JSONResponse({"reason": exc.reason}, status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def invalid_body(request: Request, exc: RequestValidationError):
        if isinstance(exc.body, dict) and exc.body.get("stream") is True:
            return JSONResponse({"reason": "text, reference_wav and reference_text must be strings"},
                                status_code=400)
        return await request_validation_exception_handler(request, exc)

    model = None
    clone_runtime = None
    model_load_time = None
    model_lock = threading.RLock()
    model_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="qwen3-model")
    closing = False
    idle_timer = None
    idle_generation = 0
    retirement_disabled = False
    synthesized_references = OrderedDict()
    retiring = False
    retirement_timer = None
    # Event-loop owned: includes each session, admitted response and submitted model job.
    active_work = 0
    # The presence daemon's own /load (2.4.19): it blocks /unload and retirement like client work,
    # but /health reports it apart, so the daemon's warm-up never reads as someone listening.
    maintenance_work = 0
    # Monotonic time the last client work began or ended; None until the first request. Presence residency
    # (src/presence-daemon.ts) reads it through /health so a client that calls 8880 directly (an
    # external read-aloud) counts as someone listening, and /unload refuses while it is recent.
    last_work_at = None
    # Bumped on every admission. /unload records it with its checks and the model worker refuses
    # the unload if it moved, so a synthesis admitted after the checks never has the model dropped
    # in front of it. admission_lock makes the check and the drop atomic against begin_work().
    work_generation = 0
    admission_lock = threading.Lock()

    def retire_if_idle():
        nonlocal retiring
        if active_work or maintenance_work or retirement_disabled or retiring:
            return
        memory = read_memory()
        if memory.over_high_water():
            retiring = request_retirement(memory)

    def begin_work(maintenance=False):
        nonlocal active_work, maintenance_work, last_work_at, work_generation
        with admission_lock:
            work_generation += 1
            if maintenance:
                maintenance_work += 1
            else:
                active_work += 1
        if not maintenance:
            last_work_at = time.monotonic()
        if retirement_timer is not None:
            retirement_timer.cancel()

    def end_work(maintenance=False):
        nonlocal active_work, maintenance_work, retirement_timer, last_work_at
        if maintenance:
            maintenance_work -= 1
        else:
            active_work -= 1
            last_work_at = time.monotonic()
        if (active_work == 0 and maintenance_work == 0 and request_retirement is not None
                and not retirement_disabled and not retiring and not closing):
            retirement_timer = asyncio.get_running_loop().call_later(
                retirement_idle_seconds, retire_if_idle)

    class TrackSynthesisResponse:
        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            delivery = ResponseDelivery(receive, send, lambda: closing or server_stopping())

            async def write(message):
                if scope.get("voicelayer.synthesis_admitted"):
                    await delivery.write(message)
                else:
                    await send(message)

            try:
                await self.app(scope, receive, write)
            except ReaderStalled:
                delivery.abort()
            finally:
                if scope.pop("voicelayer.synthesis_admitted", False):
                    end_work()

    app.add_middleware(TrackSynthesisResponse)

    def check_retirement_baseline(stage):
        nonlocal retirement_disabled
        if request_retirement is None or retirement_disabled:
            return
        baseline = read_memory()
        if baseline.over_high_water():
            retirement_disabled = True
            logger.warning("Clone daemon above its memory limit %s; keeping it running: %s",
                           stage, baseline.figures())

    def unload_model(generation, idle=False):
        nonlocal model, clone_runtime, idle_timer
        with model_lock:
            if generation != idle_generation:
                return
            if idle and not model_idle_unload_enabled():
                # Unload when idle was switched off after this timer was armed: the model stays.
                idle_timer = None
                return
            model = None
            clone_runtime = None
            synthesized_references.clear()
            idle_timer = None
            gc.collect()
            if "mlx.core" in sys.modules:
                sys.modules["mlx.core"].clear_cache()

    def queue_unload(generation):
        with model_lock:
            if not closing:
                model_executor.submit(unload_model, generation, True)

    def arm_idle_timer():
        """On the model worker only: a generation holds model_lock until it ends. While a stream is
        still being delivered the timer stays off; its close arms it."""
        nonlocal idle_timer
        with model_lock:
            if idle_timer:
                idle_timer.cancel()
            if model is not None and not stream_requests.live and model_idle_unload_enabled():
                idle_timer = threading.Timer(model_idle_seconds(), queue_unload, args=(idle_generation,))
                idle_timer.daemon = True
                idle_timer.start()

    @contextmanager
    def resident_model(stages):
        nonlocal model, clone_runtime, model_load_time, idle_generation
        with model_lock:
            idle_generation += 1
            if idle_timer:
                idle_timer.cancel()
            try:
                if model is None:
                    start = time.monotonic()
                    try:
                        with stages.measure("load_ms"):
                            from mlx_audio.tts.utils import load as load_tts_model
                            model = load_tts_model(model_path)
                            clone_runtime = QwenCloneRuntime.for_model(model)
                        model_load_time = time.monotonic() - start
                    except Exception as exc:
                        logger.error("Failed to load model: %s. Download with hf download mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit --local-dir <base-model-directory>", exc)
                        raise HTTPException(503, "Model could not be loaded. Check daemon logs.") from exc
                    check_retirement_baseline("after model load")
                yield
            finally:
                arm_idle_timer()

    def unload_for_presence(checked_generation):
        """Presence park (2.4.18): drop the model, keep this process and its 8880 listener. Runs on
        the model worker, so it waits for a job already queued; a request after it loads on demand.
        Work admitted since /unload's checks (checked_generation) refuses the unload as busy."""
        nonlocal idle_generation, model, clone_runtime, idle_timer
        with model_lock:
            with admission_lock:
                if work_generation != checked_generation:
                    return "busy"
                if model is None:
                    return "not-loaded"
                idle_generation += 1
                if idle_timer:
                    idle_timer.cancel()
                model = None
                clone_runtime = None
                synthesized_references.clear()
                idle_timer = None
            gc.collect()
            if "mlx.core" in sys.modules:
                sys.modules["mlx.core"].clear_cache()
        return "unloaded"

    def stop_model():
        nonlocal idle_generation, closing
        with model_lock:
            closing = True
            idle_generation += 1
            if idle_timer:
                idle_timer.cancel()
        model_executor.submit(unload_model, idle_generation).result()
        model_executor.shutdown(wait=True)

    def preload():
        stages = SynthesisStages()
        started = time.perf_counter()
        with resident_model(stages):
            reference = prewarm_reference() if callable(prewarm_reference) else prewarm_reference
            if reference is not None and clone_runtime is not None:
                try:
                    clip, transcript = reference
                    path = validate_reference_wav_path(clip, voices_root_path)
                    clone_runtime.prewarm(path, transcript, stages)
                except Exception as exc:
                    logger.warning("Cannot prewarm configured clone (%s)", type(exc).__name__)
        logger.info(
            "tts_startup total_ms=%.2f load_ms=%.2f wav_ms=%.2f speaker_ms=%.2f "
            "reference_embed_ms=%.2f conditioning_ms=%.2f decode_ms=%.2f",
            (time.perf_counter() - started) * 1000, stages.load_ms, stages.wav_ms,
            stages.speaker_ms, stages.reference_embed_ms, stages.conditioning_ms, stages.decode_ms,
        )

    class SynthesizeRequest(BaseModel):
        text: str
        reference_wav: str  # path to 24kHz mono 16-bit PCM WAV
        reference_text: str  # transcript of the reference audio
        model: str | None = None  # profile-pinned model identity/path
        # Checked by hand, so a body without stream: true keeps today's answers.
        stream: Any = None
        request_id: Any = None
        priority: Any = None

    class SynthesizeResponse(BaseModel):
        audio_b64: str  # base64-encoded MP3
        duration_ms: float

    def guard_request(request: Request) -> None:
        try:
            enforce_local_request(
                request.headers,
                allowed_hosts,
                allowed_origins,
            )
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc

        if not is_valid_bearer_auth(
            request.headers.get("authorization"), auth_token
        ):
            raise HTTPException(
                401,
                "Bearer token required.",
                headers={"WWW-Authenticate": "Bearer"},
            )

    class SynthesisSession(Response):
        # The client waits for the body marker before sending its first piece.
        # Disconnect, including a client process exit, releases the session.
        async def __call__(self, scope, receive, send):
            if retiring or server_stopping():
                await Response(status_code=503)(scope, receive, send)
                return
            if request_retirement is None:
                await Response("ready")(scope, receive, send)
                return
            begin_work()
            try:
                await send({"type": "http.response.start", "status": 200,
                            "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"ready", "more_body": True})
                while not server_stopping():
                    try:
                        message = await asyncio.wait_for(receive(), timeout=1)
                        if message["type"] == "http.disconnect":
                            return
                    except asyncio.TimeoutError:
                        pass
                # External shutdown must not wait for a paused client's session to end.
                await send({"type": "http.response.body", "body": b"", "more_body": False})
            finally:
                end_work()

    @app.post("/synthesis-session")
    async def synthesis_session(request: Request):
        guard_request(request)
        return SynthesisSession()

    def submit_synthesis(job, *args):
        """Queue one job on the model worker and count it until it has really finished."""
        work = model_executor.submit(job, *args, enqueued=time.perf_counter())
        # A disconnected HTTP task can finish before its model thread unwinds.
        begin_work()
        stream_requests.jobs.append(work)

        def finished():
            stream_requests.jobs.remove(work)
            end_work()

        loop = asyncio.get_running_loop()
        work.add_done_callback(lambda _: loop.call_soon_threadsafe(finished))
        return work

    def open_stream(req, request):
        request_id = stream_request_id(req.request_id, req.priority)
        if not req.text.strip():
            raise StreamRefused(400, "text must be a non-empty string")
        if retiring or closing or server_stopping() or not startup_finished:
            raise StreamRefused(503, "engine_unavailable")
        if not model_pin_matches(req.model, model_path):
            raise StreamRefused(400, "model does not match the loaded model")
        try:
            try:
                ref_path = validate_reference_wav_path(req.reference_wav, voices_root=voices_root_path)
            except PermissionError:
                raise StreamRefused(403, "reference_wav is outside the voices directory") from None
            # A permitted path can still deny reads. Probe one byte before reserving the id.
            with ref_path.open("rb", buffering=0) as clip:
                clip.read(1)
        except (OSError, ValueError):
            raise StreamRefused(400, "reference_wav is not a readable reference clip") from None
        stream_requests.admit(request_id)
        begin_work()
        request.scope["voicelayer.synthesis_admitted"] = True
        feed = StreamFeed(asyncio.get_running_loop())
        work = submit_synthesis(stream_resident, req, ref_path, feed)

        def close():
            work.cancel()  # a job still waiting never runs; a running one sees feed.cancelled
            stream_requests.release(request_id)
            if not stream_requests.live and not closing:
                model_executor.submit(arm_idle_timer)

        return StreamResponse(
            request_id, feed, queue_position=lambda: stream_requests.ahead_of(work),
            stopping=lambda: closing or server_stopping(), on_close=close,
        )

    @app.post("/synthesize", response_model=SynthesizeResponse)
    async def synthesize(req: SynthesizeRequest, request: Request):
        guard_request(request)
        if wants_stream(req.stream):
            return open_stream(req, request)
        if not req.text.strip():
            raise HTTPException(400, "text must not be empty")
        if not startup_finished:
            if startup is None:
                raise HTTPException(503, "TTS startup is pending.")
            await asyncio.shield(startup)
        begin_work()
        request.scope["voicelayer.synthesis_admitted"] = True
        cancelled = threading.Event()
        work = submit_synthesis(synthesize_resident, req, request, cancelled)
        future = asyncio.wrap_future(work)
        try:
            while not future.done():
                if await request.is_disconnected():
                    raise SynthesisCancelled("Synthesis client disconnected")
                await asyncio.wait({future}, timeout=0.025)
            return await future
        except SynthesisCancelled as exc:
            raise HTTPException(499, str(exc)) from exc
        finally:
            cancelled.set()
            future.cancel()

    def synthesize_resident(req, request, cancelled, *, enqueued):
        stages = SynthesisStages(queue_ms=(time.perf_counter() - enqueued) * 1000)
        try:
            check_cancelled(cancelled)
            with resident_model(stages):
                try:
                    check_cancelled(cancelled)
                    return synthesize_loaded(req, request, cancelled, stages)
                except SynthesisCancelled:
                    clear_generation_cache()
                    raise
        finally:
            stages.log(req.text)

    def stream_resident(req, ref_path, feed, *, enqueued):
        """Model-worker half of one stream: always ends the feed, unless the client is gone."""
        if not feed.started.wait(WRITE_LIMIT_SECONDS):  # no model work before `start` is sent
            feed.cancelled.set()
        stages = SynthesisStages(queue_ms=(time.perf_counter() - enqueued) * 1000)
        status, reason = "error", "synthesis failed"
        try:
            check_cancelled(feed.cancelled)
            if model is None:
                feed.state("loading")
            with resident_model(stages):
                try:
                    check_cancelled(feed.cancelled)
                    feed.state("generating")
                    status, reason = stream_loaded(req, ref_path, feed, stages)
                except SynthesisCancelled:
                    clear_generation_cache()
                    raise
        except SynthesisCancelled:
            status, reason = "cancelled", "engine_stopped" if server_stopping() or closing else "client"
        except HTTPException:
            reason = "model could not be loaded"  # resident_model logged the cause
        except Exception as exc:
            logger.error("Stream synthesis failed (%s)", type(exc).__name__)
        finally:
            stages.log(req.text)
            stages.log_stream(req.text, status, reason)
            feed.end(status, reason, stages.stream_figures())

    def stream_loaded(req, ref_path, feed, stages):
        model_type = getattr(getattr(model, "config", None), "tts_model_type", None)
        if model_type is not None and model_type != "base":
            return "error", "clone_model_incompatible"
        key = reference_identity(ref_path, req.reference_text) if request_retirement is not None else None
        # Without the matching runtime the library's own incremental decode is not trusted: the
        # take is decoded whole and then sent in frames, which is correct but no faster.
        incremental = clone_runtime is not None
        conditioning = (clone_runtime.condition(ref_path, req.reference_text, stages, stream=True)
                        if incremental else nullcontext())
        with conditioning as waveform:
            def generate(max_tokens):
                with replace_method(model, "generate", stages.timed_segments):
                    # generate_audio() plays what it streams, so call the model with the
                    # arguments generate_audio() passes for the file path.
                    yield from model.generate(
                        text=req.text, voice="af_heart", speed=1.0, lang_code="en",
                        ref_audio=waveform if waveform is not None else str(ref_path),
                        ref_text=req.reference_text, temperature=0.7, verbose=False,
                        stream=incremental, streaming_interval=TOKENS_PER_FRAME / QWEN_CODEC_FRAMES_PER_SECOND,
                        instruct=None, use_zero_spk_emb=False, max_tokens=max_tokens,
                    )

            outcome = stream_speech(
                generate, text=req.text, model=model, cancelled=feed.cancelled, stages=stages,
                reference_seconds=None if waveform is None else waveform.size / SAMPLE_RATE,
                emit=feed.audio,
            )
        if outcome[0] == "ok" and key is not None:
            note_synthesized_reference(key)
        return outcome

    def note_synthesized_reference(key):
        if key not in synthesized_references:
            check_retirement_baseline("after first synthesis for reference")
            synthesized_references[key] = None
            if len(synthesized_references) > REFERENCE_CACHE_SIZE:
                synthesized_references.popitem(last=False)
        synthesized_references.move_to_end(key)

    def synthesize_loaded(req: SynthesizeRequest, request: Request, cancelled, stages):
        """Synthesize speech using a bearer-authenticated WAV under ~/.voicelayer/voices/."""
        guard_request(request)

        if model is None:
            raise HTTPException(503, "Model not loaded. Check daemon logs.")

        if not req.text.strip():
            raise HTTPException(400, "text must not be empty")

        # Model directory names are user-controlled; MLX's loaded config is
        # authoritative. Never load a second model in response to a request.
        model_type = getattr(getattr(model, "config", None), "tts_model_type", None)
        if model_type is not None and model_type != "base":
            return JSONResponse(
                status_code=409,
                content={
                    "code": "clone_model_incompatible",
                    "detail": (
                        f"Daemon loaded {model_path!r} (type {model_type!r}); "
                        "voice cloning needs a Qwen3-TTS Base model (tts_model_type=base). "
                        "Run `hf download mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit "
                        "--local-dir <base-model-directory>`, then start "
                        "`voicelayer daemon --model <base-model-directory>` "
                        "and set the profile's model_path to the same model."
                    ),
                },
            )

        if not model_pin_matches(req.model, model_path):
            logger.error(
                "Model mismatch: profile pinned %s but daemon loaded %s",
                req.model,
                model_path,
            )
            raise HTTPException(
                409,
                f"model mismatch: profile pinned {req.model!r} but daemon loaded {str(model_path)!r}",
            )

        try:
            ref_path = validate_reference_wav_path(
                req.reference_wav,
                voices_root=voices_root_path,
            )
        except FileNotFoundError as exc:
            raise HTTPException(400, str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        start = time.time()
        try:
            from mlx_audio.tts.generate import generate_audio
            key = reference_identity(ref_path, req.reference_text) if request_retirement is not None else None
            conditioning = clone_runtime.condition(ref_path, req.reference_text, stages) if clone_runtime else nullcontext()
            with conditioning as waveform:
                def generate_with_reference(**kwargs):
                    if waveform is not None:
                        kwargs["ref_audio"] = waveform
                    with replace_method(model, "generate", stages.timed_segments):
                        generate_audio(**kwargs)

                try:
                    with stages.measure("encode_ms"):
                        mp3_bytes = synthesize_mp3_bytes(
                            generate_with_reference,
                            text=req.text,
                            model=model,
                            ref_audio=ref_path,
                            ref_text=req.reference_text,
                            cancelled=cancelled,
                        )
                        audio_b64 = base64.b64encode(mp3_bytes).decode("ascii")
                finally:
                    # The file API encompasses model iteration followed by MP3 encoding.
                    # A failed request still logs only the time outside model iteration.
                    stages.encode_ms = max(0, stages.encode_ms - stages.iteration_ms)

            duration_ms = (time.time() - start) * 1000
            if key is not None:
                note_synthesized_reference(key)
            logger.info(
                f"Synthesized {len(req.text)} chars in {duration_ms:.0f}ms"
            )

            return SynthesizeResponse(
                audio_b64=audio_b64,
                duration_ms=duration_ms,
            )
        except Exception as e:
            logger.error("Synthesis failed (%s)", type(e).__name__)
            raise HTTPException(500, f"Synthesis failed: {str(e)}")

    @app.get("/health")
    async def health(request: Request):
        guard_request(request)
        if not startup_finished:
            raise HTTPException(503, "TTS startup is pending.")

        return {
            "status": "ok",
            "model_path": str(model_path),
            "model_loaded": model is not None,
            "model_load_time_s": model_load_time,
            "pid": os.getpid(),
            "active_work": active_work,
            "maintenance_work": maintenance_work,
            "idle_s": None if last_work_at is None else round(time.monotonic() - last_work_at, 3),
        }

    @app.post("/unload")
    async def unload(request: Request):
        """Presence park: unload the model only when nothing is in flight and the last work is at
        least min_idle_s old. The process keeps serving; the next synthesis loads on demand."""
        guard_request(request)
        try:
            body = await request.json()
        except Exception:
            body = {}
        raw = body.get("min_idle_s", 0) if isinstance(body, dict) else 0
        min_idle_s = float(raw) if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw >= 0 else 0.0
        if not startup_finished and startup is not None:
            await asyncio.shield(startup)
        if active_work or maintenance_work:
            return {"status": "busy", "active_work": active_work, "maintenance_work": maintenance_work}
        idle_s = None if last_work_at is None else time.monotonic() - last_work_at
        if idle_s is not None and idle_s < min_idle_s:
            return {"status": "recent", "idle_s": round(idle_s, 3)}
        status = await asyncio.wrap_future(model_executor.submit(unload_for_presence, work_generation))
        logger.info("presence unload: %s", status)
        return {"status": status}

    @app.post("/load")
    async def load(request: Request):
        """Return from away: load the model and prewarm the configured reference in this process."""
        guard_request(request)
        if not startup_finished and startup is not None:
            await asyncio.shield(startup)
        begin_work(maintenance=True)  # blocks /unload and retirement; never reported as a listener
        try:
            await asyncio.wrap_future(model_executor.submit(preload))
        finally:
            end_work(maintenance=True)
        return {"status": "loaded" if model is not None else "not-loaded", "model_load_time_s": model_load_time}

    @app.post("/warmup")
    async def warmup(request: Request):
        """Pre-warm model with a short synthesis (Metal shader compilation)."""
        guard_request(request)

        # Find any WAV file to use as reference for warmup
        # This is just to trigger Metal compilation, output is discarded
        return {"status": "warmup_skipped", "reason": "no reference audio for warmup"}

    return app


def main():
    parser = argparse.ArgumentParser(description="VoiceLayer TTS Daemon")
    parser.add_argument(
        "--model",
        type=str,
        default=str(DEFAULT_MODEL_PATH),
        help=f"Path to quantized Qwen3-TTS model (default: {DEFAULT_MODEL_PATH})",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Port to listen on (default: {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--host",
        type=str,
        default="127.0.0.1",
        help="Host to bind to (default: 127.0.0.1)",
    )
    parser.add_argument("--lazy-model", action="store_true",
                        help="Load on the first synthesis instead of at service startup.")
    parser.add_argument(
        "--daemon-secret-file",
        "--auth-token-file",
        type=str,
        default=None,
        dest="auth_token_file",
        help=(
            "Bearer secret file shared with the TypeScript bridge "
            f"(default: {DEFAULT_AUTH_TOKEN_FILE})"
        ),
    )
    args = parser.parse_args()

    try:
        import uvicorn
    except ImportError:
        logger.error("uvicorn not installed. Run: pip install uvicorn")
        sys.exit(1)

    # Reserve before app construction / lifespan model loading. A competing
    # VoiceBar, CLI or legacy launchd listener wins without a second model load.
    # No SO_REUSEPORT: the kernel is the final arbiter after the health probe.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind((args.host, args.port))
            listener.listen(128)
        except OSError:
            logger.error("TTS endpoint occupied or unavailable; refusing another engine")
            sys.exit(1)
        retirement = threading.Event()
        server_holder: list = []

        def request_retirement(memory):
            return request_server_retirement(server_holder[0], retirement, memory)

        def server_stopping():
            return bool(server_holder and server_holder[0].should_exit)

        preload_model, prewarm_reference = startup_model_plan(args.lazy_model, args.model)
        app = create_app(
            args.model,
            host=args.host,
            port=args.port,
            auth_token_file=args.auth_token_file,
            request_retirement=request_retirement if restart_owner_confirmed() else None,
            server_stopping=server_stopping,
            preload_model=preload_model,
            prewarm_reference=prewarm_reference,
        )
        logger.info(f"Starting TTS daemon on {args.host}:{args.port}")
        server = uvicorn.Server(uvicorn.Config(app, fd=listener.fileno(), log_level="warning"))
        server_holder.append(server)
        server.run()
    if retirement.is_set():
        sys.exit(RESTART_OWNER_EXIT_CODE)


if __name__ == "__main__":
    from mlx_start import tokenizer_only
    tokenizer_only(voice=True)
    main()
