/**
 * /api/opencode — a literal OpenCode session for the dashboard console.
 *
 * Uses the OpenCode CLI against the running background service:
 *   - creates/reuses a session titled "Warden Dash"
 *   - prompts it with `opencode run --auto`
 *   - reads the transcript with `opencode session export`
 *
 * The console widget's input posts here when the CONSOLE page is active.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';

const pexec = promisify(execFile);
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const STATE_FILE = path.join(DATA_DIR, 'opencode-dash.json');
const TITLE = 'Warden Dash';
const CWD = process.env.OPENCODE_DASH_CWD || process.env.HOME || '/home/dominic';

interface DashState {
    id: string | null;
}

function readState(): DashState {
    try {
        const d = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        return { id: d && typeof d.id === 'string' ? d.id : null };
    } catch {
        return { id: null };
    }
}

function writeState(s: DashState): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
}

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

function writeError(res: http.ServerResponse, message: string, status = 400): void {
    writeJson(res, status, { error: message });
}

function isLocal(req: http.IncomingMessage): boolean {
    const ip = String(req.socket.remoteAddress || '');
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

async function readBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function listSessions(): Promise<any[]> {
    const { stdout } = await pexec('opencode', ['session', 'list', '--format', 'json'], {
        timeout: 20000,
        maxBuffer: 16 * 1024 * 1024,
        cwd: CWD,
    });
    return JSON.parse(stdout);
}

async function ensureSessionId(): Promise<string | null> {
    const st = readState();
    if (st.id) return st.id;
    try {
        const list = await listSessions();
        const match = list.find((s: any) => String(s.title || '').trim() === TITLE);
        if (match) {
            writeState({ id: match.id });
            return match.id;
        }
    } catch {
        /* no session yet */
    }
    return null;
}

async function exportSession(id: string): Promise<any> {
    const { stdout } = await pexec('opencode', ['session', 'export', id], {
        timeout: 30000,
        maxBuffer: 64 * 1024 * 1024,
        cwd: CWD,
    });
    return JSON.parse(stdout);
}

function toTranscript(data: any): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    const messages = data && Array.isArray(data.messages) ? data.messages : [];
    for (const m of messages) {
        if (m.type === 'user') {
            out.push({ role: 'user', text: String(m.text || ''), time: m.time?.created ?? null });
        } else if (m.type === 'assistant') {
            const parts = Array.isArray(m.content) ? m.content : [];
            const text = parts.filter((p: any) => p.type === 'text').map((p: any) => String(p.text || '')).join('\n').trim();
            const tools = parts.filter((p: any) => p.type === 'tool').map((p: any) => String(p.tool || p.name || 'tool'));
            out.push({ role: 'assistant', text, tools, time: m.time?.created ?? null, model: m.model?.id ?? null });
        }
    }
    return out;
}

const UI_STATE_FILE = path.join(DATA_DIR, 'opencode-ui.json');

function readUiState(): { index: number } {
    try {
        const d = JSON.parse(fs.readFileSync(UI_STATE_FILE, 'utf-8'));
        return { index: typeof d.index === 'number' ? d.index : 0 };
    } catch {
        return { index: 0 };
    }
}

function writeUiState(s: { index: number }): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(UI_STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
}

async function apiCall(args: string[]): Promise<any> {
    const { stdout } = await pexec('opencode', ['api', ...args], { timeout: 20000, maxBuffer: 32 * 1024 * 1024, cwd: CWD });
    const text = stdout.trim();
    return text ? JSON.parse(text) : null;
}

/**
 * The session's model menu. 110 models is a scroll-forever list for a compass
 * with two arrows, so the menu is a short allow-list kept in
 * data/opencode-models.json ({ allow: [{providerID, modelID}] }). A missing or
 * unreadable file falls back to the four models the desktop is built around.
 */
const MODELS_FILE = path.join(DATA_DIR, 'opencode-models.json');

const DEFAULT_ALLOW: Array<{ providerID: string; modelID: string }> = [
    { providerID: 'deepseek', modelID: 'deepseek-v4-pro' },
    { providerID: 'deepseek', modelID: 'deepseek-flash' },
    { providerID: 'strata', modelID: 'qwen4-35b-a3b-unlocked' },
    { providerID: 'strata', modelID: 'qwen3.8-flash-next-iq3_s' },
];

function readAllow(): Array<{ providerID: string; modelID: string }> {
    try {
        const d = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf-8'));
        const list = Array.isArray(d?.allow) ? d.allow : null;
        if (!list || !list.length) return DEFAULT_ALLOW;
        const out = list
            .map((m: any) => ({ providerID: String(m?.providerID ?? ''), modelID: String(m?.modelID ?? '') }))
            .filter((m: { providerID: string; modelID: string }) => m.providerID && m.modelID);
        return out.length ? out : DEFAULT_ALLOW;
    } catch {
        return DEFAULT_ALLOW;
    }
}

async function modelList(): Promise<any[]> {
    const r = await apiCall(['model.list']);
    const all: any[] = Array.isArray(r?.data) ? r.data : [];
    const allow = readAllow();
    const picked: any[] = [];
    for (const want of allow) {
        const hit = all.find((m) => {
            const id = String(m?.modelID ?? m?.id ?? '');
            return id === want.modelID && String(m?.providerID ?? '') === want.providerID;
        });
        if (hit && !picked.includes(hit)) picked.push(hit);
    }
    // If the allow-list matches nothing (provider renamed, model retired) show
    // everything rather than an empty menu.
    return picked.length ? picked : all;
}

async function sessionModel(id: string): Promise<any> {
    const r = await apiCall(['session.get', '--param', `sessionID=${id}`]);
    return r?.data?.model ?? null;
}

export async function handleOpencodeRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/opencode')) return false;
    if (!isLocal(req)) return writeError(res, 'forbidden', 403), true;

    // GET /api/opencode/status
    if (req.method === 'GET' && pathname === '/api/opencode/status') {
        try {
            const id = await ensureSessionId();
            let svc = process.env.OPENCODE_SERVER_URL || 'http://127.0.0.1:49374';
            try {
                const { stdout } = await pexec('opencode', ['service', 'status'], { timeout: 5000 });
                const first = stdout.trim().split('\n')[0].trim();
                if (first.startsWith('http')) svc = first;
            } catch {
                /* keep default */
            }
            let tokens: any = null;
            let cost: any = null;
            if (id) {
                try {
                    const data = await exportSession(id);
                    tokens = data?.info?.tokens ?? null;
                    cost = data?.info?.cost ?? null;
                } catch {
                    /* status still useful without stats */
                }
            }
            writeJson(res, 200, { ok: true, sessionId: id, title: TITLE, cwd: CWD, service: svc, tokens, cost });
        } catch (err: any) {
            writeJson(res, 200, { ok: false, error: String(err?.message ?? err) });
        }
        return true;
    }

    // GET /api/opencode/messages
    if (req.method === 'GET' && pathname === '/api/opencode/messages') {
        try {
            const id = await ensureSessionId();
            if (!id) return writeJson(res, 200, { sessionId: null, messages: [] }), true;
            const data = await exportSession(id);
            writeJson(res, 200, {
                sessionId: id,
                title: data?.info?.title ?? TITLE,
                tokens: data?.info?.tokens ?? null,
                messages: toTranscript(data),
            });
        } catch (err: any) {
            writeJson(res, 200, { sessionId: null, messages: [], error: String(err?.message ?? err) });
        }
        return true;
    }

    // GET /api/opencode/models
    if (req.method === 'GET' && pathname === '/api/opencode/models') {
        try {
            const id = await ensureSessionId();
            const models = await modelList();
            const current = id ? await sessionModel(id) : null;
            let index = readUiState().index;
            if (current) {
                const ci = models.findIndex((m: any) => (m.modelID || m.id) === current.id && m.providerID === current.providerID);
                if (ci >= 0 && index >= models.length) index = ci;
            }
            if (index < 0 || index >= models.length) index = 0;
            writeUiState({ index });
            writeJson(res, 200, { models, current, index });
        } catch (err: any) {
            writeJson(res, 200, { models: [], current: null, index: 0, error: String(err?.message ?? err) });
        }
        return true;
    }

    // POST /api/opencode/models/step { delta }
    if (req.method === 'POST' && pathname === '/api/opencode/models/step') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const delta = Number(body?.delta) >= 0 ? 1 : -1;
        const models = await modelList();
        if (!models.length) return writeJson(res, 200, { index: 0, model: null }), true;
        let index = readUiState().index + delta;
        if (index < 0) index = 0;
        if (index >= models.length) index = models.length - 1;
        writeUiState({ index });
        writeJson(res, 200, { index, model: models[index] });
        return true;
    }

    // POST /api/opencode/models/select
    if (req.method === 'POST' && pathname === '/api/opencode/models/select') {
        try {
            const id = await ensureSessionId();
            const models = await modelList();
            const index = Math.min(Math.max(readUiState().index, 0), models.length - 1);
            const m = models[index];
            if (!id || !m) return writeError(res, 'no session or model'), true;
            await apiCall(['session.update', '--param', `sessionID=${id}`, '-d', JSON.stringify({ model: { id: m.modelID || m.id, providerID: m.providerID } })]);
            writeJson(res, 200, { ok: true, index, model: m });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err));
        }
        return true;
    }

    // POST /api/opencode/prompt { text }
    if (req.method === 'POST' && pathname === '/api/opencode/prompt') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const text = String(body?.text || '').trim();
        if (!text) return writeError(res, 'text required'), true;
        try {
            const id = await ensureSessionId();
            const args = id
                ? ['run', '-s', id, '--auto', '--format', 'json', text]
                : ['run', '--auto', '--title', TITLE, '--format', 'json', text];
            const child = spawn('opencode', args, {
                cwd: CWD,
                detached: true,
                stdio: 'ignore',
            });
            child.unref();
            writeJson(res, 200, { ok: true, sessionId: id, queued: true });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err));
        }
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
