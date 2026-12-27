# Warden macOS .app wrapper — brief

Repo state: `domdoss/Warden`, branch `macos` (separate from Linux `main`; live `/opt/Warden` untouched).
Warden is a Node/TS service: `dist/index.js` runs the HTTP dashboard/API (`STATUS_PORT` 3200, `BIND_HOST`),
serves `public/` (HTML/JS dashboard + SSE), and spawns `dist/agent-runner/index.js` for agents/tools.
`install-macos.sh` currently only writes launchd LaunchAgents and starts `node dist/index.js` — no GUI wrapper.

## Wrapper plan: small Swift WKWebView `.app` (no Electron/Tauri needed)
- Resolve `node` (`/opt/homebrew/bin/node`, `/usr/local/bin/node`, `command -v`).
- Spawn `node dist/index.js` with cwd = app resources/repo, env:
  `STATUS_PORT=3200`, `BIND_HOST=127.0.0.1`, `WORKSPACE_ROOT` (create if absent),
  `OLLAMA_URL=http://127.0.0.1:11434`, `SHIM_PORT=11435`.
- Poll `http://127.0.0.1:3200/api/status` until 200, load `http://127.0.0.1:3200` in WKWebView.
- Menu bar item: show/restart/quit. On quit terminate the child.
- Avoid running alongside the launchd service (if port 3200 already listens, attach instead).

## Bundle contents
`dist/`, `dist/agent-runner`, `public/`, `package.json`, production `node_modules`.
Keep the shim for the model split: `llm/bin/shim.py` on `:11435` fronting Strata Metal (`:8080`, large models)
and Ollama (`:11434`, small models). No llama.cpp / llama-swap / CUDA.

## CI / signing
`.github/workflows/macos.yml` already builds on `macos-15` and packages via `hdiutil`.
Swap the app-assembly step for the Swift `.app`; optionally `codesign --deep --force --sign -`
(or Developer ID) + `hdiutil`. Unsigned DMG works with right-click Open.

## Do not touch
`/opt/Warden`, the running Linux services, or `main` branch.
