#!/usr/bin/env python3
"""voicelayer-w8 model arm: real clone takes of the capture's synthetic pieces, frozen for the same gates.

Runs the clone daemon IN PROCESS (create_app + TestClient: no port, never 127.0.0.1:8880) with the real model and a
reference clip. For every piece of a model-free capture (narration-glitch-capture.ts manifest) it requests TAKES
syntheses and freezes, per take:

- the PCM mlx-audio hands to its MP3 writer (tapped before the first encode, float, as the model produced it),
- the MP3 bytes the daemon returns (the first encode),
- the decoder-window layout of the successful attempt (tts_clone_runtime windows, in output samples),
- the number of observed audio writes.

Nothing is played. Text is synthetic and is never printed; logs carry piece ids and hashes only. Audio stays in
--scratch (outside the repo). Feed the frozen takes through the model-free stages with
VOICELAYER_GLITCH_FULL=1 VOICELAYER_GLITCH_FROZEN=<scratch>/frozen VOICELAYER_GLITCH_FROZEN_TAKE=<k> \
  bun test src/__tests__/narration-glitch-capture.test.ts.

    ~/.voicelayer/venv/bin/python scripts/narration-glitch-model-arm.py \\
      --manifest <capture>/manifest.json --profile ~/.voicelayer/voices/<voice>/profile.yaml \\
      --scratch <dir outside the repo> [--takes 3] [--minutes 60] [--max-pieces N]
"""

import argparse
import hashlib
import json
import sys
import tempfile
import time
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_float_wav(path, samples, rate):
    import numpy as np
    data = np.asarray(samples, dtype=np.float32).reshape(-1)
    with open(path, "wb") as file:
        file.write(b"RIFF" + (36 + data.nbytes).to_bytes(4, "little") + b"WAVEfmt ")
        file.write((16).to_bytes(4, "little") + (3).to_bytes(2, "little") + (1).to_bytes(2, "little"))
        file.write(int(rate).to_bytes(4, "little") + (int(rate) * 4).to_bytes(4, "little"))
        file.write((4).to_bytes(2, "little") + (32).to_bytes(2, "little") + b"data" + data.nbytes.to_bytes(4, "little"))
        file.write(data.tobytes())


def read_profile(path):
    import yaml
    profile = yaml.safe_load(Path(path).read_text())
    clip = profile.get("reference_clip") or profile["reference_clips"][0]["path"]
    text = profile.get("reference_text") or profile["reference_clips"][0].get("text")
    return Path(clip).expanduser(), text


def pieces_from(manifest):
    seen, out = set(), []
    for request in manifest["requests"]:
        if request["engine"] != "clone":
            continue
        for piece in request["pieces"]:
            key = sha(piece["text"])
            if key not in seen:
                seen.add(key)
                out.append({"request": request["id"], "index": piece["index"], "sha": key, "text": piece["text"],
                            "multi": len(request["pieces"]) > 1})
    # Pieces of split requests first: their joins are what the model-free arm could not judge with real audio.
    return sorted(out, key=lambda p: (not p["multi"], p["request"], p["index"]))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--scratch", required=True)
    parser.add_argument("--takes", type=int, default=3)
    parser.add_argument("--minutes", type=float, default=60)
    parser.add_argument("--max-pieces", type=int, default=0)
    args = parser.parse_args()

    scratch = Path(args.scratch).expanduser().resolve()
    if scratch == ROOT or ROOT in scratch.parents:
        sys.exit("--scratch must be outside the repository")
    frozen = scratch / "frozen"
    frozen.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(Path(args.manifest).read_text())
    pieces = pieces_from(manifest)
    if args.max_pieces:
        pieces = pieces[:args.max_pieces]
    reference, reference_text = read_profile(args.profile)

    import mlx_audio.tts.generate as generate_module
    import tts_clone_runtime
    from fastapi.testclient import TestClient
    from tts_daemon import DEFAULT_MODEL_PATH, create_app

    tap = {"writes": [], "windows": []}
    original_write = generate_module.audio_write

    def tapped_write(file_name, audio, sample_rate, *a, **kw):
        tap["writes"].append((__import__("numpy").array(audio, dtype="float32").copy(), int(sample_rate)))
        return original_write(file_name, audio, sample_rate, *a, **kw)

    generate_module.audio_write = tapped_write

    original_decode = tts_clone_runtime.decode_without_discarded_reference

    def recorded_decode(mx, tokenizer, codes, reference_tokens, original, stages):
        before = stages.fixed_decode_windows
        result = original_decode(mx, tokenizer, codes, reference_tokens, original, stages)
        hop = tokenizer.decode_upsample_rate
        total = int(codes.shape[1])
        lengths = (codes[..., 0] > 0).sum(axis=1) * hop
        valid = int(lengths[0])
        usable = valid if 0 < valid < total * hop else total * hop
        cut = int(reference_tokens / total * usable) if reference_tokens > 0 else 0
        starts = list(range(0, total, tts_clone_runtime.DECODE_CHUNK_TOKENS))
        tap["windows"].append({"total_tokens": total, "reference_tokens": int(reference_tokens), "hop": int(hop),
                               "cut_samples": cut, "windows": stages.fixed_decode_windows - before,
                               "boundaries_in_output": [s * hop - cut for s in starts if s * hop > cut]})
        return result

    tts_clone_runtime.decode_without_discarded_reference = recorded_decode

    index = []
    deadline = time.monotonic() + args.minutes * 60
    with tempfile.TemporaryDirectory(prefix="w8-model-arm-", dir=scratch) as tmp:
        token = Path(tmp) / "token"
        app = create_app(model_path=str(DEFAULT_MODEL_PATH), auth_token_file=str(token), voices_root=str(reference.parent))
        with TestClient(app) as client:
            headers = {"Host": "127.0.0.1:8880", "Authorization": "Bearer " + token.read_text().strip()}
            for n, piece in enumerate(pieces):
                for take in range(args.takes):
                    if time.monotonic() > deadline:
                        print(f"time bound reached after {len(index)} takes", flush=True)
                        break
                    tap["writes"].clear()
                    tap["windows"].clear()
                    started = time.monotonic()
                    response = client.post("/synthesize", headers=headers, json={
                        "text": piece["text"], "reference_wav": str(reference), "reference_text": reference_text})
                    row = {"request": piece["request"], "piece": piece["index"], "sha": piece["sha"], "take": take,
                           "status": response.status_code, "seconds": round(time.monotonic() - started, 2),
                           "audio_writes": len(tap["writes"]), "windows": tap["windows"][-1:] or []}
                    if response.status_code == 200:
                        import base64
                        body = response.json()
                        stem = f"{piece['sha'][:16]}.t{take}"
                        mp3 = frozen / f"{stem}.mp3"
                        mp3.write_bytes(base64.b64decode(body["audio_b64"]))
                        row["mp3"] = mp3.name
                        if tap["writes"]:
                            pcm, rate = tap["writes"][-1]
                            wav = frozen / f"{stem}.tap.wav"
                            write_float_wav(wav, pcm, rate)
                            row.update(tap=wav.name, tap_rate=rate, tap_samples=int(pcm.size),
                                       tap_peak=round(float(abs(pcm).max()), 4), tap_over_full_scale=int((abs(pcm) > 1).sum()))
                    index.append(row)
                    print(f"piece {n + 1}/{len(pieces)} take {take + 1}/{args.takes}: {row['status']} "
                          f"{row['seconds']}s audio_writes={row['audio_writes']} sha={piece['sha'][:12]}", flush=True)
                else:
                    continue
                break
    (frozen / "frozen.json").write_text(json.dumps({"reference_seconds": wave_seconds(reference), "takes": args.takes,
                                                    "pieces": len(pieces), "rows": index}, indent=2))
    print(f"frozen {sum(1 for r in index if r.get('mp3'))} takes in {frozen}")


def wave_seconds(path):
    try:
        with wave.open(str(path)) as w:
            return round(w.getnframes() / w.getframerate(), 3)
    except Exception:
        return None


if __name__ == "__main__":
    main()
