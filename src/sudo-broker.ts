/**
 * sudo broker — a human-in-the-loop password prompt for AI-issued sudo.
 *
 * When an AI-issued command calls sudo, sudo is forced to use an askpass
 * helper (SUDO_ASKPASS + SUDO_ASKPASS_REQUIRE=force). That helper calls this
 * broker, which raises a password dialog on the user's desktop (kdialog /
 * zenity today, the Warden QML popup once it lands) and hands the typed
 * password back to sudo. The password is held in memory only, never logged,
 * and expires with the request.
 */
import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';

const REQUEST_TTL_MS = 120_000;

interface SudoRequest {
    id: string;
    prompt: string;
    cmd: string;
    createdAt: number;
    password: string | null;
    status: 'pending' | 'answered' | 'cancelled' | 'expired';
    waiters: Array<(pw: string | null) => void>;
}

const pending = new Map<string, SudoRequest>();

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
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function resolveRequest(req: SudoRequest, password: string | null, status: SudoRequest['status']): void {
    req.password = password;
    req.status = status;
    for (const w of req.waiters) w(password);
    req.waiters = [];
}

/** Raise a password dialog. kdialog first, zenity as a fallback. */
function showPasswordDialog(prompt: string): void {
    const tryDialog = (bin: string, args: string[]): boolean => {
        try {
            const child = spawn(bin, args, { env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
            let out = '';
            let settled = false;
            const finish = (pw: string | null) => {
                if (settled) return;
                settled = true;
                if (pw !== null) {
                    for (const r of pending.values()) {
                        if (r.status === 'pending' && r.prompt === prompt) {
                            resolveRequest(r, pw, 'answered');
                        }
                    }
                }
            };
            child.stdout?.on('data', (d) => (out += d.toString()));
            child.on('error', () => finish(null));
            child.on('close', (code) => finish(code === 0 ? out.replace(/\r?\n$/, '') : null));
            return true;
        } catch {
            return false;
        }
    };
    if (tryDialog('kdialog', ['--password', prompt])) return;
    if (tryDialog('zenity', ['--password', '--title', 'Warden sudo'])) return;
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

export function askpassPath(): string {
    return process.env.WARDEN_SUDO_ASKPASS || '/opt/Warden/scripts/sudo-askpass.sh';
}

/** Env overrides that force sudo to route through the broker. */
export function sudoEnv(): Record<string, string> {
    return {
        SUDO_ASKPASS: askpassPath(),
        SUDO_ASKPASS_REQUIRE: 'force',
    };
}

export async function handleSudoRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/sudo')) return false;
    if (!isLocal(req)) {
        writeError(res, 'forbidden', 403);
        return true;
    }

    // POST /api/sudo/request {prompt, cmd} → {id}
    if (req.method === 'POST' && pathname === '/api/sudo/request') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const prompt = String(body?.prompt || '[sudo] password:').slice(0, 200);
        const cmd = String(body?.cmd || '').slice(0, 500);
        const id = crypto.randomBytes(8).toString('hex');
        const request: SudoRequest = {
            id,
            prompt,
            cmd,
            createdAt: Date.now(),
            password: null,
            status: 'pending',
            waiters: [],
        };
        pending.set(id, request);
        showPasswordDialog(prompt);
        writeJson(res, 200, { id });
        return true;
    }

    // GET /api/sudo/wait?id=... — long-poll for the password (askpass helper).
    if (req.method === 'GET' && pathname === '/api/sudo/wait') {
        const url = new URL(req.url ?? '', 'http://localhost');
        const id = String(url.searchParams.get('id') || '');
        const request = pending.get(id);
        if (!request) return writeError(res, 'unknown request', 404), true;
        if (request.password !== null) {
            const pw = request.password;
            pending.delete(id);
            return writeJson(res, 200, { password: pw }), true;
        }
        request.waiters.push((pw) => {
            if (pw !== null) writeJson(res, 200, { password: pw });
            else writeError(res, 'cancelled', 403);
            pending.delete(id);
        });
        setTimeout(() => {
            if (pending.get(id)?.status === 'pending') {
                resolveRequest(request, null, 'expired');
            }
        }, REQUEST_TTL_MS);
        return true;
    }

    // POST /api/sudo/respond {id, password} — desktop popup answers.
    if (req.method === 'POST' && pathname === '/api/sudo/respond') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const id = String(body?.id || '');
        const request = pending.get(id);
        if (!request) return writeError(res, 'unknown request', 404), true;
        const password = String(body?.password ?? '');
        resolveRequest(request, password, 'answered');
        writeJson(res, 200, { ok: true });
        return true;
    }

    // GET /api/sudo/pending — what the desktop popup polls.
    if (req.method === 'GET' && pathname === '/api/sudo/pending') {
        const now = Date.now();
        const list = [...pending.values()]
            .filter((r) => r.status === 'pending' && now - r.createdAt < REQUEST_TTL_MS)
            .map((r) => ({ id: r.id, prompt: r.prompt, cmd: r.cmd, createdAt: r.createdAt }));
        writeJson(res, 200, { requests: list });
        return true;
    }

    // POST /api/sudo/cancel {id}
    if (req.method === 'POST' && pathname === '/api/sudo/cancel') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const request = pending.get(String(body?.id || ''));
        if (!request) return writeError(res, 'unknown request', 404), true;
        resolveRequest(request, null, 'cancelled');
        pending.delete(request.id);
        writeJson(res, 200, { ok: true });
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
