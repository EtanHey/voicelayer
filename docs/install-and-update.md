# VoiceBar — install & update

## Install

If `brew help trust` reports an unknown command, update Homebrew first.

```bash
brew tap etanhey/layers
brew trust etanhey/layers                   # explicitly trust this tap
brew install --cask etanhey/layers/voicebar   # the supported install
voicelayer update                              # sync the installed components
```

Tapping alone does not grant trust. `brew trust etanhey/layers` permits Homebrew
to load all current and future formulae, casks and commands in the tap. A fully
qualified install grants trust only to that item; see [Homebrew tap
trust](https://docs.brew.sh/Tap-Trust) for narrower alternatives. These steps make
the whole-tap trust decision explicit; setup and update do not grant it for you.

Building from source installs to `/Applications/VoiceBar.app`:
```bash
bash flow-bar/build-app.sh          # installs VoiceBar and retires the old daemon LaunchAgent
```
On a Mac where the `voicebar` cask is registered this is **refused** — writing there behind brew's
back desynchronises the ledger from the disk. For development use a separate destination
such as `--install-path "$PWD/.build.noindex/VoiceBarDev.app"`. To replace the resident app on purpose, set
`VOICEBAR_ALLOW_BREW_MANAGED_INSTALL=1`, then run `voicelayer update` to register it again.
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

Cleanup normally renames an approved app to `.voicebar-removal-in-progress`
in its backup group. After interruption, a later apply retries only if all
remaining entries match a verified cached release. Age alone no longer
qualifies. An unverified remainder (including a local build) stays for
inspection. If another removal was interrupted under `.voicebar-held-*`,
inspect that folder too. Automatic retry skips it.

A cleanup failure or timeout warns and leaves the update result intact. If only
Apple's Python stub is available without selected developer tools, cleanup
skips without prompting. The source-build backup below is separate.

## Replay after updating

When you first upgrade from a version that kept Replay in `/tmp`, Replay
starts empty once. VoiceLayer reads only the index and audio slots in its private
media directory. New speech fills Replay again.

## Recovering a source build

For a resident source install, the update gate coordinates quit and restart.
The builder refuses if the target reappears after controlled quit. Wait for
voice work to finish and resolve any reported conflicting instance first.

Before replacing an existing resident bundle, the builder archives it as
`VoiceBar.backup-<timestamp>.app.zip` under
`~/Library/Application Support/VoiceBar/Backups/` (or `VOICEBAR_BACKUP_DIR`).
It keeps only the newest matching ZIP. Extract it into an empty staging
folder to recover the enclosed `VoiceBar.app`. The ZIP contains the app
bundle alone. For a resident rollback, rebuild the matching source revision
through the gated builder so the app and daemon agree.

For a Homebrew install, use the cask update path below. Never copy an
extracted app over a cask-managed bundle.

## Update

`voicelayer update` is a cross-machine updater and auto-detects a git checkout vs a global
package install. It updates the package, brings `/Applications/VoiceBar.app` to the canonical
version — through the cask sync below on a brew-managed Mac, or `flow-bar/build-app.sh`
on a source machine — pulls the Qwen3-TTS model into `~/.voicelayer` if missing, restores the F5
hotkey path, and restarts the VoiceBar stack.

```bash
voicelayer update            # may acquire a new lease and restart VoiceBar even on repeat runs
voicelayer update --dry-run  # print the plan without executing

# Optionally sync personal runtime data (voices, vocabulary, daemon secret):
voicelayer update --data-mode direct       --data-source other-mac.local:/Users/<you>
voicelayer update --data-mode brain-drive  --data-source /Volumes/BrainDrive/VoiceLayerBackup/<you>
```

If the gate requires legacy bootstrap, follow the updater’s instructions for
`voicelayer update --supervised-bootstrap` in a local terminal. Unattended
updates can refuse at this step.

The cask sync helper (`scripts/lib/brew-cask-sync.sh`)

- refreshes the tap **explicitly** (`git -C <tap> pull --ff-only origin main`) — `brew update` does
  not reliably refresh `etanhey/layers`
- compares the tapped version, `brew list --versions --cask voicebar`, and the real
  `CFBundleShortVersionString` on disk
- re-registers an unmanaged app, a registration missing its app, or a version mismatch
  between registration and disk. The stale Homebrew entry moves to the backup folder and
  `brew install --cask --force` adopts the app; it stops before any change that would need root
- can upgrade a matching installation when the tap offers a different version.
  If the saved uninstall recipe requires root, it re-registers instead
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
from the installed bundle or checkout. It normally schedules a restart after
a crash or clean exit. On clean exit it stands down if a live daemon responds.

`voicelayer bar` starts the installed app through launchd.

## Disabling VoiceLayer

`DISABLE_VOICELAYER=1` and `/tmp/.voicelayer-daemon-disabled` are hard kill-switches for the
MCP daemon child.

```bash
touch /tmp/.voicelayer-daemon-disabled   # disable daemon child launch/restart
rm -f /tmp/.voicelayer-daemon-disabled   # re-enable
```

The marker suppresses restarts after both clean exits and crashes.

## Hotkey

```bash
voicelayer hotkey install   # Dictation-key -> F18 relay LaunchAgent
voicelayer hotkey status    # LaunchAgent state + current hidutil mapping
```

Requires Input Monitoring permission. Physical F5 is handled natively by VoiceBar; on keyboards
where the physical key is Apple's Dictation key, the `hidutil` relay maps it to VoiceBar's
internal F18. The installer preserves non-VoiceBar `hidutil` mappings and is safe to rerun.
`Shift+F5` re-pastes the latest transcript.
`Option+F5` reads the focused app’s selection. With a read visible, pressing `Option+F5` again with an empty selection pauses
or resumes it. Selecting the same text can show “Already reading this” and
different text can join the queue. If the selection cannot be read (the
copy timed out, or a secure field), the read stops. Recording or transcription blocks a new read with a notice.

## M1 Pro Homebrew Transfer

For the Homebrew path that brings a second Mac onto the same VoiceLayer voices,
vocabulary, daemon secret, and VoiceBar runtime line, use
[`docs/m1-homebrew-voicebar-runbook.md`](m1-homebrew-voicebar-runbook.md).
