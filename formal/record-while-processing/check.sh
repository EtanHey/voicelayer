#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 -B formal/check-model.py formal/record-while-processing \
  --reader formal/record-while-processing/conformance.py "$@"
python3 -B formal/check-model.py formal/record-while-processing-runtime \
  --reader formal/record-while-processing-runtime/conformance.py "$@"
bash formal/ptt-silence-timeout/check.sh "$@"
python3 -B formal/record-while-processing/union_report.py "$@"
