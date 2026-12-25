import json
import os
import sys
import re
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from graph_retention import done_with


def check_admission(run, runner):
    timeout = "/opt/homebrew/bin/gtimeout" if sys.platform == "darwin" else "timeout"
    cases = []
    for line in (run / "QueueAdmissionFixed.dot").read_text().splitlines():
        node = re.match(r'(-?\d+) \[label="((?:\\.|[^"\\])*)"', line)
        if not node:
            continue
        label = json.loads('"' + node[2] + '"')
        event = re.search(r'\bevent = "(\w+)"', label)[1]
        step = int(re.search(r"\bsteps = (\d+)", label)[1])
        if not ((event == "selection" and step >= 2) or (event in {"stop", "f5"} and step == 3)):
            continue
        cases.append(dict(afterPlaying=int(re.search(r"\bplaying = (\d+)", label)[1]),
                          afterPending=[int(n) for n in re.findall(r"\d+", re.search(r"\bpending = <<(.*?)>>", label)[1])],
                          preempted="preempted = TRUE" in label, playing=int(re.search(r"\bbeforePlaying = (\d+)", label)[1]),
                          pending=[int(n) for n in re.findall(r"\d+", re.search(r"\bbeforePending = <<(.*?)>>", label)[1])],
                          suspended="wasSuspended = TRUE" in label,
                          selected=int(re.search(r"\bselected = (\d+)", label)[1]),
                          event=re.search(r'\bevent = "(\w+)"', label)[1],
                          decision=re.search(r'\bdecision = "(\w+)"', label)[1]))
    done_with(run, "QueueAdmissionFixed")
    assert any(row["preempted"] and len(row["pending"]) == 2 for row in cases)
    assert cases and {row["event"] for row in cases} == {"selection", "stop", "f5"}
    # Lane B (Etan 2026-11-08): the same selection as the read is a hint now, never Next; read_next stays the button's.
    assert {row["decision"] for row in cases} == {"stop", "hint", "speak_text"}
    assert any(row["event"] == "selection" and row["decision"] == "hint" and row["selected"] == row["playing"] for row in cases)
    assert any(len(row["pending"]) == 2 and row["selected"] not in [row["playing"], *row["pending"]] for row in cases)
    assert any(row["playing"] == 5 and row["event"] == "selection" and row["decision"] == "hint" and not row["preempted"] and not row["suspended"] for row in cases)
    path = run / "admission.json"
    path.write_text(json.dumps(cases))
    status = runner.run([timeout, "-s", "KILL", "900", "swift", "test", "--package-path", "flow-bar",
                         "--scratch-path", ".build.noindex/swift", "--filter", "ReadQueueTests.testModelAdmissionCasesDriveRealVoiceState|SocketServerTests.testQueueAdmissionSocketBoundary"],
                        run / "swift-admission.log", 900, cwd=Path(__file__).resolve().parents[2],
                        env={**os.environ, "VOICELAYER_ADMISSION_CASES": str(path), "VOICELAYER_ADMISSION_WIRE": str(run / "wire.ndjson")})
    output = (run / "swift-admission.log").read_text()
    print(output, flush=True)
    assert status == 0 and f"Replayed {len(cases) * 4} TLC cases" in output, "Real Swift admission diverged"
    status = runner.run([timeout, "-s", "KILL", "900", "bun", "test", "src/__tests__/selection-admission.test.ts"],
                        run / "wire-conformance.log", 900, cwd=Path(__file__).resolve().parents[2],
                        env={**os.environ, "VOICELAYER_ADMISSION_WIRE": str(run / "wire.ndjson"), "VOICELAYER_ADMISSION_CASES": str(path)})
    print((run / "wire-conformance.log").read_text(), flush=True)
    assert status == 0, "Swift socket commands diverged at daemon boundary"
