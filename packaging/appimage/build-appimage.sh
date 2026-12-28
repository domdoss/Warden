#!/usr/bin/env bash
# Build a self-contained Warden Linux AppImage from /opt/Warden.
# Ships the runtime only (Node, Python 3.12, Warden dist/public/node_modules,
# shim + cloud helper, tools, and a bundled Ollama). NO model weights are
# embedded: the first-run wizard downloads the small Ollama models
# (qwen3.5:0.8b, qwen3-embedding:0.6b, granite4.2:3b) and explains how to
# install optional large/visual/voice stacks.
# Host still provides: NVIDIA driver (libcuda) + display/compositor if using GPU.
set -euo pipefail

SRC="${WARDEN_SRC:-/opt/Warden}"
OUT="${WARDEN_DIST:-$SRC/release}"
BUILD="${WARDEN_APPIMAGE_BUILD:-$SRC/build/appimage}"
APPDIR="$BUILD/Warden.AppDir"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
OLLAMA_BIN="${OLLAMA_BIN:-$(command -v ollama || true)}"
OLLAMA_LIBDIR="${OLLAMA_LIBDIR:-}"
PY312_SRC="${PY312_SRC:-$HOME/.local/share/uv/python/cpython-3.12-linux-x86_64-gnu}"

echo "==> Warden source: $SRC"
echo "==> Output: $OUT/Warden-$(uname -m).AppImage"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/lib/ollama" \
  "$APPDIR/app" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/scalable/apps"

# Copy a tree using btrfs reflinks when possible.
reflink_copy() {
  local src="$1" dst="$2"
  [ -e "$src" ] || { echo "  ! missing $src (skipped)"; return 0; }
  mkdir -p "$dst"
  cp -a --reflink=auto "$src/." "$dst/"
}

# --- Node runtime ---
[ -x "$NODE_BIN" ] || { echo "node not found (set NODE_BIN)" >&2; exit 1; }
cp "$NODE_BIN" "$APPDIR/usr/bin/node"
chmod +x "$APPDIR/usr/bin/node"
echo "  node: $("$NODE_BIN" --version)"

# --- Python 3.12 (standalone uv build) used by python3 / cloud helper ---
if [ -d "$PY312_SRC" ]; then
  reflink_copy "$PY312_SRC" "$APPDIR/usr/python312"
  ln -sfn ../python312/bin/python3.12 "$APPDIR/usr/bin/python3"
else
  echo "  ! Python 3.12 source not found at $PY312_SRC" >&2
fi

# --- Ollama runtime (small local models are downloaded on first run) ---
if [ -n "$OLLAMA_BIN" ] && [ -x "$OLLAMA_BIN" ]; then
  echo "  bundling Ollama: $OLLAMA_BIN"
  cp -L "$OLLAMA_BIN" "$APPDIR/usr/bin/ollama"
  chmod +x "$APPDIR/usr/bin/ollama"
  if [ -z "$OLLAMA_LIBDIR" ]; then
    for d in /usr/lib/ollama /usr/local/lib/ollama "$(dirname "$(readlink -f "$OLLAMA_BIN")")/../lib/ollama"; do
      [ -d "$d" ] && { OLLAMA_LIBDIR="$d"; break; }
    done
  fi
  if [ -n "$OLLAMA_LIBDIR" ] && [ -d "$OLLAMA_LIBDIR" ]; then
    echo "  ollama libs: $OLLAMA_LIBDIR"
    rsync -a "$OLLAMA_LIBDIR/" "$APPDIR/usr/lib/ollama/" 2>/dev/null || cp -a "$OLLAMA_LIBDIR/." "$APPDIR/usr/lib/ollama/"
  fi
else
  echo "  ! ollama binary not found (set OLLAMA_BIN)" >&2
fi

# --- OpenCode CLI (provides Bun for the cloud-helper relay) ---
OC_BIN="${OPENCODE_BIN:-$(command -v opencode 2>/dev/null || true)}"
if [ -n "$OC_BIN" ] && [ -x "$(readlink -f "$OC_BIN")" ]; then
  echo "  bundling opencode (cloud helper Bun runtime): $OC_BIN"
  cp -L "$(readlink -f "$OC_BIN")" "$APPDIR/usr/bin/opencode"
  chmod +x "$APPDIR/usr/bin/opencode"
fi

# --- Warden runtime (no models) ---
echo "  copying Warden runtime..."
cd "$SRC"
for f in dist package.json package-lock.json tsconfig.json; do
  [ -e "$f" ] && cp -R "$f" "$APPDIR/app/"
done
mkdir -p "$APPDIR/app/public"
rsync -a --exclude='*.apk' --exclude='*.bak' public/ "$APPDIR/app/public/"
for d in src data/skills data/driving-forces data/mcp-servers.json data/services.json imagegen/generate.sh; do
  [ -e "$d" ] || continue
  mkdir -p "$APPDIR/app/$(dirname "$d")"
  cp -R "$d" "$APPDIR/app/$(dirname "$d")/"
done
# shim + cloud helper relay (small texts) + helper scripts
mkdir -p "$APPDIR/app/llm/bin"
for f in llm/bin/shim.py llm/bin/opencode_fetch.js; do
  [ -f "$f" ] && cp "$f" "$APPDIR/app/llm/bin/"
done
[ -d scripts ] && rsync -a --exclude='.venv-face' scripts/ "$APPDIR/app/scripts/"
# voice app code only (venv + models are optional downloads)
if [ -d voice ]; then
  rsync -a --exclude='.venv' --exclude='models' --exclude='logs' --exclude='__pycache__' voice/ "$APPDIR/app/voice/"
fi
if [ -d node_modules ]; then
  echo "  copying node_modules..."
  cp -a --reflink=auto node_modules "$APPDIR/app/"
  rm -rf "$APPDIR/app/node_modules/.cache"
fi
if [ -d container/agent-runner ]; then
  mkdir -p "$APPDIR/app/container/agent-runner"
  for d in src dist tsconfig.json package.json; do
    [ -e "container/agent-runner/$d" ] && cp -R "container/agent-runner/$d" "$APPDIR/app/container/agent-runner/"
  done
  [ -d container/agent-runner/node_modules ] && cp -a --reflink=auto container/agent-runner/node_modules "$APPDIR/app/container/agent-runner/"
fi

# --- Bundled host tools (binaries + non-glibc shared libs) ---
mkdir -p "$APPDIR/usr/lib/tools"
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
