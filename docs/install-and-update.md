# VoiceBar — install & update

## Install

If `brew help trust` reports an unknown command, update Homebrew first.

```bash
brew tap etanhey/layers
brew trust etanhey/layers                   # explicitly trust this tap
brew install --cask etanhey/layers/voicebar   # the supported install
voicelayer update                              # brings the Mac to canonical from any state
```

Tapping alone does not grant trust. `brew trust etanhey/layers` permits Homebrew
to load all current and future formulae, casks and commands in the tap. A fully
qualified install grants trust only to that item; see [Homebrew tap
trust](https://docs.brew.sh/Tap-Trust) for narrower alternatives. These steps make
the whole-tap trust decision explicit; setup and update do not grant it for you.

Building from source installs to `/Applications/VoiceBar.app`:
```bash
bash flow-bar/build-app.sh          # builds + installs /Applications/VoiceBar.app, installs the MCP daemon LaunchAgent
```
On a Mac where the `voicebar` cask is registered this is **refused** — writing there behind brew's
back is what desynchronises the ledger from the disk. Use `--install-path` for dev builds, or
`VOICEBAR_ALLOW_BREW_MANAGED_INSTALL=1` for a deliberate resident swap (then `voicelayer update`).
Add to Login Items so it starts on login: System Settings → General → Login Items → +, or:
```bash
osascript -e 'tell application "System Events" to make login item at end with properties {path:"/Applications/VoiceBar.app", hidden:true}'
```

## VoiceBar copies moved by the updater

Run `voicelayer doctor --dry-run` to see which backups qualify and why.
Each successful `voicelayer doctor --apply`, including updater repairs that
move no apps, checks `~/.voicelayer/voicebar-dedupe-backup/YYYYmmdd-HHMMSS/`.
A copy can go immediately when its entire file tree, contents and modes match
a cached VoiceBar.zip verified against the local tap cask's SHA-256.
There is no download. Otherwise, copies stay for at least seven days, even if
more than two accumulate. Cleanup waits eight days from the local folder
timestamp to allow for time-zone and daylight-saving changes. Cleanup skips linked backup
paths, linked bundles, linked Contents or Info.plist, unknown layouts and
saved LaunchAgents. Inside the app it compares link targets literally and
removes links without following them.

Cleanup renames each approved app to `.voicebar-removal-in-progress` in
its own backup group before deletion. The next run finishes interrupted
removals and clears empty backup groups and timestamp folders. A cleanup
failure or timeout warns and leaves the update result intact. If only
Apple's Python stub is available without selected developer tools, cleanup
skips without prompting. The source-build backup below is separate.

## Install safety (this PR)
`build-app.sh` never destroys a working resident app:
- **Refuses to replace** `/Applications/VoiceBar.app` while VoiceBar is **running** (quit first, or set `VOICEBAR_FORCE_APP_REPLACE=1` only after an explicit go).
- The old bundle is **moved to a backup** (`~/Library/Application Support/VoiceBar/Backups/VoiceBar.backup-<ts>.app`), not `rm`'d — and backups are **pruned to the single most recent** one (no `/Applications` clutter).
- Dev bundles (`--install-path "$PWD/.build.noindex/VoiceBarDev.app"`, e.g. `VoiceBarDev.app`) are exempt from the guard.

Restore a backup if a build goes wrong:
```bash
ls -dt "$HOME/Library/Application Support/VoiceBar/Backups/"VoiceBar.backup-*.app | head -1
# quit VoiceBar, then mv that backup to /Applications/VoiceBar.app
```

## Update

`voicelayer update` is a cross-machine updater and auto-detects a git checkout vs a global
package install. It updates the package, brings `/Applications/VoiceBar.app` to the canonical
version — through the drift-proof cask sync below on a brew-managed Mac, or `flow-bar/build-app.sh`
on a source machine — pulls the Qwen3-TTS model into `~/.voicelayer` if missing, restores the F5
hotkey path, and restarts the VoiceBar stack.

```bash
voicelayer update            # one command, idempotent, correct from any starting state
voicelayer update --dry-run  # print the plan without executing

# Optionally sync personal runtime data (voices, vocabulary, daemon secret):
voicelayer update --data-mode direct       --data-source other-mac.local:/Users/<you>
voicelayer update --data-mode brain-drive  --data-source /Volumes/BrainDrive/VoiceLayerBackup/<you>
```

`voicelayer update` is drift-proof (`scripts/lib/brew-cask-sync.sh`):

- refreshes the tap **explicitly** (`git -C <tap> pull --ff-only origin main`) — `brew update` does
  not reliably refresh `etanhey/layers`
- compares the tapped version, `brew list --versions --cask voicebar`, and the real
  `CFBundleShortVersionString` on disk
- on disagreement it **never** runs `brew upgrade`: an upgrade uninstalls the *old saved* cask
  first, and a pre-2026-08-19 recipe shells out to `sudo rm`. It moves the stale Caskroom entry
  into `~/Library/Application Support/VoiceBar/Backups/` and adopts the app with
  `brew install --cask --force`
- never needs sudo or a TTY — it works over unattended ssh, and stops with a clear message
  *before* changing anything if a path would need root
- ends with a green summary of app / cask / formula / process / launchd services / sockets, and
  fails loudly if any row is not green

Personal-data sync is opt-in (`--data-mode skip` is the default). When enabled it rsyncs
`~/.voicelayer/voices`, `voices.json`, `pronunciation.yaml`, `daemon.secret`, and the STT
vocabulary from the source host.

## Who owns the daemon

The daily-driver supervision chain is `launchd -> VoiceBar.app -> child MCP daemon`. The
standalone `com.voicelayer.mcp-daemon` LaunchAgent is retired, because a launchd-owned daemon
cannot reliably inherit VoiceBar's microphone permission. `launchd/install.sh` now *removes*
that old LaunchAgent; it does not install a daemon plist. VoiceBar launches the daemon child
from the installed bundle or checkout and restarts it on crashes, clean exits, and broken-mic
silence signals.

`voicelayer build-app` is the canonical builder (`--install-path` to override the destination;
it refuses to overwrite a running VoiceBar). `voicelayer bar` opens the installed app — it no
longer builds a bare dev binary.

## Disabling VoiceLayer

`DISABLE_VOICELAYER=1` and `/tmp/.voicelayer-daemon-disabled` are hard kill-switches for the
MCP daemon child.

```bash
touch /tmp/.voicelayer-daemon-disabled   # disable daemon child launch/restart
rm -f /tmp/.voicelayer-daemon-disabled   # re-enable
```

When the flag exists, VoiceBar treats exit 0 as an explicit terminal stop. All other child
exits reschedule a restart.

## Hotkey

```bash
voicelayer hotkey install   # Dictation-key -> F18 relay LaunchAgent
voicelayer hotkey status    # LaunchAgent state + current hidutil mapping
```

Requires Input Monitoring permission. Physical F5 is handled natively by VoiceBar; on keyboards
where the physical key is Apple's Dictation key, the `hidutil` relay maps it to VoiceBar's
internal F18. The installer preserves non-VoiceBar `hidutil` mappings and is safe to rerun.
`Shift+F5` re-pastes the latest transcript.
`Option+F5` speaks selected text in the focused app; press it again while speaking to stop.
It is ignored during recording or transcription.

## M1 Pro Homebrew Transfer

For the Homebrew path that brings a second Mac onto the same VoiceLayer voices,
vocabulary, daemon secret, and VoiceBar runtime line, use
[`docs/m1-homebrew-voicebar-runbook.md`](m1-homebrew-voicebar-runbook.md).
