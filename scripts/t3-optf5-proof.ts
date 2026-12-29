#!/usr/bin/env bun
// T3GATE1 — installed-candidate T3 Option+F5 proof for VoiceBar releases.
//
// Reported 2026-10-18: T3 selection reading regressed after acceptance without a publication gate.
// This file makes the installed selection proof a publication prerequisite and supplies both
// halves of the gate:
//
//   start  — snapshot the installed app, T3 build, log offset and time BEFORE the keypress.
//   finish — after a person or scripts/release-proof/t3-optf5-drive.swift selects the synthetic paragraph in a rendered
//            T3 assistant message and posts one HID Option+F5 on a listed proof host, read what the resident wrote
//            since `start` and write the proof JSON. This script never sends input itself.
//   check  — called by scripts/verify-voicebar-release.sh before the cask bump. Refuses a
//            missing, mismatched or stale proof. There is no bypass.
//
// Evidence form is RULINGS.md 2026-10-18T02:53Z: TTS history text exact-match, a fresh
// speak_text command UUID, and no read error. Request logs stay redacted: the proof keeps
// hashes only, never the paragraph text.

import { createHash } from "crypto";
import { dlopen, FFIType, ptr } from "bun:ffi";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join, resolve } from "path";

// Darwin sys/proc_info.h: PROC_PIDTBSDINFO returns proc_bsdinfo (136 bytes),
// ending in uint64_t pbi_start_tvsec and pbi_start_tvusec at offsets 120/128.
// Unlike ps lstart, this preserves ordering within the install second.
export function darwinProcessStartMs(pid: number): number {
  const library = dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const info = Buffer.alloc(136);
    if (library.symbols.proc_pidinfo(pid, 3, 0, ptr(info), info.length) !== info.length
        || info.readUInt32LE(12) !== pid) throw new Error(`cannot read process ${pid} start time`);
    const seconds = Number(info.readBigUInt64LE(120));
    const micros = Number(info.readBigUInt64LE(128));
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || micros >= 1_000_000) {
      throw new Error(`invalid process ${pid} start time`);
    }
    return seconds * 1000 + micros / 1000;
  } finally {
    library.close();
  }
}

export const PROOF_SCHEMA = "voicelayer.t3-optf5-proof.v2";
const T3_BUNDLE_ID = "com.t3tools.t3code";
const STATE_SCHEMA = "voicelayer.t3-optf5-proof-state.v2";
// The person or HID driver selects, presses and finishes in one sitting; a longer window cannot be
// attributed to one keypress.
const MAX_WINDOW_MS = 10 * 60 * 1000;
// speak_text is accepted, synthesized and added to history within seconds of the capture.
const MAX_CAPTURE_TO_HISTORY_MS = 30 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export interface T3OptF5Proof {
  schema: string;
  // "release" only when collected from the resident's real log and history paths; fixture
  // collections under the test preload are "test", and the gate rejects them.
  receipt: "release" | "test";
  // bundleDigest() of the installed bundle that ran; the delivered app and ZIP must match it.
  bundleSha256: string;
  // sha256 of the exact evidence excerpts (redacted lines; the history entry as JSON).
  evidence: { captureLineSha256: string; speakLineSha256: string; historyEntrySha256: string };
  gitCommit: string;
  buildTimeUTC: string;
  t3Build: string;
  timestamp: string;
  expectedTextSha256: string;
  historyTextSha256: string;
  speakTextCommandId: string;
  readError: boolean;
  // The Mac that collected it (R3): hardware model identifier and chip, never serial, host or
  // user. It must be in release-proofs/proof-hosts.json. A guard against the wrong Mac by
  // mistake, not attestation: the values are self-reported.
  machine: ProofHost;
}

export interface ProofHost {
  model: string;
  chip: string;
}

// Read beside this script, so the publish gate uses the tagged tree's list and promote its own.
export const PROOF_HOSTS_FILE = join(import.meta.dir, "..", "release-proofs", "proof-hosts.json");

export function isProofHost(machine: unknown, hostsFile = PROOF_HOSTS_FILE): machine is ProofHost {
  const m = machine as Partial<ProofHost> | null;
  if (typeof m?.model !== "string" || typeof m?.chip !== "string") return false;
  if (!existsSync(hostsFile)) fail(`${hostsFile} is missing: no accepted proof hosts`);
  const hosts = (JSON.parse(readFileSync(hostsFile, "utf8")) as { hosts: ProofHost[] }).hosts;
  return hosts.some((h) => h.model === m.model && h.chip === m.chip);
}

class GateError extends Error {}
class CaptureFailure extends GateError {}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function fail(message: string): never {
  throw new GateError(message);
}

// ---- check -----------------------------------------------------------------------------

export function checkProof(
  raw: unknown,
  candidate: { gitCommit: string; buildTimeUTC: string; bundleSha256: string },
  now = Date.now(),
): T3OptF5Proof {
  if (!COMMIT_RE.test(candidate.gitCommit)) {
    fail(`candidate Info.plist GitCommit is missing or not a full SHA ('${candidate.gitCommit}')`);
  }
  const buildMs = ISO_RE.test(candidate.buildTimeUTC) ? Date.parse(candidate.buildTimeUTC) : NaN;
  if (!Number.isFinite(buildMs)) {
    fail(`candidate Info.plist BuildTimeUTC is missing or unparseable ('${candidate.buildTimeUTC}')`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("proof is not a JSON object");
  const p = raw as Record<string, unknown>;
  if (p.schema !== PROOF_SCHEMA) fail(`proof schema is '${String(p.schema)}', expected '${PROOF_SCHEMA}'`);
  if (p.receipt !== "release") {
    fail(`proof receipt is '${String(p.receipt)}', not a release receipt: only a collection from the resident's real log and history counts`);
  }
  if (!isProofHost(p.machine)) {
    fail(`proof machine ${JSON.stringify(p.machine ?? null)} is missing or not an accepted proof host in release-proofs/proof-hosts.json: the proof runs on the M1`);
  }
  if (typeof p.bundleSha256 !== "string" || !SHA_RE.test(p.bundleSha256)) fail("proof bundleSha256 is not a lowercase sha256");
  if (p.bundleSha256 !== candidate.bundleSha256) {
    fail(`proof bundleSha256 ${p.bundleSha256} does not match the candidate bundle ${candidate.bundleSha256}: a different build was exercised`);
  }
  const evidence = p.evidence as Record<string, unknown> | undefined;
  for (const key of ["captureLineSha256", "speakLineSha256", "historyEntrySha256"]) {
    const value = evidence?.[key];
    if (typeof value !== "string" || !SHA_RE.test(value)) fail(`proof evidence.${key} is missing or not a sha256`);
  }
  if (p.gitCommit !== candidate.gitCommit) {
    fail(`proof GitCommit '${String(p.gitCommit)}' does not equal candidate Info.plist GitCommit '${candidate.gitCommit}'`);
  }
  // Same commit rebuilt is a different binary; the proof covers only the build it ran on.
  if (p.buildTimeUTC !== candidate.buildTimeUTC) {
    fail(`proof BuildTimeUTC '${String(p.buildTimeUTC)}' does not equal candidate Info.plist BuildTimeUTC '${candidate.buildTimeUTC}'`);
  }
  if (typeof p.t3Build !== "string" || p.t3Build.trim() === "") fail("proof has no T3 build");
  if (typeof p.timestamp !== "string" || !ISO_RE.test(p.timestamp) || !Number.isFinite(Date.parse(p.timestamp))) {
    fail(`proof timestamp '${String(p.timestamp)}' is not an ISO-8601 UTC time`);
  }
  const proofMs = Date.parse(p.timestamp);
  if (proofMs < buildMs) {
    fail(`proof is stale: ${p.timestamp} is older than the candidate build ${candidate.buildTimeUTC}`);
  }
  if (proofMs > now + MAX_FUTURE_SKEW_MS) fail(`proof timestamp ${p.timestamp} is in the future`);
  if (typeof p.expectedTextSha256 !== "string" || !SHA_RE.test(p.expectedTextSha256)) {
    fail("proof expectedTextSha256 is not a lowercase sha256");
  }
  if (typeof p.historyTextSha256 !== "string" || !SHA_RE.test(p.historyTextSha256)) {
    fail("proof historyTextSha256 is not a lowercase sha256");
  }
  if (p.expectedTextSha256 !== p.historyTextSha256) {
    fail("expected-text sha256 does not equal TTS-history text sha256: T3 did not read the selected paragraph");
  }
  if (typeof p.speakTextCommandId !== "string" || !UUID_RE.test(p.speakTextCommandId)) {
    fail(`proof speak_text command id '${String(p.speakTextCommandId)}' is not a UUID`);
  }
  if (p.readError !== false) fail(`proof readError is ${JSON.stringify(p.readError)}, must be false`);
  return p as unknown as T3OptF5Proof;
}

// ---- npm publish gate (R2) ---------------------------------------------------------------
//
// The 2.3 npm package shipped while its app never did. From v2.4.0 on, publish.yml refuses a
// tag unless release-proofs/v<version>.json is committed: the proof plus the candidate identity
// `record` read from the proven app. A hosted runner has no app, so it re-runs checkProof
// against that recorded identity and binds the proven build commit to the tag in git.

export const RELEASE_GATE_FROM = [2, 4, 0];
export const RELEASE_PROOF_DIR = "release-proofs";
// No leading zeros: `v02.4.0` is malformed, not a second spelling of v2.4.0.
const TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

// Prereleases of a gated version are gated too: npm publishes them all the same.
export function releaseGateApplies(tag: string): boolean {
  const m = tag.match(TAG_RE);
  if (!m) fail(`'${tag}' is not a release tag vMAJOR.MINOR.PATCH[-pre]`);
  const v = m.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== RELEASE_GATE_FROM[i]) return v[i] > RELEASE_GATE_FROM[i];
  return true;
}

/**
 * The release-only allow-list: a path a proof-only descendant of a proven build may change.
 * scripts/release_only_diff.py mirrors this exact rule for the pre-push hook and PR CI;
 * src/__tests__/release-only-diff.test.ts fails if the two ever disagree.
 */
export function isProofOnlyPath(path: string): boolean {
  return path.startsWith(`${RELEASE_PROOF_DIR}/`) && path !== `${RELEASE_PROOF_DIR}/proof-hosts.json` && !BUN_TEST_FILE.test(path);
}

/**
 * A file the root `bun test` discovers by name (*.test.*, *_test.*, *.spec.*, *_spec.* in
 * js/jsx/ts/tsx/mjs/cjs/mts/cts, at any depth). Under release-proofs/ it would be code that
 * runs in the very suite a release-only shortcut skips, so it is never proof-only. Mirrored in
 * scripts/release_only_diff.py (BUN_TEST_FILE); the parity test pins both.
 */
export const BUN_TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/i;

export interface BuildCommitFacts {
  isAncestor: boolean;
  changedPaths: string[];
  committedAtMs: number;
}

export function checkReleaseRecord(
  raw: unknown,
  ctx: {
    tag: string; tagCommit: string; packageVersion: string; buildCommit: (sha: string) => BuildCommitFacts | null;
    /** Defaults to "running under the bun test preload". Only there is a host-override record accepted. */
    testMode?: boolean;
  },
  now = Date.now(),
): T3OptF5Proof {
  const version = ctx.tag.slice(1);
  const path = `${RELEASE_PROOF_DIR}/${ctx.tag}.json`;
  if (ctx.packageVersion !== version) fail(`package.json version '${ctx.packageVersion}' at the tag is not ${version}`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(`${path} is not a JSON object`);
  const release = (raw as Record<string, unknown>).release as Record<string, unknown> | undefined;
  if (typeof release !== "object" || release === null) fail(`${path} has no release block; write it with t3-optf5-proof.ts record`);
  if (release.version !== version) fail(`${path} release.version '${String(release.version)}' is not the tag's ${version}`);
  refuseHostOverrideRecord(release, path, ctx.testMode ?? underTestPreload());
  const build = String(release.gitCommit);
  if (!COMMIT_RE.test(build)) fail(`${path} release.gitCommit '${build}' is not a full SHA`);
  const facts = ctx.buildCommit(build);
  if (!facts) fail(`proven build commit ${build} is not in this repository`);
  if (!facts.isAncestor) fail(`proven build commit ${build} is not the tagged commit ${ctx.tagCommit} or its ancestor`);
  // The host list is reviewed code, not part of a proof: a proof-only commit may not change it.
  const outside = facts.changedPaths.filter((p) => !isProofOnlyPath(p));
  if (outside.length > 0) {
    fail(`tagged commit differs from the proven build ${build} outside ${RELEASE_PROOF_DIR}/: ${outside.slice(0, 5).join(", ")}`);
  }
  const buildMs = Date.parse(String(release.buildTimeUTC));
  if (Number.isFinite(buildMs) && buildMs < facts.committedAtMs - MAX_FUTURE_SKEW_MS) {
    fail(`release.buildTimeUTC ${String(release.buildTimeUTC)} is before its commit ${build} was made`);
  }
  return checkProof(
    raw,
    { gitCommit: build, buildTimeUTC: String(release.buildTimeUTC), bundleSha256: String(release.bundleSha256) },
    now,
  );
}

function git(repo: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", env: process.env });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
}

// The binding checks come before the pre-2.4.0 exemption, so an old-looking tag on a tree that
// packs a gated version is refused. `--before-tag` (scripts/tag-voicebar-release.sh only) checks
// HEAD as the tag-to-be; the workflow never passes it and then the tag must already be HEAD.
function releaseGate(args: Map<string, string>) {
  const tag = need(args, "--tag").replace(/^refs\/tags\//, "");
  const repo = args.get("--repo") ?? process.cwd();
  const applies = releaseGateApplies(tag);
  const head = git(repo, "rev-parse", "HEAD").out;
  const tagged = git(repo, "rev-parse", "--verify", "-q", `refs/tags/${tag}^{commit}`);
  if (args.get("--before-tag") === "HEAD") {
    if (tagged.ok) fail(`tag ${tag} already exists`);
  } else if (!tagged.ok || tagged.out !== head) fail(`tag ${tag} does not resolve to the checked-out commit ${head}`);
  const packageVersion = String(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version);
  if (packageVersion !== tag.slice(1)) {
    fail(`package.json version '${packageVersion}' at ${tag} is not ${tag.slice(1)}: the package packed would not be the tagged release`);
  }
  if (!applies) {
    console.log(`[t3-optf5-proof] release gate not applied: ${tag} is older than v${RELEASE_GATE_FROM.join(".")}`);
    return;
  }
  // The proof is read from the committed blob at HEAD, never through the working tree: a symlink
  // (mode 120000) or gitlink (160000) at that path could otherwise make the gate validate bytes
  // that are not in the commit being released.
  const proofPath = `${RELEASE_PROOF_DIR}/${tag}.json`;
  const entry = git(repo, "ls-tree", "-z", "HEAD", "--", proofPath);
  if (!entry.ok || entry.out === "") fail(`${proofPath} is missing: no installed-candidate T3 Option+F5 proof for this release`);
  const mode = entry.out.split(" ")[0];
  if (mode !== "100644") fail(`${proofPath} is not a regular committed file (git mode ${mode}): a symlink or submodule cannot be a release proof`);
  const blob = git(repo, "show", `HEAD:${proofPath}`);
  let raw: unknown;
  try {
    if (!blob.ok) throw new Error("unreadable");
    raw = JSON.parse(blob.out);
  } catch {
    fail(`${proofPath} is not valid JSON`);
  }
  const p = checkReleaseRecord(raw, {
    tag,
    tagCommit: head,
    packageVersion,
    buildCommit: (sha) => {
      if (!git(repo, "cat-file", "-e", `${sha}^{commit}`).ok) return null;
      const changed = git(repo, "diff", "--name-only", "--no-renames", sha, head);
      const committed = Number(git(repo, "show", "-s", "--format=%ct", sha).out) * 1000;
      if (!changed.ok || !Number.isFinite(committed)) fail(`cannot read git facts for ${sha}`);
      return {
        isAncestor: git(repo, "merge-base", "--is-ancestor", sha, head).ok,
        changedPaths: changed.out.split("\n").filter(Boolean),
        committedAtMs: committed,
      };
    },
  });
  console.log(`[t3-optf5-proof] PASS: release gate ${tag}: proof for build ${p.gitCommit} (${p.t3Build}, ${p.timestamp})`);
}

// ---- artifact readers ------------------------------------------------------------------

function readPlistString(plistPath: string, key: string): string {
  if (!existsSync(plistPath)) fail(`Info.plist not found: ${plistPath}`);
  const buddy = "/usr/libexec/PlistBuddy";
  if (existsSync(buddy)) {
    const r = Bun.spawnSync([buddy, "-c", `Print :${key}`, plistPath], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 ? r.stdout.toString().trim() : "";
  }
  const xml = readFileSync(plistPath, "utf8");
  const m = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  return m ? m[1].trim() : "";
}

interface T3Runtime {
  pid: number;
  launchedAt: number;
  bundlePath: string;
  executableInode: number;
  plistChangedAt: number;
  build: string;
}

function t3RuntimeOf(t3App: string): T3Runtime {
  if (readPlistString(join(t3App, "Contents", "Info.plist"), "CFBundleIdentifier") !== T3_BUNDLE_ID) {
    fail("configured T3 bundle has the wrong bundle identifier");
  }
  // This mode reads only process and bundle metadata. The driver and collector
  // use the same LaunchServices identity without arming Chromium AX.
  const probe = Bun.spawnSync([
    "swift", join(import.meta.dir, "release-proof", "t3-optf5-drive.swift"),
    "--runtime-identity", t3App,
  ], { stdout: "pipe", stderr: "pipe", env: process.env, timeout: 45_000 });
  if (probe.exitCode !== 0) fail("cannot verify one live process for the configured T3 bundle; check T3 is running from that bundle");
  let runtime: Partial<T3Runtime>;
  try {
    runtime = JSON.parse(probe.stdout.toString());
  } catch {
    fail("could not decode the configured T3 bundle's running identity");
  }
  if (!runtime || !Number.isSafeInteger(runtime.pid) || runtime.pid! <= 1
      || !Number.isFinite(runtime.launchedAt) || !Number.isFinite(runtime.plistChangedAt)
      || runtime.launchedAt! <= 0 || runtime.plistChangedAt! <= 0 || !Number.isSafeInteger(runtime.executableInode)
      || runtime.executableInode! < 1 || runtime.bundlePath !== realpathSync(t3App)
      || typeof runtime.build !== "string" || !runtime.build.trim()) {
    fail("running identity does not match the configured T3 bundle");
  }
  if (runtime.launchedAt! <= runtime.plistChangedAt!) {
    runtime.build = "unknown (self-updated since launch)";
  }
  return runtime as T3Runtime;
}

function sameT3(now: T3Runtime, start: T3Runtime): boolean {
  // executableInode identifies the mapped text file. The disk build and
  // plist timestamp can both change without replacing that process.
  return now.pid === start.pid && now.launchedAt === start.launchedAt && now.bundlePath === start.bundlePath
    && now.executableInode === start.executableInode;
}

function installedIdentity(app: string) {
  const plist = `${app}/Contents/Info.plist`;
  const gitCommit = readPlistString(plist, "GitCommit");
  const buildTimeUTC = readPlistString(plist, "BuildTimeUTC");
  if (!COMMIT_RE.test(gitCommit)) fail(`installed ${app} has no GitCommit in Info.plist`);
  if (!ISO_RE.test(buildTimeUTC)) fail(`installed ${app} has no BuildTimeUTC in Info.plist`);
  return { gitCommit, buildTimeUTC };
}

// A bundle moved into place keeps its files' old ctimes, so start-time checks alone cannot
// tell a relaunched VoiceBar from an old one still running after the swap. The kernel can:
// the process's mapped executable must be the very file now installed at the bundle path.
function requireRunningExecutable(pid: number, binary: string) {
  const installed = statSync(binary);
  const installedPath = realpathSync(binary);
  const out = Bun.spawnSync(["lsof", "-a", "-p", String(pid), "-d", "txt", "-F", "in"], { stdout: "pipe", stderr: "pipe" });
  const mapped: { inode: number; name: string }[] = [];
  let inode = -1;
  for (const line of out.stdout.toString().split("\n")) {
    if (line.startsWith("i")) inode = Number(line.slice(1));
    else if (line.startsWith("n")) mapped.push({ inode, name: line.slice(1) });
  }
  if (!mapped.some((m) => m.inode === installed.ino && m.name === installedPath)) {
    fail(`VoiceBar process ${pid} is not the executable installed at ${binary}; relaunch VoiceBar after installing`);
  }
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

function processRows(): ProcessRow[] {
  const out = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,command="], { stdout: "pipe", stderr: "pipe" });
  if (out.exitCode !== 0) fail("cannot list processes");
  return out.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : [];
    });
}

export function processStartMs(pid: number): number {
  if (process.platform === "darwin") {
    try { return darwinProcessStartMs(pid); } catch { fail(`cannot read the start time of process ${pid}`); }
  }
  const out = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    stdout: "pipe", stderr: "pipe",
    // Date.parse understands the C month/day names, not localized ps output.
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  const parsed = out.exitCode === 0 ? Date.parse(out.stdout.toString().trim()) : NaN;
  if (!Number.isFinite(parsed)) fail(`cannot read the start time of process ${pid}`);
  return parsed;
}

// The proof must come from the installed bundle's own running processes. Info.plist on disk
// is not enough: a bundle swapped under a running VoiceBar would stamp the new GitCommit on
// events the old binary produced. Installing (copy, unzip, or brew's extract) rewrites the
// bundle files, so their ctime is the install time; both VoiceBar and its daemon child must
// have started after installation. Darwin uses kernel microsecond start times; other
// hosts retain conservative whole-second ps timestamps. Missing evidence fails closed.
// The process reads the gate uses, injectable so a test can drive the real freshness decision.
export interface RuntimeProbe {
  processRows: () => ProcessRow[];
  processStartMs: (pid: number) => number;
  requireRunningExecutable: (pid: number, binary: string) => void;
}
const liveProbe: RuntimeProbe = { processRows, processStartMs, requireRunningExecutable };

export function installedRuntime(app: string, probe: RuntimeProbe = liveProbe): { voiceBarPid: number; daemonPids: number[] } {
  const binary = `${app}/Contents/MacOS/VoiceBar`;
  const installedMs = statSync(`${app}/Contents/Info.plist`).ctimeMs;
  const rows = probe.processRows();
  const voiceBars = rows.filter((row) => row.command === binary || row.command.startsWith(`${binary} `));
  if (voiceBars.length === 0) fail(`no running VoiceBar from ${binary}; launch the installed candidate first`);
  if (voiceBars.length > 1) fail(`${voiceBars.length} VoiceBar processes run from ${binary}; one resident only`);
  const voiceBarPid = voiceBars[0].pid;
  probe.requireRunningExecutable(voiceBarPid, binary);
  if (probe.processStartMs(voiceBarPid) <= installedMs) {
    fail(`VoiceBar process ${voiceBarPid} is older than the installed bundle; relaunch VoiceBar after installing`);
  }
  const daemons = rows.filter((row) => row.ppid === voiceBarPid && row.command.includes("mcp-server-daemon"));
  const daemonPids = daemons.map((row) => row.pid);
  if (daemonPids.length === 0) fail(`VoiceBar ${voiceBarPid} has no running mcp-server-daemon child`);
  const resources = realpathSync(`${app}/Contents/Resources`);
  const script = `${app}/Contents/Resources/src/mcp-server-daemon.ts`;
  if (!existsSync(script) || !realpathSync(script).startsWith(`${resources}/`)) {
    fail("mcp-server-daemon script must be inside the installed bundle's Resources");
  }
  const daemonInstalledMs = Math.max(installedMs, statSync(script).ctimeMs);
  for (const daemon of daemons) {
    // ps prints argv joined with spaces (including spaces in the bundle path).
    const commandScript = daemon.command.match(/^(?:\S*\/)?bun run (.+)$/)?.[1];
    if (commandScript !== script) {
      fail(`mcp-server-daemon child ${daemon.pid} is not running bun run ${script}`);
    }
    // Bun maps its executable, not the TypeScript it loaded. A rewritten script can leave
    // the old daemon running with an unchanged VoiceBar binary and Info.plist.
    if (probe.processStartMs(daemon.pid) <= daemonInstalledMs) {
      fail(`mcp-server-daemon process ${daemon.pid} is older than the installed daemon script; relaunch VoiceBar after installing`);
    }
  }
  return { voiceBarPid, daemonPids };
}

function readFrom(path: string, offset: number): string {
  if (!existsSync(path)) fail(`log not found: ${path}`);
  const size = statSync(path).size;
  if (size < offset) fail(`${path} shrank since start (rotated or truncated); rerun start`);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

// Entries are the parsed objects themselves, so JSON.stringify(entry) is the evidence excerpt.
function loadHistory(path: string): { text: string; timestamp: number }[] {
  const paths = require("../src/paths") as typeof import("../src/paths");
  if (!underTestPreload()) {
    if (!paths.isDefaultStateDir() || path !== paths.TTS_HISTORY_FILE) fail("Expected resident replay history");
    paths.requireMediaDirectory();
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) return [];
  const raw: unknown = JSON.parse(paths.readHistoryText(path));
  if (!Array.isArray(raw)) fail(`${path} is not a TTS history array`);
  return raw.filter(
    (e): e is { text: string; timestamp: number } =>
      typeof e?.text === "string" && typeof e?.timestamp === "number",
  );
}

// VoiceBar's NSLog prefix: local wall-clock "YYYY-MM-DD HH:MM:SS.mmm".
function parseNSLogTime(line: string): number {
  const m = line.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})/);
  if (!m) return NaN;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number);
  return new Date(y, mo - 1, d, h, mi, s, ms).getTime();
}

function expectedTextOf(path: string): string {
  if (!existsSync(path)) fail(`expected text file not found: ${path}`);
  // Editors add one final newline; the selection never carries it.
  const text = readFileSync(path, "utf8").replace(/\r?\n$/, "");
  if (text.trim() === "") fail("expected text is empty");
  return text;
}

// ---- start / finish --------------------------------------------------------------------

interface ProofState {
  schema: string;
  receipt: "release" | "test";
  bundleSha256: string;
  startedAt: number;
  app: string;
  gitCommit: string;
  buildTimeUTC: string;
  voiceBarPid: number;
  t3App: string;
  t3Runtime: T3Runtime;
  voicebarLog: string;
  logOffset: number;
  historyFile: string;
  expectedTextSha256: string;
  // A count, not text: VoiceBar's selection_capture line logs the selection's UTF-16 length.
  expectedUtf16Count: number;
  machine: ProofHost;
}

const RESIDENT_APP = "/Applications/VoiceBar.app";
const RESIDENT_LOG = `${homedir()}/Library/Logs/voicelayer/voicebar-err.log`;
const PATH_OVERRIDES = ["--app", "--voicebar-log", "--history-file"];
const HOST_OVERRIDES = ["--host-model", "--host-chip"];

// The bun test preload sets VOICELAYER_TEST_RUN_ROOT. Only there may the resident paths be
// replaced by fixtures, and anything collected there is a "test" receipt the gate rejects.
function underTestPreload(): boolean {
  return Boolean(process.env.VOICELAYER_TEST_RUN_ROOT);
}

// `record` marks a record whose host came from the test-only --host-model/--host-chip seam. Outside the
// test preload (the hosted publish gate, promotion) such a record is refused, so setting the preload's
// environment variable by hand on the wrong Mac cannot produce a record a release accepts.
function refuseHostOverrideRecord(release: Record<string, unknown>, path: string, testMode: boolean): void {
  if (release.hostOverride !== undefined && !testMode) {
    fail(`${path} was recorded with a test-only host override; record it on an accepted proof host without --host-model/--host-chip`);
  }
}

// This Mac's identity from sysctl. Only under the test preload may a test pass an explicit one;
// there is no default identity. `run` (through start) and `record` refuse a Mac not in the list.
function thisProofHost(args: Map<string, string>): ProofHost {
  const given = HOST_OVERRIDES.filter((flag) => args.has(flag));
  if (given.length > 0 && !underTestPreload()) fail(`${given.join(", ")} is test-only; the proof host is read from sysctl`);
  const sysctl = (key: string) => {
    const r = Bun.spawnSync(["sysctl", "-n", key], { stdout: "pipe", stderr: "pipe", env: process.env });
    return r.exitCode === 0 ? r.stdout.toString().trim() : "";
  };
  const host = given.length > 0
    ? { model: args.get("--host-model") ?? "", chip: args.get("--host-chip") ?? "" }
    : { model: sysctl("hw.model"), chip: sysctl("machdep.cpu.brand_string") };
  if (!isProofHost(host)) {
    fail(`this Mac (${host.model || "unknown model"}, ${host.chip || "unknown chip"}) is not an accepted proof host in release-proofs/proof-hosts.json: run the proof on the M1`);
  }
  return host;
}

function start(args: Map<string, string>): ProofState {
  const overrides = PATH_OVERRIDES.filter((flag) => args.has(flag));
  const testMode = underTestPreload();
  if (overrides.length > 0 && !testMode) {
    fail(`path override ${overrides.join(", ")} is test-only; a release proof reads only the resident's own app, log and history`);
  }
  const machine = thisProofHost(args);
  const app = args.get("--app") ?? RESIDENT_APP;
  const t3App = need(args, "--t3-app");
  const voicebarLog = args.get("--voicebar-log") ?? RESIDENT_LOG;
  const historyFile = args.get("--history-file") ?? require("../src/paths").TTS_HISTORY_FILE;
  const statePath = need(args, "--state");
  const expected = expectedTextOf(need(args, "--expected-text-file"));
  if (!existsSync(voicebarLog)) fail(`VoiceBar log not found: ${voicebarLog}`);
  const identity = installedIdentity(app);
  const runtime = installedRuntime(app);
  const bundleSha256 = bundleDigest(app);
  const t3Runtime = t3RuntimeOf(t3App);
  const state: ProofState = {
    schema: STATE_SCHEMA,
    receipt: testMode ? "test" : "release",
    bundleSha256,
    startedAt: Date.now(),
    app,
    gitCommit: identity.gitCommit,
    buildTimeUTC: identity.buildTimeUTC,
    voiceBarPid: runtime.voiceBarPid,
    t3App: t3Runtime.bundlePath,
    t3Runtime,
    voicebarLog,
    logOffset: statSync(voicebarLog).size,
    historyFile,
    expectedTextSha256: sha256(expected),
    expectedUtf16Count: expected.length,
    machine,
  };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  console.log(`[t3-optf5-proof] armed: VoiceBar ${state.gitCommit}, ${state.t3Runtime.build}`);
  console.log("[t3-optf5-proof] now select the synthetic paragraph in a rendered T3 assistant message,");
  console.log("[t3-optf5-proof] press Option+F5 once (output muted), wait for it to finish, then run finish.");
  return state;
}

function finish(args: Map<string, string>) {
  const statePath = need(args, "--state");
  const out = need(args, "--out");
  const state = JSON.parse(readFileSync(statePath, "utf8")) as ProofState;
  if (state.schema !== STATE_SCHEMA) fail(`${statePath} is not a start state file`);
  const now = Date.now();
  if (now - state.startedAt > MAX_WINDOW_MS) fail("more than 10 minutes since start; rerun start and press again");
  const identity = installedIdentity(state.app);
  if (identity.gitCommit !== state.gitCommit || identity.buildTimeUTC !== state.buildTimeUTC) {
    fail(`installed VoiceBar changed since start (was ${state.gitCommit} built ${state.buildTimeUTC})`);
  }
  if (installedRuntime(state.app).voiceBarPid !== state.voiceBarPid) {
    fail(`the running VoiceBar changed since start (was process ${state.voiceBarPid})`);
  }

  const currentT3 = t3RuntimeOf(state.t3App);
  if (!sameT3(currentT3, state.t3Runtime)) {
    fail("T3 runtime changed since start; use one running T3 build through the press");
  }

  const lines = readFrom(state.voicebarLog, state.logOffset).split("\n");
  const captures = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.includes("[VoiceBar][diag] selection_capture "));
  if (captures.length === 0) throw new CaptureFailure("no selection_capture or speak_text since start: Option+F5 was not received");
  if (captures.length > 1) fail(`${captures.length} selection_capture events since start; one keypress per proof`);
  const capture = captures[0];
  const field = (name: string) => capture.line.match(new RegExp(`(?:^| )${name}=(\\S+)`))?.[1] ?? "";
  if (field("frontmostApp") !== T3_BUNDLE_ID) {
    fail("selection_capture did not come from T3 Code");
  }
  const capturePid = Number(capture.line.match(/ VoiceBar\[(\d+):/)?.[1]);
  if (capturePid !== state.voiceBarPid) {
    fail(`selection_capture was logged by VoiceBar process ${capturePid}, not the installed candidate's ${state.voiceBarPid}`);
  }
  const captureMs = parseNSLogTime(capture.line);
  if (!Number.isFinite(captureMs) || captureMs < state.startedAt - 1000) {
    fail("selection_capture time is missing or before start");
  }
  const readError = field("outcome") !== "completed";
  if (readError) throw new CaptureFailure(`read error: selection_capture outcome=${field("outcome")} ax_read=${field("ax_read")}`);
  // Ties this capture to the synthetic paragraph without logging text. One trailing newline
  // (a triple-click selection) is tolerated; anything else is a different selection.
  const utf16 = Number(field("utf16_count"));
  if (utf16 !== state.expectedUtf16Count && utf16 !== state.expectedUtf16Count + 1) {
    fail(`selection_capture utf16_count=${field("utf16_count")} is not the expected paragraph's ${state.expectedUtf16Count}`);
  }

  // Every speak_text since start counts, so another speech in the window is ambiguous rather
  // than silently ignored; the one command must follow the capture.
  const speaks = lines
    .map((line, index) => ({
      index,
      id: line.match(/\[socket-client\] Command from VoiceBar: \{"cmd":"speak_text","id":"([^"]+)"\}/)?.[1],
    }))
    .filter((s): s is { index: number; id: string } => s.id !== undefined);
  if (speaks.length !== 1 || speaks[0].index < capture.index) {
    fail(`expected exactly one speak_text command since start, after the capture; found ${speaks.length}`);
  }
  const speakId = speaks[0].id;

  const entries = loadHistory(state.historyFile).filter((e) => e.timestamp >= state.startedAt);
  if (entries.length === 0) throw new CaptureFailure("no new TTS history entry since start");
  if (entries.length !== 1) fail(`expected exactly one new TTS history entry since start, found ${entries.length}`);
  const entry = entries[0];
  if (entry.timestamp < captureMs || entry.timestamp - captureMs > MAX_CAPTURE_TO_HISTORY_MS) {
    fail("the TTS history entry is not within 30 s after the capture");
  }

  // The bundle must not change between start and finish.
  const bundleNow = bundleDigest(state.app);
  if (bundleNow !== state.bundleSha256) fail("the installed bundle's contents changed since start");
  const proof: T3OptF5Proof = {
    schema: PROOF_SCHEMA,
    receipt: state.receipt === "release" && !underTestPreload() ? "release" : "test",
    bundleSha256: state.bundleSha256,
    evidence: {
      captureLineSha256: sha256(capture.line),
      speakLineSha256: sha256(lines[speaks[0].index]),
      historyEntrySha256: sha256(JSON.stringify(entry)),
    },
    gitCommit: state.gitCommit,
    buildTimeUTC: state.buildTimeUTC,
    t3Build: currentT3.build,
    timestamp: new Date(entry.timestamp).toISOString(),
    expectedTextSha256: state.expectedTextSha256,
    historyTextSha256: sha256(entry.text),
    speakTextCommandId: speakId,
    readError,
    machine: state.machine,
  };
  writeFileSync(out, `${JSON.stringify(proof, null, 2)}\n`);
  if (proof.expectedTextSha256 !== proof.historyTextSha256) {
    fail(`expected-text sha256 does not equal TTS-history text sha256; FAIL proof recorded at ${out}`);
  }
  console.log(`[t3-optf5-proof] PASS: ${out} (speak_text ${proof.speakTextCommandId}, VoiceBar ${proof.gitCommit})`);
}

// ---- distributable binding -------------------------------------------------------------

type TreeEntry = { kind: "dir" } | { kind: "symlink"; target: string } | { kind: "file"; sha: string; exec: boolean };

function treeManifest(root: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(root, path));
      if (st.isSymbolicLink()) entries.set(path, { kind: "symlink", target: readlinkSync(join(root, path)) });
      else if (st.isDirectory()) {
        entries.set(path, { kind: "dir" });
        walk(path);
      } else {
        const sha = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
        entries.set(path, { kind: "file", sha, exec: (st.mode & 0o111) !== 0 });
      }
    }
  };
  walk("");
  return entries;
}

// One sha256 over a bundle's complete contents: every path with its kind, file sha256 and exec
// bit, or symlink target. Two bundles with equal digests are the same build byte for byte.
export function bundleDigest(app: string): string {
  if (!existsSync(app)) fail(`bundle not found: ${app}`);
  const lines = [...treeManifest(app)].map(([path, entry]) => `${path}\t${JSON.stringify(entry)}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// The proof is about the app that ran; users receive the ZIP. Every entry of the extracted
// VoiceBar.app (Swift binary, bundled daemon sources, resources, signature) must equal the
// verified app's, and neither side may have an entry the other lacks.
export function zipMatchesApp(app: string, zip: string): void {
  if (!existsSync(zip)) fail(`VoiceBar.zip not found: ${zip}`);
  const buildRoot = resolve(import.meta.dir, "../.build.noindex");
  mkdirSync(buildRoot, { recursive: true });
  const root = mkdtempSync(join(buildRoot, "t3gate-zip-"));
  const scratch = join(root, "extract");
  try {
    mkdirSync(scratch);
    const extract =
      process.platform === "darwin"
        ? Bun.spawnSync(["ditto", "-x", "-k", zip, scratch], { stdout: "pipe", stderr: "pipe" })
        : Bun.spawnSync(["unzip", "-q", zip, "-d", scratch], { stdout: "pipe", stderr: "pipe" });
    if (extract.exitCode !== 0) fail(`cannot extract VoiceBar.zip: ${extract.stderr.toString().trim()}`);
    const extracted = join(scratch, "VoiceBar.app");
    if (!existsSync(extracted)) fail("VoiceBar.zip does not contain VoiceBar.app at its root");
    const want = treeManifest(app);
    const got = treeManifest(extracted);
    for (const [path, entry] of want) {
      const other = got.get(path);
      if (!other) fail(`VoiceBar.zip is missing VoiceBar.app/${path}: the ZIP is not the proven build`);
      if (JSON.stringify(other) !== JSON.stringify(entry)) {
        fail(`VoiceBar.zip VoiceBar.app/${path} differs from the verified app: the ZIP is not the proven build`);
      }
    }
    for (const path of got.keys()) {
      if (!want.has(path)) fail(`VoiceBar.zip has VoiceBar.app/${path}, which the verified app lacks: the ZIP is not the proven build`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function zipCommand(args: Map<string, string>) {
  zipMatchesApp(need(args, "--app"), need(args, "--zip"));
  console.log("[t3-optf5-proof] PASS: VoiceBar.zip is byte-identical to the verified VoiceBar.app");
}

function check(args: Map<string, string>) {
  const path = need(args, "--proof");
  if (!existsSync(path)) fail(`proof file not found: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`proof file is not valid JSON: ${path}`);
  }
  const recorded = (raw as { release?: unknown } | null)?.release;
  if (typeof recorded === "object" && recorded !== null) {
    refuseHostOverrideRecord(recorded as Record<string, unknown>, path, underTestPreload());
  }
  // The candidate's identity comes from the app being delivered, never from arguments.
  const app = need(args, "--app");
  const plist = `${app}/Contents/Info.plist`;
  const p = checkProof(raw, {
    gitCommit: existsSync(plist) ? readPlistString(plist, "GitCommit") : "",
    buildTimeUTC: existsSync(plist) ? readPlistString(plist, "BuildTimeUTC") : "",
    bundleSha256: bundleDigest(app),
  });
  console.log(
    `[t3-optf5-proof] PASS: T3 Option+F5 proof matches candidate ${p.gitCommit} (${p.t3Build}, speak_text ${p.speakTextCommandId}, ${p.timestamp})`,
  );
}

// The committed release proof: `check` against the proven app, plus the identity it read from
// that app, so a hosted runner without the app can re-run checkProof (publish.yml, R2).
function record(args: Map<string, string>) {
  thisProofHost(args);
  const app = need(args, "--app");
  const out = need(args, "--out");
  check(args);
  const plist = `${app}/Contents/Info.plist`;
  const version = readPlistString(plist, "CFBundleShortVersionString");
  const bundled = String(JSON.parse(readFileSync(`${app}/Contents/Resources/package.json`, "utf8")).version);
  if (!version || version !== bundled) fail(`app version '${version}' does not equal its bundled package.json version '${bundled}'`);
  if (resolve(out) !== resolve(RELEASE_PROOF_DIR, `v${version}.json`)) fail(`--out must be ${RELEASE_PROOF_DIR}/v${version}.json in the release checkout`);
  const proof = JSON.parse(readFileSync(need(args, "--proof"), "utf8"));
  const release = {
    version,
    gitCommit: readPlistString(plist, "GitCommit"),
    buildTimeUTC: readPlistString(plist, "BuildTimeUTC"),
    bundleSha256: bundleDigest(app),
    // Present only when the host came from the test-only seam; a release never accepts it.
    ...(HOST_OVERRIDES.some((flag) => args.has(flag)) ? { hostOverride: true } : {}),
  };
  mkdirSync(dirname(resolve(out)), { recursive: true }); // first record on a clean checkout
  writeFileSync(out, `${JSON.stringify({ ...proof, release }, null, 2)}\n`);
  console.log(`[t3-optf5-proof] recorded ${out}: commit only this file, then tag v${version} on that commit`);
}

// start, then wait (no keys sent) for one Option+F5 from a person or the HID driver, then finish.
// One background command for the lead; a person or the HID driver selects and presses once.
function publishDriverAdmission(path: string, state: ProofState) {
  const pending = `${path}.pending`;
  writeFileSync(pending, JSON.stringify({
    collectorPid: process.pid,
    issuedAt: Date.now(),
    receipt: state.receipt,
    expectedTextSha256: state.expectedTextSha256,
    runtime: state.t3Runtime,
  }), { flag: "wx", mode: 0o600 });
  try {
    // Publish a complete file and refuse to replace any other attempt's signal.
    linkSync(pending, path);
  } finally {
    unlinkSync(pending);
  }
}

function run(args: Map<string, string>) {
  const state = start(args);
  const admissionPath = args.get("--driver-ready");
  if (admissionPath) publishDriverAdmission(admissionPath, state);
  const deadline = state.startedAt + MAX_WINDOW_MS - 30_000;
  while (Date.now() < deadline) {
    Bun.sleepSync(1000);
    let seen = false;
    try {
      const capture = readFrom(state.voicebarLog, state.logOffset)
        .split("\n").find((line) => line.includes("[VoiceBar][diag] selection_capture "));
      // Refused captures can have no history entry. Send them straight through
      // finish's attribution checks instead of waiting out the capture window.
      seen = Boolean(capture && (
        / outcome=(?!completed(?: |$))\S+/.test(capture)
        || loadHistory(state.historyFile).some((e) => e.timestamp >= state.startedAt)
      ));
    } catch {
      // History is rewritten in place; a half-written file is read again next second.
    }
    if (seen) {
      Bun.sleepSync(3000); // let a second, ambiguous press show up before finish judges the window
      finish(args);
      return;
    }
  }
  // Recheck attribution even when the window expires. A wrong or ambiguous
  // capture is an integrity refusal, including when it never wrote history.
  finish(args);
}

function need(args: Map<string, string>, flag: string): string {
  const value = args.get(flag);
  if (!value) fail(`${flag} is required`);
  return value;
}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) fail(`bad argument: ${argv[i]}`);
    args.set(argv[i], argv[i + 1]);
  }
  return args;
}

const USAGE = `Usage:
  bun scripts/t3-optf5-proof.ts start  --state FILE --t3-app "/Applications/T3 Code (Alpha).app" --expected-text-file FILE
                                       (--app/--voicebar-log/--history-file/--host-model/--host-chip: test preload only)
  bun scripts/t3-optf5-proof.ts finish --state FILE --out PROOF.json
  bun scripts/t3-optf5-proof.ts run    (start's arguments) --out PROOF.json   start, wait for the press, finish
                                       (--driver-ready FILE: readiness signal for run-try.sh)
  bun scripts/t3-optf5-proof.ts check  --proof PROOF.json --app VoiceBar.app
  bun scripts/t3-optf5-proof.ts record --proof PROOF.json --app VoiceBar.app --out release-proofs/vX.Y.Z.json
  bun scripts/t3-optf5-proof.ts release-gate --tag vX.Y.Z [--repo DIR] [--before-tag HEAD]   (publish.yml; --before-tag: tag-voicebar-release.sh)
  bun scripts/t3-optf5-proof.ts zip-matches-app --app VoiceBar.app --zip VoiceBar.zip
  bun scripts/t3-optf5-proof.ts bundle-digest --app VoiceBar.app`;

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    const args = parseArgs(rest);
    if (command === "start") start(args);
    else if (command === "finish") finish(args);
    else if (command === "run") run(args);
    else if (command === "check") check(args);
    else if (command === "record") record(args);
    else if (command === "release-gate") releaseGate(args);
    else if (command === "zip-matches-app") zipCommand(args);
    else if (command === "bundle-digest") console.log(bundleDigest(need(args, "--app")));
    else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (error) {
    if (!(error instanceof GateError)) throw error;
    const prefix =
      command === "release-gate" ? "REFUSED: npm publish release gate"
        : command === "check" || command === "record" || command === "zip-matches-app" ? "REFUSED: T3 Option+F5 proof"
          : "FAIL";
    console.error(`[t3-optf5-proof] ${prefix}: ${error.message}`);
    process.exit(command === "run" && rest.includes("--driver-ready") && error instanceof CaptureFailure ? 3 : 1);
  }
}
