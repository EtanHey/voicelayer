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
 * a 48 kHz piece (resampled by the assembler) must stay clean. The unmodified path must be clean.
 *
 * VOICELAYER_GLITCH_CAPTURE_OUT keeps the artifacts (a `.noindex` directory); nothing is played.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { frozenPieceSource, runCapture, type Injection } from "./narration-glitch-capture";
import { TEST_TMP } from "./setup/test-tmp";

const DETECTOR = new URL("./narration-glitch-detector.py", import.meta.url).pathname;

/** A Python with numpy + scipy (the E1 detector's stack), or undefined. */
function scipyPython(): string | undefined {
  for (const candidate of [process.env.VOICELAYER_GLITCH_PYTHON, "python3"].filter(Boolean) as string[]) {
    const probe = Bun.spawnSync([candidate, "-I", "-c", "import numpy, scipy"], { env: process.env, stdout: "ignore", stderr: "ignore" });
    if (probe.exitCode === 0) return candidate;
  }
  return undefined;
}

const python = scipyPython();
const ffmpeg = Bun.which("ffmpeg");
const ready = !!python && !!ffmpeg;
if (!ready) console.warn(`[narration-glitch] SKIPPED: ${!ffmpeg ? "ffmpeg" : "python3 with numpy+scipy"} unavailable`);

function detect(out?: string): any {
  const run = Bun.spawnSync([python!, "-I", DETECTOR, ...(out ? [out] : ["--selftest"])], { env: process.env, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`detector failed: ${run.stderr.toString().slice(-600)}`);
  return JSON.parse(run.stdout.toString());
}

async function capture(injection: Injection, plain = true) {
  const keep = process.env.VOICELAYER_GLITCH_CAPTURE_OUT;
  const out = join(keep || join(TEST_TMP, "narration-glitch"), injection);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const manifest = await runCapture({ out, injection, plain });
  const verdict = detect(out);
  if (process.env.VOICELAYER_GLITCH_VERBOSE) console.log(JSON.stringify({ injection, summary: verdict.summary, plan: verdict.plan }));
  return { manifest, verdict, out };
}

describe.skipIf(!ready)("w8 narration glitch capture (model-free)", () => {
  it("the E1 detector control holds: clean 0, injected 3/3 within 2 samples", () => {
    const { selftest } = detect();
    expect(selftest.clean).toEqual([]);
    expect(selftest.injected).toHaveLength(3);
    expect(selftest.pass).toBe(true);
  });

  it("the unmodified path is clean at every stage", async () => {
    const { manifest, verdict } = await capture("none");
    // The read exercises what the glitch reports describe: a long structured clone read with split pieces.
    expect(manifest.plan.structured).toBe(true);
    expect(manifest.plan.chunks).toBeGreaterThanOrEqual(20);
    expect(manifest.plan.multiPieceSegments).toBeGreaterThanOrEqual(1);
    expect(verdict.summary.seams).toBeGreaterThanOrEqual(3);
    const failures = [
      ...verdict.requests.flatMap((r: any) => r.failures.map((f: string) => `${r.id}: ${f}`)),
      ...verdict.prosody_chunks.flatMap((c: any) => c.failures.map((f: string) => `chunk ${c.index}: ${f}`)),
    ];
    expect(failures).toEqual([]);
  }, 300_000);

  for (const injection of ["phase-flip", "zero-24ms", "dup-chirp", "drop-chirp"] as const) {
    it(`an injected ${injection} at a piece seam is caught`, async () => {
      const { verdict } = await capture(injection, false);
      const injected = verdict.requests.filter((r: any) => r.injection === injection);
      expect(injected).toHaveLength(1);
      expect(injected[0].failures.length).toBeGreaterThan(0);
      expect(verdict.summary.clean_request_failures).toBe(0);
    }, 300_000);
  }

  // Model arm: real clone takes frozen by scripts/narration-glitch-model-arm.py, through the same stages.
  const frozen = process.env.VOICELAYER_GLITCH_FROZEN;
  it.skipIf(!frozen)("frozen real clone takes through the same stages (model arm; reports, never plays)", async () => {
    const take = Number(process.env.VOICELAYER_GLITCH_FROZEN_TAKE ?? "0");
    const out = join(process.env.VOICELAYER_GLITCH_CAPTURE_OUT || join(TEST_TMP, "narration-glitch"), `frozen-t${take}`);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const manifest = await runCapture({ out, pieceSource: frozenPieceSource(frozen!, take) });
    const verdict = detect(out);
    const real = verdict.requests.filter((r: any) => !manifest.requests.find(m => m.id === r.id)?.ideal);
    console.log(JSON.stringify({ take, realRequests: real.length, summary: verdict.summary,
      realFailures: real.flatMap((r: any) => r.failures.map((f: string) => `${r.id}: ${f}`)) }));
    expect(real.length).toBeGreaterThan(0);
  }, 900_000);

  it("a 48 kHz piece, resampled by the assembler, stays clean (control)", async () => {
    const { verdict } = await capture("rate-48k", false);
    const injected = verdict.requests.filter((r: any) => r.injection === "rate-48k");
    expect(injected).toHaveLength(1);
    expect(injected[0].failures).toEqual([]);
  }, 300_000);
});
