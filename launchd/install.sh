#!/usr/bin/env bash
# Retire the old VoiceLayer MCP daemon and golems TTS daemon LaunchAgents.
#
# Usage:
#   ./launchd/install.sh          # stop and remove both retired daemon agents
#   ./launchd/install.sh --uninstall  # same as above, kept for compatibility
#   ./launchd/install.sh --recordings-backup  # render backup plist, do not load
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
    printf 'Usage: %s [--uninstall|--recordings-backup]\n' "$0"; exit 0
fi
# Explicit opt-in; the default retirement path never installs a backup job.
if [[ "${1:-}" == "--recordings-backup" && "$#" -eq 1 ]]; then
    exec bash "$(dirname "$0")/../scripts/backup-recordings-icloud.sh" --install
fi

# Help and backup-plist rendering are independent of the resident update gate.
# Arm restoration before any resident installer checks or mutations.
source "$ROOT_DIR/scripts/lib/update-gate.sh"
LABEL="com.voicelayer.mcp-daemon"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"
# VoiceBar supervises the clone TTS daemon on port 8880; this job would be a second owner.
TTS_LABEL="com.golems.tts-daemon"
TTS_PLIST_DST="$HOME/Library/LaunchAgents/$TTS_LABEL.plist"
DAEMON_DISABLE_FLAG="/tmp/.voicelayer-daemon-disabled"

if [[ "$#" -gt 1 || ( "${1:-}" != "" && "${1:-}" != "--uninstall" ) ]]; then
    printf 'Usage: %s [--uninstall|--recordings-backup]\n' "$0" >&2
    exit 2
fi

printf 'Retiring %s and %s...\n' "$LABEL" "$TTS_LABEL"
printf '  plist:        %s\n' "$PLIST_DST"
printf '  plist:        %s\n' "$TTS_PLIST_DST"
printf '  disable flag: %s (left unchanged)\n' "$DAEMON_DISABLE_FLAG"

vl_update_gate "$ROOT_DIR" bash "$ROOT_DIR/launchd/install.sh" "$@"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST_DST"
launchctl bootout "gui/$(id -u)/$TTS_LABEL" 2>/dev/null || true
rm -f "$TTS_PLIST_DST"

printf 'Retired. VoiceBar.app now owns the MCP daemon child process.\n'
printf 'Retired %s. VoiceBar.app now owns the clone TTS daemon on port 8880.\n' "$TTS_LABEL"
