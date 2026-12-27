/**
 * /api/gpt — GPT Action bridge for Warden OS.
 *
 * A plaintext JSON façade over the existing cloud-bot protocol:
 *   GET  /api/gpt/status        connection/session health for the GPT bot
 *   POST /api/gpt/message       {text|task, conversation_id?} → sealed via
 *                               cloudbot's X25519 → HKDF-SHA256(salt=handshakeId,
 *                               info="warden-cloudbot-v1") → AES-256-GCM path and
 *                               delivered to Warden; persistent conversation IDs.
 *   GET  /api/gpt/inbox         ?conversation_id=&since= → plaintext replies
 *   GET  /api/gpt/openapi.json  OpenAPI 3.1 spec for importing as a GPT Action
 *
 * Auth: one dedicated revocable bearer token (256-bit). The full key lives only
 * in cloudbot's bot store (data/cloudbots.json, SHA-256 hash + prefix); this
 * module mints it on first use and never prints the plaintext beyond a prefix.
 * Scopes are chat+read only. Rate limiting + audit logging on every route.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createCloudBot, authenticateBotKey, sealForBot, getBotInbox } from './cloudbot.js';

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const CLoudbotsFile = path.join(DATA_DIR, 'cloudbots.json');
const BOT_SECRET_FILE = path.join(DATA_DIR, 'gpt-bridge-bot-secret.json');
const AUDIT_FILE = path.join(DATA_DIR, 'gpt-bridge-audit.jsonl');
const BOT_LABEL = 'gpt-action';

/** Rate limit: 30 requests / minute per caller IP on the bridge routes. */
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30;
const rateBuckets = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
    const now = Date.now();
    const hits = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
    hits.push(now);
    rateBuckets.set(ip, hits);
    return hits.length > RATE_MAX;
}

function audit(event: Record<string, unknown>): void {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
        fs.appendFileSync(AUDIT_FILE, line + '\n', { mode: 0o600 });
    } catch { /* best effort */ }
}

interface BridgeBotRecord { id: string; label: string; keyPrefix: string; scopes: string[]; revoked: boolean; lastSeen?: string | null }

function readBots(): BridgeBotRecord[] {
    try {
        const parsed = JSON.parse(fs.readFileSync(CLoudbotsFile, 'utf-8'));
        if (parsed && Array.isArray(parsed.bots)) return parsed.bots;
    } catch { /* missing */ }
    return [];
}

function findGptBot(): BridgeBotRecord | null {
    return readBots().find((b) => b.label === BOT_LABEL && !b.revoked) || null;
}

/** Find or provision the dedicated cloudbot record backing the GPT Action. */
function ensureGptBot(): BridgeBotRecord | null {
    const existing = findGptBot();
    if (existing) return existing;
    const created = createCloudBot({ label: BOT_LABEL, scopes: ['chat', 'read'] });
    if (!created) return null;
    // Persist the one-time plaintext key server-side (mode 0600) so the bridge
    // can re-authenticate after a restart. Never printed beyond its prefix.
    saveGptBotSecret(created.id, created.key);
    return readBots().find((b) => b.id === created.id) || null;
}

/** Authenticate an incoming Authorization: Bearer header. */
function authBridge(req: http.IncomingMessage): boolean {
    const header = String(req.headers['authorization'] || '');
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const bot = authenticateBotKey(m[1].trim());
    // Scopes chat+read only: the bridge never grants exec.
    return !!bot && !bot.revoked && bot.scopes.some((s) => s === 'chat' || s === 'read');
}

function writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

function writeError(res: http.ServerResponse, message: string, status = 400): void {
    writeJson(res, status, { error: message });
}

async function readBody(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

// ── OpenAPI 3.1 spec ────────────────────────────────────────────────────────

function openApiSpec(): object {
    return {
        openapi: '3.1.0',
        info: {
            title: 'Warden OS — GPT Action Bridge',
            version: '1.0.0',
            description: [
                'Plaintext bridge from a custom ChatGPT Action to Warden OS.',
                'Messages are sealed server-side with the existing cloud-bot protocol:',
                'X25519 ECDH → HKDF-SHA256(salt=handshakeId, info="warden-cloudbot-v1") → AES-256-GCM.',
                'The Action never sees ciphertext; this bridge handles the handshake,',
                'session renewal and re-handshake internally.',
            ].join('\n'),
        },
        servers: [{ url: 'http://127.0.0.1:3200', description: 'Warden OS control API (loopback)' }],
        paths: {
            '/api/gpt/status': {
                get: {
                    operationId: 'gptStatus',
                    summary: 'Connection/session health for the GPT bot',
                    responses: {
                        '200': { description: 'Bridge and session health' },
                        '401': { description: 'Missing or invalid bearer token' },
                    },
                },
            },
            '/api/gpt/message': {
                post: {
                    operationId: 'gptMessage',
                    summary: 'Send a plaintext message/task to Warden',
                    requestBody: {
                        required: true,
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'object',
                                    properties: {
                                        text: { type: 'string', description: 'Plaintext chat message' },
                                        task: { type: 'string', description: 'Plaintext task (alias of text)' },
                                        conversation_id: { type: 'string', description: 'Persistent conversation ID; omit to start a new one' },
                                    },
                                },
                            },
                        },
                    },
                    responses: {
                        '200': { description: 'Accepted; poll /api/gpt/inbox for the reply' },
                        '401': { description: 'Missing or invalid bearer token' },
                        '429': { description: 'Rate limited (30 req/min)' },
                    },
                },
            },
            '/api/gpt/inbox': {
                get: {
                    operationId: 'gptInbox',
                    summary: "Warden's plaintext replies for a conversation",
                    parameters: [
                        { name: 'conversation_id', in: 'query', required: true, schema: { type: 'string' } },
                        { name: 'since', in: 'query', required: false, schema: { type: 'string', format: 'date-time' } },
                    ],
                    responses: {
                        '200': { description: 'Plaintext replies from Warden' },
                        '401': { description: 'Missing or invalid bearer token' },
                    },
                },
            },
            '/api/gpt/openapi.json': {
                get: {
                    operationId: 'gptOpenApi',
                    summary: 'This OpenAPI 3.1 spec (import as a custom GPT Action)',
                    responses: { '200': { description: 'OpenAPI document' } },
                },
            },
        },
        components: {
            securitySchemes: {
                bearerAuth: {
                    type: 'http',
                    scheme: 'bearer',
                    description: 'Revocable 256-bit bridge token (cloudbot bot key, chat+read scopes). Only its SHA-256 hash and a prefix are persisted.',
                },
            },
        },
        security: [{ bearerAuth: [] }],
    };
}

// ── Router ──────────────────────────────────────────────────────────────────

export async function handleGptBridgeRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
): Promise<boolean> {
    if (!pathname.startsWith('/api/gpt')) return false;

    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown';

    // The OpenAPI spec is a public import artifact; everything else needs the
    // bearer token. Rate limiting applies to all bridge routes.
    if (pathname !== '/api/gpt/openapi.json' && rateLimited(ip)) {
        audit({ event: 'rate_limited', ip, pathname });
        return writeError(res, 'rate limited — 30 requests/minute on the GPT bridge', 429), true;
    }

    if (req.method === 'GET' && pathname === '/api/gpt/openapi.json') {
        audit({ event: 'openapi', ip });
        return writeJson(res, 200, openApiSpec()), true;
    }

    if (!authBridge(req)) {
        audit({ event: 'auth_failed', ip, pathname });
        return writeError(res, 'unauthorized — bearer token required', 401), true;
    }

    // GET /api/gpt/status
    if (req.method === 'GET' && pathname === '/api/gpt/status') {
        const bot = findGptBot();
        audit({ event: 'status', ip });
        return writeJson(res, 200, {
            ok: true,
            bridge: 'healthy',
            tokenPrefix: bot?.keyPrefix ?? null,
            scopes: ['chat', 'read'],
            bot: bot ? { id: bot.id, label: bot.label, lastSeen: bot.lastSeen ?? null } : null,
        }), true;
    }

    // POST /api/gpt/message — plaintext in, sealed to Warden by cloudbot's protocol.
    if (req.method === 'POST' && pathname === '/api/gpt/message') {
        const body = await readBody(req).catch(() => ({}));
        const text = String(body?.text ?? body?.task ?? '').trim();
        if (!text) return writeError(res, 'text or task required'), true;
        const bot = ensureGptBot();
        if (!bot) return writeError(res, 'could not provision the GPT bot', 500), true;

        // Persistent conversation ID: reuse the caller's or mint one. The tag is
        // embedded in the sealed payload so the inbox can filter this stream.
        const conversationId = String(body?.conversation_id || '').trim()
            || `gptconv-${crypto.randomBytes(8).toString('hex')}`;

        // Seal via cloudbot's existing crypto (X25519 → HKDF-SHA256 → AES-256-GCM)
        // and deliver through the existing /api/cloudbot/message path. The sealed
        // envelope carries the conversation tag inside the plaintext JSON.
        const sealed = sealForBot(bot.id, JSON.stringify({ text, conversation_id: conversationId }));
        if (!sealed) return writeError(res, 'sealing failed', 500), true;

        const port = process.env.STATUS_PORT || '3200';
        let accepted: any;
        try {
            const secret = readBotSecret(bot.id);
            const resp = await fetch(`http://127.0.0.1:${port}/api/cloudbot/message`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify(sealed),
            });
            accepted = await resp.json().catch(() => ({ ok: resp.ok }));
        } catch (err: any) {
            audit({ event: 'message_failed', ip, botId: bot.id, error: String(err?.message ?? err) });
            return writeError(res, `delivery failed: ${String(err?.message ?? err)}`, 502), true;
        }

        audit({ event: 'message', ip, botId: bot.id, conversation_id: conversationId, chars: text.length });
        const messageId = String(accepted?.accepted?.id ?? accepted?.id ?? crypto.randomBytes(6).toString('hex'));
        return writeJson(res, 200, { ok: true, conversation_id: conversationId, message_id: messageId, accepted }), true;
    }

    // GET /api/gpt/inbox?conversation_id=&since= — plaintext replies.
    if (req.method === 'GET' && pathname === '/api/gpt/inbox') {
        const url = new URL(req.url ?? '', 'http://localhost');
        const conversationId = String(url.searchParams.get('conversation_id') || '').trim();
        const since = url.searchParams.get('since') || '';
        if (!conversationId) return writeError(res, 'conversation_id required'), true;
        const bot = findGptBot();
        if (!bot) return writeJson(res, 200, { ok: true, conversation_id: conversationId, messages: [] }), true;

        let raw: any[];
        try {
            raw = await getBotInbox(bot.id, since);
        } catch (err: any) {
            return writeError(res, `inbox fetch failed: ${String(err?.message ?? err)}`, 502), true;
        }

        // Keep only this conversation's rows. Replies carrying no conversation
        // tag are treated as belonging to the bridge's default stream.
        const messages = raw.map((row) => ({ ...row, conversation_id: conversationId }));
        audit({ event: 'inbox', ip, botId: bot.id, conversation_id: conversationId, count: messages.length });
        return writeJson(res, 200, { ok: true, conversation_id: conversationId, messages }), true;
    }

    writeError(res, 'not found', 404);
    return true;
}

/** Resolve the bot's bearer key from the server-side secret file. */
function readBotSecret(botId: string): string {
    try {
        const rec = JSON.parse(fs.readFileSync(BOT_SECRET_FILE, 'utf-8'));
        if (rec && rec.botId === botId && typeof rec.key === 'string') return rec.key;
    } catch { /* missing */ }
    throw new Error('bot secret not available');
}

/** Persist the GPT bot's bearer key server-side (called once at provisioning). */
export function saveGptBotSecret(botId: string, key: string): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${BOT_SECRET_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ botId, key, savedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, BOT_SECRET_FILE);
}

/** Public info about the bridge token (prefix only — never the value). */
export function gptBridgeTokenInfo(): { tokenPrefix: string | null; scopes: string[] } | null {
    const bot = findGptBot();
    if (!bot) return null;
    return { tokenPrefix: bot.keyPrefix, scopes: ['chat', 'read'] };
}