/**
 * voicelayer-w8: the audible narration glitch, captured without a model or a speaker.
 *
 * A synthetic clone engine (continuous tone + unique chirps, encoded with the clone daemon's exact MP3 argv) feeds
 * the real narration path: piece split, ffmpeg piece assembly, prosody decode/splice/encode, and the plain-prose
 * chunker. narration-glitch-detector.py judges every stage with the 2.4.13 E1 click detector (unchanged) and the
 * w8 gates (seam step, chirp order/loss/duplication, silence inside tone, span drift, encode identity).
 *
 * Controls: the detector's own clean/injected check (0 and 3/3), and product-shaped faults injected at the first
 * piece seam (opposite-phase cut at a crest, a 24 ms hole, a duplicated and a deleted chirp) must each be caught;
 * a 48 kHz piece (resampled by the assembler) must stay clean. The default run uses in-memory controls and one
 * short clean capture. VOICELAYER_GLITCH_FULL=1 runs the full diagnostic matrix.
 *
 * VOICELAYER_GLITCH_CAPTURE_OUT keeps artifacts in a fresh child of an existing directory under a `.noindex`
 * path component. Nothing is played.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { frozenPieceSource, runCapture, type Injection } from "./narration-glitch-capture";

const DETECTOR = new URL("./narration-glitch-detector.py", import.meta.url).pathname;

/** A Python with numpy + scipy (the E1 detector's stack), or undefined. */
function scipyPython(): string | undefined {
  for (const candidate of [process.env.VOICELAYER_GLITCH_PYTHON, "python3"]) {
    if (!candidate) continue;
    const executable = candidate.includes(sep) ? resolve(candidate) : Bun.which(candidate);
    if (!executable || !existsSync(executable)) continue;
    try {
      const probe = Bun.spawnSync([executable, "-I", "-c", "import numpy, scipy"], {
        env: process.env, stdout: "ignore", stderr: "ignore",
      });
      if (probe.exitCode === 0) return executable;
    } catch {
      // An unlaunchable candidate should not prevent trying the next executable.
    }
  }
  return undefined;
}

const python = scipyPython();
const missing = [!python && "Python with NumPy and SciPy", !Bun.which("ffmpeg") && "FFmpeg"].filter(Boolean);
const ready = missing.length === 0;
const full = process.env.VOICELAYER_GLITCH_FULL === "1";
if (!ready) {
  const reason = `${missing.join(" and ")} unavailable`;
  if (process.env.VOICELAYER_TEST_REQUIRE_GLITCH_DEPS === "1") {
    throw new Error(`[narration-glitch] REQUIRED: ${reason}`);
  }
  console.warn(`[narration-glitch] SKIPPED: ${reason}`);
}

function detect(out?: string): any {
  const run = Bun.spawnSync([python!, "-I", DETECTOR, ...(out ? [out] : ["--selftest"])], { env: process.env, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`detector failed: ${run.stderr.toString().slice(-600)}`);
  return JSON.parse(run.stdout.toString());
}

function captureOutput(label: string): string {
  const runRoot = process.env.VOICELAYER_TEST_RUN_ROOT;
  if (!runRoot || process.env.VOICELAYER_TEST_ISOLATED !== "1") {
    throw new Error("Narration capture requires the isolated test preload");
  }
  const keep = process.env.VOICELAYER_GLITCH_CAPTURE_OUT;
  const root = realpathSync(keep || runRoot);
  if (keep && !root.split(sep).some(component => component.endsWith(".noindex"))) {
    throw new Error("VOICELAYER_GLITCH_CAPTURE_OUT must resolve under a .noindex path component");
  }
  return mkdtempSync(join(root, `narration-glitch-${label}-`));
}

async function capture(injection: Injection, plain = true) {
  const out = captureOutput(injection);
  const manifest = await runCapture({
    out, injection, plain, sections: full ? 8 : 2, rates: full ? [1.5, 2] : [],
  });
  const verdict = detect(out);
  if (process.env.VOICELAYER_GLITCH_VERBOSE) console.log(JSON.stringify({ injection, summary: verdict.summary, plan: verdict.plan }));
  return { manifest, verdict };
}

describe.skipIf(!ready)("w8 narration glitch capture (model-free)", () => {
  let controls: ReturnType<typeof detect>;
  const detectorControls = () => controls ??= detect();

  it("the E1 detector control holds: clean 0, injected 3/3 within 2 samples", () => {
    const { selftest } = detectorControls();
    expect(selftest.clean).toEqual([]);
    expect(selftest.injected).toHaveLength(3);
    expect(selftest.pass).toBe(true);
  });

  it("the silence gate catches an off-frame 5 ms hole", () => {
    expect(detectorControls().gate_controls.off_frame_hole).toContainEqual(expect.stringMatching(/^silence 5\.0 ms inside tone/));
  });

  it("the span gate catches a 3 ms boundary drift on a 10 s request", () => {
    expect(detectorControls().gate_controls.boundary_drift).toContain("span drift 72 samples");
  });

  it("the clean capture reports no request or prosody chunk failures", async () => {
    const { manifest, verdict } = await capture("none");
    // The read exercises what the glitch reports describe: a long structured clone read with split pieces.
    expect(manifest.plan.structured).toBe(true);
    expect(manifest.plan.chunks).toBeGreaterThan(1);
    expect(manifest.plan.multiPieceSegments).toBeGreaterThanOrEqual(1);
    expect(verdict.summary.seams).toBeGreaterThanOrEqual(3);
    const failures = [
      ...verdict.requests.flatMap((r: any) => r.failures.map((f: string) => `${r.id}: ${f}`)),
      ...verdict.prosody_chunks.flatMap((c: any) => c.failures.map((f: string) => `chunk ${c.index}: ${f}`)),
    ];
    expect(failures).toEqual([]);
  }, 300_000);

  for (const injection of ["phase-flip", "zero-24ms", "dup-chirp", "drop-chirp"] as const) {
    it.skipIf(!full)(`an injected ${injection} at a piece seam is caught`, async () => {
      const { verdict } = await capture(injection, false);
      const injected = verdict.requests.filter((r: any) => r.injection === injection);
      expect(injected).toHaveLength(1);
      expect(injected[0].failures.length).toBeGreaterThan(0);
      expect(verdict.summary.clean_request_failures).toBe(0);
    }, 300_000);
  }

  // Model arm: real clone takes frozen by scripts/narration-glitch-model-arm.py, through the same stages.
  const frozen = process.env.VOICELAYER_GLITCH_FROZEN;
  it.skipIf(!full || !frozen)("frozen real clone takes through the same stages (model arm; reports, never plays)", async () => {
    const take = Number(process.env.VOICELAYER_GLITCH_FROZEN_TAKE ?? "0");
    const out = captureOutput(`frozen-t${take}`);
    const manifest = await runCapture({ out, pieceSource: frozenPieceSource(frozen!, take) });
    const verdict = detect(out);
    const real = verdict.requests.filter((r: any) => !manifest.requests.find(m => m.id === r.id)?.ideal);
    console.log(JSON.stringify({ take, realRequests: real.length, summary: verdict.summary,
      realFailures: real.flatMap((r: any) => r.failures.map((f: string) => `${r.id}: ${f}`)) }));
    expect(real.length).toBeGreaterThan(0);
  }, 900_000);

  it.skipIf(!full)("a 48 kHz piece, resampled by the assembler, stays clean (control)", async () => {
    const { verdict } = await capture("rate-48k", false);
    const injected = verdict.requests.filter((r: any) => r.injection === "rate-48k");
    expect(injected).toHaveLength(1);
    expect(injected[0].failures).toEqual([]);
  }, 300_000);
});
