"""Synthetic SwiftPM trees only. No subprocess, git checkout or app."""
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

import run


class OverlayBuildTests(unittest.TestCase):
    """Exercise the serial caller and real Run methods with two synthetic row folders."""

    def builds(self, fault=None):
        folder = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        swift = root / "compiler"
        swift.write_text("compiler")
        attempts = []
        debug = Path("flow-bar/.build/arm64-apple-macosx/debug")

        def scratch(prefix="row"):
            return Path(tempfile.mkdtemp(prefix=prefix, dir=root))

        def setup(row, output):
            sources = row.source / "flow-bar/Sources/VoiceBar"
            sources.mkdir(parents=True)
            (sources / "SocketBindingPolicy.swift").write_text(
                '["/tmp/voicelayer.sock", "/tmp/voicelayer-mcp.sock"]')
            (sources / "Other.swift").write_text("unchanged")

        def command(args, **kwargs):
            if args[0] == "git":
                if "status" in args:
                    return "dirty" if fault == "dirty" and attempts else ""
                return "tree" if args[-1] == "HEAD:flow-bar" else "one"
            if args[-1] == "--show-bin-path":
                return str(kwargs["cwd"] / debug)
            return "tool"

        def execute(args, **kwargs):
            if args[0] == "/bin/cp":
                shutil.copytree(args[2], args[3], symlinks=True)
                return
            self.assertEqual(args, [str(swift), "build", *run.APP_BUILD])
            source = kwargs["cwd"]
            patched = "RATCHET_RESIDENT" in (
                source / "flow-bar/Sources/VoiceBar/SocketBindingPolicy.swift").read_text()
            output = source / debug
            objects = output / "VoiceBar.build"
            other = objects / "Other.swift.o"
            policy = objects / "SocketBindingPolicy.swift.o"
            product = output / "VoiceBar"
            attempts.append((patched, other.read_text() if other.exists() else None,
                             policy.exists(), product.exists()))
            if fault == "noop" and len(attempts) == 2:
                return
            if fault == "drift" and patched:
                swift.write_text("replaced")
            objects.mkdir(parents=True, exist_ok=True)
            alias = source / "flow-bar/.build/debug"
            if not alias.exists():
                alias.symlink_to("arm64-apple-macosx/debug")
            other.write_text("plain object")
            policy.write_text("patched" if patched else "plain")
            product.write_text(policy.read_text())

        def two_rows(args, plain):
            for name in ("first", "second"):
                row = run.Run("one", root / name, plain, swift)
                if name == "second":
                    if fault == "mismatch":
                        swift.write_text("different")
                    row.instrument()
                row.build()
                row.check_app()
                self.assertEqual(row.binary.read_text(), "plain" if name == "first" else "patched")
                shutil.rmtree(row.source)
            return attempts

        with patch.object(run, "scratch_root", scratch), patch.object(run.Run, "setup", setup), \
                patch.object(run, "measure", two_rows), patch.object(run, "command", command), \
                patch.object(run.subprocess, "run", execute), patch.object(run, "os", wraps=run.os) as os:
            os.environ = {}
            with redirect_stderr(StringIO()) as log:
                attempts = run.main(["--output", str(root)])
            self.overlay_log = log.getvalue()
            return attempts

    def test_plain_object_reaches_overlay_compiler_without_stale_outputs(self):
        self.assertEqual(self.builds(), [(False, None, False, False),
                                         (True, "plain object", False, False)])

    def test_only_final_overlay_outcome_reaches_stderr(self):
        for fault, outcome in ((None, "restored"), ("mismatch", "cold overlay build"),
                               ("noop", "cold overlay build")):
            with self.subTest(fault=fault):
                self.builds(fault)
                self.assertEqual(self.overlay_log, f"[ratchet] socket-isolation {outcome}\n")

    def test_noop_retries_in_empty_tree(self):
        self.assertEqual(self.builds("noop"), [(False, None, False, False),
                                               (True, "plain object", False, False),
                                               (True, None, False, False)])

    def test_replaced_compiler_starts_cold(self):
        self.assertEqual(self.builds("mismatch"), [(False, None, False, False),
                                                   (True, None, False, False)])

    def test_dirty_source_and_mid_build_drift_fail(self):
        with self.assertRaisesRegex(RuntimeError, "not as committed"):
            self.builds("dirty")
        with self.assertRaisesRegex(RuntimeError, "tools changed"):
            self.builds("drift")


class BuildSeedTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.source = root / "source"
        self.package = self.source / "flow-bar"
        self.build = self.package / ".build"
        self.bin = self.build / "arch/debug"
        self.product = self.bin / "VoiceBar"
        self.identity = dict(commit="one", flags=["-j", "2"], toolchain=["tool"])
        self.inputs = ("VoiceBar/SocketBindingPolicy", "VoiceBar/SocketServer", "VoiceBarUI/VoiceState")
        for name in self.inputs:
            for path in (self.src(name), self.obj(name)):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
        self.product.write_text("plain")
        self.seed = run.BuildSeed(root)
        self.seed.keep(self.identity, self.product)

        def clone(args, **kwargs):
            self.assertEqual(args[:2], ["/bin/cp", "-Rcp"])
            shutil.copytree(args[2], args[3], symlinks=True)

        fake = patch.object(run.subprocess, "run", side_effect=clone)
        self.clone = fake.start()
        self.addCleanup(fake.stop)

    def src(self, name):
        return self.package / "Sources" / (name + ".swift")

    def obj(self, name):
        target, file = name.split("/")
        return self.bin / (target + ".build") / (file + ".swift.o")

    def test_each_overlay_starts_from_plain_and_must_rebuild(self):
        original = self.src(self.inputs[0]).stat().st_mtime_ns
        for changed in (self.inputs[:1], self.inputs[1:]):
            self.src(self.inputs[0]).touch()
            self.seed.restore(self.identity, changed)
            self.assertEqual(self.src(self.inputs[0]).stat().st_mtime_ns, original)
            self.assertFalse(self.product.exists())
            for name in self.inputs:
                if name in changed:
                    self.assertFalse(self.obj(name).exists())
                    self.obj(name).write_text("patched")
                else:
                    self.assertEqual(self.obj(name).read_text(), name)
            shutil.rmtree(self.build)

    def test_identity_miss_never_clones(self):
        for key in self.identity:
            with self.assertRaises(ValueError):
                self.seed.restore(dict(self.identity, **{key: "different"}), self.inputs)
        self.clone.assert_not_called()
        self.assertFalse(self.build.exists())

    def test_source_drift_is_not_hidden_by_mtime_restore(self):
        self.src(self.inputs[0]).write_text("different")
        with self.assertRaises(ValueError):
            self.seed.restore(self.identity, self.inputs)
        self.assertFalse(self.build.exists())

    def test_corrupt_clone_is_never_installed(self):
        clone = self.clone.side_effect

        def corrupt(args, **kwargs):
            clone(args)
            (Path(args[3]) / self.obj(self.inputs[0]).relative_to(self.build)).write_text("bad")

        self.clone.side_effect = corrupt
        with self.assertRaises(ValueError):
            self.seed.restore(self.identity, self.inputs[1:])
        self.assertFalse(self.build.exists())

    def test_missing_or_unchanged_object_cannot_pass_with_new_product(self):
        outputs = self.seed.restore(self.identity, self.inputs[:1])
        self.product.write_text("new")
        obj = self.obj(self.inputs[0])
        with self.assertRaises(FileNotFoundError):
            self.seed.verify(self.product, outputs)
        obj.write_text(self.inputs[0])
        with self.assertRaises(ValueError):
            self.seed.verify(self.product, outputs)
        obj.write_text("patched")
        self.seed.verify(self.product, outputs)

    def test_noop_build_retries_without_any_seed_files(self):
        row = object.__new__(run.Run)
        row.root = self.source.parent
        row.output = row.root / "log"
        row.seed = self.seed
        row.source = self.source
        row.swift = "synthetic"
        row.ref = "one"
        row.overlay_hash = "patched"
        row.overlay_row = "recents-newest-after-retranscribe"
        row.seed_outputs = self.seed.restore(self.identity, self.inputs[1:])
        attempts = []

        def compile_fake():
            attempts.append(self.build.exists())
            if not self.build.exists():
                self.bin.mkdir(parents=True)
                self.product.write_text("cold")
            return self.product

        row.compile = compile_fake
        with patch.object(run, "build_identity", return_value=self.identity), redirect_stderr(StringIO()) as log:
            row.build()
        self.assertEqual(log.getvalue(), "[ratchet] recents-newest-after-retranscribe cold overlay build\n")
        self.assertEqual(attempts, [True, False])
        self.assertEqual(self.product.read_text(), "cold")

    def test_copy_failure_keeps_cold_path(self):
        row = object.__new__(run.Run)
        row.seed = self.seed
        row.seed_outputs = None
        row.output = self.source.parent / "log"
        row.source, row.ref, row.swift = self.source, "one", "synthetic"
        self.clone.side_effect = OSError("copy unavailable")
        with patch.object(run, "app_identity", return_value=self.identity):
            row.prepare_overlay(self.inputs)
        self.assertIsNone(row.seed_outputs)
        self.assertFalse(self.build.exists())

    def test_serial_context_is_private_and_opt_in(self):
        root = self.source.parent
        self.assertIsNone(run.PlainApp(root).seed)
        self.assertIsNone(run.PlainApp(root, serial=True).seed.identity)


if __name__ == "__main__":
    unittest.main()
