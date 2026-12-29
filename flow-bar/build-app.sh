#!/usr/bin/env bash
# Build VoiceBar as a proper macOS .app bundle.
#
# Usage: bash flow-bar/build-app.sh [--install-path /Applications/VoiceBar.app] [--no-stop] [--no-relaunch] [--zip-path .build.noindex/VoiceBar.zip]
#
# Output: /Applications/VoiceBar.app by default

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PACKAGE_DIR="$SCRIPT_DIR"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [[ "${VOICEBAR_BUILD_APP_SOURCE_ONLY:-0}" != 1 ]]; then
    source "$REPO_ROOT/scripts/lib/update-gate.sh"
fi
BUNDLE_DIR="$SCRIPT_DIR/bundle"
APP_DIR="/Applications/VoiceBar.app"
bundle_destination=""
VOICEBAR_REQUIRED_TEAM_ID="${VOICEBAR_REQUIRED_TEAM_ID:-PPN23G925Y}"
VOICEBAR_REQUIRED_SIGNING_PREFIX="${VOICEBAR_REQUIRED_SIGNING_PREFIX:-Developer ID Application}"
SIGN_IDENTITY="${VOICEBAR_CODESIGN_IDENTITY:-Developer ID Application: Etan Heyman (PPN23G925Y)}"
VOICEBAR_BACKUP_DIR="${VOICEBAR_BACKUP_DIR:-$HOME/Library/Application Support/VoiceBar/Backups}"
VOICEBAR_BUNDLE_ID="com.voicelayer.voicebar"
PLIST_BUDDY="${VOICEBAR_PLIST_BUDDY:-/usr/libexec/PlistBuddy}"
VOICEBAR_ENTITLEMENTS="${VOICEBAR_ENTITLEMENTS:-$BUNDLE_DIR/VoiceBar.entitlements}"
VOICEBAR_NOTARY_APPLE_ID="${VOICEBAR_NOTARY_APPLE_ID:-}"
VOICEBAR_NOTARY_PASSWORD="${VOICEBAR_NOTARY_PASSWORD:-}"
VOICEBAR_NOTARY_TEAM_ID="${VOICEBAR_NOTARY_TEAM_ID:-PPN23G925Y}"
VOICEBAR_NOTARY_KEY="${VOICEBAR_NOTARY_KEY:-}"
VOICEBAR_NOTARY_KEY_ID="${VOICEBAR_NOTARY_KEY_ID:-}"
VOICEBAR_NOTARY_ISSUER="${VOICEBAR_NOTARY_ISSUER:-}"
VOICEBAR_NOTARY_PROFILE="${VOICEBAR_NOTARY_PROFILE:-${VOICEBAR_NOTARY_KEYCHAIN_PROFILE:-}}"
if [ -z "$VOICEBAR_NOTARY_PROFILE" ] \
    && { [ -z "$VOICEBAR_NOTARY_APPLE_ID" ] || [ -z "$VOICEBAR_NOTARY_PASSWORD" ] || [ -z "$VOICEBAR_NOTARY_TEAM_ID" ]; } \
    && { [ -z "$VOICEBAR_NOTARY_KEY" ] || [ -z "$VOICEBAR_NOTARY_KEY_ID" ] || [ -z "$VOICEBAR_NOTARY_ISSUER" ]; }; then
    VOICEBAR_NOTARY_PROFILE="notary-layers"
fi
VOICEBAR_REQUIRE_NOTARIZATION="${VOICEBAR_REQUIRE_NOTARIZATION:-0}"
VOICEBAR_RELEASE_ZIP="${VOICEBAR_RELEASE_ZIP:-}"
VOICEBAR_SOCKET_PATH="${QA_VOICE_SOCKET_PATH:-${VOICEBAR_SOCKET_PATH:-/tmp/voicelayer.sock}}"
VOICEBAR_NOTARIZED=0
VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK=""
STOP_RUNNING=1
RELAUNCH_APP=1
LEAVE_RUNNING_INSTANCE_ALONE=0

usage() {
    cat <<'EOF'
Usage: bash flow-bar/build-app.sh [--install-path /Applications/VoiceBar.app] [--no-stop] [--no-relaunch] [--zip-path .build.noindex/VoiceBar.zip]

Options:
  --install-path PATH  Install the built app at PATH; a VoiceBar running from
                       another bundle path is left alone and this build is not launched
  --no-stop           Do not stop running com.voicelayer.voicebar instances first
  --no-relaunch       Do not relaunch the installed app after signing
  --zip-path PATH      Write a notarized Homebrew release zip at PATH
EOF
}

parse_build_app_args() {
    local install_target
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --install-path)
                if [[ $# -lt 2 || -z "$2" || "$2" == *$'\n'* ]]; then
                    echo "[build-app] ERROR: --install-path requires a non-empty target path without newlines" >&2
                    return 2
                fi
                install_target="$2"
                while [[ "$install_target" != "/" && "$install_target" == */ ]]; do
                    install_target="${install_target%/}"
                done
                if [[ "${install_target##*/}" != *.app ]]; then
                    echo "[build-app] ERROR: --install-path must name an .app bundle destination" >&2
                    return 2
                fi
                APP_DIR="$2"
                shift 2
                ;;
            --no-stop)
                STOP_RUNNING=0
                shift
                ;;
            --no-relaunch)
                RELAUNCH_APP=0
                shift
                ;;
            --zip-path)
                if [[ $# -lt 2 ]]; then
                    echo "[build-app] ERROR: --zip-path requires a target path" >&2
                    return 2
                fi
                VOICEBAR_RELEASE_ZIP="$2"
                shift 2
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                echo "[build-app] ERROR: Unknown argument: $1" >&2
                usage >&2
                return 2
                ;;
        esac
    done
}

lexically_normalize_absolute_path() {
    local path="$1"
    local component
    local -a path_components=()
    local -a normalized_components=()
    local component_count
    local IFS=/

    read -r -a path_components <<< "$path"
    for component in "${path_components[@]}"; do
        case "$component" in
            ""|.)
                ;;
            ..)
                component_count="${#normalized_components[@]}"
                if [[ "$component_count" -gt 0 ]]; then
                    unset 'normalized_components[component_count-1]'
                fi
                ;;
            *)
                normalized_components+=("$component")
                ;;
        esac
    done

    printf '/%s\n' "${normalized_components[*]}"
}

canonical_app_dir_path() {
    local path="$1"
    local ancestor
    local base
    local parent
    local physical_path
    local unresolved_suffix=""

    while [ "$path" != "/" ] && [[ "$path" == */ ]]; do
        path="${path%/}"
    done
    if [[ "$path" != /* ]]; then
        path="$PWD/$path"
    fi
    if [ -d "$path" ] && physical_path="$(cd "$path" 2>/dev/null && pwd -P)"; then
        printf '%s\n' "$physical_path"
        return 0
    fi

    ancestor="$path"
    while [[ ! -d "$ancestor" ]]; do
        base="$(basename "$ancestor")"
        unresolved_suffix="/$base$unresolved_suffix"
        parent="$(dirname "$ancestor")"
        if [[ "$parent" == "$ancestor" ]]; then
            break
        fi
        ancestor="$parent"
    done

    if physical_path="$(cd "$ancestor" 2>/dev/null && pwd -P)"; then
        lexically_normalize_absolute_path "$physical_path$unresolved_suffix"
        return 0
    fi
    lexically_normalize_absolute_path "$path"
}

resolve_release_artifact_destination() {
    python3 - "$1" <<'PYDESTINATION'
from pathlib import Path
import sys
path = Path(sys.argv[1])
print(path.parent.resolve() / path.name)
PYDESTINATION
}

normalize_app_dir_path() {
    local resolved_app_dir
    resolved_app_dir="$(canonical_app_dir_path "$APP_DIR")"
    if [[ "${resolved_app_dir##*/}" != *.app ]]; then
        echo "[build-app] ERROR: resolved --install-path must name an .app bundle destination: $resolved_app_dir" >&2
        return 2
    fi
    require_noindex_path "$resolved_app_dir" || return 2
    APP_DIR="$resolved_app_dir"
}

is_resident_app_dir() {
    [[ "${bundle_destination:-$APP_DIR}" = "$(canonical_app_dir_path "/Applications/VoiceBar.app")" ]]
}

# AIDEV-NOTE: Writing straight into /Applications on a brew-managed Mac is the
# ROOT CAUSE of the 2026-08-19 outage: brew's ledger said 2.1.10 while the disk
# held 2.2.5, so `brew upgrade --cask` ran 2.1.10's `sudo rm` uninstall recipe,
# destroyed the LaunchAgents, and never got as far as installing. Refuse instead.
voicebar_brew_cask_registered() {
    case "${VOICEBAR_TEST_BREW_CASK_REGISTERED:-}" in
        1) return 0 ;;
        0) return 1 ;;
    esac

    local sync_lib="$REPO_ROOT/scripts/lib/brew-cask-sync.sh"
    [ -f "$sync_lib" ] || return 1
    # shellcheck source=../scripts/lib/brew-cask-sync.sh
    . "$sync_lib"
    bcs_brew_bin >/dev/null 2>&1 || return 1
    [ -n "$(bcs_cask_registered_version voicebar)" ]
}

# Set when an override install is knowingly desynchronising brew's ledger, so
# the end of the run can say exactly how to put it back.
VOICEBAR_BREW_LEDGER_WILL_DRIFT=0

refuse_brew_managed_install_path() {
    is_resident_app_dir || return 0
    if [ "${VOICEBAR_ALLOW_BREW_MANAGED_INSTALL:-0}" = "1" ]; then
        if voicebar_brew_cask_registered; then
            VOICEBAR_BREW_LEDGER_WILL_DRIFT=1
        fi
        return 0
    fi
    voicebar_brew_cask_registered || return 0

    cat >&2 <<'EOF'
[build-app] ERROR: /Applications/VoiceBar.app is managed by Homebrew (cask "voicebar").
[build-app] Writing a local build there silently desynchronises brew's ledger from the
[build-app] disk, and the next `brew upgrade --cask` then runs the OLD version's
[build-app] uninstall recipe -- which shells out to `sudo rm` and takes the LaunchAgents
[build-app] with it. Nothing has been built or installed.
[build-app]
[build-app] Build somewhere else and test from there:
[build-app]   bash flow-bar/build-app.sh --install-path "$REPO_ROOT/.build.noindex/VoiceBar-dev.app"
[build-app]
[build-app] To bring this Mac back to the canonical release instead:
[build-app]   voicelayer update
[build-app]
[build-app] If you really mean to overwrite the brew-managed bundle, re-run with
[build-app] VOICEBAR_ALLOW_BREW_MANAGED_INSTALL=1 and expect to run `voicelayer update`
[build-app] afterwards to re-register it with brew.
EOF
    exit 1
}

voicebar_ps_pid_ppid() {
    if [[ -n "${VOICEBAR_TEST_PS_PID_PPID:-}" ]]; then
        printf '%s\n' "$VOICEBAR_TEST_PS_PID_PPID"
        return 0
    fi
    ps -axo pid=,ppid=
}

voicebar_process_table() {
    if [[ -n "${VOICEBAR_TEST_PROCESS_TABLE:-}" ]]; then
        printf '%s\n' "$VOICEBAR_TEST_PROCESS_TABLE"
        return 0
    fi
    ps -axo pid=,ppid=,command=
}

voicebar_executable_from_process_command() {
    local command="$1"
    case "$command" in
        */Contents/MacOS/VoiceBar|*/Contents/MacOS/VoiceBar\ *)
            printf '%s/Contents/MacOS/VoiceBar\n' "${command%%/Contents/MacOS/VoiceBar*}"
            ;;
    esac
}

voicebar_bundle_pids() {
    if [[ -n "${VOICEBAR_TEST_BUNDLE_PIDS:-}" ]]; then
        printf '%s\n' "$VOICEBAR_TEST_BUNDLE_PIDS" | awk '/^[0-9]+$/ { print }'
        return 0
    fi

    local line
    local pid
    local _ppid
    local command
    local executable
    local app_dir
    local info_plist
    local bundle_id

    while IFS= read -r line || [[ -n "$line" ]]; do
        read -r pid _ppid command <<< "$line"
        executable="$(voicebar_executable_from_process_command "$command")"

        [[ "$pid" =~ ^[0-9]+$ && -n "$executable" ]] || continue
        case "$executable" in
            */Contents/MacOS/VoiceBar)
                app_dir="${executable%/Contents/MacOS/VoiceBar}"
                info_plist="$app_dir/Contents/Info.plist"
                if [[ -f "$info_plist" ]]; then
                    bundle_id="$("$PLIST_BUDDY" -c "Print :CFBundleIdentifier" "$info_plist" 2>/dev/null || true)"
                    if [[ "$bundle_id" = "$VOICEBAR_BUNDLE_ID" ]]; then
                        printf '%s\n' "$pid"
                    fi
                fi
                ;;
        esac
    done < <(voicebar_process_table)
}

voicebar_descendant_pids() {
    local root_pids="$1"
    [[ -n "$root_pids" ]] || return 0

    voicebar_ps_pid_ppid | awk -v roots="$root_pids" '
        BEGIN {
            n = split(roots, root, /[[:space:]]+/)
            for (i = 1; i <= n; i++) {
                if (root[i] ~ /^[0-9]+$/) {
                    target[root[i]] = 1
                }
            }
        }
        $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ {
            pid = $1
            ppid = $2
            parent[pid] = ppid
            all_pids[pid] = 1
        }
        END {
            changed = 1
            while (changed == 1) {
                changed = 0
                for (pid in all_pids) {
                    if (target[parent[pid]] == 1 && target[pid] != 1) {
                        target[pid] = 1
                        descendant[pid] = 1
                        changed = 1
                    }
                }
            }
            for (pid in descendant) {
                print pid
            }
        }
    '
}

voicebar_target_pids() {
    local roots
    local root_args
    local descendants
    roots="$(voicebar_bundle_pids | sort -n -u)"
    [[ -n "$roots" ]] || return 0
    root_args="$(printf '%s\n' "$roots" | tr '\n' ' ')"
    descendants="$(voicebar_descendant_pids "$root_args" | sort -n -u)"
    printf '%s\n%s\n' "$roots" "$descendants" | awk '/^[0-9]+$/ { print }' | sort -n -u
}

voicebar_running_app_paths() {
    if [[ -n "${VOICEBAR_TEST_RUNNING_APP_PATHS:-}" ]]; then
        printf '%s\n' "$VOICEBAR_TEST_RUNNING_APP_PATHS"
        return 0
    fi

    local bundle_pids
    local line
    local pid
    local _ppid
    local command
    local executable
    local app_dir
    bundle_pids="$(voicebar_bundle_pids | sort -n -u)"
    [[ -n "$bundle_pids" ]] || return 0

    while IFS= read -r line || [[ -n "$line" ]]; do
        read -r pid _ppid command <<< "$line"
        executable="$(voicebar_executable_from_process_command "$command")"

        [[ "$pid" =~ ^[0-9]+$ && -n "$executable" ]] || continue
        printf '%s\n' "$bundle_pids" | grep -qx "$pid" || continue
        case "$executable" in
            */Contents/MacOS/VoiceBar)
                app_dir="${executable%/Contents/MacOS/VoiceBar}"
                canonical_app_dir_path "$app_dir"
                ;;
        esac
    done < <(voicebar_process_table)
}

guard_build_lifecycle_for_running_instances() {
    local running_app_paths
    local running_app_path
    local matching_target=0
    local unrelated_path=0
    LEAVE_RUNNING_INSTANCE_ALONE=0
    if [[ -n "${VOICELAYER_INSTALL_OPERATION:-}" && "${VOICEBAR_PRE_GATE_APP_DIR:-}" == "$APP_DIR" ]]; then
        STOP_RUNNING="${VOICEBAR_PRE_GATE_STOP:-$STOP_RUNNING}"
        RELAUNCH_APP="${VOICEBAR_PRE_GATE_RELAUNCH:-$RELAUNCH_APP}"
        LEAVE_RUNNING_INSTANCE_ALONE="${VOICEBAR_PRE_GATE_LEAVE:-0}"
    fi
    # When callers disable both lifecycle actions, there is no broad stop or
    # second launch for this guard to prevent.
    if [[ "$STOP_RUNNING" -eq 0 && "$RELAUNCH_APP" -eq 0 ]]; then
        return 0
    fi
    running_app_paths="$(voicebar_running_app_paths | sort -u)"
    # Preserve first-install behavior: with no VoiceBar owner, the requested
    # relaunch still starts the newly built target.
    [[ -n "$running_app_paths" ]] || return 0

    while IFS= read -r running_app_path || [[ -n "$running_app_path" ]]; do
        if [[ "$(canonical_app_dir_path "$running_app_path")" = "$APP_DIR" ]]; then
            matching_target=1
        else
            unrelated_path=1
        fi
    done <<< "$running_app_paths"

    if [[ "$matching_target" -eq 1 && "$unrelated_path" -eq 1 ]]; then
        echo "[build-app] ERROR: both the install target and another bundle path are running; refusing before a broad stop can terminate the unrelated VoiceBar instance." >&2
        echo "[build-app] Running VoiceBar bundle paths: $(printf '%s' "$running_app_paths" | paste -sd, -)" >&2
        echo "[build-app] Quit the unrelated VoiceBar instance, then run this build again." >&2
        return 1
    fi
    [[ "$matching_target" -eq 0 ]] || return 0

    STOP_RUNNING=0
    RELAUNCH_APP=0
    LEAVE_RUNNING_INSTANCE_ALONE=1
    echo "[build-app] Leaving the running VoiceBar instance alone because install path $APP_DIR does not match its bundle path: $(printf '%s' "$running_app_paths" | paste -sd, -). The new build will not be launched."
}

canonical_executable_path() {
    local path="$1"
    local dir
    local base
    local physical_dir
    dir="$(dirname "$path")"
    base="$(basename "$path")"
    if physical_dir="$(cd "$dir" 2>/dev/null && pwd -P)"; then
        printf '%s/%s\n' "$physical_dir" "$base"
        return 0
    fi
    printf '%s\n' "$path"
}

voicebar_target_app_pids() {
    if [[ -n "${VOICEBAR_TEST_TARGET_APP_PIDS:-}" ]]; then
        printf '%s\n' "$VOICEBAR_TEST_TARGET_APP_PIDS" | awk '/^[0-9]+$/ { print }'
        return 0
    fi

    local expected_executable="$APP_DIR/Contents/MacOS/VoiceBar"
    local expected_resolved_executable
    expected_resolved_executable="$(canonical_executable_path "$expected_executable")"
    local line
    local pid
    local _ppid
    local command
    local executable

    while IFS= read -r line || [[ -n "$line" ]]; do
        read -r pid _ppid command <<< "$line"
        executable="$(voicebar_executable_from_process_command "$command")"

        [[ "$pid" =~ ^[0-9]+$ && -n "$executable" ]] || continue
        if [[ "$executable" = "$expected_executable" || "$executable" = "$expected_resolved_executable" ]]; then
            printf '%s\n' "$pid"
        fi
    done < <(voicebar_process_table)
}

voicebar_command_socket_ready() {
    if [[ -n "${VOICEBAR_TEST_SOCKET_READY:-}" ]]; then
        [[ "$VOICEBAR_TEST_SOCKET_READY" = "1" ]]
        return
    fi

    [[ -S "$VOICEBAR_SOCKET_PATH" ]]
}

voicebar_relaunch_instance_status() {
    local bundle_pids
    local target_pids
    local bundle_count
    local target_count

    bundle_pids="$(voicebar_bundle_pids | sort -n -u)"
    target_pids="$(voicebar_target_app_pids | sort -n -u)"
    bundle_count="$(printf '%s\n' "$bundle_pids" | count_lines)"
    target_count="$(printf '%s\n' "$target_pids" | count_lines)"

    if [[ "$bundle_count" -eq 1 && "$target_count" -eq 1 && "$bundle_pids" = "$target_pids" ]] && voicebar_command_socket_ready; then
        printf '%s\n' "$target_pids"
        return 0
    fi

    echo "[build-app] bundle-id PIDs: ${bundle_pids:-<none>}" >&2
    echo "[build-app] target app PIDs for $APP_DIR: ${target_pids:-<none>}" >&2
    if ! voicebar_command_socket_ready; then
        echo "[build-app] VoiceBar command socket is not ready: $VOICEBAR_SOCKET_PATH" >&2
    fi
    return 1
}

count_lines() {
    awk 'NF { count++ } END { print count + 0 }'
}

wait_for_exactly_one_voicebar_instance() {
    local attempts="${VOICEBAR_LAUNCH_WAIT_ATTEMPTS:-50}"
    local pids
    local _

    for _ in $(seq 1 "$attempts"); do
        if pids="$(voicebar_relaunch_instance_status 2>/dev/null)"; then
            echo "[build-app] Running VoiceBar instance: PID $pids"
            return 0
        fi
        sleep 0.2
    done

    echo "[build-app] ERROR: expected exactly one $VOICEBAR_BUNDLE_ID instance from $APP_DIR after relaunch." >&2
    voicebar_relaunch_instance_status >/dev/null || true
    return 1
}

relaunch_voicebar_app() {
    echo "[build-app] Relaunching $APP_DIR..."
    if is_resident_app_dir; then
        source "$REPO_ROOT/scripts/lib/voicebar-launchagent.sh"
        voicebar_start_launchd "$APP_DIR" || return 1
    else
        open "$APP_DIR" # Isolated QA bundles have their own identity and paths.
    fi
    wait_for_exactly_one_voicebar_instance
}

git_commit() {
    git -C "$REPO_ROOT" rev-parse HEAD
}

git_describe() {
    git -C "$REPO_ROOT" describe --tags --dirty --always 2>/dev/null || git -C "$REPO_ROOT" rev-parse --short HEAD
}

build_time_utc() {
    TZ=UTC date '+%Y-%m-%dT%H:%M:%SZ'
}

package_version() {
    (cd "$REPO_ROOT" && bun -e 'console.log(JSON.parse(await Bun.file("package.json").text()).version)')
}

plist_set_string() {
    local plist_path="$1"
    local key="$2"
    local value="$3"

    if "$PLIST_BUDDY" -c "Print :$key" "$plist_path" >/dev/null 2>&1; then
        "$PLIST_BUDDY" -c "Set :$key $value" "$plist_path"
    else
        "$PLIST_BUDDY" -c "Add :$key string $value" "$plist_path"
    fi
}

stamp_info_plist() {
    local plist_path="$1"
    local release_version="$2"
    local commit_sha="$3"
    local describe_ref="$4"
    local build_utc="$5"
    local changes

    plist_set_string "$plist_path" "CFBundleShortVersionString" "$release_version"
    plist_set_string "$plist_path" "CFBundleVersion" "$release_version"
    plist_set_string "$plist_path" "ReleaseVersion" "$release_version"
    plist_set_string "$plist_path" "GitCommit" "$commit_sha"
    plist_set_string "$plist_path" "GitDescribe" "$describe_ref"
    plist_set_string "$plist_path" "BuildTimeUTC" "$build_utc"

    # The release wrapper opts in before the candidate's tag exists.
    if [[ -n "${VOICEBAR_RELEASE_VERSION:-}" && "$VOICEBAR_RELEASE_VERSION" == "$release_version" \
          && "$VOICEBAR_REQUIRE_NOTARIZATION" == 1 && -n "$VOICEBAR_RELEASE_ZIP" \
          && "${VOICEBAR_QA_BUILD:-0}" == 0 && "$describe_ref" != *-dirty ]] \
        && changes="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" && [[ -z "$changes" ]]; then
        plist_set_string "$plist_path" "VoiceBarReleaseVersion" "$release_version"
    elif "$PLIST_BUDDY" -c 'Print :VoiceBarReleaseVersion' "$plist_path" >/dev/null 2>&1; then
        "$PLIST_BUDDY" -c 'Delete :VoiceBarReleaseVersion' "$plist_path"
    fi
}

notary_credentials_available() {
    if [ -n "$VOICEBAR_NOTARY_APPLE_ID" ] && [ -n "$VOICEBAR_NOTARY_PASSWORD" ] && [ -n "$VOICEBAR_NOTARY_TEAM_ID" ]; then
        return 0
    fi
    if [ -n "$VOICEBAR_NOTARY_KEY" ] && [ -n "$VOICEBAR_NOTARY_KEY_ID" ] && [ -n "$VOICEBAR_NOTARY_ISSUER" ]; then
        return 0
    fi
    if [ -n "$VOICEBAR_NOTARY_PROFILE" ]; then
        notary_profile_credentials_available
        return
    fi
    return 1
}

notary_profile_credentials_available() {
    if [ "${VOICEBAR_NOTARY_SKIP_PREFLIGHT:-0}" = "1" ]; then
        return 0
    fi
    if [ -n "$VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK" ]; then
        [ "$VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK" = "1" ]
        return
    fi
    if ! command -v xcrun >/dev/null 2>&1; then
        VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK=0
        return 1
    fi
    if xcrun notarytool history --keychain-profile "$VOICEBAR_NOTARY_PROFILE" >/dev/null 2>&1; then
        VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK=1
    else
        VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK=0
    fi
    [ "$VOICEBAR_NOTARY_PROFILE_PREFLIGHT_OK" = "1" ]
}

notarytool_auth_args() {
    if [ -n "$VOICEBAR_NOTARY_APPLE_ID" ] && [ -n "$VOICEBAR_NOTARY_PASSWORD" ] && [ -n "$VOICEBAR_NOTARY_TEAM_ID" ]; then
        printf '%s\0%s\0%s\0%s\0%s\0%s\0' \
            "--apple-id" "$VOICEBAR_NOTARY_APPLE_ID" \
            "--password" "$VOICEBAR_NOTARY_PASSWORD" \
            "--team-id" "$VOICEBAR_NOTARY_TEAM_ID"
        return 0
    fi
    if [ -n "$VOICEBAR_NOTARY_KEY" ] && [ -n "$VOICEBAR_NOTARY_KEY_ID" ] && [ -n "$VOICEBAR_NOTARY_ISSUER" ]; then
        printf '%s\0%s\0%s\0%s\0%s\0%s\0' \
            "--key" "$VOICEBAR_NOTARY_KEY" \
            "--key-id" "$VOICEBAR_NOTARY_KEY_ID" \
            "--issuer" "$VOICEBAR_NOTARY_ISSUER"
        return 0
    fi
    if [ -n "$VOICEBAR_NOTARY_PROFILE" ]; then
        printf '%s\0%s\0' "--keychain-profile" "$VOICEBAR_NOTARY_PROFILE"
        return 0
    fi
    return 1
}

# Explicit UI-test-only escape hatch for Macs without the release certificate.
# Never applicable to a resident/release build or a bundle with lifecycle actions.
allows_uie2e_adhoc_signing() {
    local APP_DIR="${bundle_destination:-$APP_DIR}"
    local parent
    parent="$(dirname "$APP_DIR")"
    [[ "${VOICEBAR_UIE2E_ADHOC:-0}" == 1 && "${VOICEBAR_QA_BUILD:-0}" == 1 \
       && "$SIGN_IDENTITY" == - && "$STOP_RUNNING" == 0 && "$RELAUNCH_APP" == 0 \
       && "$VOICEBAR_REQUIRE_NOTARIZATION" == 0 && -z "$VOICEBAR_RELEASE_ZIP" \
       && "${APP_DIR##*/}" == VoiceBarQA.app && "${parent##*/}" == vl-ui-* \
       && ! -L "$APP_DIR" && -f "$parent/.uie2e-sandbox" \
       && "$(cat "$parent/.uie2e-sandbox")" == voicebar-ui-e2e-v1 ]]
}

allows_qa23_adhoc_signing() {
    local APP_DIR="${bundle_destination:-$APP_DIR}"
    [[ "${VOICEBAR_QA23_BUILD:-0}" == 1 && "$SIGN_IDENTITY" == - \
       && "$APP_DIR" == "$REPO_ROOT/.build.noindex/qa-2.3/VoiceBar-2.3-QA.app" \
       && "$STOP_RUNNING" == 0 && "$RELAUNCH_APP" == 0 && "${VOICEBAR_QA_BUILD:-0}" == 1 \
       && "$VOICEBAR_REQUIRE_NOTARIZATION" == 0 && -z "$VOICEBAR_RELEASE_ZIP" && ! -L "$APP_DIR" ]]
}

validate_signing_identity() {
    if allows_uie2e_adhoc_signing || allows_qa23_adhoc_signing; then return 0; fi
    if is_resident_app_dir && [[ "$SIGN_IDENTITY" == Apple\ Development:* ]] && [ "${VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL:-0}" != "1" ]; then
        echo "[build-app] ERROR: Refusing Apple Development signing for resident /Applications/VoiceBar.app." >&2
        echo "[build-app] This would change the app identity and can invalidate TCC grants." >&2
        echo "[build-app] Set VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL=1 only for an intentional local dev-signed resident install." >&2
        return 1
    fi

    case "$SIGN_IDENTITY" in
        "$VOICEBAR_REQUIRED_SIGNING_PREFIX:"*"($VOICEBAR_REQUIRED_TEAM_ID)") ;;
        Apple\ Development:*)
            if [ "${VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL:-0}" != "1" ]; then
                echo "[build-app] ERROR: Refusing to sign VoiceBar with non-Developer-ID identity: $SIGN_IDENTITY" >&2
                echo "[build-app] Required: $VOICEBAR_REQUIRED_SIGNING_PREFIX certificate for team $VOICEBAR_REQUIRED_TEAM_ID." >&2
                return 1
            fi
            ;;
        *)
            echo "[build-app] ERROR: Refusing to sign VoiceBar with non-Developer-ID identity: $SIGN_IDENTITY" >&2
            echo "[build-app] Required: $VOICEBAR_REQUIRED_SIGNING_PREFIX certificate for team $VOICEBAR_REQUIRED_TEAM_ID." >&2
            return 1
            ;;
    esac

    if ! command -v security >/dev/null 2>&1; then
        echo "[build-app] ERROR: security(1) is required to verify the Developer ID signing identity." >&2
        return 1
    fi

    if ! security find-identity -v -p codesigning 2>/dev/null | grep -F "$SIGN_IDENTITY" >/dev/null; then
        echo "[build-app] ERROR: Developer ID signing identity is not available in the keychain: $SIGN_IDENTITY" >&2
        security find-identity -v -p codesigning 2>/dev/null || true
        return 1
    fi
}

sign_nested_native_dependencies() {
    local native_root="$APP_DIR/Contents/Resources/node_modules"
    local native_binary
    local signed_count=0

    if [ ! -d "$native_root" ]; then
        echo "[build-app] ERROR: bundled daemon dependencies are missing before native signing: $native_root" >&2
        return 1
    fi

    while IFS= read -r -d '' native_binary; do
        if ! file "$native_binary" | grep -F "Mach-O" >/dev/null; then
            continue
        fi
        codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$native_binary"
        signed_count=$((signed_count + 1))
    done < <(find "$native_root" -type f \( -name '*.node' -o -name '*.dylib' \) -print0)

    if [ "$signed_count" -eq 0 ]; then
        echo "[build-app] ERROR: no bundled Mach-O daemon dependencies were found to sign." >&2
        return 1
    fi
    echo "[build-app] Signed $signed_count nested native daemon dependencies."
}

verify_developer_id_signature() {
    if allows_uie2e_adhoc_signing || allows_qa23_adhoc_signing; then
        codesign --verify --deep --strict --verbose=2 "$APP_DIR"
        return $?
    fi
    local requirements
    local details

    if ! codesign --verify --deep --strict --verbose=2 "$APP_DIR"; then
        echo "[build-app] ERROR: VoiceBar or a nested executable has an invalid signature." >&2
        return 1
    fi

    if ! requirements="$(codesign -d -r- "$APP_DIR" 2>&1)"; then
        echo "[build-app] ERROR: Could not read VoiceBar designated requirement." >&2
        printf '%s\n' "$requirements" >&2
        return 1
    fi

    if ! details="$(codesign -dvvv "$APP_DIR" 2>&1)"; then
        echo "[build-app] ERROR: Could not read VoiceBar code signature details." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if printf '%s\n' "$details" | grep -F "Authority=Apple Development:" >/dev/null && [ "${VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL:-0}" = "1" ]; then
        echo "[build-app] WARNING: Allowing Apple Development-signed VoiceBar because VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL=1." >&2
        return 0
    fi

    if ! printf '%s\n' "$requirements" | grep -F "$VOICEBAR_REQUIRED_TEAM_ID" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar designated requirement is not pinned to team $VOICEBAR_REQUIRED_TEAM_ID." >&2
        printf '%s\n' "$requirements" >&2
        return 1
    fi

    if ! printf '%s\n' "$details" | grep -F "Authority=$VOICEBAR_REQUIRED_SIGNING_PREFIX:" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar signature is missing a Developer ID Application authority." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if ! printf '%s\n' "$details" | grep -F "Authority=$SIGN_IDENTITY" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar signature leaf authority is not the required Developer ID identity." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if ! printf '%s\n' "$details" | grep -F "Authority=Developer ID Certification Authority" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar signature is missing the Developer ID Certification Authority chain entry." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if ! printf '%s\n' "$details" | grep -F "Authority=Apple Root CA" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar signature is missing the Apple Root CA chain entry." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if printf '%s\n' "$details" | grep -F "Authority=Apple Development:" >/dev/null && [ "${VOICEBAR_ALLOW_DANGEROUS_DEV_RESIDENT_INSTALL:-0}" != "1" ]; then
        echo "[build-app] ERROR: VoiceBar was signed with Apple Development, which invalidates TCC grants on rebuild." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi

    if ! printf '%s\n' "$details" | grep -F "TeamIdentifier=$VOICEBAR_REQUIRED_TEAM_ID" >/dev/null; then
        echo "[build-app] ERROR: VoiceBar signature TeamIdentifier is not $VOICEBAR_REQUIRED_TEAM_ID." >&2
        printf '%s\n' "$details" >&2
        return 1
    fi
}

verify_spctl_assessment() {
    local phase="$1"
    local required="${2:-0}"
    if spctl -a -vvv -t install "$APP_DIR"; then
        return 0
    fi
    if [ "$required" -eq 1 ]; then
        echo "[build-app] ERROR: spctl assessment failed after $phase" >&2
        return 1
    fi
    echo "[build-app] WARNING: spctl assessment failed after $phase; continuing because notarization is not required for this build." >&2
    return 0
}

strip_voicebar_security_xattrs() {
    if ! command -v xattr >/dev/null 2>&1; then
        echo "[build-app] WARNING: xattr not found; cannot strip quarantine/macl metadata from $APP_DIR." >&2
        return 0
    fi

    local attr
    for attr in com.apple.quarantine com.apple.macl; do
        if ! xattr -dr "$attr" "$APP_DIR" 2>/dev/null; then
            echo "[build-app] WARNING: Could not strip $attr from $APP_DIR." >&2
        fi
    done
}

lsregister_path() {
    local path="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
    if [ -x "$path" ]; then
        printf '%s\n' "$path"
        return 0
    fi
    command -v lsregister 2>/dev/null || true
}

unregister_throwaway_bundle() {
    if is_resident_app_dir; then
        echo "[build-app] Skipping LaunchServices unregister for resident app."
        return 0
    fi

    local registrar
    registrar="$(lsregister_path)"
    if [ -z "$registrar" ]; then
        echo "[build-app] WARNING: lsregister not found; cannot unregister throwaway VoiceBar bundle." >&2
        return 0
    fi

    echo "[build-app] Unregistering throwaway VoiceBar bundle from LaunchServices: $APP_DIR"
    if ! "$registrar" -u "$APP_DIR" >/dev/null 2>&1; then
        echo "[build-app] WARNING: LaunchServices unregister failed for throwaway VoiceBar bundle: $APP_DIR" >&2
    fi
}

notarize_and_staple() {
    if allows_uie2e_adhoc_signing || allows_qa23_adhoc_signing; then
        echo "[build-app] Isolated throwaway QA bundle: ad-hoc signing, no notarization."
        return 0
    fi
    if ! notary_credentials_available; then
        if [ "$VOICEBAR_REQUIRE_NOTARIZATION" = "1" ] || [ -n "$VOICEBAR_RELEASE_ZIP" ]; then
            echo "[build-app] ERROR: Homebrew release zip requires notarization, but notary credentials are not configured." >&2
            echo "[build-app] Set one of:" >&2
            echo "  VOICEBAR_NOTARY_PROFILE=<keychain-profile>" >&2
            echo "  VOICEBAR_NOTARY_APPLE_ID=<apple-id> VOICEBAR_NOTARY_PASSWORD=<app-specific-password> VOICEBAR_NOTARY_TEAM_ID=<team-id>" >&2
            echo "  VOICEBAR_NOTARY_KEY=<api-key.p8> VOICEBAR_NOTARY_KEY_ID=<key-id> VOICEBAR_NOTARY_ISSUER=<issuer-id>" >&2
            return 1
        fi
        echo "[build-app] WARNING: Notary credentials not configured; this build will not be notarized or stapled." >&2
        echo "[build-app] WARNING: Ready to submit with VOICEBAR_NOTARY_PROFILE=<keychain-profile> or Apple ID/API key env vars." >&2
        return 0
    fi

    local auth_args=()
    while IFS= read -r -d '' arg; do
        auth_args+=("$arg")
    done < <(notarytool_auth_args)

    local notary_zip_base
    local notary_zip
    local tmp_parent
    tmp_parent="$REPO_ROOT/.build.noindex/notary"
    mkdir -p "$tmp_parent"
    notary_zip_base="$(mktemp "${tmp_parent%/}/voicebar-notary.XXXXXX")"
    notary_zip="$notary_zip_base.zip"
    require_noindex_path "$notary_zip"
    rm -f "$notary_zip_base"
    ditto -c -k --keepParent "$APP_DIR" "$notary_zip"

    echo "[build-app] Submitting for notarization..."
    if xcrun notarytool submit "$notary_zip" "${auth_args[@]}" --wait; then
        rm -f "$notary_zip"
    else
        local submit_status=$?
        rm -f "$notary_zip"
        return "$submit_status"
    fi

    echo "[build-app] Stapling notarization ticket..."
    xcrun stapler staple "$APP_DIR"
    xcrun stapler validate "$APP_DIR"
    verify_spctl_assessment "notarization" 1
    VOICEBAR_NOTARIZED=1
}

protect_notarized_resident_before_rebuild() {
    if ! is_resident_app_dir || [ ! -d "$APP_DIR" ]; then
        return 0
    fi

    if ! xcrun stapler validate "$APP_DIR" >/dev/null 2>&1; then
        if ! notary_credentials_available; then
            echo "[build-app] WARNING: Notary credentials not configured; resident rebuild will install an unnotarized app." >&2
        fi
        return 0
    fi

    if notary_credentials_available; then
        return 0
    fi

    echo "[build-app] ERROR: Refusing to replace notarized /Applications/VoiceBar.app with an unnotarized local rebuild." >&2
    echo "[build-app] Configure VOICEBAR_NOTARY_PROFILE=notary-layers or use Homebrew: brew reinstall --cask etanhey/layers/voicebar" >&2
    return 1
}

create_release_zip() {
    if [ -z "$VOICEBAR_RELEASE_ZIP" ]; then
        return 0
    fi
    if [ "$VOICEBAR_NOTARIZED" != "1" ]; then
        echo "[build-app] ERROR: Homebrew release zip requires notarization before packaging." >&2
        return 1
    fi

    mkdir -p "$(dirname "$VOICEBAR_RELEASE_ZIP")"
    rm -f "$VOICEBAR_RELEASE_ZIP"
    ditto -c -k --keepParent "$APP_DIR" "$VOICEBAR_RELEASE_ZIP"
    echo "[build-app] Wrote notarized VoiceBar release zip: $VOICEBAR_RELEASE_ZIP"
    if command -v shasum >/dev/null 2>&1; then
        echo "[build-app] sha256: $(shasum -a 256 "$VOICEBAR_RELEASE_ZIP" | awk '{print $1}')"
    fi
}

publish_verified_bundle() {
    local source="$APP_DIR" target="$bundle_destination"
    require_noindex_path "$target"
    if is_resident_app_dir && [[ -d "$target" ]]; then
        # Keep the resident root's directory identity. All signed files live in Contents.
        source="$source/Contents"
        target="$target/Contents"
    fi
    python3 - "$source" "$target" <<'PUBLISH'
import ctypes, os, sys

source, target = sys.argv[1:]
if os.path.islink(target) or (os.path.exists(target) and not os.path.isdir(target)):
    sys.exit("Refusing to replace a non-directory bundle destination: " + target)
if not os.path.exists(target):
    os.rename(source, target)
else:
    # One filesystem operation: on failure the old bundle stays in place.
    # On success it is in our private staging directory for cleanup.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        result = libc.renamex_np(os.fsencode(source), os.fsencode(target), 2)  # RENAME_SWAP
    else:
        result = libc.renameat2(-100, os.fsencode(source), -100, os.fsencode(target), 2)
    if result:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), target)
PUBLISH
}

bundle_runtime_source() {
    mkdir -p "$APP_DIR/Contents/Resources/src"
    # Test fixtures can contain private incident data. Never ship test sources.
    rsync -a --exclude='__tests__' --exclude='*.test.ts' --exclude='__pycache__' --exclude='*.pyc' \
        "$REPO_ROOT/src/" "$APP_DIR/Contents/Resources/src/"
}

configure_qa_swift_flags() {
    QA_SWIFT_FLAGS=()
    case "${VOICEBAR_UIE2E_GATE2245:-0}" in
        0) ;;
        1) [[ "${VOICEBAR_QA_BUILD:-0}" == 1 ]] || { echo 'GATE2245 requires QA build' >&2; return 1; } ;;
        *) echo 'Invalid VOICEBAR_UIE2E_GATE2245' >&2; return 1 ;;
    esac
    # gate2246's capture-failure cases use #410's APIs; hide1 builds without them (#416 C1).
    case "${VOICEBAR_UIE2E_GATE2246_CAPTURE:-0}" in
        0) ;;
        1) [[ "${VOICEBAR_UIE2E_GATE2245:-0}" == 1 ]] || { echo 'GATE2246_CAPTURE requires GATE2245' >&2; return 1; } ;;
        *) echo 'Invalid VOICEBAR_UIE2E_GATE2246_CAPTURE' >&2; return 1 ;;
    esac
    case "${VOICEBAR_UIE2E_FOCUSED_338:-0}" in
        0|1) ;;
        *) echo '[build-app] ERROR: VOICEBAR_UIE2E_FOCUSED_338 must be 0 or 1.' >&2; return 1 ;;
    esac
    if [[ "${VOICEBAR_UIE2E_FOCUSED_338:-0}" == 1 && "${VOICEBAR_QA_BUILD:-0}" != 1 ]]; then
        echo '[build-app] ERROR: focused-338 requires VOICEBAR_QA_BUILD=1.' >&2
        return 1
    fi
    if ! [[ "${VOICEBAR_QA_BUILD:-0}" == "1" ]]; then return 0; fi
    if [[ "$VOICEBAR_REQUIRE_NOTARIZATION" == 1 || -n "$VOICEBAR_RELEASE_ZIP" ]]; then
        echo '[build-app] ERROR: refusing a QA build for a notarized release (unset VOICEBAR_QA_BUILD).' >&2
        return 1
    fi
    QA_SWIFT_FLAGS=(-Xswiftc -DVOICEBAR_QA)
    if [[ "${VOICEBAR_UIE2E_GATE2245:-0}" == 1 ]]; then
        QA_SWIFT_FLAGS+=(-Xswiftc -DVOICEBAR_UIE2E_GATE2245)
    fi
    if [[ "${VOICEBAR_UIE2E_GATE2246_CAPTURE:-0}" == 1 ]]; then
        QA_SWIFT_FLAGS+=(-Xswiftc -DVOICEBAR_UIE2E_GATE2246_CAPTURE)
    fi
    if [[ "${VOICEBAR_UIE2E_FOCUSED_338:-0}" == 1 ]]; then
        # Check product declarations, never QA fixture references or comments. Main may lack #338.
        python3 - "$PACKAGE_DIR" <<'PYFOCUSED' || return 1
import pathlib, re, sys
root = pathlib.Path(sys.argv[1]) / 'Sources/VoiceBarUI'
required = [('VoiceState.swift', 'showsSelectionBusyNote', r'\bvar\s+showsSelectionBusyNote\b'),
            ('VoiceBarPresentation.swift', 'SelectionBusyReason', r'\benum\s+SelectionBusyReason\b'),
            ('VoiceState.swift', 'copyTimedOut', r'\bcase\s+copyTimedOut\b')]
for filename, symbol, pattern in required:
    path = root / filename
    source = path.read_text() if path.is_file() else ''
    source = re.sub(r'//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\])*"', ' ', source, flags=re.S)
    if not re.search(pattern, source):
        sys.exit('[build-app] ERROR: focused-338 requires #338 product API ' + symbol +
                 ' in ' + str(path) + '; integrate #338/P1e source before building this scenario.')
PYFOCUSED
        QA_SWIFT_FLAGS+=(-Xswiftc -DVOICEBAR_UIE2E_FOCUSED_338)
    fi
    echo '[build-app] VOICEBAR_QA_BUILD=1: compiling the dev/CI-only QA probes into this bundle.'
}

if [[ "${VOICEBAR_BUILD_APP_SOURCE_ONLY:-0}" = "1" ]]; then
    # shellcheck disable=SC2317 # The exit path is used only when executed, not sourced.
    return 0 2>/dev/null || exit 0
fi

parse_build_app_args "$@"
if [[ "${VOICEBAR_QA23_BUILD:-0}" == 1 ]]; then
    allows_qa23_adhoc_signing || { echo '[build-app] REFUSED: unsafe QA23 lifecycle' >&2; exit 1; }
fi
# Validate before process inspection, stop, install-path mutation or any compiler invocation.
configure_qa_swift_flags
source "$REPO_ROOT/scripts/lib/noindex-path.sh"
if [[ "${VOICEBAR_RELEASE_STAGED:-0}" == 1 ]]; then
    # Supervisor owns this private working directory; preserve relative writes.
    APP_DIR="./VoiceBar.app"
    require_noindex_path "$APP_DIR"
    if [[ -n "$VOICEBAR_RELEASE_ZIP" ]]; then VOICEBAR_RELEASE_ZIP="./VoiceBar.zip"; fi
    STOP_RUNNING=0
    RELAUNCH_APP=0
elif [[ "$VOICEBAR_REQUIRE_NOTARIZATION" == 1 || -n "$VOICEBAR_RELEASE_ZIP" ]]; then
    require_release_artifact_path "$APP_DIR"
    if [[ -n "$VOICEBAR_RELEASE_ZIP" ]]; then require_release_artifact_path "$VOICEBAR_RELEASE_ZIP"; fi
    APP_DIR="$(resolve_release_artifact_destination "$APP_DIR")"
    if [[ -n "$VOICEBAR_RELEASE_ZIP" ]]; then
        VOICEBAR_RELEASE_ZIP="$(resolve_release_artifact_destination "$VOICEBAR_RELEASE_ZIP")"
    fi
    exec "$(release_artifact_python)" "$REPO_ROOT/scripts/lib/build-release-artifacts.py" \
        "$APP_DIR" "$VOICEBAR_RELEASE_ZIP" "$SCRIPT_DIR/build-app.sh"
else
    normalize_app_dir_path
fi
if [[ "${VOICEBAR_QA23_BUILD:-0}" == 1 ]]; then
    allows_qa23_adhoc_signing || { echo '[build-app] REFUSED: resolved QA23 destination changed' >&2; exit 1; }
fi
require_non_docslocal_path "$VOICEBAR_BACKUP_DIR"
if [[ -n "$VOICEBAR_RELEASE_ZIP" ]]; then require_noindex_path "$VOICEBAR_RELEASE_ZIP"; fi
if [[ "${VOICEBAR_UIE2E_ADHOC:-0}" == 1 ]] && ! allows_uie2e_adhoc_signing; then
    echo "[build-app] ERROR: UIE2E ad-hoc signing requires a marked scratch QA bundle and --no-stop --no-relaunch." >&2
    exit 1
fi
refuse_brew_managed_install_path
guard_build_lifecycle_for_running_instances
# Keep the compiled catalog in a unique scratch directory owned by this invocation.
# The wrapper keeps it alive across the update gate's exec and cleans up after the build exits.
if [[ -z "${VOICEBAR_BUILD_SYMBOL_STAGE:-}" ]]; then
    (
        mkdir -p "$REPO_ROOT/.build.noindex"
        symbol_stage="$(mktemp -d "$REPO_ROOT/.build.noindex/voicebar-symbols.XXXXXX")"
        cleanup_symbol_stage() {
            rm -f -- "$symbol_stage/Assets.car" "$symbol_stage/partial.plist"
            rmdir -- "$symbol_stage"
        }
        trap cleanup_symbol_stage EXIT
        SYMBOL_CATALOG="$SCRIPT_DIR/Symbols/VoiceBarSymbols.xcassets"
        if ! xcrun actool "$SYMBOL_CATALOG" --compile "$symbol_stage" --platform macosx \
            --minimum-deployment-target 14.0 --output-partial-info-plist "$symbol_stage/partial.plist" \
            --errors --warnings --output-format human-readable-text >/dev/null \
            || [ ! -s "$symbol_stage/Assets.car" ]; then
            echo "[build-app] ERROR: compiling $SYMBOL_CATALOG with xcrun actool failed (needs Xcode)" >&2
            exit 1
        fi
        VOICEBAR_BUILD_SYMBOL_STAGE="$symbol_stage" bash "$SCRIPT_DIR/build-app.sh" "$@"
    )
    exit $?
fi
symbol_stage="$VOICEBAR_BUILD_SYMBOL_STAGE"
if [ ! -s "$symbol_stage/Assets.car" ]; then
    echo "[build-app] ERROR: missing staged VoiceBar symbol catalog" >&2
    exit 1
fi
# Carry the guard's restrictive lifecycle decision through controlled quit/re-exec.
export VOICEBAR_PRE_GATE_APP_DIR="$APP_DIR" VOICEBAR_PRE_GATE_STOP="$STOP_RUNNING"
export VOICEBAR_PRE_GATE_RELAUNCH="$RELAUNCH_APP" VOICEBAR_PRE_GATE_LEAVE="$LEAVE_RUNNING_INSTANCE_ALONE"
# Artifact/staged and nonresident no-stop/no-relaunch QA builds do not mutate the resident owner.
if [[ "$STOP_RUNNING" -eq 1 || "$RELAUNCH_APP" -eq 1 || "$APP_DIR" == /Applications/* ]] ||
   { is_resident_app_dir && [[ "${VOICEBAR_SKIP_LAUNCHD_INSTALL:-0}" != 1 ]]; }; then
    vl_update_gate "$REPO_ROOT" bash "$SCRIPT_DIR/build-app.sh" "$@"
fi

unset VOICEBAR_BUILD_SYMBOL_STAGE
protect_notarized_resident_before_rebuild

if [[ "$LEAVE_RUNNING_INSTANCE_ALONE" -eq 1 ]]; then
    : # The path-aware guard already explained why lifecycle actions are disabled.
elif [[ "$STOP_RUNNING" -eq 1 ]]; then
    # The gate already verified controlled exit. A newly appeared process has no
    # quit authorization; refuse rather than using the legacy force-stop path.
    if [[ -n "$(voicebar_target_pids)" ]]; then
        echo "[build-app] ERROR: VoiceBar appeared after controlled quit; refusing rebuild." >&2
        exit 1
    fi
else
    echo "[build-app] Skipping VoiceBar stop because --no-stop was provided."
fi

# AIDEV-NOTE: the QA probes (qa_* socket messages, isolated-capture probes) are dev/CI-only
# (Etan ruling 2, 2026-09-24). Debug builds define VOICEBAR_QA in Package.swift; a release
# bundle gets it only by an explicit VOICEBAR_QA_BUILD=1, which a notarized release refuses.
echo "[build-app] Building VoiceBar (release)..."
swift build -c release --scratch-path "$REPO_ROOT/.build.noindex/swift" --package-path "$PACKAGE_DIR" ${QA_SWIFT_FLAGS[@]+"${QA_SWIFT_FLAGS[@]}"}

# Find the built binary (reuses cached build, no rebuild)
BIN_DIR="$(swift build -c release --scratch-path "$REPO_ROOT/.build.noindex/swift" --package-path "$PACKAGE_DIR" --show-bin-path)"
BINARY="$BIN_DIR/VoiceBar"
READ_PLAYER_BINARY="$BIN_DIR/VoiceLayerReadPlayer"
if [ ! -f "$BINARY" ]; then
    echo "[build-app] ERROR: Binary not found at $BINARY"
    exit 1
fi
if [ ! -x "$READ_PLAYER_BINARY" ]; then
    echo "[build-app] ERROR: Read player binary not executable at $READ_PLAYER_BINARY"
    exit 1
fi
if [[ "${VOICEBAR_QA_BUILD:-0}" != "1" ]]; then
    bash "$REPO_ROOT/scripts/check-voicebar-qa-free.sh" "$BINARY"
fi

# Keep the update gate's EXIT trap in the parent. Stage on the destination volume.
(
bundle_destination="$APP_DIR"
require_noindex_path "$bundle_destination"
if [[ -d "$APP_DIR" ]] && is_resident_app_dir; then
    mkdir -p "$VOICEBAR_BACKUP_DIR"
    backup_path="$VOICEBAR_BACKUP_DIR/VoiceBar.backup-$(date +%Y%m%d-%H%M%S).app.zip"
    echo "[build-app] Archiving old bundle to $backup_path..."
    ditto -c -k --keepParent "$APP_DIR" "$backup_path"
    find "$VOICEBAR_BACKUP_DIR" -maxdepth 1 -name 'VoiceBar.backup-*.app.zip' -type f \
        | sort -r | sed -n '2,$p' | while IFS= read -r old_backup; do
            rm -f "$old_backup"
        done
fi
bundle_parent="$(dirname "$bundle_destination")"
mkdir -p "$bundle_parent"
bundle_stage="$(mktemp -d "$bundle_parent/.voicebar-build.XXXXXX")"
trap 'rm -rf -- "$bundle_stage"' EXIT
APP_DIR="$bundle_stage/${bundle_destination##*/}"
require_noindex_path "$APP_DIR"

echo "[build-app] Creating .app bundle at $APP_DIR..."
mkdir -p "$APP_DIR/Contents/MacOS"
mkdir -p "$APP_DIR/Contents/Resources"

require_bundle_file() {
    local rel_path="$1"
    if [ ! -f "$REPO_ROOT/$rel_path" ]; then
        echo "[build-app] ERROR: required bundle file missing: $rel_path" >&2
        exit 1
    fi
}

cp "$BUNDLE_DIR/Info.plist" "$APP_DIR/Contents/"
cp "$BINARY" "$APP_DIR/Contents/MacOS/VoiceBar"
cp "$READ_PLAYER_BINARY" "$APP_DIR/Contents/MacOS/VoiceLayerReadPlayer"
cp "$symbol_stage/Assets.car" "$APP_DIR/Contents/Resources/Assets.car"
bundle_runtime_source
require_bundle_file "package.json"
require_bundle_file "bun.lock"
cp "$REPO_ROOT/package.json" "$APP_DIR/Contents/Resources/package.json"
cp "$REPO_ROOT/bun.lock" "$APP_DIR/Contents/Resources/bun.lock"

if ! command -v bun >/dev/null 2>&1; then
    echo "[build-app] ERROR: bun is required to bundle VoiceBar daemon dependencies." >&2
    exit 1
fi
echo "[build-app] Bundling daemon production dependencies..."
bun install --production --frozen-lockfile --cwd "$APP_DIR/Contents/Resources"
if [ ! -d "$APP_DIR/Contents/Resources/node_modules/zod" ] \
    || [ ! -d "$APP_DIR/Contents/Resources/node_modules/@modelcontextprotocol/sdk" ]; then
    echo "[build-app] ERROR: bundled daemon dependencies are incomplete; expected node_modules/zod and node_modules/@modelcontextprotocol/sdk." >&2
    exit 1
fi
echo "[build-app] Daemon dependencies bundled."

# Bundle the Silero VAD model — recording fails at the first chunk without it
# (vad.ts findModelPath resolves models/ relative to the bundled src). Omitting
# this silently breaks recording on every rebuild.
if [ -f "$REPO_ROOT/models/silero_vad.onnx" ]; then
    mkdir -p "$APP_DIR/Contents/Resources/models"
    rsync -a --exclude='__pycache__' --exclude='*.pyc' "$REPO_ROOT/models/" "$APP_DIR/Contents/Resources/models/"
    echo "[build-app] VAD model bundled."
else
    echo "[build-app] WARNING: models/silero_vad.onnx not found — recording will fail until it is present." >&2
fi

# Bundle the edge-tts synth script — ALL daemon TTS fails (edge-tts exit code 2)
# without it (tts.ts resolves ../scripts/edge-tts-words.py relative to the
# bundled src). Same silent-loss bug class as the VAD model above (#241).
if [ -f "$REPO_ROOT/scripts/edge-tts-words.py" ]; then
    mkdir -p "$APP_DIR/Contents/Resources/scripts"
    cp "$REPO_ROOT/scripts/edge-tts-words.py" "$APP_DIR/Contents/Resources/scripts/"
    echo "[build-app] edge-tts synth script bundled."
else
    echo "[build-app] WARNING: scripts/edge-tts-words.py not found — daemon TTS will fail until it is present." >&2
fi

require_bundle_file "scripts/install-voicebar-f5-hidutil.sh"
require_bundle_file "scripts/apply-voicebar-f5-hidutil.sh"
require_bundle_file "launchd/com.voicelayer.f5-to-f18-hidutil.plist"
mkdir -p "$APP_DIR/Contents/Resources/scripts"
mkdir -p "$APP_DIR/Contents/Resources/launchd"
cp "$REPO_ROOT/scripts/install-voicebar-f5-hidutil.sh" "$APP_DIR/Contents/Resources/scripts/"
cp "$REPO_ROOT/scripts/apply-voicebar-f5-hidutil.sh" "$APP_DIR/Contents/Resources/scripts/"
cp "$REPO_ROOT/launchd/com.voicelayer.f5-to-f18-hidutil.plist" "$APP_DIR/Contents/Resources/launchd/"
chmod 755 "$APP_DIR/Contents/Resources/scripts/install-voicebar-f5-hidutil.sh"
chmod 755 "$APP_DIR/Contents/Resources/scripts/apply-voicebar-f5-hidutil.sh"
echo "[build-app] F5 hidutil setup files bundled."

# App icon
if [ -f "$BUNDLE_DIR/VoiceBar.icns" ]; then
    cp "$BUNDLE_DIR/VoiceBar.icns" "$APP_DIR/Contents/Resources/"
    echo "[build-app] Icon installed."
fi

# Check our copied source; vendored dependencies are outside this privacy gate.
bash "$REPO_ROOT/scripts/check-voicebar-test-free.sh" "$APP_DIR"
bash "$REPO_ROOT/scripts/check-voicebar-python-cache-free.sh" "$APP_DIR"

COMMIT_SHA="$(git_commit)"
DESCRIBE_REF="$(git_describe)"
BUILD_UTC="$(build_time_utc)"
RELEASE_VERSION="$(package_version)"
stamp_info_plist "$APP_DIR/Contents/Info.plist" "$RELEASE_VERSION" "$COMMIT_SHA" "$DESCRIBE_REF" "$BUILD_UTC"
if allows_uie2e_adhoc_signing; then
    # Persistent UI-only identity survives Finder/open launches without the runner environment.
    "$PLIST_BUDDY" -c 'Add :VoiceBarUIE2EOnly bool true' "$APP_DIR/Contents/Info.plist"
    "$PLIST_BUDDY" -c 'Set :CFBundleIdentifier com.voicelayer.voicebar.uie2e' "$APP_DIR/Contents/Info.plist"
    "$PLIST_BUDDY" -c 'Set :CFBundleName VoiceBarQA' "$APP_DIR/Contents/Info.plist"
    "$PLIST_BUDDY" -c 'Delete :CFBundleURLTypes' "$APP_DIR/Contents/Info.plist"
fi
if [[ "${VOICEBAR_QA23_BUILD:-0}" == 1 ]]; then
    allows_qa23_adhoc_signing || { echo '[build-app] REFUSED: unsafe QA23 build configuration' >&2; exit 1; }
    python3 "$REPO_ROOT/scripts/lib/qa-candidate-2.3.py" stamp "$APP_DIR"
fi
echo "[build-app] Stamped Info.plist:"
echo "  ReleaseVersion=$RELEASE_VERSION"
echo "  GitCommit=$COMMIT_SHA"
echo "  GitDescribe=$DESCRIBE_REF"
echo "  BuildTimeUTC=$BUILD_UTC"

# Developer signing keeps TCC permissions stable across rebuilds. A clean TCC
# re-grant is a macOS security click if ever needed; do not reset TCC here.
strip_voicebar_security_xattrs
echo "[build-app] Signing..."
if [ ! -f "$VOICEBAR_ENTITLEMENTS" ]; then
    echo "[build-app] ERROR: VoiceBar entitlements file missing: $VOICEBAR_ENTITLEMENTS" >&2
    exit 1
fi
echo "[build-app] Entitlements: $VOICEBAR_ENTITLEMENTS"
validate_signing_identity
sign_nested_native_dependencies
codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$APP_DIR/Contents/MacOS/VoiceLayerReadPlayer"
codesign --force --options runtime --entitlements "$VOICEBAR_ENTITLEMENTS" --timestamp --sign "$SIGN_IDENTITY" "$APP_DIR"

echo "[build-app] Verifying signature..."
verify_developer_id_signature
verify_spctl_assessment "Developer ID signing"
notarize_and_staple
create_release_zip
publish_verified_bundle
)
unregister_throwaway_bundle

if [ "${VOICEBAR_SKIP_LAUNCHD_INSTALL:-0}" = "1" ]; then
    echo "[build-app] Skipping retired MCP daemon LaunchAgent cleanup."
elif ! is_resident_app_dir; then
    echo "[build-app] Skipping retired MCP daemon LaunchAgent cleanup."
else
    echo "[build-app] Retiring MCP daemon LaunchAgent..."
    bash "$REPO_ROOT/launchd/install.sh"
fi

if [[ "$LEAVE_RUNNING_INSTANCE_ALONE" -eq 1 ]]; then
    echo "[build-app] Built $APP_DIR without launching it; the original bundle is restored on exit if the gate quit it."
elif [[ "$RELAUNCH_APP" -eq 1 ]]; then
    relaunch_voicebar_app
else
    echo "[build-app] Skipping VoiceBar relaunch because --no-relaunch was provided."
fi

if [ "$VOICEBAR_BREW_LEDGER_WILL_DRIFT" -eq 1 ]; then
    echo "[build-app] WARNING: this build replaced the brew-managed /Applications/VoiceBar.app."
    echo "[build-app] WARNING: brew's ledger now disagrees with the disk. Do NOT run"
    echo "[build-app] WARNING: 'brew upgrade --cask voicebar' from here."
    echo "[build-app] WARNING: Put this Mac back with:  voicelayer update"
fi

echo "[build-app] Done: $APP_DIR"
echo "[build-app] To add to Login Items: System Settings > General > Login Items > +"
echo "[build-app] Or run: osascript -e 'tell application \"System Events\" to make login item at end with properties {path:\"$APP_DIR\", hidden:true}'"
