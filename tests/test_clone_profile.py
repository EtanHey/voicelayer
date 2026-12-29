"""Exercise the clone entry point and the request built from its saved profile."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import wave


ROOT = Path(__file__).resolve().parents[1]
CLONE = ROOT / "src/cli/clone.py"
BRIDGE = ROOT / "src/tts/qwen3.ts"

# Keep the real subprocess and exception handling. Only shorten Whisper's
# deadline so even the failing version never has to wait a minute.
SHORT_DEADLINE = """
import runpy, subprocess, sys
run = subprocess.run
def bounded(command, **kwargs):
    if command[0] == "whisper-cli":
        kwargs["timeout"] = 0.5
    try:
        return run(command, **kwargs)
    except subprocess.TimeoutExpired:
        print("fixture: Whisper timed out", file=sys.stderr)
        raise
subprocess.run = bounded
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""

# Limit regular files in the CLI child only. The fake Whisper marker fits,
# but writing the replacement profile must fail after at most 64 bytes.
LIMIT_PROFILE_WRITE = """
import errno, resource, runpy, signal, sys
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
resource.setrlimit(resource.RLIMIT_FSIZE, (64, 64))
sys.argv = sys.argv[1:]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
except OSError as error:
    if error.errno == errno.EFBIG:
        sys.exit("fixture: profile exceeded file size limit")
    raise
"""

CAPTURE_REQUEST = """
const requests = [];
globalThis.fetch = async (url, options) => {
  if (new URL(url).pathname !== "/synthesize" || options.method !== "POST")
    throw new Error("unexpected request");
  requests.push(JSON.parse(options.body));
  return Response.json({audio_b64: "AA==", duration_ms: 1});
};
const {loadProfile, synthesizeCloned} = await import(process.env.FIXTURE_BRIDGE);
const profile = loadProfile("marble");
const result = await synthesizeCloned("Synthetic prompt.", "marble");
if (!result || requests.length !== 1) throw new Error("missing synthesis request");
console.log(JSON.stringify({
  primary: profile.reference_text,
  clip: profile.reference_clips[0].text,
  sent: requests[0].reference_text,
  wav: requests[0].reference_wav,
}));
"""


class CloneProfileTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="clone-profile-")
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve()
        voice = self.home / ".voicelayer/voices/marble"
        self.profile = voice / "profile.yaml"
        self.clip = voice / "samples/fixture.wav"
        self.clip.parent.mkdir(parents=True)
        with wave.open(str(self.clip), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            wav.writeframes(b"\x00\x10\x00\xf0" * 48000)

        self.model = self.home / ".cache/whisper/ggml-base.bin"
        self.model.parent.mkdir(parents=True)
        self.model.touch()
        binary = self.home / "bin/whisper-cli"
        binary.parent.mkdir()
        binary.write_text(
            '#!/bin/sh\n'
            'echo invoked > "$HOME/invoked"\n'
            'if [ "$STALL" = yes ]; then exec /bin/sleep 2; fi\n'
            'printf "%s\\n" "$WORDS"\n'
        )
        binary.chmod(0o700)
        self.env = {"HOME": str(self.home), "PATH": str(binary.parent), "LC_ALL": "C"}

    def clone(self, words="Amber lantern.", *, stall=False, limit_write=False):
        command = [sys.executable, "-I", "-B", "-X", "utf8"]
        if stall:
            command.extend(["-c", SHORT_DEADLINE])
        if limit_write:
            command.extend(["-c", LIMIT_PROFILE_WRITE])
        return subprocess.run(
            [*command, str(CLONE), "--name", "marble"],
            cwd=self.home,
            env={**self.env, "WORDS": words, "STALL": "yes" if stall else "no"},
            capture_output=True, encoding="utf-8", timeout=5,
        )

    def round_trip(self, words):
        result = self.clone(words)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.profile.is_file())
        bun = shutil.which("bun")
        self.assertIsNotNone(bun, "Bun is required to load the generated profile")
        # Inert fixture for the bridge's 0600 file check. No daemon is contacted.
        dummy = self.home / "fixture-header"
        dummy.write_text("fixture-only")
        dummy.chmod(0o600)
        capture = subprocess.run(
            [bun, "-e", CAPTURE_REQUEST], cwd=self.home,
            env={**self.env, "FIXTURE_BRIDGE": str(BRIDGE),
                 "VOICELAYER_TTS_AUTH_TOKEN_FILE": str(dummy)},
            capture_output=True, encoding="utf-8", timeout=5,
        )
        self.assertEqual(capture.returncode, 0, capture.stderr)
        actual = json.loads(capture.stdout)
        self.assertEqual(actual["wav"], str(self.clip))
        for field in ("primary", "clip", "sent"):
            with self.subTest(field=field):
                self.assertEqual(actual[field].split(), words.split())

    def test_backslash_before_quote_round_trips(self):
        words = r'Say \"hello\" from C:\temp.'
        self.round_trip(words)
        self.assertEqual(self.profile.read_text().count(json.dumps(words)), 2)

    def test_only_non_speech_tags_preserve_profile_and_samples(self):
        for tag in ("[BLANK_AUDIO]", "(music)", "[silence]\n(MUSIC)"):
            with self.subTest(tag=tag):
                saved = self.existing_profile()
                sample = self.clip.read_bytes()
                self.assert_rejected(self.clone(tag), saved)
                self.assertEqual(self.clip.read_bytes(), sample)
        self.round_trip("[music] Amber lantern.")

    def test_single_segment_control(self):
        self.round_trip("Amber lantern. Violet bridge.")

    def test_all_segments_reach_synthesis(self):
        self.round_trip("Amber lantern.\nViolet bridge.")

    def existing_profile(self):
        result = self.clone()
        self.assertEqual(result.returncode, 0, result.stderr)
        saved = self.profile.read_bytes()
        self.assertIn(b"Amber lantern.", saved)
        (self.home / "invoked").unlink()
        return saved

    def assert_rejected(self, result, saved):
        # Report both failures even if the CLI incorrectly returns success.
        with self.subTest(check="exit"):
            self.assertGreater(result.returncode, 0)
        with self.subTest(check="preservation"):
            self.assertEqual(self.profile.read_bytes(), saved)
        with self.subTest(check="progress"):
            self.assertNotIn("done (", result.stdout)

    def test_interrupted_profile_write_preserves_previous_bytes(self):
        saved = self.existing_profile()
        before = set(self.profile.parent.iterdir())
        result = self.clone("Violet bridge.", limit_write=True)
        self.assertGreater(result.returncode, 0)
        self.assertIn("fixture: profile exceeded file size limit", result.stderr)
        self.assertEqual(self.profile.read_bytes(), saved)
        self.assertEqual(set(self.profile.parent.iterdir()), before)

        retry = self.clone("Violet bridge.")
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertIn(b"Violet bridge.", self.profile.read_bytes())

    def test_whisper_timeout_preserves_profile(self):
        saved = self.existing_profile()
        result = self.clone(stall=True)
        self.assertTrue((self.home / "invoked").exists())
        self.assertIn("fixture: Whisper timed out", result.stderr)
        self.assert_rejected(result, saved)

    def test_missing_model_preserves_profile(self):
        saved = self.existing_profile()
        self.model.unlink()
        result = self.clone()
        self.assertFalse((self.home / "invoked").exists())
        self.assert_rejected(result, saved)


if __name__ == "__main__":
    unittest.main()
