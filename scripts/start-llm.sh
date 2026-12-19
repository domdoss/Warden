#!/usr/bin/env bash
# Start the llama.cpp router (8083) + Ollama-compat shim (11435) as part of
# Warden's own startup. Idempotent: kills any stale processes first, then
# brings both listeners up before Warden itself starts (ExecStartPre).
LLM="${WARDEN_LLM_DIR:-$HOME/Warden/llm}"
SHIM="${WARDEN_SHIM:-/opt/Warden/llm/bin/shim.py}"
[[ -f "$SHIM" ]] || SHIM="$LLM/bin/shim.py"
BIN="$LLM/llama.cpp/build-v100/bin/llama-server"
[[ -x "$BIN" ]] || BIN="$LLM/llama.cpp/build/bin/llama-server"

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
export GGML_CUDA_ALLREDUCE="${GGML_CUDA_ALLREDUCE:-internal}"
export CUDA_VISIBLE_DEVICES="${CUDA_VISIBLE_DEVICES:-0,1}"
# libnccl.so.2 is no longer a system package after the CUDA 13.5 reinstall;
# serve it from Warden's own lib dir so llama-server still loads.
export LD_LIBRARY_PATH="$LLM/lib:$HOME/toolchains/cuda12/opt/cuda/lib64:$HOME/toolchains/nccl231/lib:$LD_LIBRARY_PATH"
nohup "$BIN" --models-preset "$LLM/warden-models.ini" --models-max 1 \
  --models-memory-margin 512 --jinja \
  --host 127.0.0.1 --port 8083 > "$LLM/logs/router.log" 2>&1 &
nohup python3 "$SHIM" > "$LLM/logs/shim.log" 2>&1 &

for _ in $(seq 1 30); do
  if ss -tln | grep -q '127.0.0.1:8083' && ss -tln | grep -q '127.0.0.1:11435'; then
    echo "warden llm: router 8083 + shim 11435 listening"
    exit 0
  fi
  sleep 1
done

echo "warden llm not up after 30s" >&2
exit 1
