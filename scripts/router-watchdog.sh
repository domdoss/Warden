#!/usr/bin/env bash
# router-watchdog.sh — recover from the llama.cpp generation wedge.
#
# The seat runs MTP speculative decoding (--spec-type draft-mtp) with
# --split-mode tensor across two GPUs. That combination intermittently wedges
# llama.cpp's decode loop: generation stops mid-stream, the slot stays held,
# GPU drops to ~0%, NO tokens flow, but /health keeps returning "ok" while
# /slots hangs (upstream ggml-org/llama.cpp #27388, #32475, #33274, #27122).
# The only thing that un-sticks it is killing and reloading the router — which
# is why a manual `systemctl restart warden.service` fixed the stuck doc tests.
#
# /slots answers in ~2 ms normally (verified mid-generation on the 400-token
# completion), so a timeout there is a reliable wedge signal that will NOT
# false-kill a busy router.
#
# This watchdog automates the recovery: on a confirmed wedge it restarts
# warden.service (whose ExecStartPre start-llm.sh reloads the router), turning
# a 19-minute hang into a ~45 s hiccup. It does NOT touch MTP or tensor split.
set -u
ROUTER="${ROUTER_URL:-http://127.0.0.1:8083}"
PROBE_TIMEOUT="${PROBE_TIMEOUT:-5}"
STRIKE_LIMIT="${STRIKE_LIMIT:-2}"
STRIKES=0

log() { echo "$(date -Is) router-watchdog: $*"; }

# Print the id of the loaded model, or nothing when none is resident (startup /
# reload window — do not probe or kill then).
loaded_model() {
  curl -s --max-time 3 "$ROUTER/v1/models" 2>/dev/null | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
    print(next((m["id"] for m in d.get("data", [])
                if (m.get("status") or {}).get("value") == "loaded"), ""))
except Exception:
    print("")
' 2>/dev/null
}

log "started — probing $ROUTER/slots every 60s (timeout ${PROBE_TIMEOUT}s, ${STRIKE_LIMIT} strikes)"
while true; do
  sleep 60
  MODEL="$(loaded_model)"
  if [ -z "$MODEL" ]; then STRIKES=0; continue; fi

  CODE="$(curl -s --max-time "$PROBE_TIMEOUT" -o /dev/null -w '%{http_code}' \
    "$ROUTER/slots?model=$MODEL" 2>/dev/null)"

  if [ "$CODE" = "000" ] || [ -z "$CODE" ]; then
    STRIKES=$((STRIKES + 1))
    log "/slots timeout for '$MODEL' (strike $STRIKES/$STRIKE_LIMIT)"
  else
    STRIKES=0
  fi

  if [ "$STRIKES" -ge "$STRIKE_LIMIT" ]; then
    log "router WEDGED (${STRIKES}x /slots timeout) — restarting warden.service to reload the router"
    STRIKES=0
    systemctl --user restart warden.service || log "restart command failed"
    # Give the router time to come back and reload the model before probing again.
    sleep 40
  fi
done
