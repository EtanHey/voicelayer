# Measuring dictation on an M1

Run from the repository root in a macOS GUI session with dependencies installed, Parakeet selected and its runtime and weights installed. The benchmark uses the cached Whisper fallback and default Qwen model, Homebrew `mlx_lm.server`, and the VoiceLayer health check on 8880. Reserve the machine for one timing job at a time. With Bun 1.4.5 and the fleet watchdog on PATH, run each pass after the preceding one finishes.

```sh
mkdir -p .build.noindex/tmp
export TMPDIR="$PWD/.build.noindex/tmp"
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 0
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 1
heavy-run --limit-gb 12 --timeout-seconds 1460 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts sample 2
```

Use a fresh run name in place of `sample` for each experiment. A repeat of an interrupted pass resumes after the last complete take. Changes to the commit, settings, runtime versions, manifest or model identifiers require a new name. A second resident Qwen model can trigger memory pressure. Check each session's before/after `memory_pressure -Q` readings and allow several GB for downloads, render scratch, private worker homes and isolated recording archives under `.build.noindex/`. They persist after exit.

## Frozen corpus

Keep the 40 frozen WAVs in `~/.local/share/voicelayer-bench/dictation-corpus/` outside the checkout. Set `VOICELAYER_BENCH_CORPUS_DIR` to another directory containing the WAVs to override that location. The benchmark checks each file against [the manifest](../scripts/dictation-manifest.json) before use. It refuses mismatches, renders only missing files and never overwrites an existing clip.

**Back up the originals.** Rebuilding the clips byte for byte is uncertain because Edge voices and macOS synthesis can change. Missing fixtures require `ffmpeg`, Samantha (`say -o`) and `edge-tts` for 30 synthetic clips, plus the SHA-256-verified [LibriSpeech test-clean archive](https://www.openslr.org/12/) for ten speakers (V. Panayotov et al., [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), converted to 16 kHz mono PCM16 WAV). Only original synthetic text goes to Edge. If a local render is invalid the script tries Edge. Any mismatch, including changed synthesis or fallback audio, stops the run. Restore the original WAV from an earlier run.

## Reading the results

See `docs.local/p1-bench/results/sample/dictation.md` and `dictation.json`. Inspect the per-take load, backend, polish and warm-up statuses, raw and final text and prompt usage. Missing usage is unknown. The first polish request per take is summarized separately so retries cannot inflate prefix reuse. Load above 10 marks the comparison **LOADED**. Compare ratios on the same corpus and check each duration group first. Five clips last roughly 49–61 s and can determine the pooled p90.

- Pass 0 warms all 40 clips per condition. Passes 1 and 2 contribute 80 observations per condition. Each process shares one Parakeet worker and one private loopback MLX server across conditions. Each measured pass or resume starts with a separate, excluded primer. Only the first overall take includes cold recognizer startup and first polish inference. MLX launch and the recording-start request precede timing.
- Each group of three rotates the condition order and staggers the clips. The resident recognizer transcribes every file. No early decode or audio-result cache is used. Consecutive polish requests for different takes have different input text, so the single-entry prompt cache can reuse prefixes without seeing the same entire prompt twice in succession.
- `on-product` explicitly selects the previous small recording-start warm-up and awaits it before timing. Use `--prefix` to compare it with `on-fixed`, the current full-prompt default. The private endpoint calls `warmPolishEndpoint` directly. Changes confined to `warmPolishEndpointAtRecordingStart` or the default endpoint’s `withSTTPolishServer` are invisible here. Real recording overlaps this request. Short recordings could finish before it completes. `on-no-warmup` skips that request. `off` disables polish in the isolated worker but leaves the private server resident. The machine, recognizer, model and corpus stay shared. Compare decode separately before attributing the complete time difference to polish.
- `total` spans complete PCM to ready text for a **physical press stop**. A release stop trims trailing silence differently. The nearest production interval is `buildDictationReceipt` from `processingStartedAt` to `finalTranscriptReadyAt`. The production stage log also includes recorder and queue drain, later archive work and delivery. Here `capture_end_to_decode` omits drain and excludes gates. Delivery is zero. The benchmark calls the non-chunked archive, speech gates, recovery, decode, boundary and finalizer functions directly, bypassing key handling, daemon scheduling, backend selection, maintenance waits and status writes.
- Percentiles use nearest rank. Stage p90 shares need not sum to 100%. Word additions and omissions ignore order and preserve multiplicity. A substitution counts on both sides. WER uses ordered edits and counts a substitution once. Both include notation changes such as “two” to “2”. In “the next one went through”, “1” is a pronoun error. This clean corpus contains no retractions or cut-off fragments and gives no evidence about preserving them.

## Comparing two saved reports

```sh
/opt/homebrew/bin/bun --no-env-file scripts/compare-dictation.ts baseline/dictation.json candidate/dictation.json
```

Pass two complete reports from the same frozen corpus. The JSON output pairs each clip by condition and measured pass. Negative `deltaMs` means the candidate reached ready text sooner. Each condition and duration group includes the nearest-rank median of paired total differences and a count of exact transcript changes. Check both reports for load, settings and model differences before interpreting the result. Run-to-run noise is unmeasured, so there is no threshold for declaring a speedup.

## M1 Pro results at `50aeef931`

The recording-start warm-up added a median **5,156 ms** to ready time across 80 matched pairs. Its own duration was outside the timer. All 80 pairs were slower after warm-up, with a median paired polish difference of 5,153 ms. The one-entry MLX cache reused just 5 tokens per first polish request after warm-up (400 of 121,690 overall, 0.33%). Without warm-up it reused 1,373–1,384 (110,604 of 121,690, 90.89%). This supports prefix eviction as the cause. The two polish-on conditions produced identical final text on every pair.

Total p50 / p90 in milliseconds, nearest rank. The ten slowest observations in each column came from the five 49–61 s clips.

| Duration | Takes per condition | on-product | on-no-warmup | off |
|---|---:|---:|---:|---:|
| Under 8 s | 26 | 6,126 / 6,248 | 977 / 1,101 | 110 / 129 |
| 8 through 20 s | 26 | 6,885 / 7,626 | 1,635 / 2,438 | 163 / 212 |
| Over 20 s | 28 | 8,984 / 11,940 | 3,833 / 6,827 | 397 / 822 |
| All | 80 | 6,920 / 11,758 | 1,764 / 6,659 | 164 / 750 |

Product polish p90 was 11,039 ms (94% of total p90). Decode p90 was 694 / 719 / 736 ms in column order. All 240 measured takes used resident Parakeet. Qwen3-4B-Instruct-2507-4bit ran under MLX LM 0.31.3 and the harness used Bun 1.4.5. The one-minute load ranged from 3.16 to 9.50 during measurement and reached 10.19 during the excluded warm-up pass. The first cold take took 12,344 ms after a recording-start timeout at 1,500 ms. All 80 measured warm-ups succeeded.

The 12 GB watchdog stopped each measured pass once, after 27 and 88 observations. Each resumed once from its checkpoint with a fresh excluded primer. System-wide free memory readings before and after the warm-up, pass 1, its resume, pass 2 and its resume were 71→55%, 67→31%, 66→65%, 68→37% and 69→64%. The health check returned 401 at all ten boundaries. These are isolated replay results. The effect on live dictation remains unmeasured.

Each condition had 4,438 reference and output words. All three had “two” → “2” 16 times and four other substitutions twice each (build → bill, before → for, strength → strengths, with → which). With polish off, the raw recognizer's “the next one went through” became “the next 1 went through” on all 14 occurrences. Both polish-on outputs preserved the pronoun. Including notation changes, that gives 24 added and 24 missing words in each polish-on condition (WER 0.54%) and 38 each with polish off (WER 0.86%).

## Release to text, calm and busy, on either Mac

`scripts/bench-release-to-text.ts` compares two arms, today's code and today's code plus a setting, clip by clip in one run. It answers "is this faster for him", also while other work keeps the Mac busy.

```sh
export VOICELAYER_BENCH_CORPUS_DIR=/path/to/the/40/clips   # only if they are not in the usual place
B="scripts/bench-release-to-text.ts"
bun --no-env-file $B check --dry --passes 1                 # stand-ins, about half a minute, no model
heavy-run --limit-gb 12 --timeout-seconds 1500 -- bun --no-env-file $B my-run --level calm --new recognizer:NAME=value
heavy-run --limit-gb 12 --timeout-seconds 1500 -- bun --no-env-file $B my-run --level loaded --new recognizer:NAME=value
bun --no-env-file $B my-run --report
```

- **An arm is settings, not code.** `recognizer:NAME=value` reaches the Parakeet worker, `polish:NAME=value` the polish server, and `client:NAME=value` the daemon side of a take. Arms that agree on a process share it. `--today` changes the first arm too. With no setting, both arms are the same and the difference is the bench's own noise. A `VOICELAYER_` or `QA_VOICE_` name that nothing in that arm's `src/` reads is refused. Each saved pair names the Python, worker and model its recognizers were started from and the versions of its polish servers. The report repeats them, and a continued run that would start something else is refused.
- **The polish server is the one this checkout would launch.** The bench asks the daemon's own launch code for the command and only changes the port, so a setting that picks another server is measured too.
- **Levels.** `calm` waits up to three minutes for 55% idle and refuses the pass below it (exit 75). `loaded` starts six busy workers, for at most ten minutes per run name over all its starts (then exit 77). They end with the bench, however it ends. A dictation stops either level (exit 76): the bench looks before anything loads and then twice a second, also during warm-ups, waits and takes. The pair it fell into is not saved. A recording shorter than half a second can be missed.
- **Same words again continue the run.** Only complete passes enter the tables. The saved pairs belong to the code of both checkouts, uncommitted edits included, the arms and the clips. If any of them changed, the bench refuses and needs a new name. The arms' values are written to `config.json` and the report, so never give it a private one.
- **The table.** Medians per arm, the median of the differences clip by clip with its lowest and highest pass, where the slowest tenth starts (nearest-rank 90th percentile), and the clips whose text differs. Idle and load stand beside every pass.
- `--beside` also times one polish while the recognizer works without a break, on clips up to 20 s.

It does not run the capture loop. The wait after release is a sleep of the product's drain plus half a poll, so a change to the stop itself does not show here; `bench-dictation-m1.ts <name> realtime` runs that loop. Results stay in `docs.local/release-to-text/<name>/`: numbers, public clip ids and text hashes.

To compare two versions of the code instead of a setting, give the new arm another checkout with `--new-code ../other-checkout`. Each arm then runs the recognizer, rules and polish server of its own `src/`. The bench, the clips and the imitated wait after release stay the same for both. The report counts clips whose delivered words changed, apart from commas and capitals, and keeps both texts of those public clips in `changed-words.jsonl`.

Both arms start the first `mlx_lm.server` the app would find. The bench gives its worker an empty home folder, so Python packages in your own `~/Library/Python` are not seen there, and the server can load an older MLX than the app does. The report names the versions each server started with. If copy-ahead does not install, the bench stops instead of comparing two equal arms. `--polish-server FILE` gives both arms another server.

## Slow recognitions on purpose

`scripts/slow-map.ts` makes a slow state happen and times recognitions in it, with this checkout's code and with another checkout that has the fixes:

```bash
bun scripts/slow-map.ts --fixes ../checkout-with-fixes --corpus FOLDER_OF_PREPARED_CLIPS [--name NAME] [--until 2026-12-26T06:30] [--between SCRIPT] [--dry]
```

- **lock**: the private daemon PID file disappears. The owner can recreate a missing file while it still holds the lock, so Whisper fallback is not guaranteed. 5 tries per side, two dictations each.
- **graphics**: a second process runs the polish model on invented text without a break. 10 tries per side.

Each side runs in its own process with a private state folder, sockets, lock file and polish port. It never uses ports 8080 or 8880, and it looks for a dictation in the same way: before anything loads, then twice a second. The try under way is thrown away. A stopped measured run continues from its saved rows, `docs.local/slow-map/<name>.jsonl` (`rows` without `--name`). `<name>.run.json` beside them says what they belong to: the code of both checkouts, uncommitted edits included, the clips, and one hash over the `VOICELAYER_` and `QA_VOICE_` settings. Anything else is refused and needs another `--name`, and an edit during the run stops it. No try starts after `--until`, or after 21 minutes. A `--between` script runs before every try and gets the time that is left. It is stopped then, and also when the run ends early. Whatever it started ends with it, also when it returns by itself. `--dry` starts afresh over its own dry rows, uses stand-ins and loads no model; its rows are in `docs.local/slow-map/dry/`, apart from measured ones.
