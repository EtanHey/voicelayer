import { stubInstallerTransport } from "./setup/installer-transport";
import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join } from "path";

// Real subprocesses: standalone p95 <= 762 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

const repoRoot = join(import.meta.dir, "..", "..");
const updateScript = join(repoRoot, "scripts", "voicelayer-update.sh");
const syncLib = join(repoRoot, "scripts", "lib", "brew-cask-sync.sh");
const cliScript = join(repoRoot, "src", "cli", "voicelayer.sh");
const fixtureRoots = new Set<string>();

function fixtureRoot(prefix: string): string {
  const root = mkdtempSync(join(bundleFixtureRoot(), prefix));
  fixtureRoots.add(root);
  return root;
}

afterEach(() => {
  for (const root of fixtureRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  fixtureRoots.clear();
});

// voicelayer-update.sh sources scripts/lib/brew-cask-sync.sh; any relocated copy
// has to carry it, exactly as the published package does.
function installUpdateScript(scriptsDir: string) {
  mkdirSync(join(scriptsDir, "lib"), { recursive: true });
  copyFileSync(updateScript, join(scriptsDir, "voicelayer-update.sh"));
  copyFileSync(syncLib, join(scriptsDir, "lib", "brew-cask-sync.sh"));
  copyFileSync(join(repoRoot, "scripts/lib/update-gate.sh"), join(scriptsDir, "lib/update-gate.sh"));
}

function run(command: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync(command, {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BREW_CASK_SYNC_BREW_BIN: "/nonexistent/voicelayer-test-brew",
      BREW_CASK_SYNC_TEST_FORMULA_VERSION: "",
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0",
      VOICELAYER_UPDATE_TEST_PACKAGE_VERSION: "",
      ...env,
      ...stubInstallerTransport(fixtureRoot("gate-transport-"), env.PATH ?? process.env.PATH),
    },
  });
}

function text(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes);
}

const QWEN3_MODEL_REPO = "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit";

// Keep main, the model wrapper and the summary real. Replace every machine-facing step.
function runFixtureUpdate(failure: "verify" | "download") {
  const root = fixtureRoot("live-update-");
  const script = `
    source "$1"
    NO_RELAUNCH=1
    VOICELAYER_INSTALL_OPERATION=fixture
    unset VOICELAYER_UPDATE_PINNED_OFFER VOICELAYER_GATE_RESTORE_APP
    parse_args() { :; }
    validate_args() { :; }
    print_plan() { :; }
    ensure_command() { :; }
    detect_install_type() { echo git-checkout; }
    voicebar_app_update_mode() { echo local-build; }
    vl_update_gate() { :; }
    update_package() { :; }
    updater_recheck_pinned_offer() { :; }
    update_voicebar_app() { :; }
    update_formula() { :; }
    install_qwen3_model() { echo download; [[ "$FAULT" != download ]]; }
    sync_personal_data() { echo restore; }
    repair_and_verify_voicebar_hotkey_path() { echo repair; }
    bcs_app_bundle_version() { echo 1; }
    bcs_formula_version() { return 2; }
    installed_package_version() { echo 1; }
    if [[ "$FAULT" == verify ]]; then
      verify_voicebar_stack() { echo "verify $1"; return 43; }
    fi
    main
  `;
  return run(["/bin/bash", "-c", script, "fixture", updateScript], {
    HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", FAULT: failure,
    VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0",
  });
}

describe("isolated restore and postflight", () => {
  function fixture() {
    const root = fixtureRoot("update data-");
    const home = join(root, "target");
    const backup = join(root, "backup");
    mkdirSync(home);
    writeFileSync(join(root, "brew"), `#!/bin/bash
case "$*" in
  "list --versions --cask voicebar") exit 1 ;;
  "list --formula -1") exit 0 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(root, "rsync"), `#!/bin/bash
set -eu
delete=0
while [[ "$1" == -* ]]; do
  if [[ "$1" == --delete ]]; then delete=1; fi
  shift
done
src="\${1#fixture:}"
dest="$2"
[[ "$src" == "$TMPDIR/"* && "$dest" == "$TMPDIR/"* ]] || exit 97
[[ -e "$src" ]] || exit 23
if [[ -d "$src" ]]; then
  mkdir -p "$dest"
  if [[ "$delete" == 1 && -f "$dest/old.wav" ]]; then mv "$dest/old.wav" "$TMPDIR/displaced"; fi
  cp -R "$src/." "$dest/"
else
  cp "$src" "$dest"
fi
`, { mode: 0o755 });
    const execute = (body: string, env: Record<string, string> = {}) =>
      run(["/bin/bash", "-c", 'source "$1"\n' + body, "fixture", updateScript], {
        HOME: home, TMPDIR: root, PATH: root + ":/usr/bin:/bin",
        BREW_CASK_SYNC_BREW_BIN: join(root, "brew"),
        VOICELAYER_UPDATE_RSYNC_BIN: "rsync",
        VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout",
        VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "",
        VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "0",
        VOICELAYER_SUPERVISED_BOOTSTRAP: "0",
        BREW_CASK_SYNC_TEST_APP_VERSION: "3.0",
        BREW_CASK_SYNC_TEST_OFFERED_VERSION: "2.0",
        ...env,
      });
    return { home, backup, execute };
  }

  const voice = ".voicelayer/voices/sample.wav";
  const catalog = ".voicelayer/voices.json";
  const vocabulary = ".local/state/voicelayer/stt-vocabulary.json";
  test("preview preserves all five paths with trailing source slashes", () => {
    const { home, backup, execute } = fixture();
    const paths = [".voicelayer/voices/", catalog, ".voicelayer/pronunciation.yaml", ".voicelayer/daemon.secret", vocabulary];
    for (const source of [backup, "fixture:" + backup]) {
      const result = execute("qwen3_model_step_plan() { :; }\nprint_plan", {
        VOICELAYER_UPDATE_DATA_MODE: source === backup ? "brain-drive" : "direct",
        VOICELAYER_UPDATE_DATA_SOURCE: source + "///",
      });
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout).split("\n").filter(line => line.includes(" -> "))).toEqual(
        paths.map(path => `     ${source}/${path} -> ${home}/${path}`),
      );
    }
  });

  for (const missing of [catalog, voice, "voices directory", vocabulary, "none"]) {
    test("restore with missing item " + missing, () => {
      const { home, backup, execute } = fixture();
      const items = [voice, catalog, ".voicelayer/pronunciation.yaml", ".voicelayer/daemon.secret", vocabulary];
      for (const item of items) {
        for (const dir of [home, backup]) {
          if (dir === backup && item === voice && missing === "voices directory") continue;
          mkdirSync(dirname(join(dir, item)), { recursive: true });
          if (dir === backup && item === missing) continue;
          writeFileSync(join(dir, item), dir === home ? "original" : "replacement");
        }
      }
      const old = join(home, ".voicelayer/voices/old.wav");
      writeFileSync(old, "original");
      const direct = missing === vocabulary;
      const result = execute("sync_personal_data", {
        VOICELAYER_UPDATE_DATA_MODE: direct ? "direct" : "brain-drive",
        VOICELAYER_UPDATE_DATA_SOURCE: (direct ? "fixture:" : "") + backup,
      });
      expect(items.map(item => readFileSync(join(home, item), "utf8"))).toEqual(
        items.map(() => missing === "none" ? "replacement" : "original"),
      );
      expect(result.exitCode === 0).toBe(missing === "none");
      expect(existsSync(old)).toBe(missing !== "none");
      expect(readdirSync(dirname(home)).filter(name => name.startsWith("voicelayer-restore."))).toEqual([]);
    });
  }

  const verify = `NO_RELAUNCH=1
VOICEBAR_CANONICAL_APP="$HOME/.build.noindex/Fixture.app"
app_mode="$(voicebar_app_update_mode)"
echo "mode=$app_mode"
verify_voicebar_stack "$app_mode"`;
  test("local build needs no cask or matching tap", () => {
    const { execute } = fixture();
    const result = execute(verify);
    expect(text(result.stdout)).toContain("mode=local-build");
    expect(text(result.stdout)).toContain("OK    app bundle: 3.0");
    expect(result.exitCode).toBe(0);
    expect(execute(verify, { BREW_CASK_SYNC_TEST_APP_VERSION: "" }).exitCode).not.toBe(0);
  });

  test("cask mode still rejects drift", () => {
    const { execute } = fixture();
    const result = execute(verify, { BREW_CASK_SYNC_TEST_CASK_VERSION: "3.0" });
    expect(text(result.stdout)).toContain("FAIL  cask ledger");
    expect(result.exitCode).not.toBe(0);
  });

  test("local postflight also works without Homebrew", () => {
    const { execute, home } = fixture();
    const result = execute("unset BREW_CASK_SYNC_TEST_FORMULA_VERSION\n" + verify, {
      BREW_CASK_SYNC_BREW_BIN: join(home, "absent"),
      BREW_CASK_SYNC_TEST_CASK_VERSION: "",
    });
    expect(result.exitCode).toBe(0);
  });
});

// A venv whose bin/ holds only the named CLIs, each a no-op stub.
function fakeVenv(root: string, ...binaries: string[]) {
  const venvDir = join(root, "venv");
  mkdirSync(join(venvDir, "bin"), { recursive: true });
  for (const name of binaries) {
    const path = join(venvDir, "bin", name);
    writeFileSync(path, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(path, 0o755);
  }
  return venvDir;
}

// A model directory holding what mlx-audio's load_tts_model() opens.
function populatedModelDir(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), '{"tts_model_type":"base"}\n');
  writeFileSync(join(dir, "model.safetensors"), "weights\n");
  return dir;
}

// Exercise both production callers through the real reader. Only Brew's external
// JSON/list surfaces and mutation are fixtures; no formula-reader override.
function activeFormulaFixture(versions: string[], linked: string | null, options: {
  token?: string;
  queryStatus?: number;
  upgradeStatus?: number;
  offered?: string;
  inventory?: string;
  inventoryStatus?: number;
  json?: string;
} = {}) {
  const root = fixtureRoot("active-formula-");
  const brew = join(root, "brew");
  const calls = join(root, "calls");
  const info = join(root, "formula.json");
  const formula = options.token ?? "etanhey/layers/voicelayer";
  const offered = options.offered ?? "2.2.54";
  const [stable, revision] = offered.split("_");
  const json = options.json ?? JSON.stringify({ formulae: [{
    name: "voicelayer", full_name: "etanhey/layers/voicelayer",
    versions: { stable }, revision: Number(revision ?? 0),
    installed: versions.map((version) => ({ version })), linked_keg: linked,
  }], casks: [] });
  writeFileSync(info, json);
  writeFileSync(join(root, "inventory"), options.inventory ?? "voicelayer\n");
  writeFileSync(brew, [
    "#!/usr/bin/env bash",
    'printf "%s\\n" "$*" >> "$FORMULA_CALLS"',
    '[[ "$HOMEBREW_NO_AUTO_UPDATE $HOMEBREW_NO_ENV_HINTS" = "1 1" ]] || exit 98',
    'case "$*" in',
    `  "list --formula -1") cat "$FORMULA_INVENTORY"; exit ${options.inventoryStatus ?? 0} ;;`,
    `  "info --json=v2 --formula ${formula}") cat "$FORMULA_INFO"; exit ${options.queryStatus ?? 0} ;;`,
    `  "list --versions ${formula}") printf '%s\\n' 'voicelayer ${versions.join(" ")}' ;;`,
    `  "upgrade --formula ${formula}") exit ${options.upgradeStatus ?? 0} ;;`,
    '  *) exit 99 ;;', "esac", "",
  ].join("\n"));
  chmodSync(brew, 0o755);
  return {
    execute(body: string) {
      const result = run(["bash", "-c", [
        'source "$1"', "unset BREW_CASK_SYNC_TEST_FORMULA_VERSION",
        "unset VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION",
        "NO_RELAUNCH=1", "QWEN3_MODEL_STEP_OK=0", body,
      ].join("; "), "_", updateScript], {
        BREW_CASK_SYNC_BREW_BIN: brew, FORMULA_INFO: info, FORMULA_CALLS: calls,
        VOICELAYER_UPDATE_VOICEBAR_FORMULA_NAME: formula,
        FORMULA_INVENTORY: join(root, "inventory"),
        BREW_CASK_SYNC_TEST_APP_VERSION: "2.2.54",
        BREW_CASK_SYNC_TEST_CASK_VERSION: "2.2.54",
        BREW_CASK_SYNC_TEST_OFFERED_VERSION: "2.2.54",
      });
      expect(readFileSync(info, "utf8")).toBe(json);
      return result;
    },
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
  };
}

describe("active formula caller contracts", () => {
  for (const versions of [["2.2.51", "2.2.50", "2.2.54"], ["2.2.50", "2.2.54"], ["2.2.54", "2.2.55", "2.2.50"]]) {
    test(`active formula current: no upgrade and agreeing summary for ${versions}`, () => {
      const fixture = activeFormulaFixture(versions, "2.2.54");
      const result = fixture.execute("update_formula; verify_voicebar_stack");
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout)).toContain("already at 2.2.54");
      expect(text(result.stdout)).toContain("OK    formula: voicelayer 2.2.54 (offered 2.2.54)");
      expect(fixture.calls()).toEqual([
        "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
        "info --json=v2 --formula etanhey/layers/voicelayer",
        "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
        "info --json=v2 --formula etanhey/layers/voicelayer",
      ]);
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  }

  test("active formula behind uses only ordinary upgrade; stale summary still fails", () => {
    const fixture = activeFormulaFixture(["2.2.55", "2.2.54", "2.2.50"], "2.2.50");
    const result = fixture.execute("update_formula; verify_voicebar_stack");
    expect(result.exitCode).toBe(1);
    expect(fixture.calls()).toEqual([
      "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
      "info --json=v2 --formula etanhey/layers/voicelayer",
      "upgrade --formula etanhey/layers/voicelayer",
      "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
      "info --json=v2 --formula etanhey/layers/voicelayer",
    ]);
    expect(text(result.stdout)).toContain("FAIL  formula: voicelayer 2.2.50 (offered 2.2.54)");
    expect(text(result.stdout)).not.toContain("GREEN:");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("active formula revision agrees with its own offer ahead of the cask", () => {
    const fixture = activeFormulaFixture(["2.2.55", "2.2.54_2"], "2.2.54_2", { offered: "2.2.54_2" });
    const result = fixture.execute("update_formula; verify_voicebar_stack");
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("OK    formula: voicelayer 2.2.54_2 (offered 2.2.54_2)");
    expect(fixture.calls().some((call) => call.startsWith("upgrade "))).toBe(false);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("active formula dry-run reads identity but only prints the ordinary upgrade", () => {
    const fixture = activeFormulaFixture(["2.2.54", "2.2.50"], "2.2.50");
    const result = fixture.execute("DRY_RUN_COMMANDS=1; update_formula");
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("upgrade --formula etanhey/layers/voicelayer");
    expect(fixture.calls()).toEqual([
      "list --formula -1",
      "info --json=v2 --formula etanhey/layers/voicelayer",
      "info --json=v2 --formula etanhey/layers/voicelayer",
    ]);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("active formula missing Homebrew cannot make the summary green", () => {
    const fixture = activeFormulaFixture(["2.2.54"], "2.2.54");
    const result = fixture.execute("bcs_brew_bin() { return 1; }; verify_voicebar_stack");
    expect(result.exitCode).toBe(1);
    expect(text(result.stdout)).toContain("FAIL  formula:");
    expect(text(result.stdout)).not.toContain("SKIP  formula:");
    expect(text(result.stdout)).not.toContain("GREEN:");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("active formula genuine absence remains a no-op and an explicit summary skip", () => {
    const fixture = activeFormulaFixture([], null);
    const result = fixture.execute("update_formula; verify_voicebar_stack");
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("is not installed; skipping formula upgrade");
    expect(text(result.stdout)).toContain("SKIP  formula: voicelayer is not installed");
    expect(fixture.calls()).toEqual([
      "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
      "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
    ]);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  for (const [label, queryStatus, inventory] of [
    ["untapped formula", 1, "jq\nvoicelayer-tools\n"],
    ["available formula", 0, ""],
  ] satisfies Array<[string, number, string]>) {
    test(`active formula inventory absence: ${label} skips offer and upgrade with truthful summary`, () => {
      const fixture = activeFormulaFixture([], null, {
        queryStatus, inventory, json: queryStatus === 1 ? "" : undefined,
      });
      const result = fixture.execute("update_formula; verify_voicebar_stack");
      expect(result.exitCode).toBe(0);
      expect(text(result.stderr)).toBe("");
      expect(text(result.stdout)).toContain("is not installed; skipping formula upgrade");
      expect(text(result.stdout)).toContain("SKIP  formula: voicelayer is not installed");
      expect(text(result.stdout)).not.toContain("OK    formula:");
      expect(fixture.calls()).toEqual(["list --formula -1", "list --formula -1"]);
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  }

  for (const current of [false, true]) {
    for (const [caller, currentDetail, absentDetail] of [
      ["update_formula", "already at 2.2.54", "is not installed; skipping formula upgrade"],
      ["verify_voicebar_stack", "OK    formula: voicelayer 2.2.54 (offered 2.2.54)", "SKIP  formula: voicelayer is not installed"],
    ] satisfies Array<[string, string, string]>) {
      test(`active formula underscore inventory: ${current ? "current" : "absent"} target in ${caller}`, () => {
        const fixture = activeFormulaFixture(current ? ["2.2.55", "2.2.54"] : [], current ? "2.2.54" : null, {
          inventory: current ? "_fixture\nvoicelayer\n" : "_fixture\njq\n",
          ...(current ? {} : { json: "", queryStatus: 1 }),
        });
        const result = fixture.execute(caller);
        expect(result.exitCode).toBe(0);
        expect(text(result.stderr)).toBe("");
        expect(text(result.stdout)).toContain(current ? currentDetail : absentDetail);
        expect(fixture.calls()).toEqual(current ? [
          "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
          "info --json=v2 --formula etanhey/layers/voicelayer",
        ] : ["list --formula -1"]);
      }, SUBPROCESS_TEST_TIMEOUT_MS);
    }
  }

  for (const [formula, inventory, linked] of [
    [".fixture", "", "2.2.54"],
    ["etanhey/layers/.fixture", "jq\n_fixture\n", "2.2.50"],
  ] satisfies Array<[string, string, string]>) {
    test(`active formula hidden target linked routing: ${formula} at ${linked}`, () => {
      const current = linked === "2.2.54";
      const fixture = activeFormulaFixture(["2.2.55", linked], linked, {
        token: formula, inventory,
        json: JSON.stringify({ formulae: [{
          name: ".fixture", full_name: "etanhey/layers/.fixture",
          versions: { stable: "2.2.54" }, revision: 0,
          installed: [{ version: "2.2.55" }, { version: linked }], linked_keg: linked,
        }], casks: [] }),
      });
      const result = fixture.execute("update_formula; verify_voicebar_stack");
      expect(result.exitCode).toBe(current ? 0 : 1);
      expect(text(result.stderr)).toBe(current ? "" : "ERROR: VoiceLayer is NOT canonical on this Mac: 1 check(s) failed above.\n");
      expect(text(result.stdout)).toContain(current
        ? `Homebrew formula ${formula} is already at 2.2.54.`
        : `upgrade --formula ${formula}`);
      expect(text(result.stdout)).toContain(`${current ? "OK  " : "FAIL"}  formula: .fixture ${linked} (offered 2.2.54)`);
      expect(text(result.stdout)).not.toContain("SKIP  formula:");
      if (!current) expect(text(result.stdout)).not.toContain("GREEN:");
      const info = `info --json=v2 --formula ${formula}`;
      expect(fixture.calls()).toEqual([
        "list --formula -1", info, info,
        ...(current ? [] : [`upgrade --formula ${formula}`]),
        "list --formula -1", info, info,
      ]);
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  }

  for (const [label, versions, linked, options] of [
    ["installed-unlinked", ["2.2.54"], null, {}],
    ["missing JSON", ["2.2.54"], "2.2.54", { json: "" }],
    ["query failure with valid JSON", ["2.2.54"], "2.2.54", { queryStatus: 42 }],
    ["exact named absence", [], null, {}],
  ] satisfies Array<[string, string[], string | null, Parameters<typeof activeFormulaFixture>[2]]>) {
    for (const caller of ["update_formula", "verify_voicebar_stack"]) {
      test(`active formula hidden target ${label} in ${caller}`, () => {
        const absent = label === "exact named absence";
        const formula = "etanhey/layers/.fixture";
        const fixture = activeFormulaFixture(versions, linked, {
          token: formula, inventory: "jq\n",
          json: JSON.stringify({ formulae: [{
            name: ".fixture", full_name: formula,
            installed: versions.map((version) => ({ version })), linked_keg: linked,
          }], casks: [] }), ...options,
        });
        const result = fixture.execute(caller);
        expect(result.exitCode).toBe(absent ? 0 : 1);
        expect(fixture.calls()).toEqual(["list --formula -1", `info --json=v2 --formula ${formula}`]);
        if (absent) {
          expect(text(result.stderr)).toBe("");
          expect(text(result.stdout)).toContain(caller === "update_formula"
            ? `Homebrew formula ${formula} is not installed; skipping formula upgrade.`
            : "SKIP  formula: .fixture is not installed");
        } else {
          expect(text(result.stderr)).toContain("active formula identity");
          expect(text(result.stdout)).not.toContain("SKIP  formula:");
          expect(text(result.stdout)).not.toContain("GREEN:");
          expect(text(result.stdout)).not.toContain("is not installed; skipping formula upgrade");
          if (caller === "verify_voicebar_stack") expect(text(result.stdout)).toContain("FAIL  formula:");
        }
      }, SUBPROCESS_TEST_TIMEOUT_MS);
    }
  }

  for (const [label, options, queried] of [
    ["failed inventory", { inventory: "", inventoryStatus: 1 }, false],
    ["failed partial inventory", { inventory: "jq\n", inventoryStatus: 42 }, false],
    ["malformed inventory", { inventory: "Error: inventory unavailable\n" }, false],
    ["ambiguous inventory", { inventory: "jq\njq\n" }, false],
    ["unavailable named query with rack", { queryStatus: 1, json: "" }, true],
    ["malformed JSON with rack", { json: "{" }, true],
    ["missing JSON schema with rack", { json: '{"formulae":[{}]}' }, true],
    ["wrong tap with same rack", { json: JSON.stringify({ formulae: [{
      name: "voicelayer", full_name: "other/tap/voicelayer", installed: [], linked_keg: null,
    }] }) }, true],
  ] satisfies Array<[string, Parameters<typeof activeFormulaFixture>[2], boolean]>) {
    for (const caller of ["update_formula", "verify_voicebar_stack"]) {
      test(`active formula inventory control: ${label} remains fatal in ${caller}`, () => {
        const fixture = activeFormulaFixture(["2.2.54"], "2.2.54", options);
        const result = fixture.execute(caller);
        expect(result.exitCode).toBe(1);
        expect(text(result.stdout)).not.toContain("SKIP  formula:");
        expect(text(result.stdout)).not.toContain("GREEN:");
        expect(text(result.stderr)).toContain("active formula identity");
        expect(fixture.calls()).toEqual(queried
          ? ["list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer"]
          : ["list --formula -1"]);
        if (caller === "verify_voicebar_stack") expect(text(result.stdout)).toContain("FAIL  formula:");
      }, SUBPROCESS_TEST_TIMEOUT_MS);
    }
  }

  for (const [label, versions, linked, queryStatus] of [
    ["unlinked", ["2.2.54"], null, 0],
    ["stale link", ["2.2.54"], "2.2.50", 0],
    ["ambiguous identity", ["2.2.54", "2.2.54"], "2.2.54", 0],
    ["query failure", ["2.2.54"], "2.2.54", 42],
  ] satisfies Array<[string, string[], string | null, number]>) {
    for (const caller of ["update_formula", "verify_voicebar_stack"]) {
      test(`active formula ${label} is fatal in ${caller}`, () => {
        const fixture = activeFormulaFixture(versions, linked, { queryStatus });
        const result = fixture.execute(caller);
        expect(result.exitCode).toBe(1);
        expect(text(result.stdout)).not.toContain("SKIP  formula");
        expect(text(result.stdout)).not.toContain("GREEN:");
        expect(fixture.calls()).toEqual([
          "list --formula -1", "info --json=v2 --formula etanhey/layers/voicelayer",
        ]);
        expect(text(result.stderr)).toContain("active formula identity");
        if (caller === "verify_voicebar_stack") expect(text(result.stdout)).toContain("FAIL  formula:");
      }, SUBPROCESS_TEST_TIMEOUT_MS);
    }
  }

  test("active formula ordinary upgrade failure remains fatal", () => {
    const fixture = activeFormulaFixture(["2.2.54", "2.2.50"], "2.2.50", { upgradeStatus: 42 });
    const result = fixture.execute("update_formula");
    expect(result.exitCode).toBe(42);
    expect(fixture.calls().filter((call) => call.startsWith("upgrade "))).toHaveLength(1);
  }, SUBPROCESS_TEST_TIMEOUT_MS);
});

describe("voicelayer-update.sh", () => {
  test("dry-run prints the full M1 update plan without executing live steps", () => {
    const result = run(["bash", updateScript, "--dry-run"]);
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("DRY RUN: yes");
    expect(stdout).toContain("INSTALL TYPE:");
    expect(stdout).toContain("PACKAGE UPDATE:");
    expect(stdout).toContain("bash flow-bar/build-app.sh --no-relaunch");
    expect(stdout).toContain(
      "postflight performs the single requested VoiceBar relaunch",
    );
    expect(stdout).not.toContain("bash launchd/install.sh");
    expect(stdout).not.toContain("restart VoiceLayer daemon");
    expect(stdout).not.toContain("open /Applications/VoiceBar.app");
    expect(stdout).toContain("Qwen3 model");
    expect(stdout).toContain("Personal data sync: skipped");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("update requires the stable Developer ID signing identity for resident rebuilds", () => {
    const result = run(["bash", updateScript, "--dry-run"]);
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("VOICEBAR_CODESIGN_IDENTITY=");
    expect(stdout).toContain(
      "Developer\\ ID\\ Application:\\ Etan\\ Heyman\\ \\(PPN23G925Y\\)",
    );
    expect(stdout).not.toContain("Apple Development");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("dry-run passes VoiceBar stop and relaunch opt-outs to build-app", () => {
    const result = run([
      "bash",
      updateScript,
      "--dry-run",
      "--no-stop",
      "--no-relaunch",
    ]);
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      "bash flow-bar/build-app.sh --no-stop --no-relaunch",
    );
    expect(stdout).toContain(
      "postflight performs the single requested VoiceBar relaunch",
    );
    expect(stdout).not.toContain("--no-relaunch --no-relaunch");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("brew-cask-managed VoiceBar goes through the drift-proof cask sync", () => {
    const result = run(["bash", updateScript, "--dry-run"], {
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "1",
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      "VOICEBAR APP UPDATE: drift-proof brew cask sync of etanhey/layers/voicebar",
    );
    expect(stdout).not.toContain("bash flow-bar/build-app.sh");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a machine with no cask registration still syncs through brew, not a local build", () => {
    const result = run(["bash", updateScript, "--dry-run"], {
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0",
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "global-package",
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      "VOICEBAR APP UPDATE: drift-proof brew cask sync of etanhey/layers/voicebar",
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("cask path reinstalls only when the synced resident app is still damaged", () => {
    const result = run(["bash", updateScript], {
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
      VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "1",
      VOICELAYER_UPDATE_TEST_CASK_REPAIR_NEEDED: "1",
    });
    const stdout = text(result.stdout);
    const reinstall = stdout.indexOf("reinstall --cask etanhey/layers/voicebar");

    expect(result.exitCode).toBe(0);
    expect(reinstall).toBeGreaterThan(stdout.indexOf("[brew-cask-sync]"));
    expect(stdout).toContain(
      "Resident VoiceBar failed canonical signature checks",
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("standard updates restore and verify the complete canonical hotkey path after the app update", () => {
    const result = run(["bash", updateScript], {
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
    });
    const stdout = text(result.stdout);
    const appUpdate = stdout.indexOf(
      `bash ${repoRoot}/flow-bar/build-app.sh`,
    );
    const dedupe = stdout.indexOf(
      `bash ${repoRoot}/scripts/voicelayer-dedupe-voicebar.sh --apply --no-relaunch`,
    );
    const remap = stdout.indexOf(
      `bash ${repoRoot}/scripts/install-voicebar-f5-hidutil.sh`,
    );
    const autostart = stdout.indexOf(
      `bash ${repoRoot}/scripts/install-voicebar-autostart.sh --reload`,
    );
    const verify = stdout.indexOf(
      `bash ${repoRoot}/scripts/verify-voicebar-hotkey-health.sh`,
    );

    expect(result.exitCode).toBe(0);
    expect(appUpdate).toBeGreaterThanOrEqual(0);
    expect(stdout).toContain(
      `bash ${repoRoot}/flow-bar/build-app.sh --no-relaunch`,
    );
    expect(dedupe).toBeGreaterThan(appUpdate);
    expect(remap).toBeGreaterThan(dedupe);
    expect(autostart).toBeGreaterThan(remap);
    expect(verify).toBeGreaterThan(autostart);
    expect(stdout).not.toContain("launchctl kickstart -k gui/");
    expect(stdout).not.toContain("hotkey postflight skipped");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("explicit no-relaunch updates still run static hotkey checks without restarting VoiceBar", () => {
    const result = run(
      ["bash", updateScript, "--no-stop", "--no-relaunch"],
      { VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1" },
    );
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/voicelayer-dedupe-voicebar.sh --apply --no-stop --no-relaunch`,
    );
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/verify-voicebar-hotkey-health.sh --allow-stopped`,
    );
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/install-voicebar-autostart.sh --preserve-load-state`,
    );
    expect(stdout).not.toContain(
      `bash ${repoRoot}/scripts/install-voicebar-autostart.sh --reload`,
    );
    expect(stdout).not.toContain("launchctl kickstart -k gui/");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("no-relaunch without no-stop still stops and dedupes the old VoiceBar process", () => {
    const result = run(
      ["bash", updateScript, "--no-relaunch"],
      { VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1" },
    );
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/voicelayer-dedupe-voicebar.sh --apply --no-relaunch`,
    );
    expect(stdout).not.toContain(
      `bash ${repoRoot}/scripts/voicelayer-dedupe-voicebar.sh --apply --no-stop`,
    );
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/verify-voicebar-hotkey-health.sh --allow-stopped`,
    );
    expect(stdout).toContain(
      `bash ${repoRoot}/scripts/install-voicebar-autostart.sh --no-start`,
    );
    expect(stdout).not.toContain("launchctl kickstart -k gui/");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("non-dry-run updates can skip personal data sync", () => {
    const result = run(["bash", updateScript], {
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
    });

    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("VoiceLayer update complete.");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("accepts either direct or brain-drive data source mode in dry-run", () => {
    const direct = run([
      "bash",
      updateScript,
      "--dry-run",
      "--data-mode",
      "direct",
      "--data-source",
      "fixture-host:/Users/fixture-user",
    ]);
    const brainDrive = run([
      "bash",
      updateScript,
      "--dry-run",
      "--data-mode",
      "brain-drive",
      "--data-source",
      "/Volumes/BrainDrive/VoiceLayerBackup/fixture-user",
    ]);

    expect(direct.exitCode).toBe(0);
    expect(text(direct.stdout)).toContain("DATA MODE: direct");
    expect(text(direct.stdout)).toContain(
      "fixture-host:/Users/fixture-user/.voicelayer/voices/",
    );
    expect(brainDrive.exitCode).toBe(0);
    expect(text(brainDrive.stdout)).toContain("DATA MODE: brain-drive");
    expect(text(brainDrive.stdout)).toContain(
      "/Volumes/BrainDrive/VoiceLayerBackup/fixture-user/.voicelayer/voices/",
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("CLI dispatches `voicelayer update` to the update script", () => {
    const result = run(["bash", cliScript, "update", "--dry-run"]);

    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("VoiceLayer M1 update plan");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("CLI exposes `voicelayer doctor` as the dry-run VoiceBar dedupe tool", () => {
    const body = readFileSync(cliScript, "utf8");
    const dedupeScript = readFileSync(
      join(repoRoot, "scripts", "voicelayer-dedupe-voicebar.sh"),
      "utf8",
    );

    expect(body).toContain("doctor)");
    expect(body).toContain(
      'exec bash "$PACKAGE_ROOT/scripts/voicelayer-dedupe-voicebar.sh" "$@"',
    );
    expect(body).toContain("  doctor");
    expect(dedupeScript).toContain("SAFE BY DEFAULT");
    expect(dedupeScript).toContain("pass --apply");
    expect(dedupeScript).toContain("BACKUP_DIR=");
    expect(dedupeScript).not.toContain('rm -rf "$b"');
    expect(dedupeScript).toContain("install-voicebar-autostart.sh");
    expect(dedupeScript).not.toContain('bash "$SCRIPT_DIR/../launchd/install.sh"');
    expect(dedupeScript).toContain(
      'bash "$AUTOSTART_INSTALLER" --reload',
    );
    expect(dedupeScript).toContain(
      'bash "$AUTOSTART_INSTALLER" --no-start',
    );
    expect(dedupeScript).toContain(
      'bash "$AUTOSTART_INSTALLER" --preserve-load-state',
    );
    expect(dedupeScript).not.toContain(
      'launchctl kickstart -k "gui/$(id -u)/$LABEL"',
    );
  });

  test("global Bun install path uses the actual global update command", () => {
    const tempRoot = fixtureRoot("voicelayer-update-global-");
    const scriptsDir = join(tempRoot, "scripts");
    const binDir = join(tempRoot, "bin");
    mkdirSync(binDir, { recursive: true });
    installUpdateScript(scriptsDir);
    writeFileSync(join(binDir, "bun"), "#!/usr/bin/env bash\nexit 0\n");
    Bun.spawnSync(["chmod", "755", join(binDir, "bun")], { env: process.env });

    const result = run(["bash", join(scriptsDir, "voicelayer-update.sh")], {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("PACKAGE UPDATE: bun update -g voicelayer-mcp");
    expect(stdout).toContain("+ bun update -g voicelayer-mcp");
    expect(stdout).not.toContain("bun pm update");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("package copy nested inside another git repo still uses global update path", () => {
    const outerRepo = fixtureRoot("voicelayer-update-nested-");
    const packageRoot = join(outerRepo, "node_modules", "voicelayer-mcp");
    const scriptsDir = join(packageRoot, "scripts");
    const binDir = join(outerRepo, "bin");
    mkdirSync(binDir, { recursive: true });
    installUpdateScript(scriptsDir);
    writeFileSync(join(binDir, "bun"), "#!/usr/bin/env bash\nexit 0\n");
    Bun.spawnSync(["chmod", "755", join(binDir, "bun")], { env: process.env });
    Bun.spawnSync(["git", "init", outerRepo], {
        env: process.env,
      stdout: "ignore",
      stderr: "ignore",
    });

    const result = run(["bash", join(scriptsDir, "voicelayer-update.sh")], {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("INSTALL TYPE: global-package");
    expect(stdout).toContain("+ bun update -g voicelayer-mcp");
    expect(stdout).not.toContain(`git -C ${packageRoot}`);
    expect(stdout).not.toContain(`bun install --cwd ${packageRoot}`);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("git checkout dependency install runs from the package root", () => {
    const result = run(["bash", updateScript], {
      VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(`+ bun install --cwd ${repoRoot}`);
    expect(stdout).not.toContain("+ bun install\n");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("CLI exposes build-app and launches the canonical VoiceBar app bundle", () => {
    const body = readFileSync(cliScript, "utf8");

    expect(body).toContain("build-app)");
    expect(body).toContain('bash "$PACKAGE_ROOT/flow-bar/build-app.sh"');
    expect(body).toContain('bash "$PACKAGE_ROOT/scripts/start-voicebar.sh"');
    expect(body).not.toContain('exec ".build/release/VoiceBar"');
  });

  test("a green Mac prints a green summary and exits 0", () => {
    const result = run(
      [
        "bash",
        "-c",
        [
          'source "$1"',
          "NO_RELAUNCH=1",
          "verify_voicebar_stack",
        ].join("; "),
        "_",
        updateScript,
      ],
      {
        BREW_CASK_SYNC_TEST_APP_VERSION: "2.2.6",
        BREW_CASK_SYNC_TEST_CASK_VERSION: "2.2.6",
        BREW_CASK_SYNC_TEST_FORMULA_VERSION: "2.2.6",
        BREW_CASK_SYNC_TEST_OFFERED_VERSION: "2.2.6",
        VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION: "2.2.6",
      },
    );
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("OK    app bundle: 2.2.6");
    expect(stdout).toContain("OK    cask ledger: 2.2.6");
    expect(stdout).toContain("OK    formula: voicelayer 2.2.6");
    expect(stdout).toContain("GREEN: this Mac is canonical at 2.2.6");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a Mac whose brew ledger disagrees with the disk fails loudly", () => {
    const result = run(
      [
        "bash",
        "-c",
        [
          'source "$1"',
          "NO_RELAUNCH=1",
          "verify_voicebar_stack",
        ].join("; "),
        "_",
        updateScript,
      ],
      {
        BREW_CASK_SYNC_TEST_APP_VERSION: "2.2.5",
        BREW_CASK_SYNC_TEST_CASK_VERSION: "2.1.10",
        BREW_CASK_SYNC_TEST_FORMULA_VERSION: "2.2.6",
        BREW_CASK_SYNC_TEST_OFFERED_VERSION: "2.2.6",
        VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION: "2.2.6",
      },
    );

    expect(result.exitCode).not.toBe(0);
    expect(text(result.stdout)).toContain("FAIL  app bundle: 2.2.5");
    expect(text(result.stdout)).toContain("FAIL  cask ledger: 2.1.10");
    expect(text(result.stderr)).toContain("VoiceLayer is NOT canonical on this Mac");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a live update ends by verifying the machine is canonical", () => {
    const body = readFileSync(updateScript, "utf8");
    const repair = body.indexOf("    repair_and_verify_voicebar_hotkey_path\n");
    const verify = body.indexOf('        verify_voicebar_stack "$app_mode"\n');

    expect(repair).toBeGreaterThan(0);
    expect(verify).toBeGreaterThan(repair);
    const result = runFixtureUpdate("verify");
    expect(result.exitCode).toBe(43);
    expect(text(result.stdout)).toContain("repair\nverify local-build");
    expect(text(result.stdout)).not.toContain("VoiceLayer update complete.");
  });

  test("the cask path routes through the drift-proof library, never a bare brew upgrade", () => {
    const body = readFileSync(updateScript, "utf8");

    expect(body).toContain("bcs_sync_cask");
    expect(body).not.toContain("run_cmd brew upgrade");
    expect(body).not.toContain("run_cmd brew install");
    expect(body).not.toContain("brew outdated");
  });

  test("script uses the shell hardening baseline", () => {
    const body = readFileSync(updateScript, "utf8");

    expect(body).toContain("#!/usr/bin/env bash");
    expect(body).toContain("set -euo pipefail");
    expect(body).not.toContain("eval ");
    expect(body).not.toContain("bash -c");
  });

  test("live hotkey verification has a bounded startup retry window", () => {
    const body = readFileSync(updateScript, "utf8");

    expect(body).toContain("VOICEBAR_HEALTH_MAX_ATTEMPTS=10");
    expect(body).toContain("VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=1");
    expect(body).toContain("verify_voicebar_hotkey_health() {");
    expect(body).toContain(
      'while [[ "$attempt" -le "$VOICEBAR_HEALTH_MAX_ATTEMPTS" ]]',
    );
    expect(body).toContain(
      'run_cmd sleep "$VOICEBAR_HEALTH_RETRY_DELAY_SECONDS"',
    );
    expect(body).toContain(
      'verify_voicebar_hotkey_health "${health_args[@]+"${health_args[@]}"}"',
    );
  });

  test("live hotkey verification retries until the health probe is ready", () => {
    const tempRoot = fixtureRoot("voicelayer-health-retry-");
    const scriptsDir = join(tempRoot, "scripts");
    const healthStub = join(scriptsDir, "verify-voicebar-hotkey-health.sh");
    const attemptFile = join(tempRoot, "attempts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(
      healthStub,
      [
        "#!/usr/bin/env bash",
        'attempt=0',
        '[[ -f "$VOICEBAR_HEALTH_TEST_ATTEMPTS" ]] && read -r attempt < "$VOICEBAR_HEALTH_TEST_ATTEMPTS"',
        'attempt=$((attempt + 1))',
        'printf "%s\\n" "$attempt" > "$VOICEBAR_HEALTH_TEST_ATTEMPTS"',
        '[[ "$attempt" -ge 3 ]]',
        "",
      ].join("\n"),
    );
    chmodSync(healthStub, 0o755);

    const result = run(
      [
        "bash",
        "-c",
        [
          'source "$1"',
          'PACKAGE_ROOT="$2"',
          "VOICEBAR_HEALTH_MAX_ATTEMPTS=3",
          "VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=0",
          "verify_voicebar_hotkey_health --allow-stopped",
        ].join("; "),
        "_",
        updateScript,
        tempRoot,
      ],
      { VOICEBAR_HEALTH_TEST_ATTEMPTS: attemptFile },
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(attemptFile, "utf8").trim()).toBe("3");
    expect(text(result.stdout).match(/verify-voicebar-hotkey-health\.sh/g)).toHaveLength(3);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("hotkey verification fails after exhausting its bounded retries", () => {
    const tempRoot = fixtureRoot("voicelayer-health-exhaust-");
    const scriptsDir = join(tempRoot, "scripts");
    const healthStub = join(scriptsDir, "verify-voicebar-hotkey-health.sh");
    const attemptFile = join(tempRoot, "attempts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(
      healthStub,
      [
        "#!/usr/bin/env bash",
        'attempt=0',
        '[[ -f "$VOICEBAR_HEALTH_TEST_ATTEMPTS" ]] && read -r attempt < "$VOICEBAR_HEALTH_TEST_ATTEMPTS"',
        'attempt=$((attempt + 1))',
        'printf "%s\\n" "$attempt" > "$VOICEBAR_HEALTH_TEST_ATTEMPTS"',
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(healthStub, 0o755);

    const result = run(
      [
        "bash",
        "-c",
        [
          'source "$1"',
          'PACKAGE_ROOT="$2"',
          "VOICEBAR_HEALTH_MAX_ATTEMPTS=3",
          "VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=0",
          "verify_voicebar_hotkey_health --allow-stopped",
        ].join("; "),
        "_",
        updateScript,
        tempRoot,
      ],
      { VOICEBAR_HEALTH_TEST_ATTEMPTS: attemptFile },
    );

    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(attemptFile, "utf8").trim()).toBe("3");
    expect(text(result.stderr)).toContain(
      "VoiceBar hotkey health did not become ready after 3 attempts",
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("Secure Input held by another app warns and lets the summary run", () => {
    const tempRoot = fixtureRoot("voicelayer-secure-input-");
    const scriptsDir = join(tempRoot, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, "verify-voicebar-hotkey-health.sh"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "HOTKEY HEALTH FAILED: macOS Secure Input is held by PID 76956 (/Applications/Zed.app/Contents/MacOS/zed); change focus or quit that app" >&2\nexit 1\n');
    const result = run(["bash", "-c", [
      'source "$1"', 'PACKAGE_ROOT="$2"', 'VOICEBAR_HEALTH_MAX_ATTEMPTS=1',
      'VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=0',
      'verify_voicebar_hotkey_health',
      'printf "SUMMARY REACHED\\n"',
    ].join("; "), "_", updateScript, tempRoot]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("SUMMARY REACHED");
    expect(text(result.stdout)).toContain("WARNING: macOS Secure Input is held by PID 76956 (/Applications/Zed.app/Contents/MacOS/zed)");
    expect(text(result.stdout)).toContain("F5 won't work until that app releases Secure Input");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a missing hotkey relay still fails", () => {
    const tempRoot = fixtureRoot("voicelayer-relay-missing-");
    const scriptsDir = join(tempRoot, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, "verify-voicebar-hotkey-health.sh"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "HOTKEY HEALTH FAILED: canonical LaunchAgent is not loaded" >&2\nexit 1\n');
    const result = run(["bash", "-c", [
      'source "$1"', 'PACKAGE_ROOT="$2"', 'VOICEBAR_HEALTH_MAX_ATTEMPTS=1',
      'VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=0', 'verify_voicebar_hotkey_health',
    ].join("; "), "_", updateScript, tempRoot]);
    expect(result.exitCode).not.toBe(0);
    expect(text(result.stdout)).toContain("canonical LaunchAgent is not loaded");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("installed formula upgrades by absolute brew path and reports package and formula versions", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'bcs_formula_version() { printf "2.2.20\\n"; }',
      'bcs_tap_offered_version() { printf "2.2.21\\n"; }',
      'formula_offered_version() { printf "2.2.21\\n"; }',
      'bcs_brew_bin() { printf "/opt/homebrew/bin/brew\\n"; }',
      'run_cmd() { printf "+ %s\\n" "$*"; }',
      'update_formula',
      'bcs_formula_version() { printf "2.2.21\\n"; }',
      'NO_RELAUNCH=1',
      'BREW_CASK_SYNC_TEST_APP_VERSION=2.2.21',
      'BREW_CASK_SYNC_TEST_CASK_VERSION=2.2.21',
      'BREW_CASK_SYNC_TEST_FORMULA_VERSION=2.2.21',
      'BREW_CASK_SYNC_TEST_OFFERED_VERSION=2.2.21',
      'VOICELAYER_UPDATE_TEST_PACKAGE_VERSION=2.2.21',
      'verify_voicebar_stack',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("/opt/homebrew/bin/brew upgrade --formula etanhey/layers/voicelayer");
    expect(text(result.stdout)).toContain("global package: voicelayer-mcp 2.2.21");
    expect(text(result.stdout)).toContain("formula: voicelayer 2.2.21");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("formula sync skips absent and current installations", () => {
    for (const version of ["", "2.2.21"]) {
      const result = run(["bash", "-c", [
        'source "$1"',
        `bcs_formula_version() { printf '${version}\\n'; }`,
        'bcs_tap_offered_version() { printf "2.2.21\\n"; }',
        'formula_offered_version() { printf "2.2.21\\n"; }',
        'bcs_brew_run() { printf "UNEXPECTED BREW MUTATION\\n"; return 1; }',
        'update_formula',
      ].join("; "), "_", updateScript]);
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout)).not.toContain("UNEXPECTED BREW MUTATION");
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("missing Homebrew makes formula sync a clean no-op", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'bcs_brew_bin() { return 1; }',
      'unset BREW_CASK_SYNC_TEST_FORMULA_VERSION',
      'update_formula',
      'printf "CONTINUED\\n"',
    ].join("; "), "_", updateScript], {
      BREW_CASK_SYNC_TEST_FORMULA_VERSION: "",
    });
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("CONTINUED");
    expect(text(result.stdout)).toContain("skipping formula upgrade");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("absent Bun global package is unavailable without failing the summary", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'unset VOICELAYER_UPDATE_TEST_PACKAGE_VERSION',
      'bun() { return 1; }',
      'installed_package_version',
      'printf "CONTINUED\\n"',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).toContain("CONTINUED");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("installed formula upgrade failure remains fatal", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'bcs_formula_version() { printf "2.2.20\\n"; }',
      'formula_offered_version() { printf "2.2.21\\n"; }',
      'bcs_brew_run() { return 42; }',
      'update_formula',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).not.toBe(0);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("formula ahead of cask does not request a repeated upgrade", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'bcs_formula_version() { printf "2.2.21\\n"; }',
      'bcs_tap_offered_version() { printf "2.2.20\\n"; }',
      'formula_offered_version() { printf "2.2.21\\n"; }',
      'bcs_brew_run() { printf "UNEXPECTED BREW MUTATION\\n"; return 1; }',
      'update_formula',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout)).not.toContain("UNEXPECTED BREW MUTATION");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("formula behind while cask is equal upgrades once, then no-ops", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'FORMULA_INSTALLED=2.2.20',
      'bcs_formula_version() { printf "%s\\n" "$FORMULA_INSTALLED"; }',
      'bcs_tap_offered_version() { printf "2.2.20\\n"; }',
      'formula_offered_version() { printf "2.2.21\\n"; }',
      'bcs_brew_run() { printf "FORMULA UPGRADE %s\\n" "$*"; FORMULA_INSTALLED=2.2.21; }',
      'update_formula',
      'update_formula',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout).match(/FORMULA UPGRADE/g)).toHaveLength(1);
    expect(text(result.stdout)).toContain("upgrade --formula etanhey/layers/voicelayer");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("formula offer reads formula JSON including a Homebrew revision", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'bcs_brew() { printf \'{"formulae":[{"versions":{"stable":"2.2.21"},"revision":1}]}\\n\'; }',
      'formula_offered_version',
    ].join("; "), "_", updateScript]);
    expect(result.exitCode).toBe(0);
    expect(text(result.stdout).trim()).toBe("2.2.21_1");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("M1 Cellar package selects formula update without a Bun global package", () => {
    const result = run(["bash", "-c", [
      'source "$1"',
      'PACKAGE_ROOT=/opt/homebrew/Cellar/voicelayer/2.2.20/libexec/lib/node_modules/voicelayer-mcp',
      'DRY_RUN_COMMANDS=1',
      'bcs_brew() { printf "unexpected live brew query\\n" >&2; return 1; }',
      'bcs_brew_bin() { printf "/opt/homebrew/bin/brew\\n"; }',
      'bcs_formula_version() { printf "2.2.20\\n"; }',
      'bcs_tap_offered_version() { printf "2.2.21\\n"; }',
      'formula_offered_version() { printf "2.2.21\\n"; }',
      'bcs_tap_update() { :; }',
      'run_cmd() { printf "+ %s\\n" "$*"; }',
      'printf "TYPE=%s\\n" "$(detect_install_type)"',
      'printf "LABEL=%s\\n" "$(package_update_label)"',
      'update_package',
    ].join("; "), "_", updateScript]);
    const output = text(result.stdout);
    expect(result.exitCode).toBe(0);
    expect(output).toContain("TYPE=brew-formula");
    expect(output).toContain("LABEL=/opt/homebrew/bin/brew upgrade --formula etanhey/layers/voicelayer");
    expect(output).toContain("+ env HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 /opt/homebrew/bin/brew upgrade --formula etanhey/layers/voicelayer");
    expect(output).not.toContain("bun update -g");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("the installed VoiceBar path stays canonical despite environment overrides", () => {
    const result = run(
      [
        "bash",
        "-c",
        'source "$1"; printf "%s\\n" "$VOICEBAR_CANONICAL_APP"',
        "_",
        updateScript,
      ],
      { VOICELAYER_UPDATE_VOICEBAR_APP: "/tmp/Unexpected.app" },
    );

    expect(result.exitCode).toBe(0);
    expect(text(result.stdout).trim()).toBe("/Applications/VoiceBar.app");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("main completes model and data work before returning a hotkey repair failure", () => {
    const result = run([
      "bash",
      "-c",
      [
        'source "$1"',
        "parse_args() { :; }",
        "validate_args() { :; }",
        "print_plan() { :; }",
        "detect_install_type() { printf 'global-package\\n'; }",
        "voicebar_app_update_mode() { printf 'local-build\\n'; }",
        "ensure_command() { :; }",
        "update_package() { printf 'package\\n'; }",
        "update_voicebar_app() { printf 'app\\n'; }",
        "install_qwen3_model() { printf 'model\\n'; }",
        "sync_personal_data() { printf 'data\\n'; }",
        "repair_and_verify_voicebar_hotkey_path() { printf 'repair\\n'; return 1; }",
        "main",
      ].join("; "),
      "_",
      updateScript,
    ]);
    const stdout = text(result.stdout);

    expect(result.exitCode).not.toBe(0);
    expect(stdout).toContain("model");
    expect(stdout).toContain("data");
    expect(stdout.indexOf("model")).toBeLessThan(stdout.indexOf("repair"));
    expect(stdout.indexOf("data")).toBeLessThan(stdout.indexOf("repair"));
    expect(stdout).not.toContain("VoiceLayer update complete.");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("the model step uses `hf download`, not the retired huggingface-cli", () => {
    const tempRoot = fixtureRoot("voicelayer-update-hf-");
    const venvDir = fakeVenv(tempRoot, "hf", "huggingface-cli");
    const modelDir = join(tempRoot, "models", "qwen3-tts-4bit");
    mkdirSync(modelDir, { recursive: true });

    const result = run(["bash", updateScript, "--dry-run"], {
      HOME: tempRoot,
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout",
      VOICELAYER_UPDATE_VENV_DIR: venvDir,
      VOICELAYER_UPDATE_MODEL_DIR: modelDir,
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      `${venvDir}/bin/hf download ${QWEN3_MODEL_REPO} --local-dir ${join(dirname(modelDir), `.${basename(modelDir)}.partial`)}`,
    );
    expect(stdout).not.toContain("huggingface-cli download");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("the model step falls back to huggingface-cli only when hf is absent", () => {
    const tempRoot = fixtureRoot("voicelayer-update-hf-absent-");
    const venvDir = fakeVenv(tempRoot, "huggingface-cli");
    const modelDir = join(tempRoot, "models", "qwen3-tts-4bit");
    mkdirSync(modelDir, { recursive: true });

    const result = run(["bash", updateScript, "--dry-run"], {
      HOME: tempRoot,
      // No `hf` anywhere on this PATH; the real one lives in Homebrew.
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout",
      VOICELAYER_UPDATE_VENV_DIR: venvDir,
      VOICELAYER_UPDATE_MODEL_DIR: modelDir,
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain(
      `${venvDir}/bin/huggingface-cli download ${QWEN3_MODEL_REPO} --local-dir ${join(dirname(modelDir), `.${basename(modelDir)}.partial`)}`,
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("the model step is skipped when the model is already on disk", () => {
    const tempRoot = fixtureRoot("voicelayer-update-model-present-");
    const modelDir = populatedModelDir(tempRoot, "model-present");

    const result = run(["bash", updateScript, "--dry-run"], {
      HOME: tempRoot,
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout",
      VOICELAYER_UPDATE_VENV_DIR: fakeVenv(tempRoot, "hf"),
      VOICELAYER_UPDATE_MODEL_DIR: modelDir,
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("skipping the fetch");
    expect(stdout).toContain(modelDir);
    expect(stdout).not.toContain("hf download");
    expect(stdout).not.toContain("--local-dir");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("a model dir symlinked into the HF cache still counts as present", () => {
    // The 2026-09-05 rc=1 receipt: ~/.voicelayer/models/qwen3-tts-4bit is a
    // symlink into ~/.cache/huggingface, and `find <symlink>` never descends,
    // so the old presence probe re-downloaded a model that was already there.
    const tempRoot = fixtureRoot("voicelayer-update-model-link-");
    const cacheDir = populatedModelDir(tempRoot, "hf-cache-snapshot");
    const modelDir = join(tempRoot, "models", "qwen3-tts-4bit");
    mkdirSync(join(tempRoot, "models"), { recursive: true });
    symlinkSync(cacheDir, modelDir, "dir");

    const result = run(["bash", updateScript, "--dry-run"], {
      HOME: tempRoot,
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout",
      VOICELAYER_UPDATE_VENV_DIR: fakeVenv(tempRoot, "hf"),
      VOICELAYER_UPDATE_MODEL_DIR: modelDir,
    });
    const stdout = text(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("skipping the fetch");
    expect(stdout).not.toContain("hf download");
    expect(stdout).not.toContain("--local-dir");
  }, SUBPROCESS_TEST_TIMEOUT_MS);


  test.each(["custom_voice", "voice_design", "unknown", "malformed", "missing"])(
    "re-fetches a regular model directory with type %s using Base 0.6B",
    (modelType) => {
      const root = fixtureRoot("voicelayer-update-model-type-");
      const modelDir = populatedModelDir(root, "model");
      if (modelType === "missing") rmSync(join(modelDir, "config.json"));
      else writeFileSync(join(modelDir, "config.json"), modelType === "malformed" ? "{" : JSON.stringify({ tts_model_type: modelType }));
      const result = run(["bash", "-c", 'source "$1"; run_cmd() { print_command "$@"; }; install_qwen3_model', "_", updateScript], {
        HOME: root, VOICELAYER_UPDATE_MODEL_DIR: modelDir,
        VOICELAYER_UPDATE_DRY_RUN_COMMANDS: "1",
        VOICELAYER_UPDATE_VENV_DIR: fakeVenv(root, "hf", "python"),
      });
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout)).toContain(`hf download ${QWEN3_MODEL_REPO} --local-dir ${join(dirname(modelDir), `.${basename(modelDir)}.partial`)}`);
      expect(text(result.stdout)).not.toContain("CustomVoice-4bit");
    }, SUBPROCESS_TEST_TIMEOUT_MS,
  );

  test.each(["base", "base-no-weights", "linked-custom", "linked-base", "dangling-link"])(
    "never modifies a protected model path: %s",
    (kind) => {
      const root = fixtureRoot("voicelayer-update-model-protected-");
      const targetDir = populatedModelDir(root, "target");
      const originalConfig = JSON.stringify({ tts_model_type: kind === "linked-custom" ? "custom_voice" : "base", tts_model_size: "1b7", quantization: { bits: 4 } });
      writeFileSync(join(targetDir, "config.json"), originalConfig);
      const modelDir = kind.startsWith("linked") || kind === "dangling-link" ? join(root, "model-link") : targetDir;
      if (kind === "base-no-weights") rmSync(join(targetDir, "model.safetensors"));
      if (modelDir !== targetDir) symlinkSync(kind === "dangling-link" ? join(root, "absent") : targetDir, modelDir);
      const result = run(["bash", "-c", 'source "$1"; run_cmd() { print_command "$@"; }; run_qwen3_model_step; printf "MODEL_STEP_OK=%s\\n" "$QWEN3_MODEL_STEP_OK"', "_", updateScript], {
        HOME: root, VOICELAYER_UPDATE_MODEL_DIR: modelDir,
        VOICELAYER_UPDATE_VENV_DIR: fakeVenv(root, "hf", "python"),
      });
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout)).toContain("skipping the fetch");
      expect(text(result.stdout)).not.toContain("hf download");
      expect(text(result.stdout)).not.toContain("pip install");
      expect(text(result.stdout)).not.toContain("mkdir");
      if (kind === "linked-custom" || kind === "dangling-link") {
        expect(text(result.stdout)).toContain("MODEL_STEP_OK=1");
        expect(text(result.stdout) + text(result.stderr)).toContain("WARNING");
        expect(text(result.stdout) + text(result.stderr)).toContain("not a verified Base model");
      }
      expect(readFileSync(join(targetDir, "config.json"), "utf8")).toBe(originalConfig);
    }, SUBPROCESS_TEST_TIMEOUT_MS,
  );


  test.each(["fail", "missing-weights", "wrong-type", "swap-fail", "success"].flatMap(mode => [[mode, "existing"], [mode, "fresh"]]))(
    "stages and verifies downloads before swapping: %s (%s)",
    (mode, modelKind) => {
      const root = fixtureRoot("voicelayer-update-staged-");
      const modelDir = populatedModelDir(root, "model");
      const oldConfig = '{"tts_model_type":"custom_voice"}';
      writeFileSync(join(modelDir, "config.json"), oldConfig);
      writeFileSync(join(modelDir, "model.safetensors"), "custom-weights");
      if (modelKind === "fresh") rmSync(modelDir, { recursive: true });
      const venvDir = fakeVenv(root, "hf", "python");
      const stage = join(root, ".model.partial");
      const backup = join(root, ".model.old");
      mkdirSync(join(root, ".model.old-other"));
      mkdirSync(join(root, ".model.partial-other"));
      writeFileSync(join(venvDir, "bin", "hf"), `#!/usr/bin/env bash
printf 'attempt\n' >> "$HOME/attempts"
mkdir -p "$4"
printf '%s' '{"tts_model_type":"'"$FAKE_MODEL_TYPE"'"}' > "$4/config.json"
if [[ "$FAKE_HF_MODE" = fail ]]; then exit 1; fi
if [[ "$FAKE_HF_MODE" != missing-weights ]]; then printf base-weights > "$4/model.safetensors"; fi
exit 0
`);
      const env = {
        HOME: root, VOICELAYER_UPDATE_MODEL_DIR: modelDir,
        VOICELAYER_UPDATE_VENV_DIR: venvDir,
        FAKE_HF_MODE: mode, FAKE_MODEL_TYPE: mode === "wrong-type" ? "custom_voice" : "base",
        FAKE_STAGE: stage,
      };
      // Real filesystem operations inside scratch HOME, fake HF only; pip/venv
      // work is skipped. The updater main and resident lifecycle never run.
      const command = ["bash", "-c", `source "$1"; run_cmd() {
if [[ "$FAKE_HF_MODE" = swap-fail && "$1" = mv && "$2" = "$FAKE_STAGE" ]]; then return 1; fi
case "$1" in */hf|mkdir|mv|rm) "$@" ;; *) : ;; esac
}; install_qwen3_model`, "_", updateScript];
      const first = run(command, env);
      if (mode === "success") {
        expect(first.exitCode).toBe(0);
        expect(readFileSync(join(modelDir, "model.safetensors"), "utf8")).toBe("base-weights");
        expect(JSON.parse(readFileSync(join(modelDir, "config.json"), "utf8")).tts_model_type).toBe("base");
        expect(existsSync(stage)).toBe(false);
        expect(existsSync(backup)).toBe(false);
      } else {
        expect(first.exitCode).not.toBe(0);
        if (modelKind === "fresh") {
          expect(existsSync(modelDir)).toBe(false);
        } else {
          expect(readFileSync(join(modelDir, "config.json"), "utf8")).toBe(oldConfig);
          expect(readFileSync(join(modelDir, "model.safetensors"), "utf8")).toBe("custom-weights");
        }
        expect(existsSync(stage)).toBe(true);
      }
      const second = run(command, env);
      const attempts = readFileSync(join(root, "attempts"), "utf8").trim().split("\n");
      expect(attempts.length).toBe(mode === "success" ? 1 : 2);
      expect(second.exitCode === 0).toBe(mode === "success");
      expect(existsSync(join(root, ".model.old-other"))).toBe(true);
      expect(existsSync(join(root, ".model.partial-other"))).toBe(true);
    }, SUBPROCESS_TEST_TIMEOUT_MS,
  );


  test.each(["base", "custom", "backup-link", "target-link", "target-exists"])(
    "recovers an interrupted model swap without replacing owned paths: %s",
    (kind) => {
      const root = fixtureRoot("voicelayer-update-recover-");
      const modelDir = join(root, "model");
      const backup = join(root, ".model.old");
      const savedDir = populatedModelDir(root, kind === "backup-link" ? "saved" : ".model.old");
      const originalConfig = JSON.stringify({ tts_model_type: kind === "base" ? "base" : "custom_voice" });
      writeFileSync(join(savedDir, "config.json"), originalConfig);
      writeFileSync(join(savedDir, "model.safetensors"), "saved-weights");
      if (kind === "backup-link") symlinkSync(savedDir, backup);
      if (kind === "target-link") symlinkSync(join(root, "absent"), modelDir);
      if (kind === "target-exists") populatedModelDir(root, "model");
      const venvDir = fakeVenv(root, "hf", "python");
      writeFileSync(join(venvDir, "bin", "hf"), `#!/usr/bin/env bash
printf attempt >> "$HOME/attempts"
mkdir -p "$4"
printf '%s' '{"tts_model_type":"base"}' > "$4/config.json"
exit 1
`);
      const command = ["bash", "-c", `source "$1"; run_cmd() {
case "$1" in */hf|mkdir|mv|rm) "$@" ;; *) : ;; esac
}; install_qwen3_model`, "_", updateScript];
      const env = { HOME: root, VOICELAYER_UPDATE_MODEL_DIR: modelDir, VOICELAYER_UPDATE_VENV_DIR: venvDir };
      const result = run(command, env);
      if (kind === "base" || kind === "custom") {
        expect(text(result.stdout)).toContain("Restoring interrupted model swap");
        expect(readFileSync(join(modelDir, "config.json"), "utf8")).toBe(originalConfig);
        expect(readFileSync(join(modelDir, "model.safetensors"), "utf8")).toBe("saved-weights");
        expect(existsSync(backup)).toBe(false);
        expect(result.exitCode === 0).toBe(kind === "base");
        const second = run(command, env);
        expect(text(second.stdout)).not.toContain("Restoring interrupted model swap");
        expect(second.exitCode === 0).toBe(kind === "base");
        expect(existsSync(join(root, "attempts"))).toBe(kind === "custom");
      } else {
        expect(text(result.stdout)).not.toContain("Restoring interrupted model swap");
        expect(readFileSync(join(savedDir, "config.json"), "utf8")).toBe(originalConfig);
        expect(readFileSync(join(savedDir, "model.safetensors"), "utf8")).toBe("saved-weights");
        expect(existsSync(join(root, "attempts"))).toBe(false);
        if (kind === "backup-link") expect(readlinkSync(backup)).toBe(savedDir);
        if (kind === "target-link") expect(readlinkSync(modelDir)).toBe(join(root, "absent"));
        if (kind === "target-exists") expect(JSON.parse(readFileSync(join(modelDir, "config.json"), "utf8")).tts_model_type).toBe("base");
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS,
  );

  test("a failed model fetch is a red summary row, not an aborted restore", () => {
    const result = runFixtureUpdate("download");
    expect(result.exitCode).toBe(1);
    expect(text(result.stdout)).toContain("download\nrestore\nrepair");
    expect(text(result.stdout)).toContain("FAIL  qwen3 model: fetch failed");
    expect(text(result.stderr)).toContain("1 check(s) failed above.");
    const body = readFileSync(updateScript, "utf8");

    // install_qwen3_model returns non-zero instead of tripping errexit, and
    // main routes it through the wrapper that keeps the restore going.
    expect(body).toContain("run_qwen3_model_step");
    expect(body).toContain(
      'check_row "qwen3 model" "$QWEN3_MODEL_STEP_OK" "$QWEN3_MODEL_STEP_DETAIL"',
    );
    expect(body).not.toContain("\n    install_qwen3_model\n");
    expect(body).toContain(
      'err "Qwen3 model step failed; continuing with the personal-data and VoiceBar restore."',
    );
  });

  test("pins mlx-audio to the 0.4 release line for Qwen3", () => {
    const body = readFileSync(updateScript, "utf8");

    expect(body).toContain('MLX_AUDIO_VERSION_SPEC="${VOICELAYER_UPDATE_MLX_AUDIO_VERSION_SPEC:-mlx-audio>=0.4,<0.5}"');
    expect(body).toContain('"$MLX_AUDIO_VERSION_SPEC" huggingface_hub');
    expect(body).not.toContain("pip install mlx-audio huggingface_hub");
  });
});
