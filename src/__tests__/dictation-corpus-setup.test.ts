// Runs the whole corpus() setup. Only curl and ffmpeg are stubs; no network and no real speech.
import { afterEach, beforeEach, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { corpus, source } from "../../scripts/dictation-corpus";
import { createWavBuffer } from "../input";
import { testTmp } from "./setup/test-tmp";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// Each setup starts about forty stub processes; allow for a busy host.
const SETUP_TIMEOUT_MS = 30_000;
const realPath = process.env.PATH;
afterEach(() => {
  if (realPath === undefined) delete process.env.PATH; else process.env.PATH = realPath;
  process.env.VOICELAYER_TEST_ISOLATED = "1";
});

let box: string, root: string, downloads: string, archive: string, good: Buffer;
let pins: NonNullable<Parameters<typeof corpus>[2]>;

beforeEach(() => {
  mkdirSync(testTmp(), { recursive: true });
  box = mkdtempSync(testTmp("corpus's setup-"));
  root = join(box, "root");
  downloads = join(root, "p1-download");
  archive = join(downloads, "test-clean.tar.gz");

  // Forty one-second square waves stand in for the speech.
  const pcm = Buffer.alloc(32000);
  for (let i = 0; i < 16000; i++) pcm.writeInt16LE(i % 80 < 40 ? 1000 : -1000, i * 2);
  const wav = Buffer.from(createWavBuffer(pcm));
  const clips = Array.from({ length: 40 }, (_, i) => ({
    id: `1-2-${String(i).padStart(4, "0")}`, reference: "synthetic tone", voice: "LibriSpeech", seconds: 1, sha256: sha256(wav),
  }));
  const flacs = join(box, "LibriSpeech/test-clean/1/2");
  mkdirSync(flacs, { recursive: true });
  for (const { id } of clips) writeFileSync(join(flacs, id + ".flac"), wav);
  const upstream = join(box, "upstream.tar.gz");
  execFileSync("tar", ["-czf", upstream, "-C", box, "LibriSpeech"], { env: process.env });
  good = readFileSync(upstream);
  writeFileSync(join(box, "damaged"), good.subarray(0, good.length / 2));
  pins = { clips, archiveDigest: sha256(good) };

  const bin = join(box, "bin");
  mkdirSync(bin);
  for (const tool of ["tar", "gzip"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  writeFileSync(join(bin, "curl"), `#!/bin/sh
[ "$1" = --stub ] && { echo stub; exit 0; }
while [ "$1" != -o ]; do shift; done
box="\${0%/*}/.."
printf '%s\\t%s\\n' "$2" "$3" >> "$box/curl.log"
read mode < "$box/mode"
case "$mode" in
  good) /bin/cp "$box/upstream.tar.gz" "$2" ;;
  interrupted) /bin/cp "$box/damaged" "$2"; exit 18 ;;
  damaged) /bin/cp "$box/damaged" "$2" ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh
for last; do :; done
while [ "$1" != -i ]; do shift; done
/bin/cp "$2" "$last"
`, { mode: 0o755 });
  // The stub directory is the whole PATH, so the real curl cannot be found. Prove it before every test.
  process.env.PATH = bin;
  expect(execFileSync("curl", ["--stub"], { env: process.env, encoding: "utf8" })).toBe("stub\n");
});

const setup = (download: "good" | "interrupted" | "damaged", installed = "installed") => {
  writeFileSync(join(box, "mode"), download + "\n");
  return corpus(root, { VOICELAYER_BENCH_CORPUS_DIR: join(box, installed) }, pins);
};
const requests = () => existsSync(join(box, "curl.log"))
  ? readFileSync(join(box, "curl.log"), "utf8").trim().split("\n").map(line => line.split("\t")) : [];
const archiveFiles = () => readdirSync(downloads).filter(name => !name.startsWith("sample-"));
const installedClips = (dir = "installed") => readdirSync(join(box, dir)).length;

it("downloads again after a failed first download, which leaves nothing behind", async () => {
  await expect(setup("interrupted")).rejects.toThrow();
  expect(requests()).toHaveLength(1);
  expect(archiveFiles()).toEqual([]);
  expect(installedClips()).toBe(0);

  const clips = await setup("good");
  expect(requests()).toHaveLength(2);
  expect(archiveFiles()).toEqual(["test-clean.tar.gz"]);
  expect(readFileSync(archive).equals(good)).toBe(true);
  expect(clips).toHaveLength(40);
  for (const clip of clips) expect(sha256(readFileSync(clip.wav))).toBe(clip.sha256);
  for (const [path, url] of requests()) {
    expect(url).toBe(source);
    expect(dirname(path!)).toBe(downloads);
    expect(basename(path!)).not.toBe("test-clean.tar.gz");
  }
}, SETUP_TIMEOUT_MS);

it("rejects a damaged download that curl reports as complete, then recovers", async () => {
  await expect(setup("damaged")).rejects.toThrow("Invalid LibriSpeech archive digest");
  expect(archiveFiles()).toEqual([]);
  expect(installedClips()).toBe(0);
  await setup("good");
  expect(requests()).toHaveLength(2);
  expect(installedClips()).toBe(40);
}, SETUP_TIMEOUT_MS);

it("replaces a truncated archive left at the final name", async () => {
  mkdirSync(downloads, { recursive: true });
  writeFileSync(archive, good.subarray(0, good.length / 2));
  await setup("good");
  expect(requests()).toHaveLength(1);
  expect(archiveFiles()).toEqual(["test-clean.tar.gz"]);
  expect(readFileSync(archive).equals(good)).toBe(true);
  expect(installedClips()).toBe(40);
}, SETUP_TIMEOUT_MS);

it("downloads nothing on a second good run, even when the clips must be rebuilt", async () => {
  await setup("good");
  expect(requests()).toHaveLength(1);
  await setup("interrupted");
  expect(requests()).toHaveLength(1);
  // An empty corpus folder needs the archive again, unlike the run above.
  await setup("interrupted", "rebuilt");
  expect(requests()).toHaveLength(1);
  expect(installedClips("rebuilt")).toBe(40);
}, SETUP_TIMEOUT_MS);

it("keeps the published pins for every caller outside isolated tests", async () => {
  process.env.VOICELAYER_TEST_ISOLATED = "0";
  await expect(setup("good")).rejects.toThrow("Corpus pins are fixed outside isolated tests");
  expect(requests()).toEqual([]);
  expect(existsSync(join(box, "installed"))).toBe(false);
});

it("checks the download against the published digest when no pins are passed", async () => {
  writeFileSync(join(box, "mode"), "good\n");
  await expect(corpus(root, { VOICELAYER_BENCH_CORPUS_DIR: join(box, "installed") }))
    .rejects.toThrow("Invalid LibriSpeech archive digest");
  expect(requests()).toHaveLength(1);
  expect(archiveFiles()).toEqual([]);
});
