"""Stand-ins for the dry mode of bench-release-to-text.ts: no model, no audio work, known answers.

`recognizer MANIFEST` speaks the stdio protocol of src/parakeet-worker.py and answers with the clip's
published text (the clip closest in length). `polish` is an HTTP server that repeats the cleaned text
it was sent. Both sleep a fixed time, DRY_MS, so a dry run can show that an arm's setting reached its
own process.
"""
import http.server
import json
import os
from pathlib import Path
import sys
import threading
import time
import wave

DELAY = float(os.environ.get("DRY_MS", "20")) / 1000


def recognizer(manifest):
    clips = json.loads(Path(manifest).read_text())
    for line in sys.stdin:
        request = json.loads(line)
        value = {"ready": True, "protocol": 1, "pid": os.getpid()}
        if request["op"] == "transcribe":
            path = Path(request["audio_path"])
            with wave.open(str(path), "rb") as wav:
                frames = wav.getnframes()
            time.sleep(DELAY)
            # The product passes its own copy, without the clip's name and perhaps with its end cut.
            words = min(clips, key=lambda clip: abs(clip["seconds"] - frames / 16000))["reference"].split()
            step = frames / 16000 / len(words)
            value = {"text": " ".join(words), "complete": True, "input_frames": frames, "covered_frames": frames,
                     "sample_rate": 16000, "last_token_end_s": frames / 16000, "inference_s": DELAY, "language": None,
                     "raw_token_times": [{"start": i * step, "end": (i + 1) * step, "text": " " + word}
                                         for i, word in enumerate(words)],
                     "attemptEvidence": {"status": "RETURNED", "inputPath": str(path), "decodeCoverage": "FULL_INPUT",
                                         "tail": "UNKNOWN", "timesValid": True}}
        print(json.dumps({"id": request["id"], "ok": True, **value}), flush=True)
        if request["op"] == "shutdown":
            return


class Polish(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.answer({"status": "ok", "data": []})

    def do_POST(self):
        credential = os.environ.get("VOICELAYER_POLISH_CREDENTIAL")
        if not credential or self.headers.get("Authorization") != "Bearer " + credential:
            self.send_error(403)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        time.sleep(DELAY)
        cleaned = request["messages"][-1]["content"].split("VoiceLayer cleaned text to fix:")[-1].strip() or "."
        self.answer({"choices": [{"message": {"content": cleaned}, "finish_reason": "stop"}],
                     "usage": {"prompt_tokens": 1, "completion_tokens": 1}})

    def answer(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def watch_parent(pid):
    while os.getppid() == pid:
        time.sleep(0.5)
    os._exit(0)


if __name__ == "__main__":
    threading.Thread(target=watch_parent, args=(os.getppid(),), daemon=True).start()
    if sys.argv[1] == "recognizer":
        recognizer(sys.argv[2])
    else:
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), Polish).serve_forever()
