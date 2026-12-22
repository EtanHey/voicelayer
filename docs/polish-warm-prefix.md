# Warming the polish prompt on M1 Pro

Set `VOICELAYER_STT_POLISH_WARM_PREFIX=1` in the daemon environment to try the change. It defaults off. With polish and its recording-start warm-up enabled, the opt-in request uses the first polish request builder with synthetic “Warm up.” for both inputs and a one-token output limit. The model, chat template, generation settings and stop sequences match. The existing recording-start call stays asynchronous. The final prompt, retry policy, output checks, polish deadline and memory limits are unchanged.

## Reproduce on a private server

Follow the [M1 benchmark setup](dictation-benchmark.md). Append `--prefix` to each pass command with a fresh run name. This replaces `on-no-warmup` with `on-fixed`, retaining the same staggered inputs, `on-product` and `off`. Each private worker handles 15 scheduled observations to limit recognizer growth. Every new worker after the first gets a separate product primer excluded from the measurements. The report includes per-pair raw and final text comparisons. Use a separate name and pass `probe` instead of a pass number for the cold test.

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

The paired run at `0a666e827` preceded the cold timeout change below. The longest measured prefix warm-up was 321 ms, well within the original limit. Each product first polish request reused 5 tokens (400/121,690). Each prefix first polish reused 1,383 (110,640/121,690). Both arms applied polish on all 80 takes. Both had 24 added and 24 missing words against 4,438 reference words, including notation changes. The corpus contains no retractions or fragments.

The one-second physical footprint sampler peaked at 12.313 GiB across the measured worker group including the recognizer and 3.922 GiB for MLX alone. The group transient exceeded the 12 GiB supervisor setting. All three passes completed with supervisor exit 0. The largest logged prompt cache was one sequence and 0.32 GB. The private server bypasses the daemon memory manager, which was checked separately.

## Cold releases

Three pairs per delay with the 8 s opt-in default, each arm on a fresh listening MLX server with an empty prompt cache. Times in ms span simulated release to guarded polish completion, including queued work. They exclude launch, ASR and delivery. One-minute load ranged from 7.44 to 12.85. All nine pairs returned identical text. One 0.5 s pair was 2.8 ms slower with the prefix. The other two saved 108.6 and 89.1 ms. These samples cannot establish a guarantee for short takes.

| Release after | Product median | Prefix median | Median paired saving |
|---|---:|---:|---:|
| 0.5 s | 5,973 | 5,967 | 89 |
| 1 s | 5,802 | 5,391 | 424 |
| 3 s | 5,836 | 3,415 | 2,421 |

Each prefix warm-up succeeded and the next polish reused 1,383 of 1,415 prompt tokens vs 5 of 1,415 for product. An earlier probe with the original 1,500 ms timeout saw the same reuse despite all three cold prefix requests timing out client-side. Their own response usage is unknown. MLX 0.31.3 therefore retained the work after the client stopped waiting. The model tokenizer puts token 1,383 at the newline after `Raw Whisper text:`, just before the first input word.

With one sequence resident, the next warm-up reused 1,383 of 1,401 tokens. A no-op caused two retries with a different system suffix. The following warm-up reused 1,373 of 1,401, then polish reused 1,383 of 1,415. After a `voice_ask` surface polish the corresponding counts were 1,383 of 1,401 and 1,383 of 1,415. The probe called the polish API directly without recording an Ask. The production HTTP writers found were warm-up and polish, including retries. Health checks only read model status. Another client sending a different prompt to this server can replace its one entry.

## Memory and restarts

The client timeout matters even though MLX keeps the prefix. In a separate private-server check the production manager sampled physical footprint when the client stopped waiting at 1.5 s. All four cold prefix attempts sampled growth of 817–820 MiB during prefill. Each exceeded the 768 MiB growth budget. The restart stayed owed through transcription and ran at idle every time. The ordinary warm-up triggered no natural restart in four takes.

The opt-in default therefore allows 8 s for the asynchronous warm-up. Explicit timeout settings keep their existing bounds. Neither recording nor final polish waits for this client promise. The server may still queue a short take behind prefill. A slower host or a short explicit timeout can still produce the restart above.

The follow-up used real MLX processes on private ports, the actual server manager, synthetic recording/transcribing/idle state transitions and a 3 s release. It injected private listener discovery and readiness. With the longer default all four final requests hit 1,383/1,415 and returned the exact input. Growth after polish was 463–468 MiB, with no natural restarts. The second warm-up on the same process hit 1,383/1,401 and took 293 ms.

After the repeat, a simulated 769 MiB increase triggered an actual idle restart. The next warm-up started empty. The presence manager's pressure-release function also unloaded the process. Presence return warms the recognizer and clone only, so the next polish warm-up started empty again. Both cold warm-ups repopulated the prefix in about 5.5 s. This exercised the unload function and next use in isolation, without a live presence event or installed-app proof.
