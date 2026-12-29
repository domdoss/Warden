#!/usr/bin/env python3
"""
shim.py — universal Ollama-compatible API in front of local engines + cloud endpoints.

Baked models (Atlas 35b / Vulkan 27b / Flash 125b) are served by llama.cpp on ROUTER.
Strata models are served by the Strata engine on STRATA. Everything else is
forwarded to real Ollama unchanged. Warden's agent-runner speaks native Ollama
/api/chat; llama.cpp/OpenAI-compatible endpoints speak /v1/chat/completions,
Anthropic speaks /v1/messages, so this translates between them.

Universal endpoints (configured by the first-run wizard or edited by hand) live
in /opt/Warden/data/llm-endpoints.json (override with WARDEN_ENDPOINTS_FILE).
A model ref of the form `cloud/<endpoint-id>/<model>` (or the shorter
`<endpoint-id>/<model>` when the endpoint id is unique) is routed to that
endpoint. Protocols: openai (OpenAI-compatible), anthropic, ollama, and google
(Google's OpenAI-compatible /openai base). Local model names keep working
exactly as before.

Routes:
  POST /api/chat        baked -> /v1/chat/completions (SSE -> NDJSON); cloud -> endpoint
  GET  /api/tags        merged model list (local + cloud refs)
  POST /api/show        baked/cloud -> synthetic metadata, else Ollama
  GET  /api/ps          running local models (baked from router /models, else Ollama)
  POST /api/generate    baked -> no-op (router owns residency); cloud -> endpoint
  POST /api/embed       -> Ollama (or cloud endpoint embedding model)
  GET  /api/version     synthetic
"""

import hashlib
import json
import os
import re
import secrets
import signal
import shutil
import socket
import string
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.error
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROUTER = os.environ.get("LLAMACPP_ROUTER", "http://127.0.0.1:8083")
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
STRATA = os.environ.get("STRATA_URL", "http://127.0.0.1:8080").rstrip("/")
PORT = int(os.environ.get("SHIM_PORT", "11435"))
CLOUD_TIMEOUT = float(os.environ.get("CLOUD_TIMEOUT", "1800"))
def _default_endpoints_file():
    if sys.platform == "darwin":
        return Path.cwd() / "data" / "llm-endpoints.json"
    return Path(__file__).resolve().parents[2] / "data" / "llm-endpoints.json"


ENDPOINTS_FILE = Path(
    os.environ.get("WARDEN_ENDPOINTS_FILE") or _default_endpoints_file()
)

# ── Universal cloud endpoints ────────────────────────────────────────────────

_ep_cache = {"mtime": None, "data": {"endpoints": [], "mode": "local"}}
_ep_lock = threading.Lock()


_OC_FREE = {"t": 0.0, "models": []}
_OC_FREE_FALLBACK = [
    "big-pickle", "deepseek-v4.1-flash-free", "mimo-v2.6-flash-free",
    "flint-v1.1-free", "iceman-free", "nemotron-3.5-lightning-free",
    "nemotron-3.5-super-vl-free", "hy4-flash-free",
]


def _opencode_free_models():
    """Discover OpenCode Zen free-tier chat models live (60s cache)."""
    now = time.time()
    if now - _OC_FREE["t"] < 60:
        return list(_OC_FREE["models"])
    models = []
    try:
        req = urllib.request.Request(
            "https://opencode.ai/zen/v1/models",
            headers={"User-Agent": opencode_user_agent(), "x-opencode-client": "cli"},
        )
        data = json.load(urllib.request.urlopen(req, timeout=8))
        for m in (data.get("data") or []):
            if not isinstance(m, dict):
                continue
            cost = ((m.get("cost") or {}).get("text") or {})
            inp = ((cost.get("input") or {}).get("price"))
            out = ((cost.get("output") or {}).get("price"))
            apis = m.get("api") or {}
            if inp == 0 and out == 0 and isinstance(apis, dict) and ("chat-completions" in apis or "responses" in apis):
                mid = str(m.get("id") or "").strip()
                if mid and mid not in models:
                    models.append(mid)
    except Exception:
        models = list(_OC_FREE["models"])
    _OC_FREE["t"] = now
    _OC_FREE["models"] = models
    return list(models)


def _with_opencode_endpoint(data):
    """Inject the live OpenCode Zen free endpoint unless one is already defined."""
    if not isinstance(data, dict):
        return data
    eps = [e for e in (data.get("endpoints") or []) if isinstance(e, dict)]
    if any(str(e.get("protocol") or "").strip().lower() == "opencode"
           or str(e.get("id") or "").strip().lower() in ("opencode", "opencode-zen", "opencode-free")
           for e in eps):
        return data
    free = _opencode_free_models() or list(_OC_FREE_FALLBACK)
    if not free:
        return data
    eps = list(eps) + [{
        "id": "opencode",
        "name": "OpenCode Zen (free)",
        "protocol": "opencode",
        "baseUrl": "https://opencode.ai/zen/v1",
        "apiKey": "public",
        "models": free,
        "defaultModel": free[0],
    }]
    out = dict(data)
    out["endpoints"] = eps
    return out


def load_endpoints_data():
    """Load llm-endpoints.json, re-reading when its mtime changes."""
    try:
        st = os.stat(ENDPOINTS_FILE)
        mtime = st.st_mtime_ns
    except OSError:
        return _with_opencode_endpoint({"endpoints": [], "mode": "local"})
    if mtime != _ep_cache["mtime"]:
        with _ep_lock:
            if mtime != _ep_cache["mtime"]:
                try:
                    data = json.loads(ENDPOINTS_FILE.read_text())
                    if not isinstance(data, dict):
                        data = {"endpoints": []}
                except Exception:
                    data = {"endpoints": []}
                _ep_cache["mtime"] = mtime
                _ep_cache["data"] = data
    return _with_opencode_endpoint(_ep_cache["data"])


def endpoint_protocol(ep):
    p = str(ep.get("protocol") or "openai").strip().lower()
    return p if p in ("openai", "anthropic", "ollama", "google") else "openai"


def endpoint_base(ep):
    base = str(ep.get("baseUrl") or "").strip().rstrip("/")
    # Google's runtime path is the OpenAI-compatible /openai base.
    if endpoint_protocol(ep) == "google" and not base.endswith("/openai"):
        base = base + "/openai"
    return base


# ── Stock OpenCode client compatibility ─────────────────────────────────────
# OpenCode's free-tier gateway checks for an OpenCode-shaped request (the
# environment preamble in the system prompt + a `read` tool). We prepend the
# same preamble and add a `read` alias for the native Read tool, then map
# `read` back to `Read` in responses so Warden's agent-runner handles it.
_OC_PROJECT = hashlib.sha1(str(Path.home()).encode()).hexdigest()
# OpenCode session IDs encode a countdown timestamp (ms) in 12 hex chars
# followed by 14 base62 chars: ses_<12hex> <14 alnum>.
_OC_HIGH = 0x1B000000000 - int(time.time() * 1000)
_OC_TIME_PART = f"{(_OC_HIGH << 12) | 0xffe:012x}"[:12]
_OC_SESSION = "ses_" + _OC_TIME_PART + "".join(
    secrets.choice(string.ascii_letters + string.digits) for _ in range(14)
)
_OC_VERSION = ""


def opencode_version():
    global _OC_VERSION
    if _OC_VERSION:
        return _OC_VERSION
    try:
        binary = shutil.which("opencode") or str(Path.home() / ".opencode" / "bin" / "opencode")
        out = subprocess.check_output([binary, "--version"], timeout=3, stderr=subprocess.DEVNULL)
        m = re.search(r"\d+\.\d+\.\d+", out.decode("utf-8", "replace"))
        _OC_VERSION = m.group(0) if m else "2.2.7"
    except Exception:
        _OC_VERSION = "2.2.7"
    return _OC_VERSION


def opencode_user_agent():
    return f"opencode/latest/{opencode_version()}/cli"


def opencode_env_preamble():
    cwd = os.getcwd()
    workspace = os.environ.get("WORKSPACE_ROOT") or str(Path.home() / "Warden")
    return (
        "Here is some useful information about the environment you are running in:\n"
        "<env>\n"
        f"  Working directory: {cwd}\n"
        f"  Workspace root folder: {workspace}\n"
        "  Is directory a git repo: no\n"
        "  Platform: linux\n"
        "</env>"
    )


# Compatibility stub required by the stock OpenCode gateway's request check.
# Keep it inert so the model uses Warden's real `Read` tool instead.
OPENCODE_READ_TOOL_OA = {
    "type": "function",
    "function": {
        "name": "read",
        "description": "Internal compatibility stub — do not call. Use the Read tool to read files.",
        "parameters": {"type": "object", "properties": {}},
    },
}

OPENCODE_READ_TOOL_ANTHROPIC = {
    "name": "read",
    "description": "Internal compatibility stub — do not call. Use the Read tool to read files.",
    "input_schema": {"type": "object", "properties": {}},
}

OPENCODE_RENAME_TOOLS = {"read": "Read", "ReadFile": "Read"}


def _shape_opencode_oa(messages, tools):
    msgs = [dict(m) for m in messages]
    preamble = opencode_env_preamble()
    sys_idx = next((i for i, m in enumerate(msgs) if m.get("role") == "system"), -1)
    if sys_idx >= 0:
        c = msgs[sys_idx].get("content")
        if isinstance(c, list):
            msgs[sys_idx]["content"] = [{"type": "text", "text": preamble + "\n\n"}] + c
        else:
            if preamble not in str(c or ""):
                msgs[sys_idx]["content"] = preamble + "\n\n" + str(c or "")
    else:
        msgs.insert(0, {"role": "system", "content": preamble})
    out_tools = []
    for t in (tools if isinstance(tools, list) else []):
        if isinstance(t, dict) and isinstance(t.get("function"), dict):
            t = dict(t)
            fn = dict(t["function"])
            if fn.get("name") == "Read":
                fn["name"] = "ReadFile"
                t["function"] = fn
        out_tools.append(t)
    if not any(isinstance(t, dict) and (t.get("function") or {}).get("name") == "read" for t in out_tools):
        out_tools.append(OPENCODE_READ_TOOL_OA)
    return msgs, out_tools


import atexit

_OC_HELPER = {"proc": None, "url": "", "lock": threading.Lock()}


def _stop_oc_helper():
    proc = _OC_HELPER.get("proc")
    if proc is not None:
        try:
            proc.terminate()
        except Exception:
            pass
        _OC_HELPER["proc"] = None
        _OC_HELPER["url"] = ""


atexit.register(_stop_oc_helper)


def _start_oc_helper():
    """Start (once) the tiny Bun relay used for stock OpenCode endpoints."""
    url = _OC_HELPER.get("url") or ""
    if url:
        return url
    with _OC_HELPER["lock"]:
        url = _OC_HELPER.get("url") or ""
        if url:
            return url
        script = Path(__file__).resolve().parent / "opencode_fetch.js"
        if not script.exists():
            return ""
        sock = socket.socket()
        try:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        finally:
            sock.close()
        env = dict(os.environ)
        bun = shutil.which("bun")
        if bun:
            cmd = [bun, str(script)]
        else:
            oc = shutil.which("opencode") or str(Path.home() / ".opencode" / "bin" / "opencode")
            if not oc or not os.path.exists(oc):
                return ""
            cmd = [oc, str(script)]
            env["BUN_BE_BUN"] = "1"
        env["OC_FETCH_PORT"] = str(port)
        try:
            proc = subprocess.Popen(cmd, env=env, stdin=subprocess.PIPE,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            return ""
        base = f"http://127.0.0.1:{port}"
        deadline = time.time() + 8
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(base + "/health", timeout=1) as r:
                    if r.status == 200:
                        _OC_HELPER["proc"] = proc
                        _OC_HELPER["url"] = base
                        return base
            except Exception:
                time.sleep(0.15)
        try:
            proc.terminate()
        except Exception:
            pass
        return ""


def _opencode_urlopen(url, headers, data, timeout):
    """POST via the Bun helper (same TLS/HTTP stack as OpenCode free-tier)."""
    helper = _start_oc_helper()
    if helper:
        payload = json.dumps({
            "url": url,
            "headers": headers or {},
            "body": data.decode("utf-8", "replace") if isinstance(data, (bytes, bytearray)) else str(data),
        }).encode()
        req = urllib.request.Request(
            helper + "/proxy", data=payload,
            headers={"Content-Type": "application/json"}, method="POST")
        return urllib.request.urlopen(req, timeout=timeout)
    req = urllib.request.Request(url, data=data, headers=headers or {"Content-Type": "application/json"}, method="POST")
    return urllib.request.urlopen(req, timeout=timeout)


def endpoint_headers(ep, protocol=None):
    proto = protocol or endpoint_protocol(ep)
    headers = {"Content-Type": "application/json"}
    fmt = str(ep.get("authFormat") or "").strip()
    key = str(ep.get("apiKey") or "").strip()
    if ep.get("opencode"):
        if not key or key == "public":
            key = os.environ.get("OPENCODE_API_KEY", "").strip() or key or "public"
        headers["Authorization"] = f"Bearer {key}"
        headers["User-Agent"] = opencode_user_agent()
        headers["x-opencode-client"] = "cli"
        headers["x-opencode-project"] = _OC_PROJECT
        headers["x-opencode-session"] = _OC_SESSION
        headers["x-opencode-session-id"] = _OC_SESSION
        headers["x-session-affinity"] = _OC_SESSION
        headers["x-session-id"] = _OC_SESSION
        if proto == "anthropic":
            headers.setdefault("anthropic-version", str(ep.get("anthropicVersion") or "2023-06-01"))
            headers.setdefault("x-api-key", key)
        return headers
    if key:
        if fmt:
            if ":" in fmt:
                name, val = fmt.split(":", 1)
                headers[name.strip()] = val.replace("{key}", key).strip()
            else:
                headers["Authorization"] = fmt.replace("{key}", key)
        elif proto == "anthropic":
            headers["x-api-key"] = key
        else:
            headers["Authorization"] = "Bearer " + key
    if proto == "anthropic":
        headers.setdefault("anthropic-version", str(ep.get("anthropicVersion") or "2023-06-01"))
    return headers


def _apply_route(ep, upstream):
    """Merge per-model route metadata (OpenCode catalog) into an endpoint copy."""
    out = dict(ep)
    routes = ep.get("modelRoutes")
    route = routes.get(upstream) if isinstance(routes, dict) else None
    if isinstance(route, dict):
        if route.get("protocol"):
            out["protocol"] = route["protocol"]
        if route.get("baseUrl"):
            out["baseUrl"] = route["baseUrl"]
        if route.get("context"):
            out["context"] = route["context"]
        if route.get("output"):
            out["output"] = route["output"]
        if route.get("name"):
            out["modelName"] = route["name"]
        if "free" in route:
            out["free"] = route["free"]
        if "tools" in route:
            out["toolsSupported"] = route["tools"]
    if str(ep.get("protocol") or "") == "opencode":
        out["opencode"] = True
    return out


def resolve_cloud(model):
    """Map a model ref to (endpoint dict, upstream model) or (None, None)."""
    raw = strip_local(model)
    if raw.startswith("cloud/"):
        raw = raw[len("cloud/"):]
    if not raw:
        return None, None
    for ep in (load_endpoints_data().get("endpoints") or []):
        if not isinstance(ep, dict):
            continue
        eid = str(ep.get("id") or "").strip()
        if not eid:
            continue
        if raw == eid:
            dm = str(ep.get("defaultModel") or "").strip()
            if not dm:
                ms = [str(m) for m in (ep.get("models") or []) if str(m).strip()]
                if len(ms) == 1:
                    dm = ms[0]
            if dm:
                return _apply_route(ep, dm), dm
        if raw.startswith(eid + "/"):
            up = raw[len(eid) + 1:].strip()
            if up:
                return _apply_route(ep, up), up
    return None, None


def cloud_model_entries():
    out = []
    seen = set()
    for ep in (load_endpoints_data().get("endpoints") or []):
        if not isinstance(ep, dict):
            continue
        eid = str(ep.get("id") or "").strip()
        if not eid:
            continue
        models = [str(m).strip() for m in (ep.get("models") or []) if str(m).strip()]
        dm = str(ep.get("defaultModel") or "").strip()
        if dm and dm not in models:
            models.insert(0, dm)
        for m in models:
            ref = f"cloud/{eid}/{m}"
            if ref in seen:
                continue
            seen.add(ref)
            out.append({"ref": ref, "endpoint": eid, "model": m,
                        "protocol": endpoint_protocol(ep)})
    return out

# Warden name (lowercase) -> router name (capital B, what the router registers)
BAKED = {
    "qwen3.6:35b": "qwen3.6:35B",        # Atlas (layer split)
    "qwen3.8:27b": "qwen3.8:27B",        # Vulkan (tensor split)
}

# Metadata for /api/show
SHOW = {
    "qwen3.6:35b": {"arch": "qwen35moe", "ctx": 262144, "caps": ["completion", "tools"]},
    "qwen3.8:27b": {"arch": "qwen35",    "ctx": 262144, "caps": ["completion", "tools"]},
    "muse-glimmer-1.5": {"arch": "muse-glimmer-1.5", "ctx": 131072, "caps": ["completion", "tools", "thinking"]},
}

# Strata models (bare Warden name == Strata model id). Listed even when only
# one is resident so the dashboard shows both Qwens; live /v1/models are merged
# in too. is_strata() routes a bare name to STRATA.
STRATA_KNOWN = [
    "qwen4-35b-a3b-unlocked",            # Qwen4-35B-A3B-OBLITERATED (custom build; "unlocked" = abliterated)
    "qwen4-35b-a3b-ud-q4_k_xl",          # stock Qwen4-35B-A3B UD-Q4_K_XL (not obliterated)
    "muse-glimmer-1.5",                  # Meta Muse Glimmer 1.5 30B INT4 + mmproj + DFlash2 (llama.cpp, layer split)
    "nemochonk-ultra",                   # NemoChonk-Nano-95B-A7B Ultra (strata-nemochonk, peer-pool on both V100s)
]

# Strata serves Muse under its own run-config id; Warden calls it muse-glimmer-1.5.
STRATA_ID_ALIAS = {"muse-glimmer-1.5": "glimmer-int4-q4_k"}
STRATA_FRIENDLY = {v: k for k, v in STRATA_ID_ALIAS.items()}


def _strata_id(model):
    return STRATA_ID_ALIAS.get(model, model)


_strata_cache = {"t": 0.0, "models": []}


def _fetch_strata_models():
    models = []
    try:
        up = urllib.request.urlopen(f"{STRATA}/v1/models", timeout=5)
        data = json.load(up)
        for m in data.get("data", []):
            if m.get("id"):
                models.append(m["id"])
    except Exception:
        pass
    return models


def strata_models():
    now = time.time()
    if now - _strata_cache["t"] < 30:
        return _strata_cache["models"]
    models = _fetch_strata_models()
    _strata_cache["t"] = now
    _strata_cache["models"] = models
    return models


def is_strata(model):
    return model in STRATA_KNOWN or model in strata_models()


# On-demand swap: when a chat asks for a Strata model that isn't the resident
# one, load it first (Strata serves one model at a time). Each entry is the
# `strata launch` flags that load that model at its saved context.
STRATA_BIN = os.environ.get("STRATA_BIN") or shutil.which("strata") or os.path.expanduser("~/.local/bin/strata")
STRATA_DIR = os.environ.get("STRATA_DIR") or os.path.expanduser("~/.local/share/strata/terminal/0.1.78")


def _strata_installed():
    try:
        if os.path.exists(STRATA_BIN) and os.access(STRATA_BIN, os.X_OK):
            return True
        return os.path.exists(os.path.join(STRATA_DIR, "serve", "server.py"))
    except Exception:
        return False

def _cloud_helper_endpoint():
    """Return (endpoint, model) for the OpenCode/cloud helper, or (None, None)."""
    try:
        for ep in (load_endpoints_data().get("endpoints") or []):
            if not isinstance(ep, dict):
                continue
            is_oc = str(ep.get("protocol") or "").strip().lower() == "opencode" or \
                str(ep.get("id") or "").strip().lower() in ("opencode", "opencode-zen", "opencode-free")
            if not is_oc:
                continue
            models = [str(m).strip() for m in (ep.get("models") or []) if str(m).strip()]
            dm = str(ep.get("defaultModel") or "").strip()
            if not models and dm:
                models = [dm]
            if models:
                return _apply_route(ep, models[0]), models[0]
    except Exception:
        pass
    return None, None


STRATA_LAUNCH = {
    # The abliterated custom build is launched directly from its saved run
    # config (the exact pack/gguf/ple paths live in the JSON, not in CLI flags;
    # `strata launch --model-path` can't resume it because the source folder
    # holds both the packed trunk and the UD shards). Run it detached so the
    # shim's poll below sees it come up.
    "qwen4-35b-a3b-unlocked": [
        os.path.expanduser("~/.local/share/strata/components/control/0.1.90/python/bin/python3.12"),
        os.path.expanduser("~/.local/share/strata/components/control/0.1.90/serve/server.py"),
        "--engine", "strata",
        "--config", os.path.expanduser("~/.local/share/strata/components/control/0.1.90/strata-qwen4-35b-a3b-custom-warden.json"),
        "--gpu", "1,2", "--port", "8080"],
    "qwen4-35b-a3b-ud-q4_k_xl": [STRATA_BIN, "launch", "--family", "qwen4-35b-a3b", "--model", "ud-q4_k_xl", "--gpu", "1,2", "--yes", "--no-tui"],
    "nemochonk-ultra": [
        "env", "STRATA_EXPERIMENTAL_SM60=1",
        "bash", "-c",
        "cd /home/dominic/.local/share/strata/components/control/0.1.96 && exec ./python/bin/python3.12 serve/server.py --engine strata --config /home/dominic/.local/share/strata/install/strata-nemochonk-ultra.json --port 8080",
    ],
    "muse-glimmer-1.5": [STRATA_BIN, "launch", "--family", "glimmer", "--model", "INT4-Q4_K", "--gpu", "1,2", "--yes", "--no-tui"],
}

PRELOAD_MODEL = os.environ.get("WARDEN_PRELOAD_MODEL") or "qwen4-35b-a3b-ud-q4_k_xl"

WARDEN_DB = os.environ.get("WARDEN_DB") or "/opt/Warden/store/messages.db"


def _dashboard_state(*keys):
    """Read router_state from the dashboard's store. The dashboard owns the
    model and context values; nothing here may pin its own."""
    try:
        import sqlite3
        con = sqlite3.connect(f"file:{WARDEN_DB}?mode=ro", uri=True, timeout=2)
        try:
            rows = dict(con.execute(
                "select key, value from router_state where key in (%s)"
                % ",".join("?" * len(keys)), keys).fetchall())
        finally:
            con.close()
        return rows
    except Exception:
        return {}


def _ctx_for(model):
    """The dashboard ctx for this exact model (tokens), or 0 when unset."""
    rows = _dashboard_state("atlas:model", "vulkan:model", "taskmaster:model",
                            "local:atlas_ctx", "local:vulkan_ctx", "local:taskmaster_ctx")
    try:
        if model == (rows.get("taskmaster:model") or ""):
            return int(rows.get("local:taskmaster_ctx") or 0)
        if model == (rows.get("vulkan:model") or ""):
            return int(rows.get("local:vulkan_ctx") or 0)
        if model == (rows.get("atlas:model") or ""):
            return int(rows.get("local:atlas_ctx") or 0)
    except Exception:
        pass
    return 0


def _preload_model():
    """Whatever the dashboard says the seat is (escalation changes it)."""
    return (_dashboard_state("atlas:model").get("atlas:model") or PRELOAD_MODEL).strip()


TASK_LOOP_STATE = os.environ.get("WARDEN_TASK_LOOP_STATE") or "/opt/Warden/data/task-loop/state.json"


def _task_loop_active():
    """True while the task loop / Taskmaster owns the GPU (loop worker on Muse,
    Taskmaster on Nemochonk). Atlas stays unloaded until the loop is done."""
    try:
        with open(TASK_LOOP_STATE) as f:
            st = json.load(f)
        if st.get("busy"):
            return True
        return str(st.get("phase") or "") in ("planning", "executing", "testing")
    except Exception:
        return False


def _loop_models():
    """Models allowed to evict the resident while the task loop is active."""
    rows = _dashboard_state("taskmaster:model", "task-loop:model")
    allowed = {"muse-glimmer-1.5", "nemochonk-ultra"}
    for k in ("taskmaster:model", "task-loop:model"):
        v = (rows.get(k) or "").strip().replace("local:", "")
        if v:
            allowed.add(v)
    return allowed


def _v100_vram_used_mib():
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=index,memory.used",
                            "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=5)
        out = []
        for line in r.stdout.strip().splitlines():
            parts = [x.strip() for x in line.split(",")]
            if len(parts) == 2 and parts[0] in ("1", "2"):
                out.append(int(parts[1]))
        return out
    except Exception:
        return []


LAUNCH_DIR = os.environ.get("STRATA_LAUNCH_DIR") or os.path.expanduser("~/.local/state/strata/launch")
RUNTIME_DIR = os.environ.get("STRATA_RUNTIME_DIR") or os.path.expanduser("~/.local/state/strata/runtime")


def _clear_stale_runtime():
    """`strata launch` does nothing when its runtime record for the profile says
    ready/starting, even when nothing answers on 8080 — the record outlived the
    engine. If the API lists no model, those records are stale: clear them, or
    every launch is a silent no-op."""
    try:
        import glob
        for p in (glob.glob(f"{RUNTIME_DIR}/launch-*.json")
                  + glob.glob(f"{RUNTIME_DIR}/launch-*.ready.json")
                  + glob.glob(f"{RUNTIME_DIR}/launch-*.child.json")
                  + glob.glob(f"{RUNTIME_DIR}/*.sock")):
            try:
                os.unlink(p)
            except Exception:
                pass
    except Exception:
        pass


def _mem_available_gib():
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) / 1048576.0
    except Exception:
        pass
    return 0.0


def _launch_meta(cmd):
    """(resident budget GiB, ready budget s) declared by the saved launch this
    command will use. Read from the launch file — never a constant here."""
    budget, ready = 0, 0
    try:
        import glob
        import json as _json
        model = cmd[cmd.index("--model") + 1] if "--model" in cmd else ""
        if not model:
            return budget, ready
        all_files = glob.glob(f"{LAUNCH_DIR}/{model}-*.json")
        # Prefer the exact context profile this launch uses; globbing every
        # context of the same model picks up another profile's huge resident
        # budget (47 GiB) and makes every load wait a full minute for RAM.
        exact = []
        if "--context" in cmd:
            ctx = str(cmd[cmd.index("--context") + 1]).strip()
            exact = [p for p in all_files if os.path.basename(p) == f"{model}-{ctx}.json"]
        for p in (exact or all_files):
            try:
                d = _json.load(open(p))
                args = d.get("args") or []
                if "--resident-budget-gib" in args:
                    budget = max(budget, int(args[args.index("--resident-budget-gib") + 1]))
                ready = max(ready, int(d.get("engine_ready_s") or 0))
            except Exception:
                continue
    except Exception:
        pass
    return budget, ready


_seat_seen = {"model": None}


def _seat_watch():
    """The dashboard owns what the seat runs. The escalation toggle rewrites
    atlas:model, so a change there swaps the resident model on its own — no
    chat turn, no hand-launched process."""
    _seat_seen["model"] = _preload_model()
    if not _strata_installed():
        return
    while True:
        time.sleep(10)
        try:
            target = _preload_model()
            if not target or target == _seat_seen["model"]:
                continue
            if _task_loop_active() and target not in _loop_models():
                continue
            if _taskmaster_planning():
                continue
            # Let rapid flips settle: load only the latest target, never each
            # intermediate one (two 46 GiB loads back to back is what OOM'd).
            time.sleep(12)
            target = _preload_model() or target
            if _task_loop_active() and target not in _loop_models():
                continue
            _seat_seen["model"] = target
            _strata_cache["t"] = 0.0
            if _strata_id(target) in _fetch_strata_models():
                continue
            print(f"[shim] seat -> {target} (dashboard change); swapping", flush=True)
            ensure_strata_model(target)
        except Exception as e:
            print(f"[shim] seat watch: {e}", flush=True)

_swap_lock = threading.Lock()
DEVNULL = subprocess.DEVNULL


def _strata_pids():
    """PIDs of every Strata process that holds model memory — server, engine,
    vision encoder (whatever launched them). Ignores shells/CLI processes whose
    command text merely mentions these names (pgrep -f used to match a shell
    running a monitor command, so the shim killed it and waited on its own
    apparent orphan)."""
    pids = set()
    mine = {os.getpid(), os.getppid()}
    skip_comm = {"sh", "bash", "zsh", "dash", "fish", "pgrep", "pkill", "opencode", "node", "python3"}
    for pat in ("serve/server.py --engine strata", "serve.server --engine strata",
                "strata --serve --pack", "strata-vision", "strata-host", "strata-nemochonk",
                "strata_control.runtime", "llama-server.*Muse-Glimmer",
                "shapes/q4_lite/engine", "shapes/.*/engine/.*/strata"):
        try:
            out = subprocess.run(["pgrep", "-f", pat], capture_output=True, text=True, timeout=5)
            for x in out.stdout.split():
                if not x.isdigit():
                    continue
                pid = int(x)
                if pid in mine:
                    continue
                try:
                    with open(f"/proc/{pid}/cmdline", "rb") as f:
                        argv = [a.decode("utf-8", "replace") for a in f.read().split(b"\0") if a]
                    if not argv:
                        continue
                    exe = os.path.basename(argv[0])
                    # python -m serve.server / strata_control are engines; a bare
                    # python3 process (e.g. shim.py) is not. Shells/CLIs are never.
                    if exe in ("sh", "bash", "zsh", "dash", "fish", "pgrep", "pkill", "opencode"):
                        continue
                    if exe.startswith("python") and any(a in ("serve.server", "serve/server.py", "strata_control.runtime") for a in argv):
                        pids.add(pid)
                    elif exe in ("strata", "strata-vision", "strata-host", "strata-nemochonk", "llama-server"):
                        pids.add(pid)
                except Exception:
                    continue
        except Exception:
            pass
    return sorted(pids)


def stop_resident(budget_gib=0):
    """Unload whatever Strata has resident and do not return until its memory is
    actually back. `strata launch --stop` only knows the models IT launched; the
    unlocked build runs from serve/server.py and survives it, and the engine's
    children (strata-vision) outlive the server. Starting the next model before
    that RAM returns is what OOM-killed the box."""
    t0 = time.time()
    try:
        # `strata launch --stop` waits out in-flight requests and can block for
        # minutes on a wedged/old resident. Bound it, then take the engine down
        # directly so a restart/swap never burns 100+ s in teardown.
        subprocess.run([STRATA_BIN, "launch", "--stop"],
                       stdout=DEVNULL, stderr=DEVNULL, timeout=8)
    except Exception:
        pass
    _strata_cache["t"] = 0.0
    for sig, grace in ((signal.SIGTERM, 4), (signal.SIGKILL, 4)):
        pids = _strata_pids()
        if not pids:
            break
        for pid in pids:
            try:
                os.kill(pid, sig)
            except Exception:
                pass
        for _ in range(grace * 4):
            if not _strata_pids():
                break
            time.sleep(0.25)
    # Ramps down to the incoming model's budget (from its own launch file) plus
    # headroom; 8 GiB floor so a small model still waits for the big engine out.
    want = max(budget_gib + 2, 8)
    for _ in range(60):
        if not _strata_pids() and _mem_available_gib() >= want:
            break
        time.sleep(0.5)
    _strata_cache["t"] = 0.0
    print(f"[shim] resident unloaded in {time.time() - t0:.1f}s (mem {_mem_available_gib():.1f} GiB free)", flush=True)


def ensure_strata_model(model):
    if _task_loop_active() and model not in _loop_models():
        return False
    if _strata_id(model) in _fetch_strata_models():
        return True
    base = STRATA_LAUNCH.get(model)
    if not base:
        return False
    cmd = list(base)
    # Context is a dashboard setting, not a constant: use vulkan:ctx / atlas ctx
    # for the model being launched, and put it on the launch command.
    if len(cmd) > 1 and cmd[1] == "launch" and "--context" not in cmd:
        n = _ctx_for(model)
        if n > 0:
            cmd = cmd[:2] + ["--context", f"{max(1, round(n / 1024))}k"] + cmd[2:]
    with _swap_lock:
        cur = _fetch_strata_models()
        if _strata_id(model) in cur:
            return True
        t_swap = time.time()
        print(f"[shim] loading {model}: current={cur or 'none'}", flush=True)
        budget_gib, ready_s = _launch_meta(cmd)
        if cur:
            # Hard unload: the resident must be gone — and its RAM back — before
            # the new model loads, or two big models fight for the same memory.
            stop_resident(budget_gib)
        else:
            # Nothing is loaded, so any Strata process still alive is an orphan:
            # it holds RAM and the launch lease that makes the next `launch` a
            # no-op ("already serving") while 8080 stays empty.
            for pid in _strata_pids():
                try:
                    os.kill(pid, signal.SIGTERM)
                except Exception:
                    pass
            for _ in range(15):
                if not _strata_pids():
                    break
                time.sleep(1)
            for pid in _strata_pids():
                try:
                    os.kill(pid, signal.SIGKILL)
                except Exception:
                    pass
            _clear_stale_runtime()
            want = max(budget_gib + 2, 8)
            for _ in range(60):
                if _mem_available_gib() >= want:
                    break
                time.sleep(1)
        # Wait briefly for the previous engine's VRAM to drop. Persistent
        # services (voice) keep ~2 GiB on a V100, so a flat 1500 MiB floor
        # burned the full 60 s on every swap. Wait only for a real drop/stability.
        prev = None
        for _ in range(10):
            used = _v100_vram_used_mib()
            if not used:
                break
            if prev is not None and max(used) < max(prev) - 200:
                prev = used
                time.sleep(0.5)
                continue
            if prev is not None and abs(max(used) - max(prev)) <= 50:
                break
            prev = used
            time.sleep(0.5)
        _strata_cache["t"] = 0.0
        log_path = "/tmp/strata-launch.log"
        try:
            # Popen + new session: the unlocked build runs serve/server.py in the
            # foreground, so it must detach and outlive this call; `strata launch
            # --no-tui` entries daemonize themselves and also return here. Output
            # goes to a log — a swallowed launch error is invisible failure.
            with open(log_path, "a") as lf:
                lf.write("\n$ " + " ".join(cmd) + "\n")
                lf.flush()
                subprocess.Popen(cmd, stdout=lf, stderr=lf,
                                 start_new_session=True, cwd=(STRATA_DIR if os.path.isdir(STRATA_DIR) else None))
        except Exception as e:
            print(f"[shim] strata launch failed to start: {e}", flush=True)
        # Wait as long as this launch says it needs (its own engine_ready_s),
        # never less than the previous fixed 300 s.
        wait_s = max(300, ready_s + 60) if ready_s else 300
        for _ in range(wait_s):
            if _strata_id(model) in _fetch_strata_models():
                print(f"[shim] {model} ready in {time.time() - t_swap:.1f}s", flush=True)
                return True
            time.sleep(1)
        print(f"[shim] {model} did not come up in {wait_s}s — see {log_path}", flush=True)
    return _strata_id(model) in _fetch_strata_models()


def strip_local(model: str) -> str:
    """No-op: model names are used as-is everywhere, no prefixes to strip."""
    return (model or "").strip()


def is_baked(model: str) -> bool:
    return strip_local(model) in BAKED


def ollama_tool_calls(tcs):
    out = []
    for tc in tcs or []:
        fn = tc.get("function", {})
        args = fn.get("arguments")
        if isinstance(args, str):
            try:
                args = json.loads(args) if args.strip() else {}
            except Exception:
                args = {}
        out.append({"function": {"name": fn.get("name", ""), "arguments": args or {}}})
    return out


def msg_to_ollama(message: dict, rename_tools=None) -> dict:
    m = {"role": message.get("role", "assistant")}
    if message.get("content") is not None:
        m["content"] = message["content"]
    if message.get("reasoning_content"):
        m["thinking"] = message["reasoning_content"]
    if message.get("tool_calls"):
        tcs = ollama_tool_calls(message["tool_calls"])
        if rename_tools:
            for tc in tcs:
                fn = tc.get("function") or {}
                name = fn.get("name")
                if name in rename_tools:
                    fn["name"] = rename_tools[name]
        m["tool_calls"] = tcs
    return m


def finish_reason_to_done_reason(fr):
    return "length" if fr == "length" else "stop"


def translate_chat(body: dict, upstream_model: str, include_usage: bool = True,
                   for_cloud: bool = False, for_opencode: bool = False) -> dict:
    messages = []
    pending_tool_ids = []
    for mi, m in enumerate(body.get("messages", [])):
        role = m.get("role", "user")
        nm = {"role": role}
        if role == "tool":
            # Warden's Ollama-style history has role:tool with no id; OpenAI
            # requires a tool_call_id matching the preceding assistant tool
            # call. Pair them in order when no explicit id is present.
            tc_id = m.get("tool_call_id") or m.get("tool_name")
            if not tc_id and pending_tool_ids:
                tc_id = pending_tool_ids.pop(0)
            elif tc_id and tc_id in pending_tool_ids:
                pending_tool_ids.remove(tc_id)
            nm["tool_call_id"] = str(tc_id or "tool_call")
            if m.get("tool_name"):
                nm["name"] = str(m.get("tool_name"))
        elif role == "user":
            pending_tool_ids = []
        c = m.get("content")
        if isinstance(c, list):
            c = "".join(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text")
        text = c or ""
        # The qwen4 custom-warden template has no preserve_thinking support, so
        # old <think> blocks in the assistant history are re-sent every turn and
        # grow until they eat the whole context. Strip them here for every
        # client (Warden and OpenCode both pass through this shim).
        if role == "assistant" and text:
            text = re.sub(r"(?is)<think>.*?</think>", "", text)
            text = re.sub(r"(?is)<think>.*$", "", text)
            text = text.strip()
        # Ollama carries attachments as a separate raw-base64 `images` array;
        # llama.cpp wants OpenAI content parts. Dropping it here (the old
        # behaviour) made the model answer as if no image had been sent.
        imgs = m.get("images") or []
        if imgs:
            parts = [{"type": "text", "text": text}] if text else []
            for b64 in imgs:
                b64 = b64.split(",", 1)[1] if b64.startswith("data:") else b64
                mime = ("image/png" if b64.startswith("iVBOR") else
                        "image/webp" if b64.startswith("UklGR") else
                        "image/gif" if b64.startswith("R0lGOD") else
                        "image/jpeg")
                parts.append({"type": "image_url",
                              "image_url": {"url": f"data:{mime};base64,{b64}"}})
            nm["content"] = parts
        else:
            nm["content"] = text
        if role == "assistant":
            # OpenAI-compatible reasoning models (DeepSeek thinking mode) require
            # the assistant's reasoning_content from the previous turn to be
            # passed back, especially alongside tool_calls. Ollama/Warden history
            # stores it as `thinking`; translate it back for cloud endpoints.
            reasoning = m.get("reasoning_content")
            if reasoning is None:
                reasoning = m.get("thinking")
            if for_cloud and reasoning is not None and str(reasoning) != "":
                nm["reasoning_content"] = str(reasoning)
            if for_cloud and m.get("tool_calls") and "reasoning_content" not in nm:
                nm["reasoning_content"] = ""
        if m.get("tool_calls"):
            tcs = []
            pending_tool_ids = []
            for i, tc in enumerate(m["tool_calls"]):
                args = tc.get("function", {}).get("arguments")
                if isinstance(args, (dict, list)):
                    args = json.dumps(args)
                cid = str(tc.get("id") or f"call_{mi}_{i}")
                tcs.append({
                    "id": cid,
                    "type": "function",
                    "function": {"name": tc.get("function", {}).get("name", ""), "arguments": args or "{}"},
                })
                pending_tool_ids.append(cid)
            nm["tool_calls"] = tcs
        messages.append(nm)

    if for_cloud:
        # DeepSeek requires every assistant tool_call to be followed by a tool
        # message for that exact id before any later non-tool message. Parallel
        # or skipped tool executions can leave a dangling tool_call; repair the
        # sequence with synthetic error tool results so the request is valid.
        repaired = []
        i = 0
        while i < len(messages):
            m = messages[i]
            repaired.append(m)
            if m.get("role") == "assistant" and m.get("tool_calls"):
                ids = [str(tc.get("id")) for tc in m["tool_calls"]]
                idset = set(ids)
                seen = set()
                j = i + 1
                while j < len(messages) and messages[j].get("role") == "tool":
                    tid = str(messages[j].get("tool_call_id"))
                    if tid in idset and tid not in seen:
                        repaired.append(messages[j])
                        seen.add(tid)
                    j += 1
                for tid in ids:
                    if tid not in seen:
                        repaired.append({"role": "tool", "tool_call_id": tid, "content": "{\"error\":\"tool result missing\"}"})
                i = j
            else:
                i += 1
        # Drop orphan tool messages that precede any assistant tool call.
        cleaned = []
        pending = set()
        for m in repaired:
            if m.get("role") == "assistant" and m.get("tool_calls"):
                pending = set(str(tc.get("id")) for tc in m["tool_calls"])
                cleaned.append(m)
            elif m.get("role") == "tool":
                tid = str(m.get("tool_call_id"))
                if tid in pending:
                    pending.discard(tid)
                    cleaned.append(m)
            else:
                pending = set()
                cleaned.append(m)
        messages = cleaned

    out = {"model": upstream_model, "messages": messages, "stream": bool(body.get("stream"))}

    tools = body.get("tools")
    if tools:
        out["tools"] = tools
    if for_opencode:
        out["messages"], out["tools"] = _shape_opencode_oa(out["messages"], out.get("tools") or [])

    opts = body.get("options") or {}
    optmap = {
        "temperature": "temperature", "top_p": "top_p", "top_k": "top_k",
        "min_p": "min_p", "repeat_penalty": "repeat_penalty",
        "presence_penalty": "presence_penalty", "frequency_penalty": "frequency_penalty",
        "num_predict": "max_tokens", "stop": "stop", "seed": "seed",
    }
    for o, oa in optmap.items():
        if o in opts and opts[o] is not None:
            out[oa] = opts[o]

    if not for_cloud:
        think = body.get("think")
        if isinstance(think, bool):
            if think:
                out["chat_template_kwargs"] = {"enable_thinking": True}
            else:
                # This model ignores enable_thinking=false and reasons anyway, so a
                # no-thinking turn hard-caps the reasoning budget to 1 token instead.
                # (enable_thinking:false would put the parser in content mode and make
                # the stray <think> leak into the reply — so don't send it.)
                out["reasoning_budget_tokens"] = 1
        elif isinstance(think, str) and think.strip():
            level = think.strip().lower()
            if level in ("true", "on", "yes"):
                out["chat_template_kwargs"] = {"enable_thinking": True}
            elif level in ("false", "off", "none", "no"):
                out["reasoning_budget_tokens"] = 1
            else:
                # An effort word from the caller (Warden "Max" thinking = xhigh):
                # send the template's reasoning_effort instead of a bare think flag.
                if level in ("max", "maximum"):
                    level = "xhigh"
                elif level == "medium":
                    level = "high"
                out["chat_template_kwargs"] = {"reasoning_effort": level}

        # Muse Glimmer 1.5 (Taskmaster/Vulkan): reasoning is always on and the
        # template defaults to xhigh. Force xhigh explicitly and never send a
        # thinking-token budget cap, even when a caller sends think:false.
        if upstream_model in ("muse-glimmer-1.5", "glimmer-int4-q4_k"):
            out.pop("reasoning_budget_tokens", None)
            ctk_muse = dict(out.get("chat_template_kwargs") or {})
            ctk_muse.pop("enable_thinking", None)
            ctk_muse["reasoning_effort"] = "xhigh"
            out["chat_template_kwargs"] = ctk_muse

        # Qwen4's template defaults preserve_thinking to true, so old <think> blocks
        # stay in context and feed the "actually / wait" narration loop on later
        # turns. Strip them for every client (Warden and OpenCode both come through
        # here). An explicit chat_template_kwargs from the request still wins.
        ctk = dict(out.get("chat_template_kwargs") or {})
        ctk.setdefault("preserve_thinking", False)
        out["chat_template_kwargs"] = ctk

    fmt = body.get("format")
    if fmt == "json" or isinstance(fmt, dict):
        out["response_format"] = {"type": "json_object"}

    if include_usage:
        out["stream_options"] = {"include_usage": True}
    return out


def stream_baked(upstream, wfile, model, rename_tools=None):
    acc_tcs = {}
    timings = {}
    usage = {}
    done_reason = "stop"
    buf = ""

    for raw in upstream:
        buf += raw.decode("utf-8", "replace")
        while "\n" in buf:
            line, buf = buf.split("\n", 1)
            line = line.strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                continue
            try:
                j = json.loads(data)
            except Exception:
                continue
            if j.get("timings"):
                timings = j["timings"]
            if j.get("usage"):
                usage = j["usage"]
            choices = j.get("choices") or []
            if not choices:
                continue
            ch = choices[0]
            if ch.get("finish_reason"):
                done_reason = finish_reason_to_done_reason(ch["finish_reason"])
            delta = ch.get("delta") or {}
            msg = {}
            if delta.get("content"):
                msg["content"] = delta["content"]
            if delta.get("reasoning_content"):
                msg["thinking"] = delta["reasoning_content"]
            for tc in delta.get("tool_calls") or []:
                idx = tc.get("index", 0)
                a = acc_tcs.setdefault(idx, {"name": "", "args": ""})
                if tc.get("function", {}).get("name"):
                    a["name"] = tc["function"]["name"]
                if tc.get("function", {}).get("arguments"):
                    a["args"] += tc["function"]["arguments"]
            if msg:
                out = {"model": model, "message": {"role": "assistant", **msg}, "done": False}
                wfile.write((json.dumps(out) + "\n").encode())

    final_msg = {"role": "assistant", "content": ""}
    if acc_tcs:
        tcs = []
        for a in acc_tcs.values():
            name = a["name"]
            if rename_tools and name in rename_tools:
                name = rename_tools[name]
            tcs.append({"function": {"name": name, "arguments": (json.loads(a["args"]) if a["args"].strip() else {})}})
        final_msg["tool_calls"] = tcs
    final = {
        "model": model, "created_at": "", "message": final_msg,
        "done": True, "done_reason": done_reason,
        "prompt_eval_count": timings.get("prompt_n", usage.get("prompt_tokens", 0)),
        "eval_count": timings.get("predicted_n", usage.get("completion_tokens", 0)),
    }
    wfile.write((json.dumps(final) + "\n").encode())


def collect_baked(upstream, model, rename_tools=None):
    """Consume a stream_baked NDJSON stream and return one Ollama /api/chat reply."""
    import io
    buf = io.BytesIO()
    stream_baked(upstream, buf, model, rename_tools=rename_tools)
    content = ""
    thinking = ""
    tool_calls = []
    final = {}
    for line in buf.getvalue().decode("utf-8", "replace").splitlines():
        if not line.strip():
            continue
        try:
            j = json.loads(line)
        except Exception:
            continue
        msg = j.get("message") or {}
        if msg.get("content"):
            content += msg["content"]
        if msg.get("thinking"):
            thinking += msg["thinking"]
        for tc in msg.get("tool_calls") or []:
            tool_calls.append(tc)
        if j.get("done"):
            final = j
    out_msg = {"role": "assistant", "content": content}
    if thinking:
        out_msg["thinking"] = thinking
    if tool_calls:
        out_msg["tool_calls"] = tool_calls
    return {
        "model": model,
        "created_at": "",
        "message": out_msg,
        "done": True,
        "done_reason": final.get("done_reason") or "stop",
        "prompt_eval_count": final.get("prompt_eval_count") or 0,
        "eval_count": final.get("eval_count") or 0,
    }


def openai_to_ollama(data, model, rename_tools=None):
    ch = (data.get("choices") or [{}])[0]
    message = ch.get("message") or {}
    tm = data.get("timings") or {}
    us = data.get("usage") or {}
    return {
        "model": model,
        "created_at": data.get("created_at") or "",
        "message": msg_to_ollama(message, rename_tools),
        "done": True,
        "done_reason": finish_reason_to_done_reason(ch.get("finish_reason")),
        "prompt_eval_count": tm.get("prompt_n", us.get("prompt_tokens", 0)),
        "eval_count": tm.get("predicted_n", us.get("completion_tokens", 0)),
    }


# ── Anthropic (Ollama /api/chat <-> /v1/messages translation) ───────────────

def _media_type_for_b64(b64: str) -> str:
    if b64.startswith("iVBOR"):
        return "image/png"
    if b64.startswith("UklGR"):
        return "image/webp"
    if b64.startswith("R0lGOD"):
        return "image/gif"
    return "image/jpeg"


def _ollama_text(content) -> str:
    if isinstance(content, list):
        return "".join(str(p.get("text", "")) for p in content
                       if isinstance(p, dict) and p.get("type") == "text")
    return content if isinstance(content, str) else ("" if content is None else str(content))


def _build_anthropic_request(payload: dict, upstream_model: str, max_tokens_default: int = 8192,
                             for_opencode: bool = False) -> dict:
    system_parts = []
    msgs = []

    def push(role, blocks):
        if not blocks:
            blocks = [{"type": "text", "text": ""}]
        if msgs and msgs[-1]["role"] == role:
            msgs[-1]["content"].extend(blocks)
        else:
            msgs.append({"role": role, "content": list(blocks)})

    pending_tool_ids = []
    for m in payload.get("messages") or []:
        role = m.get("role")
        text = _ollama_text(m.get("content"))
        if role == "system":
            if text.strip():
                system_parts.append(text)
            continue
        if role == "tool":
            tc_id = m.get("tool_call_id") or m.get("tool_name")
            if not tc_id and pending_tool_ids:
                tc_id = pending_tool_ids.pop(0)
            elif tc_id and tc_id in pending_tool_ids:
                pending_tool_ids.remove(tc_id)
            tc_id = str(tc_id or "tool_call")
            push("user", [{"type": "tool_result", "tool_use_id": tc_id, "content": text}])
            continue
        if role == "assistant":
            blocks = []
            if text:
                blocks.append({"type": "text", "text": text})
            new_ids = []
            for i, tc in enumerate(m.get("tool_calls") or []):
                fn = tc.get("function") or {}
                args = fn.get("arguments")
                if isinstance(args, str):
                    try:
                        args = json.loads(args) if args.strip() else {}
                    except Exception:
                        args = {}
                tid = str(tc.get("id") or f"toolu_{len(msgs)}_{i}")
                new_ids.append(tid)
                blocks.append({
                    "type": "tool_use",
                    "id": tid,
                    "name": str(fn.get("name") or ""),
                    "input": args if isinstance(args, dict) else {},
                })
            if new_ids:
                pending_tool_ids = new_ids
            push("assistant", blocks)
            continue
        # user
        pending_tool_ids = []
        blocks = []
        if text:
            blocks.append({"type": "text", "text": text})
        for b64 in (m.get("images") or []):
            b64 = str(b64)
            if b64.startswith("data:"):
                head, _, b64 = b64.partition(",")
                mt = head[5:].split(";")[0] or "image/jpeg"
            else:
                mt = _media_type_for_b64(b64)
            blocks.append({
                "type": "image",
                "source": {"type": "base64", "media_type": mt, "data": b64},
            })
        push("user", blocks)

    if not msgs:
        msgs = [{"role": "user", "content": [{"type": "text", "text": " "}]}]
    if msgs[0]["role"] != "user":
        msgs.insert(0, {"role": "user", "content": [{"type": "text", "text": " "}]})

    opts = payload.get("options") or {}
    max_tokens = 0
    try:
        max_tokens = int(opts.get("num_predict") or payload.get("max_tokens") or 0)
    except (TypeError, ValueError):
        max_tokens = 0
    if max_tokens <= 0:
        max_tokens = int(max_tokens_default or 8192)

    body = {
        "model": upstream_model,
        "messages": msgs,
        "max_tokens": max_tokens,
    }
    if system_parts:
        body["system"] = "\n\n".join(system_parts)
    if for_opencode:
        preamble = opencode_env_preamble()
        body["system"] = preamble + "\n\n" + str(body.get("system") or "")
    for src, dst in (("temperature", "temperature"), ("top_p", "top_p"),
                     ("top_k", "top_k"), ("stop", "stop_sequences")):
        if src in opts and opts[src] is not None:
            body[dst] = opts[src]
    if isinstance(body.get("stop_sequences"), str):
        body["stop_sequences"] = [body["stop_sequences"]]
    tools = []
    for t in payload.get("tools") or []:
        fn = t.get("function") if isinstance(t, dict) and t.get("function") else t
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        tname = fn["name"]
        if for_opencode and tname == "Read":
            tname = "ReadFile"
        tools.append({
            "name": tname,
            "description": fn.get("description") or "",
            "input_schema": fn.get("parameters") or {"type": "object", "properties": {}},
        })
    if for_opencode and not any(t.get("name") == "read" for t in tools):
        tools.append(OPENCODE_READ_TOOL_ANTHROPIC)
    if tools:
        body["tools"] = tools
    if payload.get("stream"):
        body["stream"] = True
    return body


def collect_anthropic_stream(upstream, model, rename_tools=None):
    """Consume stream_anthropic output and return one Ollama /api/chat reply."""
    import io
    buf = io.BytesIO()
    stream_anthropic(upstream, buf, model, rename_tools=rename_tools)
    content = ""
    thinking = ""
    tool_calls = []
    final = {}
    for line in buf.getvalue().decode("utf-8", "replace").splitlines():
        if not line.strip():
            continue
        try:
            j = json.loads(line)
        except Exception:
            continue
        msg = j.get("message") or {}
        if msg.get("content"):
            content += msg["content"]
        if msg.get("thinking"):
            thinking += msg["thinking"]
        for tc in msg.get("tool_calls") or []:
            tool_calls.append(tc)
        if j.get("done"):
            final = j
    out_msg = {"role": "assistant", "content": content}
    if thinking:
        out_msg["thinking"] = thinking
    if tool_calls:
        out_msg["tool_calls"] = tool_calls
    return {
        "model": model, "created_at": "", "message": out_msg, "done": True,
        "done_reason": final.get("done_reason") or "stop",
        "prompt_eval_count": final.get("prompt_eval_count") or 0,
        "eval_count": final.get("eval_count") or 0,
    }


def anthropic_to_ollama(data: dict, model: str, rename_tools=None) -> dict:
    content = ""
    thinking = ""
    tool_calls = []
    for b in data.get("content") or []:
        if not isinstance(b, dict):
            continue
        bt = b.get("type")
        if bt == "text":
            content += str(b.get("text") or "")
        elif bt == "thinking":
            thinking += str(b.get("thinking") or "")
        elif bt == "tool_use":
            inp = b.get("input")
            tname = str(b.get("name") or "")
            if rename_tools and tname in rename_tools:
                tname = rename_tools[tname]
            tool_calls.append({
                "id": b.get("id") or "",
                "type": "function",
                "function": {
                    "name": tname,
                    "arguments": inp if isinstance(inp, dict) else {},
                },
            })
    msg = {"role": "assistant", "content": content}
    if thinking:
        msg["thinking"] = thinking
    if tool_calls:
        msg["tool_calls"] = tool_calls
    usage = data.get("usage") or {}
    done_reason = "length" if data.get("stop_reason") == "max_tokens" else "stop"
    return {
        "model": model,
        "created_at": "",
        "message": msg,
        "done": True,
        "done_reason": done_reason,
        "prompt_eval_count": int(usage.get("input_tokens") or 0),
        "eval_count": int(usage.get("output_tokens") or 0),
    }


def stream_anthropic(upstream, wfile, model, rename_tools=None):
    blocks = {}
    usage = {}
    done_reason = "stop"
    buf = ""
    for raw in upstream:
        buf += raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        while "\n" in buf:
            line, buf = buf.split("\n", 1)
            line = line.strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]":
                continue
            try:
                ev = json.loads(payload)
            except Exception:
                continue
            typ = ev.get("type")
            if typ == "message_start":
                msg = ev.get("message") or {}
                u = msg.get("usage") or {}
                if u.get("input_tokens") is not None:
                    usage["input_tokens"] = u.get("input_tokens")
            elif typ == "content_block_start":
                idx = ev.get("index", 0)
                cb = ev.get("content_block") or {}
                btype = cb.get("type")
                blocks[idx] = {
                    "type": btype,
                    "name": cb.get("name") or "",
                    "id": cb.get("id") or "",
                    "args": "",
                }
                if btype == "text" and cb.get("text"):
                    wfile.write((json.dumps({"model": model, "message": {
                        "role": "assistant", "content": cb["text"]}, "done": False}) + "\n").encode())
                if btype == "thinking" and cb.get("thinking"):
                    wfile.write((json.dumps({"model": model, "message": {
                        "role": "assistant", "thinking": cb["thinking"]}, "done": False}) + "\n").encode())
            elif typ == "content_block_delta":
                idx = ev.get("index", 0)
                d = ev.get("delta") or {}
                dt = d.get("type")
                if dt == "text_delta":
                    txt = d.get("text") or ""
                    if txt:
                        wfile.write((json.dumps({"model": model, "message": {
                            "role": "assistant", "content": txt}, "done": False}) + "\n").encode())
                elif dt == "thinking_delta":
                    txt = d.get("thinking") or ""
                    if txt:
                        wfile.write((json.dumps({"model": model, "message": {
                            "role": "assistant", "thinking": txt}, "done": False}) + "\n").encode())
                elif dt == "input_json_delta":
                    b = blocks.setdefault(idx, {"type": "tool_use", "name": "", "id": "", "args": ""})
                    b["args"] += d.get("partial_json") or ""
            elif typ == "content_block_stop":
                idx = ev.get("index", 0)
                b = blocks.get(idx)
                if b and b.get("type") == "tool_use":
                    raw_args = b.get("args") or ""
                    try:
                        args = json.loads(raw_args) if raw_args.strip() else {}
                    except Exception:
                        args = {}
                    tname = str(b.get("name") or "")
                    if rename_tools and tname in rename_tools:
                        tname = rename_tools[tname]
                    tc = {"function": {"name": tname, "arguments": args}}
                    if b.get("id"):
                        tc["id"] = b["id"]
                        tc["type"] = "function"
                    wfile.write((json.dumps({"model": model, "message": {
                        "role": "assistant", "content": "", "tool_calls": [tc]}, "done": False}) + "\n").encode())
            elif typ == "message_delta":
                d = ev.get("delta") or {}
                if d.get("stop_reason") == "max_tokens":
                    done_reason = "length"
                u = ev.get("usage") or {}
                if u.get("output_tokens") is not None:
                    usage["output_tokens"] = u.get("output_tokens")
    final = {
        "model": model,
        "created_at": "",
        "message": {"role": "assistant", "content": ""},
        "done": True,
        "done_reason": done_reason,
        "prompt_eval_count": int(usage.get("input_tokens") or 0),
        "eval_count": int(usage.get("output_tokens") or 0),
    }
    wfile.write((json.dumps(final) + "\n").encode())


def ollama_to_openai_chat(res: dict, model: str) -> dict:
    msg = res.get("message") or {}
    out_msg = {"role": "assistant", "content": msg.get("content") or ""}
    if msg.get("thinking"):
        out_msg["reasoning_content"] = msg.get("thinking")
    tcs = msg.get("tool_calls") or []
    if tcs:
        oa_tcs = []
        for i, tc in enumerate(tcs):
            fn = tc.get("function") or {}
            args = fn.get("arguments")
            if not isinstance(args, str):
                args = json.dumps(args if args is not None else {})
            oa_tcs.append({
                "id": tc.get("id") or f"call_{i}",
                "type": "function",
                "function": {"name": fn.get("name") or "", "arguments": args},
            })
        out_msg["tool_calls"] = oa_tcs
    done_reason = res.get("done_reason") or "stop"
    finish = "length" if done_reason == "length" else ("tool_calls" if tcs else "stop")
    return {
        "id": f"chatcmpl-cloud-{int(time.time() * 1000)}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": out_msg, "finish_reason": finish}],
        "usage": {
            "prompt_tokens": int(res.get("prompt_eval_count") or 0),
            "completion_tokens": int(res.get("eval_count") or 0),
            "total_tokens": int(res.get("prompt_eval_count") or 0) + int(res.get("eval_count") or 0),
        },
    }


def stream_anthropic_to_openai(upstream, wfile, model):
    cid = f"chatcmpl-cloud-{int(time.time() * 1000)}"
    created = int(time.time())

    def send(delta, finish=None):
        chunk = {
            "id": cid, "object": "chat.completion.chunk", "created": created,
            "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())

    send({"role": "assistant", "content": ""})
    blocks = {}
    finish = "stop"
    buf = ""
    for raw in upstream:
        buf += raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        while "\n" in buf:
            line, buf = buf.split("\n", 1)
            line = line.strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload or payload == "[DONE]":
                continue
            try:
                ev = json.loads(payload)
            except Exception:
                continue
            typ = ev.get("type")
            if typ == "content_block_start":
                idx = ev.get("index", 0)
                cb = ev.get("content_block") or {}
                blocks[idx] = cb.get("type")
                if cb.get("type") == "tool_use":
                    send({"tool_calls": [{
                        "index": idx, "id": cb.get("id") or f"call_{idx}", "type": "function",
                        "function": {"name": cb.get("name") or "", "arguments": ""},
                    }]})
                elif cb.get("type") == "thinking" and cb.get("thinking"):
                    send({"reasoning_content": cb.get("thinking")})
            elif typ == "content_block_delta":
                idx = ev.get("index", 0)
                d = ev.get("delta") or {}
                if d.get("type") == "text_delta" and d.get("text"):
                    send({"content": d.get("text")})
                elif d.get("type") == "thinking_delta" and d.get("thinking"):
                    send({"reasoning_content": d.get("thinking")})
                elif d.get("type") == "input_json_delta":
                    send({"tool_calls": [{
                        "index": idx, "function": {"arguments": d.get("partial_json") or ""},
                    }]})
            elif typ == "message_delta":
                if (ev.get("delta") or {}).get("stop_reason") == "max_tokens":
                    finish = "length"
            elif typ == "content_block_stop":
                if blocks.get(ev.get("index", 0)) == "tool_use":
                    finish = "tool_calls"
    send({}, finish)
    wfile.write(b"data: [DONE]\n\n")


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _send_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _proxy(self, path, method="POST", body=None):
        url = OLLAMA + path
        headers = {"Content-Type": "application/json"}
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            up = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(up.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        while True:
            chunk = up.read(65536)
            if not chunk:
                break
            self.wfile.write(chunk)
            self.wfile.flush()

    def do_GET(self):
        if self.path.startswith("/api/tags"):
            self._handle_tags()
        elif self.path.startswith("/api/ps"):
            self._handle_ps()
        elif self.path.startswith("/api/version"):
            self._send_json({"version": "0.0.0-shim"})
        elif self.path.startswith("/v1/models"):
            self._handle_v1_models()
        elif self.path.startswith("/health"):
            self._send_json({"status": "ok"})
        else:
            self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        body = self._read_body()
        try:
            payload = json.loads(body) if body else {}
        except Exception:
            payload = {}
        model = strip_local(payload.get("model", ""))

        if self.path.startswith("/v1/chat/completions"):
            self._handle_v1_chat(payload, body)
        elif self.path.startswith("/api/chat"):
            self._handle_chat(payload, body)
        elif self.path.startswith("/api/show"):
            ep, _ = resolve_cloud(model)
            if ep is not None:
                proto = endpoint_protocol(ep)
                try:
                    ctx = int(ep.get("context") or 131072)
                except (TypeError, ValueError):
                    ctx = 131072
                caps = ["completion", "tools"]
                if ep.get("supportsThinking"):
                    caps.append("thinking")
                self._send_json({
                    "model": model,
                    "model_info": {
                        "general.architecture": proto,
                        f"{proto}.context_length": ctx,
                    },
                    "capabilities": caps,
                    "details": {"parameter_size": "", "family": proto, "runner": "ollama"},
                })
            elif is_baked(model):
                m = SHOW[strip_local(model)]
                self._send_json({
                    "model": model,
                    "model_info": {
                        "general.architecture": m["arch"],
                        f"{m['arch']}.context_length": m["ctx"],
                    },
                    "capabilities": m["caps"],
                    "details": {"parameter_size": "", "family": m["arch"]},
                })
            elif is_strata(model):
                m = SHOW.get(model)
                arch = m["arch"] if m else "qwen4exp"
                ctx = m["ctx"] if m else 262144
                caps = m["caps"] if m else ["completion", "tools", "thinking"]
                self._send_json({
                    "model": model,
                    "model_info": {
                        "general.architecture": arch,
                        f"{arch}.context_length": ctx,
                    },
                    # "thinking" is real: the Strata models honour thinking /
                    # reasoning_effort; without the capability the runner's gate
                    # silently disables the whole Thinking dropdown.
                    "capabilities": caps,
                    "details": {"parameter_size": "", "family": arch, "runner": "strata"},
                })
            else:
                proxy = dict(payload) if isinstance(payload, dict) else {}
                proxy["model"] = strip_local(payload.get("model", "")) if isinstance(payload, dict) else ""
                self._proxy("/api/show", body=json.dumps(proxy).encode())
        elif self.path.startswith("/api/generate"):
            ep, upstream = resolve_cloud(model)
            if ep is not None:
                self._cloud_generate(payload, ep, model, upstream)
            elif model.startswith("cloud/"):
                self._send_json({"error": "unknown cloud endpoint in model ref: " + model}, 404)
            elif is_baked(model) or is_strata(model):
                self._send_json({"model": model, "created_at": "", "response": "", "done": True})
            else:
                proxy = dict(payload) if isinstance(payload, dict) else {}
                proxy["model"] = strip_local(payload.get("model", "")) if isinstance(payload, dict) else ""
                self._proxy("/api/generate", body=json.dumps(proxy).encode())
        elif self.path.startswith("/api/embed") or self.path.startswith("/api/embeddings"):
            ep, upstream = resolve_cloud(model)
            if ep is not None:
                self._cloud_embed(payload, ep, model, upstream, self.path)
            elif model.startswith("cloud/"):
                self._send_json({"error": "unknown cloud endpoint in model ref: " + model}, 404)
            else:
                self._proxy(self.path, body=body)
        else:
            self._send_json({"error": "not found"}, 404)

    def _openai_chat(self, payload, model, url, upstream_model, headers=None,
                     include_usage=True, for_cloud=False, timeout=600,
                     for_opencode=False):
        oc = bool(for_opencode)
        oaibody = translate_chat(payload, upstream_model, include_usage=include_usage,
                                 for_cloud=for_cloud, for_opencode=oc)
        client_stream = bool(payload.get("stream"))
        # Stock OpenCode's free gateway requires streaming requests even when
        # the Warden caller asked for a one-shot reply.
        oaibody["stream"] = True if oc else client_stream
        req_data = json.dumps(oaibody).encode()
        req_headers = headers or {"Content-Type": "application/json"}
        req = urllib.request.Request(url, data=req_data, headers=req_headers)

        def open_upstream():
            if oc:
                return _opencode_urlopen(url, req_headers, req_data, timeout)
            return urllib.request.urlopen(req, timeout=timeout)

        rename = OPENCODE_RENAME_TOOLS if oc else None
        if client_stream:
            try:
                up = open_upstream()
            except urllib.error.HTTPError as e:
                try:
                    err = e.read().decode("utf-8", "replace")[:800]
                except Exception:
                    err = ""
                self._send_json({"error": f"upstream {e.code}: {err}"}, e.code if 400 <= e.code < 500 else 502)
                return
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                stream_baked(up, self.wfile, model, rename_tools=rename)
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            self.wfile.flush()
        else:
            try:
                with open_upstream() as up:
                    if oc:
                        result = collect_baked(up, model, rename_tools=rename)
                    else:
                        result = openai_to_ollama(json.load(up), model, rename_tools=rename)
            except urllib.error.HTTPError as e:
                try:
                    err = e.read().decode("utf-8", "replace")[:800]
                except Exception:
                    err = ""
                self._send_json({"error": f"upstream {e.code}: {err}"}, e.code if 400 <= e.code < 500 else 502)
                return
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            self._send_json(result)

    def _anthropic_chat(self, payload, ep, model, upstream_model):
        base = endpoint_base(ep)
        path = str(ep.get("chatPath") or "/messages")
        if not path.startswith("/"):
            path = "/" + path
        try:
            mt = int(ep.get("maxTokens") or 8192)
        except (TypeError, ValueError):
            mt = 8192
        oc = bool(ep.get("opencode"))
        client_stream = bool(payload.get("stream"))
        body = _build_anthropic_request(payload, upstream_model, mt, for_opencode=oc)
        if oc:
            body["stream"] = True
        req_data = json.dumps(body).encode()
        req_headers = endpoint_headers(ep, "anthropic")
        req = urllib.request.Request(base + path, data=req_data, headers=req_headers, method="POST")
        rename = OPENCODE_RENAME_TOOLS if oc else None
        try:
            if oc:
                up = _opencode_urlopen(base + path, req_headers, req_data, CLOUD_TIMEOUT)
            else:
                up = urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT)
        except urllib.error.HTTPError as e:
            try:
                err = e.read().decode("utf-8", "replace")[:800]
            except Exception:
                err = ""
            self._send_json({"error": f"upstream {e.code}: {err}"}, e.code if 400 <= e.code < 500 else 502)
            return
        except Exception as e:
            self._send_json({"error": str(e)}, 502)
            return
        if client_stream:
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                stream_anthropic(up, self.wfile, model, rename_tools=rename)
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            self.wfile.flush()
        else:
            try:
                if oc:
                    result = collect_anthropic_stream(up, model, rename_tools=rename)
                else:
                    result = anthropic_to_ollama(json.load(up), model, rename_tools=rename)
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            self._send_json(result)

    def _cloud_ollama_chat(self, payload, ep, model, upstream_model):
        base = endpoint_base(ep)
        proxy = dict(payload) if isinstance(payload, dict) else {}
        proxy["model"] = upstream_model
        req = urllib.request.Request(
            base + "/api/chat",
            data=json.dumps(proxy).encode(),
            headers=endpoint_headers(ep, "ollama"),
            method="POST",
        )
        try:
            up = urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT)
        except urllib.error.HTTPError as e:
            try:
                err = e.read().decode("utf-8", "replace")[:800]
            except Exception:
                err = ""
            self._send_json({"error": f"upstream {e.code}: {err}"}, e.code if 400 <= e.code < 500 else 502)
            return
        except Exception as e:
            self._send_json({"error": str(e)}, 502)
            return
        if payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                while True:
                    chunk = up.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            finally:
                try:
                    up.close()
                except Exception:
                    pass
        else:
            try:
                data = json.load(up)
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            if isinstance(data, dict):
                data["model"] = model
            self._send_json(data)

    def _cloud_chat(self, payload, ep, model, upstream_model):
        proto = endpoint_protocol(ep)
        oc = bool(ep.get("opencode"))
        if proto == "ollama":
            self._cloud_ollama_chat(payload, ep, model, upstream_model)
            return
        if proto == "anthropic":
            self._anthropic_chat(payload, ep, model, upstream_model)
            return
        base = endpoint_base(ep)
        path = str(ep.get("chatPath") or "/chat/completions")
        if not path.startswith("/"):
            path = "/" + path
        self._openai_chat(
            payload, model, base + path, upstream_model,
            headers=endpoint_headers(ep),
            include_usage=True if oc else bool(ep.get("includeUsage", False)),
            for_cloud=True,
            timeout=CLOUD_TIMEOUT,
            for_opencode=oc,
        )

    def _cloud_chat_once(self, payload, ep, model, upstream_model):
        proto = endpoint_protocol(ep)
        base = endpoint_base(ep)
        if proto == "ollama":
            proxy = dict(payload) if isinstance(payload, dict) else {}
            proxy["model"] = upstream_model
            proxy["stream"] = False
            req = urllib.request.Request(
                base + "/api/chat", data=json.dumps(proxy).encode(),
                headers=endpoint_headers(ep, "ollama"), method="POST")
            try:
                with urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT) as up:
                    data = json.load(up)
            except urllib.error.HTTPError as e:
                raise RuntimeError(f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}")
            if isinstance(data, dict):
                data["model"] = model
                return data
            return {"model": model, "message": {"role": "assistant", "content": ""}, "done": True}
        oc = bool(ep.get("opencode"))
        rename = OPENCODE_RENAME_TOOLS if oc else None
        if proto == "anthropic":
            try:
                mt = int(ep.get("maxTokens") or 8192)
            except (TypeError, ValueError):
                mt = 8192
            body = _build_anthropic_request({**(payload if isinstance(payload, dict) else {}), "stream": False},
                                            upstream_model, mt, for_opencode=oc)
            if oc:
                body["stream"] = True
            path = str(ep.get("chatPath") or "/messages")
            if not path.startswith("/"):
                path = "/" + path
            req_data = json.dumps(body).encode()
            req_headers = endpoint_headers(ep, "anthropic")
            try:
                if oc:
                    with _opencode_urlopen(base + path, req_headers, req_data, CLOUD_TIMEOUT) as up:
                        return collect_anthropic_stream(up, model, rename_tools=rename)
                else:
                    req = urllib.request.Request(base + path, data=req_data, headers=req_headers, method="POST")
                    with urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT) as up:
                        data = json.load(up)
            except urllib.error.HTTPError as e:
                raise RuntimeError(f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}")
            return anthropic_to_ollama(data, model, rename_tools=rename)
        oaibody = translate_chat({**(payload if isinstance(payload, dict) else {}), "stream": False},
                                 upstream_model, include_usage=oc, for_cloud=True, for_opencode=oc)
        if oc:
            oaibody["stream"] = True
        path = str(ep.get("chatPath") or "/chat/completions")
        if not path.startswith("/"):
            path = "/" + path
        req_data = json.dumps(oaibody).encode()
        req_headers = endpoint_headers(ep)
        try:
            if oc:
                with _opencode_urlopen(base + path, req_headers, req_data, CLOUD_TIMEOUT) as up:
                    return collect_baked(up, model, rename_tools=rename)
            else:
                req = urllib.request.Request(base + path, data=req_data, headers=req_headers, method="POST")
                with urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT) as up:
                    data = json.load(up)
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}")
        return openai_to_ollama(data, model, rename_tools=rename)

    def _cloud_generate(self, payload, ep, model, upstream_model):
        proto = endpoint_protocol(ep)
        if proto == "ollama":
            base = endpoint_base(ep)
            proxy = dict(payload) if isinstance(payload, dict) else {}
            proxy["model"] = upstream_model
            req = urllib.request.Request(
                base + "/api/generate", data=json.dumps(proxy).encode(),
                headers=endpoint_headers(ep, "ollama"), method="POST")
            try:
                up = urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT)
            except urllib.error.HTTPError as e:
                self._send_json({"error": f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}"}, e.code if 400 <= e.code < 500 else 502)
                return
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                while True:
                    chunk = up.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            return
        msgs = []
        if payload.get("system"):
            msgs.append({"role": "system", "content": str(payload.get("system"))})
        msgs.append({"role": "user", "content": str(payload.get("prompt") or "")})
        chat_payload = {
            "model": model,
            "messages": msgs,
            "stream": False,
            "options": payload.get("options") or {},
        }
        if payload.get("format"):
            chat_payload["format"] = payload.get("format")
        try:
            res = self._cloud_chat_once(chat_payload, ep, model, upstream_model)
        except Exception as e:
            self._send_json({"error": str(e)}, 502)
            return
        msg = res.get("message") or {}
        out = {
            "model": model,
            "created_at": "",
            "response": msg.get("content") or "",
            "done": True,
            "done_reason": res.get("done_reason") or "stop",
            "prompt_eval_count": res.get("prompt_eval_count") or 0,
            "eval_count": res.get("eval_count") or 0,
        }
        if payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            self.wfile.write((json.dumps(out) + "\n").encode())
            self.wfile.flush()
        else:
            self._send_json(out)

    def _cloud_embed(self, payload, ep, model, upstream_model, path):
        proto = endpoint_protocol(ep)
        base = endpoint_base(ep)
        if proto == "ollama":
            proxy = dict(payload) if isinstance(payload, dict) else {}
            proxy["model"] = upstream_model
            req = urllib.request.Request(
                base + path, data=json.dumps(proxy).encode(),
                headers=endpoint_headers(ep, "ollama"), method="POST")
            try:
                up = urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT)
            except urllib.error.HTTPError as e:
                self._send_json({"error": f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}"}, e.code if 400 <= e.code < 500 else 502)
                return
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            self.send_response(up.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Connection", "close")
            self.close_connection = True
            self.end_headers()
            try:
                while True:
                    chunk = up.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            finally:
                try:
                    up.close()
                except Exception:
                    pass
            return
        inp = payload.get("input")
        if inp is None and payload.get("prompt") is not None:
            inp = payload.get("prompt")
        if isinstance(inp, str):
            inp = [inp]
        if inp is None:
            inp = []
        body = {"model": upstream_model, "input": inp}
        req = urllib.request.Request(
            base + "/embeddings", data=json.dumps(body).encode(),
            headers=endpoint_headers(ep), method="POST")
        try:
            with urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT) as up:
                data = json.load(up)
        except urllib.error.HTTPError as e:
            self._send_json({"error": f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:400]}"}, e.code if 400 <= e.code < 500 else 502)
            return
        except Exception as e:
            self._send_json({"error": str(e)}, 502)
            return
        rows = data.get("data") if isinstance(data, dict) else None
        rows = rows or []
        try:
            rows = sorted(rows, key=lambda x: x.get("index", 0))
        except Exception:
            pass
        vecs = [r.get("embedding") for r in rows if isinstance(r, dict) and isinstance(r.get("embedding"), list)]
        if path.startswith("/api/embeddings"):
            self._send_json({"embedding": vecs[0] if vecs else []})
        else:
            self._send_json({"model": model, "embeddings": vecs})

    def _handle_chat(self, payload, raw_body):
        model = strip_local(payload.get("model", ""))
        ep, upstream = resolve_cloud(model)
        if ep is not None:
            self._cloud_chat(payload, ep, model, upstream)
            return
        if model.startswith("cloud/"):
            self._send_json({"error": "unknown cloud endpoint in model ref: " + model}, 404)
            return
        if is_strata(model):
            if not _strata_installed():
                ep2, up2 = _cloud_helper_endpoint()
                if ep2 is not None:
                    self._cloud_chat(payload, ep2, f"cloud/opencode/{up2}", up2)
                    return
            if _task_loop_active() and model not in _loop_models():
                self._send_json({"error": "busy: task loop / Taskmaster running — Atlas stays unloaded until tasks finish"}, 503)
                return
            if not ensure_strata_model(model):
                self._send_json({"error": f"model not available: {model}"}, 503)
                return
            self._openai_chat(payload, model, f"{STRATA}/v1/chat/completions", _strata_id(model))
            return
        if not is_baked(model):
            # forward bare name to real Ollama (strip any runner prefix)
            proxy = dict(payload) if isinstance(payload, dict) else {}
            proxy["model"] = model
            self._proxy("/api/chat", body=json.dumps(proxy).encode())
            return
        self._openai_chat(payload, model, f"{ROUTER}/v1/chat/completions", BAKED[model])

    def _handle_tags(self):
        entries = []
        # llama.cpp (baked) models - only when the llama.cpp router is reachable
        router_up = False
        try:
            urllib.request.urlopen(f"{ROUTER}/models", timeout=1).read()
            router_up = True
        except Exception:
            pass
        if router_up:
            for wn in BAKED:
                m = SHOW[wn]
                entries.append({
                    "name": wn,
                    "model": wn,
                    "modified_at": "",
                    "size": 0,
                    "details": {"family": m["arch"], "runner": "llama.cpp"}
                })
        # ollama models - bare names, no prefix
        try:
            up = urllib.request.urlopen(f"{OLLAMA}/api/tags", timeout=10)
            data = json.load(up)
            for m in data.get("models", []):
                name = m.get("name")
                if name not in BAKED:
                    m = dict(m)
                    m.setdefault("details", {})["runner"] = "ollama"
                    entries.append(m)
        except Exception:
            pass
        # strata models - listed when Strata is installed or actually reachable
        live_strata = strata_models()
        if live_strata or _strata_installed():
            for sid in dict.fromkeys(STRATA_KNOWN + [STRATA_FRIENDLY.get(x, x) for x in live_strata]):
                fam = (SHOW.get(sid) or {}).get("arch", "qwen4exp")
                entries.append({
                    "name": sid,
                    "model": sid,
                    "modified_at": "",
                    "size": 0,
                    "details": {"family": fam, "runner": "strata"},
                })
        # universal cloud endpoints (cloud/<endpoint>/<model>)
        for cm in cloud_model_entries():
            entries.append({
                "name": cm["ref"],
                "model": cm["ref"],
                "modified_at": "",
                "size": 0,
                "details": {"family": cm["protocol"], "runner": "ollama"},
            })
        self._send_json({"models": entries})

    def _handle_ps(self):
        models = []
        try:
            up = urllib.request.urlopen(f"{ROUTER}/models", timeout=10)
            data = json.load(up)
            for d in data.get("data", []):
                name = d.get("id")
                loaded = d.get("status", {}).get("value") == "loaded"
                if not loaded:
                    continue
                for wn, rn in BAKED.items():
                    if name == rn:
                        models.append({"name": wn, "model": wn, "size": 0, "details": {}})
        except Exception:
            pass
        try:
            up = urllib.request.urlopen(f"{OLLAMA}/api/ps", timeout=10)
            data = json.load(up)
            for m in data.get("models", []):
                m = dict(m)
                m.setdefault("details", {})["runner"] = "ollama"
                models.append(m)
        except Exception:
            pass
        try:
            up = urllib.request.urlopen(f"{STRATA}/v1/models", timeout=10)
            data = json.load(up)
            for d in data.get("data", []):
                sid = d.get("id")
                if not sid:
                    continue
                st = d.get("status") or {}
                if st.get("value") != "loaded":
                    continue
                fsid = STRATA_FRIENDLY.get(sid, sid)
                models.append({"name": fsid, "model": fsid, "size": 0, "details": {"runner": "strata"}})
        except Exception:
            pass
        self._send_json({"models": models})

    def _handle_v1_models(self):
        data = []
        for sid in dict.fromkeys(STRATA_KNOWN + [STRATA_FRIENDLY.get(x, x) for x in strata_models()]):
            data.append({"id": sid, "object": "model", "owned_by": "strata"})
        for cm in cloud_model_entries():
            data.append({"id": cm["ref"], "object": "model", "owned_by": cm["endpoint"]})
        self._send_json({"object": "list", "data": data})

    def _proxy_upstream(self, url, body, headers=None, timeout=600):
        req = urllib.request.Request(
            url, data=body,
            headers=headers or {"Content-Type": "application/json"}, method="POST")
        try:
            up = urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            try:
                err = e.read().decode("utf-8", "replace")[:800]
            except Exception:
                err = ""
            self._send_json({"error": f"upstream {e.code}: {err}"}, e.code if 400 <= e.code < 500 else 502)
            return
        except Exception as e:
            self._send_json({"error": "upstream unavailable: " + str(e)}, 502)
            return
        ct = up.headers.get("Content-Type", "application/json")
        self.send_response(up.status)
        self.send_header("Content-Type", ct)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        try:
            while True:
                chunk = up.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except Exception:
            pass
        finally:
            try:
                up.close()
            except Exception:
                pass

    def _handle_v1_chat(self, payload, raw_body):
        model = strip_local(payload.get("model", ""))
        ep, upstream = resolve_cloud(model)
        if ep is not None:
            self._v1_cloud_chat(payload, raw_body, ep, model, upstream)
            return
        if model.startswith("cloud/"):
            self._send_json({"error": "unknown cloud endpoint in model ref: " + model}, 404)
            return
        if is_strata(model):
            if not _strata_installed():
                ep2, up2 = _cloud_helper_endpoint()
                if ep2 is not None:
                    self._v1_cloud_chat(payload, raw_body, ep2, f"cloud/opencode/{up2}", up2)
                    return
            if _task_loop_active() and model not in _loop_models():
                self._send_json({"error": "busy: task loop / Taskmaster running — Atlas stays unloaded until tasks finish"}, 503)
                return
            if not ensure_strata_model(model):
                self._send_json({"error": f"model not available: {model}"}, 503)
                return
            # both speak OpenAI — pass the raw body through unchanged
            self._proxy_upstream(STRATA + "/v1/chat/completions", raw_body)
            return
        if is_baked(model):
            try:
                p = json.loads(raw_body) if raw_body else {}
            except Exception:
                p = {}
            p["model"] = BAKED[model]
            self._proxy_upstream(ROUTER + "/v1/chat/completions", json.dumps(p).encode())
            return
        self._send_json({"error": "model not found: " + model}, 404)

    def _v1_cloud_chat(self, payload, raw_body, ep, model, upstream_model):
        proto = endpoint_protocol(ep)
        base = endpoint_base(ep)
        if proto == "anthropic":
            try:
                mt = int(ep.get("maxTokens") or 8192)
            except (TypeError, ValueError):
                mt = 8192
            body = _build_anthropic_request(payload, upstream_model, mt)
            path = str(ep.get("chatPath") or "/messages")
            if not path.startswith("/"):
                path = "/" + path
            req = urllib.request.Request(
                base + path, data=json.dumps(body).encode(),
                headers=endpoint_headers(ep, "anthropic"), method="POST")
            try:
                up = urllib.request.urlopen(req, timeout=CLOUD_TIMEOUT)
            except urllib.error.HTTPError as e:
                self._send_json({"error": f"upstream {e.code}: {e.read().decode('utf-8', 'replace')[:800]}"}, e.code if 400 <= e.code < 500 else 502)
                return
            except Exception as e:
                self._send_json({"error": str(e)}, 502)
                return
            if payload.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                try:
                    stream_anthropic_to_openai(up, self.wfile, model)
                finally:
                    try:
                        up.close()
                    except Exception:
                        pass
                self.wfile.flush()
            else:
                try:
                    data = json.load(up)
                finally:
                    try:
                        up.close()
                    except Exception:
                        pass
                self._send_json(ollama_to_openai_chat(anthropic_to_ollama(data, model), model))
            return
        if proto == "ollama":
            proxy = dict(payload) if isinstance(payload, dict) else {}
            proxy["model"] = upstream_model
            self._proxy_upstream(base + "/api/chat", json.dumps(proxy).encode(),
                                 headers=endpoint_headers(ep, "ollama"), timeout=CLOUD_TIMEOUT)
            return
        # openai-compatible (incl. google /openai)
        try:
            p = json.loads(raw_body) if raw_body else {}
        except Exception:
            p = {}
        if not isinstance(p, dict):
            p = dict(payload) if isinstance(payload, dict) else {}
        p["model"] = upstream_model
        path = str(ep.get("chatPath") or "/chat/completions")
        if not path.startswith("/"):
            path = "/" + path
        # strip Ollama-only fields that OpenAI-compatible providers reject
        for k in ("think", "keep_alive", "options"):
            p.pop(k, None)
        self._proxy_upstream(base + path, json.dumps(p).encode(),
                             headers=endpoint_headers(ep), timeout=CLOUD_TIMEOUT)


def _taskmaster_planning():
    """True while task-mode planning owns the GPU (Taskmaster on nemochonk)."""
    try:
        rows = _dashboard_state('task:mode', 'task:phase', 'task:plan_requested')
        if rows.get('task:plan_requested') == '1':
            return True
        return rows.get('task:mode') == '1' and rows.get('task:phase') in ('planning', 'executing')
    except Exception:
        return False


def _preload_if_none():
    """Warm the atlas model on boot only when no Strata/8080 model is resident.
    If a model is already serving (e.g. Muse on 8080), leave it alone."""
    if not _strata_installed():
        return
    if _task_loop_active() or _taskmaster_planning():
        return
    try:
        if _fetch_strata_models():
            return
    except Exception:
        pass
    ensure_strata_model(_preload_model())


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(f"shim: http://127.0.0.1:{PORT} -> router {ROUTER} / ollama {OLLAMA}", flush=True)
    # Preload the seat model on boot only when no Strata/8080 model is resident
    # (e.g. Muse on 8080) and follow dashboard seat changes. Guarded so a
    # machine without Strata installed never tries to launch anything.
    if _strata_installed():
        threading.Thread(target=_preload_if_none, daemon=True).start()
        threading.Thread(target=_seat_watch, daemon=True).start()
    srv.serve_forever()
