# Opt-in resident Parakeet STT

This lab candidate adds a local backend beside the existing Whisper server. It
does not change the default backend or install another daemon/LaunchAgent.

## Configuration

Use Settings › Transcription to download assets and the owned runtime. For manual provisioning, these **VoiceBar-owned MCP daemon environment** overrides remain supported:

```sh
QA_VOICE_STT_BACKEND=parakeet
VOICELAYER_PARAKEET_PYTHON=/absolute/path/to/venv/bin/python
# Optional when v3 assets are outside the default local cache:
VOICELAYER_PARAKEET_MODEL=/absolute/path/to/parakeet-tdt-0.6b-v3
```

A manual Python override must provide the MLX runtime and `mlx_audio`. The integration was
tested with the SPEED lane's local Parakeet TDT 0.6b v3, mlx-audio 0.6.3, MLX 0.32.4
and Python 3.12. Model configuration, weights and tokenizer must already exist
locally; this backend never downloads assets. Whisper CLI and a local Whisper
model are still needed for fallback. **Unload when idle** opts into ordinary
idle eviction (600 seconds by default). The separate [away policy](model-residency.md)
can park Parakeet even with that setting off.

The native picker uses daemon-owned `recognizer=parakeet|whisper`, persisted in
`stt-settings.json`, with `set_recognizer` / `get_recognizer_status` and
`recognizer_status` events. Leave `QA_VOICE_STT_BACKEND` unset or `auto` to use
the picker; an explicit environment override disables preference changes.
`PICKER-API.md` in the Wave2 adapter report lane gives the exact producer contract.
Selecting `parakeet-resident` in the environment is an alias for `parakeet`. `auto`, `resident`,
`whisper-server`, `whisper` and `wispr` retain their previous selection behavior.

## Ownership and lifecycle

VoiceBar owns its MCP daemon. After the daemon validates its parent and acquires
its singleton process lock, it registers as the Parakeet owner. Registration
and later launches require both the matching VoiceBar parent and current
ownership of the daemon PID file. After its command sockets are ready, the daemon
warms the selected installed recognizer unless booting while away. Capture remains
available during warm-up; inference waits for that same load and PID-bound
health reply. If sleeping, the next eligible request starts the private child. There is no shared TCP port, foreign-process
adoption or separate service installation. `voicelayer transcribe` sends a
local file path over the authenticated socket. The daemon must be able to
read that file. It uses its
current recognizer and the dictation finalizer. File requests are admitted one
at a time when capture is idle. The CLI retries a busy response until its
request deadline or a signal. Playback and speech queues allow file decode.
A later live take or Ask can begin during a file decode and may wait for that
single file at the shared recognizer. For input up to ten minutes, a warm
resident Parakeet worker checks its 7.5-second file budget between its existing
decode windows. Provider errors return to the CLI for a local decode without
asking the daemon to unload Parakeet or run Whisper fallback. The CLI also
decodes locally when the daemon is absent or older, the path is outside
VoiceBar's permitted locations, or the file exceeds the daemon's size or
duration limit. The fallback reason is printed on stderr and included in
the JSON backend field.

The manager serializes requests and restart/unload operations. It drains stderr,
rejects malformed, partial, mismatched or timed-out responses, confirms owned
child exit before replacing it and bounds stream cleanup. Health messages do
not load a model or extend its inference idle timer. Idle unload uses the same
busy-capture/voice-operation policy as existing model residency. It cannot stop
an active request. The Python child also exits if its exact daemon parent dies.

Controlled daemon shutdown stops Parakeet and aborts/waits for any one-shot
Whisper fallback owned by this opt-in route. Startup and request deadlines for
Parakeet are 300 and 120 seconds; a later request may start a new child after a
failure, but a failed request does not repeatedly retry Parakeet.

## Languages and fallback

The persisted picker choice is authoritative: `parakeet` always attempts
Parakeet TDT v3; `whisper` selects Whisper large-v3-turbo. Language hints,
unsupported languages, output scripts and context prompts do not switch engines.
Acoustic language detection is off by default. Auto is not classified English;
unsupported or unknown language hints emit an advisory only. Parakeet may render
unsupported speech as plausible Latin text. The user can explicitly select W.
The native P API does not accept context prompts; a prompt does not force W,
and dictionary aliases remain a separate post-decode operation.

With Parakeet selected and available, Whisper is a failure fallback only:
provider/startup errors, unusable response or input identity/format, and an empty
response without verified silence (including unavailable/failed Silero). Sparse text, internal gaps and late speech
are not failures and cannot admit Whisper. Bad timestamps keep native text and
log that coverage cannot be checked; raw timing evidence remains private.
Full-input coverage is checked before
any repair; an incomplete provider response is unusable.

Internal token gaps containing at least .5 s consecutive Silero-positive windows
(after .25 s margins), and suspicious detected tail speech, request another
Parakeet decode on bounded windows. Parakeet stays loaded. Each clip includes at
most 2 s context on either side; original PCM and the full recording stay intact.
Native token text must reconstruct the original transcript exactly. Matching
words near both clip edges anchor an internal insertion; each anchor must match
uniquely within one word of its edge. Only words between the anchors are inserted;
outer neighbour fragments stay out. A tail append requires a matching left anchor. Empty, ambiguous or failed window decodes keep every native
character. Multiple repairs apply from the end backwards. These routes remain
Parakeet provenance and never claim a Whisper fallback.

The Whisper failure fallback rejects its whole hypothesis when a six-word
sequence occurs more than five times, or exceeds eight lexical words per detected
speech second (with a twelve-word allowance for short clips). Eleven retained
input hashes calibrated these conservative bounds: the ten nonincident hypotheses
had maximum six-gram counts of 1–5 and at most 2.91 lexical words per speech second;
the looping incident reached 46 and 9.65. Looping failure output is unresolved,
never trimmed into a delivered transcript. The same conservative qualification
protects Parakeet window insertions. These heuristics do not establish acoustic
truth. Alternatives remain private; stderr logs times, reasons and counts only.

A complete native empty response first runs an isolated Silero VAD session on the
exact full snapshot, using threshold 0.3. Complete input-SHA/frame-matched negative
evidence can deliver empty as `VAD_NO_SPEECH`; exact zero PCM delivers
`VERIFIED_ZERO_PCM` directly. Any returned text on exact-zero PCM also resolves
without another model. Both leave Whisper NOT_RUN. Every other native empty,
including missing/partial/invalid speech evidence, admits the guarded failure
fallback: an empty result with no evidence of silence must not lose the dictation.
The retained recording remains available for History re-transcribe.
The gate exists because SPEED found likely hallucinated Whisper fallback text
on three detector-negative originals: 174 valid lexical intervals lay outside
detected speech, with 6 timing unknowns. This is machine evidence, not audio
gold. At the chosen 0.3 probability threshold, all three remain detector-negative
and all three public speech controls remain positive (9.952 / 7.248 / 3.296 seconds).
The lower tested threshold protects quiet speech; equality counts as speech.
Original audio and historical P/W attempts remain immutable. No conditional
gain decode is justified for those originals without a supported speech region. The detector is not
perfect acoustic truth, and never shares or resets live capture RNN state. A
Whisper failure fallback unloads Parakeet before using a one-shot CLI child;
Parakeet coverage retries keep the model loaded.

The tail and internal-gap tests are conservative Parakeet retry heuristics.
Native word timings do not prove acoustic completeness. Neither these tests nor a successful retry
proves that all real words were recovered. No original recording is cropped or
faded. Span-repair clips copy PCM samples without changing them; native text is
never replaced by a span hypothesis. Native Parakeet runs the complete
input with the measured 30-second chunk/2-second overlap settings, with one
exception: a final window shorter than 12.5 s is never decoded alone. The
previous window extends to the end of the input instead (at most 40.5 s), so
every overlap stays 2 s and every earlier boundary is unchanged. On a real
31.7 s press-stopped take, the 3.7 s final window decoded to zero tokens and the
merge kept the earlier chunk, so the last words vanished without any retry
(c8 T1). Over 3-4 s final windows that empty decode recurred on several real
takes; the whole-take decode and Whisper both heard the words. Takes up to 30 s,
and longer takes whose final window is already at least 12.5 s, decode exactly
as before (`chunk_plan` and `generate_planned` in `src/parakeet-worker.py`).

Upper-bound qualification (c8 T3, M1 Pro, real model, public synthetic speech
from `scripts/qualify-parakeet-fold-bound.py`, two voices, speech to the last
sample): folded windows of 31.7–40.4999 s and folded final windows of 40.4 s
inside 68.4 s and 96.4 s takes lost no words against the uniform split. Their
only differences were en-GB spellings ("grey", "harbour") that a whole-take
decode also produces. Peak MLX memory rose from 3.41 GB (30 s window) to
3.69 GB (40.5 s); decode time stayed 0.55–0.75 s per 40 s window. No
degradation near 40.5 s, so the 12.5 s fold threshold stands.

Native decode and full-input retries receive the same private, read-only,
byte-identical full-WAV snapshot. Parakeet window retries receive temporary,
read-only clips bound to that snapshot; those clips are removed after decoding.
This prevents a replaced recording from invalidating completeness checks during
fallback. The snapshot is removed only after the request settles;
the original recording is never changed or deleted. Non-PCM formats P cannot
decode are still snapshotted byte-for-byte and delegated to Whisper without
making a zero-signal claim.

One narrow silence rule applies **only when every PCM16 sample is exactly zero**:
A complete all-zero PCM recording resolves empty without Whisper, including
nonempty Parakeet output or a provider failure. Raw alternatives are retained;
generated words are never delivered from a zero-signal input. There is no RMS/VAD silence threshold;
even one nonzero sample disables this rule. This was motivated by a real lab
case where P returned empty and W produced three raw letters on synthetic zeros.

## Raw text, dictionary and diagnostics

The backend preserves every native Parakeet character, including repetition,
fragments and tails, and may insert qualified words from Parakeet window retries. VoiceLayer's existing `input.ts` finalization then applies the same built-in
and personal dictionary aliases as for Whisper. No dictionary, expected text or
prompt is sent to Parakeet. This route also omits vocabulary/initial prompts
from the Whisper fallback; an explicit caller continuity prompt is honored. Existing identity/raw finalization mode still bypasses
cleanup; this change does not redesign the existing corrector or formatter.

Before Whisper starts, a fallback writes the raw P alternative (or null when
unavailable), reason and exact input SHA to a private `parakeet-fallbacks` file.
A second append-only record links that first event to the raw W result or
provider error. Interruption during W therefore cannot erase the P boundary. Returned `fallbackEvidencePath` identifies it. Directory/file modes
are 0700/0600. A diagnostic write failure cannot change a returned result or
replace the primary provider error. Original recordings remain in their existing
archive. Partial/invalid JSONL bytes and failed CLI stdout/stderr stay in the
private diagnostic, rather than being classified as empty speech.

`STTResult.outcome` distinguishes native nonempty output, nonempty fallback
with unknown completeness, known truncated capture, invalid fallback timings,
and verified zero PCM. The VAD no-speech outcome separately records W as NOT_RUN, with native and
classifier attempts retained; no W output is manufactured. A nonempty fallback
is explicitly qualified; it does
not claim recovered words. Both-empty, failed or partial fallback throws an
`STTQualificationError` (or the original provider error), retaining both
attempts. The archive backend label carries the route and fallback reason;
existing archive Whisper fields apply only when Whisper actually produced it. No transcript is echoed into manager diagnostics.

## Validation and boundaries

Run focused tests with the normal preload enabled:

```sh
bun test src/__tests__/parakeet-backend.test.ts src/__tests__/parakeet-server.test.ts src/__tests__/parakeet-worker.test.ts
bun run typecheck
```

These tests use fake runtime/private protocol children, never real MLX imports.
The preload uses the same exact `QA_VOICE_GOLDEN_LIVE=1` opt-in for both STT
providers. Without it, Bun spawn interception and PATH Python dispatchers refuse
the real worker script operand or configured nonfixture MLX interpreter with
exit78 and a private fixed-fields refusal record. Later script arguments are
data, so fake-runtime.py can import the worker body with synthetic dependencies.
Canonical fixture paths remain allowed; symlink escapes do not.

On macOS an inherited kernel policy denies the configured interpreter's canonical
executable (including aliases), direct worker execution, and reads of real
`.safetensors` outside canonical fixture roots. Configured model and Hugging Face
cache snapshot entries are resolved before sandbox installation; extensionless
canonical weight blobs receive explicit read denials too. New canonical targets
in an inherited child invalidate its cache and fail closed. Python's worker argument is not
an executable vnode: unwrapped generic Python can read the worker body, but
cannot read its real weights. The kernel returns EPERM; this is separate from
the wrapper's exit78 contract. An active exec/weight canary and configured-runtime
`--version` denial validate cache hits; every configured canonical weight target
also requires a kernel-denied open without reading bytes. Cache metadata alone
cannot grant access, and obsolete policy markers are rejected.
Changing protected interpreters after inheriting the sandbox fails closed and
requires a fresh test process configured before preload. On other platforms,
an installed configured real interpreter fails closed without kernel enforcement.
No real model/import runs as a guard control. Real file-only integration
commands and retained outputs are in the Wave 2 `parakeet-adapter` report lane;
they execute under the shared `ENGINE.lock`. Model comparisons/reference scoring
remain SPEED-owned. The baseline full suite contains auto-enabled live Whisper
golden tests, which now require exactly `QA_VOICE_GOLDEN_LIVE=1` before
any tool probe or live case. The long case also requires
`QA_VOICE_GOLDEN_LONG=1`. Engine-capable suites must still hold that lock; the
preload alone is not engine serialization. Pure detector tests remain ordinary.

This is a lab source candidate, not an installed VoiceBar build or native macOS
permission/release qualification. Contract checks cover advisory-only language
hints without overriding the selected recognizer; no acoustic LID accuracy is claimed. No general
model winner, raw fragment-fidelity guarantee or application speedup follows
from the adapter smoke measurements.

## v3 default and automatic language
The default checkpoint is mlx-community/parakeet-tdt-0.6b-v3 (NVIDIA TDT0.6Bv3), matching SPEED. Default local asset directory: `${XDG_CACHE_HOME:-~/.cache}/voicelayer/models/parakeet-tdt-0.6b-v3`; VOICELAYER_PARAKEET_MODEL overrides it. Missing assets fall back; selecting the backend never downloads them. The Python runtime remains explicit.

With Parakeet opted in, the production unset-language auto path uses multilingual v3; it is not classified English. `STTResult.languageWarning=auto-language-unverified` and a generic diagnostic warn about unsupported speech. Even explicit Hebrew/unsupported language hints keep the selected P and are advisory only.

An experimental `VOICELAYER_PARAKEET_LID_WARNING=1` adds a request-scoped,
detect-only whisper.cpp small-model warning in parallel with P. It is OFF by
default and never changes desired/effective engine, delivered text or fallback
language. Existing `~/.cache/whisper/ggml-small.bin` is used; optional
`VOICELAYER_LID_MODEL` and `VOICELAYER_LID_WHISPER_CLI` override the local paths.
No assets are downloaded. A literal leading PCM prefix of at most30seconds is
submitted only to detect-only; P still receives the entire immutable recording.
Private `languageEvidence` retains input/prefix identity, language/confidence,
wall time and a raw-log path. An unsupported prediction at confidence>=0.8
warns; lower confidence warns without becoming a routing gate. Ordinary detector
failure is UNKNOWN and preserves P's provider result/error. Child exit and both
streams must settle before any fallback; unresolved cleanup holds the request.

The paired lab experiment explicitly permits P and the diagnostic small model
to coexist inside one ENGINE.lock. This opt-in temporarily loads two physical
models; the prior single-engine picker/formal proof does not qualify that
auxiliary path. Default-off preserves the selected-engine residency behavior.
The15-input experiment predicted en for12/12 documentary English controls and
he for3 private machine-labelled candidates, whose acoustic language gold stays
UNKNOWN. Median detect-only wall was485ms and remaining wait after P308ms;
7/12 English estimates were below0.8. This does not justify enabling the warning
by default or using confidence as an English/fallback gate. Backend times and
script-only checks do not establish Hebrew/mixed accuracy or garbage-English
classification. Full commands/raw measurements are in the lane's lid-r1 report.

## Failed selection restoration
A switch confirms prior cleanup before loading its target. On a failed target
load, retain the private error/attempt receipt, clean up the failed launch, and
restore the previous effective engine (or the prior choice if no model was
loaded). This works in both directions. Desired stays the user's requested
choice, while effective and the result backend identify the actually restored
provider. Later requests reuse that provider; legacy W load/effort controls
cannot allocate W beside a restored P. Cleanup uncertainty blocks restoration.
A failed restoration is Error with no effective engine, never a Ready claim.
Selecting an already-ready desired engine is a no-op; sleeping and failed engines
still warm on selection. Explicit desired-choice writes log the requested and
previous engine enums so a later switch can be distinguished from recovery.

Parakeet's idle eviction is OFF by default. The opt-in idle timeout remains 600
seconds; Whisper and polish retain their existing idle policy. macOS warning or
critical memory pressure unloads Parakeet only while capture, transcription and
model transitions are idle. A busy event is skipped, never queued for later.
The next dictation reloads normally. Explicit engine switches, unload/delete,
shutdown and failure cleanup still release their owned model.

The socket command `set_model_unload_when_idle {value:boolean,id?}` returns an
ack with fresh `recognizer_status`, also broadcast at a new revision. Status
adds `unload_when_idle`, `unload_when_idle_locked` and
`unload_when_idle_env_var` (string or null); `idle_unload_seconds` is unchanged.
The daemon persists `unload_when_idle` in `model-residency.json`; missing fields
in older files read false and timeout/switch writes preserve each other.
`VOICELAYER_MODEL_UNLOAD_WHEN_IDLE` wins when defined (1/true/on/yes enables,
other values disable). Otherwise the existing
`VOICELAYER_MODEL_IDLE_UNLOAD_SECONDS` override opts into idle eviction. Either
override locks the row and rejects writes with `set by <VAR>`.

VoiceBar observes DispatchSource warning/critical memory pressure and sends
`memory_pressure {level:"warning"|"critical",id?}`. The daemon acknowledges
accept (unloaded), noop (already asleep), or reject (busy/cleanup failed), with
fresh recognizer status. No view code is needed for this native event.

### Owner shutdown and capture priority
Already admitted capture transcription waits for pending legacy Whisper maintenance,
with request priority across the handoff; picker transitions and unknown cleanup still refuse it.
Cancelling that wait releases its request reservation. Owner shutdown closes admissions first,
cancels providers, and joins picker/maintenance, owned startup cleanup, and active requests before
returning. It never restores an engine after owner close; durable desired choice is retained.
An unexpected owned Whisper child exit publishes `whisper-unexpected-exit` immediately for that
exact generation. Intentional unload and a late old exit cannot invalidate a replacement.
Status reads remain free of provider work. These contracts do not establish native/model qualification.

## Explicit asset management (#656)

`recognizer_status.engines[engine]` reports `assets_present`, `disk_bytes` (model
files only), and `download` state/progress. Reading it uses local metadata, with
no model load or network. `available` remains runtime evidence, independently.

Socket commands: `download_recognizer {engine}`, `cancel_recognizer_download
{engine}`, `delete_recognizer {engine}`, and `set_recognizer_residency
{engine,action:"load"|"unload"}`. Engines are `whisper` and `parakeet`. Progress
arrives in the existing `recognizer_status` events. Downloads hold only per-engine
ownership and never block recording or transcription. Selection, residency and
delete require idle voice work; delete unloads the engine first and requires
another installed recognizer.
Deleting the selected engine saves the other selection first; that remaining
engine loads on the next dictation unless already resident. Only named regular
model files are removed; shared-cache links and unrelated files are preserved.

Downloads use the immutable revisions and SHA256 pins in
`src/recognizer-download-manifest.ts`, stage beside the destination, then rename
after verification. Failed/cancelled staging never counts as installed. Parakeet
can be explicitly re-downloaded/Set up even with complete weights present: it
verifies their pinned bytes read-only and validates/repairs only the runtime.
The weight bytes, inodes and modification times remain unchanged. Setup
also installs and validates a VoiceLayer-owned venv from the wheel-only,
hash-locked `src/parakeet-runtime.lock` (mlx-audio 0.6.3), then atomically records
its Python path in `parakeet-runtime.json`. The Python override still wins.
The venv is cached separately and retained when deleting model weights.
Compatible arm64 macOS Python 3.12–3.14 must be installed. Real provisioning and
file-only inference require separate qualification; synthetic tests do neither.
