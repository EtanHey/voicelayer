#!/usr/bin/env bash
# One T3 Option+F5 release-proof try on the proof host (the M1), as run for 2.4.7, 2.4.8 and 2.4.9.
# Waits for the lead's turn to finish and for a tolerable load, starts a read-only pasteboard watcher,
# then per attempt: arms the collector (t3-optf5-proof.ts run), runs the driver once, releases Option.
# A second attempt runs only when the driver posted its Option+F5 and the collector still failed
# (the first capture after a fresh VoiceBar launch can be refused with clipboard_changed).
#
# Usage: scripts/release-proof/run-try.sh RELEASE_DIR TRY
#   RELEASE_DIR (relative to the repo root, e.g. docs.local/2.4.9) holds synthetic.txt; the state,
#   proof and every log are written there. TRY numbers the log files.
# Env: PRE_SLEEP  seconds to wait before anything else (default 75)
#      LOAD_MAX   start once the 1-minute load average is below this (default 12); after 30 minutes
#                 of waiting it starts anyway
#      ATTEMPTS   collector+driver attempts in this try (default 2)
#      T3_APP     T3 bundle (default /Applications/T3 Code (Nightly).app)
# Exit 0 = the collector wrote a PASS proof; then run `t3-optf5-proof.ts record`.
set -u
[[ $# -eq 2 ]] || { echo "usage: $0 RELEASE_DIR TRY" >&2; exit 2; }
cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1
D=$1 T=$2 S=scripts/release-proof
T3_APP=${T3_APP:-/Applications/T3 Code (Nightly).app}
[[ -s $D/synthetic.txt ]] || { echo "missing $D/synthetic.txt" >&2; exit 2; }
echo "start $(date '+%H:%M:%S')"
sleep "${PRE_SLEEP:-75}"   # let the lead's turn end so the sentence is a finished reply
for _ in $(seq 1 60); do
  L=$(sysctl -n vm.loadavg | awk '{print int($2)}')
  [ "$L" -lt "${LOAD_MAX:-12}" ] && break
  sleep 30
done
echo "load1=$(sysctl -n vm.loadavg) at $(date '+%H:%M:%S')"
swift $S/pb-watch.swift 400 > "$D/pbwatch-try$T.log" 2>&1 &
W=$!
RC=1
for A in $(seq 1 "${ATTEMPTS:-2}"); do
  bun scripts/t3-optf5-proof.ts run --t3-app "$T3_APP" --state "$D/t3-proof-state.json" \
    --expected-text-file "$D/synthetic.txt" --out "$D/t3-optf5-proof.json" > "$D/collector-try$T-$A.log" 2>&1 &
  C=$!
  for _ in $(seq 1 120); do grep -q armed "$D/collector-try$T-$A.log" && break; sleep 1; done
  echo "collector: $(head -1 "$D/collector-try$T-$A.log")"
  sleep 5
  swift $S/t3-optf5-drive.swift --expected-text-file "$D/synthetic.txt" > "$D/driver-try$T-$A.log" 2>&1
  echo "driver exit $?"
  swift $S/release-option.swift > "$D/release-option-try$T-$A.log" 2>&1
  swift $S/mods.swift >> "$D/release-option-try$T-$A.log" 2>&1
  wait $C; RC=$?; echo "attempt $A collector exit $RC"
  tail -3 "$D/collector-try$T-$A.log"; tail -2 "$D/driver-try$T-$A.log"; tail -3 "$D/release-option-try$T-$A.log"
  [ $RC -eq 0 ] && break
  grep -q "posted ONE Option+F5" "$D/driver-try$T-$A.log" || break
  sleep 20
done
kill $W 2>/dev/null
cat "$D/pbwatch-try$T.log"
exit $RC
