#!/usr/bin/env python3
"""Warden Phone — a fully-local Twilio voice + SMS agent.

Voice: Twilio Media Streams (bidirectional audio over WebSocket).
SMS:   Twilio webhook (POST) -> brain reply -> TwiML <Message>.

    caller ──▶ Twilio number ──▶ this server (aiohttp, one port)
        audio (8 kHz μ-law) ─▶ local Whisper STT ─▶ Warden brain ─▶ Kokoro TTS
        SMS text ─▶ Warden brain ─▶ TwiML reply

Run with the Warden voice venv:
    /opt/Warden/voice/.venv/bin/python server.py
"""

from __future__ import annotations

import asyncio
import audioop
import base64
import json
import os
import re
import secrets
import tempfile
import threading
import warnings
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

warnings.filterwarnings("ignore", category=DeprecationWarning)

import numpy as np  # noqa: E402
from aiohttp import web, WSMsgType  # noqa: E402

CFG_PATH = Path(__file__).resolve().parent / "config.toml"

# --------------------------------------------------------------------------- #
# Config (tiny hand-rolled TOML reader — nothing exotic in config.toml)
# --------------------------------------------------------------------------- #

def _load_config() -> dict:
    cfg: dict = {}
    section = ""
    for raw in CFG_PATH.read_text().splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            cfg.setdefault(section, {})
            continue
        if "=" in line and section:
            k, _, v = line.partition("=")
            cfg[section][k.strip()] = v.strip().strip('"').strip("'")
    return cfg


CFG = _load_config()
SRV = CFG["server"]
PUB = CFG["public"]


def _resolve_public_base() -> str:
    """Resolve the public base URL from the current Tailscale tunnel instead of
    hardcoding a machine name. If [public].base is empty, use this node's
    MagicDNS name; prefer a serve/funnel route that proxies to this server."""
    import subprocess
    raw = str(PUB.get("base") or "").strip().rstrip("/")
    if raw and raw.lower() != "auto":
        return raw
    dns = ""
    try:
        out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, timeout=5).stdout
        dns = str((json.loads(out).get("Self") or {}).get("DNSName") or "").rstrip(".")
    except Exception:
        pass
    if not dns:
        return raw
    port = int(SRV.get("port") or 8771)
    try:
        sj = json.loads(subprocess.run(["tailscale", "serve", "status", "--json"], capture_output=True, text=True, timeout=5).stdout)
        for hostport, web in (sj.get("Web") or {}).items():
            if not str(hostport).startswith(dns + ":"):
                continue
            for handler in ((web or {}).get("Handlers") or {}).values():
                proxy = str((handler or {}).get("Proxy") or "").rstrip("/")
                if proxy.endswith(f":{port}"):
                    return "wss://" + str(hostport)
    except Exception:
        pass
    pub_port = str(PUB.get("port") or "10000").strip()
    return f"wss://{dns}:{pub_port}"


PUB["base"] = _resolve_public_base()
BRAIN = CFG["brain"]
STT = CFG["stt"]
TTS = CFG["tts"]
CALL = CFG["call"]
AUTH = CFG["auth"]

SECRET = AUTH["secret"]
AUTH_REJECT = AUTH.get("reject", "")
OWNER_NUMBERS = {
    re.sub(r"\D", "", n)
    for n in AUTH.get("owner_numbers", "").split(",")
    if n.strip()
}

STREAM_BASE = f"{PUB['base']}{SRV['stream_path']}"
STREAM_URL = f"{STREAM_BASE}?token={SECRET}"  # (informational only — Twilio strips query strings)
HOST = SRV["host"]
PORT = int(SRV["port"])
GREETING = CALL["greeting"]
SILENCE_S = float(CALL["silence_seconds"])
SILENCE_RMS = int(CALL["silence_rms"])
MAX_TURN_S = float(CALL["max_turn_seconds"])
REPLY_TIMEOUT = float(CALL["reply_timeout"])


def _strip(text: str) -> str:
    text = re.sub(r"!?\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[.*?\]", "", text)
    return re.sub(r"[ \t]+", " ", text).strip()


def _digits(value: str) -> str:
    return re.sub(r"\D", "", value or "")


def _is_owner(number: str) -> bool:
    digits = _digits(number)
    return bool(digits) and digits in OWNER_NUMBERS


# --------------------------------------------------------------------------- #
# STT / TTS / Brain (loaded once, reused across calls)
# --------------------------------------------------------------------------- #

class _STT:
    def __init__(self, model: str, device: str, language: str):
        import whisper
        self._lang = language or None
        print(f"[stt] loading whisper '{model}' on {device} ...", flush=True)
        self._model = whisper.load_model(model, device=device or "cpu")
        # One model, one lock: the phone stream and HTTP transcription requests
        # both use this resident model; openai-whisper is not thread-safe.
        self._lock = threading.Lock()
        print("[stt] ready", flush=True)

    def transcribe_pcm16_8k(self, pcm8k: bytes) -> str:
        pcm16k, _ = audioop.ratecv(pcm8k, 2, 1, 8000, 16000, None)
        audio = np.frombuffer(pcm16k, dtype=np.int16).astype(np.float32) / 32768.0
        with self._lock:
            res = self._model.transcribe(
                audio,
                language=self._lang,
                temperature=0.0,                  # greedy decode — kills repeat/loop hallucination
                condition_on_previous_text=False,  # don't condition on prior output (prevents loops)
                no_speech_threshold=0.6,
            )
        return (res.get("text") or "").strip()

    # Used by POST /v1/audio/transcriptions (the Warden whisper-server face).
    # Reuses the model already resident on the V100 — no second load.
    def transcribe_file(self, path: str, language: str | None = None, with_segments: bool = False):
        with self._lock:
            res = self._model.transcribe(
                path,
                language=language or self._lang,
                temperature=0.0,
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
            )
        if with_segments:
            return {"text": (res.get("text") or "").strip(),
                    "segments": [{"start": s["start"], "end": s["end"], "text": s["text"]} for s in res.get("segments", [])]}
        return (res.get("text") or "").strip()


class _TTS:
    def __init__(self, voice: str, speed: float, device: str = "cuda"):
        from kokoro import KPipeline
        print(f"[tts] loading kokoro voice={voice} on {device} ...", flush=True)
        try:
            self._pipeline = KPipeline(lang_code="a", device=device)
        except Exception as e:
            print(f"[tts] {device} failed ({e}); falling back to cpu", flush=True)
            self._pipeline = KPipeline(lang_code="a", device="cpu")
        self._voice = voice
        self._speed = speed
        for _, _, _ in self._pipeline("Warmup.", voice=voice, speed=speed):
            pass
        print("[tts] ready", flush=True)

    def synth_ulaw(self, text: str) -> bytes:
        text = (text or "").strip()
        if not text:
            return b""
        segs = [a for _, _, a in self._pipeline(text, voice=self._voice, speed=self._speed)]
        if not segs:
            return b""
        audio24k = np.concatenate(segs)
        n = int(round(len(audio24k) * 8000 / 24000))
        audio8k = np.interp(np.linspace(0, len(audio24k), n, endpoint=False),
                            np.arange(len(audio24k)), audio24k).astype(np.float32)
        pcm = (np.clip(audio8k, -1.0, 1.0) * 32767).astype(np.int16).tobytes()
        return audioop.lin2ulaw(pcm, 2)


class _Brain:
    def __init__(self, url: str, jid: str, model: str):
        import httpx
        self._url = url.rstrip("/")
        self._jid = jid
        self._model = model or None
        self._http = httpx.AsyncClient(base_url=self._url, timeout=30.0)
        self._replies: asyncio.Queue[str] = asyncio.Queue()
        self._sse_task: asyncio.Task | None = None

    async def start(self) -> None:
        import httpx
        from httpx_sse import aconnect_sse

        async def loop():
            while True:
                try:
                    async with aconnect_sse(self._http, "GET", "/api/notifications",
                                            timeout=httpx.Timeout(connect=10.0, read=60.0, write=10.0, pool=10.0)) as src:
                        async for ev in src.aiter_sse():
                            self._handle(ev.data or "")
                except Exception as e:
                    print(f"[brain] SSE disconnected: {e}; reconnecting", flush=True)
                    await asyncio.sleep(2.0)
        self._sse_task = asyncio.create_task(loop())

    def _handle(self, raw: str) -> None:
        try:
            ev = json.loads(raw)
        except json.JSONDecodeError:
            return
        et = (ev.get("type") or "").lower()
        if et not in ("chat_complete", "done", "turn_end", "complete", "agent_done"):
            return
        msg = (ev.get("message") or "").strip()
        if msg:
            self._replies.put_nowait(_strip(msg))

    async def ask(self, text: str) -> str:
        body = {"text": text, "jid": self._jid}
        if self._model:
            body["model"] = self._model
        r = await self._http.post("/api/messages", json=body)
        r.raise_for_status()
        try:
            return await asyncio.wait_for(self._replies.get(), timeout=REPLY_TIMEOUT)
        except asyncio.TimeoutError:
            return "I'm still thinking — give me a moment."

    async def aclose(self) -> None:
        if self._sse_task:
            self._sse_task.cancel()
        await self._http.aclose()


# --------------------------------------------------------------------------- #
# TwiML
# --------------------------------------------------------------------------- #

def _twiml(from_num: str) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<Response>\n"
        "  <Connect>\n"
        f'    <Stream url="{STREAM_BASE}">\n'
        f'      <Parameter name="token" value="{xml_escape(SECRET)}" />\n'
        f'      <Parameter name="from" value="{xml_escape(from_num)}" />\n'
        "    </Stream>\n"
        "  </Connect>\n"
        "</Response>\n"
    )


def _token_ok(request) -> bool:
    return secrets.compare_digest(request.query.get("token", ""), SECRET)


# --------------------------------------------------------------------------- #
# HTTP handlers
# --------------------------------------------------------------------------- #

async def health(request):
    return web.Response(text="ok\n")


async def twiml(request):
    if not _token_ok(request):
        return web.Response(status=403, text="forbidden\n")
    from_num = ""
    try:
        data = await request.post()
        from_num = (data.get("From") or "").strip()
    except Exception:
        pass
    return web.Response(text=_twiml(from_num), content_type="application/xml")


async def sms(request):
    if not _token_ok(request):
        return web.Response(status=403, text="forbidden\n")
    data = await request.post()
    body = (data.get("Body") or "").strip()
    from_num = (data.get("From") or "").strip()
    if not body:
        reply = "Say something and I'll answer."
    else:
        brain: _Brain = request.app["brain"]
        print(f"[sms] {from_num}: {body!r}", flush=True)
        reply = await brain.ask(body)
        print(f"[sms] reply: {reply!r}", flush=True)
    twiml = f'<Response><Message>{xml_escape(reply)}</Message></Response>'
    return web.Response(text=twiml, content_type="application/xml")


async def transcriptions(request):
    """OpenAI-compatible POST /v1/audio/transcriptions.

    Warden's transcription path (src/transcription.ts) posts multipart audio
    here; it reuses the Whisper model already resident on the V100, so no
    second model is ever loaded. Returns {"text": ...}.
    """
    stt: _STT = request.app["stt"]
    filename = "audio.wav"
    language = None
    extra_parts: list[tuple[str, bytes]] = []
    data = b""
    try:
        reader = await request.multipart()
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "file":
                filename = part.filename or filename
                data = await part.read()
            elif part.name == "language":
                language = (await part.text()).strip() or None
            elif part.name in ("response_format", "timestamp_granularities"):
                extra_parts.append((part.name, await part.read()))
            else:
                await part.read()  # drain model/etc.
    except Exception as e:
        return web.json_response({"error": f"bad multipart: {e}"}, status=400)

    if not data:
        return web.json_response({"error": "file required"}, status=400)

    suffix = os.path.splitext(filename)[1] or ".wav"
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        want_segments = any(n == "response_format" and v == b"verbose_json" for n, v in extra_parts) or \
                        any(n == "timestamp_granularities" for n, v in extra_parts)
        text = await asyncio.to_thread(stt.transcribe_file, tmp_path, language, want_segments)
    except Exception as e:
        print(f"[stt] transcription failed: {type(e).__name__}: {e}", flush=True)
        return web.json_response({"error": str(e)}, status=500)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    if isinstance(text, dict):
        print(f"[stt] {filename} ({len(data)} bytes) -> verbose_json with {len(text['segments'])} segments", flush=True)
        return web.json_response(text)
    print(f"[stt] {filename} ({len(data)} bytes) -> {text[:80]!r}", flush=True)
    return web.json_response({"text": text})


async def models(request):
    """The resident STT model, so OpenAI clients can discover it."""
    return web.json_response({
        "object": "list",
        "data": [{"id": STT["model"], "object": "model", "owned_by": "warden"}],
    })


# --------------------------------------------------------------------------- #
# Call state — one per connected Twilio stream
# --------------------------------------------------------------------------- #

class Call:
    def __init__(self, ws, stt: _STT, tts: _TTS, brain: _Brain):
        self.ws = ws
        self.stt = stt
        self.tts = tts
        self.brain = brain
        self.stream_sid: str | None = None
        self.turn_buf = bytearray()
        self.silence_ms = 0.0
        self.spoke = False
        self.busy = False
        self.state = "closed"
        self.from_num = ""
        self._turn_task: asyncio.Task | None = None

    def on_media(self, payload_b64: str, track: str = "inbound") -> None:
        if self.busy:
            return  # ignore caller audio while the server is replying (no barge-in)
        try:
            ulaw = base64.b64decode(payload_b64)
        except Exception:
            return
        pcm16 = audioop.ulaw2lin(ulaw, 2)
        rms = audioop.rms(pcm16, 2)
        self.turn_buf.extend(pcm16)
        chunk_ms = len(ulaw) / 8.0
        if rms > SILENCE_RMS:
            self.spoke = True
            self.silence_ms = 0.0
        else:
            self.silence_ms += chunk_ms
        dur = len(self.turn_buf) / 2 / 8000.0
        if self.spoke and (self.silence_ms / 1000.0 >= SILENCE_S or dur >= MAX_TURN_S):
            self._finish_turn()

    def _finish_turn(self) -> None:
        if self.busy or not self.turn_buf or not self.spoke:
            return
        self.busy = True
        self._turn_task = asyncio.create_task(self._handle_turn(bytes(self.turn_buf)))
        self.turn_buf.clear()
        self.silence_ms = 0.0
        self.spoke = False

    async def _handle_turn(self, pcm8k: bytes) -> None:
        try:
            text = await asyncio.to_thread(self.stt.transcribe_pcm16_8k, pcm8k)
            print(f"[call] heard ({self.state}): {text!r}", flush=True)
            if self.state != "open":
                return
            if not text:
                return  # silently ignore empty transcriptions (music / background noise)
            reply = await self.brain.ask(text)
            print(f"[call] reply: {reply!r}", flush=True)
            await self._speak(reply)
        except Exception as e:
            print(f"[call] turn error: {type(e).__name__}: {e}", flush=True)
        finally:
            self.busy = False

    async def _hangup(self) -> None:
        try:
            await self.ws.close()
        except Exception:
            pass

    async def _speak(self, text: str) -> None:
        if not text or not self.stream_sid:
            return
        ulaw = await asyncio.to_thread(self.tts.synth_ulaw, text)
        await self._send_ulaw_chunks(ulaw)

    async def _send_ulaw_chunks(self, ulaw: bytes) -> None:
        CHUNK = 160  # 160 bytes = 20 ms of 8 kHz mu-law → realtime (was 320 = 2x, Twilio tore the stream)
        for i in range(0, len(ulaw), CHUNK):
            payload = base64.b64encode(ulaw[i:i + CHUNK]).decode()
            msg = {"event": "media", "streamSid": self.stream_sid,
                   "media": {"payload": payload}}
            try:
                await self.ws.send_str(json.dumps(msg))
            except Exception:
                return
            await asyncio.sleep(0.02)

    async def greet(self) -> None:
        if _is_owner(self.from_num):
            self.state = "open"
            print(f"[call] owner {self.from_num!r} — connected", flush=True)
            try:
                await self._speak(GREETING)
            except Exception as e:
                print(f"[call] greet error: {type(e).__name__}: {e}", flush=True)
            return
        print(f"[call] rejecting caller {self.from_num!r}", flush=True)
        if AUTH_REJECT:
            try:
                await self._speak(AUTH_REJECT)
            except Exception as e:
                print(f"[call] reject error: {type(e).__name__}: {e}", flush=True)
        await self._hangup()


async def stream(request):
    ws = web.WebSocketResponse()
    await ws.prepare(request)

    call = Call(ws, request.app["stt"], request.app["tts"], request.app["brain"])
    print("[call] connected", flush=True)
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                raw = msg.data
            elif msg.type == WSMsgType.ERROR:
                break
            else:
                continue
            try:
                m = json.loads(raw)
            except json.JSONDecodeError:
                continue
            ev = m.get("event")
            if ev == "start":
                custom = (m.get("start") or {}).get("customParameters") or {}
                if not secrets.compare_digest(custom.get("token", ""), SECRET):
                    print("[call] bad token in start event — rejecting", flush=True)
                    break
                call.stream_sid = m["start"]["streamSid"]
                call.from_num = (custom.get("from") or "").strip()
                print(f"[call] start streamSid={call.stream_sid} from={call.from_num!r}", flush=True)
                asyncio.create_task(call.greet())
            elif ev == "media":
                media = m.get("media", {})
                if media.get("track", "inbound") in ("inbound", "", None):
                    call.on_media(media.get("payload", ""))
            elif ev == "stop":
                print("[call] stop event", flush=True)
                break
            else:
                print(f"[call] event: {ev}", flush=True)
    except Exception as e:
        print(f"[call] disconnected: {type(e).__name__}: {e}", flush=True)
    finally:
        print("[call] ended", flush=True)
    return ws


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #

async def main():
    stt = _STT(STT["model"], STT["device"], STT["language"])
    tts = _TTS(TTS["voice"], float(TTS["speed"]), TTS.get("device", "cuda"))
    brain = _Brain(BRAIN["url"], BRAIN["jid"], BRAIN["model"])
    await brain.start()

    @web.middleware
    async def log_requests(request, handler):
        try:
            resp = await handler(request)
            print(f"[http] {request.method} {request.path} -> {resp.status}", flush=True)
            return resp
        except Exception as e:
            print(f"[http] {request.method} {request.path} -> ERROR {type(e).__name__}: {e}", flush=True)
            raise

    app = web.Application(middlewares=[log_requests], client_max_size=2 * 1024**3)
    app["stt"] = stt
    app["tts"] = tts
    app["brain"] = brain
    app.router.add_get("/health", health)
    app.router.add_get("/twiml", twiml)
    app.router.add_post("/twiml", twiml)
    app.router.add_post("/sms", sms)
    app.router.add_get("/stream", stream)
    # Warden's whisper-server face: the same resident model, OpenAI-shaped.
    app.router.add_post("/v1/audio/transcriptions", transcriptions)
    app.router.add_get("/v1/models", models)

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, HOST, PORT)
    await site.start()

    print(f"[server] Warden Phone listening on {HOST}:{PORT}", flush=True)
    print(f"[server] stream   {STREAM_URL}", flush=True)
    print(f"[server] twiml    {PUB['base']}{SRV['twiml_path']}?token={SECRET}", flush=True)
    print(f"[server] sms      {PUB['base']}/sms?token={SECRET}", flush=True)
    await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[server] stopped", flush=True)
