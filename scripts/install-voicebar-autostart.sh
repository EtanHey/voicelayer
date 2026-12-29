#!/usr/bin/env bash
# Install VoiceBar's macOS login autostart LaunchAgent.
#
# Live-safe by default: a fresh install bootstraps and starts the bar now; an
# in-place update only refreshes the on-disk plist (active on next login).
# Repair callers that already stopped VoiceBar can pass --reload so launchd
# adopts the repaired definition immediately. Callers that must leave VoiceBar
# stopped can pass --no-start to install the plist and unload any existing job.
# Callers that must not change the current load state can pass
# --preserve-load-state.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Refuse before sourcing a restore trap, writing HOME or invoking a host tool.
if [[ "${VOICELAYER_TEST_ISOLATED:-}" == 1 ]]; then
  isolated_root="$(cd "${VOICELAYER_TEST_RUN_ROOT:?isolated root required}" && pwd -P)" || exit 1
  isolated_home="$(cd "${HOME:?HOME required}" && pwd -P)" || exit 1
  isolated_launchctl="$(command -v launchctl)" || exit 1
  [[ "$HOME" == "$isolated_root/"* && "$isolated_home" == "$isolated_root/"* &&
     "$isolated_launchctl" == "$isolated_root/"* && ! -L "$isolated_launchctl" ]] || {
    echo "UNKNOWN: installer HOME or launchctl escaped isolated root" >&2; exit 1;
  }
  isolated_tool_dir="$(cd "$(dirname "$isolated_launchctl")" && pwd -P)" || exit 1
  [[ "$isolated_tool_dir" == "$isolated_root/"* ]] || exit 1
fi
source "$ROOT_DIR/scripts/lib/update-gate.sh"
source "$ROOT_DIR/scripts/lib/voicebar-launchagent.sh"
UPDATE_GATE_ARGS=("$@")
LABEL="com.voicelayer.voicebar"
PLIST_SRC="$ROOT_DIR/launchd/$LABEL.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR_PLACEHOLDER="__VOICEBAR_LOG_DIR__"
LOG_DIR="$HOME/Library/Logs/voicelayer"
# Where this LaunchAgent's logs used to live. Overridable so the test suite can
# exercise the cleanup below without touching the real machine's /tmp.
LEGACY_LOG_DIR="${VOICEBAR_LEGACY_LOG_DIR:-/tmp}"
DOMAIN="gui/$(id -u)"
VOICEBAR_APP="${VOICEBAR_APP_PATH:-/Applications/VoiceBar.app}"
RELOAD=0
NO_START=0
PRESERVE_LOAD_STATE=0
RESTORE_AVAILABILITY=0

# launchd does not expand $HOME (or ~) inside a plist string -- it would take the
# literal characters and create a directory called "$HOME" next to whatever it
# was launched from. So the template ships a placeholder and the absolute path is
# baked in here, at install time, where $HOME is real.
# Substitute by splitting, not by ${var//pat/rep}.
#
# bash 5.2 gave `&` a special meaning in the replacement half of ${var//pat/rep}
# -- it expands to the matched text -- and bash 3.2, which is what macOS ships,
# did not. Everything substituted below is either a filesystem path or an XML
# entity, and both can contain `&`, so the pattern form silently produces
# different output on the two shells. Ubuntu CI caught exactly that: `R&D` came
# out as `R__VOICEBAR_LOG_DIR__amp;D`. Splitting on the needle has no replacement
# string at all, so it behaves the same everywhere.
str_replace_all() {
  local needle="$2" replacement="$3" out="" rest="$1"
  while [[ "$rest" == *"$needle"* ]]; do
    out+="${rest%%"$needle"*}$replacement"
    rest="${rest#*"$needle"}"
  done
  printf '%s' "$out$rest"
}

# The path is being spliced into an XML document, so it has to survive as XML.
# `cp` never interpolated anything, so this failure mode is new: a $HOME holding
# & < or > would emit a malformed plist and `plutil -lint` would abort the
# install outright.
xml_escape() {
  local value="$1"
  value="$(str_replace_all "$value" '&' '&amp;')" # first, or it re-escapes the rest
  value="$(str_replace_all "$value" '<' '&lt;')"
  value="$(str_replace_all "$value" '>' '&gt;')"
  printf '%s' "$value"
}

rendered_plist() {
  local template escaped_log_dir
  template="$(cat "$PLIST_SRC")" || return 1
  escaped_log_dir="$(xml_escape "$LOG_DIR")" || return 1
  str_replace_all "$template" "$LOG_DIR_PLACEHOLDER" "$escaped_log_dir" || return 1
  printf '\n'
}

# These files are VoiceBar's own stdout/stderr. They used to sit in /tmp at a
# predictable path with mode 644 -- world-readable on a shared Mac -- and between
# 7e3f0a5 (2026-03-30) and 2026-09-06 the stderr file was a keystroke log of
# everything typed while VoiceBar ran. Pre-creating them at 600 matters because
# launchd creates a missing log file with its own umask (644); it appends to one
# that already exists without touching the mode.
prepare_log_dir() {
  local file
  mkdir -p "$LOG_DIR"
  chmod 700 "$LOG_DIR"
  for file in "$LOG_DIR/voicebar.log" "$LOG_DIR/voicebar-err.log"; do
    # Never truncate: an operator debugging a live VoiceBar is reading this file.
    [[ -e "$file" ]] || : >"$file"
    chmod 600 "$file"
  done

  # The old /tmp logs survive on every machine that upgrades, and the stderr one
  # is a keystroke log at mode 644. Moving the path forward does not remediate
  # them, so tighten and empty them here. Truncate, never delete: an operator may
  # have the file open, and removing a user's file is not this script's call.
  # (Authorised by orc 2026-09-06; the audited evidence copy lives outside /tmp.)
  #
  # /tmp is world-writable, so refuse anything that is not a plain file we own --
  # a planted symlink would otherwise redirect the truncate at whatever it points
  # to.
  for file in "$LEGACY_LOG_DIR/voicebar.log" "$LEGACY_LOG_DIR/voicebar-err.log"; do
    [[ -f "$file" && ! -L "$file" && -O "$file" ]] || continue
    chmod 600 "$file" 2>/dev/null || true
    : >"$file" 2>/dev/null || true
  done
}

write_plist() {
  # Stage beside the destination so a failed render or lint leaves it intact.
  (
    staged="$(mktemp "$PLIST_DST.XXXXXX")" || exit 1
    trap 'rm -f "$staged"' EXIT
    rendered_plist >"$staged" || exit 1
    if ! plutil -lint "$staged" >/dev/null; then
      # A cask upgrade can remove the old login item. Keep a complete
      # replacement for next login without overwriting an existing file.
      if [[ ! -e "$PLIST_DST" && ! -L "$PLIST_DST" ]]; then
        mv -n "$staged" "$PLIST_DST"
      fi
      exit 1
    fi
    mv -f "$staged" "$PLIST_DST"
  )
}

plist_is_current() {
  [[ -f "$PLIST_DST" ]] && [[ "$(rendered_plist)" == "$(cat "$PLIST_DST")" ]]
}

unload_launch_agent() {
  local bootout_output=""
  local attempt
  local unloaded=0

  if ! bootout_output="$(launchctl bootout "$DOMAIN/$LABEL" 2>&1)"; then
    # The job can disappear between the loaded-state probe and bootout. Treat
    # that race as success only when a fresh probe confirms it is gone.
    if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      printf 'ERROR: launchctl bootout failed: %s\n' \
        "${bootout_output:-unknown error}" >&2
      return 1
    fi
  fi

  # bootout is asynchronous. Do not race bootstrap against the old job.
  for ((attempt = 1; attempt <= 10; attempt++)); do
    if ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      unloaded=1
      break
    fi
    sleep 0.2
  done
  if [[ "$unloaded" -eq 0 ]]; then
    echo "ERROR: $LABEL did not finish unloading" >&2
    return 1
  fi
}

# Homebrew stamps com.apple.quarantine on the downloaded cask unconditionally
# (cask/download.rb) and only `brew upgrade --cask` ever offers to release it, so
# `brew install/reinstall --cask voicebar` leaves the bundle Gatekeeper-parked.
# launchd then starts an app macOS refuses to run without a user "Open?" click,
# which reads exactly like "the daemon never starts".
#
# This runs once, early, for every mode that can leave a resident bundle behind --
# not just the modes that bootstrap. The cask's postflight is `voicelayer setup`
# -> `voicelayer autostart install` with NO --reload, so on an upgrade the agent is
# already loaded and this script takes the early-exit branch without ever calling
# launchctl bootstrap. That is exactly the shape of the outage, so stripping only
# next to a bootstrap would miss the one path that actually matters.
release_quarantine() {
  if ! command -v xattr >/dev/null 2>&1; then
    return 0
  fi
  if [[ ! -d "$VOICEBAR_APP" ]]; then
    return 0
  fi
  if xattr -d -r com.apple.quarantine "$VOICEBAR_APP" 2>/dev/null; then
    return 0
  fi

  # `xattr -d` fails both when the attribute was never there (harmless, silent)
  # and when the walk could not remove it -- permissions, a read-only bundle, a
  # partially completed recursion. Only the second case matters, so re-probe
  # before making noise. Never fail the install over it: a loudly warned-about
  # bundle still beats leaving the machine with no LaunchAgent at all.
  if xattr -p com.apple.quarantine "$VOICEBAR_APP" >/dev/null 2>&1; then
    echo "WARNING: could not strip com.apple.quarantine from $VOICEBAR_APP" >&2
    echo "WARNING: macOS may refuse to launch VoiceBar until it is released" >&2
  fi
  return 0
}

reload_launch_agent() {
  unload_launch_agent
  launchctl bootstrap "$DOMAIN" "$PLIST_DST"
  voicebar_start_launchd "$VOICEBAR_APP"
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --reload)
      RELOAD=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --preserve-load-state)
      PRESERVE_LOAD_STATE=1
      shift
      ;;
    --restore-availability)
      RESTORE_AVAILABILITY=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install-voicebar-autostart.sh [--reload|--no-start|--preserve-load-state]

  --reload  reload an already-loaded LaunchAgent after writing the canonical
            plist. Use only when the caller has already stopped VoiceBar.
  --no-start
            install the canonical plist and leave the LaunchAgent unloaded.
  --preserve-load-state
            refresh the plist without loading or unloading the LaunchAgent.
EOF
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if ((RELOAD + NO_START + PRESERVE_LOAD_STATE + RESTORE_AVAILABILITY > 1)); then
  echo "ERROR: autostart modes are mutually exclusive" >&2
  exit 2
fi

if [[ ! -f "$PLIST_SRC" ]]; then
  echo "ERROR: plist template not found: $PLIST_SRC" >&2
  exit 1
fi

if [[ "$RESTORE_AVAILABILITY" -eq 1 ]]; then
  [[ "${VOICELAYER_SETUP_AVAILABILITY:-}" == 1 ]] || { echo "UNKNOWN: internal setup marker required" >&2; exit 1; }
  [[ "$VOICEBAR_APP" == /Applications/VoiceBar.app && -d "$VOICEBAR_APP" ]] || exit 1
  if [[ "${VOICELAYER_TEST_ISOLATED:-}" == 1 ]]; then
    resolved_app="$(cd "$VOICEBAR_APP" && pwd -P)" || exit 1
    [[ "$resolved_app" == "$isolated_root/"* ]] || exit 1
  fi
  # Plist-only is the safe nested postflight mode. It never changes load state.
  if [[ "${VOICELAYER_SETUP_PLISTS_ONLY:-}" == 1 ]]; then
    mkdir -p "$HOME/Library/LaunchAgents"
    write_plist
    exit 0
  fi
  runtime="$(vl_gate_bun)" || exit 1
  "$runtime" "$ROOT_DIR/src/update-gate-installer.ts" --setup-availability || exit 1
  mkdir -p "$HOME/Library/LaunchAgents"
  write_plist
  if pgrep -U "$(id -u)" -x VoiceBar >/dev/null 2>&1; then
    voicebar_verify_launchd "$VOICEBAR_APP" || { echo 'ERROR: resident VoiceBar is not owned by launchd' >&2; exit 1; }
    exit 0
  else status=$?; fi
  [[ "$status" -eq 1 ]] || exit 1
  release_quarantine
  prepare_log_dir
  "$runtime" "$ROOT_DIR/src/update-gate-installer.ts" --setup-availability || exit 1
  launchctl enable "$DOMAIN/$LABEL"
  if ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl bootstrap "$DOMAIN" "$PLIST_DST"
  fi
  voicebar_start_launchd "$VOICEBAR_APP"
  exit 0
fi
if [[ "$RELOAD" -eq 1 ]]; then
  vl_gate_legacy_formula_availability "$ROOT_DIR"
fi
vl_update_gate "$ROOT_DIR" bash "$ROOT_DIR/scripts/install-voicebar-autostart.sh" ${UPDATE_GATE_ARGS[@]+"${UPDATE_GATE_ARGS[@]}"}
# A validated bootstrap keeps old jobs disabled until the replacement's repair.
if [[ "${VOICELAYER_INSTALL_OPERATION:-}" == *'"source":"supervised-bootstrap"'* ]]; then
  launchctl enable "$DOMAIN/$LABEL"
fi
release_quarantine
prepare_log_dir

mkdir -p "$HOME/Library/LaunchAgents"

if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  plist_changed=0
  if ! plist_is_current; then
    write_plist
    plist_changed=1
  fi

  if [[ "$NO_START" -eq 1 ]]; then
    unload_launch_agent
    echo "Installed $LABEL (not started)"
    exit 0
  fi

  if [[ "$RELOAD" -eq 0 ]]; then
    if [[ "$plist_changed" -eq 1 ]]; then
      echo "Installed $LABEL (refreshed plist; applies on next login)"
    else
      echo "Installed $LABEL (already current)"
    fi
    exit 0
  fi

  reload_launch_agent
  echo "Installed $LABEL (reloaded)"
  exit 0
fi

# Fresh install: write the plist, then bootstrap and start the bar now.
write_plist

if [[ "$NO_START" -eq 1 || "$PRESERVE_LOAD_STATE" -eq 1 ]]; then
  echo "Installed $LABEL (not started)"
  exit 0
fi

launchctl bootstrap "$DOMAIN" "$PLIST_DST"
voicebar_start_launchd "$VOICEBAR_APP"

echo "Installed $LABEL"
