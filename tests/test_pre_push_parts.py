"""Disposable six-file Bun suite, no hook install or live services."""
import json
import os
import signal
import time
import shutil
import xml.etree.ElementTree as ET
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import test_pre_push_bun as fixtures

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "scripts/pre_push_parts.py"
sys.path.insert(0, str(ROOT / "scripts"))
import pre_push_parts as parts
ROOTS = ["./src", "./tests", "./site", "./formal"]


class Parts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        for d in ROOTS:
            (self.root / d).mkdir()
        (self.root / "package.json").write_text(json.dumps({"scripts": {"test": "bun test " + " ".join(ROOTS)}}))
        self.files = ["src/z.test.ts", "src/a.test.ts", "tests/b.spec.js", "site/d_test.ts",
                      "formal/e_spec.ts", "src/sub/f.test.ts"]
        for name in self.files:
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.write_text(f"""import {{test,expect,describe}} from 'bun:test';
console.log('MARK', process.pid, '{name}');
describe('nested', () => {{ test.skip('skip', () => {{}}); test('ok', () => {{}}); }});
test.todo('future');
test('case', () => expect(true).toBe(true));""")

    def test_order(self):
        whole = subprocess.check_output(["bun", "test", *ROOTS, "--reporter=junit", "--reporter-outfile=whole.xml"],
                                        cwd=self.root, stderr=subprocess.STDOUT, text=True)
        expected = self.marks(whole)
        subprocess.run([sys.executable, "-B", RUNNER, "whole", "whole.xml", "0"], cwd=self.root, check=True)
        self.assertCountEqual([n for _, n in expected], self.files)
        output = self.execute(0)
        observed = self.marks(output)
        self.assertCountEqual([n for _, n in observed], self.files)
        pids = {pid for pid, _ in observed}
        self.assertEqual(len(pids), 2)
        for pid in pids:
            names = [n for p, n in observed if p == pid]
            self.assertEqual(names, [n for _, n in expected if n in names])
        self.assertEqual(set(parts.seconds(ET.parse(self.root / "bun.xml"))), set(self.files))
        self.assertEqual(output.count("Bun part "), 2)

    def marks(self, output):
        return [line.split()[1:] for line in output.splitlines() if line.startswith("MARK ")]

    def execute(self, code):
        result = subprocess.run([sys.executable, "-B", RUNNER, "."], cwd=self.root,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=10)
        self.assertEqual(result.returncode, code, result.stdout)
        return result.stdout

    def test_inputs(self):
        groups = parts.partition(self.files)
        for bad in [groups[0][1:], groups[0] + [groups[1][0]], groups[0][::-1]]:
            with self.assertRaises(parts.Refuse):
                parts.check(self.files, [bad, groups[1]])
        gate = ["src/__tests__/update-gate-" + n + ".test.ts"
                for n in ("installer", "installer-final", "fixture-order")]
        self.assertTrue(set(gate) <= set(parts.partition(self.files + gate)[0]))

    def test_directory_order(self):
        names = ["hook-" + n + ".test.ts" for n in ("z", "b", "d", "r", "a")]
        for old, new in zip(self.files, names):
            (self.root / old).rename(self.root / "src" / new)
        whole = subprocess.check_output(["bun", "test", *ROOTS], cwd=self.root, stderr=subprocess.STDOUT, text=True)
        self.assertEqual([n for _, n in self.marks(whole)], [n for _, n in self.marks(self.execute(0))])

    def test_missing_result(self):
        (self.root / self.files[1]).write_text("export default 1;")
        self.assertIn("report differs", self.execute(2))

    def test_crash(self):
        (self.root / self.files[1]).write_text("process.kill(process.pid, 'SIGKILL');")
        output = self.execute(2)
        self.assertIn("exit -9", output)
        self.assertIn("exit 0", output)
        self.assertFalse((self.root / "bun.xml").exists())

    def red(self, count):
        for name in self.files:
            path = self.root / name
            if count == 2 or name == self.files[0]:
                path.write_text(path.read_text().replace("expect(true)", "expect(false)"))
        output = self.execute(10)
        self.assertEqual(output.count("exit 1"), count)
        self.assertEqual(len(self.marks(output)), 6)
        self.assertEqual(len(parts.results(self.root / "bun.xml")[1]), 6 if count == 2 else 1)

    def test_one_red(self):
        self.red(1)

    def test_two_red(self):
        self.red(2)

    def test_signals(self):
        for sig in parts.SIGNALS:
            with self.subTest(sig=sig), tempfile.TemporaryDirectory() as tmp:
                for name in self.files:
                    (self.root / name).write_text("""
import {writeFileSync} from 'node:fs';
const child = Bun.spawn(['sleep', '12'], {env:process.env});
writeFileSync(process.env.OUT+'/'+process.pid+'.pid', String(child.pid));
await child.exited;""")
                stage = (ROOT / "scripts/run_tests.sh").read_text().split("== Bun tests ==")[1].split("\n",1)[1].split('record_status "bun test"')[0]
                scripts = self.root / "scripts"
                scripts.mkdir(exist_ok=True)
                for path in (RUNNER, ROOT / "scripts/pre_push_bun.py", ROOT / "scripts/pre_push_release_only.py",
                             ROOT / "scripts/release_only_diff.py"):
                    shutil.copy(path, scripts)
                with subprocess.Popen(["bash", "-c", 'ROOT_DIR=$PWD; FIXTURE_DIR=$PWD; RUN_DIR=$OUT\n' + stage + '\nexit "$bun_status"'],
                                      cwd=self.root, stderr=subprocess.PIPE, env=dict(os.environ, OUT=tmp, VOICELAYER_PUSH_RANGE="a b",
                                      VOICELAYER_BUN_PARTS="2", VOICELAYER_TEST_REQUIRE_SPEECH="0")) as shell:
                    deadline = time.monotonic() + 4
                    while len(list(Path(tmp).glob("*.pid"))) < 2 and time.monotonic() < deadline and shell.poll() is None:
                        time.sleep(.02)
                    markers = list(Path(tmp).glob("*.pid"))
                    shell.send_signal(sig)
                    self.assertEqual(len(markers), 2)
                    self.assertEqual(shell.wait(timeout=6), 128 + sig)
                    self.assertNotIn(b"refused", shell.stderr.read())
                    for marker in markers:
                        for pid in [int(marker.stem), int(marker.read_text())]:
                            with self.assertRaises(ProcessLookupError):
                                os.kill(pid, 0)

    def fixture(self, count):
        hook = fixtures.Hook()
        self.addCleanup(hook.doCleanups)
        hook.setup_repo(count=6, body=fixtures.TEST.replace("expect(first)", "expect(first && Number(import.meta.file[0]) < " + str(count) + ")"))
        hook.env["VOICELAYER_BUN_PARTS"] = "2"
        return hook

    def test_retry(self):
        hook = self.fixture(2)
        self.assertEqual(hook.push(), 0, hook.output)
        self.assertEqual(hook.output.count("Bun part "), 2)
        self.assertEqual([hook.runs(i) for i in range(6)], [2, 2, 1, 1, 1, 1])
        settings = [json.loads(line)[0] for line in (hook.root / ".git/settings").read_text().splitlines()]
        self.assertEqual(len(set(settings)), 1)

    def test_limit(self):
        hook = self.fixture(6)
        self.assertNotEqual(hook.push(), 0)
        self.assertIn("1 to 5", hook.output)
        self.assertEqual([hook.runs(i) for i in range(6)], [1]*6)

    def test_tag(self):
        hook = self.fixture(0)
        self.assertEqual(hook.push(tag=True), 0, hook.output)
        self.assertEqual(len((hook.root / ".git/settings").read_text().splitlines()), 1)
        self.assertNotIn("Bun part ", hook.output)

    def test_without_waitid(self):
        hook = self.fixture(0)
        (hook.root / ".git/sitecustomize.py").write_text(
            "import os\nif hasattr(os, 'waitid'): del os.waitid\n")
        hook.env["PYTHONPATH"] = str(hook.root / ".git")
        self.assertEqual(hook.push(), 0, hook.output)
        self.assertIn("os.waitid", hook.output)
        self.assertNotIn("Bun part ", hook.output)
        self.assertEqual(len((hook.root / ".git/settings").read_text().splitlines()), 1)
        self.assertEqual([hook.runs(i) for i in range(6)], [1]*6)

    def test_whole(self):
        for flag, value in [("VOICELAYER_BUN_PARTS", "1"), ("VOICELAYER_TEST_REQUIRE_SPEECH", "1")]:
            hook = self.fixture(0)
            hook.env[flag] = value
            self.assertEqual(hook.push(), 0, hook.output)
            self.assertNotIn("Bun part ", hook.output)

    def test_timeout(self):
        (self.root / self.files[1]).write_text("import {test} from 'bun:test'; test('slow', () => new Promise(() => {}), 10);")
        self.assertIn("test timeout", self.execute(2))

    def test_missing_report(self):
        (self.root / self.files[1]).write_text("process.exit(1)")
        self.execute(2)
        self.assertFalse((self.root / "bun.xml").exists())

    def test_skip_only(self):
        (self.root / self.files[1]).write_text("import {test} from 'bun:test'; test.skip('fixture unavailable', () => {});")
        self.execute(0)

    def test_weights(self):
        self.execute(0)
        output = subprocess.check_output([sys.executable, "-B", RUNNER, "weights", "bun.xml"], cwd=self.root)
        self.assertCountEqual(json.loads(output), self.files)
        for content in ("broken", "{}", '{"src/z.test.ts": 300}'):
            with patch.object(parts, "WEIGHTS", self.root / "weights.json"):
                parts.WEIGHTS.write_text(content)
                parts.check(self.files, parts.partition(self.files))

    @unittest.skipUnless(fixtures.BEFORE, "pass --before REV for the base comparison")
    def test_before(self):
        hook = self.fixture(0)
        stage = hook.root / "scripts/run_tests.sh"
        before = subprocess.check_output(["git", "show", f"{fixtures.BEFORE}:scripts/run_tests.sh"],
                                         cwd=ROOT, text=True)
        stage.write_text('ROOT_DIR=$PWD\nRUN_DIR=$PWD/.git\nFIXTURE_DIR=$PWD\n' +
                         before.split("== Bun tests ==")[1].split("\n", 1)[1].split('record_status "bun test"')[0] +
                         'exit "$bun_status"\n')
        self.assertEqual(hook.push(), 0, hook.output)
        self.assertEqual(len((hook.root / ".git/settings").read_text().splitlines()), 1)
        print("base: 6 files in one Bun process")


class Mutations(unittest.TestCase):
    def test_reject_mutants(self):
        # Each change is made in a disposable copy. Demand assertion failures,
        # never import errors, crashes in the harness or skipped tests.
        changes = [
            ("order", "parts = partition(files)", "parts = partition(files[:-1]); files = files[:-1]"),
            ("directory_order", "files.append(str(path))", "files.insert(0, str(path))"),
            ("one_red", "return max(codes)", "return min(codes)"),
            ("two_red", "return max(codes)", "return 0"),
            ("crash", "sys.exit(2)", "sys.exit(10)"),
            ("missing_result", "sys.exit(2)", "sys.exit(0)"),
            ("missing_report", "sys.exit(2)", "sys.exit(10)"),
            ("signals", "cancel_parts 143", "cancel_parts 130"),
            ("retry", 'if [ "$bun_status" = 10 ]', 'if [ "$bun_status" = 11 ]'),
            ("tag", '[ -n "${VOICELAYER_PUSH_RANGE:-}" ]', 'true'),
        ]
        for method, old, new in changes:
            with self.subTest(method=method), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                scripts = root / "scripts"
                scripts.mkdir()
                for name in (".githooks", "node_modules"):
                    (root / name).symlink_to(ROOT / name)
                for path in (ROOT / "scripts").iterdir():
                    if path.is_file():
                        (scripts / path.name).symlink_to(path)
                target = scripts / ("run_tests.sh" if method in ("signals", "retry", "tag") else RUNNER.name)
                source = target.read_text()
                self.assertIn(old, source)
                target.unlink()
                target.write_text(source.replace(old, new, 1))
                with patch.multiple(sys.modules[__name__], ROOT=root, RUNNER=scripts / RUNNER.name), patch.object(fixtures, "ROOT", root):
                    result = Parts("test_" + method).run()
                self.assertFalse(result.errors, result.errors)
                self.assertTrue(result.failures, method)
                print("rejected mutant", method)

    def test_bad_plans(self):
        names = [f"tests/{i}.test.ts" for i in range(6)]
        groups = parts.partition(names)
        for bad in (groups[0][1:], groups[0] + groups[1][:1]):
            with patch.object(parts, "discover", return_value=names), patch.object(parts, "partition", return_value=[bad, groups[1]]), patch.object(subprocess, "Popen") as launch:
                with self.assertRaises(parts.Refuse):
                    parts.run(Path("."))
                launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
