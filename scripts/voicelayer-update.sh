#!/usr/bin/env bash
# Update the installed VoiceLayer package, rebuild the canonical VoiceBar.app,
# and perform one VoiceBar-owned daemon stack restart after postflight repairs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/update-gate.sh"
PACKAGE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=lib/brew-cask-sync.sh
. "$SCRIPT_DIR/lib/brew-cask-sync.sh"
HOME_DIR="${HOME:?HOME is required}"
VOICELAYER_HOME="$HOME_DIR/.voicelayer"
STATE_HOME="$HOME_DIR/.local/state/voicelayer"
VENV_DIR="${VOICELAYER_UPDATE_VENV_DIR:-$VOICELAYER_HOME/venv}"
MODEL_DIR="${VOICELAYER_UPDATE_MODEL_DIR:-$VOICELAYER_HOME/models/qwen3-tts-4bit}"
QWEN3_MODEL_REPO="${VOICELAYER_UPDATE_QWEN3_MODEL_REPO:-mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit}"
MLX_AUDIO_VERSION_SPEC="${VOICELAYER_UPDATE_MLX_AUDIO_VERSION_SPEC:-mlx-audio>=0.4,<0.5}"
# Model compatibility comes from metadata, not the directory name.
QWEN3_MODEL_SENTINEL="config.json"
QWEN3_MODEL_STEP_OK=0
QWEN3_MODEL_STEP_DETAIL="not run"

DRY_RUN=0
DRY_RUN_COMMANDS="${VOICELAYER_UPDATE_DRY_RUN_COMMANDS:-0}"
DATA_SOURCE="${VOICELAYER_UPDATE_DATA_SOURCE:-}"
DATA_MODE="${VOICELAYER_UPDATE_DATA_MODE:-skip}"
RSYNC_BIN="${VOICELAYER_UPDATE_RSYNC_BIN:-rsync}"
PACKAGE_NAME="${VOICELAYER_UPDATE_PACKAGE_NAME:-voicelayer-mcp}"
VOICEBAR_STABLE_CODESIGN_IDENTITY="Developer ID Application: Etan Heyman (PPN23G925Y)"
# The Homebrew cask's fully-qualified name -- a public tap coordinate, not a
# credential. It was called *_CASK_TOKEN after Homebrew's own "cask token"
# vocabulary, which made secret scanners (DeepSource SCT-1000) read it as a
# hardcoded secret. The default literal is kept on its own line, away from any
# deprecated-name reference, so no scanner reads the pair as a credential.
VOICEBAR_CASK_NAME="etanhey/layers/voicebar"
if [[ -n "${VOICELAYER_UPDATE_VOICEBAR_CASK_NAME:-}" ]]; then
    VOICEBAR_CASK_NAME="$VOICELAYER_UPDATE_VOICEBAR_CASK_NAME"
elif [[ -n "${VOICELAYER_UPDATE_VOICEBAR_CASK_TOKEN:-}" ]]; then
    # Deprecated spelling of the override above. Remove after 2026-09-24.
    VOICEBAR_CASK_NAME="$VOICELAYER_UPDATE_VOICEBAR_CASK_TOKEN"
fi
VOICEBAR_CANONICAL_APP="/Applications/VoiceBar.app"
VOICEBAR_BUNDLE_ID="com.voicelayer.voicebar"
VOICEBAR_REQUIRED_TEAM_ID="PPN23G925Y"
BUILD_APP_ARGS=()
NO_STOP=0
NO_RELAUNCH=0
VOICEBAR_HEALTH_MAX_ATTEMPTS=10
VOICEBAR_HEALTH_RETRY_DELAY_SECONDS=1
VERIFY_FAILURES=0
VOICEBAR_FORMULA_NAME="${VOICELAYER_UPDATE_VOICEBAR_FORMULA_NAME:-etanhey/layers/voicelayer}"
VOICEBAR_CASK_TAP_BRANCH="${VOICELAYER_UPDATE_CASK_TAP_BRANCH:-main}"
CASK_BACKUP_ROOT="${VOICELAYER_UPDATE_CASK_BACKUP_ROOT:-$HOME_DIR/Library/Application Support/VoiceBar/Backups}"
MCP_SOCKET_PATH="${VOICELAYER_MCP_SOCKET_PATH:-${QA_VOICE_MCP_SOCKET_PATH:-/tmp/voicelayer-mcp.sock}}"
VOICEBAR_SOCKET_PATH="${VOICELAYER_SOCKET_PATH:-${QA_VOICE_SOCKET_PATH:-/tmp/voicelayer.sock}}"

# brew-cask-sync asserts post-conditions; it must not do that when run_cmd is
# only printing.
bcs_caller_simulates_commands() {
    [[ "$DRY_RUN" -eq 1 || "$DRY_RUN_COMMANDS" = "1" ]]
}

usage() {
    cat <<'EOF'
Usage: voicelayer update [--supervised-bootstrap] [--dry-run] [--data-mode skip|direct|brain-drive] [--data-source SOURCE_HOME] [--no-stop] [--no-relaunch]

Runs on the target Mac. SOURCE_HOME is optional personal runtime data, either:
  direct:      <host>:<home>
  brain-drive: /Volumes/BrainDrive/VoiceLayerBackup/<user>

Environment overrides:
  VOICELAYER_SUPERVISED_BOOTSTRAP=1    supervised legacy bootstrap; local TTY required
  VOICELAYER_UPDATE_TARGET_SHA         optional check against the fetched cask zip or the
                                         checkout's upstream commit
  VOICELAYER_UPDATE_DATA_SOURCE
  VOICELAYER_UPDATE_DATA_MODE
  VOICELAYER_UPDATE_QWEN3_MODEL_REPO
  VOICELAYER_UPDATE_VOICEBAR_CASK_NAME   Homebrew cask name (default etanhey/layers/voicebar)
                                         old name VOICELAYER_UPDATE_VOICEBAR_CASK_TOKEN is
                                         deprecated and removed after 2026-09-24
  VOICELAYER_UPDATE_DRY_RUN_COMMANDS=1  print and skip commands even without --dry-run
EOF
}

log() {
    printf '%s\n' "$*"
}

err() {
    printf 'ERROR: %s\n' "$*" >&2
}

quote_arg() {
    printf '%q' "$1"
}

print_command() {
    local first=1
    local arg
    for arg in "$@"; do
        if [[ "$first" -eq 0 ]]; then
            printf ' '
        fi
        quote_arg "$arg"
        first=0
    done
    printf '\n'
}

run_cmd() {
    log "+ $(print_command "$@")"
    if [[ "$DRY_RUN" -eq 0 && "$DRY_RUN_COMMANDS" != "1" ]]; then
        "$@"
    fi
}

normalize_source_home() {
    local source_home="$1"
    while [[ "$source_home" == */ ]]; do
        source_home="${source_home%/}"
    done
    if [[ -z "$source_home" ]]; then
        err "source home must not be empty"
        exit 2
    fi
    if [[ "$source_home" == *".."* ]]; then
        err "source home must not contain '..': $source_home"
        exit 2
    fi
    printf '%s\n' "$source_home"
}

ensure_command() {
    local name="$1"
    if ! command -v "$name" >/dev/null 2>&1; then
        err "$name is required"
        exit 1
    fi
}

parse_args() {
    while [[ "$#" -gt 0 ]]; do
        case "$1" in
            --supervised-bootstrap)
                export VOICELAYER_SUPERVISED_BOOTSTRAP=1
                shift
                ;;
            --dry-run)
                DRY_RUN=1
                shift
                ;;
            --data-source)
                if [[ "$#" -lt 2 ]]; then
                    err "--data-source requires a value"
                    exit 2
                fi
                DATA_SOURCE="$2"
                shift 2
                ;;
            --data-mode)
                if [[ "$#" -lt 2 ]]; then
                    err "--data-mode requires direct or brain-drive"
                    exit 2
                fi
                DATA_MODE="$2"
                shift 2
                ;;
            --no-stop)
                NO_STOP=1
                BUILD_APP_ARGS+=("--no-stop")
                shift
                ;;
            --no-relaunch)
                NO_RELAUNCH=1
                BUILD_APP_ARGS+=("--no-relaunch")
                shift
                ;;
            --help|-h)
                usage
                exit 0
                ;;
            *)
                err "unknown argument: $1"
                usage >&2
                exit 2
                ;;
        esac
    done

    # A local build must never relaunch before model/data work and postflight
    # repairs complete. Preserve NO_RELAUNCH as user intent while adding the
    # internal build-only opt-out exactly once.
    if [[ "$NO_RELAUNCH" -eq 0 ]]; then
        BUILD_APP_ARGS+=("--no-relaunch")
    fi
}

validate_args() {
    case "$DATA_MODE" in
        skip|direct|brain-drive) ;;
        *)
            err "--data-mode must be skip, direct, or brain-drive"
            exit 2
            ;;
    esac

    if [[ "$DATA_MODE" != "skip" && -z "$DATA_SOURCE" ]]; then
        err "--data-source is required when --data-mode is direct or brain-drive"
        exit 2
    fi
}

detect_install_type() {
    if [[ -n "${VOICELAYER_UPDATE_TEST_INSTALL_TYPE:-}" ]]; then
        printf '%s\n' "$VOICELAYER_UPDATE_TEST_INSTALL_TYPE"
        return
    fi
    case "$PACKAGE_ROOT" in
        /opt/homebrew/Cellar/voicelayer/*/libexec/lib/node_modules/voicelayer-mcp|/usr/local/Cellar/voicelayer/*/libexec/lib/node_modules/voicelayer-mcp)
            printf 'brew-formula\n'
            return
            ;;
    esac
    local git_root
    local package_root_real
    local git_root_real
    if git_root="$(git -C "$PACKAGE_ROOT" rev-parse --show-toplevel 2>/dev/null)"; then
        package_root_real="$(cd "$PACKAGE_ROOT" && pwd -P)"
        git_root_real="$(cd "$git_root" && pwd -P)"
    else
        git_root_real=""
        package_root_real=""
    fi
    if [[ -n "$git_root_real" && "$git_root_real" == "$package_root_real" ]]; then
        printf 'git-checkout\n'
    else
        printf 'global-package\n'
    fi
}

package_update_label() {
    case "$(detect_install_type)" in
        git-checkout)
            if [[ "$(voicebar_app_update_mode)" == local-build ]]; then
                printf 'fast-forward a clean checkout before stopping VoiceBar, then bun install\n'
            else
                printf 'git pull --ff-only && bun install\n'
            fi
            ;;
        brew-formula)
            printf '%s upgrade --formula %s\n' "$(bcs_brew_bin)" "$VOICEBAR_FORMULA_NAME"
            ;;
        *)
            if command -v bun >/dev/null 2>&1; then
                printf 'bun update -g %s\n' "$PACKAGE_NAME"
            else
                printf 'npm install -g %s\n' "$PACKAGE_NAME"
            fi
            ;;
    esac
}

voicebar_cask_installed() {
    case "${VOICELAYER_UPDATE_TEST_BREW_CASK_INSTALLED:-}" in
        1) return 0 ;;
        0) return 1 ;;
    esac

    bcs_brew_bin >/dev/null 2>&1 && [[ -n "$(bcs_cask_registered_version "$(bcs_cask_name "$VOICEBAR_CASK_NAME")")" ]]
}

voicebar_app_update_mode() {
    if [[ "${VOICELAYER_SUPERVISED_BOOTSTRAP:-}" == "1" || "${VOICELAYER_INSTALL_OPERATION:-}" == *'"source":"supervised-bootstrap"'* ]]; then
        printf 'cask-sync\n'; return
    fi
    if voicebar_cask_installed; then
        printf 'cask-sync\n'
        return
    fi

    case "$(detect_install_type)" in
        git-checkout)
            printf 'local-build\n'
            ;;
        brew-formula)
            printf 'cask-sync\n'
            ;;
        *)
            printf 'cask-sync\n'
            ;;
    esac
}

voicebar_app_update_label() {
    case "$(voicebar_app_update_mode)" in
        cask-sync)
            printf 'drift-proof brew cask sync of %s\n' "$VOICEBAR_CASK_NAME"
            ;;
        *)
            print_command env "VOICEBAR_CODESIGN_IDENTITY=$VOICEBAR_STABLE_CODESIGN_IDENTITY" bash flow-bar/build-app.sh "${BUILD_APP_ARGS[@]+"${BUILD_APP_ARGS[@]}"}"
            ;;
    esac
}

voicebar_cask_repair_needed() {
    case "${VOICELAYER_UPDATE_TEST_CASK_REPAIR_NEEDED:-}" in
        1) return 0 ;;
        0) return 1 ;;
    esac

    # Command-stubbed tests must not depend on the developer machine's resident
    # application. A test that exercises this branch opts in above.
    if [[ "$DRY_RUN_COMMANDS" = "1" ]]; then
        return 1
    fi

    local info_plist="$VOICEBAR_CANONICAL_APP/Contents/Info.plist"
    local bundle_id
    local signature
    local team_id
    local authority

    [[ -f "$info_plist" ]] || return 0
    bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info_plist" 2>/dev/null || true)"
    [[ "$bundle_id" = "$VOICEBAR_BUNDLE_ID" ]] || return 0
    codesign --verify --deep --strict "$VOICEBAR_CANONICAL_APP" >/dev/null 2>&1 || return 0

    signature="$(codesign -dvvv "$VOICEBAR_CANONICAL_APP" 2>&1 || true)"
    team_id="$(awk -F= '/^TeamIdentifier=/{print $2; exit}' <<<"$signature")"
    authority="$(awk -F= '/^Authority=/{print $2; exit}' <<<"$signature")"
    [[ "$team_id" = "$VOICEBAR_REQUIRED_TEAM_ID" ]] || return 0
    [[ "$authority" = "Developer ID Application"* ]] || return 0

    return 1
}

print_plan() {
    local install_type
    local app_update
    install_type="$(detect_install_type)"
    app_update="$(voicebar_app_update_label)"
    log "VoiceLayer M1 update plan"
    log "DRY RUN: $([[ "$DRY_RUN" -eq 1 ]] && printf yes || printf no)"
    log "INSTALL TYPE: $install_type"
    log "PACKAGE ROOT: $PACKAGE_ROOT"
    log "PACKAGE UPDATE: $(package_update_label)"
    log "VOICEBAR APP UPDATE: $app_update"
    if [[ "$DATA_MODE" != "skip" ]]; then
        log "DATA MODE: $DATA_MODE"
        log "DATA SOURCE: $DATA_SOURCE"
    else
        log "DATA MODE: skip"
        log "Personal data sync: skipped"
    fi
    log "Qwen3 model: $MODEL_DIR ($QWEN3_MODEL_REPO)"
    log ""
    log "Steps:"
    log "  1. update package: $(package_update_label)"
    log "  2. install package dependencies when running from a git checkout"
    case "$(voicebar_app_update_mode)" in
        local-build)
            log "  3. + $app_update (postflight performs the single requested VoiceBar relaunch)"
            ;;
        *)
            log "  3. + $app_update (refresh the tap, detect drift, adopt with --force instead of a destructive upgrade)"
            log "     download: before VoiceBar stops"
            ;;
    esac
    log "     upgrade $VOICEBAR_FORMULA_NAME if the formula is installed and behind"
    log "  4. create/update $VENV_DIR and pull the Qwen3 model if missing"
    log "     $(qwen3_model_step_plan)"
    if [[ "$DATA_MODE" != "skip" ]]; then
        local source_home
        source_home="$(normalize_source_home "$DATA_SOURCE")" || return 1
        log "  5. rsync personal data:"
        log "     $source_home/.voicelayer/voices/ -> $VOICELAYER_HOME/voices/"
        log "     $source_home/.voicelayer/voices.json -> $VOICELAYER_HOME/voices.json"
        log "     $source_home/.voicelayer/pronunciation.yaml -> $VOICELAYER_HOME/pronunciation.yaml"
        log "     $source_home/.voicelayer/daemon.secret -> $VOICELAYER_HOME/daemon.secret"
        log "     $source_home/.local/state/voicelayer/stt-vocabulary.json -> $STATE_HOME/stt-vocabulary.json"
        log "  6. dedupe VoiceBar, restore F5 remap + autostart, and verify hotkey health"
        log "  7. verify app/cask/formula/process/launchd/sockets and print a green summary"
    else
        log "  5. dedupe VoiceBar, restore F5 remap + autostart, and verify hotkey health"
        log "  6. verify app/cask/formula/process/launchd/sockets and print a green summary"
    fi
    log ""
}

# The gate cannot protect the fast-forward that selects its target. Use the
# per-worktree Git directory, outside the clean tree. The descriptor survives
# vl_update_gate's exec into the controller, which waits for the installer.
# Never unlink the file. Closing the last descriptor releases the lock.
lock_update_checkout() {
    local git_dir
    git_dir="$(git -C "$PACKAGE_ROOT" rev-parse --absolute-git-dir)" && [[ "$git_dir" == /* && -d "$git_dir" ]] || {
        err "Cannot find the checkout's Git directory. Nothing was stopped."; return 1; }
    exec 9>>"$git_dir/voicelayer-update.lock" || return 1
    # Some Python launchers close extra descriptors. Pass a duplicate as stdout.
    python3 -I -S - >&9 <<'PY'
import fcntl
import sys

try:
    fcntl.flock(sys.stdout.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit("ERROR: another update is using this checkout. Nothing was stopped.")
except OSError as error:
    sys.exit(f"ERROR: Cannot lock the checkout: {error}. Nothing was stopped.")
PY
}

checkout_is_clean() {
    local changes
    changes="$(git -C "$PACKAGE_ROOT" status --porcelain --untracked-files=normal --ignore-submodules=none)" &&
        [[ -z "$changes" ]]
}

prepare_checkout_target() {
    local branch remote ref target
    checkout_is_clean || {
        err "The checkout has local changes or could not be checked. Nothing was stopped."; return 1; }
    branch="$(git -C "$PACKAGE_ROOT" symbolic-ref --quiet --short HEAD)" &&
        remote="$(git -C "$PACKAGE_ROOT" config --get "branch.$branch.remote")" &&
        ref="$(git -C "$PACKAGE_ROOT" config --get "branch.$branch.merge")" &&
        [[ -n "$remote" && "$remote" != . && "$ref" == refs/heads/* ]] || {
        err "The checkout must track a remote branch. Nothing was stopped."; return 1; }
    # Fetch that branch explicitly so a deleted branch cannot leave a usable stale tracking ref.
    git -C "$PACKAGE_ROOT" fetch --no-tags -- "$remote" "$ref" &&
        target="$(git -C "$PACKAGE_ROOT" rev-parse --verify '@{u}^{commit}')" &&
        [[ "$(git -C "$PACKAGE_ROOT" rev-parse --verify 'FETCH_HEAD^{commit}')" == "$target" ]] &&
        [[ "$target" =~ ^[0-9a-f]{40}$ ]] || {
        err "Could not fetch the checkout's upstream commit. Nothing was stopped."; return 1; }
    if [[ -n "${VOICELAYER_UPDATE_TARGET_SHA:-}" && "$VOICELAYER_UPDATE_TARGET_SHA" != "$target" ]]; then
        err "VOICELAYER_UPDATE_TARGET_SHA does not match upstream commit $target. Nothing was stopped."
        return 1
    fi
    git -C "$PACKAGE_ROOT" merge-base --is-ancestor HEAD "$target" || {
        err "The checkout is ahead of its remote branch or has diverged. Nothing was stopped."; return 1; }
    git -C "$PACKAGE_ROOT" merge --ff-only "$target" &&
        [[ "$(git -C "$PACKAGE_ROOT" rev-parse HEAD)" == "$target" ]] && checkout_is_clean || {
        err "Could not fast-forward to a clean checkout of $target. Nothing was stopped."; return 1; }
    export VOICELAYER_UPDATE_TARGET_SHA="$target"
    log "Update target: checkout commit $target."
}

warn_if_dirty() {
    local status_output
    status_output="$(git -C "$PACKAGE_ROOT" status --porcelain)"
    if [[ -n "$status_output" ]]; then
        log "WARNING: git worktree has local changes; git pull --ff-only may fail."
        log "$status_output"
    fi
}

# Preserve user-managed links (including dangling ones) and every Base model,
# even an incomplete one. This is an ownership/compatibility check, not proof
# that weights are complete or that the daemon can serve a request.
qwen3_model_preserved() {
    [[ -L "$MODEL_DIR" ]] && return 0
    qwen3_base_config "$MODEL_DIR/$QWEN3_MODEL_SENTINEL"
}

qwen3_base_config() {
    python3 - "$1" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as config_file:
        config = json.load(config_file)
    is_base = isinstance(config, dict) and config.get("tts_model_type") == "base"
except (OSError, ValueError):
    is_base = False
sys.exit(0 if is_base else 1)
PY
}

# `huggingface-cli` was retired upstream: it now only prints "huggingface-cli is
# deprecated and no longer works. Use hf instead." and exits 1. Prefer `hf`, and
# fall back to the old name only where `hf` genuinely is not installed yet.
qwen3_download_bin() {
    if [[ -x "$VENV_DIR/bin/hf" ]]; then
        printf '%s\n' "$VENV_DIR/bin/hf"
    elif command -v hf >/dev/null 2>&1; then
        command -v hf
    elif [[ -x "$VENV_DIR/bin/huggingface-cli" ]]; then
        printf '%s\n' "$VENV_DIR/bin/huggingface-cli"
    else
        # Neither exists yet; the pip step below installs huggingface_hub, which
        # ships `hf`.
        printf '%s\n' "$VENV_DIR/bin/hf"
    fi
}

qwen3_model_skip_reason() {
    if [[ -L "$MODEL_DIR" ]] && ! qwen3_base_config "$MODEL_DIR/$QWEN3_MODEL_SENTINEL"; then
        printf '%s\n' "WARNING: preserved symlink at $MODEL_DIR is not a verified Base model; cloned voices may be unavailable."
    fi
    printf '%s\n' "Preserving Qwen3 model at $MODEL_DIR (user-managed symlink or tts_model_type=base); skipping the fetch. Completeness is not verified."
}

qwen3_model_step_plan() {
    if qwen3_model_preserved; then
        qwen3_model_skip_reason
    else
        local staged_model
        staged_model="$(dirname "$MODEL_DIR")/.$(basename "$MODEL_DIR").partial"
        printf 'will run: %s; verify Base config + weights before swap' "$(print_command "$(qwen3_download_bin)" download "$QWEN3_MODEL_REPO" --local-dir "$staged_model")"
    fi
}

qwen3_record_preservation() {
    log "$(qwen3_model_skip_reason)"
    QWEN3_MODEL_STEP_DETAIL="preserved symlink/Base model at $MODEL_DIR; completeness not verified"
    if [[ -L "$MODEL_DIR" ]] && ! qwen3_base_config "$MODEL_DIR/$QWEN3_MODEL_SENTINEL"; then
        QWEN3_MODEL_STEP_OK=1
        QWEN3_MODEL_STEP_DETAIL="WARNING: preserved symlink is not a verified Base model ($MODEL_DIR)"
    fi
}

install_qwen3_model() {
    local model_parent staged_model old_model
    QWEN3_MODEL_STEP_OK=0
    model_parent="$(dirname "$MODEL_DIR")"
    staged_model="$model_parent/.$(basename "$MODEL_DIR").partial"
    old_model="$model_parent/.$(basename "$MODEL_DIR").old"
    # Recover a process interrupted between the two swap renames. Never
    # replace an existing target (including a dangling link) or follow a
    # backup symlink; restore only the exact real backup directory.
    if [[ ! -e "$MODEL_DIR" && ! -L "$MODEL_DIR" && -d "$old_model" && ! -L "$old_model" ]]; then
        log "Restoring interrupted model swap from $old_model"
        run_cmd mv "$old_model" "$MODEL_DIR" || return 1
        if [[ "$DRY_RUN" -eq 1 || "$DRY_RUN_COMMANDS" = "1" ]]; then
            log "Would resume model checks after restoring $MODEL_DIR."
            QWEN3_MODEL_STEP_DETAIL="would restore interrupted swap from $old_model"
            return 0
        fi
    fi
    if qwen3_model_preserved; then
        qwen3_record_preservation
        return 0
    fi

    # Do not follow a staging link or overwrite a prior backup. A failed
    # download can resume in our exact sibling .partial directory.
    if [[ -L "$staged_model" || -e "$old_model" || -L "$old_model" ]]; then
        err "refusing unsafe staging link or existing backup: $staged_model / $old_model"
        return 1
    fi
    run_cmd mkdir -p "$VOICELAYER_HOME/models" || return 1
    if [[ ! -x "$VENV_DIR/bin/python" ]]; then
        run_cmd python3 -m venv "$VENV_DIR" || return 1
    fi
    run_cmd "$VENV_DIR/bin/python" -m pip install --upgrade pip || return 1
    run_cmd "$VENV_DIR/bin/python" -m pip install "$MLX_AUDIO_VERSION_SPEC" huggingface_hub uvicorn fastapi pydantic soundfile numpy || return 1
    run_cmd mkdir -p "$model_parent" || return 1
    run_cmd "$(qwen3_download_bin)" download "$QWEN3_MODEL_REPO" --local-dir "$staged_model" || return 1
    if [[ "$DRY_RUN" -eq 1 || "$DRY_RUN_COMMANDS" = "1" ]]; then
        log "Would verify staged Base config + model.safetensors, then swap into $MODEL_DIR."
        return 0
    fi
    if ! qwen3_base_config "$staged_model/$QWEN3_MODEL_SENTINEL" || [[ ! -s "$staged_model/model.safetensors" ]]; then
        err "staged download is not a verified Base model; leaving $MODEL_DIR untouched"
        return 1
    fi
    # A user may have installed a Base model or link while HF was downloading.
    if qwen3_model_preserved; then
        qwen3_record_preservation
        return 0
    fi
    if [[ -e "$MODEL_DIR" ]]; then
        run_cmd mv "$MODEL_DIR" "$old_model" || return 1
    fi
    if ! run_cmd mv "$staged_model" "$MODEL_DIR"; then
        if [[ -d "$old_model" ]]; then
            run_cmd mv "$old_model" "$MODEL_DIR" || return 1
        fi
        return 1
    fi
    # Only this exact backup, created by the rename above, is removable.
    if [[ -d "$old_model" ]]; then
        run_cmd rm -r -- "$old_model" || return 1
    fi
    QWEN3_MODEL_STEP_DETAIL="verified Base download swapped into $MODEL_DIR"
}

# The model is optional cargo; putting VoiceBar, the cask ledger and the launchd
# agents back is the point of `voicelayer update`. A dead model step belongs in
# the summary as a red row, not as an abort before the restore runs.
run_qwen3_model_step() {
    if install_qwen3_model; then
        return 0
    fi
    QWEN3_MODEL_STEP_OK=1
    QWEN3_MODEL_STEP_DETAIL="fetch failed; the rest of the restore continued ($MODEL_DIR)"
    err "Qwen3 model step failed; continuing with the personal-data and VoiceBar restore."
}

sync_personal_data() (
    if [[ "$DATA_MODE" = "skip" ]]; then
        return
    fi
    local items=(.voicelayer/voices/ .voicelayer/voices.json .voicelayer/pronunciation.yaml
        .voicelayer/daemon.secret .local/state/voicelayer/stt-vocabulary.json)
    local item source
    source="$(normalize_source_home "$DATA_SOURCE")" || return 1
    # Fetch every input once, including remote sources. Only the verified local
    # snapshot can drive --delete, even if the backup disappears mid-transfer.
    if ! bcs_caller_simulates_commands; then
        stage="$(mktemp -d "${TMPDIR:-/tmp}/voicelayer-restore.XXXXXXXX")" || return 1
        trap 'find "$stage" -depth -delete' EXIT
        mkdir -p "$stage/.voicelayer/voices" "$stage/.local/state/voicelayer" || return 1
        for item in "${items[@]}"; do
            run_cmd "$RSYNC_BIN" -a "$source/$item" "$stage/$item" || return 1
            if [[ "$item" == */ ]]; then
                [[ -n "$(find "$stage/$item" -type f -size +0c -print -quit)" ]] || {
                    err "Backup has no voice payload. Existing voices were left untouched."
                    return 1
                }
            elif [[ ! -f "$stage/$item" || -L "$stage/$item" || ! -s "$stage/$item" ]]; then
                err "Missing or empty backup file: $item"
                return 1
            fi
        done
        source="$stage"
    fi
    run_cmd mkdir -p "$VOICELAYER_HOME" "$STATE_HOME"
    for item in "${items[@]}"; do
        run_cmd "$RSYNC_BIN" -a --delete "$source/$item" "$HOME_DIR/$item" || return 1
    done
    run_cmd chmod 700 "$VOICELAYER_HOME"
    if [[ -f "$VOICELAYER_HOME/daemon.secret" || "$DRY_RUN" -eq 1 ]]; then
        run_cmd chmod 600 "$VOICELAYER_HOME/daemon.secret"
    fi
)

update_package() {
    case "$(detect_install_type)" in
        git-checkout)
            ensure_command git
            ensure_command bun
            if [[ "${1:-}" != local-build ]]; then
                warn_if_dirty
                run_cmd git -C "$PACKAGE_ROOT" pull --ff-only
            fi
            run_cmd bun install --cwd "$PACKAGE_ROOT"
            ;;
        brew-formula)
            if [[ -z "${VOICELAYER_UPDATE_PINNED_OFFER:-}" ]]; then
                bcs_tap_update "$(bcs_cask_tap "$VOICEBAR_CASK_NAME")" "$VOICEBAR_CASK_TAP_BRANCH"
            fi
            update_formula || return
            refresh_formula_package_root
            ;;
        *)
            if command -v bun >/dev/null 2>&1; then
                run_cmd bun update -g "$PACKAGE_NAME"
            else
                ensure_command npm
                run_cmd npm install -g "$PACKAGE_NAME"
            fi
            ;;
    esac
}

# brew upgrade may remove the keg this process started from. Resolve the current
# keg before any subsequent build, repair, or health-check script is opened.
refresh_formula_package_root() {
    if bcs_commands_are_simulated; then
        return 0
    fi
    local formula_prefix="" new_package_root=""
    if formula_prefix="$(bcs_brew --prefix "$VOICEBAR_FORMULA_NAME")"; then
        new_package_root="$formula_prefix/libexec/lib/node_modules/voicelayer-mcp"
        if [[ -f "$new_package_root/scripts/voicelayer-update.sh" ]]; then
            PACKAGE_ROOT="$(cd "$new_package_root" && pwd -P)"
            SCRIPT_DIR="$PACKAGE_ROOT/scripts"
            return 0
        fi
    fi
    # Homebrew could not name a usable keg; keep the one we started from if it still exists.
    [[ -f "$PACKAGE_ROOT/scripts/voicelayer-update.sh" ]] && return 0
    err "Updated VoiceLayer package not found${new_package_root:+ at $new_package_root}."
    return 1
}

formula_offered_version() {
    if [[ -n "${VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION+x}" ]]; then
        printf '%s\n' "$VOICELAYER_UPDATE_TEST_FORMULA_OFFERED_VERSION"
        return 0
    fi
    bcs_brew info --json=v2 --formula "$VOICEBAR_FORMULA_NAME" | python3 -c '
import json, sys
formula = json.load(sys.stdin)["formulae"][0]
version = formula["versions"]["stable"]
revision = formula.get("revision", 0)
print(f"{version}_{revision}" if revision else version)
'
}

update_formula() {
    local installed offered upgrade_stderr upgrade_status formula_status=0
    installed="$(bcs_formula_version "$VOICEBAR_FORMULA_NAME")" || formula_status=$?
    if [[ "$formula_status" -eq 2 ]]; then
        log "Homebrew is unavailable; skipping formula upgrade for $VOICEBAR_FORMULA_NAME."
        return 0
    elif [[ "$formula_status" -ne 0 ]]; then
        err "Cannot determine active formula identity for $VOICEBAR_FORMULA_NAME; refusing formula upgrade."
        return 1
    fi
    if [[ -z "$installed" ]]; then
        log "Homebrew formula $VOICEBAR_FORMULA_NAME is not installed; skipping formula upgrade."
        return 0
    fi
    if ! offered="$(formula_offered_version)" || [[ -z "$offered" ]]; then
        err "Cannot determine offered version for installed formula $VOICEBAR_FORMULA_NAME."
        return 1
    fi
    if [[ "$installed" = "$offered" ]]; then
        log "Homebrew formula $VOICEBAR_FORMULA_NAME is already at $installed."
        return 0
    fi
    upgrade_stderr="$(mktemp)" || return 1
    if bcs_brew_run upgrade --formula "$VOICEBAR_FORMULA_NAME" 2>"$upgrade_stderr"; then
        upgrade_status=0
    else
        upgrade_status=$?
    fi
    cat "$upgrade_stderr" >&2
    if [[ "$upgrade_status" -eq 0 ]]; then
        rm -f "${upgrade_stderr:?}"
        return 0
    fi
    if grep -Fq "Error: $VOICEBAR_FORMULA_NAME: A \`brew upgrade --formula $VOICEBAR_FORMULA_NAME\` process has already locked " "$upgrade_stderr"; then
        rm -f "${upgrade_stderr:?}"
        log "Homebrew formula upgrade hit its dependency self-lock; retrying once."
        bcs_brew_run upgrade --formula "$VOICEBAR_FORMULA_NAME"
    else
        rm -f "${upgrade_stderr:?}"
        return "$upgrade_status"
    fi
}

installed_package_version() {
    if [[ -n "${VOICELAYER_UPDATE_TEST_PACKAGE_VERSION+x}" ]]; then
        printf '%s\n' "$VOICELAYER_UPDATE_TEST_PACKAGE_VERSION"
    elif command -v bun >/dev/null 2>&1; then
        bun pm ls -g 2>/dev/null | awk -v name="$PACKAGE_NAME" '
            !found && index($0, name "@") { sub(".*" name "@", ""); print; found=1 }
        ' || true
    elif command -v npm >/dev/null 2>&1; then
        npm list -g --depth=0 2>/dev/null | awk -v name="$PACKAGE_NAME" '
            !found && index($0, name "@") { sub(".*" name "@", ""); print; found=1 }
        ' || true
    fi
}

update_voicebar_app() {
    local mode="${1:-$(voicebar_app_update_mode)}"
    case "$mode" in
        cask-sync)
            bcs_sync_cask \
                "$VOICEBAR_CASK_NAME" \
                "$VOICEBAR_CANONICAL_APP" \
                "$CASK_BACKUP_ROOT" \
                "$VOICEBAR_CASK_TAP_BRANCH"
            updater_finish_cask_target || return 1
            ;;
        *)
            if [[ "$mode" == local-build ]] && ! bcs_caller_simulates_commands &&
                [[ "$(git -C "$PACKAGE_ROOT" rev-parse HEAD)" != "${VOICELAYER_UPDATE_TARGET_SHA:-}" ]]; then
                err "The checkout moved away from the update target. Refusing to build a different commit."
                return 1
            fi
            run_cmd env "VOICEBAR_CODESIGN_IDENTITY=$VOICEBAR_STABLE_CODESIGN_IDENTITY" bash "$PACKAGE_ROOT/flow-bar/build-app.sh" "${BUILD_APP_ARGS[@]+"${BUILD_APP_ARGS[@]}"}"
            ;;
    esac
}

# After the cask sync, look at what is installed rather than predicting it:
# reinstall once when the signature repair is due or (real run with a target)
# the installed GitCommit is unreadable or not the target; then require it.
updater_finish_cask_target() {
    local target="${VOICELAYER_UPDATE_TARGET_SHA:-}" installed="" reason=""
    local check_target=0
    if [[ -n "$target" ]] && ! bcs_commands_are_simulated; then check_target=1; fi
    if [[ "$check_target" -eq 1 ]]; then installed="$(updater_installed_app_commit)"; fi
    if voicebar_cask_repair_needed; then
        reason="Resident VoiceBar failed canonical signature checks"
    elif [[ "$check_target" -eq 1 && -z "$installed" ]]; then
        reason="Installed VoiceBar has no readable GitCommit"
    elif [[ "$check_target" -eq 1 && "$installed" != "$target" ]]; then
        reason="Installed VoiceBar is build $installed, not the target $target"
    fi
    [[ -n "$reason" ]] || return 0
    log "$reason; replacing it: reinstalling the cask (once) to install commit ${target:-from the tap}."
    updater_recheck_pinned_offer || return 1
    bcs_brew_run reinstall --cask "$VOICEBAR_CASK_NAME" || return 1
    [[ "$check_target" -eq 1 ]] || return 0
    installed="$(updater_installed_app_commit)"
    if [[ "$installed" != "$target" ]]; then
        local found="without a readable GitCommit"
        [[ -z "$installed" ]] || found="build $installed"
        updater_report_incomplete "after one reinstall, VoiceBar is $found, not the target $target"
        return 1
    fi
}

# Failure inside the installer child, after COMMIT: say what is true.
updater_report_incomplete() {
    err "$1. The new VoiceBar was not installed and the update is not complete."
    err "Voice stays closed until VoiceBar commit ${VOICELAYER_UPDATE_TARGET_SHA:-of this update} is installed and launched; keep the update-gate recovery receipt named below."
    err "Do not just rerun voicelayer update: the gate is not open. No supported command recovers a failed update whose target build was never installed, and none can install it once the tap offers another build (docs/update-gate-first-install.md, failures after COMMIT)."
}

verify_voicebar_hotkey_health() {
    local health_args=("$@")
    local health_script="$PACKAGE_ROOT/scripts/verify-voicebar-hotkey-health.sh"
    local attempt=1
    local probe_output

    while [[ "$attempt" -le "$VOICEBAR_HEALTH_MAX_ATTEMPTS" ]]; do
        if probe_output="$(run_cmd bash "$health_script" "${health_args[@]+"${health_args[@]}"}" 2>&1)"; then
            log "$probe_output"
            return 0
        fi
        log "$probe_output"
        if [[ "$probe_output" == *"HOTKEY HEALTH FAILED: macOS Secure Input is held by PID "* ]]; then
            local owner="${probe_output##*HOTKEY HEALTH FAILED: }"
            owner="${owner%%; change focus*}"
            log "WARNING: $owner. F5 won't work until that app releases Secure Input."
            return 0
        fi
        if [[ "$attempt" -lt "$VOICEBAR_HEALTH_MAX_ATTEMPTS" ]]; then
            log "VoiceBar hotkey health is not ready (attempt $attempt/$VOICEBAR_HEALTH_MAX_ATTEMPTS); retrying."
            run_cmd sleep "$VOICEBAR_HEALTH_RETRY_DELAY_SECONDS"
        fi
        attempt=$((attempt + 1))
    done

    err "VoiceBar hotkey health did not become ready after $VOICEBAR_HEALTH_MAX_ATTEMPTS attempts"
    return 1
}

repair_and_verify_voicebar_hotkey_path() {
    local dedupe_args=(--apply)
    local dedupe_status
    local health_args=()

    if [[ "$NO_STOP" -eq 1 ]]; then
        dedupe_args+=(--no-stop)
    fi
    if [[ "$NO_STOP" -eq 1 || "$NO_RELAUNCH" -eq 1 ]]; then
        health_args+=(--allow-stopped)
    fi
    dedupe_args+=(--no-relaunch)

    run_cmd bash "$PACKAGE_ROOT/scripts/voicelayer-dedupe-voicebar.sh" "${dedupe_args[@]}" || {
        dedupe_status=$?
        [[ "$dedupe_status" -eq 3 ]] || return "$dedupe_status"
        printf '%s\n' "Warning: VoiceBar backup cleanup was incomplete. Continuing with F5 repair." >&2
    }
    run_cmd bash "$PACKAGE_ROOT/scripts/install-voicebar-f5-hidutil.sh"
    if [[ "$NO_STOP" -eq 0 && "$NO_RELAUNCH" -eq 0 ]]; then
        run_cmd bash "$PACKAGE_ROOT/scripts/install-voicebar-autostart.sh" --reload
    elif [[ "$NO_STOP" -eq 1 ]]; then
        run_cmd bash "$PACKAGE_ROOT/scripts/install-voicebar-autostart.sh" --preserve-load-state
    else
        run_cmd bash "$PACKAGE_ROOT/scripts/install-voicebar-autostart.sh" --no-start
    fi

    verify_voicebar_hotkey_health "${health_args[@]+"${health_args[@]}"}"
}

check_row() {
    # check_row <label> <ok:0|1> <detail>
    local label="$1"
    local ok="$2"
    local detail="$3"
    if [[ "$ok" -eq 0 ]]; then
        log "  OK    $label: $detail"
    else
        log "  FAIL  $label: $detail"
        VERIFY_FAILURES=$((VERIFY_FAILURES + 1))
    fi
}

launchd_service_loaded() {
    launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1
}

verify_voicebar_stack() {
    local mode="${1:-cask-sync}"
    local cask_name app_version cask_version formula_version formula_offered package_version offered
    local formula_status=0
    local expect_running=1
    VERIFY_FAILURES=0

    if [[ "$NO_STOP" -eq 1 || "$NO_RELAUNCH" -eq 1 ]]; then
        expect_running=0
    fi

    app_version="$(bcs_app_bundle_version "$VOICEBAR_CANONICAL_APP")"
    offered=""
    if [[ "$mode" != local-build ]]; then
        cask_name="$(bcs_cask_name "$VOICEBAR_CASK_NAME")"
        cask_version="$(bcs_cask_registered_version "$cask_name")"
        offered="$(bcs_tap_offered_version "$VOICEBAR_CASK_NAME")"
    fi
    formula_version="$(bcs_formula_version "$VOICEBAR_FORMULA_NAME")" || formula_status=$?
    formula_offered=""
    if [[ "$formula_status" -eq 0 && -n "$formula_version" ]]; then
        formula_offered="$(formula_offered_version || true)"
    fi
    package_version="$(installed_package_version)"

    log ""
    log "VoiceLayer sync summary"
    log "  INFO  global package: $PACKAGE_NAME ${package_version:-Unavailable}"

    if [[ "$mode" != local-build ]]; then
        check_row "tap offer" "$([[ -n "$offered" ]] && printf 0 || printf 1)" \
            "${offered:-could not read the tapped cask}"
        check_row "cask ledger" "$([[ -n "$cask_version" && ( -z "$offered" || "$cask_version" = "$offered" ) ]] && printf 0 || printf 1)" \
            "${cask_version:-not registered with brew}"
    fi
    check_row "app bundle" "$([[ -n "$app_version" && ( -z "$offered" || "$app_version" = "$offered" ) ]] && printf 0 || printf 1)" \
        "${app_version:-not installed} ($VOICEBAR_CANONICAL_APP)"
    if [[ "$mode" == local-build && "$formula_status" -eq 2 ]]; then
        log "  SKIP  formula: Homebrew is unavailable"
    elif [[ "$formula_status" -ne 0 ]]; then
        check_row "formula" 1 "could not determine active formula identity for $VOICEBAR_FORMULA_NAME"
    elif [[ -n "$formula_version" ]]; then
        check_row "formula" "$([[ -n "$formula_offered" && "$formula_version" = "$formula_offered" ]] && printf 0 || printf 1)" \
            "${VOICEBAR_FORMULA_NAME##*/} $formula_version (offered ${formula_offered:-Unavailable})"
    else
        log "  SKIP  formula: ${VOICEBAR_FORMULA_NAME##*/} is not installed"
    fi
    check_row "qwen3 model" "$QWEN3_MODEL_STEP_OK" "$QWEN3_MODEL_STEP_DETAIL"

    if [[ "$expect_running" -eq 1 ]]; then
        check_row "process" "$(pgrep -f "$VOICEBAR_CANONICAL_APP/Contents/MacOS/" >/dev/null 2>&1 && printf 0 || printf 1)" \
            "VoiceBar running"
        check_row "launchd voicebar" "$(launchd_service_loaded com.voicelayer.voicebar && printf 0 || printf 1)" \
            "com.voicelayer.voicebar"
        check_row "launchd F5 relay" "$(launchd_service_loaded com.voicelayer.f5-to-f18-hidutil && printf 0 || printf 1)" \
            "com.voicelayer.f5-to-f18-hidutil"
        check_row "voicebar socket" "$([[ -S "$VOICEBAR_SOCKET_PATH" ]] && printf 0 || printf 1)" \
            "$VOICEBAR_SOCKET_PATH"
        check_row "mcp socket" "$([[ -S "$MCP_SOCKET_PATH" ]] && printf 0 || printf 1)" \
            "$MCP_SOCKET_PATH"
    else
        log "  SKIP  runtime checks: --no-stop/--no-relaunch asked for VoiceBar to stay down"
    fi

    if [[ "$VERIFY_FAILURES" -ne 0 ]]; then
        err "VoiceLayer is NOT canonical on this Mac: $VERIFY_FAILURES check(s) failed above."
        return 1
    fi

    log "GREEN: this Mac is canonical at ${offered:-$app_version}."
}

# Refresh and cache before the gate drains voice work. This deliberately does
# not use bcs_tap_update: that mutation helper requires a committed lease.
bcs_preflight_tap_refresh() {
    local tap="$1" repo
    [[ -n "$tap" ]] || return 0
    repo="$(bcs_tap_repo_path "$tap")" || { err "Cannot resolve tap $tap; refusing update before stopping VoiceBar."; return 1; }
    if [[ -d "$repo/.git" ]]; then
        run_cmd git -C "$repo" pull --ff-only origin "$VOICEBAR_CASK_TAP_BRANCH"
    else
        preflight_brew tap "$tap"
    fi
}

preflight_brew() {
    local brew_bin
    brew_bin="$(bcs_brew_bin)" || return 1
    run_cmd env HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 "$brew_bin" "$@"
}

# Hash the exact tap definitions, including version and sha256. No brew API cache.
updater_offer_identity() {
    local repo formula_repo
    repo="$(bcs_tap_repo_path "$(bcs_cask_tap "$VOICEBAR_CASK_NAME")")" || return 1
    # A bare formula name has no tap of its own: read it from the cask's tap, as before.
    if [[ "$VOICEBAR_FORMULA_NAME" == */* ]]; then
        formula_repo="$(bcs_tap_repo_path "${VOICEBAR_FORMULA_NAME%/*}")" || return 1
    else
        formula_repo="$repo"
    fi
    python3 - "$repo/Casks/$(bcs_cask_name "$VOICEBAR_CASK_NAME").rb" "$formula_repo/Formula/${VOICEBAR_FORMULA_NAME##*/}.rb" <<'PYPIN'
import hashlib, pathlib, sys
parts = []
for name in sys.argv[1:]:
    try:
        data = pathlib.Path(name).read_bytes()
    except FileNotFoundError:
        raise SystemExit(f"Offer file missing: {name}")
    if b'sha256' not in data:
        raise SystemExit("Offer lacks checksum")
    parts.append(hashlib.sha256(data).hexdigest())
print(":".join(parts))
PYPIN
}

# Brew installs by token, so the tap must still be the offer the target was read from.
updater_recheck_pinned_offer() {
    [[ -z "${VOICELAYER_UPDATE_PINNED_OFFER:-}" ]] || updater_validate_offer
}

updater_validate_offer() {
    local current
    current="$(updater_offer_identity)" || current=""
    [[ -n "$current" && -n "${VOICELAYER_UPDATE_PINNED_OFFER:-}" && "$current" = "$VOICELAYER_UPDATE_PINNED_OFFER" ]] && return 0
    if [[ -n "${VOICELAYER_INSTALL_OPERATION:-}" ]]; then
        # Only the installer child carries the operation: this is after COMMIT.
        updater_report_incomplete "Tap offer moved during the update: the tap's VoiceBar or VoiceLayer recipe changed after this update pinned it"
    else
        err "Tap offer moved; refusing install before COMMIT."
    fi
    return 1
}

# Verify refresh freshness independently of release cadence.
updater_validate_offer_freshness() {
    local head remote
    head="$(git -C "$1" rev-parse HEAD)" || { err "Tap refresh freshness: cannot read HEAD; refusing update."; return 1; }
    remote="$(git -C "$1" ls-remote --exit-code origin "refs/heads/$VOICEBAR_CASK_TAP_BRANCH")" || {
        err "Tap refresh freshness: remote unavailable; refusing update."; return 1;
    }
    remote="${remote%%[[:space:]]*}"
    [[ -n "$head" && "$head" = "$remote" ]] || {
        err "Tap refresh freshness: HEAD differs from remote; refusing update."; return 1;
    }
}

# Read the GitCommit of the app inside the cask zip, from the same bytes whose
# SHA-256 matched the tap cask. Args: cask file, zip, pinned cask hash (empty =
# no pin), app name. Stdout carries exactly one line, "OK <sha>" or
# "ERR <reason>"; Python's own warnings stay on stderr and are never parsed.
updater_cask_zip_commit() {
    python3 - "$@" <<'PYTARGET'
import hashlib, io, plistlib, re, sys, zipfile
cask_path, zip_path, pinned, app = sys.argv[1:5]
def refuse(why):
    print(f"ERR {why}")
    raise SystemExit(1)
try:
    cask = open(cask_path, "rb").read()
except OSError:
    refuse(f"tap cask unreadable: {cask_path}")
if pinned and hashlib.sha256(cask).hexdigest() != pinned:
    refuse("tap cask changed after the offer was pinned")
sums = re.findall(rb'^[ \t]*sha256[ \t]+"([0-9a-f]{64})"[ \t]*$', cask, re.M)
if len(sums) != 1:
    refuse("tap cask does not carry exactly one sha256")
try:
    data = open(zip_path, "rb").read()
except OSError:
    refuse(f"fetched cask zip missing: {zip_path}")
if hashlib.sha256(data).hexdigest() != sums[0].decode():
    refuse(f"fetched cask zip checksum differs from the tap cask: {zip_path}")
name = f"{app}/Contents/Info.plist"
try:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if archive.namelist().count(name) != 1:
            refuse(f"cask zip does not hold exactly one {name}")
        info = plistlib.loads(archive.read(name))
except SystemExit:
    raise
except Exception as error:
    refuse(f"cask zip unreadable: {type(error).__name__}")
commit = info.get("GitCommit") if isinstance(info, dict) else None
if commit is None:
    refuse(f"{name} in the cask zip has no GitCommit")
if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
    refuse(f"{name} in the cask zip has a malformed GitCommit")
print(f"OK {commit}")
PYTARGET
}

# Sets UPDATER_ZIP_COMMIT (exactly 40 hex) and returns 0, or sets
# UPDATER_ZIP_REASON and returns 1. Only a whole-output protocol match counts.
updater_read_zip_commit() {
    local out status=0
    UPDATER_ZIP_COMMIT="" UPDATER_ZIP_REASON=""
    out="$(updater_cask_zip_commit "$@")" || status=$?
    if [[ "$status" -eq 0 && "$out" =~ ^OK\ ([0-9a-f]{40})$ ]]; then
        UPDATER_ZIP_COMMIT="${BASH_REMATCH[1]}"
        return 0
    fi
    if [[ "$status" -ne 0 && "$out" == "ERR "* && "$out" != *$'\n'* ]]; then
        UPDATER_ZIP_REASON="${out#ERR }"
    else
        UPDATER_ZIP_REASON="the zip reader gave no usable answer (exit $status)"
    fi
    return 1
}

# The gate needs the commit it will later find installed. A cask install places
# the app from the zip brew just fetched, so read it there. An explicit
# VOICELAYER_UPDATE_TARGET_SHA still wins, but only when it names that same app.
updater_resolve_cask_target() {
    local offered="$1" repo cask_file zip target
    repo="$(bcs_tap_repo_path "$(bcs_cask_tap "$VOICEBAR_CASK_NAME")")" || {
        err "Cannot resolve the tap to read the update target; refusing update before stopping VoiceBar."; return 1; }
    cask_file="$repo/Casks/$(bcs_cask_name "$VOICEBAR_CASK_NAME").rb"
    zip="$(bcs_brew --cache --cask "$VOICEBAR_CASK_NAME")" && [[ -n "$zip" ]] || {
        err "Cannot locate the fetched VoiceBar $offered cask zip; refusing update before stopping VoiceBar."; return 1; }
    if ! updater_read_zip_commit "$cask_file" "$zip" "${VOICELAYER_UPDATE_PINNED_OFFER%%:*}" "$(basename "$VOICEBAR_CANONICAL_APP")"; then
        err "Cannot verify the VoiceBar $offered commit to install: $UPDATER_ZIP_REASON; refusing update before stopping VoiceBar."
        return 1
    fi
    target="$UPDATER_ZIP_COMMIT"
    if [[ -n "${VOICELAYER_UPDATE_TARGET_SHA:-}" && "$VOICELAYER_UPDATE_TARGET_SHA" != "$target" ]]; then
        err "VOICELAYER_UPDATE_TARGET_SHA ($VOICELAYER_UPDATE_TARGET_SHA) is not the commit in the fetched VoiceBar $offered zip ($target); refusing update before stopping VoiceBar."
        return 1
    fi
    export VOICELAYER_UPDATE_TARGET_SHA="$target"
    log "Update target: VoiceBar $offered, commit $target (read from the fetched cask zip after its checksum matched the tap)."
}

updater_installed_app_commit() {
    local info_plist="$VOICEBAR_CANONICAL_APP/Contents/Info.plist" commit
    [[ -f "$info_plist" ]] || return 0
    commit="$(python3 -c 'import plistlib, sys; print(plistlib.load(open(sys.argv[1], "rb")).get("GitCommit", ""))' "$info_plist" 2>/dev/null)" || return 0
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] && printf '%s\n' "$commit"
    return 0
}

# --dry-run fetches nothing and does not refresh the tap; report from what is cached.
print_target_preview() {
    local offered repo cask_file zip
    [[ "$(voicebar_app_update_mode)" == cask-sync ]] || {
        log "TARGET COMMIT: a real run fetches the upstream commit and fast-forwards a clean checkout before stopping VoiceBar"; return 0; }
    if bcs_brew_bin >/dev/null 2>&1 && offered="$(bcs_tap_offered_version "$VOICEBAR_CASK_NAME")" && [[ -n "$offered" ]] &&
       repo="$(bcs_tap_repo_path "$(bcs_cask_tap "$VOICEBAR_CASK_NAME")")" &&
       zip="$(bcs_brew --cache --cask "$VOICEBAR_CASK_NAME" 2>/dev/null)" && [[ -n "$zip" ]]; then
        cask_file="$repo/Casks/$(bcs_cask_name "$VOICEBAR_CASK_NAME").rb"
        if updater_read_zip_commit "$cask_file" "$zip" "" "$(basename "$VOICEBAR_CANONICAL_APP")"; then
            log "TARGET COMMIT: VoiceBar $offered, commit $UPDATER_ZIP_COMMIT (cached cask zip, checksum verified; tap not refreshed in a dry run)"
            if [[ -n "${VOICELAYER_UPDATE_TARGET_SHA:-}" && "$VOICELAYER_UPDATE_TARGET_SHA" != "$UPDATER_ZIP_COMMIT" ]]; then
                log "TARGET COMMIT: a real run would refuse: VOICELAYER_UPDATE_TARGET_SHA is $VOICELAYER_UPDATE_TARGET_SHA"
            fi
            return 0
        fi
        log "TARGET COMMIT: not known yet ($UPDATER_ZIP_REASON); a real run fetches the zip and reads it before stopping VoiceBar"
        return 0
    fi
    log "TARGET COMMIT: not known yet (no cached cask zip or tap offer); a real run fetches the zip and reads it before stopping VoiceBar"
}

preflight_cask_download() {
    local tap repo offered installed formula formula_offer
    if ! bcs_brew_bin >/dev/null 2>&1 && bcs_caller_simulates_commands; then
        log "no Homebrew; simulating preflight"
        return 0
    fi
    tap="$(bcs_cask_tap "$VOICEBAR_CASK_NAME")"
    bcs_preflight_tap_refresh "$tap" || { err "Tap refresh failed; refusing update before stopping VoiceBar."; return 1; }
    repo="$(bcs_tap_repo_path "$tap")" || { err "Cannot resolve tap $tap; refusing update before stopping VoiceBar."; return 1; }
    updater_validate_offer_freshness "$repo" || return 1
    offered="$(bcs_tap_offered_version "$VOICEBAR_CASK_NAME")"
    installed="$(bcs_app_bundle_version "$VOICEBAR_CANONICAL_APP")"
    if [[ -z "$offered" ]]; then
        err "Cannot read offered cask version from $repo; refusing update."
        return 1
    fi
    if [[ -z "$installed" && -e "$VOICEBAR_CANONICAL_APP" ]]; then
        err "Cannot read installed VoiceBar version; refusing update before stopping VoiceBar."
        return 1
    fi
    if [[ -n "$installed" ]]; then
        # Fail closed on versions that cannot be ordered numerically.
        if ! python3 - "$offered" "$installed" <<'PYVERSION'
import re, sys
try:
    def version(s):
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)*", s): raise ValueError(s)
        return tuple(map(int, s.split('.')))
    a, b = map(version, sys.argv[1:])
    n = max(len(a), len(b))
    sys.exit(0 if a + (0,) * (n-len(a)) >= b + (0,) * (n-len(b)) else 1)
except ValueError:
    sys.exit(2)
PYVERSION
        then
            err "Tap $repo is behind or has an unorderable version: offered $offered, installed $installed; refusing update."
            return 1
        fi
    fi
    export VOICELAYER_UPDATE_PINNED_OFFER="$(updater_offer_identity)"
    [[ -n "$VOICELAYER_UPDATE_PINNED_OFFER" ]] || return 1
    export VOICELAYER_UPDATE_OFFER_SCRIPT="$SCRIPT_DIR/voicelayer-update.sh"
    preflight_brew fetch --cask "$VOICEBAR_CASK_NAME" || { err "Cask fetch failed; refusing update before stopping VoiceBar."; return 1; }
    formula="$(bcs_formula_version "$VOICEBAR_FORMULA_NAME")" || { err "Cannot read installed formula version; refusing update before stopping VoiceBar."; return 1; }
    if [[ -n "$formula" ]]; then
        formula_offer="$(formula_offered_version)" || { err "Cannot read offered formula version; refusing update before stopping VoiceBar."; return 1; }
        [[ -n "$formula_offer" ]] || { err "Cannot read offered formula version; refusing update before stopping VoiceBar."; return 1; }
        if [[ "$formula" != "$formula_offer" ]]; then
            preflight_brew fetch --formula --deps "$VOICEBAR_FORMULA_NAME" || { err "Formula fetch failed; refusing update before stopping VoiceBar."; return 1; }
        fi
    fi
    updater_validate_offer || return 1
    if bcs_caller_simulates_commands; then
        # Nothing was fetched; the gate is simulated too.
        updater_resolve_cask_target "$offered" || log "Simulation: a real run would refuse here, before stopping VoiceBar."
    else
        updater_resolve_cask_target "$offered" || return 1
    fi
    export VOICELAYER_UPDATE_PREFETCHED_CASK_VERSION="$offered"
}

main() {
    local app_mode
    parse_args "$@"
    validate_args
    print_plan

    if [[ "$DRY_RUN" -eq 1 ]]; then
        print_target_preview
        return 0
    fi

    case "$(detect_install_type)" in
        git-checkout)
            ensure_command bun
            ;;
        brew-formula)
            bcs_require_brew || exit 1
            ;;
        *)
            if ! command -v bun >/dev/null 2>&1; then
                ensure_command npm
            fi
            ;;
    esac
    ensure_command python3
    if [[ "$DATA_MODE" != "skip" ]]; then
        ensure_command "$RSYNC_BIN"
    fi
    app_mode="$(voicebar_app_update_mode)"
    case "$app_mode" in
        cask-sync)
            if [[ "$DRY_RUN_COMMANDS" != "1" ]]; then
                bcs_require_brew || exit 1
            fi
            ;;
    esac

    if [[ -z "${VOICELAYER_INSTALL_OPERATION:-}" ]]; then
        if [[ "$app_mode" == cask-sync ]]; then
            preflight_cask_download || return 1
        elif [[ "$app_mode" == local-build && "$DRY_RUN_COMMANDS" != "1" ]]; then
            lock_update_checkout || return 1
            # Do not let Git or its credential helpers keep the lock alive.
            prepare_checkout_target 9<&- || return 1
        fi
    fi

    if [[ "$DRY_RUN_COMMANDS" != "1" ]]; then
        vl_update_gate "$PACKAGE_ROOT" bash "$SCRIPT_DIR/voicelayer-update.sh" "$@" || return 1
        # Homebrew filters its environment with env -i; only HOMEBREW_* survives.
        # Postflight validates this exact operation against the durable controller.
        export HOMEBREW_VOICELAYER_INSTALL_OPERATION="$VOICELAYER_INSTALL_OPERATION"
    else
        log "[update-gate] Simulation: would request drain and wait for idle before mutation (no lease taken)."
    fi
    if [[ -n "${VOICELAYER_UPDATE_PINNED_OFFER:-}" ]]; then updater_validate_offer || return 1; fi
    update_package "$app_mode"
    # The package step can take minutes; the cask install must still be the pinned offer.
    updater_recheck_pinned_offer || return 1
    update_voicebar_app "$app_mode"
    # Dedupe may move the original QA bundle into backup. Only a canonical app
    # that passed the existing identity/signature check may replace that target.
    if [[ -n "${VOICELAYER_GATE_RESTORE_APP:-}" ]] && ! voicebar_cask_repair_needed; then
        export VOICELAYER_GATE_RESTORE_APP="$VOICEBAR_CANONICAL_APP"
    fi
    if [[ "$(detect_install_type)" != "brew-formula" ]]; then
        update_formula
    fi
    run_qwen3_model_step
    sync_personal_data
    repair_and_verify_voicebar_hotkey_path
    if [[ "$DRY_RUN_COMMANDS" != "1" ]]; then
        verify_voicebar_stack "$app_mode"
    fi
    log "VoiceLayer update complete."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    if [[ "${1:-}" == --validate-offer ]]; then updater_validate_offer; else main "$@"; fi
fi
