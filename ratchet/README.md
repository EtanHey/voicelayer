# VoiceLayer ratchet

The [fleet brief](../../orchestrator/docs.local/handoffs/2026-10-06/ratchet-tables.md) sets six rules:

1. Replay observed failures against the real binary/service, prove FAIL at `bug_sha` and PASS at `fix_sha`, and record both.
2. Add rows for bugs that recurred or needed repeated fixes.
3. Require `ratchet`; a missing binary, socket, or event is FAIL.
4. Post main baseline, PR result, delta, ceiling, and status as a PR comment.
5. Tighten/add only; loosening or removing requires a lead ruling in the PR body.
6. Mocks are `unit` evidence and do not count as rows.

Run on macOS with the Swift CI toolchain, Python 3.12+, and Bun:

```sh
python3 ratchet/run.py --ref HEAD --output .verified/ratchet/head
python3 ratchet/run.py --row ndjson-partial-write --ref '78a43fbb^1' --output .verified/ratchet/R1-bug
python3 ratchet/run.py --row ndjson-partial-write --ref 78a43fbb --output .verified/ratchet/R1-fix
```

The runner builds clean detached commit worktrees and launches the real debug app/full MCP daemon on throwaway sockets, state, and physical `~/.vlv/pdv-*` roots. Each child gets a synthetic HOME. Both canonical and legacy overrides are required for older commits. Cleanup targets only its own processes/worktrees. No resident sockets, microphone, installed app, or port 8178 are used. R3's deterministic STT executable fixture tests archive durability/notification, not recognition quality.

| Row | Boundary | Ceiling |
|---|---|---|
| ndjson-partial-write | Real daemon queue, stalled Unix reader, app's existing Bad JSON and client-registration logs | 0 Bad JSON + missing handled frames; absent pressure evidence is FAIL |
| socket-isolation | **behavior (overlay: protected-path test seam)**: fake resident survives plain, case, parent-symlink, socket-symlink launches | 0 takeovers/missing refusals |
| retranscribe-history-refresh | MCP voice_ask retry durably writes the original synthetic Ask and sends exactly one archive_metadata_updated to the app connection | 0 missing/extra updates |
| recents-newest-after-retranscribe | **behavior (overlay: trigger + snapshot + defaults-domain test seams)**: real History retry restores the newest cancelled capture first, inserts a missing older recovery chronologically, and updates an existing older row in place | 0 ordering/age/membership violations |
| voice-ask-lock-suspends-timeout | Real daemon via MCP SDK; accepted app HOLD command keeps silent capture alive beyond 5 s input deadline, 20 s outer watchdog and 15 s pre-speech silence; stop and unlock finish it | 0 early terminations |

The decoder fixture prints stdout for historical adapters and writes segment JSON when current adapters
request `-oj -of`. The lock row observes endings from the first recording frame, excluding connection-time
idle replay while still detecting an ending that races HOLD. [Harness replay receipts](receipts/pr680-harness-replay.generated.json)
record bug/fix/head values of 1/0/0, 11/0/0, and 2/0/0 for these three rows, all with `error: null`.
Those receipts measure the historical 2.2.61 repair at `c27e465c`; they do not certify a later port head.

R1 keeps the relay unread while it waits for the MCP socket and both large-frame markers.
It then measures the 0.5 s stall, samples the kernel queue and opens the relay.
The 10 s handled-frame window starts at relay release. The marker wait has its own
10 s bound, and both waits share the unchanged 45 s daemon lifetime cap.

R1 requires harness evidence: a small receive buffer held unread for at least 0.5 s, queued bytes filling that buffer, a sent frame larger than the buffer and maximum recv chunk, and at least one NDJSON frame spanning multiple recv calls. The wire receipt records these values; absent evidence is `pressure not exercised` (FAIL). This proves the exercised pressure/fragmentation seam without observing or modifying product write-return values. R3 waits up to 10 s for a complete update matching the original Ask, then requires 1 s without further received bytes (12 s total bound including margin); missing events, late duplicates, and incomplete frames fail. Setup exceptions clean up the registered worktree and temp root.

R1/R3 app sources are unmodified. R2 adds exactly one isolated fixture path to `SocketBindingPolicy.livePaths`; decision code is byte-identical. The saved patch and SHA-256 accompany every result. Before the policy existed, the patch is empty and FAIL demonstrates actual listener takeover. The lead approved this seam in the 2026-10-06 collab ruling.

The Recents row pins `575ca6ce7950b3e1c5ebe0edd9d97b3958e56c25` (the first parent of #244, including #243's cancel recovery UI) to `2f2de18c1c19339379375df7b9475c99704f2eed` (#244). #244 supplies both immutable archive creation/latest metadata and chronological Recents insertion; #243 does not implement either ordering half. The row uses four synthetic dictation archives, a two-entry synthetic persisted Recents seed, and the same deterministic STT executable as R3. It requires actual daemon finals and durable transcript/metadata before measuring the app's array through its log; no mock state reducer is used.

Before triggering a History retry, the Recents row requires SocketServer's command-client registration
for the owned daemon PID as well as its MCP listener. A listening MCP socket alone does not make native
commands deliverable. Missing registration still fails within the existing socket/event deadline.

The Recents scratch overlay exposes two private IPC inputs: one calls the existing `retranscribeHistoryEntry` method, the other logs the actual array plus pending/mode state. It also remaps only the four Recents load/save `UserDefaults.standard` references to an absolute defaults domain under a fresh physical `~/.vlv/pdv-k-*` root: the existing app QA defaults suite alone does **not** isolate these methods. App and Recents defaults, archives, sockets, and daemon state stay under that root, which cleanup removes. The ordering reducer and daemon are unchanged; patch bytes and SHA-256 are saved for each build and the comment labels this overlay. A 45-second owned-daemon deadline prevents its unchanged production-log rotator reaching its first 60-second tick. Missing finals, snapshots, seeds, sockets, binaries, or durable files fail. The lead approved these three seams in the lane K collab ruling; every run records a before/after `defaults read com.voicelayer.voicebar` fingerprint and proves the Recents plist was read and written beneath its isolated root. Personal preference contents are never saved or printed. An absent resident defaults domain on CI is recorded explicitly; unexpected defaults-probe failures fail the row.

```sh
python3 ratchet/run.py --row recents-newest-after-retranscribe --ref '2f2de18c^1' --output .verified/ratchet/R4-bug
python3 ratchet/run.py --row recents-newest-after-retranscribe --ref 2f2de18c --output .verified/ratchet/R4-fix
python3 ratchet/run.py --row recents-newest-after-retranscribe --ref origin/main --output .verified/ratchet/R4-main
```

Committed Recents receipts: [bug](receipts/R4-bug-recents.json), [fix](receipts/R4-fix-recents.json), [main](receipts/R4-main-recents.json), with each saved overlay and normalized app/daemon logs beside the JSON. Only synthetic root paths are replaced with `$ISOLATED_ROOT`; decision code and overlay bytes are unchanged. The recorded runner hash binds the execution receipt to the harness. Observed values are 11 / 0 / 0 respectively, ceiling 0; all three setup/build/event checks completed with no error and unchanged resident-defaults fingerprints. The main receipt measures `a43b3646c9cf8b0eb3e5db27334323f97c7a601b`, not a later PR head.

To add a row, extend `ROWS` and its real-boundary scenario. Attach commands, exit codes, JSON, and relevant logs for BOTH commits: setup/build failure is not a historical bug receipt. Commit private-safe receipts and quote the full table at the PR head. No personal audio, transcripts, dictionary entries, or UI diagnostics in artifacts. The lead enables the required check after merge; branch protection is untouched. CI runs both SHAs on the same macOS image as the Swift job; the comment workflow executes trusted default-branch code and validates result SHAs before writing. The comment workflow activates after it lands on main. Hosted CI and required-check activation still need their own receipts.

Render a table without writing to GitHub:

```sh
python3 ratchet/comment.py --baseline .verified/ratchet/baseline/result.json --head .verified/ratchet/head/result.json --baseline-sha <main-sha> --head-sha <pr-sha>
```

Add `--pr <number> --repo EtanHey/voicelayer` to upsert the marker-delimited bot comment. Manual human/agent comments are never overwritten. The writer rejects stale SHAs, changed row sets, loosened ceilings, and missing overlay hashes. Run `python3 -m unittest discover -s ratchet -p 'test_*.py'` for unit safety/ingestion checks; these are not real rows.

R4 pins `a2e25844fd98be78293ff3133122a6df0b0a50c8` (main immediately before #247) and `7677d52e5045970485f0dd5c141f8c069f66e9d9` (merge). The fix branch parent predates the intervening #246 merge. `lock-client.ts` uses the target checkout MCP SDK Client over a pure Bun `node:net` Unix socket with SDK NDJSON framing. A synthetic app-side socket sends the actual `set_recording_hold` and `stop` commands and requires accepted ACKs. Product daemon/capture/VAD code is unmodified. Executable recorder and prompt fixtures provide silence; afplay is replaced with an inert executable. The boundary proves deadline/lock mechanics, not recognition, installed UI, or real microphone behavior. Both stop and unlock cases observe 21 s locked, then require SDK completion. Missing ACKs, PCM, replies or endings are harness FAILs, not historical bug receipts.

Every ratchet daemon has a parent-side 45 s SIGKILL watchdog, armed from spawn through teardown. Expiration is a harness FAIL. R4 starts a fresh daemon for each ending and clamps its socket/event/SDK waits to the remaining budget; each lifetime is recorded in the case receipt. This keeps unmodified historical daemons below their first 60 s production-log rotation tick. No socat or other bridge executable is required.

R4's recorder paces cumulative emitted PCM against a monotonic sample clock and batches overdue frames after scheduling or disk delays. Receipts update at most every 250 ms, plus termination, and count bytes actually written. A 120 ms receipt-I/O regression observes 3 s of capture and checks real stdout silence, sample accounting, clock drift and no accelerated playback. The final receipt freezes its elapsed clock at the first SIGTERM, excluding receipt I/O after capture stops. Synchronized regressions cover immediate termination during a receipt write and SIGTERM targeted 200 ms into a 1-second write; the longer stall avoids a narrow signal-delivery precondition, while the unchanged `.9` pace bound still decides acceptable drift. A committed #283-style accumulating-delay negative control must still fail that bound even with the corrected terminal clock. Both final PCM and the receipt taken **before stop/unlock** must contain at least 15 s of silence; missing phase evidence is FAIL. The silence guard, held observation and daemon cap are unchanged.

The committed `R4-{bug,fix,main}.json` receipts and `R4-replay-harness.sha256` pin the pre-change recorder fixture digest `088e55abd788afae02ef6a39bdd68e8047d7b4b78e064e89ad162c7b1ec18d88`. They remain historical evidence and do not measure this fixture revision. Receipt regeneration is scheduled for the M1 later; several hosted `ratchet` runs at the PR head are required before merge.

### One plain app per commit

R1, R3 and R4 use the app as committed. The first of them builds it. The others take a copy and check
its SHA-256 in their own folder before use. R2 and Recents patch the app and always build their own, so
a cold ref costs three Swift builds for five rows. Each row still has its own checkout, install, app copy,
daemons, sockets, HOME, cleanup and result.

The kept app lives in a new private `~/.vlv/pdv-app-*` folder that one Ratchet call makes and removes.
`run.py` makes one for the head. `base_cache.py` makes another for BASE and passes it to BASE's own
harness with `--plain-app`; an older harness without that option gets nothing and builds five apps.
A killed call can leave its folder behind; no later call looks for it.
Nothing built from a head is used for BASE or the other way round, and stored baseline rows carry
results, never apps.

The receipt beside the app names the commit, the `flow-bar` tree, the path and SHA-256 of the `swift` that
ran, the tool versions and SDK, the build variables, the flags and the app's SHA-256. If any differs, or the
copy is missing or damaged, the row builds its own app and says why in `<row>.build.log`.
`<row>.build.plain-app.json` records which app a plain row used and whether it built it.

A plain row is FAIL when its checkout is at another commit or not exactly as committed, before or after the
build. Every row is FAIL when its app no longer has the recorded SHA-256 when the app or a daemon starts.

### Baseline cache

Each clean BASE row is saved independently, only by push-to-main or dispatch on main.
The exact key pins the base commit's tracked runner, row definitions and fixture scripts and runner/tool versions;
BASE executes that commit's harness in a separate CI worktree. PR head always runs.
Failed/crashed BASE rows are reported and retried, without failing main.
Each receipt records `baseline cached @<sha>` or `baseline measured @<sha>` and
`baseline_run_id` identifies the measuring workflow run. The comment renderer
uses this provenance once this change reaches the default branch.
Fresh row logs live under `baseline/<row>/<row>.build.log`; cache hits carry
JSON receipts only, with the original run id, rather than copied build logs.
Reusing an output directory is rejected explicitly to avoid stale results.

The 2.3 port has its own [bug/fix/head replay receipts](receipts/pr680-2.3-harness-replay.generated.json),
measured at `6e0787ddd023d69585e6e6fbf541894de5cdd5da`: all nine contracts met with `error: null`.

### dictation-ready-le20s (measured on the M1, checked everywhere)

The sprint's number: time from key release to text ready, p50 over the corpus takes of 20 s or
less, polish on, Apple M1. It is a `measured` row, kept out of `ROWS` (the behaviour rows hosted
CI executes and caches), because a hosted runner has no models and is not an M1.

**Measure (M1, under heavy-run):**

```sh
bun scripts/bench-dictation-m1.ts <run-name> realtime --clips 3     # smoke: never counts
bun scripts/bench-dictation-m1.ts <run-name> realtime --receipt     # full run, resumable by name
```

Each clip plays through the product's F5 capture loop at real-time pace: the worker stands in
for VoiceBar on an isolated socket, the product socket client hands its `record`
(press_to_talk, take id) and its `stop` (take id, physical press) to `handleSocketCommand`, and
a fake `rec` (`scripts/dictation-paced-rec.py`) plays the clip against a sample clock, then
silence. The stop is sent only after the recorder reports the clip's last byte; the clock runs
from that send to the `transcription` event. Each take is also decoded through the plain
whole-file path and the words compared (lost and added must both be 0, per take). The comparison
is with the same take decoded whole, not with the corpus reference, so main's own differences
from the reference do not count against it. A word lost by both paths alike is therefore not
caught by this row. There is no general exception for word differences: the only ones excused are
listed takes in audited receipts (see **Audited word variants** below).
The capture must hold every clip byte and may miss at most the one 20 ms recorder frame still in
flight when Stop landed. The recorder writes one pipe in order and the product archives what it
read in order, dropping only the read that lands after teardown, so a missing frame is the end
of the recorder's silence. The 20-40 s and over-40 s groups are reported as information. If any
1-minute load sample is above 12 (a pass's start or end, or any take's own), the run needs
exactly 3 passes; the value is then the median of the pass p50s. Two models stay resident (Parakeet and the
private Qwen polish server): a polished take needs both. Workers restart every 12 takes, or after a
take whose sampled peak passed the 8 GiB memory budget, and discard 2 warm-up takes. Memory is the summed
physical footprint of the bench's whole process tree, the quantity heavy-run's 12 GiB limit uses,
sampled every second during each take; `ps` RSS misses MLX's Metal buffers and compressed pages.
Each take records its peak as `tree_footprint_mb`. Parakeet keeps MLX's buffer cache after every take
up to 30 s, so the product's own resident recognizer grows with use. A fresh worker starts the next take
without that cache, so its timing can differ slightly from an app that has kept it (not measured). Workers run the product's default
processing switches, never the live ones, and every worker of a run must report the same switches.
Since 2.4.21 the app starts its polish server at launch and primes it with one synthetic one-token
request carrying the first polish prefix, and every take sends its own prefix warm-up at recording
start. The product's managed server is fixed to the live app's port, so each worker sends that same
launch request to its private server before its first take. The receipt records `warm_prefix`
(the warm-up and its prefix both on); a receipt with it off fails, pinned or not. It records the
settings at the start of a run, not that every take's warm-up succeeded. A take that races a cold
polish server start (the app's `joined_launch` case) is not measured by this row: every measured
take starts on a server that is already running and primed.
Each worker hashes, from disk, what it loads: Parakeet's weights, config and tokenizer, every
file of the polish model's snapshot, both Python environments and Bun. Every take carries that
identity. A saved take from another identity is not reused on resume; it is measured again.

A receipt holds named numbers and fixed labels only: no text and no raw process output. No line
of worker stderr is saved or shown; the bench prints only fixed codes and their counts. The bench checks its own receipt before writing it to `ratchet/receipts/`,
and a failed check fails the command. A smoke run succeeds only when being a smoke run
(`incomplete`) is its sole failure; its takes are still checked one by one.

**Check (anywhere, no models):**

```sh
python3 ratchet/run.py --row dictation-ready-le20s --ref HEAD --output .verified/ratchet/dr
python3 ratchet/dictation_ready.py check --ref HEAD --base origin/main
```

A receipt (`ratchet/receipts/m1/dictation-ready-le20s-<sha12>.json`) binds to the digest of the
dictation *closure*: every tracked file the bench entrypoints import, followed transitively,
plus the files they run by path (`ENTRYPOINTS`/`EXTRAS` in `dictation_ready.py`). `EXCLUDED`
leaves out speech-output files that are reached only through shared imports (narration,
synthesis, read-aloud text shaping), each with its stated reason. `src/tts.ts` and the playback
files stay in, because capture waits on speech and on the device-drain fence.

It fails when:

- the receipt is missing, malformed (an unnamed field or a wrong type at any level, a number
  written as a string, or a summary number that differs from the one recomputed from its takes),
  incomplete (a smoke run), dirty, not from an M1, forged (the digest does not reproduce at its
  own commit), unverifiable (its measured commit is not in this clone; the check needs full
  history, which the workflow fetches), or unrelated (its measured commit is not an ancestor of the
  judged commit: a receipt counts only on the history it was measured on, and the object merely
  existing in the clone is not enough);
- any committed receipt, not only the one that decides the row, breaks that numbers-only shape;
- the passes are not exactly the plan (every clip in pass 0, then the <=20 s clips, each pass in
  its rotated order), a pass is repeated, or a loaded run does not have exactly 3 passes;
- a take's clock did not start at key release, its clip was not played at real-time pace, its
  stop was not accepted, or the capture missed a clip byte, took in more than the recorder sent,
  or missed more than the one recorder frame in flight at Stop;
- either path (timed or plain) used a recognizer other than resident Parakeet (any Whisper
  fallback fails the take), or a polish result other than `applied` (which includes the
  no-change reply);
- any take lost or added a word against the plain path (each count checked separately, never
  netted), unless that exact take of that exact receipt is an audited entry;
- a take was measured under another model, runtime or switch identity than its receipt names;
- the models, the runtime (Bun, both Python environments, mlx-lm) or the processing switches
  differ from the pins, or the value is above the ceiling.

**Policy:** the `Dictation ready` workflow judges the merge commit GitHub makes for a pull request
against its first parent, the base. Do the same by hand (`--ref <merge> --base <merge>^1`): a branch
from before this row has no row config of its own and fails when its head is judged alone. A receipt
measured on the PR branch counts, because its measured commit is in the merge's history, but only
while the merged closure is the one it measured. If the base changed a dictation file since, that
receipt is STALE, and a pin or ceiling change then needs an updated branch and a new measurement.
GitHub starts no run while a pull request has a merge conflict. It also starts none when
the merge has no copy of the workflow, as on a base branch older than this row.

Against a base, a change is `INHERITED` (it passes without an M1 run) only when it
leaves both the closure and the row's policy files untouched. Those files are
`dictation-ready.json` (ceiling and pins), `dictation_ready.py`, the `Dictation ready` workflow
and `receipts/m1/`. Any other change is judged absolutely. A ceiling may never loosen against the
current base, and dropping a receipt-derived ceiling counts as loosening. A missing or broken
config fails, and so does a pinned config without the full typed pin set that `set-ceiling`
writes. On main the check is absolute.

A pull request that changes the pins, `ceiling_ms` or `ceiling_receipt` must carry a receipt
measured on the merged closure that passes: anything other than PASS (STALE included) fails it,
because a new limit has to rest on a measurement of the code it limits. A pull request that changes
the checker, its tests (`test_dictation_ready.py`) or its workflow is judged by the base checker as
any other change is, and the result carries `policy_review` and a `POLICY CHANGED` workflow warning:
the policy itself changed and needs a reviewer's eyes. There is no approval mechanism and checker
edits do not fail closed. This row guards against mistakes, not against its owner, who can change
the checker in a reviewed PR anyway.

A base branch without the checker has nothing trusted to run: the job says so and passes.

**Stale receipts:** a receipt measured on another closure, and sound in every other way, is
`STALE`: exit 0, with a workflow warning naming the measured commit and the changed closure
files. STALE is never PASS. Its number is reported as `receipt_value_ms` with
`receipt_measured_sha`, never as this commit's `value_ms`. A stale receipt is still checked
against its own measured commit (forged, unverifiable, file count), against the ceiling, the
pins, the product's polish model and settings, and every take rule; any of those fails it as
before. A change to the checker, workflow or receipts may carry a STALE receipt; a change to the
pins or the ceiling may not (above). So main stays green after a dictation change merges, and says
so loudly, until someone measures again on the M1.

`check --require-current` accepts only PASS, on any ref: the head is judged absolutely (never
`INHERITED`), the ceiling is still compared with the base, and STALE, NO-CEILING and INHERITED
are failures. Without it, inheritance is unchanged. Use it:
- before a release: `python3 ratchet/dictation_ready.py check --ref <release commit> --require-current`
  must pass on the commit being tagged (the release scripts do not run it yet);
- on any PR that claims a speed number for dictation: run it with `--base` against the PR's base,
  so the claim rests on a receipt measured on that PR's own closure.

**Trust model:** this row guards against mistakes, not against someone inventing a receipt. A
receipt is a file that anyone with push access could write by hand. Nothing signs it, and no
outside witness confirms that it was measured. The checks above make an honest run that went
wrong fail loudly; they do not prove that a run happened. The `Dictation ready` workflow runs on
`pull_request`, read-only and without secrets. The checker comes from the base commit, and the merge
is fetched as git objects and read as data only, so a PR cannot change the checker that judges it.
It can change the workflow for its own run, because `pull_request` uses the PR's copy. If that copy
still runs the base checker, the result says `POLICY CHANGED`; if it does not, nothing warns. So
look for `dictation-ready.yml` in the diff, and when it is there, run the base checker on the merge
by hand. `pull_request_target` would close that gap, but GitHub blocks it on public repositories by
default, and this check is not a reason to relax that.

**Ceiling:** 2,000 ms, set by the lead from the `w20-quiet-71c9c00b4` receipt (value 1,561 ms,
pass medians 1,732 / 1,561 / 1,486 ms at 1-minute load 14 to 31). An explicit `ceiling_ms` is the
ceiling. Without one, the named receipt's value is the ceiling
(`python3 ratchet/dictation_ready.py set-ceiling --receipt <file> [--ceiling-ms N]`). The first
measurement may be made on the PR branch. That PR merges with a merge commit, so the measured
commit stays in main's history: a squash merge would drop it, and the receipt would then fail as
unrelated. `set-ceiling` also
pins Parakeet's weights, config and tokenizer, the Qwen revision and snapshot, the stop kind,
the runtime and the processing switches. Until then the row reports its value as `NO-CEILING` (exit 3), never PASS.
Ceilings only tighten.

**Audited word variants:** `AUDITED_WORD_VARIANTS` in `dictation_ready.py` lists the only word
differences the check excuses. Each entry names one take: the SHA-256 of the receipt file's exact
bytes (so it stops matching if the receipt changes by one byte), the pass, the clip, and the exact
lost and added counts, with one line of evidence. Any other difference fails, in any receipt. The
one entry is `w20-quiet-71c9c00b4` pass 0, clip `5639-40744-0002` (lost 1, added 1): Parakeet's raw
text spelled one public LibriSpeech name two ways on the live and plain decodes, polish left both
unchanged, the archive held the exact clip, and the live input's silence tail was 20 ms shorter.
That entry was written after seeing that case; there was no independent case to test a rule on,
which is why it is an entry and not a rule. A new entry needs stage evidence (the raw recognizer
text of both decodes, polish unchanged, the archive complete, kept private and summarized without
text) and a reviewer from the other vendor.
