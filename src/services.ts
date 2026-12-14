/**
 * /api/services — systemd *user* unit control for the Warden desktop.
 *
 * AIs spawn a lot of services; the desktop needs to see and manage them.
 * All operations run `systemctl --user` with execFile (no shell), so unit
 * names cannot be used for injection.
 */
import http from 'http';
import { execFile } from 'child_process';
import { promisify } from 'util';

const pexec = promisify(execFile);

const SYSCTL_TIMEOUT = 8000;
const JOURNAL_TIMEOUT = 8000;
const MAX_BUFFER = 4 * 1024 * 1024;

const UNIT_RE = /^[A-Za-z0-9@:_.\-]+\.service$/;
const ACTIONS = new Set(['start', 'stop', 'restart', 'enable', 'disable']);

export interface UnitInfo {
    unit: string;
    active: string;
    sub: string;
    enabled: string;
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

function runSystemctlUser(args: string[], timeout = SYSCTL_TIMEOUT): Promise<string> {
    return pexec('systemctl', ['--user', ...args], {
        timeout,
        maxBuffer: MAX_BUFFER,
    }).then((r) => r.stdout);
}

function parseUnitList(unitsOut: string, enabledOut: string): UnitInfo[] {
    const enabledMap = new Map<string, string>();
    for (const line of enabledOut.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && UNIT_RE.test(parts[0])) {
            enabledMap.set(parts[0], parts[1]);
        }
    }
    const units: UnitInfo[] = [];
    for (const line of unitsOut.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        const p = t.split(/\s+/);
        // UNIT LOAD ACTIVE SUB DESCRIPTION
        if (p.length < 5 || !UNIT_RE.test(p[0])) continue;
        units.push({
            unit: p[0],
            active: p[2],
            sub: p[3],
            enabled: enabledMap.get(p[0]) ?? 'unknown',
            description: p.slice(4).join(' '),
        });
    }
    return units.sort((a, b) => a.unit.localeCompare(b.unit));
}

export async function listUserUnits(): Promise<UnitInfo[]> {
    const [unitsOut, enabledOut] = await Promise.all([
        runSystemctlUser(['list-units', '--type=service', '--all', '--no-legend', '--plain']),
        runSystemctlUser(['list-unit-files', '--type=service', '--no-legend', '--plain']).catch(
            () => '',
        ),
    ]);
    return parseUnitList(unitsOut, enabledOut);
}

async function unitStatus(unit: string): Promise<{ active: string; enabled: string }> {
    const [activeOut, enabledOut] = await Promise.all([
        runSystemctlUser(['is-active', unit]).catch(() => 'inactive'),
        runSystemctlUser(['is-enabled', unit]).catch(() => 'unknown'),
    ]);
    return { active: activeOut.trim() || 'inactive', enabled: enabledOut.trim() || 'unknown' };
}

async function readBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    // Fallback: read directly.
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

export async function handleServicesRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    // GET /api/services — list every user service with state + enablement.
    if (req.method === 'GET' && pathname === '/api/services') {
        try {
            const units = await listUserUnits();
            writeJson(res, 200, { units, count: units.length });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 500);
        }
        return true;
    }

    // GET /api/services/logs?unit=foo.service&lines=80
    if (req.method === 'GET' && pathname === '/api/services/logs') {
        try {
            const url = new URL(req.url ?? '', 'http://localhost');
            const unit = url.searchParams.get('unit') ?? '';
            const lines = Math.max(1, Math.min(2000, Number(url.searchParams.get('lines') ?? '80')));
            if (!UNIT_RE.test(unit)) return writeError(res, 'invalid unit'), true;
            const { stdout } = await pexec(
                'journalctl',
                ['--user', '-u', unit, '-n', String(lines), '--no-pager', '-o', 'short-iso'],
                { timeout: JOURNAL_TIMEOUT, maxBuffer: MAX_BUFFER },
            ).catch((e: any) => ({ stdout: String(e?.stdout ?? ''), stderr: '' }));
            writeJson(res, 200, { unit, lines: stdout });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 500);
        }
        return true;
    }

    // POST /api/services/action  { unit, action }
    if (req.method === 'POST' && pathname === '/api/services/action') {
        try {
            const body = await readBody(req, readBodyFn);
            const unit = String(body?.unit ?? '');
            const action = String(body?.action ?? '');
            if (!UNIT_RE.test(unit)) return writeError(res, 'invalid unit'), true;
            if (!ACTIONS.has(action)) return writeError(res, `invalid action (allowed: ${[...ACTIONS].join(', ')})`), true;
            await runSystemctlUser([action, unit], 20000);
            const status = await unitStatus(unit);
            writeJson(res, 200, { ok: true, unit, action, ...status });
        } catch (err: any) {
            writeError(res, String(err?.message ?? err), 500);
        }
        return true;
    }

    return false;
}
