# Daemon/CLI update admission (G2)

Voice availability and update authorization deliberately differ. AGENTS.md says **"a fix that loses my words is worse than the bug"**. A missing gate must not disable dictation. Daemon/standalone/stdio startup and first voice admission exclusively create an absent OPEN generation-0 record and private 0700 `<gatePath>.admissions` directory under G1's lock. Creation never replaces an existing record or repairs a malformed one.

For malformed/contradictory existing gate data, voice remains available: it admits unregistered, emits a loud fixed diagnostic, and exclusively creates `<gatePath>.voice-diag.json`. The original gate bytes stay intact. Updater requests/acknowledgements refuse UNKNOWN for missing, malformed, contradictory or diagnostic-marked evidence; updater calls never bootstrap. A verified recovery must reconcile evidence and clear diagnostics. Valid PREPARED/COMMITTED gates with a real admissions directory and no fault evidence refuse new voice work with UPDATE_BUSY. DRAINING admits registered voice. Missing or unsafe closed-gate ledgers diagnose and admit voice unregistered; they are never recreated on that path.

Known degraded/diagnostic evidence bypasses the lock before any attempt. Fresh capture ingress (socket record, Ask/converse, waitForInput and direct buffer capture) has a 20 ms async contention budget; other async admissions may retry for 1.5 seconds. Pending admissions carry a capture/speech kind: speech-only Stop spares captures, capture-only Stop spares speech, and Stop without a take ID spares named captures. A take-specific Stop or Cancel leaves pending speech alone. An unscoped Cancel without an ID can cancel both kinds. Playback Stop still reports only whether preparation/playback was stopped; selection Next on the last item does not cancel a pending capture. Synchronous media boundaries spin for at most 2 ms without sleeping before marking a real unregistered admission fault. Startup bootstrap starts only after VoiceBar connection setup (and MCP listener/stdio server.connect), detached with a 1.5-second async contention budget. Updater/ack polling collisions refuse without writing diagnostics: a live lock holder is not fault evidence. Exhausted contention (including a stale lock), bootstrap/registration/persistence failure or other gate fault admits voice unregistered and marks UNKNOWN; only a successfully observed PREPARED/COMMITTED gate returns UPDATE_BUSY. Diagnostics preserve the first-seen timestamp/pid and log at most once per minute per path. Diagnostic-file creation failure attempts a directory refusal marker; the process also retains UNKNOWN in memory. Recovery must reconcile evidence and restart the participant. Updater faults return REFUSED/UNKNOWN (acknowledgements return null), including lock contention and throwing proofs. Adapter bodies release G1’s lock after a fault only when a diagnostic file/directory positively exists; if both marker forms fail, the lock is retained as the evidence while voice still fails open. G1 observers also treat diagnostic entries as UNKNOWN. Only owned staging files are cleaned, and an unremovable lock remains refusal evidence. Release retries only its own record with exponential backoff for the process lifetime. Ownership mismatches return failure under the lock rather than throwing and orphaning it. Non-contention release failures preserve the record for recovery. No code reaps another owner's lock. Updater REQUEST/PREPARE/COMMIT and drain snapshots retire only dead-proven registration owners under G1: ESRCH (PID absent), a differing OS process start time (PID reuse), or a positively observed Darwin SZOMB owner. Start time comes from sysctl KERN_PROC_PID, including other users' PIDs after kill(0) returns EPERM. A legacy record without startTime can prove reuse only when the current PID birth is strictly later than the record file's mtime; equal/earlier/unavailable evidence remains UNVERIFIABLE. Age never authorizes retirement. Live, malformed and unverifiable owners remain, named in stderr with their ledger token and PID at most once per name per minute. These are admission tokens; P0's Update when idle summary owns native/daemon participant names, so the two do not repeat participant reports. Records move intact to a private sibling `<gatePath>.admissions.retired/<uuid>/record.json` with `reason.json` written first; the newest 50 completed retirement proofs are retained. Pruning only unlinks the two regular files of validated UUID retirement directories; live records, symlinks, unknown entries and incomplete evidence are never removed. Reap and retention failures are named and retain refusal.

Registered operations have 0600 JSON ledger records `{token,pid,incarnation,generation,startTime?}`. Degraded voice has no ledger record. Write-and-rename provides cross-process visibility; ledger registration/release never does F_FULLFSYNC on the capture path. Gate-state transitions reuse G1's fsync/rename/parent-fsync/F_FULLFSYNC writer; bootstrap uses its exclusive hard-link publication mode with the same sync barriers. The lock remains G1's nonrecursive mkdir. The preload forces every path into its run root.

Only an operation's own archives can delay its admission release. Transient failed writes share one retry driver per archive, with exponential backoff capped at one second until durable or dropped; successful retries immediately release the original waiters. A deterministic dropped write affects its own archive, not future/unrelated operations. Physical exit uncertainty still retains admission. Ask spans prompt→capture→answer; queued selections carry required admission scopes through preparation, start and cancellation. Stop/Cancel, mute, silent think, paused replay/restart and admitted Next remain usable during drain. Historical replay/readback is new work and is gated before acknowledgement. MCP replay launches VoiceBar inside admission. Concurrent same-selection requests recheck identity after admission and duplicate arrivals are no-ops.

Trusted updater API: `updateVoiceGate(REQUEST|CANCEL)`, `acknowledgeVoiceDrain(lease, proof)`, and `updateVoiceGate(PREPARE|COMMIT, proof)`. The old storage `applyUpdateGateCommand` routes to this same admission-aware path; there is no second exported command implementation that skips the ledger. Prepare/commit recheck the empty ledger and current synchronous participant/target proof under the lock. Mutate only on APPLIED COMMIT; UNCHANGED never repeats installation. Missing proof refuses UNKNOWN; persisted preparation is insufficient.

G3/G4 must supply live native/daemon identity, pending-handoff, archive-durability, competing-owner and staged-target probes. Never accept those assertions from unauthenticated clients. Drain never writes Stop/Cancel signals.

Surface sweep: entry points cover MCP speak/ask/converse, raw socket speech/record/retranscription/previews, CLI fallback and exported media boundaries. Shared handlers cover daemon/standalone/stdio; admission precedes backend selection. Focused tests exercise fresh/corrupt state, lock races, retries, teardown, archive isolation and controls. Touched-area suites cover existing capture/playback/ingress contracts. Native F5/History/quit, Swift/Bun runtime parity, installer/cask integration and installed-app/agent proof remain lead/G3/G4 qualification. Harness latency is not real-app onset proof. No app build/install or live gate/socket operation was performed in this lane.

## Known gaps → G3 contract

These are G3 entry criteria, not fixes implemented in G2d. The updater remains NOT_GREEN for replacement until the native/updater protocol proves them across processes.

- **Commit race (SHOULD-FIX 3 / Macroscope :75):** APPLIED COMMIT alone does not authorize quit, unload or replacement. Before the first mutation, wait a short, explicitly specified grace period, then re-check diagnostic entries, the admission ledger and participant identity/acknowledgements. Any new marker/record or missing/contradictory evidence aborts the swap and enters recovery. G3 must supply a serialized abort/authorization handshake and a race test so a fail-open admission after the initial snapshot cannot be missed; a grace timeout never turns UNKNOWN into idle.
- **Crashed updater lease (SHOULD-FIX 4):** prove owner liveness using process identity, not PID age alone. A proven-dead lease owner becomes durable fault evidence so voice uses immediate unregistered admission. Unverifiable liveness is UNKNOWN. Never expire/reap a lock, silently reopen a generation, or mutate an app merely because a heartbeat is old. Test death in DRAINING and PREPARED.
- **Verified recovery and orphaned registrations (NIT 2):** if closeSync or lock removal fails after a registration rename, the caller may return an unregistered fallback while the published ledger record has no release closure. It remains blocking evidence. Recovery must reconcile those records, retained locks, diagnostic markers and uncertain PREPARED/COMMITTED bytes, prove the owning operation/process is no longer active, and only then retire owned evidence and restart/rejoin the participant. Updater reconciliation now moves dead-proven registrations with reason evidence; it never ages them out. Legacy records without OS start times can be retired on positive PID absence, a proven zombie, or a PID born strictly after the record mtime. Live or unverifiable owners and all locks/diagnostics still require verified recovery. TS and native registrations capture Darwin microsecond process start time without a subprocess on admission. Qualify recovery without stopping live dictation and preserve archived words throughout.

## Native admission and live participant adapter (G3)

`NativeUpdateGate` uses the same nonrecursive mkdir lock, strict state schema and
readable-directory ledger predicate, including enumeration before refusing a closed
gate. An unreadable closed ledger admits voice unregistered with a diagnostic.
Swift never writes, bootstraps or repairs gate state. A missing gate admits voice
unregistered without a marker while the daemon
initializes; the updater already refuses missing state. Malformed evidence, unsafe
ledgers, diagnostics and exhausted lock contention admit voice unregistered with
sticky fault evidence. Native synchronous admissions spin for at most 2 ms on a
healthy lock collision before diagnosing, matching TS. Only a valid PREPARED/COMMITTED gate
refuses playback. DRAINING registers new work at the lease generation. Drain ACK observations refuse UNKNOWN on contention without
diagnosing a healthy holder; no lock is reaped. Only updater reconciliation retires dead-proven registrations.

History's `SettingsAudioPlayback` registers before AVAudioPlayer construction using
exclusive 0600 staging and rename, with no media sync on the audio boundary. Its
record spans queued clips, and releases after synchronous backend Stop, failed
start or final playback completion. Release contention retries its own record.
F5, Option+F5, replay, retranscription and previews already use G2 daemon admission;
the native level meter separately registers before opening input (including the
pre-daemon PTT transition) and retains that admission through wake restart until
confirmed meter stop/shutdown. Capture wiring and User Stop are unchanged.

Menu, Apple-event and SIGTERM quits refuse during capture, pending handoffs,
transcription, TTS or History playback, or a valid DRAINING/PREPARED/COMMITTED gate.
OPEN ignores orphan ledger records; missing, malformed, diagnostic or degraded
gates permit quit when no live work remains. Inactive disconnected/error modes
permit quit but never prove update-drain idle. Refusal uses the existing notice band.
Controlled quit additionally needs the exact COMMITTED lease and is final before
its ACK is returned; later ingress cannot cancel it. Termination is requested on
main after the socket queue attempts the ACK write, even if that write fails or
is skipped because the daemon peer disconnected. Singleton replacement
never escalates an incumbent's graceful refusal to force termination. SIGKILL and
OS force-quit cannot be prevented. A supervising SIGTERM timeout can escalate to
SIGKILL. Singleton replacement waits the six-second dictation save window plus both
daemon stop intervals and a one-second margin (9 seconds total) before treating a surviving incumbent as a refusal. Startup
failures can leave before owning a server.

The authenticated daemon control endpoint adds `cmd:update_gate_drain|update_gate_quit`,
`lease`, and its existing private control `token`. It returns UNKNOWN (drain refusals may include informational per-role pending
identities, version and reply details) or
`{kind:"ACKNOWLEDGED",native,daemon,identities}`. Both ACKs retain G2's exact
`{lease,activeOperations:0,openArchives:0}` format; identities separately contain
native/daemon `{pid,incarnation}`. Each call brackets a fresh native round trip
with G2's in-lock snapshot, never a cached ACK. Adopted/unowned daemons refuse.

Wire request `type:update_gate_drain` and reply `cmd:update_gate_drain_ack` carry
`action:drain|quit,id,pid,incarnation,lease,mac`. HMAC-SHA256 signs UTF-8
`kind|id|pid|incarnation|generation|operationId|ownerId|targetSha`; kind is the action
for a request and `ack-` plus the action for a reply. UUID case is preserved.
An app-incarnation secret is inherited by its owned daemon child and that child's
descendant processes; it is never persisted. OS peer PID plus owned-child identity
is the binding, so inheritance alone does not authorize another process.
Native validates the owned child and OS socket peer PID, one command owner, one
running VoiceBar bundle identity, pending work and ledger. Nonces, timeout and
disconnect fence replies. A quit may disconnect before the RPC reply: UNKNOWN
never proves exit. G4 now observes the outcome itself: after APPLIED COMMIT,
a 100 ms grace period and fresh G3 evidence, it issues one controlled quit.
Fresh native/daemon receipts bind the same complete lease and pinned
PID/incarnation identities. The daemon builds the native receipt from the
HMAC-verified native ACK; the installer trusts the daemon for that verification
on the same-user socket channel, which is not an authentication boundary.
Process birth, executable identity and native/daemon parentage are sampled
immediately before and after G2's locked snapshot; the in-lock verifier is
memory-only and rejects receipts older than one second, including time in flight.
On a lost post-write reply (including G3 UNKNOWN when its native connection drops), both pinned processes must be absent and no VoiceBar
executable may remain, while G2 rechecks the exact COMMITTED lease, diagnostics and empty
ledger under G1's lock. The five-second exit deadline only refuses UNKNOWN;
it never promotes uncertainty to idle. A malformed/explicit refusal is not a
lost reply. Unverifiable exit or lease ownership writes a recovery receipt and
retains the closed gate without force-stop. Even a received quit ACK requires
observed exit before the installer starts. Nested helpers then validate the
closed lease and live controller, without contacting the exited participants.

Receipts are participant evidence, not installer authorization. Target verification,
off-socket competing-owner probes, mutation fencing, owner liveness and recovery
remain updater work. Swift/Bun tests prove isolated behavior; installed-app and
real-agent qualification remain with the lead. Tests inject private temporary gate
paths into system players and VoiceState; production does not detect test runners.
No drain writes Stop/Cancel signals.

## Precommit availability (2.3 user-block correction)

OPEN and DRAINING both admit registered voice. Registration, PREPARE and COMMIT
share G1; an arrival during drain makes the empty-ledger recheck refuse and retry.
Only PREPARED/COMMITTED refuse UPDATE_BUSY. VoiceBar maps this refusal to the
existing notice band: “Updating VoiceBar…”. No capture, hotkey or layout changes.
Ledger records without a kind field are described as kind=voice in diagnostics.
The installer cancels a precommit drain after at most 120 seconds of monotonic
wait, including participant refresh waits. See update-gate-installers.md.
