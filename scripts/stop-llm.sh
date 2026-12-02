#!/usr/bin/env bash
# Stop the llama.cpp router (8083) + Ollama-compat shim (11435).
# ExecStopPost on warden.service: both are launched with nohup from
# start-llm.sh, so without this a `systemctl --user stop warden` left them
# running (and holding 10+ GB of VRAM) after the app was gone.
LLM="$HOME/Warden/llm"

# [brackets] keep this script's own cmdline from matching the pkill patterns.
pkill -f '[l]lama-server --models-preset' 2>/dev/null
pkill -f '[s]him.py' 2>/dev/null

for _ in $(seq 1 10); do
  ss -tln | grep -qE ':(8083|11435)\b' || exit 0
  sleep 1
done

# Still bound after 10s: take the listeners down hard so the next start is clean.
pkill -9 -f '[l]lama-server --models-preset' 2>/dev/null
pkill -9 -f '[s]him.py' 2>/dev/null
exit 0
