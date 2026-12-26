import manifest from "./dictation-manifest.json";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

export const source = "https://www.openslr.org/resources/12/test-clean.tar.gz";
export const licence = "LibriSpeech test-clean, V. Panayotov et al., CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Ten FLAC excerpts converted to WAV.";
const digest = "39fde525e59672dc6d1551919b1478f724438a95aa55f874b576be21967e6c23";

export type Clip = (typeof manifest)[number] & { wav: string };

// ffmpeg -bitexact produces a canonical 44-byte header. Reject other layouts before slicing.
export function validateClip(wav: Buffer, reference: string): number {
  const seconds = (wav.length - 44) / 32000;
  if (!reference.trim() || seconds < 1 || seconds > 75 || wav.length % 2 ||
      wav.toString("ascii", 0, 4) !== "RIFF" || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString("ascii", 8, 16) !== "WAVEfmt " || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000 ||
      wav.readUInt32LE(28) !== 32000 || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString("ascii", 36, 40) !== "data" || wav.readUInt32LE(40) !== wav.length - 44 ||
      !wav.subarray(44).some(byte => byte !== 0)) throw new Error("Invalid dictation fixture");
  return seconds;
}

export function frozenPCM(clip: Clip) {
  const bytes = readFileSync(clip.wav);
  if (createHash("sha256").update(bytes).digest("hex") !== clip.sha256 ||
      validateClip(bytes, clip.reference) !== clip.seconds) throw new Error("Frozen WAV mismatch: " + clip.id);
  return bytes.subarray(44);
}

export async function ensureArchive(archive: string, expectedDigest: string, download: (path: string) => void) {
  async function matches(path: string) {
    const hash = new Bun.CryptoHasher("sha256");
    for await (const bytes of Bun.file(path).stream()) hash.update(bytes);
    return hash.digest("hex") === expectedDigest;
  }
  if (existsSync(archive) && await matches(archive)) return;

  // Keep each writer on the destination volume and publish only verified bytes.
  // The rename also replaces a damaged archive left by an interrupted older download.
  const partial = `${archive}.${randomUUID()}.part`;
  try {
    download(partial);
    if (!await matches(partial)) throw new Error("Invalid LibriSpeech archive digest");
    renameSync(partial, archive);
  } finally {
    rmSync(partial, { force: true });
  }
}

const published = { clips: manifest, archiveDigest: digest };

// Tests build a synthetic set, so they bring their own pins. Everything else gets the published ones.
export async function corpus(root: string, env: NodeJS.ProcessEnv = process.env, testPins?: typeof published): Promise<Clip[]> {
  if (testPins && process.env.VOICELAYER_TEST_ISOLATED !== "1") throw new Error("Corpus pins are fixed outside isolated tests");
  const pins = testPins ?? published;
  // The baseline must survive worktree removal. Only render scratch belongs in root.
  const override = env.VOICELAYER_BENCH_CORPUS_DIR?.trim();
  const dir = override ? resolve(override) : join(env.HOME || homedir(), ".local/share/voicelayer-bench/dictation-corpus");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clips = pins.clips.map(entry => {
    if (!/^(synthetic-\d+|\d+-\d+-\d+)$/.test(entry.id)) throw new Error("Invalid fixture id");
    return { ...entry, wav: join(dir, entry.id + ".wav") };
  });
  if (new Set(clips.map(c => c.id)).size !== 40 || clips.length !== 40) throw new Error("Expected 40 distinct clips");
  const missing = clips.filter(clip => {
    if (!existsSync(clip.wav)) return true;
    frozenPCM(clip);
    return false;
  });
  if (!missing.length) return clips;
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, "render-"));
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
    env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch }, timeout: 600_000, stdio: ["ignore", "pipe", "pipe"],
  });
  function convert(clip: Clip, sourceFile: string) {
    const wav = join(scratch, clip.id + ".wav");
    run("ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", sourceFile,
      "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-bitexact", "-y", wav);
    validateClip(readFileSync(wav), clip.reference);
    return wav;
  }
  function install(clip: Clip, wav: string) {
    frozenPCM({ ...clip, wav });
    // The durable directory may be on another volume. Never replace a concurrent install.
    copyFileSync(wav, clip.wav, constants.COPYFILE_EXCL);
  }

  const books = missing.filter(c => c.voice === "LibriSpeech");
  if (books.length) {
    const downloads = join(root, "p1-download");
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const archive = join(downloads, "test-clean.tar.gz");
    await ensureArchive(archive, pins.archiveDigest, path =>
      run("curl", "-q", "-fsSL", "--proto", "=https", "--max-filesize", "400000000", "-o", path, source));
    const sample = mkdtempSync(join(downloads, "sample-"));
    const paths = books.map(({ id }) => {
      const [speaker, chapter] = id.split("-");
      return `LibriSpeech/test-clean/${speaker}/${chapter}/${id}.flac`;
    });
    run("tar", "-xzf", archive, "-C", sample, ...paths);
    books.forEach((clip, i) => install(clip, convert(clip, join(sample, paths[i]))));
  }
  for (const clip of missing.filter(c => c.voice !== "LibriSpeech")) {
    let wav: string | undefined;
    if (clip.voice.startsWith("say:")) {
      const aiff = join(scratch, clip.id + ".aiff");
      try {
        run("say", "-o", aiff, "-v", clip.voice.slice(4), "-r", "165", clip.reference);
        if (statSync(aiff).size < 4096) throw new Error("Empty AIFF");
        wav = convert(clip, aiff);
      } catch {
        console.warn(clip.id, "invalid say output, trying Edge subject to the same digest");
      }
    }
    if (!wav) {
      const mp3 = join(scratch, clip.id + ".mp3");
      run("edge-tts", "--voice", clip.voice.startsWith("say:") ? "en-US-JennyNeural" : clip.voice,
        "--text", clip.reference, "--write-media", mp3);
      wav = convert(clip, mp3);
    }
    install(clip, wav);
  }
  return clips;
}
