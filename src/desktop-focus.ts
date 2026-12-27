/**
 * /api/desktop/focus — one remote-control cursor per page.
 *
 * The Warden Console widget has exactly four buttons (↑ ↓ OK and ← →), so
 * every page has to answer three questions at all times:
 *
 *   ↑/↓   what am I pointing at?
 *   ←/→   which verb am I about to fire?
 *   OK    do it.
 *
 * The server owns that state (index + mode) so the wallpaper sidebar, the
 * widget and any other viewer agree, and so the widget never has to know what
 * a page's list is.
 *
 *   GET  /api/desktop/focus?tab=chat   → { tab, items, index, mode, modes,
 *                                          modeLabel, action, notice, composer }
 *   POST /api/desktop/focus/nav         { tab, axis: "y"|"x", delta: 1|-1 }
 *   POST /api/desktop/focus/ok          { tab }
 *   POST /api/desktop/focus/compose     { tab, take: true }  → consume composer text
 *
 * Reads go through the local HTTP API instead of importing the feature modules:
 * every page's data already has an endpoint and this file has no business
 * knowing how services or calendar storage work.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'desktop-focus.json');
const BASE = `http://127.0.0.1:${process.env.WARDEN_PORT || process.env.PORT || 3200}`;
const ACTIVE_FILE = path.join(DATA_DIR, 'desktop-active.json');
const ASK_FILE = path.join(DATA_DIR, 'desktop-ask.json');

/** Meta+Space stamps this; the dock polls it and opens its input. */
function writeAsk(at: number): void {
    try {
        fs.writeFileSync(ASK_FILE, JSON.stringify({ at }));
    } catch {
        /* best effort */
    }
}

function readAsk(): number {
    try {
        return Number(JSON.parse(fs.readFileSync(ASK_FILE, 'utf-8'))?.at) || 0;
    } catch {
        return 0;
    }
}
const PANEL_FILE = path.join(DATA_DIR, 'desktop-state.json');

/** Which dash the keyboard shortcuts drive: the last one you touched. */
function readActive(): string {
    try {
        const d = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf-8'));
        return typeof d?.screen === 'string' && d.screen ? d.screen : '';
    } catch {
        return '';
    }
}

function writeActive(screen: string): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ACTIVE_FILE, JSON.stringify({ screen, at: new Date().toISOString() }, null, 2));
}

function panelForScreen(screen: string): string {
    try {
        const d = JSON.parse(fs.readFileSync(PANEL_FILE, 'utf-8'));
        const panel = String(d?.panels?.[screen] ?? '');
        return FOCUS_TABS.includes(panel) ? panel : 'chat';
    } catch {
        return 'chat';
    }
}

const CONFIRM_MS = 6000;
const CACHE_MS = 2000;
let voiceListening = false;

export const FOCUS_TABS = [
    'voice', 'chat', 'system', 'agents', 'bots', 'memory',
    'automations', 'calendar', 'projects', 'goal', 'console',
];

interface Item {
    id: string;
    label: string;
    sub: string;
    /** projects page depth 1: goal / prompt fields or a task row. */
    kind?: 'goal' | 'prompt' | 'task';
    depth?: number;
    /** full text for editable goal/prompt items. */
    value?: string;
}

interface TabState {
    index: number;
    mode: number;
    /** projects page: 0 = project list, 1 = that project's tasks. */
    depth?: number;
    projectId?: string | null;
    /** memory page: the node path drilled into, root first. */
    path?: string[];
    confirmAt: number | null;
    /** agents page: first ←/→ press arms this target; second press applies it. */
    pendingModel?: string | null;
    pendingAgent?: string | null;
    notice: string | null;
    /** notices are ephemeral; without this they'd stare at you forever. */
    noticeAt?: number;
    composer: string | null;
}

type Store = Record<string, TabState>;

interface TabView {
    tab: string;
    title?: string;
    depth?: number;
    path?: string[];
    items: Item[];
    index: number;
    modes: string[];
    mode: number;
    modeLabel: string;
    action: string;
    notice: string | null;
    composer: string | null;
    /** projects depth 1: when goal/prompt is focused, the bottom text bar edits it. */
    editField?: 'goal' | 'prompt' | null;
    editValue?: string;
}

const NOTICE_MS = 60000;

function blank(): TabState {
    return { index: 0, mode: 0, confirmAt: null, notice: null, noticeAt: 0, composer: null };
}

function readStore(): Store {
    try {
        const d = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
        return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch {
        return {};
    }
}

function writeStore(s: Store): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o644 });
    fs.renameSync(tmp, FILE);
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

async function fetchJson(p: string): Promise<any> {
    try {
        const r = await fetch(`${BASE}${p}`, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) return null;
        return await r.json();
    } catch {
        return null;
    }
}

async function postJson(p: string, body: unknown): Promise<any> {
    try {
        const r = await fetch(`${BASE}${p}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
            signal: AbortSignal.timeout(30000),
        });
        return await r.json().catch(() => null);
    } catch {
        return null;
    }
}

async function putJson(p: string, body: unknown): Promise<any> {
    try {
        const r = await fetch(`${BASE}${p}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
            signal: AbortSignal.timeout(15000),
        });
        return await r.json().catch(() => null);
    } catch {
        return null;
    }
}

async function deleteJson(p: string): Promise<any> {
    try {
        const r = await fetch(`${BASE}${p}`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(15000),
        });
        return await r.json().catch(() => null);
    } catch {
        return null;
    }
}

function oneLine(s: unknown): string {
    return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function clock(iso: unknown): string {
    const s = String(iso ?? '');
    return s.length >= 16 ? s.slice(11, 16) : s;
}

function dayLabel(iso: unknown): string {
    const t = new Date(String(iso ?? ''));
    if (isNaN(t.getTime())) return '';
    const now = new Date();
    const same = t.toDateString() === now.toDateString();
    return same
        ? `today ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
        : `${String(t.getDate()).padStart(2, '0')}/${String(t.getMonth() + 1).padStart(2, '0')} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}

/* ── per-page item builders ────────────────────────────────────────────── */

interface Page {
    items: Item[];
    modes: string[];
    /** breadcrumb for pages that drill in */
    title?: string;
    /** console keeps its cursor inside opencode-ui.json. */
    index?: number;
}

async function pageVoice(): Promise<Page> {
    const d = await fetchJson('/api/voice/state');
    voiceListening = !!d?.listening;
    return { items: [], modes: ['TOGGLE'], title: 'voice' };
}

async function pageChat(): Promise<Page> {
    const d = await fetchJson('/api/messages?jid=owner@local&limit=25');
    const msgs: any[] = Array.isArray(d?.messages) ? d.messages : [];
    return {
        items: msgs.slice(-25).map((m) => ({
            id: String(m.id ?? ''),
            label: `${m.sender_name || m.sender || '?'}: ${oneLine(m.content).slice(0, 46)}`,
            sub: clock(m.timestamp),
        })),
        modes: ['QUOTE', 'REPLY'],
    };
}

async function pageSystem(): Promise<Page> {
    const d = await fetchJson('/api/services');
    const units: any[] = Array.isArray(d?.units) ? d.units : [];
    return {
        items: units.map((u) => ({
            id: String(u.unit ?? ''),
            label: String(u.unit ?? '').replace(/\.service$/, ''),
            sub: u.active === 'active' ? 'up' : String(u.active ?? '—'),
        })),
        modes: ['TOGGLE', 'RESTART', 'STOP', 'LOGS'],
    };
}

/**
 * AGENTS — Warden's own roster (seat + specialists). Each row carries the model
 * it runs; ←/→ on this page steps that model.
 */
async function pageAgents(): Promise<Page> {
    const d = await fetchJson('/api/agents');
    const list: any[] = Array.isArray(d?.agents) ? d.agents : [];
    return {
        items: list.map((a) => ({
            id: String(a.id ?? ''),
            label: String(a.label || a.id || 'agent'),
            sub: String(a.model || '—'),
        })),
        modes: ['MODEL'],
    };
}

/** CLOUD BOTS — external agents that talk to Warden (chat + read only). */
async function pageBots(): Promise<Page> {
    const d = await fetchJson('/api/cloudbot/bots');
    const bots: any[] = Array.isArray(d?.bots) ? d.bots : [];
    return {
        items: bots.map((b) => ({
            id: String(b.id ?? ''),
            label: String((b.profile && b.profile.name) || b.label || b.id || 'bot'),
            sub: `${(b.profile && (b.profile.model || b.profile.role))
                ? [b.profile.model, b.profile.role].filter(Boolean).join(' · ')
                : (b.revoked ? 'revoked' : 'connected')} · ${String(b.keyPrefix || '–')}`,
        })),
        modes: ['KEY', 'KILL'],
    };
}

function findNode(nodes: any[], id: string): any | null {
    for (const n of nodes) {
        if (String(n?.n ?? n?.name ?? '') === id) return n;
        if (Array.isArray(n?.c)) {
            const hit = findNode(n.c, id);
            if (hit) return hit;
        }
    }
    return null;
}

async function pageMemory(state: TabState): Promise<Page> {
    const d = await fetchJson('/api/memory-tree');
    const roots: any[] = Array.isArray(d?.roots) ? d.roots : [];
    const facts: any[] = Array.isArray(d?.facts) ? d.facts : [];
    const countFacts = (name: string) =>
        facts.filter((f) => {
            const p = String(f?.path ?? '');
            return p === name || p.indexOf(`${name} >`) === 0;
        }).length;

    // Walk the drilled path: each level is the previous node's children.
    let level = roots;
    let prefix = '';
    let title = 'memory';
    const path = Array.isArray(state.path) ? state.path : [];
    for (const id of path) {
        const node = findNode(level, id);
        if (!node) break;
        prefix = prefix ? `${prefix} > ${id}` : id;
        title = id;
        level = Array.isArray(node.c) ? node.c : [];
    }

    const items: Item[] = level.map((n) => {
        const name = String(n.n ?? n.name ?? '');
        const full = prefix ? `${prefix} > ${name}` : name;
        const kids = Array.isArray(n.c) ? n.c.length : 0;
        return {
            id: name,
            label: name,
            sub: `${kids} branches · ${countFacts(full)} facts`,
        };
    });
    const at = Math.min(Math.max(state.index ?? 0, 0), Math.max(0, items.length - 1));
    const sel = items[at];
    const branches = sel ? Number(String(sel.sub).split(' ')[0]) : 0;
    const modes: string[] = [];
    if (path.length) modes.push('BACK');
    if (branches > 0) modes.push('OPEN');
    modes.push('RECALL', 'SCAN');
    return { items, modes, title };
}

/**
 * AUTOMATIONS — timers first, enabled first, and SHORT names. The raw task
 * labels are whole prompts ("You are the BC+AI Community Task Loop. Do exactly
 * t…"), which made the page a wall of text; this is the one place that decides
 * how an automation is named, so the console and the wallpaper always agree.
 */
async function pageAutomations(): Promise<Page> {
    const d = await fetchJson('/api/automations');
    const list: any[] = Array.isArray(d?.automations) ? d.automations : [];

    const shortLabel = (a: any): string => {
        if (a.kind === 'timer') return String(a.label || a.id || 'timer').replace(/\.timer$/, '');
        let t = String(a.label || a.id || 'task').replace(/\s+/g, ' ').trim();
        // The raw label is the whole prompt. Drop the boilerplate lead-in, then
        // prefer the first sentence ("You are the BC+AI Task Loop. Do exactly…"
        // → "BC+AI Task Loop") before falling back to a hard truncation.
        t = t.replace(/^(you are the|you are|run the|please|can you)\s+/i, '');
        const sentence = t.match(/^(.{4,60}?)[.;:]\s/);
        if (sentence) t = sentence[1];
        if (t.length > 58) t = t.slice(0, 57).replace(/[\s,;:.-]+$/, '') + '…';
        return t || String(a.id || 'task');
    };

    const humanSchedule = (a: any): string => {
        const s = String(a.schedule || '').trim();
        if (a.kind === 'timer') return s || 'timer';
        const cron = s.match(/^cron\s+(.+)$/);
        if (cron) {
            const f = cron[1].trim().split(/\s+/);
            if (f.length === 5) {
                const [mi, ho, dom, mon, dow] = f;
                const pad = (v: string) => (v.length === 1 ? '0' + v : v);
                const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
                const dowName = (d: string): string => {
                    if (d === '*') return '';
                    if (/^\d+$/.test(d)) return days[Number(d) % 7];
                    if (/^[\d,]+$/.test(d)) return d.split(',').map((x) => days[Number(x) % 7]).join(', ');
                    const r = d.match(/^(\d)-(\d)$/);
                    if (r) return `${days[Number(r[1]) % 7]}–${days[Number(r[2]) % 7]}`;
                    return d;
                };
                if (mi === '0' && ho === '*' && dom === '*' && mon === '*' && dow === '*') return 'hourly';
                if (mi.indexOf('*/') === 0 && ho === '*') return `every ${mi.slice(2)}m`;
                if (mi !== '*' && ho !== '*' && dom === '*' && mon === '*') {
                    const t = `${pad(ho)}:${pad(mi)}`;
                    const dn = dowName(dow);
                    return dn ? `${dn} ${t}` : `daily ${t}`;
                }
                if (mi !== '*' && ho !== '*' && dom !== '*' && mon === '*' && dow === '*') {
                    const suffix = dom === '1' ? 'st' : dom === '2' ? 'nd' : dom === '3' ? 'rd' : 'th';
                    return `monthly on the ${dom}${suffix} at ${pad(ho)}:${pad(mi)}`;
                }
            }
            return s;
        }
        const iv = s.match(/^interval\s+(\d+)$/);
        if (iv) {
            const mins = Math.round(Number(iv[1]) / 60000);
            if (mins % 60 === 0) return `every ${mins / 60}h`;
            return `every ${mins}m`;
        }
        const once = s.match(/^once\s+(.+)$/);
        if (once) return `once ${once[1].replace('T', ' ').slice(0, 16)}`;
        return s || 'manual';
    };

    // Enabled first, so the page can show everything that is ON as detail
    // cards at the top and keep the long tail of paused jobs below.
    const sorted = [...list].sort((x, y) => {
        if (!!y.enabled !== !!x.enabled) return y.enabled ? 1 : -1;
        if (x.kind !== y.kind) return x.kind === 'timer' ? -1 : 1;
        return shortLabel(x).localeCompare(shortLabel(y));
    });

    return {
        items: sorted.map((a) => ({
            id: String(a.id ?? ''),
            label: shortLabel(a),
            sub: `${a.enabled ? 'on' : 'off'} · ${humanSchedule(a)}`,
        })),
        modes: ['TOGGLE', 'RUN'],
    };
}

async function pageCalendar(): Promise<Page> {
    const d = await fetchJson('/api/calendar/events');
    const events: any[] = Array.isArray(d?.events) ? d.events : [];
    const now = Date.now() - 86400000;
    const ahead = events
        .filter((e) => {
            const t = new Date(String(e.start_time ?? '')).getTime();
            return !isNaN(t) && t >= now;
        })
        .sort((a, b) => new Date(String(a.start_time)).getTime() - new Date(String(b.start_time)).getTime());
    return {
        items: ahead.slice(0, 30).map((e) => ({
            id: String(e.id ?? ''),
            label: String(e.title || 'event'),
            sub: dayLabel(e.start_time),
        })),
        modes: ['POSTPONE', 'DELETE'],
    };
}

/** Flatten a plan's task tree in display order (parents then their subtasks,
 *  each level sorted by position) with a depth for indentation. */
function flattenTaskTree(tasks: any[]): any[] {
    const ids = new Set(tasks.map((t) => String(t.id)));
    const byParent = new Map<string, any[]>();
    for (const t of tasks) {
        const pid = t.parent_id && ids.has(String(t.parent_id)) ? String(t.parent_id) : null;
        if (!pid) continue;
        const arr = byParent.get(pid) || [];
        arr.push(t);
        byParent.set(pid, arr);
    }
    const sortFn = (a: any, b: any) =>
        (Number(a.position) || 0) - (Number(b.position) || 0)
        || String(a.created_at || '').localeCompare(String(b.created_at || ''));
    for (const arr of byParent.values()) arr.sort(sortFn);
    const roots = tasks
        .filter((t) => !(t.parent_id && ids.has(String(t.parent_id))))
        .sort(sortFn);
    const out: any[] = [];
    const seen = new Set<string>();
    const walk = (t: any, depth: number) => {
        const id = String(t.id);
        if (seen.has(id)) return;
        seen.add(id);
        out.push({ ...t, depth });
        for (const k of byParent.get(id) || []) walk(k, depth + 1);
    };
    for (const r of roots) walk(r, 0);
    for (const t of tasks) if (!seen.has(String(t.id))) walk(t, 0);
    return out;
}

async function pageProjects(state: TabState): Promise<Page> {
    if ((state.depth ?? 0) >= 1 && state.projectId) {
        const detail = await fetchJson(`/api/projects/${encodeURIComponent(state.projectId)}`);
        const tasks: any[] = Array.isArray(detail?.tasks) ? detail.tasks : [];
        const goalText = String(detail?.description || '');
        const promptText = String(detail?.loop_prompt || detail?.goal || '');
        const tree = flattenTaskTree(tasks);
        return {
            items: [
                { id: '__goal', label: 'GOAL', sub: oneLine(goalText).slice(0, 90) || '(not set)', kind: 'goal', value: goalText },
                { id: '__prompt', label: 'PROMPT', sub: oneLine(promptText).slice(0, 90) || '(not set)', kind: 'prompt', value: promptText },
                ...tree.map((t) => ({
                    id: String(t.id ?? ''),
                    label: '  '.repeat(Number(t.depth) || 0) + String(t.title || 'task'),
                    sub: t.status === 'completed' ? 'done' : String(t.status || 'open'),
                    kind: 'task' as const,
                    depth: Number(t.depth) || 0,
                })),
            ],
            modes: ['TOGGLE', 'BACK'],
            title: String(detail?.name || 'plan'),
        };
    }
    const d = await fetchJson('/api/projects');
    const projects: any[] = Array.isArray(d?.projects) ? d.projects : [];
    return {
        items: projects.map((p) => ({
            id: String(p.id ?? ''),
            label: String(p.name || 'project'),
            sub: [String(p.status || '—'), p.progress !== undefined ? `${p.progress}%` : null, p.active ? 'LOADED' : null]
                .filter(Boolean).join(' · '),
        })),
        modes: ['OPEN', 'LOAD', 'STATUS', 'DONE'],
        title: 'projects',
    };
}

/**
 * GOAL — the standing goal for the desktop goal heartbeat. The agent-runner
 * injects it into the live prompt every N minutes; this page shows the state
 * and lets the compass toggle it, cycle the interval, or clear the goal.
 */
async function pageGoal(): Promise<Page> {
    const d = await fetchJson('/api/goal-heartbeat');
    const enabled = !!d?.enabled;
    const goal = String(d?.goal || '').trim();
    const interval = Math.max(1, Math.round(Number(d?.intervalMinutes) || 5));
    return {
        items: [
            { id: 'enabled', label: 'heartbeat', sub: enabled ? `on · every ${interval}m` : 'off' },
            { id: 'interval', label: 'interval', sub: `every ${interval} min` },
            { id: 'goal', label: 'goal', sub: goal ? oneLine(goal).slice(0, 56) : '(not set)' },
        ],
        modes: ['TOGGLE', 'INTERVAL', 'CLEAR'],
        title: 'goal',
    };
}

async function pageConsole(): Promise<Page> {
    const d = await fetchJson('/api/opencode/models');
    const models: any[] = Array.isArray(d?.models) ? d.models : [];
    const index = typeof d?.index === 'number' ? d.index : 0;
    return {
        items: models.map((m) => ({
            id: String(m.modelID || m.id || ''),
            label: String(m.modelID || m.id || 'model'),
            sub: String(m.providerID || ''),
        })),
        modes: ['APPLY'],
        index,
    };
}

const BUILDERS: Record<string, (state: TabState) => Promise<Page>> = {
    chat: pageChat,
    system: pageSystem,
    agents: pageAgents,
    bots: pageBots,
    memory: pageMemory,
    automations: pageAutomations,
    voice: pageVoice,
    calendar: pageCalendar,
    projects: pageProjects,
    goal: pageGoal,
    console: pageConsole,
};

/* ── view cache ────────────────────────────────────────────────────────── */

const cache = new Map<string, { at: number; page: Page }>();

function cacheKey(tab: string, state: TabState): string {
    if (tab === 'projects') return `${tab}:${state.depth ?? 0}:${state.projectId ?? ''}`;
    if (tab === 'memory') return `${tab}:${(state.path ?? []).join('>')}:${state.index}`;
    return tab;
}

function invalidate(tab: string): void {
    for (const k of Array.from(cache.keys())) {
        if (k === tab || k.startsWith(`${tab}:`)) cache.delete(k);
    }
}

async function getPage(tab: string, state: TabState): Promise<Page> {
    const build = BUILDERS[tab] ?? BUILDERS.chat;
    const key = cacheKey(tab, state);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.page;
    const page = await build(state).catch(() => ({ items: [] as Item[], modes: ['—'] }));
    if (!page.modes.length) page.modes = ['—'];
    cache.set(key, { at: Date.now(), page });
    return page;
}

function clampIndex(page: Page, index: number): number {
    if (page.items.length === 0) return 0;
    return Math.min(Math.max(index, 0), page.items.length - 1);
}

function actionLabel(tab: string, page: Page, mode: number, state: TabState): string {
    const verb = page.modes[mode] ?? '—';
    if (tab === 'voice') return voiceListening ? 'stop mic' : 'listen';
    const who = (label: string) => label.split(':')[0];
    if (tab === 'console') {
        const m = page.items[clampIndex(page, state.index)];
        return m ? `apply ${m.label}` : 'no model';
    }
    const item = page.items[clampIndex(page, state.index)];
    if (!item) return 'nothing selected';
    if (verb === 'LOGS') return `logs ${item.label}`;
    if (verb === 'QUOTE') return `quote ${who(item.label)}`;
    if (verb === 'REPLY') return `reply to ${who(item.label)}`;
    if (verb === 'RECALL') return `recall ${item.label}`;
    if (verb === 'SCAN') return 'scan memory';
    if (verb === 'SCAN') return 'scan memory';
    if (verb === 'PRELOAD') return `preload ${item.label}`;
    if (verb === 'OPEN') return tab === 'memory' ? `open ${item.label}` : `open ${item.label}`;
    if (verb === 'BACK' && tab === 'memory') return `up from ${tab === 'memory' ? (item.label || 'this level') : ''}`.trim();
    if (tab === 'goal') {
        if (verb === 'TOGGLE') return item.sub.indexOf('on') === 0 ? `turn goal heartbeat off` : `turn goal heartbeat on`;
        if (verb === 'INTERVAL') return `cycle goal interval (${item.sub})`;
        if (verb === 'CLEAR') return 'clear goal';
    }
    if (tab === 'automations') return verb === 'RUN' ? `run ${item.label}` : `turn ${item.sub.split(' · ')[0] === 'on' ? 'off' : 'on'} ${item.label}`;
    if (verb === 'BACK') return 'back to projects';
    if (tab === 'projects' && item.kind === 'goal') return 'edit GOAL in bottom bar';
    if (tab === 'projects' && item.kind === 'prompt') return 'edit PROMPT in bottom bar';
    if (verb === 'TOGGLE' && tab === 'projects') return `toggle ${item.label.trim()}`;
    // Not 64: a calendar title is routinely longer, and the desktop wraps the
    // label itself — truncating here is what produced "…Actually Shi".
    const line = `${verb.toLowerCase()} ${item.label}`;
    return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

function editFieldsFor(tab: string, state: TabState, items: Item[], index: number): { editField: 'goal' | 'prompt' | null; editValue: string } {
    if (tab !== 'projects' || (state.depth ?? 0) < 1) return { editField: null, editValue: '' };
    const item = items[index];
    if (!item || (item.kind !== 'goal' && item.kind !== 'prompt')) return { editField: null, editValue: '' };
    return { editField: item.kind, editValue: String(item.value || '') };
}

async function buildView(tab: string): Promise<TabView> {
    const store0 = readStore();
    const state0 = store0[tab] ?? blank();
    const page = await getPage(tab, state0);
    const state = state0;
    const index = clampIndex(page, page.index !== undefined ? page.index : state.index);
    const mode = Math.min(Math.max(state.mode, 0), page.modes.length - 1);
    return {
        tab,
        title: page.title,
        depth: state.depth ?? 0,
        path: tab === 'memory' ? (state.path ?? []) : undefined,
        items: page.items,
        index,
        modes: page.modes,
        mode,
        modeLabel: page.modes[mode],
        action: actionLabel(tab, page, mode, { ...state, index }),
        notice: state.notice && Date.now() - (state.noticeAt ?? 0) < NOTICE_MS ? state.notice : null,
        composer: state.composer,
        ...editFieldsFor(tab, state, page.items, index),
    };
}

/**
 * Cursor-only view for the high-rate poll (the wallpaper chasing an arrow key).
 * It never runs a page builder: it reads the last cached page and the live
 * state. A miss (cache expired) returns null so the caller can do a full build.
 */
function lightView(tab: string): TabView | null {
    const store = readStore();
    const state = store[tab] ?? blank();
    const hit = cache.get(cacheKey(tab, state));
    if (!hit) return null;
    const page = hit.page;
    const index = clampIndex(page, page.index !== undefined ? page.index : state.index);
    const mode = Math.min(Math.max(state.mode ?? 0, 0), page.modes.length - 1);
    return {
        tab,
        title: page.title,
        depth: state.depth ?? 0,
        path: tab === 'memory' ? (state.path ?? []) : undefined,
        items: page.items,
        index,
        modes: page.modes,
        mode,
        modeLabel: page.modes[mode],
        action: actionLabel(tab, page, mode, { ...state, index }),
        notice: state.notice && Date.now() - (state.noticeAt ?? 0) < NOTICE_MS ? state.notice : null,
        composer: state.composer,
        ...editFieldsFor(tab, state, page.items, index),
    };
}

/* ── OK actions ────────────────────────────────────────────────────────── */

interface ActionResult {
    ok: boolean;
    message: string;
    invalidate?: boolean;
}

const PROJECT_STATUS = ['On Track', 'At Risk', 'Blocked', 'Paused', 'Completed'];

async function actChat(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'nothing selected' };
    const raw = item.label;
    if (verb === 'QUOTE') {
        tab.composer = `> ${raw}\n\n`;
        return { ok: true, message: 'quoted into composer' };
    }
    const who = raw.split(':')[0] || 'Warden';
    tab.composer = `@${who} `;
    return { ok: true, message: 'reply addressed' };
}

async function actSystem(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'no unit selected' };
    const unit = item.id;
    if (verb === 'LOGS') {
        const d = await fetchJson(`/api/services/logs?unit=${encodeURIComponent(unit)}&lines=6`);
        const lines = String(d?.lines ?? '').trim().split('\n').filter(Boolean).slice(-4);
        return {
            ok: true,
            message: lines.length ? lines.join(' | ').slice(0, 180) : `no logs for ${unit}`,
        };
    }
    let action = verb.toLowerCase();
    if (verb === 'TOGGLE') {
        const d = await fetchJson('/api/services');
        const units: any[] = Array.isArray(d?.units) ? d.units : [];
        const u = units.find((x) => x.unit === unit);
        action = u && u.active === 'active' ? 'stop' : 'start';
    }
    const r = await postJson('/api/services/action', { unit, action });
    if (!r || r.error) return { ok: false, message: `${action} ${unit}: ${r?.error ?? 'failed'}` };
    return { ok: true, message: `${action} ${unit}`, invalidate: true };
}

async function actBots(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    const armed = tab.confirmAt !== null && Date.now() - tab.confirmAt < CONFIRM_MS;

    if (!item) return { ok: false, message: 'no bot selected' };

    // KEY — rotate: new key, old one dies immediately.
    if (verb === 'KEY') {
        if (!armed) {
            tab.confirmAt = Date.now();
            return { ok: true, message: `OK again to rotate ${item.label}'s key` };
        }
        tab.confirmAt = null;
        const r = await postJson(`/api/cloudbot/bots/${encodeURIComponent(item.id)}/rotate`, {});
        if (!r || r.error || !r.key) return { ok: false, message: `rotate failed: ${r?.error ?? 'error'}` };
        tab.composer = `WARDEN OS cloud bot · ${item.label} · ${String(r.key)}`;
        return { ok: true, message: `new key for ${item.label} — in input`, invalidate: true };
    }

    // KILL — revoke.
    if (!armed) {
        tab.confirmAt = Date.now();
        return { ok: true, message: `OK again to revoke ${item.label}` };
    }
    tab.confirmAt = null;
    const r = await deleteJson(`/api/cloudbot/bots/${encodeURIComponent(item.id)}`);
    if (!r || r.error) return { ok: false, message: `revoke failed: ${r?.error ?? 'error'}` };
    return { ok: true, message: `revoked ${item.label}`, invalidate: true };
}

async function actMemory(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    const path = Array.isArray(tab.path) ? tab.path : [];

    if (verb === 'BACK') {
        if (!path.length) return { ok: true, message: 'already at the root' };
        path.pop();
        tab.path = path;
        tab.index = 0;
        tab.mode = 0;
        return { ok: true, message: path.length ? `up to ${path[path.length - 1]}` : 'back to memory', invalidate: true };
    }

    if (verb === 'SCAN') {
        const r = await postJson('/api/memory/classify', {});
        if (!r || r.error) return { ok: false, message: `scan failed: ${r?.error ?? 'error'}` };
        return { ok: true, message: 'memory classification started' };
    }

    if (!item) return { ok: false, message: 'no node selected' };

    if (verb === 'OPEN') {
        const branches = Number(String(item.sub).split(' ')[0]);
        if (!branches) {
            tab.composer = `Recall everything filed under memory node "${item.id}" and summarise it.`;
            return { ok: true, message: `${item.id} has no branches — recall queued` };
        }
        path.push(item.id);
        tab.path = path;
        tab.index = 0;
        tab.mode = 0;
        return { ok: true, message: `into ${item.id}`, invalidate: true };
    }

    tab.composer = `Recall everything filed under memory node "${item.id}" and summarise it.`;
    return { ok: true, message: `recall queued for ${item.id}` };
}

async function actModels(tab: string, item: Item): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'no model selected' };
    const started = Date.now();
    // shim models (llama.cpp) answer /api/chat, strata models answer
    // /v1/chat/completions. Either way a 1-token request forces the load.
    const shim = item.sub === 'shim';
    void (async () => {
        try {
            if (shim) {
                await fetch('http://127.0.0.1:11435/api/chat', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: item.id,
                        messages: [{ role: 'user', content: 'ok' }],
                        stream: false,
                        options: { num_predict: 1 },
                    }),
                    signal: AbortSignal.timeout(180000),
                });
            } else {
                await fetch('http://127.0.0.1:8080/v1/chat/completions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: item.id,
                        messages: [{ role: 'user', content: 'ok' }],
                        max_tokens: 1,
                        stream: false,
                    }),
                    signal: AbortSignal.timeout(180000),
                });
            }
            const s = readStore();
            const t = s[tab] ?? blank();
            t.notice = `${item.id} ready in ${((Date.now() - started) / 1000).toFixed(1)}s`;
            t.noticeAt = Date.now();
            s[tab] = t;
            writeStore(s);
        } catch (err: any) {
            const s = readStore();
            const t = s[tab] ?? blank();
            t.notice = `preload failed: ${String(err?.message ?? err).slice(0, 90)}`;
            t.noticeAt = Date.now();
            s[tab] = t;
            writeStore(s);
        }
    })();
    return { ok: true, message: `loading ${item.id}…` };
}

async function actVoice(item: Item, verb: string): Promise<ActionResult> {
    const r = await postJson('/api/voice/listen', {});   // {} toggles server-side
    if (!r || r.error) return { ok: false, message: `mic toggle failed: ${r?.error ?? 'error'}` };
    voiceListening = !!r.listening;
    return { ok: true, message: voiceListening ? 'listening — speak' : 'mic off' };
}

async function actAutomations(item: Item, verb: string): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'nothing selected' };
    const path = verb === 'RUN' ? '/api/automations/run' : '/api/automations/toggle';
    const r = await postJson(path, { id: item.id });
    if (!r || r.error) return { ok: false, message: `${verb.toLowerCase()} failed: ${r?.error ?? 'error'}` };
    if (verb === 'RUN') return { ok: true, message: `queued ${item.label}`, invalidate: true };
    return { ok: true, message: `${item.label} ${r.enabled ? 'enabled' : 'disabled'}`, invalidate: true };
}

async function actCalendar(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'no event selected' };
    const d = await fetchJson('/api/calendar/events');
    const events: any[] = Array.isArray(d?.events) ? d.events : [];
    const ev = events.find((e) => String(e.id) === item.id);
    if (!ev) return { ok: false, message: 'event vanished' };

    if (verb === 'DELETE') {
        const armed = tab.confirmAt !== null && Date.now() - tab.confirmAt < CONFIRM_MS;
        if (!armed) {
            tab.confirmAt = Date.now();
            return { ok: true, message: `OK again to delete "${ev.title}"` };
        }
        tab.confirmAt = null;
        const r = await deleteJson(`/api/calendar/events/${encodeURIComponent(item.id)}`);
        if (!r || r.error) return { ok: false, message: `delete failed: ${r?.error ?? 'error'}` };
        return { ok: true, message: `deleted "${ev.title}"`, invalidate: true };
    }

    // POSTPONE — push an hour, keep duration.
    const start = new Date(String(ev.start_time));
    if (isNaN(start.getTime())) return { ok: false, message: 'event has no usable time' };
    const end = ev.end_time ? new Date(String(ev.end_time)) : null;
    start.setHours(start.getHours() + 1);
    const body: Record<string, unknown> = { start_time: start.toISOString() };
    if (end && !isNaN(end.getTime())) {
        end.setHours(end.getHours() + 1);
        body.end_time = end.toISOString();
    }
    const r = await putJson(`/api/calendar/events/${encodeURIComponent(item.id)}`, body);
    if (!r || r.error) return { ok: false, message: `postpone failed: ${r?.error ?? 'error'}` };
    tab.confirmAt = null;
    return { ok: true, message: `"${ev.title}" → ${dayLabel(start.toISOString())}`, invalidate: true };
}

async function actProjects(tab: TabState, item: Item, verb: string): Promise<ActionResult> {
    if (verb === 'BACK') {
        tab.depth = 0;
        tab.projectId = null;
        tab.index = 0;
        tab.mode = 0;
        return { ok: true, message: 'back to projects', invalidate: true };
    }
    if (!item) return { ok: false, message: 'nothing selected' };

    if (item.kind === 'goal' || item.kind === 'prompt') {
        // The bottom text bar edits the selected goal/prompt (see /api/desktop/focus/edit).
        return { ok: true, message: `${String(item.kind).toUpperCase()} — type in the bottom bar to edit` };
    }

    if (verb === 'OPEN' && (tab.depth ?? 0) === 0) {
        tab.depth = 1;
        tab.projectId = item.id;
        tab.index = 0;
        tab.mode = 0;
        return { ok: true, message: `plan of ${item.label}`, invalidate: true };
    }

    if (verb === 'LOAD' && (tab.depth ?? 0) === 0) {
        // Load this plan into the chamber (active plan) — disarmed until fired.
        const r = await postJson('/api/chamber/load', { projectId: item.id });
        if (!r || r.error) return { ok: false, message: `load failed: ${r?.error ?? 'error'}` };
        return { ok: true, message: `loaded ${item.label}`, invalidate: true };
    }

    if (verb === 'TOGGLE' && item.kind === 'task') {
        // Task rows: done ⟷ open. Recalculates project progress server-side.
        const next = item.sub === 'done' ? 'pending' : 'completed';
        const r = await putJson(`/api/work-tasks/${encodeURIComponent(item.id)}`, { status: next });
        if (!r || r.error) return { ok: false, message: `task update failed: ${r?.error ?? 'error'}` };
        return { ok: true, message: `${next} · ${item.label.trim()}`, invalidate: true };
    }
    if ((tab.depth ?? 0) >= 1) {
        return { ok: false, message: 'select a task to toggle, or GOAL/PROMPT to edit in the bottom bar' };
    }

    let status: string;
    if (verb === 'DONE') status = 'Completed';
    else {
        const at = PROJECT_STATUS.indexOf(item.sub.split(' · ')[0]);
        status = PROJECT_STATUS[(at + 1 + PROJECT_STATUS.length) % PROJECT_STATUS.length];
    }
    const r = await putJson(`/api/projects/${encodeURIComponent(item.id)}`, { status });
    if (!r || r.error) return { ok: false, message: `status failed: ${r?.error ?? 'error'}` };
    return { ok: true, message: `${item.label} → ${status}`, invalidate: true };
}

async function actConsole(tab: TabState, item: Item): Promise<ActionResult> {
    if (!item) return { ok: false, message: 'no model selected' };
    const r = await postJson('/api/opencode/models/select', {});
    if (!r || r.error) return { ok: false, message: `apply failed: ${r?.error ?? 'error'}` };
    return { ok: true, message: `session model → ${r.model?.modelID ?? item.label}`, invalidate: true };
}

const GOAL_INTERVALS = [1, 5, 10, 15, 30, 60];

async function actGoal(item: Item, verb: string): Promise<ActionResult> {
    const cur = await fetchJson('/api/goal-heartbeat');
    const enabled = !!cur?.enabled;
    const interval = Math.max(1, Math.round(Number(cur?.intervalMinutes) || 5));
    if (verb === 'TOGGLE') {
        const next = !enabled;
        const r = await putJson('/api/goal-heartbeat', { enabled: next });
        return { ok: !!r?.ok && !r?.error, message: next ? `goal heartbeat on · ${item?.label || 'goal'}` : 'goal heartbeat off' };
    }
    if (verb === 'INTERVAL') {
        const idx = GOAL_INTERVALS.indexOf(interval);
        const next = GOAL_INTERVALS[(idx < 0 ? 0 : idx + 1) % GOAL_INTERVALS.length];
        const r = await putJson('/api/goal-heartbeat', { intervalMinutes: next });
        return { ok: !!r?.ok && !r?.error, message: `goal interval → ${next}m` };
    }
    if (verb === 'CLEAR') {
        const r = await putJson('/api/goal-heartbeat', { goal: '' });
        return { ok: !!r?.ok && !r?.error, message: 'goal cleared' };
    }
    return { ok: false, message: 'unknown action' };
}

async function runAction(tab: string, state: TabState, item: Item, verb: string): Promise<ActionResult> {
    try {
        switch (tab) {
            case 'chat': return await actChat(state, item, verb);
            case 'system': return await actSystem(state, item, verb);
            case 'goal': return await actGoal(item, verb);
            case 'agents': {
                // ←→ already writes; OK confirms what is now set.
                if (!item) return { ok: false, message: 'no agent selected' };
                const fresh = await fetchJson('/api/agents').catch(() => null);
                const hit = (fresh?.agents ?? []).find((a: any) => String(a.id) === item.id);
                return { ok: true, message: `${item.label} runs ${hit?.model ?? item.sub}` };
            }
            case 'bots': return await actBots(state, item, verb);
            case 'memory': return await actMemory(state, item, verb);
            case 'voice': return await actVoice(item, verb);
            case 'automations': return await actAutomations(item, verb);
            case 'calendar': return await actCalendar(state, item, verb);
            case 'projects': return await actProjects(state, item, verb);
            case 'console': return await actConsole(state, item);
            default: return { ok: false, message: 'unknown page' };
        }
    } catch (err: any) {
        return { ok: false, message: String(err?.message ?? err).slice(0, 120) };
    }
}

/* ── HTTP ──────────────────────────────────────────────────────────────── */

export async function handleDesktopFocusRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/desktop/focus') && !pathname.startsWith('/api/desktop/active')) return false;

    // ── keyboard shortcuts: act on the dash you last touched ────────────────
    if (req.method === 'POST' && pathname === '/api/desktop/active') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const screen = String(body?.screen || '');
        if (!screen) return writeError(res, 'screen required'), true;
        writeActive(screen);
        writeJson(res, 200, { ok: true, screen, panel: panelForScreen(screen) });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/active/ask') {
        const at = Date.now();
        writeAsk(at);
        writeJson(res, 200, { ok: true, at });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/desktop/focus/ask') {
        writeJson(res, 200, { at: readAsk() });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/active/nav') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const url = new URL(req.url ?? '', 'http://localhost');
        const axis = (body?.axis || url.searchParams.get('axis')) === 'x' ? 'x' : 'y';
        const delta = Number(body?.delta ?? url.searchParams.get('delta') ?? 1) >= 0 ? 1 : -1;
        let screen = readActive();
        if (!screen) screen = Object.keys(JSON.parse(fs.existsSync(PANEL_FILE) ? fs.readFileSync(PANEL_FILE, 'utf-8') : '{}')?.panels || {})[0] || '';
        const tab = panelForScreen(screen);
        const r = await postJson('/api/desktop/focus/nav', { tab, axis, delta });
        writeJson(res, 200, { ok: true, screen, tab, axis, delta, view: r });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/active/ok') {
        let screen = readActive();
        if (!screen) screen = Object.keys(JSON.parse(fs.existsSync(PANEL_FILE) ? fs.readFileSync(PANEL_FILE, 'utf-8') : '{}')?.panels || {})[0] || '';
        const tab = panelForScreen(screen);
        const r = await postJson('/api/desktop/focus/ok', { tab });
        writeJson(res, 200, { ok: true, screen, tab, result: r });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/desktop/active') {
        const screen = readActive();
        writeJson(res, 200, { screen, panel: panelForScreen(screen) });
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/desktop/focus') {
        const url = new URL(req.url ?? '', 'http://localhost');
        const asked = url.searchParams.get('tab');
        if (asked && !FOCUS_TABS.includes(asked)) return writeError(res, 'unknown tab'), true;
        if (asked) {
            if (url.searchParams.get('light') === '1') {
                const v = lightView(asked);
                if (v) {
                    writeJson(res, 200, v);
                    return true;
                }
            }
            writeJson(res, 200, await buildView(asked));
            return true;
        }
        const all: Record<string, TabView> = {};
        for (const t of FOCUS_TABS) all[t] = await buildView(t);
        writeJson(res, 200, { tabs: all });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/focus/nav') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const tab = String(body?.tab || 'chat');
        if (!FOCUS_TABS.includes(tab)) return writeError(res, 'unknown tab'), true;
        const axis = body?.axis === 'x' ? 'x' : 'y';
        const delta = Number(body?.delta) >= 0 ? 1 : -1;
        const store = readStore();
        const state = store[tab] ?? blank();
        const page = await getPage(tab, state);
        // The agents ←/→ change is two-press confirmed, so navigation there
        // preserves the armed state instead of clearing it.
        const agentsModelNav = tab === 'agents' && axis === 'x';
        if (!agentsModelNav) {
            state.confirmAt = null;
            state.pendingModel = null;
            state.pendingAgent = null;
        }
        state.notice = null;

        if (tab === 'memory') {
            // ←→ picks which memory node; ↑↓ picks the action on that node.
            if (axis === 'x') {
                const current = page.index !== undefined ? page.index : state.index;
                state.index = clampIndex(page, current + delta);
            } else {
                const n = page.modes.length;
                state.mode = ((state.mode ?? 0) + delta + n) % n;
            }
        } else if (tab === 'agents' && axis === 'x') {
            // ←→ on AGENTS steps the model — but only after a second press:
            // first press previews the target, second press within the confirm
            // window applies it. Prevents a stray arrow key from changing the
            // seat model.
            const at = clampIndex(page, page.index !== undefined ? page.index : state.index);
            const item = page.items[at];
            if (item) {
                const roster = await fetchJson('/api/agents');
                const models: string[] = Array.isArray(roster?.models) ? roster.models : [];
                const fresh = (roster?.agents ?? []).find((a: any) => String(a.id) === item.id);
                const current = String(fresh?.model || item.sub || '').replace(/^cloud · /, '');
                if (!models.length) {
                    state.notice = 'no local models available';
                } else {
                    const atModel = models.indexOf(current);
                    const target = atModel < 0
                        ? models[0]
                        : models[(atModel + delta + models.length) % models.length];
                    const armed = state.confirmAt !== null
                        && Date.now() - state.confirmAt < CONFIRM_MS
                        && state.pendingAgent === item.id
                        && state.pendingModel === target;
                    if (!armed) {
                        state.confirmAt = Date.now();
                        state.pendingAgent = item.id;
                        state.pendingModel = target;
                        state.notice = `${item.label} → ${target} · press ←/→ again to confirm`;
                    } else {
                        state.confirmAt = null;
                        state.pendingAgent = null;
                        state.pendingModel = null;
                        const r = await postJson('/api/agents/model', { id: item.id, model: target });
                        state.notice = r && !r.error
                            ? `${item.label} → ${r.model || target}`
                            : `model change failed: ${r?.error ?? 'error'}`;
                        invalidate(tab);
                    }
                }
                state.noticeAt = Date.now();
            }
        } else if (axis === 'x') {
            const n = page.modes.length;
            state.mode = ((state.mode ?? 0) + delta + n) % n;
        } else if (tab === 'console') {
            // The OpenCode cursor lives in opencode-ui.json; step it there and
            // mirror the result so every viewer sees the same highlight.
            const r = await postJson('/api/opencode/models/step', { delta });
            state.index = typeof r?.index === 'number' ? r.index : state.index;
            invalidate(tab);
        } else {
            const current = page.index !== undefined ? page.index : state.index;
            state.index = clampIndex(page, current + delta);
        }

        store[tab] = state;
        writeStore(store);
        invalidate(tab);
        writeJson(res, 200, await buildView(tab));
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/focus/ok') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const tab = String(body?.tab || 'chat');
        if (!FOCUS_TABS.includes(tab)) return writeError(res, 'unknown tab'), true;
        const store = readStore();
        const state = store[tab] ?? blank();
        const page = await getPage(tab, state);
        const index = clampIndex(page, page.index !== undefined ? page.index : state.index);
        const mode = Math.min(Math.max(state.mode ?? 0, 0), page.modes.length - 1);
        const item = page.items[index] ?? ({ id: '', label: '', sub: '' } as Item);
        const result = await runAction(tab, state, item, page.modes[mode]);
        state.index = index;
        state.notice = result.message;
        state.noticeAt = Date.now();
        if (!result.ok) state.confirmAt = null;
        store[tab] = state;
        writeStore(store);
        invalidate(tab);
        writeJson(res, 200, {
            ...(await buildView(tab)),
            ok: result.ok,
            message: result.message,
        });
        return true;
    }

    // POST /api/desktop/focus/act {tab, verb} — click a verb button in the dock.
    // Runs that verb against the current selection, exactly like OK-on-mode.
    if (req.method === 'POST' && pathname === '/api/desktop/focus/act') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const tab = String(body?.tab || '');
        const verb = String(body?.verb || '').toUpperCase();
        if (!FOCUS_TABS.includes(tab)) return writeError(res, 'unknown tab'), true;
        const store = readStore();
        const state = store[tab] ?? blank();
        const page = await getPage(tab, state);
        if (!page.modes.map((m) => m.toUpperCase()).includes(verb)) {
            return writeError(res, `unknown verb "${verb}" for ${tab}`), true;
        }
        const index = clampIndex(page, page.index !== undefined ? page.index : state.index);
        const item = page.items[index] ?? ({ id: '', label: '', sub: '' } as Item);
        const result = await runAction(tab, state, item, verb);
        state.index = index;
        state.notice = result.message;
        state.noticeAt = Date.now();
        if (!result.ok) state.confirmAt = null;
        store[tab] = state;
        writeStore(store);
        invalidate(tab);
        writeJson(res, 200, { ...(await buildView(tab)), ok: result.ok, message: result.message });
        return true;
    }

    // Manual edit of the focused GOAL / PROMPT from the bottom text input bar.
    if (req.method === 'POST' && pathname === '/api/desktop/focus/edit') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const tab = String(body?.tab || 'projects');
        if (tab !== 'projects') return writeError(res, 'edit is only supported for projects'), true;
        const field = String(body?.field || '').toLowerCase();
        if (field !== 'goal' && field !== 'prompt') return writeError(res, 'field must be goal or prompt'), true;
        const text = typeof body?.text === 'string' ? body.text : null;
        if (text === null) return writeError(res, 'text is required'), true;
        const store = readStore();
        const state = store[tab] ?? blank();
        const pid = state.projectId || null;
        if (!pid) return writeError(res, 'no plan selected'), true;
        // Plan GOAL lives in description; PROMPT lives in loop_prompt.
        const patch = field === 'goal' ? { description: text } : { loop_prompt: text };
        const r = await putJson(`/api/projects/${encodeURIComponent(pid)}`, patch);
        if (!r || r.error) return writeError(res, r?.error || 'plan update failed'), true;
        state.notice = `${field} saved`;
        state.noticeAt = Date.now();
        store[tab] = state;
        writeStore(store);
        invalidate(tab);
        writeJson(res, 200, { ...(await buildView(tab)), ok: true, message: state.notice });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/desktop/focus/compose') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const tab = String(body?.tab || 'chat');
        if (!FOCUS_TABS.includes(tab)) return writeError(res, 'unknown tab'), true;
        const store = readStore();
        const state = store[tab] ?? blank();
        const text = state.composer;
        if (body?.take) {
            state.composer = null;
            store[tab] = state;
            writeStore(store);
        }
        writeJson(res, 200, { tab, composer: text });
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
