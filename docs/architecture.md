# VoiceLayer Architecture

## Connecting an MCP client

- **Standalone npm install.** Run `voicelayer-mcp` as the client’s stdio
  command. Each process handles its own requests. Installing the package
  alone leaves no daemon listening.
- **Running VoiceBar.** VoiceBar starts and supervises the shared daemon.
  Configure the client with the absolute path to Bun as its command and
  the absolute path to `voicelayer-mcp-bridge` as its argument. The bridge
  connects to the existing listener (default `/tmp/voicelayer-mcp.sock`),
  supplies caller identity for scoped delivery and reconnects after restarts.
  Interrupted calls can already have run and are never replayed automatically.

`scripts/migrate-to-daemon.sh --dry-run` shows the transport and recognized
entries in the root (default `~/Gits`) and its immediate children. The
`socat` fallback needs the same listener and lacks reconnection and the
bridge’s caller identity.

VoiceBar separately listens for UI events on `/tmp/voicelayer.sock` by
default. Daemon startup checks parent and process ownership. A live owner
can cause startup to stand down or refuse. A PID file alone does not
authorize killing a process. The session booking file uses a process token,
so daemon clients share one lock file (one capture at a time) while
independent stdio servers have separate files.

Both routes expose [three tools](tools-reference.md) — `voice_speak`,
`voice_ask` and `voice_ask_results`. Speech defaults to Edge and can use a
clone profile. Recognition supports Parakeet, Whisper and cloud Wispr.
See [configuration](configuration.md) for selection and overrides.

## Recording controls

| Method | How |
|--------|-----|
| Stop signal | Use the server’s advertised stop file, `stop-<session-token>` under `VOICELAYER_STATE_DIR` (default `~/.local/state/voicelayer`). |
| No answer | After the question, 120 seconds by default (5–3600). Startup counts, with at least 15 seconds to listen or the whole budget if shorter. First speech clears this deadline. |
| Ordinary silence after speech | quick (0.5s), standard (1.5s), thoughtful (2.5s, default) |
| Locked Ask | HOLD pauses the no-answer budget. Speech renews a 10-minute continuous-silence limit. |
| MCP manual stop | `push_to_end: true` with `VOICELAYER_ALLOW_PUSH_TO_END=1` skips short pauses. With VAD, no-answer and continuous silence can still end it. Speech renews the configured timeout. |
| VoiceBar F5/tap | Trusted socket field `press_to_talk: true` — deliberately unchanged and not MCP-gated |

## Project Structure

```
voicelayer/
├── src/                          # TypeScript/Bun
│   ├── mcp-server-daemon.ts      # Singleton daemon entry point
│   ├── mcp-server.ts             # Stdio MCP server (legacy)
│   ├── mcp-daemon.ts             # Unix socket server (dual-protocol)
│   ├── mcp-framing.ts            # Content-Length + NDJSON framing
│   ├── mcp-handler.ts            # JSONRPC request router
│   ├── process-lock.ts           # PID lockfile (orphan prevention)
│   ├── handlers.ts               # Tool handler implementations
│   ├── tts.ts                    # Multi-engine TTS with playback queue
│   ├── tts-health.ts             # edge-tts health check + retry
│   ├── input.ts                  # Mic recording + STT pipeline
│   ├── vad.ts                    # Silero VAD (ONNX inference)
│   ├── stt.ts                    # STT backend abstraction
│   ├── socket-client.ts          # Voice Bar IPC (auto-reconnect)
│   ├── session-booking.ts        # Lockfile mutex
│   ├── paths.ts                  # Centralized path constants
│   └── __tests__/                # Bun tests
├── flow-bar/                     # SwiftUI/AppKit macOS app
│   ├── Sources/VoiceBar/         # App + daemon-owner source
│   ├── Sources/VoiceBarUI/       # Notch UI — VoiceBarNotch* suite (glass,
│   │                             #   morph motion, hit region, context menu)
│   └── Tests/                    # Swift tests
├── scripts/
│   ├── migrate-to-daemon.sh      # Batch .mcp.json migration
│   └── edge-tts-words.py         # Word-level TTS with timestamps
├── launchd/                      # VoiceBar LaunchAgent + retired daemon cleanup
├── models/                       # Silero VAD ONNX model
└── package.json                  # version source of truth
```

