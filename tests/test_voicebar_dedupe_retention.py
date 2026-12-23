"""Whole dedupe runs with temporary homes, synthetic apps and no live services."""
import hashlib
import os
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class Retention(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / ".test-tmp"
        scratch.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.backup = self.home / ".voicelayer/voicebar-dedupe-backup"
        self.app = self.home / "VoiceBar.app"
        (self.app / "Contents").mkdir(parents=True)
        (self.app / "Contents/Info.plist").write_text(
            '<plist version="1.0"><dict><key>CFBundleIdentifier</key>'
            '<string>com.voicelayer.voicebar</string></dict></plist>')
        (self.app / "binary").write_bytes(b"abc")
        self.script = self.home / "dedupe.sh"
        source = (ROOT / "scripts/voicelayer-dedupe-voicebar.sh").read_text()
        # Allow only this stubbed inventory to see bundles in the test root.
        source = source.replace("*/.test-tmp/*", "*/.excluded-fixtures/*")
        self.script.write_text(source.replace("/Applications/VoiceBar.app", str(self.app))
                               .replace("/Library/LaunchAgents /Library/LaunchDaemons", str(self.home / "empty")))
        shutil.copytree(ROOT / "scripts/lib", self.home / "lib")
        (self.home / "lib/update-gate.sh").write_text("vl_update_gate() { :; }\n")
        for name in ("find", "pgrep", "osascript", "defaults", "mdfind"):
            self.stub(name, "exit 0")
        self.stub("codesign", "echo 'Authority=Developer ID Application: Fixture'; echo TeamIdentifier=PPN23G925Y")
        self.stub("plutil", "exit 0")
        self.stub("PlistBuddy", """grep -q com.voicelayer.voicebar "$3" && echo com.voicelayer.voicebar || echo other""")
        self.stub("brew", """case "$*" in
          --repository|--cache) echo "$HOME" ;;
          *) echo "$*" >> "$HOME/unexpected"; exit 99 ;;
        esac""")
        self.now = datetime.now()

    def stub(self, name, body):
        path = self.home / name
        path.write_text("#!/bin/bash\n" + body + "\n")
        path.chmod(0o755)

    def invoke(self, mode="--apply", **extra):
        env = dict(HOME=str(self.home), TMPDIR=str(self.home), PATH=f"{self.home}:/usr/bin:/bin",
                   BREW_CASK_SYNC_BREW_BIN=str(self.home / "brew"),
                   PLIST_BUDDY=str(self.home / "PlistBuddy"), **extra)
        result = subprocess.run(["/bin/bash", self.script, mode, "--no-stop", "--no-relaunch"],
                                env=env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.home / "unexpected").exists())
        return result.stdout + result.stderr

    def save(self, days, name="_Downloads_VoiceBar.app"):
        stamp = (self.now - timedelta(days=days)).strftime("%Y%m%d-%H%M%S")
        return shutil.copytree(self.app, self.backup / stamp / "bundles" / name, symlinks=True)

    def publish(self, ditto=False):
        archive = self.home / "downloads" / ("a" * 64 + "--VoiceBar.zip")
        archive.parent.mkdir()
        if ditto:
            subprocess.run(["/usr/bin/ditto", "-c", "-k", "--keepParent", self.app, archive],
                           env={"HOME": str(self.home), "TMPDIR": str(self.home)}, check=True)
        else:
            with zipfile.ZipFile(archive, "w") as out:
                for path in [self.app, *self.app.rglob("*")]:
                    out.write(path, path.relative_to(self.home))
        cask = self.home / "Library/Taps/etanhey/homebrew-layers/Casks/voicebar.rb"
        cask.parent.mkdir(parents=True)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        cask.write_text(f'cask "voicebar" do\n  sha256 "{digest}"\nend\n')
        return archive

    def test_published(self):
        self.publish()
        match, changed, mode, extra = [self.save(i) for i in range(4)]
        (changed / "binary").write_bytes(b"abd")
        (mode / "binary").chmod(0o711)
        (extra / "more").touch()
        self.invoke()
        self.assertFalse(match.exists())
        for copy in (changed, mode, extra):
            self.assertTrue(copy.exists())

    def test_local_timestamp_margin(self):
        self.now -= timedelta(hours=1)
        young = self.save(7)
        expired = self.save(8)
        self.invoke()
        self.assertTrue(young.exists())
        self.assertFalse(expired.exists())

    def test_no_zip(self):
        self.publish().unlink()
        young = [self.save(i) for i in (1, 2, 6)]
        old = self.save(8)
        self.invoke()
        self.assertTrue(all(p.exists() for p in young))
        self.assertFalse(old.parent.parent.exists())

    def test_wrong_digest(self):
        copy = self.save(1)
        with self.publish().open("ab") as archive:
            archive.write(b"x")
        self.invoke()
        self.assertTrue(copy.exists())

    def test_dry_run(self):
        self.publish()
        young, old = self.save(1), self.save(8)
        out = self.invoke("--dry-run")
        for path in (young, old):
            self.assertTrue(path.exists())
            self.assertIn(str(path), out)
        self.assertIn("published", out)
        self.assertIn("7 days", out)

    def test_refusals(self):
        self.publish()
        copies = [self.save(i) for i in (8, 9, 10)]
        for i, copy in enumerate(copies):
            path = [copy, copy.parent, copy.parent.parent][i]
            external = path.rename(self.home / str(i))
            path.symlink_to(external)
        future = self.save(-1)
        invalid = self.save(12).parent.parent.rename(self.backup / "20250230-123456")
        unknown = self.save(13, "other.app")
        wrong = self.save(14)
        (wrong / "Contents/Info.plist").write_text("other")
        self.invoke()
        for copy in [*copies, future, invalid / "bundles/_Downloads_VoiceBar.app", unknown, wrong]:
            self.assertTrue((copy / "binary").exists())
        old = self.save(15)
        self.backup.symlink_to(self.backup.rename(self.home / "outside"))
        self.invoke()
        self.assertTrue(old.exists())

    def test_displaced_and_agents(self):
        old = self.save(8)
        folder = old.parent.parent
        agents = folder / "LaunchAgents"
        agents.mkdir()
        (agents / "saved.plist").touch()
        displaced = shutil.copytree(old, folder / "Applications" / ("VoiceBar.app.was-" + folder.name))
        self.invoke()
        self.assertFalse(displaced.exists())
        self.assertTrue((agents / "saved.plist").exists())

    @unittest.skipUnless(Path("/usr/bin/ditto").exists(), "macOS release packaging")
    def test_release_zip(self):
        (self.app / "Contents/tool").symlink_to("../binary")
        self.publish(ditto=True)
        old = self.save(8)
        changed = self.save(2)
        (changed / "Contents/tool").unlink()
        (changed / "Contents/tool").symlink_to(".././binary")
        copy = self.save(1)
        self.invoke()
        self.assertFalse(copy.exists())
        self.assertFalse(old.exists())
        self.assertTrue((changed / "Contents/tool").is_symlink())

    def test_redirected_home_state(self):
        target = self.home / "state"
        target.mkdir()
        (self.home / ".voicelayer").symlink_to(target)
        old = self.save(8)
        stray = shutil.copytree(self.app, self.home / "Downloads/VoiceBar.app")
        self.stub("mdfind", 'echo "$HOME/Downloads/VoiceBar.app"')
        self.invoke()
        self.assertFalse(stray.exists())
        self.assertTrue(old.exists())

    def test_interrupted_cleanup(self):
        old = self.save(8)
        helper = self.home / "lib/voicebar-backup-retention.py"
        source = helper.read_text()
        helper.write_text(source.replace("import shutil", """import shutil
def interrupt(path):
    (Path(path) / "Contents/Info.plist").unlink()
    os.kill(os.getpid(), signal.SIGKILL)
shutil.rmtree = interrupt
interrupt.avoids_symlink_attacks = True"""))
        self.assertIn("warning", self.invoke().lower())
        leftover = next(old.parent.iterdir())
        self.assertNotEqual(leftover, old)
        self.assertFalse((leftover / "Contents/Info.plist").exists())
        helper.write_text(source)
        self.invoke()
        self.assertFalse(old.parent.parent.exists())

    def test_nested_links_and_empty_folder(self):
        old = self.save(10)
        (old / "link").symlink_to(self.app)
        empty = self.backup / "20200101-000000"
        empty.mkdir()
        for group in ("Applications", "bundles"):
            (empty / group).mkdir()
        dry = self.invoke("--dry-run")
        self.assertIn(str(empty / "Applications"), dry)
        self.assertTrue(empty.is_dir())
        self.invoke()
        self.assertFalse(empty.exists())
        self.assertFalse(old.exists())
        self.assertTrue((self.app / "binary").exists())

    def test_same_run_recovery(self):
        self.publish()
        stray = shutil.copytree(self.app, self.home / "Downloads/VoiceBar.app")
        self.stub("mdfind", 'echo "$HOME/Downloads/VoiceBar.app"')
        self.assertIn(f"Would remove {stray} after backup", self.invoke("--dry-run"))
        self.assertTrue(stray.exists())
        self.assertFalse(self.backup.exists())
        self.stub("python3", '[[ "$VOICELAYER_GATE_RESTORE_APP" == "$HOME/VoiceBar.app" ]] || exit 73\n'
                             'exec /usr/bin/python3 "$@"')
        out = self.invoke(VOICELAYER_GATE_RESTORE_APP=str(stray))
        self.assertIn("published release match", out)
        self.assertFalse(stray.exists())
        self.assertTrue((self.app / "binary").exists())
        self.assertEqual(list(self.backup.iterdir()), [])

    def test_same_run_unverified(self):
        stray = shutil.copytree(self.app, self.home / "Downloads/VoiceBar.app")
        self.stub("mdfind", 'echo "$HOME/Downloads/VoiceBar.app"')
        self.invoke()
        self.assertFalse(stray.exists())
        self.assertEqual(len(list(self.backup.glob("*/bundles/*_VoiceBar.app"))), 1)

    @unittest.skipUnless(os.uname().sysname == "Darwin", "Apple developer tools")
    def test_apple_stub_without_tools(self):
        old = self.save(8)
        self.stub("python3", 'touch "$HOME/unexpected"')
        self.stub("xcode-select", "exit 1")
        self.script.write_text(self.script.read_text().replace("/usr/bin/python3", '"$HOME/python3"'))
        self.assertIn("Skipping backup cleanup", self.invoke())
        self.assertTrue(old.exists())

    def test_metadata_and_pending_links(self):
        for days, name in [(8, "Contents"), (9, "Contents/Info.plist")]:
            copy = self.save(days)
            path = copy / name
            path.symlink_to(path.rename(self.home / str(days)))
        link = copy.parent / ".voicebar-removal-in-progress"
        link.symlink_to(self.app)
        self.invoke()
        self.assertTrue(link.is_symlink())
        self.assertTrue((self.app / "binary").exists())
        self.assertEqual(len(list(self.backup.glob("*/bundles/*_VoiceBar.app"))), 2)

    def test_failure(self):
        old = self.save(8)
        self.stub("python3", "exit 42")
        self.assertIn("warning", self.invoke().lower())
        self.assertTrue(old.exists())


if __name__ == "__main__":
    unittest.main()
