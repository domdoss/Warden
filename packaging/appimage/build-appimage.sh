#!/usr/bin/env bash
# Build a fully self-contained Warden Linux AppImage from /opt/Warden.
# Bundles: Node, CUDA 12.9 runtime libs, Warden runtime + node_modules,
# Strata engine + weights (Strata-data), imagegen models, Wan video models,
# ComfyUI models, the voice stack (warden-voice + warden-phone venv + models),
# llama.cpp builds, sd-cli, Python 3.12, and CLI tools (incl. tmux/ydotool/
# wtype/grim).
# Host still provides: NVIDIA driver (libcuda), display/compositor, systemd --user.
set -euo pipefail

SRC="${WARDEN_SRC:-/opt/Warden}"
OUT="${WARDEN_DIST:-$SRC/release}"
BUILD="${WARDEN_APPIMAGE_BUILD:-$SRC/build/appimage}"
APPDIR="$BUILD/Warden.AppDir"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
CUDA_LIB="${CUDA12_LIB:-$HOME/toolchains/cuda12/opt/cuda/lib64}"
STRATA_SRC="${STRATA_SRC:-$HOME/.local/share/strata}"
LLAMA_DIR="${LLAMA_DIR:-$HOME/Warden/llm/llama.cpp/build-v100}"
LLAMA_MUSE_DIR="${LLAMA_MUSE_DIR:-$HOME/src/llama.cpp-muse/build-v100}"
SD_BIN="${SD_BIN:-$HOME/src/stable-diffusion.cpp/build-v100/bin/sd-cli}"
PY312_SRC="${PY312_SRC:-$HOME/.local/share/uv/python/cpython-3.12-linux-x86_64-gnu}"

echo "==> Warden source: $SRC"
echo "==> Output: $OUT/Warden-$(uname -m).AppImage"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/lib/cuda12" "$APPDIR/usr/lib/tools" \
  "$APPDIR/app" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/scalable/apps"

# Copy a tree using btrfs reflinks when possible (zero extra disk for big models).
reflink_copy() {
  local src="$1" dst="$2"
  [ -e "$src" ] || { echo "  ! missing $src (skipped)"; return 0; }
  mkdir -p "$dst"
  echo "  bundling $src"
  cp -a --reflink=auto "$src/." "$dst/"
}

# --- Node runtime ---
[ -x "$NODE_BIN" ] || { echo "node not found (set NODE_BIN)" >&2; exit 1; }
cp "$NODE_BIN" "$APPDIR/usr/bin/node"
chmod +x "$APPDIR/usr/bin/node"
echo "  node: $("$NODE_BIN" --version)"

# --- Python 3.12 (standalone uv build) used by python3 / voice venv ---
if [ -d "$PY312_SRC" ]; then
  reflink_copy "$PY312_SRC" "$APPDIR/usr/python312"
  ln -sfn ../python312/bin/python3.12 "$APPDIR/usr/bin/python3"
else
  echo "  ! Python 3.12 source not found at $PY312_SRC" >&2
fi

# --- Warden runtime ---
echo "  copying Warden runtime..."
cd "$SRC"
for f in dist public package.json package-lock.json tsconfig.json; do
  [ -e "$f" ] && cp -R "$f" "$APPDIR/app/"
done
for d in llm scripts src data/skills data/driving-forces data/mcp-servers.json data/services.json imagegen/generate.sh; do
  [ -e "$d" ] || continue
  mkdir -p "$APPDIR/app/$(dirname "$d")"
  cp -R "$d" "$APPDIR/app/$(dirname "$d")/"
done
if [ -d node_modules ]; then
  cp -a --reflink=auto node_modules "$APPDIR/app/"
  rm -rf "$APPDIR/app/node_modules/.cache"
fi
if [ -d container/agent-runner ]; then
  mkdir -p "$APPDIR/app/container/agent-runner"
  for d in src dist tsconfig.json package.json; do
    [ -e "container/agent-runner/$d" ] && cp -R "container/agent-runner/$d" "$APPDIR/app/container/agent-runner/"
  done
  [ -d container/agent-runner/node_modules ] && rsync -a container/agent-runner/node_modules/ "$APPDIR/app/container/agent-runner/node_modules/"
fi

# --- Image generation models (sd-cli / Qwen-Image 2.1) ---
reflink_copy "$SRC/imagegen/models" "$APPDIR/app/imagegen/models"

# --- Video models (Wan 2.2 T2V/I2V + encoder) ---
reflink_copy "$HOME/models/wan2.2" "$APPDIR/app/models/wan2.2"
reflink_copy "$HOME/models/wan2.2-i2v" "$APPDIR/app/models/wan2.2-i2v"

# --- ComfyUI models (Qwen-Image / Wan / text encoders / VAE) ---
reflink_copy "$HOME/ComfyUI/models" "$APPDIR/app/ComfyUI/models"

# --- CUDA 12.9 runtime libs (not libcuda — that is the host driver) ---
if [ -d "$CUDA_LIB" ]; then
  echo "  copying CUDA 12.9 runtime libs from $CUDA_LIB"
  for lib in libcudart.so* libcublas.so* libcublasLt.so* libcufft.so* libcurand.so* libnvrtc.so* libnvToolsExt.so*; do
    for f in "$CUDA_LIB"/$lib; do [ -e "$f" ] && cp -L --reflink=auto "$f" "$APPDIR/usr/lib/cuda12/" 2>/dev/null || true; done
  done
else
  echo "  ! CUDA libs not found at $CUDA_LIB (set CUDA12_LIB)" >&2
fi

# --- Strata engine + weights (Strata-data/models, packs, dflash2) ---
if [ -d "$STRATA_SRC" ]; then
  echo "  copying Strata components/terminal/install..."
  for sub in components install terminal; do
    reflink_copy "$STRATA_SRC/$sub" "$APPDIR/app/strata/$sub"
  done
  reflink_copy "$STRATA_SRC/Strata-data" "$APPDIR/app/strata/Strata-data"
fi
if [ -d "$APPDIR/app/strata/terminal/current/bin" ]; then
  # Keep the launcher inside the terminal tree (it resolves strata.py relative to itself).
  ln -sfn ../../app/strata/terminal/current/bin/strata "$APPDIR/usr/bin/strata"
fi

# --- llama.cpp builds (router + muse) ---
if [ -d "$LLAMA_DIR" ]; then
  mkdir -p "$APPDIR/app/llm/llama.cpp/build-v100"
  cp -a --reflink=auto "$LLAMA_DIR" "$APPDIR/app/llm/llama.cpp/build-v100"
fi
if [ -d "$LLAMA_MUSE_DIR" ]; then
  reflink_copy "$LLAMA_MUSE_DIR" "$APPDIR/app/llama-muse/build-v100"
fi
if [ -x "$SD_BIN" ]; then
  mkdir -p "$APPDIR/app/bin"
  cp -a --reflink=auto "$(dirname "$SD_BIN")" "$APPDIR/app/bin"
  chmod +x "$APPDIR/app/bin/"* 2>/dev/null || true
fi

# --- Voice stack: warden-voice + warden-phone + venv + models ---
echo "  bundling voice stack..."
reflink_copy "$SRC/voice" "$APPDIR/app/voice"
rm -rf "$APPDIR/app/voice/logs" "$APPDIR/app/voice/__pycache__" "$APPDIR/app/voice/models/__pycache__"
mkdir -p "$APPDIR/app/warden-phone"
for f in server.py config.toml run.sh README.md; do
  [ -f "$SRC/warden-phone/$f" ] && cp "$SRC/warden-phone/$f" "$APPDIR/app/warden-phone/$f"
done
# Speech models: whisper small.en + Kokoro-82M + vocos-mel cache
mkdir -p "$APPDIR/app/voice-cache/whisper" "$APPDIR/app/voice-cache/huggingface/hub"
[ -f "$HOME/.cache/whisper/small.en.pt" ] && cp "$HOME/.cache/whisper/small.en.pt" "$APPDIR/app/voice-cache/whisper/"
for m in models--hexgrad--Kokoro-82M models--charactr--vocos-mel-24khz; do
  [ -d "$HOME/.cache/huggingface/hub/$m" ] && reflink_copy "$HOME/.cache/huggingface/hub/$m" "$APPDIR/app/voice-cache/huggingface/hub/$m"
done

# --- Bundled host tools (binaries + non-glibc shared libs) ---
copy_libs() {
  ldd "$1" 2>/dev/null | awk '/=> \// {print $3}' | while read -r lib; do
    [ -f "$lib" ] || continue
    local base; base="$(basename "$lib")"
    case "$base" in
      libc.so*|libm.so*|libpthread.so*|libdl.so*|librt.so*|ld-linux*|libresolv.so*|libgcc_s.so*|libstdc++.so*)
        continue;;
    esac
    [ -f "$APPDIR/usr/lib/tools/$base" ] || cp -L "$lib" "$APPDIR/usr/lib/tools/" 2>/dev/null || true
  done
}
bundle_elf() {
  local p="$1" bn="$2"
  cp -L "$p" "$APPDIR/usr/bin/$bn" 2>/dev/null || return 0
  chmod +x "$APPDIR/usr/bin/$bn" 2>/dev/null || true
  copy_libs "$p"
}
bundle_bin() {
  local name="$1" p; p="$(command -v "$name" 2>/dev/null || true)"
  [ -n "$p" ] || return 1
  local real; real="$(readlink -f "$p" 2>/dev/null || echo "$p")"
  [ -x "$real" ] || return 1
  bundle_elf "$real" "$(basename "$name")"
}
# Fetch an Arch package binary when the host lacks it (tmux/ydotool/wtype/grim).
fetch_pkg_bin() {
  local name="$1" pkgdir="$BUILD/pkgcache"
  local pkg; pkg="$(ls /var/cache/pacman/pkg/${name}-[0-9]*.pkg.tar.zst 2>/dev/null | head -1 || true)"
  if [ -z "$pkg" ]; then
    local meta
    meta="$(python3 - "$name" <<'PY'
import sys, json, urllib.request
name = sys.argv[1]
u = 'https://archlinux.org/packages/search/json/?name=' + name
try:
    r = json.load(urllib.request.urlopen(u, timeout=15)).get('results') or []
    print((r[0]['repo'] + '/' + r[0]['filename']) if r else '')
except Exception:
    print('')
PY
)"
    [ -n "$meta" ] || return 1
    mkdir -p "$pkgdir"
    local repo="${meta%%/*}" fn="${meta#*/}"
    pkg="$pkgdir/$fn"
    [ -f "$pkg" ] || curl -fsSL -o "$pkg" "https://geo.mirror.pkgbuild.com/$repo/os/x86_64/$fn" || return 1
  fi
  local ex="$BUILD/pkg/$name"
  rm -rf "$ex"; mkdir -p "$ex"
  if command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$pkg" -C "$ex" || return 1
  else tar --zstd -xf "$pkg" -C "$ex" || return 1; fi
  [ -x "$ex/usr/bin/$name" ] || return 1
  bundle_elf "$ex/usr/bin/$name" "$name"
  # ydotool ships ydotool daemon alongside.
  [ -x "$ex/usr/bin/ydotoold" ] && bundle_elf "$ex/usr/bin/ydotoold" "ydotoold"
  return 0
}
for t in tmux sqlite3 ffmpeg xdotool ydotool wtype grim scrot spectacle wmctrl notify-send rsync jq bash tar zstd; do
  bundle_bin "$t" || fetch_pkg_bin "$t" || echo "  ! tool unavailable: $t"
done

# --- Auto-update from git ---
cp "$SRC/packaging/appimage/warden-update.mjs" "$APPDIR/app/warden-update.mjs"
SHA="$(git ls-remote https://github.com/domdoss/Warden.git refs/heads/main 2>/dev/null | awk '{print $1}' | head -1 || true)"
[ -n "$SHA" ] || SHA="$(curl -fsSL -H 'User-Agent: warden-build' https://api.github.com/repos/domdoss/Warden/commits/main 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("sha",""))' 2>/dev/null || true)"
[ -n "$SHA" ] && echo "$SHA" > "$APPDIR/app/.git-sha"

# --- Desktop entry / icon / AppRun ---
cp "$SRC/packaging/appimage/AppRun" "$APPDIR/AppRun"
chmod +x "$APPDIR/AppRun"
cp "$SRC/packaging/appimage/warden.desktop" "$APPDIR/warden.desktop"
cp "$APPDIR/warden.desktop" "$APPDIR/usr/share/applications/warden.desktop"
for icon in "$SRC/public/icons/icon-512.png" "$SRC/public/icons/icon-192.png" "$SRC/public/og-image.png" "$SRC/public/icons/warden.svg"; do
  [ -f "$icon" ] || continue
  case "$icon" in
    *.png) cp "$icon" "$APPDIR/warden.png"; cp "$icon" "$APPDIR/.DirIcon"; mkdir -p "$APPDIR/usr/share/icons/hicolor/512x512/apps"; cp "$icon" "$APPDIR/usr/share/icons/hicolor/512x512/apps/warden.png"; break;;
    *.svg) cp "$icon" "$APPDIR/warden.svg";;
  esac
done
chmod -R a+rX "$APPDIR"

# --- Build AppImage ---
mkdir -p "$OUT"
ARCH="$(uname -m)"
TOOL="${APPIMAGETOOL:-$BUILD/appimagetool-$ARCH.AppImage}"
if [ ! -x "$TOOL" ]; then
  echo "  downloading appimagetool..."
  curl -fsSL -o "$TOOL" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-$ARCH.AppImage" || true
  chmod +x "$TOOL" 2>/dev/null || true
fi
if [ -x "$TOOL" ]; then
  ARCH="$ARCH" APPIMAGE_EXTRACT_AND_RUN=1 "$TOOL" "$APPDIR" "$OUT/Warden-$ARCH.AppImage"
  echo "==> Built $OUT/Warden-$ARCH.AppImage"
else
  echo "  ! appimagetool unavailable — writing tar.zst fallback"
  tar -C "$BUILD" -caf "$OUT/Warden-$ARCH.AppDir.tar.zst" Warden.AppDir
  echo "==> Built $OUT/Warden-$ARCH.AppDir.tar.zst"
fi
du -sh "$APPDIR" "$OUT"/* 2>/dev/null | tail -3
