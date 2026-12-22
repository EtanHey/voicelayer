# Measuring dictation on an M1

From the repository root on an M1 with the saved Parakeet selection, its installed runtime and weights, the Whisper fallback model, and the cached default Qwen polish model, run the following in a GUI session. Install the repository dependencies first. The script also needs macOS `say`, `edge-tts`, `ffmpeg`, `mlx_lm.server`, and a healthy VoiceLayer service on port 8880.

```sh
mkdir -p .build.noindex/tmp
TMPDIR="$PWD/.build.noindex/tmp" bun --no-env-file scripts/bench-dictation-m1.ts
```

Only original benchmark sentences go to Edge. The script renders 30 synthetic clips to files, falling back to Edge if a `say -o` render fails validation. It downloads and verifies the [LibriSpeech test-clean archive](https://www.openslr.org/12/) (V. Panayotov et al., [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)), selects ten speakers and converts the excerpts to mono 16 kHz PCM16 WAV. Keep downloads, clips, private run state and synthetic archives under the ignored `.build.noindex/` tree. No microphone, playback, personal vocabulary or live sockets are needed.

Read `docs.local/p1-bench/results/dictation.md` for the summary and `dictation.json` for references, durations and individual measurements. Each run replaces those reports. The benchmark replays the same clips with polish off and then on in separate processes. Each arm loads its own recognizer. The on arm starts a private MLX server on loopback. Cold is the first take after server readiness, including first inference and recognizer startup. Round zero warms every clip. Nearest-rank p50 and p90 pool the next three passes (120 observations per arm). Stage p90 ratios can sum above or below 100%. Word differences compare normalized occurrence counts across the measured passes, ignoring order. A substitution contributes one addition and one omission.

Timing starts with captured PCM and ends at ready text. The harness calls the physical-stop filter, isolated archive and recovery writers, speech gates, Parakeet with its Whisper fallback, boundary processing and the dictation finalizer. Hardware key handling, recorder drain, daemon scheduling, server launch and clipboard delivery are outside this interval. Delivery is therefore zero. Check the recognizer and polish status counts before interpreting the timings. Failures and rejections remain in the distribution.

## M1 Pro baseline

The baseline used Bun 1.4.4. Overall p50 and p90 depend on the clip-length mix. Compare the same mix or use the duration groups below. Each cell gives total p50 / p90 in milliseconds.

| Clip duration | Measured takes per arm | Polish off | Polish on |
|---|---:|---:|---:|
| Under 8 s | 39 | 109 / 128 | 996 / 1,220 |
| 8 through 20 s | 39 | 167 / 204 | 1,630 / 2,466 |
| Over 20 s | 42 | 398 / 780 | 3,882 / 7,054 |

All observed word differences were one-for-one substitutions. Both arms had two → 2 (24), build → bill (3), before → for (3), strength → strengths (3) and with → which (3). Only the off arm had one → 1 (21). The difference in word scores here reflects number formatting. The off arm saved counts only, so a single replay of its 40 clips checked the substitutions against the original scores and the on arm's pre-polish journal. Replay timings are excluded.
