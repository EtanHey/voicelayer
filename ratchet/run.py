#!/usr/bin/env python3
"""Real app/daemon regressions. Scratch overlays only observe or remap paths."""
import argparse
import array
import fcntl
import hashlib
import json
import os
import plistlib
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import termios
import threading
import time
import wave

REPO = Path(__file__).resolve().parents[1]
ROWS = {
    "ndjson-partial-write": ("78a43fbb^1", "78a43fbb"),
    "socket-isolation": ("39a673b1^1", "313a959e"),
    "retranscribe-history-refresh": ("a2e25844^1", "a2e25844"),
    "recents-newest-after-retranscribe": ("2f2de18c^1", "2f2de18c"),
    "voice-ask-lock-suspends-timeout": ("a2e25844fd98be78293ff3133122a6df0b0a50c8",
                                         "7677d52e5045970485f0dd5c141f8c069f66e9d9"),
}
# The one build command of every row. A kept app is only taken for exactly these arguments.
APP_BUILD = ("--package-path", "flow-bar", "--product", "VoiceBar", "-j", "2")
# Variables that make the same swift command build something else.
APP_BUILD_ENV = ("CC", "CPATH", "CPLUS_INCLUDE_PATH", "CXX", "C_INCLUDE_PATH", "DEVELOPER_DIR", "LIBRARY_PATH",
                 "MACOSX_DEPLOYMENT_TARGET", "OBJC_INCLUDE_PATH", "SDKROOT", "SWIFTFLAGS", "SWIFT_EXEC", "TOOLCHAINS")


def command(args, **kwargs):
    return subprocess.check_output(args, **kwargs).decode().strip()


def sha(ref):
    return command(["git", "-C", str(REPO), "rev-parse", ref + "^{commit}"])


def wait(predicate, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return
        time.sleep(.05)
    raise RuntimeError("deadline expired; missing binary/socket/event is FAIL")


def connect(path):
    client = socket.socket(socket.AF_UNIX)
    client.settimeout(30)
    client.connect(str(path))
    return client


class Wire:
    def __init__(self):
        self.chunks, self.changed = [], threading.Condition()
        self.last = time.monotonic()

    def feed(self, raw):
        with self.changed:
            self.chunks.append(raw)
            self.last = time.monotonic()
            self.changed.notify_all()

    def frames(self):
        with self.changed:
            return [json.loads(line) for line in b"".join(self.chunks).split(b"\n")[:-1] if line]

    def archive(self, path, timeout=10, quiet=1):
        deadline, cap = time.monotonic() + timeout, time.monotonic() + timeout + quiet + 1
        with self.changed:
            while True:
                complete = b"".join(self.chunks).split(b"\n")[:-1]
                frames = [json.loads(line) for line in complete if line]
                observed = any(f.get("type") == "archive_metadata_updated" and f.get("recording_path") == path for f in frames)
                now = time.monotonic()
                if observed and now - self.last >= quiet:
                    return frames, True, not b"".join(self.chunks).split(b"\n")[-1]
                if now >= cap or (not observed and now >= deadline):
                    return frames, observed, False
                self.changed.wait(min(.05, max(0, cap - now)))


def pressure_evidence(chunks, frame_bytes, queued, stall, buffer):
    ends, offset = [], 0
    for chunk in chunks:
        offset += len(chunk)
        ends.append(offset)
    split, start = 0, 0
    for line in b"".join(chunks).splitlines(keepends=True):
        end = start + len(line)
        split += int(any(start < edge < end for edge in ends))
        start = end
    maximum = max(map(len, chunks), default=0)
    exercised = bool(frame_bytes and split and 0 < maximum < max(frame_bytes)
                     and queued >= buffer and stall >= .5 and 0 < buffer < max(frame_bytes))
    return dict(exercised=exercised, expected_frame_bytes=frame_bytes, recv_chunks=len(chunks),
                max_recv_chunk=maximum, split_frames=split, queued_bytes_before_read=queued,
                reader_stall_seconds=stall, receive_buffer_bytes=buffer)


def require_pressure(evidence):
    if not evidence["exercised"]:
        raise RuntimeError("pressure not exercised")


class DaemonLifetime:
    """Parent-side SIGKILL deadline, armed through child teardown."""
    def __init__(self, proc, seconds=45, started=None):
        if not 0 < seconds <= 45:
            raise ValueError('daemon lifetime cap must be at most 45 seconds')
        self.proc, self.started = proc, started if started is not None else time.monotonic()
        self.deadline = self.started + seconds
        self.expired = threading.Event()
        self.elapsed = None
        self.timer = threading.Timer(max(0, self.deadline - time.monotonic()), self._expire)
        self.timer.daemon = True
        self.timer.start()

    def _expire(self):
        if self.proc.poll() is None:
            self.expired.set()
            self.proc.kill()

    def check(self):
        if time.monotonic() >= self.deadline:
            self._expire()
        if self.expired.is_set():
            raise RuntimeError('daemon lifetime cap exhausted')

    def budget(self, seconds):
        self.check()
        return max(.001, min(seconds, self.deadline - time.monotonic()))

    def wait(self, predicate, timeout, error='deadline expired; missing binary/socket/event is FAIL'):
        end = time.monotonic() + self.budget(timeout)
        while time.monotonic() < end:
            self.check()
            if predicate():
                return
            time.sleep(min(.05, self.budget(.05)))
        self.check()
        raise RuntimeError(error)

    def finish(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=max(.001, min(2, self.deadline - time.monotonic())))
            except subprocess.TimeoutExpired:
                self._expire() if time.monotonic() >= self.deadline else self.proc.kill()
                self.proc.wait(1)
        if self.elapsed is None:
            self.elapsed = time.monotonic() - self.started
        self.timer.cancel()
        self.timer.join(1)


def checkouts(*args):
    """git worktree, one call at a time: Git reads every checkout's record and fails on a half-written one."""
    env, git = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, ["git", "-C", str(REPO)]
    folder = command([*git, "rev-parse", "--path-format=absolute", "--git-common-dir"], env=env)
    with open(Path(folder) / "ratchet-checkouts.lock", "w") as turn:
        fcntl.flock(turn, fcntl.LOCK_EX)
        return command([*git, "worktree", *args], env=env)


def scratch_root(prefix="pdv-"):
    parent = Path.home() / ".vlv"
    parent.mkdir(mode=0o700, exist_ok=True)
    if parent.is_symlink() or parent.resolve() != parent:
        raise RuntimeError("scratch parent must be a physical absolute path")
    return Path(tempfile.mkdtemp(prefix=prefix, dir=parent))


def file_sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def find_swift():
    found = shutil.which("swift")
    return Path(os.path.abspath(found)) if found else None


def app_identity(source, ref, swift):
    """Everything that decides which app the build makes. Raises when the checkout is not exactly ref."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    git = ["git", "-C", str(source)]
    commit = command([*git, "rev-parse", "HEAD"], env=env)
    if commit != ref:
        raise RuntimeError("the row checkout is at " + commit + ", not at the measured commit")
    # Files git ignores count only in flow-bar, where the build could read them.
    for options in (["--", "."], ["--ignored", "--", "flow-bar"]):
        changed = command([*git, "status", "--porcelain", "--untracked-files=all", *options,
                           ":(exclude)flow-bar/.build"], env=env)
        if changed:
            raise RuntimeError("the row checkout is not as committed: " + ", ".join(changed.splitlines()[:5]))
    return build_identity(source, ref, swift)


def build_identity(source, ref, swift):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    git = ["git", "-C", str(source)]
    if command([*git, "rev-parse", "HEAD"], env=env) != ref:
        raise RuntimeError("the measured commit changed during the build")
    tools = ([str(swift), "--version"], ["xcode-select", "-p"], ["xcrun", "--show-sdk-path"],
             ["xcrun", "--show-sdk-build-version"])
    return dict(commit=ref,
                inputs=command([*git, "rev-parse", "HEAD:flow-bar"], env=env),
                compiler=dict(path=str(swift), sha256=file_sha256(swift)),
                toolchain=[command(tool, cwd=source, stderr=subprocess.STDOUT) for tool in tools],
                environment={key: os.environ[key] for key in APP_BUILD_ENV if key in os.environ},
                flags=list(APP_BUILD))


class BuildSeed:
    """One serial head measurement. SwiftPM sees the same absolute paths on every fresh checkout."""
    def __init__(self, root):
        self.source = root / "source"
        self.package = self.source / "flow-bar"
        self.build = self.package / ".build"
        self.snapshot = root / "plain-build"
        self.identity = None

    def files(self, root):
        # Never follow directory links. SwiftPM's debug alias is a relative link inside .build.
        result = {}
        for path in root.rglob("*"):
            if path.is_symlink():
                if not path.resolve(strict=True).is_relative_to(root) or path.readlink().is_absolute():
                    raise ValueError("external build link")
                result[path.relative_to(root)] = str(path.readlink())
            elif path.is_file():
                digest = hashlib.sha256()
                with path.open("rb") as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(chunk)
                result[path.relative_to(root)] = digest.hexdigest()
            elif not path.is_dir():
                raise ValueError("unexpected build entry")
        return result

    def keep(self, identity, product):
        if self.identity is not None or self.build.resolve() != self.build or self.snapshot.exists():
            return
        self.product = product.resolve(strict=True).relative_to(self.build)
        self.build.rename(self.snapshot)
        self.inputs = self.files(self.package)
        self.times = {name: (self.package / name).stat().st_mtime_ns for name in self.inputs}
        self.artifacts = self.files(self.snapshot)
        self.identity = identity

    def restore(self, identity, changed):
        if (identity != self.identity or self.package.resolve() != self.package
                or self.snapshot.resolve() != self.snapshot or self.build.exists() or self.build.is_symlink()):
            raise ValueError("no matching clean seed")
        if self.files(self.package) != self.inputs:
            raise ValueError("package contents differ")
        with tempfile.TemporaryDirectory(dir=self.snapshot.parent) as folder:
            clone = Path(folder) / "build"
            subprocess.run(["/bin/cp", "-Rcp", self.snapshot, clone], check=True)
            if self.files(clone) != self.artifacts:
                raise ValueError("build copy differs")
            # Never let a no-op compiler leave an executable or a patched input's old object.
            outputs = [self.product]
            for name in changed:
                target, file = name.split("/")
                outputs.append(self.product.parent / (target + ".build") / (file + ".swift.o"))
            for name in outputs:
                path = clone / name
                if path.resolve(strict=True) != path or not path.is_file():
                    raise ValueError("unexpected output path")
                path.unlink()
            for name, mtime in self.times.items():
                path = self.package / name
                if not path.is_symlink():
                    os.utime(path, ns=(path.stat().st_atime_ns, mtime))
            clone.rename(self.build)
        return outputs

    def verify(self, product, outputs):
        if product.resolve(strict=True) != self.build / self.product:
            raise ValueError("unexpected product path")
        for name in outputs:
            path = self.build / name
            if path.resolve(strict=True) != path or file_sha256(path) == self.artifacts[name]:
                raise ValueError("patched output was not rebuilt")


class PlainApp:
    """The first unpatched app of one commit, kept for the later plain rows of one Ratchet call.

    The folder is private to that call. An app whose receipt or bytes differ is never taken.
    """
    def __init__(self, root, *, serial=False):
        status = root.lstat()
        if root.is_symlink() or not root.is_dir() or status.st_uid != os.getuid() or status.st_mode & 0o077:
            raise RuntimeError("the folder for the plain app is not private")
        self.root, self.receipt = root, root / "receipt.json"
        self.seed = BuildSeed(root) if serial else None

    def take(self, identity, target):
        """Copy the kept app to target. Returns its SHA-256, or None and why it was not taken."""
        if not self.receipt.exists():
            return None, "no plain app kept yet"
        try:
            kept = json.loads(self.receipt.read_text())
            changed = [key for key in identity if kept[key] != identity[key]]
            if changed:
                return None, "the kept app has a different " + ", ".join(changed)
            shutil.copyfile(self.root / ("VoiceBar-" + kept["sha256"]), target)
            if file_sha256(target) == kept["sha256"]:
                target.chmod(0o700)
                return kept["sha256"], None
            reason = "the kept app does not match its receipt"
        except (OSError, ValueError, KeyError, TypeError) as error:
            reason = "the kept app is not readable (" + type(error).__name__ + ")"
        target.unlink(missing_ok=True)
        return None, reason

    def keep(self, identity, binary, digest):
        # The receipt is written last and names the bytes, so an interrupted write is never taken.
        for name, write in (("VoiceBar-" + digest, lambda path: shutil.copyfile(binary, path)),
                            (self.receipt.name, lambda path: path.write_text(
                                json.dumps(dict(identity, sha256=digest), indent=2) + "\n"))):
            partial = self.root / (name + "." + str(os.getpid()) + ".partial")
            write(partial)
            os.replace(partial, self.root / name)


class Run:
    def __init__(self, ref, output, plain=None, swift=None):
        self.ref, self.output, self.plain, self.swift = sha(ref), output, plain, swift
        output.write_text("")
        self.root = scratch_root()
        self.procs, self.files, self.caps = [], [], []
        self.seed = plain.seed if plain else None
        self.source = self.seed.source if self.seed else self.root / "source"
        self.seed_outputs = None
        self.overlay_hash = None
        self.overlay_row = None
        try:
            self.setup(output)
        except BaseException:
            self.close()
            raise

    def setup(self, output):
        checkouts("add", "--detach", "--quiet", str(self.source), self.ref)
        # Dependencies belong to the target checkout, not an injected module mock.
        with output.open("a") as log:
            subprocess.run(["bun", "install", "--frozen-lockfile"], cwd=self.source, check=True,
                           stdout=log, stderr=subprocess.STDOUT)
        self.env = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME", "PATH") if k in os.environ}
        # Owned synthetic roots must satisfy archive privacy before any probe starts.
        for name in ("state", "tmp", "recordings", "bin", "home"):
            (self.root / name).mkdir(mode=0o700)
        self.env.update({
            "HOME": str(self.root / "home"), "SHELL": "/bin/sh", "VOICELAYER_SOCKET_PATH": str(self.root / "v.sock"),
            "VOICELAYER_MCP_SOCKET_PATH": str(self.root / "m.sock"),
            "QA_VOICE_SOCKET_PATH": str(self.root / "v.sock"),
            "QA_VOICE_MCP_SOCKET_PATH": str(self.root / "m.sock"),
            "VOICELAYER_STATE_DIR": str(self.root / "state"),
            "VOICELAYER_TMP_ROOT": str(self.root / "tmp"),
            "VOICELAYER_CONTROL_LAYER_BASE": str(self.root / "state/control"),
            "VOICELAYER_PROCESSING_SETTINGS_PATH": str(self.root / "state/processing.json"),
            "QA_VOICE_RECORDINGS_DIR": str(self.root / "recordings"),
            "QA_VOICE_STT_VOCABULARY_PATH": str(self.root / "vocab.json"),
            "QA_VOICE_MCP_PID_PATH": str(self.root / "m.pid"),
            "QA_VOICE_MCP_HEARTBEAT_PATH": str(self.root / "m.heartbeat"),
            "QA_VOICE_RECORDING_STATE_PATH": str(self.root / "state/recording.json"),
            "QA_VOICE_RETAINED_RECORDING_PATH": str(self.root / "tmp/retained.wav"),
            "QA_VOICE_DISABLE_FLAG_PATH": str(self.root / "tmp/disabled"),
            "QA_VOICE_STT_POLISH": "off", "QA_VOICE_STT_BACKEND": "whisper",
            "QA_VOICE_WHISPER_MODEL": str(self.root / "model.bin"),
            "VOICELAYER_ALLOW_ORPHAN_DAEMON": "1", "VOICEBAR_QA_PRESERVE_OVERRIDES": "1",
            "VOICEBAR_QA_ALLOW_PARALLEL_INSTANCE": "1", "VOICEBAR_QA_SKIP_HOTKEY": "1",
            "VOICEBAR_QA_SKIP_PERMISSION_PROMPTS": "1", "VOICEBAR_QA_SKIP_LS_REGISTER": "1",
            "QA_VOICEBAR_CAPTURE_OFFSCREEN": "1",
            "VOICEBAR_USER_DEFAULTS_SUITE": "ratchet." + self.root.name,
            "RATCHET_RESIDENT": str(self.root / "resident.sock"),
        })
        # Asset admission requires a nonempty regular file; the decoder below is synthetic.
        (self.root / "model.bin").write_bytes(b"ratchet synthetic model placeholder\n")
        stub = self.root / "bin/whisper-cli"
        stub.write_text("#!" + sys.executable + "\n" + (REPO / "ratchet/fixture-whisper.py").read_text())
        stub.chmod(0o700)
        # Boot warmup uses the server even when inference selects the CLI fixture.
        # Keep it off the resident server's port and provide synthetic health only.
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            self.env["QA_VOICE_WHISPER_SERVER_PORT"] = str(reservation.getsockname()[1])
        self.env["RATCHET_WHISPER_SERVER_RECEIPT"] = str(self.root / "whisper-server.jsonl")
        server = self.root / "bin/whisper-server"
        server.write_text("#!" + sys.executable + "\n" + (REPO / "ratchet/fixture-whisper-server.py").read_text())
        server.chmod(0o700)
        self.env["PATH"] = str(self.root / "bin") + ":" + self.env["PATH"]

    def prepare_overlay(self, changed):
        if not self.seed or not self.seed.identity or not self.swift:
            return
        identity = app_identity(self.source, self.ref, self.swift)
        try:
            self.seed_outputs = self.seed.restore(identity, changed)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            if self.seed.build.exists() or self.seed.build.is_symlink():
                raise RuntimeError("overlay scratch path is not empty") from error
            self.note("cold overlay build (" + type(error).__name__ + ")")
        else:
            self.note("restored the plain build before applying the overlay")

    def instrument(self):
        self.overlay_row = "socket-isolation"
        policy = self.source / "flow-bar/Sources/VoiceBar/SocketBindingPolicy.swift"
        patch = ""
        if policy.exists():
            self.prepare_overlay(["VoiceBar/SocketBindingPolicy"])
            original = policy.read_text()
            needle = '["/tmp/voicelayer.sock", "/tmp/voicelayer-mcp.sock"]'
            assert original.count(needle) == 1, "protected-path seam drifted"
            updated = original.replace(needle, needle[:-1] + ', ProcessInfo.processInfo.environment["RATCHET_RESIDENT"]!]')
            policy.write_text(updated)
            import difflib
            patch = "".join(difflib.unified_diff(original.splitlines(True), updated.splitlines(True),
                              fromfile="a/" + str(policy.relative_to(self.source)),
                              tofile="b/" + str(policy.relative_to(self.source))))
        self.output.with_suffix(".overlay.patch").write_text(patch)
        self.overlay_hash = hashlib.sha256(patch.encode()).hexdigest()

    def report_overlay(self, *, restored):
        if self.overlay_row in ("socket-isolation", "recents-newest-after-retranscribe"):
            outcome = "restored" if restored else "cold overlay build"
            print(f"[ratchet] {self.overlay_row} {outcome}", file=sys.stderr, flush=True)

    def build(self):
        # Outside a repo/bundle: app cannot autolaunch a second, sanitized daemon.
        self.binary = self.root / "VoiceBar"
        if self.swift is None:
            raise RuntimeError("missing swift is FAIL")
        if self.overlay_hash is not None:
            # A patched row neither takes nor keeps the plain app.
            self.note("building the app: this row patches it")
            if not self.seed_outputs:
                self.report_overlay(restored=False)
                return self.compile()
            restored = False
            try:
                product = self.compile()
                self.seed.verify(product, self.seed_outputs)
                restored = True
            except (OSError, ValueError, subprocess.CalledProcessError) as error:
                self.note("retrying overlay cold (" + type(error).__name__ + ")")
                if self.seed.build.exists() or self.seed.build.is_symlink():
                    self.seed.build.rename(self.root / "discarded-build")
                self.binary.unlink(missing_ok=True)
                self.report_overlay(restored=False)
                self.compile()
            if build_identity(self.source, self.ref, self.swift) != self.seed.identity:
                raise RuntimeError("the tools changed during the overlay build")
            if restored:
                self.report_overlay(restored=True)
            return
        identity = app_identity(self.source, self.ref, self.swift)
        self.binary_hash, reason = (self.plain.take(identity, self.binary) if self.plain else
                                    (None, "this row does not share its app"))
        if self.binary_hash:
            self.note("took the plain app of this commit, SHA-256 " + self.binary_hash)
        else:
            self.note("building the app: " + reason)
            product = self.compile()
            if app_identity(self.source, self.ref, self.swift) != identity:
                raise RuntimeError("the tools changed during the build")
            if self.seed:
                try:
                    self.seed.keep(identity, product)
                except (OSError, ValueError) as error:
                    self.note("no build seed (" + type(error).__name__ + ")")
            if self.plain:
                try:
                    self.plain.keep(identity, self.binary, self.binary_hash)
                    self.note("kept the plain app, SHA-256 " + self.binary_hash)
                except OSError as error:
                    self.note("could not keep the app (" + type(error).__name__ + "); the next plain row builds its own")
        self.output.with_suffix(".plain-app.json").write_text(json.dumps(
            dict(identity, sha256=self.binary_hash, built_by_this_row=reason is not None), indent=2) + "\n")

    def note(self, text):
        with self.output.open("a") as log:
            log.write("[ratchet] " + text + "\n")

    def compile(self):
        with self.output.open("a") as log:
            subprocess.run([str(self.swift), "build", *APP_BUILD], cwd=self.source, stdout=log, stderr=log, check=True)
        built = Path(command([str(self.swift), "build", *APP_BUILD[:2], "--show-bin-path"], cwd=self.source)) / "VoiceBar"
        if self.seed_outputs and built.resolve(strict=True) != self.seed.build / self.seed.product:
            raise ValueError("unexpected overlay scratch path")
        self.binary_hash = file_sha256(built)
        shutil.copy2(built, self.binary)
        return built

    def check_app(self):
        if file_sha256(self.binary) != self.binary_hash:
            raise RuntimeError("the row's app is not the app that was built for it")

    def launch(self, argv, env=None, logname="app"):
        env = env or self.env
        keys = ("VOICELAYER_SOCKET_PATH", "VOICELAYER_MCP_SOCKET_PATH", "VOICELAYER_STATE_DIR", "VOICELAYER_TMP_ROOT",
                "QA_VOICE_SOCKET_PATH", "QA_VOICE_MCP_SOCKET_PATH", "RATCHET_RESIDENT")
        for key in keys + (("RATCHET_RECENTS_DEFAULTS",) if "RATCHET_RECENTS_DEFAULTS" in env else ()):
            path = Path(env[key]).resolve()
            if not path.is_relative_to(self.root.resolve()) or len(str(path).encode()) >= 100:
                raise RuntimeError("refusing unsafe/oversized isolation path")
        log = (self.root / (logname + ".log")).open("w")
        self.files.append(log)
        proc = subprocess.Popen(argv, env=env, cwd=self.source, stdout=log, stderr=log)
        self.procs.append(proc)
        return proc

    def app(self, env=None):
        self.check_app()
        return self.launch([str(self.binary)], env)

    def daemon(self, socket_path, pressure=False, logname="daemon"):
        self.check_app()
        argv = ["bun", "run", "src/mcp-server-daemon.ts"]
        if pressure:
            argv = ["bun", "run", "--preload", str(self.root / "pressure.ts"), "src/mcp-server-daemon.ts"]
        started = time.monotonic()
        proc = self.launch(argv, dict(self.env, VOICELAYER_SOCKET_PATH=str(socket_path),
                                     QA_VOICE_SOCKET_PATH=str(socket_path)), logname)
        cap = DaemonLifetime(proc, started=started)
        self.caps.append(cap)
        return cap

    def log(self, name="app"):
        path = self.root / (name + ".log")
        return path.read_text(errors="replace") if path.exists() else ""

    def transport_log(self, name="app"):
        return "\n".join(line for line in self.log(name).splitlines() if name != "app" or any(
            token in line for token in ("Bad JSON", "Client hello", "Server listening", "SOCKET_ISOLATION_REFUSED", "[ratchet-recents]", "No command client registered; dropping command"))) + "\n"

    def close(self):
        for cap in self.caps:
            cap.finish()
        for proc in reversed(self.procs):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        receipt = self.root / "whisper-server.jsonl"
        if receipt.exists():
            self.output.with_suffix(".whisper-server.jsonl").write_bytes(receipt.read_bytes())
        for name in ("app", "daemon", "daemon-stop", "daemon-unlock"):
            self.output.with_suffix("." + name + ".log").write_text(self.transport_log(name))
        for log in self.files:
            log.close()
        try:
            listing = checkouts("list", "--porcelain")
            if any(Path(line[9:]).resolve() == self.source.resolve() for line in listing.splitlines()
                   if line.startswith("worktree ")):
                checkouts("remove", "--force", str(self.source))
        finally:
            shutil.rmtree(self.root)


def isolation(run):
    failures, cases = 0, []
    for case in ("plain", "case", "parent-symlink", "socket-symlink"):
        base = run.root / "resident.sock"
        candidate = base
        if case == "case":
            candidate = run.root / "RESIDENT.SOCK"
        if case == "parent-symlink":
            alias = run.root / "alias"
            alias.symlink_to(run.root, target_is_directory=True)
            candidate = alias / base.name
        listener_path = candidate if case == "case" else base
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(str(listener_path))
        listener.listen()
        listener.settimeout(5)
        if case == "socket-symlink":
            candidate = run.root / "linked.sock"
            candidate.symlink_to(base)
        inode = candidate.lstat().st_ino
        proc = run.app(dict(run.env, VOICELAYER_SOCKET_PATH=str(candidate), QA_VOICE_SOCKET_PATH=str(candidate)))
        try:
            wait(lambda: proc.poll() is not None or "Server listening" in run.log())
            refused = proc.poll() == 1 and "SOCKET_ISOLATION_REFUSED" in run.log()
            intact = candidate.exists() and candidate.lstat().st_ino == inode
            failures += int(not (refused and intact))
            cases.append(dict(case=case, refused=refused, intact=intact, exit_code=proc.poll()))
            run.output.with_suffix("." + case + ".app.log").write_text(run.transport_log())
            if intact:
                with connect(candidate):
                    accepted, _ = listener.accept()
                    accepted.close()
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(5)
            listener.close()
            for path in set((candidate, listener_path, base)):
                if path.exists() or path.is_symlink():
                    path.unlink()
    assert "ratchet." in run.env["VOICEBAR_USER_DEFAULTS_SUITE"]
    run.output.with_suffix(".isolation.json").write_text(json.dumps(cases, indent=2))
    return failures


def command_client_registered(log, pid):
    # SocketServer logs this only AFTER assigning the command-owning client's fields.
    return any("[VoiceBar] Client hello (" in line
               and f", role: mcp-daemon, pid: {pid}, acceptsCommands: true)" in line
               for line in log.splitlines())


def wire_row(run, row):
    if row == "retranscribe-history-refresh":
        # Bytes exist, but this synthetic model cannot load. Exercise real boot
        # maintenance with a crashing server, never a healthy-server substitute.
        (run.root / "model.bin").write_bytes(b"unloadable synthetic weights")
        crashing = run.root / "bin/whisper-server"
        crashing.write_text("#!/bin/sh\nprintf 'error loading model\\n' >&2\nexit 7\n")
        crashing.chmod(0o700)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            run.env["QA_VOICE_WHISPER_SERVER_PORT"] = str(reservation.getsockname()[1])
    (run.root / "vocab.json").write_text(json.dumps({"entries": []}))
    fixtures = prepare_recents(run) if row == "recents-newest-after-retranscribe" else None
    run.app()
    app_path = run.root / "v.sock"
    wait(lambda: app_path.exists())
    bridge = run.root / "bridge.sock"
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(bridge))
    pressure = row == "ndjson-partial-write"
    if pressure:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    listener.listen()
    if pressure:
        (run.root / "pressure.ts").write_text(
            'import {broadcast,isConnected} from ' + json.dumps(str(run.source / 'src/socket-client')) + ';\n'
            'const timer=setInterval(()=>{if(!isConnected()) return; clearInterval(timer);\n'
            'for(let i=0;i<2;i++) {const frame={type:"client_hello",role:"ratchet-"+i,pid:process.pid,\n'
            'accepts_commands:true,payload:"אבג — …".repeat(80000)};\n'
            'console.error("[ratchet] frame_bytes="+Buffer.byteLength(JSON.stringify(frame)+"\\n")); broadcast(frame as any);}\n'
            'setTimeout(()=>{broadcast({type:"client_hello",role:"ratchet-2",pid:process.pid,accepts_commands:true} as any);\n'
            'console.error("[ratchet] sent=3");},1000);},100);\n')
    cap = run.daemon(bridge, pressure)
    # The shared parent watchdog caps each daemon, including teardown, at 45 s.
    listener.settimeout(cap.budget(30) if pressure else 30)
    upstream, _ = listener.accept()
    if pressure:
        upstream.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    upstream.settimeout(20)
    downstream = connect(app_path)
    captured, errors = Wire(), []

    def forward():
        try:
            while True:
                raw = upstream.recv(4093)
                if not raw:
                    break
                downstream.sendall(raw)
                captured.feed(raw)
        except Exception as error:
            errors.append(str(error))

    def reverse():
        try:
            while True:
                raw = downstream.recv(4096)
                if not raw:
                    break
                upstream.sendall(raw)
        except Exception:
            pass  # teardown; forward and row deadlines detect missing traffic

    threads = []
    try:
        if pressure:
            cap.wait(lambda: (run.root / "m.sock").exists(), 30)
            # Keep the upstream unread through the burst witness and stall.
            # A listening socket can precede fixture emission by several seconds.
            try:
                cap.wait(lambda: sum(line.startswith("[ratchet] frame_bytes=")
                                     for line in run.log("daemon").splitlines()) >= 2, 10)
            except RuntimeError as error:
                raise RuntimeError("pressure fixture did not reach the two burst markers") from error
            stall_started = time.monotonic()
            time.sleep(.5)
            queued = array.array("i", [0])
            fcntl.ioctl(upstream, termios.FIONREAD, queued, True)
            stall = time.monotonic() - stall_started
            buffer = upstream.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)

        for relay in (forward, reverse):
            thread = threading.Thread(target=relay, daemon=True)
            thread.start()
            threads.append(thread)

        if pressure:
            # Measure frame handling from relay release, within the same daemon cap.
            try:
                cap.wait(lambda: all("role: ratchet-" + str(i) + "," in run.log() for i in range(3)), 10)
            except RuntimeError:
                pass  # evaluate the real Bad JSON and missing handled-frame counts below
            assert "[ratchet] sent=3" in run.log("daemon"), "pressure fixture did not emit frames"
            bad_json = run.log().count("[VoiceBar] Bad JSON from client")
            missing = sum("role: ratchet-" + str(i) + "," not in run.log() for i in range(3))
            sizes = [int(line.split("frame_bytes=", 1)[1]) for line in run.log("daemon").splitlines()
                     if line.startswith("[ratchet] frame_bytes=")]
            evidence = pressure_evidence(captured.chunks, sizes, queued[0], stall, buffer)
            run.output.with_suffix(".wire.json").write_text(json.dumps({
                "sent_frames": 3, "handled_frames": 3 - missing, "bad_json": bad_json,
                "wire_bytes": sum(map(len, captured.chunks)), "errors": errors, "pressure": evidence}))
            require_pressure(evidence)
            return bad_json + missing
        wait(lambda: (run.root / "m.sock").exists() and (fixtures is None
             or command_client_registered(run.log(), cap.proc.pid)))
        if fixtures is not None:
            return recents_scenario(run, captured, fixtures)
        archive_id = "2026-08-20T10-11-12-000Z-abcd1234"
        directory = run.root / "recordings" / archive_id[:10] / archive_id
        directory.mkdir(parents=True)
        audio = directory / "audio.wav"
        with wave.open(str(audio), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            wav.writeframes(b"\x10\x27\xf0\xd8" * 8000)
        audio_hash = hashlib.sha256(audio.read_bytes()).hexdigest()
        agent = b"ID3\x01\x02\x03"
        (directory / "agent-audio.mp3").write_bytes(agent)
        (directory / "agent-transcript.txt").write_text("Synthetic question?")
        metadata = dict(id=archive_id, created_at="2026-08-20T10:11:12.000Z", source="voice_ask",
                        mode="ptt", silence_mode="thoughtful", duration_ms=1000, raw_duration_ms=1000,
                        transcribed_duration_ms=1000, sample_rate=16000, channels=1, schema_version=3,
                        transcription_status="captured", retention_policy="indefinite", backend=None,
                        audio_sha256=audio_hash, user_audio_sha256=audio_hash,
                        agent_audio_sha256=hashlib.sha256(agent).hexdigest(),
                        artifacts={"agent_audio": "agent-audio.mp3", "agent_transcript": "agent-transcript.txt",
                                   "user_audio": "audio.wav", "user_transcript": "voicelayer-transcript.txt"})
        (directory / "metadata.json").write_text(json.dumps(metadata))
        payload = json.dumps(dict(jsonrpc="2.0", id=42, method="tools/call", params={
            "name": "voice_ask", "arguments": {"retranscribe_archive_id": archive_id}})).encode()
        retranscribe_started = time.monotonic()
        with connect(run.root / "m.sock") as mcp:
            mcp.settimeout(15)
            mcp.sendall(b"Content-Length: " + str(len(payload)).encode() + b"\r\n\r\n" + payload)
            with mcp.makefile("rb") as stream:
                header = stream.readline()
                length = int(header.decode().strip().removeprefix("Content-Length: "))
                if stream.readline() != b"\r\n":
                    raise RuntimeError("missing MCP header delimiter")
                response = json.loads(stream.read(length))
                # Snapshot before declaring retranscription complete: later logs
                # cannot retroactively prove startup exercised the crash path.
                boot_log_at_response = run.log("daemon")
            assert not response["result"].get("isError"), response
        boot_rejections = []
        for line in boot_log_at_response.splitlines():
            if "{\"event\":\"recognizer_boot_warmup\"" not in line:
                continue
            event = json.loads(line[line.index("{"):])
            if (event.get("engine") == "whisper" and event.get("outcome") == "reject"
                    and "WHISPER_STARTUP_" in str(event.get("reason", ""))):
                boot_rejections.append(event)
        assert boot_rejections, "missing boot warm-up WHISPER_STARTUP_* rejection before retranscription completed"
        boot_startup_reason = boot_rejections[-1]["reason"]
        retranscribe_seconds = time.monotonic() - retranscribe_started
        assert retranscribe_seconds < 15, "unloadable model stalled retranscription"
        wait(lambda: (directory / "voicelayer-transcript.txt").exists())
        frames, observed, quiet = captured.archive(str(audio.resolve()))
        matches = [f for f in frames if f.get("type") == "archive_metadata_updated"
                   and f.get("recording_path") == str(audio.resolve())]
        assert (directory / "voicelayer-transcript.txt").read_text() == "Recovered synthetic answer."
        assert json.loads((directory / "metadata.json").read_text())["transcription_status"] == "transcribed"
        run.output.with_suffix(".wire.json").write_text(json.dumps({
            "boot_startup_reason": boot_startup_reason, "retranscribe_seconds": retranscribe_seconds,
            "archive_updates": len(matches), "durable_transcript": True, "durable_metadata": True,
            "transcription_events": sum(f.get("type") == "transcription" for f in frames),
            "event_observed": observed, "quiet_period_complete": quiet, "quiet_seconds": 1}))
        return int(not observed or not quiet or len(matches) != 1 or any(f.get("type") == "transcription" for f in frames))
    finally:
        cap.finish()
        upstream.close()
        downstream.close()
        listener.close()
        for thread in threads:
            thread.join(2)


def lock_violations(case):
    if (not case['lock_ack'] or case['pcm_seconds'] <= 0 or case['held_seconds'] < 21
            or not case['completed'] or case['ending'] not in ('stop', 'unlock')):
        raise RuntimeError('lock evidence missing or incomplete')
    if not case['ended_before_release'] and (case['pcm_seconds'] < 15
            or case.get('pcm_seconds_before_release', 0) < 15 or not case['ending_ack']):
        raise RuntimeError('lock evidence did not exercise pre-speech silence')
    return int(case['ended_before_release'])


def lock_row(run):
    # Device/TTS executable fixtures only; product source and VAD remain untouched.
    for name, fixture in [('rec', 'fixture-rec.py'), ('python3', 'fixture-tts.py')]:
        path = run.root / 'bin' / name
        path.write_text('#!' + sys.executable + '\n' + (REPO / 'ratchet' / fixture).read_text())
        path.chmod(0o700)
    player = run.root / 'bin/afplay'
    player.write_text('#!/bin/sh\nexit 0\n')
    player.chmod(0o700)
    run.env.update(VOICELAYER_TEST_FAKE_REC='1',
                   VOICELAYER_TEST_FAKE_REC_BIN=str(run.root / 'bin/rec'),
                   RATCHET_PYTHON=sys.executable,
                   RATCHET_REC_RECEIPT=str(run.root / 'rec.json'))
    (run.root / 'vocab.json').write_text('{"entries": []}')
    fixture_names = ('fixture-rec.py', 'fixture-tts.py', 'lock-client.ts')
    run.output.with_suffix('.fixtures.json').write_text(json.dumps({
        name: hashlib.sha256((REPO / 'ratchet' / name).read_bytes()).hexdigest()
        for name in fixture_names}, indent=2) + '\n')
    client_script = run.source / 'ratchet-lock-client.ts'
    shutil.copy2(REPO / 'ratchet/lock-client.ts', client_script)
    cases = []
    for ending in ('stop', 'unlock'):
        case = lock_case(run, ending, client_script)
        cap = run.caps[-1]
        cap.check()
        case.update(daemon_lifetime_seconds=cap.elapsed, daemon_cap_seconds=45, daemon_cap_expired=cap.expired.is_set())
        cases.append(case)
        run.output.with_suffix('.lock.json').write_text(json.dumps(cases, indent=2) + '\n')
    return sum(lock_violations(case) for case in cases)


def lock_case(run, ending, client_script):
    # Only this case's daemon is alive; the watchdog includes startup and teardown.
    for path in (run.root / 'v.sock', run.root / 'm.sock'):
        path.unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(run.env['VOICELAYER_SOCKET_PATH'])
    listener.listen()
    cap = run.daemon(run.root / 'v.sock', logname='daemon-' + ending)
    listener.settimeout(cap.budget(5))
    bar = None
    try:
        bar, _ = listener.accept()
    except BaseException:
        cap.finish()
        listener.close()
        raise
    bar.settimeout(.1)
    frames, faults, done = [], [], threading.Event()

    def receive():
        pending = b''
        try:
            while not done.is_set():
                try:
                    raw = bar.recv(65536)
                except socket.timeout:
                    continue
                if not raw:
                    raise RuntimeError('daemon disconnected')
                pending += raw
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    if line:
                        frames.append((time.monotonic(), json.loads(line)))
        except Exception as error:
            if not done.is_set():
                faults.append(str(error))

    reader = threading.Thread(target=receive, daemon=True)
    reader.start()
    try:
        cap.wait(lambda: (run.root / 'm.sock').exists(), 3)
        result_path = run.root / ('sdk-' + ending + '.json')
        ask_path = Path(str(result_path) + '.ask')
        ask_path.unlink(missing_ok=True)
        rec_path = run.root / 'rec.json'
        rec_path.unlink(missing_ok=True)
        client = run.launch(['bun', str(client_script), str(result_path)], logname='sdk-' + ending)
        def has_frame(predicate):
            if faults or client.poll() not in (None, 0):
                raise RuntimeError('missing lock boundary: ' + repr(faults) + run.log('sdk-' + ending))
            return any(predicate(frame) for _, frame in frames)
        # 45 s cap - 17 s startup - 6 s capture leaves 22 s for the 21 s hold and overhead.
        cap.wait(ask_path.exists, 17, 'the test client did not start')
        marker_age = max(0, time.time() - ask_path.stat().st_mtime)
        cap.wait(lambda: has_frame(lambda f: f.get('type') == 'state' and f.get('state') == 'recording'),
                 6 - marker_age)
        capture_started = next(when for when, frame in frames
                               if frame.get('type') == 'state' and frame.get('state') == 'recording')
        command_id = 'lock-' + ending
        bar.sendall((json.dumps(dict(cmd='set_recording_hold', engaged=True, id=command_id)) + '\n').encode())
        cap.wait(lambda: has_frame(lambda f: f.get('type') == 'ack' and f.get('id') == command_id), 2)
        ack = next(f for _, f in frames if f.get('type') == 'ack' and f.get('id') == command_id)
        if ack.get('outcome') != 'accept':
            raise RuntimeError('lock evidence: command not accepted: ' + repr(ack))
        locked = time.monotonic()
        # Exceed input deadline (5), outer watchdog (20), and pre-speech silence (15).
        while time.monotonic() - locked < 21:
            cap.check()
            if faults:
                raise RuntimeError('lock evidence: disconnected boundary')
            time.sleep(.05)
        release = time.monotonic()
        # Connection replay can include idle before this capture. Still reject any
        # ending after recording begins, including one racing the HOLD command.
        ended = [(when, frame) for when, frame in frames if capture_started <= when < release
                 and frame.get('type') == 'state' and frame.get('state') in ('idle', 'transcribing')
                 and frame.get('source') != 'playback']
        before_release = json.loads(rec_path.read_text())
        early = bool(ended or result_path.exists() or before_release['stopped'])
        end_ack = None
        if not early:
            cmd = dict(cmd='stop' if ending == 'stop' else 'set_recording_hold', id='end-' + ending)
            if ending == 'unlock':
                cmd['engaged'] = False
            bar.sendall((json.dumps(cmd) + '\n').encode())
            cap.wait(lambda: has_frame(lambda f: f.get('type') == 'ack' and f.get('id') == cmd['id']), 5)
            end_ack = next(f for _, f in frames if f.get('type') == 'ack' and f.get('id') == cmd['id'])
            if end_ack.get('outcome') != 'accept':
                raise RuntimeError('lock evidence: ending not accepted')
        cap.wait(lambda: result_path.exists(), 12)
        client.wait(cap.budget(1))
        cap.check()
        result = json.loads(result_path.read_text())
        if client.returncode or result.get('isError'):
            raise RuntimeError('lock evidence: SDK request failed')
        pcm = json.loads(rec_path.read_text())
        case = dict(ending=ending, lock_ack=True, held_seconds=release - locked,
                    ended_before_release=early, completed=result['completed'],
                    pcm_seconds_before_release=before_release['pcm_seconds'],
                    pcm_seconds=pcm['pcm_seconds'], recorder_seconds=pcm['elapsed_seconds'],
                    ending_ack=end_ack is not None, accepted_lock=ack, accepted_ending=end_ack,
                    early_end_seconds=ended[0][0] - locked if ended else None)
        return case
    finally:
        done.set()
        cap.finish()
        reader.join(.2)
        bar.close()
        listener.close()


def instrument_recents(run):
    """Scratch-only input/observation/path seams; leave reducers byte-identical."""
    run.overlay_row = "recents-newest-after-retranscribe"
    run.prepare_overlay(["VoiceBarUI/VoiceState", "VoiceBar/SocketServer"])
    import difflib
    patches = []
    state = run.source / "flow-bar/Sources/VoiceBarUI/VoiceState.swift"
    original = state.read_text()
    needle = "    /// Recent transcription history with the newest item first."
    logger = '''    public func ratchetLogRecents(token: String) {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let entries = recentTranscriptionEntries.map { entry in
            ["path": entry.recordingPath ?? "", "created_at": entry.createdAt.map(formatter.string) ?? ""]
        }
        let payload: [String: Any] = ["token": token, "entries": entries,
            "pending": isHistoryRetranscriptionPending, "mode": mode.rawValue]
        let data = try! JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        NSLog("[ratchet-recents] %@", String(data: data, encoding: .utf8)!)
    }

'''
    assert original.count(needle) == 1, "Recents observation seam drifted"
    updated = original.replace(needle, logger + needle)
    start = updated.index("    public static func loadRecentTranscriptions()")
    end = updated.index("    private func startTranscriptionTimeout()", start)
    storage = updated[start:end]
    assert storage.count("UserDefaults.standard") == 4, "Recents path seam drifted"
    storage = storage.replace("UserDefaults.standard",
        'UserDefaults(suiteName: ProcessInfo.processInfo.environment["RATCHET_RECENTS_DEFAULTS"]!)!')
    updated = updated[:start] + storage + updated[end:]
    remap = 'UserDefaults(suiteName: ProcessInfo.processInfo.environment["RATCHET_RECENTS_DEFAULTS"]!)!'
    assert updated.replace(logger, "", 1).replace(remap, "UserDefaults.standard") == original
    server = run.source / "flow-bar/Sources/VoiceBar/SocketServer.swift"
    trigger = '''        if let type = dict["type"] as? String, type == "ratchet_history_retry" || type == "ratchet_recents_snapshot" {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if type == "ratchet_history_retry", let path = dict["audio_path"] as? String {
                    state.retranscribeHistoryEntry(recordingPath: path)
                } else if let token = dict["token"] as? String {
                    state.ratchetLogRecents(token: token)
                }
            }
            return
        }

'''
    before_server = server.read_text()
    server_needle = '        if let controlCommand = VoiceBarLocalControlCommand(payload: dict) {'
    assert before_server.count(server_needle) == 1, "History input seam drifted"
    run.output.with_suffix(".seams.json").write_text(json.dumps(dict(
        decision_code_unchanged=True, defaults_references_remapped=4,
        daemon_source_unchanged=True, trigger_method="VoiceState.retranscribeHistoryEntry")))
    for path, before, after in ((state, original, updated),
                               (server, before_server, before_server.replace(server_needle, trigger + server_needle))):
        path.write_text(after)
        patches.extend(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
            fromfile="a/" + str(path.relative_to(run.source)), tofile="b/" + str(path.relative_to(run.source))))
    patch = "".join(patches)
    run.output.with_suffix(".overlay.patch").write_text(patch)
    run.overlay_hash = hashlib.sha256(patch.encode()).hexdigest()
    run.env["RATCHET_RECENTS_DEFAULTS"] = str(run.root / "state/recents")
    run.env["VOICEBAR_USER_DEFAULTS_SUITE"] = str(run.root / "state/app-defaults")


def prepare_recents(run):
    from datetime import datetime, timezone
    fixtures = []
    # Older missing recovery, existing older entry, existing head, newest cancelled capture.
    for day, status in ((18, "captured"), (19, "transcribed"), (20, "transcribed"), (21, "cancelled")):
        archive_id = f"2026-08-{day}T10-00-00-000Z-abcd1234"
        created = f"2026-08-{day}T10:00:00.000Z"
        directory = run.root / "recordings" / archive_id[:10] / archive_id
        directory.mkdir(parents=True)
        audio = directory / "audio.wav"
        with wave.open(str(audio), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            wav.writeframes(b"\x10\x27\xf0\xd8" * 8000)
        metadata = dict(id=archive_id, created_at=created, source="voicebar", mode="ptt",
                        duration_ms=1000, raw_duration_ms=1000, transcribed_duration_ms=1000,
                        sample_rate=16000, channels=1, schema_version=3,
                        transcription_status=status, retention_policy="indefinite",
                        audio_sha256=hashlib.sha256(audio.read_bytes()).hexdigest())
        (directory / "metadata.json").write_text(json.dumps(metadata))
        fixtures.append(dict(path=str(audio), created_at=created))
    seeded = [fixtures[2], fixtures[1]]
    epoch = datetime(2001, 1, 1, tzinfo=timezone.utc).timestamp()
    entries = [dict(text="Synthetic seeded words " + str(i), recordingPath=item["path"],
                    createdAt=datetime.fromisoformat(item["created_at"].replace("Z", "+00:00")).timestamp() - epoch)
               for i, item in enumerate(seeded)]
    domain = Path(run.env["RATCHET_RECENTS_DEFAULTS"] + ".plist")
    domain.write_bytes(plistlib.dumps({"VoiceBar.recentTranscriptionEntries.v1": json.dumps(entries).encode()}))
    return fixtures


def recents_scenario(run, captured, fixtures):
    def send(payload):
        with connect(run.root / "v.sock") as client:
            client.sendall(json.dumps(payload).encode() + b"\n")

    def snapshot(token):
        send(dict(type="ratchet_recents_snapshot", token=token))
        found = []
        def observed():
            for line in run.log().splitlines():
                if "[ratchet-recents] " in line:
                    payload = json.loads(line.split("[ratchet-recents] ", 1)[1])
                    if payload["token"] == token:
                        found.append(payload)
                        return True
            return False
        wait(observed, 10)
        return found[-1]

    seed = snapshot("seed")
    assert seed["entries"] == [fixtures[2], fixtures[1]], "isolated synthetic Recents seed was not loaded"
    cases, failures = [], 0
    for index, (name, target, expected) in enumerate((
        ("newest-cancelled-recovery", fixtures[3], [fixtures[3], fixtures[2], fixtures[1]]),
        ("older-missing-recovery", fixtures[0], fixtures[::-1]),
        ("older-existing-retranscribe", fixtures[1], fixtures[::-1]))):
        directory = Path(target["path"]).parent
        original_status = json.loads((directory / "metadata.json").read_text())["transcription_status"]
        start = len(captured.frames())
        send(dict(type="ratchet_history_retry", audio_path=target["path"]))
        delivered = []
        def response_complete():
            frames = captured.frames()[start:]
            finals = [f for f in frames if f.get("type") == "transcription" and f.get("recording_path") == target["path"]]
            if finals and any(f.get("type") == "state" and f.get("state") == "idle" for f in frames):
                delivered[:] = finals
                return True
            return False
        wait(response_complete, 15)
        assert len(delivered) == 1, "missing/duplicate real-daemon History final"
        assert (directory / "voicelayer-transcript.txt").read_text() == "Recovered synthetic answer."
        assert json.loads((directory / "metadata.json").read_text())["transcription_status"] == "transcribed"
        current, attempts = [], 0
        def settled():
            nonlocal attempts
            attempts += 1
            current[:] = [snapshot(f"{index}-{attempts}")]
            return current[0]["mode"] == "idle" and not current[0]["pending"]
        wait(settled, 10)
        violations = recents_violations(current[0]["entries"], expected)
        failures += violations
        cases.append(dict(case=name, expected=expected, actual=current[0]["entries"], violations=violations,
                          original_transcription_status=original_status,
                          final_recording_created_at=delivered[0].get("recording_created_at"),
                          final_recording_is_latest=delivered[0].get("recording_is_latest"),
                          durable_transcript=True, durable_metadata=True))
    run.output.with_suffix(".recents.json").write_text(json.dumps(cases, indent=2) + "\n")
    domain = Path(run.env["RATCHET_RECENTS_DEFAULTS"] + ".plist")
    def persisted():
        try:
            entries = json.loads(plistlib.loads(domain.read_bytes())["VoiceBar.recentTranscriptionEntries.v1"])
            return any(entry["text"] == "Recovered synthetic answer." for entry in entries)
        except (OSError, ValueError, KeyError):
            return False
    wait(persisted, 10)
    run.defaults_plist_evidence = dict(plist_inside_root=domain.resolve().is_relative_to(run.root),
                                     seeded_read_verified=True, app_write_verified=True,
                                     plist_sha256=hashlib.sha256(domain.read_bytes()).hexdigest())
    return failures


def recents_violations(actual, expected):
    """Count missing/extra rows and position/age mismatches, never silently sort."""
    return abs(len(actual) - len(expected)) + sum(
        found != wanted for found, wanted in zip(actual, expected))


def resident_defaults_fingerprint():
    # Never save or print personal preference contents; preserve only comparison evidence.
    result = subprocess.run(["defaults", "read", "com.voicelayer.voicebar"], capture_output=True)
    if result.returncode != 0:
        if (result.returncode == 1 and not result.stdout and b"com.voicelayer.voicebar" in result.stderr
                and any(message in result.stderr for message in (b"not found", b"does not exist"))):
            return dict(exit_code=1, absent=True)
        raise RuntimeError("resident defaults probe failed; isolation evidence is missing")
    return dict(exit_code=result.returncode,
                sha256=hashlib.sha256(result.stdout + b"\0" + result.stderr).hexdigest())


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--ref", default="HEAD")
    # The measured row is judged from its committed M1 receipt (ratchet/dictation_ready.py);
    # it is not in ROWS, which hosted CI executes and caches as behaviour rows.
    parser.add_argument("--row", choices=[*ROWS, "dictation-ready-le20s"])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--plain-app", type=Path,
                        help="private folder that --row calls of one commit share their plain app in; its maker removes it")
    args = parser.parse_args(argv)
    args.output.mkdir(parents=True, exist_ok=True)
    if args.row == "dictation-ready-le20s":
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import dictation_ready
        return dictation_ready.main(["check", "--ref", args.ref, "--output", str(args.output / "result.json")])
    if args.row or args.plain_app:
        return measure(args, PlainApp(args.plain_app) if args.plain_app else None)
    folder = scratch_root("pdv-app-")
    try:
        return measure(args, PlainApp(folder, serial=True))
    finally:
        shutil.rmtree(folder)


def measure(args, plain):
    results, swift = [], find_swift()
    for row in ([args.row] if args.row else ROWS):
        run, value, error, defaults_before = None, 1, None, None
        try:
            run = Run(args.ref, args.output / (row + ".build.log"), plain, swift)
            if row == "socket-isolation":
                run.instrument()
            if row == "recents-newest-after-retranscribe":
                instrument_recents(run)
            run.build()
            if row == "recents-newest-after-retranscribe":
                defaults_before = resident_defaults_fingerprint()
            value = (isolation(run) if row == "socket-isolation" else
                     lock_row(run) if row == "voice-ask-lock-suspends-timeout" else wire_row(run, row))
        except Exception as failure:
            error = str(failure)
        finally:
            if run:
                try:
                    run.close()
                    for cap in run.caps:
                        cap.check()
                except Exception as failure:
                    value, error = 1, "cleanup failed: " + str(failure)
            if defaults_before is not None:
                try:
                    defaults_after = resident_defaults_fingerprint()
                except Exception:
                    defaults_after = dict(error="resident defaults probe failed")
                unchanged = defaults_before == defaults_after
                evidence = dict(resident_bundle="com.voicelayer.voicebar", before=defaults_before,
                                after=defaults_after, resident_defaults_unchanged=unchanged,
                                **getattr(run, "defaults_plist_evidence", {}))
                run.output.with_suffix(".defaults.json").write_text(json.dumps(evidence, indent=2) + "\n")
                if not unchanged:
                    value, error = 1, "resident bundle defaults changed during the isolated run"
        result = dict(row=row, kind="behavior", value=value, ceiling=0,
                      status="PASS" if value == 0 else "FAIL", bug_sha=sha(ROWS[row][0]),
                      fix_sha=sha(ROWS[row][1]), measured_sha=sha(args.ref), error=error,
                      overlay_sha256=run.overlay_hash if run else None,
                      app_binary_sha256=getattr(run, "binary_hash", None))
        print(json.dumps(result), flush=True)
        results.append(result)
        (args.output / "result.json").write_text(json.dumps(results, indent=2) + "\n")
    return int(any(row["status"] != "PASS" for row in results))


if __name__ == "__main__":
    raise SystemExit(main())
