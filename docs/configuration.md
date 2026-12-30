# Configuration

Environment variables and test commands.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `QA_VOICE_STT_BACKEND` | `auto` | Explicit `parakeet` (`parakeet-resident`), `whisper-server` (`resident`), `whisper` (CLI) or `wispr` overrides saved settings. Auto uses the saved choice, otherwise tries Whisper server, CLI, then configured cloud Wispr. |
| `QA_VOICE_WHISPER_MODEL` | `~/.cache/whisper/ggml-large-v3-turbo.bin` | Path to a nonempty GGML model. Other filenames require an explicit override. |
| `QA_VOICE_WHISPER_PERFORMANCE_EFFORT` | `accurate` | STT decode effort: `fast`, `balanced`, or `accurate` |
| `VOICELAYER_STT_AGGRESSIVE_FILLERS` | unset | Opt into legacy removal of meaning-bearing hedges/intensifiers; `QA_VOICE_STT_AGGRESSIVE_FILLERS` is supported as a legacy alias |
| `QA_VOICE_WISPR_KEY` | -- | Wispr Flow API key (cloud fallback) |
| `QA_VOICE_TTS_VOICE` | `en-US-JennyNeural` | Overrides the profile voice. Jenny is the Edge fallback. |
| `VOICELAYER_ASK_NO_ANSWER_SECONDS` | `120` | Ask no-answer deadline after the question finishes; finite seconds from 5–3600, invalid values use 120. Explicit `timeout_seconds` overrides it. First detected speech cancels it permanently; normal silence/Stop rules then apply. Silent takes are archived, HOLD pauses this budget; locked Ask ends on 10 minutes of continuous silence, renewed by speech, with no cap. |
| `QA_VOICE_TTS_RATE` | `+0%` | Overrides the profile rate. +0% is the fallback. |
| `VOICELAYER_TTS_DAEMON_SECRET_FILE` | `~/.voicelayer/daemon.secret` | Preferred override for the shared Qwen3 daemon bearer secret file |
| `VOICELAYER_TTS_AUTH_TOKEN_FILE` | `~/.voicelayer/daemon.secret` | Backward-compatible override for the shared Qwen3 daemon bearer secret file |


## STT performance tiers

The backend supports three decoding-effort values for the *same* `large-v3-turbo` model.
Only whisper.cpp's beam search / best-of changes. Settings has no effort picker; removing it
does not change existing saved values, environment overrides, or the Accurate default.

| Tier | whisper.cpp args | Notes |
|------|------------------|-------|
| **Fast** | `-bo 1 -bs 1` | Lowest decode cost |
| **Balanced** | `-bo 3 -bs 3` | Middle ground |
| **Accurate** | `-bo 5 -bs 5` | Default; widest beam |

Saved preferences remain in `~/.local/state/voicelayer/whisper-performance.json`. Override
per-process with `QA_VOICE_WHISPER_PERFORMANCE_EFFORT=fast|balanced|accurate`.

## Testing

```bash
bun run test                          # configured Bun roots
bun test                              # Bun/TypeScript suite
swift test --package-path flow-bar    # Swift tests for VoiceBar
git config core.hooksPath .githooks   # install repo pre-push hook once per clone (#181, #182)
```

The package test script covers `src`, `tests`, `site` and `formal`.
A list restricted to `src/__tests__` covers only part of that suite.
CI also has macOS jobs. Swift and other platform checks are separate.

Keep the repository’s Bun preload enabled. It isolates state and sockets
and substitutes a silent recorder. Only `VOICELAYER_TEST_REAL_MIC=1`
opts into real capture. Never enable it while someone is dictating.

Some shell-contract tests use fixtures or inspect scripts. Running them
does not establish that a tagged release, Homebrew registration and the
installed app agree. Check the [installed build](deploy-checklist.md)
separately.

Test coverage includes: MCP protocol framing, tool handlers, TTS synthesis + retry, VAD speech detection, session booking, process lock lifecycle, socket client reconnection, edge-tts health checks, schema validation, Hebrew STT eval baselines, daemon resilience, ToolAnnotations, SSML sanitization, and secure path hardening.

