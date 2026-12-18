/**
 * /mcp/cloudbot — Streamable HTTP MCP gateway for Warden's encrypted cloud-bot.
 *
 * The user's plugin points at https://<tailnet-host>/mcp/cloudbot with an
 * `Authorization: Bearer wc_<botId>_<secret>` header. This route is the
 * Streamable HTTP MCP endpoint in front of Warden's cloud-bot tool surface.
 *
 * Crypto is client-side and complete: the gateway holds its own x25519
 * keypair, opens a session (handshake), derives HKDF-SHA256(salt=handshakeId)
 * and seals every register/message payload with AES-256-GCM — the exact same
 * protocol the server enforces. No plaintext ever crosses the boundary.
 *
 *   - Auth is delegated to authenticateBotKey() from src/cloudbot.ts — the
 *     same per-bot bearer keys as /api/cloudbot, revocable and hashed at rest.
 *     Missing/invalid bearer => 401 before anything else happens.
 *   - Per-bot isolation of MCP session state: a map keyed by bot id holding a
 *     StreamableHTTPServerTransport <-> McpServer pair. The transport is
 *     stateful (sessionIdGenerator), so the client's mcp-session-id header
 *     selects which bot's server answers; each bot gets its own isolated
 *     MCP session state.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
    authenticateBotKey,
    createCloudBot,
    deriveSessionKey,
    decrypt,
    encrypt,
    rawX25519ToPublicKey,
} from './cloudbot.js';

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || '/opt/Warden/data');
const SECRETS_FILE = path.join(DATA_DIR, 'mcp-cloudbot-gateway-secrets.json');
const LEGACY_IDENTITY_FILE = path.join(DATA_DIR, 'cloudbot-identity.json');
const LEGACY_IDENTITY_GPT_FILE = path.join(DATA_DIR, 'cloudbot-identity-gpt.json');
const IDENTITIES_DIR = path.join(DATA_DIR, 'cloudbot-identities');
function identityFile(botId: string): string {
    return path.join(IDENTITIES_DIR, `${botId}.json`);
}

// ── server-side plaintext key store (gpt-bridge saveGptBotSecret pattern) ────
function loadGatewaySecrets(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')); } catch { return {}; }
}
export function saveGatewayBotSecret(botId: string, key: string): void {
    const all = loadGatewaySecrets();
    all[botId] = key;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${SECRETS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SECRETS_FILE);
}

/** Find or mint the gateway bot key. Returns a valid bearer key (never logged). */
export function ensureGatewayBotKey(): string | null {
    const secrets = loadGatewaySecrets();
    for (const key of Object.values(secrets)) {
        if (key && authenticateBotKey(key)) return key; // still valid & unrevoked
    }
    // Mint a fresh one via createCloudBot and persist it server-side (mode 0600).
    const created = createCloudBot({ label: 'mcp-gateway', scopes: ['chat', 'read'] });
    if (!created) return null;
    saveGatewayBotSecret(created.id, created.key);
    return created.key;
}

// ── per-bot MCP session state (isolation) ────────────────────────────────────
interface BotSession {
    botId: string;
    transport: StreamableHTTPServerTransport;
    server: McpServer;
    lastSeen: number;
}
// Multiple concurrent MCP sessions per bot, keyed by mcp-session-id. A helper
// that starts a fresh initialize per invocation no longer collides with the
// previous session.
const sessions = new Map<string, BotSession>();

// Idle-session GC so a plugin that vanishes doesn't leak state.
setInterval(() => {
    const cutoff = Date.now() - 60 * 60 * 1000; // 1h idle
    for (const [id, s] of sessions) {
        if (s.lastSeen < cutoff) {
            void s.transport.close().catch(() => {});
            sessions.delete(id);
        }
    }
}, 5 * 60 * 1000).unref?.();

// ── the gateway's own crypto identity (client side of the cloud-bot protocol) ─
interface GatewayIdentity {
    /** bearer key wc_<botId>_<secret> for the enrolled bot */
    key?: string;
    label?: string;
    /** raw 32-byte x25519 public key, base64 */
    publicKeyB64?: string;
    /** pkcs8-der x25519 private key, base64 */
    privateKeyB64?: string;
    handshakeId?: string;
    /** derived HKDF-SHA256 session key, base64 */
    sessionKeyB64?: string;
    enrolledAt?: string;
    /** ISO timestamp of the last inbox poll — inbox only returns messages after it */
    lastPollAt?: string;
}

function loadIdentity(botId: string, bearerToken?: string, label?: string): GatewayIdentity {
    try {
        const rec = JSON.parse(fs.readFileSync(identityFile(botId), 'utf8'));
        if (rec && typeof rec === 'object') return rec as GatewayIdentity;
    } catch { /* not cached for this bot yet */ }
    // Migrate the old single-slot file only to the bot that owns its key.
    for (const p of [LEGACY_IDENTITY_FILE, LEGACY_IDENTITY_GPT_FILE]) {
        try {
            const rec = JSON.parse(fs.readFileSync(p, 'utf8')) as GatewayIdentity;
            if (rec && typeof rec.key === 'string' && rec.key.startsWith(`wc_${botId}_`)) {
                saveIdentity(rec, botId);
                return rec;
            }
        } catch { /* missing or corrupt */ }
    }
    if (bearerToken && bearerToken.startsWith(`wc_${botId}_`)) {
        return { label: label || botId, key: bearerToken };
    }
    return {};
}

function saveIdentity(rec: GatewayIdentity, botId: string): void {
    fs.mkdirSync(IDENTITIES_DIR, { recursive: true });
    const file = identityFile(botId);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function ensureKeypair(rec: GatewayIdentity): void {
    if (rec.publicKeyB64 && rec.privateKeyB64) return;
    const kp = crypto.generateKeyPairSync('x25519');
    rec.publicKeyB64 = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('base64');
    rec.privateKeyB64 = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
}

/** Derive the session key from a handshake response and keep it in identity. */
function openSession(rec: GatewayIdentity, handshakeId: string, serverPublicKeyB64: string): void {
    const priv = crypto.createPrivateKey({
        key: Buffer.from(String(rec.privateKeyB64), 'base64'),
        format: 'der',
        type: 'pkcs8',
    });
    const serverPub = rawX25519ToPublicKey(Buffer.from(String(serverPublicKeyB64), 'base64'));
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: serverPub });
    rec.handshakeId = handshakeId;
    rec.sessionKeyB64 = deriveSessionKey(shared, handshakeId).toString('base64');
}

function seal(rec: GatewayIdentity, obj: unknown): { handshakeId: string; iv: string; ct: string; tag: string } {
    if (!rec.handshakeId || !rec.sessionKeyB64) throw new Error('no open session — handshake first');
    return { handshakeId: rec.handshakeId, ...encrypt(Buffer.from(rec.sessionKeyB64, 'base64'), JSON.stringify(obj)) };
}

function unseal(rec: GatewayIdentity, payload: any): any {
    if (!rec.sessionKeyB64) throw new Error('no open session — handshake first');
    return JSON.parse(decrypt(
        Buffer.from(rec.sessionKeyB64, 'base64'),
        String(payload?.iv || ''),
        String(payload?.ct || ''),
        String(payload?.tag || ''),
    ));
}

// ── the cloud-bot tool surface (mirrors dist/mcp-cloudbot-server.js) ────────
function registerCloudBotTools(server: McpServer, botId: string, bearerToken: string, botLabel?: string): void {
    const BASE = process.env.WARDEN_CLOUDBOT_BASE || 'http://127.0.0.1:3200/api/cloudbot';

    const api = async (method: string, p: string, body: unknown, bearer?: string): Promise<any> => {
        const res = await fetch(BASE + p, {
            method,
            headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch { return { ok: res.ok, raw: text }; }
        if (!res.ok) parsed.__status = res.status;
        return parsed;
    };
    const ok = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
    const fail = (e: any) => ({ content: [{ type: 'text' as const, text: 'error: ' + (e?.message || String(e)) }], isError: true });

    /** Throw the server's own error text when a call comes back rejected. */
    const expectOk = (res: any): any => {
        if (res && (res.error || res.__status)) throw new Error(String(res.error || `HTTP ${res.__status}`));
        return res;
    };

    /**
     * Run a sealed operation with a live session. Opens one if none exists,
     * and re-handshakes once when the server reports the session gone
     * (sessions are in-memory: a Warden restart invalidates them).
     */
    const withSession = async (rec: GatewayIdentity, bearer: string, fn: () => Promise<any>): Promise<any> => {
        if (!rec.key) throw new Error('not enrolled — call enroll with an invite token first');
        ensureKeypair(rec);
        const run = async () => {
            if (!rec.handshakeId || !rec.sessionKeyB64) {
                const hs = expectOk(await api('POST', '/handshake', { publicKey: rec.publicKeyB64 }, bearer));
                if (!hs?.handshakeId || !hs?.serverPublicKey) throw new Error('handshake response missing fields');
                openSession(rec, String(hs.handshakeId), String(hs.serverPublicKey));
                saveIdentity(rec, botId);
            }
            return fn();
        };
        try {
            return await run();
        } catch (e: any) {
            if (/handshake/i.test(String(e?.message || e))) {
                rec.handshakeId = undefined;
                rec.sessionKeyB64 = undefined;
                return await run();
            }
            throw e;
        }
    };

    server.registerTool('enroll', {
        description: 'Enroll this bot with Warden using a one-time invite token (from the desktop QR). Generates the x25519 keypair, opens the encrypted session, and persists the identity — everything after this is sealed.',
        inputSchema: { token: z.string().min(1), label: z.string().default('gpt') },
    }, async ({ token, label }) => {
        try {
            const rec: GatewayIdentity = { label };
            ensureKeypair(rec);
            const res = expectOk(await api('POST', '/enroll', { token, label, publicKey: rec.publicKeyB64 }));
            if (!res?.key) throw new Error('enroll response missing key');
            rec.key = String(res.key);
            rec.enrolledAt = new Date().toISOString();
            rec.lastPollAt = rec.enrolledAt;
            openSession(rec, String(res.handshakeId), String(res.serverPublicKey));
            saveIdentity(rec, botId);
            // Prove the derivation: the server seals `ack` with the same key.
            let ack: any = null;
            try { ack = unseal(rec, res.ack); } catch { /* ack optional */ }
            return ok(JSON.stringify({ ok: true, id: res.id, label, handshakeId: rec.handshakeId, ack }));
        } catch (e) { return fail(e); }
    });

    server.registerTool('handshake', {
        description: 'Open a fresh X25519 encrypted session with Warden using the persisted identity. Needed after a Warden restart (sessions are in-memory).',
        inputSchema: {},
    }, async () => {
        try {
            const rec = loadIdentity(botId, bearerToken, botLabel);
            if (!rec.key) throw new Error('not enrolled — call enroll first');
            ensureKeypair(rec);
            const hs = expectOk(await api('POST', '/handshake', { publicKey: rec.publicKeyB64 }, rec.key));
            if (!hs?.handshakeId || !hs?.serverPublicKey) throw new Error('handshake response missing fields');
            openSession(rec, String(hs.handshakeId), String(hs.serverPublicKey));
            saveIdentity(rec, botId);
            return ok(JSON.stringify({ ok: true, handshakeId: rec.handshakeId }));
        } catch (e) { return fail(e); }
    });

    server.registerTool('register_profile', {
        description: 'Tell Warden who this bot is (sealed POST /register). The bot then appears under CLOUD BOTS with this name, model and role. Scopes stay chat+read.',
        inputSchema: {
            name: z.string().default('GPT'), model: z.string().default('chatgpt'),
            role: z.string().default('cloud chat bot'), capabilities: z.array(z.string()).default(['chat', 'read']),
        },
    }, async (p) => {
        try {
            const rec = loadIdentity(botId, bearerToken, botLabel);
            await withSession(rec, String(rec.key || ''), async () => {
                const res = expectOk(await api('POST', '/register', seal(rec, p), rec.key));
                const plain = unseal(rec, res);
                return plain;
            });
            const fresh = loadIdentity(botId, bearerToken, botLabel);
            return ok(JSON.stringify({ ok: true, registered: { name: p.name, model: p.model, role: p.role } }));
        } catch (e) { return fail(e); }
    });

    server.registerTool('send_message', {
        description: "Send an encrypted message to Warden through the cloud-bot API and return Warden's sealed reply (decrypted). Warden's full answer may also arrive via read_inbox.",
        inputSchema: { text: z.string().min(1).max(8000) },
    }, async ({ text }) => {
        try {
            const rec = loadIdentity(botId, bearerToken, botLabel);
            const plain = await withSession(rec, String(rec.key || ''), async () => {
                const res = expectOk(await api('POST', '/message', seal(rec, { text }), rec.key));
                return unseal(rec, res);
            });
            // The reply window starts now — inbox only surfaces what comes after.
            const fresh = loadIdentity(botId, bearerToken, botLabel);
            fresh.lastPollAt = new Date().toISOString();
            saveIdentity(fresh, botId);
            return ok(JSON.stringify(plain));
        } catch (e) { return fail(e); }
    });

    server.registerTool('read_inbox', {
        description: "Read sealed replies from Warden's cloud-bot inbox (decrypted). Returns only Warden's answers since the last poll.",
        inputSchema: {},
    }, async () => {
        try {
            const rec = loadIdentity(botId, bearerToken, botLabel);
            const plain = await withSession(rec, String(rec.key || ''), async () => {
                const since = rec.lastPollAt || new Date().toISOString();
                const qs = new URLSearchParams({ handshakeId: String(rec.handshakeId), since });
                const res = expectOk(await api('GET', `/inbox?${qs}`, null, rec.key));
                return unseal(rec, res);
            });
            // Only Warden's own answers — never the owner's chat. Advance the
            // poll cursor to the newest message timestamp so nothing repeats
            // or leaks older history to the caller.
            const fresh = loadIdentity(botId, bearerToken, botLabel);
            const list: any[] = Array.isArray(plain?.messages) ? plain.messages : [];
            const answers = list.filter((m: any) => String(m?.sender || '').startsWith('assistant'));
            const newest = list.reduce((t: string, m: any) => (String(m?.timestamp || '') > t ? String(m.timestamp) : t), String(fresh.lastPollAt || ''));
            fresh.lastPollAt = newest || fresh.lastPollAt || new Date().toISOString();
            saveIdentity(fresh, botId);
            return ok(JSON.stringify(answers));
        } catch (e) { return fail(e); }
    });

    server.registerTool('get_status', {
        description: "Show this cloud bot identity, scopes and connection status (from Warden's own status, decrypted-free local read).",
        inputSchema: {},
    }, async () => {
        try {
            const rec = loadIdentity(botId, bearerToken, botLabel);
            if (!rec?.key) return ok(JSON.stringify({ enrolled: false }));
            const ownBotId = String(rec.key).split('_')[1] || botId;
            const st = await api('GET', '/status', null);
            const own = Array.isArray(st?.bots) ? st.bots.find((b: any) => String(b.id) === ownBotId) : null;
            return ok(JSON.stringify(own || { enrolled: false, botId: ownBotId }));
        } catch (e) { return fail(e); }
    });
}

/** Create a new isolated MCP session for this bot and register it by session id. */
async function createSession(botId: string, bearerToken: string, botLabel?: string): Promise<BotSession> {
    const server = new McpServer({ name: 'warden-cloudbot', version: '1.0.0' });
    registerCloudBotTools(server, botId, bearerToken, botLabel);
    let session!: BotSession;
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => {
            const id = crypto.randomUUID();
            sessions.set(id, session);
            return id;
        },
        enableJsonResponse: true,
    });
    session = { botId, transport, server, lastSeen: Date.now() };
    await server.connect(transport);
    return session;
}

// ── the route handler ─────────────────────────────────────────────────────────
export async function handleMcpCloudbotGateway(
    req: http.IncomingMessage,
    res: http.ServerResponse,
): Promise<void> {
    // 1. Auth first — delegate to authenticateBotKey() from src/cloudbot.ts.
    //    Missing or invalid bearer => 401 before any MCP processing.
    const header = String(req.headers['authorization'] || '');
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
        res.end(JSON.stringify({ error: 'missing bearer token (wc_<botId>_<secret>)' }));
        return;
    }
    const bot = authenticateBotKey(m[1].trim());
    if (!bot) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
        res.end(JSON.stringify({ error: 'invalid bearer token' }));
        return;
    }

    // 2. Per-bot isolation of MCP session state. Reuse the session named by
    //    mcp-session-id if it belongs to this bot; otherwise create a fresh
    //    session so a new initialize never collides with a live one.
    try {
        const sid = String(req.headers['mcp-session-id'] || '').trim();
        let session = sid ? sessions.get(sid) : undefined;
        if (session && session.botId !== bot.id) session = undefined;
        if (!session) {
            session = await createSession(bot.id, m[1].trim(), bot.label);
        }
        session.lastSeen = Date.now();
        await session.transport.handleRequest(req, res);
        const assigned = session.transport.sessionId;
        if (assigned) sessions.set(assigned, session);
    } catch (err) {
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
    }
}
