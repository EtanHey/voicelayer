"""Opt-in live check: the reported pieces through the real daemon with the real clone model.

Needs a Mac with the Qwen3 Base model and a long clone reference (the live T3 voice uses a
90 s clip). Files only: audio stays in the HTTP response and is never played.

    VOICELAYER_TEST_CLONE_LIVE=1 \\
    VOICELAYER_TEST_CLONE_REFERENCE=<voices dir>/theo-c5/reference-clips/<clip>.wav \\
    ~/.voicelayer/venv/bin/python tests/test_tts_clone_runaway_live.py

The transcript is the .txt next to the clip. VOICELAYER_TEST_CLONE_TAKES sets requests per
piece (default 12). The clone sometimes never emits EOS on these pieces; on 2.4.16 two such
takes in a row failed the request with a generation limit.
"""

import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

PIECES = (
    "by the porch. At first divers typically gather the remaining notes",
    "and review the next steps before lunch for examiners. Later on examiners typically bring the draft along",
    "by the workshop.",
    # Runs away in most reference-prompted takes; finishes with speaker conditioning.
    "on their list and explain any changes to the group with planners.",
)
LIVE = os.environ.get("VOICELAYER_TEST_CLONE_LIVE") == "1"
REFERENCE = os.environ.get("VOICELAYER_TEST_CLONE_REFERENCE", "")


def run_live(reference: Path, takes: int) -> list[tuple[str, int]]:
    from fastapi.testclient import TestClient

    from tts_daemon import DEFAULT_MODEL_PATH, create_app

    failures = []
    with tempfile.TemporaryDirectory(prefix="voicelayer-live-runaway-") as scratch:
        app = create_app(model_path=str(DEFAULT_MODEL_PATH), auth_token_file=str(Path(scratch) / "token"),
                         voices_root=str(reference.parent))
        with TestClient(app) as client:
            headers = {"Host": "127.0.0.1:8880",
                       "Authorization": "Bearer " + (Path(scratch) / "token").read_text().strip()}
            transcript = reference.with_suffix(".txt").read_text().strip()
            for text in PIECES:
                for take in range(takes):
                    response = client.post("/synthesize", headers=headers, json={
                        "text": text, "reference_wav": str(reference), "reference_text": transcript})
                    if response.status_code != 200:
                        failures.append((text, response.status_code))
                    print(f"{response.status_code} take {take + 1}/{takes}: {text}", flush=True)
    return failures


def configured_takes() -> int:
    """Requests per piece; zero would pass without sending a single request."""
    takes = int(os.environ.get("VOICELAYER_TEST_CLONE_TAKES", "12"))
    if takes < 1:
        raise ValueError("VOICELAYER_TEST_CLONE_TAKES must be at least 1")
    return takes


def test_reported_pieces_never_fail_with_a_generation_limit():
    import pytest

    if not (LIVE and REFERENCE):
        pytest.skip("live clone check: set VOICELAYER_TEST_CLONE_LIVE=1 and VOICELAYER_TEST_CLONE_REFERENCE")
    assert run_live(Path(REFERENCE), configured_takes()) == []


if __name__ == "__main__":
    if not (LIVE and REFERENCE):
        sys.exit("set VOICELAYER_TEST_CLONE_LIVE=1 and VOICELAYER_TEST_CLONE_REFERENCE")
    failed = run_live(Path(REFERENCE), configured_takes())
    print(f"generation-limit or other failures: {len(failed)}")
    sys.exit(1 if failed else 0)
