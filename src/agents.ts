/**
 * /api/agents — Warden's roster, one row per specialist.
 *
 * The desktop AGENTS page shows a small card for every agent: what it does and
 * the model it currently runs. ←/→ on that page writes the new model back
 * through the same router_state keys the dashboard settings use, so the two
 * views can never disagree.
 *
 * GET  /api/agents            → { agents: [...], models: [...] }
 * POST /api/agents/model      → { id, delta } or { id, model }
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { getRouterState, setRouterState } from './db.js';
import { propagateOpsModel } from './ops-model.js';

interface AgentDef {
    id: string;
    label: string;
    role: string;
    /** What this agent actually does, in one line. */
    description: string;
    /** router_state keys read to find the current model (first non-empty wins). */
    read: string[];
    /** router_state keys written when the model changes. */
    write: string[];
}

/**
 * The roster documented in public/help/agents.html: Atlas the seat plus the
 * specialists it delegates to. Council seats share Artemis.
 */
const AGENTS: AgentDef[] = [
    {
        id: 'atlas',
        label: 'ATLAS',
        role: 'seat',
        description: 'The chat seat. Answers you and does the work itself: browser, desktop, files, shell, web, and long background jobs.',
        read: ['atlas:model'],
        write: ['atlas:model'],
    },
    {
        id: 'taskmaster',
        label: 'TASKMASTER',
        role: 'planner',
        description: 'Task-mode planner. Authors and revises the goal + task list while task mode is on.',
        read: ['taskmaster:model'],
        write: ['taskmaster:model'],
    },
    {
        id: 'vulkan',
        label: 'VULKAN',
        role: 'builder',
        description: 'Coding and builds. Writes code, edits files, runs builds and tests, and carries heavy shell pipelines in the background.',
        read: ['vulkan:model'],
        write: ['vulkan:model'],
    },
    {
        id: 'iris',
        label: 'IRIS',
        role: 'toolcall',
        description: 'Email, scheduling and work tasks: inbox, reminders, calendar events, to-dos, blockers and digests.',
        read: ['iris:model', 'local:subagent_model'],
        write: ['iris:model', 'local:subagent_model'],
    },
    {
        id: 'artemis',
        label: 'ARTEMIS',
        role: 'auditor',
        description: 'Read-only auditor. Reads files, greps, reviews code or conversation, and seats all three Council positions.',
        read: ['artemis:model'],
        write: ['artemis:model'],
    },
    {
        id: 'mercury',
        label: 'MERCURY',
        role: 'memory',
        description: 'Distils conversation and memory into the compact summary that is fed back into the seat each turn. Lands in MARM.',
        read: ['mercury:model'],
        write: ['mercury:model'],
    },
    {
        id: 'sentry',
        label: 'SENTRY',
        role: 'security',
        description: 'Host security scans. Collects the inventory, judges what looks abnormal, and reports only what it flags.',
        read: ['sentry:model', 'atlas:model'],
        write: ['sentry:model'],
    },
    {
        id: 'supervisor',
        label: 'SUPERVISOR',
        role: 'verdict',
        description: 'Completion verdict on finished jobs: decides whether the work actually landed before the seat reports it.',
        read: ['supervisor:model'],
        write: ['supervisor:model'],
    },
    {
        id: 'ops',
        label: 'OPS',
        role: 'utility',
        description: 'Heavy utility tools and external integrations: Alpha Stack analysis and the MARM topic model.',
        read: ['ops:model', 'atlas:model'],
        write: ['ops:model'],
    },
];

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

function writeError(res: http.ServerResponse, message: string, status = 400): void {
    writeJson(res, status, { error: message });
}

async function readBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const raw = await readBodyFn(req).catch(() => Buffer.from('{}'));
        try {
            return JSON.parse(raw.toString() || '{}');
        } catch {
            return {};
        }
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    try {
        return JSON.parse(Buffer.concat(chunks).toString() || '{}');
    } catch {
        return {};
    }
}

function isLocal(req: http.IncomingMessage): boolean {
    const a = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}

/** The models the host can actually load right now (shim + strata), deduped. */
async function modelIds(): Promise<string[]> {
    const [tags, strata] = (await Promise.all([
        fetch('http://127.0.0.1:11435/api/tags', { signal: AbortSignal.timeout(3000) })
            .then((r) => r.json())
            .catch(() => null),
        fetch('http://127.0.0.1:8080/v1/models', { signal: AbortSignal.timeout(3000) })
            .then((r) => r.json())
            .catch(() => null),
    ])) as any[];

    const ids: string[] = [];
    const add = (id: unknown) => {
        const s = String(id ?? '').trim();
        // Cloud models (kimi-k2.5:cloud, glm-5.2:cloud, …) are listed by
        // Ollama's tag endpoint but the local shim cannot serve them (410
        // Gone). Never offer them in the AGENTS ←/→ cycle so a stray arrow
        // key can't brick the seat.
        if (!s || /cloud/i.test(s)) return;
        if (!ids.includes(s)) ids.push(s);
    };
    for (const m of (tags && Array.isArray(tags.models) ? tags.models : [])) add(m?.name);
    for (const m of (strata && Array.isArray(strata.data) ? strata.data : [])) add(m?.id);
    return ids;
}

/** If a cloud bot is bound as Vulkan, return its display name. */
function cloudVulkanName(): string | null {
    const botId = getRouterState('cloudbot:vulkan') || '';
    if (!botId) return null;
    try {
        const dir = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
        const raw = JSON.parse(fs.readFileSync(path.join(dir, 'cloudbots.json'), 'utf-8'));
        const bot = (Array.isArray(raw?.bots) ? raw.bots : []).find((b: any) => String(b?.id) === botId);
        if (!bot || bot.revoked) return null;
        return String(bot.profile?.name || bot.label || botId);
    } catch {
        return null;
    }
}

function currentModel(def: AgentDef): string {
    for (const key of def.read) {
        const v = (getRouterState(key) || '').trim().replace(/^local:/, '');
        if (v) return v;
    }
    return '';
}

function applyModel(def: AgentDef, model: string): void {
    for (const key of def.write) setRouterState(key, model);
    if (def.id === 'ops') propagateOpsModel(model);
}

export async function handleAgentsRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/agents')) return false;
    if (!isLocal(req)) {
        writeError(res, 'forbidden', 403);
        return true;
    }

    if (req.method === 'GET' && pathname === '/api/agents') {
        const models = await modelIds().catch(() => [] as string[]);
        writeJson(res, 200, {
            agents: AGENTS.map((a) => {
                const cloud = a.id === 'vulkan' ? cloudVulkanName() : null;
                return {
                    id: a.id,
                    label: a.label,
                    role: a.role,
                    description: a.description,
                    model: cloud ? `cloud · ${cloud}` : (currentModel(a) || '—'),
                    cloud: !!cloud,
                };
            }),
            models,
        });
        return true;
    }

    if (req.method === 'POST' && pathname === '/api/agents/model') {
        const body = await readBody(req, readBodyFn);
        const def = AGENTS.find((a) => a.id === String(body?.id || ''));
        if (!def) return writeError(res, 'unknown agent', 404), true;

        const models = await modelIds().catch(() => [] as string[]);
        const current = currentModel(def);
        let next = String(body?.model || '').trim();

        if (!next) {
            const delta = Number(body?.delta ?? 1) >= 0 ? 1 : -1;
            if (!models.length) return writeError(res, 'no models available', 503), true;
            const at = models.indexOf(current);
            next = at < 0 ? models[0] : models[(at + delta + models.length) % models.length];
        }
        if (!next) return writeError(res, 'no model given', 400), true;
        if (/cloud/i.test(next)) {
            return writeError(res, 'cloud models are not served by the local runner; pick a local model'), true;
        }

        applyModel(def, next);
        // Mirror the toolcall wire into the live env, exactly like the settings
        // save does, so sub-agents spawned after this look at the new value.
        if (def.id === 'iris') process.env.SUBAGENT_MODEL = next;

        writeJson(res, 200, {
            ok: true,
            id: def.id,
            model: next,
            agents: AGENTS.map((a) => ({
                id: a.id,
                label: a.label,
                role: a.role,
                description: a.description,
                model: currentModel(a) || '—',
            })),
        });
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
