/**
 * /api/automations — everything on this box that runs on a schedule.
 *
 * The desktop's AUTOMATIONS page is a control panel, not a report: every row
 * can be enabled/disabled and run on demand from the compass.
 *
 *   GET  /api/automations        → { automations: [...] }
 *   POST /api/automations/toggle { id }
 *   POST /api/automations/run    { id }
 *
 * Two families:
 *   timer:<unit>   systemd --user timers (enable/disable --now, start activates)
 *   task:<id>      Warden scheduled tasks (status active/paused, run = next_run now)
 */
import http from 'http';
import { execFile } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import { getAllTasks, updateTask } from './db.js';

const pexec = promisify(execFile);
const TIMEOUT = 8000;

interface Automation {
    id: string;
    kind: 'timer' | 'task';
    label: string;
    schedule: string;
    enabled: boolean;
    lastRun: string | null;
    nextRun: string | null;
    detail: string;
    /** Human description of what the job does (systemd Description / task prompt). */
    description: string;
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

async function readBody(
    req: http.IncomingMessage,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

function usecToIso(v: unknown): string | null {
    const n = Number(v);
    if (!n || n <= 0) return null;
    return new Date(Math.round(n / 1000)).toISOString();
}

function humanFromNow(iso: string | null): string {
    if (!iso) return '—';
    const t = new Date(iso).getTime();
    if (isNaN(t)) return '—';
    const d = t - Date.now();
    const abs = Math.abs(d);
    const mins = Math.round(abs / 60000);
    const label = mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`;
    return d >= 0 ? `in ${label}` : `${label} ago`;
}

function oneLine(s: unknown, n = 60): string {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** Warden tasks are written as instructions; pull the automation's own name out
 *  of "Start the "X" …" / "Run the "X" …" so the list reads like a list. */
function taskLabel(prompt: unknown, id: string): string {
    const t = String(prompt ?? '');
    const quoted = t.match(/(?:start|run|continue) the\s+["“']([^"”']{3,60})["”']/i);
    if (quoted) return quoted[1].trim();
    return oneLine(t, 52) || id;
}

async function timers(): Promise<Automation[]> {
    if (process.platform === 'darwin') {
        const dir = `${process.env.HOME || ''}/Library/LaunchAgents`;
        let files: string[] = [];
        try { files = fs.readdirSync(dir).filter((f) => /^com\.warden\..*\.plist$/.test(f)); } catch { /* none */ }
        return files.map((f) => {
            const label = f.replace(/\.plist$/, '');
            return {
                id: `timer:${label}`,
                kind: 'timer' as const,
                label: label.replace(/^com\.warden\./, ''),
                schedule: 'launchd',
                enabled: true,
                lastRun: null,
                nextRun: null,
                detail: label,
                description: `launchd ${label}`,
            };
        }).sort((a, b) => a.label.localeCompare(b.label));
    }
    let rows: any[] = [];
    try {
        const { stdout } = await pexec(
            'systemctl',
            ['--user', 'list-timers', '--all', '--no-pager', '--output=json'],
            { timeout: TIMEOUT, maxBuffer: 4 * 1024 * 1024 },
        );
        const parsed = JSON.parse(stdout || '[]');
        rows = Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
    const out: Automation[] = [];
    for (const r of rows) {
        const unit = String(r.unit || '');
        if (!unit) continue;
        let enabled = false;
        try {
            const { stdout } = await pexec('systemctl', ['--user', 'is-enabled', unit], {
                timeout: TIMEOUT,
            });
            enabled = stdout.trim() === 'enabled';
        } catch (e: any) {
            enabled = String(e?.stdout ?? '').trim() === 'enabled';
        }
        const next = usecToIso(r.next);
        const last = usecToIso(r.last);
        out.push({
            id: `timer:${unit}`,
            kind: 'timer',
            label: unit.replace(/\.timer$/, ''),
            schedule: next ? `next ${humanFromNow(next)}` : 'idle',
            enabled,
            lastRun: last,
            nextRun: next,
            detail: String(r.activates || ''),
            description: '',
        });
    }
    // What the timer actually does lives on the service it activates.
    const descs = await Promise.all(out.map(async (a) => {
        if (!a.detail) return '';
        try {
            const { stdout } = await pexec(
                'systemctl',
                ['--user', 'show', a.detail, '-p', 'Description', '--value'],
                { timeout: TIMEOUT },
            );
            return stdout.trim();
        } catch {
            return '';
        }
    }));
    out.forEach((a, i) => { a.description = descs[i] || ''; });
    return out.sort((a, b) => a.label.localeCompare(b.label));
}

function tasks(): Automation[] {
    return getAllTasks().map((t: any) => {
        const schedule =
            t.schedule_type === 'cron'
                ? `cron ${t.schedule_value}`
                : `${t.schedule_type} ${t.schedule_value}`;
        return {
            id: `task:${t.id}`,
            kind: 'task' as const,
            label: taskLabel(t.prompt, t.id),
            schedule,
            enabled: t.status === 'active',
            lastRun: t.last_run ?? null,
            nextRun: t.next_run ?? null,
            detail: t.id,
            // the task's own prompt is the best "what it does" we have
            description: oneLine(t.prompt, 220),
        };
    });
}

export async function handleAutomationsRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/automations')) return false;

    if (req.method === 'GET' && pathname === '/api/automations') {
        const [timerRows, taskRows] = await Promise.all([
            timers().catch(() => [] as Automation[]),
            Promise.resolve(tasks()).catch(() => [] as Automation[]),
        ]);
        // timers first: they're the OS-level plumbing, tasks are Warden's own.
        const all = [...timerRows, ...taskRows];
        writeJson(res, 200, {
            automations: all,
            counts: {
                total: all.length,
                enabled: all.filter((a) => a.enabled).length,
            },
        });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/automations/toggle') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const id = String(body?.id || '');
        try {
            if (id.startsWith('timer:')) {
                if (process.platform === 'darwin') {
                    const label = id.slice(6);
                    const uid = process.getuid ? process.getuid() : 501;
                    await pexec('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { timeout: 20000 }).catch(() => undefined);
                    writeJson(res, 200, { ok: true, id, enabled: true });
                    return true;
                }
                const unit = id.slice(6);
                const { stdout } = await pexec('systemctl', ['--user', 'is-enabled', unit], {
                    timeout: TIMEOUT,
                }).catch((e: any) => ({ stdout: String(e?.stdout ?? '') }));
                const on = stdout.trim() === 'enabled';
                await pexec(
                    'systemctl',
                    ['--user', on ? 'disable' : 'enable', '--now', unit],
                    { timeout: 20000 },
                );
                writeJson(res, 200, { ok: true, id, enabled: !on });
                return true;
            }
            if (id.startsWith('task:')) {
                const taskId = id.slice(5);
                const t = getAllTasks().find((x: any) => x.id === taskId);
                if (!t) return writeError(res, 'task not found', 404), true;
                const next = t.status === 'active' ? 'paused' : 'active';
                updateTask(taskId, { status: next });
                writeJson(res, 200, { ok: true, id, enabled: next === 'active' });
                return true;
            }
            return writeError(res, 'unknown automation id'), true;
        } catch (err: any) {
            return writeError(res, String(err?.message ?? err), 500), true;
        }
    }

    if (req.method === 'POST' && pathname === '/api/automations/run') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const id = String(body?.id || '');
        try {
            if (id.startsWith('timer:')) {
                if (process.platform === 'darwin') {
                    const label = id.slice(6);
                    const uid = process.getuid ? process.getuid() : 501;
                    await pexec('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { timeout: 30000 });
                    writeJson(res, 200, { ok: true, id, started: label });
                    return true;
                }
                const unit = id.slice(6);
                const { stdout } = await pexec(
                    'systemctl',
                    ['--user', 'list-timers', '--all', '--no-pager', '--output=json'],
                    { timeout: TIMEOUT },
                );
                const rows = JSON.parse(stdout || '[]');
                const row = Array.isArray(rows) ? rows.find((r: any) => r.unit === unit) : null;
                const target = String(row?.activates || unit.replace(/\.timer$/, '.service'));
                await pexec('systemctl', ['--user', 'start', target], { timeout: 30000 });
                writeJson(res, 200, { ok: true, id, started: target });
                return true;
            }
            if (id.startsWith('task:')) {
                const taskId = id.slice(5);
                updateTask(taskId, { next_run: new Date().toISOString() });
                writeJson(res, 200, { ok: true, id, queued: true });
                return true;
            }
            return writeError(res, 'unknown automation id'), true;
        } catch (err: any) {
            return writeError(res, String(err?.message ?? err), 500), true;
        }
    }

    writeError(res, 'not found', 404);
    return true;
}
