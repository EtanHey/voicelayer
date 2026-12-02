import { stubInstallerTransport } from "./setup/installer-transport";
import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";

// Functional subprocess cases need scheduling room on shared hosts (subprocess fixtures exceeded the 5 s
// budget on the shared M4). The E2E gate retains its 900 s outer deadline.
const SUBPROCESS_TEST_TIMEOUT_MS = 30_000;

const repoRoot = join(import.meta.dir, "..", "..");
const retiredDaemonPlist = join(
  repoRoot,
  "launchd",
  "com.voicelayer.mcp-daemon.plist",
);
const installScript = readFileSync(
  join(repoRoot, "launchd", "install.sh"),
  "utf-8",
);
const buildScript = readFileSync(
  join(repoRoot, "flow-bar", "build-app.sh"),
  "utf-8",
);
const voicebarAutostartScript = readFileSync(
  join(repoRoot, "scripts", "install-voicebar-autostart.sh"),
  "utf-8",
);
const voicebarAutostartScriptPath = join(
  repoRoot,
  "scripts",
  "install-voicebar-autostart.sh",
);
const fixtureRoots = new Set<string>();

function fixtureHome(prefix: string): string {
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

describe("MCP daemon LaunchAgent install contract", () => {
  test("retires the daemon LaunchAgent plist from the repo", () => {
    expect(existsSync(retiredDaemonPlist)).toBe(false);
  });

  test("installer removes the retired daemon LaunchAgent instead of installing it", () => {
    expect(installScript).toContain('LABEL="com.voicelayer.mcp-daemon"');
    expect(installScript).toContain("Retiring %s");
    expect(installScript).toContain('launchctl bootout "gui/$(id -u)/$LABEL"');
    expect(installScript).toContain('rm -f "$PLIST_DST"');
    expect(installScript).not.toContain("launchctl bootstrap");
    expect(installScript).not.toContain("plutil -lint");
  });

  test("repo no longer ships the retired golems TTS daemon LaunchAgent template", () => {
    expect(existsSync(join(repoRoot, "com.golems.tts-daemon.plist"))).toBe(false);
  });

  test("installer boots out and removes both retired LaunchAgents, idempotently", () => {
    const tempHome = fixtureHome("launchd-install-retire-");
    const binDir = join(tempHome, "bin");
    const agents = join(tempHome, "Library", "LaunchAgents");
    const launchctlLog = join(tempHome, "launchctl.log");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(binDir, "launchctl"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$VOICEBAR_TEST_LAUNCHCTL_LOG"\nexit 3\n',
      { mode: 0o755 },
    );
    const retired = ["com.voicelayer.mcp-daemon", "com.golems.tts-daemon"];
    const kept = "com.voicelayer.voicebar.plist";
    for (const label of retired) {
      writeFileSync(join(agents, `${label}.plist`), "<plist/>\n");
    }
    writeFileSync(join(agents, kept), "<plist/>\n");
    const env = {
      ...process.env,
      HOME: tempHome,
      ...stubInstallerTransport(tempHome, `${binDir}:${process.env.PATH ?? ""}`),
      VOICEBAR_TEST_LAUNCHCTL_LOG: launchctlLog,
    };

    // A second run with nothing left to retire must also succeed.
    for (const run of [1, 2]) {
      const result = Bun.spawnSync(
        ["bash", join(repoRoot, "launchd", "install.sh")],
        { cwd: repoRoot, stdout: "pipe", stderr: "pipe", env },
      );
      expect(result.exitCode).toBe(0);
      const stdout = result.stdout.toString();
      expect(stdout).toContain("com.golems.tts-daemon");
      expect(stdout).toContain("Retired. VoiceBar.app now owns the MCP daemon child process.");
      expect(stdout).toContain("VoiceBar.app now owns the clone TTS daemon on port 8880");
      for (const label of retired) {
        expect(existsSync(join(agents, `${label}.plist`))).toBe(false);
      }
      expect(existsSync(join(agents, kept))).toBe(true);
      const calls = readFileSync(launchctlLog, "utf-8").trim().split("\n");
      expect(calls).toHaveLength(2 * run);
      for (const label of retired) {
        expect(calls.filter((c) => /^bootout gui\/\d+\//.test(c) && c.endsWith(`/${label}`))).toHaveLength(run);
      }
      expect(calls.join("\n")).not.toMatch(/bootstrap|load|kickstart/);
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("installer leaves the disable flag under explicit caller control", () => {
    expect(installScript).toContain("/tmp/.voicelayer-daemon-disabled");
    expect(installScript).not.toContain('rm -f "$DAEMON_DISABLE_FLAG"');
    expect(installScript).not.toContain(
      'printf "disabled\\n" > "$DAEMON_DISABLE_FLAG"',
    );
  });

  test("VoiceBar rebuild does not install the retired daemon LaunchAgent", () => {
    expect(buildScript).toContain("launchd/install.sh");
    expect(buildScript).toContain("Retiring MCP daemon LaunchAgent");
    expect(buildScript).not.toContain("VOICEBAR_FORCE_LAUNCHD_INSTALL");
  });

  test("VoiceBar build script stores at most one app backup outside /Applications", () => {
    expect(buildScript).not.toContain("/Applications/VoiceBar.backup-");
    expect(buildScript).not.toMatch(
      /\/Applications\/[^"\n]*VoiceBar\.backup-.*\.app/,
    );
    expect(buildScript).toContain(
      'VOICEBAR_BACKUP_DIR="${VOICEBAR_BACKUP_DIR:-$HOME/Library/Application Support/VoiceBar/Backups}"',
    );
    expect(buildScript).toContain('mkdir -p "$VOICEBAR_BACKUP_DIR"');
    expect(buildScript).toContain('find "$VOICEBAR_BACKUP_DIR"');
  });

  test("VoiceBar autostart installer can reload a repaired loaded definition immediately", () => {
    expect(voicebarAutostartScript).toContain("--reload");
    expect(voicebarAutostartScript).toContain(
      'launchctl bootout "$DOMAIN/$LABEL"',
    );
    expect(voicebarAutostartScript).toContain(
      'launchctl bootstrap "$DOMAIN" "$PLIST_DST"',
    );
    expect(
      voicebarAutostartScript.indexOf('launchctl bootout "$DOMAIN/$LABEL"'),
    ).toBeLessThan(
      voicebarAutostartScript.lastIndexOf(
        'launchctl bootstrap "$DOMAIN" "$PLIST_DST"',
      ),
    );
  });

  test("VoiceBar autostart no-start unloads a loaded job and tolerates a concurrent unload", () => {
    const tempHome = fixtureHome("voicebar-autostart-reload-");
    const binDir = join(tempHome, "bin");
    const launchctlLog = join(tempHome, "launchctl.log");
    const launchctlState = join(tempHome, "launchctl.state");
    const launchctlStub = join(binDir, "launchctl");
    const plutilStub = join(binDir, "plutil");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      launchctlStub,
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$*" >> "$VOICEBAR_TEST_LAUNCHCTL_LOG"',
        'state="$(cat "$VOICEBAR_TEST_LAUNCHCTL_STATE" 2>/dev/null || printf loaded)"',
        'if [[ "$1" == "print" ]]; then',
        '  [[ "$state" == "loaded" ]]',
        "  exit",
        "fi",
        'if [[ "$1" == "bootout" ]]; then',
        '  printf "unloaded\\n" > "$VOICEBAR_TEST_LAUNCHCTL_STATE"',
        "  exit 3",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(launchctlStub, 0o755);
    writeFileSync(plutilStub, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(plutilStub, 0o755);
    writeFileSync(launchctlState, "loaded\n");

    const result = Bun.spawnSync(
      ["bash", voicebarAutostartScriptPath, "--no-start"],
      {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: tempHome,
          ...stubInstallerTransport(tempHome, `${binDir}:${process.env.PATH ?? ""}`),
          VOICEBAR_APP_PATH: join(tempHome, "absent-fixture.app"),
          VOICEBAR_LEGACY_LOG_DIR: tempHome,
          VOICEBAR_TEST_LAUNCHCTL_LOG: launchctlLog,
          VOICEBAR_TEST_LAUNCHCTL_STATE: launchctlState,
        },
      },
    );

    expect(result.exitCode).toBe(0);
    const launchctlCalls = readFileSync(launchctlLog, "utf-8");
    expect(launchctlCalls).toContain("bootout gui/");
    expect(launchctlCalls).not.toContain("bootstrap gui/");
    expect(launchctlCalls).not.toContain("kickstart gui/");
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("VoiceBar autostart reload waits for asynchronous bootout before bootstrap", () => {
    const tempHome = fixtureHome("voicebar-autostart-wait-");
    const binDir = join(tempHome, "bin");
    const launchctlLog = join(tempHome, "launchctl.log");
    const launchctlState = join(tempHome, "launchctl.state");
    const launchctlCount = join(tempHome, "launchctl.count");
    const launchctlStub = join(binDir, "launchctl");
    const plutilStub = join(binDir, "plutil");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      launchctlStub,
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$*" >> "$VOICEBAR_TEST_LAUNCHCTL_LOG"',
        'state="$(cat "$VOICEBAR_TEST_LAUNCHCTL_STATE" 2>/dev/null || printf loaded)"',
        'if [[ "$1" == "print" ]]; then',
        '  [[ "$state" == "running" ]] && { printf "state = running\\npid = 222\\n"; exit 0; }',
        '  [[ "$state" == "loaded" ]] && exit 0',
        '  if [[ "$state" == "draining" ]]; then',
        '    count="$(cat "$VOICEBAR_TEST_LAUNCHCTL_COUNT" 2>/dev/null || printf 0)"',
        '    count=$((count + 1))',
        '    printf "%s\\n" "$count" > "$VOICEBAR_TEST_LAUNCHCTL_COUNT"',
        '    if [[ "$count" -lt 3 ]]; then exit 0; fi',
        '    printf "unloaded\\n" > "$VOICEBAR_TEST_LAUNCHCTL_STATE"',
        "  fi",
        "  exit 1",
        "fi",
        'if [[ "$1" == "bootout" ]]; then',
        '  printf "draining\\n" > "$VOICEBAR_TEST_LAUNCHCTL_STATE"',
        "  exit 0",
        "fi",
        'if [[ "$1" == "bootstrap" ]]; then printf "running\\n" > "$VOICEBAR_TEST_LAUNCHCTL_STATE"; fi',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(launchctlStub, 0o755);
    writeFileSync(plutilStub, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(plutilStub, 0o755);
    for (const [name, body] of [["pgrep", "echo 222"], ["ps", `echo "${tempHome}/absent-fixture.app/Contents/MacOS/VoiceBar"`]]) {
      writeFileSync(join(binDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    }
    writeFileSync(launchctlState, "loaded\n");

    const result = Bun.spawnSync(
      ["bash", voicebarAutostartScriptPath, "--reload"],
      {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: tempHome,
          ...stubInstallerTransport(tempHome, `${binDir}:${process.env.PATH ?? ""}`),
          VOICEBAR_APP_PATH: join(tempHome, "absent-fixture.app"),
          VOICEBAR_LEGACY_LOG_DIR: tempHome,
          VOICEBAR_TEST_LAUNCHCTL_LOG: launchctlLog,
          VOICEBAR_TEST_LAUNCHCTL_STATE: launchctlState,
          VOICEBAR_TEST_LAUNCHCTL_COUNT: launchctlCount,
        },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(launchctlCount, "utf8").trim()).toBe("3");
    const launchctlCalls = readFileSync(launchctlLog, "utf8");
    expect(launchctlCalls.indexOf("bootout")).toBeLessThan(
      launchctlCalls.indexOf("bootstrap"),
    );
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("VoiceBar autostart installer can write an unloaded definition without starting it", () => {
    const tempHome = fixtureHome("voicebar-autostart-no-start-");
    const binDir = join(tempHome, "bin");
    const launchctlLog = join(tempHome, "launchctl.log");
    const launchctlStub = join(binDir, "launchctl");
    const plutilStub = join(binDir, "plutil");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      launchctlStub,
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$*" >> "$VOICEBAR_TEST_LAUNCHCTL_LOG"',
        '[[ "$1" == "print" ]] && exit 1',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(launchctlStub, 0o755);
    writeFileSync(plutilStub, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(plutilStub, 0o755);

    for (const mode of ["--no-start", "--preserve-load-state"]) {
      writeFileSync(launchctlLog, "");
      const result = Bun.spawnSync(
        ["bash", voicebarAutostartScriptPath, mode],
        {
          cwd: repoRoot,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            HOME: tempHome,
            ...stubInstallerTransport(tempHome, `${binDir}:${process.env.PATH ?? ""}`),
            VOICEBAR_APP_PATH: join(tempHome, "absent-fixture.app"),
            VOICEBAR_LEGACY_LOG_DIR: tempHome,
            VOICEBAR_TEST_LAUNCHCTL_LOG: launchctlLog,
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(
        existsSync(
          join(
            tempHome,
            "Library",
            "LaunchAgents",
            "com.voicelayer.voicebar.plist",
          ),
        ),
      ).toBe(true);
      const launchctlCalls = readFileSync(launchctlLog, "utf-8");
      expect(launchctlCalls).toContain(
        "print gui/",
      );
      expect(launchctlCalls).not.toContain("bootstrap");
      expect(launchctlCalls).not.toContain("kickstart");
      expect(launchctlCalls).not.toMatch(/^(?:load|start|submit)\b/m);
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("VoiceBar build script uses controlled quit and has no force-stop helper", () => {
    const buildIndex = buildScript.indexOf("swift build -c release");
    const signIndex = buildScript.lastIndexOf("codesign --force --options runtime");
    const relaunchIndex = buildScript.lastIndexOf("relaunch_voicebar_app");

    expect(buildScript).toContain('VOICEBAR_BUNDLE_ID="com.voicelayer.voicebar"');
    expect(buildScript).toContain("CFBundleIdentifier");
    expect(buildScript).toContain("voicebar_target_pids");
    expect(buildScript).toContain("voicebar_descendant_pids");
    expect(buildScript).not.toContain("stop_voicebar_instances");
    expect(buildScript).not.toContain("signal_pids");
    expect(buildScript).toContain("VoiceBar appeared after controlled quit; refusing rebuild");
    expect(buildScript).toContain('open "$APP_DIR"');
    expect(buildScript).toContain("wait_for_exactly_one_voicebar_instance");
    expect(buildIndex).toBeGreaterThan(-1);
    expect(signIndex).toBeGreaterThan(buildIndex);
    expect(relaunchIndex).toBeGreaterThan(signIndex);
    expect(buildScript).toContain("--no-stop");
    expect(buildScript).toContain("--no-relaunch");
    expect(buildScript).not.toContain("VOICEBAR_FORCE_APP_REPLACE");
    expect(buildScript).not.toContain("Refusing to replace /Applications/VoiceBar.app");
    expect(buildScript).not.toMatch(/\b(kill|pkill|killall)\b/);
  });
});
