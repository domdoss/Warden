/**
 * BC-AI bridge / CommunityTokens cloud-bot wrapper on 127.0.0.1:3202.
 *
 * OpenAI-compatible engine for CommunityTokens. Text chat (/v1/chat/completions)
 * goes through WARDEN: the prompt is posted into Warden's chat as sender
 * BC-AI on owner@local, Warden answers in the dash, and that answer is
 * returned to the caller in OpenAI shape. Image/video (/v1/images/generations,
 * /v1/videos) are the one path that runs outside Warden chat: they route to
 * Warden's local visual pipelines (Qwen-Image imagegen / ComfyUI Wan video),
 * auto-approving the strata unload (text model and visuals are either/or)
 * unless the user has blocked BC-AI visuals (chat command or POST /api/ct/block).
 *
 * The BC-AI cloud-bot record is touched on every routed call (online status,
 * preset "ct", audit log) so WardenOS shows the wrapper as a cloud bot.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { armBcaiPlanGate, cancelBcaiPlanGate, getBcaiPlanGate } from './bcai-plan-gate.js';
import {
    CT_BLOCKED_ERROR,
    isVisualPipelineBusy,
    isVisualsBlocked,
    setVisualsBlocked,
    strataResident,
} from './visual-pipeline.js';

const PORT = Number(process.env.BCAI_PORT || 3202);
const HOST_PORT = Number(process.env.STATUS_PORT || 3200);
const WAIT_MS = Number(process.env.BCAI_WAIT_MS || 240000);
const MODEL_ID = process.env.BCAI_MODEL_ID || 'Warden';
const JID = 'owner@local';
const SENDER = 'BC-AI';
const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const CLOUDBOTS_FILE = path.join(DATA_DIR, 'cloudbots.json');
const CLOUDBOT_AUDIT = path.join(DATA_DIR, 'cloudbot-audit.jsonl');
const VERSION = (() => {
    try {
        return String(JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8')).version || '1');
    } catch { return '1'; }
})();
const SERVER = `Warden/${VERSION}`;

// ─── WardenOS / cloud-bot presence ──────────────────────────────────────────
function touchBot(mode: string, ok = true): void {
    try {
        if (fs.existsSync(CLOUDBOTS_FILE)) {
            const store = JSON.parse(fs.readFileSync(CLOUDBOTS_FILE, 'utf-8'));
            const bots: any[] = Array.isArray(store?.bots) ? store.bots : [];
            const b = bots.find((x) => x.label === 'BC-AI' || x.preset === 'ct');
            if (b) {
                b.lastSeen = new Date().toISOString();
                b.preset = 'ct';
                if (b.profile) {
                    b.profile.capabilities = ['chat', 'read', 'image', 'video', 'transcription'];
                }
                fs.writeFileSync(CLOUDBOTS_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
            }
        }
        fs.appendFileSync(CLOUDBOT_AUDIT, JSON.stringify({ ts: new Date().toISOString(), event: 'ct.request', mode, ok }) + '\n');
    } catch { /* best-effort */ }
}

// The block switch and strata lifecycle live in Warden's visual-pipeline module;
// this wrapper is a thin relay over Warden's image/video generation endpoints.
let visualJob: { active: boolean; kind?: 'image' | 'video'; phase?: string; startedAt?: number } = { active: false };
let lastJob: any = null;

function json(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Server': SERVER });
    res.end(body);
}
async function readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Chat path: text goes through Warden chat as BC-AI ─────────────────────
// Warden is a single chat, so two in-flight completions would interleave and
// could cross-attach replies. Serialize turns: each request waits for the one
// before it to finish (including its answer) before it posts.
let turn: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = turn.then(fn, fn);
    turn = run.then(() => undefined, () => undefined);
    return run;
}

function promptFrom(messages: any[]): string {
    const parts: string[] = [];
    for (const m of messages.slice(-10)) {
        const role = String(m?.role || 'user');
        const content = typeof m?.content === 'string'
            ? m.content
            : Array.isArray(m?.content) ? m.content.map((c: any) => String(c?.text || '')).join(' ') : '';
        if (!content) continue;
        if (role === 'system') parts.push(`[system] ${content}`);
        else if (role === 'assistant') parts.push(`Warden: ${content}`);
        else parts.push(`BC-AI: ${content}`);
    }
    return parts.join('\n');
}

async function waitForReply(sinceIso: string, wantPlan = false): Promise<{ reply: string | null; planReady: any | null }> {
    const started = Date.now();
    const u = `http://127.0.0.1:${HOST_PORT}/api/messages?jid=${encodeURIComponent(JID)}&since=${encodeURIComponent(sinceIso)}&limit=20`;
    const fetchState = async (): Promise<any> => {
        try {
            const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
            return await r.json().catch(() => null);
        } catch { return null; }
    };
    while (Date.now() - started < WAIT_MS) {
        await new Promise((r) => setTimeout(r, 1500));
        const d = await fetchState();
        const list: any[] = Array.isArray(d?.messages) ? d.messages : [];
        for (let i = list.length - 1; i >= 0; i--) {
            const m = list[i];
            if (String(m?.sender || '').indexOf('assistant') === 0 && String(m?.content || '').trim()) {
                let planReady = wantPlan ? (d?.planReady || null) : null;
                if (wantPlan && !planReady) {
                    await sleep(700);
                    const d2 = await fetchState();
                    planReady = d2?.planReady || null;
                }
                return { reply: String(m.content), planReady };
            }
        }
    }
    const dLast = wantPlan ? await fetchState() : null;
    return { reply: null, planReady: wantPlan ? (dLast?.planReady || null) : null };
}

async function usage(): Promise<any> {
    try {
        const r = await fetch(`http://127.0.0.1:${HOST_PORT}/api/generation`, { signal: AbortSignal.timeout(4000) });
        const d: any = await r.json().catch(() => null);
        const last = d?.last;
        if (last) {
            const p = Number(last.prompt_tokens) || 0;
            const o = Number(last.output_tokens) || 0;
            return { prompt_tokens: p, completion_tokens: o, total_tokens: p + o };
        }
    } catch { /* none */ }
    return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

async function handleChat(raw: Buffer, res: http.ServerResponse, pathname: string): Promise<void> {
    let body: any;
    try {
        body = JSON.parse(raw.toString() || '{}');
    } catch {
        return json(res, 400, { error: { message: 'request body must be a JSON object' } });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: { message: 'request body must be a JSON object' } });
    }
    if (visualJob.active || isVisualPipelineBusy()) {
        return json(res, 409, { error: { message: 'visual job running — text model is unloaded; try again shortly' } });
    }
    const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
    let planRequested = false;
    let planGoal = '';
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m || String(m.role || '') !== 'user') continue;
        const rawText = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content) ? m.content.map((c: any) => String(c?.text || '')).join(' ') : '';
        const pm = rawText.match(/^\s*PLAN\s*:\s*([\s\S]*)$/i);
        if (pm) {
            planRequested = true;
            planGoal = pm[1].trim();
            m.content = planGoal;
        }
        break;
    }
    if (planRequested && !planGoal) return json(res, 400, { error: { message: 'PLAN: goal required' } });
    const prompt = messages.length ? promptFrom(messages) : String(body?.prompt || '');
    if (!prompt.trim()) return json(res, 400, { error: { message: 'messages required' } });

    const model = String(body?.model || MODEL_ID);
    touchBot('chat', true);
    return enqueue(async () => {
        let postPrompt = prompt;
        if (planRequested) {
            // New PLAN request supersedes any pending BC-AI plan gate.
            cancelBcaiPlanGate();
            try {
                const pr = await fetch(`http://127.0.0.1:${HOST_PORT}/api/plan-mode`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: true }),
                    signal: AbortSignal.timeout(8000),
                });
                if (!pr.ok) return json(res, 502, { error: { message: `could not enable plan mode: HTTP ${pr.status}` } });
            } catch (err: any) {
                return json(res, 502, { error: { message: `could not enable plan mode: ${err?.message ?? err}` } });
            }
            // Scope the plan to its own project and make it the active plan so
            // the plan author writes into it and approval fires the task loop on
            // it — never on whatever project happened to be active before.
            let planProjectId = '';
            try {
                const name = planGoal.replace(/\s+/g, ' ').slice(0, 70) || 'BC-AI plan';
                const cr = await fetch(`http://127.0.0.1:${HOST_PORT}/api/projects`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, description: planGoal }),
                    signal: AbortSignal.timeout(10000),
                });
                const cd: any = await cr.json().catch(() => null);
                planProjectId = String(cd?.project?.id || '');
                if (!cr.ok || !planProjectId) {
                    return json(res, 502, { error: { message: `could not create plan project: ${cd?.error || ('HTTP ' + cr.status)}` } });
                }
                const lr = await fetch(`http://127.0.0.1:${HOST_PORT}/api/chamber/load`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ projectId: planProjectId }),
                    signal: AbortSignal.timeout(10000),
                });
                if (!lr.ok) {
                    const ld: any = await lr.json().catch(() => null);
                    return json(res, 502, { error: { message: `could not load plan project: ${ld?.error || ('HTTP ' + lr.status)}` } });
                }
            } catch (err: any) {
                return json(res, 502, { error: { message: `could not prepare plan project: ${err?.message ?? err}` } });
            }
            postPrompt = prompt + `\n\n[Plan project: use project_id=${planProjectId} for all project/task updates in this plan; do not create another project or modify any other project.]`;
        }
        const sinceIso = new Date().toISOString();
        try {
            const r = await fetch(`http://127.0.0.1:${HOST_PORT}/api/messages`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: postPrompt, jid: JID, sender_name: SENDER }),
                signal: AbortSignal.timeout(15000),
            });
            if (!r.ok) {
                return json(res, 502, { error: { message: `warden did not accept the request: HTTP ${r.status}` } });
            }
        } catch (err: any) {
            return json(res, 502, { error: { message: `warden did not accept the request: ${err?.message ?? err}` } });
        }

        const { reply, planReady } = await waitForReply(sinceIso, planRequested);
        if (planRequested && planReady) {
            const gateMs = Math.max(1000, Number(process.env.BCAI_PLAN_GATE_MS || 300_000));
            armBcaiPlanGate(planReady, () => {
                fetch(`http://127.0.0.1:${HOST_PORT}/api/chat/plan/approve`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                    signal: AbortSignal.timeout(15000),
                }).then((rr) => {
                    if (!rr.ok) console.error(`[bc-ai] plan gate auto-approve failed: HTTP ${rr.status}`);
                    else console.log('[bc-ai] plan gate auto-approved after window');
                }).catch((err: any) => console.error('[bc-ai] plan gate auto-approve failed:', err?.message ?? err));
            }, gateMs);
            const mins = Math.round(gateMs / 60000 * 10) / 10;
            void postChatNotice(`BC-AI plan ready — "${String(planReady.title || 'Plan')}". It will run in ${mins} min unless you reply no.`, 'plan approval');
        }
        if (!reply) return json(res, 504, { error: { message: 'warden did not answer in time' } });
        const u = await usage();
        const created = Math.floor(Date.now() / 1000);
        const id = `chatcmpl-${Date.now()}`;

        if (pathname === '/api/chat') {
            return json(res, 200, {
                model,
                created_at: new Date().toISOString(),
                message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop',
            });
        }

        if (body?.stream === true) {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Server': SERVER,
            });
            res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }] })}\n\n`);
            // OpenAI streaming reports usage on a final choices:[] chunk when
            // the caller asks for it — the ledger counts Warden's tokens here.
            if (body?.stream_options && body.stream_options.include_usage === true) {
                res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: u })}\n\n`);
            }
            res.write('data: [DONE]\n\n');
            return void res.end();
        }

        return json(res, 200, {
            id, object: 'chat.completion', created, model,
            choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
            usage: u,
        });
    });
}

// ─── Visual path: thin relay over Warden's image/video generation pipeline ─
async function postChatNotice(text: string, label = 'visual request'): Promise<void> {
    try {
        await fetch(`http://127.0.0.1:${HOST_PORT}/api/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, jid: JID, sender_name: SENDER, is_bot_message: true }),
            signal: AbortSignal.timeout(8000),
        });
    } catch { /* chat may be down */ }
    try {
        spawnSync('notify-send', ['--app-name=Warden', `BC-AI · ${label}`, text], { timeout: 3000, stdio: 'ignore' });
    } catch { /* no desktop notifier */ }
}

async function handleImage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: any;
    try { body = JSON.parse((await readBody(req)).toString() || '{}'); } catch {
        return json(res, 400, { error: { message: 'request body must be a JSON object' } });
    }
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return json(res, 400, { error: { message: 'prompt required' } });
    if (visualJob.active) return json(res, 409, { error: { message: 'a visual job is already running' } });
    if (isVisualsBlocked()) return json(res, 409, { error: { message: CT_BLOCKED_ERROR } });
    touchBot('image', true);
    visualJob = { active: true, kind: 'image', phase: 'requesting', startedAt: Date.now() };
    try {
        const requestedN = Number(body.n);
        const n = Number.isInteger(requestedN) && requestedN >= 1 && requestedN <= 4 ? requestedN : 1;
        const size = String(body.size || '1024x1024').toLowerCase().split('x').map((x) => parseInt(x, 10));
        const width = Number.isFinite(size[0]) ? size[0] : 1024;
        const height = Number.isFinite(size[1]) ? size[1] : 1024;
        let start: any;
        let started = false;
        for (let attempt = 0; attempt < 10; attempt++) {
            const r = await fetch(`http://127.0.0.1:${HOST_PORT}/api/imagegen`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt, width, height, negative: body.negative || '', seed: body.seed, n }),
                signal: AbortSignal.timeout(15000),
            });
            start = await r.json().catch(() => ({}));
            if (r.ok && start?.ok) { started = true; break; }
            if (String(start?.error || '').includes('already generating') || String(start?.error || '').toLowerCase().includes('busy')) {
                await sleep(2000);
                continue;
            }
            return json(res, r.status === 409 ? 409 : 502, { error: { message: `image pipeline unavailable: ${start?.error || r.status}` } });
        }
        if (!started) return json(res, 502, { error: { message: 'image pipeline did not start' } });
        void postChatNotice(`BC-AI: running local image: "${prompt.slice(0, 120)}"`);
        const deadline = Date.now() + 15 * 60_000;
        let names: string[] = [];
        let jobErr = '';
        while (Date.now() < deadline) {
            await sleep(1500);
            const st: any = await fetch(`http://127.0.0.1:${HOST_PORT}/api/imagegen/status`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({}));
            if (st?.error) { jobErr = String(st.error); break; }
            if (!st?.running && ((Array.isArray(st?.names) && st.names.length) || st?.name)) {
                names = Array.isArray(st.names) && st.names.length ? st.names.map(String) : [String(st.name)];
                break;
            }
        }
        if (!names.length) {
            return json(res, jobErr ? 502 : 504, { error: { message: jobErr ? `image generation failed: ${jobErr}` : 'image generation timed out' } });
        }
        const data: Array<{ b64_json: string }> = [];
        for (const nm of names) {
            const imgRes = await fetch(`http://127.0.0.1:${HOST_PORT}/api/imagegen/file/${encodeURIComponent(nm)}`, { signal: AbortSignal.timeout(30000) });
            if (!imgRes.ok) throw new Error(`image file fetch failed: HTTP ${imgRes.status}`);
            const buf = Buffer.from(await imgRes.arrayBuffer());
            data.push({ b64_json: buf.toString('base64') });
        }
        const lastName = names[names.length - 1];
        lastJob = { kind: 'image', prompt, name: lastName, count: data.length, ok: true, finishedAt: new Date().toISOString() };
        void postChatNotice(`BC-AI: local image ready — ${lastName}${data.length > 1 ? ` (+${data.length - 1} more)` : ''}`);
        return json(res, 200, { created: Math.floor(Date.now() / 1000), data });
    } catch (err: any) {
        lastJob = { kind: 'image', prompt, ok: false, error: String(err?.message ?? err), finishedAt: new Date().toISOString() };
        void postChatNotice(`BC-AI: local image failed — ${String(err?.message ?? err).slice(0, 200)}`);
        return json(res, 502, { error: { message: String(err?.message ?? err) } });
    } finally {
        visualJob = { active: false };
    }
}

async function handleVideo(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: any;
    try { body = JSON.parse((await readBody(req)).toString() || '{}'); } catch {
        return json(res, 400, { error: { message: 'request body must be a JSON object' } });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json(res, 400, { error: { message: 'request body must be a JSON object' } });
    }
    if (visualJob.active) return json(res, 409, { error: { message: 'a visual job is already running' } });
    if (isVisualsBlocked()) return json(res, 409, { error: { message: CT_BLOCKED_ERROR } });
    const prompt = String(body.prompt || '').trim();
    const hasImage = !!(body.image || body.image_url || body.image_base64 || body.input_reference);
    if (!prompt && !hasImage) return json(res, 400, { error: { message: 'prompt required' } });
    touchBot('video', true);
    visualJob = { active: true, kind: 'video', phase: 'requesting', startedAt: Date.now() };
    try {
        let start: any;
        let started = false;
        for (let attempt = 0; attempt < 10; attempt++) {
            const r = await fetch(`http://127.0.0.1:${HOST_PORT}/api/videogen`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30000),
            });
            start = await r.json().catch(() => ({}));
            if (r.ok && start?.ok) { started = true; break; }
            if (String(start?.error || '').toLowerCase().includes('busy')) { await sleep(2000); continue; }
            return json(res, r.status === 409 ? 409 : 502, { error: { message: `video pipeline unavailable: ${start?.error || r.status}` } });
        }
        if (!started) return json(res, 502, { error: { message: 'video pipeline did not start' } });
        const mode = hasImage ? 'I2V' : 'T2V';
        void postChatNotice(`BC-AI: running Wan 2.2 ${mode} video: "${(prompt || '(image)').slice(0, 100)}"`);
        const deadline = Date.now() + 46 * 60_000;
        let name = '';
        let jobErr = '';
        while (Date.now() < deadline) {
            await sleep(2000);
            const st: any = await fetch(`http://127.0.0.1:${HOST_PORT}/api/videogen/status`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({}));
            if (st?.error) { jobErr = String(st.error); break; }
            if (!st?.running && st?.name) { name = String(st.name); break; }
        }
        if (!name) {
            return json(res, jobErr ? 502 : 504, { error: { message: jobErr ? `video generation failed: ${jobErr}` : 'video generation timed out' } });
        }
        const vres = await fetch(`http://127.0.0.1:${HOST_PORT}/api/videogen/file/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(60000) });
        if (!vres.ok) throw new Error(`video file fetch failed: HTTP ${vres.status}`);
        const buf = Buffer.from(await vres.arrayBuffer());
        const mime = vres.headers.get('content-type') || 'video/webm';
        lastJob = { kind: 'video', mode: hasImage ? 'image-to-video' : 'text-to-video', prompt, file: name, ok: true, finishedAt: new Date().toISOString() };
        void postChatNotice(`BC-AI: local ${mode} video ready — ${name}`);
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Server': SERVER });
        res.end(buf);
        return;
    } catch (err: any) {
        lastJob = { kind: 'video', prompt, ok: false, error: String(err?.message ?? err), finishedAt: new Date().toISOString() };
        void postChatNotice(`BC-AI: local video failed — ${String(err?.message ?? err).slice(0, 200)}`);
        return json(res, 502, { error: { message: String(err?.message ?? err) } });
    } finally {
        visualJob = { active: false };
    }
}

// ─── Audio transcription (local Whisper) ────────────────────────────────────
async function handleTranscription(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.toLowerCase().startsWith('multipart/form-data')) {
        return json(res, 400, { error: { message: 'multipart/form-data required' } });
    }
    const raw = await readBody(req);
    if (!raw.length) return json(res, 400, { error: { message: 'empty body' } });
    const base = (process.env.WHISPER_URL || 'http://127.0.0.1:8771').replace(/\/+$/, '');
    try {
        const up = await fetch(`${base}/v1/audio/transcriptions`, {
            method: 'POST',
            headers: { 'Content-Type': ct },
            body: raw as any,
            signal: AbortSignal.timeout(180000),
        });
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, {
            'Content-Type': up.headers.get('content-type') || 'application/json',
            'Content-Length': buf.length,
            'Server': SERVER,
        });
        res.end(buf);
        touchBot('transcription', up.ok);
    } catch (err: any) {
        return json(res, 502, { error: { message: `whisper unavailable: ${String(err?.message ?? err)}` } });
    }
}

// ─── Routing ────────────────────────────────────────────────────────────────
async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url || '').split('?')[0];

    if (req.method === 'GET' && pathname === '/v1/models') {
        return json(res, 200, {
            object: 'list',
            data: [{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'warden', context_length: 262144, max_context_length: 262144 }],
            models: [{ name: MODEL_ID, model: MODEL_ID, modified_at: new Date().toISOString(), size: 0 }],
        });
    }
    if (req.method === 'GET' && pathname === '/openapi.json') {
        return json(res, 200, {
            openapi: '3.1.0',
            info: { title: 'Warden BC-AI engine (CommunityTokens)', version: VERSION },
            paths: {
                '/v1/models': {},
                '/v1/chat/completions': {},
                '/v1/images/generations': {},
                '/v1/videos': {},
                '/v1/audio/transcriptions': {},
            },
        });
    }
    if (req.method === 'GET' && pathname === '/api/ct/status') {
        return json(res, 200, {
            ok: true,
            model: MODEL_ID,
            bot: { label: 'BC-AI', preset: 'ct' },
            strataResident: strataResident(),
            visualsBlocked: isVisualsBlocked(),
            visualJob,
            lastJob,
        });
    }
    if (req.method === 'POST' && pathname === '/api/ct/block') {
        const body = JSON.parse((await readBody(req)).toString() || '{}');
        if (typeof body.blocked !== 'boolean') return json(res, 400, { error: { message: 'blocked (boolean) required' } });
        setVisualsBlocked(body.blocked);
        return json(res, 200, { ok: true, visualsBlocked: isVisualsBlocked() });
    }
    if (req.method === 'POST' && pathname === '/v1/images/generations') {
        return await handleImage(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/videos') {
        return await handleVideo(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/audio/transcriptions') {
        return await handleTranscription(req, res);
    }
    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/api/chat')) {
        return await handleChat(await readBody(req), res, pathname);
    }
    if (req.method === 'GET' && pathname === '/api/tags') {
        return json(res, 200, { models: [{ name: MODEL_ID, model: MODEL_ID, modified_at: new Date().toISOString(), size: 0 }] });
    }
    return json(res, 404, { error: { message: 'not found' } });
}

/**
 * Owner veto (or manual keep/keep-button): cancel the armed BC-AI plan gate,
 * clear plan mode + plan_ready, and drop a notice into chat. Returns true only
 * if a gate was actually active.
 */
export async function vetoBcaiPlanGate(): Promise<boolean> {
    const g = getBcaiPlanGate();
    if (!g) return false;
    cancelBcaiPlanGate();
    try {
        await fetch(`http://127.0.0.1:${HOST_PORT}/api/chat/plan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ planMode: false }),
            signal: AbortSignal.timeout(8000),
        });
    } catch { /* best effort */ }
    await postChatNotice(`BC-AI plan cancelled — "${g.title}" will not run.`, 'plan approval');
    console.log(`[bc-ai] plan gate cancelled: ${g.title}`);
    return true;
}

export { armBcaiPlanGate, cancelBcaiPlanGate, getBcaiPlanGate, isBcaiPlanGateActive, isBcaiPlanGateVeto } from './bcai-plan-gate.js';

export function startBcaiBridge(): void {
    const server = http.createServer((req, res) => {
        handle(req, res).catch((err) => {
            try { json(res, 500, { error: { message: String(err?.message ?? err) } }); } catch { /* gone */ }
        });
    });
    server.on('error', () => { /* port busy */ });
    server.listen(PORT, '127.0.0.1');
    console.log(`bc-ai bridge listening on 127.0.0.1:${PORT} (CT cloud-bot wrapper -> Warden chat / visual pipelines)`);
}
