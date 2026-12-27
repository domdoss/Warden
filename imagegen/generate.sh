#!/usr/bin/env bash
# Qwen-Image-2.1-Turbo text-to-image, via stable-diffusion.cpp (sd-cli).
# Called by the agent-runner's generate_image tool: prompt → PNG path.
#
# Components (all official-weights quants, /opt/Warden/imagegen/models):
#   denoiser Q8_0 (7.6 GB, distilled Turbo — 8 steps, CFG 1)
#   text encoder Qwen3-VL-8B-Instruct Q8_0 (8.7 GB)
#   VAE bf16 (identical tensors to Turbo's own)
# The sigma list is the checkpoint's own saved 8-step schedule (model_index
# sample_sigmas + 0.0) — Turbo was distilled for exactly this schedule.
set -euo pipefail

# V100 (sm_70) build: built with CUDA 12.9 against the gcc14 toolchain because
# system CUDA 13.5 dropped Volta offline-compilation support.
SD_BIN="${SD_BIN:-$(command -v sd-cli || true)}"
if [ "$(uname -s)" = "Darwin" ]; then
  [ -n "$SD_BIN" ] || SD_BIN="$HOME/src/stable-diffusion.cpp/build-metal/bin/sd-cli"
else
  [ -n "$SD_BIN" ] || SD_BIN="$HOME/src/stable-diffusion.cpp/build-v100/bin/sd-cli"
  CUDA12_LIB="${CUDA12_LIB:-$HOME/toolchains/cuda12/opt/cuda/targets/x86_64-linux/lib}"
  if [ -d "$CUDA12_LIB" ]; then
    export LD_LIBRARY_PATH="$CUDA12_LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODELS="${WARDEN_IMAGEGEN_MODELS:-$ROOT/imagegen/models}"
DENOISER="$MODELS/Qwen-Image-2.1-Turbo-Q8_0.gguf"
ENCODER="$MODELS/Qwen3VL-8B-Instruct-Q8_0.gguf"
VAE="$MODELS/vae/qwen_image_2.1_vae_bf16.safetensors"

prompt="$1"   # full image description
out="$2"      # absolute output PNG path
w="${3:-1024}"
h="${4:-1024}"
negative="${5:-}"   # optional negative prompt
seed="${6:-}"       # optional RNG seed

for f in "$SD_BIN" "$DENOISER" "$ENCODER" "$VAE"; do
  [ -e "$f" ] || { echo "Error: image model file missing: $f" >&2; exit 1; }
done
mkdir -p "$(dirname "$out")"

# --offload-to-cpu: the denoiser (7.6 GB) + encoder (8.7 GB) together exceed a
# 16 GB card, so components swap through system RAM instead of OOMing.
args=( "$SD_BIN"
  --diffusion-model "$DENOISER"
  --vae "$VAE"
  --llm "$ENCODER"
  -p "$prompt"
  --steps 8 --cfg-scale 1.0 --sampling-method euler
  --sigmas "1.0,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0.0"
  -W "$w" -H "$h"
  --diffusion-fa
  -o "$out" )
if [ "$(uname -s)" != "Darwin" ]; then args+=( --offload-to-cpu ); fi
[ -n "$negative" ] && args+=( -n "$negative" )
[ -n "$seed" ] && args+=( -s "$seed" )
# Keep sd-cli's output in a temp log and surface its tail on failure instead of
# swallowing it — otherwise a missing library or CUDA error is just "exited N".
sdlog="$(mktemp "${TMPDIR:-/tmp}/warden-imagegen.XXXXXX.log")"
if ! "${args[@]}" >"$sdlog" 2>&1; then
  echo "Error: sd-cli failed" >&2
  tail -c 2000 "$sdlog" >&2 || true
  rm -f "$sdlog"
  exit 1
fi
rm -f "$sdlog"

[ -s "$out" ] || { echo "Error: generation ran but no image was written" >&2; exit 1; }
echo "$out"