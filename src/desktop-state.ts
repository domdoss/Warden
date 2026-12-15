/**
 * /api/desktop — shared state between the Warden wallpaper (display) and the
 * Warden Console widget (input). Plasma wallpapers cannot receive clicks or
 * keys, so the widget drives and the wallpaper follows.
 *
 * GET  /api/desktop/state            → { panels: { "<screen>": "<panel>" }, default: "chat" }
 * POST /api/desktop/panel            { screen, panel }
 * POST /api/desktop/panel/step       { screen, order: [...], delta: 1|-1 }
 */
import http from 'http';
import { execFile } from 'child_process';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { handleDesktopFocusRequest } from './desktop-focus.js';

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const STATE_FILE = path.join(DATA_DIR, 'desktop-state.json');

const PANELS = [
    'voice', 'chat', 'system', 'agents', 'bots', 'memory',
    'automations', 'calendar', 'projects', 'goal', 'console',
];

interface DesktopState {
    panels: Record<string, string>;
    // Which hologram variant the Voice panel shows, per screen.
    holo: Record<string, number>;
    updatedAt: string | null;
}

function readState(): DesktopState {
    try {
        const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        return {
            panels: raw && raw.panels && typeof raw.panels === 'object' ? raw.panels : {},
            holo: raw && raw.holo && typeof raw.holo === 'object' ? raw.holo : {},
            updatedAt: raw.updatedAt || null,
        };
    } catch {
        return { panels: {}, holo: {}, updatedAt: null };
    }
}

function writeState(state: DesktopState): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o644 });
    fs.renameSync(tmp, STATE_FILE);
}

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

function isLocal(req: http.IncomingMessage): boolean {
    const ip = String(req.socket.remoteAddress || '');
    return (
        ip === '127.0.0.1' ||
        ip === '::1' ||
        ip === '::ffff:127.0.0.1' ||
        ip.startsWith('10.') ||
        ip.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    );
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

export async function handleDesktopStateRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/desktop')) return false;
    if (!isLocal(req)) return writeError(res, 'forbidden', 403), true;

    // The per-page remote cursor lives in its own module.
    if (pathname.startsWith('/api/desktop/focus') || pathname.startsWith('/api/desktop/active')) {
        return handleDesktopFocusRequest(req, res, pathname, readBodyFn);
    }

    if (req.method === 'GET' && pathname === '/api/desktop/cursor') {
        // Global pointer position for the gaze-tracking orb. Wayland hides it
        // from apps; the KWin script (warden-cursor) publishes it to a file via
        // the org.warden.Cursor session-bus service, and we serve that.
        const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${typeof process.getuid === 'function' ? process.getuid() : 1000}`;
        const cursorFile = path.join(runtime, 'warden-cursor.json');
        try {
            const d = JSON.parse(fs.readFileSync(cursorFile, 'utf-8'));
            if (Number.isFinite(Number(d?.x)) && Number.isFinite(Number(d?.y))) {
                writeJson(res, 200, { ok: true, x: Number(d.x), y: Number(d.y), source: 'kwin' });
                return true;
            }
        } catch { /* fall through to xdotool */ }
        // XWayland fallback (only reliable over X windows).
        execFile('xdotool', ['getmouselocation'], { timeout: 900 }, (err, stdout) => {
            if (err || !stdout) return writeJson(res, 200, { ok: false });
            const mx = /x:(\d+)/.exec(stdout);
            const my = /y:(\d+)/.exec(stdout);
            if (!mx || !my) return writeJson(res, 200, { ok: false });
            writeJson(res, 200, { ok: true, x: Number(mx[1]), y: Number(my[1]), source: 'xdotool' });
        });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/desktop/state') {
        const state = readState();
        writeJson(res, 200, { ...state, default: 'chat', panels_list: PANELS });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/holo/step') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || 'display');
        const delta = Number(body?.delta) >= 0 ? 1 : -1;
        const state = readState();
        const cur = Number(state.holo[screen]) || 0;
        const next = (cur + delta + 4) % 4;   // 4 hologram variants
        state.holo[screen] = next;
        state.updatedAt = new Date().toISOString();
        writeState(state);
        writeJson(res, 200, { ok: true, screen, index: next });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/holo') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || 'display');
        const index = Math.max(0, Math.min(9, Math.floor(Number(body?.index) || 0)));
        const state = readState();
        state.holo[screen] = index;
        state.updatedAt = new Date().toISOString();
        writeState(state);
        writeJson(res, 200, { ok: true, screen, index });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/panel') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || 'display');
        const panel = String(body?.panel || '');
        if (!PANELS.includes(panel)) return writeError(res, `panel must be one of: ${PANELS.join(', ')}`), true;
        const state = readState();
        state.panels[screen] = panel;
        state.updatedAt = new Date().toISOString();
        writeState(state);
        writeJson(res, 200, { ok: true, screen, panel });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/panel/step') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || 'display');
        const order = Array.isArray(body?.order) && body.order.length ? body.order.map(String) : PANELS;
        const delta = Number(body?.delta) >= 0 ? 1 : -1;
        const state = readState();
        const current = state.panels[screen] || 'chat';
        const idx = order.indexOf(current);
        const next = order[(idx < 0 ? 0 : idx + delta + order.length) % order.length];
        state.panels[screen] = next;
        state.updatedAt = new Date().toISOString();
        writeState(state);
        writeJson(res, 200, { ok: true, screen, panel: next });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/panel/cycle') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || 'display');
        const order = Array.isArray(body?.order) && body.order.length ? body.order.map(String) : PANELS;
        const state = readState();
        const current = state.panels[screen] || 'chat';
        const idx = order.indexOf(current);
        const next = order[(idx < 0 ? 0 : idx + 1) % order.length];
        state.panels[screen] = next;
        state.updatedAt = new Date().toISOString();
        writeState(state);
        writeJson(res, 200, { ok: true, screen, panel: next });
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
