import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export const source = "https://www.openslr.org/resources/12/test-clean.tar.gz";
export const licence = "LibriSpeech test-clean, V. Panayotov et al., CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Ten FLAC excerpts converted to WAV.";
const digest = "39fde525e59672dc6d1551919b1478f724438a95aa55f874b576be21967e6c23";
const ids = [
  "6930-75918-0004", "1320-122617-0000", "5639-40744-0002", "260-123440-0010", "7729-102255-0002",
  "2094-142345-0001", "3575-170457-0000", "7127-75947-0003", "2961-960-0001", "8463-287645-0000",
];

const sentences = [
  "Please move the design review to Thursday after lunch.",
  "Can you send me the notes from our last call?",
  "Save the first draft before you edit the second paragraph.",
  "Keep the window open while the test is running.",
  "I meant the blue line just above the chart.",
  "Read the error message again and check the file name.",
  "The morning train leaves shortly before the library opens.",
  "We should bring a spare cable and two batteries.",
  "Please add a reminder to check the address tomorrow.",
  "Leave a blank line between the title and the summary.",
  "When the build finishes, write down how long it took.",
  "I saw the same thing twice on the smaller screen.",
  "Do we still need a separate copy for the printer?",
  "That change can wait until we have a better example.",
  "Try the longer version first and tell me what happens.",
  "The first request failed, but the next one went through.",
  "Let's keep both options in the document for now.",
  "Actually, change that to Friday at the same time.",
  "I would like a short explanation of what changed.",
  "Check the spelling of the last word in each sentence.",
  "The difference is easier to see when you zoom in.",
  "Please put the original photo back in the left column.",
  "Do you remember which version we used for the demo?",
  "We can finish this section on the way home.",
  "I think we missed a step near the beginning.",
  "Count the rows again before you close the spreadsheet.",
  "Can we leave the old settings alone for another week?",
  "Open the report and read the final page out loud.",
  "We need a quiet room with a large whiteboard.",
  "Send the whole team a link when the recording is ready.",
];

export interface Clip { id: string; reference: string; voice: string; seconds: number; wav: string }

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

export async function corpus(root: string): Promise<Clip[]> {
  const downloads = join(root, "p1-download");
  mkdirSync(downloads, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, "corpus-"));
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, timeout: 600_000, stdio: ["ignore", "pipe", "pipe"],
  });
  const archive = join(downloads, "test-clean.tar.gz");
  if (!existsSync(archive)) run("curl", "-q", "-fsSL", "--proto", "=https", "--max-filesize", "400000000", "-o", archive, source);
  const hash = new Bun.CryptoHasher("sha256");
  for await (const bytes of Bun.file(archive).stream()) hash.update(bytes);
  if (hash.digest("hex") !== digest) throw new Error("Invalid LibriSpeech archive digest");

  const sample = mkdtempSync(join(downloads, "sample-"));
  const paths = ids.map(id => {
    const [speaker, chapter] = id.split("-");
    const prefix = `LibriSpeech/test-clean/${speaker}/${chapter}/`;
    return { id, flac: prefix + id + ".flac", text: prefix + speaker + "-" + chapter + ".trans.txt" };
  });
  // Only fixed names from the verified archive, never paths supplied by a manifest.
  run("tar", "-xzf", archive, "-C", sample, ...paths.flatMap(p => [p.flac, p.text]));
  const clips: Clip[] = [];
  function convert(id: string, reference: string, voice: string, input: string) {
    const wav = join(dir, id + ".wav");
    run("ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-i", input,
      "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-bitexact", "-y", wav);
    const seconds = validateClip(readFileSync(wav), reference);
    clips.push({ id, reference, voice, seconds, wav });
  }
  for (const [i, sentence] of sentences.entries()) {
    const count = [1, 2, 4, 7, 10, 18][i % 6];
    const reference = [sentence, ...Array.from({ length: count - 1 }, (_, j) => sentences[(i + j + 1) % sentences.length])].join(" ");
    const id = "synthetic-" + i;
    if (i % 4 < 2) {
      const aiff = join(dir, id + ".aiff");
      try {
        run("say", "-o", aiff, "-r", "165", reference);
        if (statSync(aiff).size < 4096) throw new Error("Empty AIFF");
        convert(id, reference, "say", aiff);
        continue;
      } catch {
        console.warn(`${id}: say produced no usable clip, falling back to edge-tts`);
      }
    }
    const voice = i % 2 ? "en-US-GuyNeural" : "en-US-JennyNeural";
    const mp3 = join(dir, id + ".mp3");
    run("edge-tts", "--voice", voice, "--text", reference, "--write-media", mp3);
    convert(id, reference, voice, mp3);
  }
  for (const { id, text, flac } of paths) {
    const line = readFileSync(join(sample, text), "utf8").split("\n").find(row => row.startsWith(id + " "));
    if (!line) throw new Error("Missing reference: " + id);
    convert(id, line.slice(id.length + 1), "LibriSpeech", join(sample, flac));
  }
  return clips;
}
