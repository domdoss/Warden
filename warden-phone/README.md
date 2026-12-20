# Warden Phone

A fully-local phone line: people call a Twilio number and talk to **Warden**, your
local AI assistant. Everything — speech recognition, the brain, and the voice —
runs on this machine. No per-minute cloud voice cost.

```
   caller ──▶ Twilio number ──(wss Media Streams)──▶ this server
                                                      │  8 kHz μ-law audio
                                                      ▼
                                              local Whisper (STT)
                                                      │ text
                                                      ▼
                                              Warden brain (Dockbox :3200)
                                                      │ reply text
                                                      ▼
                                              local Kokoro (TTS)
                                                      │ audio back
                                                      ▼
   caller ◀────────────────────────────────── Twilio
```

## Requirements (already present on this box)

- `/opt/Warden/voice/.venv` — Python 3.12 with `whisper`, `kokoro`, `soundfile`,
  `numpy`, `httpx`, `httpx_sse`, and now `websockets`.
- Whisper model cached at `~/.cache/whisper/base.pt`.
- The Warden brain running at `http://127.0.0.1:3200` (`/opt/Warden/dist/index.js`).
- A Tailscale Funnel exposing the machine publicly.

## Run

```bash
cd /opt/Warden/bessy/warden-phone
./run.sh                    # or: /opt/Warden/voice/.venv/bin/python server.py
```

On boot it prints:

```
[server] Warden Phone listening on 127.0.0.1:8771
[server] stream   wss://<tailscale-host>:8447/stream
[server] twiml    wss://<tailscale-host>:8447/twiml
```

## Expose publicly (one-time)

The server binds to `127.0.0.1:8771`. Point a public Tailscale Funnel port at it:

```bash
tailscale serve  --bg --https=8447 http://127.0.0.1:8771
tailscale funnel --bg 8447
```

Now `wss://<tailscale-host>:8447/stream` is reachable from Twilio.

## Wire Twilio

1. In the Twilio console, buy a number (or use an existing one).
2. On that number, set **"A call comes in" → Webhook → POST** to:

   ```
   https://<tailscale-host>:8447/twiml
   ```

   (The server returns the `<Connect><Stream>` TwiML itself; you don't need a
   TwiML Bin. If you prefer a TwiML Bin, its contents are below.)

3. Call the number. The phone answers with the greeting and the loop runs.

### TwiML Bin alternative

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://<tailscale-host>:8447/stream" />
  </Connect>
</Response>
```

## Config (`config.toml`)

| Key | Meaning |
|---|---|
| `server.port` | local bind port (funnel proxies to it) |
| `public.base` | public `wss://` URL Twilio reaches |
| `brain.url` / `brain.jid` | Warden server + chat the calls land in |
| `stt.model` | `base` (default) or `tiny.en` (lower latency) |
| `tts.voice` | Kokoro voice (currently `bm_george`) |
| `call.greeting` | what the number answers with |
| `call.silence_seconds` / `silence_rms` | end-of-turn detection |

The brain model is **not** set here on purpose — it uses whatever the Warden
server already has configured (out of scope for this service).

## Known limits (v1)

- **No barge-in.** Caller audio is ignored while Warden is replying; speak after
  the prompt finishes.
- **One line at a time.** A single SSE reply queue; concurrent calls would
  interleave replies. Fine for a personal line, not for a call centre.
- **Turn-based STT.** Audio is transcribed after a ~0.9 s pause, not streamed
  word-by-word.
- The Warden brain's tool loop can take a few seconds; the phone waits up to
  `reply_timeout` (90 s) before saying it's still thinking.

## Stop

Ctrl-C on `run.sh`, or `pkill -f "python server.py"`.
