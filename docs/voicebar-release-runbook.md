# VoiceBar release runbook — the T3 Option+F5 gate

> Etan, 2026-10-18: "the fact t3 code mark+option+f5 broke like that is an unacceptable
> regression ... make sure it absolutly never happens again".

2.2.45 shipped with Option+F5 broken in T3 Code. Back then the T3 check was an acceptance
rule, and nothing in the release path consumed it. Now VoiceBar reaches users through one
script, `scripts/promote-voicebar-release.sh`, and that script **refuses** without a matching
installed-candidate T3 Option+F5 PASS proof. It does both delivery steps itself: the
release-asset upload, and the `EtanHey/homebrew-layers` formula and cask commit and push.

- **Never write the tap by hand**: no hand edit, commit or push of `Formula/voicelayer.rb` or
  `Casks/voicebar.rb`, and no raw `gh release upload` of `VoiceBar.zip`. Those skip the gate.
- There is no bypass flag or env var.
- `release-voicebar.sh --upload` is retired: that script always rebuilds, and a fresh build is
  newer than any proof.

npm publication is CI-only (`.github/workflows/publish.yml`, OIDC), and since 2.4 it is gated
on the same proof (R2, "one release, one step"; the 2.3 package shipped while its app never
did). From `v2.4.0` on, the workflow's first step, `t3-optf5-proof.ts release-gate`, refuses
the tag unless `release-proofs/<tag>.json` is committed and passes:

- the promote path's own `checkProof` (schema, `release` receipt, evidence hashes, text-hash
  match, `readError`, UUID, freshness), run against the candidate identity `record` read from
  the proven app (`release.gitCommit`, `release.buildTimeUTC`, `release.bundleSha256`);
- `release.version` equals the tag and `package.json` at the tag;
- the tag is the proven build commit, or a descendant whose diff against it touches only
  `release-proofs/` (the proof cannot name the commit it is committed in, so it names the
  build commit, and the tag adds nothing but the proof);
- the build time is not before that build commit was made.

Before the version rule, every ref must be a tag that resolves to the checked-out commit,
and `package.json` there must equal the tag's version. Then tags older than `v2.4.0` are not
gated, so `workflow_dispatch` can still republish them (a `v2.3.0` tag whose tree packs 2.4.0
is refused); any ref that is not `vMAJOR.MINOR.PATCH[-pre]` without leading zeros is refused.

**The limit:** the gate binds every tag whose tree contains it. A `v*` tag on a tree without
the gate is not stopped by this workflow, because a tag-triggered workflow is read from the
tagged commit. The gate has no skip input or env, but that is all it can promise. So tags are
created **only** with `scripts/tag-voicebar-release.sh <version>`, which refuses unless the
working tree is clean, HEAD carries the gate script and the gate step, `package.json` is that
version, and the committed `release-proofs/v<version>.json` passes the same gate. It creates
the annotated tag locally and prints the push command without running it. A hosted
runner has no app, so it cannot recompute the bundle digest: that digest is checked against
the real app by `record` and again by promotion, which must be given the committed file.

## Order

1. **Build the candidate.** `scripts/release-voicebar.sh --skip-tap-check`. It prints the
   zip sha256 and stamps the clean candidate’s version in `VoiceBarReleaseVersion` before signing.
   Do NOT tag yet.
2. **Install exactly that build on the M1** (see "Where the proof runs: the M1"). Install it
   from that `VoiceBar.zip` or app through the M1's update gate, not through the cask: the
   cask is what reaches users, so it cannot come first. Confirm with
   `scripts/voicelayer-deploy-check.sh` → `DEPLOYED`.
3. **Produce the proof** (below), with output muted.
4. **Record, commit, tag.** In a checkout at the build commit:
   ```bash
   bun scripts/t3-optf5-proof.ts record --proof docs.local/<release>/t3-optf5-proof.json \
     --app /Applications/VoiceBar.app --out release-proofs/vX.Y.Z.json
   git add release-proofs/vX.Y.Z.json && git commit -m "release: vX.Y.Z installed-candidate proof"
   ```
   `record` runs `check` against the app first. Land that commit (it may only add the file),
   then tag it with `scripts/tag-voicebar-release.sh X.Y.Z` (never `git tag` by hand). Push
   the tag it printed only when you mean to publish; CI's gate passes and publishes the npm
   package.
5. **Promote** with the committed file as the proof:
   ```bash
   NPM_SHA="$(curl -fsSL https://registry.npmjs.org/voicelayer-mcp/-/voicelayer-mcp-X.Y.Z.tgz | shasum -a 256 | awk '{print $1}')"
   scripts/promote-voicebar-release.sh --version X.Y.Z \
     --app .build.noindex/voicebar-release/X.Y.Z/VoiceBar.app \
     --zip .build.noindex/voicebar-release/X.Y.Z/VoiceBar.zip \
     --tap-root ~/Gits/homebrew-layers \
     --formula-sha256 "$NPM_SHA" \
     --t3-proof release-proofs/vX.Y.Z.json
   ```
   The tap must be clean. In order, the script:
   1. verifies the artifact against the proof;
   2. requires the tap to be on the origin default branch with no unrelated unpushed commits;
   3. verifies the published npm tarball checksum and uploads the ZIP only if absent, then
      downloads the published ZIP and requires it to be byte-identical (never overwrites it);
   4. writes the formula (npm url + sha256) and the cask (version + ZIP sha256);
   5. runs the tap-check verification with the proof;
   6. commits both files and pushes that commit to the tap default branch.

   Retry the same command after a push failure. The script reuses the single pending release
   commit only when its version, both checksums and full file contents match the intended
   release delta. An already-pushed release is a no-op. A diverged tap or unrelated pending
   commit is refused; reconcile it before retrying.

   Any failure stops it. The tap is not touched before the published asset is confirmed, and
   its edits are reverted if the tap check fails.

### Release-only branch pushes and PRs

The pre-push hook and required PR checks use the path allow-list in
`scripts/release_only_diff.py`. It mirrors the release gate's `isProofOnlyPath`. A release-only diff
contains only additions or modifications under `release-proofs/`. Each added file must have Git mode
`100644`, and each modified file must have that mode before and after the change.
`release-proofs/proof-hosts.json` and files the root `bun test` discovers are excluded. Deletions,
renames, empty diffs, and version-bump files such as `package.json` and lockfiles run the suites.
A parity test checks that the Python and TypeScript path rules agree.

- **Pre-push hook.** After the docs.local guard, `scripts/pre_push_release_only.py` checks every pushed
  branch. For an existing branch, the advertised old tip must exist locally and be an ancestor
  of the pushed commit. For a new branch, the hook queries the push destination's current
  `refs/heads/main` with `git ls-remote` and compares from its merge base with the pushed commit.
  If the remote main cannot be established, its commit is missing locally, or there is no merge base,
  the hook runs the full suites. For each changed `release-proofs/vX.Y.Z.json`, the release gate must
  affirm the installed-candidate proof, and changes since the proven build must also be release-only.
  When the shortcut applies, the hook prints `[pre-push] RELEASE-ONLY PUSH` and skips the Swift and Bun
  suites. Any push that includes a tag runs the full suites.
- **Required CI checks.** `ci.yml` (`test`, `Swift (VoiceBar)`) and `ratchet.yml` (`ratchet`) report
  success at their first step with a `RELEASE-ONLY PR` notice when the PR diff qualifies.
  The `changes` job loads the classifier from the PR base commit. The checks run in full when
  classification is unavailable and on every push to `main`.
- **Publish workflow.** After the release gate passes, `publish.yml` runs the full Bun suite.

The gate refuses, with a non-zero exit and a message naming the problem, when:

- the proof is missing or is not valid JSON;
- it is not a `release` receipt (see below);
- its `bundleSha256` is not the full-content digest of the app being delivered (same
  `GitCommit`/`BuildTimeUTC` with different contents is refused);
- its `gitCommit` or `buildTimeUTC` differs from the candidate `Info.plist`;
- it is older than the candidate's `BuildTimeUTC` (stale);
- any entry of `VoiceBar.zip`'s `VoiceBar.app` differs from the verified app's, including
  the bundled daemon sources, or either side has an entry the other lacks;
- (tap check) the cask `sha256` is not `VoiceBar.zip`'s;
- `expectedTextSha256` differs from `historyTextSha256`;
- the evidence-excerpt hashes are missing, `speakTextCommandId` is not a UUID, `t3Build` is
  empty, or `readError` is not exactly `false`.
- its `machine` is missing or not in `release-proofs/proof-hosts.json`.

## Where the proof runs: the M1

The proof runs on the M1 Pro, never on Etan's daily Mac (R3). The M1 runs the same signed,
notarized candidate bundle as the M4, so the bundle digest it proves is the one users get.

**Preconditions (all checked by the lead before the press):**

- The candidate is installed at `/Applications/VoiceBar.app` through the M1's update gate
  (`src/update-gate-installer.ts COMMAND`, the way candidates 9 and 10 were installed), only
  at idle: no take, no read, no `rec`. Never rsync or unzip into `/Applications` by hand and
  never touch the cask. The installer relaunches VoiceBar through launchd, so VoiceBar and its
  daemon start after the bundle was written, which `start` requires.
- `scripts/voicelayer-deploy-check.sh` → `DEPLOYED`; exactly one VoiceBar.
- VoiceBar has Accessibility and Input Monitoring on the M1 (General shows no broken step).
  No microphone is used: Option+F5 reads a selection aloud.
- System output is muted (the proof needs the TTS history entry, not sound).
- The process that runs the driver has Accessibility on the M1, and the screen is unlocked
  (`swift scripts/release-proof/t3-windows.swift` prints the lock state).
- The proof thread is reachable in the front T3 window: either the thread is open with the
  sentence on screen, or its sidebar row is visible (pin the thread for the run and unpin it
  after). The driver's sidebar fallback presses the one row whose title contains both
  "dictation" and "lead", which is the VoiceLayer lead thread; a thread with another title must
  already be open.
- T3 Code on the M1 is `/Applications/T3 Code (Nightly).app` (`com.t3tools.t3code`).
- The proof host is checked, not assumed: `run` (through `start`) and `record` refuse unless
  this Mac's `sysctl -n hw.model` and `sysctl -n machdep.cpu.brand_string` are listed in
  `release-proofs/proof-hosts.json` (today only the M1: `MacBookPro18,3`, `Apple M1 Pro`). The
  proof carries that `machine`, and every verifier (`check`, promotion, the publish gate)
  refuses a proof whose `machine` is missing or not listed. A proof-only release commit may
  not change the list. This stops a proof made on the wrong Mac by mistake; it is not
  attestation (the values are self-reported).

**Steps an agent does alone:**

1. Write the synthetic paragraph to `docs.local/<release>/synthetic.txt` (one short, plain,
   public sentence) and make it render in an assistant message of a T3 thread on the M1 (for
   example, the lead answers with exactly that sentence and ends its turn).
2. Run one try as ONE background command:
   ```bash
   scripts/release-proof/run-try.sh docs.local/<release> 1
   ```
   It waits `PRE_SLEEP` (75 s) so the lead's turn finishes, then until the 1-minute load average
   is below `LOAD_MAX` (12; after 30 minutes it starts anyway). It starts a read-only pasteboard
   watcher, then for each attempt it arms the collector (`t3-optf5-proof.ts run`, below), runs
   `scripts/release-proof/t3-optf5-drive.swift` once, and posts an Option key-up so no Option
   flag is left held. A second attempt runs only when the driver posted its Option+F5 and the
   collector still failed. Every log goes to `docs.local/<release>/` (`collector-try<N>-<A>.log`,
   `driver-try<N>-<A>.log`, `release-option-try<N>-<A>.log`, `pbwatch-try<N>.log`). Exit 0 is PASS.
   The harness may kill a background task after 30 minutes; on a loaded M1 shorten the waits
   (`PRE_SLEEP=5 LOAD_MAX=40`) rather than let the load wait run into that limit.
   For a press by a person instead of the driver, start only the collector (it sends no keys
   and ends by itself after up to 9.5 minutes):
   ```bash
   bun scripts/t3-optf5-proof.ts run \
     --state docs.local/<release>/t3-proof-state.json \
     --t3-app "/Applications/T3 Code (Nightly).app" \
     --expected-text-file docs.local/<release>/synthetic.txt \
     --out docs.local/<release>/t3-optf5-proof.json
   ```
3. Allow up to 3 tries (`run-try.sh docs.local/<release> 2`, then `3`). 2.4.8 and 2.4.9 both
   passed on try 3. Known refusals:
   - The first capture after a fresh VoiceBar launch is refused with
     `copy_resolution=clipboard_changed` in `voicebar-err.log` (the open AFTER-WEAVE 8 defect,
     seen on 2.4.6 through 2.4.9). The runner's second attempt covers it.
   - "AX cannot report the exact HID-selected text within 3 seconds": the selection was not
     verified, so no key was posted. Run the next try.
   - "dictation lead sidebar title missing or ambiguous": the thread is not reachable (see the
     preconditions). `swift scripts/release-proof/t3-ax-find.swift` lists the window titles and
     the matching sidebar text without posting input.
4. After PASS: `record`, commit, tag (Order, step 4).

**What the driver does.** It reads the expected sentence, requires Accessibility, brings T3
frontmost (refusing if it does not become frontmost) and turns Chromium's accessibility tree on
(`AXManualAccessibility`). If the sentence is not in the tree, it opens the proof thread through
its sidebar row by AXPress (or one click on the row). It never opens a `t3-thread://` link: no
app on the M1 handles that scheme, and each call leaves a Finder dialog on screen. It selects the
sentence with a real HID drag between the AX frames of its first and last characters, then
requires the AX-reported selection to equal the sentence exactly within 3 seconds. It waits for
the pasteboard to stay unchanged for 1.5 seconds, and posts exactly one Option+F5 down/up at
`.cghidEventTap`, then an Option key-up. It only reads the pasteboard, never copies or writes
it. Every refusal before the key says "no Option+F5 posted". `--dump` lists the window titles
and the first 40 static texts without key events, but it may still open the thread through its
sidebar row. Never type or send a message through the driver.

**The steps that need Etan:** none for the press. What is left is the T3 relaunch in step 0
below (T3AX1). Agents never quit T3 Code, and every agent thread on the M1, the lead's
included, runs inside that T3, so it happens only when the lead reports every M1 turn idle.
Threads survive the relaunch. His own press at the M1's keyboard stays a valid alternative to
the driver.

## Producing the proof

The collector reads the resident's real artifacts only and never sends input. The release
proof's one Option+F5 is posted by the documented driver,
`scripts/release-proof/t3-optf5-drive.swift` (run by `run-try.sh`), or pressed by a person at
the proving Mac's own keyboard (orc ruling, 2026-12-02). Automated tests use the preload's
fixture paths, whose proofs are `test` receipts that every verifier refuses.

0. **Quit and relaunch T3 Code first** (RULINGS 2026-10-18T14:40:22Z). T3 is Electron, and
   Chromium keeps its accessibility tree off until an assistive client turns it on. A T3
   process whose tree an earlier AX inspection already enabled would hide exactly the
   Option+F5 failure this proof exists to catch (T3AX1).
   **Open limit:** the driver turns that tree on itself (`AXManualAccessibility`) and reads it
   to find and select the sentence before it posts Option+F5, so a driver-made proof cannot
   catch the failure this step exists to catch, even right after a relaunch.
1. Write a fresh synthetic paragraph to a file, and post the same paragraph so it renders in
   a T3 assistant message. Keep it to one short plain sentence with no markdown, so the TTS
   history text is the selection verbatim. Use only public text.
2. Arm:
   ```bash
   bun scripts/t3-optf5-proof.ts start \
     --state docs.local/<release>/t3-proof-state.json \
     --t3-app "/Applications/T3 Code (Nightly).app" \
     --expected-text-file docs.local/<release>/synthetic.txt
   ```
   This records:
   - the installed `/Applications/VoiceBar.app` `GitCommit`, `BuildTimeUTC` and full-content
     digest;
   - the T3 build;
   - the current end of `~/Library/Logs/voicelayer/voicebar-err.log`;
   - the time.

   It refuses unless exactly one VoiceBar runs from the installed bundle, with an
   `mcp-server-daemon` child. Both processes must have started in a later second than the
   bundle was installed, and the VoiceBar process's mapped executable (per `lsof`) must be
   the very file installed at the bundle path. The child must run `bun run` with the installed
   `Contents/Resources/src/mcp-server-daemon.ts` path (resolved inside Resources), and must
   have started after that script was installed or replaced. Process timestamps use C locale.
   So a bundle swapped under an old running
   VoiceBar, including a staged directory moved into place, cannot certify itself.
3. With output muted, the driver (or a person) selects the paragraph in the rendered
   assistant message (not the composer) and posts **Option+F5 once**. Let it finish.
4. Collect:
   ```bash
   bun scripts/t3-optf5-proof.ts finish \
     --state docs.local/<release>/t3-proof-state.json \
     --out docs.local/<release>/t3-optf5-proof.json
   ```
   The helper reads only what the resident wrote after `start`, and requires all of these:
   - the bundle digest is unchanged since `start`;
   - exactly one `selection_capture`, logged by that same VoiceBar process, with
     `frontmostApp=com.t3tools.t3code` and `outcome=completed` (any other outcome is a read
     error);
   - a `utf16_count` equal to the expected paragraph's length (one trailing newline from a
     triple-click is tolerated), which ties the capture to the paragraph without logging text;
   - exactly one `speak_text` command UUID since `start`, and it comes after the capture;
   - exactly one new TTS history entry (`/tmp/voicelayer-history.json`), within 30 s of the
     capture.

   It stores hashes only, never the paragraph text (RULINGS 2026-10-18T02:53Z: request logs
   stay redacted). That includes the sha256 of the capture line, the `speak_text` line and the
   history entry. A hash mismatch still writes the failing proof as a record and exits
   non-zero. The gate refuses that proof too.

Any failure means the release is NOT live. Fix forward; do not edit the proof.

**Release vs test receipts.** A proof is a `release` receipt only when it is collected from
the resident's real paths: `/Applications/VoiceBar.app`, the VoiceBar log and
`/tmp/voicelayer-history.json`. The `--app`, `--voicebar-log` and `--history-file`
overrides work only under the bun test preload. Their proofs are `test` receipts, and the
gate rejects those.

`bun scripts/t3-optf5-proof.ts bundle-digest --app PATH` prints a bundle's digest.

## Known limits

- The threat model is accidental omission, not malicious forgery (lead ruling, 2026-10-18).
  Cryptographic anti-forgery is out of scope. `check` validates the proof JSON against the
  delivered bundle and does not re-read the resident's logs, so a hand-written proof would
  pass. Never write or edit one by hand.
- The `speak_text` command UUID is not on the `selection_capture` line. It is tied to the
  keypress by the time window, the single-command rule and the length match, not by an
  id. Logging the id on the capture line needs a VoiceBar change.
- Nothing in `EtanHey/homebrew-layers` itself rejects a hand-written tap commit yet. A
  tap-repo CI check is a separate follow-up. Until then, this runbook forbids raw tap writes.

## Recorder exit remains unconfirmed

A failed take can report “Recorder exit unconfirmed” with a retained recovery WAV.
VoiceBar shows an explicit failure and refuses new capture; it never claims that
it is recording. A late proven recorder exit clears this owner automatically.
If exit is never proven, capture stays blocked until the daemon is restarted.
There is no automatic forced reset: releasing an unproven microphone owner could
admit a second recorder. Keep the named recovery WAV; finish any active voice
operation and use the normal idle-safe restart procedure before recording again.
This is the documented review-I2 P3-5 limit, not installed/live recovery proof.
