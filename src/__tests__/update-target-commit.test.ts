// w51: a plain `voicelayer update` must hand the gate the commit it is about to
// install, read from the cask zip brew fetched (M4, 2026-12-23: REFUSED UNKNOWN:
// verified target SHA required). Fake brew, synthetic zip, no real brew or app.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bundleFixtureRoot } from "./setup/bundle-fixtures";

const script = join(import.meta.dir, "../../scripts/voicelayer-update.sh");
const TARGET = "1d74e66e8" + "c".repeat(31);
const OTHER = "b".repeat(40);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Options = {
  commit?: string | null; // GitCommit in the zip; null = key absent
  zip?: "ok" | "missing" | "tampered" | "no-plist";
  explicit?: string;
  installed?: { version: string; registered: string; commit: string };
  installType?: string;
  firstInstall?: boolean;
  bootstrap?: boolean; // real mode selection under --supervised-bootstrap
  dry?: boolean;
};

function fixture(o: Options = {}) {
  const root = mkdtempSync(join(bundleFixtureRoot(), "update-target-"));
  roots.push(root);
  const tap = join(root, "brew/Library/Taps/etanhey/homebrew-layers");
  mkdirSync(join(tap, "Casks"), { recursive: true });
  mkdirSync(join(tap, "Formula"), { recursive: true });
  const zip = join(root, "cache/VoiceBar-2.4.21.zip");
  mkdirSync(join(root, "cache"));
  const plist = o.commit === null ? {} : { GitCommit: o.commit ?? TARGET };
  const make = Bun.spawnSync(["python3", "-I", "-c", `
import plistlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    if sys.argv[3] != "no-plist":
        z.writestr("VoiceBar.app/Contents/Info.plist", plistlib.dumps(${JSON.stringify(plist)}))
    z.writestr("VoiceBar.app/Contents/MacOS/VoiceBar", b"binary")
`, zip, "", o.zip ?? "ok"], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(make.exitCode).toBe(0);
  const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
  writeFileSync(join(tap, "Casks/voicebar.rb"), `cask "voicebar" do\n  version "2.4.21"\n  sha256 "${sha}"\n  app "VoiceBar.app"\nend\n`);
  writeFileSync(join(tap, "Formula/voicelayer.rb"), `url "https://example.invalid/v.tgz"\nsha256 "${"d".repeat(64)}"\n`);
  if (o.zip === "tampered") writeFileSync(zip, Buffer.concat([readFileSync(zip), Buffer.from("x")]));
  if (o.zip === "missing") rmSync(zip);
  const app = join(root, "Applications/VoiceBar.app");
  if (o.installed) {
    mkdirSync(join(app, "Contents"), { recursive: true });
    writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>GitCommit</key><string>${o.installed.commit}</string></dict></plist>\n`);
  }
  const calls = join(root, "calls");
  writeFileSync(calls, "");
  const brew = join(root, "brew-bin");
  writeFileSync(brew, `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  --repository) echo "$BREW_ROOT" ;;
  "--cache --cask "*) echo "$ZIP" ;;
esac
exit 0
`);
  chmodSync(brew, 0o755);
  const body = `source "$1"
VOICEBAR_CANONICAL_APP="$APP"
updater_validate_offer_freshness() { :; }; bcs_preflight_tap_refresh() { :; }; validate_args() { :; }; ensure_command() { :; }
detect_install_type() { echo "$INSTALL_TYPE"; }; ${o.bootstrap ? "" : "voicebar_app_update_mode() { echo cask-sync; }"}
vl_update_gate() { echo "gate target=\${VOICELAYER_UPDATE_TARGET_SHA:-unset}" >> "$CALLS"; exit 0; }
main ${o.dry ? "--dry-run" : ""}`;
  const result = Bun.spawnSync(["bash", "-c", body, "_", script], {
    env: {
      ...process.env,
      BREW_CASK_SYNC_BREW_BIN: brew, BREW_ROOT: join(root, "brew"), ZIP: zip, CALLS: calls, APP: app,
      INSTALL_TYPE: o.installType ?? "brew-formula",
      BREW_CASK_SYNC_TEST_APP_VERSION: o.firstInstall ? "" : o.installed?.version ?? "2.4.20",
      BREW_CASK_SYNC_TEST_CASK_VERSION: o.firstInstall ? "" : o.installed?.registered ?? "2.4.20",
      BREW_CASK_SYNC_TEST_FORMULA_VERSION: "",
      VOICELAYER_UPDATE_TARGET_SHA: o.explicit ?? "",
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0",
      VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_UPDATE_PINNED_OFFER: "", VOICELAYER_SUPERVISED_BOOTSTRAP: o.bootstrap ? "1" : "",
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const lines = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  return { result, lines, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("plain brew update hands the gate the commit from the fetched cask zip", () => {
  const { result, lines, stdout } = fixture();
  expect(result.exitCode).toBe(0);
  const fetch = lines.findIndex(l => l.startsWith("fetch --cask"));
  expect(fetch).toBeGreaterThanOrEqual(0);
  const gate = lines.findIndex(l => l.startsWith("gate"));
  expect(gate).toBeGreaterThan(fetch);
  expect(lines[gate]).toBe(`gate target=${TARGET}`);
  expect(stdout).toContain(`commit ${TARGET}`);
});

for (const [name, opts, reason] of [
  ["missing zip", { zip: "missing" }, "fetched cask zip missing"],
  ["checksum mismatch", { zip: "tampered" }, "checksum differs from the tap cask"],
  ["no Info.plist in the zip", { zip: "no-plist" }, "does not hold exactly one VoiceBar.app/Contents/Info.plist"],
  ["GitCommit absent", { commit: null }, "has no GitCommit"],
  ["GitCommit malformed", { commit: "v2.4.21" }, "malformed GitCommit"],
  ["short GitCommit", { commit: "1d74e66e8" }, "malformed GitCommit"],
  ["explicit target differs", { explicit: OTHER }, "is not the commit in the fetched VoiceBar 2.4.21 zip"],
  ["same version installed from another commit", { installed: { version: "2.4.21", registered: "2.4.21", commit: OTHER } },
    "brew does not replace an app at the same version"],
] as const) {
  test(`refuses before the gate: ${name}`, () => {
    const { result, lines, stderr } = fixture(opts as Options);
    expect(result.exitCode).not.toBe(0);
    expect(stderr).toContain(reason);
    expect(stderr).toContain("refusing update before stopping VoiceBar");
    expect(lines.some(l => l.startsWith("gate"))).toBe(false);
  });
}

test("explicit target equal to the fetched app is accepted", () => {
  const { result, lines } = fixture({ explicit: TARGET });
  expect(result.exitCode).toBe(0);
  expect(lines).toContain(`gate target=${TARGET}`);
});

test("app already current, only the formula behind: target is the installed commit", () => {
  const { result, lines } = fixture({ installed: { version: "2.4.21", registered: "2.4.21", commit: TARGET } });
  expect(result.exitCode).toBe(0);
  expect(lines).toContain(`gate target=${TARGET}`);
});

test("dry run names the commit it would install and fetches nothing", () => {
  const { result, lines, stdout } = fixture({ dry: true });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain(`TARGET COMMIT: VoiceBar 2.4.21, commit ${TARGET}`);
  expect(lines.some(l => l.startsWith("fetch"))).toBe(false);
  expect(lines.some(l => l.startsWith("gate"))).toBe(false);
});

test("dry run without a cached zip says the commit is not known yet", () => {
  const { result, stdout } = fixture({ dry: true, zip: "missing" });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain("TARGET COMMIT: not known yet");
});

test("dry run warns that a different explicit target would be refused", () => {
  const { stdout } = fixture({ dry: true, explicit: OTHER });
  expect(stdout).toContain("a real run would refuse");
});

test("checkout build without a target refuses with the exact next step, before the gate", () => {
  const root = mkdtempSync(join(bundleFixtureRoot(), "update-target-checkout-"));
  roots.push(root);
  const calls = join(root, "calls");
  writeFileSync(calls, "");
  const body = `source "$1"
print_plan() { :; }; validate_args() { :; }; ensure_command() { :; }
detect_install_type() { echo git-checkout; }; voicebar_app_update_mode() { echo local-build; }
vl_update_gate() { echo gate >> "$CALLS"; exit 0; }
main`;
  const r = Bun.spawnSync(["bash", "-c", body, "_", script], {
    env: { ...process.env, CALLS: calls, VOICELAYER_UPDATE_TARGET_SHA: "", VOICELAYER_INSTALL_OPERATION: "",
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0" }, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain("rev-parse @{u}");
  expect(readFileSync(calls, "utf8")).toBe("");
});

test("premise: the real gate refuses a lease with no target, before REQUEST and before the install runs", () => {
  const root = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "installer-target-"));
  roots.push(root);
  const gate = join(root, "gate"), proof = join(root, "proof"), ran = join(root, "ran");
  mkdirSync(gate + ".admissions");
  const open = JSON.stringify({ version: 1, kind: "OPEN", generation: 0, released: null });
  writeFileSync(gate, open);
  writeFileSync(proof, JSON.stringify({ phase: "idle", ready: true }));
  // The preload's isolation keys win over a child env; set them on process.env as the gate suites do.
  const saved = { gate: process.env.VOICELAYER_UPDATE_GATE_PATH, proof: process.env.VOICELAYER_TEST_INSTALL_PROOF };
  Object.assign(process.env, { VOICELAYER_UPDATE_GATE_PATH: gate, VOICELAYER_TEST_INSTALL_PROOF: proof });
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync(["/opt/homebrew/bin/bun", join(import.meta.dir, "../update-gate-installer.ts"), "/usr/bin/touch", ran], {
      env: { ...process.env, VOICELAYER_UPDATE_TARGET_SHA: "", VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_SUPERVISED_BOOTSTRAP: "" },
      stdout: "pipe", stderr: "pipe", timeout: 15000 });
  } finally {
    process.env.VOICELAYER_UPDATE_GATE_PATH = saved.gate; process.env.VOICELAYER_TEST_INSTALL_PROOF = saved.proof;
  }
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("[update-gate] REFUSED UNKNOWN: verified target SHA required");
  expect(readFileSync(gate, "utf8")).toBe(open);
  expect(() => readFileSync(ran)).toThrow();
});

for (const [name, opts] of [
  ["global package install", { installType: "global-package" }],
  ["git checkout with the cask installed", { installType: "git-checkout" }],
  ["first install (no app, no cask registration)", { firstInstall: true }],
  ["supervised bootstrap, checkout without a cask (real mode selection)", { bootstrap: true, installType: "git-checkout", firstInstall: true }],
] as const) {
  test(`same derivation for ${name}`, () => {
    const { result, lines } = fixture(opts as Options);
    expect(result.exitCode).toBe(0);
    expect(lines.filter(l => l.startsWith("gate"))).toEqual([`gate target=${TARGET}`]);
  });
}
