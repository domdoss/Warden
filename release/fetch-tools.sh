#!/usr/bin/env bash
# Bundle self-contained runtime tools into an app dir's bin/ (+ lib/ for npm):
#   tailscale + tailscaled  → private mesh (Serve; one-time sudo at first run)
#   uv                      → MARM install without system pip/uv
#   npm + npx               → Chrome MCP install without system npm
#
# Best-effort: each fetch is independent; a failed download just leaves that
# tool out (Warden still runs, that feature degrades gracefully).
#
# Usage: fetch-tools.sh <appdir>
set -euo pipefail
APP="${1:?usage: fetch-tools.sh <appdir>}"
REL="$(cd "$(dirname "$0")" && pwd)"
TOOLS="$REL/.tools"
mkdir -p "$APP/bin" "$TOOLS"

# ── tailscale ────────────────────────────────────────────────────────────
if [ ! -x "$APP/bin/tailscale" ]; then
  tsver="${TAILSCALE_VERSION:-1.78.1}"
  tstgz="$TOOLS/tailscale_${tsver}_amd64.tgz"
  [ -f "$tstgz" ] || curl -fsSL --retry 3 "https://pkgs.tailscale.com/stable/tailscale_${tsver}_amd64.tgz" -o "$tstgz" 2>/dev/null || true
  if [ -f "$tstgz" ]; then
    tar -xzf "$tstgz" -C "$TOOLS" 2>/dev/null || true
    tsdir="$(ls -d "$TOOLS"/tailscale_*_amd64 2>/dev/null | head -1)"
    if [ -n "$tsdir" ]; then
      cp -f "$tsdir/tailscale" "$tsdir/tailscaled" "$APP/bin/" 2>/dev/null || true
      chmod +x "$APP/bin/tailscale" "$APP/bin/tailscaled" 2>/dev/null || true
    fi
  fi
fi

# ── uv ───────────────────────────────────────────────────────────────────
if [ ! -x "$APP/bin/uv" ]; then
  uvtgz="$TOOLS/uv-x86_64.tar.gz"
  [ -f "$uvtgz" ] || curl -fsSL --retry 3 "https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz" -o "$uvtgz" 2>/dev/null || true
  if [ -f "$uvtgz" ]; then
    tar -xzf "$uvtgz" -C "$TOOLS" 2>/dev/null || true
    uvbin="$(find "$TOOLS" -type f -name uv 2>/dev/null | head -1)"
    if [ -n "$uvbin" ]; then cp -f "$uvbin" "$APP/bin/uv" 2>/dev/null || true; chmod +x "$APP/bin/uv" 2>/dev/null || true; fi
  fi
fi

# ── npm + npx (official self-contained tarball) ──────────────────────────
if [ ! -x "$APP/bin/npm" ]; then
  npmver="${NPM_VERSION:-$(npm --version 2>/dev/null || echo 11.5.2)}"
  npmtgz="$TOOLS/npm-${npmver}.tgz"
  [ -f "$npmtgz" ] || curl -fsSL --retry 3 "https://registry.npmjs.org/npm/-/npm-${npmver}.tgz" -o "$npmtgz" 2>/dev/null || true
  if [ -f "$npmtgz" ]; then
    rm -rf "$APP/lib/node_modules/npm"
    mkdir -p "$APP/lib/node_modules/npm"
    tar -xzf "$npmtgz" -C "$APP/lib/node_modules/npm" --strip-components=1 2>/dev/null || true
    printf '#!/bin/sh\nexec node "$(dirname "$0")/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n' > "$APP/bin/npm"
    printf '#!/bin/sh\nexec node "$(dirname "$0")/../lib/node_modules/npm/bin/npx-cli.js" "$@"\n' > "$APP/bin/npx"
    chmod +x "$APP/bin/npm" "$APP/bin/npx" 2>/dev/null || true
  fi
fi

# ── sd-cli (stable-diffusion.cpp) — Vulkan build so image gen works out of box ──
if [ ! -x "$APP/bin/sd-cli" ]; then
  sdzip="$TOOLS/sd-cli-vulkan.zip"
  [ -f "$sdzip" ] || curl -fsSL --retry 3 "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1024-77b72a2/sd-master-77b72a2-bin-Linux-Ubuntu-24.04-x86_64-vulkan.zip" -o "$sdzip" 2>/dev/null || true
  if [ -f "$sdzip" ]; then
    rm -rf "$TOOLS/sd-extract"; mkdir -p "$TOOLS/sd-extract" "$APP/lib"
    unzip -oq "$sdzip" -d "$TOOLS/sd-extract" 2>/dev/null || true
    sdcli="$(find "$TOOLS/sd-extract" -type f -name sd-cli 2>/dev/null | head -1)"
    if [ -n "$sdcli" ]; then
      cp -f "$sdcli" "$APP/bin/sd-cli.real" 2>/dev/null || true
      chmod +x "$APP/bin/sd-cli.real" 2>/dev/null || true
      cp -f "$TOOLS/sd-extract"/*.so* "$APP/lib/" 2>/dev/null || true
      printf '#!/bin/sh\nd="$(dirname "$0")"\nexport LD_LIBRARY_PATH="$d/../lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\nexec "$d/sd-cli.real" "$@"\n' > "$APP/bin/sd-cli"
      chmod +x "$APP/bin/sd-cli" 2>/dev/null || true
    fi
  fi
fi

chmod -R a+rX "$APP/bin" 2>/dev/null || true
echo "  fetch-tools: $(ls "$APP/bin" 2>/dev/null | tr '\n' ' ')"
