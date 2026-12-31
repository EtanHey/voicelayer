# Warming the polish prompt on M1 Pro

Prefix warming defaults on. With polish and its recording-start warm-up enabled, the request uses the first polish request builder with synthetic “Warm up.” for both inputs and a one-token output limit. The model, chat template, generation settings and stop sequences match. The existing recording-start call stays asynchronous. The final prompt, retry policy, output checks, polish deadline and memory limits are unchanged.

`VOICELAYER_STT_POLISH_WARM_PREFIX` set to `0`, `false`, `no` or `off` restores the small warm-up. Case and surrounding whitespace are ignored. Unset, empty and unknown values keep prefix warming on. To skip recording-start requests entirely, set `VOICELAYER_STT_POLISH_WARMUP=0`. The warm-up timeout defaults to 15 s with the prefix and 1.5 s otherwise. A positive `VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS` has a 50 ms floor and a 30 s cap with the prefix or a 5 s cap without it. The 15 s default has not been benchmarked.

## Managed launch

On macOS 15+, Parakeet and managed copy-ahead polish (MLX-LM 0.31.3 with MLX 0.31.2 or 0.32.0) request GPU residency for ten minutes after load or priming and after each use. Set `VOICELAYER_STT_HOLD_MEMORY=0` to disable both holds.
Allow roughly 5 GiB combined. Each requests active bytes plus 64 MiB, capped at one eighth of Metal’s recommended working set. Parking and idle unload still take precedence.

After a warning releases polish, the daemon waits six minutes from the latest warning, beyond the five-minute window for repeated warnings. It remembers a boot or return during that wait. Critical pressure cancels recovery. When a background start is due, the daemon checks the current macOS pressure level asynchronously. Any level other than 1 defers the start for another minute. An unreadable level permits the start after the quiet interval. A recovery prime leaves GPU memory unwired until the first real request starts the ten-minute hold.

Parakeet uses MLX Metal 0.32.4 or later to renew residency every 1.5 seconds. The native thread stays alive with the device and skips empty sets once the worker restores the default zero wired limit. Older or unidentified runtimes and managed polish use a half-second Python heartbeat during the hold.

When the daemon starts with someone present, and on return from away, it starts the local polish server in the background alongside the recognizer. A take shares that launch. The launcher binds a system-assigned loopback port and reports it to the daemon over a pipe. The daemon sends managed requests only to that child, which exits when its input pipe closes. Maintenance leaves F5 free and does not move the voice activity clock. Boot while away skips this work. Model polish off, a custom endpoint or socket, `VOICELAYER_STT_POLISH_WARMUP=0` and Unload when idle all disable the early start. A refusal leaves only that step due for retry. A failed launch waits for demand or a new return. Parking or switching polish off cancels a pending start.

This moves the memory cost of the managed `mlx-community/Qwen3-4B-Instruct-2507-4bit` model and its prompt cache to launch or return, even before the first dictation. Allow roughly 2.5 GiB for the primed process. The clone still follows its own keep-warm policy.

By default a new managed polish process gets a synthetic one-token request before the manager samples its loaded footprint. This includes idle budget restarts. With prefix warming enabled, the probe prepares the same prefix as the recording-start request. Otherwise it sends the small warm-up. The baseline includes that one cache entry. The growth allowance remains 768 MiB, and logged cache bytes are checked independently.

A take that starts a launch or joins it before the probe begins skips the probe if its deadline is still live at readiness. This applies to both warm-up modes. The take’s own polish fills the cache and there is no baseline token row. An idle restart starts with no waiting take.

The launch probe has a 10 s limit. On success the manager samples the footprint once and admits waiting requests immediately. A failed probe logs one `polish_baseline_probe_failed` event with only a reason category. If the probe failed or was skipped, the manager waits for that child's first successful polish or warm-up response or its prompt-cache report before measuring memory. An error, abort, timeout or late reply from a replaced process cannot confirm load. The fallback baseline is the smallest post-use footprint and can include the first take's cache. This fallback also applies when a successful probe's footprint reading is unavailable.

A recording-start warm-up that waits for a successful launch probe with the identical full synthetic request reports `warmed` before the first polish POST. The probe itself is the warm-up. A skipped or failed probe, the small warm-up, a changed prefix or model, a replacement child or an intervening generation request from the daemon requires a separate warm-up as before. A recording that starts on an already resident server always sends its own warm-up. Other clients can evict the entry without the daemon knowing, so verify the cache counts separately.

The recording-start warm-up timeout applies only to the separate recording-start request. A take released during launch waits within its own existing deadline and returns the unpolished text at expiry. A take arriving after the probe starts waits for the remaining probe work and footprint sampling because the manager finishes establishing the loaded baseline before admitting requests. Cancelling the client request would not reliably stop prefill on the server. The cold-release table below excludes managed launch. Stopping the server aborts the probe. Model polish off prevents launch. With recording-start warming disabled, an on-demand launch still follows the same baseline policy.

To restore the old launch behavior of checking for two similar readings 250 ms apart, set `VOICELAYER_STT_POLISH_LOADED_BASELINE` to `0`, `false`, `no` or `off` in the daemon environment. Case and surrounding whitespace are ignored. Unset, empty and unknown values keep the probe on.

## Copy-ahead generation

On by default, and independent of prefix warming. To turn it off, set `VOICELAYER_STT_POLISH_COPY_AHEAD=0` in the daemon environment before the next managed server launch. Unset, empty, whitespace-only, `1`, `true`, `yes` and `on` leave it on, ignoring case and surrounding whitespace. Any other value turns it off, so a mistyped off switch still works. With it off the same launcher uses stock generation.

The launcher runs the installed `mlx_lm.server` with that script's own Python. It recognizes two pairs, MLX-LM 0.31.3 with MLX 0.31.2 or 0.32.0. Any other pair, newer or older, runs the server unchanged and says so in the log. Before adding a pair to `CHECKED` in [the launcher](../src/polish_copy_ahead.py), compare its replies token for token with stock generation on that Mac.

For seeded, greedy, non-streamed polish the launcher proposes up to 31 tokens from the cleaned input and checks them in one pass. The model supplies every token and the first disagreement ends the block. The reply is held until all output rows are checked. If the gap between the two highest log probabilities on any such row is below 2.0, the launcher discards the entire attempt and runs the original request through stock generation with the untouched prompt cache. A gap of exactly 2.0 passes. One-token probes, streamed replies, sampling and unsupported configurations use stock generation from the start.

The limit of 2.0 leaves little room. Over 70 test texts on each Mac, the gap at one position differed between the two ways by at most 1.5 on MLX 0.32.0 and 1.25 on 0.31.2.

A discarded attempt costs its own time plus a full stock reply. That happened on 3 of the 70 texts. On a very slow Mac, a long take can pass its polish deadline this way and arrive cleaned but not polished.

The same switch builds MLX-LM's id-to-text table once per tokenizer. MLX-LM 0.31.3 otherwise rebuilds it for every request.

Just before each such reply leaves, the launcher returns MLX's spare buffers. The wide passes would otherwise leave memory that counts toward the daemon's restart limit. macOS still counts returned buffers for about 20 ms, so the daemon measures 250 ms after the last reply, for either server, and never while a request runs. Memory the server really keeps is still there at that moment.

What happens when something goes wrong:

- **An error, a non-finite score or a close call while copying ahead:** the attempt is discarded, and the same request runs through stock generation. The client sees one normal reply.
- **The server process dies during a take:** the take is delivered with its cleaned text, as for any polish failure. The daemon then launches the stock server, and keeps doing so until it restarts itself.
- **The server process dies before it answers:** the daemon launches the stock server at once.
- **It answers, then dies while the model loads:** nothing is launched at once. The next take starts the stock server and waits for its load.
- **The daemon stops the server itself** (a planned stop, one start past the 120 s limit, a forced restart): that is not a crash. The next launch uses copy-ahead again.
- **Two copy-ahead starts in a row pass the 120 s limit:** that counts like a crash. The daemon launches the stock server from then on, until it restarts itself. A server that became ready sets the count back to zero.
- **A wrong guess:** the check drops it. A reply that changes words is still refused by the usual polish guards.

Daemon stderr carries these lines after `[voicelayer-polish]`. Under the VoiceBar LaunchAgent it goes to `~/Library/Logs/voicelayer/voicebar-err.log`. None of them contains dictated text.

| Line | Meaning |
|---|---|
| `copy-ahead installed` | The hook loaded |
| `copy-ahead off: MLX-LM … with MLX … is not a checked pair, using stock generation` | Unknown versions, nothing was changed |
| `copy-ahead replaying this reply with stock generation` | A close call or an error, this reply was generated again the normal way |
| `copy-ahead unavailable, using stock generation` | The hook could not load, or one request did not fit it |
| `copy-ahead unavailable, using stock launcher` | The server script could not be read or is not a Python script |
| `copy-ahead server exited on its own, using stock launcher until VoiceLayer restarts` | The server process ended without the daemon stopping it |
| `copy-ahead server not ready in time twice in a row, using stock launcher until VoiceLayer restarts` | Two starts in a row passed the 120 s limit |

The journal event `transcription.polish_server_ready` carries `copy_ahead`: true only if that server printed `copy-ahead installed`. The event records the port reported by the child.

The daemon always gives the launcher both prompt cache limits. The launcher looks for them in the text of the installed `mlx_lm/server.py` at every launch and drops an option that is not there, or both if it cannot read the file. A stock launch instead asks `mlx_lm.server --help` every time, which takes about a second.

## Fast start

Most of a polish server's start goes into reading the same 1,383 tokens of fixed instructions. The copy-ahead launcher keeps the model's state after them in one file, `polish-fast-start.bin` (about 195 MiB) in the VoiceLayer state folder. The next start gives that state to its first request, which then reads only what follows.

On by default, as part of the copy-ahead launcher. `VOICELAYER_STT_POLISH_FAST_START=0` turns it off from the next launch, with the same values as the copy-ahead switch. With copy-ahead off, or on a version pair it does not list, the fast start is off too. Switching it off leaves the file where it is, and it can be deleted at any time.

**Only the instructions are saved.** The daemon passes the messages of its synthetic "Warm up." request to the launcher (`VOICELAYER_STT_POLISH_WARMUP_MESSAGES`, set by the daemon itself). The launcher turns them into tokens. The file is made only if the first request of a server equals those tokens one for one, and only up to the token where "Warm up." begins. After any other first request (a take, another system text, an earlier turn) that server saves nothing. It also neither saves nor loads if the request has any field the daemon does not send (`FIELDS` in `src/polish_fast_start.py`), or if the tokenizer has no chat template. The messages are the fixed, public instructions. They stand in the server process's environment, never in its arguments or the log. The state is copied from the memory the start has already filled, so a start from the file has the same bits as one that read the instructions, and the scores and words of later replies are the same.

**It is used only if everything matches:** the format, MLX and MLX-LM versions, the chip, the kernel build, every model file (name, real path, size, modification time, change time, inode), and each instruction token, both with the launcher's own and with the actual request. The checksum of the whole file is compared before anything in it is looked at, and the content is plain numbers and JSON, so loading it cannot run code. The file must be a regular file of the same user that nobody else may read, of at most 1 GiB. In every other case the server reads the instructions as before, and replaces the file.

**Writing** happens in the background once the server has been quiet for 2 s, and pauses while a request runs. The file is written under a private name (`polish-fast-start.<process ID>-<32 hex digits>.writing`) and moved into place, so two servers cannot disturb each other. Each write replaces the last file. It also removes unfinished files with exactly that form of name whose process has ended. A running writer keeps its file at any age. No other file is touched. Below 5 GiB of free disk space, or above 1 GiB for the file, nothing is written.

| Line after `[voicelayer-polish]` | Meaning |
|---|---|
| `fast start used` | The first request started from the file |
| `fast start not used (…), reading the instructions` | An ordinary start: `none saved`, `damaged`, `not private`, `over 1 GiB`, `unreadable`, `made by another version` or `other instructions` (also a request with other fields) |
| `fast start saved for the next start` | The file was written |
| `fast start not saved (…)` | Too little disk space, a file over 1 GiB, or an error. The next start is an ordinary one |
| `fast start unavailable` | The hook could not load. Copy-ahead is not affected |

## Installed-app release gate

The new default still requires installed-candidate proof before release. The independent counts switch also defaults off and accepts only `1`. Neither has a Settings toggle. The [VoiceBar daemon controller](../flow-bar/Sources/VoiceBar/VoiceBarDaemonController.swift) passes both keys through `sanitizedDaemonEnvironment`. [Processing settings](../src/processing-settings.ts) preserve inherited values.

1. In the logged-in user's GUI session, save the previous values of both keys with `launchctl getenv`. Run `launchctl setenv VOICELAYER_STT_POLISH_TOKEN_COUNTS 1` and `launchctl unsetenv VOICELAYER_STT_POLISH_WARM_PREFIX` to exercise the default after installing the candidate and before launching it through the VoiceBar LaunchAgent. Existing processes keep their old environment. At an idle boundary, ensure both VoiceBar and its daemon start fresh. Check that nobody is dictating before any relaunch. Follow the [release runbook](voicebar-release-runbook.md) for the install and the T3 Option+F5 proof. Avoid `scripts/voicelayer-verify.sh` here. By default it rebuilds from the local checkout and installs over `/Applications`, which replaces the candidate, and `--corpus` replays the private recordings archive.
2. Start the following filter before the first take. The daemon inherits VoiceBar's stderr. The [LaunchAgent](../launchd/com.voicelayer.voicebar.plist) and [installer](../scripts/install-voicebar-autostart.sh) route both events to `~/Library/Logs/voicelayer/voicebar-err.log`.

   ```sh
   tail -n 0 -F "$HOME/Library/Logs/voicelayer/voicebar-err.log" |
     awk '/^\[voicelayer\] \{"event":"polish_(token_counts|cache_restart_owed)"/ { print; fflush() }'
   ```

   Under normal load, start with a fresh polish server for each of at least three cold F5 takes. Turning Model polish off in Settings stops the server. Turning it back on requests a launch. Capture the launch counts from the start, including for takes that join a launch. Release at least one under 1 s. Also record three warm takes. Repeat the check once after a presence park and return. Run one take at a time with no other polish requests in flight. Wait for the previous take’s warm-up to settle before pairing the next take.
3. **Check timing on every take.** In the [control-layer journal](../src/control-layer-journal.ts) (default `~/.local/share/orc/fleet-journal.db`), use `events.seq` to follow the take from `capture.started` with `archive_source: "voicebar"`. Record `ts` and the `payload_json` fields `status` and `latency_ms` for `transcription.polish.warmup`.

   Require `status: "warmed"` **before the first polish POST starts**. With counts enabled, the daemon journals `transcription.polish.dispatch` in the same synchronous turn as the first managed POST. The warm-up must have a lower `events.seq` than that dispatch. A dispatch with `joined_launch: true` identifies the successful launch probe as the recording warm-up. A false value requires a separate warm-up. Late or uncertain order fails. Completion events and asynchronous stderr count rows alone cannot prove order.

   **Exception: a half-second take on a server stopped by hand.** The order rule does not apply to it. Released about 0.5 s after F5 on a server that is just launching, the prompt has to be read once whichever request goes first, so the warm-up cannot help, and its order is recorded but not judged. Judge waiting time against the warm-up switched off instead. Run 3 such takes with `VOICELAYER_STT_POLISH_WARM_PREFIX=0` first, then relaunch with the key unset and run 3 with the warm-up on. Stop the server by hand before each take, and let the launch start finish before the first stop in each block. Before each block, wait up to 3 minutes for a one-minute load below 12; if it stays above, run anyway and record it. The warm-up-on block must keep text and polish in 3 of 3 takes, with one server and no `polish_cache_restart_owed`. For the off block, record text, server count and restarts without judging them: the small warm-up's 1.5 s timeout on a cold server owes a restart by design (see [Memory and restarts](#memory-and-restarts)). The median transcribe time with the warm-up on may be at most 500 ms above the median with it off. If the two blocks' average loads differ by more than 4, the timing is inconclusive when the off block had the higher load. It still counts when the on block had the higher load.
4. **Record cache reuse separately.** Require `warm_prefix: true` and record `prompt_tokens` and `cached_tokens` from each relevant `polish_token_counts` row. For `joined_launch: true`, use the matching `kind: "baseline"` as the warm-up row and expect no extra `kind: "warmup"` POST. Otherwise use the separate `kind: "warmup"` row. Pair it with the first `kind: "polish"` (`attempt: 1`, `retry: null`). Exclude retries. Require first-polish `cached_tokens` ≥ warm-up `prompt_tokens` minus 30. The benchmark reused 1,383 tokens after a 1,401-token warm-up. This threshold measures prefix reuse alone.

   For each cold launch or restart record the separate `kind: "baseline"` counts when the probe ran. If a waiting take skipped the probe, record baseline reuse as not applicable and verify the skip from the launch order. A missing row alone does not prove a skip. The probe can start empty. For each cold take with a baseline row, record **baseline prefix reused (yes/no)** for the first polish and, if sent, the separate warm-up. Mark yes when that response’s `cached_tokens` reaches the baseline’s `prompt_tokens` minus 30. On an already loaded server expect no new baseline row. This records overlap. When sent separately, the two requests carry the same prefix, so the logs cannot tell which one supplied the first polish’s cache hit. Apart from the half-second takes on a server stopped by hand (step 3's exception, judged only by its own rules), a late or skipped warm-up still fails even when the probe primed the cache.
5. **Isolate the recording-start contribution.** On the same idle server with one cache entry, have an approved test client complete one unrelated synthetic prompt with a different system message. Then run an extra F5 take without a restart or any intervening client. **Hold for 10 s** to allow a full prompt load. A 1 s hold cannot demonstrate timely completion after eviction. Require a cache miss on the recording-start warm-up (only the small shared template, around five tokens on the benchmark), timely completion as above and a first-polish hit at the threshold. This checks that the warm-up can repopulate the prefix after eviction. It does not measure time saved.

   Require **zero `polish_cache_restart_owed` events** with the warm-up on, exact or guarded text and no delay starting F5. Restarts in the off block of step 3's exception are recorded, not counted. Only successful HTTP responses emit count rows. Missing or invalid usage yields two nulls. The polish prompt count reveals approximate take length. A half-second take on a server stopped by hand fails only by step 3's exception, never by a late or skipped warm-up. If a required row is missing, ambiguous or null, timing is unproven, the eviction check is inconclusive or any take fails, hold release. On any Mac the recipe for a failed check is still to restore the small warm-up with `launchctl setenv VOICELAYER_STT_POLISH_WARM_PREFIX 0` before relaunching at idle, but it is a stopgap: report it rather than leave it in place. In the 2.4.21 proof, switching the warm-up off is what caused the cold-take restarts (2 of 3 off-block takes in each of two rounds), and the warm-up stayed on.
6. Restore the prior token-count setting after every proof. On success restore the prior prefix setting too. Use `launchctl unsetenv` for each previously unset key being restored. Relaunch VoiceBar at idle to restore the daemon's previous behavior.

## Reproduce on a private server

The harness pins `on-product` to the previous small warm-up and `on-fixed` to the current prefix default. The Product columns below refer to the previous behavior. Follow the [M1 benchmark setup](dictation-benchmark.md). Append `--prefix` to each pass command with a fresh run name. This replaces `on-no-warmup` with `on-fixed`, retaining the same staggered inputs, `on-product` and `off`. Each private worker handles 15 scheduled observations to limit recognizer growth. Every new worker after the first gets a separate product primer excluded from the measurements. The report includes per-pair raw and final text comparisons. Use a separate name and pass `probe` instead of a pass number for the cold test.

```sh
heavy-run --limit-gb 12 --timeout-seconds 1450 -- /opt/homebrew/bin/bun --no-env-file scripts/bench-dictation-m1.ts cold probe
```

## Resident server comparison

On Apple M1 Pro, Bun 1.4.5, MLX 0.31.3 and Qwen3-4B-Instruct-2507-4bit, the median paired reduction was 5,154 ms total and 5,154 ms in polish. The prefix condition was faster on all 80 matched pairs, with identical raw and final text on 80/80. This is an isolated benchmark under load (one-minute load 5.92–14.61). M4 and installed VoiceBar were not measured.

Nearest-rank p50 / p90 in ms from complete PCM to ready text, excluding the recording-start request. Five roughly 50–61 s clips drive the pooled tail. Both measured passes used the same 40 frozen clips after an excluded warm-up pass.

| Stage or duration | Pairs | Product | Prefix |
|---|---:|---:|---:|
| Total under 8 s | 26 | 6,131 / 6,253 | 981 / 1,184 |
| Total 8–20 s | 26 | 6,896 / 7,613 | 1,636 / 2,472 |
| Total over 20 s | 28 | 9,012 / 11,954 | 3,860 / 6,837 |
| Total, all | 80 | 6,928 / 11,846 | 1,771 / 6,698 |
| Decode, all | 80 | 165 / 701 | 167 / 718 |
| Polish, all | 80 | 6,738 / 11,050 | 1,590 / 5,933 |

The paired run at `0a666e827` used the original 1.5 s warm-up timeout. The longest measured prefix warm-up was 321 ms. Each product first polish request reused 5 tokens (400/121,690). Each prefix first polish reused 1,383 (110,640/121,690). Both arms applied polish on all 80 takes. Both had 24 added and 24 missing words against 4,438 reference words, including notation changes. The corpus contains no retractions or fragments.

Text matched in these samples. Cached prefill can change a near-tie during decoding, so identical output is not guaranteed. The same guards still apply.

The one-second physical footprint sampler peaked at 12.313 GiB across the measured worker group including the recognizer and 3.922 GiB for MLX alone. The group transient exceeded the 12 GiB supervisor setting. All three passes completed with supervisor exit 0. The largest logged prompt cache was one sequence and 0.32 GB. The private server bypasses the daemon memory manager, which was checked separately.

## Cold releases

Three pairs per delay used the previous 8 s opt-in timeout from `c5b443fcf`, each arm on a fresh listening MLX server with an empty prompt cache. Times in ms span simulated release to guarded polish completion, including queued work. They exclude launch, ASR and delivery. One-minute load ranged from 7.44 to 12.85. All nine pairs returned identical text. One 0.5 s pair was 2.8 ms slower with the prefix. The other two saved 108.6 and 89.1 ms. These samples cannot establish a guarantee for short takes.

| Release after | Product median | Prefix median | Median paired saving |
|---|---:|---:|---:|
| 0.5 s | 5,973 | 5,967 | 89 |
| 1 s | 5,802 | 5,391 | 424 |
| 3 s | 5,836 | 3,415 | 2,421 |

Each prefix warm-up succeeded and the next polish reused 1,383 of 1,415 prompt tokens vs 5 of 1,415 for product. An earlier probe with the original 1,500 ms timeout saw the same reuse despite all three cold prefix requests timing out client-side. Their own response usage is unknown. MLX 0.31.3 therefore retained the work after the client stopped waiting. The model tokenizer puts token 1,383 at the newline after `Raw Whisper text:`, just before the first input word.

With one sequence resident, the next warm-up reused 1,383 of 1,401 tokens. A no-op caused two retries with a different system suffix. The following warm-up reused 1,373 of 1,401, then polish reused 1,383 of 1,415. After a `voice_ask` surface polish the corresponding counts were 1,383 of 1,401 and 1,383 of 1,415. The probe called the polish API directly without recording an Ask. The production HTTP writers found were warm-up and polish, including retries. Health checks only read model status. Another client sending a different prompt to this server can replace its one entry.

## Memory and restarts

The client timeout matters even though MLX keeps the prefix. In a separate private-server check the production manager sampled physical footprint when the client stopped waiting at 1.5 s. All four cold prefix attempts sampled growth of 817–820 MiB during prefill. Each exceeded the 768 MiB growth budget. The restart stayed owed through transcription and ran at idle every time. The ordinary warm-up triggered no natural restart in four takes.

The 15 s prefix default allows more time for cold prefill. Neither recording nor final polish waits for this client promise. The server may still queue a short take behind prefill. A slower host or a short explicit timeout can still produce the restart above.

The following historical measurements preceded the managed launch probe. The follow-up used the previous 8 s opt-in timeout, real MLX processes on private ports, the actual server manager, synthetic recording/transcribing/idle state transitions and a 3 s release. It injected private listener discovery and readiness. All four final requests hit 1,383/1,415 and returned the exact input. Growth after polish was 463–468 MiB, with no natural restarts. The second warm-up on the same process hit 1,383/1,401 and took 293 ms. Managed memory behavior at 0.5 s and 1 s releases was not measured. The manager may sample memory as the queued final polish runs.

After the repeat, a simulated 769 MiB increase triggered an actual idle restart. The next warm-up started empty. The presence manager's pressure-release function also unloaded the process. At the time, presence return warmed only the recognizer and clone, so the next polish warm-up started empty again. Both cold warm-ups repopulated the prefix in about 5.5 s. This exercised the unload function and next use in isolation, without a live presence event or installed-app proof.
