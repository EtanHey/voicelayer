import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureArchive } from "../../scripts/dictation-corpus";
import { testTmp } from "./setup/test-tmp";

const contents = "complete archive";
const digest = createHash("sha256").update(contents).digest("hex");
const archivePath = () => join(mkdtempSync(testTmp("download-")), "test-clean.tar.gz");

it("retries an interrupted download without reusing incomplete bytes", async () => {
  const archive = archivePath();
  await expect(ensureArchive(archive, digest, path => {
    writeFileSync(path, "partial");
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  await ensureArchive(archive, digest, path => writeFileSync(path, contents));
  expect(readFileSync(archive, "utf8")).toBe(contents);
  expect(readdirSync(dirname(archive))).toEqual(["test-clean.tar.gz"]);
});

it("leaves another writer's completed archive intact when a download fails", async () => {
  const archive = archivePath();
  await expect(ensureArchive(archive, digest, path => {
    writeFileSync(path, "partial");
    writeFileSync(archive, contents, { flag: "wx" });
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  expect(readFileSync(archive, "utf8")).toBe(contents);
  expect(readdirSync(dirname(archive))).toEqual(["test-clean.tar.gz"]);
});

it("rejects a bad download and replaces a damaged archive only with verified bytes", async () => {
  const archive = archivePath();
  await expect(ensureArchive(archive, digest, path => writeFileSync(path, "wrong")))
    .rejects.toThrow("Invalid LibriSpeech archive digest");
  expect(readdirSync(dirname(archive))).toEqual([]);
  writeFileSync(archive, "existing");
  await expect(ensureArchive(archive, digest, path => writeFileSync(path, "wrong")))
    .rejects.toThrow("Invalid LibriSpeech archive digest");
  expect(readFileSync(archive, "utf8")).toBe("existing");
  await ensureArchive(archive, digest, path => writeFileSync(path, contents));
  expect(readFileSync(archive, "utf8")).toBe(contents);
  expect(readdirSync(dirname(archive))).toEqual(["test-clean.tar.gz"]);
});

it("keeps overlapping downloads separate and reuses the verified result", async () => {
  const archive = archivePath();
  const paths: string[] = [];
  function download(path: string) {
    paths.push(path);
    writeFileSync(path, contents);
  }
  await Promise.all([ensureArchive(archive, digest, download), ensureArchive(archive, digest, download)]);
  expect(new Set(paths).size).toBe(2);
  for (const path of paths) {
    expect(dirname(path)).toBe(dirname(archive));
    expect(path).not.toBe(archive);
  }
  await ensureArchive(archive, digest, () => { throw new Error("unexpected download"); });
  expect(readdirSync(dirname(archive))).toEqual(["test-clean.tar.gz"]);
});
