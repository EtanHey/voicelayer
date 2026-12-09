# Clone daemon first-audio benchmark

Measured on an M4 Max with mlx-audio 0.4.4, MLX 0.31.2, and Qwen3-TTS 1.7B Base 4-bit. Each case starts a fresh isolated daemon, requests one opening piece, and repeats that request in the same daemon. The benchmark stops its listener and keeps the resulting MP3 files local.

The baseline was `9fd1d5c7a`. The candidate was `a252799bd`. The lazy candidate uses the same startup behavior as the baseline. The prewarmed candidate loads the model and prepares the reference before reporting healthy. Compare time from process start to account for work moved before readiness. Request time measures the start of the HTTP POST to the first MP3 frame.

## Timing results

Each column reports its own median across five fresh processes. The repeat request used the same model process and reference as the first request.

| Reference | Arm | Ready after launch | First request | First frame from launch | Repeat request |
|---|---|---:|---:|---:|---:|
| 90 s T3 | Baseline | 0.244 s | 6.440 s | 6.684 s | 1.731 s |
| 90 s T3 | Candidate, lazy | 0.234 s | 6.877 s | 7.144 s | 1.634 s |
| 90 s T3 | Candidate, prewarmed | 4.134 s | 1.756 s | 6.125 s | 1.746 s |
| 6.21 s stock | Baseline | 0.187 s | 2.971 s | 3.155 s | 0.662 s |
| 6.21 s stock | Candidate, lazy | 0.231 s | 3.083 s | 3.288 s | 0.696 s |
| 6.21 s stock | Candidate, prewarmed | 2.494 s | 0.760 s | 3.236 s | 0.697 s |

Prewarm moved most of the first request's work into startup. The 35-character T3 selection reached its first frame 1.497 s after the request and 5.631 s after launch. The 90 s T3 reference remained above the 5 s cold target. The stock reference met both the 5 s cold target and the 2 s repeat target.

### Prewarm stages

These medians use milliseconds. Reference projection includes parts of speaker preparation, so the columns overlap.

| Reference | Startup worker total | Model load | WAV load | Speaker embedding | Reference projection | Compiled decode |
|---|---:|---:|---:|---:|---:|---:|
| 90 s T3 | 3886.5 | 2838.9 | 10.3 | 29.5 | 255.6 | 696.8 |
| 6.21 s stock | 2308.8 | 2084.3 | 7.1 | 6.4 | 42.3 | 174.0 |

### Synthesis stages

These stage medians use milliseconds. Reference time includes WAV loading, speaker embedding, and reference projection. Its sub-stages overlap with that total.

| Reference | Arm and request | Load | Reference | Prefill | Tokens | Decode | Cache clear | MP3 encode |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 90 s T3 | Baseline, first | 2452.1 | 258.6 | 530.7 | 597.6 | 1908.2 | 809.5 | 49.8 |
| 90 s T3 | Baseline, repeat | 0.0 | 84.7 | 543.2 | 555.5 | 493.2 | 18.6 | 38.8 |
| 90 s T3 | Candidate, lazy, first | 2977.3 | 265.1 | 529.4 | 626.6 | 1628.8 | 725.5 | 48.1 |
| 90 s T3 | Candidate, lazy, repeat | 0.0 | 72.6 | 543.4 | 563.2 | 416.1 | 16.5 | 38.4 |
| 90 s T3 | Candidate, prewarmed, first | 0.0 | 13.9 | 546.7 | 661.7 | 380.6 | 17.2 | 50.1 |
| 90 s T3 | Candidate, prewarmed, repeat | 0.0 | 20.7 | 539.3 | 755.0 | 381.8 | 21.3 | 40.4 |
| 6.21 s stock | Baseline, first | 2087.6 | 49.2 | 49.8 | 447.3 | 164.6 | 10.2 | 40.8 |
| 6.21 s stock | Baseline, repeat | 0.0 | 9.9 | 57.6 | 391.6 | 161.6 | 7.2 | 37.6 |
| 6.21 s stock | Candidate, lazy, first | 2199.4 | 51.6 | 49.8 | 435.7 | 165.4 | 9.3 | 43.2 |
| 6.21 s stock | Candidate, lazy, repeat | 0.0 | 12.9 | 58.3 | 418.4 | 155.4 | 6.9 | 39.6 |
| 6.21 s stock | Candidate, prewarmed, first | 0.0 | 8.9 | 60.9 | 429.9 | 154.4 | 10.1 | 40.6 |
| 6.21 s stock | Candidate, prewarmed, repeat | 0.0 | 7.8 | 55.8 | 427.4 | 154.2 | 9.2 | 38.6 |

### Opening pieces

All values are seconds. The first and repeat columns time HTTP requests. Launch times the first MP3 frame from process start.

| Reference | Piece | Baseline launch | Baseline repeat | Prewarmed launch | Prewarmed first | Prewarmed repeat |
|---|---:|---:|---:|---:|---:|---:|
| 90 s T3 | 1 | 6.661 | 1.695 | 5.631 | 1.497 | 1.484 |
| 90 s T3 | 2 | 7.340 | 1.663 | 6.125 | 1.756 | 1.567 |
| 90 s T3 | 3 | 6.684 | 3.193 | 7.070 | 3.198 | 3.420 |
| 90 s T3 | 4 | 5.875 | 2.726 | 6.718 | 2.728 | 2.554 |
| 90 s T3 | 5 | 6.813 | 1.731 | 5.821 | 1.667 | 1.746 |
| 6.21 s stock | 1 | 3.772 | 0.564 | 3.236 | 0.684 | 0.576 |
| 6.21 s stock | 2 | 3.155 | 0.808 | 3.436 | 0.844 | 0.778 |
| 6.21 s stock | 3 | 3.142 | 0.600 | 3.126 | 0.702 | 0.615 |
| 6.21 s stock | 4 | 3.080 | 0.662 | 3.212 | 0.760 | 0.697 |
| 6.21 s stock | 5 | 3.161 | 0.757 | 3.318 | 0.823 | 0.745 |

## Decoder samples

The check compared the candidate and stock decoders on the same codec frames and the same kept waveform region. It tested five texts per reference on both the fresh and repeat requests. Every sample count matched. The maximum absolute sample difference was `9.09494702e-13` across all 20 checks, below the `1e-5` tolerance. The timing results exclude these double-decode checks.

The candidate keeps the stock decoder window boundaries and original left context. It pads short windows on the right, uses the compiled decoder, and clips the padding from the result.

## Alternating references

One additional daemon per arm synthesized the same short selection with the 90 s and stock references in turn, then repeated that order. Both return visits were prompt cache hits on the candidate. Both reused the WAV, speaker embedding, and projected reference embeddings. The baseline prepared both references again.

| Return visit | Baseline first frame | Candidate first frame |
|---|---:|---:|
| 90 s T3 | 4.397 s | 1.600 s |
| 6.21 s stock | 1.147 s | 0.677 s |

## Reproduce

Run [bench-first-sound.py](../scripts/bench-first-sound.py) with the installed TTS Python, a local model directory, a WAV, and a fresh output directory. Pass `--reference-text-file` for the reference transcript and `--texts-json` for a JSON list of texts. Keep the output directory outside Git or in an ignored path.

Use the baseline source with its matching `tts_clone_runtime.py` beside it and pass the baseline source to `--daemon`. Run the candidate once with the default lazy startup and once with `--preload`. Run `--verify-audio` separately and read the `kept_audio_delta` records. No playback is needed.
