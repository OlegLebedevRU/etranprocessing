#!/usr/bin/env bash
# Stay in the foreground. Stop the entire group if one camera exits early.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
: "${CAMERA_HOST:?provide the verified server name}"
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$PWD/paho.whl"
exec 9>.running
flock -n 9 || exit 75
case "${1:-}" in
  offline) mode=(--offline) ;;
  presence) mode=(--seconds 12) ;;
  armed) mode=(--arm --seconds "${2:?duration required}" --mode "${3:-camera}" --camera-profile "${4:-default}") ;;
  *) echo "Use offline, presence or armed" >&2; exit 64 ;;
esac
count=${5:-3}
[[ $count =~ ^([1-9]|1[0-5])$ ]] || exit 64
[[ $count -le 3 || ( $1 == armed && ${3:-} == screen ) ]] || exit 64
if [[ ${6:-} == --motion ]]; then mode+=(--motion "${7:?missing packet mode}"); fi
pids=()
stop() {
  local result=$?
  trap - EXIT INT TERM HUP
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  wait || true
  if [[ -n ${TANK_LOG_DIR:-} ]]; then
    printf '%s\n' "$result" > "$TANK_LOG_DIR/exit"
  fi
}
trap stop EXIT
trap 'exit 130' INT HUP
trap 'exit 0' TERM
for ((i=1; i<=count; i++)); do
  if [[ -n ${TANK_LOG_DIR:-} ]]; then
    python3 -u agent.py "$i" "${mode[@]}" >> "$TANK_LOG_DIR/$i.jsonl" &
  else
    python3 -u agent.py "$i" "${mode[@]}" &
  fi
  pids+=("$!")
done
for _ in "${pids[@]}"; do wait -n; done
pids=()
