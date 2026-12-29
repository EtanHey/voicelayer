# Local model residency

At boot, an away Mac skips recognizer and polish warm-up. Otherwise the
daemon can warm the selected installed recognizer (including Whisper) and
start managed polish before the first request. A cold polish launch shares
the take’s budget. If loading runs past the deadline, the cleaned text
can return without model edits.

Recognizer and polish idle eviction is opt-in via **Unload when idle**.
Clone weights load on demand by default. With `clone_keep_warm` enabled,
they can preload when present or when presence is unreadable. A separate
away policy can park all three after 1800 seconds without input or voice
activity, even with ordinary idle eviction off.

When enabled, idle eviction uses `VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS`, default **600 seconds** after
work finishes. Environment overrides the persisted numeric `idle_unload_seconds`
in `~/.local/state/voicelayer/model-residency.json`, then the default applies.
`VOICELAYER_STATE_DIR` relocates the directory; `VOICELAYER_MODEL_SETTINGS_PATH`
overrides the settings file. Invalid values use the default; zero does not disable
eviction. The environment value must be decimal (for example `600` or `12.5`),
without exponent or hexadecimal notation. Set it separately in the MCP and TTS
daemon environments; only the settings file is shared across processes.
Supported positive values extend up to 2147483 seconds. Setting the timeout in the environment enables eviction unless `VOICELAYER_MODEL_UNLOAD_WHEN_IDLE` overrides it.

Active recording, transcription, voice operations and playback prevent Whisper
and polish eviction, including captures booked by the daemon itself. Active
inference prevents eviction. Requests arriving during eviction wait for
cleanup and then reload. Whisper and polish respect the voice-session
maintenance reservation. Whisper and polish only stop children they own. An
externally managed or adopted Whisper server, including an orphan from an earlier
daemon, keeps its owner's lifecycle and is not idle-unloaded here. Polish is never
adopted: the daemon uses only the child it launched. An explicit Settings
Load is also subject to idle eviction when enabled. Qwen releases
weights and clears MLX's allocator cache while its authenticated HTTP daemon stays
available. MLX load, synthesis and unload execute on one dedicated worker thread.
Health checks report `status: ok` with `model_loaded: false` when Qwen is idle.

`scripts/model-residency-report.sh` prints model process PID and RSS in KiB.
A missing row means no matching process was found. RSS is process memory, not a
measurement of live model weights or Metal allocations. Run it on the installed
build before/after an idle interval to assess residency; it was only exercised
with stub `ps` output for this implementation.

The stub latency test in `src/__tests__/model-residency.test.ts` measures a 25 ms
simulated load and 2 ms simulated inference through the production residency
lease. One run measured cold **29.667 ms**, warm **2.205 ms**. These are timer and
lease measurements, not model-performance estimates. Warm owned polish requests
add no readiness probe. Real-model cold/warm latency, installed RSS and native
`voice_ask` performance: **NOT MEASURED**.
