#!/usr/bin/env bash
# Start the llama.cpp router (8083) + Ollama-compat shim (11435) as part of
# Warden's own startup. Idempotent: kills any stale processes first, then
# brings both listeners up before Warden itself starts (ExecStartPre).
LLM="$HOME/Warden/llm"
BIN="$LLM/llama.cpp/build/bin/llama-server"

# Kill stale router/shim. [brackets] keep this script's own cmdline from
# matching the pkill patterns.
pkill -f '[l]lama-server --models-preset' 2>/dev/null
pkill -f '[s]him.py' 2>/dev/null
for _ in $(seq 1 5); do
  ss -tln | grep -qE ':(8083|11435)\b' || break
  sleep 1
done

mkdir -p "$LLM/logs"
# Internal allreduce: NCCL hangs over PCIe without NVLink on the tensor-split
# model; this backend stages reductions through pinned host memory (built for
# no-NVLink cards).
export GGML_CUDA_ALLREDUCE=internal
# Both GPUs, explicitly — this used to be set by warden-llama.service, which is
# gone: warden.service is now the one thing that owns the router.
export CUDA_VISIBLE_DEVICES="${CUDA_VISIBLE_DEVICES:-0,1}"
nohup "$BIN" --models-preset "$LLM/warden-models.ini" --models-max 1 \
  --models-memory-margin 512 --jinja \
  --host 127.0.0.1 --port 8083 > "$LLM/logs/router.log" 2>&1 &
nohup python3 "$LLM/bin/shim.py" > "$LLM/logs/shim.log" 2>&1 &

for _ in $(seq 1 30); do
  if ss -tln | grep -q '127.0.0.1:8083' && ss -tln | grep -q '127.0.0.1:11435'; then
    echo "warden llm: router 8083 + shim 11435 listening"
    exit 0
  fi
  sleep 1
done

echo "warden llm not up after 30s" >&2
exit 1
