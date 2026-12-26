"""One Ratchet call builds the plain app once. The compiler here is a stand-in, never a real row."""
import base_cache
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

harness = base_cache.harness
NDJSON, SOCKET, HISTORY, RECENTS, LOCK = harness.ROWS
PLAIN, PATCHED = (NDJSON, HISTORY, LOCK), (SOCKET, RECENTS)
CHECKOUT = Path(__file__).resolve().parents[1]

# Two real builds of one commit differ in bytes, so every stand-in build differs too.
SWIFT = '''#!/bin/sh
here="${0%/*}"
case "$*" in
--version) cat "$here/version"; exit ;;
*--show-bin-path) echo "$PWD/flow-bar/.build/debug"; exit ;;
esac
echo "$*" >> "$here/builds"
[ -e "$here/change-inputs" ] && echo '// changed' >> flow-bar/Sources/VoiceBar/SocketServer.swift
mkdir -p flow-bar/.build/debug
{ echo '#!/bin/sh'; echo "# $(uuidgen)"; cat flow-bar/Sources/*/*.swift | shasum | sed 's/^/# /'; } > flow-bar/.build/debug/VoiceBar
chmod 755 flow-bar/.build/debug/VoiceBar
'''
BUN = '''#!/bin/sh
[ -e "${0%/*}/dirty-checkout" ] && echo '// extra' > flow-bar/Sources/VoiceBar/Extra.swift
exit 0
'''


class PlainAppTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.repo, self.tools, self.home = (self.root / name for name in ("repo", "tools", "home"))
        for path in (self.repo, self.tools, self.home):
            path.mkdir()
        for name, text in (("swift", SWIFT), ("bun", BUN), ("xcrun", "#!/bin/sh\necho sdk\n"),
                           ("xcode-select", "#!/bin/sh\necho developer\n")):
            (self.tools / name).write_text(text)
            (self.tools / name).chmod(0o700)
        (self.tools / "version").write_text("Swift stand-in 1\n")
        (self.tools / "builds").write_text("")
        # The overlays edit the product's own files, so the stand-in checkout carries them.
        for name in ("flow-bar/Sources/VoiceBar/SocketBindingPolicy.swift", "flow-bar/Sources/VoiceBar/SocketServer.swift",
                     "flow-bar/Sources/VoiceBarUI/VoiceState.swift", "ratchet/fixture-whisper.py",
                     "ratchet/fixture-whisper-server.py"):
            (self.repo / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(CHECKOUT / name, self.repo / name)
        (self.repo / ".gitignore").write_text("flow-bar/.build/\n")
        self.git("init", "--quiet")
        self.commit = self.save()
        self.ran, lock = [], threading.Lock()

        def scenario(run, row):
            with lock:
                self.ran.append((row, run.root, harness.file_sha256(run.binary)))
            subprocess.run([str(run.binary)], check=True)
            faults = run.source / "faults"
            return int(faults.exists() and row in faults.read_text().split())
        for item in (patch.object(harness, "REPO", self.repo),
                     patch.dict(harness.ROWS, {row: ("HEAD", "HEAD") for row in harness.ROWS}),
                     patch.dict(os.environ, HOME=str(self.home), PATH=f"{self.tools}:{os.environ['PATH']}"),
                     patch.object(harness, "resident_defaults_fingerprint", return_value={"absent": True}),
                     patch.object(harness, "wire_row", scenario),
                     patch.object(harness, "isolation", lambda run: scenario(run, SOCKET)),
                     patch.object(harness, "lock_row", lambda run: scenario(run, LOCK))):
            item.start()
            self.addCleanup(item.stop)

    def git(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        return subprocess.check_output(["git", "-C", str(self.repo), "-c", "user.name=Fixture",
                                        "-c", "user.email=fixture@example.invalid", *args], env=env).decode().strip()

    def save(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "--allow-empty", "-m", "synthetic")
        return self.git("rev-parse", "HEAD")

    def builds(self):
        return len((self.tools / "builds").read_text().splitlines())

    def call(self, name, *args, ref=None):
        """One Ratchet call. Returns its exit code and its rows."""
        output = self.root / name
        with contextlib.redirect_stdout(io.StringIO()):
            code = harness.main(["--ref", ref or self.commit, "--output", str(output), *args])
        return code, {item["row"]: item for item in json.loads((output / "result.json").read_text())}

    def log(self, name, row):
        return (self.root / name / (row + ".build.log")).read_text()

    def shared(self):
        folder = self.root / "shared"
        folder.mkdir(mode=0o700)
        return folder

    def assert_five_rows_from_three_builds(self, rows, already_built=0):
        self.assertEqual(self.builds() - already_built, 3)
        self.assertEqual([row for row, _, _ in self.ran], list(harness.ROWS))
        self.assertEqual({item["status"] for item in rows.values()}, {"PASS"}, rows)
        self.assertEqual(len({rows[row]["app_binary_sha256"] for row in PLAIN}), 1)
        self.assertEqual(len({item["app_binary_sha256"] for item in rows.values()}), 3)
        self.assertEqual([rows[row]["overlay_sha256"] for row in PLAIN], [None] * 3)
        patches = {rows[row]["overlay_sha256"] for row in PATCHED}
        self.assertEqual(len(patches - {None, hashlib.sha256(b"").hexdigest()}), 2)
        # Every row started its own copy in its own folder, and the receipt names those bytes.
        self.assertEqual(len({root for _, root, _ in self.ran}), 5)
        self.assertEqual({row: digest for row, _, digest in self.ran},
                         {row: item["app_binary_sha256"] for row, item in rows.items()})
        self.assertEqual(list((self.home / ".vlv").iterdir()), [])

    def test_cold_head_builds_three_apps_for_five_rows(self):
        code, rows = self.call("head")
        self.assertEqual(code, 0)
        self.assert_five_rows_from_three_builds(rows)
        receipts = [json.loads((self.root / "head" / (row + ".build.plain-app.json")).read_text()) for row in PLAIN]
        self.assertEqual([item.pop("built_by_this_row") for item in receipts], [True, False, False])
        self.assertEqual(receipts[0], receipts[1])
        self.assertEqual(receipts[0], receipts[2])
        self.assertEqual(receipts[0]["commit"], self.commit)
        self.assertIn("took the plain app", self.log("head", LOCK))

    def test_cold_base_shares_inside_base_only(self):
        def execute(argv):
            with contextlib.redirect_stdout(io.StringIO()):
                return subprocess.CompletedProcess(argv, harness.main(argv[2:]))
        with contextlib.redirect_stdout(io.StringIO()):
            results, clean = base_cache.baseline(self.commit, self.root / "none", self.root / "base", execute)
        base = {item["row"]: item for item in results}
        self.assertTrue(clean)
        self.assert_five_rows_from_three_builds(base)
        # The head is even the same commit here, and still gets nothing that was built for BASE.
        self.ran.clear()
        _, head = self.call("head")
        self.assert_five_rows_from_three_builds(head, already_built=3)
        self.assertFalse({item["app_binary_sha256"] for item in base.values()} &
                         {item["app_binary_sha256"] for item in head.values()})
        # A stored BASE row carries results only. A missing plain row alone builds its own app.
        shutil.rmtree(self.root / "base/cache" / LOCK)
        with contextlib.redirect_stdout(io.StringIO()):
            base_cache.baseline(self.commit, self.root / "base/cache", self.root / "again", execute)
        self.assertEqual(self.builds(), 7)

    def test_base_harness_from_before_this_change_gets_no_new_argument(self):
        calls = []

        def execute(argv):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 1)
        kept = harness.PlainApp
        del harness.PlainApp
        self.addCleanup(setattr, harness, "PlainApp", kept)
        with contextlib.redirect_stdout(io.StringIO()):
            base_cache.baseline(self.commit, self.root / "none", self.root / "base", execute)
        self.assertEqual(len(calls), 5)
        self.assertFalse([argv for argv in calls if "--plain-app" in argv])

    def test_damaged_copy_is_built_again_and_replaced(self):
        def receipt(folder):
            return folder / "receipt.json"

        def binary(folder):
            return folder / ("VoiceBar-" + json.loads(receipt(folder).read_text())["sha256"])
        damages = dict(
            changed=(lambda f: binary(f).write_bytes(binary(f).read_bytes() + b"x"), "does not match its receipt"),
            half=(lambda f: os.truncate(binary(f), 9), "does not match its receipt"),
            missing=(lambda f: binary(f).unlink(), "not readable"),
            half_receipt=(lambda f: os.truncate(receipt(f), 30), "not readable"),
            no_receipt=(lambda f: receipt(f).unlink(), "no plain app kept yet"))
        for name, (damage, reason) in damages.items():
            with self.subTest(name):
                folder = self.shared()
                self.addCleanup(shutil.rmtree, folder, True)
                before = self.builds()
                _, first = self.call(name + "-1", "--row", NDJSON, "--plain-app", str(folder))
                damage(folder)
                code, second = self.call(name + "-2", "--row", HISTORY, "--plain-app", str(folder))
                self.assertEqual((code, self.builds() - before), (0, 2))
                self.assertIn("building the app: ", self.log(name + "-2", HISTORY))
                self.assertIn(reason, self.log(name + "-2", HISTORY))
                _, third = self.call(name + "-3", "--row", LOCK, "--plain-app", str(folder))
                self.assertEqual(self.builds() - before, 2)
                self.assertNotEqual(first[NDJSON]["app_binary_sha256"], second[HISTORY]["app_binary_sha256"])
                self.assertEqual(second[HISTORY]["app_binary_sha256"], third[LOCK]["app_binary_sha256"])
                shutil.rmtree(folder)

    def test_other_commit_toolchain_flags_or_environment_build_again(self):
        def commit():
            (self.repo / "outside-the-app").write_text("changed\n")
            return self.save()
        changes = dict(
            commit=(commit, contextlib.nullcontext()),
            toolchain=(lambda: (self.tools / "version").write_text("Swift stand-in 2\n") and None, contextlib.nullcontext()),
            flags=(lambda: None, patch.object(harness, "APP_BUILD", (*harness.APP_BUILD, "-Xswiftc", "-DOTHER"))),
            environment=(lambda: None, patch.dict(os.environ, SDKROOT="/other/sdk")))
        for name, (change, during) in changes.items():
            with self.subTest(name):
                folder = self.shared()
                self.addCleanup(shutil.rmtree, folder, True)
                before = self.builds()
                self.call(name + "-1", "--row", NDJSON, "--plain-app", str(folder))
                ref = change()
                with during:
                    code, _ = self.call(name + "-2", "--row", HISTORY, "--plain-app", str(folder), ref=ref)
                self.assertEqual((code, self.builds() - before), (0, 2))
                self.assertIn("the kept app has a different " + name, self.log(name + "-2", HISTORY))
                shutil.rmtree(folder)

    def test_app_with_changed_inputs_is_neither_taken_nor_kept(self):
        for name, builds in (("dirty-checkout", 5), ("change-inputs", 5)):
            with self.subTest(name):
                (self.tools / name).touch()
                before = self.builds()
                code, rows = self.call(name)
                self.assertEqual((code, self.builds() - before), (0, builds))
                self.assertEqual(len({item["app_binary_sha256"] for item in rows.values()}), 5)
                (self.tools / name).unlink()

    def test_a_full_disk_while_keeping_costs_a_build_and_no_row(self):
        with patch.object(harness.PlainApp, "keep", side_effect=OSError(28, "No space left on device")):
            code, _ = self.call("full")
        self.assertEqual((code, self.builds()), (0, 5))
        self.assertIn("could not keep the app", self.log("full", NDJSON))

    def test_each_plain_row_fails_for_its_own_fault(self):
        for row in PLAIN:
            with self.subTest(row):
                (self.repo / "faults").write_text(row)
                code, rows = self.call("fault-" + row, ref=self.save())
                self.assertEqual(code, 1)
                self.assertEqual([name for name, item in rows.items() if item["status"] == "FAIL"], [row])
                self.assertEqual(len({rows[name]["app_binary_sha256"] for name in PLAIN}), 1)

    def test_two_calls_at_once_share_nothing(self):
        with contextlib.redirect_stdout(io.StringIO()), ThreadPoolExecutor(2) as pool:
            codes = list(pool.map(lambda name: harness.main(["--ref", self.commit, "--output", str(self.root / name)]),
                                  ("left", "right")))
        left, right = ({item["app_binary_sha256"] for item in json.loads((self.root / name / "result.json").read_text())}
                       for name in ("left", "right"))
        self.assertEqual((codes, self.builds()), ([0, 0], 6))
        self.assertEqual((len(left), len(right), len(left & right)), (3, 3, 0))

    def test_reader_never_takes_a_half_written_app(self):
        plain, identity = harness.PlainApp(self.shared()), dict(commit=self.commit)
        apps = []
        for index in range(2):
            path = self.root / f"app-{index}"
            path.write_bytes(bytes([index]) * 2_000_000)
            apps.append((path, harness.file_sha256(path)))
        done, taken = threading.Event(), []

        def write():
            for index in range(60):
                plain.keep(identity, *apps[index % 2])
            done.set()
        with ThreadPoolExecutor(1) as pool:
            writer = pool.submit(write)
            while not done.is_set() and not writer.done():
                target = self.root / "taken"
                if plain.take(identity, target) is None:
                    taken.append(harness.file_sha256(target))
            writer.result()
        self.assertTrue(taken)
        self.assertLessEqual(set(taken), {digest for _, digest in apps})

    def test_folder_others_can_write_or_a_link_is_refused(self):
        folder = self.shared()
        link = self.root / "link"
        link.symlink_to(folder)
        with self.assertRaisesRegex(RuntimeError, "not private"):
            harness.PlainApp(link)
        folder.chmod(0o755)
        with self.assertRaisesRegex(RuntimeError, "not private"):
            harness.PlainApp(folder)


if __name__ == "__main__":
    unittest.main()
