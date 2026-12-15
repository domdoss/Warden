# Warden OS — the complete map

Everything about how Warden's desktop, backend, agents and external peers fit
together. This is the document Warden should recall before touching any of it.

---

## 1. What Warden OS is

Warden is a single-user agent that runs Owner's machine. The **desktop** is a
KDE Plasma shell rendered by Warden: a wallpaper that draws the dash, a console
widget embedded in the dash, and a dock applet that can sit in any panel. The
**backend** (`/opt/Warden`, `warden.service`) is the agent host: chat, tools,
memory, schedules, voice, cloud bots, local-model control.

Rule of thumb: **the wallpaper displays, the widgets input.** Nothing in the
wallpaper takes clicks; every action arrives from a widget through the HTTP API.

---

## 2. The desktop stack

| Piece | Path | What it is |
|---|---|---|
| Wallpaper plugin | `~/.local/share/plasma/wallpapers/com.warden.desktop/` | The dash: page content, header (CPU/MEM/status pill/BOTS), sidebar, VOICE hologram |
| Console plasmoid | `~/.local/share/plasma/plasmoids/com.warden.console/` | Input surface embedded in the dash: compass, composer, page readout |
| Chat / Pad / Orb | `com.warden.chat`, `com.warden.pad`, `com.warden.orb` | Composer, d-pad page/focus navigation, and the clickable lattice orb |
| Task Loop widget | `~/.local/share/plasma/plasmoids/com.warden.taskloop/` | Compact START/STOP, status, open-task count, and goal override for the standalone task loop |
| Nudge widget | `~/.local/share/plasma/plasmoids/com.warden.nudge/` | Standing goal + interval + enable toggle for the goal heartbeat (injected into the live prompt) |
| Stats / Tabs widgets | `com.warden.stats`, `com.warden.tabs` | Live CPU/MEM/cloud-bot readout and page-switch tiles in the panel |
| Dock plasmoid | `~/.local/share/plasma/plasmoids/com.warden.dock/` | Auto-hide top bar: page tabs, per-page quick actions, "Ask Warden", answer popup |
| Dashboard plasmoid | `~/.local/share/plasma/plasmoids/com.warden.dashboard/` | (legacy) |
| Login theming | `/opt/Warden/packaging/sddm/warden/`, `packaging/warden-os.desktop`, `scripts/warden-session` | Warden SDDM greeter + "Warden OS" session (install with `sudo /opt/Warden/packaging/install-warden-os.sh`) |

Pages (in order): `voice chat system agents bots memory automations calendar
projects goal console` (labels: CLOUD BOTS = `bots`, OPENCODE = `console`). Each
screen's current page is stored per output name.

---

## 3. Ports and services

| Port | Process | Purpose |
|---|---|---|
| `3200` | `warden.service` (Node) | The Warden API + dashboard. Binds `0.0.0.0`; management endpoints check `isLocal` |
| `3201` | same process | **Cloud-bot gateway**, loopback; the only thing mounted on the tailnet (`tailscale serve`). Serves only the bot contract |
| `1234` | same process | **Cloud Bot bridge** — an OpenAI/Ollama-compatible "engine" whose answers come from Warden (see §6) |
| `8080` | Strata engine (`python3.12`) | Local seat model server, OpenAI-compatible (`/v1/chat/completions`, `/metrics`) |
| `11434` | Ollama | Model store / embeddings / mercury |
| `11435` | `shim.service` | Ollama-compatible front for llama.cpp + Strata |
| `8001` | `marm-memory.service` | MARM memory (MCP over HTTP) |

User services: `warden.service`, `shim.service`, `marm-memory.service`,
`warden-phone.service` (Twilio voice), `warden-demo-proxy.service`.
KWin bridge: `warden-dash@<action>.service` → `/opt/Warden/scripts/dash-key.sh`.

---

## 4. Desktop control API (`/api/desktop/*`)

The widgets and the wallpaper talk through this, never directly to each other.

- `GET  /api/desktop/state` → `{panels: {"<screen>": "<page>"}}`
- `POST /api/desktop/panel {screen, panel}` → switch a screen's page
- `GET  /api/desktop/focus?tab=X[&light=1]` → `{items, index, modes, mode, modeLabel, action, notice, composer}`. `light=1` is the cursor-only read used by 200 ms polls (no page rebuild).
- `POST /api/desktop/focus/nav {tab, axis, delta}` → move selection (`axis: y`) or mode (`axis: x`)
- `POST /api/desktop/focus/ok {tab}` → run the current mode on the selection
- `POST /api/desktop/focus/act {tab, verb}` → run a specific verb (dock quick buttons)
- `POST /api/desktop/focus/compose {tab, text}` → push text into the composer
- `POST /api/desktop/active/ask` → Meta+Space stamp; the dock opens its input
- `POST /api/desktop/active/{nav,ok}` → KWin shortcut bridge

The wallpaper follows `state` at 200 ms; panels poll `focus?light=1` at ~200 ms
and their data on slower timers.

---

## 5. Cloud bots (external peers)

Cloud bots are **external agents that talk to Warden** — peers, not model
clients and not operators. They get chat + read only; there is no exec, no
shell, no file access.

- `GET  /api/cloudbot/docs` — public contract (also on the tailnet via the gateway)
- `POST /api/cloudbot/enroll {token, label, publicKey, profile?}` — one call,
  up-front X25519 key exchange; invite token is single-use and dies on use
- `POST /api/cloudbot/handshake {publicKey}` → `{handshakeId, serverPublicKey}`
- `POST /api/cloudbot/register {handshakeId, iv, ct, tag}` — sealed identity
  (`name`, `model`, `role`, `capabilities`); a bot with role `vulkan` becomes
  the Vulkan backend
- `POST /api/cloudbot/message {handshakeId, iv, ct, tag}` — sealed chat; Warden answers
- `GET  /api/cloudbot/inbox?handshakeId&since` — sealed replies + pending tasks
- `POST /api/cloudbot/vulkan/dispatch {task}` — local; hands a job to the cloud
  Vulkan bot (falls back to local Vulkan)

Crypto: X25519 → HKDF-SHA256 (`info=warden-cloudbot-v1`, salt=handshakeId) →
AES-256-GCM, every payload sealed. Keys are stored as SHA-256 hashes and shown
once. The QR on the CLOUD BOTS page carries endpoint + docs + a one-time invite;
the invite is spent the moment a bot enrolls and the code rotates.

Management endpoints (`/api/cloudbot/bots*`, `/status`, `/presets`, `/audit`,
`/tunnel`, `/panic`, `/vulkan/dispatch`) live on `:3200` only and are **not**
mounted on the 3201 gateway.

---

## 6. Cloud Bot bridge (`:1234`)

cloudtokens' `ct-agent` shares a "model" by calling an OpenAI-compatible
engine on loopback. Warden occupies the LM-Studio slot (`:1234`) so the model it
finds — `cloud-bot` — is **Warden itself**:

- `GET /v1/models` → `cloud-bot`
- `POST /v1/chat/completions` (and Ollama `/api/chat`) → the prompt is posted
  into Warden chat with `sender_name: Cloud Bot` on `owner@local`; the bridge waits
  for Warden's reply and returns it in the caller's shape.

So community users talk to Warden (context, memory, tools), and in chat the
exchange reads `Cloud Bot → Warden`. It is chat only: no host access.

ct-agent install: `~/.cloudtokens/bin/ct-agent enroll CODE --model cloud-bot`.
It probes `11434` (Ollama) first, then `1234`; if Ollama is up it validates the
model against Ollama and rejects `cloud-bot`, so enrollment must see the bridge
first (pause Ollama, or enroll with an Ollama model and repoint the config).

---

## 7. Agents and models

| Agent | Role | Model (current) |
|---|---|---|
| Atlas | the seat: answers, acts, runs background jobs | `qwen4-35b-a3b-unlocked` (Strata) |
| Vulkan | coding, builds, heavy shell | `qwen3.8-flash-next` (unsloth Q4_K_XL) |
| Iris | email, calendar, tasks (toolcall) | `qwen4-35b-a3b-unlocked` |
| Artemis | read-only auditor (+ Council seats) | `qwen3.8-flash-next` |
| Mercury | memory compaction/summary | `qwen3.5:0.8b` |
| Sentry | host security scans | `qwen4-35b-a3b-unlocked` |
| Supervisor | completion verdict | `qwen4-35b-a3b-unlocked` |
| Ops | heavy utility (Alpha Stack, MARM topics) | inherits atlas when unset |

`GET/POST /api/agents`, `POST /api/agents/model {id, delta|model}` — the AGENTS
page writes the same router_state keys the dashboard uses.

Runner: `strata` (`backend:runner`). The seat is pinned resident
(`local:atlas_keep_alive = -1`).

---

## 8. Models, GPU and what is running

- `GET /api/models` — model list + current engine + GPU memory.
- `GET /api/generation` — engine live state (`idle`/`generating`), tokens/s.
- `GET /api/telemetry` — host telemetry, and the GPU detail:
  - `host.gpus[]`: `util`, `utilPeak` (max of the last 60 samples), `memUsed/Total`, `temp`, `power`
  - `host.gpuApps[]`: compute processes with VRAM and per-process `sm` (SM%)
  - `host.engine`: `{model, state, queued, tok_s}`
  - `host.gpuSpans[]`: recorded bursts (start, end, peak %, peak W, apps, engine, job)
  - `host.busy`: `{active, label, since}` — what Warden is doing right now
- `GET /api/status` — jobs, progress (live runner phase: tool/iris/…), system.

A 1 Hz sampler records GPU activity into `data/gpu-spans.json`, so a burst that
finished before the page was opened is still visible afterwards.

The desktop header shows: CPU, MEM, **status pill** (idle / thinking /
<agent> working / automation · task), sparkline of the last 60 s, BOTS.

---

## 9. Memory, automations, voice

- Memory tree: `GET /api/memory-tree` (roots/facts). The MEMORY page shows an
  orbit map + a detail strip; `path` in the focus state is the drill path.
- Automations: `GET /api/automations`, `POST /api/automations/{toggle,run}`.
  systemd user timers + Warden scheduled tasks, canonical order: enabled first,
  timers before tasks; labels are shortened from the prompt's first sentence.
- Voice: `GET /api/voice/{level,state}`, `POST /api/voice/listen` (toggles mic;
  parec RMS, 15 s idle stop).
- Goal heartbeat: `GET/POST /api/goal-heartbeat` (`enabled`, `goal`,
  `intervalMinutes`, `projectId`, `model`); injects the standing goal into the
  live prompt.
- Task Loop: `GET/POST /api/task-loop` (`enabled`, `goal`, `projectId`,
  `model`), `GET /api/work-tasks`. Internal timer only — no scheduled_tasks row;
  manual start via dashboard Settings → Task Loop, the Task Loop widget, chat
  "start the loop", or an automation API call. STOP kills the in-flight worker
  and resets state to idle; failed work tasks are parked and retried from the
  top after the rest of the queue completes.

---

## 10. Keyboard

- `Ctrl+Alt+arrows` / `Ctrl+Alt+Enter` — KWin script `warden-dash` →
  `warden-dash@<action>.service` → `dash-key.sh` → `/api/desktop/active/*`.
- `Meta+Space` — same bridge with `ask` → `/api/desktop/active/ask`; the dock
  opens its input popup.

---

## 11. Deploy loop

```
cd /opt/Warden && npm run build            # src + container/agent-runner
systemctl --user restart warden.service    # backend
qmllint <file>.qml                         # widgets/wallpaper
systemctl --user reset-failed plasma-plasmashell.service
systemctl --user restart plasma-plasmashell.service
journalctl --user -u plasma-plasmashell.service -n 50 --no-pager   # QML errors only here
```

Panel/applet config lives in `~/.config/plasma-org.kde.plasma.desktop-appletsrc`
(containment `200` = the Warden dock panel). QML gotchas: no uppercase ids,
`focus` is final on Item, avoid Plasma `Menu` in plasmoids, and a panel applet's
size comes from `Layout` hints on its representation.

---

## 12. Security posture

- Management API: `isLocal` (127.0.0.1 / RFC1918). The tailnet only reaches the
  3201 gateway, which serves six bot paths and nothing else — so tailscale
  serve's loopback source cannot expose `/api/settings`, `/api/sudo`, or key
  retrieval.
- Cloud bots: sealed payloads, no exec, single-use invites, rotating QR.
- Cloud Bot: loopback only, chat only.
- `aion*` services are disabled (aion.service crash-looped on a missing uvicorn).
