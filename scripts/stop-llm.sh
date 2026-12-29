#!/usr/bin/env bash
# Stop the llama.cpp router (8083), Ollama-compat shim (11435), and any resident
# Strata engine on warden.service stop/restart.
# ExecStopPost on warden.service: without this a `systemctl --user stop warden`
# left the router/shim (and previously a reparented Strata model) running and
# holding tens of GB of RAM/VRAM after the app was gone. Leaving the old
# resident alive made the next model request spend ~2 minutes tearing it down.
LLM="$HOME/Warden/llm"

# [brackets] keep this script's own cmdline from matching the pkill patterns.
pkill -f '[l]lama-server --models-preset' 2>/dev/null
pkill -f '[s]him.py' 2>/dev/null

# Strata resident model + its servers/children (KillMode=process in shim.service
# leaves these reparented when the shim is killed by stop-llm.sh).
strata_pids() {
  python3 - <<'PY'
import os
mine = {os.getpid(), os.getppid()}
bin_names = {"strata", "strata-vision", "strata-host", "strata-nemochonk"}
out = []
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    if pid in mine:
        continue
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            argv = [a.decode("utf-8", "replace") for a in f.read().split(b"\0") if a]
    except Exception:
        continue
    if not argv:
        continue
    exe = os.path.basename(argv[0])
    if exe in ("sh", "bash", "zsh", "dash", "fish", "pgrep", "pkill", "opencode", "node"):
        continue
    low = [a.lower() for a in argv]
    if exe.startswith("python"):
        if any(a in ("serve.server", "serve/server.py", "strata_control.runtime") or a.endswith("/serve/server.py") for a in argv) or any("strata_control.runtime" in a for a in low):
            out.append(pid)
    elif exe in bin_names:
        out.append(pid)
    elif exe == "llama-server" and any("muse-glimmer" in a for a in low):
        out.append(pid)
print(" ".join(map(str, out)))
PY
}
pids="$(strata_pids)"
if [ -n "$pids" ]; then
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null
  for _ in $(seq 1 8); do
    [ -z "$(strata_pids)" ] && break
    sleep 0.25
  done
  pids="$(strata_pids)"
  if [ -n "$pids" ]; then
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null
  fi
fi
# Clear stale Strata launch runtime records (state, owner markers, sockets) so
# the next launch is not a no-op or a lost-host recovery error.
rm -f "$HOME/.local/state/strata/runtime"/launch-*.json "$HOME/.local/state/strata/runtime"/launch-*.ready.json "$HOME/.local/state/strata/runtime"/launch-*.child.json "$HOME/.local/state/strata/runtime"/*.sock 2>/dev/null

for _ in $(seq 1 10); do
  ss -tln | grep -qE ':(8083|11435)\b' || exit 0
  sleep 1
done

# Still bound after 10s: take the listeners down hard so the next start is clean.
pkill -9 -f '[l]lama-server --models-preset' 2>/dev/null
pkill -9 -f '[s]him.py' 2>/dev/null
exit 0
