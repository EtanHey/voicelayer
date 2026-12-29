import { useFixtureEdgePython } from "./setup/edge-python";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import * as qwen from "../tts/qwen3";
import * as cloneTiming from "../tts/clone-timing";
import * as prosodyPolicy from "../tts/prosody";
import * as binaries from "../resolve-binary";
import * as socket from "../socket-client";
import * as recording from "../recording-state";
import { beginSpeechArchive, flushSpeechArchives } from "../speech-archive-live";
import { projectSpeakableText } from "../speakable-text";
import { awaitCurrentPlayback, chunkTextForLongRead, loadHistory, playAudioNonBlocking, resyncPlayback, speakLongRead, stopPlayback } from "../tts";
import { NativeReadPlayer } from "../tts/native-read-player";
import { TTS_HISTORY_FILE } from "../paths";
import { planProsody } from "../tts/prosody";
import { projectStructuredSpeech } from "../tts/structured-speech";
import { normalizedSpeechHash } from "../speech-identity";
import { fixtureBarrier, fixtureCheckpoint } from "./long-read-fixture-barriers";
import { TEST_TMP } from "./setup/test-tmp";

useFixtureEdgePython();

/** PROSODY (b): structured edge reads synthesize planned utterances and splice later chunks;
 * plain prose is untouched. Every child (edge synth, ffmpeg, player) is a fake. */
describe("prosody long reads (fake engine, decoder and player children)", () => {
  const originalSpawn = Bun.spawn, originalSpawnSync = Bun.spawnSync;
  let synths: { argv: string[]; media: string }[], encodes: string[], decodes: string[], players: { argv: string[]; synthCount: number; encodeCount: number; decodeCount: number }[];
  let spies: ReturnType<typeof spyOn>[], events: any[], handles: { done: Promise<void> }[];
  let holdAfter: number;
  let holdTail = false, pendingTail = 0, releaseTails: (() => void)[] = [];
  let releaseHeld: (() => void)[];

  beforeEach(() => {
    synths = []; encodes = []; decodes = []; players = []; spies = []; events = []; handles = []; holdAfter = Infinity; releaseHeld = [];
    holdTail = false; pendingTail = 0; releaseTails = [];
    try { unlinkSync(TTS_HISTORY_FILE); } catch {}
    spies.push(spyOn(socket, "broadcast").mockImplementation((event) => events.push(structuredClone(event))));
    spies.push(spyOn(recording, "getEffectiveRecordingState").mockReturnValue("idle"));
    Bun.spawnSync = ((argv: string[]) => {
      if (argv[0] === "which") return { exitCode: 0, stdout: Buffer.from(argv[1]), stderr: Buffer.alloc(0) };
      return { exitCode: ["ffprobe", "ffmpeg"].includes(argv[0]) ? 0 : 1, stdout: Buffer.from(argv[0] === "ffprobe" ? "1\n" : ""), stderr: Buffer.alloc(0) };
    }) as any;
    Bun.spawn = ((argv: string[]) => {
      if (argv[1] === "-version") return { pid: 1, exited: Promise.resolve(0), kill() {} };
      if (argv[0] === "which") return { pid: 2, exited: Promise.resolve(0), stdout: new Blob(["ffmpeg"]).stream(), kill() {} };
      if (argv.some((arg) => arg.startsWith("--text="))) {
        const media = argv.find((arg) => arg.startsWith("--write-media="))!.slice(14);
        const metadata = argv.find((arg) => arg.startsWith("--write-metadata="))!.slice(17);
        const spoken = argv.find((arg) => arg.startsWith("--text="))!.slice(7);
        writeFileSync(media, "fake audio");
        writeFileSync(metadata, spoken.split(/\s+/).map((text, i) => JSON.stringify({ text, offset: (1000 + i * 3000) * 1000, duration: 3000 * 1000 })).join("\n"));
        synths.push({ argv, media });
        let release!: () => void;
        const exited = synths.length > holdAfter ? new Promise<number>((r) => { release = () => r(143); releaseHeld.push(release); }) : Promise.resolve(0);
        return { pid: 100 + synths.length, exited, kill: () => release?.() };
      }
      if (argv.some((arg) => /ffmpeg$/.test(arg)) || argv[0] === "ffmpeg") {
        if (argv.includes("pipe:0")) {
          encodes.push(argv.at(-1)!); writeFileSync(argv.at(-1)!, "encoded mp3");
          return { pid: 300, stdin: { write(data: Uint8Array) { writeFileSync(argv.at(-1)!, data); }, end: async () => {} }, stdout: new Blob([]).stream(), exited: Promise.resolve(0), kill() {} };
        }
        if (argv.includes("pipe:1") && argv.includes("f32le")) {
          decodes.push(argv[argv.indexOf("-i") + 1]);
          // 100 ms silence, 300 ms tone per word slot (fixture metadata), 200 ms silence: about 1 s.
          const pcm = new Float32Array(24000);
          for (let i = 2400; i < 19200; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * i / 48);
          if (holdTail) {
            pendingTail++;
            let finish!: () => void;
            const exited = new Promise<number>((r) => { finish = () => { pendingTail--; r(0); }; releaseTails.push(finish); });
            return { pid: 301, stdout: new Blob([pcm.buffer]).stream(), exited, kill: () => finish() };
          }
          return { pid: 301, stdout: new Blob([pcm.buffer]).stream(), exited: Promise.resolve(0), kill() {} };
        }
        if (argv.includes("-ss") || argv.includes("concat")) writeFileSync(argv.at(-1)!, "derived audio");
        return { pid: 302, stdout: new Blob([new Uint8Array(8)]).stream(), exited: Promise.resolve(0), kill() {} };
      }
      players.push({ argv, synthCount: synths.length, encodeCount: encodes.length, decodeCount: decodes.length });
      return { pid: 400 + players.length, exited: Promise.resolve(0), kill() {} };
    }) as any;
  });
  afterEach(async () => {
    for (const release of releaseTails.splice(0)) release();
    stopPlayback(); for (const release of releaseHeld) release();
    for (const h of handles) await h.done; await awaitCurrentPlayback(); await flushSpeechArchives();
    for (const spy of spies) spy.mockRestore(); Bun.spawn = originalSpawn; Bun.spawnSync = originalSpawnSync;
    try { unlinkSync(TTS_HISTORY_FILE); } catch {}
  });
  const start = (readText: string, structuredDisplay?: ReturnType<typeof projectStructuredSpeech>) => {
    const h = speakLongRead(readText, { engine: "edge", voice: "fixture", rate: "+0%" }, Date.now(), { structuredDisplay });
    handles.push(h); return h;
  };
  const texts = () => synths.map((s) => s.argv.find((a) => a.startsWith("--text="))!.slice(7));

  for (const engine of ["edge", "clone"] as const) it(`N2-c2 flattened selection handoff restores exact source context (${engine})`, async () => {
    const source = "1. [x] numbered\n2. [ ] next\nSee note 2) below.\nPress the ` key, then open src/foo.ts next\nRelease v1.2 costs $5 using snake_case and --join_audio.\nשלום src/foo.ts $5 v1.2";
    const structure = projectStructuredSpeech(source);
    const projection = projectSpeakableText(structure.speechText, [], engine);
    expect(projection.speechText).toContain("See note 2) below.");
    expect(projection.speechText).toContain("foo dot T S next");
    expect(projection.speechText).toContain("Release version one point two costs five dollars using snake case and dash dash join audio.");
    expect(projection.speechText).toContain("שלום src/foo.ts $5 v1.2");
    const plan = planProsody({ readText: structure.speechText, projection, structure, engine,
      listNumbers: engine === "clone" ? "inline" : "separate", concurrency: 1 });
    const clone = spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio"));
    spies.push(clone, spyOn(cloneTiming, "startCloneTiming").mockReturnValue({
      cancel() {}, childReaped: Promise.resolve(), cleanupDone: Promise.resolve(),
    }));
    const text_hash = normalizedSpeechHash(source);
    const h = speakLongRead(structure.speechText.replace(/\n/g, " "), { engine, voice: "fixture", rate: "+0%" },
      Date.now(), { request_id: "source-context", text_hash, structuredDisplay: structure });
    handles.push(h); await h.done;
    expect(engine === "clone" ? clone.mock.calls.map(call => call[0]) : texts()).toEqual(plan.segments.map(s => s.text));
    const preparing = events.find(e => e.long_read?.preparing);
    expect(preparing.long_read.display.text).toBe(structure.speechText);
    expect(preparing.text_hash).toBe(text_hash);
  });

  it("unrelated optional source projection cannot replace caller words", async () => {
    const h = start("Keep every actual word.", projectStructuredSpeech("# Different\nWords"));
    await h.done;
    expect(texts()).toEqual(["Keep every actual word."]);
    expect(events.find(e => e.long_read?.preparing)?.long_read?.display).toBeUndefined();
  });

  it("publishes native clone words from audible time and the decoded speech span", async () => {
    const executable = "fixture-read-player";
    const spawnFallback = Bun.spawn;
    const requests = fixtureBarrier<number>();
    const encoder = new TextEncoder();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const status = Promise.withResolvers<number>();
    const send = (line: string) => output.enqueue(encoder.encode(line + "\n"));
    const age = 200;
    let now = Date.now();
    spies.push(spyOn(Date, "now").mockImplementation(() => now));
    const lookahead = fixtureBarrier<{ publish: Parameters<typeof cloneTiming.startCloneTiming>[2] }>();
    const align = spyOn(cloneTiming, "startCloneTiming").mockImplementation((_input, _isCurrent, publish) => {
      const finished = Promise.withResolvers<void>();
      lookahead.push({ publish: words => { publish(words); finished.resolve(); } });
      return { cancel: finished.resolve, childReaped: finished.promise, cleanupDone: finished.promise };
    });
    spies.push(align);
    Bun.spawn = ((argv: string[], ...options: unknown[]) => {
      if (argv[0] !== executable) return Reflect.apply(spawnFallback, Bun, [argv, ...options]);
      return {
        pid: 7200, exited: status.promise,
        stdout: new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
        stdin: {
          write(line: string) { requests.push(JSON.parse(line).id); },
          flush() {},
        },
        kill() { output.close(); status.resolve(143); },
      };
    }) as typeof Bun.spawn;
    const player = new NativeReadPlayer(executable, true, null, []);
    const file = join(TEST_TMP, "clock-fixture.mp3");
    const successorFile = join(TEST_TMP, "clock-successor.mp3");
    const successorText = "Next word.";
    const successorSpeech = projectSpeakableText(successorText, [], "clone");
    const measured = [
      { text: "Next", word_index: 0, offset_ms: 720, duration_ms: 180 },
      { text: "word.", word_index: 1, offset_ms: 900, duration_ms: 200 },
    ];
    let cached: typeof measured | undefined;
    writeFileSync(file, "synthetic MP3");
    writeFileSync(successorFile, "synthetic successor MP3");
    try {
      const playback = playAudioNonBlocking(file, {
        text: "First word.", voice: "fixture", readPlayer: player, durationMs: 1550,
        longRead: { id: "fixture", chunk_index: 0, chunk_count: 2, chunk_start_ms: 0 },
        readySuccessorTiming: () => ({
          input: { ...successorSpeech, audioPath: successorFile, durationMs: 1200, chunkId: "1" },
          store: words => { expect(words).toEqual(measured); cached = measured; },
        }),
      });
      const id = await requests.at(0);
      const edges = () => events.filter(event => event.state === "speaking" && !event.long_read?.preparing);
      send(`started ${id} 98700`); // The old event was emitted at submission.
      await fixtureCheckpoint();
      expect(edges()).toHaveLength(0);

      // The event reaches the daemon 200 ms after sample zero hit the output.
      send(`audible ${id} ${now - age} 99000 1600 940 1340`);
      await fixtureCheckpoint();
      const [edge] = edges();
      expect(edge?.playback_clock_origin_uptime_ms).toBe(99000);
      expect(edge?.initial_timing.aligned_words).toMatchObject([
        { text: "First", offset_ms: 940, duration_ms: 200, estimated: true },
        { text: "word.", offset_ms: 1140, duration_ms: 200, estimated: true },
      ]);
      expect(edge.initial_timing.duration_ms).toBe(1600);
      expect(resyncPlayback()).toMatchObject({ outcome: "accept", offset_ms: age });
      expect(events.findLast(event => event.type === "playback_position")).toMatchObject({
        offset_ms: age, playback_clock_origin_uptime_ms: 99000,
      });
      const heardWord = (uptimeMs: number) => edge.initial_timing.aligned_words.findLast(
        (word: { offset_ms: number }) => word.offset_ms <= uptimeMs - edge.playback_clock_origin_uptime_ms)?.text;
      expect(heardWord(99939)).toBeUndefined();
      expect(heardWord(99940)).toBe("First");
      expect(heardWord(100140)).toBe("word.");
      expect(align).toHaveBeenCalledTimes(1);
      expect(align.mock.calls[0][0]).toMatchObject({ chunkId: "1", timeBudgetMs: 1350 });
      const prepared = await lookahead.at(0);
      prepared.publish(measured);
      expect(events.some(event => event.type === "subtitle" && event.aligned_words?.[0]?.text === "Next")).toBe(false);

      now += 2000;
      send(`rendered ${id} 100600`);
      send(`drained ${id} 100610`);
      expect((await playback.exited).status).toBe("completed");
      const successor = playAudioNonBlocking(successorFile, {
        text: successorText, voice: "fixture", readPlayer: player, durationMs: 1200,
        longRead: { id: "fixture", chunk_index: 1, chunk_count: 2, chunk_start_ms: 1550 },
        alignedWords: cached, cloneProjection: successorSpeech,
      });
      const successorId = await requests.at(1);
      send(`audible ${successorId} ${now} 100630 1200 700 1100`);
      await fixtureCheckpoint();
      expect(edges().at(-1)?.initial_timing.aligned_words).toEqual(measured);
      expect(align).toHaveBeenCalledTimes(1);
      send(`drained ${successorId} 101830`);
      expect((await successor.exited).status).toBe("completed");
    } finally {
      await player.close();
    }
  });

  it("a structured read sends each planned utterance to the engine, emphasized ones with top-level prosody", async () => {
    const doc = "## Status\n\nThe build is green.\n\n1. Merge now\n2. Wait for the proof";
    const plan = planProsody({ readText: doc, projection: projectSpeakableText(doc, [], "edge") });
    const h = start(doc); await h.done;
    expect(texts()).toEqual(plan.segments.map((s) => s.text));
    const heading = synths[0].argv;
    expect(heading).toContain("--rate=-10%");
    expect(heading).toContain("--pitch=-8Hz");
    expect(heading).toContain("--volume=+10%");
    expect(synths[1].argv.some((a) => a.startsWith("--pitch="))).toBe(false);
    const preparing = events.find((e) => e.state === "speaking" && e.long_read?.preparing);
    expect(preparing.long_read.chunk_count).toBe(plan.chunks.length);
  });
  for (const selection of [false, true]) it(`S1 F1/F11 clone structural media, alignment and archive (selection=${selection})`, async () => {
    const source = "**What I need from you**\n1. Don't reboot yet.\n2. Open the merge page.";
    const structure = selection ? projectStructuredSpeech(source) : undefined;
    const text = structure?.speechText ?? source;
    const projection = projectSpeakableText(text, [], "clone");
    const plan = planProsody({ readText: text, projection, structure, engine: "clone", listNumbers: "inline", concurrency: 1 });
    const clone = spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio"));
    const timingInputs: Parameters<typeof cloneTiming.startCloneTiming>[0][] = [];
    const timing = spyOn(cloneTiming, "startCloneTiming").mockImplementation(input => {
      timingInputs.push(input);
      return { cancel() {}, childReaped: Promise.resolve(), cleanupDone: Promise.resolve() };
    });
    spies.push(clone, timing);
    const archive = beginSpeechArchive(source); await archive.settled();
    const handle = speakLongRead(text, { engine: "clone", voice: "fixture", rate: "+0%" }, Date.now(),
      { archiveContext: archive.context, structuredDisplay: structure });
    handles.push(handle); await handle.done; await flushSpeechArchives();
    expect(clone.mock.calls.map(call => call[0])).toEqual(plan.segments.map(segment => segment.text));
    expect(synths).toEqual([]);
    expect(timingInputs).toHaveLength(plan.chunks.length);
    const metadata = JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8"));
    expect(metadata.speech.state).toBe("completed");
    expect(metadata.speech.generated).toHaveLength(plan.chunks.length);
    for (const [index, generated] of metadata.speech.generated.entries()) {
      expect(generated).toMatchObject({ index, engine: "qwen3-tts", voice: "fixture" });
      expect(generated.text).toBe(plan.segments.slice(plan.chunks[index].first, plan.chunks[index].end).map(s => s.text).join(" "));
      expect(timingInputs[index].audioPath).toBe(players[index].argv.at(-1)!);
      expect(timingInputs[index].displayText).toBe(plan.chunks[index].text);
      expect(timingInputs[index].speechText.replace(/[^\p{L}\p{N}]/gu, "")).toBe(generated.text.replace(/[^\p{L}\p{N}]/gu, ""));
      if (index === 0) continue;
      const bytes = readFileSync(join(archive.context.path, generated.audio_path));
      const pcm = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      expect(timingInputs[index].durationMs).toBeCloseTo(pcm.length / 24, 6);
      const silentRuns: number[] = [];
      let run = 0;
      for (const sample of pcm) {
        if (Math.abs(sample) < 0.00001) run++;
        else { if (run > 100) silentRuns.push(run / 24); run = 0; }
      }
      if (index === 1) expect(silentRuns[0] + 200 + 15).toBeGreaterThanOrEqual(plan.chunks[0].trailingPauseMs);
      if (plan.chunks[index].end - plan.chunks[index].first > 1)
        expect(Math.max(...silentRuns.slice(1)) + 45).toBeGreaterThanOrEqual(plan.segments[plan.chunks[index].first].pauseMs);
      expect(timingInputs[index].chunkId).toContain(plan.renderIdentity);
    }
    expect(plan.segments.find(s => s.kind === "heading")!.pauseMs).toBeGreaterThanOrEqual(800);
    expect(plan.segments.find(s => s.kind === "item")!.pauseMs).toBeGreaterThanOrEqual(450);
    expect(prosodyPolicy.PROSODY_POLICY.cloneEmphasis).toBe("none");
    expect(loadHistory()[0].prosodyIdentity).toBe(plan.renderIdentity);
  });
  for (const selection of [false, true]) it(`R-ONE sends inline list numbers to clone synthesis without sentence stops (selection=${selection})`, async () => {
    const source = "## Release notes\n\n**Fixed:** the pill no longer jumps.\n\n1. First item.\n2. Second item.\n";
    const structure = selection ? projectStructuredSpeech(source) : undefined;
    const text = structure?.speechText ?? source;
    const clone = spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio"));
    spies.push(clone, spyOn(cloneTiming, "startCloneTiming").mockReturnValue({
      cancel() {}, childReaped: Promise.resolve(), cleanupDone: Promise.resolve(),
    }));
    const handle = speakLongRead(text, { engine: "clone", voice: "fixture", rate: "+0%" }, Date.now(), { structuredDisplay: structure });
    handles.push(handle); await handle.done;
    expect(clone.mock.calls.map(call => call[0])).toEqual(["Release notes.", "Fixed.", "the pill no longer jumps.",
      ...["one, First item.", "two, Second item."]]);
  });

  it("S1 structured clone fallback keeps actual engine provenance and Edge word timings", async () => {
    const clone = spyOn(qwen, "synthesizeCloned").mockResolvedValue(null); spies.push(clone);
    const doc = "## Choose\n1. Red apple\n2. Green pear";
    const plan = planProsody({ readText: doc, projection: projectSpeakableText(doc, [], "clone"), engine: "clone", listNumbers: "inline" });
    const archive = beginSpeechArchive(doc); await archive.settled();
    const handle = speakLongRead(doc, { engine: "clone", voice: "fixture", fallbackVoice: "en-US-JennyNeural", rate: "+0%" },
      Date.now(), { archiveContext: archive.context }); handles.push(handle); await handle.done; await flushSpeechArchives();
    expect(texts()).toEqual(plan.segments.map(s => s.text));
    const metadata = JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8"));
    expect(metadata.speech.generated.every((g: { engine: string; voice: string }) =>
      g.engine === "edge-tts" && g.voice === "en-US-JennyNeural")).toBe(true);
    expect(events.some(e => e.type === "subtitle" && e.words.length > 0)).toBe(true);
  });
  it("S1 a clone read without ffmpeg keeps the existing chunker", async () => {
    const clone = spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio"));
    const resolve = binaries.resolveBinary;
    spies.push(clone, spyOn(binaries, "resolveBinary").mockImplementation(name => name === "ffmpeg" ? undefined : resolve(name)));
    const doc = "## Choose\n1. Red apple\n2. Green pear";
    const handle = speakLongRead(doc, { engine: "clone", voice: "fixture", rate: "+0%" }); handles.push(handle); await handle.done;
    expect(clone.mock.calls.map(call => call[0])).toEqual(chunkTextForLongRead(doc, "clone").map(chunk => projectSpeakableText(chunk, [], "clone").speechText));
    expect(encodes).toEqual([]);
  });
  it("S1 Stop cancels in-flight clone segments without starting more", async () => {
    let calls = 0;
    const clone = spyOn(qwen, "synthesizeCloned").mockImplementation((_text, _voice, signal) => {
      if (++calls === 1) return Promise.resolve(Buffer.from("clone audio"));
      return new Promise(resolve => {
        if (signal?.aborted) resolve(null);
        else signal?.addEventListener("abort", () => resolve(null), { once: true });
      });
    }); spies.push(clone);
    const handle = speakLongRead("## Choose\n- Red apple\n- Green pear\n- Blue sky\n- White cloud\n- Orange fruit",
      { engine: "clone", voice: "fixture", rate: "+0%" }); handles.push(handle);
    for (let i = 0; i < 50 && calls < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(calls).toBe(2);
    stopPlayback(); await handle.done;
    expect(calls).toBe(2);
  });
  it("chunk 0 plays the engine's own file before anything is encoded; later chunks play encoded MP3s", async () => {
    const doc = "## Status\n\nThe build is green.\n\n- One\n- Two\n- Three";
    const h = start(doc); await h.done;
    expect(players.length).toBeGreaterThan(1);
    expect(players[0].argv.at(-1)).toBe(synths[0].media);
    // Chunk 0's audio is never re-encoded (its delivery before any decode is pinned in prosody-read.test.ts).
    expect(encodes).not.toContain(players[0].argv.at(-1)!);
    for (const player of players.slice(1)) expect(encodes).toContain(player.argv.at(-1)!);
    expect(encodes.every((file) => file.endsWith(".mp3"))).toBe(true);
    // Segment files of spliced chunks were decoded, then removed.
    for (const synth of synths.slice(1)) { expect(decodes).toContain(synth.media); expect(existsSync(synth.media)).toBe(false); }
  });
  it("B3: the first player spawns before chunk 0's tail is decoded", async () => {
    const h = start("## Status"); await h.done;
    expect(players[0].decodeCount).toBe(0);
  });
  it("B1: completion reaps chunk 0's tail decoder; none is pending after done", async () => {
    holdTail = true;
    const h = start("## Status"); await h.done;
    expect(pendingTail).toBe(0);
  });
  it("a selection read plans from its structured display", async () => {
    const structure = projectStructuredSpeech("## Choose\n- Red apple\n- Green pear");
    const h = start(structure.speechText, structure); await h.done;
    expect(texts()).toEqual(["Choose.", "Red apple.", "Green pear."]);
  });
  it("plain prose keeps the existing chunker and one request per chunk, with no splice", async () => {
    const prose = Array.from({ length: 20 }, (_, i) => `Sentence ${i} has enough words to fill the next chunk.`).join(" ");
    const h = start(prose); await h.done;
    expect(texts()).toEqual(chunkTextForLongRead(prose).map((chunk) => projectSpeakableText(chunk, [], "edge").speechText));
    expect(encodes).toEqual([]);
  });
  it("stop during a structured read starts no further engine requests and leaves no segment files", async () => {
    holdAfter = 1;
    const doc = "## Status\n\nThe build is green.\n\n- One\n- Two\n- Three\n- Four\n- Five\n- Six";
    const h = start(doc);
    for (let i = 0; i < 50 && synths.length < 4; i++) await new Promise((r) => setTimeout(r, 5));
    const before = synths.length;
    expect(before).toBeLessThanOrEqual(4); // chunk 0 plus at most three concurrent requests
    stopPlayback(); for (const release of releaseHeld) release();
    await h.done;
    expect(synths.length).toBe(before);
    for (const synth of synths.slice(1)) expect(existsSync(synth.media)).toBe(false);
  });
});
