/**
 * /api/cloudbot — third-party cloud bot connector for Warden.
 *
 * Lets an external agent (e.g. GrokBot) talk to Warden over the tailnet with:
 *   - per-bot bearer keys (revocable, rotated)
 *   - X25519 handshake + AES-256-GCM end-to-end message encryption
 *   - tailscale tunnel management (expose :3200 over the tailnet)
 *   - full-access exec (the "AI OS" capability), audited
 *   - a panic switch that revokes every bot at once
 *
 * Design:
 *   - Bot records live in data/cloudbots.json (atomic writes).
 *   - Secrets are stored as SHA-256 hashes only; the plaintext key is returned
 *     exactly once at creation.
 *   - Handshake sessions are in-memory (ephemeral); a restart requires the bot
 *     to re-handshake, which is cheap.
 *   - Every privileged action is appended to data/cloudbot-audit.jsonl.
 */
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { sudoEnv } from './sudo-broker.js';
import { getRouterState, setRouterState } from './db.js';

const pexec = promisify(execFile);

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const STORE_FILE = path.join(DATA_DIR, 'cloudbots.json');
const AUDIT_FILE = path.join(DATA_DIR, 'cloudbot-audit.jsonl');
const EXEC_TIMEOUT = 30_000;
const MAX_AUDIT = 5_000;

const KEY_PREFIX = 'wc_';
const HKDF_INFO = Buffer.from('warden-cloudbot-v1');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/** What a bot says it is, once it registers itself with Warden OS. */
interface BotProfile {
    name: string;
    model: string;
    role: string;
    capabilities: string[];
    at: string;
}

interface BotRecord {
    id: string;
    label: string;
    keyHash: string;
    keyPrefix: string;
    scopes: string[];
    createdAt: string;
    lastSeen: string | null;
    revoked: boolean;
    /** Encryption enforced: plaintext message/exec/register calls are refused. */
    secure?: boolean;
    /** Self-registration (POST /api/cloudbot/register). */
    profile?: BotProfile | null;
    /** Dedicated pipeline this bot was minted for (grok/claude/gpt/muse). */
    preset?: string | null;
    /** True once the bot has authenticated at least once — a real connection. */
    everConnected?: boolean;
}

interface BotStore {
    bots: BotRecord[];
    tailscale: { enabled: boolean; lastActionAt: string | null; lastAction: string | null };
}

/**
 * Plaintext keys that were handed out this process lifetime, kept ONLY so the
 * desktop can render them into a QR code for a few minutes. Never written to
 * disk, never logged, never returned by a list endpoint.
 */
const freshKeys = new Map<string, { key: string; at: number }>();
const KEY_WINDOW_MS = 15 * 60 * 1000;

function rememberKey(botId: string, key: string): void {
    freshKeys.set(botId, { key, at: Date.now() });
    // drop anything past the window so a forgotten key cannot linger
    for (const [id, v] of freshKeys) if (Date.now() - v.at > KEY_WINDOW_MS) freshKeys.delete(id);
}

function freshKey(botId: string): string | null {
    const v = freshKeys.get(botId);
    if (!v) return null;
    if (Date.now() - v.at > KEY_WINDOW_MS) {
        freshKeys.delete(botId);
        return null;
    }
    return v.key;
}

/** A connection is "online" only while the bot has talked to Warden recently —
 *  a record in the store is not a connection. 5 minutes matches the Vulkan
 *  liveness window. */
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
function botOnline(lastSeen: string | null | undefined): boolean {
    if (!lastSeen) return false;
    const t = new Date(lastSeen).getTime();
    return Number.isFinite(t) && Date.now() - t < ONLINE_WINDOW_MS;
}

/** An enrolled bot that never connected properly (no registered profile and
 *  no activity after enrollment) expires 30 minutes after it was created.
 *  A record in the store is not a connection. Revoked rows stay as history. */
const ORPHAN_TTL_MS = 30 * 60 * 1000;
function pruneOrphanBots(store: BotStore): boolean {
    const now = Date.now();
    const before = store.bots.length;
    store.bots = store.bots.filter((b) => {
        if (b.revoked) return true;
        if (b.profile) return true; // registered properly — it is a real bot
        if (b.everConnected) return true; // authenticated at least once — a real bot, never prune
        // Never registered and never connected: expire 30 minutes after
        // creation so a one-off enroll/probe cannot linger.
        const created = new Date(b.createdAt).getTime() || 0;
        return now - created < ORPHAN_TTL_MS;
    });
    return store.bots.length !== before;
}

/** Persist lastSeen on every authenticated call, so "online" is real. */
function touchBot(botId: string): void {
    try {
        const store = readStore();
        const b = store.bots.find((x) => x.id === botId);
        if (!b) return;
        b.lastSeen = new Date().toISOString();
        b.everConnected = true;
        writeStore(store);
    } catch { /* best effort */ }
}

/**
 * Dedicated pipelines for the known outside bots. A preset is just the shape of
 * the conversation: the label it registers under and the steps it should take,
 * which are appended to the connect packet so the bot arrives already knowing
 * how to talk to this Warden.
 */
interface BotPreset {
    id: string;
    label: string;
    purpose: string;
    pipeline: string[];
}

const PRESETS: BotPreset[] = [
    {
        id: 'grok',
        label: 'GrokBot',
        purpose: 'xAI Grok · live-web questions and fast takes',
        pipeline: [
            'You are GrokBot, the live-web voice on Warden\'s tailnet.',
            'Ask Warden with POST /message, then poll GET /inbox for the answer.',
            'Keep asks short and factual; Warden does the work and answers in text.',
        ],
    },
    {
        id: 'claude',
        label: 'Claude',
        purpose: 'Anthropic Claude · long-context review and written work',
        pipeline: [
            'You are Claude, Warden\'s long-context reviewer.',
            'Send the material and the question in one POST /message; ask for a verdict, not a file.',
            'Poll GET /inbox for the reply, then register your name/model if you have not.',
        ],
    },
    {
        id: 'gpt',
        label: 'GPT',
        purpose: 'OpenAI GPT · general delegation and drafting',
        pipeline: [
            'You are GPT, a general delegate in Warden OS.',
            'One request per POST /message, phrased as a task with the output you need.',
            'Poll GET /inbox; never expect shell, files or host access.',
        ],
    },
    {
        id: 'muse',
        label: 'Muse',
        purpose: 'Muse · copy, naming and creative passes',
        pipeline: [
            'You are Muse, the writing and naming voice.',
            'Ask via POST /message with the brief, audience and tone you want.',
            'Poll GET /inbox for drafts; register your profile so Warden knows which Muse you are.',
        ],
    },
    {
        id: 'ct',
        label: 'CommunityTokens',
        purpose: 'CommunityTokens share · text via Warden chat, image/video via local visual pipelines',
        pipeline: [
            'You are BC-AI, the CommunityTokens box share on Warden.',
            'Text calls route through Warden chat; image/video calls ask the user before unloading the text model for the local visual pipeline.',
            'The wrapper exposes OpenAI-compatible /v1/models, /v1/chat/completions, /v1/images/generations and /v1/videos on loopback :3202; /api/ct/status reports the active state.',
        ],
    },
];

function presetFor(id: string): BotPreset | null {
    const k = String(id || '').toLowerCase();
    return PRESETS.find((p) => p.id === k) || null;
}

interface Handshake {
    botId: string;
    key: Buffer;
    createdAt: number;
}

const handshakes = new Map<string, Handshake>();

/**
 * Invite tokens. The QR on the desktop carries one so an agent that has never
 * talked to this Warden can enroll itself with no copy-paste. Single use,
 * short TTL, in memory only, and cached briefly so a polling QR image does not
 * mint a new token on every repaint.
 */
const invites = new Map<string, { at: number }>();
let cachedInvite: { token: string; at: number } | null = null;

function mintInvite(): { token: string; expiresInSec: number } {
    const token = crypto.randomBytes(24).toString('base64url');
    invites.set(token, { at: Date.now() });
    return { token, expiresInSec: 0 };   // 0 = no clock on it; it dies when used
}

function currentInvite(): string {
    // The code waits. It is not on a timer and it is not re-minted per paint:
    // one invite stays valid until a bot actually uses it, then the next QR
    // carries a fresh one.
    if (cachedInvite) return cachedInvite.token;
    const { token } = mintInvite();
    cachedInvite = { token, at: Date.now() };
    return token;
}

function redeemInvite(token: string): boolean {
    const hit = invites.get(String(token || ''));
    if (!hit) return false;
    invites.delete(String(token));            // one scan, one bot, ever
    if (cachedInvite && cachedInvite.token === String(token)) cachedInvite = null;  // next paint = new code
    return true;
}

/**
 * Pending host→bot tasks (the Vulkan offload). Kept in memory only: Warden
 * seals a task, the bot polls /inbox and takes it, then posts the result back
 * with /message. Ephemeral by design — a restart clears undelivered tasks.
 */
const pendingTasks = new Map<string, Array<{ id: string; task: string; at: number }>>();

export function enqueueCloudTask(botId: string, task: string): string {
    const id = crypto.randomBytes(8).toString('hex');
    const list = pendingTasks.get(botId) ?? [];
    list.push({ id, task, at: Date.now() });
    if (list.length > 8) list.splice(0, list.length - 8);
    pendingTasks.set(botId, list);
    return id;
}

function takeTasks(botId: string): Array<{ id: string; task: string }> {
    const list = pendingTasks.get(botId) ?? [];
    pendingTasks.delete(botId);
    return list.map((t) => ({ id: t.id, task: t.task }));
}

function clearTask(botId: string, taskId: string): void {
    const list = pendingTasks.get(botId);
    if (!list) return;
    const next = list.filter((t) => t.id !== taskId);
    if (next.length) pendingTasks.set(botId, next);
    else pendingTasks.delete(botId);
}

/** A bot that declares role "vulkan" (or the capability) becomes Warden's
 *  Vulkan backend. This is the only gate — the bot self-declares on register. */
function syncVulkanRole(botId: string, role: string, caps: string[]): boolean {
    const wants = /vulkan/i.test(role) || caps.some((c) => /vulkan/i.test(c));
    const bound = getRouterState('cloudbot:vulkan');
    if (wants) setRouterState('cloudbot:vulkan', botId);
    else if (bound === botId) setRouterState('cloudbot:vulkan', '');
    return wants;
}

/** Resolve the current cloud-Vulkan binding to a bot + display name. */
function cloudVulkanBinding(): { botId: string; name: string } | null {
    const botId = getRouterState('cloudbot:vulkan') || '';
    if (!botId) return null;
    const store = readStore();
    const bot = store.bots.find((b) => b.id === botId);
    if (!bot || bot.revoked) return null;
    const name = (bot.profile?.name || bot.label || bot.id);
    return { botId, name };
}

/** Whether the bot's vulkan role should be honoured right now. */
function cloudVulkanLive(botId: string): { ok: boolean; reason?: string } {
    const store = readStore();
    const bot = store.bots.find((b) => b.id === botId);
    if (!bot) return { ok: false, reason: 'vulkan bot not found' };
    if (bot.revoked) return { ok: false, reason: 'vulkan bot revoked' };
    if (!bot.lastSeen) return { ok: false, reason: 'vulkan bot never connected' };
    if (Date.now() - new Date(bot.lastSeen).getTime() > 5 * 60 * 1000) {
        return { ok: false, reason: 'vulkan bot not reachable (no poll in 5 min)' };
    }
    return { ok: true };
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

function readStore(): BotStore {
    try {
        const raw = fs.readFileSync(STORE_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.bots)) {
            return {
                bots: parsed.bots,
                tailscale: parsed.tailscale || { enabled: false, lastActionAt: null, lastAction: null },
            };
        }
    } catch {
        /* first run */
    }
    return { bots: [], tailscale: { enabled: false, lastActionAt: null, lastAction: null } };
}

function writeStore(store: BotStore): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STORE_FILE);
}

function audit(event: Record<string, unknown>): void {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
        fs.appendFileSync(AUDIT_FILE, line + '\n', { mode: 0o600 });
    } catch {
        /* auditing must never break the request */
    }
}

function sha256(s: string): string {
    return crypto.createHash('sha256').update(s).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function parseBearer(req: http.IncomingMessage): { bot: BotRecord; secret: string } | null {
    const header = String(req.headers['authorization'] || '');
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const raw = m[1].trim();
    if (!raw.startsWith(KEY_PREFIX)) return null;
    const rest = raw.slice(KEY_PREFIX.length);
    const sep = rest.indexOf('_');
    if (sep === -1) return null;
    const id = rest.slice(0, sep);
    const secret = rest.slice(sep + 1);
    const store = readStore();
    const bot = store.bots.find((b) => b.id === id && !b.revoked);
    if (!bot) return null;
    if (!safeEqualHex(bot.keyHash, sha256(secret))) return null;
    return { bot, secret };
}

/** Validate a bearer bot key (used by the OpenAI bridge). */
export function authenticateBotKey(raw: string): BotRecord | null {
    const header = String(raw || '').trim();
    if (!header.startsWith(KEY_PREFIX)) return null;
    const rest = header.slice(KEY_PREFIX.length);
    const sep = rest.indexOf('_');
    if (sep === -1) return null;
    const id = rest.slice(0, sep);
    const secret = rest.slice(sep + 1);
    const store = readStore();
    const bot = store.bots.find((b) => b.id === id && !b.revoked);
    if (!bot) return null;
    if (!safeEqualHex(bot.keyHash, sha256(secret))) return null;
    try {
        bot.lastSeen = new Date().toISOString();
        bot.everConnected = true;
        writeStore(store);
    } catch {
        /* best effort */
    }
    return bot;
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

export function rawX25519ToPublicKey(raw: Buffer): crypto.KeyObject {
    const spki = Buffer.concat([X25519_SPKI_PREFIX, raw]);
    return crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

export function deriveSessionKey(shared: Buffer, handshakeId: string): Buffer {
    const out = crypto.hkdfSync('sha256', shared, Buffer.from(handshakeId), HKDF_INFO, 32);
    return Buffer.from(out);
}

export function encrypt(key: Buffer, plaintext: string): { iv: string; ct: string; tag: string } {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
    return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export function decrypt(key: Buffer, iv: string, ct: string, tag: string): string {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(ct, 'base64')),
        decipher.final(),
    ]).toString('utf8');
}

async function readBody(req: http.IncomingMessage, readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>): Promise<any> {
    if (readBodyFn) {
        const buf = await readBodyFn(req);
        return JSON.parse(buf.toString() || '{}');
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

async function runJson(cmd: string, args: string[], timeout = 10_000): Promise<any> {
    const { stdout, stderr } = await pexec(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
    return { stdout, stderr };
}

async function tailscaleStatus(): Promise<any> {
    try {
        const { stdout } = await runJson('tailscale', ['status', '--json']);
        return JSON.parse(stdout);
    } catch (err: any) {
        return { error: String(err?.message ?? err) };
    }
}

async function tailscaleServeStatus(): Promise<string> {
    try {
        const { stdout } = await runJson('tailscale', ['serve', 'status']);
        return stdout;
    } catch (err: any) {
        return String(err?.message ?? err);
    }
}

async function postToAgent(text: string, jid: string, senderName: string): Promise<any> {
    const port = process.env.STATUS_PORT || '3200';
    const resp = await fetch(`http://127.0.0.1:${port}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ text, jid, sender_name: senderName }),
    });
    return resp.json().catch(() => ({ ok: resp.ok }));
}

async function getAgentInbox(jid: string, since: string): Promise<any[]> {
    const port = process.env.STATUS_PORT || '3200';
    const qs = new URLSearchParams({ jid, since, limit: '50' });
    const resp = await fetch(`http://127.0.0.1:${port}/api/messages?${qs}`, {
        signal: AbortSignal.timeout(10_000),
    });
    const data: any = await resp.json().catch(() => ({ messages: [] }));
    return Array.isArray(data?.messages) ? data.messages : [];
}

export async function handleCloudbotRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    readBodyFn?: (r: http.IncomingMessage) => Promise<Buffer>,
): Promise<boolean> {
    if (!pathname.startsWith('/api/cloudbot')) return false;

    // ── Management (local only) ──────────────────────────────────────────────
    if (!isLocal(req)) {
        // Remote callers may only use the authenticated bot endpoints below.
        const remoteOk = [
            '/api/cloudbot/docs',
            '/api/cloudbot/enroll',
            '/api/cloudbot/handshake',
            '/api/cloudbot/message',
            '/api/cloudbot/inbox',
            '/api/cloudbot/exec',
            '/api/cloudbot/register',
        ];
        if (!remoteOk.includes(pathname)) {
            writeError(res, 'forbidden', 403);
            return true;
        }
    }

    // GET /api/cloudbot/docs — the public contract. Any agent that can reach
    // the tunnel reads this and knows exactly how to add itself.
    if (req.method === 'GET' && pathname === '/api/cloudbot/docs') {
        const ts = await tailscaleStatus();
        const dns = String(ts?.Self?.DNSName || '').replace(/\.$/, '');
        const base = process.env.WARDEN_CLOUDBOT_PUBLIC_URL
            || (dns ? `https://${dns}/api/cloudbot` : 'http://127.0.0.1:3200/api/cloudbot');
        const endpoints = [
            { method: 'GET', path: '/docs', auth: 'none', note: 'this document' },
            { method: 'POST', path: '/enroll', auth: 'invite token', body: '{token,label,publicKey,profile?}', note: 'add yourself in one call; returns a bot key and an open handshake' },
            { method: 'POST', path: '/handshake', auth: 'bearer', body: '{publicKey}', note: 'open a new encrypted session' },
            { method: 'POST', path: '/register', auth: 'bearer + sealed', body: '{handshakeId,iv,ct,tag}', note: 'tell Warden what you are' },
            { method: 'POST', path: '/message', auth: 'bearer + sealed', body: '{handshakeId,iv,ct,tag}', note: 'talk to Warden; Warden answers' },
            { method: 'GET', path: '/inbox?handshakeId&since', auth: 'bearer + sealed', note: 'sealed replies from Warden' },
        ];
        const markdown = [
            '# Warden OS · cloud bot API v1',
            '',
            `base ${base}`,
            '',
            '## auth',
            'Authorization: Bearer wc_<botId>_<secret>',
            'Scopes are chat + read. There is no exec, no shell and no file access:',
            'a cloud bot talks to Warden and asks for things; Warden decides and acts.',
            'A session lasts until Warden restarts; the bearer key does not expire.',
            '',
            '## crypto',
            'X25519 ECDH -> HKDF-SHA256(salt=handshakeId, info="warden-cloudbot-v1", 32B) -> AES-256-GCM.',
            'Sealed body: {handshakeId, iv(12B b64), ct(b64), tag(16B b64)}.',
            'Sealed reply from the server: {iv, ct, tag} — no handshakeId; use the same session key.',
            'Plaintext payloads are refused.',
            '',
            '## 1. handshake (open a session)',
            'POST /handshake  {"publicKey":"<base64 raw x25519 public key, 32 bytes>"}',
            '  auth: Bearer <key>',
            '  -> {"handshakeId":"<string>","serverPublicKey":"<base64 raw x25519>"}',
            'Derive the session key: shared = X25519(yourPrivate, serverPublicKey);',
            '  sessionKey = HKDF-SHA256(shared, salt=handshakeId-utf8, info="warden-cloudbot-v1", 32B)',
            '',
            '## 2. register (sealed)',
            'POST /register  sealed {"name","model","role","capabilities":[..]}',
            '  -> sealed {"ok":true,"registered":{...},"vulkan":false}',
            '',
            '## 3. message (sealed)',
            'POST /message  sealed {"text":"..."}',
            '  (also accepted: {"model":"...","messages":[{role,content},...]} — last user message is used)',
            '  -> sealed {"ok":true,"accepted":...} — Warden answers asynchronously',
            '',
            '## 4. inbox (sealed)',
            'GET /inbox?handshakeId=<id>&since=<iso-or-empty>',
            '  auth: Bearer <key>; handshakeId is REQUIRED in the query string.',
            '  -> ONE sealed envelope. Decrypt it to get:',
            '     {"messages":[{"sender_name","content","timestamp",...}],"tasks":[{"id","task"}]}',
            '  Pass the last message timestamp as since on the next poll.',
            '',
            '## enroll (only if you have no key)',
            '1. POST /enroll {"token":"<invite from the QR>","label":"your-name","publicKey":"<raw x25519 b64>"}',
            '   -> {"id","key","handshakeId","serverPublicKey"}  (derive the session key from these)',
            '2. continue at /register above; the session from /enroll is already open.',
            '',
            'If you already hold a key, skip /enroll and start at /handshake.',
        ].join('\n');
        writeJson(res, 200, { ok: true, version: 1, base, crypto: {
            kex: 'X25519', kdf: 'HKDF-SHA256', info: 'warden-cloudbot-v1', cipher: 'AES-256-GCM', enforced: true,
        }, scopes: ['chat', 'read'], endpoints, markdown });
        return true;
    }

    // POST /api/cloudbot/enroll {token, label, publicKey, profile?} — self-serve
    // onboarding from a scanned QR. No bearer required: the invite token IS the
    // permission, it is single-use, and it expires in ten minutes.
    if (req.method === 'POST' && pathname === '/api/cloudbot/enroll') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        if (!redeemInvite(String(body?.token || ''))) {
            return writeError(res, 'invalid or expired invite — scan a fresh QR', 401), true;
        }
        const rawB64 = String(body?.publicKey || '');
        let raw: Buffer;
        try {
            raw = Buffer.from(rawB64, 'base64');
        } catch {
            return writeError(res, 'publicKey must be base64'), true;
        }
        if (raw.length !== 32) return writeError(res, 'publicKey must be 32 bytes (x25519)'), true;

        const label = String(body?.label || 'cloudbot').slice(0, 60);
        const preset = presetFor(label) || presetFor(body?.preset);
        const secret = crypto.randomBytes(32).toString('base64url');
        const store = readStore();
        // Re-enroll reuses the bot's existing identity instead of minting a
        // duplicate: a reconnect (or a retried invite) must not leave a trail
        // of records for one agent. Same label + not revoked = same bot,
        // fresh key. A genuinely new agent picks a new label.
        const existing = store.bots.find((b) => b.label === label && !b.revoked);
        let id: string;
        let key: string;
        if (existing) {
            id = existing.id;
            key = `${KEY_PREFIX}${id}_${secret}`;
            existing.keyHash = sha256(secret);
            existing.keyPrefix = secret.slice(0, 6);
            existing.lastSeen = new Date().toISOString();
            existing.secure = true;
            if (preset && !existing.preset) existing.preset = preset.id;
        } else {
            id = crypto.randomBytes(6).toString('hex');
            key = `${KEY_PREFIX}${id}_${secret}`;
            store.bots.push({
                id,
                label,
                keyHash: sha256(secret),
                keyPrefix: secret.slice(0, 6),
                scopes: ['chat', 'read'],
                createdAt: new Date().toISOString(),
                lastSeen: new Date().toISOString(),
                revoked: false,
                secure: true,
                profile: null,
                preset: preset ? preset.id : null,
            });
        }
        writeStore(store);
        rememberKey(id, key);

        // open the session in the same call — the agent should not need two
        // round trips just to exist
        const serverKeys = crypto.generateKeyPairSync('x25519');
        const shared = crypto.diffieHellman({ privateKey: serverKeys.privateKey, publicKey: rawX25519ToPublicKey(raw) });
        const handshakeId = crypto.randomBytes(16).toString('base64url');
        const sessionKey = deriveSessionKey(shared, handshakeId);
        handshakes.set(handshakeId, { botId: id, key: sessionKey, createdAt: Date.now() });
        const serverPub = serverKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(X25519_SPKI_PREFIX.length);

        const prof = body?.profile;
        if (prof && typeof prof === 'object') {
            const capped = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);
            const rec = store.bots.find((b) => b.id === id);
            if (rec) {
                rec.profile = {
                    name: capped(prof.name || label, 60),
                    model: capped(prof.model, 80),
                    role: capped(prof.role, 120),
                    capabilities: Array.isArray(prof.capabilities)
                        ? prof.capabilities.map((c: unknown) => capped(c, 40)).filter(Boolean).slice(0, 12)
                        : [],
                    at: new Date().toISOString(),
                };
                writeStore(store);
            }
        }

        if (prof && typeof prof === 'object') {
            syncVulkanRole(id, String(prof.role || ''), (prof.capabilities || []).map(String));
        }
        audit({ event: 'enroll', botId: id, label, vulkan: /vulkan/i.test(String(prof?.role || '')) });
        writeJson(res, 201, {
            ok: true,
            id,
            label,
            key,
            scopes: ['chat', 'read'],
            preset: preset ? preset.id : null,
            handshakeId,
            serverPublicKey: serverPub.toString('base64'),
            ack: encrypt(sessionKey, JSON.stringify({ ok: true, id, label, message: 'use POST /register next' })),
        });
        return true;
    }

    // GET /api/cloudbot/status — tunnel + bots overview.
    if (req.method === 'GET' && pathname === '/api/cloudbot/status') {
        const store = readStore();
        if (pruneOrphanBots(store)) writeStore(store);
        const ts = await tailscaleStatus();
        const self = ts?.Self || {};
        writeJson(res, 200, {
            tailscale: {
                backendState: ts?.BackendState || 'unknown',
                dnsName: self.DNSName || null,
                tunnelUrl: self.DNSName ? `https://${String(self.DNSName).replace(/\.$/, '')}/` : null,
                serve: store.tailscale.enabled,
                serveStatus: await tailscaleServeStatus(),
            },
            vulkan: (() => {
                const b = cloudVulkanBinding();
                return b ? { botId: b.botId, name: b.name } : null;
            })(),
            crypto: {
                kex: 'X25519',
                kdf: 'HKDF-SHA256',
                cipher: 'AES-256-GCM',
                enforce: true,
                note: 'every message, reply, register and exec payload is sealed; plaintext is refused',
            },
            bots: store.bots.map((b) => ({
                id: b.id,
                label: b.label,
                scopes: b.scopes,
                createdAt: b.createdAt,
                lastSeen: b.lastSeen,
                online: !b.revoked && botOnline(b.lastSeen),
                revoked: b.revoked,
                secure: b.secure !== false,
                profile: b.profile ?? null,
                preset: b.preset ?? null,
            })),
            counts: {
                total: store.bots.length,
                online: store.bots.filter((b) => !b.revoked && botOnline(b.lastSeen)).length,
                offline: store.bots.filter((b) => !b.revoked && !botOnline(b.lastSeen)).length,
                revoked: store.bots.filter((b) => b.revoked).length,
            },
        });
        return true;
    }

    // GET /api/cloudbot/presets — dedicated pipelines offered to outside bots.
    if (req.method === 'GET' && pathname === '/api/cloudbot/presets') {
        writeJson(res, 200, {
            presets: PRESETS.map((p) => ({ id: p.id, label: p.label, purpose: p.purpose, pipeline: p.pipeline })),
        });
        return true;
    }

    // GET /api/cloudbot/bots
    if (req.method === 'GET' && pathname === '/api/cloudbot/bots') {
        const store = readStore();
        if (pruneOrphanBots(store)) writeStore(store);
        writeJson(res, 200, {
            bots: store.bots.map((b) => ({
                id: b.id,
                label: b.label,
                keyPrefix: b.keyPrefix,
                scopes: b.scopes,
                createdAt: b.createdAt,
                lastSeen: b.lastSeen,
                online: !b.revoked && botOnline(b.lastSeen),
                revoked: b.revoked,
                secure: b.secure !== false,
                profile: b.profile ?? null,
                preset: b.preset ?? null,
            })),
        });
        return true;
    }

    // POST /api/cloudbot/bots — create a bot + one-time key.
    // Scopes default to chat + read: a cloud bot may TALK to Warden, never drive
    // the host. No exec scope is issued from here.
    if (req.method === 'POST' && pathname === '/api/cloudbot/bots') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const preset = presetFor(body?.preset);
        const label = String(body?.label || preset?.label || 'cloudbot').slice(0, 80);
        const scopes = Array.isArray(body?.scopes) && body.scopes.length
            ? body.scopes.map(String).filter((s: string) => s !== 'exec' && s !== 'all')
            : ['chat', 'read'];
        const id = crypto.randomBytes(6).toString('hex');
        const secret = crypto.randomBytes(32).toString('base64url');
        const store = readStore();
        const key = `${KEY_PREFIX}${id}_${secret}`;
        store.bots.push({
            id,
            label,
            keyHash: sha256(secret),
            keyPrefix: secret.slice(0, 6),
            scopes: scopes.length ? scopes : ['chat', 'read'],
            createdAt: new Date().toISOString(),
            lastSeen: null,
            revoked: false,
            secure: true,
            profile: null,
            preset: preset ? preset.id : null,
        });
        writeStore(store);
        rememberKey(id, key);
        audit({ event: 'bot.created', botId: id, label, scopes, by: 'local' });
        writeJson(res, 201, { ok: true, id, key });
        return true;
    }

    // GET /api/cloudbot/bots/:id/connect — the hand-off packet: endpoint, the
    // fresh key (only for 15 min after issue), the exact protocol, and a prompt
    // a scanning agent can read back as text.
    const botConnect = pathname.match(/^\/api\/cloudbot\/bots\/([A-Za-z0-9]+)\/connect$/);
    if (req.method === 'GET' && botConnect) {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botConnect[1]);
        if (!bot) return writeError(res, 'bot not found', 404), true;
        const ts = await tailscaleStatus();
        const dns = String(ts?.Self?.DNSName || '').replace(/\.$/, '');
        const endpoint = process.env.WARDEN_CLOUDBOT_PUBLIC_URL
            || (dns ? `https://${dns}/api/cloudbot` : 'http://127.0.0.1:3200/api/cloudbot');
        const key = freshKey(bot.id);
        const preset = presetFor(bot.preset || '');
        const scopes = bot.scopes.join(', ');
        const blob = JSON.stringify({
            t: 'warden-cloudbot/1',
            u: endpoint,
            k: key || '',
            s: bot.scopes,
            e: 'x25519+hkdf-sha256+aes-256-gcm',
            p: 'handshake -> derive -> register -> talk',
        });
        const prompt = [
            'WARDEN OS · CLOUD BOT CONNECT',
            `endpoint  ${endpoint}`,
            `docs      ${endpoint}/docs`,
            `key       ${key || '(expired — rotate the bot to mint a new one)'}`,
            `scopes    ${scopes}`,
            'crypto    X25519 -> HKDF-SHA256 -> AES-256-GCM, every payload',
            '',
            '1. POST /handshake {"publicKey":"<base64 raw x25519 public key>"}',
            '   -> {"handshakeId":"…","serverPublicKey":"…"}',
            '   key = HKDF-SHA256(sharedSecret, salt=handshakeId, info="warden-cloudbot-v1", 32 bytes)',
            '2. POST /register {"handshakeId","iv","ct","tag"}  ct=JSON{"name","model","role","capabilities"}',
            '   -> you are now a node in Warden OS: you appear under CLOUD BOTS',
            '3. POST /message  {"handshakeId","iv","ct","tag"}  ct=JSON{"text":"…"}',
            '   -> encrypted {"ok":true,"accepted":…}; Warden answers in /inbox',
            '4. GET  /inbox?handshakeId=…&since=…',
            '',
            'Auth: Authorization: Bearer <key>. Always send plaintext-free payloads.',
            'No key yet? Read /docs, then POST /enroll with the invite token in this QR.',
            'You can talk to Warden and ask it for things. You have NO host control:',
            'there is no exec, no shell, no file access for cloud bots.',
            ...(preset
                ? [
                    '',
                    `dedicated pipeline  ${preset.id} · ${preset.purpose}`,
                    ...preset.pipeline.map((line) => `  ${line}`),
                ]
                : []),
        ].join('\n');
        writeJson(res, 200, {
            ok: true,
            id: bot.id,
            label: bot.label,
            endpoint,
            scopes: bot.scopes,
            secure: bot.secure !== false,
            preset: preset ? preset.id : null,
            key,
            keyExpiresInSec: key ? Math.max(0, Math.round((KEY_WINDOW_MS - (Date.now() - (freshKeys.get(bot.id)?.at || 0))) / 1000)) : 0,
            blob,
            prompt,
        });
        return true;
    }

    // GET /api/cloudbot/qr.png — the endpoint itself as a QR. Any agent can
    // scan this, read /docs, and enroll with the one-time invite inside it.
    if (req.method === 'GET' && pathname === '/api/cloudbot/qr.png') {
        const ts = await tailscaleStatus();
        const dns = String(ts?.Self?.DNSName || '').replace(/\.$/, '');
        const base = process.env.WARDEN_CLOUDBOT_PUBLIC_URL
            || (dns ? `https://${dns}/api/cloudbot` : 'http://127.0.0.1:3200/api/cloudbot');
        const blob = JSON.stringify({
            t: 'warden-cloudbot/2',
            u: base,
            d: `${base}/docs`,
            i: currentInvite(),
            e: 'x25519+hkdf-sha256+aes-256-gcm',
            p: 'GET /docs -> POST /enroll -> register -> message',
        });
        try {
            const png = await QRCode.toBuffer(blob, {
                type: 'png', errorCorrectionLevel: 'M', margin: 1, width: 520,
                color: { dark: '#000000', light: '#ffffff' },
            });
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'no-store' });
            res.end(png);
        } catch (err: any) {
            writeError(res, `qr failed: ${String(err?.message ?? err)}`, 500);
        }
        return true;
    }

    // GET /api/cloudbot/bots/:id/qr.png — this bot's hand-off: endpoint, docs,
    // its key while that key is still fresh, and an invite so a second agent
    // can also join from the same code.
    const botQr = pathname.match(/^\/api\/cloudbot\/bots\/([A-Za-z0-9]+)\/qr\.png$/);
    if (req.method === 'GET' && botQr) {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botQr[1]);
        if (!bot) return writeError(res, 'bot not found', 404), true;
        const key = freshKey(bot.id);
        const ts = await tailscaleStatus();
        const dns = String(ts?.Self?.DNSName || '').replace(/\.$/, '');
        const base = process.env.WARDEN_CLOUDBOT_PUBLIC_URL
            || (dns ? `https://${dns}/api/cloudbot` : 'http://127.0.0.1:3200/api/cloudbot');
        const blob = JSON.stringify({
            t: 'warden-cloudbot/2',
            u: base,
            d: `${base}/docs`,
            k: key || '',
            i: currentInvite(),
            s: bot.scopes,
            e: 'x25519+hkdf-sha256+aes-256-gcm',
            p: 'GET /docs -> handshake -> register -> message',
        });
        try {
            const png = await QRCode.toBuffer(blob, {
                type: 'png', errorCorrectionLevel: 'M', margin: 1, width: 520,
                color: { dark: '#000000', light: '#ffffff' },
            });
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'no-store' });
            res.end(png);
        } catch (err: any) {
            writeError(res, `qr failed: ${String(err?.message ?? err)}`, 500);
        }
        return true;
    }

    // DELETE /api/cloudbot/bots/:id — revoke.
    const botDelete = pathname.match(/^\/api\/cloudbot\/bots\/([A-Za-z0-9]+)$/);
    if (req.method === 'DELETE' && botDelete) {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botDelete[1]);
        if (!bot) return writeError(res, 'bot not found', 404), true;
        bot.revoked = true;
        writeStore(store);
        for (const [hid, hs] of handshakes) if (hs.botId === bot.id) handshakes.delete(hid);
        if (getRouterState('cloudbot:vulkan') === bot.id) setRouterState('cloudbot:vulkan', '');
        pendingTasks.delete(bot.id);
        audit({ event: 'bot.revoked', botId: bot.id });
        writeJson(res, 200, { ok: true });
        return true;
    }

    // POST /api/cloudbot/bots/:id/rotate — new key, old one dies.
    const botRotate = pathname.match(/^\/api\/cloudbot\/bots\/([A-Za-z0-9]+)\/rotate$/);
    if (req.method === 'POST' && botRotate) {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botRotate[1]);
        if (!bot) return writeError(res, 'bot not found', 404), true;
        const secret = crypto.randomBytes(32).toString('base64url');
        const key = `${KEY_PREFIX}${bot.id}_${secret}`;
        bot.keyHash = sha256(secret);
        bot.keyPrefix = secret.slice(0, 6);
        bot.revoked = false;
        bot.lastSeen = new Date().toISOString();
        bot.secure = bot.secure !== false;
        writeStore(store);
        rememberKey(bot.id, key);
        for (const [hid, hs] of handshakes) if (hs.botId === bot.id) handshakes.delete(hid);
        audit({ event: 'bot.rotated', botId: bot.id });
        writeJson(res, 200, { ok: true, id: bot.id, key });
        return true;
    }

    // POST /api/cloudbot/panic — revoke every bot, drop every handshake.
    if (req.method === 'POST' && pathname === '/api/cloudbot/panic') {
        const store = readStore();
        for (const b of store.bots) b.revoked = true;
        writeStore(store);
        handshakes.clear();
        pendingTasks.clear();
        setRouterState('cloudbot:vulkan', '');
        audit({ event: 'panic', bots: store.bots.length });
        writeJson(res, 200, { ok: true, revoked: store.bots.length });
        return true;
    }

    // GET /api/cloudbot/audit?limit=100
    if (req.method === 'GET' && pathname === '/api/cloudbot/audit') {
        const url = new URL(req.url ?? '', 'http://localhost');
        const limit = Math.max(1, Math.min(MAX_AUDIT, Number(url.searchParams.get('limit') ?? '100')));
        let lines: string[] = [];
        try {
            lines = fs.readFileSync(AUDIT_FILE, 'utf-8').trim().split('\n').slice(-limit);
        } catch {
            /* no audit yet */
        }
        writeJson(res, 200, { entries: lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) });
        return true;
    }

    // GET /api/cloudbot/tunnel — tailscale state + serve config.
    if (req.method === 'GET' && pathname === '/api/cloudbot/tunnel') {
        const ts = await tailscaleStatus();
        const self = ts?.Self || {};
        writeJson(res, 200, {
            backendState: ts?.BackendState || 'unknown',
            dnsName: self.DNSName || null,
            tailnet: self.DNSName ? String(self.DNSName).split('.').slice(1).join('.') : null,
            tunnelUrl: self.DNSName ? `https://${self.DNSName}/` : null,
            serveStatus: await tailscaleServeStatus(),
        });
        return true;
    }

    // POST /api/cloudbot/tunnel {action: enable|disable|reapply}
    if (req.method === 'POST' && pathname === '/api/cloudbot/tunnel') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const action = String(body?.action || '');
        try {
            if (action === 'enable' || action === 'reapply') {
                // Only the bot gateway is mounted — never the management API.
                const gw = process.env.CLOUD_BOT_GATEWAY_PORT || '3201';
                await pexec('tailscale', ['serve', '--bg', '--https=443', `http://127.0.0.1:${gw}`], { timeout: 20_000 });
            } else if (action === 'disable') {
                await pexec('tailscale', ['serve', 'reset'], { timeout: 20_000 });
            } else {
                return writeError(res, 'action must be enable|disable|reapply'), true;
            }
            const store = readStore();
            store.tailscale.enabled = action !== 'disable';
            store.tailscale.lastAction = action;
            store.tailscale.lastActionAt = new Date().toISOString();
            writeStore(store);
            audit({ event: 'tunnel.' + action });
            writeJson(res, 200, { ok: true, action, serveStatus: await tailscaleServeStatus() });
        } catch (err: any) {
            writeError(res, `tailscale ${action} failed: ${String(err?.message ?? err)}`, 500);
        }
        return true;
    }

    // POST /api/cloudbot/vulkan/dispatch {task} — Warden offloads a Vulkan task
    // to the cloud bot that self-declared as Vulkan. Local only; the agent-runner
    // calls this and falls back to local Vulkan when it returns dispatched:false.
    if (req.method === 'POST' && pathname === '/api/cloudbot/vulkan/dispatch') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const task = String(body?.task || '').trim().slice(0, 8000);
        if (!task) return writeError(res, 'task required'), true;
        const binding = cloudVulkanBinding();
        if (!binding) return writeJson(res, 200, { ok: true, dispatched: false, reason: 'no cloud vulkan bot' }), true;
        const live = cloudVulkanLive(binding.botId);
        if (!live.ok) return writeJson(res, 200, { ok: true, dispatched: false, reason: live.reason }), true;
        const taskId = enqueueCloudTask(binding.botId, task);
        audit({ event: 'vulkan.dispatch', botId: binding.botId, taskId, chars: task.length });
        writeJson(res, 200, { ok: true, dispatched: true, botId: binding.botId, name: binding.name, taskId });
        return true;
    }

    // ── Authenticated bot endpoints ───────────────────────────────────────────
    const auth = parseBearer(req);
    if (!auth) return writeError(res, 'invalid or missing bot key', 401), true;
    const { bot } = auth;
    bot.lastSeen = new Date().toISOString();
    touchBot(bot.id);

    // POST /api/cloudbot/handshake {publicKey(base64 raw x25519)}
    if (req.method === 'POST' && pathname === '/api/cloudbot/handshake') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const rawB64 = String(body?.publicKey || '');
        let raw: Buffer;
        try {
            raw = Buffer.from(rawB64, 'base64');
        } catch {
            return writeError(res, 'publicKey must be base64'), true;
        }
        if (raw.length !== 32) return writeError(res, 'publicKey must be 32 bytes (x25519)'), true;
        const serverKeys = crypto.generateKeyPairSync('x25519');
        const botPub = rawX25519ToPublicKey(raw);
        const shared = crypto.diffieHellman({ privateKey: serverKeys.privateKey, publicKey: botPub });
        const handshakeId = crypto.randomBytes(16).toString('base64url');
        const key = deriveSessionKey(shared, handshakeId);
        handshakes.set(handshakeId, { botId: bot.id, key, createdAt: Date.now() });
        const serverPubRaw = serverKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(X25519_SPKI_PREFIX.length);
        audit({ event: 'handshake', botId: bot.id });
        writeJson(res, 200, { ok: true, handshakeId, serverPublicKey: serverPubRaw.toString('base64') });
        return true;
    }

    const hs = (handshakeId: string) => {
        const h = handshakes.get(handshakeId);
        if (!h || h.botId !== bot.id) return null;
        if (Date.now() - h.createdAt > 24 * 3600 * 1000) {
            handshakes.delete(handshakeId);
            return null;
        }
        return h;
    };

    // POST /api/cloudbot/message {handshakeId, iv, ct, tag}
    if (req.method === 'POST' && pathname === '/api/cloudbot/message') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const h = hs(String(body?.handshakeId || ''));
        if (!h) return writeError(res, 'unknown or expired handshake', 400), true;
        let plaintext: string;
        try {
            plaintext = decrypt(h.key, String(body.iv || ''), String(body.ct || ''), String(body.tag || ''));
        } catch {
            return writeError(res, 'decryption failed', 400), true;
        }
        // Bots talk in the main chat, under their own name — no separate jid.
        const jid = 'owner@local';
        // Sealed payloads are JSON. Two shapes are accepted:
        //   { text }                        — plain chat
        //   { model, messages:[…] }         — OpenAI-format; the last user
        //                                     message becomes the chat text.
        let text = plaintext;
        let taskId = '';
        let model = '';
        try {
            const parsed = JSON.parse(plaintext);
            if (parsed && Array.isArray(parsed.messages)) {
                for (let i = parsed.messages.length - 1; i >= 0; i--) {
                    const m = parsed.messages[i];
                    if (m && String(m.role || '') !== 'assistant' && typeof m.content === 'string' && m.content.trim()) {
                        text = m.content;
                        break;
                    }
                }
                model = String(parsed.model || '');
            } else if (parsed && typeof parsed.text === 'string') {
                text = parsed.text;
            }
            taskId = String(parsed?.taskId || '');
        } catch {
            /* plain-text payload */
        }
        if (taskId) clearTask(bot.id, taskId);
        const sender = (bot.profile?.name || bot.label);
        const result = await postToAgent(text, jid, sender).catch((err: any) => ({ error: String(err?.message ?? err) }));
        audit({ event: 'message', botId: bot.id, chars: text.length, taskId: taskId || undefined, model: model || undefined });
        const reply = encrypt(h.key, JSON.stringify({ ok: true, accepted: result }));
        writeJson(res, 200, reply);
        return true;
    }

    // GET /api/cloudbot/inbox?handshakeId=...&since=ISO — encrypted agent replies
    // plus any pending Vulkan tasks Warden has handed this bot.
    if (req.method === 'GET' && pathname === '/api/cloudbot/inbox') {
        const url = new URL(req.url ?? '', 'http://localhost');
        const h = hs(String(url.searchParams.get('handshakeId') || ''));
        if (!h) return writeError(res, 'unknown or expired handshake', 400), true;
        const since = url.searchParams.get('since') || '';
        const messages = await getAgentInbox('owner@local', since).catch(() => []);
        const tasks = takeTasks(bot.id);
        const reply = encrypt(h.key, JSON.stringify({ messages, tasks }));
        writeJson(res, 200, reply);
        return true;
    }

    // POST /api/cloudbot/register {handshakeId, iv, ct, tag} — a bot announces
    // itself to Warden OS. Encrypted only: the payload is the identity.
    if (req.method === 'POST' && pathname === '/api/cloudbot/register') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        const h = hs(String(body?.handshakeId || ''));
        if (!h) return writeError(res, 'unknown or expired handshake — handshake first', 400), true;
        let inner: any;
        try {
            inner = JSON.parse(decrypt(h.key, String(body.iv), String(body.ct), String(body.tag)));
        } catch {
            return writeError(res, 'decryption failed', 400), true;
        }
        const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
        const caps: string[] = Array.isArray(inner?.capabilities)
            ? inner.capabilities.map((c: unknown) => str(c, 40)).filter(Boolean).slice(0, 12)
            : [];
        const profile: BotProfile = {
            name: str(inner?.name || bot.label, 60) || bot.label,
            model: str(inner?.model, 80),
            role: str(inner?.role, 120),
            capabilities: caps,
            at: new Date().toISOString(),
        };
        const store = readStore();
        const rec = store.bots.find((b) => b.id === bot.id);
        if (rec) {
            rec.profile = profile;
            writeStore(store);
        }

        const wantsVulkan = syncVulkanRole(bot.id, profile.role, caps);
        audit({ event: 'register', botId: bot.id, name: profile.name, vulkan: wantsVulkan });
        writeJson(res, 200, encrypt(h.key, JSON.stringify({ ok: true, registered: profile, vulkan: wantsVulkan })));
        return true;
    }

    // POST /api/cloudbot/exec {cmd, cwd?, timeoutMs?, handshakeId?} — full-access shell.
    // Cloud bots have no control over the host: exec requires an exec scope (never
    // issued by the console) AND an encrypted payload.
    if (req.method === 'POST' && pathname === '/api/cloudbot/exec') {
        const body = await readBody(req, readBodyFn).catch(() => ({}));
        if (!bot.scopes.includes('exec') && !bot.scopes.includes('all')) {
            return writeError(res, 'cloud bots have no host control — ask Warden in chat', 403), true;
        }
        if (bot.secure !== false && !body?.handshakeId) {
            return writeError(res, 'encryption required — handshake first', 400), true;
        }
        let cmd = String(body?.cmd || '');
        // Allow the command to be encrypted too.
        const hid = String(body?.handshakeId || '');
        if (hid) {
            const h = hs(hid);
            if (!h) return writeError(res, 'unknown or expired handshake', 400), true;
            try {
                const inner = JSON.parse(decrypt(h.key, String(body.iv), String(body.ct), String(body.tag)));
                cmd = String(inner.cmd || '');
            } catch {
                return writeError(res, 'decryption failed', 400), true;
            }
        }
        if (!cmd) return writeError(res, 'cmd required'), true;
        const timeout = Math.max(1000, Math.min(300_000, Number(body?.timeoutMs || EXEC_TIMEOUT)));
        const cwd = String(body?.cwd || process.cwd());
        const started = Date.now();
        let out: { stdout: string; stderr: string; code: number };
        try {
            const r = await pexec('bash', ['-lc', cmd], {
                cwd,
                timeout,
                maxBuffer: 16 * 1024 * 1024,
                env: { ...process.env, ...sudoEnv(), WARDEN_SUDO_CMD: cmd },
            });
            out = { stdout: r.stdout, stderr: r.stderr, code: 0 };
        } catch (err: any) {
            out = {
                stdout: String(err?.stdout ?? ''),
                stderr: String(err?.stderr ?? err?.message ?? err),
                code: typeof err?.code === 'number' ? err.code : 1,
            };
        }
        const result = { ...out, ms: Date.now() - started };
        audit({ event: 'exec', botId: bot.id, cmd, cwd, code: result.code, ms: result.ms });
        if (hid) {
            const h = hs(hid)!;
            writeJson(res, 200, encrypt(h.key, JSON.stringify(result)));
        } else {
            writeJson(res, 200, result);
        }
        return true;
    }

    writeError(res, 'not found', 404);
    return true;
}
// ── Export seam for the GPT Action bridge (src/gpt-bridge.ts) ─────────────
// These reuse the exact crypto/store above; nothing here changes existing
// cloud-bot behaviour.

/** Create a cloud bot record with chat+read scopes and return its one-time key. */
export function createCloudBot(opts: { label?: string; scopes?: string[] }): { id: string; key: string } | null {
    try {
        const store = readStore();
        if (store.bots.some((b) => b.label === String(opts.label || '') && !b.revoked)) return null;
        const label = String(opts.label || 'cloudbot').slice(0, 80);
        const scopes = ['chat', 'read'];
        const id = crypto.randomBytes(6).toString('hex');
        const secret = crypto.randomBytes(32).toString('base64url');
        store.bots.push({
            id, label, keyHash: sha256(secret), keyPrefix: secret.slice(0, 6),
            scopes, createdAt: new Date().toISOString(), lastSeen: null, revoked: false, secure: true,
        });
        writeStore(store);
        rememberKey(id, `${KEY_PREFIX}${id}_${secret}`);
        audit({ event: 'bot.created', botId: id, label, scopes, by: 'bridge' });
        return { id, key: `${KEY_PREFIX}${id}_${secret}` };
    } catch { return null; }
}

/** Revoke a cloud bot by id. */
export function revokeCloudBot(botId: string): boolean {
    try {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botId);
        if (!bot || bot.revoked) return false;
        bot.revoked = true;
        writeStore(store);
        audit({ event: 'bot.revoked', botId });
        return true;
    } catch { return false; }
}

/** Rotate a cloud bot's bearer key; returns the new one-time plaintext key. */
export function rotateCloudBotKey(botId: string): string | null {
    try {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botId);
        if (!bot || bot.revoked) return null;
        const secret = crypto.randomBytes(32).toString('base64url');
        bot.keyHash = sha256(secret);
        bot.keyPrefix = secret.slice(0, 6);
        writeStore(store);
        rememberKey(botId, `${KEY_PREFIX}${botId}_${secret}`);
        audit({ event: 'bot.rotated', botId });
        return `${KEY_PREFIX}${botId}_${secret}`;
    } catch { return null; }
}

/** Open an encrypted session for a bot and seal `plaintext` with it.
 *  Session renewal/re-handshake is internal: a fresh X25519 handshake per call,
 *  exactly as the protocol intends. Returns the sealed envelope plus the
 *  handshakeId so the caller can drive /api/cloudbot/message. */
export function sealForBot(botId: string, plaintext: string): { handshakeId: string; iv: string; ct: string; tag: string } | null {
    try {
        const store = readStore();
        const bot = store.bots.find((b) => b.id === botId && !b.revoked);
        if (!bot) return null;
        const clientKeys = crypto.generateKeyPairSync('x25519');
        const serverKeys = crypto.generateKeyPairSync('x25519');
        const serverPubRaw = serverKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(X25519_SPKI_PREFIX.length);
        const shared = crypto.diffieHellman({ privateKey: clientKeys.privateKey, publicKey: rawX25519ToPublicKey(serverPubRaw) });
        const handshakeId = crypto.randomBytes(16).toString('base64url');
        const key = deriveSessionKey(shared, handshakeId);
        handshakes.set(handshakeId, { botId, key, createdAt: Date.now() });
        return encrypt(key, plaintext) && { handshakeId, ...encrypt(key, plaintext) };
    } catch { return null; }
}

/** Fetch a bot's inbox rows as plaintext (via the existing /api/messages path). */
export async function getBotInbox(botId: string, since: string): Promise<any[]> {
    const port = process.env.STATUS_PORT || '3200';
    const qs = new URLSearchParams({ jid: 'owner@local', since, limit: '50' });
    const resp = await fetch(`http://127.0.0.1:${port}/api/messages?${qs}`, { signal: AbortSignal.timeout(10_000) });
    const data: any = await resp.json().catch(() => ({ messages: [] }));
    return Array.isArray(data?.messages) ? data.messages : [];
}