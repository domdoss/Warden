/**
 * /api/telemetry — the ops wall for the Warden desktop.
 *
 * One call returns the whole machine state the wallpaper renders:
 *   host   — CPU load, RAM/swap, uptime, per-GPU util/VRAM/temp/power, disks
 *   userServices   — every systemd *user* service with live CPU% + memory
 *   systemServices — running *system* services with memory
 *   topProcs       — the processes actually hogging CPU right now
 *   bots           — each cloudbot, its scopes, last action and exec count
 */
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getLiveJobs, getProgressHistory } from './agent-spawn.js';

const pexec = promisify(execFile);
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));

interface CpuSample {
    cpuNs: number;
    ts: number;
}

const cpuCache = new Map<string, CpuSample>();

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function writeError(res: http.ServerResponse, message: string, status = 500): void {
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

async function sh(cmd: string, args: string[], timeout = 8000): Promise<string> {
    const { stdout } = await pexec(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
}

function parseShowBlocks(out: string): Array<Record<string, string>> {
    const blocks: Array<Record<string, string>> = [];
    let cur: Record<string, string> = {};
    for (const line of out.split('\n')) {
        const t = line.trim();
        if (!t) {
            if (Object.keys(cur).length) blocks.push(cur);
            cur = {};
            continue;
        }
        const eq = t.indexOf('=');
        if (eq === -1) continue;
        cur[t.slice(0, eq)] = t.slice(eq + 1);
    }
    if (Object.keys(cur).length) blocks.push(cur);
    return blocks;
}

function num(v: string | undefined): number | null {
    if (!v || v === '[not set]' || v === 'infinity') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function cpuPctFor(unit: string, cpuNs: number | null): number | null {
    if (cpuNs === null) return null;
    const now = Date.now();
    const prev = cpuCache.get(unit);
    cpuCache.set(unit, { cpuNs, ts: now });
    if (!prev || now <= prev.ts) return null;
    const dCpu = cpuNs - prev.cpuNs;
    const dMs = now - prev.ts;
    if (dCpu <= 0 || dMs <= 0) return 0;
    return Math.round(((dCpu / 1e6) / dMs) * 100 * 10) / 10;
}

/**
 * Short bursts matter: a generation that pins the V100s for two seconds shows
 * as 0% if the page happened to poll in the gap (and you can hear the coil
 * whine while the gauge says idle). Sample at 1 Hz and report the peak of the
 * last minute next to the instant value.
 */
const utilHistory = new Map<number, number[]>();
const maxUtilHistory: number[] = [];
const powerHistory: number[] = [];
const GPU_LOG = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'), 'gpu-log.jsonl');
let sampler: NodeJS.Timeout | null = null;

function noteUtil(index: number, util: number): void {
    const a = utilHistory.get(index) ?? [];
    a.push(util);
    if (a.length > 60) a.shift();
    utilHistory.set(index, a);
}

function peakUtil(index: number): number {
    const a = utilHistory.get(index) ?? [];
    return a.length ? Math.max(...a) : 0;
}

interface GpuSpan {
    start: number;
    end: number;
    peak: number;
    peakW: number;
    apps: string[];
    engine: string;
    job: string;
}

const gpuSpans: GpuSpan[] = [];
let openSpan: { start: number; peak: number; peakW: number; apps: Set<string>; engine: string; job: string } | null = null;
let idleRun = 0;
const SPAN_FILE = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'), 'gpu-spans.json');
try {
    const raw = JSON.parse(fs.readFileSync(SPAN_FILE, 'utf-8'));
    if (Array.isArray(raw)) gpuSpans.push(...raw.slice(0, 40));
} catch {
    /* first run */
}

function currentJobLabel(): string {
    try {
        const j = getLiveJobs()[0];
        if (!j) return '';
        return `${j.agent}: ${String(j.task || '').slice(0, 80)}`;
    } catch {
        return '';
    }
}

function currentEngineLabel(): string {
    const e = engineCache;
    if (!e) return '';
    return e.state === 'generating' ? 'generating' : String(e.state || '');
}

const DESKTOP_APPS = new Set(['kwin_wayland', 'plasmashell', 'Xwayland', 'spectacle', 'chrome', 'xdg-desktop-por', 'krunner']);
// GPU users that are just the desktop drawing itself — never worth logging.
const DESKTOP_NOISE = /^(kwin_wayland|plasmashell|Xwayland|spectacle|chrome|chromium|xdg-desktop-por|krunner|sunshine|renderD\d+|pid \d+)(\s|$)/i;
function shortApp(name: string): string {
    const n = String(name || '').trim().split(/\s+/)[0].split('/').pop() || '';
    if (/^renderD\d+$/i.test(n)) return 'chrome';
    return n.slice(0, 24);
}
function recordSpanSample(maxUtil: number, maxW: number, busyApps: string[]): void {
    const compute = busyApps.map(shortApp).filter((a) => a && !DESKTOP_NOISE.test(a));
    const active = compute.length > 0 || currentEngineLabel() === 'generating';
    if (active) {
        idleRun = 0;
        if (!openSpan) {
            openSpan = {
                start: Date.now(),
                peak: 0,
                peakW: 0,
                apps: new Set(),
                engine: currentEngineLabel(),
                job: currentJobLabel(),
            };
        }
        openSpan.peak = Math.max(openSpan.peak, maxUtil);
        openSpan.peakW = Math.max(openSpan.peakW, maxW);
        for (const a of compute) openSpan.apps.add(a);
        if (!openSpan.job) openSpan.job = currentJobLabel();
    } else {
        idleRun += 1;
        if (openSpan && idleRun >= 3) {
            gpuSpans.unshift({
                start: openSpan.start,
                end: Date.now(),
                peak: openSpan.peak,
                peakW: openSpan.peakW,
                apps: Array.from(openSpan.apps),
                engine: openSpan.engine,
                job: openSpan.job,
            });
            if (gpuSpans.length > 40) gpuSpans.length = 40;
            openSpan = null;
            try {
                fs.writeFileSync(SPAN_FILE, JSON.stringify(gpuSpans.slice(0, 40)));
            } catch {
                /* best effort */
            }
        }
    }
}

// Recent GPU/driver errors from the kernel ring buffer — what the old
// "GPU LOG" card should have been showing instead of desktop compositor noise.
interface GpuError { ts: number; level: 'err' | 'warn'; msg: string; }
let gpuErrorsCache: { at: number; rows: GpuError[] } = { at: 0, rows: [] };
const GPU_ERR_RE = /(nvidia|nvrm|xid|amdgpu|i915|xe\b|drm|gpu|aer:|fallen off the bus|hung task|ecc|out of memory|oom-kill)/i;
const GPU_ERR_SKIP = /(btrfs|audit:|systemd-journald|Memory cgroup|pages cma|pages hwpoisoned)/i;
async function gpuErrors(): Promise<GpuError[]> {
    if (Date.now() - gpuErrorsCache.at < 20000) return gpuErrorsCache.rows;
    try {
        const out = await sh('journalctl', [
            '-k', '--no-pager', '--since', '-24 hours', '-p', 'warning',
            '-o', 'short-iso', '--output-fields=MESSAGE,_SOURCE_REALTIME_TIMESTAMP',
        ], 6000).catch(() => '');
        const lines = (out || '').split('\n').filter(Boolean);
        const rows: GpuError[] = [];
        let lastMsg = '';
        for (const ln of lines) {
            const m = ln.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:?\d{2})\s+\S+\s+kernel:\s*(.*)$/);
            if (!m) continue;
            const msg = m[2].trim();
            if (!GPU_ERR_RE.test(msg) || GPU_ERR_SKIP.test(msg)) continue;
            // an OOM event logs three lines (invoked / Node 0 / Killed process) —
            // keep only the one that says what actually died, and drop repeats.
            if (/invoked oom-killer|^Node \d+ active_anon|^oom-kill:/.test(msg)) continue;
            if (msg === lastMsg) continue;
            lastMsg = msg;
            const ts = Date.parse(m[1]);
            rows.push({ ts: Number.isFinite(ts) ? ts : Date.now(), level: /error|fail|fault|reset|xid|killed process/i.test(msg) ? 'err' : 'warn', msg: msg.slice(0, 120) });
        }
        gpuErrorsCache = { at: Date.now(), rows: rows.slice(-12).reverse() };
    } catch {
        gpuErrorsCache = { at: Date.now(), rows: gpuErrorsCache.rows };
    }
    return gpuErrorsCache.rows;
}

let engineCache: any = null;

function startGpuSampler(): void {
    if (sampler) return;
    sampler = setInterval(async () => {
        try {
            const out = await sh('nvidia-smi', [
                '--query-gpu=index,utilization.gpu,power.draw',
                '--format=csv,noheader,nounits',
            ], 3000);
            let maxUtil = 0;
            let maxW = 0;
            let maxUtilCompute = 0;
            let maxWCompute = 0;
            let gpuCount = 0;
            for (const line of out.trim().split('\n')) {
                const [i, u, w] = line.split(',').map((x) => x.trim());
                const util = Number(u) || 0;
                const watts = parseFloat(w) || 0;
                const idx = Number(i);
                gpuCount += 1;
                noteUtil(idx, util);
                maxUtil = Math.max(maxUtil, util);
                maxW = Math.max(maxW, watts);
                // the desktop GPU is index 0 when more than one card exists
                if (gpuCount > 1 ? idx > 0 : true) {
                    maxUtilCompute = Math.max(maxUtilCompute, util);
                    maxWCompute = Math.max(maxWCompute, watts);
                }
            }
            // the sparkline is about the model cards, not the desktop compositor
            maxUtilHistory.push(maxUtilCompute);
            if (maxUtilHistory.length > 180) maxUtilHistory.shift();
            powerHistory.push(maxWCompute);
            if (powerHistory.length > 180) powerHistory.shift();
            try {
                const sample = {
                    t: new Date().toISOString(),
                    u: maxUtil,
                    uc: maxUtilCompute,
                    w: Math.round(maxW),
                    procs: (pmonCache.rows || []).filter((r: any) => r.sm >= 1).map((r: any) => {
                        const app = (gpuAppsCache || []).find((a: any) => a.pid === r.pid);
                        return app ? app.name : ('pid ' + r.pid);
                    }),
                    engine: engineCache ? engineCache.state : null,
                };
                fs.appendFileSync(GPU_LOG, JSON.stringify(sample) + '\n');
                // keep the file bounded (~2 hours at 1 Hz)
                if (Math.random() < 0.01) {
                    try {
                        const lines = fs.readFileSync(GPU_LOG, 'utf-8').trim().split('\n');
                        if (lines.length > 7200) fs.writeFileSync(GPU_LOG, lines.slice(-7200).join('\n') + '\n');
                    } catch { /* ignore */ }
                }
            } catch { /* best effort */ }
            const busy = (pmonCache.rows || []).filter((r: any) => r.sm >= 5)
                .map((r: any) => {
                    const app = (gpuAppsCache || []).find((a: any) => a.pid === r.pid);
                    return app ? app.name : `pid ${r.pid}`;
                });
            recordSpanSample(maxUtilCompute, maxWCompute, busy);
            engineCache = await engineState().catch(() => engineCache);
        } catch {
            /* nvidia-smi missing or busy */
        }
    }, 1000);
    sampler.unref?.();
}
startGpuSampler();

let pmonCache: { at: number; rows: any[] } = { at: 0, rows: [] };

/** Per-process SM% — "who is actually computing", not just who holds VRAM. */
async function pmon(): Promise<any[]> {
    if (Date.now() - pmonCache.at < 3000) return pmonCache.rows;
    try {
        const out = await sh('nvidia-smi', ['pmon', '-c', '1'], 5000);
        const rows: any[] = [];
        for (const line of out.split('\n')) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const p = t.split(/\s+/);
            if (p.length < 5) continue;
            const gpu = Number(p[0]);
            const pid = Number(p[1]);
            const sm = p[3] === '-' ? 0 : Number(p[3]) || 0;
            if (!pid) continue;
            rows.push({ gpu, pid, sm });
        }
        pmonCache = { at: Date.now(), rows };
        return rows;
    } catch {
        return pmonCache.rows;
    }
}

/** Which process is holding each GPU, and how much. */
let gpuAppsCache: any[] = [];

async function gpuApps(): Promise<any[]> {
    const utilByPid = new Map<number, number>();
    for (const r of await pmon()) utilByPid.set(r.pid, Math.max(utilByPid.get(r.pid) ?? 0, r.sm));
    try {
        const out = await sh('nvidia-smi', [
            '--query-compute-apps=pid,process_name,used_memory',
            '--format=csv,noheader,nounits',
        ], 4000);
        const rows: any[] = [];
        for (const line of out.trim().split('\n')) {
            const p = line.split(',').map((x) => x.trim());
            if (p.length < 3) continue;
            const raw = String(p[1] || '').trim();
            const base = raw.split(/\s+/)[0].split('/').pop() || raw;
            rows.push({
                pid: Number(p[0]) || 0,
                name: base,
                memMiB: Number(p[2]) || 0,
                sm: utilByPid.get(Number(p[0])) ?? 0,
            });
        }
        // one row per process name: total memory, keep it readable
        const byName = new Map<string, { pid: number; name: string; memMiB: number; sm: number }>();
        gpuAppsCache = rows;
        for (const r of rows) {
            const cur = byName.get(r.name);
            if (cur) { cur.memMiB += r.memMiB; cur.sm = Math.max(cur.sm, r.sm); }
            else byName.set(r.name, { ...r });
        }
        return Array.from(byName.values()).sort((a, b) => b.memMiB - a.memMiB);
    } catch {
        return [];
    }
}

/** What the local engine is doing right now (Strata / llama.cpp server). */
async function engineState(): Promise<any> {
    try {
        const r = await fetch('http://127.0.0.1:8080/metrics', { signal: AbortSignal.timeout(2000) });
        const d: any = await r.json();
        return {
            model: d?.engine?.model || null,
            state: d?.live?.state || 'unknown',
            queued: d?.live?.queued ?? 0,
            tok_s: d?.live?.tok_s ?? null,
        };
    } catch {
        return null;
    }
}

async function gpus(): Promise<any[]> {
    try {
        const out = await sh('nvidia-smi', [
            '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
            '--format=csv,noheader,nounits',
        ], 4000);
        return out.trim().split('\n').map((l) => {
            const p = l.split(',').map((x) => x.trim());
            return {
                index: Number(p[0]),
                name: p[1],
                util: Number(p[2]) || 0,
                utilPeak: peakUtil(Number(p[0])),
                memUsed: Number(p[3]) || 0,
                memTotal: Number(p[4]) || 0,
                temp: Number(p[5]) || 0,
                power: p[6] || null,
            };
        });
    } catch {
        return [];
    }
}

async function disks(): Promise<any[]> {
    const out = await sh('df', ['-B1', '-x', 'tmpfs', '-x', 'devtmpfs']).catch(() => '');
    const rows: any[] = [];
    for (const line of out.split('\n').slice(1)) {
        const p = line.trim().split(/\s+/);
        if (p.length < 6) continue;
        const used = Number(p[2]);
        const avail = Number(p[3]);
        const total = used + avail;
        if (!total) continue;
        rows.push({ fs: p[0], mount: p.slice(5).join(' '), used, avail, total });
    }
    return rows;
}

async function userServices(): Promise<any[]> {
    const list = await sh('systemctl', ['--user', 'list-units', '--type=service', '--all', '--no-legend', '--plain']).catch(() => '');
    const units: string[] = [];
    for (const line of list.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        const p = t.split(/\s+/);
        if (p[0] && p[0].endsWith('.service')) units.push(p[0]);
    }
    if (!units.length) return [];
    const show = await sh('systemctl', ['--user', 'show', ...units, '-p', 'Id', '-p', 'Description', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MemoryCurrent', '-p', 'CPUUsageNSec', '-p', 'MainPID']).catch(() => '');
    const blocks = parseShowBlocks(show);
    const byUnit = new Map<string, Record<string, string>>();
    for (const b of blocks) if (b.Id) byUnit.set(b.Id, b);
    const out: any[] = [];
    for (const unit of units) {
        const b = byUnit.get(unit) || {};
        const cpuNs = num(b.CPUUsageNSec);
        out.push({
            unit,
            description: b.Description || '',
            active: b.ActiveState || 'unknown',
            sub: b.SubState || '',
            memoryBytes: num(b.MemoryCurrent),
            cpuPct: cpuPctFor(unit, cpuNs),
            mainPid: num(b.MainPID),
        });
    }
    return out.sort((a, b) => (b.cpuPct || 0) - (a.cpuPct || 0) || (b.memoryBytes || 0) - (a.memoryBytes || 0));
}

async function systemServices(): Promise<any[]> {
    const list = await sh('systemctl', ['list-units', '--type=service', '--state=running', '--no-legend', '--plain']).catch(() => '');
    const units: string[] = [];
    for (const line of list.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        const p = t.split(/\s+/);
        if (p[0] && p[0].endsWith('.service')) units.push(p[0]);
    }
    if (!units.length) return [];
    const show = await sh('systemctl', ['show', ...units, '-p', 'Id', '-p', 'Description', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MemoryCurrent', '-p', 'CPUUsageNSec', '-p', 'MainPID']).catch(() => '');
    const blocks = parseShowBlocks(show);
    const byUnit = new Map<string, Record<string, string>>();
    for (const b of blocks) if (b.Id) byUnit.set(b.Id, b);
    return units.map((unit) => {
        const b = byUnit.get(unit) || {};
        const cpuNs = num(b.CPUUsageNSec);
        return {
            unit,
            description: b.Description || '',
            active: b.ActiveState || 'unknown',
            sub: b.SubState || '',
            memoryBytes: num(b.MemoryCurrent),
            cpuPct: cpuPctFor('sys:' + unit, cpuNs),
            mainPid: num(b.MainPID),
        };
    });
}

async function topProcs(): Promise<any[]> {
    try {
        const out = await sh('ps', ['-eo', 'pid,user,pcpu,pmem,comm', '--sort=-pcpu'], 6000);
        const lines = out.split('\n').slice(1);
        return lines
            .map((l) => {
                const p = l.trim().split(/\s+/);
                return {
                    pid: Number(p[0]),
                    user: p[1],
                    cpu: Number(p[2]) || 0,
                    mem: Number(p[3]) || 0,
                    command: p.slice(4).join(' ').slice(0, 60),
                };
            })
            .filter((r) => r.pid && r.cpu > 0)
            .slice(0, 12);
    } catch {
        return [];
    }
}

async function bots(): Promise<any[]> {
    let botsList: any[] = [];
    try {
        const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'cloudbots.json'), 'utf-8'));
        if (Array.isArray(store.bots)) botsList = store.bots;
    } catch {
        return [];
    }
    // Aggregate the audit log per bot.
    const stats = new Map<string, { execs: number; messages: number; lastEvent: string; lastCmd: string; lastTs: string }>();
    try {
        const lines = fs.readFileSync(path.join(DATA_DIR, 'cloudbot-audit.jsonl'), 'utf-8').trim().split('\n');
        for (const line of lines.slice(-500)) {
            try {
                const e = JSON.parse(line);
                const id = e.botId;
                if (!id) continue;
                const s = stats.get(id) || { execs: 0, messages: 0, lastEvent: '', lastCmd: '', lastTs: '' };
                if (e.event === 'exec') { s.execs++; s.lastCmd = String(e.cmd || '').slice(0, 80); }
                if (e.event === 'message') s.messages++;
                s.lastEvent = String(e.event || '');
                s.lastTs = String(e.ts || '');
                stats.set(id, s);
            } catch {
                /* skip */
            }
        }
    } catch {
        /* no audit */
    }
    return botsList.map((b) => {
        const s = stats.get(b.id);
        return {
            id: b.id,
            label: b.label,
            scopes: b.scopes || [],
            revoked: !!b.revoked,
            lastSeen: b.lastSeen,
            lastEvent: s ? s.lastEvent : null,
            lastCmd: s ? s.lastCmd : null,
            lastTs: s ? s.lastTs : null,
            execs: s ? s.execs : 0,
            messages: s ? s.messages : 0,
        };
    });
}

async function buildSnapshot(): Promise<any> {
    const [gpuRows, diskRows, userSvc, sysSvc, procs, botRows, gpuProcesses, engine] = await Promise.all([
        gpus(),
        disks(),
        userServices(),
        systemServices(),
        topProcs(),
        bots(),
        gpuApps(),
        engineState(),
    ]);
    const memTotal = os.totalmem();
    const memFree = os.freemem();
    return {
        ts: new Date().toISOString(),
        host: {
            hostname: os.hostname(),
            uptime: os.uptime(),
            load: os.loadavg(),
            cpus: os.cpus().length,
            mem: { used: memTotal - memFree, total: memTotal },
            swap: await swapInfo(),
            gpus: gpuRows,
            disks: diskRows,
            gpuApps: gpuProcesses,
            engine,
            gpuSpans: gpuSpans.slice(0, 10),
            gpuErrors: await gpuErrors(),
            utilHist: maxUtilHistory.slice(-180),
            powerHist: powerHistory.slice(-180),
            busy: (() => {
                // Warden reports its own phase (thinking / responding / tool …)
                const progress = getProgressHistory();
                const last = progress.length ? progress[progress.length - 1] : null;
                if (last && last.ts && Date.now() - last.ts < 120000 && last.phase) {
                    const phase = String(last.phase);
                    const label = String(last.label || '').replace(/^[^A-Za-z0-9]+\s*/, '').slice(0, 80);
                    if (phase === 'thinking' || phase === 'responding' || phase === 'status') {
                        return { active: true, label: 'Warden is ' + (phase === 'responding' ? 'responding' : 'thinking'), since: last.ts, detail: label };
                    }
                    return { active: true, label: phase + (label ? ' · ' + label : ''), since: last.ts };
                }
                const e = engineCache;
                const job = getLiveJobs()[0];
                const compute = (gpuAppsCache || []).filter((a) => a.sm >= 5
                    && !DESKTOP_APPS.has(a.name));
                if (e && e.state === 'generating') {
                    return { active: true, label: 'thinking', since: openSpan ? openSpan.start : null };
                }
                if (job) return { active: true, label: String(job.agent) + ' working', since: openSpan ? openSpan.start : null };
                return { active: false, label: 'idle', since: null };
            })(),
        },
        jobs: getLiveJobs().map((j) => ({
            id: j.id,
            agent: j.agent,
            task: String(j.task || '').slice(0, 160),
            elapsed: j.elapsed,
            calls: j.calls,
            lastAction: j.lastAction,
        })),
        userServices: userSvc,
        systemServices: sysSvc,
        topProcs: procs,
        bots: botRows,
    };
}

async function swapInfo(): Promise<{ used: number; total: number }> {
    try {
        const out = await sh('free', ['-b']);
        const line = out.split('\n').find((l) => l.trim().startsWith('Swap:'));
        if (!line) return { used: 0, total: 0 };
        const p = line.trim().split(/\s+/);
        return { used: Number(p[2]) || 0, total: Number(p[1]) || 0 };
    } catch {
        return { used: 0, total: 0 };
    }
}

// Short TTL cache: /api/telemetry spawns nvidia-smi pmon (1s sample) + systemctl
// calls; without this every poller (wallpaper panels + console widget) costs
// ~1s and saturates the QML connection pool, stalling clicks.
let snapshotCache: { at: number; p: Promise<any> } | null = null;
const SNAPSHOT_TTL_MS = 3000;
function snapshot(): Promise<any> {
    const now = Date.now();
    if (snapshotCache && now - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache.p;
    const p = buildSnapshot();
    snapshotCache = { at: now, p };
    p.catch(() => { if (snapshotCache && snapshotCache.p === p) snapshotCache = null; });
    return p;
}

export async function handleTelemetryRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
): Promise<boolean> {
    if (pathname !== '/api/telemetry') return false;
    if (!isLocal(req)) return writeError(res, 'forbidden', 403), true;
    if (req.method !== 'GET') return writeError(res, 'method not allowed', 405), true;
    try {
        writeJson(res, 200, await snapshot());
    } catch (err: any) {
        writeError(res, String(err?.message ?? err));
    }
    return true;
}

/**
 * /api/generation — token speeds from the Strata engine.
 *
 * Strata's /metrics is the source of truth: prompt tokens, output tokens,
 * decode tok/s, prefill tok/s, speculative drafts (the "thinking" tokens),
 * and the rolling totals.
 */
export async function handleModelsRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
): Promise<boolean> {
    if (pathname !== '/api/models') return false;
    if (!isLocal(req)) return writeError(res, 'forbidden', 403), true;
    if (req.method !== 'GET') return writeError(res, 'method not allowed', 405), true;
    try {
        const [tags, strata, gen] = (await Promise.all([
            fetch('http://127.0.0.1:11435/api/tags', { signal: AbortSignal.timeout(3000) })
                .then((r) => r.json())
                .catch(() => null),
            fetch('http://127.0.0.1:8080/v1/models', { signal: AbortSignal.timeout(3000) })
                .then((r) => r.json())
                .catch(() => null),
            fetch('http://127.0.0.1:8080/metrics', { signal: AbortSignal.timeout(3000) })
                .then((r) => r.json())
                .catch(() => null),
        ])) as any[];
        const models: Array<Record<string, unknown>> = [];
        for (const m of (tags && Array.isArray(tags.models) ? tags.models : [])) {
            models.push({
                id: m.name,
                size: m.size,
                family: m.details?.family ?? null,
                parameter: m.details?.parameter_size ?? null,
                engine: 'shim',
            });
        }
        for (const m of (strata && Array.isArray(strata.data) ? strata.data : [])) {
            models.push({ id: m.id, size: null, family: null, parameter: null, engine: 'strata' });
        }
        writeJson(res, 200, {
            current: gen?.engine?.model ?? null,
            state: gen?.live?.state ?? null,
            gpu_used: gen?.hardware?.gpu_mem_used ?? null,
            gpu_total: gen?.hardware?.gpu_mem_total ?? null,
            models,
        });
    } catch (err: any) {
        writeError(res, String(err?.message ?? err));
    }
    return true;
}

export async function handleGenerationRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
): Promise<boolean> {
    if (pathname !== '/api/generation') return false;
    if (!isLocal(req)) return writeError(res, 'forbidden', 403), true;
    if (req.method !== 'GET') return writeError(res, 'method not allowed', 405), true;
    try {
        const upstream = await fetch(process.env.STRATA_URL || 'http://127.0.0.1:8080/metrics', {
            signal: AbortSignal.timeout(3000),
        });
        const d: any = await upstream.json();
        const requests = Array.isArray(d.requests) ? d.requests : [];
        const last = requests.length ? requests[0] : null;
        writeJson(res, 200, {
            model: d.engine?.model ?? null,
            live: d.live ?? {},
            last,
            totals: d.totals ?? null,
        });
    } catch (err: any) {
        writeJson(res, 200, { error: String(err?.message ?? err), live: {}, last: null, totals: null });
    }
    return true;
}
