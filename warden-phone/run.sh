#!/usr/bin/env bash
# Launch Warden Phone using the Warden voice venv (has whisper + kokoro + websockets).
set -euo pipefail
cd "$(dirname "$0")"
exec /opt/Warden/voice/.venv/bin/python server.py
