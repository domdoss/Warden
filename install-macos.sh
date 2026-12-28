#!/usr/bin/env bash
# Warden — macOS (Apple Silicon) installer.
# Installs Homebrew deps, builds the Node host + agent-runner, writes the
# LaunchAgents, and starts Warden. Run from the repo root.
set -euo pipefail

[ "$(uname -s)" = "Darwin" ] || { echo "This installer is for macOS." >&2; exit 1; }
[ -f package.json ] || { echo "Run from the Warden repo root." >&2; exit 1; }
REPO="$(pwd)"
SUPPORT="$HOME/Library/Application Support/Warden"
UID_NUM="$(id -u)"

ok()   { echo "  ✓ $1"; }
warn() { echo "  ! $1"; }
die()  { echo "  ✗ $1" >&2; exit 1; }

echo ""
echo "  Warden · macOS install"
echo "  ----------------------"

# 1. Homebrew
if ! command -v brew >/dev/null 2>&1; then
  echo "  Installing Homebrew..."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  [ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
fi
BREW_PREFIX="$(brew --prefix)"
ok "Homebrew at $BREW_PREFIX"

# 2. System deps
brew install node tmux sqlite poppler cliclick terminal-notifier ffmpeg cmake ninja uv >/dev/null
NODE_MAJOR="$(node -e 'console.log(process.versions.node.split(".")[0])')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node >= 20 required (found $(node -v))."
ok "node $(node -v) + tools"

# 3. Build (agent-runner before host tsc — host imports dist/agent-runner)
export HUSKY=0
echo "  → npm ci (root)..."
npm ci --include=dev --loglevel=warn || npm install --include=dev --loglevel=warn
echo "  → npm ci (agent-runner)..."
( cd container/agent-runner && (npm ci --include=dev --loglevel=warn || npm install --include=dev --loglevel=warn) )
npm run build:agent-runner
npx tsc --noEmit
npx tsc
ok "Built dist/ + agent-runner"

# 4. Support dir (same cwd the .app uses) + data/env
mkdir -p "$SUPPORT/logs" "$SUPPORT/data/env" "$SUPPORT/store" "$SUPPORT/groups" "$SUPPORT/workspace"
# Seed packaged default data (services manifest etc.) without overwriting user data.
for f in "$REPO"/data/*; do
  [ -f "$f" ] || continue
  b="$(basename "$f")"
  [ -e "$SUPPORT/data/$b" ] || cp "$f" "$SUPPORT/data/$b"
done
for name in dist public node_modules package.json package-lock.json .opencode llm scripts src; do
  [ -e "$REPO/$name" ] || continue
  rm -f "$SUPPORT/$name"
  ln -s "$REPO/$name" "$SUPPORT/$name"
done
if [ ! -f "$SUPPORT/data/env/env" ]; then
  cat > "$SUPPORT/data/env/env" <<EOF
ASSISTANT_NAME=Warden
WORKSPACE_ROOT=$SUPPORT/workspace
OLLAMA_URL=http://127.0.0.1:11434
SHIM_PORT=11435
STATUS_PORT=3200
BIND_HOST=127.0.0.1
DESKTOP_CONTROL_ENABLED=true
EOF
  warn "Created $SUPPORT/data/env/env — set model/credentials as needed."
else
  ok "data/env/env present"
fi

# 5. LaunchAgents
PLISTS="$HOME/Library/LaunchAgents"
mkdir -p "$PLISTS"
LOGDIR="$SUPPORT/logs"
write_plist() { # label program args-xml workdir
  local label="$1" prog="$2" args="$3" wd="$4"
  cat > "$PLISTS/${label}.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${prog}</string>
    ${args}
  </array>
  <key>WorkingDirectory</key><string>${wd}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${BREW_PREFIX}/bin:${BREW_PREFIX}/sbin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>CLOUD_BOT_GATEWAY_PORT</key><string>${GW_PORT:-3201}</string>
  </dict>
  <key>StandardOutPath</key><string>${LOGDIR}/${label}.log</string>
  <key>StandardErrorPath</key><string>${LOGDIR}/${label}.error.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/${UID_NUM}/${label}" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${UID_NUM}" "$PLISTS/${label}.plist" 2>/dev/null \
    || launchctl load -w "$PLISTS/${label}.plist"
}

GW_PORT=3201
if lsof -nP -iTCP:3201 -sTCP:LISTEN >/dev/null 2>&1; then GW_PORT=3211; fi
sed -i '' "s|__GW_PORT__|${GW_PORT}|" "$PLISTS/com.warden.warden.plist" 2>/dev/null || true
NODE_BIN="$(command -v node)"
write_plist "com.warden.warden" "$NODE_BIN" "<string>$REPO/dist/index.js</string>" "$SUPPORT"
ok "LaunchAgent com.warden.warden"

if [ -x "$HOME/.local/bin/marm-memory" ]; then
  mkdir -p "$HOME/.local/share/warden"
  write_plist "com.warden.marm-memory" "$HOME/.local/bin/marm-memory" "<string>http</string><string>--profile</string><string>trusted</string>" "$HOME"
  ok "LaunchAgent com.warden.marm-memory"
  # MARM Console web UI (loopback :8002) — the dashboard MARM tab embeds it.
  write_plist "com.paramdhaliwal.marm-console" "$HOME/.local/bin/marm-memory" "<string>console</string><string>--no-open</string><string>--foreground</string>" "$HOME"
  ok "LaunchAgent com.paramdhaliwal.marm-console"
fi

if [ -f "$REPO/voice/warden_voice.py" ] && [ -x "$REPO/voice/.venv/bin/python" ]; then
  write_plist "com.warden.voice" "$REPO/voice/.venv/bin/python" "<string>-u</string><string>${REPO}/voice/warden_voice.py</string>" "$REPO/voice"
  ok "LaunchAgent com.warden.voice"
fi

# 6. Health
sleep 3
if curl -sf -o /dev/null "http://127.0.0.1:${STATUS_PORT:-3200}/api/status"; then
  ok "Warden is up — http://localhost:${STATUS_PORT:-3200}"
else
  warn "Service loaded but health check failed — see $LOGDIR/com.warden.warden.error.log"
fi

cat <<EOF

Done.
  Restart: launchctl kickstart -k gui/${UID_NUM}/com.warden.warden
  Stop:    launchctl bootout gui/${UID_NUM}/com.warden.warden

Local inference: install Ollama (https://ollama.com) and pull a model;
Warden on macOS talks to Ollama directly (no shim/llama.cpp).

Grant Accessibility + Screen Recording to '${NODE_BIN}' in
System Settings → Privacy & Security for desktop control/screenshots.
EOF
