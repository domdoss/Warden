/**
 * /api/video — bridge to the local ComfyUI instance used for video generation.
 *
 * Warden's own imagegen tab is SD.cpp-based; video generation lives in ComfyUI
 * (default :8190). This endpoint proxies status/queue/history/prompt/view and
 * exposes reusable workflow JSONs so the desktop can render a video-gen panel.
 *
 * All requests go to COMFYUI_VIDEO_URL (default http://127.0.0.1:8190).
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';

const COMFYUI_BASE = (process.env.COMFYUI_VIDEO_URL || 'http://127.0.0.1:8190').replace(/\/+$/, '');
const PROXY_TIMEOUT = 15000;
const WORKFLOW_DIRS = [
    process.env.VIDEO_WORKFLOW_DIR || '',
    path.join(os.homedir(), 'ComfyUI', 'user', 'default', 'workflows'),
    path.join(process.cwd(), 'data', 'video-workflows'),
].filter(Boolean);

const MIME: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.gif': 'image/gif',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.json': 'application/json',
};

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function writeError(res: http.ServerResponse, message: string, status = 400): void {
    writeJson(res, status, { error: message });
}

async function readJsonBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function proxyJson(res: http.ServerResponse, endpoint: string, init?: RequestInit): Promise<void> {
    const url = `${COMFYUI_BASE}${endpoint}`;
    const upstream = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(PROXY_TIMEOUT),
        headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    });
    const text = await upstream.text();
    let data: unknown = text;
    try {
        data = JSON.parse(text);
    } catch {
        /* non-JSON upstream body */
    }
    writeJson(res, upstream.status, data);
}

function workflowFiles(): Array<{ name: string; path: string }> {
    const out: Array<{ name: string; path: string }> = [];
    for (const dir of WORKFLOW_DIRS) {
        try {
            if (!fs.existsSync(dir)) continue;
            for (const entry of fs.readdirSync(dir)) {
                if (!entry.toLowerCase().endsWith('.json')) continue;
                out.push({ name: entry, path: path.join(dir, entry) });
            }
        } catch {
            /* best effort */
        }
    }
    return out;
}

export async function handleVideoRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    // GET /api/video/status — ComfyUI system stats (VRAM, versions, queue depth).
    if (req.method === 'GET' && pathname === '/api/video/status') {
        try {
            await proxyJson(res, '/system_stats');
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 502);
        }
        return true;
    }

    // GET /api/video/queue — pending/running jobs.
    if (req.method === 'GET' && pathname === '/api/video/queue') {
        try {
            await proxyJson(res, '/queue');
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 502);
        }
        return true;
    }

    // GET /api/video/history?max_items=20 — finished jobs (videos appear under outputs).
    if (req.method === 'GET' && pathname === '/api/video/history') {
        try {
            const url = new URL(req.url ?? '', 'http://localhost');
            const max = Math.max(1, Math.min(200, Number(url.searchParams.get('max_items') ?? '20')));
            await proxyJson(res, `/history?max_items=${max}`);
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 502);
        }
        return true;
    }

    // POST /api/video/prompt — queue a workflow graph.
    if (req.method === 'POST' && pathname === '/api/video/prompt') {
        try {
            const body = await readJsonBody(req, readBodyFn);
            await proxyJson(res, '/prompt', { method: 'POST', body: JSON.stringify(body) });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 502);
        }
        return true;
    }

    // GET /api/video/view?filename=...&subfolder=...&type=output — proxy media bytes.
    if (req.method === 'GET' && pathname === '/api/video/view') {
        try {
            const url = new URL(req.url ?? '', 'http://localhost');
            const filename = url.searchParams.get('filename') ?? '';
            const subfolder = url.searchParams.get('subfolder') ?? '';
            const type = url.searchParams.get('type') ?? 'output';
            if (!filename) return writeError(res, 'filename required'), true;
            const qs = new URLSearchParams({ filename, subfolder, type }).toString();
            const upstream = await fetch(`${COMFYUI_BASE}/view?${qs}`, {
                signal: AbortSignal.timeout(PROXY_TIMEOUT),
            });
            if (!upstream.ok) return writeError(res, `ComfyUI view failed (${upstream.status})`, 502), true;
            const buf = Buffer.from(await upstream.arrayBuffer());
            const ext = path.extname(filename).toLowerCase();
            res.writeHead(200, {
                'Content-Type': MIME[ext] || 'application/octet-stream',
                'Content-Length': buf.length,
            });
            res.end(buf);
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 502);
        }
        return true;
    }

    // GET /api/video/workflows — list reusable workflow JSONs on disk.
    if (req.method === 'GET' && pathname === '/api/video/workflows') {
        const files = workflowFiles().map((f) => f.name);
        writeJson(res, 200, { workflows: files });
        return true;
    }

    // GET /api/video/workflows/<name> — return a workflow JSON.
    const wfMatch = pathname.match(/^\/api\/video\/workflows\/([A-Za-z0-9._\-]+)$/);
    if (req.method === 'GET' && wfMatch) {
        const name = decodeURIComponent(wfMatch[1]);
        if (!name.toLowerCase().endsWith('.json')) return writeError(res, 'invalid workflow'), true;
        const found = workflowFiles().find((f) => f.name === name);
        if (!found) return writeError(res, 'workflow not found', 404), true;
        try {
            const content = JSON.parse(fs.readFileSync(found.path, 'utf-8'));
            writeJson(res, 200, { name, workflow: content });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 500);
        }
        return true;
    }

    return false;
}
