# Streaming text reads

The command-owning TypeScript daemon accepts this VoiceBar-to-daemon NDJSON command:

```json
{"cmd":"speak_text","text":"Text to read aloud.","profile":"auto","format":"plain","source":"selection","id":"request-1"}
```

`text` must contain non-whitespace content and be at most 200,000 JavaScript string characters.
`profile` is optional (`auto`, `short`, `long`); `format` is optional (`plain`, `markdown`).
`source` is optional metadata, at most 256 characters. An `ack` carries the request ID and
`accept` or `reject`; asynchronous synthesis failures arrive as recoverable `error` events.
Malformed commands fail `parseCommand`, as with the other socket commands.

This is the existing VoiceBar command channel, not a new listening socket or an MCP tool.
The `voice_speak` and `voice_ask` input limits are unchanged. Ordinary socket
speech can queue behind F5 capture. A request requiring immediate playback
can return `busy` during capture, transcription or another voice operation.

## Pipeline and cancellation

`src/tts.ts` exports `speakLongRead(text, {engine, voice, rate})`, returning `{id, done}`.
`engine` is `edge` or `clone`. The clone path uses Qwen3 directly, bypassing the short-read
XTTS/F5 truncation paths. Selection reads with a clone use small opening requests and larger
body requests at every playback speed. The daemon measures synthesis time and decoded audio
duration as files become ready. It starts playback once the reserve covers the forecast
shortfall or the startup budget expires. The synthesis budget ends at 5.9 seconds after
admission to leave time for the player to start. When the opening file takes longer, the
player starts as soon as that file is ready. One serial synthesis request at a time refills
the reserve during playback. A faster reading rate or slower synthesis can cause waits between
chunks. Edge and other long reads use the standard lookahead.
The synthesis time of an opening prepared while the previous read is playing counts toward
the startup budget. If a later request fails during preparation, the available opening
audio still plays before the read reports the synthesis error.
Structured reads prefer sentence boundaries, and clone planner cuts keep words and atomic
pronunciation replacements whole. Plain clone selections use the same clause and word
boundaries. Pronunciation changes apply to engine input while the chunk's
original display text labels the teleprompter.

`stopPlayback()` aborts the read's shared AbortController and clears/kills the playback queue.
Socket stop/cancel (including VoiceBar's playback Stop/Escape commands) use that same function.
Ask parks narration and restores it after capture, preserving a manual pause.
For a cancelled read, late synthesis results are discarded. Owned edge/ffmpeg
children receive SIGTERM and, if still alive after 250 ms, SIGKILL. An HTTP abort cancels the
Qwen3 client request; the current Python daemon's synchronous MLX computation may finish on
the server. Cancelling a client never kills the shared Qwen3 daemon.

Each actual chunk playback emits `state: speaking` and edge's chunk-local subtitle offsets.
The additive state field is:

```json
{"long_read":{"id":"long-read-id","chunk_index":0,"chunk_count":4,"chunk_start_ms":0}}
```

`chunk_start_ms` sums prior audio durations; it is an audio position, not wall-clock synthesis
or inter-chunk waiting time. Swift uses `long_read` for preparation and timing. Playback idle is
suppressed between chunks. Before first playback, a speaking state with text `Preparing speech…`
and `long_read.preparing: true` activates the existing Swift Stop/Escape routing. This is preparation,
not an audio-start claim; actual chunk playback replaces that text and sets the global playback clock while rebasing chunk-local timings. See
[Playback seek protocol](tts-seek.md) for offsets and retained-chunk replay. During a read,
Replay restarts the same utterance at global zero using its retained prefix
audio and preserving its global timeline. Stop wins over a pending restart.
Unavailable prefix audio produces a rejection and recoverable error. After completion,
normal history replay remains available.

Once any part was heard, history saves the full utterance text when the read
ends or stops. The MP3 includes each synthesized chunk once at full duration,
even if skipped or unheard. Missing chunks are identified. Replaying a
segment does not duplicate it. Retained readback has a separate audio buffer.

The playback wait excludes parked narration. It rejects after 35 seconds
if playback or cleanup remains pending, retaining ownership for cleanup.
Ask cannot begin the prompt or capture after that refusal.
Audio stop and playback idle remain
immediate. Replacement long reads and ordinary speech also wait for cancelled-generation cleanup before synthesis starts,
so post-stop history ffmpeg never races a replacement. The existing
twenty-slot ring remains bounded. A history conversion failure is logged even for a cancelled
read. `done` settles after history/cleanup; synthesis failures are published as events rather than rethrown from this background handle.

## Profile wiring

`src/tts.ts: resolveLongReadProfile(kind, text)` calls `resolveSpeakProfile(kind, text)` from
`src/tts-settings.ts`. The socket calls `speakText(text, command.profile ?? "auto")`, which
passes the selected saved engine, voice and rate to `speakLongRead`. Auto uses Short at or
below the saved `short_limit_chars` and Long above it (400 characters by default). Settings
are reread for every request, with legacy voice/rate environment overrides taking precedence.
No profile file or short-limit policy is duplicated here.

A disappeared clone falls back to the default edge voice; failed clone synthesis falls back
to the clone's configured edge voice. Both log a warning. A saved clone rate applies to clone
audio and does not replace the edge fallback's environment/default rate. A mandated clone
(`QA_VOICE_TTS_REQUIRE_CLONE`) rejects a missing profile or publishes a synthesis error without
downgrading. Actual playback and history label the voice that produced the audio.

`src/tts/markdown-to-speech.ts` exports the pure `markdownToSpeech` function for socket/selection
callers. It strips emphasis at word boundaries (preserving snake_case and dunder identifiers),
heading/inline-code markers, keeps link labels, replaces bare URLs with `link`, and reads
list/table rows as sentences. Complete fenced code becomes `code block`. For incomplete
selections, a bare fence after a code-only prefix or before obvious prose is treated as a
closing boundary; other unmatched fences suppress only recognizable code syntax and preserve
unknown/prose lines. Recovery requires whole statements/calls or strong bracket/punctuation
evidence; a keyword prefix alone never marks a line as code. Sentences ending in `.`, `?`,
or `!` (with letters and spaces), and four plain words without code punctuation, are always
spoken. Ambiguous content is spoken rather than silently dropped.

## Verification boundary

The Bun suites use the repository preload and owned synthesis/player fixtures. Replay assembly
has a real ffmpeg/ffprobe check without speaker output, and cancellation has a real owned-child
reaping check. These prove local code behavior, not installed VoiceBar audio, native Escape,
audible continuity, real edge network latency, or real Qwen3 model output. Installed Mac
acceptance remains a separate release step; do not replace a resident build while recording.
