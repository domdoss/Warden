#!/usr/bin/env bash
# Build the Warden v1 AppImages from the CURRENT running tree.
#   ./build.sh             -> Warden (host: backend + web dashboard + API)
#   ./build.sh app         -> same
#
# The AppDir is a frozen copy of the working install (dist + node_modules +
# public + training code). Runtime state
# (data/, store/, logs/, groups/) and dev-only weight (trading/, .venvs,
# *.gguf) are excluded. First-run provisioning (MARM, Playwright, Chrome MCP,
# training venv) happens in provision.sh, not here.
set -euo pipefail

REL="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$REL/.." && pwd)"
# AppImage artifacts land in ~/Warden/built/appimage (single built-artifacts
# folder); fall back to the repo-local out/ if $HOME/Warden isn't writable.
if [ -d "$HOME/Warden" ]; then
  OUT="$HOME/Warden/built/appimage"
else
  OUT="$REL/out"
fi
TOOLS="$REL/.tools"
UI="${1:-app}"
mkdir -p "$OUT" "$TOOLS"

if [ -d "$ROOT/.git" ]; then
  VER="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || true)"
fi
# No git (or no commit): fall back to the package.json version, not "dev" — a
# release candidate named "dev" is a lie. Only if both are missing do we degrade.
VER="${VER:-$(node -p "require('$ROOT/package.json').version" 2>/dev/null || echo dev)}"
STAMP="$(date -u +%Y%m%dT%H%MZ)"

rsync_payload() {
  local app="$1"
  mkdir -p "$app"
  rsync -a \
    --exclude '.git' --exclude 'node_modules' --exclude 'dist' --exclude 'src' \
    --exclude 'release' --exclude 'store' --exclude 'data' --exclude 'logs' \
    --exclude 'backups' --exclude 'out' --exclude 'tmp' --exclude 'trading' \
    --exclude 'imagegen/models' --exclude 'groups' --exclude 'groups-main-backup*' \
    --exclude 'home' --exclude 'Notes' --exclude 'plasma' --exclude 'clients' \
    --exclude 'warden-android' --exclude 'warden_app' --exclude 'eyes_ears' \
    --exclude 'voice' --exclude 'images' \
    --exclude 'public/warden.apk' --exclude 'warden.apk' \
    --exclude '*.tar.gz' --exclude '*.zip' --exclude '*.db' --exclude 'store.db*' \
    --exclude 'warden-fixes.zip' --exclude 'patch.zip' \
    --exclude 'heimdall-removal.zip' --exclude 'dockbox-single.zip' \
    --exclude '.venv' --exclude '.aider-venv' --exclude '__pycache__' --exclude '*.pyc' \
    --exclude 'training/.venv' --exclude 'training/*.gguf' --exclude 'training/*.log' \
    --exclude 'training/*-lora*' --exclude 'training/local-bug-pipeline' \
    --exclude 'training/atlasorch-run.log' --exclude 'training/.pytest_cache' \
    --exclude 'training/loop/logs' --exclude 'training/loop/catalogs' \
    --exclude 'training/loop/flags' --exclude 'training/chatbot/logs' \
    --exclude 'unsloth_compiled_cache' --exclude '.dart_tool' --exclude '.gradle' \
    --exclude 'install.sh' --exclude 'install-macos.sh' --exclude 'run.sh' \
    --exclude 'docs' --exclude 'docker' --exclude 'tests' --exclude 'e2e-loop' \
    --exclude 'tools' --exclude 'tsconfig.json' --exclude 'telegram-inbox' \
    --exclude '.claude' --exclude '.github' --exclude '.dockerignore' \
    --exclude '.opencode' --exclude '.pi-edits' --exclude '.venv314-broken' \
    --exclude '/ARTEMIS_NOTES.md' --exclude '/CALENDAR_API_FIX.md' --exclude '/CLAUDE.md' \
    --exclude '/DOCKBOX.md' --exclude '/HA_AGENT_PLAN.md' --exclude '/HERMES_PLAN.md' \
    --exclude '/KONTACT_PLAN.md' --exclude '/MACOS_PORT_PLAN.md' --exclude '/MERCURY_MEMORY.md' \
    --exclude '/NOTES_PLAN.md' --exclude '/OPENCODE_RUNNER.md' --exclude '/PIM_TABS_PLAN.md' \
    --exclude '/ROUTING_PATH_FIX_NOTES.md' --exclude '/essay_latest.md' --exclude '/glm.md' \
    --exclude '/jarvis-audit-test.md' --exclude '/example-ad-copy-and-image-prompts.md' \
    --exclude '/next.md' --exclude '/MANIFEST.txt' --exclude '/dryfire_baseline.txt' \
    --exclude '/patch.patch' --exclude '/mtree-*.mjs' --exclude '/marm-map-exporter.mjs' \
    --exclude '/safe-copy.sh' --exclude '/work.md' --exclude '/to-do.md' --exclude '/voice.md' \
    --exclude '/WIDGET_PLAN.md' --exclude '/SECURITY_DESKTOP_FIXES.md' \
    --exclude 'public/index-old-root.html' --exclude 'public/index.html.bak' \
    --exclude 'public/conn-deploy.zip' \
    --exclude 'scripts/start-alpha-webapp.sh' \
    --exclude 'training/orchatlas-parts' --exclude 'training/seat-tests' --exclude '*.jsonl' \
    --exclude 'README.md' \
    "$ROOT/" "$app/"
  # The Chrome MCP extension zip is excluded by the generic *.zip rule, but the
  # provisioner needs it.
  [ -f "$ROOT/chrome-mcp-server-1.0.0.zip" ] && cp -f "$ROOT/chrome-mcp-server-1.0.0.zip" "$app/"
  # Built backend + production node_modules (native modules stay compiled).
  rsync -a "$ROOT/dist/" "$app/dist/"
  rsync -a "$ROOT/node_modules/" "$app/node_modules/"
  # Playwright is a release dependency (headless browser alongside the Chrome
  # bridge) even though the dev tree does not currently carry it.
  if [ ! -d "$app/node_modules/playwright" ]; then
    ( cd "$app" && npm install --no-save --no-package-lock --ignore-scripts playwright >/dev/null 2>&1 ) \
      || echo "  ! playwright install skipped"
  fi
  if [ -d "$ROOT/container/agent-runner/node_modules" ]; then
    rsync -a "$ROOT/container/agent-runner/node_modules/" "$app/container/agent-runner/node_modules/"
  fi
  cp -f "$REL/provision.sh" "$REL/update-marm.sh" "$REL/AppRun.common" "$REL/onboard.mjs" "$app/"
  cp -f "$REL"/warden-autoupdate-marm.* "$app/"
  chmod +x "$app/provision.sh" "$app/update-marm.sh"
  printf 'version=%s\nbuilt=%s\nui=%s\n' "$VER" "$STAMP" "$UI" > "$app/VERSION"
}

make_appdir() {
  local ui="$1"
  local appdir="$REL/AppDir-$ui"
  rm -rf "$appdir"
  mkdir -p "$appdir/usr/bin" "$appdir/usr/share/warden"
  rsync_payload "$appdir/usr/share/warden"
  # Pin the Node runtime so the native modules match the ABI they were built on.
  cp -f "$(command -v node)" "$appdir/usr/bin/node"
  cp -f "$REL/AppRun.$ui" "$appdir/AppRun"
  chmod +x "$appdir/AppRun"
  cp -f "$REL/warden-$ui.desktop" "$appdir/warden.desktop"
  cp -f "$ROOT/public/icons/icon-512.png" "$appdir/warden.png"
  chmod -R a+rX "$appdir"
  echo "  AppDir ready: $appdir"
}

ensure_appimagetool() {
  if [ ! -x "$TOOLS/appimagetool" ]; then
    echo "  downloading appimagetool…"
    curl -fsSL --retry 3 \
      "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage" \
      -o "$TOOLS/appimagetool"
    chmod +x "$TOOLS/appimagetool"
  fi
  # FUSE is often unavailable; extract the tool and run its AppRun.
  if [ ! -d "$TOOLS/squashfs-root" ]; then
    ( cd "$TOOLS" && ./appimagetool --appimage-extract >/dev/null 2>&1 ) || true
  fi
}

package() {
  local ui="$1"
  local appdir="$REL/AppDir-$ui"
  local out="$OUT/Warden-$VER-x86_64.AppImage"
  ensure_appimagetool
  if [ -x "$TOOLS/squashfs-root/AppRun" ]; then
    ARCH=x86_64 "$TOOLS/squashfs-root/AppRun" "$appdir" "$out"
  else
    ARCH=x86_64 "$TOOLS/appimagetool" "$appdir" "$out"
  fi
  chmod +x "$out"
  echo "  built: $out ($(du -h "$out" | cut -f1))"
}

make_appdir dashboard
package dashboard

# Portable fallback for machines without FUSE.
tar -C "$REL/AppDir-dashboard" -czf "$OUT/Warden-$VER-x86_64.tar.gz" .
echo "  fallback: $OUT/Warden-$VER-x86_64.tar.gz"
