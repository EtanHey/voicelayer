#!/usr/bin/env bash
# Run one bounded release-proof try. See docs/voicebar-release-runbook.md.
set -euo pipefail
exec python3 "$(dirname "${BASH_SOURCE[0]}")/run-try.py" "$@"
