import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { bundleFixtureRoot } from './setup/bundle-fixtures';

const script = process.env.UPDATER_TEST_SCRIPT ?? join(import.meta.dir, '../../scripts/voicelayer-update.sh');
// Safety: no spawn here may reach the real Homebrew. A fake that refuses every
// verb sits first on PATH and is the script's brew path, unless a test supplies
// its own strict fake.
const guardDir = mkdtempSync(join(bundleFixtureRoot(), 'no-brew-'));
writeFileSync(join(guardDir, 'brew'), `#!/bin/bash\necho "UNEXPECTED brew $*" >&2\nexit 97\n`);
chmodSync(join(guardDir, 'brew'), 0o755);
const noBrew = () => ({ PATH: `${guardDir}:${process.env.PATH}`, BREW_CASK_SYNC_BREW_BIN: join(guardDir, 'brew') });
function exercise(offer: string, fail = false, dry = false) {
  const root = mkdtempSync(join(bundleFixtureRoot(), 'fetch-first-'));
  const calls = join(root, 'calls');
  const brew = join(root, 'brew');
  writeFileSync(calls, '');
  writeFileSync(brew, `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  "fetch --cask "*|"fetch --formula "*) [[ "$FAIL" != 1 ]] ;;
  --repository|"--cache --cask "*|"install --cask example") ;;
  *) printf 'UNEXPECTED brew %s\\n' "$*" >> "$CALLS"; exit 97 ;;
esac
`);
  chmodSync(brew, 0o755);
  const body = `source "$1"
updater_validate_offer_freshness() { :; }; print_plan() { :; }; validate_args() { :; }; ensure_command() { :; }
detect_install_type() { echo git-checkout; }; voicebar_app_update_mode() { echo cask-sync; }
updater_offer_identity() { echo fixture; }; bcs_tap_repo_path() { echo /stub/tap; }; bcs_preflight_tap_refresh() { :; }
updater_resolve_cask_target() { :; } # target derivation: update-target-commit.test.ts
vl_update_gate() { echo gate >> "$CALLS"; bash -c 'echo "pin=\${VOICELAYER_UPDATE_PREFETCHED_CASK_VERSION:-unset}"' >> "$CALLS"; export VOICELAYER_INSTALL_OPERATION=stub; }
update_package() { :; }; update_voicebar_app() { bcs_brew install --cask example; }
update_formula() { :; }; run_qwen3_model_step() { :; }; sync_personal_data() { :; }
repair_and_verify_voicebar_hotkey_path() { :; }; verify_voicebar_stack() { :; }
main ${dry ? '--dry-run' : ''}`;
  const result = Bun.spawnSync(['bash', '-c', body, '_', script], { env: { ...process.env,
    PATH: `${root}:${process.env.PATH}`, BREW_CASK_SYNC_BREW_BIN: brew, BREW_CASK_SYNC_TEST_APP_VERSION: '2.4.0',
    BREW_CASK_SYNC_TEST_OFFERED_VERSION: offer, BREW_CASK_SYNC_TEST_FORMULA_VERSION: '',
    CALLS: calls, FAIL: fail ? '1' : '0' }, stdout: 'pipe', stderr: 'pipe' });
  const output = result.stdout.toString() + result.stderr.toString();
  const lines = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
  rmSync(root, { recursive: true, force: true });
  expect(lines.filter(l => l.startsWith('UNEXPECTED'))).toEqual([]);
  return { result, output, lines };
}
test('fetch precedes gate and install', () => {
  const { result, lines } = exercise('2.4.1');
  expect(result.exitCode).toBe(0);
  expect(lines.findIndex(x => x.startsWith('fetch --cask'))).toBeGreaterThanOrEqual(0);
  expect(lines.findIndex(x => x.startsWith('fetch --cask'))).toBeLessThan(lines.indexOf('gate'));
  expect(lines.indexOf('gate')).toBeLessThan(lines.findIndex(x => x.startsWith('install --cask')));
  // The gated run is a child process: the version the preflight fetched must be exported to it.
  expect(lines).toContain('pin=2.4.1');
});
test('refuses downgrade before gate', () => {
  const { result, output, lines } = exercise('2.2.61');
  expect(result.exitCode).not.toBe(0); expect(output).toContain('2.4.0'); expect(output).toContain('2.2.61');
  expect(lines).toEqual([]);
});
test('failed fetch refuses before gate', () => {
  const { result, lines } = exercise('2.4.1', true);
  expect(result.exitCode).not.toBe(0); expect(lines).not.toContain('gate');
});
test('equal offer proceeds', () => { expect(exercise('2.4.0').lines).toContain('gate'); });
test('dry run does not fetch', () => {
  // Only the target preview's read-only queries may run: no fetch, install, upgrade, reinstall or gate.
  const { result, lines } = exercise('2.4.1', false, true);
  expect(result.exitCode).toBe(0);
  expect(lines.filter(l => !['--repository', '--cache --cask etanhey/layers/voicebar'].includes(l))).toEqual([]);
});

test('changed offer after prefetch refuses before mutation', () => {
  const body = `source "$1"; bcs_update_gate() { :; }; bcs_require_brew() { :; }; bcs_tap_update() { :; }; bcs_drift_state() { echo absent; }; bcs_app_bundle_version() { echo 2.4.0; }; bcs_tap_offered_version() { echo 2.4.2; }; bcs_brew_run() { echo install; }; bcs_sync_cask tap/voicebar /nonexistent /nonexistent`;
  const r = Bun.spawnSync(['bash', '-c', body, '_', join(import.meta.dir, '../../scripts/lib/brew-cask-sync.sh')], {env: {...process.env, ...noBrew(), VOICELAYER_UPDATE_PREFETCHED_CASK_VERSION: '2.4.1'}, stdout:'pipe', stderr:'pipe'});
  expect(r.exitCode).not.toBe(0); expect(r.stdout.toString()).not.toContain('install');
});
test('unreadable existing app refuses before gate', () => {
  const body = `source "$1"; VOICEBAR_CANONICAL_APP="$2"; updater_validate_offer_freshness() { :; }; bcs_preflight_tap_refresh() { :; }; updater_offer_identity() { echo fixture; }; bcs_tap_repo_path() { echo /stub; }; bcs_tap_offered_version() { echo 2.4.1; }; bcs_app_bundle_version() { :; }; preflight_brew() { :; }; preflight_cask_download`;
  const r = Bun.spawnSync(['bash','-c',body,'_',script,import.meta.dir], {env: {...process.env, ...noBrew()}, stdout:'pipe',stderr:'pipe'});
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain('Cannot read installed VoiceBar version');
});

function shell(body: string) {
  return Bun.spawnSync(['bash','-c', `source "$1"; updater_validate_offer_freshness() { :; }; ${body}`, '_', script], {env: {...process.env, ...noBrew()}, stdout:'pipe',stderr:'pipe'});
}
test('missing brew simulation succeeds', () => {
  const r = shell('bcs_brew_bin() { return 1; }; bcs_caller_simulates_commands() { return 0; }; preflight_cask_download');
  expect(r.exitCode).toBe(0);
});
test('installed older formula is fetched', () => {
  const r = shell('updater_resolve_cask_target() { :; }; bcs_brew_bin() { echo /stub; }; bcs_preflight_tap_refresh() { :; }; updater_offer_identity() { echo fixture; }; bcs_tap_repo_path() { echo /stub; }; bcs_tap_offered_version() { echo 2.4.1; }; bcs_app_bundle_version() { echo 2.4.0; }; bcs_formula_version() { echo 2.4.0; }; formula_offered_version() { echo 2.4.1; }; preflight_brew() { echo "$*"; }; preflight_cask_download');
  expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('fetch --formula');
});
test('real preflight tap refresh pulls branch', () => {
  const root = mkdtempSync(join(bundleFixtureRoot(), 'tap-')); const git = join(root, 'git');
  Bun.spawnSync(['mkdir','-p',join(root,'.git')], {env:process.env});
  writeFileSync(git, '#!/bin/bash\necho "$*"\n'); chmodSync(git,0o755);
  const r = shell(`PATH="${root}:$PATH"; bcs_tap_repo_path() { echo "${root}"; }; bcs_preflight_tap_refresh tap`);
  expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('pull --ff-only origin main');
  rmSync(root,{recursive:true,force:true});
});
test('preflight failures explain refusal', () => {
  for (const setup of [
    'bcs_tap_repo_path() { return 1; }; bcs_preflight_tap_refresh tap',
    'bcs_brew_bin() { echo /stub; }; bcs_preflight_tap_refresh() { :; }; bcs_tap_repo_path() { return 1; }; preflight_cask_download',
    'bcs_brew_bin() { echo /stub; }; bcs_preflight_tap_refresh() { :; }; updater_offer_identity() { echo fixture; }; bcs_tap_repo_path() { echo /stub; }; bcs_tap_offered_version() { echo 2.4.1; }; bcs_app_bundle_version() { echo 2.4.0; }; preflight_brew() { :; }; bcs_formula_version() { echo 2.4.0; }; formula_offered_version() { :; }; preflight_cask_download'
  ]) { const r = shell(setup); expect(r.exitCode).not.toBe(0); expect(r.stderr.toString()).toContain('refusing update before stopping VoiceBar'); }
});

test('formula prefetch includes dependencies', () => {
  const r = shell('bcs_brew_bin() { echo /stub; }; bcs_preflight_tap_refresh() { :; }; updater_offer_identity() { echo fixture; }; bcs_tap_repo_path() { echo /stub; }; bcs_tap_offered_version() { echo 2.4.1; }; bcs_app_bundle_version() { echo 2.4.0; }; bcs_formula_version() { echo 2.4.0; }; formula_offered_version() { echo 2.4.1; }; preflight_brew() { echo "$*"; }; preflight_cask_download');
  expect(r.stdout.toString()).toContain('fetch --formula --deps');
});

test('same-version checksum changes invalidate the pinned offer', () => {
  const root = mkdtempSync(join(bundleFixtureRoot(), 'offer-pin-'));
  try {
    for (const dir of ['Casks', 'Formula']) Bun.spawnSync(['mkdir', '-p', join(root, dir)], {env: process.env});
    const cask = join(root, 'Casks/voicebar.rb');
    writeFileSync(cask, 'version "2.4.1"\nsha256 "aaa"\n');
    writeFileSync(join(root, 'Formula/voicelayer.rb'), 'url "https://example.invalid/2.4.1.tar.gz"\nsha256 "bbb"\n');
    const r = shell(`bcs_tap_repo_path() { echo "${root}"; }; export VOICELAYER_UPDATE_PINNED_OFFER="$(updater_offer_identity)"; updater_validate_offer || exit 9; echo 'sha256 "changed"' >> "${cask}"; updater_validate_offer`);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain('Tap offer moved');
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('tap refresh freshness refuses behind or unavailable remote; quiet current tap proceeds', () => {
  for (const [remote, code] of [['behind', 1], ['offline', 1], ['current', 0]] as const) {
    const r = shell(`source "$1"; git() { case "$*" in *rev-parse*) echo current;; *ls-remote*) ${remote === 'offline' ? 'return 1' : `printf '${remote}\\trefs/heads/main\\n'`};; *log*) echo 1;; esac; }; updater_validate_offer_freshness /fixture`);
    expect(r.exitCode).toBe(code);
    if (code) expect(r.stderr.toString()).toContain('Tap refresh freshness');
  }
});
 test('formula checksum alone invalidates fingerprint', () => {
   const root = mkdtempSync(join(bundleFixtureRoot(), 'formula-pin-'));
   try {
     for (const dir of ['Casks', 'Formula']) Bun.spawnSync(['mkdir', '-p', join(root, dir)], {env: process.env});
     writeFileSync(join(root, 'Casks/voicebar.rb'), 'version "2.4.1"\nsha256 "aaa"\n');
     const formula = join(root, 'Formula/voicelayer.rb');
     writeFileSync(formula, 'sha256 "bbb"\n');
     const r = shell(`bcs_tap_repo_path() { echo "${root}"; }; export VOICELAYER_UPDATE_PINNED_OFFER="$(updater_offer_identity)"; echo 'sha256 "ccc"' > "${formula}"; updater_validate_offer`);
     expect(r.exitCode).not.toBe(0);
     expect(r.stderr.toString()).toContain('Tap offer moved');
   } finally { rmSync(root, {recursive:true, force:true}); }
 });

test('missing offer file reports a clear refusal without traceback', () => {
  const root = mkdtempSync(join(bundleFixtureRoot(), 'missing-offer-'));
  try {
    Bun.spawnSync(['mkdir', '-p', join(root, 'Casks')], {env:process.env});
    writeFileSync(join(root, 'Casks/voicebar.rb'), 'sha256 "aaa"\n');
    const r = shell(`bcs_tap_repo_path() { echo "${root}"; }; updater_offer_identity`);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain('Offer file missing:');
    expect(r.stderr.toString()).not.toContain('Traceback');
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('offer fingerprint reads formula from its own tap', () => {
  const root = mkdtempSync(join(bundleFixtureRoot(), 'separate-taps-'));
  try {
    for (const dir of ['cask/Casks', 'formula/Formula']) mkdirSync(join(root, dir), {recursive:true});
    writeFileSync(join(root, 'cask/Casks/voicebar.rb'), 'sha256 "aaa"');
    writeFileSync(join(root, 'formula/Formula/voicelayer.rb'), 'sha256 "bbb"');
    const r = shell(`VOICEBAR_FORMULA_NAME=other/tools/voicelayer; bcs_tap_repo_path() { if [ "$1" = other/tools ]; then echo "${root}/formula"; else echo "${root}/cask"; fi; }; updater_offer_identity`);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toMatch(/^[a-f0-9]{64}:[a-f0-9]{64}$/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
