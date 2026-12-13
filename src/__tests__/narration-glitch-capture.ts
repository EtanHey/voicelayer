/**
 * voicelayer-w8: a model-free capture of the narration audio path, stage by stage.
 *
 * The clone engine is replaced by synthetic audio that is easy to check: a phase-continuous 311 Hz tone at 0.2 full
 * scale, with two distinct 20 ms chirps in every piece (one near each end). Everything after the engine is the
 * product code, unchanged: splitClonePieces and the engine NarrationSource, assembleNarration (the ffmpeg join of
 * cloned pieces), planProsody + createProsodyRead with decodeAudioToPCM / splicePCM / encodePCMToMp3, and the
 * plain-prose chunker. Every stage is written to disk as float WAV plus a manifest of where each seam and chirp must
 * be; src/__tests__/narration-glitch-detector.py judges them. Nothing here plays audio or opens a device.
 *
 * Each piece is encoded with the clone daemon's exact encoder argv (mlx-audio `_encode_ffmpeg`: int16 PCM through
 * `ffmpeg -f s16le -ar 24000 -ac 1 -i pipe:0 -b:a 128k -f mp3`). The model arm (frozen real clone takes) replaces
 * the synthetic piece audio through `pieceSource`, so the same downstream stages and gates judge real bytes.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { assembleNarration, chunkTextForLongRead, TEMPO_WSOLA_PARAMS } from "../tts";
import { createEngineNarrationSource, NARRATION_MP3_BITRATE, splitClonePieces } from "../narration/engines";
import { planProsody, type ProsodyPlan } from "../tts/prosody";
import { createProsodyRead, decodeAudioToPCM, encodePCMToMp3, isStructuredPlan, PROSODY_SAMPLE_RATE } from "../tts/prosody-read";
import { projectStructuredSpeech } from "../tts/structured-speech";
import { projectSpeakableText } from "../speakable-text";
import { sanitizeTtsText } from "../sanitize";

export const RATE = 24_000;
export const TONE_HZ = 311;
export const TONE_AMPLITUDE = 0.2;
export const CHIRP_MS = 20;
const CHIRP_AMPLITUDE = 0.12;
const SECONDS_PER_WORD = 0.22;

/** Product-shaped faults injected at the first seam of the first multi-piece request (detector controls). */
export type Injection = "none" | "phase-flip" | "zero-24ms" | "dup-chirp" | "drop-chirp" | "rate-48k";

export interface ChirpSpec { id: number; f0: number; f1: number; offset: number }
export interface PieceRecord {
  request: string; index: number; text: string; words: number; samples: number; start: number; chirps: ChirpSpec[];
  mp3: string; sha256: string; inputRate: number;
}
export interface RequestRecord {
  id: string; path: "prosody" | "plain"; engine: "clone" | "edge"; pieces: PieceRecord[]; seams: number[];
  ideal: string; assembled: string; ffmpeg: string; coreaudio: string; expectedSamples: number; injection: Injection;
}
/** The native read player's scaled path: SoX reads the chunk MP3 and renders WSOLA tempo to float WAV. */
export interface ScaledRecord { rate: number; product: string; control: string }
export interface PlayedFile {
  id: string; mp3: string; control: string; sox1x: string; ffmpeg: string; scaled: ScaledRecord[];
}
export interface ProsodyChunkRecord {
  index: number; requests: string[]; pauses: number[]; trailingPauseMs: number; leadingPauseMs: number;
  preEncode: string; ffmpeg: string; coreaudio: string; raw: boolean; mp3: string;
}
export interface CaptureManifest {
  rate: number; tone: { hz: number; amplitude: number }; chirpMs: number; injection: Injection;
  plan: { chunks: number; segments: number; multiPieceSegments: number; structured: boolean };
  requests: RequestRecord[]; prosodyChunks: ProsodyChunkRecord[]; plainChunks: string[]; played: PlayedFile[];
  tools: { ffmpeg: string; afconvert: boolean; sox: string | null; tempoParams: readonly string[] };
}

/** Synthetic structured prose: headings, lists, numbers and clock times, with sentences long enough to split. */
export function syntheticText(sections = 8): string {
  const nouns = ["harbor", "lantern", "meadow", "copper", "willow", "summit", "orchard", "glacier", "canyon", "beacon",
    "thistle", "ember", "quarry", "falcon", "marble", "prairie"];
  const out: string[] = [];
  for (let s = 0; s < sections; s++) {
    const a = nouns[s % nouns.length], b = nouns[(s * 5 + 3) % nouns.length], c = nouns[(s * 7 + 1) % nouns.length];
    out.push(`## Section ${s + 1}: the ${a} report`);
    out.push(`The ${a} build in section ${s + 1} finished at ${10 + s}:${String(5 + s * 7).padStart(2, "0")} after the long gate ` +
      `had waited on the ${b} reviewers for most of the afternoon, and then the last check of the ${c} suite failed on a path ` +
      `that was simply far too deep for the ${a} host to accept on its ${s + 2}nd attempt.`);
    out.push(`- Open the ${b} log for run ${s * 3 + 4}.`);
    out.push(`- Compare the ${c} totals with ${1200 + s * 37} rows from yesterday.`);
    out.push(`- Restart the ${a} worker before ${8 + s}:30 so the ${b} queue drains overnight without anyone watching it closely.`);
    out.push(`In short, the ${c} section closed cleanly, although the ${b} numbers still need a second look tomorrow morning.`);
  }
  return out.join("\n\n");
}

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

export function writeFloatWav(path: string, pcm: Float32Array, rate = RATE): void {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.byteLength, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(3, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(32, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.byteLength, 40);
  writeFileSync(path, Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]));
}

function run(argv: string[], stdin?: Uint8Array): Uint8Array {
  const proc = Bun.spawnSync(argv, { env: process.env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`${argv[0]} failed (${proc.exitCode}): ${proc.stderr.toString().slice(0, 300)}`);
  return proc.stdout;
}

let scratch = "";
let scratchCounter = 0;
/**
 * The clone daemon's encoder: float → int16 (numpy clip, *32767, truncate) → ffmpeg MP3 written to a FILE, as
 * mlx-audio does under the daemon's temp directory. A seekable output matters: ffmpeg writes the Xing/LAME
 * gapless tag (encoder delay and padding) only when it can seek back; piped MP3 decodes 1105 samples late.
 */
export function encodeLikeClone(pcm: Float32Array, rate = RATE, bitrate: string = NARRATION_MP3_BITRATE.clone): Uint8Array {
  const ints = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) ints[i] = Math.trunc(Math.max(-1, Math.min(1, pcm[i])) * 32767);
  if (!scratch) throw new Error("encodeLikeClone needs runCapture's scratch directory");
  const file = join(scratch, `enc-${scratchCounter++}.mp3`);
  run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0",
    "-b:a", bitrate, "-f", "mp3", file], new Uint8Array(ints.buffer));
  return new Uint8Array(readFileSync(file));
}

/** edge-tts's container: 24 kHz mono 48 kbit/s MP3 (the no-split control). */
const encodeLikeEdge = (pcm: Float32Array) => encodeLikeClone(pcm, RATE, NARRATION_MP3_BITRATE.edge);

function decodeFfmpeg(file: string): Float32Array {
  const out = run(["ffmpeg", "-nostdin", "-v", "error", "-i", file, "-f", "f32le", "-ac", "1", "-ar", String(RATE), "pipe:1"]);
  return new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength - out.byteLength % 4));
}

/** Core Audio's decode (what AVAudioFile in the native read player sees); macOS only. */
function decodeCoreAudio(file: string, wav: string): boolean {
  if (!Bun.which("afconvert")) return false;
  run(["afconvert", "-f", "WAVE", "-d", `LEF32@${RATE}`, "-c", "1", file, wav]);
  return true;
}

let chirpCounter = 0;
function chirpSpec(offset: number): ChirpSpec {
  const id = chirpCounter++;
  // Distinct sweeps inside 700–3500 Hz (below the click detector's 4.2 kHz band); direction alternates.
  const f0 = 700 + ((id * 389) % 2200), f1 = id % 2 ? f0 + 600 : f0 - 400;
  return { id, f0, f1, offset };
}

export function chirpTemplate(spec: Pick<ChirpSpec, "f0" | "f1">, rate = RATE): Float32Array {
  const n = Math.round(CHIRP_MS * rate / 1000), out = new Float32Array(n);
  const duration = n / rate;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const phase = 2 * Math.PI * (spec.f0 * t + (spec.f1 - spec.f0) * t * t / (2 * duration));
    out[i] = CHIRP_AMPLITUDE * Math.sin(phase) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  }
  return out;
}

/** A request starts and ends like speech: EDGE_SILENCE_MS of silence, then a 10 ms raised-cosine fade.
 * Only the joins between its pieces are hard cuts (at crests). */
export const EDGE_SILENCE_MS = 40;
function edgeGain(distance: number): number {
  const silent = EDGE_SILENCE_MS * RATE / 1000, fade = 0.01 * RATE;
  if (distance < silent) return 0;
  if (distance < silent + fade) return 0.5 - 0.5 * Math.cos(Math.PI * (distance - silent) / fade);
  return 1;
}

/** Seam samples land on a tone crest, so any offset, flip or hole at a join gives the largest possible step. */
function crestAligned(target: number): number {
  const period = RATE / TONE_HZ;
  return Math.round((Math.round(target / period - 0.25) + 0.25) * period);
}

interface PieceAudio { bytes: Uint8Array; samples: number; ideal: Float32Array; chirps: ChirpSpec[]; inputRate: number }

/** Synthetic piece audio for a request's pieces: one continuous tone across the request, cut at crests. */
function syntheticRequest(pieces: string[], injection: Injection, edge: boolean): PieceAudio[] {
  let cursor = 0;
  return pieces.map((piece, index) => {
    const words = piece.split(/\s+/).filter(Boolean).length;
    const end = crestAligned(cursor + Math.max(0.6, words * SECONDS_PER_WORD + 0.12) * RATE);
    const samples = end - cursor;
    const chirps = [chirpSpec(Math.round(0.06 * RATE)), chirpSpec(samples - Math.round(0.09 * RATE))];
    const pcm = new Float32Array(samples);
    const sign = injection === "phase-flip" && index === 1 ? -1 : 1;
    for (let i = 0; i < samples; i++) pcm[i] = sign * TONE_AMPLITUDE * Math.sin(2 * Math.PI * TONE_HZ * (cursor + i) / RATE)
      * edgeGain(index === 0 ? i : Infinity) * edgeGain(index === pieces.length - 1 ? samples - 1 - i : Infinity);
    const ideal = sign === 1 ? pcm.slice() : pcm.map(x => -x);
    for (const [k, chirp] of chirps.entries()) {
      if (injection === "drop-chirp" && index === 1 && k === 0) continue;
      const template = chirpTemplate(chirp);
      for (let i = 0; i < template.length; i++) pcm[chirp.offset + i] += template[i];
      if (injection === "dup-chirp" && index === 1 && k === 0)
        for (let i = 0; i < template.length; i++) pcm[chirp.offset + template.length + Math.round(0.01 * RATE) + i] += template[i];
    }
    // The ideal is what a perfect path returns: every expected chirp once, no injected fault.
    for (const chirp of chirps) { const t = chirpTemplate(chirp); for (let i = 0; i < t.length; i++) ideal[chirp.offset + i] += t[i]; }
    let bytes: Uint8Array, inputRate = RATE, delivered = pcm;
    if (injection === "zero-24ms" && index === 1) delivered = new Float32Array([...new Float32Array(Math.round(0.024 * RATE)), ...pcm]);
    if (injection === "rate-48k" && index === 1) {
      inputRate = 48_000;
      const up = new Float32Array(samples * 2);
      for (let i = 0; i < up.length; i++) {
        const t = (cursor * 2 + i) / 48_000;
        const j = Math.floor(i / 2);
        up[i] = TONE_AMPLITUDE * Math.sin(2 * Math.PI * TONE_HZ * t)
          * edgeGain(index === 0 ? j : Infinity) * edgeGain(index === pieces.length - 1 ? samples - 1 - j : Infinity);
      }
      for (const chirp of chirps) { const tpl = chirpTemplate(chirp, 48_000); for (let i = 0; i < tpl.length; i++) up[chirp.offset * 2 + i] += tpl[i]; }
      delivered = up;
    }
    bytes = edge ? encodeLikeEdge(delivered) : encodeLikeClone(delivered, inputRate);
    cursor = end;
    return { bytes, samples, ideal, chirps, inputRate };
  });
}

/** Frozen real takes (model arm): MP3 bytes per piece text, in request order. */
export type PieceSource = (pieces: string[], request: string) => Array<{ bytes: Uint8Array; chirps?: ChirpSpec[] }> | undefined;

export interface CaptureOptions {
  out: string; injection?: Injection; sections?: number; pieceSource?: PieceSource; plain?: boolean;
  /** Playback rates for the SoX WSOLA arm (the native player's argv); [] skips it. */
  rates?: number[];
}

/** NativeReadPlayer.prepareTempo's argv: `sox <file> -e floating-point -b 32 <out.wav> tempo -s <rate> 20 5 8`. */
function soxRender(sox: string, input: string, output: string, rate?: number): void {
  run([sox, input, "-e", "floating-point", "-b", "32", output, ...(rate ? ["tempo", "-s", String(rate), ...TEMPO_WSOLA_PARAMS] : [])]);
}

export async function runCapture({ out, injection = "none", sections = 8, pieceSource, plain = true, rates = [1.5, 2] }: CaptureOptions): Promise<CaptureManifest> {
  chirpCounter = 0;
  for (const dir of ["pieces", "requests", "prosody", "plain", "scratch", "scaled"]) mkdirSync(join(out, dir), { recursive: true });
  scratch = join(out, "scratch");
  const requests: RequestRecord[] = [];
  let injected = injection === "none";
  let requestCounter = 0;

  /** One engine NarrationSource per request, its clone stub serving that request's synthetic pieces in order. */
  async function synthesizeRequest(text: string, path: "prosody" | "plain", engine: "clone" | "edge"): Promise<{ file: string; id: string }> {
    const id = `${path}-${String(requestCounter++).padStart(3, "0")}`;
    const pieces = engine === "clone" ? splitClonePieces(text) : [text];
    const inject = !injected && pieces.length > 1 ? injection : "none";
    if (inject !== "none") injected = true;
    const frozen = engine === "clone" ? pieceSource?.(pieces, id) : undefined;
    const audio: PieceAudio[] = frozen
      ? frozen.map(item => ({ bytes: item.bytes, samples: 0, ideal: new Float32Array(), chirps: item.chirps ?? [], inputRate: RATE }))
      : syntheticRequest(pieces, inject, engine === "edge");
    const record: RequestRecord = { id, path, engine, pieces: [], seams: [], ideal: "", assembled: "", ffmpeg: "", coreaudio: "",
      expectedSamples: 0, injection: inject };
    let cursor = 0, served = 0;
    const outFile = join(out, "requests", `${id}.mp3`);
    const source = createEngineNarrationSource({
      async edge(_text, _voice, _rate, file) {
        writeFileSync(file, audio[0].bytes);
        return { audioFile: file, durationMs: audio[0].samples * 1000 / RATE, wordBoundaries: [] };
      },
      async clone(piece) {
        if (piece !== pieces[served]) throw new Error(`clone request out of order at piece ${served} of ${id}`);
        return audio[served++].bytes;
      },
      assemble: (parts, file, signal) => assembleNarration(parts, file, signal, NARRATION_MP3_BITRATE.clone),
      dispose(file) {
        const index = Number(/\.p(\d+)\.mp3$/.exec(file)?.[1]);
        if (Number.isInteger(index)) copyFileSync(file, join(out, "pieces", `${id}.p${index}.mp3`));
      },
    });
    const result = await source.synthesize({ text, engine, voice: "synthetic", rate: "+0%", outFile });
    if (!result) throw new Error(`no audio for ${id}`);
    if (served !== (engine === "clone" ? pieces.length : 0)) throw new Error(`${id}: ${served}/${pieces.length} pieces requested (assembly fallback?)`);
    if (pieces.length === 1 && engine === "clone") copyFileSync(outFile, join(out, "pieces", `${id}.p0.mp3`));
    for (const [index, piece] of audio.entries()) {
      const mp3 = join(out, "pieces", `${id}.p${index}.mp3`);
      if (engine === "edge") writeFileSync(mp3, piece.bytes);
      const samples = piece.samples || decodeFfmpeg(mp3).length;
      record.pieces.push({ request: id, index, text: pieces[index], words: pieces[index].split(/\s+/).filter(Boolean).length, samples, start: cursor,
        chirps: piece.chirps, mp3, sha256: sha256(piece.bytes), inputRate: piece.inputRate });
      if (index > 0) record.seams.push(cursor);
      cursor += samples;
    }
    record.expectedSamples = cursor;
    if (!frozen) {
      const ideal = new Float32Array(cursor);
      let at = 0;
      for (const piece of audio) { ideal.set(piece.ideal, at); at += piece.samples; }
      record.ideal = join(out, "requests", `${id}.ideal.wav`);
      writeFloatWav(record.ideal, ideal);
    }
    record.assembled = join(out, "requests", `${id}.assembled.mp3`);
    copyFileSync(outFile, record.assembled);
    record.ffmpeg = join(out, "requests", `${id}.ffmpeg.wav`);
    writeFloatWav(record.ffmpeg, decodeFfmpeg(outFile));
    const ca = join(out, "requests", `${id}.coreaudio.wav`);
    if (decodeCoreAudio(outFile, ca)) record.coreaudio = ca;
    requests.push(record);
    return { file: outFile, id };
  }

  // Structured clone read: the selection path (prebuffer), the planner and the chunk splicer, as in tts.ts.
  const source = syntheticText(sections);
  const structure = projectStructuredSpeech(source);
  const readText = sanitizeTtsText(structure.speechText);
  const speakable = projectSpeakableText(readText, [], "clone");
  const plan: ProsodyPlan = planProsody({ readText, projection: speakable, structure, engine: "clone", listNumbers: "inline",
    playbackSpeed: 1, prebuffer: true, concurrency: 1 });
  const multiPieceSegments = plan.segments.filter(segment => splitClonePieces(segment.text).length > 1).length;
  const prosodyChunks: ProsodyChunkRecord[] = [];
  const segmentRequest = new Map<ProsodyPlan["segments"][number], string>();
  const controller = new AbortController();
  let encoded = 0;
  const read = createProsodyRead(plan, {
    async synthesize(segment) {
      const { file, id } = await synthesizeRequest(segment.text, "prosody", "clone");
      segmentRequest.set(segment, id);
      const copy = file.replace(/\.mp3$/, ".engine.mp3");
      copyFileSync(file, copy);
      return { audioFile: copy, words: [], durationMs: decodeFfmpeg(file).length * 1000 / RATE };
    },
    decode: decodeAudioToPCM,
    async encode(pcm, signal) {
      const name = join(out, "prosody", `encoded-${String(encoded++).padStart(3, "0")}`);
      writeFloatWav(`${name}.pre-encode.wav`, pcm);
      await encodePCMToMp3(pcm, `${name}.mp3`, signal);
      return `${name}.mp3`;
    },
    unlink() {},
  }, controller.signal, 1, { overlapDecode: true, prebuffer: true });
  try {
    for (let index = 0; index < plan.chunks.length; index++) {
      const chunk = await read.chunk(index);
      read.chunkAdmitted(index);
      if (index === 0) read.firstAudioStarted(chunk.audioFile);
      const segments = plan.segments.slice(plan.chunks[index].first, plan.chunks[index].end);
      const name = join(out, "prosody", `chunk-${String(index).padStart(3, "0")}`);
      const raw = !chunk.audioFile.startsWith(join(out, "prosody"));
      const record: ProsodyChunkRecord = { index, raw, mp3: chunk.audioFile,
        requests: segments.map(segment => segmentRequest.get(segment) ?? ""), pauses: segments.map(segment => segment.pauseMs),
        trailingPauseMs: plan.chunks[index].trailingPauseMs, leadingPauseMs: index > 0 ? plan.chunks[index - 1].trailingPauseMs : 0,
        preEncode: raw ? "" : chunk.audioFile.replace(/\.mp3$/, ".pre-encode.wav"), ffmpeg: `${name}.ffmpeg.wav`, coreaudio: "" };
      writeFloatWav(record.ffmpeg, decodeFfmpeg(chunk.audioFile));
      if (decodeCoreAudio(chunk.audioFile, `${name}.coreaudio.wav`)) record.coreaudio = `${name}.coreaudio.wav`;
      prosodyChunks.push(record);
    }
  } finally { await read.close(); }

  // Plain prose (no structure): the ordinary chunker, each chunk one engine request played as written.
  const plainChunks: string[] = [];
  if (plain) {
    const prose = source.replace(/^##.*$/gm, "").replace(/^- /gm, "").replace(/\n+/g, " ").trim();
    for (const text of chunkTextForLongRead(prose, "clone", 1, true).slice(0, 12)) {
      const spoken = projectSpeakableText(text, [], "clone").speechText;
      plainChunks.push((await synthesizeRequest(spoken, "plain", "clone")).id);
    }
    await synthesizeRequest(projectSpeakableText(prose.split(/(?<=\.)\s/)[1], [], "edge").speechText, "plain", "edge");
  }

  // What the player reads at 1x and at scaled rates: every prosody chunk file, and every plain chunk file.
  const sox = Bun.which("sox");
  const played: PlayedFile[] = [];
  const files = [
    ...prosodyChunks.map(chunk => ({ id: `chunk-${String(chunk.index).padStart(3, "0")}`, mp3: chunk.mp3, ffmpeg: chunk.ffmpeg,
      control: chunk.preEncode || requests.find(r => r.id === chunk.requests[0])?.ideal || "" })),
    ...requests.filter(r => r.path === "plain").map(r => ({ id: r.id, mp3: r.assembled, ffmpeg: r.ffmpeg, control: r.ideal })),
  ];
  for (const file of files) {
    const record: PlayedFile = { ...file, sox1x: "", scaled: [] };
    if (sox) {
      record.sox1x = join(out, "scaled", `${file.id}.sox1x.wav`);
      soxRender(sox, file.mp3, record.sox1x);
      for (const rate of rates) {
        // The matched control (clean input on the same time base) is rendered by the detector, which measures
        // SoX's decode lead first.
        const product = join(out, "scaled", `${file.id}.x${rate}.wav`);
        soxRender(sox, file.mp3, product, rate);
        record.scaled.push({ rate, product, control: "" });
      }
    }
    played.push(record);
  }

  const manifest: CaptureManifest = { rate: RATE, tone: { hz: TONE_HZ, amplitude: TONE_AMPLITUDE }, chirpMs: CHIRP_MS, injection,
    plan: { chunks: plan.chunks.length, segments: plan.segments.length, multiPieceSegments, structured: isStructuredPlan(plan) },
    requests, prosodyChunks, plainChunks, played,
    tools: { ffmpeg: new TextDecoder().decode(run(["ffmpeg", "-version"])).split("\n")[0], afconvert: !!Bun.which("afconvert"),
      sox, tempoParams: TEMPO_WSOLA_PARAMS } };
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Frozen model-arm takes (scripts/narration-glitch-model-arm.py), take `take` of every piece, keyed by text hash. */
export function frozenPieceSource(dir: string, take: number): PieceSource {
  const index = JSON.parse(readFileSync(join(dir, "frozen.json"), "utf8")) as { rows: Array<{ sha: string; take: number; mp3?: string }> };
  const byText = new Map(index.rows.filter(row => row.take === take && row.mp3).map(row => [row.sha, join(dir, row.mp3!)]));
  return (pieces) => {
    const files = pieces.map(piece => byText.get(createHash("sha256").update(piece).digest("hex")));
    if (files.some(file => !file)) return undefined; // a piece without a frozen take stays synthetic
    return files.map(file => ({ bytes: new Uint8Array(readFileSync(file!)) }));
  };
}

export function readManifest(out: string): CaptureManifest { return JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")); }
export { PROSODY_SAMPLE_RATE };
