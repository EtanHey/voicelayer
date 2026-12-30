# MCP Tools Reference

VoiceLayer exposes exactly 3 tools. All include [MCP ToolAnnotations](https://spec.modelcontextprotocol.io/specification/2025-03-26/server/tools/#annotations).

All three tools accept `delivery_ack: {delivery_id, lease_id}` for scoped
delivery. Use the IDs returned with the answer. If this caller
has an outstanding answer, the call returns that answer and does **not** run
the requested action: acknowledge it, then make the call again. To
acknowledge alone, send only `delivery_ack` to `voice_ask_results`.

## voice_speak

Non-blocking text-to-speech. Speaks a message aloud or logs it silently. Auto-detects mode from message content if `mode` is omitted.

| Property | Value |
|----------|-------|
| **Blocking** | No |
| **Requires mic** | No |
| **Session booking** | No |
| **readOnlyHint** | `false` |
| **destructiveHint** | `false` |
| **idempotentHint** | `false` |
| **openWorldHint** | `false` |

**Parameters:**

| Name | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `message` | `string` | For new text | — | Text to speak or log (must be non-empty after trimming) |
| `mode` | `string` | No | `auto` | `announce`, `brief`, `consult`, `think`, or `auto` (auto-detect from content) |
| `voice` | `string` | No | selected profile | Profile name or raw edge-tts voice ID |
| `rate` | `string` | No | profile or override | Speech rate (e.g., `-10%`, `+5%`). Pattern: `^[+-]\d+%$` |
| `category` | `string` | No | `insight` | For think mode: `insight`, `question`, `red-flag`, `checklist-update` |
| `replay_index` | `number` | No | — | Replay cached message (0–19, newest first). Ignores message. |
| `enabled` | `boolean` | No | — | Toggle voice on/off instead of speaking |
| `scope` | `string` | No | `all` | Toggle scope: `all`, `tts`, or `mic` (only with `enabled`) |

Auto mode checks thought prefixes (`insight:`, `note:`, `TODO:`, `red-flag:`,
`question:`) first. A trailing question mark or “about to”, “should I”,
“ready to” or “before I” selects consult. Otherwise more than 280 characters
selects brief, and shorter messages select announce.

The response describes the speech or saved thought. A playback ID can
precede the final playback outcome. Toggle and replay need no message.

---

## voice_ask

A new Ask waits within a budget for ordinary agent speech. It parks narration
and restores it after capture, preserving a manual pause. It speaks the
question and records the answer using the selected recognizer. If Edge
synthesis is unavailable, an eligible Ask can show the question as text and
continue. Aborts and required-clone failures do not use that fallback.

The no-answer budget starts after the question. Startup counts against it,
leaving at least 15 seconds to listen or the configured budget if shorter.
Once speech starts, ordinary Ask ends on post-speech silence or Stop.
HOLD pauses the budget. Locked Ask allows ten minutes of continuous silence,
renewed by speech. These silence decisions require a working detector.

| Property | Value |
|----------|-------|
| **Blocking** | Yes unless the daemon client accepts MCP tasks |
| **Requires mic** | New questions only |
| **Session booking** | New questions book the voice session |
| **readOnlyHint** | `false` |
| **destructiveHint** | `false` |
| **idempotentHint** | `false` |
| **openWorldHint** | `false` |

**Parameters:**

| Name | Type | Required | Default | Description |
|------|------|----------|---------|-------------|
| `message` | `string` | For new questions | — | Question to speak aloud (must be non-empty) |
| `voice` | `string` | No | default voice | Profile name or raw edge-tts voice ID for the question |
| `timeout_seconds` | `number` | No | `120` or `VOICELAYER_ASK_NO_ANSWER_SECONDS` | No-answer budget after the question finishes (5–3600s); permanently cancelled by first detected speech |
| `silence_mode` | `string` | No | `thoughtful` | `quick` (0.5s), `standard` (1.5s), or `thoughtful` (2.5s) |
| `push_to_end` | `boolean` | No | `false` | Only on explicit request with `VOICELAYER_ALLOW_PUSH_TO_END=1`. Skips short pauses. With VAD, no-answer still applies and speech renews the configured continuous-silence timeout. |
| `wait_seconds` | integer | No | 0 | Task clients can wait 0–90 seconds for a result. Otherwise they receive the task when the wait expires, immediately by default. Ignored for synchronous calls. |
| `retranscribe_archive_id` | string | Instead of message | — | Retranscribe a retained Ask by exact ID and return the text. Refused unless idle with an empty playback queue. No new prompt or capture. |

Success can include the transcript, archive ID and other metadata. Busy
responses carry an error. After no answer the agent may make one follow-up
`voice_speak` or `voice_ask`, then continue as if the user is away.

**Errors:**

| Error | Cause |
|-------|-------|
| Line busy | Another session has the mic |
| sox not installed | `rec` command missing |
| Mic permission denied | Check VoiceBar for the daemon or the host launching standalone stdio |
| No STT backend | No selected recognizer available |

---

## Error Handling

The MCP router normally formats tool errors like this.

```json
{
  "content": [{ "type": "text", "text": "Error message here" }],
  "isError": true
}
```

Clients should also handle interruption and transport exceptions. A stderr entry is not guaranteed.

## Prerequisites Summary

| Tool | Depends On |
|------|-----------|
| voice_speak (TTS modes) | Audio player and selected synthesis engine (Edge by default, or configured clone) |
| voice_ask (new question) | Prompt synthesis, recorder and selected STT backend (Parakeet, Whisper or Wispr) |
| voice_speak (think mode) | None (file system only) |

### voice_ask_results

Read retained Ask answers, newest first: `voice_ask_results({limit: 5})` (max 20), or one with `{archive_id: "<Ask ID>"}`. Returns id, asked_at, an 80-character question preview, the unmodified answer, and answered/away/needs-retranscribe status. Missing IDs and IDs from spoken questions return an empty list with "No Ask answer exists for this archive ID." Older silent archives without an explicit away receipt conservatively need retranscription. Unreadable entries may include an error. An unfinished Ask in this process can appear under `open`, while other pending transcriptions can show needs-retranscribe. The tool never speaks, captures or retranscribes. An Ask logs its ID when capture is retained, before transcription; retained-result text carries that ID. Pre-allocation refusals keep their existing result envelope and have no archive ID. For explicit retranscription, use `voice_ask({retranscribe_archive_id: "<Ask ID>"})`.
