/**
 * BC-AI bridge — the OpenAI-compatible surface that is WARDEN, not the model.
 *
 * A caller (ct-agent, any OpenAI client) posts to /v1/chat/completions here;
 * the prompt is posted into Warden's chat as sender **BC-AI** on owner@local,
 * so it shows in the Warden dash, Warden answers as Warden, and that answer is
 * returned to the caller in OpenAI shape.
 *
 * Loopback only. No Strata, no model access — Warden chat only.
 */
import http from 'http';
import fs from 'fs';
import path from 'path';

const PORT = Number(process.env.BCAI_PORT || 3202);
const HOST_PORT = process.env.STATUS_PORT || '3200';
const WAIT_MS = Number(process.env.BCAI_WAIT_MS || 240000);
const JID = 'owner@local';
const SENDER = 'BC-AI';
// Advertised as the engine in the communitytokens box card.
const VERSION = (() => {
    try {
        return String(JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8')).version || '1');
    } catch {
        return '1';
    }
})();
const SERVER = `Warden/${VERSION}`;

// Warden is a single chat, so two in-flight completions would interleave and
// could cross-attach replies. Serialize turns: each request waits for the one
// before it to finish (including its answer) before it posts.
let turn: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = turn.then(fn, fn);
    turn = run.then(() => undefined, () => undefined);
    return run;
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Server': SERVER,
    });
    res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return {}; }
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

async function waitForReply(sinceIso: string): Promise<string | null> {
    const started = Date.now();
    while (Date.now() - started < WAIT_MS) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
            const u = `http://127.0.0.1:${HOST_PORT}/api/messages?jid=${encodeURIComponent(JID)}&since=${encodeURIComponent(sinceIso)}&limit=20`;
            const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
            const d: any = await r.json().catch(() => null);
            const list: any[] = Array.isArray(d?.messages) ? d.messages : [];
            for (let i = list.length - 1; i >= 0; i--) {
                const m = list[i];
                if (String(m?.sender || '').indexOf('assistant') === 0 && String(m?.content || '').trim()) return String(m.content);
            }
        } catch { /* keep waiting */ }
    }
    return null;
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

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url || '').split('?')[0];

    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/api/tags')) {
        return json(res, 200, {
            object: 'list',
            data: [{ id: 'bc-ai', object: 'model', created: 0, owned_by: 'warden' }],
            models: [{ name: 'bc-ai', model: 'bc-ai', modified_at: new Date().toISOString(), size: 0 }],
        });
    }

    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/api/chat')) {
        return enqueue(async () => {
            const body = await readBody(req);
            const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
            const prompt = messages.length ? promptFrom(messages) : String(body?.prompt || '');
            if (!prompt.trim()) return json(res, 400, { error: { message: 'messages required' } });

            const sinceIso = new Date().toISOString();
            try {
                await fetch(`http://127.0.0.1:${HOST_PORT}/api/messages`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: prompt, jid: JID, sender_name: SENDER }),
                    signal: AbortSignal.timeout(15000),
                });
            } catch (err: any) {
                return json(res, 502, { error: { message: `warden did not accept the request: ${err?.message ?? err}` } });
            }

            const reply = await waitForReply(sinceIso);
            if (!reply) return json(res, 504, { error: { message: 'warden did not answer in time' } });

            const u = await usage();
            const created = Math.floor(Date.now() / 1000);
            const id = `chatcmpl-${Date.now()}`;

            if (pathname === '/api/chat') {
                return json(res, 200, {
                    model: 'bc-ai', created_at: new Date().toISOString(),
                    message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop',
                });
            }

            if (body?.stream === true) {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Server': SERVER,
                });
                res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'bc-ai', choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }] })}\n\n`);
                // OpenAI streaming reports usage on a final choices:[] chunk when
                // the caller asks for it — the ledger counts Warden's tokens here.
                if (body?.stream_options && body.stream_options.include_usage === true) {
                    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'bc-ai', choices: [], usage: u })}\n\n`);
                }
                res.write('data: [DONE]\n\n');
                return void res.end();
            }

            return json(res, 200, {
                id, object: 'chat.completion', created, model: 'bc-ai',
                choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
                usage: u,
            });
        });
    }

    return json(res, 404, { error: { message: 'not found' } });
}

export function startBcaiBridge(): void {
    const server = http.createServer((req, res) => {
        handle(req, res).catch((err) => {
            try { json(res, 500, { error: { message: String(err?.message ?? err) } }); } catch { /* gone */ }
        });
    });
    server.on('error', () => { /* port busy */ });
    server.listen(PORT, '127.0.0.1');
    console.log(`bc-ai bridge listening on 127.0.0.1:${PORT}`);
}
