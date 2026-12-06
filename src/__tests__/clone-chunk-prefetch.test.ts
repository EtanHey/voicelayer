import { describe, expect, it } from "bun:test";
import { splitClonePieces } from "../narration/engines";
import { projectSpeakableText } from "../speakable-text";
import { chunkTextForLongRead } from "../tts";
import { runLongRead } from "../tts/long-read";
import { planProsody } from "../tts/prosody";
import { createProsodyRead, PROSODY_SAMPLE_RATE, type ProsodyReadEngine } from "../tts/prosody-read";
import { projectStructuredSpeech } from "../tts/structured-speech";

class Clock {
  now = 0;
  timers: { at: number; fire(): void }[] = [];
  sleep(ms: number) { return new Promise<void>(fire => this.timers.push({ at: this.now + ms, fire })); }
  async flush() { for (let i = 0; i < 200; i++) await Promise.resolve(); }
  async until<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    for (;;) {
      await this.flush();
      if (settled) return promise;
      this.timers.sort((a, b) => a.at - b.at);
      const timer = this.timers.shift();
      if (!timer) throw new Error("No scheduled work");
      this.now = timer.at; timer.fire();
    }
  }
}

const prose = "A short opening has enough words to read. " + "The next sentence explains the implementation and its verification with enough detail to require another chunk. ".repeat(8);
const structured = "## Status\n\n1. Keep the service running while the backup is verified.\n2. Open the review page and copy the results into the report.\n3. Check the changes and save the complete verification record.";
const gapFree = "The first sentence has enough words to cover the following request without a playback stop. " + "The next sentence is short enough to finish before the audio ends.";
const letters = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

const releaseNotes = "## Release notes\n\n**Fixed:** the pill no longer jumps.\n\n1. First item.\n2. Second item.\n";

describe("R-GAPS audible clone pauses with Qwen request overhead", () => {
  for (const speed of [1, 1.25])
  for (const msPerChar of [30, 48])
  for (const playbackMsPerChar of [50, 65])
  for (const selection of [false, true])
  it(`Release notes preserves planned audible gaps (${msPerChar}ms/char, ${playbackMsPerChar}ms audio/char, ${speed}x, selection=${selection})`, async () => {
    const clock = new Clock(), controller = new AbortController();
    const structure = selection ? projectStructuredSpeech(releaseNotes) : undefined;
    const readText = structure?.speechText ?? releaseNotes;
    const plan = planProsody({ readText, projection: projectSpeakableText(readText, [], "clone"),
      structure, engine: "clone", listNumbers: "inline", concurrency: 1 });
    const files = new Map<string, Float32Array>(), heard: { start: number; end: number }[] = [], requested: string[] = [];
    let serial = 0, active = 0, peak = 0;
    const engine: ProsodyReadEngine = {
      async synthesize(segment, signal) {
        requested.push(segment.text);
        active++; peak = Math.max(peak, active);
        try { await clock.sleep(300 + segment.text.length * msPerChar); signal.throwIfAborted(); }
        finally { active--; }
        const pcm = new Float32Array(Math.round(segment.text.length * playbackMsPerChar / speed * 24));
        for (let i = 0; i < pcm.length; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * i / 48);
        const audioFile = `segment-${serial++}`;
        files.set(audioFile, pcm);
        return { audioFile, durationMs: pcm.length / 24, words: [] };
      },
      async decode(file) {
        await clock.sleep(50);
        const pcm = files.get(file); if (!pcm) throw new Error("Missing audio"); return pcm;
      },
      async encode(pcm) {
        await clock.sleep(40);
        const file = `chunk-${serial++}`; files.set(file, pcm); return file;
      },
      unlink(file) { files.delete(file); },
    };
    const read = createProsodyRead(plan, engine, controller.signal, 1, { overlapDecode: true, playbackLookahead: 2 });
    try {
      await clock.until(runLongRead(plan.chunks.map(chunk => chunk.text), "release-notes", controller.signal, {
        synthesize: async (_text, index) => { const chunk = await read.chunk(index); return { ...chunk, wordBoundaries: chunk.words }; },
        play(chunk, _text, info) {
          read.chunkAdmitted(info.chunk_index);
          if (info.chunk_index === 0) read.firstAudioStarted(chunk.audioFile);
          const pcm = files.get(chunk.audioFile);
          if (!pcm) throw new Error("Missing playback audio");
          const first = pcm.findIndex(sample => Math.abs(sample) > 0.008);
          let last = pcm.length - 1;
          while (last > first && Math.abs(pcm[last]) <= 0.008) last--;
          heard.push({ start: clock.now + first / 24, end: clock.now + (last + 1) / 24 });
          return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() =>
            ({ status: "completed" as const, stopped_at_ms: chunk.durationMs })) };
        },
        async saveHistory(audio, info) { expect(audio).toHaveLength(plan.chunks.length); expect(letters(info.text)).toBe(letters(readText)); },
        dispose(chunk) { engine.unlink(chunk.audioFile); },
      }, 2));
      const gaps = heard.slice(1).map((current, i) => Math.round(current.start - heard[i].end));
      const planned = plan.segments.slice(0, -1).map(segment => segment.pauseMs);
      const baselineFirstAudio = 300 + plan.segments[0].text.length * msPerChar;
      console.info(JSON.stringify({ kind: "release-notes-audible", speed, msPerChar, playbackMsPerChar, selection, planned, gaps,
        firstAudioMs: heard[0].start, mainFirstAudioMs: baselineFirstAudio }));
      expect(planned).toEqual([1000, 320, 1000, 450]);
      expect(requested).toEqual(plan.segments.map(segment => segment.text));
      expect(heard).toHaveLength(plan.segments.length);
      expect(heard[0].start).toBeLessThanOrEqual(baselineFirstAudio * 1.1);
      expect(peak).toBe(1);
      for (const [index, gap] of gaps.entries()) expect(Math.abs(gap - planned[index])).toBeLessThanOrEqual(150);
    } finally { controller.abort(); await clock.until(read.close()); }
    expect(files.size).toBe(0);
  });
});

// The E1 selection's first two chunks are a 100-character word run and the 40-character
// remainder of its paragraph. The following paragraph spans two chunks on main.
// Use neutral tokens with the same boundary geometry and retain only measured timings.
const neutralWords = (lengths: number[]) => lengths.map(length => "x".repeat(length)).join(" ");
const e1Opening = neutralWords([2, 7, 3, 8, 6, 2, 6, 3, 3, 8, 4, 3, 6, 2, 2, 3, 4, 5, 5]);
const e1Second = neutralWords([4, 3, 5, 7, 4, 3, 8]) + ".";
const e1NextParagraph = neutralWords([2, 3, 1, 5, 9, 2, 4, 2]) + " and " +
  neutralWords([5, 1, 8, 2, 3, 6, 2, 5, 4, 5, 5, 7, 8, 3, 8, 2, 8, 3, 7, 7]) + ".";

describe("M1 E1 clone startup timing at a zero-gap seam", () => {
  for (const [capture, measured] of [
    ["audible", { synthesisMs: [5831, 4085, 8028, 2768], audioMs: [6822, 2868, 8352, 1862] }],
    ["muted", { synthesisMs: [9644, 4199, 9880, 3158], audioMs: [6902, 2781, 9302, 1931] }],
  ] as const) {
    it(`preserves the words and honors the opening budget in the ${capture} replay`, async () => {
      const clock = new Clock(), signal = new AbortController().signal;
      const structure = projectStructuredSpeech(`${e1Opening} ${e1Second}\n\n${e1NextParagraph}`);
      const readText = structure.speechText;
      const speakableText = projectSpeakableText(readText, [], "clone");
      const plan = planProsody({ readText, structure, projection: speakableText,
        engine: "clone", listNumbers: "inline", concurrency: 1, prebuffer: true });
      const texts = plan.chunks.map(chunk => chunk.text);
      const ready: number[] = [], starts: number[] = [], ends: number[] = [];
      const chars = plan.segments.map(segment => segment.text.length);
      const requests = plan.segments.map(segment => splitClonePieces(segment.text).length);
      const originalChars = [100, 40, 142, 15];
      const originalRequests = [1, 1, 2, 1];
      const scale = originalChars.reduce((sum, length) => sum + length, 0) / chars.reduce((sum, length) => sum + length, 0);
      let cursor = 0;

      await clock.until(runLongRead(texts, "m1-e1", signal, {
        cloneBuffer: { chars, requests, speed: 1, now: () => clock.now, sleep: ms => clock.sleep(ms) },
        async synthesize(_text, index) {
          const end = cursor + chars[index] * scale;
          let baseline = 0, workMs = requests[index] * 1200, audioMs = 0;
          for (const [i, length] of originalChars.entries()) {
            const overlap = Math.max(0, Math.min(end, baseline + length) - Math.max(cursor, baseline));
            workMs += overlap / length * (measured.synthesisMs[i] - originalRequests[i] * 1200);
            audioMs += overlap / length * measured.audioMs[i];
            baseline += length;
          }
          cursor = end;
          await clock.sleep(workMs);
          ready[index] = clock.now;
          return { audioFile: String(index), durationMs: audioMs, wordBoundaries: [] };
        },
        play(chunk, _text, info) {
          starts[info.chunk_index] = clock.now;
          return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() => {
            ends[info.chunk_index] = clock.now;
            return { status: "completed" as const, stopped_at_ms: chunk.durationMs };
          }) };
        },
        async saveHistory() {},
        dispose() {},
      }, 2));

      expect(texts.flatMap(text => text.split(/\s+/u))).toEqual(readText.trim().split(/\s+/u));
      expect(starts[0]).toBeLessThan(measured.synthesisMs[0] + 100);
      expect(starts[0]).toBeLessThanOrEqual(Math.max(ready[0], 6000));
      expect(ends).toHaveLength(texts.length);
      const deltas = ready.slice(1).map((next, index) => Math.round(next - ends[index]));
      console.info(JSON.stringify({ capture, chunks: texts.map(text => text.length), firstAudioMs: starts[0], deltas }));
      if (capture === "muted") {
        expect(ready[0]).toBeGreaterThan(6000);
        expect(starts[0]).toBe(ready[0]);
      }
    });
  }
});

describe("S2 F3 clone startup and sequential prefetch", () => {
  it("keeps the opening heading separate in a long list", () => {
    const text = "## A\n" + "- Go\n".repeat(100);
    const plan = planProsody({ readText: text, projection: projectSpeakableText(text, [], "clone"), engine: "clone", listNumbers: "inline" });
    expect(plan.chunks[0].end).toBe(1);
    expect(plan.chunks.slice(1).every(chunk => chunk.end - chunk.first === 1)).toBe(true);
  });
  for (const speed of [1, 1.25])
  for (const msPerChar of [30, 48])
  for (const text of ["A short read with no need for another request.", prose, gapFree,
    "A short opening has enough words to read. " + "word ".repeat(160),
    "A short opening has enough words to read. " + "word  ".repeat(100),
    "A short opening has enough words to read. " + "The  next\t sentence keeps all of its words and spacing. ".repeat(8)])
  it(`plain clone limits startup and prefetches serially (${text.length} chars, ${msPerChar}ms/char, ${speed}x)`, async () => {
    const clock = new Clock();
    const texts = chunkTextForLongRead(text, "clone", speed, true);
    const starts: number[] = [], ends: number[] = [], requests: [number, number][] = [];
    await clock.until(runLongRead(texts, "plain-clone", new AbortController().signal, {
      cloneBuffer: { chars: texts.map(text => text.length), speed, now: () => clock.now, sleep: ms => clock.sleep(ms) },
      synthesize: async (text, index) => {
        const start = clock.now; await clock.sleep(text.length * msPerChar);
        requests.push([start, clock.now]);
        return { audioFile: String(index), durationMs: text.length * 65 / speed, wordBoundaries: [] };
      },
      play: chunk => {
        starts.push(clock.now);
        return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() => {
          ends.push(clock.now); return { status: "completed" as const, stopped_at_ms: chunk.durationMs };
        }) };
      },
      saveHistory: async (audio, info) => {
        expect(letters(info.text)).toBe(letters(text)); expect(audio).toHaveLength(texts.length);
      },
      dispose() {},
    }, 2));
    expect(letters(texts.join(" "))).toBe(letters(text));
    expect(texts.flatMap(text => text.split(/\s+/))).toEqual(chunkTextForLongRead(text).flatMap(text => text.split(/\s+/)));
    expect(texts[0].length).toBeLessThanOrEqual(80);
    expect(starts[0]).toBeGreaterThanOrEqual(requests[0][1]);
    if (texts.length === 1) expect(starts[0]).toBe(requests[0][1]);
    // This fast synthetic engine clears every seam at 1×. At the faster rate
    // the 5.9-second cap can leave a short startup wait even in this fixture.
    const maxGap = Math.max(0, ...starts.slice(1).map((start, i) => start - ends[i]));
    expect(maxGap).toBeLessThanOrEqual(speed === 1.25 && msPerChar === 48 ? 500 : 0);
    if (requests.length > 1) expect(requests[1][0]).toBe(requests[0][1]);
    expect(requests.slice(1).every(([start], i) => start >= requests[i][1])).toBe(true);
    console.info(JSON.stringify({ kind: "plain", speed, chars: text.length, msPerChar, firstAudioMs: starts[0],
      mainFirstAudioMs: chunkTextForLongRead(text)[0].length * msPerChar, maxGapMs: Math.max(0, ...starts.slice(1).map((start, i) => start - ends[i])) }));
  });

  for (const speed of [1, 1.25])
  for (const msPerChar of [30, 48])
  for (const text of [structured, "## A\n- One\n- Two\n- Three", "## A\n" + "word ".repeat(100) + "done."])
  it(`structured clone prebuffers without a playback gap (${text.length} chars, ${msPerChar}ms/char, ${speed}x)`, async () => {
    const clock = new Clock(), controller = new AbortController();
    const plan = planProsody({ readText: text, projection: projectSpeakableText(text, [], "clone"),
      engine: "clone", listNumbers: "inline", concurrency: 1, prebuffer: true });
    const files = new Map<string, Float32Array>(), requests: [number, number][] = [];
    let serial = 0, active = 0, peak = 0;
    const engine: ProsodyReadEngine = {
      async synthesize(segment, signal) {
        active++; peak = Math.max(peak, active); const start = clock.now;
        await clock.sleep(segment.text.length * msPerChar); active--; signal.throwIfAborted(); requests.push([start, clock.now]);
        const audioFile = `segment-${serial++}`;
        const pcm = new Float32Array(Math.round(segment.text.length * 65 / speed * 24));
        for (let i = 0; i < pcm.length; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * i / 48);
        files.set(audioFile, pcm);
        return { audioFile, durationMs: pcm.length / 24, words: [{ text: segment.text, offset_ms: 0, duration_ms: pcm.length / 24 }] };
      },
      async decode(file) { await clock.sleep(50); const pcm = files.get(file); if (!pcm) throw new Error("Missing audio"); return pcm; },
      async encode(pcm) { const file = `chunk-${serial++}`; files.set(file, pcm); return file; },
      unlink(file) { files.delete(file); },
    };
    const read = createProsodyRead(plan, engine, controller.signal, 1, { overlapDecode: true, prebuffer: true });
    const starts: number[] = [], ends: number[] = [];
    try {
      await clock.until(runLongRead(plan.chunks.map(chunk => chunk.text), "structured-clone", controller.signal, {
        cloneBuffer: { chars: plan.segments.map(segment => segment.text.length), speed, now: () => clock.now, sleep: ms => clock.sleep(ms) },
        synthesize: async (_text, index) => {
          const chunk = await read.chunk(index);
          return { ...chunk, wordBoundaries: chunk.words };
        },
        play: (chunk, _text, info) => {
          starts.push(clock.now);
          read.chunkAdmitted(info.chunk_index);
          if (info.chunk_index === 0) read.firstAudioStarted(chunk.audioFile);
          const pcm = files.get(chunk.audioFile)!;
          expect(chunk.durationMs).toBe(pcm.length * 1000 / PROSODY_SAMPLE_RATE);
          if (info.chunk_index === 0 && plan.chunks[0].end > 1) {
            const speechMs = plan.segments.slice(0, plan.chunks[0].end).reduce((ms, segment) => ms + segment.text.length * 65, 0);
            expect(chunk.durationMs - speechMs).toBeGreaterThanOrEqual(plan.segments[0].pauseMs - 1);
          }
          return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() => {
            ends.push(clock.now); return { status: "completed" as const, stopped_at_ms: chunk.durationMs };
          }) };
        },
        saveHistory: async (audio, info) => {
          expect(letters(info.text)).toBe(letters(text)); expect(audio).toHaveLength(plan.chunks.length);
        },
        dispose(chunk) { engine.unlink(chunk.audioFile); },
      }, 2));
      const baseline = planProsody({ readText: text, projection: projectSpeakableText(text, [], "clone"), listNumbers: "inline" });
      expect(plan.segments[0].text.length).toBeLessThanOrEqual(80);
      expect(plan.chunks[0].end).toBe(1);
      expect(starts[0]).toBeGreaterThanOrEqual(requests[0][1]);
      expect(starts.length).toBeGreaterThan(1);
      expect(Math.max(...starts.slice(1).map((start, i) => start - ends[i]))).toBe(0);
      expect(peak).toBe(1);
      expect(requests[1][0]).toBe(requests[0][1]);
      expect(requests.slice(1, 3).every(([start], i) => start === requests[i][1])).toBe(true);
      expect(requests.slice(1).every(([start], i) => start >= requests[i][1])).toBe(true);
      console.info(JSON.stringify({ kind: "structured", speed, chars: text.length, msPerChar, firstAudioMs: starts[0],
        mainFirstAudioMs: baseline.segments[0].text.length * msPerChar, maxGapMs: Math.max(0, ...starts.slice(1).map((start, i) => start - ends[i])) }));
    } finally { controller.abort(); await clock.until(read.close()); }
    expect(files.size).toBe(0);
  });
});

// E1 M1 audible trace in order: spoken characters, callback ms, decoded
// file ms and T28 request count. The test carries measurements, no source text.
const measuredRead = [
  [100, 5831, 6864, 1], [40, 4085, 2868, 1], [142, 8028, 8352, 2], [15, 2768, 1862, 1],
  [147, 7499, 9331, 2], [161, 10210, 13277, 2], [160, 9010, 10838, 2], [156, 7796, 11126, 2],
  [151, 8642, 8926, 2], [156, 8814, 9956, 2], [137, 8185, 8926, 2], [156, 8748, 10474, 2],
  [169, 9788, 12071, 2], [151, 7670, 8511, 2], [147, 12371, 10819, 2], [148, 9461, 10496, 2],
  [147, 9194, 11442, 2], [125, 7366, 7718, 2], [130, 8064, 8889, 2], [142, 7481, 8079, 2],
  [163, 13571, 13210, 2], [136, 8895, 8941, 2], [135, 6929, 8814, 2], [133, 7531, 7999, 2],
  [152, 9445, 9643, 3], [145, 8676, 10020, 2], [137, 8762, 7986, 2], [147, 9239, 10703, 2],
  [130, 7908, 7950, 2], [134, 8333, 8832, 2], [162, 10786, 12466, 2], [138, 6632, 6518, 2],
] as const;
const measuredChars = measuredRead.reduce((total, [chars]) => total + chars, 0);
const overheadMs = 1200;
const neutralSentences = measuredRead.map(([chars]) => {
  const count = Math.ceil(chars / 7);
  const lengths = Array.from({ length: count }, (_, index) =>
    Math.floor(chars * (index + 1) / count) - Math.floor(chars * index / count) - 1);
  return neutralWords(lengths) + ".";
});

function measuredSpan(start: number, end: number) {
  let rowStart = 0, variableWorkMs = 0, audioMs = 0;
  for (const [chars, work, audio, pieces] of measuredRead) {
    const overlap = Math.max(0, Math.min(end, rowStart + chars) - Math.max(start, rowStart));
    variableWorkMs += overlap / chars * (work - pieces * overheadMs);
    audioMs += overlap / chars * audio;
    rowStart += chars;
  }
  return { variableWorkMs, audioMs };
}

describe("Full-read clone buffering against the M1 trace", () => {
  for (const form of ["plain", "structured", "heading-first"] as const)
  for (const speed of [1, 1.1, 1.25, 1.5, 2])
  for (const arm of speed === 1 ? ["E1 callbacks", "62 ms/char", "75 ms/char"] : ["E1 callbacks", "75 ms/char"])
  it(`r2c planner ${form} at ${speed}× keeps its words and bounded startup (${arm})`, async () => {
    const clock = new Clock();
    const body = neutralSentences.join(form === "plain" ? " " : "\n\n");
    const source = form === "heading-first" ? `## Timing evidence overview\n\n${body}` : body;
    const structure = projectStructuredSpeech(source);
    const readText = structure.speechText;
    const speakable = projectSpeakableText(readText, [], "clone");
    const plan = form === "plain" ? undefined
      : planProsody({ readText, structure, projection: speakable, engine: "clone", listNumbers: "inline", prebuffer: true });
    const texts = plan?.chunks.map(chunk => chunk.text) ?? chunkTextForLongRead(readText, "clone", speed, true);
    const utterances = plan?.segments.map(segment => segment.text) ?? texts;
    const chars = utterances.map(text => text.length);
    const requests = utterances.map(text => splitClonePieces(text).length);
    const scale = measuredChars / chars.reduce((sum, length) => sum + length, 0);
    const readyAt: number[] = [], playedUntil: number[] = [], startedAt: number[] = [];
    let firstAudioMs: number | undefined;
    let cursor = 0;

    expect(texts.length).toBeGreaterThanOrEqual(20);
    expect(texts.length).toBeLessThanOrEqual(measuredRead.length * 2);
    expect(utterances.flatMap(text => splitClonePieces(text)).every(piece => piece.trim().split(/\s+/u).length > 1)).toBe(true);
    expect(texts.flatMap(text => text.split(/\s+/u))).toEqual(readText.trim().split(/\s+/u));
    expect(utterances.flatMap(text => splitClonePieces(text).flatMap(piece => piece.trim().split(/\s+/u))))
      .toEqual(utterances.join(" ").trim().split(/\s+/u));

    await clock.until(runLongRead(texts, "trace-replay", new AbortController().signal, {
      cloneBuffer: { chars, requests, speed, now: () => clock.now, sleep: ms => clock.sleep(ms) },
      async synthesize(_text, index) {
        const end = cursor + chars[index] * scale;
        const measured = measuredSpan(cursor, end);
        cursor = end;
        const fixedWorkMs = requests[index] * overheadMs;
        const traceWorkMs = measured.variableWorkMs + fixedWorkMs;
        const workMs = arm === "62 ms/char" ? chars[index] * scale * variable62 + fixedWorkMs
          : arm === "75 ms/char" ? Math.max(chars[index] * 75, traceWorkMs) : traceWorkMs;
        await clock.sleep(workMs);
        readyAt[index] = clock.now;
        return { audioFile: String(index), durationMs: measured.audioMs / speed, wordBoundaries: [] };
      },
      play(chunk, _text, info) {
        firstAudioMs ??= clock.now;
        startedAt[info.chunk_index] = clock.now;
        playedUntil[info.chunk_index] = clock.now + chunk.durationMs;
        return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() =>
          ({ status: "completed" as const, stopped_at_ms: chunk.durationMs })) };
      },
      async saveHistory() {},
      dispose() {},
    }, 2));

    expect(playedUntil).toHaveLength(texts.length);
    const worstMs = Math.max(...readyAt.slice(1).map((readyMs, i) => readyMs - playedUntil[i]));
    const buffered = readyAt.filter(readyMs => readyMs <= firstAudioMs!).length;
    const waits = startedAt.flatMap((start, index) => index > 0 && start - playedUntil[index - 1] > 0.01
      ? [{ index, ms: Math.round(start - playedUntil[index - 1]) }] : []);
    console.info(JSON.stringify({ form, speed, arm, chunks: texts.length, buffered, firstAudioMs, worstMs, waits }));
    expect(firstAudioMs).toBeLessThanOrEqual(Math.max(readyAt[0], 6000));
    expect(firstAudioMs).toBeGreaterThanOrEqual(readyAt[0]);
    if (speed === 1 && arm !== "75 ms/char") expect(waits.filter(wait => wait.index > 3)).toEqual([]);
  });
});

it("r2c plays the buffered opening before surfacing a later synthesis error", async () => {
  const clock = new Clock();
  const failure = new Error("body synthesis failed");
  const played: number[] = [], disposed: number[] = [];
  const result = runLongRead(["Opening chunk", "Body chunk"], "reserve-error", new AbortController().signal, {
    cloneBuffer: { chars: [76, 125], speed: 1, now: () => clock.now, sleep: ms => clock.sleep(ms) },
    async synthesize(_text, index) {
      await clock.sleep(1000);
      if (index === 1) throw failure;
      return { audioFile: "opening", durationMs: 500, wordBoundaries: [] };
    },
    play(chunk, _text, info) {
      played.push(info.chunk_index);
      return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() =>
        ({ status: "completed" as const, stopped_at_ms: chunk.durationMs })) };
    },
    async saveHistory(audio) { expect(audio.map(item => item.text)).toEqual(["Opening chunk"]); },
    dispose(_chunk, index) { disposed.push(index); },
  });
  await expect(clock.until(result)).rejects.toBe(failure);
  expect(played).toEqual([0]);
  expect(disposed).toEqual([0]);
});

// The offline E1 ramp receipt, represented only by its request geometry.
const rampChars = [76, 64, 96, 123, 142, 158, 183, 177, 186, 195, 183, 169, 200, 186, 192, 186, 167, 163, 186, 165, 197, 189, 146, 151, 182, 197, 138];
const rampRequests = rampChars.map((_, index) => index < 4 ? 1 : 2);
const traceRequests = measuredRead.reduce((sum, [, , , count]) => sum + count, 0);
const variable62 = (measuredChars * 62 - traceRequests * overheadMs) / measuredChars;

describe("r2b six-second clone startup", () => {
  for (const structured of [false, true])
  it(`limits the planned opening at 62 ms/char (structured=${structured})`, async () => {
    const clock = new Clock();
    const source = `${e1Opening} ${e1Second}${structured ? "\n\n" : " "}${e1NextParagraph}`;
    const structure = projectStructuredSpeech(source);
    const readText = structure.speechText;
    const speakableText = projectSpeakableText(readText, [], "clone");
    const texts = structured ? planProsody({ readText, projection: speakableText, structure, engine: "clone", prebuffer: true })
      .chunks.map(chunk => chunk.text) : chunkTextForLongRead(readText, "clone", 1, true);
    const chars = texts.map(text => text.length);
    const cloneBuffer = { chars, speed: 1, now: () => clock.now, sleep: (ms: number) => clock.sleep(ms) };
    let firstAudioMs: number | undefined;
    await clock.until(runLongRead(texts, "r2b-planned-opening", new AbortController().signal, {
      cloneBuffer,
      async synthesize(_text, index) {
        await clock.sleep(chars[index] * 62);
        return { audioFile: String(index), durationMs: chars[index] * 65, wordBoundaries: [] };
      },
      play(chunk) {
        firstAudioMs ??= clock.now;
        return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() =>
          ({ status: "completed" as const, stopped_at_ms: chunk.durationMs })) };
      },
      async saveHistory() {},
      dispose() {},
    }, 2));
    expect(firstAudioMs).toBeLessThanOrEqual(6000);
    expect(texts.flatMap(text => text.split(/\s+/u))).toEqual(readText.trim().split(/\s+/u));
  });

  for (const speed of [1, 1.25])
  for (const arm of ["trace", "62 ms/char", "75 ms/char"] as const)
  it(`meets the opening deadline at ${speed}× (${arm})`, async () => {
    const clock = new Clock();
    const chars = rampChars;
    const requests = rampRequests;
    const scale = measuredChars / chars.reduce((sum, length) => sum + length, 0);
    let cursor = 0;
    const ready: number[] = [], starts: number[] = [], ends: number[] = [];
    const cloneBuffer = { chars, requests, speed, now: () => clock.now, sleep: (ms: number) => clock.sleep(ms) };
    await clock.until(runLongRead(chars.map(length => "x".repeat(length)), "r2b", new AbortController().signal, {
      cloneBuffer,
      async synthesize(_text, index) {
        const end = cursor + chars[index] * scale;
        const measured = measuredSpan(cursor, end);
        cursor = end;
        const overhead = requests[index] * overheadMs;
        const trace = measured.variableWorkMs + overhead;
        const work = arm === "trace" ? trace : arm === "62 ms/char"
          ? chars[index] * scale * variable62 + overhead : Math.max(trace, chars[index] * 75);
        await clock.sleep(work);
        ready[index] = clock.now;
        return { audioFile: String(index), durationMs: measured.audioMs / speed, wordBoundaries: [] };
      },
      play(chunk, _text, info) {
        starts[info.chunk_index] = clock.now;
        return { started: Promise.resolve(true), exited: clock.sleep(chunk.durationMs).then(() => {
          ends[info.chunk_index] = clock.now;
          return { status: "completed" as const, stopped_at_ms: chunk.durationMs };
        }) };
      },
      async saveHistory() {},
      dispose() {},
    }, 2));

    expect(ends).toHaveLength(chars.length);
    const waits = starts.flatMap((start, index) => index > 0 && start - ends[index - 1] > 0.01
      ? [{ index, ms: Math.round(start - ends[index - 1]) }] : []);
    console.info(JSON.stringify({ arm, speed, firstAudioMs: starts[0], waits }));
    expect(starts[0]).toBeLessThanOrEqual(6000);
    expect(starts[0]).toBeGreaterThanOrEqual(ready[0]);
    if (speed === 1 && arm !== "75 ms/char") expect(waits.filter(wait => wait.index > 3)).toEqual([]);
  });
});
