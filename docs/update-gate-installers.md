# Installer integration (G4, update-button §3 / §5 slice 8, script half)

## Cask postflight availability (G4d)

Homebrew removes all services, deletes their plists, quits VoiceBar and replaces
its bundle before running setup. Postflight restores availability for the bundle
Homebrew will keep; it never requests an update lease or calls `runGatedInstall`.
Promotion renders the tap to explicitly call `voicelayer setup --cask-postflight`. For old-cask compatibility, no-flag setup with the canonical installed bundle uses the same
availability path. Manual nested setup (`VOICELAYER_INSTALL_OPERATION`) instead
validates its lease and never owns recovery, including on failure.

* Absent means `lstat` returned ENOENT. Under the shared `.bootstrap-lock`, setup
  rechecks stopped VoiceBar, daemon, direct CLI, decoder and audio-process evidence and exclusively initializes OPEN through
  `initializeSupervisedVoiceGate`. Retained `.bootstrap`, `.lock`, `.admissions`,
  `.controller` and `.voice-diag.json` evidence refuses initialization. Signals
  SIGINT, SIGTERM, SIGHUP and SIGQUIT unwind the owned mutex; cleanup errors are
  reported separately. Existing locks are named and never reaped.
* An OPEN gate needs only canonical agents and startup. Its bytes are unchanged.
* A closed gate whose controller receipt names a live process identity receives
  **plists only**, with no enable, bootstrap, kickstart or open. Identity uses the
  same PID/start-time/executable check as `--validate`. The updater exports its
  operation as `HOMEBREW_VOICELAYER_INSTALL_OPERATION` because brew uses `env -i`.
  Postflight validates that exact lease with `--validate` before trusting it.
  The owning controller's EXIT restoration starts VoiceBar after all mutations.
* Faults print a loud `RECOVERY_REQUIRED`, retain gate bytes and evidence, and
  restore both agents and VoiceBar from `/Applications/VoiceBar.app`. Verified
  canonical startup returns zero so brew keeps that bundle instead of deleting
  a running bundle during revert. Agent errors remain loud even if app startup
  succeeds. Only failure to establish availability returns nonzero; plists stay.
  A live controller always fences startup, including on validation failure.

`--restore-availability` is internal, omitted from autostart help, and requires
setup's marker plus a read-only live-controller fence before startup. Relay setup
has an internal plist-only branch and a startup repair branch without bootout or
force-kick. Ordinary standalone relay configuration retains its existing behavior.
Setup verifies the running PID's executable is the canonical bundle, rather than
accepting any VoiceBar process. It observes asynchronous launchd startup before
using `open`, which is allowed only for an absent job or one that never started.

Under `VOICELAYER_TEST_ISOLATED=1`, setup and both installers reject HOME and
launchctl outside the run root before actions. Setup and startup restoration also
check the canonical app's resolved path. The real script-chain tests use relocated
paths, brew's filtered environment, real live controller identities, actual bundle
moves on revert, and checks of the final running bundle/version. They cover absent,
OPEN, closed/live, malformed, locked and orphaned states, nested failure, internal
mode refusal, isolation and mutex signal cleanup. These are isolated proofs, not
real cask, launchd or installed-app qualification.

Promotion renders a legacy `postflight do` with
`system_command ... must_succeed: false` and a visible terminal repair message.
Homebrew 7's declarative `postflight_steps` sandbox blocks launchd and
LaunchServices; its legacy flight block runs unsandboxed. Nonzero setup status
must retain the bundle. See [G1 compatibility and the Homebrew follow-up ledger](update-gate-first-install.md#g1-old-updater-new-formula-scripts).
Lease-less 2.2.58 Cellar dedupe/autostart repair calls use availability only;
lease-holding callers retain exact validation and controller-owned restoration.
Old cask + new formula keeps no-flag setup compatibility. Neither availability
pairing requires a target SHA. Real installed qualification is separate.

Tap follow-up: move the cask's uninstall
`delete:` of LaunchAgents to `zap` only. This PR does not change the tap or qualify
its earlier stop/delete/replace sequence as an idle-gated update.

## Protected installation

Consumes the merged G1/G2 voice-side API on main: REQUEST → acknowledge → PREPARE → COMMIT,
without adding transitions. Only APPLIED COMMIT starts mutation. A second request
cannot repeat installation. Nested helpers validate the same committed lease and
live controller. Busy waits with the participant phase and Ctrl-C; precommit exit
CANCELs its own generation. No stop/cancel signals are used to drain. After commit,
admission remains closed for qualified completion/recovery; failure never reopens it.

The production participant provider now calls G3's authenticated
`voicelayer/speech` control endpoint with `update_gate_drain` and the exact lease.
It validates native and daemon zero-work/zero-archive ACKs plus their
PID/incarnation identities. Each new refresh invalidates the previous receipt;
PREPARE, COMMIT and the postcommit quit each require a fresh round trip. The
synchronous G2 verifier fences the same lease and receipt age under G1's lock.
Process births, executable names and the daemon's native parent are sampled just
before and after each locked proof; no process-table reads run inside the lock.
A receipt may be at most one second old, including time in flight and sampling.
Missing/UNKNOWN participants and lost transport replies retry within the bounded
precommit window; malformed/mismatched replies and identity changes refuse.
A timeout never proves idle.

After APPLIED COMMIT, the controller waits a 100 ms fault-publication grace period,
refreshes G3 evidence (up to four drain attempts on UNKNOWN) and issues exactly
one authenticated `update_gate_quit`. Quit authorization retries only mkdir-lock
contention with up to 100 acquisition attempts and 2 ms sleeps (at most 198 ms
sleeping), capped also at 250 ms elapsed or the original receipt's one-second age
minus a 50 ms post-sample reserve.
The quit RPC itself is never retried. Exit verification uses the same acquisition
schedule, capped at 250 ms or the remaining polling deadline.
An ACK still requires observed exit. If a written quit loses its reply through
socket disconnect or timeout (or G3 reports UNKNOWN after its native connection
drops), the controller verifies the outcome rather than reporting a plain
install failure: both pinned processes must be absent, no
VoiceBar executable may remain in the process table, and G2 must still observe
the exact COMMITTED lease with no diagnostic or admission records. It observes
exit with a five-second polling budget. Confirmed absence can finish the final poll
just past the deadline; otherwise expiry refuses.
Same-start-time `<defunct>`/`(basename)` participants, empty ps while a PID exists,
and unreadable process evidence keep polling without authorizing installation.
A reused PID or competing VoiceBar refuses immediately. Deadline exhaustion,
explicit refusal, malformed reply, changed lease, diagnostic or ledger entry stops UNKNOWN,
writes the recovery receipt and keeps admission closed. Nothing force-stops a
participant or reopens the gate. Nested helpers validate the retained COMMITTED
lease and the controller's PID, start time and executable name recorded in the
operation environment after participant exit, without requesting new ACKs.
COMMIT's installer proof callback durably writes `<gate>.controller` under that
same G1 lock before controlled quit: `{ version: 1, lease: { operationId,
generation }, pid, identity }`. Exclusive staging, rename, fsync and macOS
F_FULLFSYNC match gate persistence. Nested validation requires this receipt's
lease, PID and identity to match the committed lease and environment; live
identity samples must also match. Missing, unreadable, malformed, foreign or
stale receipts refuse UNKNOWN, including legacy gates without a receipt.
Release/Cancel and verified finalization/recovery must remove only their matching
receipt. An existing controller receipt refuses before REQUEST, without changing
OPEN. A foreign/unreadable receipt appearing later returns false from the COMMIT
proof so Cancel can restore OPEN; it does not throw inside G1. Foreign receipts
are retained, never overwritten or reaped. Voice admission never reads
the sidecar; the strict gate format and Swift decoder remain unchanged.

**NOT_GREEN for installed use:** This wires the G3 participant contract; staged
target verification, bootstrap, durable owner/reconnect hardening and qualified
completion/recovery are still separate work. The target SHA environment value
alone proves nothing. Do not enable the updater button or claim installed-app
qualification from isolated tests.
The synthetic proof provider still requires the isolated preload flag, a
nonsymlink run root in this checkout's `.test-tmp`, a private random-token marker
naming the live preload PID, and a nonsymlink proof inside that run. Flags alone
do not qualify it. Invalid harness evidence never falls through to live sockets.
Programmatic participant injection for controller tests requires that same proof
and live capability; it is unavailable in production. A malicious same-user
process can forge test files, so this is not an authentication boundary or
installed-runtime evidence. On the production reply channel, the daemon builds
the native receipt from the HMAC-verified native ACK; the installer trusts the daemon
for that verification. A same-user socket owner can forge replies. Outside
isolation the controller refuses a noncanonical gate path, including state and HOME overrides; the canonical root
is the OS account home, not caller HOME. The installer also refuses a
noncanonical MCP socket path, including socket and temp-root overrides.

Recon inventory (scoped scripts, launchd, flow-bar/build-app.sh and src/cli):

| Entry/path | Guard before mutation |
| --- | --- |
| `voicelayer update` → `scripts/voicelayer-update.sh` | Before package git/bun/npm/formula mutation, cask sync, setup/hotkey repair and restart; both lifecycle opt-outs still gated |
| `scripts/lib/brew-cask-sync.sh` | Direct sync/reregister/tap/brew mutation requires an inherited operation; read-only queries and command simulation unchanged |
| `voicelayer build-app` → `flow-bar/build-app.sh` | Before stop, relaunch, any `/Applications` bundle write or resident launchd install; nonresident `.noindex` builds with both lifecycle opt-outs take no lease |
| `scripts/release-voicebar.sh` | Ungated artifact cleanup/build: changes only release output, with staging disabling resident lifecycle |
| `scripts/promote-voicebar-release.sh` | Ungated publication/tap writes, no local install; existing T3 release proof remains mandatory |
| `voicelayer setup` / direct `src/cli/setup.ts` | Before setup command plan/restarts; child env explicit |
| `launchd/install.sh` | Before retired agent unload/removal; backup-plist mode does not touch VoiceBar |
| `scripts/install-voicebar-autostart.sh` | Before plist writes, bootout/bootstrap/kickstart, including reload/no-start/preserve-load-state |
| `scripts/install-voicebar-f5-hidutil.sh` | Ungated standalone Settings relay configuration: only its hidutil helper/plist/LaunchAgent, never VoiceBar/daemon restart or replacement; legacy Karabiner installer delegates here |
| `voicelayer doctor` → dedupe `--apply` | Before controlled quit, unload, bundle moves and autostart repair; no osascript/pkill stop; inventory stays read-only |
| `scripts/voicelayer-verify.sh` | Confirmation precedes admission, including skip-build; inherited re-exec skips the already-approved prompt. Unusable for acceptance until verified completion reopens voice |
| `scripts/auto-f5-verify.sh` restoration | Requires an inherited operation before invoking an older main checkout's build. Restore remains unusable until the owning completion/recovery flow exists |
| UI e2e build/release staging helpers | Delegate to guarded build; isolated test process cleanup is not a resident installer |
| `bar-stop`, recording Stop/Cancel; runtime hidutil mapping | User/runtime controls, not installation; remain usable |

Shell callers capture one observed VoiceBar bundle and the canonical job's loaded
state before the gate can quit it. Unknown/ambiguous process evidence refuses
before REQUEST. The owning re-exec arms EXIT/HUP/INT/TERM/QUIT restoration at
script entry, before argument checks and nested validation. Nested helpers do
not restore early. On success or failure, an already-running VoiceBar is left
alone; otherwise the loaded canonical job is kickstarted, then observed for up
to 50 × 100 ms before falling back to `open` of the observed bundle, followed by
the same bounded observation. A failed kickstart is also observed before fallback.
Restoration never releases the gate, repeats quit or changes the original failure
status; inability to restore reports RECOVERY_REQUIRED and a nonzero exit.
This covers verify's normal build, skip-build, validation/build failure and
signals, autostart default/preserve-load-state, update --no-stop, dedupe --apply
--no-stop and retired-agent cleanup. Opt-outs suppress the caller's lifecycle
actions, not recovery after the gate's controlled quit. A dormant app is not
started by recovery. Build-to-/Applications restores the original QA/candidate
bundle if it would otherwise have left that instance alone; it does not launch
the newly built target in that case. Dedupe instead selects the verified
canonical bundle as its recovery target before moving the original stray into backup. The parent updater
also adopts that target only after its canonical identity/signature check, so a
nested dedupe cannot invalidate the parent's restoration path. Only after
autostart repair does dedupe run [bounded backup cleanup](install-and-update.md#voicebar-copies-moved-by-the-updater).
It excludes the active recovery target. Build refuses an
unexpected process after controlled quit instead of force-stopping it. These are
isolated whole-script proofs, not installed-app qualification.

Follow-up rows: tap cask preflight/uninstall hook and old saved recipe ordering
(separate tap qualification); golems deploy-local-prod cross-repo integration;
staged-target proof; controller incarnation/reconnect hardening
and durable host job (slice 7); bootstrap/verified postcommit completion/recovery;
Swift/Bun and installed real-agent proof. SIGKILL/crash before commit leaves a closed
lease: proven owner-death recovery is a provider-slice blocker, never an age-based
reopen. The wired G3 live endpoint and postcommit exit check require installed
real-agent qualification. No updater button may ship enabled on this evidence.

Surface sweep: entry points/clients are listed above; providers use fresh
authenticated G3 round trips plus G2 callbacks (with qualified synthetic fixtures
in tests); G1/G2 wire contracts unchanged; reverse states tested
are busy→idle, precommit Cancel, duplicate update, stale/mismatched evidence,
controlled-quit reply loss, verified exit and UNKNOWN recovery; connections are local
persisted gate/ledger with inherited controller lease (SSH/job recovery deferred).

Final review: all updater transitions use `updateVoiceGate`; acknowledgements use
`acknowledgeVoiceDrain`, with no G4 commit implementation. REQUEST, drain acknowledgement, PREPARE and COMMIT retry only the acquisition's
`UPDATE_GATE_LOCKED` result, before any identity resample. These use up to 100
attempts with 2 ms sleeps (at most 198 ms sleeping), capped at 250 ms elapsed;
receipt-backed operations additionally use the original receipt's one-second
expiry minus a 50 ms post-sample reserve (the review measured about 4 ms).
No retry refreshes trust or resamples processes between failed acquisitions.
A real refusal or fault is final. Initial/nested read-only observations and CANCEL
retain eight attempts with seven 25, 50, 100, 200, 250, 250, 250 ms sleeps
(1125 ms total), retrying UNKNOWN only while the lock is observed, or an explicit
acquisition error. These paths do not consume participant receipts. The idle-drain
loop polls every 200 ms. Postcommit UNKNOWN drain refreshes make at most four live
round trips separated by 25, 50 and 100 ms; they never authorize an idle guess.
Cancel exhaustion emits RECOVERY_REQUIRED and a private fsynced recovery receipt
beside the retained lease. No foreign lock or ledger entry is removed.
Proof callbacks return false on exceptions before G2's safeGateLock handles them;
a transient proof read cannot poison the gate or orphan its lock.
SIGINT/SIGTERM/SIGHUP/SIGQUIT before COMMIT Cancel the owned lease. After COMMIT,
the controller stays alive until its installer completes and reports the child's
exit status. The installer has a separate session/process group; terminal Ctrl-C
does not reach brew/ditto or invalidate nested owner-PID checks. The visible message
is “Ctrl-C will not stop the installer”. No postcommit signal cancels the lease.
Admission remains closed after success or failure pending verified completion.
Help/invalid arguments and simulations take no lease. A no-command helper validates
an inherited operation in a subprocess or returns refusal without exec.
The shell guard resolves Bun via `/opt/homebrew/bin/bun`, `~/.bun/bin/bun`, then
PATH; missing Bun refuses clearly before mutation. Preload fixtures may substitute
candidate paths so tests never execute a host installer binary. Cask helpers use
the refreshed PACKAGE_ROOT after formula upgrade, since the old keg can disappear.

Settings calls the F5 installer via `/bin/bash` from bundle resources (Swift
`runRelaySetup`). It must work without daemon sources or Bun on GUI PATH. The
relay-only installer is excluded from update admission; an update still owns its
gate across the whole job, including when it invokes this independent helper.

## Bounded precommit drain and diagnostics

REQUEST starts a monotonic 120-second deadline (`DEFAULT_DRAIN_TIMEOUT_MS`).
`VOICELAYER_UPDATE_DRAIN_TIMEOUT_MS` may shorten it to 1..120000 ms for tests;
invalid values refuse before REQUEST. New voice work remains registered during
DRAINING. PREPARE retries the full evidence round when its locked empty-ledger
check loses to a registration. PREPARED/COMMITTED remain closed for the swap.
Every locked precommit mutation rechecks the deadline after asynchronous waits.
Even an unsettled refresh yields to the deadline or SIGINT/SIGTERM cancellation;
late refresh results cannot authorize mutation. A PREPARED refresh refusal cancels
immediately; an unsettled PREPARED recheck also has a separate two-second cap
to keep the swap window short. Postcommit recovery is unchanged.

Progress and the timeout identify pending native/daemon roles, PIDs, incarnations
when known, version and last reply, plus each open ledger token, kind and PID.
Modern drain UNKNOWN replies carry informational per-role pending details, so a
native-only timeout names native while an idle daemon is not blamed. A daemon
precheck refusal names daemon and marks native as not requested. Legacy aggregate
UNKNOWN names both roles because neither individual ACK is proven.
For legacy peers, read-only process inventory and installed bundle version supply
best-effort diagnostic metadata only; the installed version is not proof of a
resident's version. Unknown fields stay explicit, never becoming idle evidence.
An old resident can therefore time out with “participant did not acknowledge
(version …)” and return to OPEN without being stopped or replaced.

Expiry runs the existing owned CANCEL path and exits nonzero. Its fsynced private
`<gate>.drain-<operationId>.json` receipt preserves the lease, timeout reason and
participant/ledger status printed to stderr. CANCEL contention keeps its separate
bounded retry and RECOVERY_REQUIRED behavior; no lock or registration is reaped.
The TLA+ acceptance and exact-property mutants live in
`formal/update-gate-cancel/` (also referenced by `formal/update-gate/`).
Native/installed acceptance is NOT_RUN in this implementation lane.
