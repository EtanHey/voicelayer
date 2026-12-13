#!/usr/bin/env python3
"""voicelayer-w8: judge a narration-glitch capture (see narration-glitch-capture.ts), stage by stage.

`click_candidates` is the 2.4.13 E1 detector, unchanged: 0.45 ms high-band power >= 0.00011, >= 5x the adjacent
5 ms maximum, >= 7x the local p98, sample step >= 0.045. `selftest` is its control (clean 0, three injected
impulses found within 2 samples). The other gates are the w8 plan's synthetic gates:

- seam step: at each known join, the sample step must not exceed the request's in-signal p99 step and 0.045;
- chirps: every expected chirp is found once (normalized correlation >= 0.90), in order, within 1 ms of its place,
  and no chirp is found twice;
- silence: no 5 ms sliding window below -60 dBFS RMS inside continuous tone;
- span: absolute decoded length error at most the smaller of 0.1% and 2 ms, anchor lag <= 1 ms;
- encode: a spliced chunk's final MP3 decodes to its pre-encode PCM (lag 0, same length).

Output: one JSON object on stdout. No audio is played.
"""
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import numpy as np
from scipy import ndimage, signal
from scipy.io import wavfile

SEAM_SECONDS = 0.035
CHIRP_CORRELATION = 0.90
SILENCE_DBFS = -60.0
SILENCE_MIN_MS = 5
EDGE_SILENCE_MS = 40


def load(path):
    rate, samples = wavfile.read(path)
    unit = float(2 ** (8 * samples.dtype.itemsize - 1)) if samples.dtype.kind == "i" else 1
    return rate, samples.astype(np.float64) / unit


def mono(samples):
    return np.mean(samples, axis=1) if samples.ndim > 1 else samples


def click_candidates(rate, samples):
    """High-band concentration in 0.45 ms, relative to adjacent 5 ms and a local background."""
    samples = mono(samples)
    band = signal.sosfiltfilt(signal.butter(5, min(4200, rate * 0.23), "highpass", fs=rate, output="sos"), samples)
    power = band * band
    short_ms = max(3, round(rate * 0.00045))
    middle_ms = max(4, round(rate * 0.005))
    mid_max = ndimage.maximum_filter1d(ndimage.uniform_filter1d(power, middle_ms), size=middle_ms + 1)
    short = ndimage.uniform_filter1d(power, short_ms)
    steps = np.abs(np.diff(samples, prepend=samples[0]))
    picks = signal.find_peaks(short, distance=round(rate * 0.018), height=0.00011)[0]
    candidates = []
    for i in picks:
        local = power[max(0, i - rate // 8):min(len(power), i + rate // 8)]
        peak_ratio = short[i] / max(1e-9, mid_max[i])
        noise_ratio = short[i] / max(1e-9, np.quantile(local, 0.98))
        a, b = max(0, i - short_ms), min(len(samples), i + short_ms + 1)
        step_idx = a + np.argmax(steps[a:b])
        step = steps[step_idx]
        if peak_ratio >= 5 and noise_ratio >= 7 and step >= 0.045:
            candidates.append((int(step_idx), float(step), float(peak_ratio), float(noise_ratio)))
    return candidates


def selftest():
    """E1's detector control, in memory: clean 0, three impulses found within 2 samples."""
    rate = 24000
    t = np.arange(rate * 4) / rate
    rng = np.random.default_rng(234)
    clean = ((0.19 * np.sin(2 * np.pi * 151 * t) + 0.08 * np.sin(2 * np.pi * 841 * t)
              + 0.032 * np.sin(2 * np.pi * 4400 * t)) * (0.7 + 0.3 * np.sin(2 * np.pi * 2.3 * t))
              + 0.002 * rng.normal(size=len(t)))
    dirty = clean.copy()
    expected = [0.65, 1.74, 3.31]
    for s, polarity in zip(expected, [1, -1, 1]):
        dirty[round(s * rate)] += polarity * 0.7
    # E1 round-tripped through int16 WAV; keep that quantization.
    q = lambda x: np.rint(np.clip(x * 32768, -32768, 32767)) / 32768
    found = {name: [round(i / rate, 6) for i, *_ in click_candidates(rate, q(values))]
             for name, values in [("clean", clean), ("injected", dirty)]}
    ok = (not found["clean"] and len(found["injected"]) == len(expected)
          and all(abs(a - b) <= 2 / rate for a, b in zip(found["injected"], expected)))
    return {"clean": found["clean"], "injected": found["injected"], "expected": expected, "pass": bool(ok)}


def gate_controls():
    """Exercise the request gates on known sample counts before any file encoding."""
    rate = 24000
    expected = rate * 10
    drift = rate * 3 // 1000
    time = np.arange(expected + drift) / rate
    tone = 0.2 * np.sin(2 * np.pi * (311 * time + 2 * time ** 2))
    hole = tone[:expected].copy()
    # Start one sample past a millisecond boundary, well inside the search region.
    hole_start = 502 * rate // 1000 + 1
    hole[hole_start:hole_start + rate * 5 // 1000] = 0
    request = {"id": "control", "path": "prosody", "engine": "clone", "pieces": [], "seams": [],
               "injection": "none", "expectedSamples": expected, "ffmpeg": "witness", "ideal": "reference"}
    result = {}
    for name, witness in [("off_frame_hole", hole), ("boundary_drift", tone)]:
        # Replace the standalone detector script's WAV reader for these in-memory controls.
        with patch(__name__ + ".load", side_effect=[(rate, witness), (rate, tone[:expected])]):
            result[name] = judge_request({"rate": rate}, request, chirp_ms=20)["failures"]
    return result


def chirp_template(rate, f0, f1, ms, amplitude=0.12):
    n = round(ms * rate / 1000)
    t = np.arange(n) / rate
    duration = n / rate
    phase = 2 * np.pi * (f0 * t + (f1 - f0) * t * t / (2 * duration))
    return amplitude * np.sin(phase) * (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n) / (n - 1)))


def normalized_xcorr(x, template):
    """Normalized correlation, zeroed where the window holds under a quarter of the template's energy: in
    near-silence (MP3 noise around a request's tail) normalized correlation is meaningless."""
    n = len(template)
    if len(x) < n:
        return np.zeros(0)
    c = signal.fftconvolve(x, template[::-1], mode="valid")
    csum = np.r_[0, np.cumsum(x * x)]
    energy = csum[n:] - csum[:-n]
    reference = np.sum(template ** 2)
    out = c / np.sqrt(np.maximum(energy * reference, 1e-15))
    out[energy < 0.25 * reference] = 0
    return out


def highpass_chirp_band(rate, x):
    # The tone sits at 311 Hz; chirps at 300-3500 Hz. Remove the tone so correlation sees the chirp alone.
    return signal.sosfiltfilt(signal.butter(4, 500, "highpass", fs=rate, output="sos"), x)


def lag_samples(reference, witness, span=1200):
    """Lag of witness against reference (positive: witness late), by cross-correlation of a middle window."""
    n = min(len(reference), len(witness))
    if n < 4 * span:
        return 0
    a = reference[span:n - span]
    best, best_lag = -np.inf, 0
    c = signal.fftconvolve(witness[:n + span], a[::-1], mode="valid")
    # c[k] corresponds to witness shift k relative to index 0 of a placed at reference index span.
    for k in range(0, min(len(c), 2 * span + 1)):
        if c[k] > best:
            best, best_lag = c[k], k - span
    return int(best_lag)


def silence_runs(rate, x, start, end):
    window = (rate * SILENCE_MIN_MS + 999) // 1000
    samples = x[start:end]
    if len(samples) < window:
        return []
    power = np.r_[0, np.cumsum(samples ** 2, dtype=np.float64)]
    quiet = power[window:] - power[:-window] < window * 10 ** (SILENCE_DBFS / 10)
    boundaries = np.flatnonzero(np.diff(np.r_[False, quiet, False]))
    return [
        {"end_s": round((start + stop + window - 1) / rate, 4),
         "ms": (stop + window - 1 - first) * 1000 / rate}
        for first, stop in boundaries.reshape(-1, 2)
    ]


def judge_request(manifest, request, chirp_ms):
    rate = manifest["rate"]
    out = {"id": request["id"], "path": request["path"], "engine": request["engine"], "pieces": len(request["pieces"]),
           "injection": request["injection"], "failures": []}
    _, y = load(request["ffmpeg"])
    y = mono(y)
    expected = request["expectedSamples"]
    out["samples"] = {"expected": expected, "ffmpeg": len(y)}
    if request.get("coreaudio"):
        _, z = load(request["coreaudio"])
        z = mono(z)
        out["samples"]["coreaudio"] = len(z)
        out["coreaudio_lag"] = lag_samples(y, z)
    if request.get("ideal"):
        _, ideal = load(request["ideal"])
        out["lag"] = lag_samples(ideal, y)
        if abs(out["lag"]) > rate / 1000:
            out["failures"].append(f"anchor lag {out['lag']} samples")
    drift = len(y) - expected
    out["span_drift_samples"] = drift
    if abs(drift) * 1000 > min(expected, 2 * rate):
        out["failures"].append(f"span drift {drift} samples")

    steps = np.abs(np.diff(y, prepend=y[0]))
    p99 = float(np.quantile(steps, 0.99))
    out["step_p99"] = round(p99, 5)
    out["seams"] = []
    for seam in request["seams"]:
        lo, hi = max(1, seam - 3), min(len(y) - 1, seam + 4)
        step = float(steps[lo:hi].max()) if hi > lo else 0.0
        row = {"at_s": round(seam / rate, 5), "step": round(step, 5)}
        if step > p99 and step >= 0.045:
            out["failures"].append(f"seam step {step:.4f} at {seam / rate:.4f}s (p99 {p99:.4f})")
        out["seams"].append(row)

    clicks = click_candidates(rate, y)
    seams = request["seams"]
    out["clicks"] = [{"at_s": round(i / rate, 5), "step": round(s, 4),
                      "near_seam": any(abs(i - seam) <= SEAM_SECONDS * rate for seam in seams)} for i, s, *_ in clicks]
    for click in out["clicks"]:
        out["failures"].append(f"click {'at seam' if click['near_seam'] else 'interior'} {click['at_s']}s step {click['step']}")

    chirps = [(piece["start"] + c["offset"], c) for piece in request["pieces"] for c in piece["chirps"]]
    if chirps:
        band = highpass_chirp_band(rate, y)
        found_order = []
        for at, chirp in chirps:
            tpl = highpass_chirp_band(rate, chirp_template(rate, chirp["f0"], chirp["f1"], chirp_ms))
            c = normalized_xcorr(band, tpl)
            peaks = signal.find_peaks(c, height=CHIRP_CORRELATION, distance=len(tpl) // 2)[0]
            if len(peaks) == 0:
                best = int(np.argmax(c)) if len(c) else -1
                out["failures"].append(f"chirp {chirp['id']} missing (best corr {float(c[best]) if best >= 0 else 0:.3f})")
                continue
            if len(peaks) > 1:
                out["failures"].append(f"chirp {chirp['id']} found {len(peaks)} times")
            where = int(peaks[np.argmax(c[peaks])])
            if abs(where - at - out.get("lag", 0)) > rate / 1000:
                out["failures"].append(f"chirp {chirp['id']} at {where / rate:.4f}s, expected {at / rate:.4f}s")
            found_order.append(where)
        if found_order != sorted(found_order):
            out["failures"].append("chirps out of order")
        out["chirps_checked"] = len(chirps)

    if request.get("ideal"):
        lag = out.get("lag", 0)
        edge = round(rate * (EDGE_SILENCE_MS + 15) / 1000)  # the request's own lead/tail silence and fades
        runs = silence_runs(rate, y, max(0, lag + edge), min(len(y), lag + expected - edge))
        out["silence_runs"] = runs
        for run in runs:
            out["failures"].append(f"silence {run['ms']:.1f} ms inside tone ending {run['end_s']}s")
    return out


def judge_prosody_chunk(manifest, chunk):
    rate = manifest["rate"]
    out = {"index": chunk["index"], "raw": chunk["raw"], "segments": len(chunk["requests"]), "failures": []}
    _, y = load(chunk["ffmpeg"])
    y = mono(y)
    out["samples"] = {"ffmpeg": len(y)}
    if chunk.get("preEncode"):
        _, pre = load(chunk["preEncode"])
        pre = mono(pre)
        out["samples"]["pre_encode"] = len(pre)
        if len(pre) != len(y):
            out["failures"].append(f"encode length {len(y)} vs pre-encode {len(pre)}")
        lag = lag_samples(pre, y)
        out["encode_lag"] = lag
        if lag != 0:
            out["failures"].append(f"encode lag {lag} samples")
        n = min(len(pre), len(y))
        err = y[:n] - pre[:n]
        out["encode_error_rms_db"] = round(20 * np.log10(max(np.sqrt(np.mean(err ** 2)), 1e-12)), 2)
        out["encode_error_peak"] = round(float(np.max(np.abs(err))), 4)
        pre_clicks = click_candidates(rate, pre)
        out["pre_encode_clicks"] = [round(i / rate, 5) for i, *_ in pre_clicks]
        for at in out["pre_encode_clicks"]:
            out["failures"].append(f"click in spliced PCM at {at}s")
    if chunk.get("coreaudio"):
        _, z = load(chunk["coreaudio"])
        z = mono(z)
        out["samples"]["coreaudio"] = len(z)
        out["coreaudio_lag"] = lag_samples(y, z)
    clicks = click_candidates(rate, y)
    out["clicks"] = [round(i / rate, 5) for i, *_ in clicks]
    for at in out["clicks"]:
        out["failures"].append(f"click in final chunk at {at}s")
    # Gaps between spliced segments: silence must match the planned pause (fades 3+5 ms, MP3 smear allowed).
    runs = silence_runs(rate, y, 0, len(y))
    out["silence_ms"] = [round(r["ms"], 1) for r in runs]
    return out


def chirp_envelope(rate, x):
    band = signal.sosfiltfilt(signal.butter(4, [600, 3600], btype="bandpass", fs=rate, output="sos"), x)
    return ndimage.uniform_filter1d(band * band, max(1, round(rate * 0.005)))


def chirp_events(rate, x, reference):
    """Chirp events by band energy (600-3600 Hz, the tone removed); one threshold from the clean reference."""
    env, ref = chirp_envelope(rate, x), chirp_envelope(rate, reference)
    if not len(env) or not len(ref) or ref.max() <= 0:
        return []
    peaks = signal.find_peaks(env, height=0.25 * ref.max(), distance=round(rate * 0.03))[0]
    return [int(p) for p in peaks]


def onset_lag(reference, witness, max_lag=4000):
    """Lag of witness behind reference over the whole signal (onsets and pauses make it unambiguous)."""
    n = min(len(reference), len(witness) - max_lag) if len(witness) > max_lag else 0
    if n <= 0:
        return 0
    c = signal.fftconvolve(witness[:n + max_lag], reference[:n][::-1], mode="valid")
    return int(np.argmax(c[:max_lag + 1]))


def judge_played(manifest, played, root):
    """What the native player decodes: SoX at 1x vs FFmpeg, and SoX WSOLA tempo vs the same tempo on clean input
    placed on SoX's own time base (the measured decode lead), so both enter WSOLA aligned."""
    rate = manifest["rate"]
    out = {"id": played["id"], "failures": []}
    sox = manifest["tools"].get("sox")
    if not played.get("sox1x") or not sox:
        return out
    _, ff = load(played["ffmpeg"])
    srate, sx = load(played["sox1x"])
    ff, sx = mono(ff), mono(sx)
    lead = onset_lag(ff, sx)
    dropped = ff[max(0, len(sx) - lead):]
    out["sox1x"] = {"rate": srate, "samples": len(sx), "ffmpeg_samples": len(ff), "lag": lead,
                    "dropped_tail_samples": len(dropped),
                    "dropped_tail_peak_dbfs": round(20 * np.log10(max(float(np.max(np.abs(dropped))) if len(dropped) else 0, 1e-12)), 1)}
    # SoX (libmad) ignores the gapless tag: it decodes late and stops early. What it drops must be inaudible.
    if len(dropped) and out["sox1x"]["dropped_tail_peak_dbfs"] > -42:
        out["failures"].append(f"SoX decode drops {len(dropped)} tail samples peaking at "
                               f"{out['sox1x']['dropped_tail_peak_dbfs']} dBFS")
    if not played.get("control"):
        return out
    _, clean = load(played["control"])
    clean = mono(clean)
    lead = onset_lag(clean, sx)
    out["control_lead"] = lead
    padded = np.zeros(len(sx))
    padded[lead:lead + len(clean)] = clean[:max(0, len(sx) - lead)]
    control_1x = root / "scaled" / f"{played['id']}.control1x.wav"
    wavfile.write(control_1x, srate, padded.astype(np.float32))
    # A second clean control, perturbed by -90 dBFS seeded noise: how often WSOLA alone moves a chirp event.
    noisy_1x = root / "scaled" / f"{played['id']}.noisy1x.wav"
    rng = np.random.default_rng(311)
    wavfile.write(noisy_1x, srate, (padded + 10 ** (-90 / 20) * rng.normal(size=len(padded))).astype(np.float32))
    out["scaled"] = []
    tolerance = round(0.008 * srate)
    for scaled in played["scaled"]:
        prate, product = load(scaled["product"])
        product = mono(product)
        control_path = root / "scaled" / f"{played['id']}.x{scaled['rate']}.control.wav"
        subprocess.run([sox, str(control_1x), "-e", "floating-point", "-b", "32", str(control_path), "tempo", "-s",
                        str(scaled["rate"]), *manifest["tools"]["tempoParams"]], check=True, capture_output=True)
        _, control = load(control_path)
        control = mono(control)
        noisy_path = root / "scaled" / f"{played['id']}.x{scaled['rate']}.noisy.wav"
        subprocess.run([sox, str(noisy_1x), "-e", "floating-point", "-b", "32", str(noisy_path), "tempo", "-s",
                        str(scaled["rate"]), *manifest["tools"]["tempoParams"]], check=True, capture_output=True)
        _, noisy = load(noisy_path)
        noisy = mono(noisy)
        row = {"rate": scaled["rate"], "samples": len(product), "control_samples": len(control)}
        product_clicks = [i for i, *_ in click_candidates(prate, product)]
        control_clicks = [i for i, *_ in click_candidates(prate, control)]
        row["product_clicks"], row["control_clicks"] = len(product_clicks), len(control_clicks)
        extra = [i for i in product_clicks if not any(abs(i - c) <= tolerance for c in control_clicks)]
        row["product_only_clicks"] = [round(i / prate, 5) for i in extra]
        for at in row["product_only_clicks"]:
            out["failures"].append(f"x{scaled['rate']}: click at {at}s not in the matched control")
        pe, ce = chirp_events(prate, product, control), chirp_events(prate, control, control)
        row["chirp_events"] = {"product": len(pe), "control": len(ce)}
        unmatched = [p for p in pe if not any(abs(p - c) <= tolerance for c in ce)]
        missing = [c for c in ce if not any(abs(p - c) <= tolerance for p in pe)]
        ne = chirp_events(prate, noisy, control)
        row["chirp_events"]["noisy_control"] = len(ne)
        row["chirp_mismatch"] = bool(unmatched or missing)
        row["noise_control_mismatch"] = bool([p for p in ne if not any(abs(p - c) <= tolerance for c in ce)]
                                             or [c for c in ce if not any(abs(p - c) <= tolerance for p in ne)])
        noisy_clicks = [i for i, *_ in click_candidates(prate, noisy)]
        row["noisy_control_clicks"] = len(noisy_clicks)
        tail = len(product) - len(control)
        row["tail_samples_vs_control"] = tail
        out["scaled"].append(row)
    return out


def judge_model_arm(frozen):
    """Per frozen take: clicks in the model's own PCM (tapped before the first MP3 encode) vs in the returned MP3.
    A click in the tap is the model's; one only in the MP3 is the encode's. Endpoints matter for hard joins."""
    index = json.loads((frozen / "frozen.json").read_text())
    rows = []
    for row in index["rows"]:
        if not row.get("mp3") or not row.get("tap"):
            rows.append({"sha": row["sha"][:12], "take": row["take"], "status": row["status"], "skipped": True})
            continue
        rate, tap = load(frozen / row["tap"])
        tap = mono(tap)
        decoded = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(frozen / row["mp3"]), "-f", "f32le",
                                  "-ac", "1", "-ar", str(rate), "pipe:1"], capture_output=True, check=True).stdout
        mp3 = np.frombuffer(decoded[:len(decoded) - len(decoded) % 4], dtype=np.float32).astype(np.float64)
        tap_clicks = [i for i, *_ in click_candidates(rate, tap)]
        mp3_clicks = [i for i, *_ in click_candidates(rate, mp3)]
        tol = 2 * rate // 1000
        edge = max(1, round(rate * 0.005))
        db = lambda x: round(20 * np.log10(max(float(np.sqrt(np.mean(x ** 2))) if len(x) else 0, 1e-12)), 1)
        windows = (row.get("windows") or [{}])[0]
        inside = [b for b in windows.get("boundaries_in_output", []) if 0 < b < len(tap)]
        rows.append({
            "sha": row["sha"][:12], "request": row["request"], "piece": row["piece"], "take": row["take"],
            # Older frozen indexes labeled this same counter "attempts".
            "audio_writes": row.get("audio_writes", row.get("attempts")), "seconds": row["seconds"],
            "samples": {"tap": len(tap), "mp3": len(mp3)},
            "mp3_lag": onset_lag(tap, mp3, 2000) if len(mp3) > 2000 else 0,
            "tap_clicks": [round(i / rate, 4) for i in tap_clicks],
            "encode_only_clicks": [round(i / rate, 4) for i in mp3_clicks if not any(abs(i - t) <= tol for t in tap_clicks)],
            "over_full_scale": int(np.sum(np.abs(tap) > 1)), "peak": round(float(np.max(np.abs(tap))), 4),
            "head_rms_dbfs": db(tap[:edge]), "tail_rms_dbfs": db(tap[-edge:]),
            # SoX (the scaled-rate input) drops up to 528 tail samples (22 ms at 24 kHz) of a raw clone file.
            "tail22_peak_dbfs": round(20 * np.log10(max(float(np.max(np.abs(tap[-528:]))), 1e-12)), 1),
            "first_sample": round(float(tap[0]), 4), "last_sample": round(float(tap[-1]), 4),
            "decode_windows": windows.get("windows"), "window_boundaries_inside": [round(b / rate, 4) for b in inside],
        })
    judged = [r for r in rows if not r.get("skipped")]
    return {
        "reference_seconds": index.get("reference_seconds"), "takes": len(judged), "rows": rows,
        "summary": {
            "takes": len(judged),
            "takes_with_tap_clicks": sum(1 for r in judged if r["tap_clicks"]),
            "tap_clicks": sum(len(r["tap_clicks"]) for r in judged),
            "takes_with_encode_only_clicks": sum(1 for r in judged if r["encode_only_clicks"]),
            "encode_only_clicks": sum(len(r["encode_only_clicks"]) for r in judged),
            "takes_over_full_scale": sum(1 for r in judged if r["over_full_scale"]),
            "takes_ending_above_minus42dbfs": sum(1 for r in judged if r["tail_rms_dbfs"] > -42),
            "takes_starting_above_minus42dbfs": sum(1 for r in judged if r["head_rms_dbfs"] > -42),
            "takes_with_audible_last_22ms": sum(1 for r in judged if r["tail22_peak_dbfs"] > -42),
            "takes_with_window_boundary_inside": sum(1 for r in judged if r["window_boundaries_inside"]),
            "mp3_lags": sorted({r["mp3_lag"] for r in judged}),
            "failed_requests": sum(1 for r in rows if r.get("skipped")),
        },
    }


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--model-arm":
        print(json.dumps(judge_model_arm(Path(sys.argv[2]))))
        return
    if len(sys.argv) == 2 and sys.argv[1] == "--selftest":
        print(json.dumps({"selftest": selftest(), "gate_controls": gate_controls()}))
        return
    root = Path(sys.argv[1])
    manifest = json.loads((root / "manifest.json").read_text())
    requests = [judge_request(manifest, r, manifest["chirpMs"]) for r in manifest["requests"]]
    chunks = [judge_prosody_chunk(manifest, c) for c in manifest["prosodyChunks"]]
    played = [judge_played(manifest, p, root) for p in manifest.get("played", [])]
    result = {
        "selftest": selftest(),
        "injection": manifest["injection"],
        "plan": manifest["plan"],
        "tools": manifest["tools"],
        "requests": requests,
        "prosody_chunks": chunks,
        "played": played,
        "summary": {
            "played_failures": sum(len(p["failures"]) for p in played),
            "scaled_renders": sum(len(p.get("scaled", [])) for p in played),
            "scaled_chirp_mismatch": sum(r["chirp_mismatch"] for p in played for r in p.get("scaled", [])),
            "scaled_noise_control_mismatch": sum(r["noise_control_mismatch"] for p in played for r in p.get("scaled", [])),
            "scaled_product_clicks": sum(r["product_clicks"] for p in played for r in p.get("scaled", [])),
            "scaled_control_clicks": sum(r["control_clicks"] for p in played for r in p.get("scaled", [])),
            "sox1x_lags": sorted({p["sox1x"]["lag"] for p in played if "sox1x" in p}),
            "sox1x_dropped_tail_samples_max": max([p["sox1x"]["dropped_tail_samples"] for p in played if "sox1x" in p], default=0),
            "sox1x_dropped_tail_peak_dbfs_max": max([p["sox1x"]["dropped_tail_peak_dbfs"] for p in played if "sox1x" in p], default=-240),
            "sox1x_extra_samples": sorted({p["sox1x"]["samples"] - p["sox1x"]["ffmpeg_samples"] for p in played if "sox1x" in p}),
            "requests": len(requests),
            "multi_piece_requests": sum(1 for r in requests if r["pieces"] > 1),
            "seams": sum(len(r["seams"]) for r in requests),
            "request_failures": sum(len(r["failures"]) for r in requests),
            "chunk_failures": sum(len(c["failures"]) for c in chunks),
            "injected_request_failures": sum(len(r["failures"]) for r in requests if r["injection"] != "none"),
            "clean_request_failures": sum(len(r["failures"]) for r in requests if r["injection"] == "none"),
            "coreaudio_lags": sorted({r.get("coreaudio_lag") for r in requests if "coreaudio_lag" in r}),
            "coreaudio_chunk_lags": sorted({c.get("coreaudio_lag") for c in chunks if "coreaudio_lag" in c}),
        },
    }
    print(json.dumps(result))


if __name__ == "__main__":
    main()
