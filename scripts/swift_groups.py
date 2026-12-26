"""Build and discover once with SwiftPM, then run disjoint XCTest selections."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import re
import select
import signal
import subprocess
import time

# Only move audited, offscreen UI fixtures out of the default process. Keep
# socket/port, global defaults, general pasteboard and window ownership tests
# together there. Snapshot recording is off in CI. New classes default to rest.
NOTCH = {
    "NotchSurfaceHostedFlowTests", "NotchHistoryCategoriesTests",
    "PasteFeedbackLayoutTests", "WingLayoutX4Tests", "TeleprompterPauseNeverSeeksTests",
    "VoiceBarHoverHysteresisTests", "TeleprompterLazyScrollTests",
}
SETTINGS = {
    "SettingsDrawerLaneS3Tests", "SettingsPolishS5Tests", "SettingsRowActionFocusTests",
    "SpeechDrawerTrackSSnapshotTests", "SettingsGeneralPaneShotsTests", "EtanQA0510Tests",
    "SettingsDrawerLaneSLayoutTests", "DictionaryNotchTrackDShotsTests",
    "SettingsDrawerLaneSSnapshotTests", "SettingsTranscriptionPaneTests",
    "DictionaryRowRhythmTests", "NotchSettingsW1ShotsTests", "SettingsRS5Round2Tests",
    "NotchPullHitGateTests", "NotchCompactNoteRTLTests",
    "NotchThresholdMotionTests", "NotchTabMotionTests", "DictionaryDisclosureStateTests",
    "LegacySubtitleParityTests",
}
# A test's own print() is buffered, so its flush can end mid-line right before XCTest's line.
# Both patterns therefore match anywhere in a line.
RESULT = re.compile(r"Test Case '-\[([\w.]+) (\w+)\]' (passed|skipped|failed) ")


def partition(cases):
    groups = {"notch": [], "settings": [], "rest": []}
    for case in cases:
        target, name = case.split("/")[0].split(".")
        group = "rest"
        if target == "VoiceBarUITests":
            if name in NOTCH:
                group = "notch"
            elif name in SETTINGS:
                group = "settings"
        groups[group].append(case)
    return groups


def run(cases, execute):
    if len(set(cases)) != len(cases) or any(not re.fullmatch(r"\w+\.\w+/\w+", c) for c in cases):
        print("Duplicate or unsupported test in SwiftPM discovery")
        return 1
    groups = partition(cases)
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


def stream(name, command):
    last = "none"
    output = []
    pending = b""
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          start_new_session=True) as child:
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
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        return 1, "\n".join(output)


def main():
    cases = subprocess.check_output(
        ["swift", "test", "--package-path", "flow-bar", "list"], text=True
    ).splitlines()
    directory = subprocess.check_output(
        ["swift", "build", "--package-path", "flow-bar", "--show-bin-path"], text=True
    ).strip()
    bundle = Path(directory) / "VoiceBarPackageTests.xctest"
    if not bundle.is_dir():
        raise SystemExit(f"Missing XCTest bundle {bundle}")

    def execute(name, group):
        return stream(name, ["xcrun", "xctest", "-XCTest", ",".join(group), str(bundle)])

    return run(cases, execute)


if __name__ == "__main__":
    raise SystemExit(main())
