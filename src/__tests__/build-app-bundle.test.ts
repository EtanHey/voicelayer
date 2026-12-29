import { bundleFixtureRoot } from "./setup/bundle-fixtures";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";

// Real subprocesses: standalone p95 <= 19 ms; 4x rounded up, with a 5 s scheduling floor.
const SUBPROCESS_TEST_TIMEOUT_MS = 5_000;

// Static contract tests for flow-bar/build-app.sh: every runtime asset that
// src/ resolves relative to itself MUST be bundled into Resources/, or the
// installed app silently loses a capability on the next rebuild.
//
// AIDEV-NOTE: bug class with two real hits — #241 (models/silero_vad.onnx
// missing → recording broke) and 2026-06-05 (scripts/edge-tts-words.py
// missing → all daemon TTS broke with edge-tts exit code 2).

const buildScriptPath = join(
  import.meta.dir,
  "..",
  "..",
  "flow-bar",
  "build-app.sh",
);
const buildScript = readFileSync(buildScriptPath, "utf-8");
const packageJson = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf-8"),
);
const serverJson = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "server.json"), "utf-8"),
);
const entitlementsPath = join(
  import.meta.dir,
  "..",
  "..",
  "flow-bar",
  "bundle",
  "VoiceBar.entitlements",
);
const infoPlistPath = join(
  import.meta.dir,
  "..",
  "..",
  "flow-bar",
  "bundle",
  "Info.plist",
);

function plistString(plist: string, key: string): string | undefined {
  const match = plist.match(
    new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`),
  );
  return match?.[1];
}

describe("build-app.sh bundles runtime assets", () => {
  test("copies runtime sources without tests and checks the finished bundle", () => {
    const root = mkdtempSync(join(bundleFixtureRoot(), "priv2-bundle-"));
    const repo = join(root, "source repo");
    const app = join(root, "VoiceBar.app");
    const resources = join(app, "Contents/Resources");
    const checker = join(import.meta.dir, "../../scripts/check-voicebar-test-free.sh");
    const runCheck = () => Bun.spawnSync(["bash", checker, app], { env: process.env, stdout: "pipe", stderr: "pipe" });
    try {
      for (const relative of ["src/__tests__/fixtures", "src/nested/__tests__", "src/nested"]) {
        mkdirSync(join(repo, relative), { recursive: true });
      }
      for (const relative of ["src/runtime.ts", "src/nested/worker.ts", "src/nested/helper.ts"]) {
        writeFileSync(join(repo, relative), "export {};\n");
      }
      for (const relative of ["src/__tests__/fixtures/sample.md", "src/nested/__tests__/sample.txt", "src/root.test.ts", "src/nested/worker.test.ts"]) {
        writeFileSync(join(repo, relative), "synthetic test fixture\n");
      }
      const copy = Bun.spawnSync(["bash", "-c",
        'VOICEBAR_BUILD_APP_SOURCE_ONLY=1 source "$1"; REPO_ROOT="$2"; APP_DIR="$3"; bundle_runtime_source',
        "_", buildScriptPath, repo, app], { env: process.env, stdout: "pipe", stderr: "pipe" });
      expect(copy.exitCode).toBe(0);
      expect(readFileSync(join(resources, "src/runtime.ts"), "utf8")).toBe("export {};\n");
      expect(existsSync(join(resources, "src/nested/worker.ts"))).toBe(true);
      expect(existsSync(join(resources, "src/nested/helper.ts"))).toBe(true);
      for (const relative of ["src/__tests__", "src/nested/__tests__", "src/root.test.ts", "src/nested/worker.test.ts"]) {
        expect(existsSync(join(resources, relative))).toBe(false);
      }
      expect(runCheck().exitCode).toBe(0);
      // Vendored packages may ship their own tests; only our source is in scope.
      const vendorTests = join(resources, "node_modules/example/__tests__");
      mkdirSync(vendorTests, { recursive: true });
      writeFileSync(join(vendorTests, "vendor.test.ts"), "vendor test\n");
      expect(runCheck().exitCode).toBe(0);
      for (const relative of ["Contents/Resources/src/__tests__", "Contents/Resources/src/nested/stray.test.ts"]) {
        const badPath = join(app, relative);
        mkdirSync(join(badPath, ".."), { recursive: true });
        if (relative.endsWith("__tests__")) {
          mkdirSync(badPath);
          writeFileSync(join(badPath, "planted.txt"), "synthetic leak\n");
        } else {
          writeFileSync(badPath, "synthetic leak\n");
        }
        const rejected = runCheck();
        expect(rejected.exitCode).toBe(1);
        expect(new TextDecoder().decode(rejected.stderr)).toContain(badPath);
        rmSync(badPath, { recursive: true });
      }
      expect(runCheck().exitCode).toBe(0);
      const checkCall = buildScript.indexOf('bash "$REPO_ROOT/scripts/check-voicebar-test-free.sh" "$APP_DIR"');
      expect(checkCall).toBeGreaterThan(buildScript.indexOf("# App icon"));
      expect(checkCall).toBeLessThan(buildScript.indexOf('echo "[build-app] Signing..."'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("bundle test check rejects missing input instead of passing an empty scan", () => {
    const checker = join(import.meta.dir, "../../scripts/check-voicebar-test-free.sh");
    expect(Bun.spawnSync(["bash", checker], { env: process.env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(2);
    expect(Bun.spawnSync(["bash", checker, "/nonexistent-priv2.app"], { env: process.env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(2);
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  test("bundles the Silero VAD model (regression: #241)", () => {
    expect(buildScript).toContain("models/silero_vad.onnx");
    expect(buildScript).toContain('rsync -a --exclude=\'__pycache__\' --exclude=\'*.pyc\' "$REPO_ROOT/models/" "$APP_DIR/Contents/Resources/models/"');
  });

  test("bundles scripts/edge-tts-words.py (TTS word-boundary synth)", () => {
    // tts.ts resolves ../scripts/edge-tts-words.py relative to bundled src/
    expect(buildScript).toContain("scripts/edge-tts-words.py");
    expect(buildScript).toMatch(
      /cp .*edge-tts-words\.py.*Resources\/scripts|cp .*"\$APP_DIR\/Contents\/Resources\/scripts"/,
    );
  });

  test("bundles daemon production dependencies beside the bundled src", () => {
    expect(packageJson.files).toContain("bun.lock");
    expect(buildScript).toContain('require_bundle_file "bun.lock"');
    expect(buildScript).toContain("node_modules/zod");
    expect(buildScript).toContain("node_modules/@modelcontextprotocol");
    expect(buildScript).toMatch(
      /bun install --production --frozen-lockfile --cwd "\$APP_DIR\/Contents\/Resources"/,
    );
  });

  test("bundles every file required by the F5 hidutil installer", () => {
    expect(buildScript).toContain("scripts/install-voicebar-f5-hidutil.sh");
    expect(buildScript).toContain("scripts/apply-voicebar-f5-hidutil.sh");
    expect(buildScript).toContain("launchd/com.voicelayer.f5-to-f18-hidutil.plist");
    expect(buildScript).toContain("require_bundle_file");
    expect(buildScript).toMatch(/exit 1/);
  });

  test("npm package includes bundle metadata needed by build-app", () => {
    expect(packageJson.files).toContain("flow-bar/bundle/");
  });
});

describe("build-app.sh Developer ID release contract", () => {
  test.skipIf(process.platform !== "darwin")("only a clean matching release build gets a version stamp", () => {
    const root = mkdtempSync(join(bundleFixtureRoot(), "release-version-"));
    const plist = join(root, "Info.plist");
    const describe = "v2.4.6-54-g23685c22a";
    writeFileSync(plist, readFileSync(infoPlistPath));
    const stamp = (version: string, qa: string, ref: string, changes = "", releaseZip = "VoiceBar.zip") => {
      const result = Bun.spawnSync(["bash", "-c", `
        VOICEBAR_BUILD_APP_SOURCE_ONLY=1 source "$1"
        git() { printf '%s' "$TEST_TRACKED_CHANGES"; }
        stamp_info_plist "$2" 2.4.7 23685c22a "$3" 2026-11-29T00:00:00Z
      `, "_", buildScriptPath, plist, ref], {
        env: {
          ...process.env,
          VOICEBAR_PLIST_BUDDY: "/usr/libexec/PlistBuddy",
          VOICEBAR_RELEASE_VERSION: version,
          VOICEBAR_QA_BUILD: qa,
          VOICEBAR_REQUIRE_NOTARIZATION: "1",
          VOICEBAR_RELEASE_ZIP: releaseZip,
          TEST_TRACKED_CHANGES: changes,
        },
        stdout: "pipe", stderr: "pipe",
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      const info = readFileSync(plist, "utf8");
      expect(plistString(info, "GitDescribe")).toBe(ref);
      expect(plistString(info, "CFBundleShortVersionString")).toBe("2.4.7");
      return plistString(info, "VoiceBarReleaseVersion");
    };

    try {
      expect(stamp("2.4.7", "0", describe)).toBe("2.4.7");
      expect(stamp("", "0", describe)).toBeUndefined();
      expect(stamp("2.4.7", "1", describe)).toBeUndefined();
      expect(stamp("2.4.8", "0", describe)).toBeUndefined();
      expect(stamp("2.4.7", "0", describe + "-dirty")).toBeUndefined();
      expect(stamp("2.4.7", "0", describe, " M tracked-file")).toBeUndefined();
      expect(stamp("2.4.7", "0", describe, "", "")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, SUBPROCESS_TEST_TIMEOUT_MS);

  for (const mode of ["dependency", "identity", "notary", "resident", "scratch", "escape", "fresh", "publish"]) {
    test(`staged rebuild: ${mode}`, () => {
      const root = mkdtempSync(join(bundleFixtureRoot(), "rebuild-"));
      const output = join(root, "out");
      const app = join(output, "Example.app");
      try {
        if (mode !== "fresh") {
          mkdirSync(join(app, "Contents"), { recursive: true });
          writeFileSync(join(app, "Contents/previous"), "kept");
        }
        const inode = mode === "resident" ? statSync(app).ino : undefined;
        for (const name of ["Info.plist", "binary", "Assets.car", "package.json", "bun.lock",
          "scripts/install-voicebar-f5-hidutil.sh", "scripts/apply-voicebar-f5-hidutil.sh",
          "launchd/com.voicelayer.f5-to-f18-hidutil.plist"]) {
          mkdirSync(join(root, name, ".."), { recursive: true });
          writeFileSync(join(root, name), "fixture");
        }
        if (mode === "escape") symlinkSync(join(root, "..", ".."), join(root, "outside"));
        // Exercise the production assembly through publication, excluding compiler and lifecycle.
        const check = buildScript.indexOf('bash "$REPO_ROOT/scripts/check-voicebar-qa-free.sh"');
        expect(check).toBeGreaterThan(0);
        const start = buildScript.indexOf("\nfi\n", check) + 4;
        const end = buildScript.indexOf("\nunregister_throwaway_bundle\n", start);
        expect(start).toBeGreaterThan(3);
        expect(end).toBeGreaterThan(start);
        const result = Bun.spawnSync(["bash", "-c", `
          VOICEBAR_BUILD_APP_SOURCE_ONLY=1 source "$1"
          source "$2"
          REPO_ROOT=$3; BUNDLE_DIR=$3; symbol_stage=$3; BINARY=$3/binary; READ_PLAYER_BINARY=$BINARY
          VOICEBAR_ENTITLEMENTS=$BINARY; VOICEBAR_BACKUP_DIR=$3/backups
          APP_DIR=$4; mode=$5; original=$4
          if [[ $mode == escape ]]; then APP_DIR=$3/outside/Example.app; fi
          normalize_app_dir_path
          is_resident_app_dir() { [[ $mode != scratch && $mode != fresh ]]; }
          ditto() { test -f "$original/Contents/previous"; }
          rsync() { :; }; bash() { :; }; git_commit() { :; }; git_describe() { :; }
          build_time_utc() { :; }; package_version() { :; }; stamp_info_plist() { :; }
          strip_voicebar_security_xattrs() { :; }; sign_nested_native_dependencies() { :; }
          bun() {
            if [[ $mode == dependency ]]; then echo dependency-failed >&2; return 3; fi
            mkdir -p "$5/node_modules/zod" "$5/node_modules/@modelcontextprotocol/sdk"
          }
          SIGN_IDENTITY="Developer ID Application: Fixture (TEST)"; VOICEBAR_REQUIRED_TEAM_ID=TEST
          security() { echo "$SIGN_IDENTITY"; }
          codesign() {
            if [[ $1 == -d ]]; then echo TEST; fi
            if [[ $1 == -dvvv ]]; then
              echo "$APP_DIR" > "$REPO_ROOT/verified"
              if [[ -f "$original/Contents/previous" ]]; then touch "$REPO_ROOT/preserved"; fi
              if [[ $mode == identity ]]; then echo "Authority=Developer ID Application: Other (TEST)"
              else echo "Authority=$SIGN_IDENTITY"; fi
              echo "Authority=Developer ID Certification Authority"
              echo "Authority=Apple Root CA"
              echo "TeamIdentifier=TEST"
            fi
          }
          verify_spctl_assessment() { :; }
          notarize_and_staple() {
            if [[ $mode == notary ]]; then echo notary-failed >&2; return 4; fi
            touch "$APP_DIR/Contents/stapled"
            if [[ $mode == publish ]]; then mv "$APP_DIR/Contents" "$APP_DIR/missing"; fi
          }
          ${buildScript.slice(start, end)}
        `, "_", buildScriptPath, join(import.meta.dir, "../../scripts/lib/noindex-path.sh"), root, app, mode],
        { env: { ...process.env, VOICEBAR_RELEASE_ZIP: "", VOICEBAR_QA23_BUILD: "0", VOICEBAR_UIE2E_ADHOC: "0" },
          stdout: "pipe", stderr: "pipe" });
        const error = result.stderr.toString();
        const failures: Record<string, string> = { dependency: "dependency-failed", identity: "leaf authority",
          notary: "notary-failed", escape: "output must be under", publish: "No such file or directory" };
        if (failures[mode]) {
          expect(result.exitCode).not.toBe(0);
          expect(error).toContain(failures[mode]);
          expect(readFileSync(join(app, "Contents/previous"), "utf8")).toBe("kept");
        } else {
          expect(result.exitCode, error).toBe(0);
          if (mode !== "fresh") expect(existsSync(join(root, "preserved"))).toBe(true);
          expect(readFileSync(join(root, "verified"), "utf8").trim()).not.toBe(app);
          expect(existsSync(join(app, "Contents/previous"))).toBe(false);
          expect(existsSync(join(app, "Contents/stapled"))).toBe(true);
          expect(readFileSync(join(app, "Contents/MacOS/VoiceBar"), "utf8")).toBe("fixture");
          if (mode === "resident") expect(statSync(app).ino).toBe(inode);
        }
        expect(readdirSync(output)).toEqual(["Example.app"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, SUBPROCESS_TEST_TIMEOUT_MS);
  }

  test("uses the Developer ID Application identity with hardened runtime and a real timestamp", () => {
    expect(buildScript).toContain(
      "Developer ID Application: Etan Heyman (PPN23G925Y)",
    );
    expect(buildScript).not.toContain(
      "Apple Development: Etan Heyman (DXHB5E7P2D)",
    );
    expect(buildScript).toContain("--options runtime");
    expect(buildScript).toContain("--timestamp");
    expect(buildScript).not.toContain("--timestamp=none");
    expect(buildScript).not.toContain("--deep --options runtime");
  });

  test("fails loudly instead of allowing non-Developer-ID signing identities", () => {
    expect(buildScript).toContain("VOICEBAR_REQUIRED_TEAM_ID");
    expect(buildScript).toContain("VOICEBAR_REQUIRED_SIGNING_PREFIX");
    expect(buildScript).toContain("validate_signing_identity");
    expect(buildScript).toContain("security find-identity");
    expect(buildScript).toContain("Refusing to sign VoiceBar with non-Developer-ID identity");
    expect(buildScript).toContain("verify_developer_id_signature");
  });

  test("cleans throwaway VoiceBar bundles out of LaunchServices registration", () => {
    expect(buildScript).toContain("unregister_throwaway_bundle");
    expect(buildScript).toContain("lsregister");
    expect(buildScript).toContain("-u \"$APP_DIR\"");
    expect(buildScript).toContain("Skipping LaunchServices unregister for resident app");
  });

  test("signs hardened-runtime VoiceBar with microphone entitlement", () => {
    expect(existsSync(entitlementsPath)).toBe(true);
    const entitlements = readFileSync(entitlementsPath, "utf-8");
    expect(entitlements).toContain(
      "com.apple.security.device.audio-input",
    );
    expect(entitlements).toContain("<true/>");
    expect(buildScript).toContain("VOICEBAR_ENTITLEMENTS");
    expect(buildScript).toContain("--entitlements");
    expect(buildScript).toMatch(
      /--entitlements "\$VOICEBAR_ENTITLEMENTS"/,
    );
  });

  test("signs nested Mach-O daemon dependencies before the outer app bundle", () => {
    const helperStart = buildScript.indexOf(
      "sign_nested_native_dependencies() {",
    );
    const helperEnd = buildScript.indexOf("\n}\n", helperStart);
    expect(helperStart).toBeGreaterThanOrEqual(0);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helperBody = buildScript.slice(helperStart, helperEnd);
    expect(helperBody).toContain("node_modules");
    expect(helperBody).toContain("*.node");
    expect(helperBody).toContain("*.dylib");
    expect(helperBody).toContain("Mach-O");
    expect(helperBody).toContain("codesign --force --options runtime --timestamp");

    const helperCall = buildScript.indexOf(
      "\nsign_nested_native_dependencies\n",
      helperEnd,
    );
    const outerSign = buildScript.indexOf(
      'codesign --force --options runtime --entitlements "$VOICEBAR_ENTITLEMENTS"',
    );
    expect(helperCall).toBeGreaterThan(helperEnd);
    expect(outerSign).toBeGreaterThan(helperCall);
  });

  test("stamps git provenance into the built VoiceBar Info.plist", () => {
    expect(buildScript).toContain("stamp_info_plist");
    expect(buildScript).toContain("GitCommit");
    expect(buildScript).toContain("BuildTimeUTC");
    expect(buildScript).toContain("git_commit");
    expect(buildScript).toContain("build_time_utc");
  });

  test("keeps the checked-in VoiceBar Info.plist version synced with package.json", () => {
    const infoPlist = readFileSync(infoPlistPath, "utf-8");

    expect(plistString(infoPlist, "CFBundleShortVersionString")).toBe(
      packageJson.version,
    );
    expect(plistString(infoPlist, "CFBundleVersion")).toBe(
      packageJson.version,
    );
  });

  test("keeps MCP registry metadata versions synced with package.json", () => {
    expect(serverJson.version).toBe(packageJson.version);
    expect(serverJson.packages[0].version).toBe(packageJson.version);
  });

  test("stamps VoiceBar bundle versions from the canonical package version during build", () => {
    expect(buildScript).toContain("package_version");
    expect(buildScript).toContain("CFBundleShortVersionString");
    expect(buildScript).toContain("CFBundleVersion");
    expect(buildScript).toContain("ReleaseVersion");
  });

  test("uses the VoiceBar socket override path during relaunch verification", () => {
    expect(buildScript).toContain(
      'VOICEBAR_SOCKET_PATH="${QA_VOICE_SOCKET_PATH:-${VOICEBAR_SOCKET_PATH:-/tmp/voicelayer.sock}}"',
    );
  });

  test("submits a zip to notarytool and staples the accepted ticket", () => {
    expect(buildScript).toContain("notarytool submit");
    expect(buildScript).toContain("xcrun stapler staple");
    expect(buildScript).toContain("xcrun stapler validate");
    expect(buildScript).toContain("VOICEBAR_NOTARY_PROFILE");
    expect(buildScript).toContain("VOICEBAR_NOTARY_KEYCHAIN_PROFILE");
    expect(buildScript).toContain("--keychain-profile");
    expect(buildScript).toMatch(/ditto -c -k --keepParent "\$APP_DIR"/);
  });

  test("defaults resident rebuild notarization to notary-layers and guards stapled cask apps before clobbering", () => {
    const profileInit = buildScript.indexOf(
      'VOICEBAR_NOTARY_PROFILE="${VOICEBAR_NOTARY_PROFILE:-${VOICEBAR_NOTARY_KEYCHAIN_PROFILE:-}}"',
    );
    const defaultProfile = buildScript.indexOf(
      'VOICEBAR_NOTARY_PROFILE="notary-layers"',
      profileInit,
    );
    expect(profileInit).toBeGreaterThan(0);
    expect(defaultProfile).toBeGreaterThan(profileInit);

    const guardStart = buildScript.indexOf(
      "protect_notarized_resident_before_rebuild() {",
    );
    const guardEnd = buildScript.indexOf(
      "\n}\n\ncreate_release_zip",
      guardStart,
    );
    const guardBody = buildScript.slice(guardStart, guardEnd);
    expect(guardBody).toContain("xcrun stapler validate \"$APP_DIR\"");
    expect(guardBody).toContain("notary_credentials_available");
    expect(guardBody).toContain(
      "Refusing to replace notarized /Applications/VoiceBar.app with an unnotarized local rebuild",
    );

    const parseCall = buildScript.indexOf('parse_build_app_args "$@"');
    const normalizeCall = buildScript.indexOf(
      "normalize_app_dir_path",
      parseCall,
    );
    const guardCall = buildScript.indexOf(
      "protect_notarized_resident_before_rebuild",
      normalizeCall,
    );
    const stopCall = buildScript.indexOf(
      'if [[ "$STOP_RUNNING" -eq 1 ]]',
      guardCall,
    );
    expect(parseCall).toBeGreaterThan(0);
    expect(normalizeCall).toBeGreaterThan(parseCall);
    expect(guardCall).toBeGreaterThan(normalizeCall);
    expect(stopCall).toBeGreaterThan(guardCall);
  });

  test("preflights the notary keychain profile before treating resident rebuild credentials as available", () => {
    const preflightStart = buildScript.indexOf(
      "notary_profile_credentials_available() {",
    );
    const preflightEnd = buildScript.indexOf(
      "\n}\n\nnotarytool_auth_args",
      preflightStart,
    );
    const preflightBody = buildScript.slice(preflightStart, preflightEnd);
    const skipFlag = preflightBody.indexOf(
      'if [ "${VOICEBAR_NOTARY_SKIP_PREFLIGHT:-0}" = "1" ]; then',
    );
    const notaryHistory = preflightBody.indexOf(
      'xcrun notarytool history --keychain-profile "$VOICEBAR_NOTARY_PROFILE"',
    );
    expect(skipFlag).toBeGreaterThan(0);
    expect(notaryHistory).toBeGreaterThan(skipFlag);
  });

  test("requires notarization before producing a Homebrew release zip", () => {
    expect(buildScript).toContain("VOICEBAR_RELEASE_ZIP");
    expect(buildScript).toContain("VOICEBAR_REQUIRE_NOTARIZATION");
    expect(buildScript).toContain("Homebrew release zip requires notarization");
    expect(buildScript).toMatch(/ditto -c -k --keepParent "\$APP_DIR" "\$VOICEBAR_RELEASE_ZIP"/);
  });
});

describe("VoiceBar Homebrew release script contract", () => {
  const releaseScript = readFileSync(
    join(import.meta.dir, "..", "..", "scripts", "release-voicebar.sh"),
    "utf-8",
  );

  test("builds a notarized release zip from a non-resident install path", () => {
    expect(releaseScript).toContain("--install-path");
    expect(releaseScript).toContain("--no-stop");
    expect(releaseScript).toContain("--no-relaunch");
    expect(releaseScript).toContain("VOICEBAR_RELEASE_ZIP");
    expect(releaseScript).toContain("VOICEBAR_ENTITLEMENTS");
    expect(releaseScript).toContain("VOICEBAR_REQUIRE_NOTARIZATION=1");
    expect(releaseScript).toContain("VOICEBAR_NOTARY_PROFILE");
    expect(releaseScript).toContain("notary-layers");
    expect(releaseScript).toContain("VoiceBar.zip");
    expect(releaseScript).not.toContain("/Applications/VoiceBar.app");
  });

  test("prints the Homebrew cask bump inputs for EtanHey/homebrew-layers", () => {
    expect(releaseScript).toContain("EtanHey/homebrew-layers");
    expect(releaseScript).toContain("Casks/voicebar.rb");
    expect(releaseScript).toContain("sha256");
    // T3GATE1: uploading is publication and is gated on the T3 proof in its own script.
    expect(releaseScript).toContain("promote-voicebar-release.sh");
  });

  test("runs release verification before printing the zip sha256", () => {
    const verifyIndex = releaseScript.indexOf(
      "scripts/verify-voicebar-release.sh",
    );
    const shaIndex = releaseScript.indexOf("shasum -a 256");

    expect(verifyIndex).toBeGreaterThanOrEqual(0);
    expect(shaIndex).toBeGreaterThan(verifyIndex);
  });

  test("documents coordinated Homebrew formula and cask bump inputs", () => {
    expect(releaseScript).toContain("Formula/voicelayer.rb");
    expect(releaseScript).toContain("Casks/voicebar.rb");
    expect(releaseScript).toContain("formula and cask");
  });

  test("can build a new release artifact before the tap is bumped", () => {
    expect(releaseScript).toContain("--skip-tap-check");
    expect(releaseScript).toContain("SKIP_TAP_CHECK=1");
    expect(releaseScript).toContain('if [[ "$SKIP_TAP_CHECK" -eq 1 ]]; then');
    expect(releaseScript).toContain("--t3-proof PROOF.json");
  });
});
