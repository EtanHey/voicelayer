# VoiceBar release runbook — the T3 Option+F5 gate

> Etan, 2026-10-18: "the fact t3 code mark+option+f5 broke like that is an unacceptable
> regression ... make sure it absolutly never happens again".

2.2.45 shipped with Option+F5 broken in T3 Code. Back then the T3 check was an acceptance
rule, and nothing in the release path consumed it. Now VoiceBar reaches users through one
script, `scripts/promote-voicebar-release.sh`, and that script **refuses** without a matching
installed-candidate T3 Option+F5 PASS proof. It uploads the release asset, opens the
`EtanHey/homebrew-layers` formula and cask PR, and verifies the merged recipes on rerun.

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
   Open the pull request to main with this commit now, and let its required checks pass before the
   install. GitHub's Linux runs the test files in another order than a Mac: 2.4.25 passed on the M1,
   was tagged, and then failed there in `publish.yml`.
2. **Install exactly that build on the M1** (see "Where the proof runs: the M1"). Check
   old helper shutdown as described below before allowing the candidate to start. Install it
   from that `VoiceBar.zip` or app through the M1's update gate, not through the cask: the
   cask is what reaches users, so it cannot come first. Confirm with
   `scripts/voicelayer-deploy-check.sh` → `DEPLOYED`.
3. **Produce the proof** (below), with output muted.
4. **Record, commit, tag.** In a checkout at the build commit:
   ```bash
   bun scripts/t3-optf5-proof.ts record --proof "$PROOF_JSON" \
     --app /Applications/VoiceBar.app --out release-proofs/vX.Y.Z.json
   git add release-proofs/vX.Y.Z.json && git commit -m "release: vX.Y.Z installed-candidate proof"
   ```
   Set `PROOF_JSON` to the file named on the runner's `PASS` line, or to the collector's
   `--out` file after a successful human press. `record` runs `check` against the app first. Land that commit (it may only add the file),
   then tag it with `scripts/tag-voicebar-release.sh X.Y.Z` (never `git tag` by hand). Push
   the tag it printed only when you mean to publish; CI's gate passes and publishes the npm
   package.
5. **Create the GitHub release** once the tag has published successfully. If the release
   already exists, verify the tag and reuse it. Leave the ZIP upload to promotion.
   ```bash
   gh release create vX.Y.Z --repo EtanHey/voicelayer --verify-tag --generate-notes
   ```
6. **Open the tap PR** with the committed file as the proof:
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
   2. requires a clean tap on up-to-date main or this version's pending release branch,
      with no unrelated unpushed commits;
   3. verifies the published npm tarball checksum and uploads the ZIP only if absent, then
      downloads the published ZIP and requires it to be byte-identical (never overwrites it);
   4. writes the formula (npm url + sha256) and the cask (version + ZIP sha256);
   5. runs the tap-check verification with the proof;
   6. commits both files on `release/voicebar-X.Y.Z`, pushes that branch and opens or
      reuses a pull request against main. The script never merges it.

   Retry the same command after a push failure. The script reuses the single pending release
   commit only when its version, both checksums and full file contents match the intended
   release delta. A diverged tap or unrelated pending
   commit is refused; reconcile it before retrying.

   Any failure stops it. The tap is not touched before the published asset is confirmed, and
   its edits are reverted if the tap check fails.

7. **Verify the merge.** A `PENDING` line means delivery is incomplete. Keep the tap
   checkout as the script left it. Review and merge the linked PR through the tap's normal
   process, then run the printed command from the same directory. It checks the proof and
   published artifacts again and compares both recipes on origin/main byte for byte with
   the expected files. Only `[promote-voicebar-release] PASS` confirms delivery.
   If main advanced with different
   recipes, stop and inspect the difference before retrying.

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
  classification is unavailable. On a push to `main`, `test` and `ratchet` always run; Swift is skipped
  only if the PR's own run already tested exactly the same files (`scripts/main_tree_proven.py`). A
  release-only PR never counts as such a run, because it did not run the Swift tests.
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

- **Old helper shutdown.** At idle, before the update, record the old VoiceBar PID and
  its recognizer, polish and voice helper PIDs and parent relationships with
  `ps -axo pid,ppid,etime,pcpu,rss,comm`. During the gated shutdown, confirm those
  processes have exited before starting new helpers. If one survives, hold the relaunch
  and proof. Recheck its PID, start time and executable against the old process, then
  use the owner's normal shutdown procedure. If ownership is unclear or it persists,
  stop and escalate. Never terminate by process name. Recheck after relaunch for a
  second recognizer, polish or voice process left by the older VoiceBar before proving.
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
  Run one T3 process from that bundle for the entire proof, including a proof made with a
  human press. If using `T3_APP` or `--t3-app`, point it at that running build.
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
   Run the command in the proving Mac's GUI session with Python 3, Bun and Swift on PATH.
   The entire try has a 28-minute deadline inside the 30-minute harness cap. It waits
   `PRE_SLEEP` (75 s) for the synthetic reply to finish, then admits load below `LOAD_MAX`
   (12). These waits have about 3 minutes total with two attempts. It exits if load stays
   high past that cutoff. `ATTEMPTS=1` reserves time for one attempt instead of two.

   The collector has up to 120 seconds to arm each attempt. The driver starts only after
   the live collector publishes a fresh ready file for that attempt. The driver has up to
   90 seconds, inside the 10-minute capture and finish allowance. A pre-key refusal stops
   and reaps the collector. The runner releases Option only after the driver reaches the
   keyboard boundary, then waits for the collector. It waits 20 seconds before retrying a
   failed capture after a confirmed press, provided the deadline still permits an attempt.
   A collector admission or integrity refusal ends the try. On cancellation or deadline,
   the runner stops its owned processes and gives post-key Option cleanup a short window.

   Supply an existing release directory below this checkout's ignored `docs.local/`. Each
   invocation makes a new owner-only `proof-try-<N>-<random>/` directory there. The watcher
   writes `pbwatch.log`, and each `attempt-<A>/` holds its state, collector and driver logs,
   any Option cleanup log, and any proof. Exit 0 and the `PASS` line identify the proof file.
   Review private logs locally before sharing even an excerpt.
   For a press by a person, start the collector below. The capture window is 9.5 minutes
   after arming.
   ```bash
   bun scripts/t3-optf5-proof.ts run \
     --state docs.local/<release>/t3-proof-state.json \
     --t3-app "/Applications/T3 Code (Nightly).app" \
     --expected-text-file docs.local/<release>/synthetic.txt \
     --out docs.local/<release>/t3-optf5-proof.json
   ```
3. Allow up to 3 tries (`run-try.sh docs.local/<release> 2`, then `3`). 2.4.8 and 2.4.9 both
   passed on try 3. Diagnose a refusal before starting another try.
   - A failed selection capture can leave `copy_resolution=clipboard_changed` in
     `voicebar-err.log` after a fresh VoiceBar launch (the open AFTER-WEAVE 8 defect,
     seen on 2.4.6 through 2.4.9). A failed capture or a capture window without a result
     can be retried within the same try after a confirmed press.
   - An unverified selection, changed focus, or missing or ambiguous sidebar row ends the
     try before Option+F5. Check the front T3 window before another try.
   - `swift scripts/release-proof/t3-ax-find.swift` reports counts only. Its `--raw-private`
     mode exposes window titles and AX text from other threads. Only the operator should run
     it, outside the runner, and any saved output belongs in an owner-only, ignored directory.
     Keep raw output out of shared receipts. AX inspection can itself turn on Chromium AX.
4. After PASS follow the record, commit and tag step above.

**What the driver does.** The driver checks the proof host and live collector admission before
activating T3. It verifies the expected file against the collector's hash and checks that exactly
one T3 process matches the configured bundle and admitted process identity. It brings that process
frontmost and enables Chromium accessibility (`AXManualAccessibility`). The focused window
must contain the rendered sentence or the one proof-thread sidebar row. The driver can open that
row by AXPress or a click. Use the sidebar because `t3-thread://` opens a Finder error
dialog on the proof Mac. The driver uses the first and last character frames in that window for
the HID drag and requires an exact AX selection from the rendered text's web area within 3 seconds.

After the pasteboard stays unchanged for 1.5 seconds, the driver rechecks the T3 runtime, window
focus, exact selection, and live admission immediately before one Option+F5 down/up at
`.cghidEventTap`. It releases Option after the press. It reads pasteboard change counts and
emits redacted diagnostics. Every pre-key refusal reports that no Option+F5 was posted.
Never type or send a message through the driver.

## Producing the proof

The collector reads the resident's real artifacts only and never sends input. The release
proof's one Option+F5 is posted by the documented driver,
`scripts/release-proof/t3-optf5-drive.swift` (run by `run-try.sh`), or pressed by a person at
the proving Mac's own keyboard (orc ruling, 2026-12-02). Automated tests use the preload's
fixture paths, whose proofs are `test` receipts that every verifier refuses.

The driver needs no T3 relaunch. Agents never quit or relaunch T3 Code.
**Optional keyboard check (T3AX1).** A person pressing Option+F5 may relaunch T3 first
and avoid AX inspection to test capture with Chromium's accessibility tree still off.
A driver-made proof cannot test this because the driver enables the tree itself
(`AXManualAccessibility`) before selecting the sentence.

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
   - the build label of the unique running T3 process matching `--t3-app`, its process
     identity, and the inode mapped at its executable path. If that inode differs from
     the file on disk or the plist changed at or after launch, the proof records
     `unknown (self-updated since launch)` for the T3 build;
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
   The T3 identity probe reads process and bundle metadata without accessing AX.
3. With output muted, the driver (or a person) selects the paragraph in the rendered
   assistant message (not the composer) and posts **Option+F5 once**. Let it finish.
4. Collect:
   ```bash
   bun scripts/t3-optf5-proof.ts finish \
     --state docs.local/<release>/t3-proof-state.json \
     --out docs.local/<release>/t3-optf5-proof.json
   ```
   The helper reads only what the resident wrote after `start`, and requires all of these:
   - the bundle digest and the unique running T3 identity are unchanged since `start`;
     for a human press, keep that T3 process running throughout because the resident capture
     line carries the bundle ID;
   - exactly one `selection_capture`, logged by that same VoiceBar process, with
     `frontmostApp=com.t3tools.t3code` and `outcome=completed` (any other outcome is a read
     error);
   - a `utf16_count` equal to the expected paragraph's length (one trailing newline from a
     triple-click is tolerated), which ties the capture to the paragraph without logging text;
   - exactly one `speak_text` command UUID since `start`, and it comes after the capture;
   - exactly one new TTS history entry (`~/.local/state/voicelayer/media/voicelayer-history.json`), within 30 s of the
     capture.

   It stores hashes only, never the paragraph text (RULINGS 2026-10-18T02:53Z: request logs
   stay redacted). That includes the sha256 of the capture line, the `speak_text` line and the
   history entry. A hash mismatch still writes the failing proof as a record and exits
   non-zero. The gate refuses that proof too.

Any failure means the release is NOT live. Fix forward; do not edit the proof.

**Release vs test receipts.** A proof is a `release` receipt only when it is collected from
the resident's real paths: `/Applications/VoiceBar.app`, the VoiceBar log and
`~/.local/state/voicelayer/media/voicelayer-history.json`. The `--app`, `--voicebar-log` and `--history-file`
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
