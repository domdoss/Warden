# Warden — macOS port (Apple Silicon)

Separate macOS branch. Linux `/opt/Warden` is untouched.

- Runtime: Node host (`dist/index.js`) + agent-runner; local inference via Ollama (Metal). No shim/llama.cpp/Strata/CUDA.
- Services: launchd LaunchAgents (`com.warden.warden`, `com.warden.marm-memory`, `com.warden.voice`).
- Desktop control: cliclick / screencapture / osascript. Notifications: osascript. Clipboard/open: pbcopy/pbpaste/open.
- Calendar: Apple Calendar.app via JXA (`src/providers/apple.ts`).
- Image/video: stable-diffusion.cpp Metal build (`build-metal/bin/sd-cli`).
- Build: `bash install-macos.sh` or GitHub Actions (`.github/workflows/macos.yml`) → `Warden.dmg` artifact.
