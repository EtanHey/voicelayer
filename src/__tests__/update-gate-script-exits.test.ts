import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CHILD_TIMEOUT_MS = 15_000;
const scriptTest = (name: string, body: () => void, timeout = CHILD_TIMEOUT_MS + 5_000) => test(name, body, timeout);

// Full-script cases must leave room around the fixture's 15-second child bound
// for EXIT restoration, as the other 20-second cases below already do.
// Complete scripts, with only absolute host paths relocated. The entire PATH is
// fixture-owned: no host app, brew, launchctl, process discovery or audio access.
function fixture(script: string, fault = "", managed = true, qa = false) {
  const root = mkdtempSync(join(process.env.VOICELAYER_TEST_RUN_ROOT!, "script-exit-"));
  const bin = join(root, "bin"), app = join(root, "Applications/VoiceBar.app");
  const original = qa ? join(root, "qa.noindex/VoiceBarQA.app") : app;
  for (const dir of [bin, app, original, join(root, "scripts/lib"), join(root, "flow-bar"), join(root, "launchd"), join(root, "home")])
    mkdirSync(dir, { recursive: true });
  for (const tool of ["bash", "cat", "chmod", "cp", "dirname", "basename", "id", "mkdir", "awk", "sort", "uniq", "tr", "sed", "grep", "date", "env", "wc", "paste", "head", "tail", "readlink", "seq", "mv", "rm", "mktemp", "rmdir"])
    symlinkSync(Bun.which(tool)!, join(bin, tool));
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const relocate = (source: string) => {
    mkdirSync(join(root, source, ".."), { recursive: true });
    writeFileSync(join(root, source), readFileSync(source, "utf8").replaceAll("/usr/libexec/PlistBuddy", join(bin, "PlistBuddy")).replaceAll("/Applications", join(root, "Applications"))
      .replaceAll("/Library/LaunchAgents /Library/LaunchDaemons", `${root}/system-agents ${root}/system-daemons`), { mode: 0o755 });
  };
  for (const file of ["scripts/lib/update-gate.sh", "scripts/lib/noindex-path.sh", "scripts/lib/voicebar-launchagent.sh", "scripts/lib/voicebar-bundle-identity.sh", "scripts/lib/brew-cask-sync.sh", "scripts/install-voicebar-autostart.sh", "scripts/voicelayer-dedupe-voicebar.sh", script]) relocate(file);
  for (const bundle of new Set([app, original])) {
    mkdirSync(join(bundle, "Contents"));
    writeFileSync(join(bundle, "Contents/Info.plist"), "fixture");
  }
  stub("PlistBuddy", "echo com.voicelayer.voicebar");
  copyFileSync("launchd/com.voicelayer.voicebar.plist", join(root, "launchd/com.voicelayer.voicebar.plist"));
  writeFileSync(join(root, "running"), "101\n");
  writeFileSync(join(root, "calls"), "");
  stub("pgrep", '[[ -s "$TEST_ROOT/running" ]] || exit 1; if [[ "$1" == -x || "$1" == -U ]]; then cat "$TEST_ROOT/running"; elif [[ "$1" == -afl ]]; then printf "101 %s/Contents/MacOS/VoiceBar\\n" "$TEST_ORIGINAL_APP"; else exit 1; fi');
  stub("ps", '[[ -s "$TEST_ROOT/running" ]] || exit 0; if [[ "$1" == -p ]]; then app="$TEST_ORIGINAL_APP"; [[ ! -f "$TEST_ROOT/started-app" ]] || app="$(cat "$TEST_ROOT/started-app")"; printf "%s/Contents/MacOS/VoiceBar\\n" "$app"; else printf "101 1 %s/Contents/MacOS/VoiceBar\\n" "$TEST_ORIGINAL_APP"; fi');
  stub("launchctl", 'echo "launchctl $*" >> "$TEST_ROOT/calls"; case "$1" in list|print) [[ ( "$TEST_MANAGED" == 1 || -f "$TEST_ROOT/bootstrapped" ) && ! -f "$TEST_ROOT/unloaded" ]] || exit 113; if [[ -s "$TEST_ROOT/running" ]]; then echo "state = running"; echo "pid = $(cat "$TEST_ROOT/running")"; fi;; bootout) : > "$TEST_ROOT/unloaded";; bootstrap) /bin/rm -f "$TEST_ROOT/unloaded"; : > "$TEST_ROOT/bootstrapped"; if [[ "$TEST_FAULT" != kickstart ]]; then echo 202 > "$TEST_ROOT/running"; echo "$TEST_APP" > "$TEST_ROOT/started-app"; fi;; kickstart) [[ "$TEST_FAULT" != kickstart ]] || exit 45; echo 202 > "$TEST_ROOT/running"; echo "$TEST_APP" > "$TEST_ROOT/started-app";; *) exit 0;; esac');
  stub("open", 'echo "open $*" >> "$TEST_ROOT/calls"; app="$1"; [[ "$app" != -a ]] || app="$TEST_APP"; [[ -d "$app" ]] || exit 1; echo 202 > "$TEST_ROOT/running"');
  stub("bun", `if [[ "$1" == */src/update-gate-installer.ts ]]; then
    if [[ "$2" == --validate ]]; then echo validate >> "$TEST_ROOT/calls"; [[ "$TEST_FAULT" != validate ]]; exit; fi
    echo gate-quit >> "$TEST_ROOT/calls"; : > "$TEST_ROOT/running"
    export VOICELAYER_INSTALL_OPERATION=fixture TEST_GATE_CHILD_PID=$$
    echo "gate-child $$" >> "$TEST_ROOT/calls"; shift; exec "$@"
  fi
  echo "bun $*" >> "$TEST_ROOT/calls"`);
  stub("git", `case "$*" in
    *rev-parse*--git-common-dir*|*rev-parse*--absolute-git-dir*) echo "$TEST_ROOT/.git";;
    *rev-parse*--show-toplevel*) echo "$TEST_ROOT";;
    *rev-parse*) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;;
    *symbolic-ref*) echo fixture;;
    *branch.fixture.remote) echo origin;;
    *branch.fixture.merge) echo refs/heads/fixture;;
    *branch*) echo fixture;;
  esac`);
  stub("swift", 'echo compiler >> "$TEST_ROOT/calls"; exit 42');
  stub("sleep", ':');
  for (const tool of ["pkill", "brew", "osascript", "lsof", "xattr", "mdfind", "find", "plutil", "defaults", "codesign", "python3"]) stub(tool, `echo "${tool} $*" >> "$TEST_ROOT/calls"
    case "${tool}" in
      pkill) echo forbidden-force-stop >&2; exit 99;;
      mdfind) printf '%s\\n' "$TEST_APP" "$TEST_ORIGINAL_APP";;
      codesign) echo 'Authority=Developer ID Application: Fixture' >&2; echo 'TeamIdentifier=PPN23G925Y' >&2;;
      defaults) echo com.voicelayer.voicebar;;
      plutil) [[ "$TEST_FAULT" != plist ]];;
      *) exit 0;;
    esac`);
  if (script === "flow-bar/build-app.sh") {
    mkdirSync(join(root, "flow-bar/bundle"), { recursive: true });
    mkdirSync(join(root, "src"));
    for (const file of ["package.json", "bun.lock", "flow-bar/bundle/Info.plist", "flow-bar/bundle/VoiceBar.entitlements",
      "scripts/install-voicebar-f5-hidutil.sh", "scripts/apply-voicebar-f5-hidutil.sh", "launchd/com.voicelayer.f5-to-f18-hidutil.plist"])
      copyFileSync(file, join(root, file));
    relocate("launchd/install.sh");
    for (const check of ["check-voicebar-qa-free.sh", "check-voicebar-test-free.sh", "check-voicebar-python-cache-free.sh"])
      writeFileSync(join(root, "scripts", check), '#!/bin/bash\necho bundle-check >> "$TEST_ROOT/calls"\n', { mode: 0o755 });
    if (["build-success", "actool-failure"].includes(fault)) stub("swift", `
      echo compiler >> "$TEST_ROOT/calls"
      mkdir -p "$TEST_ROOT/built"
      echo fixture > "$TEST_ROOT/built/VoiceBar"
      echo player-fixture > "$TEST_ROOT/built/VoiceLayerReadPlayer"
      chmod +x "$TEST_ROOT/built/VoiceLayerReadPlayer"
      [[ "$*" != *--show-bin-path* ]] || echo "$TEST_ROOT/built"`);
    stub("bun", readFileSync(join(bin, "bun"), "utf8") + `
      if [[ "$1" == install ]]; then
        [[ "$4" == --cwd && "$5" == "$TEST_ROOT"/Applications/.voicebar-build.*/VoiceBar.app/Contents/Resources ]] || exit 91
        mkdir -p "$5/node_modules/zod" "$5/node_modules/@modelcontextprotocol/sdk"
        echo fixture > "$5/node_modules/fixture.dylib"
        echo "$5" > "$TEST_ROOT/install-root"
      elif [[ "$1" == -e ]]; then echo 1.0.0; fi`);
    // Exercise the real directory swap only for the isolated resident fixture.
    stub("python3", `if [[ "$1" == - && "$2" == "$TEST_ROOT"/Applications/.voicebar-build.*/VoiceBar.app/Contents && "$3" == "$TEST_APP/Contents" ]]; then
      exec /usr/bin/python3 "$@"
    fi`);
    stub("find", `if [[ "$TEST_FAULT" == actool-failure && "$1" == "$TEST_APP" && "$2" == -mindepth ]]; then
      /bin/rm -rf "$TEST_APP/Contents"
    elif [[ "$*" == *-print0* ]]; then printf "%s\\0" "$1/fixture.dylib"; fi`);
    stub("file", "echo Mach-O");
    // build-app.sh compiles flow-bar/Symbols with actool; the fixture's actool writes the catalog it would.
    stub("xcrun", `echo "xcrun $*" >> "$TEST_ROOT/calls"
      [[ "$1" == actool ]] || exit 1 # no notary profile in the fixture
      [[ "$TEST_FAULT" != actool-failure ]] || exit 42
      while [[ $# -gt 0 ]]; do [[ "$1" == --compile ]] && { mkdir -p "$2"; echo fixture > "$2/Assets.car"; }; shift; done`);
    stub("security", 'echo "$VOICEBAR_CODESIGN_IDENTITY"');
    stub("codesign", `echo "codesign $*" >> "$TEST_ROOT/calls"
      printf '%s\\n' "Authority=$VOICEBAR_CODESIGN_IDENTITY" 'Authority=Developer ID Certification Authority' 'Authority=Apple Root CA' 'TeamIdentifier=PPN23G925Y' >&2`);
    for (const tool of ["ditto", "rsync", "spctl"]) stub(tool, `echo "${tool} $*" >> "$TEST_ROOT/calls"`);
  }
  // Non-compiler callers use a fake build that can fail, signal its parent or
  // reopen VoiceBar. The build caller itself always runs the complete real file.
  if (script !== "flow-bar/build-app.sh") writeFileSync(join(root, "flow-bar/build-app.sh"), `#!/bin/bash
    echo build >> "$TEST_ROOT/calls"
    case "$TEST_FAULT" in build) exit 42;; signal) /bin/kill -TERM "$PPID"; exit 42;; signal-self) echo "signal-verify $TEST_GATE_CHILD_PID" >> "$TEST_ROOT/calls"; /bin/kill -TERM "$TEST_GATE_CHILD_PID"; exit 0;; esac
    if [[ "\${TEST_UPDATE:-0}" != 1 ]]; then source "$TEST_ROOT/scripts/lib/voicebar-launchagent.sh"; voicebar_start_launchd "$TEST_APP"; fi
  `, { mode: 0o755 });
  const env = { ...process.env, HOME: join(root, "home"), PATH: bin, TEST_ROOT: root, TEST_APP: app,
    VOICEBAR_LAUNCH_WAIT_ATTEMPTS: "2", TEST_ORIGINAL_APP: original, TEST_MANAGED: managed ? "1" : "0", TEST_FAULT: fault,
    VOICELAYER_INSTALL_OPERATION: "", VOICEBAR_CODESIGN_IDENTITY: "Developer ID Application: Fixture (PPN23G925Y)", VOICELAYER_TEST_BUN_CANDIDATES: join(bin, "bun"),
    VOICELAYER_VERIFY_CHANGED_FILES_FILE: join(root, "changed"), VOICEBAR_LEGACY_LOG_DIR: join(root, "legacy"),
    PLIST_BUDDY: join(bin, "PlistBuddy"), VOICEBAR_PLIST_BUDDY: join(bin, "PlistBuddy"), VOICELAYER_VERIFY_SKIP_BUILD: fault === "skip-build" ? "1" : "0", VOICELAYER_VERIFY_REPO_ROOT: "", VOICEBAR_TEST_BREW_CASK_REGISTERED: "0" };
  writeFileSync(join(root, "changed"), "flow-bar/example.swift\n");
  if (script === "scripts/voicelayer-update.sh") {
    mkdirSync(join(root, ".git"));
    for (const helper of ["install-voicebar-f5-hidutil.sh", "verify-voicebar-hotkey-health.sh"])
      writeFileSync(join(root, "scripts", helper), '#!/bin/bash\necho postflight >> "$TEST_ROOT/calls"\n[[ ! -s "$TEST_ROOT/running" ]]\n', { mode: 0o755 });
    Object.assign(env, { TEST_UPDATE: "1", VOICELAYER_UPDATE_TARGET_SHA: "", BREW_CASK_SYNC_BREW_BIN: join(bin, "brew"),
      BREW_CASK_SYNC_TEST_APP_VERSION: "1.0.0", BREW_CASK_SYNC_TEST_CASK_VERSION: "1.0.0",
      BREW_CASK_SYNC_TEST_OFFERED_VERSION: "1.0.0", BREW_CASK_SYNC_TEST_FORMULA_VERSION: "",
      VOICELAYER_UPDATE_TEST_INSTALL_TYPE: "git-checkout", VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED: "0" });
  }
  const run = (args: string[] = [], viaSymlink = false, operation = "") => {
    const entryRoot = viaSymlink ? `${root}-link` : root;
    if (viaSymlink) symlinkSync(root, entryRoot);
    const child = Bun.spawnSync(["/bin/bash", join(entryRoot, script), ...args], { env: { ...process.env, ...env, VOICELAYER_INSTALL_OPERATION: operation }, cwd: root,
      stdin: new TextEncoder().encode("y\ny\n"), stdout: "pipe", stderr: "pipe", timeout: CHILD_TIMEOUT_MS });
    return { exit: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString(),
      running: readFileSync(join(root, "running"), "utf8").trim(), calls: readFileSync(join(root, "calls"), "utf8") };
  };
  return { run, root, app, original };
}

for (const managed of [false, true]) for (const fault of ["", "build", "validate", "kickstart", "signal", "skip-build"])
  scriptTest(`real verify restores owner on ${fault || "success"}, launchd=${managed}`, () => {
    const result = fixture("scripts/voicelayer-verify.sh", fault, managed).run();
    expect(result.calls).toContain("gate-quit");

    expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ running: fault === "kickstart" ? "" : "202" });
    if (fault === "build" || fault === "signal") expect(result.calls).toContain("build");
    if (["build", "validate", "signal"].includes(fault)) expect(result.exit).not.toBe(0);
    else if (fault !== "kickstart") expect(result.exit).toBe(0);
    if (fault === "skip-build") expect(result.calls).not.toContain("build\n");
    if (!fault) expect(result.calls).not.toContain("launchctl kickstart -k");
    if (fault === "kickstart") { expect(result.exit).not.toBe(0); expect(result.calls).not.toContain("open "); }
  }, 20000);

for (const managed of [false, true]) for (const fault of ["build", "validate", "signal-self"])
  scriptTest(`symlink verify restores owner on ${fault}, launchd=${managed}`, () => {
    const result = fixture("scripts/voicelayer-verify.sh", fault, managed).run([], true);
    expect(result.calls).toContain("gate-quit");
    expect(result.exit).toBe(fault === "build" ? 42 : fault === "validate" ? 1 : 143);
    if (fault === "signal-self") {
      const childPid = result.calls.match(/^gate-child (\d+)$/m)?.[1];
      expect(childPid).toBeDefined();
      expect(result.calls).toContain(`signal-verify ${childPid}\n`);
    }
    expect({ running: result.running, err: result.err }).toMatchObject({ running: "202" });
    expect(result.calls).toMatch(/launchctl (kickstart|bootstrap) /);
    expect(result.calls).not.toContain("launchctl kickstart -k");
  }, 20000);

for (const [script, args] of [
  ["flow-bar/build-app.sh", []],
  ["scripts/install-voicebar-autostart.sh", []],
  ["scripts/voicelayer-dedupe-voicebar.sh", ["--apply"]],
  ["scripts/voicelayer-update.sh", ["--no-stop"]],
  ["launchd/install.sh", []],
] satisfies [string, string[]][]) scriptTest(`symlink gate caller restores after validation failure: ${script}`, () => {
  const result = fixture(script, "validate").run(args, true);
  expect(result.calls).toContain("gate-quit");
  expect({ exit: result.exit, running: result.running, err: result.err }).toMatchObject({ exit: 1, running: "202" });
});

for (const args of [[], ["--preserve-load-state"]]) for (const fault of ["", "plist"])
  scriptTest(`real autostart ${args.join(" ") || "default"} restores on ${fault || "success"}`, () => {
    const result = fixture("scripts/install-voicebar-autostart.sh", fault).run(args);
    expect(result.calls).toContain("gate-quit");
  expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ running: "202" });
    expect(result.exit).toBe(fault ? 1 : 0);
  });

for (const noStop of [true, false]) scriptTest(`real dedupe apply restores owner, no-stop=${noStop}`, () => {
  const result = fixture("scripts/voicelayer-dedupe-voicebar.sh").run(["--apply", ...(noStop ? ["--no-stop"] : [])]);
  expect(result.calls).toContain("gate-quit");
  expect(result.calls).not.toContain("pkill ");
  expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ running: "202" }); expect(result.exit).toBe(0);
});

scriptTest("real resident-target build restores the original QA bundle after compiler failure", () => {
  const f = fixture("flow-bar/build-app.sh", "", false, true), result = f.run();
  expect(result.calls).toContain("gate-quit");
  expect(result.calls).toContain("compiler");
  expect(result.exit).toBe(42); expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ running: "202" });
  expect(result.calls).toContain(`open ${f.original}`);
  expect(result.out).toContain("Leaving the running VoiceBar instance alone");
});

for (const fault of ["", "build", "validate"]) scriptTest(`real update --no-stop restores owner on ${fault || "success"}`, () => {
  const result = fixture("scripts/voicelayer-update.sh", fault).run(["--no-stop"]);
  expect(result.calls).toContain("gate-quit");
  expect({ exit: result.exit, err: result.err, running: result.running, out: result.out }).toMatchObject({ running: "202", exit: fault === "build" ? 42 : fault ? 1 : 0 });
  if (fault === "skip-build") expect(result.calls).not.toContain("build\n");
    if (!fault) expect(result.calls).toContain("postflight");
});

for (const fault of ["", "validate"]) scriptTest(`real retired-agent cleanup restores owner on ${fault || "success"}`, () => {
  const result = fixture("launchd/install.sh", fault).run();
  expect(result.calls).toContain("gate-quit");
  expect({ running: result.running, exit: result.exit, err: result.err }).toMatchObject({ running: "202", exit: fault ? 1 : 0 });
});

scriptTest("dedupe restores the verified canonical bundle when the original QA bundle moves to backup", () => {
  const f = fixture("scripts/voicelayer-dedupe-voicebar.sh", "", false, true), result = f.run(["--apply", "--no-stop"]);
  expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ exit: 0, running: "202" });
  expect(result.calls).toMatch(/launchctl (kickstart|bootstrap) /);
    expect(result.calls).not.toContain("launchctl kickstart -k");
  expect(result.calls).not.toContain(`open ${f.original}`);
}, 20000);

scriptTest("recovery does not start a VoiceBar that was dormant before preserve-load-state", () => {
  const f = fixture("scripts/install-voicebar-autostart.sh");
  writeFileSync(join(f.root, "running"), "");
  const result = f.run(["--preserve-load-state"]);
  expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ exit: 0, running: "" });
  expect(result.calls).not.toContain("open ");
  expect(result.calls).not.toContain("launchctl kickstart");
});

scriptTest("update --no-stop restores the verified canonical bundle after nested dedupe moves the original QA bundle", () => {
  const f = fixture("scripts/voicelayer-update.sh", "", false, true), result = f.run(["--no-stop"]);
  expect({ exit: result.exit, err: result.err, running: result.running }).toMatchObject({ exit: 0, running: "202" });
  expect(result.calls).toMatch(/launchctl (kickstart|bootstrap) /);
    expect(result.calls).not.toContain("launchctl kickstart -k");
  expect(result.calls).not.toContain(`open ${f.original}`);
});

scriptTest("actool failure leaves the existing bundle and its running process untouched", () => {
  const f = fixture("flow-bar/build-app.sh", "actool-failure");
  const sentinel = join(f.app, "Contents/original");
  writeFileSync(sentinel, "original bundle");
  const result = f.run();
  expect(result.calls).toContain("xcrun actool ");
  expect(result.exit).toBe(1);
  expect(result.err).toContain("with xcrun actool failed");
  expect({
    quit: result.calls.includes("gate-quit"),
    running: result.running,
    original: existsSync(sentinel) ? readFileSync(sentinel, "utf8") : null,
  }).toEqual({ quit: false, running: "101", original: "original bundle" });
  expect(readdirSync(join(f.root, ".build.noindex"))).toEqual([]);
}, 20000);

scriptTest("real resident-target build success restores the original QA bundle after the gate quit", () => {
  const f = fixture("flow-bar/build-app.sh", "build-success", false, true), result = f.run();
  expect(result.calls).toContain("gate-quit");
  expect(result.calls).toContain("validate");
  expect(result.calls).toContain("compiler");
  expect({ exit: result.exit, err: result.err, out: result.out }).toMatchObject({ exit: 0 });
  expect(result.out).toContain(`[build-app] Done: ${f.app}`);
  expect(result.calls.match(/^xcrun actool /gm)).toHaveLength(1);
  expect(readFileSync(join(f.app, "Contents/Resources/Assets.car"), "utf8")).toBe("fixture\n");
  const player = join(f.app, "Contents/MacOS/VoiceLayerReadPlayer");
  expect(readFileSync(player, "utf8")).toBe("player-fixture\n");
  const resources = readFileSync(join(f.root, "install-root"), "utf8").trim();
  const stagedPlayer = join(resources, "../MacOS/VoiceLayerReadPlayer");
  expect(result.calls).toContain(`codesign --force --options runtime --timestamp --sign Developer ID Application: Fixture (PPN23G925Y) ${stagedPlayer}`);
  expect(readdirSync(join(f.root, ".build.noindex"))).toEqual([]);
  expect(result.out).toContain("the original bundle is restored on exit if the gate quit it");
  expect(result.running).toBe("202");
  expect(result.calls.split("\n").filter(line => line.startsWith("open "))).toEqual([`open ${f.original}`]);
  expect(result.calls).not.toContain("launchctl kickstart");
}, 20000);

for (const args of [["--help"], ["--unknown"], ["--reload", "--no-start"], []])
  scriptTest(`R1 unvalidated bootstrap cannot enable autostart: ${args.join(" ") || "validation fault"}`, () => {
    const result = fixture("scripts/install-voicebar-autostart.sh", "validate").run(args, false, '{"source":"supervised-bootstrap"}');
    expect(result.calls).not.toContain("launchctl enable");
    expect(result.exit).toBe(args[0] === "--help" ? 0 : args.length ? 2 : 1);
  });

scriptTest("R1 validated bootstrap enables VoiceBar only after validation", () => {
  const result = fixture("scripts/install-voicebar-autostart.sh").run([], false, '{"source":"supervised-bootstrap"}');
  expect(result.exit).toBe(0);
  const calls = result.calls.split("\n");
  const validate = calls.indexOf("validate");
  expect(validate).toBeGreaterThanOrEqual(0);
  expect(calls.findIndex(line => line.startsWith("launchctl enable "))).toBeGreaterThan(validate);
  expect(calls.findIndex(line => /^launchctl enable .*\/com\.voicelayer\.voicebar$/.test(line))).toBeGreaterThan(validate);
  expect(result.calls).not.toMatch(/launchctl enable .*mcp-daemon/);
});
