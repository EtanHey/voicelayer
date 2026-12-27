# VoiceLayer

VoiceLayer is how I talk to my agents and how they talk back. I've been dictating through VoiceBar
and F5 for a long time and that part does its job well. Asking is newer — I've been leaning on
`voice_ask` heavily since late July 2026, gaining more and more experience with it, and it's become
the thing that stops me losing answers and stops me getting walls of text I skim without actually
understanding. I keep all this — rather than just paying for Wispr Flow — for three reasons: I can
control it exactly how I want, the notch app we built beats anything that blocks my screen, and it's
local-first. It hasn't replaced Wispr Flow, because Wispr Flow runs on my iPhone and this
unfortunately doesn't, so this is what I use at my desk or pacing around the room. And there's still
real work here: the teleprompter and the speech aren't synced at all — I can't click a word to jump
back or scrub to a moment, so I end up waiting out the audio and reading the text from the MCP
instead. I'm looking for things like that that would complete the UX, so other people installing
this app can use it — or help, if they ever try to.

## What I care about most

That what comes out is what I actually said. Today it drifts three ways — words get added that I never
said, a sentence sometimes repeats back-to-back in a long transcript, and words I did say just vanish.
All of it needs fixing — it isn't either/or. We fixed one of
these by trimming and it cut real tails off my sentences. Don't fix it that way again — a fix that
loses my words is worse than the bug.

Don't cut me off mid-thought. If I'm still talking there's no reason to time out — wait for me to
think. Time out on silence, not on me. And every recording is kept — cancelled, timed out, all of
them.

I want to be able to interrupt you mid-question and have you hear me. Barge-in was built and merged
in May and then never wired into the live ask path — before anyone connects it, test whether that
code is actually good enough to keep.

My MCP connection shouldn't die when VoiceLayer updates, or when an agent swaps in its own build to
test it. Check I'm not mid-sentence before you swap anything.

## Hard boundaries

If the task is how the teleprompter or the pill *looks*, don't change how recording works. The F5
wiring, the capture path, the mechanics — those are a separate thing from the UI, and a look change
has no business touching them.

`site/` is live. Don't delete it.

Whatever ships publicly from here gets a private-data pass first. The bundled dictionary carries
common developer terms, not my personal entries.

## What I've decided

Accurate and raw aren't the same thing, and I've decided: raw accurate. When I retract a word
mid-sentence and say it again differently, hand over the full truth — retraction and all — so the
model sees how I got to the end of the sentence. If I cut a word off in the middle, keep the fragment
with an ellipsis — "fu…" — and carry on. Don't resolve this by accident while fixing the duplication
bug. They're different problems.

## Gotcha

This is a Mac app. You cannot verify it from localhost — a change has to be run against the real
app with the real agents and real macOS permissions before anyone claims it works. Testing a branch
build means replacing the live build so the MCP reconnects to the new version, then swapping back.
That lifecycle is not solid yet, and it has broken F5 and left two VoiceLayers running before.

> Ratified row-by-row by voice, read aloud in full, 2026-08-08. Record:
> `docs.local/GRILL-RATIFIED-2026-08-05.md` (§ FINAL RATIFIED BODY — 2026-08-08).

---

# VoiceLayer Agent Notes (operational)

## Review Guidelines

- VoiceBar is a Swift macOS menu bar app at `/Applications/VoiceBar.app`
- MCP server is the TypeScript layer: `src/mcp-server.ts`
- voice_speak is async (returns immediately), voice_ask is blocking
- One voice operation at a time — never parallelize speak/ask calls
- Build: `bash flow-bar/build-app.sh`

## Key Paths

- `src/` — TypeScript MCP server
- `flow-bar/` — Swift VoiceBar app
- `tests/` and `src/__tests__/` — run with `bun test`

## MCP Tools

| Tool | Type | Notes |
|------|------|-------|
| `voice_speak` | Async | Returns immediately, audio plays in background |
| `voice_ask` | Blocking (MCP-task clients: background task, optional `wait_seconds`) | Waits for speak to finish, records mic, returns transcription |
| `voice_ask_results` | Read-only | Retained Ask answers, newest (default 5, max 20) or by `archive_id`; never records or retranscribes |

## Test & Build

```bash
bun test                    # full suite (takes a few minutes; touches audio + sockets)
bash flow-bar/build-app.sh  # Build VoiceBar
```

M1 full suites must run from a GUI-session process, not SSH: under the test preload's macOS sandbox, SSH-launched `say -o` can exit 0 with a header-only AIFF; synthesized-speech cases validate audio, retry once, and skip loudly when unavailable.
Set `VOICELAYER_TEST_REQUIRE_SPEECH=1` for candidate full-suite runs: unavailable synthesized-speech fixtures or missing fixture tools fail with the same reason instead of skipping, enforcing zero speech-fixture skips.

Local bunfigs cover `src/`, `src/__tests__/` and `tests/`; product path resolvers refuse actual `bun test` processes without isolation, including unconfigured cwds; plain children may inherit `NODE_ENV=test`.
The suite is safe on a live host **only with the preload**. `bunfig.toml` loads
`src/__tests__/setup/preload.ts` before any test module, which redirects every
VoiceLayer path — sockets, stop/cancel signals, session locks, the replay ring
buffer, the recordings archive — to `.test-tmp/<pid>-<nonce>/` inside the worktree, and
serves recorder spawns from a silence stub instead of the microphone. Without it
a run writes into the paths the resident VoiceBar is reading: on 2026-09-06
three of Etan's live dictations were cancelled seconds after `bun test`, and
every run deleted his replay ring buffer. Do not run with `--preload=` disabled,
and **never run real-mic tests (`VOICELAYER_TEST_REAL_MIC=1`) while someone is
dictating** — that flag is the only way a test opens the device. If the preload
is ever bypassed, mic-touching suites skip loudly rather than race the live app
(`src/__tests__/setup/live-host-guard.ts`). Preload sockets are `v.sock`/`m.sock`
under `.test-tmp/<pid>-<nonce>/` (short names: macOS caps `sun_path` at 104 bytes).
Suites that bind their own sockets use `testSocket()` with short basenames under
the same `.test-tmp/<pid>-<nonce>/` root, so concurrent processes never share fixtures or
touch the live `/tmp/voicelayer.sock` or `/tmp/voicelayer-mcp.sock`.
On macOS the preload's kernel policy also refuses outbound TCP to the resident engines' ports,
8880 (clone voice) and 8080 (polish), for the run and every child
(`src/__tests__/setup/engine-network-fence.ts`), and the clone token file points at a missing file in
the run folder. A test server on those two ports is refused too: use port 0. Not fenced:
`QA_VOICE_GOLDEN_LIVE=1` runs, Linux, Python tests run on their own, and Swift tests.
Every test child must pass `env: process.env` or an explicit isolated environment,
including captured spawn functions and helper wrappers. Bun's default spawn env
is its startup snapshot and omits preload mutations. The source guard derives test roots from package.json and scans colocated tests
plus src/__tests__ and tests helpers. It requires process.env or an object that
spreads it; an exception needs an immediately preceding
`// isolation-exempt: <specific reason>` comment (at least six words, with five
distinct words). The preload merges its isolation keys into explicit Bun child
environments, with the current isolation keys winning, including for production
helpers exercised by tests. With
`VOICELAYER_TEST_ISOLATED=1`, user-state resolvers reject missing or blank required
redirects before they can fall back to live HOME paths.

Each run exclusively creates its PID plus a four-hex nonce directory; it never
adopts an existing directory, even after PID reuse. Startup sweeps older dead-run
directories (including legacy PID-only names), keeps the two newest dead runs as
evidence, and leaves live PIDs alone. Cleanup does not depend on Bun exit hooks.
The preload always sets `QA_VOICE_MCP_PID_PATH` inside the current run, replacing
inherited overrides. Tests use `getMcpPidFilePath()`, never the raw `MCP_PID_FILE`
default. Process-lock acquisition and release in test mode throw before reading
or signalling if the PID path escapes that run (including symlinks).
PID fixture setup and cleanup validate both paths before any file access.
Private-corpus tests are read-only and require exactly
`VOICELAYER_TEST_REAL_ARCHIVE=1`. `VOICELAYER_TEST_SPECIMEN_DIR` can select a
private date/session archive tree only with that flag; path overrides alone do
not opt in. Default runs skip loudly before resolving HOME or probing files.
Shared paths live in `src/__tests__/setup/private-specimens.ts`; the static
guard in `src/__tests__/private-corpus-guard.test.ts` rejects unreviewed home
paths in both test roots.

## PR Workflow

- `@codex review` on every PR; Cursor and Bugbot are retired and are never mentioned or requested.
- VoiceLayer is enabled for Codex Cloud reviews
- UI work (VoiceBar, `site/`): invoke BOTH design skills, `frontend-design:frontend-design` and `emil-design-eng`, at session start, say so in your first message, and give the PR a `## Design skills` section saying where each shaped a choice. golems `scripts/ci/ui-skills-check.mjs`, run by `merge-preflight`, refuses a UI PR without it.

## Releasing — npm publishing is AUTOMATED

- `.github/workflows/publish.yml` triggers on `push: tags: ['v*']`. Pushing the tag publishes.
- From `v2.4.0` on, its first step refuses the tag unless `release-proofs/<tag>.json` (the
  installed-candidate T3 Option+F5 proof, written by `t3-optf5-proof.ts record`) is committed on
  the proven build or a proof-only descendant. The gate binds every tag whose tree contains it.
  A `v*` tag on a tree without the gate is not stopped by this workflow. So create tags only with
  `scripts/tag-voicebar-release.sh <version>` (it never pushes; pushing the tag publishes).
  The proof runs on the M1. Procedure: `docs/voicebar-release-runbook.md`.
- It uses **npm Trusted Publishing (OIDC)** — there is **no `NPM_TOKEN` secret and none is needed**.
  `id-token: write` lets npm exchange the GitHub OIDC token for a short-lived publish token.
- Do **not** run `npm publish` by hand, and do **not** report a release blocked on npm credentials.
  Local npm tokens on this Mac are dead and irrelevant; CI does not use them. On 2026-08-19 a worker
  burned a cycle "retrying publish" and reported a false 401 blocker to Etan because of this.
- `npm view <pkg> version` is **not** evidence your publish worked — it shows whatever is on the
  registry regardless of who put it there. Use the command's exit status and `npm view <pkg> time`.
- VoiceBar reaches users only through `scripts/promote-voicebar-release.sh` (asset upload + tap
  formula/cask commit and push). It refuses without an installed-candidate T3 Option+F5 release
  proof (`--t3-proof`, made by `scripts/t3-optf5-proof.ts`). No bypass, and never write the tap by
  hand. Procedure: `docs/voicebar-release-runbook.md`.
- Formula/cask checksums must come from the **published** artifact, never a local `npm pack`:
  `npm publish` re-packs and gzip embeds a timestamp, so local bytes differ.

## Deploying to the M1 Pro (ssh host `m1`)

- **`brew` is NOT on the M1's non-interactive ssh PATH.** `ssh m1 'brew ...'` returns nothing and
  reads as "not installed". Always use `/opt/homebrew/bin/brew`. This trap produced two false
  "M1 is not brew-managed" reports on 2026-08-19, one of which reached Etan.
- **Never rsync or unzip a bundle into `/Applications` on that box.** It is brew-managed; a
  hand-placed bundle makes brew's registration and the filesystem disagree, which is what turned a
  routine cask upgrade destructive and left the M1 with no VoiceBar at all on 2026-08-19.
- Full procedure: `docs/m1-homebrew-voicebar-runbook.md`.

## BrainLayer

Use `brain_search` before reading files. VoiceLayer history is indexed.

<!-- IDENTITY: voicelayer — owned by EtanHey — voice I/O (TTS+STT) for AI coding assistants — see Etan's letter at the top of this file -->

<!-- ARCHITECTURE: key stack components, IPC socket pattern, blocking vs non-blocking tools, session booking -->
<!-- STACK: TypeScript/Bun MCP server, SwiftUI VoiceBar, Python TTS daemon, whisper.cpp/Wispr STT -->
## Stack (WHAT)
- TypeScript/Bun MCP server and CLI in `src/`
- SwiftUI macOS Voice Bar app in `flow-bar/`
- Python TTS daemon (Qwen3-TTS) plus edge-tts
- whisper.cpp or Wispr Flow STT backends

<!-- COMMANDS: bun test (run tests) | bun run src/mcp-server.ts (stdio mode) | bash scripts/migrate-to-daemon.sh (migrate all repos) | bash flow-bar/build-app.sh (build VoiceBar) -->
## Workflow (HOW)
- Start at `src/mcp-server.ts` (stdio) or `src/mcp-server-daemon.ts` (singleton daemon).
- Core runtime in `src/tts.ts`, `src/input.ts`, `src/vad.ts`, `src/stt.ts`.
- IPC uses `/tmp/voicelayer.sock` (Voice Bar is the server, MCP connects as client); protocol types in `src/socket-protocol.ts`.
- `voice_speak` is non-blocking; `voice_ask` blocks and uses Silero VAD by default.
- Keep session booking and ring buffer behavior stable (see `src/session-booking.ts`, `src/paths.ts`).
- Tests live in `src/__tests__/`; run `bun test`.

<!-- MCP-SERVERS: add new MCP server entries to .mcp.json — current servers: playwright, voicelayer-daemon (reconnecting stdio bridge) -->
## Playwright MCP (browser automation)

- `.mcp.json` config: `{ "mcpServers": { "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] } } }`
- Provides `browser_navigate`, `browser_snapshot`, `browser_click`, etc.
- Hebrew text renders as proper Unicode in the accessibility tree (verified against he.wikipedia.org).
- Verification tests in `tests/playwright-mcp-verify.test.ts`.

<!-- PATHS: src/mcp-server.ts (entry), src/tts.ts, src/input.ts, src/vad.ts, src/stt.ts, src/session-booking.ts, src/socket-protocol.ts, src/paths.ts, flow-bar/ (SwiftUI), src/__tests__/ (tests), scripts/migrate-to-daemon.sh -->
<!-- TESTING: bun test — tests in src/__tests__/ | Playwright MCP tests in tests/playwright-mcp-verify.test.ts -->
## MCP Daemon — VoiceBar.app is the SOLE owner
- **Never install a second owner.** `com.voicelayer.mcp-daemon` is RETIRED: `launchd/install.sh`
  boots it out and deletes its plist, printing *"Retired. VoiceBar.app now owns the MCP daemon child
  process."* A second owner is the double-owner bug that took five commits to fix. The same run
  retires `com.golems.tts-daemon` (a second owner of the clone TTS port 8880, which VoiceBar supervises).
- Singleton daemon on `/tmp/voicelayer-mcp.sock` — replaces per-session `voicelayer-mcp` spawning.
- `.mcp.json` config: `{ "command": "/absolute/path/to/bun", "args": ["/absolute/package/src/mcp-bridge.ts"] }`. Migration resolves and prints both paths; copy those exact values, never rely on client PATH or the bridge shebang.
- The bridge keeps stdio open across daemon restarts and replays initialize, initialized, and the last acknowledged logging level before draining its bounded queue. The replacement daemon's initialize result is swallowed by design; the existing client retains its original capabilities/serverInfo. Interrupted requests return an error and are never retried; execution may already have occurred. It only connects; VoiceBar owns daemon startup.
- Socket overrides: `VOICELAYER_MCP_SOCKET_PATH`, then `QA_VOICE_MCP_SOCKET_PATH`. Migration searches PATH, /opt/homebrew/bin, and ~/.bun/bin for the bridge without resolving symlinks. Bun prefers /opt/homebrew/bin/bun, then ~/.bun/bin/bun, then the unresolved PATH hit. Saved paths never contain /Cellar/; migration pins the Bun path resolved at migration time. If unavailable, existing bridge entries stay untouched; other seats retain an available socat fallback (without reconnect support). No available transport means no writes.
- Migration: `bash scripts/migrate-to-daemon.sh` (migrates all repos under ~/Gits).

## Build artifacts and Spotlight

Bundle writers reject output overrides outside `/Applications/` unless a resolved path
component ends in `.noindex` (including symlink resolution). Use
`.build.noindex/qa/` for QA output, `.build.noindex/voicebar-release/` for
release bundles, and `$PWD/.build.noindex/VoiceBarQA.app` for QA builds.
Swift build caches use `.build.noindex/swift`. Readers and promotion tools accept older artifact
paths so an in-flight release can finish without moving its proven bundle.

Bulky output defaults to this worktree's `.build.noindex/` so worktree removal
removes it too. `docs.local` keeps only small text receipts, logs and PNG/JPG
screenshots, never apps, archives, DerivedData or Mach-O files. Check receipts
with `python3 scripts/check-docslocal-hygiene.py docs.local`. Archive worktree
receipts with `python3 scripts/archive-worktree-docs.py SOURCE DESTINATION`;
it excludes apps, archives, DerivedData, `.build*`, symlinks, Mach-O and files
over 5 MB. Never copy a worktree's docs.local wholesale.

Before pushing a branch that touches `formal/` or a model's hashed sources, run `python3 -B formal/check-model.py formal/<model> --record` locally; CI on integration PRs verifies the receipt; full TLC runs on the integration → main PR, opened as a draft at the start of every release.
