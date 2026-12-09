#!/usr/bin/env bash
# Guard: tracked text must not publish a possessive personal device name.
# Images require a separate OCR sweep; git grep only checks text.
# Exit 0 = clean. Exit 1 = matches (path:line only) or a scan error.
# Used by: .githooks/pre-push and .github/workflows/ci.yml

set -uo pipefail

pattern="[[:alnum:]_-]+['’]s[[:space:]]+(AirPods|iPhone|iPad|MacBook|Beats|HomePod|Apple Watch)([^[:alnum:]_]|$)"
# Strip matched content before it reaches stdout; never print device names.
if (( $# > 1 )); then
  echo 'Usage: guard-no-personal-device-names.sh [<tree-ish>]' >&2
  exit 1
fi
# --no-textconv keeps external diff drivers from exposing matched content.
# Tree scans prefix each result with the revision; remove only that first field.
git grep --no-textconv -I -n -E "$pattern" ${1+"$1"} -- |
  if (( $# == 1 )); then cut -d: -f2,3; else cut -d: -f1,2; fi
status=${PIPESTATUS[0]}
case "$status" in
  0) exit 1 ;;
  1) echo 'Personal device name guard: OK — 0 tracked text matches'; exit 0 ;;
  *) echo 'Personal device name guard: scan failed' >&2; exit 1 ;;
esac
