import { useFixtureEdgePython } from "./setup/edge-python";
import { createSpeechControl } from "../speech-control";
import { handleMcpRequest } from "../mcp-handler";
import { parseSpeakArgs } from "../cli/speak";
import * as journal from "../control-layer-journal";
import { finishBarCapture, acknowledgeDictationDelivery, runBarCapture } from "../recording-jobs";
import { z } from "zod";
import { parseCommand } from "../socket-protocol";
import { finishSyntheticCapture, settleRecordingJobs } from "./setup/recording-jobs-fixture";
import { speechArchiveWriter } from "../speech-archive-writer";
import * as speechReceipts from "../speak-archive";
import { beginSpeechArchive, LiveSpeechArchive, flushSpeechArchives } from "../speech-archive-live";
import * as speechArchives from "../speech-archive-live";
import { join } from "path";
import { serializeEvent } from "../socket-protocol";
import { projectStructuredSpeech } from "../tts/structured-speech";
import * as pronunciation from "../pronunciation";
import * as settings from "../tts-settings";
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import * as socket from "../socket-client";
import * as recording from "../recording-state";
import * as qwen from "../tts/qwen3";
import * as f5 from "../tts/f5tts";
import * as xtts from "../tts/xtts";
import * as generation from "../tts/generation-process";
import { mkdirSync, rmSync } from "node:fs";
import * as alignment from "../tts/clone-alignment";
import * as binaries from "../resolve-binary";
import { createHash } from "node:crypto";
import * as input from "../input";
import * as booking from "../session-booking";
import * as longReadRunner from "../tts/long-read";
import { handleReplay, handleVoiceAsk } from "../handlers";
import { pausePlayback, isPlaybackPaused } from "../tts";
import { addToHistory, awaitCurrentPlayback, getHistoryEntry, getPlaybackQueueDepth, hasPreviousRead, loadHistory, playPreviousRead, resetHeardQueueForTests, speak, speakLongRead, stopPlayback, seekPlayback, pausePlayback, cancelPlayback, chunkTextForLongRead, playAudioNonBlocking, reserveCaptureAdmission } from "../tts";
import { handleSocketCommand, resetSelectionReadQueueForTests } from "../socket-handlers";
import * as tts from "../tts";
import { TTS_HISTORY_FILE } from "../paths";
import { readTTSControlsStatus, recordFirstAudio } from "../tts-controls-status";
import { fixtureBarrier, fixtureCheckpoint } from "./long-read-fixture-barriers";
import { TEST_TMP } from "./setup/test-tmp";
import { withChildFixtureEnv } from "./setup/child-env";
import { planProsody } from "../tts/prosody";
import { projectSpeakableText } from "../speakable-text";
import { PreparedReadStart } from "../tts/selection-read-preparation";
import { playbackSessionViolations, resetPlaybackSessionLedger } from "../playback/ledger";
import { narrationSource, setNarrationSource, type NarrationSource } from "../narration/source";
import { createEngineNarrationSource, splitClonePieces, CLONE_PIECE_MAX_WORDS } from "../narration/engines";

useFixtureEdgePython();

function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((r, fail) => { resolve = r; reject = fail; }); return { promise, resolve, reject }; }
const text = Array.from({ length: 80 }, (_, i) => `Sentence ${i} has enough words to fill the next chunk.`).join(" ");
// Five M1 standalone baselines: max 3.58 s including teardown; allow >= 3x once.
const QWEN_FIXTURE_TIMEOUT_MS = 12_000;

describe("long-read real runtime with owned synth/player fakes", () => {
  const originalSpawn = Bun.spawn, originalSpawnSync = Bun.spawnSync;
  let synths: { argv: string[]; exit: ReturnType<typeof deferred<number>>; killed: boolean }[];
  let players: { exit: ReturnType<typeof deferred<number>>; killed: boolean; synthCount: number; argv: string[]; signals: string[] }[];
  let events: any[];
  let holdFirstSynth = false;
  let holdSynth: boolean, autoPlay: boolean, holdPlayerExit: boolean;
  let archiveBeforePlayerExit: boolean;
  let handles: { done: Promise<void> }[];
  let spies: ReturnType<typeof spyOn>[];
  let historyInputs: string[][];
  let holdHistory: boolean, holdDecoder: boolean;
  let failHistory: boolean;
  let failPlayerSpawn = false;
  let synthLatencyMs = 0;
  let firstSynthCostPerChar = 0;
  let modelReplay = false;
  let effectiveStateSpy: ReturnType<typeof spyOn>;
  type Child = { exit: ReturnType<typeof deferred<number>>; killed: boolean };
  let synthBarrier: ReturnType<typeof fixtureBarrier<typeof synths[number]>>;
  let playerBarrier: ReturnType<typeof fixtureBarrier<typeof players[number]>>;
  let historyBarrier: ReturnType<typeof fixtureBarrier<Child>>;
  let decoderBarrier: ReturnType<typeof fixtureBarrier<Child>>;
  let histories: Child[], decoders: Child[];
  let clockMs: number;
  let releaseAlignments: (() => void)[];

  let realNarration: NarrationSource | undefined;
  let assemblies: string[][] = [];
  beforeEach(() => {
    resetPlaybackSessionLedger();
    // These fixtures prove the chunk lifecycle with one synthesizeCloned call per chunk. T28 splits a cloned chunk
    // over 24 words into pieces inside the engine adapter; that split is proven in clone-piece-bound.test.ts and in
    // "T28 a cloned read" below, which use the real source. Here clone requests go whole, as before T28.
    const real = narrationSource();
    const whole = createEngineNarrationSource({ edge: () => { throw new Error("unused"); },
      clone: (text, voice, signal) => qwen.synthesizeCloned(text, voice, signal) });
    realNarration = setNarrationSource({ id: real.id,
      synthesize: request => request.engine === "clone" ? whole.synthesize(request) : real.synthesize(request) });
    modelReplay = false; assemblies = [];
    synths = []; players = []; events = []; handles = []; historyInputs = []; spies = [];
    holdFirstSynth = false; holdSynth = false; autoPlay = false; holdPlayerExit = false; holdHistory = false; holdDecoder = false;
    failHistory = false; failPlayerSpawn = false; synthLatencyMs = 0;
    archiveBeforePlayerExit = false;
    clockMs = 100_000; firstSynthCostPerChar = 0;
    releaseAlignments = [];
    spies.push(spyOn(Date, "now").mockImplementation(() => clockMs));
    synthBarrier = fixtureBarrier(); playerBarrier = fixtureBarrier();
    historyBarrier = fixtureBarrier(); decoderBarrier = fixtureBarrier(); histories = []; decoders = [];
    try { unlinkSync(TTS_HISTORY_FILE); } catch {}
    spies.push(spyOn(socket, "broadcast").mockImplementation((event) => events.push(structuredClone(event))));
    spies.push(effectiveStateSpy = spyOn(recording, "getEffectiveRecordingState").mockReturnValue("idle"));
    spies.push(spyOn(alignment, "alignCloneAudio").mockResolvedValue({ status: "untimed", identity: {} as any, words: [] }));
    // Only platform probing uses spawnSync; all synth/play/decode/conversion spawns are fakes.
    Bun.spawnSync = ((argv: string[]) => {
      if (argv.includes("-af")) { writeFileSync(argv.at(-1)!, "adjusted audio"); return { exitCode: 0 }; }
      if (argv[0] === "which" && ["ffprobe", "ffmpeg"].includes(argv[1])) return {exitCode:0, stdout:Buffer.from(argv[1]), stderr:Buffer.alloc(0)};
      return ({ exitCode: ["ffprobe", "ffmpeg"].includes(argv[0]) ? 0 : 1, stdout: Buffer.from(argv[0] === "ffprobe" ? modelReplay ? "4\n" : "1\n" : ""), stderr: Buffer.alloc(0) }); }) as any;
    Bun.spawn = ((argv: string[]) => {
      if (argv[1] === "-version") return {pid: 70001, exited: Promise.resolve(argv[0] === "ffmpeg" ? 0 : 1), kill() {}};
      if (argv[0] === "which") return { pid: 70000, exited: Promise.resolve(0), stdout: new Blob(["ffmpeg"]).stream(), kill: () => {} };
      if (argv.some((arg) => arg.startsWith("--text="))) {
        const media = argv.find((arg) => arg.startsWith("--write-media="))!.split("=").slice(1).join("=");
        const metadata = argv.find((arg) => arg.startsWith("--write-metadata="))!.split("=").slice(1).join("=");
        const spoken = argv.find(a => a.startsWith("--text="))!.slice(7);
        writeFileSync(media, "fake audio"); writeFileSync(metadata, spoken.split(/\s+/).map((text, i) => JSON.stringify({text, offset: i * (modelReplay ? 20000000 : 120000), duration: modelReplay ? 18000000 : 100000})).join("\n"));
        const exit = deferred<number>(); const item = { argv, exit, killed: false }; synths.push(item); synthBarrier.push(item);
        if (synths.length === 1) clockMs += firstSynthCostPerChar * spoken.length;
        if (!holdSynth || (synths.length === 1 && !holdFirstSynth)) {
          clockMs += synthLatencyMs;
          exit.resolve(0);
        }
        return { pid: 71000 + synths.length, exited: exit.promise, kill: () => { item.killed = true; exit.resolve(143); } };
      }
      // T28: a cloned chunk over 24 words is synthesized as pieces and joined by one assembly ffmpeg (a resolved path).
      if (argv.includes("-filter_complex")) {
        assemblies.push(argv); writeFileSync(argv.at(-1)!, "assembled clone audio");
        return { pid: 74000, exited: Promise.resolve(0), kill() {} };
      }
      if (argv[0] === "ffmpeg") {
        if (argv.includes("pipe:0")) writeFileSync(argv.at(-1)!, "encoded audio");
        if (argv.includes("-af")) writeFileSync(argv.at(-1)!, "adjusted audio");
        if (argv.includes("-ss")) writeFileSync(argv.at(-1)!, "trimmed audio");
        if (argv.includes("concat") && failHistory) throw Object.assign(new Error("EBADARCH"), {code: "EBADARCH"});
        if (argv.includes("concat")) {
          const playlist = argv[argv.indexOf("-i") + 1];
          historyInputs.push(readFileSync(playlist, "utf8").split("\n"));
          writeFileSync(argv.at(-1)!, "combined audio");
        }
        const exit = deferred<number>(); const item = { exit, killed: false };
        if (argv.includes("concat")) { histories.push(item); historyBarrier.push(item); if (!holdHistory) exit.resolve(0); }
        else { decoders.push(item); decoderBarrier.push(item); if (!holdDecoder) exit.resolve(0); }
        return { pid: 72000 + decoders.length + histories.length, exited: exit.promise,
          stdout: new Blob([new Uint8Array(8)]).stream(), kill: () => { item.killed = true; exit.resolve(143); } };
      }
      if (failPlayerSpawn) throw new Error("player launch failed");
      const exit = deferred<number>(); const item = { exit, killed: false, synthCount: synths.length, argv, signals: [] as string[] }; players.push(item); playerBarrier.push(item);
      if (autoPlay) {
        // The large Qwen fixture must not leave hundreds of durable writes for afterEach.
        // Other autoPlay cases keep instant exits and continue exercising archive lag.
        if (archiveBeforePlayerExit) void flushSpeechArchives().then(() => exit.resolve(0), exit.reject);
        else exit.resolve(0);
      }
      return { pid: 73000 + players.length, exited: exit.promise, kill: (signal: string) => { item.signals.push(signal); item.killed = true; if (!holdPlayerExit) exit.resolve(143); } };
    }) as any;
  });
  afterEach(async () => {
    stopPlayback(); for (const release of releaseAlignments) release(); for (const player of players) player.exit.resolve(143); for (const child of histories) child.exit.resolve(0); for (const h of handles) await h.done; await awaitCurrentPlayback();
    await flushSpeechArchives();
    await settleRecordingJobs();
    resetPlaybackSessionLedger();
    for (const spy of spies) spy.mockRestore(); Bun.spawn = originalSpawn; Bun.spawnSync = originalSpawnSync;
    if (realNarration) setNarrationSource(realNarration);
    try { unlinkSync(TTS_HISTORY_FILE); } catch {}
  });
  const start = (engine: "edge" | "clone" = "edge", readText = text, identity: Parameters<typeof speakLongRead>[3] = {}) => { const h = speakLongRead(readText, { engine, voice: "fixture", rate: "+0%" }, Date.now(), identity); handles.push(h); return h; };

  it("T28 a cloned read reaches Qwen3 in pieces of at most 24 words; the cursor still sees every word in order", async () => {
    if (realNarration) setNarrationSource(realNarration);
    const pieces: string[] = [];
    spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(async part => { pieces.push(part); return Buffer.from("clone piece"); }));
    const timings: import("../socket-protocol").SpeechWordsEvent[] = [];
    spies.push(spyOn(socket, "broadcast").mockImplementation(event => {
      events.push(event); if (event.type === "speech_words") timings.push(event);
    }));
    autoPlay = true;
    const h = start("clone");
    await h.done;
    const words = (value: string) => value.split(/\s+/).filter(Boolean);
    const chunks = chunkTextForLongRead(text, "clone");
    expect(chunks.some(chunk => words(chunk).length > CLONE_PIECE_MAX_WORDS)).toBe(true);
    expect(pieces.length).toBeGreaterThan(chunks.length);
    for (const piece of pieces) expect(words(piece).length).toBeLessThanOrEqual(CLONE_PIECE_MAX_WORDS);
    expect(pieces.flatMap(words)).toEqual(words(text));
    expect(pieces).toEqual(chunks.flatMap(chunk => splitClonePieces(chunk)));
    expect(assemblies.length).toBe(chunks.filter(chunk => words(chunk).length > CLONE_PIECE_MAX_WORDS).length);
    // The word-index cursor: each chunk's timings start where the previous chunk's words end, through the last word.
    const byOffset = [...new Map(timings.filter(t => t.utteranceId === h.id).map(t => [t.wordOffset, t.words.length])).entries()];
    expect(byOffset.map(([offset]) => offset)).toEqual(chunks.map((_, i) => chunks.slice(0, i).flatMap(words).length));
    expect(byOffset.at(-1)![0] + byOffset.at(-1)![1]).toBe(words(text).length);
  });

  it.each(["edge", "clone"] as const)("U5 %s publishes global word indices and seeks across synthesized chunks", async engine => {
    if (engine === "clone") spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("silent clone fixture")));
    const timings = fixtureBarrier<import("../socket-protocol").SpeechWordsEvent>();
    spies.push(spyOn(socket, "broadcast").mockImplementation(event => {
      events.push(event); if (event.type === "speech_words") timings.push(event);
    }));
    const h = start(engine);
    await playerBarrier.at(0);
    const first = await timings.at(0);
    let next = first, index = 0;
    while (next.wordOffset === 0) next = await timings.at(++index);
    expect(first).toMatchObject({ utteranceId: h.id, wordOffset: 0, approximate: engine === "clone" });
    expect(next.utteranceId).toBe(h.id);
    expect(next.wordOffset).toBe(first.words.length);
    expect(next.words[0].startMs).toBeGreaterThanOrEqual(first.words.at(-1)!.endMs);
    expect(tts.seekSpeechWord(h.id, next.wordOffset, "cross-chunk"))
      .toMatchObject({ outcome: "accept", offset_ms: next.words[0].startMs });
    await playerBarrier.at(1);
    expect(events.filter(event => event.state === "speaking").at(-1).utteranceId).toBe(h.id);
    stopPlayback(); await h.done;
    expect(tts.seekSpeechWord(h.id, 0)).toMatchObject({ outcome: "reject", reason: "stale utterance" });
  });
  it("F-speech QueuedCountExcludesCurrent real preparing/playing/parked/Resume snapshots", async () => {
    const wire: { expected: number; events: unknown[] }[] = [];
    const rows = process.env.VOICELAYER_SPEECH_CASES
      ? z.array(z.object({ phase: z.enum(["preparing", "playing", "parked", "resume_manual", "resume_f5"]), queued: z.number().int().min(0).max(2), holdExit: z.boolean().default(false) }))
          .parse(JSON.parse(readFileSync(process.env.VOICELAYER_SPEECH_CASES, "utf8")))
      : ["preparing", "playing", "parked", "resume_manual", "resume_f5"].flatMap(phase =>
          (phase.startsWith("resume_") ? [false, true] : [false]).flatMap(holdExit =>
            [0, 1, 2].map(queued => ({ phase, queued, holdExit }))));
    for (const row of rows) {
      const beginning = events.length, playerIndex = players.length, decoderIndex = decoders.length;
      holdDecoder = true; holdPlayerExit = row.holdExit;
      // Fake media lives in the preload-owned run; no resident file is read.
      playAudioNonBlocking(TTS_HISTORY_FILE + ".owner.mp3", { text: "Current read", voice: "fixture", durationMs: 4000 });
      await decoderBarrier.at(decoderIndex);
      for (let i = 0; i < row.queued; i++) playAudioNonBlocking(TTS_HISTORY_FILE + `.wait-${i}.mp3`,
        { text: `Waiting ${i}`, voice: "fixture", durationMs: 4000 });
      if (row.phase !== "preparing") {
        holdDecoder = false; decoders[decoderIndex].exit.resolve(0); await playerBarrier.at(playerIndex);
        if (row.phase === "resume_f5") {
          const capture = tts.pauseForF5Capture(0);
          try {
            await fixtureCheckpoint();
            expect(tts.hasF5Capture()).toBe(true);
            // Settle the owned synthetic take even before physical exit: the queue
            // must stay correct for this adversarial ordering, without opening a mic.
            await runBarCapture(`F-speech-${playerIndex}`, () => finishSyntheticCapture(async () => null), { expectsAck: false });
            await settleRecordingJobs();
          } finally { capture.settle(); }
          expect(tts.hasF5Capture()).toBe(false);
        } else if (row.phase === "parked" || row.phase === "resume_manual") {
          expect(pausePlayback({}, 0).outcome).toBe("accept"); await fixtureCheckpoint();
          if (row.phase === "resume_manual") expect(tts.resumePlayback().outcome).toBe("accept");
        }
        if (row.phase.startsWith("resume_")) {
          await fixtureCheckpoint();
          if (row.holdExit) expect(players.length).toBe(playerIndex + 1);
          else await playerBarrier.at(playerIndex + 1);
        }
      }
      const snapshots = events.slice(beginning).filter(event => event.type === "queue");
      expect(snapshots.flatMap(event => event.items).filter(item => item.text === "Current read" && !item.is_current),
        "QueuedCountExcludesCurrent every published frame").toHaveLength(0);
      const queue = snapshots.at(-1);
      if (row.phase.startsWith("resume_")) {
        expect(queue.items.filter((item: {text: string}) => item.text === "Current read")).toHaveLength(1);
        // Inspect frames both during the physical-exit wait and after promotion.
        players[playerIndex].exit.resolve(143); await playerBarrier.at(playerIndex + 1);
        snapshots.push(...events.slice(beginning).filter(event => event.type === "queue").slice(snapshots.length));
        expect(snapshots.flatMap(event => event.items).filter(item => item.text === "Current read" && !item.is_current),
          "QueuedCountExcludesCurrent across Resume").toHaveLength(0);
      }
      expect(queue.items.filter((item: { is_current: boolean }) => !item.is_current).length,
        `QueuedCountExcludesCurrent ${row.phase}/${row.queued}`).toBe(row.queued);
      for (const snapshot of snapshots) {
        expect(snapshot.items.filter((item: {text: string; is_current: boolean}) => item.text.startsWith("Waiting ") && item.is_current),
          "QueuedCountExcludesCurrent D2 waiting reads remain waiting").toHaveLength(0);
      }
      wire.push({ expected: row.queued, events: [
        { type: "state", state: "speaking", text: "Current read", duration_ms: 4000 }, ...snapshots] });
      stopPlayback(); for (const player of players) player.exit.resolve(143); for (const child of decoders) child.exit.resolve(0); await awaitCurrentPlayback();
    }
    if (process.env.VOICELAYER_SPEECH_WIRE) writeFileSync(process.env.VOICELAYER_SPEECH_WIRE, JSON.stringify(wire));
    console.log(`QueuedCountExcludesCurrent replayed ${rows.length} real queue scenarios`);
  });

  it.each([20, 60, 200])("F-speech first audio uses bounded startup synthesis for %i words", async words => {
    holdSynth = true; firstSynthCostPerChar = 10;
    const source = "alpha ".repeat(words).trim() + ". Later sentence stays behind the player.";
    const chunks = chunkTextForLongRead(source);
    expect(chunks.join(" ")).toBe(source);
    const h = start("edge", source);
    await playerBarrier.at(0); await h.started;
    const request = synths[0].argv.find(arg => arg.startsWith("--text="))!.slice(7);
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(request.length * 10);
    console.log(`F-speech fake first audio: words=${words} request_chars=${request.length} synthesis_ms=${request.length * 10}`);
    expect(request.length, "StartupRequestBound").toBeLessThanOrEqual(100);
    expect(events.find(event => event.state === "speaking" && !event.long_read?.preparing).initial_timing?.words.length,
      "TimingNeverBlankWhilePlaying Edge").toBeGreaterThan(0);
    expect(synths[1].exit.promise).toBeDefined();
    expect(players).toHaveLength(1); // Later synthesis is still unresolved.
    stopPlayback(); await h.done;
  });

  it.each(["edge", "clone"] as const)("F-speech %s structured startup preserves words within its budget", engine => {
    const source = "alpha ".repeat(60).trim() + ".\n\n## Next paragraph\nKeep every word.";
    const plan = planProsody({ readText: source, projection: projectSpeakableText(source, [], engine), engine });
    expect(plan.segments[0].text.length, "StartupRequestBound").toBeLessThanOrEqual(100);
    expect(plan.chunks.map(chunk => chunk.text).join(" ").split(/\s+/)).toEqual(source.split(/\s+/));
    expect(chunkTextForLongRead(source, engine)[0].length, "StartupRequestBound").toBeLessThanOrEqual(100);
    const heading = "# " + "a ".repeat(49) + "bb";
    const headingPlan = planProsody({ readText: heading, projection: projectSpeakableText(heading, [], engine), engine });
    expect(headingPlan.segments[0].text.length, "StartupRequestBound including emphasis punctuation").toBeLessThanOrEqual(100);
    const longWord = "x".repeat(150);
    expect(chunkTextForLongRead(longWord + " next words.")[0]).toBe(longWord);
  });

  it("F-speech TimingNeverBlankWhilePlaying first clone frame precedes delayed alignment", async () => {
    const later = deferred<any>();
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("fixture audio")));
    spies.push(spyOn(alignment, "alignCloneAudio").mockImplementation(() => later.promise));
    releaseAlignments.push(() => later.resolve({ status: "untimed", identity: {}, words: [] }));
    const h = start("clone", "One two three four.");
    await playerBarrier.at(0);
    const first = events.find(event => event.state === "speaking" && !event.long_read?.preparing);
    expect(first.initial_timing?.aligned_words?.some((word: {offset_ms: number | null}) => word.offset_ms !== null),
      "TimingNeverBlankWhilePlaying").toBe(true);
    if (process.env.VOICELAYER_SPEECH_TIMING_WIRE) writeFileSync(process.env.VOICELAYER_SPEECH_TIMING_WIRE, JSON.stringify(
      events.filter(event => event.state === "speaking").map(event => JSON.parse(serializeEvent(event)))));
    stopPlayback(); await h.done;
  });

  for (const kind of ["short", "long"] as const) for (const localPress of [2000, 4000])
  for (const ending of ["auto", "slow-exit", "manual", "stop", "refused", "n6-A", "n6-B", "queued"] as const)
  it(`F-resume-clone ${kind} chunked F5 ${localPress}/${ending}`, async () => {
    const journalEvents = spyOn(journal, "appendControlLayerEvent");
    spies.push(journalEvents);
    modelReplay = true;
    const cloneReady = fixtureBarrier<string>(), opened = fixtureBarrier<void>();
    const results = [deferred<string | null>(), deferred<string | null>()];
    let captures = 0;
    const realSpeakText = tts.speakText, voice = kind === "short" ? "ben-c1" : "theo-c4s";
    spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
      kind, engine: "clone", voice, rate: "+0%", engineSource: "settings", rateSource: "settings",
    }), spyOn(qwen, "loadProfile").mockReturnValue({ name: voice, engine: "qwen3-tts", model_path: "",
      reference_clips: [], reference_clip: "", fallback: "jenny", created: "" }),
    spyOn(qwen, "synthesizeCloned").mockImplementation(async part => {
      cloneReady.push(part); return Buffer.from("owned clone audio");
    }), spyOn(tts, "speakText").mockImplementation((...args) => {
      const read = realSpeakText(...args); handles.push(read); return read;
    }), spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
      const index = captures++;
      options?.onCaptureStart?.(); opened.push(); return finishSyntheticCapture(() => results[index].promise);
    }));
    resetSelectionReadQueueForTests();
    try {
      expect(await handleSocketCommand({ cmd: "speak_text", id: "clone-owner", text,
        profile: kind, source: "selection" })).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(0);
      for (let index = 0; index < 2; index++) {
        clockMs += 4000; players[index].exit.resolve(0); await playerBarrier.at(index + 1);
      }
      await cloneReady.at(4); await fixtureCheckpoint();
      const playing = events.findLast(event => event.state === "speaking" && !event.long_read?.preparing);
      expect(playing.long_read.chunk_index).toBe(2);
      expect(cloneReady.values).toHaveLength(5);
      expect(readTTSControlsStatus().profiles[kind].last_first_audio)
        .toEqual({ engine: "qwen3-tts", origin: "speak", fallback: false });
      // The native cursor can reach a chunk boundary before its owned player exits.
      // Its physical process is still alive in both rows; no completion is delivered here.
      // #818: the player's own clock is at the press too (a client clock ahead of the player never moves a pause).
      clockMs += localPress;
      holdPlayerExit = ending === "slow-exit";
      expect(handleSocketCommand({ cmd: "record", take_id: crypto.randomUUID(), press_to_talk: true,
        playback_elapsed_ms: playing.long_read.chunk_start_ms + localPress })).toMatchObject({ outcome: "accept" });
      if (holdPlayerExit) {
        await fixtureCheckpoint(); expect(captures).toBe(0);
        players[2].exit.resolve(143);
      }
      await opened.at(0); await fixtureCheckpoint();
      const paused = events.findLast(event => event.type === "playback_state" && event.state === "paused");
      expect(paused).toMatchObject({ playback_id: playing.playback_id, generation: playing.generation + 1, pause_owner: "f5" });
      const pressWord = playing.initial_timing.aligned_words.findLast((word: { offset_ms: number }) => word.offset_ms <= localPress);
      expect(players).toHaveLength(3);
      if (ending === "manual") expect(await handleSocketCommand({ cmd: "pause", playback_id: paused.playback_id,
        generation: paused.generation })).toMatchObject({ outcome: "accept" });
      if (ending === "stop") expect(await handleSocketCommand({ cmd: "stop", scope: "speech" })).toMatchObject({ outcome: "accept" });
      if (ending === "refused") effectiveStateSpy.mockReturnValue("recording");
      if (ending === "queued") for (let index = 0; index < 2; index++) {
        expect(await handleSocketCommand({ cmd: "speak_text", id: `clone-waiting-${index}`, text: `Waiting ${index}.`,
          profile: kind, source: "selection", queue: true })).toMatchObject({ outcome: "accept", reason: "queued" });
      }
      if (ending.startsWith("n6-")) {
        expect(handleSocketCommand({ cmd: "record", take_id: crypto.randomUUID(), press_to_talk: true })).toMatchObject({ outcome: "accept" });
        await opened.at(1);
        results[ending === "n6-A" ? 0 : 1].resolve(null); await fixtureCheckpoint();
        expect(events.filter(event => event.state === "resumed")).toHaveLength(0);
      }
      for (const result of results) result.resolve(null);
      await settleRecordingJobs(tts.hasF5Capture); await fixtureCheckpoint();
      const resumes = !["manual", "stop", "refused"].includes(ending);
      if (resumes) { await playerBarrier.at(3); await fixtureCheckpoint(); }
      const resumed = events.filter(event => event.type === "playback_state" && event.state === "resumed");
      expect(journalEvents.mock.calls.filter(([type]) => type === "playback_state").map(([, payload]) => payload))
        .toEqual(events.filter(event => event.type === "playback_state").map(event => ({
          state: event.state, playback_id: event.playback_id, generation: event.generation,
          chunk_index: event.long_read?.chunk_index ?? 0, offset_ms: event.offset_ms,
          owner: event.state === "paused" ? event.pause_owner : "f5",
        })));
      const wire = { requestID: "clone-owner", text, resumes, ending, events: events.map(event => JSON.parse(serializeEvent(event))) };
      if (process.env.VOICELAYER_F5_CLONE_WIRE) {
        const path = process.env.VOICELAYER_F5_CLONE_WIRE;
        const rows = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
        writeFileSync(path, JSON.stringify([...rows, wire]));
      }
      expect(Math.abs(paused.chunk_offset_ms - pressWord.offset_ms), "ClonePauseKeepsPressWord").toBeLessThanOrEqual(1);
      expect(resumed, "CloneResumeKeepsParkedIdentity").toHaveLength(resumes ? 1 : 0);
      if (resumes) {
        expect(resumed[0]).toMatchObject({ playback_id: paused.playback_id, generation: paused.generation + 1,
          offset_ms: paused.offset_ms });
        const fresh = events.findLast(event => event.state === "speaking" && !event.long_read?.preparing);
        expect(fresh).toMatchObject({ playback_id: paused.playback_id, generation: paused.generation + 1,
          playback_offset_ms: paused.offset_ms, long_read: { chunk_index: 2 } });
        expect(tts.playbackTelemetrySnapshot()).toEqual({ phase: "playing", generation: paused.generation + 1 });
      } else {
        expect(isPlaybackPaused()).toBe(ending === "manual");
        if (ending === "refused") expect(events.some(event => event.reason === "resume-refused")).toBe(true);
      }
      expect(cloneReady.values.filter(part => !part.startsWith("Waiting "))).toHaveLength(5);
      if (ending === "queued") expect(events.findLast(event => event.type === "read_queue"))
        .toEqual({ type: "read_queue", count: 2, current_request_id: "clone-owner" });
      expect(players).toHaveLength(resumes ? 4 : 3);
    } finally {
      effectiveStateSpy.mockReturnValue("idle"); holdPlayerExit = false;
      for (const result of results) result.resolve(null);
      for (const player of players) player.exit.resolve(143);
      await settleRecordingJobs(tts.hasF5Capture);
      stopPlayback(); await awaitCurrentPlayback(); resetSelectionReadQueueForTests();
    }
  });

  for (const kind of ["short", "long"] as const) for (const window of ["synthesis-after-settle", "synthesis-during-capture", "decoder-before-player"] as const)
  for (const ending of ["auto", "manual", "stop", "refused", "n6-A", "n6-B"] as const) {
    if (window !== "synthesis-after-settle" && ending !== "auto") continue;
  it(`F-resume-clone gap ${kind}/${window}/${ending}`, async () => {
    const journalEvents = spyOn(journal, "appendControlLayerEvent");
    spies.push(journalEvents);
    modelReplay = true;
    const pending = deferred<void>(), entered = fixtureBarrier<number>(), ready = fixtureBarrier<number>();
    const opened = fixtureBarrier<void>(), results = [deferred<string | null>(), deferred<string | null>()];
    let calls = 0, captures = 0;
    spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(async () => {
      const index = calls++; entered.push(index);
      if (index === 5) await pending.promise;
      ready.push(index); return Buffer.from("owned clone audio");
    }), spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
      const index = captures++; options?.onCaptureStart?.(); opened.push(); return finishSyntheticCapture(() => results[index].promise);
    }));
    try {
      const h = speakLongRead(text, { kind, engine: "clone", voice: kind === "short" ? "ben-c1" : "theo-c4s", rate: "+0%" }, Date.now(), { request_id: "clone-gap" });
      handles.push(h); await playerBarrier.at(0);
      for (let index = 0; index < 4; index++) {
        clockMs += 4000; players[index].exit.resolve(0); await playerBarrier.at(index + 1);
      }
      await entered.at(5); await ready.at(4);
      const previous = events.findLast(event => event.state === "speaking" && !event.long_read?.preparing);
      expect(previous.long_read.chunk_index).toBe(4);
      clockMs += 4000; players[4].exit.resolve(0); await fixtureCheckpoint();
      expect(players).toHaveLength(5);
      expect(ready.values).toEqual([0, 1, 2, 3, 4]);
      const decoderIndex = decoders.length;
      if (window === "decoder-before-player") {
        holdDecoder = true; pending.resolve(); await decoderBarrier.at(decoderIndex); await fixtureCheckpoint();
        expect(players).toHaveLength(5);
      }
      expect(handleSocketCommand({ cmd: "record", take_id: crypto.randomUUID(), press_to_talk: true,
        playback_elapsed_ms: 20000 })).toMatchObject({ outcome: "accept" });
      await opened.at(0); await fixtureCheckpoint();
      const paused = events.findLast(event => event.type === "playback_state" && event.state === "paused");
      if (window !== "synthesis-after-settle") {
        pending.resolve(); holdDecoder = false;
        for (const decoder of decoders) decoder.exit.resolve(0);
        await ready.at(5); await fixtureCheckpoint(); expect(players).toHaveLength(5);
      }
      if (ending === "manual") expect(await handleSocketCommand({ cmd: "pause", playback_id: paused?.playback_id,
        generation: paused?.generation })).toMatchObject({ outcome: "accept" });
      if (ending === "stop") expect(await handleSocketCommand({ cmd: "stop", scope: "speech" })).toMatchObject({ outcome: "accept" });
      if (ending === "refused") effectiveStateSpy.mockReturnValue("recording");
      if (ending.startsWith("n6-")) {
        expect(handleSocketCommand({ cmd: "record", take_id: crypto.randomUUID(), press_to_talk: true })).toMatchObject({ outcome: "accept" });
        await opened.at(1); results[ending === "n6-A" ? 0 : 1].resolve(null); await fixtureCheckpoint();
        expect(events.filter(event => event.state === "resumed")).toHaveLength(0);
      }
      for (const result of results) result.resolve(null);
      await settleRecordingJobs(tts.hasF5Capture);
      const resumes = !["manual", "stop", "refused"].includes(ending);
      pending.resolve();
      if (resumes) await playerBarrier.at(5);
      else if (ending === "manual") { await ready.at(5); await fixtureCheckpoint(); }
      else await h.done;
      await fixtureCheckpoint();
      expect(journalEvents.mock.calls.filter(([type]) => type === "playback_state").map(([, payload]) => payload))
        .toEqual(events.filter(event => event.type === "playback_state").map(event => ({
          state: event.state, playback_id: event.playback_id, generation: event.generation,
          chunk_index: event.long_read?.chunk_index ?? 0, offset_ms: event.offset_ms,
          owner: event.state === "paused" ? event.pause_owner : "f5",
        })));
      const frames = events.map(event => JSON.parse(serializeEvent(event)));
      if (process.env.VOICELAYER_F5_CLONE_WIRE) {
        const path = process.env.VOICELAYER_F5_CLONE_WIRE;
        const rows = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
        writeFileSync(path, JSON.stringify([...rows, { requestID: "clone-gap", text, resumes, window, ending, events: frames }]));
      }
      expect(paused, "GapPauseHasOwner").toBeDefined();
      const resumed = events.filter(event => event.type === "playback_state" && event.state === "resumed");
      expect(resumed, "GapResumeKeepsParkedIdentity").toHaveLength(resumes ? 1 : 0);
      if (resumes) {
      expect(resumed[0]).toMatchObject({ playback_id: paused.playback_id, generation: paused.generation + 1, offset_ms: 20000 });
      expect(events.findLast(event => event.state === "speaking" && !event.long_read?.preparing))
        .toMatchObject({ playback_id: paused.playback_id, generation: paused.generation + 1,
          playback_offset_ms: 20000, long_read: { chunk_index: 5 } });
      expect(tts.playbackTelemetrySnapshot()).toEqual({ phase: "playing", generation: paused.generation + 1 });
      } else expect(isPlaybackPaused()).toBe(ending === "manual");
      expect(players).toHaveLength(resumes ? 6 : 5);
    } finally {
      pending.resolve(); for (const result of results) result.resolve(null); holdDecoder = false; effectiveStateSpy.mockReturnValue("idle");
      for (const decoder of decoders) decoder.exit.resolve(0);
      await settleRecordingJobs(tts.hasF5Capture); stopPlayback(); await awaitCurrentPlayback();
    }
  });
  }

  it.skipIf(!process.env.VOICELAYER_F5_CASES)("TLC F5 native command projection conforms to real daemon/player/take handlers", async () => {
    const schema = z.array(z.object({ initial: z.enum(["playing", "preparing", "paused"]), press: z.number().int(),
      manual: z.boolean(), stopped: z.boolean(), outcome: z.enum(["pasted", "empty", "failed", "cancelled", "timeout"]),
      queued: z.number().int(), gesture: z.enum(["tap", "hold", "double"]),
      takes: z.union([z.literal(1), z.literal(2)]).default(1), ending: z.union([z.literal(0), z.literal(1)]).default(0),
      manualBefore: z.boolean().optional() }));
    const rows = schema.parse(JSON.parse(readFileSync(process.env.VOICELAYER_F5_CASES!, "utf8")));
    const native = z.array(z.array(z.record(z.string(), z.unknown()))).parse(JSON.parse(readFileSync(process.env.VOICELAYER_F5_WIRE!, "utf8")));
    const half = process.env.VOICELAYER_F5_HALF;
    const middle = Math.ceil(rows.length / 2);
    const begin = half === "second" ? middle : 0, end = half === "first" ? middle : rows.length;
    if (!half) expect(native).toHaveLength(rows.length);
    else if (native.length !== rows.length) throw new Error("Native F5 command count mismatch");
    modelReplay = true;
    let replayed = 0;
    const daemonWire: { requestID: string; resumes: boolean; events: unknown[] }[] = [];
    for (let index = begin; index < end; index++) {
      const row = rows[index];
      resetSelectionReadQueueForTests();
      const firstPlayer = players.length, firstEvent = events.length;
      const takes = Array.from({ length: row.takes }, () => ({
        result: deferred<{ text: string | null; failed: boolean }>(), mic: deferred<void>(),
      }));
      let captures = 0;
      const wait = spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
        const take = takes[captures++];
        expect(take, `unexpected capture row ${index}`).toBeDefined();
        expect(isPlaybackPaused(), `open mic row ${index}`).toBe(true);
        options?.onCaptureStart?.();
        return finishBarCapture(take.mic.promise, "fixture.wav", async () => {
          const outcome = await take.result.promise;
          if (outcome.failed) throw new Error("model capture failure");
          return outcome.text;
        });
      });
      const speakText = spyOn(tts, "speakText").mockImplementation((text, _kind, identity) => start("edge", text, identity));
      try {
        await handleSocketCommand({ cmd: "speak_text", text: "One two", source: "selection", id: `owner-${index}` });
        const original = handles.at(-1)!;
        if (row.initial !== "preparing") await playerBarrier.at(firstPlayer);
        clockMs += Math.min(row.press * 1000, 4000);
        let records = 0;
        for (const payload of native[index]) {
          const control = { ...payload };
          if (control.cmd === "record" && records++ > 0) {
            // N6 opens B after A's physical recorder exits, while A's result remains pending.
            takes[0].mic.resolve();
            await fixtureCheckpoint();
          }
          if (control.cmd === "pause" || control.cmd === "resume") {
            const current = events.slice(firstEvent).findLast(event => event.type === "playback_state" || event.state === "speaking");
            // Rebind the native fixture's symbolic player to the daemon's fresh scoped identity.
            delete control.playback_id; delete control.generation;
            if (current) { control.playback_id = current.playback_id; control.generation = current.generation; }
          }
          const command = parseCommand(JSON.stringify(control));
          if (!command) throw new Error(`Invalid native command row ${index}`);
          const ack = await handleSocketCommand(command);
          expect(ack, `row ${index} ${command.cmd}`).not.toMatchObject({ outcome: "reject" });
          await fixtureCheckpoint();
        }
        expect(captures, `row ${index}`).toBe(row.takes);
        for (let queued = 0; queued < row.queued; queued++) {
          expect(await handleSocketCommand({ cmd: "speak_text", id: `queued-${index}-${queued}`, text: `Queued ${queued}`,
            source: "selection", queue: true })).toMatchObject({ outcome: "accept", reason: "queued" });
        }
        const parked = events.slice(firstEvent).findLast(event => event.type === "playback_state" && event.state === "paused");
        if (row.initial !== "preparing") expect(parked?.offset_ms, `word row ${index}`).toBe(Math.min(Math.floor(row.press / 2) * 2000, 4000));
        const ending = takes[row.ending];
        ending.mic.resolve();
        ending.result.resolve({ text: row.outcome === "pasted" ? "fixture transcript" : null, failed: row.outcome === "failed" });
        if (takes.length === 2) {
          await fixtureCheckpoint();
          expect(events.slice(firstEvent).filter(event => event.type === "playback_state" && event.state === "resumed"),
            `partial settle row ${index}`).toHaveLength(0);
          // Lane I retains FIFO delivery even when B finishes first. The other take still owns the loan.
          const remaining = takes[1 - row.ending];
          remaining.mic.resolve(); remaining.result.resolve({ text: null, failed: false });
        }
        await settleRecordingJobs(); await fixtureCheckpoint();
        const manual = row.initial === "paused" || row.manualBefore === true || row.manual;
        if (!row.stopped && !manual && (row.initial === "preparing" || row.press < 4)) {
          await playerBarrier.at(firstPlayer + (row.initial === "preparing" ? 0 : 1));
          expect(events.slice(firstEvent).filter(event => event.type === "playback_state" && event.state === "resumed")).toHaveLength(1);
          expect(events.slice(firstEvent).findLast(event => event.state === "speaking")?.playback_offset_ms)
            .toBe(row.initial === "preparing" ? 0 : Math.min(Math.floor(row.press / 2) * 2000, 4000));
        } else {
          expect(events.slice(firstEvent).filter(event => event.type === "playback_state" && event.state === "resumed")).toHaveLength(0);
          if (!row.stopped && manual) expect(isPlaybackPaused()).toBe(true);
          if (!row.stopped && !manual) await original.done; // End-of-read sentinel: complete without a player.
        }
        expect(acknowledgeDictationDelivery("stale-take", "stale-take")).toBe(false);
        daemonWire.push({ requestID: `owner-${index}`,
          resumes: !row.stopped && !manual && (row.initial === "preparing" || row.press < 4),
          events: events.slice(firstEvent).map(event => JSON.parse(serializeEvent(event))) });
        stopPlayback();
        for (let i = firstPlayer; i < players.length; i++) players[i].exit.resolve(0);
        await original.done;
        await awaitCurrentPlayback();
        replayed++;
      } finally {
        for (const take of takes) { take.mic.resolve(); take.result.resolve({ text: null, failed: false }); }
        await settleRecordingJobs(); wait.mockRestore(); speakText.mockRestore();
        stopPlayback();
      }
    }
    expect(replayed).toBe(end - begin);
    if (process.env.VOICELAYER_F5_DAEMON_WIRE) writeFileSync(process.env.VOICELAYER_F5_DAEMON_WIRE, JSON.stringify(daemonWire));
    console.log(`Replayed ${replayed} TLC F5 native command scenarios through real daemon, PlaybackQueueManager and Lane I take settlement`);
  }, 360_000); // Hang guard: 3 × the 120 s GitHub timeout observed before splitting the replay.

  for (const phase of ["preparing", "playing"] as const) {
    it(`R2-01 refused automatic resume releases ${phase} read and retains its History text`, async () => {
      holdFirstSynth = holdSynth = phase === "preparing";
      const text = "Keep this whole read in History.";
      const archive = beginSpeechArchive(text);
      await archive.settled();
      const h = speakLongRead(text, { engine: "edge", voice: "fixture", rate: "+0%" }, Date.now(), { archiveContext: archive.context });
      handles.push(h);
      if (phase === "preparing") await synthBarrier.at(0);
      else await playerBarrier.at(0);
      const capture = tts.pauseForF5Capture();
      await capture.ready;
      effectiveStateSpy.mockReturnValue("transcribing");
      try {
        capture.settle();
        expect(isPlaybackPaused()).toBe(false);
        expect(events.find(e => e.type === "playback_outcome" && e.reason === "resume-refused")).toBeDefined();
      } finally { effectiveStateSpy.mockReturnValue("idle"); capture.settle(); }
      await h.done;
      await flushSpeechArchives();
      expect(readFileSync(join(archive.context.path, "input.txt"), "utf8")).toBe(text);
      const metadata = JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8"));
      expect(metadata.speech.state).toBe(phase === "preparing" ? "cancelled" : "stopped");
      expect(archive.failures).toEqual([]);
      holdFirstSynth = holdSynth = false;
      const later = start("edge", "A later read works.");
      await playerBarrier.at(phase === "preparing" ? 0 : 1);
      stopPlayback(); await later.done;
    });
  }

  for (const control of ["settle", "manual", "stop"] as const) {
    it(`R2-01 F5 holds a read before its first chunk (${control})`, async () => {
      autoPlay = true;
      const capture = deferred<string | null>();
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(() => capture.promise)));
      const h = start("edge", "One two three four.");
      const ack = handleSocketCommand({ cmd: "record", take_id: `preparing-${control}` });
      await fixtureCheckpoint();
      expect(await ack).toMatchObject({ outcome: "accept" });
      await synthBarrier.at(0);
      await fixtureCheckpoint();
      expect(players).toHaveLength(0);
      expect(isPlaybackPaused()).toBe(true);
      if (control === "manual") expect(await handleSocketCommand({ cmd: "pause" })).toMatchObject({ outcome: "accept", reason: "manual pause" });
      if (control === "stop") expect(await handleSocketCommand({ cmd: "stop", scope: "speech" })).toMatchObject({ outcome: "accept" });
      capture.resolve(null);
      await settleRecordingJobs();
      await fixtureCheckpoint();
      if (control === "settle") {
        await h.done;
        expect(players).toHaveLength(1);
      } else {
        expect(players).toHaveLength(0);
        if (control === "manual") expect(isPlaybackPaused()).toBe(true);
        stopPlayback();
        await h.done;
      }
    });
  }

  it("S2 a later structured player launch failure cannot strand bounded prefetch", async () => {
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio")));
    const h = start("clone", "## Status\n" + "- Keep every complete word in this read.\n".repeat(8));
    await playerBarrier.at(0);
    for (let i = 0; i < 4; i++) await fixtureCheckpoint();
    failPlayerSpawn = true; players[0].exit.resolve(0);
    const deadline = deferred<{ error: string }>();
    const timer = setTimeout(() => deadline.resolve({ error: "completion deadline" }), 500);
    try { expect(await Promise.race([h.completion, deadline.promise])).toEqual({ error: "Speech playback failed: player-error" }); }
    finally { clearTimeout(timer); }
  });


  it("R1C playback wait includes audio enqueued by captured short-speech preparation", async () => {
    await speak("First fixture.", { voice: "en-US-JennyNeural" });
    await playerBarrier.at(0);
    holdSynth = true;
    const preparing = speak("Later fixture.", { voice: "en-US-JennyNeural" });
    const synthesis = await synthBarrier.at(1);
    let finished = false;
    const wait = awaitCurrentPlayback().then(() => { finished = true; });
    try {
      players[0].exit.resolve(0);
      await fixtureCheckpoint();
      synthesis.exit.resolve(0);
      await preparing;
      await playerBarrier.at(1);
      await fixtureCheckpoint();
      expect(finished).toBe(false);
    } finally {
      synthesis.exit.resolve(0);
      await preparing;
      for (const player of players) player.exit.resolve(0);
      await wait;
    }
    expect(finished).toBe(true);
  });

  for (const fault of ["playerEnded", "finish"] as const) it(`SPEECH-WIRE ${fault} archive fault still delivers completion observer`, async () => {
    const outcomes: unknown[] = [];
    spies.push(spyOn(LiveSpeechArchive.prototype, fault).mockImplementation(() => { throw Error("synthetic archive fault"); }));
    autoPlay = true;
    await speak("Callback fixture.", { voice: "en-US-JennyNeural", onPlaybackComplete: outcome => { outcomes.push(outcome); } });
    await awaitCurrentPlayback();
    expect(outcomes).toHaveLength(1);
  });

  it("SPEECH-WIRE rejected player-end and terminal writes preserve exactly one caller outcome", async () => {
    const archive = beginSpeechArchive("persistence fault callback"); await archive.settled();
    const write = speechArchiveWriter.write.bind(speechArchiveWriter), outcomes: unknown[] = [];
    const failed = spyOn(speechArchiveWriter, "write").mockImplementation(async (...args) => {
      if (args[1].kind === "end" || args[1].kind === "move" && args[1].to === "completed") throw Error("synthetic persistence failure");
      return write(...args);
    });
    autoPlay = true;
    try {
      await speak("Persistence fixture.", { archiveContext: archive.context, voice: "en-US-JennyNeural", onPlaybackComplete: outcome => { outcomes.push(outcome); } });
      await awaitCurrentPlayback(); await archive.settled();
      expect(outcomes).toHaveLength(1); expect(archive.failures.map(f => f.operation.kind)).toEqual(["end", "move"]);
    } finally { failed.mockRestore(); }
    await archive.retryFailed();
    const m = JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8"));
    expect(m.speech.state).toBe("completed");
    expect(m.speech.transitions.filter((t: { to: string }) => t.to === "completed")).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
  });

  for (const mode of ["short", "long"] as const) it(`SPEECH-WIRE ${mode} starts its first player while durable admission is held`, async () => {
    const gate = deferred<void>(), write = speechArchiveWriter.write.bind(speechArchiveWriter);
    let entered = false;
    spies.push(spyOn(speechArchiveWriter, "write").mockImplementation(async (...args) => { entered = true; await gate.promise; return write(...args); }));
    autoPlay = true;
    try {
      const work = mode === "short" ? speak("Latency fixture.", { voice: "en-US-JennyNeural" }) : start("edge", "Latency fixture.").done;
      await playerBarrier.at(0);
      expect(entered).toBe(true);
      const source = players[0].argv.at(-1)!;
      await work; await awaitCurrentPlayback();
      // Cleanup is requested after the player exits, but the writer still owns its source.
      expect(existsSync(source)).toBe(true);
      await fixtureCheckpoint(); // Controls/event loop progress while durable storage remains gated.
    } finally { gate.resolve(); await flushSpeechArchives(); }
  });

  for (const engine of ["edge", "clone"] as const) {
    it(`SPEECH-WIRE live ${engine} archive records actual generation and completion`, async () => {
      autoPlay = true;
      if (engine === "clone") spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio")));
      const archive = beginSpeechArchive("  **Original** selection\n");
      await archive.settled();
      const h = speakLongRead("Actual generated words.", { engine, voice: "fixture", rate: "+0%" }, Date.now(), { archiveContext: archive.context });
      handles.push(h); await h.done; await flushSpeechArchives();
      const m = JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8"));
      expect(m.speech.state).toBe("completed");
      expect(m.speech.generated[0]).toMatchObject({ text: "Actual generated words.", engine: engine === "edge" ? "edge-tts" : "qwen3-tts" });
      expect(existsSync(join(archive.context.path, m.speech.generated[0].audio_path))).toBe(true);
      expect(readFileSync(join(archive.context.path, "input.txt"), "utf8")).toBe("  **Original** selection\n");
    });
  }
  it("SPEECH-WIRE player errors persist failed rather than stopped", async () => {
    failPlayerSpawn = true;
    const archive = beginSpeechArchive("Failure fixture.");
    await archive.settled();
    const h = speakLongRead("Failure fixture.", { engine: "edge", voice: "fixture", rate: "+0%" }, Date.now(), { archiveContext: archive.context });
    handles.push(h); await h.done; await flushSpeechArchives();
    expect(JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8")).speech.state).toBe("failed");
  });
  it("SPEECH-WIRE Ask archives its real spoken question", async () => {
    const create = speechReceipts.createSpeakReceipt;
    let context: speechReceipts.SpeakArchiveContext | undefined;
    spies.push(spyOn(speechReceipts, "createSpeakReceipt").mockImplementation(request => {
      const receipt = create(request);
      if (receipt.kind === "created" && request.request_source === "ask_prompt") context = receipt.context;
      return receipt;
    }));
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
    spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")));
    autoPlay = true;
    const answer = await handleVoiceAsk({ message: "  Durable question?  ", voice: "en-US-JennyNeural", timeout_seconds: 5 });
    expect(answer.isError).not.toBe(true);
    expect(context).toBeDefined();
    await flushSpeechArchives();
    const m = JSON.parse(readFileSync(join(context!.path, "metadata.json"), "utf8"));
    expect(m.speech).toMatchObject({ state: "completed", generated: [{ text: "Durable question?" }] });
    expect(readFileSync(join(context!.path, "input.txt"), "utf8")).toBe("  Durable question?  ");
  });
  it("SPEECH-WIRE real pause and resume persist the same output", async () => {
    const archive = beginSpeechArchive("Pause fixture.");
    await archive.settled();
    const h = speakLongRead("Pause fixture.", { engine: "edge", voice: "fixture", rate: "+0%" }, Date.now(), { archiveContext: archive.context });
    handles.push(h); await playerBarrier.at(0);
    expect(pausePlayback().outcome).toBe("accept");
    await flushSpeechArchives();
    expect(JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8")).speech.state).toBe("paused");
    expect(tts.resumePlayback().outcome).toBe("accept");
    await playerBarrier.at(1); players[1].exit.resolve(0); await h.done; await flushSpeechArchives();
    expect(JSON.parse(readFileSync(join(archive.context.path, "metadata.json"), "utf8")).speech.transitions.map((t: { to: string }) => t.to))
      .toEqual(["preparing", "playing", "paused", "playing", "completed"]);
  });
  it("SPEECH-PACING prepares the next waveform while current audio plays", async () => {
    holdDecoder = true;
    const h = start("edge", "First short sentence. " + "More words for the next sentence. ".repeat(5));
    await decoderBarrier.at(0);
    decoders[0].exit.resolve(0);
    await playerBarrier.at(0);
    await synthBarrier.at(1);
    await fixtureCheckpoint();
    expect(decoders.length).toBe(2);
    // Inject 700 ms of preparation inside a 1000 ms playing chunk.
    clockMs += 700;
    decoders[1].exit.resolve(0);
    await fixtureCheckpoint();
    clockMs += 300;
    const previousAudioEnded = clockMs;
    players[0].exit.resolve(0);
    await playerBarrier.at(1);
    expect(clockMs - previousAudioEnded).toBe(0);
    expect(decoders.length).toBe(2); // No decode starts at the join.
    players[1].exit.resolve(0);
    await h.done;
  });

  it("SPEECH-PACING dismisses before slow History persistence", async () => {
    holdHistory = true;
    const h = start("edge", "Finished now.");
    await playerBarrier.at(0);
    clockMs += 1000;
    players[0].exit.resolve(0);
    await historyBarrier.at(0);
    expect(events.some(e => e.type === "state" && e.state === "idle" && e.source === "playback")).toBe(true);
    clockMs += 6500; // Persistence is still blocked long after the idle event.
    histories[0].exit.resolve(0);
    await h.done;
  });

  it("SPEECH-PACING final audio dismisses while clone alignment is still reaping", async () => {
    const fixture = cloneFixture();
    const h = start("clone", "Finished clone.");
    await playerBarrier.at(0);
    await fixture.entered.at(0);
    clockMs += 1000;
    players[0].exit.resolve(0);
    await fixtureCheckpoint();
    expect(events.some(e => e.type === "state" && e.state === "idle" && e.source === "playback")).toBe(true);
    expect(getPlaybackQueueDepth()).toBeGreaterThan(0); // Capture safety still waits for the child.
    for (const release of releaseAlignments) release();
    await h.done;
  });

  it("SPEECH-PACING measures clone startup separately from waveform preparation", async () => {
    const parts: string[] = [];
    spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(async part => {
      if (!parts.length) clockMs += 900; // Injected engine time, not a hardware benchmark.
      parts.push(part);
      return Buffer.from("clone audio");
    }));
    holdDecoder = true;
    const h = start("clone", "First sentence. " + "The rest of this read is synthesized in the background. ".repeat(8));
    await decoderBarrier.at(0);
    expect(parts[0]).toBe(chunkTextForLongRead("First sentence. " + "The rest of this read is synthesized in the background. ".repeat(8))[0]);
    clockMs += 300;
    holdDecoder = false;
    for (const child of decoders) child.exit.resolve(0);
    await playerBarrier.at(0);
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(1200);
    autoPlay = true;
    players[0].exit.resolve(0);
    await h.done;
  });

  it("SEL11 preserves request identity and original-text hash in Preparing and player receipts", async () => {
    const identity = { request_id: "selection-B", text_hash: createHash("sha256").update("**hello** world").digest("hex") };
    const h = speakLongRead("hello world", { engine: "edge", voice: "fixture", rate: "+0%" }, Date.now(), identity);
    handles.push(h);
    await playerBarrier.at(0);
    await fixtureCheckpoint();
    const receipts = events.filter(e => e.type === "state" && e.state === "speaking");
    expect(receipts.length).toBeGreaterThanOrEqual(2);
    for (const receipt of receipts) expect(receipt).toMatchObject(identity);
    players[0].exit.resolve(0);
    await h.done;
  });

  for (const [size, tuned, engine] of [
    [13, false, "f5-tts-mlx"],
    [240, true, "xtts-v2"],
    [241, true, "f5-tts-mlx"],
    [300, false, "f5-tts-mlx"],
    [301, false, "qwen3-tts"],
    [350, false, "qwen3-tts"],
    [350, true, "qwen3-tts"],
  ] as const) it(`speech delivery: F5-TTS cascade preserves ${size} characters (XTTS=${tuned})`, async () => {
    const root = mkdtempSync(join(TEST_TMP, "f5-brief-"));
    const priorTmp = process.env.TMPDIR;
    const marker = "Choose amber.";
    const prefix = {
      13: "",
      240: "Read this sample. ".repeat(12) + "Last note. ",
      241: "Read this sample. ".repeat(12) + "Final word. ",
      300: "Read this sample. ".repeat(15) + "Final direction. ",
      301: "Read this sample. ".repeat(15) + "Final directions. ",
      350: "Read this sample. ".repeat(18) + "Final words. ",
    };
    const brief = prefix[size] + marker;
    const generated: string[] = [];
    const fallback: string[] = [];
    try {
      expect(brief.length).toBe(size);
      const bin = join(root, ".voicelayer/venv/bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "python3"), "");
      const ref = join(root, "reference.wav");
      writeFileSync(ref, "synthetic reference");
      // Load the bridges synchronously so the fixture home is restored before any await.
      process.env.TMPDIR = root;
      const { bridge, tunedBridge } = withChildFixtureEnv({ HOME: root }, () => ({
        bridge: require(`../tts/f5tts.ts?fixture=${size}-${tuned}`) as typeof f5,
        tunedBridge: require(`../tts/xtts.ts?fixture=${size}-${tuned}`) as typeof xtts,
      }));
      if (tuned) {
        const xttsBin = join(root, ".voicelayer/xtts-finetune-env/bin");
        mkdirSync(xttsBin, { recursive: true, mode: 0o700 });
        writeFileSync(join(xttsBin, "python3"), "", { mode: 0o700 });
        const training = join(root, ".voicelayer/voices/fixture/fine-tuned-model/run/training");
        const run = join(training, "GPT_XTTS_fixture");
        const originals = join(training, "XTTS_v2.0_original_model_files");
        mkdirSync(run, { recursive: true });
        mkdirSync(originals);
        for (const path of [join(run, "config.json"), join(run, "best_model.pth"), join(originals, "vocab.json")]) {
          writeFileSync(path, "synthetic");
        }
      }
      expect(tunedBridge.isXTTSAvailable("fixture")).toBe(tuned);
      spies.push(
        spyOn(qwen, "loadProfile").mockReturnValue({ name: "fixture", engine: "f5-tts-mlx",
          reference_clip: ref, reference_text: "sample", reference_clips: [], model_path: root,
          fallback: "jenny", created: "2026-01-01" }),
        spyOn(xtts, "isXTTSAvailable").mockImplementation(tunedBridge.isXTTSAvailable),
        spyOn(xtts, "synthesizeXTTS").mockImplementation(tunedBridge.synthesizeXTTS),
        spyOn(f5, "isF5TTSAvailable").mockImplementation(bridge.isF5TTSAvailable),
        spyOn(f5, "synthesizeF5TTS").mockImplementation(bridge.synthesizeF5TTS),
        spyOn(qwen, "synthesizeCloned").mockImplementation(async part => {
          fallback.push(part);
          return Buffer.from("synthetic clone");
        }),
        spyOn(binaries, "resolveBinary").mockImplementation(name => name),
        spyOn(generation, "runSpeechGeneration").mockImplementation(async argv => {
          const script = argv[2];
          const output = JSON.parse((script.match(/^    output_path=(.*),$/m) ??
            script.match(/^torchaudio\.save\((.*), wav, 24000\)$/m))![1]) as string;
          if (!output.startsWith(root + "/")) throw new Error("Unisolated generation output");
          generated.push(JSON.parse(script.match(/^    (?:generation_)?text=(.*),$/m)![1]));
          writeFileSync(output, "synthetic wave");
          return 0;
        }),
      );
      const fakeSync = Bun.spawnSync;
      Bun.spawnSync = ((argv: string[]) => {
        if (argv.includes("libmp3lame")) writeFileSync(argv.at(-1)!, "synthetic mp3");
        return fakeSync(argv, { env: process.env });
      }) as unknown as typeof Bun.spawnSync;
      autoPlay = true;
      const result = await speak(brief, { voice: "fixture", rate: "+0%", waitForPlayback: true });
      expect(result.engine).toBe(engine);
      expect(generated).toEqual(engine === "qwen3-tts" ? [] : [brief]);
      expect(fallback).toEqual(engine === "qwen3-tts" ? [brief] : []);
      expect(players).toHaveLength(1);
    } finally {
      if (priorTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmp;
      rmSync(root, { recursive: true, force: true });
    }
  }, 4000);

  function cloneFixture() {
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio")));
    spies.push(spyOn(qwen, "loadProfile").mockReturnValue({ engine: "qwen3-tts", reference_clips: [], reference_clip: "", fallback: "jenny" } as any));
    const entered = fixtureBarrier<alignment.CloneAlignmentRequest>();
    const pending: ReturnType<typeof deferred<alignment.CloneAlignmentResult>>[] = [];
    const reaps: ReturnType<typeof deferred<number>>[] = [];
    spies.push(spyOn(alignment, "alignCloneAudio").mockImplementation(request => {
      const result = deferred<alignment.CloneAlignmentResult>(); pending.push(result); entered.push(request);
      // This pending adapter represents an unreaped native child, not preparation.
      const reap = deferred<number>(); reaps.push(reap);
      request.onChildSpawned?.(reap.promise);
      void result.promise.then(() => reap.resolve(0));
      releaseAlignments.push(() => result.resolve({ status: "untimed", identity: {} as any, words: [] })); return result.promise;
    }));
    const result = (request: alignment.CloneAlignmentRequest): alignment.CloneAlignmentResult => ({
      status: "partial", identity: { requestId: request.requestId, chunkId: request.chunkId, playbackRate: request.playbackRate,
        audioSha256: createHash("sha256").update(readFileSync(request.audioPath)).digest("hex") },
      words: Array.from(request.displayText.matchAll(/\S+/gu), (word, i) => ({ text: word[0], displayRange: { start: word.index, end: word.index + word[0].length },
        offset_ms: i === 1 ? null : i * 100, duration_ms: i === 1 ? null : 80 })),
    });
    return { entered, pending, reaps, result };
  }

  for (const route of ["speak", "long"] as const) it(`CLN1b ${route}: playback starts before partial timings and preserves display indices`, async () => {
    const fixture = cloneFixture(), display = "Export MP3 now.";
    if (route === "speak") await speak(display, { voice: "fixture", rate: "+50%" });
    else { const h = speakLongRead(display, { engine: "clone", voice: "fixture", rate: "+50%" }); handles.push(h); }
    await playerBarrier.at(0);
    expect(events.some(e => e.type === "subtitle")).toBe(false);
    const request = await fixture.entered.at(0);
    expect(request.audioPath).toBe(players[0].argv.at(-1)!);
    expect(request).toMatchObject({ displayText: display, speechText: "Export M P three now.", playbackRate: 1, lowPriority: true });
    const published = fixtureBarrier<any>();
    spies.push(spyOn(socket, "broadcast").mockImplementation(event => { events.push(structuredClone(event)); if (event.type === "subtitle") published.push(event); }));
    fixture.pending[0].resolve(fixture.result(request));
    expect(await published.at(0)).toEqual({ type: "subtitle", words: [], aligned_words: [
      { word_index: 0, text: "Export", offset_ms: 0, duration_ms: 80 },
      { word_index: 1, text: "MP3", offset_ms: null, duration_ms: null },
      { word_index: 2, text: "now.", offset_ms: 200, duration_ms: 80 },
    ], duration_ms: 1000 });
    // WORDTIME1: the finished read's history entry keeps the timings replay will re-broadcast.
    players[0].exit.resolve(0);
    if (route === "long") await handles[0].done; else await awaitCurrentPlayback();
    // A long read persists the timeline it showed: the null token gets its in-chunk estimate (WORDTIME1 S3).
    expect(getHistoryEntry(0)?.alignedWords).toEqual(route === "speak" ? (await published.at(0)).aligned_words : [
      { word_index: 0, text: "Export", offset_ms: 0, duration_ms: 80 },
      { word_index: 1, text: "MP3", offset_ms: 80, duration_ms: 120, estimated: true },
      { word_index: 2, text: "now.", offset_ms: 200, duration_ms: 80 },
    ]);
  });

  for (const cmd of ["stop", "cancel"] as const) it(`R2 ${cmd} ack waits for alignment child reap after audio exits`, async () => {
    const f = cloneFixture(), h = start("clone", "Question?"); await playerBarrier.at(0); const request = await f.entered.at(0);
    if (cmd === "cancel") { players[0].exit.resolve(0); await h.done; }
    let acknowledged = false;
    const ack = Promise.resolve(handleSocketCommand({ cmd, playback_elapsed_ms: 250 })).then(() => { acknowledged = true; });
    await h.done; await fixtureCheckpoint(); expect(request.signal!.aborted).toBe(true); expect(acknowledged).toBe(false);
    releaseAlignments[0](); await ack; expect(acknowledged).toBe(true);
  });
  for (const failed of [false, true]) it(`R2 scoped terminal and quiesced-attempt fences include alignment child reap; failed=${failed}`, async () => {
    const f = cloneFixture(); let playback: any;
    await speak("Question?", { voice: "fixture", onPlaybackQueued: handle => { playback = handle; } });
    await playerBarrier.at(0); await f.entered.at(0);
    if (failed) players[0].exit.reject(new Error("fixture player exit")); else players[0].exit.resolve(0);
    await playback.exited;
    const settled: string[] = [], mark = (label: string, work: Promise<unknown>) => work.then(() => settled.push(label), () => settled.push(label));
    const waits = [mark("terminal", playback.playerExited), mark("snapshot", playback.waitForPlayerExit()), mark("drain", awaitCurrentPlayback())];
    await fixtureCheckpoint(); expect(settled).toEqual([]); releaseAlignments[0](); await Promise.all(waits); expect(settled.sort()).toEqual(["drain", "snapshot", "terminal"]);
  });
  it("R2 Ask cannot start capture until its clone alignment child is reaped", async () => {
    const f = cloneFixture();
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    const answer = handleVoiceAsk({ message: "Question?", voice: "fixture", timeout_seconds: 5 });
    await playerBarrier.at(0); await f.entered.at(0); players[0].exit.resolve(0);
    await fixtureCheckpoint(); await Bun.sleep(5); expect(capture).not.toHaveBeenCalled();
    releaseAlignments[0](); await answer; expect(capture).toHaveBeenCalledTimes(1);
  });
  it("INT1 Ask starts capture while cancelled binary lookup is still held, with no alignment child", async () => {
    const f = cloneFixture(), lookup = deferred<string>(), entered = fixtureBarrier<void>();
    spies.push(spyOn(binaries, "resolveBinaryAsync").mockImplementation(async name => {
      if (name === "ffmpeg") return "ffmpeg";
      entered.push(); return lookup.promise;
    }));
    releaseAlignments.push(() => lookup.resolve("fixture-binary"));
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    const answer = handleVoiceAsk({ message: "Question?", voice: "fixture", timeout_seconds: 5 });
    await playerBarrier.at(0); await entered.at(0); players[0].exit.resolve(0);
    try {
      expect(await Promise.race([answer.then(() => "captured"), Bun.sleep(150).then(() => "blocked")])).toBe("captured");
      expect(capture).toHaveBeenCalledTimes(1); expect(f.pending).toHaveLength(0);
    } finally { lookup.resolve("fixture-binary"); await answer; }
  });
  it("INT1 Ask waits for the spawned child, then captures while adapter cleanup is still held", async () => {
    const f = cloneFixture();
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    const answer = handleVoiceAsk({ message: "Question?", voice: "fixture", timeout_seconds: 5 });
    await playerBarrier.at(0); const request = await f.entered.at(0); players[0].exit.resolve(0);
    await fixtureCheckpoint(); expect(request.signal!.aborted).toBe(true); expect(capture).not.toHaveBeenCalled();
    f.reaps[0].resolve(137);
    expect(await Promise.race([answer.then(() => "captured"), Bun.sleep(150).then(() => "blocked")])).toBe("captured");
    expect(capture).toHaveBeenCalledTimes(1); releaseAlignments[0](); await answer;
  });
  for (const confirmed of [true, false]) it(`INT1 R2 P1 rejected child exit permits a second alignment and later Ask; confirmed=${confirmed}`, async () => {
    const f = cloneFixture(), failure = new Error("fixture child exit watcher failed");
    const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
    let playback: any;
    await speak("First question?", { voice: "fixture", onPlaybackQueued: handle => { playback = handle; } });
    const terminal = playback.playerExited.then(() => "ready", () => "unconfirmed");
    await playerBarrier.at(0); const request = await f.entered.at(0);
    f.reaps[0].reject(failure); await fixtureCheckpoint();
    // The adapter's final reap attempt independently confirms termination, or
    // reports the physical state as unknown, before artifact cleanup completes.
    request.onChildrenReaped?.(confirmed ? undefined : failure);
    releaseAlignments[0](); players[0].exit.resolve(0); await playback.exited;
    const firstState = await terminal;
    await speak("Second question?", { voice: "fixture" }); await playerBarrier.at(1);
    expect(await Promise.race([f.entered.at(1).then(() => "spawned"), Bun.sleep(150).then(() => "missing")])).toBe("spawned");
    expect(f.reaps).toHaveLength(2);
    if (confirmed) expect(firstState).toBe("ready");
    else expect(logs.mock.calls.some(([line]) => /alignment.*unconfirmed/i.test(String(line)))).toBe(true);
    releaseAlignments[1](); players[1].exit.resolve(0); await awaitCurrentPlayback();
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    autoPlay = true;
    const answer = await handleVoiceAsk({ message: "Question?", voice: "fixture", timeout_seconds: 5 });
    expect(answer.isError).not.toBe(true); expect(capture).toHaveBeenCalledTimes(1);
    expect(getPlaybackQueueDepth()).toBe(0);
  });
  it("R2 replacement audio starts while cancelled alignment cleanup is still held", async () => {
    const f = cloneFixture(), old = start("clone", "Old question?"); await playerBarrier.at(0); await f.entered.at(0);
    const replacement = start("edge", "New answer."); await playerBarrier.at(1); await old.done;
    expect(players).toHaveLength(2); releaseAlignments[0](); stopPlayback(); await replacement.done;
  });

  for (const stale of ["requestId", "chunkId", "audioSha256", "playbackRate", "text", "audio", "stop", "seek", "recording", "transcribing"] as const)
    it(`CLN1b drops ${stale} alignment and cancels owned work`, async () => {
      const fixture = cloneFixture(); start("clone", "Export MP3 now."); await playerBarrier.at(0);
      const request = await fixture.entered.at(0), result = fixture.result(request);
      if (stale === "stop") stopPlayback();
      else if (stale === "seek") { seekPlayback(0); await playerBarrier.at(1); }
      else if (stale === "recording" || stale === "transcribing") {
        recording.setRecordingState(stale); expect(request.signal!.aborted).toBe(true); recording.setRecordingState("idle");
      } else if (stale === "text") result.words[0].text = "wrong";
      else if (stale === "audio") writeFileSync(request.audioPath, "replaced audio");
      else (result.identity as any)[stale] = stale === "playbackRate" ? 2 : "stale";
      fixture.pending[0].resolve(result);
      await fixtureCheckpoint(); await Bun.sleep(25);
      expect(events.some(e => e.type === "subtitle")).toBe(false);
      // Release any seek replacement's deferred alignment before teardown.
      for (let i = 1; i < fixture.pending.length; i++) fixture.pending[i].resolve({ ...result, status: "untimed" });
    });

  it("CLN1b next chunk playback never waits for old alignment and publishes local offsets", async () => {
    const fixture = cloneFixture(); start("clone"); await playerBarrier.at(0);
    const first = await fixture.entered.at(0), oldResult = fixture.result(first);
    expect(qwen.synthesizeCloned).toHaveBeenCalledTimes(3);
    players[0].exit.resolve(0); await playerBarrier.at(1);
    expect(first.signal!.aborted).toBe(true);
    fixture.pending[0].resolve(oldResult);
    const second = await fixture.entered.at(1);
    expect(events.some(e => e.type === "subtitle")).toBe(false);
    expect(events.filter(e => e.state === "speaking").at(-1).long_read.chunk_start_ms).toBe(1000);
    const published = fixtureBarrier<any>();
    spies.push(spyOn(socket, "broadcast").mockImplementation(event => { events.push(structuredClone(event)); if (event.type === "subtitle") published.push(event); }));
    fixture.pending[1].resolve(fixture.result(second));
    expect((await published.at(0)).aligned_words[0].offset_ms).toBe(0);
    expect(second.chunkId).toBe("1");
  });

  it("T1 r2: a finished long read binds its own saved entry; Back never resolves it to a newer same-text entry", async () => {
    resetHeardQueueForTests();
    const display = "A long read Back must replay with its own audio.";
    autoPlay = true; await start("edge", display).done;
    const saved = loadHistory().find(entry => entry.text === display)!;
    expect(saved).toBeDefined();
    writeFileSync(TTS_HISTORY_FILE + ".unheard.mp3", "unheard");
    addToHistory(display, TTS_HISTORY_FILE + ".unheard.mp3", "UNHEARD-voice");
    expect(hasPreviousRead()).toBe(true);
    expect(playPreviousRead()).toMatchObject({ outcome: "accept" });
    await fixtureCheckpoint();
    const replay = events.filter(e => e.type === "state" && e.state === "speaking").at(-1);
    expect(replay.voice).toBe(saved.voice);
    expect(replay.voice).not.toBe("UNHEARD-voice");
  });

  for (const engine of ["edge", "clone", "fallback"] as const) it(`SPK1 normalizes ${engine} long reads while display/history stay original`, async () => {
    const display = "Play MP3 from INCIDENT-INVENTORY.md.";
    const spoken = engine === "clone" ? "Play M P three from incident inventory dot M D." : "Play MP3 from incident inventory dot M D.";
    const calls: string[] = [];
    if (engine !== "edge") spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(async part => {
      calls.push(part); return engine === "fallback" ? null : Buffer.from("fixture audio");
    }));
    autoPlay = true; await start(engine === "edge" ? "edge" : "clone", display).done;
    if (engine === "fallback") expect(calls).toEqual(["Play M P three from incident inventory dot M D."]);
    expect(engine === "clone" ? calls : synths.map(s => s.argv.find(a => a.startsWith("--text="))!.slice(7))).toEqual([spoken]);
    expect(events.find(e => e.state === "speaking" && !e.long_read?.preparing).text).toBe(display);
    expect(loadHistory()[0].text).toBe(display);
    if (engine === "clone") expect(events.some(e => e.type === "subtitle")).toBe(false);
    else expect(events.find(e => e.type === "subtitle").words.map((w: any) => w.text)).toEqual(display.split(" "));
  });

  for (const cmd of ["stop", "cancel"] as const) it(`R1-1 ${cmd} ack waits for history and file disposal`, async () => {
    holdSynth = true; holdHistory = true;
    const h = start(); await playerBarrier.at(0); await synthBarrier.at(1);
    let acknowledged = false;
    const ack = Promise.resolve(handleSocketCommand({ cmd, playback_elapsed_ms: 250 })).then((value) => { acknowledged = true; return value; });
    const history = await historyBarrier.at(0);
    await fixtureCheckpoint();
    expect(acknowledged).toBe(false);
    const inputs = historyInputs[0].map((line) => line.slice(6, -1));
    expect(inputs.every(existsSync)).toBe(true);
    history.exit.resolve(0); await ack; await h.done; await flushSpeechArchives();
    expect(inputs.every((path) => !existsSync(path))).toBe(true);
  });

  it("R1-1 voice_ask waits for the captured cancelled generation before its prompt", async () => {
    holdSynth = true; holdHistory = true;
    const old = start(); await playerBarrier.at(0); await synthBarrier.at(1);
    clockMs += 250;
    // Lane B: an ask parks a live read instead of cancelling it, so the cancelled generation here is a
    // read the user stopped just before asking; its history teardown still gates the prompt.
    stopPlayback(250);
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true, owner: { pid: process.pid, sessionId: "fixture", startedAt: new Date().toISOString() } }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    holdSynth = false; autoPlay = true;
    tts.preemptLongRead(); // This case explicitly owns cancellation; Ask now parks a playing read.
    const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
    const history = await historyBarrier.at(0); await fixtureCheckpoint();
    expect(synths).toHaveLength(2); expect(capture).not.toHaveBeenCalled();
    holdHistory = false; history.exit.resolve(0); await answer; await old.done;
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("HISTDUP1 stopped history keeps the whole text and names chunks with no audio", async () => {
    holdSynth = true; const h = start(); await playerBarrier.at(0); await synthBarrier.at(1);
    await handleSocketCommand({ cmd: "stop", playback_elapsed_ms: 250 }); await h.done;
    const [entry] = loadHistory(), count = events.find((e) => e.state === "speaking" && !e.long_read?.preparing).long_read.chunk_count;
    expect(entry.text).toBe(text);
    // Chunk 0 played; chunk 1 was killed mid-synthesis; the rest never started.
    expect(historyInputs[0]).toHaveLength(1);
    expect(entry.audioMissingChunks).toEqual(Array.from({ length: count - 1 }, (_, i) => i + 1));
  });

  it("R1-6 a replacement read cannot synthesize while the predecessor history job is running", async () => {
    holdSynth = true; holdHistory = true;
    const old = start(); await playerBarrier.at(0); await synthBarrier.at(1);
    stopPlayback(200); const history = await historyBarrier.at(0);
    const current = start(); await fixtureCheckpoint();
    expect(synths).toHaveLength(2);
    holdHistory = false; history.exit.resolve(0); await old.done;
    const next = await synthBarrier.at(2); next.exit.resolve(0); await playerBarrier.at(1);
    stopPlayback(100); await current.done;
  });

  it("R1-6 ordinary speak cannot synthesize while cancelled history is running", async () => {
    holdSynth = true; holdHistory = true;
    const old = start(); await playerBarrier.at(0); await synthBarrier.at(1);
    clockMs += 250;
    holdSynth = false; autoPlay = true;
    const next = speak("A new update."); const history = await historyBarrier.at(0); await fixtureCheckpoint();
    expect(synths).toHaveLength(2);
    holdHistory = false; history.exit.resolve(0); await next; await old.done;
  });

  it("R1-7 stop during amplitude preparation never starts afplay and completes as not-started", async () => {
    const actualRun = longReadRunner.runLongRead;
    const starts: Promise<boolean>[] = [];
    spies.push(spyOn(longReadRunner, "runLongRead").mockImplementation((texts, id, signal, deps, lookahead) =>
      actualRun(texts, id, signal, { ...deps, play: (...args) => {
        const playback = deps.play(...args); starts.push(playback.started); return playback;
      } }, lookahead)));
    holdSynth = true; holdDecoder = true;
    const h = start(); const decoder = await decoderBarrier.at(0);
    expect(players).toHaveLength(0);
    const stopped = handleSocketCommand({ cmd: "stop" });
    await stopped; await h.done; await fixtureCheckpoint();
    expect(await starts[0]).toBe(false);
    expect(decoder.killed).toBe(true); expect(players).toHaveLength(0);
    expect(events.some((e) => e.state === "speaking" && !e.long_read?.preparing)).toBe(false);
    expect(events.find((e) => e.type === "playback_outcome")).toMatchObject({ status: "skipped", stopped_at_ms: 0 });
    expect(loadHistory()).toHaveLength(0);
  });

  it("stop socket kills in-flight edge synthesis and player without retry or later spawns", async () => {
    holdSynth = true; const h = start(); await synthBarrier.at(1); await playerBarrier.at(0);
    expect(players[0].synthCount).toBe(2);
    // Chunk one is still held; first audio depends only on chunk zero completion.
    expect(synths[1].killed).toBe(false);
    const ack = await handleSocketCommand({ cmd: "stop", playback_elapsed_ms: 250 });
    expect(ack).toMatchObject({ outcome: "accept" }); await h.done;
    expect(synths[1].killed).toBe(true); expect(players[0].killed).toBe(true);
    expect(synths).toHaveLength(2); expect(players).toHaveLength(1);
    expect(loadHistory()).toHaveLength(1); expect(historyInputs[0]).toHaveLength(1);
  });

  for (const cmd of ["stop", "cancel"] as const) for (const guard of ["clear", "recording", "admission"] as const)
    it(`FX-2.1 ${cmd} during initial synthesis preserves idle ownership (${guard})`, async () => {
      const admission = guard === "admission" ? reserveCaptureAdmission() : undefined;
      if (guard === "admission") expect(admission).toBeDefined();
      try {
        holdSynth = true;
        // First request is held too: consume the auto-complete slot before starting.
        synths.push({ argv: [], exit: deferred<number>(), killed: false });
        const h = start(); const synth = await synthBarrier.at(0);
        expect(getPlaybackQueueDepth()).toBe(1);
        expect(events.find((event) => event.state === "speaking")).toMatchObject({
          text: "Preparing speech…", long_read: { id: h.id, preparing: true },
        });
        if (guard === "recording") spies[2].mockReturnValue("recording");
        const ack = await handleSocketCommand({ cmd }); await h.done; await awaitCurrentPlayback();
        expect(ack).toMatchObject({ outcome: "accept" }); expect(synth.killed).toBe(true);
        expect(players).toHaveLength(0); expect(loadHistory()).toHaveLength(0); expect(getPlaybackQueueDepth()).toBe(0);
        const states = events.filter((event) => event.type === "state");
        expect(states.filter((event) => event.state === "idle")).toHaveLength(guard === "clear" ? 1 : 0);
        if (guard === "clear") expect(states.at(-1)).toEqual({ type: "state", state: "idle", source: "playback" });
      } finally { admission?.release(); }
    });

  it("TELE1 Preparing carries the whole display document and each chunk's first token, once", async () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} keeps its own break and enough words to fill a chunk.`).join("\n\n");
    const h = start("edge", paragraphs); await fixtureCheckpoint();
    const preparing = events.find((event) => event.state === "speaking" && event.long_read?.preparing);
    const texts = chunkTextForLongRead(paragraphs);
    expect(texts.length).toBeGreaterThan(1);
    expect(preparing.long_read).toMatchObject({ id: h.id, chunk_count: texts.length, text: paragraphs });
    let words = 0;
    expect(preparing.long_read.chunk_word_starts).toEqual(texts.map((chunk) => { const at = words; words += chunk.split(/\s+/).length; return at; }));
    await playerBarrier.at(0);
    const played = events.find((event) => event.state === "speaking" && !event.long_read?.preparing);
    expect(played.text).toBe(texts[0]); // synthesis chunking and per-chunk text are unchanged
    expect(played.long_read.text).toBeUndefined();
  });

  it("P14b structured reads attach layout to every player receipt and to retained replay", async () => {
    // PROSODY v2 (b): this test used to pin "legacy synthesis/chunks" (one request "two. Alpha. 3. Beta.").
    // A numbered list is now planned utterances: each spoken number is its own request followed by the
    // 250 ms number pause (N1), so the list is two chunks of four requests. Layout, subtitles and replay
    // guarantees are unchanged and still asserted below.
    autoPlay = true;
    const structuredDisplay = projectStructuredSpeech("2. Alpha.\n3. Beta.");
    const h = speakLongRead(structuredDisplay.speechText, { engine: "edge", voice: "fixture", rate: "+0%" },
      Date.now(), { request_id: "structured-read", structuredDisplay });
    handles.push(h); await h.done; await flushSpeechArchives();
    const played = events.filter(event => event.state === "speaking" && !event.long_read?.preparing);
    expect(played.map(event => event.text)).toEqual(["2.", "Alpha.\n3. Beta."]);
    const preparing = events.find(event => event.long_read?.preparing);
    expect(preparing.long_read.display.text).toBe(structuredDisplay.speechText);
    expect(JSON.parse(serializeEvent(preparing)).long_read.display).toEqual(preparing.long_read.display);
    expect(preparing.long_read.display.blocks.map((block: { marker: string }) => block.marker)).toEqual([undefined, undefined]);
    for (const event of played) expect(event.long_read.display.text).toBe(event.text);
    // Each receipt carries its own slice of the list blocks, not an empty or whole-document layout.
    expect(played.map(event => event.long_read.display.blocks.map((block: { kind: string; word_start: number; word_end: number; starts_block: boolean }) =>
      [block.kind, block.word_start, block.word_end, block.starts_block]))).toEqual([
      [["list-item", 0, 1, true]],
      [["list-item", 0, 1, false], ["list-item", 1, 3, true]],
    ]);
    expect(synths.map(synth => synth.argv.find(arg => arg.startsWith("--text=")))).toEqual(["--text=two.", "--text=Alpha.", "--text=three.", "--text=Beta."]);
    expect(events.filter(event => event.type === "subtitle").flatMap(event => event.words.map((word: { text: string }) => word.text)))
      .toEqual(["2.", "Alpha.", "3.", "Beta."]);
    expect(played.every(event => event.request_id === "structured-read")).toBe(true);
    const before = events.length;
    expect(seekPlayback(0, "readback", played[0].readback_id)).toMatchObject({ outcome: "accept" });
    await awaitCurrentPlayback();
    const replayed = events.slice(before).filter(event => event.state === "speaking" && !event.long_read?.preparing);
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed[0]).not.toBe(played[0]);
    expect(replayed[0].long_read.display).toEqual(played[0].long_read.display);
    expect(replayed[0].text).toBe(played[0].text);
  });

  for (const route of ["socket", "mcp"] as const)
  for (const engine of ["edge", "clone"] as const) it(`S3 F4 ${route} ${engine}: completed Replay preserves the original structured document`, async () => {
    autoPlay = true;
    if (engine === "clone") cloneFixture();
    const structuredDisplay = projectStructuredSpeech("## Release notes\n\n**Fixed:** שלום client/server.\n\n" +
      Array.from({ length: 45 }, (_, i) => `${i + 1}. Item ${i} keeps its formatting after completion.`).join("\n") +
      "\n\n```ts\nconst answer = 42;\n```");
    const h = speakLongRead(structuredDisplay.speechText, { engine, voice: "fixture", rate: "+0%" },
      Date.now(), { structuredDisplay });
    handles.push(h);
    await h.done;
    await awaitCurrentPlayback();
    const original = events.find(event => event.long_read?.preparing).long_read.display;
    const entry = getHistoryEntry();
    expect(entry?.text.length).toBeGreaterThan(2000);
    expect(entry).toMatchObject({ text: original.text, display: original });
    expect(entry?.audioMissingChunks).toBeUndefined();
    const before = events.length;
    if (route === "socket") expect(handleSocketCommand({ cmd: "replay" })).toMatchObject({ outcome: "accept" });
    else expect((await handleReplay({ index: 0 })).isError).not.toBe(true);
    await awaitCurrentPlayback();
    const replayed = events.slice(before).find(event => event.state === "speaking");
    expect(replayed).toBeDefined();
    const wire = JSON.parse(serializeEvent(replayed));
    expect(wire.text).toBe(original.text);
    expect(wire.display).toEqual(original);
    expect(wire.long_read).toBeUndefined();
  });

  it("PLAYER0 new speakLongRead cannot stop another agent's active or queued job", async () => {
    const other = playAudioNonBlocking("foreign-current.mp3"); await playerBarrier.at(0);
    const pending = playAudioNonBlocking("foreign-pending.mp3");
    let skipped = false; void pending.exited.then(o => { skipped = o.status !== "completed"; });
    start("edge", "New long read."); await fixtureCheckpoint();
    expect(players[0].killed).toBe(false); expect(skipped).toBe(false);
    players[0].exit.resolve(0); await other.exited;
    await playerBarrier.at(1); players[1].exit.resolve(0); await pending.exited;
  });

  it("new long read preempts the old generation and stale results never restart it", async () => {
    const finishes = spyOn(LiveSpeechArchive.prototype, "finish"); spies.push(finishes);
    holdSynth = true; const old = start(); await synthBarrier.at(1); await playerBarrier.at(0);
    const current = start(); await synthBarrier.at(2);
    expect(finishes).toHaveBeenCalledWith("stopped", "REPLACED");
    expect(synths[1].killed).toBe(true); synths[2].exit.resolve(0);
    await playerBarrier.at(1); stopPlayback(120); await Promise.all([old.done, current.done]);
    expect(players).toHaveLength(2);
    expect(events.filter((e) => e.state === "speaking" && !e.long_read?.preparing).map((e) => e.long_read.id)).toEqual([old.id, current.id]);
  });

  it("ordinary speak preempts a long read while retaining short-speech semantics", async () => {
    holdSynth = true; const old = start(); await synthBarrier.at(1); await playerBarrier.at(0);
    holdSynth = false; await speak("A short update."); await playerBarrier.at(1);
    expect(synths[1].killed).toBe(true); stopPlayback(); await old.done;
  });

  for (const engine of ["edge", "clone", "fallback"] as const) for (const readText of ["A single sentence.", text])
    it(`REP1 restarts ${engine} ${readText === text ? "multi" : "one"}-chunk reads at global zero`, async () => {
    if (engine !== "edge") spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(engine === "clone" ? Buffer.from("fixture audio") : null));
    holdSynth = true; const h = start(engine === "edge" ? "edge" : "clone", readText); await playerBarrier.at(0);
    const generation = h.generation;
    clockMs += 250;
    expect(handleSocketCommand({ cmd: "replay", id: "restart" })).toMatchObject({ outcome: "accept", id: "restart" });
    await playerBarrier.at(1);
    expect(players[0].killed).toBe(true);
    expect(players[1].argv).toEqual(players[0].argv);
    expect(h.generation).toBe(generation + 1);
    expect(cancelPlayback({ id: h.id, generation })).toBe(false);
    expect(events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1)).toMatchObject({
      playback_offset_ms: 0, long_read: { id: h.id, chunk_index: 0, chunk_start_ms: 0 },
    });
    clockMs += 100; stopPlayback(100); await h.done;
    // HISTDUP1: the restart re-heard chunk 0; history holds the whole text once and each
    // synthesized chunk once (clone may have chunk 1 ready; edge's is still held).
    expect(loadHistory()).toHaveLength(1); expect(loadHistory()[0].text).toBe(readText);
    expect(new Set(historyInputs[0]).size).toBe(historyInputs[0].length);
    expect(historyInputs[0].length).toBeGreaterThanOrEqual(1);
  });

  it("REP1 replays the prefix after a cross-chunk seek without resynthesis", async () => {
    const h = start(); await playerBarrier.at(0); await fixtureCheckpoint();
    expect(seekPlayback(1250).outcome).toBe("accept"); await playerBarrier.at(1);
    expect(events.filter(e => e.state === "speaking").at(-1).long_read.chunk_index).toBe(1);
    const count = synths.length;
    expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept"); await playerBarrier.at(2);
    expect(players[2].argv).toEqual(players[0].argv); expect(synths).toHaveLength(count);
    expect(events.filter(e => e.state === "speaking").at(-1)).toMatchObject({ playback_offset_ms: 0, long_read: { id: h.id, chunk_index: 0 } });
    stopPlayback(100); await h.done;
  });

  it("REP1 repeated clicks coalesce while reaping and preserve foreign queued work", async () => {
    holdPlayerExit = true;
    const h = start("edge", "Owned sentence."); await playerBarrier.at(0);
    const foreign = playAudioNonBlocking("foreign-pending.mp3", { text: "Foreign" });
    let settled = false; void foreign.exited.then(() => { settled = true; });
    for (let i = 0; i < 4; i++) expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept");
    await fixtureCheckpoint(); expect(players).toHaveLength(1); expect(settled).toBe(false);
    players[0].exit.resolve(143); await playerBarrier.at(1);
    expect(players[1].argv.at(-1)).toBe("foreign-pending.mp3"); expect(players[1].killed).toBe(false);
    players[1].exit.resolve(0); await foreign.playerExited; await playerBarrier.at(2);
    expect(players[2].argv).toEqual(players[0].argv);
    players[2].exit.resolve(0); await h.done;
    expect(players).toHaveLength(3); expect(loadHistory()).toHaveLength(1);
  });

  it("REP1 Stop wins while the old replay player has not physically exited", async () => {
    holdPlayerExit = true;
    const h = start("edge", "Owned sentence."); await playerBarrier.at(0);
    expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept");
    let acknowledged = false;
    const stopped = Promise.resolve(handleSocketCommand({ cmd: "stop" })).then(ack => { acknowledged = true; return ack; });
    await fixtureCheckpoint(); expect(acknowledged).toBe(false); expect(players).toHaveLength(1);
    players[0].exit.resolve(143); expect(await stopped).toMatchObject({ outcome: "accept" }); await h.done;
    expect(players).toHaveLength(1); expect(getPlaybackQueueDepth()).toBe(0);
  });

  for (const stop of [false, true]) it(`REP1 restart during amplitude preparation preserves decoder ownership; Stop=${stop}`, async () => {
    holdDecoder = true;
    const h = start("edge", "Owned sentence."); const decoder = await decoderBarrier.at(0);
    expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept");
    if (stop) {
      stopPlayback(); await h.done;
      expect(await h.started).toHaveProperty("error"); expect(players).toHaveLength(0);
      expect(loadHistory()).toHaveLength(0);
    } else {
      await playerBarrier.at(0);
      expect(events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1)).toMatchObject({
        playback_offset_ms: 0, long_read: { id: h.id, chunk_index: 0 },
      });
      stopPlayback(100); await h.done;
    }
    expect(decoder.killed).toBe(true); expect(decoders).toHaveLength(1);
    expect(getPlaybackQueueDepth()).toBe(0);
  });

  it("REP1 FX-3 replay re-arms the replacement watchdog and retires the old deadline", async () => {
    jest.useFakeTimers();
    try {
      const h = start("edge", "Owned sentence."); await playerBarrier.at(0);
      jest.advanceTimersByTime(500); clockMs += 500;
      expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept"); await playerBarrier.at(1);
      expect(players[0].signals).toEqual(["SIGTERM"]);
      // The original player's deadline (2 x 1000 ms + 30 s + 250 ms confirmation from t=0) passes first.
      jest.advanceTimersByTime(31_750); clockMs += 31_750; await fixtureCheckpoint();
      expect(players[1].signals).toEqual([]);
      jest.advanceTimersByTime(499); clockMs += 499; await fixtureCheckpoint();
      expect(players[1].signals).toEqual([]);
      jest.advanceTimersByTime(1); clockMs += 1; await fixtureCheckpoint();
      expect(players[1].signals).toEqual(["SIGKILL"]); await h.done;
      expect(await h.completion).toMatchObject({ error: "Speech playback failed: player-error" });
      expect(events.filter(e => e.type === "error" && /watchdog/.test(e.message))).toHaveLength(1);
    } finally { jest.useRealTimers(); }
  });

  // T17 (M4 2026-11-18 07:17Z, VoiceBar 2.4.3): three Replays, word-click seeks, then the next chunk played on its own
  // from zero while clone synthesis and waveform decode ran 30-50x slower than normal. That healthy player outlived its
  // audio by more than the old fixed 5 s margin, was SIGKILLed, and the read died.
  it("T17 FX-3 the owner's replay-then-seek sequence never kills the next chunk's slow but healthy player", async () => {
    jest.useFakeTimers();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const tick = async (ms: number) => { jest.advanceTimersByTime(ms); clockMs += ms; await fixtureCheckpoint(); };
    const playing = () => events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    try {
      const h = start(); await playerBarrier.at(0);
      players[0].exit.resolve(0); await playerBarrier.at(1); await synthBarrier.at(2);
      let next = 2;
      for (let i = 0; i < 3; i++) {
        await tick(700);
        expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("accept");
        await playerBarrier.at(next++);
        expect(playing()).toMatchObject({ playback_offset_ms: 0, long_read: { id: h.id, chunk_index: 0 } });
      }
      // Forward into chunk 1, back into chunk 0, forward again: every seek is a new player with its own budget.
      for (const offset of [1_250, 250, 1_500]) {
        await tick(300);
        expect(seekPlayback(offset)).toMatchObject({ outcome: "accept", offset_ms: offset });
        await playerBarrier.at(next++);
        expect(playing().playback_offset_ms).toBe(offset);
      }
      expect(players.slice(0, next - 1).every(player => !player.signals.includes("SIGKILL"))).toBe(true);
      // The seeked chunk 1 player ends naturally; chunk 2 starts from its own zero.
      players[next - 1].exit.resolve(0);
      const slow = await playerBarrier.at(next++); await fixtureCheckpoint();
      const edge = playing();
      expect(edge.long_read.chunk_index).toBe(2);
      const audioMs = edge.chunk_duration_ms;
      expect(audioMs).toBeGreaterThan(0);
      // Starved host: the player is still running 9 s past its audio plus the old 5 s margin, then exits on its own.
      await tick(audioMs + 5_000 + 9_000);
      expect(slow.signals).toEqual([]);
      expect(events.some(e => e.type === "error" && /watchdog/.test(e.message))).toBe(false);
      slow.exit.resolve(0); await playerBarrier.at(next);
      expect(playing().long_read.chunk_index).toBe(3);
      stopPlayback(); await h.done;
      expect(await h.completion).not.toHaveProperty("error");
    } finally { warn.mockRestore(); jest.useRealTimers(); }
  });

  it("REP1 explicitly rejects Replay before the prefix is synthesized", async () => {
    holdSynth = true; synths.push({ argv: [], exit: deferred<number>(), killed: false });
    const h = start(); await synthBarrier.at(0);
    expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("reject");
    expect(events.some(e => e.type === "error" && /Replay prefix audio unavailable/.test(e.message))).toBe(true);
    expect(synths[1].killed).toBe(false); expect(players).toHaveLength(0);
    stopPlayback(); await h.done;
  });

  for (const missingIndex of [0, 1]) it(`REP1 reports unavailable prefix chunk ${missingIndex} and leaves its current player intact`, async () => {
    const h = start(); await playerBarrier.at(0);
    for (let i = 0; i <= missingIndex; i++) { players[i].exit.resolve(0); await playerBarrier.at(i + 1); }
    unlinkSync(players[missingIndex].argv.at(-1)!);
    const generation = h.generation;
    expect(handleSocketCommand({ cmd: "replay" }).outcome).toBe("reject"); await fixtureCheckpoint();
    expect(events.some(e => e.type === "error" && e.source === "seek" && /prefix.*unavailable/i.test(e.message))).toBe(true);
    expect(h.generation).toBe(generation);
    expect(players[missingIndex + 1].killed).toBe(false); expect(players).toHaveLength(missingIndex + 2);
    stopPlayback(100); await h.done;
  });

  it("Lane B: voice_ask parks a playing read at its word, keeps its in-flight synthesis and restores it from that word", async () => {
    holdSynth = true; const old = start(); await synthBarrier.at(1); await playerBarrier.at(0);
    // 50 ms into chunk 0: the fixture's words start every 12 ms, so the audio is on word 4 (48 ms).
    clockMs += 50;
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true, owner: { pid: process.pid, sessionId: "fixture", startedAt: new Date().toISOString() } }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    holdSynth = false; autoPlay = true;
    const answer = await handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
    expect(answer.isError).not.toBe(true); expect(capture).toHaveBeenCalledTimes(1);
    // The read was parked, not cancelled: its synthesis kept going and its player was only quiesced.
    expect(synths[1].killed).toBe(false); expect(players[0].killed).toBe(true);
    // Chunk 1 was synthesizing (held by the fixture) when the ask came; it finishes now and the read plays on.
    synths[1].exit.resolve(0);
    await old.done;
    const resumed = events.filter(e => e.type === "playback_state" && e.state === "resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ word_index: 4, chunk_offset_ms: 48 });
    expect(players.length).toBeGreaterThan(2);
    expect(playbackSessionViolations()).toEqual([]);
  });

  // Lane B night item 3 (the N4 guard's limit): a read that replaced another waits for that read's teardown
  // before its runner exists. An ask arriving then must park it in preparation, never cancel it, and the read
  // plays from its first word once its audio exists. The paused-ask stack (30de9c06) cancelled it here.
  it("Lane B: voice_ask over a read still preparing (no runner yet) parks it and plays it once its audio exists", async () => {
    holdPlayerExit = true;
    start("edge", "Alpha replaced read."); await playerBarrier.at(0);
    const bravo = start("edge", "Bravo preparing read.");
    await fixtureCheckpoint();
    // Bravo waits on Alpha's teardown (its player has not exited): no runner, no synthesis, no player yet.
    expect(players).toHaveLength(1); expect(synths).toHaveLength(1);
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true, owner: { pid: process.pid, sessionId: "fixture", startedAt: new Date().toISOString() } }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
    await fixtureCheckpoint();
    // Alpha's player exits; only now can Bravo's runner start.
    holdPlayerExit = false; players[0].exit.resolve(143); autoPlay = true;
    expect((await answer).isError).not.toBe(true); expect(capture).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) await fixtureCheckpoint();
    const bravoSpeaking = events.filter(e => e.type === "state" && e.state === "speaking" && /Bravo/.test(e.text ?? ""));
    expect(bravoSpeaking.length, "the read the ask found preparing plays after the ask").toBeGreaterThan(0);
    expect(events.some(e => e.type === "playback_outcome" && e.reason === "replaced" && /Bravo/.test(e.text ?? ""))).toBe(false);
    expect(bravoSpeaking.at(-1)).toMatchObject({ playback_offset_ms: 0 });
    await bravo.done;
    expect(playbackSessionViolations()).toEqual([]);
  });

  // Statechart gap 1: a read still synthesizing its first chunk behind short agent speech. The old hold paused its
  // admission through pausePlayback, which the agent's playing job refused as stale; preemptLongRead("ask") then
  // cancelled the read. The admission is parked directly now and the read plays once the ask is over.
  it("statechart gap 1: voice_ask over a read preparing behind agent speech parks it (never cancels it)", async () => {
    holdSynth = true; holdFirstSynth = true;
    const agentWords = [{ text: "Agent", offset_ms: 0, duration_ms: 400 }, { text: "speech.", offset_ms: 400, duration_ms: 400 }];
    const agentFile = join(mkdtempSync(join(TEST_TMP, "gap1-")), "agent.mp3");
    writeFileSync(agentFile, "fake audio");
    const agent = playAudioNonBlocking(agentFile, { text: "Agent speech.", voice: "fixture", durationMs: 800, wordBoundaries: agentWords });
    const agentPlayer = await playerBarrier.at(0);
    const read = start("edge", "Charlie reads behind the agent.");
    await synthBarrier.at(0);
    // Only the read's first chunk stays synthesizing; the ask's own prompt synthesizes normally.
    holdSynth = false;
    spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true, owner: { pid: process.pid, sessionId: "fixture", startedAt: new Date().toISOString() } }));
    const capture = spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "fixture answer")); spies.push(capture);
    const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
    await fixtureCheckpoint();
    expect(synths[0].killed, "the read's synthesis keeps going").toBe(false);
    expect(events.some(e => e.type === "playback_outcome" && /Charlie/.test(e.text ?? ""))).toBe(false);
    // The ask waits for the agent's short speech (FX-2), then asks; the read waits parked.
    autoPlay = true; agentPlayer.exit.resolve(0); await agent.exited;
    expect((await answer).isError).not.toBe(true); expect(capture).toHaveBeenCalledTimes(1);
    synths[0].exit.resolve(0);
    for (let i = 0; i < 20; i++) await fixtureCheckpoint();
    await read.done;
    expect(events.filter(e => e.type === "state" && e.state === "speaking" && /Charlie/.test(e.text ?? "")).length).toBeGreaterThan(0);
    expect(playbackSessionViolations()).toEqual([]);
  });

  // Statechart gap 3: the runner's seek (a word click across chunks) reaches the engine as Seek / SeekDone.
  it("statechart gap 3: a cross-chunk word seek drives the engine through seeking at its word", async () => {
    const { playbackSessionEngine } = await import("../playback/ledger");
    const h = start();
    await playerBarrier.at(0);
    let wait = 0;
    while (!events.some(e => e.type === "speech_words" && e.wordOffset > 0) && wait++ < 50) await fixtureCheckpoint();
    const next = events.find(e => e.type === "speech_words" && e.wordOffset > 0);
    expect(tts.seekSpeechWord(h.id, next.wordOffset, "gap3")).toMatchObject({ outcome: "accept" });
    await playerBarrier.at(1); await fixtureCheckpoint();
    const log = playbackSessionEngine().log.filter(entry => entry.id === h.id);
    expect(log.find(entry => entry.event === "seek")).toMatchObject({ from: "playing", to: "seeking" });
    expect(log.map(entry => entry.event).slice(-3)).toEqual(["seek", "seek-done", "ready"]);
    expect(playbackSessionEngine().get(h.id)).toMatchObject({ state: "playing", cursor: next.wordOffset });
    stopPlayback(); await h.done;
  });

  it("records long-read first audio at player spawn once, including held preparation", async () => {
    recordFirstAudio("long", 9999); recordFirstAudio("short", 1234);
    const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
    holdDecoder = true; const h = start();
    await decoderBarrier.at(0);
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(9999);
    clockMs += 650; holdDecoder = false; for (const child of decoders) child.exit.resolve(0);
    await playerBarrier.at(0); await h.started;
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(650);
    expect(readTTSControlsStatus().profiles.short.last_first_audio_ms).toBe(1234);
    expect(readTTSControlsStatus().profiles.long.last_first_audio).toEqual({engine: "edge-tts", origin: "speak", fallback: false});
    clockMs += 400; players[0].exit.resolve(0); await playerBarrier.at(1);
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(650);
    expect(logs.mock.calls.filter(([line]) => String(line) === `[tts] first_audio_ms=650 profile=long engine=edge-tts voice=fixture chars=${text.length}`)).toHaveLength(1);
    stopPlayback(1200); await h.done;
  });

  it.each(["plain", "structured"])("D1 narration telemetry uses the actual long clone fallback rate for %s", async kind => {
    const previous = process.env.QA_VOICE_TTS_RATE;
    process.env.QA_VOICE_TTS_RATE = "+7%";
    const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(null));
    autoPlay = true;
    try {
      const h = speakLongRead(kind === "plain" ? "A plain fallback sentence." : "**Heading**\n\nA plain fallback sentence.", {kind: "long", engine: "clone", voice: "fixture", rate: "-10%"});
      handles.push(h); await h.done;
      expect(synths[0].argv).toContain("--rate=+7%");
      const line = logs.mock.calls.map(([line]) => String(line)).find(line => line.startsWith('{"event":"narration_generated"'));
      expect(JSON.parse(line!)).toMatchObject({engine_chosen: "edge-tts", configured_rate: "+7%", engine_tried: ["qwen3-tts", "edge-tts"], fallback_reason: "clone_synthesis_failed"});
    } finally { if (previous === undefined) delete process.env.QA_VOICE_TTS_RATE; else process.env.QA_VOICE_TTS_RATE = previous; }
  });

  it("D5 narration telemetry uses the actual short clone fallback Edge rate", async () => {
    const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
    spies.push(spyOn(qwen, "hasClonedProfile").mockReturnValue(true));
    spies.push(spyOn(qwen, "loadProfile").mockReturnValue({name: "fixture", engine: "qwen3-tts", reference_clips: [], reference_clip: "", fallback: "jenny", created: "", model_path: "fixture"}));
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(null));
    autoPlay = true;
    await speak("A simple fallback sentence.", {voice: "fixture", rate: "+12%", waitForPlayback: true});
    const actual = synths[0].argv.find(arg => arg.startsWith("--rate="))!.slice(7);
    const line = logs.mock.calls.map(([line]) => String(line)).find(line => line.startsWith('{"event":"narration_generated"'));
    expect(JSON.parse(line!)).toMatchObject({engine_chosen: "edge-tts", configured_rate: actual, engine_tried: ["qwen3-tts", "edge-tts"], engine_unavailable: ["xtts-v2", "f5-tts-mlx"], fallback_reason: "clone_synthesis_failed"});
  });

  it("D3 narration telemetry identifies a missing clone profile fallback", async () => {
    const logs = spyOn(console, "error").mockImplementation(() => {}); spies.push(logs);
    spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({kind: "short", engine: "clone", voice: "missing-fixture", rate: "-10%", rateSource: "settings", engineSource: "settings"}));
    spies.push(spyOn(qwen, "loadProfile").mockReturnValue(null));
    autoPlay = true;
    await speak("A missing profile sentence.", {waitForPlayback: true});
    const line = logs.mock.calls.map(([line]) => String(line)).find(line => line.startsWith('{"event":"narration_generated"'));
    expect(JSON.parse(line!)).toMatchObject({engine_chosen: "edge-tts", engine_tried: ["edge-tts"], engine_unavailable: ["clone-profile"], fallback_reason: "clone_profile_missing"});
  });

  it("records the actual edge engine when a long-read clone falls back", async () => {
    spies.push(spyOn(qwen, "synthesizeCloned").mockResolvedValue(null));
    autoPlay = true; await start("clone", "A sentence.").done;
    expect(readTTSControlsStatus().profiles.long.last_first_audio).toEqual({engine: "edge-tts", origin: "speak", fallback: true});
  });

  it("publishes all synthesized duration at player start after held preparation", async () => {
    holdDecoder = true; const h = start();
    const decoder = await decoderBarrier.at(0); await synthBarrier.at(1); await fixtureCheckpoint();
    holdDecoder = false; decoder.exit.resolve(0); await playerBarrier.at(0);
    expect(events.find(e => e.state === "speaking" && !e.long_read?.preparing).duration_ms).toBe(2000);
    stopPlayback(200); await h.done;
  });

  it("current seek retains admission through drain across an async player restart", async () => {
    const { updateVoiceGate } = await import("../update-gate-admission");
    const { readUpdateGateFile } = await import("../update-gate-storage");
    const originalGate = process.env.VOICELAYER_UPDATE_GATE_PATH;
    const gate = join(mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "current-seek-")), "gate.json");
    process.env.VOICELAYER_UPDATE_GATE_PATH = gate;
    try {
      const h = start(); await playerBarrier.at(0); await fixtureCheckpoint();
      const state = readUpdateGateFile(); if (state.kind !== "OPEN") throw Error("fixture gate must be open");
      const lease = { generation: state.generation + 1, operationId: crypto.randomUUID(), ownerId: crypto.randomUUID(), targetSha: "a".repeat(40) };
      expect(updateVoiceGate({ kind: "REQUEST", lease }).kind).toBe("APPLIED");
      try {
        expect(seekPlayback(250).outcome).toBe("accept");
        await playerBarrier.at(1);
        expect(events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1).playback_offset_ms).toBe(250);
      } finally { stopPlayback(); await h.done; updateVoiceGate({ kind: "CANCEL", lease }); }
    } finally {
      if (originalGate === undefined) delete process.env.VOICELAYER_UPDATE_GATE_PATH;
      else process.env.VOICELAYER_UPDATE_GATE_PATH = originalGate;
    }
  });

  it.each([false, true])("T32 paused word click crosses chunks and Play resumes there (immediate=%s)", async immediate => {
    const h = start(); await playerBarrier.at(0);
    players[0].exit.resolve(0); await playerBarrier.at(1); await synthBarrier.at(2);
    expect(pausePlayback().outcome).toBe("accept");
    await fixtureCheckpoint();
    expect(tts.seekSpeechWord(h.id, 0, "paused-cross-chunk")).toMatchObject({ outcome: "accept", offset_ms: 0 });
    expect(tts.isPlaybackPaused()).toBe(true);
    expect(events.filter(e => e.type === "playback_state").at(-1)).toMatchObject({ state: "paused", offset_ms: 0, word_index: 0 });
    expect(players).toHaveLength(2);
    if (!immediate) await fixtureCheckpoint();
    expect(tts.resumePlayback()).toMatchObject({ outcome: "accept", offset_ms: 0 });
    await playerBarrier.at(2);
    expect(events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1))
      .toMatchObject({ playback_offset_ms: 0, long_read: { chunk_index: 0 } });
    expect(playbackSessionViolations()).toEqual([]);
    stopPlayback(); await h.done;
  });

  it("T32 a failed cross-chunk resume keeps the clicked cursor and Play can retry", async () => {
    const h = start(); await playerBarrier.at(0);
    players[0].exit.resolve(0); await playerBarrier.at(1); await synthBarrier.at(2);
    pausePlayback(); await fixtureCheckpoint();
    const clicked = tts.seekSpeechWord(h.id, 1, "retry-click");
    expect(clicked.outcome).toBe("accept"); expect(clicked.offset_ms).toBeGreaterThan(0);
    holdDecoder = true;
    const conversionIndex = decoders.length;
    expect(tts.resumePlayback().outcome).toBe("accept");
    const conversion = await decoderBarrier.at(conversionIndex);
    conversion.exit.resolve(1); await fixtureCheckpoint();
    expect(events.filter(e => e.type === "error" && e.source === "seek")).not.toHaveLength(0);
    expect(tts.isPlaybackPaused()).toBe(true); expect(players).toHaveLength(2);
    holdDecoder = false;
    expect(tts.resumePlayback()).toMatchObject({ outcome: "accept", offset_ms: clicked.offset_ms });
    await playerBarrier.at(2);
    expect(events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1).playback_offset_ms).toBe(clicked.offset_ms);
    stopPlayback(); await h.done;
  });

  it("seeks across retained chunks through the real queue and converts global stop time", async () => {
    const h = start(); await playerBarrier.at(0);
    players[0].exit.resolve(0); await playerBarrier.at(1); await synthBarrier.at(2);
    clockMs += 200;
    expect(seekPlayback(250)).toMatchObject({ outcome: "accept", offset_ms: 250 });
    await playerBarrier.at(2);
    const back = events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    expect(back).toMatchObject({ playback_offset_ms: 250, long_read: { chunk_index: 0 } });
    expect(back.duration_ms).toBeGreaterThanOrEqual(2000);
    expect(synths.filter(item => item.argv.includes(synths[0].argv.find(arg => arg.startsWith("--text="))!))).toHaveLength(1);
    players[2].exit.resolve(0); await playerBarrier.at(3);
    expect(events.filter(e => e.state === "speaking").at(-1)).toMatchObject({ playback_offset_ms: 1000, long_read: { chunk_index: 1 } });
    stopPlayback(1250); await h.done;
    expect(events.filter(e => e.type === "playback_outcome").at(-1).stopped_at_ms).toBe(250);
    expect(seekPlayback(0).outcome).toBe("noop"); expect(players).toHaveLength(4);
  });

  it("T1 S2-F9: a cross-chunk seek's new player announces its identity, so Pause scoped to it is accepted", async () => {
    const h = start(); await playerBarrier.at(0);
    players[0].exit.resolve(0); await playerBarrier.at(1); await synthBarrier.at(2);
    const before = events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    expect(seekPlayback(250)).toMatchObject({ outcome: "accept" });
    await playerBarrier.at(2);
    const after = events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    expect(after).toMatchObject({ playback_offset_ms: 250, long_read: { chunk_index: 0, chunk_start_ms: 0 } });
    expect(after.chunk_duration_ms).toBeGreaterThan(250);
    expect(after.playback_id).not.toBe(before.playback_id);
    // The scope the client held before the seek is stale and is told who is current instead of failing silently.
    expect(pausePlayback({ id: before.playback_id, generation: before.generation }, 300))
      .toMatchObject({ outcome: "reject", reason: "stale", playback_id: after.playback_id, generation: after.generation });
    expect(pausePlayback({ id: after.playback_id, generation: after.generation }, 300)).toMatchObject({ outcome: "accept" });
    stopPlayback(); await h.done;
  });

  // #809 review round 2 (Codex probe): the logged M4 path, resume at generation 3 then speech_seek to a new player at
  // generation 1. The replacement announces its identity; the stale reject names it with the same logical read.
  it("Review809 logged resume gen3 then speech_seek new gen1 broadcasts the identity and names the same read", async () => {
    const h = start(); await playerBarrier.at(0);
    expect(pausePlayback({}, 0).outcome).toBe("accept");
    await fixtureCheckpoint(); expect(tts.resumePlayback().outcome).toBe("accept");
    await playerBarrier.at(1);
    const before = events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    expect(before.generation).toBe(3);
    expect(tts.seekSpeechWord(h.id, 0, "review-seek").outcome).toBe("accept");
    await playerBarrier.at(2);
    const after = events.filter(e => e.state === "speaking" && !e.long_read?.preparing).at(-1);
    expect(after.generation).toBe(1); expect(after.playback_id).not.toBe(before.playback_id);
    expect(after.utteranceId).toBe(before.utteranceId);
    expect(pausePlayback({ id: before.playback_id, generation: before.generation })).toMatchObject({
      outcome: "reject", reason: "stale", playback_id: after.playback_id, generation: 1, utterance_id: before.utteranceId });
    expect(pausePlayback({ id: after.playback_id, generation: after.generation })).toMatchObject({ outcome: "accept" });
    stopPlayback(); await h.done;
  });

  it("streams edge chunks with local subtitles, global metadata, no lost text, and one history entry", async () => {
    autoPlay = true; const h = start(); await h.done;
    const speaking = events.filter((e) => e.state === "speaking" && !e.long_read?.preparing);
    expect(speaking.length).toBeGreaterThan(1);
    expect(speaking.map((e) => e.text).join(" ")).toBe(text);
    expect(speaking.map((e) => e.long_read.chunk_start_ms)).toEqual(speaking.map((_, i) => i * 1000));
    expect(speaking.every((e) => e.long_read.id === h.id && e.long_read.chunk_count === speaking.length)).toBe(true);
    const subtitles = events.filter((e) => e.type === "subtitle");
    expect(subtitles).toHaveLength(speaking.length);
    expect(subtitles.every((e) => e.words[0].offset_ms === 0)).toBe(true);
    expect(loadHistory()).toHaveLength(1); expect(loadHistory()[0].text).toBe(text);
    expect(historyInputs[0]).toHaveLength(speaking.length);
    await flushSpeechArchives();
    for (const line of historyInputs[0]) expect(existsSync(line.slice(6, -1))).toBe(false);
  });

  it("chunks the Qwen3 tier directly and supplies the same cancellable generation", async () => {
    const longText = Array.from({ length: 1000 }, (_, i) => `Sentence ${i} has enough words to fill the next chunk.`).join(" ");
    const calls: string[] = [], signals: AbortSignal[] = [];
    spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(async (part, _voice, signal) => {
      calls.push(part); signals.push(signal!); return Buffer.from("clone audio");
    }));
    archiveBeforePlayerExit = true;
    autoPlay = true; await start("clone", longText).done;
    expect(longText.length).toBeGreaterThan(50_000);
    expect(calls.join(" ")).toBe(longText); expect(calls.length).toBeGreaterThan(1);
    expect(new Set(signals).size).toBe(1);
    expect(readTTSControlsStatus().profiles.long.last_first_audio).toEqual({engine: "qwen3-tts", origin: "speak", fallback: false});
    expect(events.some((e) => e.type === "subtitle")).toBe(false); expect(loadHistory()).toHaveLength(1);
  }, QWEN_FIXTURE_TIMEOUT_MS);

  it("history failure warns without failing a successful playback completion", async () => {
    failHistory = true; autoPlay = true;
    const warning = spyOn(console, "error").mockImplementation(() => {}); spies.push(warning);
    const h = start("edge", "A sentence.");
    expect(await h.started).toEqual({});
    expect(await h.completion).toEqual({});
    expect(warning.mock.calls.some(([line]) => String(line).includes("Long-read history could not be saved: EBADARCH"))).toBe(true);
    expect(loadHistory()).toHaveLength(0);
  });

  it("exposes first playback and reports failed playback to CLI waiters", async () => {
    const h = start("edge", "A sentence.");
    expect(await h.started).toEqual({});
    players[0].exit.resolve(1);
    expect(await h.completion).toMatchObject({ error: "Speech playback failed: player-error" });
  });

  it("reports cancellation before playback through the start lifecycle", async () => {
    recordFirstAudio("long", 9999);
    holdSynth = true;
    synths.push({ argv: [], exit: deferred<number>(), killed: false });
    const h = start(); stopPlayback();
    expect(await h.started).toEqual({ error: "Speech stopped before playback" });
    expect(readTTSControlsStatus().profiles.long.last_first_audio_ms).toBe(9999);
    await h.done;
  });

  it("keeps the ring bounded at twenty entries", async () => {
    autoPlay = true;
    for (let i = 0; i < 22; i++) { const h = speakLongRead(`Read ${i}.`, { engine: "edge", voice: "fixture", rate: "+0%" }); handles.push(h); await h.done; await flushSpeechArchives(); }
    expect(loadHistory()).toHaveLength(20); expect(new Set(loadHistory().map((e) => e.id)).size).toBe(20);
  });
  // P16b (Sol R2-2 probe, verbatim intent): F5's capture Stop/Cancel over a parked long read acknowledges at once.
  // The wait watchdog is compressed to 25 ms so a wait on the parked read fails fast instead of at 35 s.
  for (const cmd of ["stop", "cancel"] as const) it(`P16b parked long read: capture ${cmd} acknowledges without waiting for the park`, async () => {
    holdSynth = true;
    start(); await playerBarrier.at(0); await synthBarrier.at(1);
    clockMs += 250;
    expect(pausePlayback()).toMatchObject({ outcome: "accept" });
    await fixtureCheckpoint();
    const capture = spyOn(input, "getRecordingState").mockReturnValue("recording");
    const realTimer = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms: number, ...args: any[]) =>
      realTimer(fn, ms === 35000 ? 25 : ms, ...args)) as any);
    try {
      expect(await handleSocketCommand({ cmd, id: `capture-${cmd}`, ...(cmd === "stop" ? { scope: "capture" as const } : {}) })).toMatchObject({ command: cmd, outcome: "accept" });
      expect(isPlaybackPaused()).toBe(true);
    } finally { timer.mockRestore(); capture.mockRestore(); }
  });

  describe("QUEUE1 Option+F5 read queue on the real runner", () => {
    const hash = "c".repeat(64);
    // The real VoiceBar wire: A starts from idle without a queue flag; later different selections carry it.
    const select = (id: string, words: string) => handleSocketCommand({ cmd: "speak_text", id, text: words, text_hash: hash, profile: "short", source: "selection", ...(id === "A" ? {} : { queue: true }) } as any);
    const lastQueue = () => events.filter(e => e.type === "read_queue").at(-1);
    const receipts = (id: string) => events.filter(e => e.type === "state" && e.state === "speaking" && e.request_id === id);
    const settle = async () => { for (let i = 0; i < 20; i++) await fixtureCheckpoint(); await flushSpeechArchives(); };
    afterEach(() => resetSelectionReadQueueForTests());

    // Exercise the CLI wire contract in memory. No daemon, credentials or IPC.
    async function cli(args: string[], onAck?: () => void) {
      const control = createSpeechControl("fixture", async (request, observe) => {
        const ack = await handleSocketCommand(request, observe);
        onAck?.();
        return ack;
      });
      const command = await parseSpeakArgs(args, {
        readStdin: async () => "", readFile: async () => "", stdout() {}, stderr() {},
      });
      return handleMcpRequest({
        jsonrpc: "2.0", id: 1, method: "voicelayer/speech",
        params: { ...command, token: "fixture", ...(command.cmd === "speak_text" ? { source: "cli" } : {}) },
      }, undefined, undefined, control);
    }

    it("speech RPC: a failed CLI request during F5 must not launch on release", async () => {
      const opened = deferred<void>(), take = deferred<string | null>();
      const launch = spyOn(tts, "speakText");
      spies.push(launch, spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }),
        spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
          options?.onCaptureStart?.();
          opened.resolve();
          return finishSyntheticCapture(() => take.promise);
        }));
      // VoiceBar's record command opens the capture loan before the CLI submits.
      let pending: ReturnType<typeof cli>;
      try {
        expect(await handleSocketCommand({ cmd: "record", take_id: "cli-loan" })).toMatchObject({ outcome: "accept" });
        await opened.promise;
        const admission = deferred<void>();
        pending = cli(["Read after release.", "--profile", "short"], admission.resolve);
        await admission.promise;
        expect(launch).not.toHaveBeenCalled();
        expect(players).toHaveLength(0);
      } finally {
        take.resolve(null);
      }
      await settleRecordingJobs();
      await settle();
      const reply = await pending;
      expect(reply).not.toBeNull();
      if (reply?.error) {
        expect(launch).not.toHaveBeenCalled();
        expect(players).toHaveLength(0);
      } else {
        expect(reply?.result?.status).toBe("started");
        expect(launch).toHaveBeenCalledTimes(1);
        expect(players).toHaveLength(1);
      }
    }, 4000);

    it("speech RPC: --wait cannot complete when the player was interrupted without a read abort", async () => {
      const run = longReadRunner.runLongRead;
      let interrupted = false;
      spies.push(spyOn(longReadRunner, "runLongRead").mockImplementation((texts, id, signal, deps, lookahead) =>
        run(texts, id, signal, { ...deps, play: (...args) => {
          const playback = deps.play(...args);
          // The cursor can interrupt just the player, without aborting the read controller.
          void playback.started.then(started => {
            if (started && playback.interrupt) {
              interrupted = true;
              playback.interrupt();
            }
          });
          return playback;
        } }, lookahead)));
      const reply = await cli(["--wait", "A single chunk."]);
      expect(interrupted).toBe(true);
      expect(players[0].killed).toBe(true);
      expect(reply?.error?.message).toMatch(/failed|interrupted|incomplete/i);
    }, 4000);

    for (const stop of [false, true]) it(`speech RPC: --wait with ${stop ? "a second CLI stop" : "natural exit"}`, async () => {
      let settled = false;
      const waiting = cli(["--wait", "--profile", "short", "Read until the end."]).finally(() => { settled = true; });
      const player = await playerBarrier.at(0);
      await fixtureCheckpoint();
      expect(settled).toBe(false);
      if (stop) {
        // A second CLI enters the speech-only stop route after first audio.
        expect((await cli(["--stop"]))?.result?.status).toBe("accept");
        expect(player.killed).toBe(true);
      } else {
        player.exit.resolve(0);
      }
      const reply = await waiting;
      if (stop) {
        expect(reply?.error?.message ?? reply?.result?.status).toMatch(/stop|interrupt|cancel|abort/i);
      } else {
        expect(reply?.result?.status).toBe("completed");
      }
    }, 4000);

    it("R2-01 D2 two waiting reads survive F5 park and resume and play once in order", async () => {
      const opened = deferred<void>(), take = deferred<string | null>();
      const realSpeakText = tts.speakText;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }),
        spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
          options?.onCaptureStart?.(); opened.resolve();
          return finishSyntheticCapture(() => take.promise);
        }), spyOn(tts, "speakText").mockImplementation((...args) => {
          const read = realSpeakText(...args); handles.push(read); return read;
        }));
      const started = () => events.filter(e => e.type === "state" && e.state === "speaking" &&
        e.long_read?.preparing !== true).map(e => e.request_id);
      const selections = ["Alpha current read.", "Bravo waiting read.", "Charlie waiting read."];
      try {
        expect(await select("A", selections[0])).toMatchObject({ outcome: "accept" });
        await playerBarrier.at(0);
        expect(await select("B", selections[1])).toMatchObject({ outcome: "accept", reason: "queued" });
        expect(await select("C", selections[2])).toMatchObject({ outcome: "accept", reason: "queued" });
        expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });

        expect(handleSocketCommand({ cmd: "record", take_id: "queue-borrow", playback_elapsed_ms: 0 }))
          .toMatchObject({ outcome: "accept" });
        await opened.promise;
        expect(isPlaybackPaused()).toBe(true);
        expect(players[0].killed).toBe(true);
        expect(players).toHaveLength(1);
        expect(started()).toEqual(["A"]);
        expect(lastQueue(), "F5 park must keep both waiting reads")
          .toEqual({ type: "read_queue", count: 2, current_request_id: "A" });

        take.resolve(null);
        await settleRecordingJobs(tts.hasF5Capture);
        await playerBarrier.at(1);
        expect(isPlaybackPaused()).toBe(false);
        expect(events.filter(e => e.type === "playback_state" && e.state === "resumed")).toHaveLength(1);
        expect(started()).toEqual(["A", "A"]);
        expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });

        players[1].exit.resolve(0);
        await playerBarrier.at(2);
        expect(started()).toEqual(["A", "A", "B"]);
        expect(lastQueue()).toEqual({ type: "read_queue", count: 1, current_request_id: "B" });
        players[2].exit.resolve(0);
        await playerBarrier.at(3);
        expect(started()).toEqual(["A", "A", "B", "C"]);
        expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: "C" });
        players[3].exit.resolve(0);
        await Promise.all(handles.map(read => read.done));
        await awaitCurrentPlayback(); await flushSpeechArchives();
        expect(handles).toHaveLength(3);
        expect(players).toHaveLength(4);
        expect(started()).toEqual(["A", "A", "B", "C"]);
        expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
        expect(loadHistory().map(entry => entry.text).sort()).toEqual([...selections].sort());
      } finally {
        take.resolve(null); await settleRecordingJobs(tts.hasF5Capture);
        stopPlayback(); await awaitCurrentPlayback();
      }
    });

    it("R2-01 refused automatic resume through socket capture releases Option+F5 admission", async () => {
      const opened = deferred<void>(), take = deferred<string | null>();
      spies.push(spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => {
        options?.onCaptureStart?.(); opened.resolve();
        return finishSyntheticCapture(() => take.promise).finally(() => effectiveStateSpy.mockReturnValue("transcribing"));
      }));
      try {
        expect(await select("A", "Keep the interrupted source text.")).toMatchObject({ outcome: "accept" });
        await playerBarrier.at(0);
        expect(handleSocketCommand({ cmd: "record", take_id: "refused-real-take" })).toMatchObject({ outcome: "accept" });
        await opened.promise;
        take.resolve(null);
        await settleRecordingJobs(tts.hasF5Capture);
        expect(isPlaybackPaused()).toBe(false);
        expect(events.find(e => e.type === "playback_outcome" && e.reason === "resume-refused")).toBeDefined();
        await awaitCurrentPlayback();
        effectiveStateSpy.mockReturnValue("idle");
        expect(await handleSocketCommand({ cmd: "read_next", request_id: "A" })).toMatchObject({ outcome: "noop", reason: "stale" });
        expect(await select("D", "A later Option+F5 works.")).toMatchObject({ outcome: "accept" });
        await playerBarrier.at(1);
        expect(receipts("D").length).toBeGreaterThan(0);
      } finally { take.resolve(null); effectiveStateSpy.mockReturnValue("idle"); }
    });


    describe("QPRE1 prepares the next read's first chunk in the background", () => {
      const cloneProfile = { name: "fixture", engine: "qwen3-tts", model_path: "", reference_clips: [],
        reference_clip: "", fallback: "jenny", created: "" };
      for (const outcome of ["rejected", "pending", "confirmed"] as const)
      it(`G2c ${outcome} archive settlement cannot strand prepared audio or release uncertain admission`, async () => {
        const originalGate = process.env.VOICELAYER_UPDATE_GATE_PATH;
        const gate = join(mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "prefetch-")), "gate.json");
        process.env.VOICELAYER_UPDATE_GATE_PATH = gate;
        const admissions = () => readdirSync(gate + ".admissions").length;
        const archive = beginSpeechArchive("Bravo prepared selection.");
        await archive.settled();
        const settlement = deferred<void>();
        void settlement.promise.catch(() => {});
        const originalSettle = speechArchives.settleSpeechArchivesForUpdate;
        const settleSpy = spyOn(speechArchives, "settleSpeechArchivesForUpdate").mockImplementation(owner =>
          owner === archive && outcome !== "rejected" ? settlement.promise : originalSettle(owner));
        spies.push(settleSpy);
        if (outcome === "rejected") {
          const write = speechArchiveWriter.write.bind(speechArchiveWriter);
          spies.push(spyOn(speechArchiveWriter, "write").mockImplementation(async (...args) => {
            if (args[1].kind === "audio" && args[2]?.id === archive.context.id) throw Error("INVALID_INPUT");
            return write(...args);
          }));
        }
        const controller = new AbortController();
        let prepared: PreparedReadStart | undefined, failure: unknown, file: string | undefined;
        try {
          select("A", "Alpha single chunk."); await playerBarrier.at(0);
          const preparation = tts.prepareSelectionReadStart("Bravo prepared selection.", "short", "A", controller.signal, archive.context);
          void preparation.then(value => { prepared = value; }, error => { failure = error; });
          const synth = await synthBarrier.at(1);
          file = synth.argv.find(arg => arg.startsWith("--write-media="))!.slice("--write-media=".length);
          await settle();
          if (outcome === "confirmed") settlement.resolve();
          await settle();
          expect(failure).toBeUndefined();
          expect(prepared).toBeDefined(); // A pending durable waiter must never gate ownership transfer.
          expect(admissions()).toBe(outcome === "confirmed" ? 1 : 2);
          if (outcome !== "rejected") expect(existsSync(file)).toBe(true);
          else {
            expect(existsSync(file)).toBe(false);
            expect(existsSync(file.replace(".mp3", ".meta.ndjson"))).toBe(false);
          }
          // Queue clear/discard owns cleanup even while the archive waiter remains pending.
          prepared!.dispose(); prepared!.dispose();
          expect(existsSync(file)).toBe(false);
          expect(existsSync(file.replace(".mp3", ".meta.ndjson"))).toBe(false);
          if (outcome === "pending") {
            expect(admissions()).toBe(2);
            settlement.resolve(); await settle();
            expect(admissions()).toBe(1);
          }
        } finally {
          controller.abort(); settlement.resolve(); prepared?.dispose();
          await settle();
          stopPlayback(); await awaitCurrentPlayback(); await settle();
          archive.finish("cancelled", "QUEUE_CLEARED"); await flushSpeechArchives();
          if (file) for (const path of [file, file.replace(".mp3", ".meta.ndjson")]) { try { unlinkSync(path); } catch {} }
          settleSpy.mockRestore();
          process.env.VOICELAYER_UPDATE_GATE_PATH = originalGate;
        }
      });
      it("S2 leaves prepared audio held until a predecessor finishes settling", async () => {
        select("A", "Alpha single chunk."); await playerBarrier.at(0);
        spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
          kind: "short", engine: "clone", voice: "fixture", rate: "+0%",
          engineSource: "settings", rateSource: "settings",
        }), spyOn(qwen, "loadProfile").mockReturnValue(cloneProfile),
        spyOn(qwen, "synthesizeCloned").mockResolvedValue(Buffer.from("clone audio")));
        const prepare = tts.prepareSelectionReadStart, ready = deferred<void>();
        spies.push(spyOn(tts, "prepareSelectionReadStart").mockImplementation(async (...args) => {
          const prepared = await prepare(...args); ready.resolve(); return prepared;
        }));
        select("B", "## Bravo heading\n\n1. Read the next item."); await ready.promise; await settle();
        const take = spyOn(PreparedReadStart.prototype, "take"); spies.push(take);
        holdPlayerExit = true;
        try {
          expect(handleSocketCommand({ cmd: "read_next", request_id: "A" })).toMatchObject({ outcome: "accept" });
          await settle();
          expect(players[0].killed).toBe(true);
          expect(take).not.toHaveBeenCalled();
          expect(players).toHaveLength(1);
        } finally {
          stopPlayback(); holdPlayerExit = false; players[0].exit.resolve(143); await awaitCurrentPlayback();
        }
      });
      for (const playing of [false, true]) for (const command of ["stop", "read_next"] as const)
      it(`S2 ${command} aborts clone prefetch while ${playing ? "playing" : "preparing"}`, async () => {
        const heading = playing ? "Choose the complete release verification record and read every saved result before deciding whether this implementation is ready for review" : "Choose";
        spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
          kind: "short", engine: "clone", voice: "fixture", rate: "+0%",
          engineSource: "settings", rateSource: "settings",
        }), spyOn(qwen, "loadProfile").mockReturnValue(cloneProfile));
        const source = `## ${heading}\n- Red apple\n- Green pear\n- Blue sky`;
        const planned = planProsody({ readText: source, projection: projectSpeakableText(source, [], "clone"),
          engine: "clone", listNumbers: "inline", concurrency: 1, prebuffer: true });
        let running = 0, maximum = 0;
        const pending = deferred<void>();
        const clone = spyOn(qwen, "synthesizeCloned").mockImplementation(async (text, _voice, signal) => {
          maximum = Math.max(maximum, ++running);
          try {
            if (text === planned.segments[0].text || text.startsWith("Bravo")) return Buffer.from("clone audio");
            pending.resolve();
            await new Promise<void>(resolve => {
              if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return null;
          } finally { running--; }
        }); spies.push(clone);
        select("A", source);
        await pending.promise;
        if (playing) await playerBarrier.at(0);
        else expect(players).toHaveLength(0);
        select("B", "Bravo queued read.");
        const result = await handleSocketCommand({ cmd: command, request_id: "A" });
        expect(result).toMatchObject({ outcome: "accept" });
        if (command === "read_next") await playerBarrier.at(playing ? 1 : 0);
        else await settle();
        expect(maximum).toBe(1);
        expect(clone.mock.calls.map(call => call[0])).toEqual([...planned.segments.slice(0, 2).map(segment => segment.text),
          ...(command === "read_next" ? ["Bravo queued read."] : [])]);
        expect(clone.mock.calls[1][2]?.aborted).toBe(true);
        await handleSocketCommand({ cmd: "stop" });
      });

      it("S1 queued structured clone reads reuse one prepared request and start gapless", async () => {
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
          kind: "short", engine: "clone", voice: "fixture", rate: "+0%",
          engineSource: "settings", rateSource: "settings",
        }));
        spies.push(spyOn(qwen, "loadProfile").mockReturnValue(cloneProfile));
        // Only the prepared opening can play. Hold every later synthesis until Stop.
        const clone = spyOn(qwen, "synthesizeCloned").mockImplementation(async (_text, _voice, signal) => {
          if (!signal?.aborted) await new Promise<void>(resolve =>
            signal?.addEventListener("abort", () => resolve(), { once: true }));
          return null;
        }).mockResolvedValueOnce(Buffer.from("clone audio"));
        const prepare = tts.prepareSelectionReadStart;
        const ready = deferred<void>();
        spies.push(clone, spyOn(tts, "prepareSelectionReadStart").mockImplementation(async (...args) => {
          const result = await prepare(...args);
          ready.resolve();
          return result;
        }));
        select("B", "## Bravo heading\n\n1. Read the next item.");
        await ready.promise; await settle();
        expect(clone.mock.calls.map(call => call[0])).toEqual(["Bravo heading."]);
        players[0].exit.resolve(0);
        await playerBarrier.at(1);
        expect(players[1].killed).toBe(false);
        expect(clone.mock.calls.filter(call => call[0] === "Bravo heading.")).toHaveLength(1);
        expect(players[1].argv.at(-1)).toContain(".mp3");
        await handleSocketCommand({ cmd: "stop" });
      });

      it("SEAT-A pronunciation changes during preparation must reject stale audio", async () => {
        let rules = [{ pattern: /\bBravo\b/gi, replacement: "oldword" }];
        spies.push(spyOn(pronunciation, "pronunciationRules").mockImplementation(() => rules));
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        holdSynth = true;
        select("B", "Bravo queued selection.");
        const prep = await synthBarrier.at(1);
        expect(prep.argv).toContain("--text=oldword queued selection.");
        rules = [{ pattern: /\bBravo\b/gi, replacement: "newword" }];
        prep.exit.resolve(0);
        await settle();
        holdSynth = false;
        handleSocketCommand({ cmd: "read_next", request_id: "A" } as any);
        await playerBarrier.at(1);
        expect(synths).toHaveLength(3);
        expect(synths[2].argv).toContain("--text=newword queued selection.");
        expect(existsSync(media(prep))).toBe(false);
        expect(existsSync(media(prep).replace(".mp3", ".meta.ndjson"))).toBe(false);
        expect(players[1].argv).not.toContain(media(prep));
      });

      for (const changedDuring of ["clone", "edge"] as const) it(`pronunciation changes during clone→Edge preparation (${changedDuring}) reject stale audio`, async () => {
        let rules = [{ pattern: /\bBravo\b/gi, replacement: "oldword" }];
        spies.push(spyOn(pronunciation, "pronunciationRules").mockImplementation(() => rules));
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
          kind: "short", engine: "clone", voice: "fixture", rate: "+0%",
          engineSource: "settings", rateSource: "settings",
        }));
        spies.push(spyOn(qwen, "loadProfile").mockReturnValue({
          engine: "qwen3-tts", reference_clips: [], reference_clip: "", fallback: "jenny",
        } as any));
        const cloneEntered = fixtureBarrier<string>();
        const cloneExit = deferred<Buffer | null>();
        let cloneCalls = 0;
        spies.push(spyOn(qwen, "synthesizeCloned").mockImplementation(part => {
          cloneEntered.push(part);
          return ++cloneCalls === 1 ? cloneExit.promise : Promise.resolve(null);
        }));
        holdSynth = true;
        select("B", "Bravo queued selection.");
        expect(await cloneEntered.at(0)).toBe("oldword queued selection.");
        if (changedDuring === "clone") rules = [{ pattern: /\bBravo\b/gi, replacement: "newword" }];
        cloneExit.resolve(null);
        const prep = await synthBarrier.at(1);
        expect(prep.argv).toContain("--text=oldword queued selection.");
        rules = [{ pattern: /\bBravo\b/gi, replacement: "newword" }];
        prep.exit.resolve(0);
        await settle();
        holdSynth = false;
        handleSocketCommand({ cmd: "read_next", request_id: "A" } as any);
        await playerBarrier.at(1);
        expect(await cloneEntered.at(1)).toBe("newword queued selection.");
        expect(synths).toHaveLength(3);
        expect(synths[2].argv).toContain("--text=newword queued selection.");
        expect(existsSync(media(prep))).toBe(false);
        expect(existsSync(media(prep).replace(".mp3", ".meta.ndjson"))).toBe(false);
        expect(players[1].argv).not.toContain(media(prep));
      });

      const spoken = (needle: string) => synths.filter((s) => s.argv.some((a) => a.startsWith("--text=") && a.includes(needle)));
      const media = (s: typeof synths[number]) => s.argv.find((a) => a.startsWith("--write-media="))!.slice("--write-media=".length);
      const twoChunks = Array.from({ length: 9 }, (_, i) => `Alpha sentence ${i} has enough words to fill a chunk.`).join(" ");

      it("never prepares while A still has chunks to synthesize; then only B's first chunk, never C", async () => {
        expect(chunkTextForLongRead(twoChunks)).toHaveLength(3);
        holdSynth = true;
        select("A", twoChunks);
        await playerBarrier.at(0);
        await synthBarrier.at(1); // A's second chunk, held in synthesis.
        select("B", "Bravo queued selection."); select("C", "Charlie queued selection.");
        await settle();
        expect(spoken("Bravo")).toHaveLength(0);
        synths[1].exit.resolve(0);
        await fixtureCheckpoint();
        expect(spoken("Bravo")).toHaveLength(0);
        players[0].exit.resolve(0);
        await synthBarrier.at(2); // Third and final chunk.
        synths[2].exit.resolve(0);
        await synthBarrier.at(3);
        expect(spoken("Bravo")).toHaveLength(1);
        expect(spoken("Charlie")).toHaveLength(0);
        expect(players).toHaveLength(2);
        expect(receipts("B")).toEqual([]);
        expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });
      });

      /** One A→B advance; returns A's end to B's player spawn, and syntheses after A ended. */
      async function advance(first: string, second: string) {
        const p = players.length, s = synths.length;
        select(first, `${first} opening selection.`);
        await playerBarrier.at(p);
        select(second, `${second} queued selection.`);
        await settle();
        const prefetch = synths[s + 1];
        if (prefetch) { await prefetch.exit.promise; await settle(); }
        const before = synths.length, t0 = clockMs;
        players[p].exit.resolve(0);
        await playerBarrier.at(p + 1);
        const ms = clockMs - t0;
        expect(receipts(second).length).toBeGreaterThan(0);
        return { ms, resynthesized: synths.length - before, prefetch, player: players[p + 1] };
      }

      it("consumes the prepared chunk without resynthesis: only a cold start pays the simulated synth latency", async () => {
        synthLatencyMs = 150;
        const off = spyOn(tts, "prepareSelectionReadStart").mockRejectedValue(new Error("prefetch off"));
        const without = await advance("A", "B");
        off.mockRestore();
        players.at(-1)!.exit.resolve(0); await settle();
        const withPrefetch = await advance("D", "E");
        expect(without.prefetch).toBeUndefined();
        expect(without.resynthesized).toBe(1);
        expect(withPrefetch.resynthesized).toBe(0);
        expect(withPrefetch.player.argv.join(" ")).toContain(media(withPrefetch.prefetch!));
        expect(without.ms).toBe(synthLatencyMs);
        expect(withPrefetch.ms).toBe(0);
      });

      it("r2c QPRE1 credits a prepared opening on a queued multi-chunk clone read", async () => {
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        spies.push(spyOn(settings, "resolveSpeakProfile").mockReturnValue({
          kind: "short", engine: "clone", voice: "fixture", rate: "+0%",
          engineSource: "settings", rateSource: "settings",
        }), spyOn(qwen, "loadProfile").mockReturnValue(cloneProfile));
        const source = "Bravo queued selection opens with a clause for the timing test. " + twoChunks;
        const opening = chunkTextForLongRead(source, "clone", 1, true)[0];
        const now = performance.now.bind(performance);
        let synthesisTime = 0;
        const completedPrep = deferred<void>();
        const prepare = tts.prepareSelectionReadStart;
        const clone = spyOn(qwen, "synthesizeCloned").mockImplementation(async (part, _voice, signal) => {
          if (part === opening) {
            synthesisTime += 4700;
            return Buffer.from("clone audio");
          }
          await new Promise<void>(resolve => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return null;
        });
        spies.push(clone, spyOn(performance, "now").mockImplementation(() => now() + synthesisTime),
          spyOn(tts, "prepareSelectionReadStart").mockImplementation(async (...args) => {
            const prepared = await prepare(...args);
            completedPrep.resolve();
            return prepared;
          }));
        select("B", source);
        await completedPrep.promise;
        await settle();
        expect(players).toHaveLength(1);
        expect(clone.mock.calls.map(([part]) => part)).toEqual([opening]);

        const before = now();
        players[0].exit.resolve(0);
        await playerBarrier.at(1);
        const queuedStartupMs = now() - before;
        console.info(`[QPRE1 multi-chunk] A end to B player spawn: ${queuedStartupMs.toFixed(1)} ms`);
        expect(queuedStartupMs).toBeLessThan(1800);
        expect(clone.mock.calls.filter(([part]) => part === opening)).toHaveLength(1);
      }, 8000);

      for (const ready of [false, true]) it(`Stop ${ready ? "after B's chunk is ready" : "while it is synthesizing"} deletes the prepared audio; B never plays or reaches history`, async () => {
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        holdSynth = !ready;
        select("B", "Bravo stopped before its turn.");
        const prefetch = await synthBarrier.at(1);
        if (ready) { await prefetch.exit.promise; await settle(); }
        const file = media(prefetch);
        await handleSocketCommand({ cmd: "stop" } as any);
        await settle();
        expect(prefetch.killed).toBe(!ready);
        expect(existsSync(file)).toBe(false);
        expect(receipts("B")).toEqual([]);
        expect(players).toHaveLength(1);
        expect(loadHistory().map((e) => e.text).join(" ")).not.toContain("Bravo");
      });

      it("a failed prefetch is not retried in the background; B synthesizes normally when A ends", async () => {
        select("A", "Alpha single chunk.");
        await playerBarrier.at(0);
        holdSynth = true;
        select("B", "Bravo prefetch fails.");
        (await synthBarrier.at(1)).exit.resolve(1);
        await settle();
        expect(spoken("Bravo")).toHaveLength(1);
        holdSynth = false;
        players[0].exit.resolve(0);
        await playerBarrier.at(1);
        expect(spoken("Bravo")).toHaveLength(2);
        expect(receipts("B").length).toBeGreaterThan(0);
      });
    });

    it("auto-advances at the natural end with no idle edge between reads, and records only reads that played", async () => {
      expect(select("A", "Alpha first selection.")).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(0);
      expect(select("B", "Bravo second selection.")).toMatchObject({ outcome: "accept", reason: "queued" });
      expect(select("C", "Charlie third selection.")).toMatchObject({ outcome: "accept", reason: "queued" });
      expect(receipts("B")).toEqual([]);
      const beforeEnd = events.length;
      players[0].exit.resolve(0);
      await playerBarrier.at(1);
      const between = events.slice(beforeEnd);
      const firstB = between.findIndex(e => e.type === "state" && e.request_id === "B");
      expect(firstB).toBeGreaterThanOrEqual(0);
      expect(between.slice(0, firstB).some(e => e.type === "state" && e.state === "idle")).toBe(false);
      expect(events.filter(e => e.type === "read_queue").at(-1)).toEqual({ type: "read_queue", count: 1, current_request_id: "B" });
      // Stop clears the whole queue: Charlie never starts and never reaches history.
      await handleSocketCommand({ cmd: "stop" } as any);
      await settle();
      expect(receipts("C")).toEqual([]);
      expect(events.filter(e => e.type === "read_queue").at(-1)).toEqual({ type: "read_queue", count: 0, current_request_id: null });
      const texts = loadHistory().map(e => e.text).join(" | ");
      expect(texts).toContain("Alpha");
      expect(texts).not.toContain("Charlie");
    });

    it.each(["answer", "failure", "cancel", "finished", "pause-during-processing", "stop-during-processing", "user-paused", "stopped"])("CAPTURE-END read playback survives processing (%s)", async outcome => {
      select("A", "Alpha interrupted selection."); await playerBarrier.at(0);
      clockMs += 500;
      const original = events.filter(e => e.state === "speaking").at(-1);
      if (outcome === "user-paused") tts.pausePlayback();
      if (outcome === "finished") select("B", "Bravo queued selection.");
      const processing = deferred<void>(), result = deferred<string>();
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }),
        spyOn(input, "waitForInput").mockImplementation((_timeout, _silence, _ptt, options) => finishSyntheticCapture(async () => {
          autoPlay = false;
          if (outcome === "stopped") stopPlayback();
          options?.onCaptureEnd?.(1000); effectiveStateSpy.mockReturnValue("transcribing");
          options?.onPhaseChange?.("transcribing"); processing.resolve();
          try { return await result.promise; } finally { effectiveStateSpy.mockReturnValue("idle"); }
        })));
      autoPlay = true;
      const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
      try {
        await processing.promise; await settle();
        const returns = () => events.filter(e => e.state === "speaking" && e.playback_id === original.playback_id).slice(1);
        expect(returns()).toHaveLength(["user-paused", "stopped"].includes(outcome) ? 0 : 1);
        if (returns().length) {
          const park = events.find(e => e.type === "playback_state" && e.playback_id === original.playback_id && e.state === "paused");
          expect(returns()[0]).toMatchObject({ utteranceId: original.utteranceId, playback_offset_ms: park.offset_ms });
        }
        if (outcome === "pause-during-processing") expect(tts.pausePlayback().outcome).toBe("accept");
        if (outcome === "stop-during-processing") stopPlayback();
        expect(() => playAudioNonBlocking("foreign.mp3", { text: "Foreign" })).toThrow();
        if (outcome === "finished") {
          players.at(-1)!.exit.resolve(0); await settle();
          expect(events.some(e => e.state === "speaking" && e.request_id === "B")).toBe(false);
        }
        if (outcome === "cancel") expect(await handleSocketCommand({ cmd: "cancel" })).toMatchObject({ outcome: "accept" });
        if (outcome === "failure" || outcome === "cancel") result.reject(Error("synthetic transcription failure"));
        else result.resolve("an answer");
        await answer; await settle();
        expect(returns()).toHaveLength(["user-paused", "stopped"].includes(outcome) ? 0 : 1);
        if (!["user-paused", "stopped", "pause-during-processing", "stop-during-processing"].includes(outcome)) expect(players.at(-1)!.killed).toBe(false);
        expect(tts.isPlaybackPaused()).toBe(["user-paused", "pause-during-processing"].includes(outcome));
        if (outcome === "finished") {
          expect(events.some(e => e.state === "speaking" && e.request_id === "B")).toBe(true);
        }
      } finally { result.resolve("cleanup"); await answer; }
    });

    it.each(["playing", "user-paused", "stopped"])("W1 Ask returns the interrupted read according to its prior state (%s)", async prior => {
      select("A", "Alpha interrupted selection."); await playerBarrier.at(0);
      clockMs += 500;
      const original = events.filter(e => e.state === "speaking").at(-1);
      if (prior === "user-paused") tts.pausePlayback();
      autoPlay = true;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => {
        expect(events.filter(e => e.state === "speaking" && e.playback_id === original.playback_id)).toHaveLength(1);
        if (prior === "stopped") stopPlayback();
        autoPlay = false;
        return "an answer";
      })));
      await handleVoiceAsk({ message: "Question?", timeout_seconds: 5 }); await settle();
      const parked = events.find(e => e.type === "playback_state" && e.state === "paused" && e.playback_id === original.playback_id);
      expect(parked).toBeDefined();
      const resumed = events.filter(e => e.state === "speaking" && e.playback_id === original.playback_id).slice(1);
      expect(resumed).toHaveLength(prior === "playing" ? 1 : 0);
      expect(tts.isPlaybackPaused()).toBe(prior === "user-paused");
      if (prior === "playing") expect(resumed[0]).toMatchObject({ playback_offset_ms: parked.offset_ms, utteranceId: original.utteranceId });
    });

    it.each(["resumed-decode", "seek-reaping", "between-chunks"])("W1 Ask returns a live read through %s", async phase => {
      holdDecoder = phase === "resumed-decode";
      holdSynth = phase === "between-chunks";
      select("A", phase === "between-chunks" ? text : "Alpha interrupted selection.");
      if (phase === "resumed-decode") {
        await decoderBarrier.at(0); tts.pausePlayback(); tts.resumePlayback(); await decoderBarrier.at(1);
      } else {
        await playerBarrier.at(0);
        if (phase === "seek-reaping") { holdPlayerExit = true; tts.seekPlayback(200); }
        else { await synthBarrier.at(1); players[0].exit.resolve(0); }
        await settle();
      }
      const parked = deferred<any>();
      spies.push(spyOn(socket, "broadcast").mockImplementation(event => {
        events.push(structuredClone(event));
        if (event.type === "playback_state" && event.state === "paused") parked.resolve(event);
      }), spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }),
      spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => { autoPlay = false; return "an answer"; })));
      holdSynth = holdDecoder = false; autoPlay = true;
      const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
      const pause = await parked.promise;
      if (phase === "seek-reaping") { holdPlayerExit = false; players[0].exit.resolve(143); }
      if (phase === "between-chunks") synths[1].exit.resolve(0);
      const response = await answer;
      expect(response.isError).not.toBe(true); await settle();
      expect(events.filter(e => e.state === "speaking").at(-1)).toMatchObject({ request_id: "A", playback_offset_ms: pause.offset_ms });
      expect(tts.isPlaybackPaused()).toBe(false);
    });

    it("REVIEW-PROBE2 back-to-back asks keep the interrupted read", async () => {
      select("A", "Alpha interrupted selection."); await playerBarrier.at(0);
      clockMs += 500;
      const original = events.filter(e => e.state === "speaking").at(-1);
      autoPlay = true;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => { autoPlay = false; return "an answer"; })));
      const r1 = await handleVoiceAsk({ message: "Question one?", timeout_seconds: 5 });
      autoPlay = true;
      const r2 = await handleVoiceAsk({ message: "Question two?", timeout_seconds: 5 });
      expect(r1.isError || r2.isError).not.toBe(true); await settle();
      const speaking = events.filter(e => e.state === "speaking").map(e => `${e.text}|${e.playback_id === original.playback_id}`);
      expect(speaking.at(-1)).toBe(`Alpha interrupted selection.|true`);
    });

    it.each(["synth-preparing", "decode-preparing", "resumed-synth"])("REVIEW-PROBE Ask over a not-yet-playing read (%s) keeps it", async phase => {
      holdFirstSynth = holdSynth = phase !== "decode-preparing";
      holdDecoder = phase === "decode-preparing";
      select("A", "Alpha interrupted selection.");
      if (phase !== "decode-preparing") await synthBarrier.at(0); else await decoderBarrier.at(0);
      await settle();
      expect(players).toHaveLength(0);
      if (phase === "resumed-synth") { tts.pausePlayback(); tts.resumePlayback(); }
      holdSynth = false; holdDecoder = false; autoPlay = true;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => { autoPlay = false; return "an answer"; })));
      const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
      if (phase !== "decode-preparing") synths[0].exit.resolve(0); else for (const d of decoders) d.exit.resolve(0);
      await answer; await settle();
      expect(events.filter(e => e.state === "speaking").map(e => e.text).at(-1)).toContain("Alpha");
    });

    it.each(["playing", "preparing", "capture-error", "prompt-pause", "prompt-preparation"])("W1 Ask borrows playback without replacing the paused selection or its queue (%s)", async phase => {
      holdFirstSynth = holdSynth = phase === "preparing";
      select("A", "Alpha paused selection.");
      if (phase === "preparing") await synthBarrier.at(0);
      else await playerBarrier.at(0);
      expect(handleSocketCommand({ cmd: "pause", playback_elapsed_ms: 500 } as any)).toMatchObject({ outcome: "accept" });
      select("B", "Bravo waiting selection.");
      await settle();
      const paused = events.filter(e => e.type === "playback_state" && e.state === "paused").at(-1);
      const beforeAsk = events.length;
      autoPlay = phase !== "prompt-pause";
      holdSynth = false;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => {
        if (phase === "preparing") { synths[0].exit.resolve(0); await settle(); }
        if (phase === "capture-error") throw Error("synthetic capture failure");
        return "an answer";
      })));
      holdSynth = phase === "prompt-preparation";
      const promptSynthIndex = synths.length;
      const answer = handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
      if (phase === "prompt-preparation") {
        const synthesis = await synthBarrier.at(promptSynthIndex);
        await settle();
        expect(events.slice(beforeAsk).filter(e => e.state === "speaking")).toEqual([]);
        expect(players).toHaveLength(1);
        synthesis.exit.resolve(0);
      }
      if (phase === "prompt-pause") {
        await playerBarrier.at(1);
        const prompt = events.filter(e => e.state === "speaking").at(-1);
        expect(tts.pausePlayback({ id: prompt.playback_id, generation: prompt.generation }, 0).outcome).toBe("accept");
        const parkedPrompt = events.filter(e => e.type === "playback_state" && e.state === "paused").at(-1);
        expect(tts.resumePlayback({ id: parkedPrompt.playback_id, generation: parkedPrompt.generation }).outcome).toBe("accept");
        (await playerBarrier.at(2)).exit.resolve(0);
      }
      await answer;
      await settle();
      expect(tts.isPlaybackPaused()).toBe(true);
      expect(events.filter(e => e.type === "read_queue").at(-1)).toMatchObject({ count: 1, current_request_id: "A" });
      expect(events.filter(e => e.restores_paused_read).at(-1)).toMatchObject({ playback_id: paused.playback_id, generation: paused.generation });
      const prompt = events.slice(beforeAsk).filter(e => e.state === "speaking");
      expect(prompt).toHaveLength(phase === "prompt-pause" ? 2 : 1);
      expect(prompt[0]).toMatchObject({ text: "Question?", preserves_paused_read: true });
      expect(prompt[0].playback_id).not.toBe(paused.playback_id);
      expect(events.slice(beforeAsk).some(e => e.type === "playback_outcome" && e.playback_id === paused.playback_id)).toBe(false);
      autoPlay = false;
      expect(tts.resumePlayback({ id: paused.playback_id, generation: paused.generation })).toMatchObject({ outcome: "accept", offset_ms: paused.offset_ms });
      await playerBarrier.at(phase === "preparing" ? 1 : phase === "prompt-pause" ? 3 : 2);
      expect(events.filter(e => e.state === "speaking").at(-1)).toMatchObject({ request_id: "A", playback_id: paused.playback_id, playback_offset_ms: paused.offset_ms });
    });

    it("a paused read stays paused when a new selection queues; Next replaces the park with the queued read", async () => {
      select("A", "Alpha paused selection.");
      await playerBarrier.at(0);
      expect(handleSocketCommand({ cmd: "pause" } as any)).toMatchObject({ outcome: "accept" });
      expect(select("B", "Bravo while paused.")).toMatchObject({ outcome: "accept", reason: "queued" });
      await settle();
      expect(receipts("B")).toEqual([]);
      expect(tts.isPlaybackPaused()).toBe(true);
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(1);
      expect(receipts("B").length).toBeGreaterThan(0);
      expect(tts.isPlaybackPaused()).toBe(false);
    });

    it("SPEECH-WIRE terminal archive fault cannot strand the queued successor", async () => {
      const finish = LiveSpeechArchive.prototype.finish;
      let injected = false;
      spies.push(spyOn(LiveSpeechArchive.prototype, "finish").mockImplementation(function(this: LiveSpeechArchive, ...args: Parameters<typeof finish>) {
        if (!injected && args[0] === "completed") { injected = true; throw Error("synthetic terminal persistence failure"); }
        return finish.apply(this, args);
      }));
      select("A", "Alpha completes despite archive failure."); await playerBarrier.at(0);
      select("B", "Bravo must advance."); players[0].exit.resolve(0);
      await settle(); await settle();
      expect(injected).toBe(true);
      expect(receipts("B").length).toBeGreaterThan(0);
      expect(players.length).toBeGreaterThan(1);
    });

    it("SOL-2: a non-zero player exit settles as failed: queued B and C never start", async () => {
      select("A", "Alpha fails to play.");
      await playerBarrier.at(0);
      select("B", "Bravo must not start."); select("C", "Charlie must not start.");
      players[0].exit.resolve(1);
      await settle();
      expect(receipts("B")).toEqual([]);
      expect(players).toHaveLength(1);
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
    });

    it("SOL-2: a player launch failure settles as failed: queued B and C never start", async () => {
      select("A", "Alpha cannot launch.");
      await synthBarrier.at(0);
      select("B", "Bravo must not start."); select("C", "Charlie must not start.");
      failPlayerSpawn = true;
      await settle(); await settle();
      expect(receipts("B")).toEqual([]);
      expect(players).toHaveLength(0);
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
    });

    it("D2: F5 over the playing read stops it; after the capture nothing plays, count 2, and Next starts B", async () => {
      select("A", "Alpha interrupted by dictation.");
      await playerBarrier.at(0);
      select("B", "Bravo waits for Next."); select("C", "Charlie waits too.");
      await handleSocketCommand({ cmd: "stop", retain_read_queue: true } as any);
      await settle();
      expect(events.some(e => e.type === "state" && e.state === "idle")).toBe(true);
      expect(receipts("B")).toEqual([]);
      expect(players).toHaveLength(1);
      expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(1);
      expect(receipts("B").length).toBeGreaterThan(0);
      expect(receipts("C")).toEqual([]);
      expect(lastQueue()).toEqual({ type: "read_queue", count: 1, current_request_id: "B" });
    });

    it("capture Cancel preserves a prefetched queued archive through completed playback", async () => {
      const create = speechReceipts.createSpeakReceipt;
      let queued: speechReceipts.SpeakArchiveContext | undefined;
      spies.push(spyOn(speechReceipts, "createSpeakReceipt").mockImplementation(request => {
        const result = create(request);
        if (request.input === "Bravo prefetched archive.") {
          if (result.kind !== "created") throw Error(result.code);
          queued = result.context;
        }
        return result;
      }));
      select("A", "Alpha active read."); await playerBarrier.at(0);
      select("B", "Bravo prefetched archive."); await synthBarrier.at(1); await settle();
      expect(queued).toBeDefined();
      const disk = () => JSON.parse(readFileSync(join(queued!.path, "metadata.json"), "utf8"));
      expect(disk().speech.state).toBe("preparing");
      await handleSocketCommand({ cmd: "stop", retain_read_queue: true } as any); await settle();
      const capture = startCapture();
      expect(await handleSocketCommand({ cmd: "cancel" })).toMatchObject({ outcome: "accept" });
      capture.state.mockReturnValue("idle"); capture.done.resolve(""); await settle();
      expect(disk().speech.state).toBe("preparing");
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(1); players[1].exit.resolve(0);
      await awaitCurrentPlayback(); await flushSpeechArchives();
      expect(disk().speech.state).toBe("completed");
    });

    // QUEUE1b: a queue F5 retained (suspended) survives the capture, and dies on agent speech or Ask.
    async function suspendedBehindA() {
      select("A", "Alpha interrupted by dictation.");
      await playerBarrier.at(0);
      select("B", "Bravo waits for Next."); select("C", "Charlie waits too.");
      await handleSocketCommand({ cmd: "stop", retain_read_queue: true } as any);
      await settle();
      expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });
    }
    /** The real record command; only the recorder child is stubbed, so the capture state is the daemon's own. */
    function startCapture() {
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      const done = deferred<string>();
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(() => done.promise)));
      expect(handleSocketCommand({ cmd: "record", id: "rec", press_to_talk: true } as any)).toMatchObject({ outcome: "accept" });
      const state = spyOn(input, "getRecordingState").mockReturnValue("recording"); spies.push(state);
      return { done, state };
    }
    async function expectNextStartsB() {
      expect(receipts("B")).toEqual([]);
      expect(players).toHaveLength(1);
      expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "accept" });
      await playerBarrier.at(1);
      expect(receipts("B").length).toBeGreaterThan(0);
    }

    for (const end of ["release", "cancel"] as const) it(`QUEUE1b SOL-R2-1: the capture's ${end} keeps the retained queue; Next(A) starts B`, async () => {
      await suspendedBehindA();
      const capture = startCapture();
      const ack = await handleSocketCommand((end === "release" ? { cmd: "stop", physical_press: true } : { cmd: "cancel" }) as any);
      expect(ack).toMatchObject({ outcome: "accept" });
      capture.state.mockReturnValue("idle"); capture.done.resolve(""); await settle();
      await expectNextStartsB();
    });

    it("QUEUE1b: a VAD or timeout end of the capture keeps the retained queue", async () => {
      await suspendedBehindA();
      const capture = startCapture();
      capture.state.mockReturnValue("idle"); capture.done.resolve("dictated words"); await settle();
      await expectNextStartsB();
    });

    it("QUEUE1b Q1B-SOL-1: Hide during the capture discards the retained queue; Next(A) is stale and a fresh D never runs into B", async () => {
      await suspendedBehindA();
      const capture = startCapture();
      expect(await handleSocketCommand({ cmd: "cancel", discard_read_queue: true } as any)).toMatchObject({ outcome: "accept" });
      capture.state.mockReturnValue("idle"); capture.done.resolve(""); await settle();
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "noop", reason: "stale" });
      autoPlay = true;
      select("D", "Delta after unhiding.");
      await settle(); await settle();
      expect(receipts("D").length).toBeGreaterThan(0);
      expect(receipts("B")).toEqual([]);
    });

    it("QUEUE1c: an idle Cancel (no capture) ends the retained chain; Next(A) is stale and a fresh D never runs into B", async () => {
      await suspendedBehindA();
      expect(await handleSocketCommand({ cmd: "cancel" } as any)).toMatchObject({ outcome: "noop" });
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
      expect(handleSocketCommand({ cmd: "read_next", request_id: "A" } as any)).toMatchObject({ outcome: "noop", reason: "stale" });
      autoPlay = true;
      select("D", "Delta after the idle cancel.");
      await settle(); await settle();
      expect(receipts("D").length).toBeGreaterThan(0);
      expect(receipts("B")).toEqual([]);
    });

    it("QUEUE1b: explicit Stop with no capture still clears the retained queue", async () => {
      await suspendedBehindA();
      expect(await handleSocketCommand({ cmd: "stop" } as any)).toMatchObject({ outcome: "noop" });
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
    });

    it("QUEUE1b SOL-R2-2: agent voice_speak after teardown ends the retained queue; a fresh D never runs into B", async () => {
      await suspendedBehindA();
      autoPlay = true;
      await speak("Agent announcement.");
      await settle();
      expect(lastQueue()).toEqual({ type: "read_queue", count: 0, current_request_id: null });
      select("D", "Delta fresh selection.");
      await settle(); await settle();
      expect(receipts("D").length).toBeGreaterThan(0);
      expect(receipts("B")).toEqual([]);
    });

    // Statechart gap 2 (Lane B, supersedes QUEUE1b SOL-R2-2's Ask row): an ask never touches the narration queue. An
    // ask that parks nothing (no read on screen) used to empty the reads F5 retained; they now survive it, exactly as
    // they survive the capture, and a fresh D plays with them still queued behind it. Agent speech still ends them.
    it("statechart gap 2: an Ask that parks nothing keeps the retained queue; a fresh D plays with B and C behind it", async () => {
      await suspendedBehindA();
      autoPlay = true;
      spies.push(spyOn(booking, "isVoiceBooked").mockReturnValue({ booked: true, ownedByUs: true }));
      spies.push(spyOn(input, "waitForInput").mockImplementation(() => finishSyntheticCapture(async () => "an answer")));
      await handleVoiceAsk({ message: "Question?", timeout_seconds: 5 });
      await settle();
      expect(lastQueue()).toEqual({ type: "read_queue", count: 2, current_request_id: "A" });
      // D plays now (its player held open); the retained B and C wait behind it, as after a capture.
      autoPlay = false;
      select("D", "Delta fresh selection.");
      await settle(); await settle();
      expect(receipts("D").length).toBeGreaterThan(0);
      expect(receipts("B")).toEqual([]);
      expect(lastQueue()).toMatchObject({ count: 2, current_request_id: "D" });
    });

    it("an agent voice_speak keeps its priority: it preempts the user's read as before and ends the user queue", async () => {
      select("A", "Alpha before the agent.");
      await playerBarrier.at(0);
      select("B", "Bravo never reached.");
      autoPlay = true;
      players[0].exit.resolve(143);
      await speak("Agent announcement.");
      await settle();
      expect(receipts("B")).toEqual([]);
      expect(events.filter(e => e.type === "read_queue").at(-1)).toEqual({ type: "read_queue", count: 0, current_request_id: null });
    });
  });
});
