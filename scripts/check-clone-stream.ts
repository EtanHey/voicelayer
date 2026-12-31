/**
 * Check captured clone streams against the contract's validators.
 *
 *   bun scripts/check-clone-stream.ts CAPTURE.json...
 *
 * A capture is {requestStartMs, requestId, clientDisconnected?, events: [{line, atMs}]}. Prints one
 * JSON line per file; exits 1 if any stream breaks the grammar. Deadline breaches are printed, not
 * fatal: they depend on how fast the host is.
 */
import { readFileSync } from "node:fs";
import { validateStream, validateTimedStream } from "../src/streaming/contract";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: bun scripts/check-clone-stream.ts CAPTURE.json...");
  process.exit(2);
}
let broken = false;
for (const file of files) {
  const { events, ...options } = JSON.parse(readFileSync(file, "utf8"));
  const grammar = validateStream(events.map((event: { line: string }) => event.line), options);
  const timed = validateTimedStream(events, options);
  if (grammar.errors.length > 0) broken = true;
  console.log(JSON.stringify({
    file,
    grammarErrors: grammar.errors,
    deadlineErrors: timed.errors.filter((error) => !grammar.errors.includes(error)),
    startAfterMs: timed.startAfterMs,
    maxGapMs: timed.maxGapMs,
    firstAudioAfterMs: timed.firstAudioAfterMs,
    firstAudioClock: timed.firstAudioClock,
  }));
}
process.exit(broken ? 1 : 0);
