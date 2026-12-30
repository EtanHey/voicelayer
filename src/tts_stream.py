"""Streaming half of the clone daemon: the wire side of docs/streaming-contract.md v1.

The model worker produces PCM and calls StreamFeed; the event loop owns StreamResponse and
StreamRequests. Nothing here touches the model, so it is tested without MLX.
"""

import asyncio
import base64
import json
import logging
import re
import threading
import time
from collections import OrderedDict

logger = logging.getLogger("tts-daemon")

SAMPLE_RATE = 24_000
TOKENS_PER_FRAME = 4  # 80 ms of sound per codec token
FRAME_SAMPLES = 1_920 * TOKENS_PER_FRAME
BYTES_PER_SAMPLE = 2
CONTENT_TYPE = "application/x-ndjson"
PRIORITIES = ("interactive", "prefetch", "batch")
ID_REUSE_SECONDS = 30
# The contract allows 5 s between frames before the first audio.
HEARTBEAT_SECONDS = 2
STOP_POLL_SECONDS = 0.5
# How long one write may wait for a reader that takes nothing. A reader keeps reading while its
# playback is paused (contract §5), so only a stuck one reaches this.
WRITE_LIMIT_SECONDS = 30
# What is left of the whole response once the engine is stopping and the reader is behind. VoiceBar
# kills the engine 3 s after asking it to stop.
STOP_WRITE_SECONDS = 1
DELIVERY_POLL_SECONDS = 0.05
UUID_V4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

# A runaway take is only recognised when it passes its token budget, so the one hold that keeps
# every discarded take unheard is the whole take. Takes prompted with a short reference (10 s:
# 0 of 84) or with the speaker embedding alone (0 of 24) did not run away when measured. Takes
# prompted with the 90 s reference did, in 1 to 30 % of takes for most pieces.
# No length between 10 s and 90 s was measured, so anything clearly past 10 s is held.
LIVE_REFERENCE_SECONDS = 15


class StreamRefused(Exception):
    """A request answered with a plain JSON reason instead of a stream."""

    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


class ReaderStalled(Exception):
    """The reader is connected but has taken nothing for as long as a write may wait."""


def holds_whole_take(conditioning, reference_seconds):
    """True when a take must finish normally before any of it is sent."""
    if conditioning != "icl":
        return False
    return reference_seconds is None or reference_seconds > LIVE_REFERENCE_SECONDS


def wants_stream(value):
    """Absent, null and false keep the file answer. Anything but a boolean is refused."""
    if value is None or value is False:
        return False
    if value is True:
        return True
    raise StreamRefused(400, "stream must be a boolean")


def stream_request_id(request_id, priority):
    """The lowercase request id, once the stream-only fields are valid."""
    if not isinstance(request_id, str) or not UUID_V4.fullmatch(request_id.lower()):
        raise StreamRefused(400, "request_id must be a UUIDv4")
    if priority is not None and priority not in PRIORITIES:
        raise StreamRefused(400, f"priority must be one of {'|'.join(PRIORITIES)}")
    return request_id.lower()


def pcm_frames(audio):
    """Split float audio into contract frames, with the same int16 rounding as the MP3 path."""
    import numpy as np

    samples = np.clip(np.asarray(audio, dtype=np.float32).reshape(-1), -1.0, 1.0)
    pcm = (samples * 32767).astype("<i2").tobytes()
    step = FRAME_SAMPLES * BYTES_PER_SAMPLE
    return [pcm[start:start + step] for start in range(0, len(pcm), step)]


class StreamRequests:
    """Event-loop owned: ids in use, ids used in the last 30 s, and the model worker's queue."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.live = set()
        self.ended = OrderedDict()
        self.jobs = []

    def admit(self, request_id):
        now = self.clock()
        while self.ended and now - next(iter(self.ended.values())) >= ID_REUSE_SECONDS:
            self.ended.popitem(last=False)
        if request_id in self.live or request_id in self.ended:
            raise StreamRefused(409, "request_id is live or recently used; retry with a new id")
        self.live.add(request_id)

    def release(self, request_id):
        self.live.discard(request_id)
        self.ended[request_id] = self.clock()

    def ahead_of(self, job):
        return self.jobs.index(job) if job in self.jobs else 0


class StreamFeed:
    """Carries one request from the model worker to its response. Worker calls never wait for the
    client: the token budget bounds what can queue up."""

    def __init__(self, loop):
        self.loop = loop
        self.items = asyncio.Queue()
        self.cancelled = threading.Event()
        # Set once `start` is written, and when the response closes without having written it.
        self.started = threading.Event()

    def _put(self, *item):
        self.loop.call_soon_threadsafe(self.items.put_nowait, item)

    def state(self, name):
        self._put("state", name)

    def audio(self, pcm):
        self._put("audio", pcm)

    def end(self, status, reason=None, stages=None):
        self._put("end", status, reason, stages)


class ResponseDelivery:
    """Bound each send and the final drain, sharing one shutdown allowance."""

    def __init__(self, receive, send, stopping):
        # ASGI cannot cut off a stuck reader. Uvicorn's receive method owns the transport.
        self.transport = getattr(getattr(receive, "__self__", None), "transport", None)
        self.send = send
        self.stopping = stopping
        self.stop_deadline = None

    async def write(self, message):
        if message["type"] == "http.response.start":
            # Keep the final drain and any abort confined to this response.
            headers = [(k, v) for k, v in message["headers"] if k != b"connection"]
            message = dict(message, headers=headers + [(b"connection", b"close")])
        await self.within_limit(self.send(message))
        if message["type"] == "http.response.body" and not message.get("more_body"):
            await self.within_limit(self.drain())

    async def drain(self):
        while self.transport is not None and self.transport.get_write_buffer_size():
            await asyncio.sleep(DELIVERY_POLL_SECONDS)

    def abort(self):
        logger.warning("Response closed: its reader stopped reading")
        if self.transport is not None:
            self.transport.abort()

    async def within_limit(self, waiting):
        """Wait for the reader, but not for ever, and hardly at all once the engine is stopping."""
        waiting = asyncio.ensure_future(waiting)
        deadline = time.monotonic() + WRITE_LIMIT_SECONDS
        try:
            while not (await asyncio.wait({waiting}, timeout=min(
                    STOP_POLL_SECONDS, max(0, deadline - time.monotonic()))))[0]:
                now = time.monotonic()
                if self.stopping():
                    self.stop_deadline = self.stop_deadline or now + STOP_WRITE_SECONDS
                    deadline = min(deadline, self.stop_deadline)
                if now >= deadline:
                    raise ReaderStalled
            waiting.result()
        finally:
            waiting.cancel()


def make_stream_response(Response):
    """Build the ASGI response class without importing Starlette at module load."""

    class StreamResponse(Response):
        media_type = CONTENT_TYPE

        def __init__(self, request_id, feed, *, queue_position, stopping, on_close):
            super().__init__(media_type=CONTENT_TYPE, headers={"cache-control": "no-store"})
            self.request_id = request_id
            self.feed = feed
            self.queue_position = queue_position
            self.stopping = stopping
            self.on_close = on_close
            self.client_gone = False

        async def watch_client(self, receive):
            while (await receive())["type"] != "http.disconnect":
                pass
            # Wakes write_frames(), whose exit frees the model worker. The server itself releases a
            # send that was stuck on a client that left.
            self.client_gone = True
            self.feed.items.put_nowait(("gone",))

        async def __call__(self, scope, receive, send):
            headers = [(k, v) for k, v in self.raw_headers if k != b"content-length"]
            watcher = asyncio.create_task(self.watch_client(receive))

            async def write(frame, last=False):
                message = {"type": "http.response.body", "more_body": not last,
                           "body": json.dumps(frame, separators=(",", ":")).encode() + b"\n"}
                await send(message)

            try:
                await send({"type": "http.response.start", "status": 200, "headers": headers})
                await self.write_frames(write)
            finally:
                self.feed.cancelled.set()
                self.feed.started.set()
                watcher.cancel()
                self.on_close()

        async def write_frames(self, write):
            state = "queued"
            sequence = 0
            samples = 0
            # The worker always announces the next state itself, so an idle unload between
            # admission and the job can never make a state move backward.
            await write({"type": "start", "request_id": self.request_id, "sample_rate": SAMPLE_RATE,
                         "channels": 1, "format": "s16le", "state": state,
                         "queue_position": self.queue_position()})
            self.feed.started.set()
            state_written_at = time.monotonic()
            while not self.client_gone:
                try:
                    item = await asyncio.wait_for(self.feed.items.get(), timeout=STOP_POLL_SECONDS)
                except asyncio.TimeoutError:
                    item = ("idle",)
                if self.client_gone:
                    return
                kind = item[0]
                if kind != "end" and self.stopping():
                    self.feed.cancelled.set()
                    kind, item = "end", ("end", "cancelled", "engine_stopped", None)
                if kind == "audio":
                    count = len(item[1]) // BYTES_PER_SAMPLE
                    await write({"type": "audio", "seq": sequence, "sample_offset": samples,
                                 "samples": count, "pcm": base64.b64encode(item[1]).decode("ascii")})
                    sequence += 1
                    samples += count
                elif kind == "end":
                    _, status, reason, stages = item
                    frame = {"type": "end", "status": status, "total_samples": samples,
                             "duration_ms": samples / (SAMPLE_RATE / 1000)}
                    if reason is not None:
                        frame["reason"] = reason
                    if status == "runaway_cut":
                        frame["cut_at_sample"] = samples
                    if stages is not None:
                        frame["stages"] = stages
                    await write(frame, last=True)
                    return
                elif sequence == 0:
                    if kind == "state":
                        state = item[1]
                    elif time.monotonic() - state_written_at < HEARTBEAT_SECONDS:
                        continue
                    frame = {"type": "state", "request_id": self.request_id, "state": state}
                    if state == "queued":
                        frame["queue_position"] = self.queue_position()
                    await write(frame)
                    state_written_at = time.monotonic()

    return StreamResponse
