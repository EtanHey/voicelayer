"""One Ratchet call builds the plain app once. The compiler here is a stand-in, never a real row."""
import base_cache
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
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
here="${0%/*}"
[ -e "$here/extra-app-source" ] && echo '// extra' > flow-bar/Sources/VoiceBar/Extra.swift
[ -e "$here/extra-daemon-source" ] && echo '// extra' > extra.ts
[ -e "$here/ignored-app-source" ] && mkdir -p flow-bar/ignored && echo '// extra' > flow-bar/ignored/Extra.swift
exit 0
'''


class PlainAppTests(unittest.TestCase):
    def setUp(self):
        # Independent of the caller's home. On macOS the nested resident.sock
        # path is 90 bytes, exercising the upper end of the allowed range (<100).
        directory = tempfile.TemporaryDirectory(prefix="voicelayer-ratchet-plain-app-tests-", dir="/tmp")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.repo, self.tools, self.home = (self.root / name for name in ("repo", "tools", "h"))
        home = patch.dict(os.environ, HOME=str(self.home))
        home.start()
        self.addCleanup(home.stop)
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
        (self.repo / ".gitignore").write_text("flow-bar/.build/\nflow-bar/ignored/\n")
        self.git("init", "--quiet")
        self.commit = self.save()
        self.ran, lock = [], threading.Lock()

        def scenario(run, row):
            with lock:
                self.ran.append((row, run.root, hashlib.sha256(run.binary.read_bytes()).hexdigest()))
            # Like the real rows: the Ask lock row starts a daemon only, the others start the app.
            (run.daemon(run.root / "v.sock").proc if row == LOCK else run.app()).wait(20)
            faults = run.source / "faults"
            return int(faults.exists() and row in faults.read_text().split())
        for item in (patch.object(harness, "REPO", self.repo),
                     patch.dict(harness.ROWS, {row: ("HEAD", "HEAD") for row in harness.ROWS}),
                     patch.dict(os.environ, PATH=f"{self.tools}:{os.environ['PATH']}"),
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
        return Path(tempfile.mkdtemp(prefix="shared-", dir=self.root))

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
                before = self.builds()
                self.call(name + "-1", "--row", NDJSON, "--plain-app", str(folder))
                ref = change()
                with during:
                    code, _ = self.call(name + "-2", "--row", HISTORY, "--plain-app", str(folder), ref=ref)
                self.assertEqual((code, self.builds() - before), (0, 2))
                self.assertIn("the kept app has a different " + name, self.log(name + "-2", HISTORY))

    def test_plain_row_fails_when_its_checkout_is_not_its_commit(self):
        for name, found in (("extra-app-source", "Extra.swift"), ("extra-daemon-source", "extra.ts"),
                            ("ignored-app-source", "flow-bar/ignored/"), ("change-inputs", "SocketServer.swift")):
            with self.subTest(name):
                (self.tools / name).touch()
                self.addCleanup((self.tools / name).unlink, True)
                code, rows = self.call(name)
                alone, single = self.call(name + "-alone", "--row", LOCK)
                (self.tools / name).unlink()
                # A row with an intended patch keeps it.
                self.assertEqual({row: item["status"] for row, item in rows.items()},
                                 {row: "FAIL" if row in PLAIN else "PASS" for row in rows})
                self.assertEqual((code, alone, single[LOCK]["status"]), (1, 1, "FAIL"))
                for row in PLAIN:
                    self.assertIn("not as committed", rows[row]["error"])
                    self.assertIn(found, rows[row]["error"])

    def test_plain_row_fails_on_a_clean_checkout_of_another_commit(self):
        (self.repo / "outside-the-app").write_text("changed\n")
        other, setup = self.save(), harness.Run.setup

        def elsewhere(run, output):
            setup(run, output)
            subprocess.run(["git", "-C", str(run.source), "checkout", "--quiet", "--detach", other], check=True)
        with patch.object(harness.Run, "setup", elsewhere):
            for name, args in (("shared", ("--plain-app", str(self.shared()))), ("alone", ())):
                with self.subTest(name):
                    code, rows = self.call(name, "--row", HISTORY, *args)
                    self.assertEqual((code, rows[HISTORY]["status"]), (1, "FAIL"))
                    self.assertIn("not at the measured commit", rows[HISTORY]["error"])

    def test_app_swapped_after_its_check_fails_the_row(self):
        take = harness.PlainApp.take

        def swapped(plain, identity, target):
            answer = take(plain, identity, target)
            if target.exists():
                target.write_text("#!/bin/sh\nexit 0\n")
            return answer
        with patch.object(harness.PlainApp, "take", swapped):
            code, rows = self.call("swapped")
        self.assertEqual({row for row, item in rows.items() if item["status"] == "FAIL"}, {HISTORY, LOCK})
        self.assertEqual(code, 1)
        for row in (HISTORY, LOCK):
            self.assertIn("not the app that was built for it", rows[row]["error"])
            # The result still names the app that was expected, not the one that was found.
            self.assertEqual(rows[row]["app_binary_sha256"], rows[NDJSON]["app_binary_sha256"])

    def test_damage_while_copying_is_built_again(self):
        copyfile = shutil.copyfile

        def damaged(source, target, **options):
            copyfile(source, target, **options)
            # Only the kept app's copy: shutil.copy2 brings a fresh build through here too.
            if Path(source).name.startswith("VoiceBar-"):
                os.truncate(target, 9)
        with patch.object(harness.shutil, "copyfile", damaged):
            code, _ = self.call("copy")
        self.assertEqual((code, self.builds()), (0, 5))
        self.assertIn("does not match its receipt", self.log("copy", LOCK))

    def test_another_swift_with_the_same_version_builds_again(self):
        folder, first = self.shared(), self.root / "first"
        self.call("one", "--row", NDJSON, "--plain-app", str(folder))
        first.mkdir()
        (first / "swift").write_text(f'#!/bin/sh\necho "$*" >> "{first}/used"\nexec "{self.tools}/swift" "$@"\n')
        (first / "swift").chmod(0o700)
        with patch.dict(os.environ, PATH=f"{first}:{os.environ['PATH']}"):
            code, _ = self.call("two", "--row", HISTORY, "--plain-app", str(folder))
        self.assertEqual((code, self.builds()), (0, 2))
        self.assertIn("the kept app has a different compiler", self.log("two", HISTORY))
        self.assertIn("--version", (first / "used").read_text())
        self.assertIn("--product VoiceBar", (first / "used").read_text())

    def test_swift_replaced_during_the_build_fails_the_row(self):
        with (self.tools / "swift").open("a") as script:
            script.write('cp "$0" "$0.new"; echo "# other" >> "$0.new"; mv "$0.new" "$0"\n')
        code, rows = self.call("tools", "--row", HISTORY)
        self.assertEqual((code, rows[HISTORY]["status"]), (1, "FAIL"))
        self.assertIn("the tools changed", rows[HISTORY]["error"])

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
        # A slow git that notes when two of them change or read the checkouts together.
        (self.tools / "git").write_text(f"""#!/bin/sh
[ "$3" = worktree ] || exec {shutil.which("git")} "$@"
mkdir "{self.tools}/busy" 2>/dev/null || echo "$4" >> "{self.tools}/together"
{shutil.which("git")} "$@"; code=$?
sleep 0.1; rmdir "{self.tools}/busy" 2>/dev/null; exit $code
""")
        (self.tools / "git").chmod(0o700)
        with contextlib.redirect_stdout(io.StringIO()), ThreadPoolExecutor(2) as pool:
            codes = list(pool.map(lambda name: harness.main(["--ref", self.commit, "--output", str(self.root / name)]),
                                  ("left", "right")))
        left, right = ({item["app_binary_sha256"] for item in json.loads((self.root / name / "result.json").read_text())}
                       for name in ("left", "right"))
        self.assertFalse((self.tools / "together").exists(), "two git worktree calls ran together")
        self.assertEqual((codes, self.builds()), ([0, 0], 6))
        self.assertEqual((len(left), len(right), len(left & right)), (3, 3, 0))

    def test_failed_or_killed_checkout_call_leaves_the_turn_free(self):
        with self.assertRaises(subprocess.CalledProcessError):
            harness.checkouts("add", "--detach", str(self.root / "missing"), "no-such-commit")
        holder = ("import sys, time; sys.path.insert(0, sys.argv[1]); import run; from pathlib import Path\n"
                  "run.REPO = Path(sys.argv[2])\n"
                  "def held(args, **kwargs):\n"
                  "    if 'worktree' not in args: return real(args, **kwargs)\n"
                  "    print('held', flush=True); time.sleep(60)\n"
                  "real, run.command = run.command, held\n"
                  "run.checkouts('list')\n")
        child = subprocess.Popen([sys.executable, "-B", "-c", holder, str(CHECKOUT / "ratchet"), str(self.repo)],
                                 stdout=subprocess.PIPE)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        self.assertEqual(child.stdout.readline(), b"held\n")
        with ThreadPoolExecutor(1) as pool:
            waiting = pool.submit(harness.checkouts, "list", "--porcelain")
            try:
                with self.assertRaises(TimeoutError):
                    waiting.result(.5)
            finally:
                child.kill()
            self.assertIn(str(self.repo), waiting.result(20))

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
                if plain.take(identity, target)[0]:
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
