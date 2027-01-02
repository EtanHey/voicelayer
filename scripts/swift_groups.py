"""Build and discover once with SwiftPM, then run disjoint XCTest selections."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import re
import select
import signal
import subprocess
import sys
import threading
import time

# Only move audited, offscreen fixtures out of the default process. Keep
# shared socket/port, global defaults, general pasteboard and window ownership tests
# together there. Snapshot recording is off in CI. New classes default to rest.
NOTCH = {
    "NotchSurfaceHostedFlowTests",
    "PasteFeedbackLayoutTests", "WingLayoutX4Tests", "TeleprompterPauseNeverSeeksTests",
    "VoiceBarHoverHysteresisTests", "TeleprompterLazyScrollTests",
}
SETTINGS = {
    "SettingsDrawerLaneS3Tests", "SettingsPolishS5Tests",
    "SpeechDrawerTrackSSnapshotTests", "EtanQA0510Tests",
    "SettingsDrawerLaneSLayoutTests", "DictionaryNotchTrackDShotsTests",
    "SettingsDrawerLaneSSnapshotTests", "SettingsTranscriptionPaneTests",
    "DictionaryRowRhythmTests", "NotchSettingsW1ShotsTests", "SettingsRS5Round2Tests",
    "NotchPullHitGateTests", "NotchCompactNoteRTLTests",
    "NotchThresholdMotionTests", "NotchTabMotionTests", "DictionaryDisclosureStateTests",
    "LegacySubtitleParityTests",
}
# Balance the two long history/focus fixtures with offscreen rendering tests.
RENDER = {
    "NotchHistoryCategoriesTests", "SettingsRowActionFocusTests", "SettingsGeneralPaneShotsTests",
    "NotchPaneInkTests", "NotchGlyphRepaintN12Tests", "NotchWingTravelTests",
    "TranscribingRippleTests", "NotchLeftInkRuleTests", "NotchGripPaintTests",
    "TeleprompterControlGeometryTests", "TranscriptionNotchTrackTShotsTests",
    "DictationShortcutAlignmentTests", "SettingsSidebarAccessibilityTests",
    "SettingsRS5BuildTests", "NotchRealGeometryTests", "VoiceBarSymbolTests",
}
# Paced microphone, private recorder socket and kept takes under a fresh directory.
# Press capture also uses fixture-local history, vocabulary, bindings and pasteboard.
RECORDER = {"PressRecorderTests", "PressCaptureTests"}

# A test's own print() is buffered, so its flush can end mid-line right before XCTest's line.
# Both patterns therefore match anywhere in a line.
RESULT = re.compile(r"Test Case '-\[([\w.]+) (\w+)\]' (passed|skipped|failed) ")


def partition(cases, *, hook=False):
    groups = {"notch": [], "settings": [], "render": []}
    # Keep local pushes at four concurrent XCTest processes.
    if not hook:
        groups["recorder"] = []
    groups["rest"] = []
    for case in cases:
        target, name = case.split("/")[0].split(".")
        group = "rest"
        if target == "VoiceBarUITests":
            if name in NOTCH:
                group = "notch"
            elif name in SETTINGS:
                group = "settings"
            elif name in RENDER:
                group = "render"
        elif not hook and target == "VoiceBarTests" and name in RECORDER:
            group = "recorder"
        groups[group].append(case)
    return groups


def run(cases, execute, *, hook=False):
    if len(set(cases)) != len(cases) or any(not re.fullmatch(r"\w+\.\w+/\w+", c) for c in cases):
        print("Duplicate or unsupported test in SwiftPM discovery")
        return 1
    groups = partition(cases, hook=hook)
    if not all(groups.values()):
        print("empty group:", [name for name, group in groups.items() if not group])
        return 1

    def timed(name, group):
        start = time.monotonic()
        code, output = execute(name, group)
        return code, output, time.monotonic() - start

    problems = []
    failures = []
    with ThreadPoolExecutor(max_workers=len(groups)) as pool:
        jobs = {name: pool.submit(timed, name, group) for name, group in groups.items()}
        for name, job in jobs.items():
            try:
                code, output, elapsed = job.result()
            except Exception as error:
                problems.append(f"{name} could not run: {error}")
                continue
            expected = Counter(groups[name])
            actual = Counter()
            for cls, method, outcome in RESULT.findall(output):
                case = f"{cls}/{method}"
                actual[case] += 1
                if outcome == "failed":
                    failures.append("failed " + case)
            print(f"{name}: listed {len(expected)}, finished {sum(actual.values())}, "
                  f"exit {code}, {elapsed:.1f}s", flush=True)
            if code:
                problems.append(f"{name} exited {code}")
            for case in (expected - actual).elements():
                problems.append("missing " + case)
            for case in (actual - expected).elements():
                problems.append("extra " + case)
    print(f"Swift XCTest summary ({len(cases)} listed)")
    for problem in problems + failures:
        print(problem)
    return int(bool(problems or failures))


SILENCE = 600
START = re.compile(r"Test Case '-\[([\w.]+) (\w+)\]' started")


def stream(name, command, hook=False):
    last = "none"
    output = []
    pending = b""
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          start_new_session=not hook) as child:
        deadline = time.monotonic() + SILENCE
        while True:
            remaining = max(0, deadline - time.monotonic())
            if not select.select([child.stdout], [], [], remaining)[0]:
                break
            chunk = os.read(child.stdout.fileno(), 65536)
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop() if chunk else b""
            for raw in lines:
                line = raw.decode(errors="replace")
                if match := START.search(line):
                    last = "/".join(match.groups())
                if line:
                    print(f"[{name}] {line}", flush=True)
                output.append(line)
            if not chunk:
                try:
                    return child.wait(timeout=max(0, deadline - time.monotonic())), "\n".join(output)
                except subprocess.TimeoutExpired:
                    break
            deadline = time.monotonic() + SILENCE
        print(f"[{name}] silent for {SILENCE}s, last started: {last}", flush=True)
        if hook:
            abort_hook()
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        return 1, "\n".join(output)


def abort_hook(*_):
    # Only after setsid: this group contains just this runner and its tools.
    os.killpg(os.getpid(), signal.SIGKILL)


def hook_session(parent, run_dir):
    os.setsid()
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, abort_hook)

    def watch():
        stop = run_dir / "swift-stop"
        while os.getppid() == parent and run_dir.is_dir() and not stop.exists():
            time.sleep(0.1)
        abort_hook()

    # Bash cannot trap SIGKILL. Do not leave a detached XCTest running on
    # loss of either the shell or its supervisor-owned run directory.
    # The runner itself can also be killed. Stay inside the private group
    # until reparented, then clear any survivors. Never signal a saved PID.
    guard = subprocess.Popen(["python3", "-B", "-c", """
import os, signal, sys, time
if os.getpgrp() != int(sys.argv[1]):
    sys.exit(1)
print("ready", flush=True)
while os.getppid() == os.getpgrp():
    time.sleep(0.1)
os.killpg(os.getpgrp(), signal.SIGKILL)
""", str(os.getpid())], stdout=subprocess.PIPE)
    if guard.stdout.readline() != b"ready\n":
        raise SystemExit("Swift cleanup guard did not start")
    threading.Thread(target=watch, daemon=True).start()
    return guard


def by_bundle(directory, cases):
    """Swift 6.4 builds one bundle per test target; older tools build one for the package."""
    targets = {}
    for case in cases:
        targets.setdefault(case.split(".")[0], []).append(case)
    chosen = [(directory / f"{target}.xctest", part) for target, part in targets.items()]
    package = directory / "VoiceBarPackageTests.xctest"
    if package.is_dir():
        # Another Swift version's build is still in this folder, and which one is current is unknown.
        if old := [bundle.name for bundle, _ in chosen if bundle.is_dir()]:
            raise SystemExit(f"Two kinds of XCTest bundle in {directory}: {package.name} and "
                             f"{', '.join(old)}. Clear this build folder, then run again")
        chosen = [(package, cases)]
    for bundle, _ in chosen:
        if not bundle.is_dir():
            raise SystemExit(f"Missing XCTest bundle {bundle}")
    return chosen


def main(hook=False):
    paths = ["--package-path", "flow-bar"]
    if hook:
        root = Path(__file__).resolve().parents[1]
        paths = [f"--scratch-path={root}/.build.noindex/swift",
                 "--package-path", str(root / "flow-bar")]
        status = subprocess.call(["swift", "build", *paths, "--build-tests"])
        if status:
            print(f"[fail] swift build exited {status}")
            return 1
        print("[pass] swift build\n\n== XCTest ==", flush=True)
    cases = subprocess.check_output(
        ["swift", "test", *paths, "list", *(["--skip-build"] if hook else [])], text=True
    ).splitlines()
    directory = subprocess.check_output(
        ["swift", "build", *paths, "--show-bin-path"], text=True
    ).strip()
    by_bundle(Path(directory), cases)  # A missing bundle ends the run before any test starts.

    def execute(name, group):
        code, output = 0, []
        for bundle, chosen in by_bundle(Path(directory), group):
            part, text = stream(name, ["xcrun", "xctest", "-XCTest", ",".join(chosen), str(bundle)], hook)
            code = code or part
            output.append(text)
        return code, "\n".join(output)

    return run(cases, execute, hook=hook)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--hook"]:
        guardian = hook_session(int(sys.argv[2]), Path(sys.argv[3]))
        raise SystemExit(main(hook=True))
    raise SystemExit(main())
