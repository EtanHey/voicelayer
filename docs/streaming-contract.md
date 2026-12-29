# VoiceLayer streaming contract v1 (clone synthesis)

Status: published for 2.4.17, amended the same day (request states, timed deadlines). The daemon streams; "What the
daemon does today" (§7) lists what it does not do yet. Producer: the VoiceLayer clone daemon
(streaming mode). Consumer: SpokenLayer's stream client. A stub server that speaks this contract (`scripts/clone-stream-stub.ts`)
lands first, so a client can be built before the daemon streams. Both are checked by the same validators in
`src/streaming/contract.ts`: `validateStream()` (grammar) and `validateTimedStream()` (grammar plus the §5 deadlines).

## 1. Call
`POST /synthesize` on the existing clone daemon (port 8880, same bearer token as today), body = today's fields plus:
- `stream: true` (absent or false = today's behaviour, byte-identical).
- `request_id`: client-chosen UUIDv4, unique per attempt. A retry is a new request with a new id, never a reuse.
- `priority`: `"interactive" | "prefetch" | "batch"` (default `interactive`).

Responses: `200` + NDJSON stream; `409` if the id is live or tombstoned; `400` bad body; `503 {"reason":"engine_unavailable"}` if the
engine cannot admit (parked/away and not yet loaded is NOT 503: it is admitted and waits; see §5).

"Tombstoned" here means an id already used: a request that is live, or that ended within the last 30 s. The one exception is the
pre-admission tombstone of §3: the first POST for an id cancelled before it arrived gets `start` + `end{cancelled,client}`;
any later POST with that id is a `409`.

## 2. Frames
`Content-Type: application/x-ndjson`, one JSON object per line, flushed per frame. Sample format: PCM signed 16-bit little-endian,
24,000 Hz, mono.
1. `{"type":"start","request_id","sample_rate":24000,"channels":1,"format":"s16le","state":"queued"|"loading"|"generating","queue_position":n}`
   — on admission, before any GPU work. Exactly once, first. `request_id` is the lowercase canonical UUID: the daemon lowercases
   the id it was sent, and clients compare ids case-insensitively. `queue_position` is the number of requests that will run
   before this one (0 = next).
1a. `{"type":"state","request_id","state":"queued"|"loading"|"generating","queue_position"?}` — sent on every state change after
   `start`, and repeated at least every 5 s in ANY state (`generating` included) until the first `audio` frame, so a waiting
   request is visibly alive. A repeat of the current state is a heartbeat, not an error: after a load, `generating` can last up to
   the rest of the 10 s loading clock, longer than the 5 s gap. Never sent after the first `audio` frame. States never move
   backward: `queued` → `loading`? → `generating`. The first `audio` frame comes only after `generating` has been announced (by
   `start` or a `state` frame).
2. `{"type":"audio","seq":k,"sample_offset":o,"samples":n,"pcm":"<base64>"}` — `seq` counts up from 0 with no gaps; `sample_offset` of
   frame k equals the offset plus samples of frame k−1 (first is 0). Frames are about 320 ms (7,680 samples); the last may be shorter.
   A frame's audio never overlaps another frame's or includes reference audio. `pcm` decodes to exactly 2 × `samples` bytes.
3. `{"type":"end","status":"ok"|"runaway_cut"|"cancelled"|"error","total_samples","duration_ms","reason"?,"cut_at_sample"?,"stages"?}` —
   exactly once, last, unless the client disconnected first. `reason` values: `token_cap`, `duration_cap`, `deadline`, `repetition`
   (runaway_cut); `client`, `preempted`, `superseded`, `engine_stopped` (cancelled); free text with no audio or text content (error).
   `cut_at_sample` = `total_samples` = the last delivered sample (the frame that crossed the bound is never sent).
   `total_samples` is always the sum of the delivered frames' samples.

Retries are never audible: the daemon may discard a runaway take and sample again only while no `audio` frame of that request has
been sent. After the first `audio` frame it never restarts the request: a limit ends it `runaway_cut`. A preempted request ends `cancelled/preempted`
and the client re-asks with a new `request_id` if it still wants the audio.

## 3. Cancel and selection changes
- `DELETE /synthesize/{request_id}` (same token). Reply `{"state":"queued"|"running"|"done"|"unknown"}` is sent only after the
  daemon has stopped generating AND discarded every undelivered frame: no `audio` or `state` frame is written to the stream after
  the reply. The only frame that may follow the reply is the terminal `end{status:"cancelled",reason:"client"}`, which ends the
  stream. Bound: the reply comes within 1 s; past that the daemon replies `{"state":"stopping"}`, still writes no `audio` or `state`
  frame after it, and writes that `end` once generation has stopped. A request whose generation already finished but whose
  response is not yet fully delivered is fenced the same way: the reply is `done`, the undelivered frames are discarded, and the
  stream ends `end{cancelled,client}` with `total_samples` = the samples actually delivered.
- Cancel before admission: a DELETE for an id the daemon has not seen leaves a 30 s tombstone and replies `unknown`. A later POST with
  that id gets `start` then immediately `end{cancelled,client}` with no audio.
- Disconnect cancels the stream. An HTTP disconnect event wakes the writer. The file route polls about every 25 ms.
- Selection changed / Stop / same-client replace / stale prefetch: the client sends DELETE for every live id it owns, then
  stops reading. It must also stop its own playback at once (the daemon's fence covers delivery, not audio already buffered on the client).
- Promote: `PATCH /synthesize/{request_id}` `{"priority":"interactive"}` raises a queued or running prefetch in place (no restart),
  so "play the text I just prefetched" reuses the work. Lowering is not supported. Replies: `200 {"state":"queued"|"running","priority":"interactive"}`;
  `404 {"state":"unknown"}`; `409 {"state":"done"}`; `400` for any other body.

## 4. Ordering and priority
- Within a request: strictly in `seq` order.
- One engine worker. Queue order: interactive, then prefetch, then batch; FIFO within a class. An interactive arrival preempts a
  running prefetch/batch request at its next frame boundary (that request ends `cancelled/preempted`). A promotion to interactive
  counts as an interactive arrival, and joins the tail of the interactive class.
- Not interruptible (an interactive request waits for these to finish): prefill of a running request, a model load, and a
  running non-stream (file-mode) job's final decode. Interactive behind interactive waits its turn (no preemption among equals).
  These waits are measured and published per Mac.
- Batch is never starved forever: after 3 consecutive interactive dispatches (the worker picking up an interactive request) while a batch request waits, the batch request runs next,
  and that turn is not preempted.

## 5. Errors, timeouts, residency
- Runaway (stream mode): a request is cut at the file mode's own limits: the token budget (115 tokens plus 0.75 per spoken
  character, 80 ms of sound each) or the wall deadline, not counting time spent decoding. The first draft cut at the expected
  length + 2 s; measured normal takes run longer than that (a short piece can carry 3 s of quiet), so it would have cut real
  speech. The client should fade over ~30 ms at `cut_at_sample` and re-request the unconfirmed
  text (from the earliest unconfirmed word, not just the last aligned one).
- Client timeouts: expect `start` within 2 s (admission). Then a frame at least every 5 s, always (state heartbeats in any state
  until the first audio, audio after). The first-audio clock starts at the frame that announces `loading` (10 s) or `generating` (3 s; if it
  follows `loading`, the 10 s loading clock keeps running instead); time spent `queued` has no first-audio deadline, only the 5 s
  heartbeat. An `end` before any audio is on time only if it arrives inside the first-audio deadline; a later one is a breach
  unless its reason is a client cancel (`cancelled/client`, the client's own choice). Past any of these: DELETE,
  then treat as error. `validateTimedStream()` checks these against receive timestamps; the grammar-only `validateStream()` cannot.
- Residency: the model may be unloaded at any time between requests (ten idle minutes by default since 2.4.21, or the user is
  away). The idle time counts from the moment the last open stream has been delivered. A request then admits, announces `loading`, and streams. `stages.load_ms` reports it.
- Engine stopped mid-stream (restart, update): `end{cancelled,engine_stopped}` if the daemon can still write; otherwise the connection
  closes without `end` and the client treats that as an error.
- Keep reading: the client reads the response as fast as it arrives, also while its playback is paused, and buffers the sound
  itself. A reader that stays connected but takes nothing is cut: the daemon closes the connection without a (complete) `end` when
  one write, or the delivery of the last bytes, has waited 30 s, or about 1 s once the engine is stopping.
  The client treats the missing `end` as an error. (The cut reaches into uvicorn's connection object, so the stuck-reader tests in
  `tests/test_tts_stream.py` must pass before any uvicorn upgrade.)
- Every stream answers `Connection: close`; the next request opens a new connection.

## 6. Building a client before the daemon streams: the stub
`scripts/clone-stream-stub.ts` serves this exact grammar on a local port, paces frames in real time from a generated, non-voice
signal (a low 110 Hz tone in 400 ms bursts with 160 ms gaps; nothing recorded or read from disk), and honours DELETE, PATCH,
tombstones, `409`, priority preemption with one simulated worker, runaway_cut and error cases.

```bash
bun scripts/clone-stream-stub.ts --port 18880                      # no auth
bun scripts/clone-stream-stub.ts --port 18880 --token-file PATH    # require "Authorization: Bearer <contents of PATH>"
bun scripts/clone-stream-stub.ts --port 0 --pace 0.05              # free port, 20x faster than real time
```

It binds `127.0.0.1` only, never prints the token, and is stream-only: a POST without `stream: true` gets `501`. The generated
audio is proportional to words at 2.5 words/s. Pick a scenario per request with the `X-Stub-Scenario` header:

| Scenario | Behaviour |
|---|---|
| `ok` (default) | normal stream, `end ok` |
| `runaway` | audio runs past expected + 2 s; the crossing frame is not sent; `end runaway_cut/duration_cap` |
| `error` | two frames, then `end error` |
| `slow-first-frame` | `generating` is announced, then the first audio frame arrives after 4 s: grammar-valid, but past the 3 s warm budget, so `validateTimedStream()` rejects it (the warm timeout case) |
| `loading` | `state` `loading` for about 3.8 s (a parked engine loading), then `generating` for 1.2 s with one repeated `generating` heartbeat, then audio: inside the 10 s loading budget |
| `engine-stopped` | two frames, then `end cancelled/engine_stopped` |
| `engine-gone` | two frames, then the connection closes with no `end` (invalid by design: the client's error path) |
| `unavailable` | `503 {"reason":"engine_unavailable"}` |
| `slow-cancel` | a DELETE while running takes 1.5 s to stop, so the reply is `{"state":"stopping"}` at 1 s; no `audio` or `state` frame follows it, only the terminal `end{cancelled,client}` at about 1.5 s |

DELETE, PATCH, tombstones, `409` and preemption apply to every request regardless of scenario. Every stream carries `start.state`:
`generating` when the request runs at once, `queued` behind another request (then `queued` heartbeats with the current
`queue_position`, then `generating` when it runs), and `loading` for the `loading` scenario. The stub repeats the current state
every 2 s in any state until the first audio frame.
The stub echoes `request_id` lowercase.

`validateStream(lines, {ackIndex?, requestId?, clientDisconnected?})` checks one response body: `start` first and once, with a
lowercase UUIDv4 `request_id` matching `requestId` case-insensitively; `state` frames never moving backward (a same-state repeat is a
heartbeat), matching the request, never after audio, and no audio before `generating`; `seq` contiguous from 0; `sample_offset` contiguity; exactly one `end`, last;
status/reason pairs; `total_samples` == the sum of delivered `samples`; `runaway_cut` ⇒ `cut_at_sample` == `total_samples` ==
delivered samples; numeric `stages` values; base64 that decodes to 2 × `samples` bytes; and, given the index of the first line
written after a DELETE reply, no `audio` or `state` frame at or after it and an `end` there that is `cancelled/client`. Malformed
field values are reported as errors, never thrown.

`validateTimedStream(events, {requestStartMs, observedUntilMs?, timeScale?, ...})` takes `{line, atMs}` receive events and adds
the §5 deadlines: `start` within 2 s of `requestStartMs`; no gap over 5 s between frames (or before `observedUntilMs` when the
stream has no `end`), heartbeats included; first audio, or an `end` with no audio (other than `cancelled/client`), within 10 s of
`loading` or else 3 s of `generating`. Receive times, `requestStartMs` and `observedUntilMs` must be finite and in order (equal
times, one chunk, are fine); otherwise the stream fails rather than slipping past a deadline. `timeScale`
multiplies every deadline, so a stub run with `--pace p` is checked with `timeScale: p`.

## 7. What the daemon does today
- **Streams** `POST /synthesize` with `stream: true`, on one worker, first come first served with file requests. `start` always
  says `queued` (`queue_position` 0 = next); `loading` or `generating` follows when the worker picks the request up.
- **Holds some takes.** A runaway take can only be recognised when it passes its token budget, so the only way to never let one be
  heard is to hold the whole take until it ends. The daemon does that for takes prompted with a reference clip longer than 15 s,
  which do run away (90 s clip). Takes prompted with a shorter clip, and speaker-embedding takes, are sent as they are
  generated; none ran away when measured, and one that does ends `runaway_cut`. A held take can pass the 3 s first-audio
  deadline; heartbeats continue meanwhile.
- **`stages`**: `queue_ms`, `load_ms`, `reference_ms`, `prefill_ms`, `token_ms`, `decode_ms`, `attempts`, and three times counted
  from the first attempt: `first_frame_ms` (the delivered take's first frame decoded), `released_ms` (its first frame sent) and
  `generated_ms` (its last token). `released_ms - first_frame_ms` is what holding cost.
- **Not yet:** `DELETE` and `PATCH` (`404`), priorities (checked, then ignored) and preemption, and the `repetition` cut. To cancel,
  close the connection.
- **Refusals** are `{"reason": …}`: `400` for a bad field, a model the daemon has not loaded or an unreadable clip, `403` for a clip
  outside the voices folder, `409` for a used id, `503` while stopping. `401` and the host check answer as for file requests.
- Checked with `bun scripts/check-clone-stream.ts CAPTURE.json`, which runs both validators on a captured response.

## Out of v1 (later, each its own change)
Prosody `continuation` across pieces (needs a listening bakeoff); suspend/resume preemption; non-1x streaming in VoiceBar; Ask
prompt streaming.
