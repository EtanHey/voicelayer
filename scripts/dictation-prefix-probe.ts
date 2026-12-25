import { appendFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import type { RequestUsage } from "./dictation-stats";

export interface Probe {
  fixed: boolean;
  delay: number;
}

// Run only inside the isolated worker. Time just release to polish completion
// on a fresh, listening server. No recognizer or audio in this probe.
export async function coldProbe(probe: Probe, directory: string, usage: () => Promise<RequestUsage[]>) {
  const { warmPolishEndpoint, polishTranscriptionText } = await import("../src/stt-polish");
  const { processingEnv } = await import("../src/processing-settings");
  const env = { ...processingEnv(), QA_VOICE_STT_POLISH: "on",
    VOICELAYER_STT_POLISH_WARM_PREFIX: probe.fixed ? "1" : "0" };
  async function release(label: string, text: string, delay: number, surface: "voice_ask" | "dictation" = "dictation") {
    const load1 = loadavg()[0];
    const start = performance.now();
    const warm = warmPolishEndpoint(env);
    await Bun.sleep(delay);
    const released = performance.now();
    const result = await polishTranscriptionText({ surface, rawText: text, cleanedText: text, env });
    const ms = performance.now() - released;
    const row = { ...probe, label, load1, releaseMs: released - start, ms, warm: await warm,
      status: result.status, text: result.text, requests: await usage() };
    appendFileSync(join(directory, "probe.jsonl"), JSON.stringify(row) + "\n");
    console.log(label, probe.fixed, delay, row.warm.status, row.status, Math.round(ms), row.requests);
  }
  const first = "Please move the design review to Thursday after lunch.";
  await release("cold", first, probe.delay);
  if (probe.fixed && probe.delay === 3000) {
    await release("repeat", "Can you send me the notes from our last call?", 500);
    await release("retry", "This was what did the mischief so far as the running away was concerned.", 500);
    await release("after-retry", first, 500);
    await release("ask", "Save the first draft before you edit the second paragraph.", 500, "voice_ask");
    await release("after-ask", first, 500);
  }
}
