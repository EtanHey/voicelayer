#!/usr/bin/env bash
# Collapse a machine down to exactly ONE canonical VoiceBar.app.
#
# Why this exists: over time a Mac can accumulate many VoiceBar copies — old
# dev builds in worktrees/tmp, an Apple-Development build, the Homebrew cask, and
# several running processes/LaunchAgents respawning them. Only ONE of them holds
# the macOS TCC grants (Microphone / Accessibility / Input Monitoring). This
# script finds every copy, identifies the Developer-ID canonical one, quits the
# strays, backs up the stray bundles, removes stray
# LaunchAgents/login-items, and pins a single /Applications/VoiceBar.app + single
# com.voicelayer.voicebar LaunchAgent.
#
# TCC note: TCC grants for a Developer-ID app are keyed to the designated
# requirement (cert + Team ID PPN23G925Y), so once the canonical Developer-ID app
# is granted, future `brew upgrade` / `voicelayer update` rebuilds keep the grant.
# This is why "approve once, then permanent" works.
#
# SAFE BY DEFAULT: runs in inventory/dry-run mode and changes nothing unless you
# pass --apply. Even with --apply, stray bundles are MOVED to a timestamped
# backup dir before bounded retention runs.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/update-gate.sh"

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/voicebar-launchagent.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/voicebar-bundle-identity.sh"

CANONICAL_APP="/Applications/VoiceBar.app"
BUNDLE_ID="com.voicelayer.voicebar"
REQUIRED_TEAM_ID="${VOICEBAR_REQUIRED_TEAM_ID:-PPN23G925Y}"
REQUIRED_AUTHORITY_PREFIX="Developer ID Application"
LABEL="com.voicelayer.voicebar"
HOME_DIR="${HOME:?HOME is required}"
BACKUP_DIR="$HOME_DIR/.voicelayer/voicebar-dedupe-backup"

APPLY=0
STOP_RUNNING=1
RELAUNCH=1
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --dry-run) APPLY=0 ;;
    --no-stop) STOP_RUNNING=0 ;;
    --no-relaunch) RELAUNCH=0 ;;
    -h|--help)
      cat <<EOF
Usage: voicelayer-dedupe-voicebar.sh [--dry-run|--apply] [--no-stop] [--no-relaunch]

  --dry-run   (default) list planned changes and backup removals with reasons.
  --apply     perform the cleanup. Stray bundles are moved to:
              $BACKUP_DIR/<timestamp>/
              Cached, SHA-verified published matches go immediately.
              Other copies stay 7 days. Saved LaunchAgents stay.
  --no-stop   leave running VoiceBar processes alone while repairing disk state.
  --no-relaunch
              defer relaunch so a caller can finish postflight repairs first.

Keeps exactly one canonical Developer-ID (Team $REQUIRED_TEAM_ID) VoiceBar at
$CANONICAL_APP, plus one $LABEL LaunchAgent.
EOF
      exit 0 ;;
    *) echo "Unknown arg: $arg" >&2; exit 2 ;;
  esac
done

if [[ "$APPLY" -eq 1 ]]; then
  ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [[ "$STOP_RUNNING" -eq 1 && "$RELAUNCH" -eq 0 ]]; then
    vl_gate_legacy_formula_availability "$ROOT_DIR"
  fi
  vl_update_gate "$ROOT_DIR" bash "$ROOT_DIR/scripts/voicelayer-dedupe-voicebar.sh" "$@"
fi

log()  { printf '%s\n' "$*"; }
sect() { printf '\n==== %s ====\n' "$*"; }
run()  { # run a mutating command, or just print it in dry-run
  if [[ "$APPLY" -eq 1 ]]; then
    log "  + $*"; "$@"
  else
    log "  (dry-run) would run: $*"
  fi
}

# --- codesign helpers -------------------------------------------------------
app_authority() {
  local out
  # Drain codesign before parsing: an early awk exit can SIGPIPE the producer.
  out="$(codesign -dvvv "$1" 2>&1)" || true
  awk -F= '/^Authority=/{print $2; exit}' <<<"$out"
}
app_teamid() {
  local out
  out="$(codesign -dvvv "$1" 2>&1)" || true
  awk -F= '/^TeamIdentifier=/{print $2; exit}' <<<"$out"
}
app_bundleid()  { defaults read "$1/Contents/Info" CFBundleIdentifier 2>/dev/null || echo "?"; }

is_canonical_signature() { # $1 = app path -> 0 if Developer-ID + required team
  local auth team
  auth="$(app_authority "$1")"; team="$(app_teamid "$1")"
  [[ "$auth" == "$REQUIRED_AUTHORITY_PREFIX"* && "$team" == "$REQUIRED_TEAM_ID" ]]
}

# --- 1. discover every VoiceBar.app bundle ---------------------------------
sect "1. VoiceBar.app bundles on this machine"
declare -a BUNDLES=()
bundle_search_roots=(/Applications "$HOME_DIR/Applications" "$HOME_DIR/Gits" "$HOME_DIR/Desktop"
                     "$HOME_DIR/Downloads" /tmp /private/tmp /var/folders)
if [[ -n "${TMPDIR:-}" && -d "$TMPDIR" ]]; then
  tmpdir_root="$TMPDIR"
  while [[ "$tmpdir_root" != / && "$tmpdir_root" == */ ]]; do
    tmpdir_root="${tmpdir_root%/}"
  done
  bundle_search_roots+=("$tmpdir_root")
fi
# -e follows links; -L also catches dangling links. A directory symlink remains
# eligible for the same identity/signature checks as any other bundle directory.
if [[ -e "$CANONICAL_APP" || -L "$CANONICAL_APP" ]] && [[ ! -d "$CANONICAL_APP" ]]; then
  printf 'Cannot safely use occupied canonical path (not a bundle directory): %s\n' "$CANONICAL_APP" >&2
  exit 1
fi
# Capture the foreground pipeline status under pipefail before consuming any
# rows. EOF from a process substitution cannot establish producer completion.
if ! bundle_inventory="$(
  {
    printf '%s\n' "$CANONICAL_APP"
    mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null || true
    find "${bundle_search_roots[@]}" \
         -maxdepth 6 -name 'VoiceBar.app' -type d -prune 2>/dev/null || true
  } | sort -u
)"; then
  printf 'VoiceBar bundle inventory failed; refusing incomplete discovery.\n' >&2
  exit 1
fi
while IFS= read -r b; do
  # Retained test fixtures are never install sources or stray bundles to move.
  [[ "$b" == */.test-tmp/* || "$b" == "$BACKUP_DIR"/* ]] && continue
  [[ -d "$b" ]] || continue
  if voicebar_bundle_identity "$b"; then
    BUNDLES+=("$b")
  else
    identity_status=$?
    [[ "$identity_status" -eq 1 ]] || exit 1
    # Never replace an unrelated directory occupying the canonical destination.
    if [[ "$b" == "$CANONICAL_APP" ]]; then
      log "Cannot safely use canonical path without VoiceBar bundle identity: $b"
      exit 1
    fi
  fi
done <<<"$bundle_inventory"

if [[ "${#BUNDLES[@]}" -eq 0 ]]; then
  log "No VoiceBar.app bundles found."
else
  for b in "${BUNDLES[@]}"; do
    sig="STRAY (non-Developer-ID)"; is_canonical_signature "$b" && sig="developer-id OK (team $(app_teamid "$b"))"
    printf '  %-55s  bundle=%s  auth=%q  -> %s\n' "$b" "$(app_bundleid "$b")" "$(app_authority "$b")" "$sig"
  done
fi

# --- 2. discover running VoiceBar processes --------------------------------
sect "2. Running VoiceBar processes (exec instances)"
PROC_LINES="$(pgrep -afl 'VoiceBar' 2>/dev/null | grep -v 'dedupe-voicebar' || true)"
if [[ -z "$PROC_LINES" ]]; then log "  none"; else printf '%s\n' "$PROC_LINES" | sed 's/^/  /'; fi

# --- 3. discover LaunchAgents/Daemons referencing VoiceBar -----------------
sect "3. LaunchAgents / LaunchDaemons referencing VoiceBar"
declare -a AGENT_FILES=()
while IFS= read -r f; do [[ -n "$f" ]] && AGENT_FILES+=("$f"); done < <(
  grep -rlE 'VoiceBar|voicelayer\.voicebar' \
    "$HOME_DIR/Library/LaunchAgents" /Library/LaunchAgents /Library/LaunchDaemons 2>/dev/null | sort -u || true
)
if [[ "${#AGENT_FILES[@]}" -eq 0 ]]; then
  log "  none"
else
  for f in "${AGENT_FILES[@]}"; do
    tgt="$(agent_target "$f" || echo '?')"
    printf '  %s\n      -> %s\n' "$f" "$tgt"
  done
fi

# --- 4. login items referencing VoiceBar -----------------------------------
sect "4. Login items referencing VoiceBar"
LOGIN_ITEMS="$(osascript -e 'tell application "System Events" to get the name of every login item' 2>/dev/null | tr ',' '\n' | grep -i 'voicebar' | sed 's/^ *//' || true)"
if [[ -z "$LOGIN_ITEMS" ]]; then log "  none"; else printf '%s\n' "$LOGIN_ITEMS" | sed 's/^/  /'; fi

# --- 5. choose the canonical bundle ----------------------------------------
sect "5. Decision"
CANON_SOURCE=""
if [[ -d "$CANONICAL_APP" ]] && is_canonical_signature "$CANONICAL_APP"; then
  CANON_SOURCE="$CANONICAL_APP"
  log "  Canonical already in place and Developer-ID: $CANONICAL_APP"
else
  for b in "${BUNDLES[@]:-}"; do
    [[ -n "$b" ]] || continue
    if is_canonical_signature "$b"; then CANON_SOURCE="$b"; break; fi
  done
  if [[ -n "$CANON_SOURCE" ]]; then
    log "  Developer-ID build found at: $CANON_SOURCE"
    log "  Will install it as: $CANONICAL_APP"
  else
    log "  !! No Developer-ID (Team $REQUIRED_TEAM_ID) VoiceBar found on this machine."
    log "  !! Cannot safely pick a canonical app. Install the cask first:"
    log "       brew install --cask etanhey/layers/voicebar"
    log "     then re-run with --apply."
    exit 1
  fi
fi

# --- 6. apply: quit, prune agents, pin canonical, back up strays -----------
sect "6. Plan / Apply  (mode: $([[ $APPLY -eq 1 ]] && echo APPLY || echo DRY-RUN))"
STAMP="$(date +%Y%m%d-%H%M%S)"
DEST_BACKUP="$BACKUP_DIR/$STAMP"
declare -a planned_apps=()

# 6a. The gate already drained and controlled-quit its verified participant.
# Never signal or force-stop an instance that appeared after that authorization.
log "-- controlled quit is owned by the update gate"

# 6b. Bootout + back up stray LaunchAgents that don't point at the canonical app
# Booting out the shared label could stop the user's canonical service.
# Report the conflicting definition before making any changes.
user_agent="$HOME_DIR/Library/LaunchAgents/$LABEL.plist"
for f in "${AGENT_FILES[@]:-}"; do
  if [[ "$f" != "$user_agent" && "${f##*/}" == "$LABEL.plist" && -f "$user_agent" ]] &&
      [[ "$(agent_target "$f" || true)" == "$CANONICAL_APP/Contents/MacOS/VoiceBar" ]] &&
      [[ "$(agent_target "$user_agent" || true)" == "$CANONICAL_APP/Contents/MacOS/VoiceBar" ]]; then
    log "Unresolved duplicate LaunchAgent: $f conflicts with $user_agent" >&2
    printf 'Ask an administrator to remove the duplicate, then retry the update: sudo rm %q\n' "$f" >&2
    exit 1
  fi
done
log "-- prune duplicate VoiceBar LaunchAgents (preserve $LABEL and TTS services)"
for f in "${AGENT_FILES[@]:-}"; do
  [[ -n "$f" ]] || continue
  base="$(basename "$f")"
  tgt="$(agent_target "$f" || echo '')"
  if ! is_voicebar_agent "$f"; then
    log "  skip preserved service: $f (target=$tgt)"
    continue
  fi
  if [[ "$base" == "$LABEL.plist" && "$tgt" == "$CANONICAL_APP/Contents/MacOS/VoiceBar" ]]; then
    log "  keep: $f"
    continue
  fi
  log "  prune: $f (target=$tgt)"
  run launchctl bootout "gui/$(id -u)/${base%.plist}" || true
  run mkdir -p "$DEST_BACKUP/LaunchAgents"
  run mv "$f" "$DEST_BACKUP/LaunchAgents/" || true
done

# 6c. Install / move the canonical app into place
if [[ "$CANON_SOURCE" != "$CANONICAL_APP" ]]; then
  log "-- install canonical app to $CANONICAL_APP"
  if [[ -d "$CANONICAL_APP" ]]; then
    run mkdir -p "$DEST_BACKUP/Applications"
    if [[ "$APPLY" -eq 0 ]]; then planned_apps+=("$CANONICAL_APP"); fi
    run mv "$CANONICAL_APP" "$DEST_BACKUP/Applications/VoiceBar.app.was-$STAMP"
  fi
  run cp -R "$CANON_SOURCE" "$CANONICAL_APP"
fi

# Once the canonical copy is verified, it is the recovery target: the original
# QA/stray bundle can be moved into backup by the following loop.
if [[ "$APPLY" -eq 1 && -n "${VOICELAYER_GATE_RESTORE_APP:-}" ]]; then
  voicebar_bundle_identity "$CANONICAL_APP"
  is_canonical_signature "$CANONICAL_APP"
  export VOICELAYER_GATE_RESTORE_APP="$CANONICAL_APP"
fi

# 6d. Back up every OTHER bundle (anything that isn't the canonical path)
log "-- back up stray bundles"
for b in "${BUNDLES[@]:-}"; do
  [[ -n "$b" ]] || continue
  [[ "$b" == "$CANONICAL_APP" ]] && continue
  [[ "$b" == "$CANON_SOURCE" ]] && { log "  (was source, now copied to canonical; backing up original) $b"; }
  run mkdir -p "$DEST_BACKUP/bundles"
  if [[ "$APPLY" -eq 0 ]]; then planned_apps+=("$b"); fi
  run mv "$b" "$DEST_BACKUP/bundles/$(echo "$b" | tr '/ ' '__')" || true
done

# 6e. Reinstall the single canonical LaunchAgent (idempotent installer)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AUTOSTART_INSTALLER="$SCRIPT_DIR/install-voicebar-autostart.sh"
if [[ -f "$AUTOSTART_INSTALLER" ]]; then
  log "-- (re)install canonical LaunchAgent via install-voicebar-autostart.sh"
  if [[ "$STOP_RUNNING" -eq 0 ]]; then
    run bash "$AUTOSTART_INSTALLER" --preserve-load-state
  elif [[ "$RELAUNCH" -eq 0 ]]; then
    run bash "$AUTOSTART_INSTALLER" --no-start
  else
    run bash "$AUTOSTART_INSTALLER" --reload
  fi
else
  log "-- install-voicebar-autostart.sh not found next to script; skipping agent reinstall"
fi

# The --reload installer path above bootstraps and kickstarts the repaired job,
# so no second relaunch is needed here.

# Only after successful repair and recovery-target selection. No brew fetch,
# Report individual backup failures after printing the repair result.
cleanup_status=0
if [[ ! -L "$HOME_DIR/.voicelayer" && ! -L "$BACKUP_DIR" &&
      ( -d "$BACKUP_DIR" || "${#planned_apps[@]}" -gt 0 ) ]]; then
  if [[ "$OSTYPE" == darwin* && "$(command -v python3 || true)" -ef /usr/bin/python3 ]] &&
     ! xcode-select -p >/dev/null 2>&1; then
    log "Skipping backup cleanup (Apple developer tools unavailable)."
  else
    brew_bin="$(source "$SCRIPT_DIR/lib/brew-cask-sync.sh" && bcs_brew_bin)" || brew_bin=""
    python3 -I -B "$SCRIPT_DIR/lib/voicebar-backup-retention.py" "$APPLY" "$brew_bin" "${planned_apps[@]:-}" || {
      # Status 3 means the scan finished with a named failure. A missing
      # helper or deadline remains a best-effort warning.
      if [[ $? -eq 3 ]]; then
        cleanup_status=3
      else
        echo "Warning: VoiceBar backup cleanup failed or timed out; continuing." >&2
      fi
    }
  fi
fi

sect "7. Result"
if [[ "$APPLY" -eq 1 ]]; then
  log "Backups (if any) in: $DEST_BACKUP"
  log "Remaining bundles:"; mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null | sed 's/^/  /' || true
  ls -d "$CANONICAL_APP" >/dev/null 2>&1 && log "Canonical present: $CANONICAL_APP"
  log "Running:"; pgrep -afl VoiceBar | grep -v dedupe-voicebar | sed 's/^/  /' || log "  (none yet — relaunch with: voicelayer bar)"
else
  log "DRY-RUN complete. Re-run with --apply to execute. Nothing was changed."
fi
exit "$cleanup_status"
