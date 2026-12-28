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

# Class ownership by total group count (3, 4, 5, 6). Keep related renderers
# together. Only audited VoiceBarUITests may leave rest. The assignments use
# class times from CI runs 52149340725, 52072987949 and 52067975893.
#    local     GitHub      8–11 cores   12+ cores   classes
SCHEDULE = (
    ("notch", "notch", "notch", "notch", {
        "NotchSurfaceHostedFlowTests",
    }),
    ("notch", "notch", "layout", "layout", {
        "NotchHistoryCategoriesTests",
    }),
    ("notch", "layout", "layout", "layout", {
        "PasteFeedbackLayoutTests", "WingLayoutX4Tests",
    }),
    ("notch", "layout", "layout", "controls", {
        "TeleprompterPauseNeverSeeksTests", "VoiceBarHoverHysteresisTests", "TeleprompterLazyScrollTests",
    }),
    ("settings", "settings", "settings", "settings", {
        "SettingsDrawerLaneS3Tests", "SettingsDrawerLaneSLayoutTests", "SettingsDrawerLaneSSnapshotTests",
    }),
    ("settings", "settings", "settings", "settings", {
        "SettingsPolishS5Tests", "SettingsRS5Round2Tests", "DictionaryDisclosureStateTests",
    }),
    ("rest", "settings", "settings", "settings", {
        "DictationShortcutAlignmentTests",
    }),
    ("settings", "settings", "controls", "controls", {
        "SettingsRowActionFocusTests", "DictionaryRowRhythmTests",
    }),
    ("rest", "settings", "controls", "controls", {
        "SettingsSidebarAccessibilityTests",
    }),
    ("settings", "layout", "controls", "layout", {
        "SpeechDrawerTrackSSnapshotTests", "DictionaryNotchTrackDShotsTests",
    }),
    ("rest", "layout", "controls", "layout", {
        "TranscriptionNotchTrackTShotsTests", "SpeechThresholdLayoutTests",
    }),
    ("settings", "settings", "settings", "paint", {
        "SettingsGeneralPaneShotsTests", "SettingsTranscriptionPaneTests", "NotchSettingsW1ShotsTests",
    }),
    ("settings", "layout", "controls", "controls", {
        "EtanQA0510Tests", "NotchCompactNoteRTLTests", "LegacySubtitleParityTests",
    }),
    ("settings", "notch", "notch", "paint", {
        "NotchPullHitGateTests", "NotchThresholdMotionTests", "NotchTabMotionTests",
    }),
    ("rest", "notch", "notch", "paint", {
        "VoiceBarPanelHitGateTests",
    }),
    ("rest", "layout", "controls", "paint", {
        "Tip2PausedTooltipTests", "TeleprompterControlGeometryTests", "TeleprompterFollowL3Tests",
        "NotchIconButtonTooltipTests", "QueueBadgeL3Tests",
        "NotchGlyphRepaintN12Tests", "NotchLeftInkRuleTests", "NotchPaneInkTests", "NotchGlyphNoEdgeTests",
        "NotchWingTravelTests", "TranscribingRippleTests", "NotchGripPaintTests", "NotchRealGeometryTests",
    }),
    ("rest", "settings", "controls", "settings", {
        "SettingsSpeechHistoryTests", "DictionaryActionCapAlignmentTests", "SettingsRowAnatomyTests",
    }),
)
KEEPALIVE = "VoiceBarUITests.VoiceStateRecoveryTests/testLiveMCPTranscriptionSurvivesThirtySeconds"


def group_count(environ, cores):
    if environ.get("GITHUB_ACTIONS") == "true":
        return 4
    # The hook's existing 0 disables grouping, 1 keeps the original three.
    if environ.get("VOICELAYER_SWIFT_GROUPS") != "auto" or not cores or cores < 8:
        return 3
    return 6 if cores >= 12 else 5


# A test's own print() is buffered, so its flush can end mid-line right before XCTest's line.
# Both patterns therefore match anywhere in a line.
RESULT = re.compile(r"Test Case '-\[([\w.]+) (\w+)\]' (passed|skipped|failed) ")


def partition(cases, count=3):
    owners = {cls: row[count - 3] for row in SCHEDULE for cls in row[-1]}
    groups = {"notch": [], "settings": [], "rest": []}
    for case in cases:
        target, name = case.split("/")[0].split(".")
        group = owners.get(name, "rest") if target == "VoiceBarUITests" else "rest"
        groups.setdefault(group, []).append(case)
    return groups


def run(cases, execute, count=3):
    if len(set(cases)) != len(cases) or any(not re.fullmatch(r"\w+\.\w+/\w+", c) for c in cases):
        print("Duplicate or unsupported test in SwiftPM discovery")
        return 1
    groups = partition(cases, count)
    if not all(groups.values()):
        print("empty group:", [name for name, group in groups.items() if not group])
        return 1

    def timed(name, group):
        start = time.monotonic()
        # XCTest can reorder selectors, and SwiftPM can emit multiple bundles.
        # A separate invocation in the same worker guarantees first position.
        selections = [group]
        if KEEPALIVE in group:
            selections = [[KEEPALIVE], [case for case in group if case != KEEPALIVE]]
        results = [(part, *execute(name, part)) for part in selections if part]
        return results, time.monotonic() - start

    problems = []
    failures = []
    with ThreadPoolExecutor(max_workers=len(groups)) as pool:
        jobs = {name: pool.submit(timed, name, group) for name, group in groups.items()}
        for name, job in jobs.items():
            try:
                results, elapsed = job.result()
            except Exception as error:
                problems.append(f"{name} could not run: {error}")
                continue
            code = finished = 0
            for part, status, output in results:
                code = code or status
                expected = Counter(part)
                actual = Counter()
                for cls, method, outcome in RESULT.findall(output):
                    case = f"{cls}/{method}"
                    actual[case] += 1
                    if outcome == "failed":
                        failures.append("failed " + case)
                finished += sum(actual.values())
                for case in (expected - actual).elements():
                    problems.append("missing " + case)
                for case in (actual - expected).elements():
                    problems.append("extra " + case)
            print(f"{name}: listed {len(groups[name])}, finished {finished}, "
                  f"exit {code}, {elapsed:.1f}s", flush=True)
            if code:
                problems.append(f"{name} exited {code}")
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

    return run(cases, execute, group_count(os.environ, os.cpu_count()))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--hook"]:
        guardian = hook_session(int(sys.argv[2]), Path(sys.argv[3]))
        raise SystemExit(main(hook=True))
    raise SystemExit(main())
