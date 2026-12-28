/**
 * /api/services — systemd *user* unit control + managed-service overview for
 * the Warden desktop.
 *
 * AIs spawn a lot of services; the desktop needs to see and manage them.
 * All operations run `systemctl --user` with execFile (no shell), so unit
 * names cannot be used for injection.
 *
 * The managed overview is driven by data/services.json so every new Warden /
 * visual / GPU service is declared once and automatically shows up in the
 * Services tab (status, health probe, ports, VRAM, actions).
 */
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const pexec = promisify(execFile);

const SYSCTL_TIMEOUT = 8000;
const JOURNAL_TIMEOUT = 8000;
const MAX_BUFFER = 4 * 1024 * 1024;

const UNIT_RE = /^[A-Za-z0-9@:_.\-]+\.service$/;
const ACTIONS = new Set(['start', 'stop', 'restart', 'enable', 'disable']);
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const SERVICES_FILE = path.join(DATA_DIR, 'services.json');
const CT_PORT = Number(process.env.BCAI_PORT || 3202);

export interface UnitInfo {
    unit: string;
    active: string;
    sub: string;
    enabled: string;
    description: string;
}

export interface ManagedService {
    id: string;
    name: string;
    group: string;
    kind: 'systemd' | 'strata' | 'imagegen' | 'videogen' | 'ct-wrapper';
    description?: string;
    unit?: string;
    ports?: number[];
    healthPort?: number;
    healthPath?: string;
    binary?: string;
    actions?: string[];
}

interface ServicesManifest {
    groups: Array<{ id: string; title: string }>;
    services: ManagedService[];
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

function macLabel(unit: string): string {
    const base = unit.replace(/\.service$/, '');
    return base.startsWith('com.') ? base : `com.warden.${base}`;
}

function macPlist(label: string): string {
    return `${process.env.HOME || ''}/Library/LaunchAgents/${label}.plist`;
}

async function runLaunchctlUser(args: string[], timeout = SYSCTL_TIMEOUT): Promise<string> {
    const uid = process.getuid ? process.getuid() : 501;
    const [verb, unit] = args;
    if (!unit) return '';
    const label = macLabel(unit);
    if (verb === 'is-active') {
        try { await pexec('launchctl', ['print', `gui/${uid}/${label}`], { timeout, maxBuffer: MAX_BUFFER }); return 'active'; }
        catch { return 'inactive'; }
    }
    if (verb === 'is-enabled') return fs.existsSync(macPlist(label)) ? 'enabled' : 'disabled';
    if (verb === 'show') {
        try {
            const r = await pexec('launchctl', ['print', `gui/${uid}/${label}`], { timeout, maxBuffer: MAX_BUFFER });
            const m = r.stdout.match(/pid = (\d+)/);
            return `ActiveState=active\nSubState=running\nMainPID=${m ? m[1] : '0'}\nActiveEnterTimestamp=\n`;
        } catch {
            return 'ActiveState=inactive\nSubState=dead\nMainPID=0\nActiveEnterTimestamp=\n';
        }
    }
    if (verb === 'start' || verb === 'enable') {
        await pexec('launchctl', ['bootstrap', `gui/${uid}`, macPlist(label)], { timeout, maxBuffer: MAX_BUFFER }).catch(() => undefined);
        return '';
    }
    if (verb === 'stop' || verb === 'disable') {
        await pexec('launchctl', ['bootout', `gui/${uid}/${label}`], { timeout, maxBuffer: MAX_BUFFER }).catch(() => undefined);
        return '';
    }
    if (verb === 'restart') {
        await pexec('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { timeout, maxBuffer: MAX_BUFFER }).catch(() => undefined);
        return '';
    }
    return '';
}

function runSystemctlUser(args: string[], timeout = SYSCTL_TIMEOUT): Promise<string> {
    if (process.platform === 'darwin') return runLaunchctlUser(args, timeout);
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
    if (process.platform === 'darwin') {
        const dir = `${process.env.HOME || ''}/Library/LaunchAgents`;
        let files: string[] = [];
        try { files = fs.readdirSync(dir).filter((f) => /^com\.warden\..*\.plist$/.test(f)); } catch { /* none */ }
        const units: UnitInfo[] = [];
        for (const f of files) {
            const label = f.replace(/\.plist$/, '');
            const unit = `${label.replace(/^com\.warden\./, '')}.service`;
            const st = await unitStatus(unit).catch(() => ({ active: 'inactive', enabled: 'unknown' }));
            units.push({ unit, active: st.active, sub: st.active === 'active' ? 'running' : 'dead', enabled: st.enabled, description: `launchd ${label}` });
        }
        return units.sort((a, b) => a.unit.localeCompare(b.unit));
    }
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

async function unitDetail(unit: string): Promise<{
    active: string;
    sub: string;
    mainPid: number;
    since: string;
}> {
    try {
        const out = await runSystemctlUser([
            'show', unit, '--no-pager',
            '--property=ActiveState,SubState,MainPID,ActiveEnterTimestamp',
        ]);
        const kv: Record<string, string> = {};
        for (const line of out.split('\n')) {
            const i = line.indexOf('=');
            if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
        }
        return {
            active: kv.ActiveState || 'inactive',
            sub: kv.SubState || 'dead',
            mainPid: Number(kv.MainPID || 0) || 0,
            since: kv.ActiveEnterTimestamp || '',
        };
    } catch {
        return { active: 'inactive', sub: 'dead', mainPid: 0, since: '' };
    }
}

function readManifest(): ServicesManifest {
    try {
        const raw = JSON.parse(fs.readFileSync(SERVICES_FILE, 'utf-8'));
        return {
            groups: Array.isArray(raw?.groups) ? raw.groups : [],
            services: Array.isArray(raw?.services) ? raw.services : [],
        };
    } catch {
        return { groups: [], services: [] };
    }
}

async function probeHttp(port: number, pathname: string): Promise<boolean> {
    try {
        const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
            signal: AbortSignal.timeout(1200),
        });
        return r.status < 500;
    } catch {
        return false;
    }
}

async function getCtStatus(): Promise<any | null> {
    try {
        const r = await fetch(`http://127.0.0.1:${CT_PORT}/api/ct/status`, {
            signal: AbortSignal.timeout(1500),
        });
        if (!r.ok) return null;
        return await r.json();
    } catch {
        return null;
    }
}

async function strataPids(): Promise<number[]> {
    const pats = ['serve/server.py --engine strata', 'strata --serve --pack', 'strata-vision'];
    const pids = new Set<number>();
    for (const pat of pats) {
        try {
            const { stdout } = await pexec('pgrep', ['-f', pat], { timeout: 4000 });
            for (const line of String(stdout || '').split('\n')) {
                const n = parseInt(line.trim(), 10);
                if (Number.isFinite(n) && n > 0) pids.add(n);
            }
        } catch { /* none */ }
    }
    return [...pids];
}

async function getGpus(): Promise<Array<{
    index: number;
    name: string;
    usedMiB: number;
    totalMiB: number;
    apps: Array<{ pid: number; name: string; usedMiB: number }>;
}>> {
    try {
        const gpuOut = await pexec('nvidia-smi', [
            '--query-gpu=index,name,memory.used,memory.total',
            '--format=csv,noheader,nounits',
        ], { timeout: 4000 }).then((r) => r.stdout);
        const appOut = await pexec('nvidia-smi', [
            '--query-compute-apps=pid,process_name,used_memory',
            '--format=csv,noheader,nounits',
        ], { timeout: 4000 }).then((r) => r.stdout).catch(() => '');
        const apps: Array<{ pid: number; name: string; usedMiB: number }> = [];
        for (const line of appOut.split('\n')) {
            const parts = line.split(',').map((s) => s.trim());
            if (parts.length < 3) continue;
            const pid = parseInt(parts[0], 10);
            const used = parseFloat(parts[2]);
            if (!Number.isFinite(pid) || !Number.isFinite(used)) continue;
            // nvidia-smi can report the full argv for some processes; keep a short executable name.
            const rawName = String(parts[1] || '').trim();
            const exe = rawName.split(/\s+/)[0].split('/').pop() || rawName;
            apps.push({ pid, name: exe, usedMiB: Math.round(used) });
        }
        const gpus: Array<{
            index: number;
            name: string;
            usedMiB: number;
            totalMiB: number;
            apps: Array<{ pid: number; name: string; usedMiB: number }>;
        }> = [];
        for (const line of gpuOut.split('\n')) {
            const parts = line.split(',').map((s) => s.trim());
            if (parts.length < 4) continue;
            const index = parseInt(parts[0], 10);
            const used = parseFloat(parts[2]);
            const total = parseFloat(parts[3]);
            if (!Number.isFinite(index)) continue;
            gpus.push({
                index,
                name: parts[1],
                usedMiB: Number.isFinite(used) ? Math.round(used) : 0,
                totalMiB: Number.isFinite(total) ? Math.round(total) : 0,
                apps: apps.filter((a) => a.pid > 0),
            });
        }
        return gpus;
    } catch {
        return [];
    }
}

interface ManagedStatus {
    id: string;
    name: string;
    group: string;
    kind: string;
    description: string;
    running: boolean;
    state: string;
    health: 'ok' | 'busy' | 'blocked' | 'stopped' | 'degraded' | 'error';
    detail: string;
    unit?: string;
    ports: number[];
    actions: string[];
    meta: Record<string, unknown>;
}

async function buildManagedOverview(): Promise<{
    groups: Array<{ id: string; title: string; services: ManagedStatus[] }>;
    gpus: Awaited<ReturnType<typeof getGpus>>;
    updatedAt: string;
}> {
    const manifest = readManifest();
    const [ctStatus, pids, gpus] = await Promise.all([getCtStatus(), strataPids(), getGpus()]);
    const visualJob = ctStatus?.visualJob || {};
    const lastJob = ctStatus?.lastJob || null;

    const services: ManagedStatus[] = [];
    for (const svc of manifest.services) {
        const base = {
            id: svc.id,
            name: svc.name || svc.id,
            group: svc.group || 'other',
            kind: svc.kind,
            description: svc.description || '',
            unit: svc.unit,
            ports: Array.isArray(svc.ports) ? svc.ports : [],
            actions: Array.isArray(svc.actions) ? svc.actions : [],
        };

        if (svc.kind === 'systemd') {
            const unit = String(svc.unit || '');
            const st = await unitDetail(unit);
            let running = st.active === 'active';
            let health: ManagedStatus['health'] = running ? 'ok' : (st.active === 'failed' ? 'error' : 'stopped');
            let detail = svc.description || '';
            if (running && svc.healthPort && svc.healthPath) {
                const ok = await probeHttp(svc.healthPort, svc.healthPath);
                if (!ok) { health = 'degraded'; detail = `${detail} (port ${svc.healthPort} not answering)`.trim(); }
            }
            const state = `${st.active}/${st.sub}`;
            if (!running && st.active === 'active') running = st.sub === 'running';
            services.push({
                ...base,
                running,
                state,
                health,
                detail,
                meta: { mainPid: st.mainPid, since: st.since },
            });
            continue;
        }

        if (svc.kind === 'strata') {
            const running = pids.length > 0;
            const unloadedForVisual = !running && !!visualJob?.active;
            services.push({
                ...base,
                running,
                state: running ? `${pids.length} proc${pids.length === 1 ? '' : 's'}` : (unloadedForVisual ? 'unloaded (visual job)' : 'unloaded'),
                health: running ? 'ok' : (unloadedForVisual ? 'busy' : 'stopped'),
                detail: svc.description || '',
                meta: { pids, strataResident: running },
            });
            continue;
        }

        if (svc.kind === 'imagegen') {
            const bin = path.resolve((svc.binary || '~/src/stable-diffusion.cpp/build-v100/bin/sd-cli').replace(/^~(?=\/|$)/, os.homedir()));
            let exists = false;
            try { fs.accessSync(bin, fs.constants.X_OK); exists = true; } catch { /* missing */ }
            const activeImage = !!visualJob?.active && visualJob?.kind === 'image';
            services.push({
                ...base,
                running: exists,
                state: exists ? (activeImage ? 'generating' : 'ready') : 'missing',
                health: exists ? (activeImage ? 'busy' : 'ok') : 'error',
                detail: exists ? (svc.description || '') : `sd-cli missing or not executable: ${bin}`,
                meta: { binary: bin, lastJob },
            });
            continue;
        }

        if (svc.kind === 'videogen') {
            const home = os.homedir();
            const needed = [
                path.join(home, 'src/stable-diffusion.cpp/build-v100/bin/sd-cli'),
                path.join(home, 'models/wan2.2/LowNoise/Wan2.2-T2V-A14B-LowNoise-Q8_0.gguf'),
                path.join(home, 'models/wan2.2/HighNoise/Wan2.2-T2V-A14B-HighNoise-Q8_0.gguf'),
                path.join(home, 'models/wan2.2-i2v/LowNoise/Wan2.2-I2V-A14B-LowNoise-Q8_0.gguf'),
                path.join(home, 'models/wan2.2-i2v/HighNoise/Wan2.2-I2V-A14B-HighNoise-Q8_0.gguf'),
                path.join(home, 'models/wan2.2/umt5-xxl-encoder-Q8_0.gguf'),
                path.join(home, 'models/wan2.2/wan_2.1_vae.safetensors'),
            ];
            const missing = needed.filter((p) => !fs.existsSync(p));
            let busy = false;
            let lastErr = '';
            try {
                const r = await fetch(`http://127.0.0.1:${process.env.STATUS_PORT || 3200}/api/videogen/status`, { signal: AbortSignal.timeout(1200) });
                if (r.ok) {
                    const d = (await r.json()) as any;
                    busy = !!d?.running;
                    if (d?.error) lastErr = String(d.error);
                }
            } catch { /* server busy */ }
            services.push({
                ...base,
                running: missing.length === 0,
                state: missing.length ? 'missing models' : (busy ? 'generating' : 'ready'),
                health: missing.length ? 'error' : (busy ? 'busy' : (lastErr ? 'error' : 'ok')),
                detail: missing.length ? `missing: ${missing[0]}` : (lastErr ? `last error: ${lastErr.slice(0, 100)}` : (svc.description || '')),
                meta: { missing, busy, lastError: lastErr || null },
            });
            continue;
        }

        if (svc.kind === 'ct-wrapper') {
            const running = !!ctStatus?.ok;
            const blocked = !!ctStatus?.visualsBlocked;
            const busy = !!visualJob?.active;
            const health: ManagedStatus['health'] = !running ? 'error' : (blocked ? 'blocked' : (busy ? 'busy' : 'ok'));
            const state = !running ? 'offline' : (blocked ? 'blocked' : (busy ? `busy (${visualJob.kind || 'visual'})` : 'online'));
            const parts = [
                ctStatus?.strataResident ? 'strata resident' : 'strata unloaded',
                blocked ? 'visuals BLOCKED' : 'visuals auto-approve',
            ];
            if (busy) parts.push(`job: ${visualJob.kind || 'visual'} ${visualJob.phase || ''}`.trim());
            if (lastJob) parts.push(`last: ${lastJob.kind} ${lastJob.ok ? 'ok' : 'failed'}`);
            services.push({
                ...base,
                running,
                state,
                health,
                detail: parts.join(' · '),
                meta: {
                    visualsBlocked: blocked,
                    strataResident: !!ctStatus?.strataResident,
                    visualJob,
                    lastJob,
                },
            });
            continue;
        }

        services.push({
            ...base,
            running: false,
            state: 'unknown',
            health: 'error',
            detail: `unknown service kind: ${svc.kind}`,
            meta: {},
        });
    }

    const groupOrder = manifest.groups.length
        ? manifest.groups
        : [...new Set(services.map((s) => s.group))].map((id) => ({ id, title: id }));
    for (const s of services) {
        if (!groupOrder.some((g) => g.id === s.group)) groupOrder.push({ id: s.group, title: s.group });
    }
    const groups = groupOrder.map((g) => ({
        id: g.id,
        title: g.title || g.id,
        services: services.filter((s) => s.group === g.id),
    }));

    return { groups, gpus, updatedAt: new Date().toISOString() };
}

async function managedAction(id: string, action: string): Promise<{ status: number; body: any }> {
    const manifest = readManifest();
    const svc = manifest.services.find((s) => s.id === id);
    if (!svc) return { status: 404, body: { error: `unknown service id: ${id}` } };

    if (svc.kind === 'systemd') {
        if (!ACTIONS.has(action)) return { status: 400, body: { error: `invalid action (allowed: ${[...ACTIONS].join(', ')})` } };
        const unit = String(svc.unit || '');
        if (!UNIT_RE.test(unit)) return { status: 400, body: { error: 'invalid unit' } };
        await runSystemctlUser([action, unit], 20000);
        const status = await unitStatus(unit);
        return { status: 200, body: { ok: true, id, action, unit, ...status } };
    }

    if (svc.kind === 'ct-wrapper' && (action === 'block' || action === 'unblock')) {
        try {
            const r = await fetch(`http://127.0.0.1:${CT_PORT}/api/ct/block`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ blocked: action === 'block' }),
                signal: AbortSignal.timeout(4000),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) return { status: r.status, body: { error: (data as any)?.error?.message || `wrapper returned ${r.status}` } };
            return { status: 200, body: { ok: true, id, action, ...(data as any) } };
        } catch (err: any) {
            return { status: 502, body: { error: String(err?.message ?? err) } };
        }
    }

    return { status: 400, body: { error: `action "${action}" is not supported for ${svc.kind} service "${id}"` } };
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
    // GET /api/services — every user service (legacy shape) + managed overview.
    if (req.method === 'GET' && pathname === '/api/services') {
        try {
            const [units, managed] = await Promise.all([
                listUserUnits(),
                buildManagedOverview().catch(() => ({ groups: [], gpus: [], updatedAt: new Date().toISOString() })),
            ]);
            writeJson(res, 200, {
                units,
                count: units.length,
                groups: managed.groups,
                gpus: managed.gpus,
                updatedAt: managed.updatedAt,
            });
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

    // POST /api/services/action  { unit, action }  or  { id, action }
    if (req.method === 'POST' && pathname === '/api/services/action') {
        try {
            const body = await readBody(req, readBodyFn);
            const id = String(body?.id ?? '');
            const action = String(body?.action ?? '');
            if (id) {
                const r = await managedAction(id, action);
                writeJson(res, r.status, r.body);
                return true;
            }
            const unit = String(body?.unit ?? '');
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
