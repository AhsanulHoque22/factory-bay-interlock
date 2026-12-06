#!/usr/bin/env bash
# Builds the images, runs the smoke test and all drills against fresh containers, prints a table, cleans up.
# ENGINE=podman (default). Exit code is non-zero if any step fails. SOAK_SECONDS overrides the soak length.
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
ENGINE=${ENGINE:-podman}
LOG=$(mktemp -d)
declare -a NAMES RESULTS TIMES
run() { # name, command...
  local name=$1; shift; local t0=$SECONDS
  echo ">>> $name"
  if "$@" >"$LOG/$name.log" 2>&1; then RESULTS+=(PASS); else RESULTS+=(FAIL); fi
  NAMES+=("$name"); TIMES+=("$((SECONDS - t0))s")
  tail -n 4 "$LOG/$name.log"
}
cleanup() { # only things this run created (names carry the bay-drill-/bay-smoke- prefix)
  for c in $($ENGINE ps -a --format '{{.Names}}' | grep -E '^bay-(drill|smoke)-' || true); do $ENGINE rm -f "$c" >/dev/null 2>&1; done
  for v in $($ENGINE volume ls --format '{{.Name}}' | grep -E '^bay-(drill|smoke)-' || true); do $ENGINE volume rm -f "$v" >/dev/null 2>&1; done
  for n in $($ENGINE network ls --format '{{.Name}}' | grep -E '^bay-smoke-' || true); do $ENGINE network rm "$n" >/dev/null 2>&1; done
}
trap cleanup EXIT
run build-api $ENGINE build --format docker -t bay-api .
run build-web $ENGINE build --format docker --target web -t bay-web .
run smoke-web bash scripts/smoke-web.sh
for d in crash fault load soak; do run "$d-drill" node scripts/chaos/$d-drill.mjs; done
echo; printf '%-14s %-6s %s\n' STEP RESULT TIME
rc=0
for i in "${!NAMES[@]}"; do printf '%-14s %-6s %s\n' "${NAMES[$i]}" "${RESULTS[$i]}" "${TIMES[$i]}"; [ "${RESULTS[$i]}" = PASS ] || { rc=1; echo "--- failure output: ${NAMES[$i]} ---"; tail -n 25 "$LOG/${NAMES[$i]}.log"; }; done
echo "full logs: $LOG"
exit $rc
