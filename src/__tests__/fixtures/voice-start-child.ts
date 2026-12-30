// Fresh module state for each stdio client, cold device cache and filesystem fault.
import { spyOn } from "bun:test";
import * as fs from "fs";
import { join, dirname } from "path";

const [role, dir] = process.argv.slice(2);
const run = process.env.VOICELAYER_TEST_RUN_ROOT;
if (!run || process.env.VOICELAYER_TEST_ISOLATED !== "1" || dirname(dir) !== run ||
    process.env.VOICELAYER_TEST_REAL_MIC?.trim() === "1") throw Error("isolated fixture required");
const rec = join(dir, "mock-rec");
Object.assign(process.env, {
  VOICELAYER_TMP_ROOT: dir, VOICELAYER_STATE_DIR: join(dir, "state"),
  QA_VOICE_RECORDINGS_DIR: join(dir, "recordings"),
  VOICELAYER_TEST_FAKE_REC: "1", VOICELAYER_TEST_FAKE_REC_BIN: rec,
});
for (const sub of ["state", "recordings"]) fs.mkdirSync(join(dir, sub), { recursive: true });
const { LOCK_FILE } = await import("../../paths");
if (dirname(LOCK_FILE) !== dir) throw Error("unexpected booking root");

async function booking() {
  const { bookVoiceSession, releaseVoiceSession } = await import("../../session-booking");
  const control = bookVoiceSession("control");
  if (control.lock?.sessionId !== "control") throw Error("initial booking failed");
  releaseVoiceSession();
  const write = fs.writeFileSync;
  let injected = false;
  const fault = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    // Exercise both the original path write and the exclusive descriptor write.
    const receipt = typeof file === "number" ? fs.lstatSync(LOCK_FILE, { throwIfNoEntry: false }) : undefined;
    const opened = typeof file === "number" && receipt ? fs.fstatSync(file) : undefined;
    if (!injected && (file === LOCK_FILE ||
        (receipt && opened && opened.dev === receipt.dev && opened.ino === receipt.ino))) {
      write(file, role === "empty" ? "" : '{"pid":', options);
      injected = true;
      throw Object.assign(Error("synthetic disk full"), { code: "ENOSPC" });
    }
    write(file, data, options);
  });
  let refused = false;
  try { refused = !bookVoiceSession("first").success; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error;
    refused = true;
  } finally { fault.mockRestore(); }
  releaseVoiceSession();
  const next = bookVoiceSession("second");
  releaseVoiceSession();
  return { injected, refused, owner: next.lock?.sessionId, success: next.success };
}

async function idleLegacyClient() {
  const tts = await import("../../tts");
  const input = await import("../../input");
  const booking = await import("../../session-booking");
  const speak = spyOn(tts, "speak").mockImplementation(async text => {
    return { playbackId: "fixture", displayText: text, engine: "edge-tts", voice: "fixture",
      audioArtifact: { bytes: new Uint8Array([1]), format: "mp3" } };
  });
  const capture = spyOn(input, "waitForInput").mockResolvedValue("synthetic answer");
  const { runVoiceAskTurn } = await import("../../handlers");
  try {
    const result = await runVoiceAskTurn({ args: { message: "Synthetic question?" } });
    if (result.kind !== "answered" || !booking.isVoiceBooked().ownedByUs) throw Error("expected idle booking");
    fs.writeFileSync(join(dir, "idle"), "");
    const deadline = performance.now() + 7000;
    while (!fs.existsSync(join(dir, "finish"))) {
      if (performance.now() >= deadline) throw Error("idle barrier expired");
      await Bun.sleep(5);
    }
    if (!booking.isVoiceBooked().ownedByUs) throw Error("legacy booking was removed");
    return { kind: result.kind, prompts: speak.mock.calls.length, captures: capture.mock.calls.length };
  } finally { booking.releaseVoiceSession(); }
}

async function f5() {
  const input = await import("../../input");
  const { hasF5Capture } = await import("../../tts");
  const { finishSyntheticCapture, settleRecordingJobs } = await import("../setup/recording-jobs-fixture");
  const capture = spyOn(input, "waitForInput").mockImplementation(() =>
    finishSyntheticCapture(async () => "synthetic dictation"));
  const { handleSocketCommand } = await import("../../socket-handlers");
  const ack = await handleSocketCommand({ cmd: "record", press_to_talk: true });
  await settleRecordingJobs(hasF5Capture);
  if (!ack || ack.type !== "ack") throw Error("missing record acknowledgement");
  return { outcome: ack.outcome, captures: capture.mock.calls.length };
}

async function probe() {
  // The stub also self-terminates if the cold synchronous probe ignores its budget.
  fs.writeFileSync(rec, `#!/bin/sh
[ "$*" = "-n trim 0 0" ] || exit 2
printf x >> "$0.seen"
${role === "stall" ? "exec /bin/sleep 4" : "echo 'Sample Rate : 48000' >&2"}
`, { mode: 0o700 });
  const vad = await import("../../vad");
  const audio = await import("../../audio-utils");
  const input = await import("../../input");
  const stop = Error("end fixture before model or capture");
  const reset = spyOn(vad, "resetVAD").mockRejectedValue(stop);
  const detect = spyOn(audio, "detectNativeInputFormat");
  audio.resetNativeInputFormatCache();
  const start = performance.now();
  try { await input.recordToBuffer(500); }
  catch (error) { if (error !== stop) throw error; }
  if (!reset.mock.calls.length) throw Error("never reached the post-probe boundary");
  const elapsed = performance.now() - start;
  return { elapsed, seen: fs.readFileSync(rec + ".seen", "utf8"), format: detect.mock.results[0]?.value };
}

const result = role === "empty" || role === "partial" ? await booking()
  : role === "fast" || role === "stall" ? await probe()
  : role === "holder" ? await idleLegacyClient() : await f5();
fs.writeFileSync(join(dir, role + ".json"), JSON.stringify(result));
