#!/usr/bin/env bash
# muse-vscode-bridge: task inbox watcher (Muse hook version)
#
# Modelled on the production WeChat iLink hook (wechat-ilink-muse-bridge,
# examples/muse-hook/ilink-watch.sh), simplified for a task inbox:
#
#   Each run polls the relay inbox once via bin/bridge.py.
#   - No tasks  -> silent "..." (the run ends there; no agent is woken).
#   - Tasks     -> the batch is FIRST persisted to a local pending file,
#                  and only then the script ends with wake "..." '<json>'.
#                  Persist-before-wake is the at-least-once rule: if the
#                  woken agent crashes, the batch is still on disk and the
#                  next run re-wakes from the file instead of re-polling.
#                  The relay task is claimed by the agent (bridge.py claim)
#                  only after it has the batch locally, mirroring the
#                  persist-then-commit split of the iLink hook.
#   - Relay down -> silent, but failures are tracked in a state file:
#                  only after ~10 minutes of continuous failure does the
#                  script wake with an alert; repeats are throttled to
#                  at most one per hour; when the relay answers again
#                  after an alerted outage, it wakes once to announce
#                  recovery. Brief blips never alert and clear silently.
#
# Pending-file contract for the woken agent:
#   $BRIDGE_STATE_DIR/bridge-pending.json holds {"tasks": [ ... ]}.
#   The agent claims it by renaming it to bridge-processing.json (atomic),
#   works the tasks, and deletes the processing file when done. If a
#   pending file already exists when new tasks arrive, the new batch is
#   merged into it (deduplicated by task id) — batches are never
#   overwritten.
#
# Environment:
#   BRIDGE_PY          path to bridge.py (default: ../bin/bridge.py
#                      relative to this script)
#   BRIDGE_STATE_DIR   state dir (default: $HOME/.muse-vscode-bridge)
#   BRIDGE_RELAY_URL   relay base URL      (consumed by bridge.py)
#   BRIDGE_MUSE_TOKEN  Muse-side token   (consumed by bridge.py)
#   HATCH_HOOK_RUNTIME provided by the Muse hook runtime; when set it is
#                      sourced for the silent/wake/log primitives. Outside
#                      Muse, the fallbacks below print the outcome as one
#                      line instead (handy for manual test runs).
# The token is never printed by this script.
set -uo pipefail

if [ -n "${HATCH_HOOK_RUNTIME:-}" ] && [ -f "$HATCH_HOOK_RUNTIME" ]; then
  # shellcheck disable=SC1090
  source "$HATCH_HOOK_RUNTIME"
else
  silent() { echo "SILENT: $1"; }
  wake() { echo "WAKE: $1 $2"; }
  log() { echo "LOG: $1" >&2; }
fi

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BRIDGE_PY=${BRIDGE_PY:-$SCRIPT_DIR/../bin/bridge.py}
STATE_DIR=${BRIDGE_STATE_DIR:-$HOME/.muse-vscode-bridge}
mkdir -p "$STATE_DIR"

PENDING=$STATE_DIR/bridge-pending.json
ALERT=$STATE_DIR/bridge-alert-state.json
NOW=$(date +%s)

FAIL_THRESHOLD_S=600    # alert only after ~10 min of continuous failure
FAIL_REPEAT_S=3600      # ... then at most hourly

# Single-instance lock: hold an flock on fd 9 for the whole run. A second
# instance that cannot get the lock exits quietly — overlapping runs must
# never race the pending file.
exec 9>"$STATE_DIR/bridge-watch.lock"
if ! flock -n 9; then
  exit 0
fi

# --- alert state helpers (jq, atomic writes) -------------------------------
astate() { jq -r ".$1 // 0" "$ALERT" 2>/dev/null || echo 0; }
aset() {
  local tmp="$ALERT.tmp.$$"
  if [ -f "$ALERT" ]; then
    jq --argjson v "$2" ".$1 = \$v" "$ALERT" > "$tmp" 2>/dev/null || echo '{}' > "$tmp"
  else
    jq -n --argjson v "$2" "{\"$1\": \$v}" > "$tmp" 2>/dev/null || echo '{}' > "$tmp"
  fi
  mv "$tmp" "$ALERT" 2>/dev/null || true
}
num() { case "$1" in ''|*[!0-9]*) echo 0 ;; *) echo "$1" ;; esac; }

# --- 1. leftover batch from a previous run: re-wake from disk, no poll -----
if [ -s "$PENDING" ]; then
  if jq -e 'type == "object" and (.tasks | type == "array")' "$PENDING" >/dev/null 2>&1; then
    cnt=$(jq '[.tasks[]?] | length' "$PENDING" 2>/dev/null || echo 0)
    if [ "${cnt:-0}" -gt 0 ] 2>/dev/null; then
      ids=$(jq -c '[.tasks[].id]' "$PENDING")
      log "pending batch of $cnt task(s) still unprocessed, re-waking"
      wake "bridge_tasks_pending" "{\"count\":$cnt,\"task_ids\":$ids,\"pending_file\":\"$PENDING\"}"
      exit 0
    fi
  else
    # Corrupt pending file: quarantine it, never overwrite or treat as
    # empty (the tasks still exist in the relay inbox and will be
    # re-fetched by the poll below / next runs).
    iso="$PENDING.corrupt-$(date +%s)-$$"
    if mv "$PENDING" "$iso" 2>/dev/null; then
      log "PENDING_CORRUPT: quarantined $PENDING as $iso"
    fi
  fi
fi

# --- 2. poll the inbox ------------------------------------------------------
out=$(python3 "$BRIDGE_PY" inbox 2>/dev/null)
rc=$?

if [ $rc -ne 0 ] || ! printf '%s' "$out" | jq -e 'type == "object" and (.tasks | type == "array")' >/dev/null 2>&1; then
  # Transient failure (relay down, bad response, helper crash): stay
  # silent, feed the alert state machine.
  err_since=$(num "$(astate err_since)")
  err_last=$(num "$(astate err_last)")
  if [ "$err_since" -eq 0 ]; then
    err_since=$NOW
    aset err_since "$NOW"
  fi
  err_dur=$((NOW - err_since))
  if [ "$err_dur" -ge $FAIL_THRESHOLD_S ] \
     && { [ "$err_last" -eq 0 ] || [ $((NOW - err_last)) -ge $FAIL_REPEAT_S ]; }; then
    aset err_last "$NOW"
    wake "bridge_relay_failing" "{\"minutes\":$((err_dur / 60))}"
  else
    silent "relay poll failed (${err_dur}s into this failure streak)"
  fi
  exit 0
fi

# Poll succeeded: close the alert loop first (report recovery once, but
# only if an alert actually went out — silent blips clear silently).
recovered=""
err_since=$(num "$(astate err_since)")
err_last=$(num "$(astate err_last)")
if [ "$err_since" -gt 0 ]; then
  if [ "$err_last" -gt 0 ]; then
    recovered="{\"kind\":\"relay\",\"minutes\":$(( (NOW - err_since) / 60 ))}"
  fi
  aset err_since 0
  aset err_last 0
fi

cnt=$(printf '%s' "$out" | jq '[.tasks[]?] | length' 2>/dev/null || echo 0)

if [ "${cnt:-0}" -gt 0 ] 2>/dev/null; then
  # Persist BEFORE waking (at-least-once). If a pending file exists, merge
  # into it deduplicated by task id; never overwrite an unprocessed batch.
  tmp="$PENDING.tmp.$$"
  if [ -s "$PENDING" ] && jq -e 'type == "object" and (.tasks | type == "array")' "$PENDING" >/dev/null 2>&1; then
    printf '%s' "$out" | jq -c --slurpfile old "$PENDING" '
      {tasks: ((($old[0].tasks // []) + .tasks) | unique_by(.id))}' > "$tmp"
  else
    printf '%s' "$out" | jq -c '{tasks}' > "$tmp"
  fi
  mv "$tmp" "$PENDING"
  # Seen-ack the NEW tasks right away (best effort): the relay stamps
  # seen_at, so the user's panel lights its "working" indicator within
  # one panel refresh instead of after the woken agent's cold start
  # and claim. A failed ack is harmless — the agent's claim still
  # flips the state a few seconds later.
  printf '%s' "$out" | jq -r '.tasks[]?.id' 2>/dev/null | while read -r tid; do
    [ -n "$tid" ] && python3 "$BRIDGE_PY" seen "$tid" >/dev/null 2>&1 || true
  done
  total=$(jq '[.tasks[]?] | length' "$PENDING" 2>/dev/null || echo "$cnt")
  ids=$(jq -c '[.tasks[].id]' "$PENDING")
  log "persisted $cnt new task(s), $total waiting in pending"
  rec_extra=""
  if [ -n "$recovered" ]; then rec_extra=",\"recovered\":$recovered"; fi
  wake "new_bridge_tasks" "{\"count\":$total,\"new\":$cnt,\"task_ids\":$ids,\"pending_file\":\"$PENDING\"$rec_extra}"
elif [ -n "$recovered" ]; then
  wake "bridge_recovered" "$recovered"
else
  silent "no new bridge tasks"
fi
