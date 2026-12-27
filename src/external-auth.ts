/**
 * External agent authentication for Warden's control API.
 *
 * Application-level bearer-token auth for the external messaging/task surface
 * (/api/ext/*). Tokens are 256-bit cryptographically random strings, stored
 * with mode 0600 under data/external-auth/tokens.json — never in chat, never
 * committed (data/ is gitignored). Local loopback/LAN callers on the existing
 * /api/messages and /api/tasks routes keep working unauthenticated; only the
 * external surface requires the bearer.
 *
 * Also provides: per-token rate limiting, audit logging of every external
 * request, and token revocation.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DATA_DIR } from './config.js';
import { logger } from './logger.js';

const AUTH_DIR = path.join(DATA_DIR, 'external-auth');
const TOKENS_FILE = path.join(AUTH_DIR, 'tokens.json');
const AUDIT_FILE = path.join(AUTH_DIR, 'audit.jsonl');

export interface ExtTokenRecord {
  tokenHash: string; // sha256 of the token — plaintext is never stored
  label: string;
  createdAt: string;
  revokedAt?: string;
}

interface TokenStore {
  tokens: ExtTokenRecord[];
}

function ensureDir(): void {
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
}

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function loadStore(): TokenStore {
  try {
    return JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
  } catch {
    return { tokens: [] };
  }
}

function saveStore(store: TokenStore): void {
  ensureDir();
  fs.writeFileSync(TOKENS_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
  try { fs.chmodSync(TOKENS_FILE, 0o600); } catch { /* best effort */ }
}

/** Mint a new 256-bit bearer token. Returns the PLAINTEXT once — it is only
 *  ever persisted as a sha256 hash. */
export function mintExternalToken(label = 'default'): string {
  const token = `warden_ext_${crypto.randomBytes(32).toString('hex')}`; // 64 hex chars = 256 bits
  const store = loadStore();
  store.tokens.push({
    tokenHash: sha256(token),
    label,
    createdAt: new Date().toISOString(),
  });
  saveStore(store);
  logger.info({ label }, 'external auth token minted');
  return token;
}

/** Revoke a token by plaintext value or hash. Returns true if revoked. */
export function revokeExternalToken(tokenOrHash: string): boolean {
  const store = loadStore();
  let hit = false;
  for (const t of store.tokens) {
    if (t.tokenHash === tokenOrHash || sha256(tokenOrHash) === t.tokenHash) {
      if (!t.revokedAt) {
        t.revokedAt = new Date().toISOString();
        hit = true;
      }
    }
  }
  if (hit) saveStore(store);
  return hit;
}

/** List non-revoked token metadata (no plaintext). */
export function listExternalTokens(): ExtTokenRecord[] {
  return loadStore().tokens.filter((t) => !t.revokedAt);
}

/** Validate a bearer token. Returns the record if valid, null otherwise. */
export function validateExternalToken(token: string): ExtTokenRecord | null {
  const store = loadStore();
  const h = sha256(token);
  return store.tokens.find((t) => t.tokenHash === h && !t.revokedAt) || null;
}

/** Ensure at least one active token exists (auto-mints on first boot). */
export function ensureExternalToken(): void {
  if (listExternalTokens().length === 0) mintExternalToken('bootstrap');
}

// ---------------------------------------------------------------------------
// Rate limiting — per token, sliding window.
// ---------------------------------------------------------------------------
const RATE_LIMIT = parseInt(process.env.EXTERNAL_RATE_LIMIT || '60', 10); // requests…
const RATE_WINDOW_MS = parseInt(process.env.EXTERNAL_RATE_WINDOW_MS || '60000', 10); // …per minute
const rateBuckets = new Map<string, number[]>();

/** Returns true if the request is allowed. */
export function externalRateLimit(tokenHash: string): boolean {
  const now = Date.now();
  const arr = (rateBuckets.get(tokenHash) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_LIMIT) {
    rateBuckets.set(tokenHash, arr);
    return false;
  }
  arr.push(now);
  rateBuckets.set(tokenHash, arr);
  return true;
}

// ---------------------------------------------------------------------------
// Audit log — every external request lands here (append-only JSONL).
// ---------------------------------------------------------------------------
export function auditExternal(entry: Record<string, unknown>): void {
  try {
    ensureDir();
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (err: any) {
    logger.warn({ err }, 'external audit write failed');
  }
}

export function readExternalAudit(limit = 100): unknown[] {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** Extract the bearer token from an incoming request. */
export function extractBearer(req: import('http').IncomingMessage): string | null {
  const h = req.headers['authorization'];
  if (typeof h === 'string') {
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  const alt = req.headers['x-warden-token'];
  if (typeof alt === 'string' && alt.trim()) return alt.trim();
  return null;
}

export const externalAuthPaths = { TOKENS_FILE, AUDIT_FILE };