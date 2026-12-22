# Measuring dictation on an M1

Run from the repository root in a macOS GUI session with dependencies installed, Parakeet selected and its runtime and weights installed. The benchmark uses the cached Whisper fallback and default Qwen model, Homebrew `mlx_lm.server`, and the VoiceLayer health check on 8880. Reserve the machine for one timing job at a time. With Bun 1.4.5 and the fleet watchdog on PATH, run each pass after the preceding one finishes.

```sh
mkdir -p .build.noindex/tmp
export TMPDIR="$PWD/.build.noindex/tmp"
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 0
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 1
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 2
```

Use a fresh run name in place of `sample` for each experiment. A repeat of an interrupted pass resumes after the last complete take. Changes to the commit, settings, runtime versions, manifest or model identifiers require a new name. Keep the run directory and WAVs together. A second resident Qwen model can trigger memory pressure. Check each session's before/after `memory_pressure -Q` readings and allow several GB for downloads, render scratch, private worker homes and isolated recording archives under `.build.noindex/`. They persist after exit.

## Frozen corpus

The script checks every WAV against [the manifest](../scripts/dictation-manifest.json) before reuse. Preserve `.build.noindex/dictation-corpus/` for future runs. Missing fixtures require `ffmpeg`, Samantha (`say -o`) and `edge-tts` for 30 synthetic clips, plus the SHA-256-verified [LibriSpeech test-clean archive](https://www.openslr.org/12/) for ten speakers (V. Panayotov et al., [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), converted to 16 kHz mono PCM16 WAV). Only original synthetic text goes to Edge. If a local render is invalid the script tries Edge. Any mismatch, including changed synthesis or fallback audio, stops the run. Restore the original WAV from an earlier run.

## Reading the results

See `docs.local/p1-bench/results/sample/dictation.md` and `dictation.json`. Inspect the per-take load, backend, polish and warm-up statuses, raw and final text and prompt usage. Missing usage is unknown. The first polish request per take is summarized separately so retries cannot inflate prefix reuse. Load above 10 marks the comparison **LOADED**. Compare ratios on the same corpus and check each duration group first. Five clips last roughly 49–61 s and can determine the pooled p90.

- Pass 0 warms all 40 clips per condition. Passes 1 and 2 contribute 80 observations per condition. Each process shares one Parakeet worker and one private loopback MLX server across conditions. Each measured pass or resume starts with a separate, excluded primer. Only the first overall take includes cold recognizer startup and first polish inference. MLX launch and the recording-start request precede timing.
- Each group of three rotates the condition order and staggers the clips. The resident recognizer transcribes every file. No early decode or audio-result cache is used. Consecutive polish requests for different takes have different input text, so the single-entry prompt cache can reuse prefixes without seeing the same entire prompt twice in succession.
- `on-product` awaits the production recording-start warm-up before timing. Real recording overlaps this request. Short recordings could finish before it completes. `on-no-warmup` skips that request. `off` disables polish in the isolated worker but leaves the private server resident. The machine, recognizer, model and corpus stay shared. Compare decode separately before attributing the complete time difference to polish.
- `total` spans complete PCM to ready text for a **physical press stop**. A release stop trims trailing silence differently. The nearest production interval is `buildDictationReceipt` from `processingStartedAt` to `finalTranscriptReadyAt`. The production stage log also includes recorder and queue drain, later archive work and delivery. Here `capture_end_to_decode` omits drain and excludes gates. Delivery is zero. The benchmark calls the non-chunked archive, speech gates, recovery, decode, boundary and finalizer functions directly, bypassing key handling, daemon scheduling, backend selection, maintenance waits and status writes.
- Percentiles use nearest rank. Stage p90 shares need not sum to 100%. Word additions and omissions ignore order and preserve multiplicity. A substitution counts on both sides. WER uses ordered edits and counts a substitution once. Both include notation changes such as “two” to “2”. In “the next one went through”, “1” is a pronoun error. This clean corpus contains no retractions or cut-off fragments and gives no evidence about preserving them.
