// w51: a plain `voicelayer update` must hand the gate the commit it is about to
// install, read from the cask zip brew fetched (M4, 2026-12-23: REFUSED UNKNOWN:
// verified target SHA required). Fake brew, synthetic zip, no real brew or app.
// Safety: every spawn gets a strict fake `brew`, both first on PATH and as
// BREW_CASK_SYNC_BREW_BIN; any verb not allowed below is logged and fails.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { fixtureGitEnv } from "./setup/git-env";

const script = join(import.meta.dir, "../../scripts/voicelayer-update.sh");
const TARGET = "1d74e66e8" + "c".repeat(31);
const OTHER = "b".repeat(40);
const REAL_PYTHON = Bun.which("python3") ?? "/usr/bin/python3";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Strict fake brew: only read-only queries and fetches are answered. */
function strictBrew(root: string) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const brew = join(bin, "brew");
  writeFileSync(brew, `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  --repository) echo "$BREW_ROOT" ;;
  "--cache --cask etanhey/layers/voicebar") echo "$ZIP" ;;
  "fetch --cask etanhey/layers/voicebar")
    # Stands in for a tap moving between the pin and the pre-gate offer check.
    [[ "\${SWAP_ON_FETCH:-0}" != 1 ]] || printf 'cask "voicebar" do\\n  version "2.4.21"\\n  sha256 "%s"\\nend\\n' ${"e".repeat(64)} > "$CASK" ;;
  "fetch --formula --deps etanhey/layers/voicelayer") ;;
  *) printf 'UNEXPECTED brew %s\\n' "$*" >> "$CALLS"; exit 97 ;;
esac
`);
  chmodSync(brew, 0o755);
  return { bin, brew };
}

type Options = {
  commit?: string | null; // GitCommit in the zip; null = key absent
  zip?: "ok" | "missing" | "tampered" | "no-plist";
  explicit?: string;
  installed?: { version: string; registered: string; commit: string | null };
  repair?: boolean | string; // voicebar_cask_repair_needed answers in call order, e.g. "1,0"; the last repeats
  reinstallCommit?: string | null; // what the fake reinstall installs (default TARGET; null = no GitCommit)
  registeredQueryFailsOnce?: boolean;
  swapOnFetch?: boolean;
  formulaBehind?: boolean;
  installType?: string;
  firstInstall?: boolean;
  bootstrap?: boolean; // real mode selection under --supervised-bootstrap
  dry?: boolean;
  python?: "warn" | "stdout-junk";
  pastGate?: "none" | "proceed" | "real-sync" | "swap-during-package" | "swap-during-sync";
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
  const make = Bun.spawnSync([REAL_PYTHON, "-I", "-c", `
import plistlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    if sys.argv[3] != "no-plist":
        z.writestr("VoiceBar.app/Contents/Info.plist", plistlib.dumps(${JSON.stringify(plist)}))
    z.writestr("VoiceBar.app/Contents/MacOS/VoiceBar", b"binary")
`, zip, "", o.zip ?? "ok"], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(make.exitCode).toBe(0);
  const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
  const cask = join(tap, "Casks/voicebar.rb");
  writeFileSync(cask, `cask "voicebar" do\n  version "2.4.21"\n  sha256 "${sha}"\n  app "VoiceBar.app"\nend\n`);
  writeFileSync(join(tap, "Formula/voicelayer.rb"), `url "https://example.invalid/v.tgz"\nsha256 "${"d".repeat(64)}"\n`);
  if (o.zip === "tampered") writeFileSync(zip, Buffer.concat([readFileSync(zip), Buffer.from("x")]));
  if (o.zip === "missing") rmSync(zip);
  const app = join(root, "Applications/VoiceBar.app");
  if (o.installed) {
    mkdirSync(join(app, "Contents"), { recursive: true });
    const key = o.installed.commit === null ? "" : `<key>GitCommit</key><string>${o.installed.commit}</string>`;
    writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>${key}</dict></plist>\n`);
  }
  const calls = join(root, "calls");
  writeFileSync(calls, "");
  const { bin, brew } = strictBrew(root);
  if (o.python) {
    const shim = o.python === "warn"
      ? `echo "fixture: DeprecationWarning from python" >&2\nexec "${REAL_PYTHON}" "$@"`
      : `echo junk\n"${REAL_PYTHON}" "$@"`;
    writeFileSync(join(bin, "python3"), `#!/bin/bash\n${shim}\n`);
    chmodSync(join(bin, "python3"), 0o755);
  }
  // Past the gate, every mutation is a logged stub; the swap stands in for a
  // same-version tap replacement landing while the updater works.
  const swap = `printf 'cask "voicebar" do\\n  version "2.4.21"\\n  sha256 "%s"\\nend\\n' ${"e".repeat(64)} > "$CASK"`;
  const pastGate = o.pastGate ?? "none";
  const gateStub = pastGate === "none"
    ? `vl_update_gate() { echo "gate target=\${VOICELAYER_UPDATE_TARGET_SHA:-unset}" >> "$CALLS"; exit 0; }`
    : `vl_update_gate() { echo "gate target=\${VOICELAYER_UPDATE_TARGET_SHA:-unset}" >> "$CALLS"; export VOICELAYER_INSTALL_OPERATION=stub; }
update_package() { echo PACKAGE >> "$CALLS"; ${pastGate === "swap-during-package" ? swap : ":"}; }
${pastGate === "real-sync" ? "bcs_update_gate() { :; } # the real sync runs; only its gate helper is stubbed"
    : `bcs_sync_cask() { echo SYNC >> "$CALLS"; ${pastGate === "swap-during-sync" ? swap : ":"}; }`}
bcs_brew_run() {
  echo "MUTATE $*" >> "$CALLS"
  if [[ "$1" == reinstall ]]; then
    mkdir -p "$APP/Contents"
    if [[ -n "$REINSTALL_COMMIT" ]]; then key="<key>GitCommit</key><string>$REINSTALL_COMMIT</string>"; else key=""; fi
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>%s</dict></plist>\n' "$key" > "$APP/Contents/Info.plist"
  fi
}
update_formula() { :; }; run_qwen3_model_step() { :; }; sync_personal_data() { :; }
repair_and_verify_voicebar_hotkey_path() { :; }; verify_voicebar_stack() { :; }`;
  const body = `source "$1"
VOICEBAR_CANONICAL_APP="$APP"
updater_validate_offer_freshness() { :; }; bcs_preflight_tap_refresh() { :; }; validate_args() { :; }; ensure_command() { :; }
detect_install_type() { echo "$INSTALL_TYPE"; }; ${o.bootstrap ? "" : "voicebar_app_update_mode() { echo cask-sync; }"}
${gateStub}
voicebar_cask_repair_needed() {
  local n; n=$(( $(cat "$REPAIR_N" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$REPAIR_N"
  local -a seq; IFS=, read -ra seq <<< "$REPAIR_SEQ"
  local answer="\${seq[n-1]:-\${seq[\${#seq[@]}-1]}}"
  [[ "$answer" == 1 ]]
}
${o.registeredQueryFailsOnce ? `bcs_cask_registered_version() {
  # Fails on every call before the gate (no operation yet), answers after it.
  [[ -n "$VOICELAYER_INSTALL_OPERATION" ]] || return 1
  printf '%s\n' "$BREW_CASK_SYNC_TEST_CASK_VERSION"
}` : ""}
main ${o.dry ? "--dry-run" : ""}`;
  const result = Bun.spawnSync(["bash", "-c", body, "_", script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      BREW_CASK_SYNC_BREW_BIN: brew, BREW_ROOT: join(root, "brew"), ZIP: zip, CALLS: calls, APP: app, CASK: cask,
      INSTALL_TYPE: o.installType ?? "brew-formula",
      BREW_CASK_SYNC_TEST_APP_VERSION: o.firstInstall ? "" : o.installed?.version ?? "2.4.20",
      BREW_CASK_SYNC_TEST_CASK_VERSION: o.firstInstall ? "" : o.installed?.registered ?? "2.4.20",
      BREW_CASK_SYNC_TEST_FORMULA_VERSION: o.formulaBehind ? "2.4.20" : "",
      VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION: "2.4.21",
      REPAIR_SEQ: o.repair === true ? "1" : o.repair ? o.repair : "0", REPAIR_N: join(root, "repair-n"), REG_N: join(root, "reg-n"),
      REINSTALL_COMMIT: o.reinstallCommit === null ? "" : o.reinstallCommit ?? TARGET,
      SWAP_ON_FETCH: o.swapOnFetch ? "1" : "0",
      VOICELAYER_UPDATE_TARGET_SHA: o.explicit ?? "",
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0",
      VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_UPDATE_PINNED_OFFER: "", VOICELAYER_SUPERVISED_BOOTSTRAP: o.bootstrap ? "1" : "",
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const lines = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  expect(lines.filter(l => l.startsWith("UNEXPECTED"))).toEqual([]);
  return { result, lines, app, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
const gates = (lines: string[]) => lines.filter(l => l.startsWith("gate"));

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
  ["python prints extra stdout", { python: "stdout-junk" }, "the zip reader gave no usable answer"],
] as const) {
  test(`refuses before the gate: ${name}`, () => {
    const { result, lines, stderr } = fixture(opts as Options);
    expect(result.exitCode).not.toBe(0);
    expect(stderr).toContain(reason);
    expect(stderr).toContain("refusing update before stopping VoiceBar");
    expect(gates(lines)).toEqual([]);
  });
}

test("explicit target equal to the fetched app is accepted", () => {
  const { result, lines } = fixture({ explicit: TARGET });
  expect(result.exitCode).toBe(0);
  expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
});

test("a Python warning on stderr does not leak into the target", () => {
  for (const explicit of ["", TARGET]) {
    const { result, lines, stderr } = fixture({ python: "warn", explicit });
    expect(result.exitCode).toBe(0);
    expect(stderr).toContain("DeprecationWarning");
    expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
  }
});

test("app already current at the same commit: proceeds with that commit", () => {
  const { result, lines } = fixture({ installed: { version: "2.4.21", registered: "2.4.21", commit: TARGET } });
  expect(result.exitCode).toBe(0);
  expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
});

test("app already current, only the formula behind: formula is fetched and the target is the app's commit", () => {
  const { result, lines } = fixture({ installed: { version: "2.4.21", registered: "2.4.21", commit: TARGET }, formulaBehind: true });
  expect(result.exitCode).toBe(0);
  const formula = lines.indexOf("fetch --formula --deps etanhey/layers/voicelayer");
  expect(formula).toBeGreaterThanOrEqual(0);
  expect(lines.findIndex(l => l.startsWith("gate"))).toBeGreaterThan(formula);
  expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
});

// After COMMIT, nothing is predicted: the run looks at what the sync left and
// reinstalls once when the build is wrong, then requires the target.
const SAME = { version: "2.4.21", registered: "2.4.21" };
const reinstalls = (lines: string[]) => lines.filter(l => l.startsWith("MUTATE reinstall"));

test("gate takes the zip's commit even when a same-version app is another build (no pre-gate prediction)", () => {
  const { result, lines } = fixture({ installed: { ...SAME, commit: OTHER } });
  expect(result.exitCode).toBe(0);
  expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
});

for (const [name, opts] of [
  ["same version, another build: replaced through exactly one reinstall", { installed: { ...SAME, commit: OTHER } }],
  ["same version, GitCommit unreadable: one reinstall", { installed: { ...SAME, commit: null } }],
  ["signature answer changes between calls (due, then not)", { installed: { ...SAME, commit: OTHER }, repair: "1,0" }],
  ["signature answer changes between calls (not, then due)", { installed: { ...SAME, commit: OTHER }, repair: "0,1" }],
  ["the early registered-version query fails", { installed: { ...SAME, commit: OTHER }, registeredQueryFailsOnce: true }],
] as const) {
  test(`real cask sync then target check: ${name}`, () => {
    const { result, lines, stdout, stderr, app } = fixture({ ...(opts as Options), pastGate: "real-sync" });
    expect(stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
    expect(reinstalls(lines)).toEqual(["MUTATE reinstall --cask etanhey/layers/voicebar"]);
    expect(stdout).toContain("replacing it: reinstalling the cask (once)");
    if ((opts as Options).installed?.commit === OTHER && (opts as Options).repair !== "1,0")
      expect(stdout).toContain(`Installed VoiceBar is build ${OTHER}, not the target ${TARGET}`);
    expect(readFileSync(join(app, "Contents/Info.plist"), "utf8")).toContain(`<string>${TARGET}</string>`);
  });
}

test("real cask sync, app already current: no reinstall", () => {
  const { result, lines } = fixture({ installed: { ...SAME, commit: TARGET }, pastGate: "real-sync" });
  expect(result.exitCode).toBe(0);
  expect(reinstalls(lines)).toEqual([]);
});

for (const [name, reinstallCommit, says] of [
  ["leaves another build", OTHER, `after one reinstall, VoiceBar is build ${OTHER}, not the target ${TARGET}`],
  ["leaves no readable GitCommit", null, `after one reinstall, VoiceBar is without a readable GitCommit, not the target ${TARGET}`],
] as const) {
  test(`a reinstall that ${name} fails the update, never exit 0`, () => {
    const { result, lines, stderr } = fixture({ installed: { ...SAME, commit: OTHER }, pastGate: "real-sync", reinstallCommit });
    expect(result.exitCode).not.toBe(0);
    expect(reinstalls(lines)).toHaveLength(1);
    expect(stderr).toContain(says);
    expect(stderr).toContain("the update is not complete");
    expect(stderr).toContain(`Voice stays closed until VoiceBar commit ${TARGET} is installed and launched`);
  });
}

const afterCommitMessage = (stderr: string) => {
  expect(stderr).toContain("Tap offer moved during the update");
  expect(stderr).toContain("The new VoiceBar was not installed and the update is not complete.");
  expect(stderr).toContain(`Voice stays closed until VoiceBar commit ${TARGET} is installed and launched`);
  expect(stderr).toContain("Do not just rerun voicelayer update");
  expect(stderr).not.toContain("before COMMIT");
};

test("a same-version tap swap during the package step stops before the app is touched", () => {
  const { result, lines, stderr } = fixture({ pastGate: "swap-during-package" });
  expect(result.exitCode).not.toBe(0);
  afterCommitMessage(stderr);
  expect(lines).toContain("PACKAGE");
  expect(lines.filter(l => l === "SYNC" || l.startsWith("MUTATE"))).toEqual([]);
});

test("a tap swap before the signature repair reinstall stops before the reinstall", () => {
  const { result, lines, stderr } = fixture({ pastGate: "swap-during-sync", repair: true });
  expect(result.exitCode).not.toBe(0);
  afterCommitMessage(stderr);
  expect(lines).toContain("SYNC");
  expect(lines.filter(l => l.startsWith("MUTATE"))).toEqual([]);
});

test("a tap that moves before the gate is refused as before COMMIT", () => {
  const { result, lines, stderr } = fixture({ swapOnFetch: true });
  expect(result.exitCode).not.toBe(0);
  expect(stderr).toContain("Tap offer moved; refusing install before COMMIT.");
  expect(gates(lines)).toEqual([]);
});

test("control: an unchanged tap reaches the cask sync and the repair reinstall", () => {
  const { result, lines } = fixture({ pastGate: "proceed", repair: true });
  expect(result.exitCode).toBe(0);
  expect(lines.filter(l => ["PACKAGE", "SYNC"].includes(l) || l.startsWith("MUTATE")))
    .toEqual(["PACKAGE", "SYNC", "MUTATE reinstall --cask etanhey/layers/voicebar"]);
});

test("dry run names the commit it would install and runs no fetch, install, upgrade or reinstall", () => {
  const { result, lines, stdout } = fixture({ dry: true });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain(`TARGET COMMIT: VoiceBar 2.4.21, commit ${TARGET}`);
  expect(lines.filter(l => !["--repository", "--cache --cask etanhey/layers/voicebar"].includes(l))).toEqual([]);
});

test("dry run without a cached zip says the commit is not known yet", () => {
  const { result, stdout } = fixture({ dry: true, zip: "missing" });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain("TARGET COMMIT: not known yet (fetched cask zip missing");
});

test("dry run with a warning Python still prints a clean commit", () => {
  const { result, stdout } = fixture({ dry: true, python: "warn" });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain(`TARGET COMMIT: VoiceBar 2.4.21, commit ${TARGET} (cached`);
  expect(stdout).not.toContain("DeprecationWarning");
});

test("dry run warns that a different explicit target would be refused", () => {
  const { result, stdout } = fixture({ dry: true, explicit: OTHER });
  expect(result.exitCode).toBe(0);
  expect(stdout).toContain("a real run would refuse");
});

function checkout() {
  const root = mkdtempSync(join(bundleFixtureRoot(), "update-target-checkout-"));
  roots.push(root);
  const remote = join(root, "remote"), local = join(root, "checkout");
  const calls = join(root, "calls"), harness = join(root, "update.sh");
  writeFileSync(calls, "");
  const { bin, brew } = strictBrew(root);
  const isolated = fixtureGitEnv();
  const env = {
    ...isolated, HOME: root, PATH: `${bin}:${isolated.PATH}`, BREW_CASK_SYNC_BREW_BIN: brew,
    GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
    CALLS: calls, REMOTE: remote, CHECKOUT: local, UPDATER: script,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0", VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "",
    VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0",
    VOICELAYER_UPDATE_PINNED_OFFER: "", VOICELAYER_SUPERVISED_BOOTSTRAP: "", VOICELAYER_GATE_RESTORE_APP: "",
  };
  function git(dir: string, ...args: string[]) {
    // isolation-exempt: fixtureGitEnv preserves preload isolation and removes inherited Git repository selectors
    const r = Bun.spawnSync(["git", "-C", dir, ...args], { env, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  }
  const commit = (dir: string, message: string) => git(dir, "commit", "--allow-empty", "-qm", message);
  const head = (dir: string) => git(dir, "rev-parse", "HEAD");
  git(root, "init", "-q", "-b", "main", remote);
  writeFileSync(join(remote, "tracked.txt"), "initial");
  git(remote, "add", "tracked.txt");
  commit(remote, "initial");
  git(root, "clone", "-q", remote, local);
  // Re-enter in a fresh shell as the gate does. Only Git runs for real.
  writeFileSync(harness, `source "$UPDATER"
PACKAGE_ROOT="$CHECKOUT"
print_plan() { :; }; validate_args() { :; }; ensure_command() { :; }
vl_update_gate() {
  [[ -z "$VOICELAYER_INSTALL_OPERATION" ]] || return 0
  echo "gate $VOICELAYER_UPDATE_TARGET_SHA $(git -C "$CHECKOUT" rev-parse HEAD)" >> "$CALLS"
  if [[ "$MOVE" == 1 ]]; then git -C "$REMOTE" commit -q --allow-empty -m later; fi
  export VOICELAYER_INSTALL_OPERATION=stub
  exec bash "$0"
}
run_cmd() {
  case "$1" in
    git) "$@" ;;
    bun) echo dependencies >> "$CALLS" ;;
    env) echo "build $(git -C "$CHECKOUT" rev-parse HEAD)" >> "$CALLS" ;;
    *) exit 98 ;;
  esac
}
update_formula() { :; }; run_qwen3_model_step() { :; }; sync_personal_data() { :; }
repair_and_verify_voicebar_hotkey_path() { :; }; verify_voicebar_stack() { :; }
main "$@"`);
  function run(target = "", move = false, dry = false) {
    // isolation-exempt: fixtureGitEnv preserves preload isolation and removes inherited Git repository selectors
    const r = Bun.spawnSync(["bash", harness, ...(dry ? ["--dry-run"] : [])], {
      env: { ...env, VOICELAYER_UPDATE_TARGET_SHA: target, MOVE: move ? "1" : "0" },
      stdout: "pipe", stderr: "pipe", timeout: 15000,
    });
    return { exit: r.exitCode, stderr: r.stderr.toString(), stdout: r.stdout.toString(),
      lines: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
  }
  return { root, env, git, local, remote, commit, head, run };
}

// Real checkout preparation, gate controller, nested validation and completion.
// Synthetic participants, dependencies and build. As in the real build, read HEAD late.
function racingCheckout() {
  const { root, env, git, local, remote, commit, head } = checkout();
  const gate = join(root, "gate"), proof = join(root, "proof"), paused = join(root, "paused");
  const harness = join(root, "voicelayer-update.sh"), runtime = join(root, "bin/controller");
  mkdirSync(gate + ".admissions");
  writeFileSync(gate, JSON.stringify({ version: 1, kind: "OPEN", generation: 0, released: null }));
  writeFileSync(proof, JSON.stringify({ phase: "idle", ready: true }));
  // The controller sees only synthetic process identities, never the host process table.
  writeFileSync(join(root, "identity.js"), `
    Bun.spawnSync = ([tool, flag, pid]) => {
      if (tool !== "/bin/ps" || flag !== "-p") throw Error("unexpected controller probe");
      return { exitCode: 0, stdout: "fixture-controller-" + pid };
    };
  `);
  writeFileSync(runtime, `#!/bin/bash
[[ "$1" == "$CHECKOUT/src/update-gate-installer.ts" ]] || exit 97
shift
exec "$RUNTIME" --preload "$HOME/identity.js" "$INSTALLER" "$@"
`, { mode: 0o755 });
  writeFileSync(harness, `source "$UPDATER"
PACKAGE_ROOT="$CHECKOUT"
SCRIPT_DIR="$HOME"
print_plan() { :; }
pause_at() {
  [[ "$PAUSE" == "$1" ]] || return 0
  echo "$1" > "$HOME/paused"
  read -r -t 15 reply && [[ "$reply" == resume ]] || exit 96
}
vl_gate_capture_voicebar() { pause_at selected; }
run_cmd() {
  case "$1" in
    bun) pause_at dependencies ;;
    env)
      pause_at build
      stamp="$(git -C "$CHECKOUT" rev-parse HEAD)"
      printf '{"phase":"idle","ready":true,"completion":{"ready":true,"installedSha":"%s"}}' "$stamp" > "$VOICELAYER_TEST_INSTALL_PROOF" ;;
    *) exit 98 ;;
  esac
}
update_formula() { :; }; run_qwen3_model_step() { :; }; sync_personal_data() { :; }
repair_and_verify_voicebar_hotkey_path() { :; }; verify_voicebar_stack() { :; }
main`);
  function advance(value: string) {
    writeFileSync(join(remote, "tracked.txt"), value);
    git(remote, "add", "tracked.txt");
    commit(remote, value);
    return head(remote);
  }
  const snapshot = () => ({ head: head(local), file: readFileSync(join(local, "tracked.txt"), "utf8"),
    upstream: git(local, "rev-parse", "@{u}") });
  const state = () => JSON.parse(readFileSync(gate, "utf8"));
  const runner = { ...env, RUNTIME: process.execPath, INSTALLER: join(import.meta.dir, "../update-gate-installer.ts"),
    VOICELAYER_TEST_BUN_CANDIDATES: runtime, VOICELAYER_UPDATE_TARGET_SHA: "", VOICELAYER_UPDATE_OFFER_SCRIPT: "" };
  return { gate, proof, paused, harness, advance, snapshot, state, runner };
}

for (const phase of ["selected", "dependencies", "build"]) {
  test(`checkout refuses a competing update while the owner is paused at ${phase}`, async () => {
    const f = racingCheckout(), x = f.advance("X");
    const saved = { VOICELAYER_UPDATE_GATE_PATH: process.env.VOICELAYER_UPDATE_GATE_PATH,
      VOICELAYER_TEST_INSTALL_PROOF: process.env.VOICELAYER_TEST_INSTALL_PROOF };
    Object.assign(process.env, { VOICELAYER_UPDATE_GATE_PATH: f.gate, VOICELAYER_TEST_INSTALL_PROOF: f.proof });
    try {
      const other = () => Bun.spawnSync(["bash", f.harness], { env: { ...process.env, ...f.runner, PAUSE: "" },
        stdout: "pipe", stderr: "pipe", timeout: 5000 });
      const owner = Bun.spawn(["bash", f.harness], { env: { ...process.env, ...f.runner, PAUSE: phase },
        stdin: "pipe", stdout: "ignore", stderr: "pipe" });
      const error = new Response(owner.stderr).text();
      try {
        const deadline = Date.now() + 8000;
        while (!existsSync(f.paused) && owner.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
        if (!existsSync(f.paused)) throw Error(owner.exitCode === null ? "owner did not pause" : await error);
        expect(f.snapshot()).toEqual({ head: x, file: "X", upstream: x });
        const before = f.state();
        if (phase === "selected") expect(before.kind).toBe("OPEN");
        else expect(before).toMatchObject({ kind: "COMMITTED", lease: { targetSha: x } });
        const y = f.advance("Y");
        expect(y).not.toBe(x);
        const refused = other(), during = f.snapshot(), gateDuring = f.state();
        owner.stdin.write("resume\n");
        owner.stdin.end();
        const exit = await owner.exited;
        const stamp = JSON.parse(readFileSync(f.proof, "utf8")).completion?.installedSha;
        expect({ competitor: refused.exitCode, refusal: refused.stderr.toString(), during, exit, stamp, admission: f.state().kind }).toEqual({
          competitor: 1, refusal: expect.stringContaining("another update"),
          during: { head: x, file: "X", upstream: x }, exit: 0, stamp: x, admission: "OPEN",
        });
        expect(gateDuring).toEqual(before);
        expect(await error).toContain("admission OPEN");
        expect(f.snapshot()).toEqual({ head: x, file: "X", upstream: x });
        expect(existsSync(f.gate + ".controller")).toBe(false);
        expect(f.state().released.targetSha).toBe(x);
        expect(other().exitCode).toBe(0);
        expect(f.snapshot()).toEqual({ head: y, file: "Y", upstream: y });
        expect(f.state()).toMatchObject({ kind: "OPEN", generation: 2, released: { targetSha: y } });
      } finally {
        if (owner.exitCode === null) { owner.stdin.end(); await owner.exited; }
      }
    } finally { Object.assign(process.env, saved); }
  }, 30_000);
}

test("checkout releases its lock on failure without releasing a committed gate", () => {
  const f = racingCheckout(), x = f.advance("X");
  const saved = { VOICELAYER_UPDATE_GATE_PATH: process.env.VOICELAYER_UPDATE_GATE_PATH,
    VOICELAYER_TEST_INSTALL_PROOF: process.env.VOICELAYER_TEST_INSTALL_PROOF };
  Object.assign(process.env, { VOICELAYER_UPDATE_GATE_PATH: f.gate, VOICELAYER_TEST_INSTALL_PROOF: f.proof });
  try {
    const run = (pause: string, target = "") => Bun.spawnSync(["bash", f.harness], {
      env: { ...process.env, ...f.runner, PAUSE: pause, VOICELAYER_UPDATE_TARGET_SHA: target },
      stdin: new TextEncoder().encode("abort\n"), stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const mismatch = run("", OTHER);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.stderr.toString()).toContain("does not match upstream commit");
    expect(f.state()).toMatchObject({ kind: "OPEN", generation: 0 });

    const failed = run("build");
    expect(failed.exitCode).toBe(96);
    expect(failed.stderr.toString()).toContain("RECOVERY_REQUIRED");
    const retained = f.state();
    expect(retained).toMatchObject({ kind: "COMMITTED", lease: { targetSha: x, generation: 1 } });
    const receipt = f.gate + ".recovery-" + retained.lease.operationId + ".json";
    expect(JSON.parse(readFileSync(receipt, "utf8")).lease).toEqual(retained.lease);
    const controller = readFileSync(f.gate + ".controller", "utf8");

    // The retry passes the checkout lock but the original owner still needs recovery.
    const retry = run("");
    expect(retry.exitCode).toBe(1);
    expect(retry.stderr.toString()).toContain("[update-gate] REFUSED UNKNOWN: gate unavailable or another update owns it");
    expect(f.state()).toEqual(retained);
    expect(readFileSync(f.gate + ".controller", "utf8")).toBe(controller);
  } finally { Object.assign(process.env, saved); }
}, 20_000);

test("checkout one commit ahead refuses the upstream target before the gate", () => {
  const { git, local, commit, run } = checkout();
  commit(local, "ahead");
  git(local, "fetch");
  const result = run(git(local, "rev-parse", "@{u}"));
  expect(result.lines).toEqual([]);
  expect(result.exit).not.toBe(0);
  expect(result.stderr).toContain("ahead");
});

test("checkout fast-forwards before the gate without an explicit target", () => {
  const { local, remote, head, commit, run } = checkout();
  commit(remote, "next");
  const target = head(remote);
  const result = run();
  expect(result.exit).toBe(0);
  expect(result.lines).toEqual([`gate ${target} ${target}`, "dependencies", `build ${target}`]);
  expect(head(local)).toBe(target);
});

test("checkout builds the matching explicit target even if the remote advances at the gate", () => {
  const { local, remote, head, run } = checkout();
  const target = head(remote);
  const result = run(target, true);
  expect(result.exit).toBe(0);
  expect(head(remote)).not.toBe(target);
  expect(result.lines).toEqual([`gate ${target} ${target}`, "dependencies", `build ${target}`]);
  expect(head(local)).toBe(target);
});

for (const reason of ["diverged", "untracked", "staged", "modified", "wrong target", "no upstream", "deleted upstream"] as const) {
  test(`checkout refuses before the gate: ${reason}`, () => {
    const { git, local, remote, head, commit, run } = checkout();
    if (reason === "diverged") commit(local, "local");
    if (reason === "no upstream") git(local, "branch", "--unset-upstream");
    if (reason === "deleted upstream") git(remote, "branch", "-m", "renamed");
    if (reason === "untracked") writeFileSync(join(local, "local.txt"), "local");
    if (reason === "modified" || reason === "staged") writeFileSync(join(local, "tracked.txt"), "changed");
    if (reason === "staged") git(local, "add", "tracked.txt");
    const before = head(local);
    commit(remote, "next");
    const result = run(reason === "wrong target" ? before : head(remote));
    expect(result.lines).toEqual([]);
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain("Nothing was stopped.");
    if (reason === "wrong target") expect(result.stderr).toContain("VOICELAYER_UPDATE_TARGET_SHA");
    if (reason === "diverged") expect(result.stderr).toContain("diverged");
    expect(head(local)).toBe(before);
  });
}

test("checkout dry run leaves both the checkout and its tracking ref alone", () => {
  const { git, local, remote, head, commit, run } = checkout();
  const before = head(local);
  commit(remote, "next");
  const result = run("", false, true);
  expect(result.exit).toBe(0);
  expect(result.stdout).not.toContain("needs VOICELAYER_UPDATE_TARGET_SHA");
  expect(result.lines).toEqual([]);
  expect(head(local)).toBe(before);
  expect(git(local, "rev-parse", "@{u}")).toBe(before);
});

test("premise: the real gate refuses a lease with no target, before REQUEST and before the install runs", () => {
  const root = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "installer-target-"));
  roots.push(root);
  const gate = join(root, "gate"), proof = join(root, "proof"), ran = join(root, "ran");
  mkdirSync(gate + ".admissions");
  const open = JSON.stringify({ version: 1, kind: "OPEN", generation: 0, released: null });
  writeFileSync(gate, open);
  writeFileSync(proof, JSON.stringify({ phase: "idle", ready: true }));
  const { bin, brew } = strictBrew(root);
  // The preload's isolation keys win over a child env; set them on process.env as the gate suites do.
  const saved = { gate: process.env.VOICELAYER_UPDATE_GATE_PATH, proof: process.env.VOICELAYER_TEST_INSTALL_PROOF };
  Object.assign(process.env, { VOICELAYER_UPDATE_GATE_PATH: gate, VOICELAYER_TEST_INSTALL_PROOF: proof });
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../update-gate-installer.ts"), "/usr/bin/touch", ran], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BREW_CASK_SYNC_BREW_BIN: brew, CALLS: join(root, "calls"),
        VOICELAYER_UPDATE_TARGET_SHA: "", VOICELAYER_INSTALL_OPERATION: "", VOICELAYER_SUPERVISED_BOOTSTRAP: "" },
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
    expect(gates(lines)).toEqual([`gate target=${TARGET}`]);
  });
}
