import crypto from 'crypto';
import { execSync, spawn, spawnSync } from 'child_process';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CronExpressionParser } from 'cron-parser';
import QRCode from 'qrcode';
import { readEnvFile } from './env.js';
import { processImage } from './image.js';
import { askVision, toVisionImageBuffer } from './camera.js';

// Local image generation (dashboard tab). No defaults: the prompt is exactly
// what the user types, plus any optional scene/aesthetic/location they add.
function composeImagegenPrompt(input: any): string {
    return [input?.prompt, input?.scene, input?.aesthetic, input?.location]
        .map((v: any) => String(v || '').trim())
        .filter(Boolean)
        .join(', ');
}

import { logger } from './logger.js';
import { clearChatLock, getChatLock, setChatLock } from './chat-lock.js';
import { transcribeLocal } from './transcription.js';
import { killCurrentAgent, cancelCurrentTurn, getLiveStatus, getLiveJobs, getLiveSyncJobs, getProgressHistory } from './agent-spawn.js';
import {
  syncAgentCtxEnv, runFriendTurn, runColab, getColabStatus, resumeTaskmasterPlanning, kickTaskmasterPlanningIfIdle,
  isTaskmasterV2Enabled, getTaskmasterModelStatus, refreshTaskmasterModelStatus, getTaskmasterWaiting,
} from './index.js';
import { parseRelativeDuration } from './task-scheduler.js';
import { handleBrowserMcp, startBrowserGate } from './browser-mcp-gate.js';
import { handleMcpCloudbotGateway } from './mcp-cloudbot-gateway.js';
import { handleFriendsRequest, setHumanPresence, myHostname } from './friends.js';
import { handleBotnetMcp } from './botnet-mcp.js';
import {
  validateExternalToken,
  extractBearer,
  externalRateLimit,
  auditExternal,
  readExternalAudit,
  listExternalTokens,
  mintExternalToken,
  revokeExternalToken,
} from './external-auth.js';
import { propagateOpsModel } from './ops-model.js';
import { loadMemoryTree, runMemoryClassification, treeActivity, memoryTreeRunning, noteTreeActivity, filedTreeFacts, maybeBackfillTreeFacts, scanConfig, setScanConfig, requestScanAbort } from './memory-tree.js';
import {
  ASSISTANT_NAME,
  DEFAULT_MODEL_MODE,
  IDLE_TIMEOUT,
  LOCAL_ASSISTANT_NAME,
  DATA_DIR,
  GROUPS_DIR,
  OLLAMA_CHAT_MODEL,
  OLLAMA_URL,
  STORE_DIR,
  TIMEZONE,
  CLOUD_MODELS,
  isCustomApiAllowed,
  WORKSPACE_ROOT,
} from './config.js';
import { readGoalHeartbeatConfig, writeGoalHeartbeatConfig, type GoalHeartbeatConfig } from './goal-heartbeat.js';
import { syncTaskLoopTask, getTaskLoopStatus, ensureTaskLoopTask, stopTaskLoop } from './task-loop.js';
import { isCloudModel, getCloudWorkersLimit } from './task-cloud-capacity.js';
import { getDeepResearchStatus, startDeepResearch, resetDeepResearchStatus } from './deep-research.js';
import { normalizeTaskStatus, verifyTaskCompletion } from './work-task-gate.js';
import { parseDefinitionOfDone } from './definition-of-done.js';

function normalizeDodBody(body: Record<string, any>): { ok: boolean; error?: string; value?: string } {
  const raw = body.definition_of_done !== undefined ? body.definition_of_done : body.definitionOfDone;
  if (raw === undefined) return { ok: true };
  if (raw === null || (typeof raw === 'string' && !raw.trim()) || (Array.isArray(raw) && raw.length === 0)) {
    return { ok: true, value: '' };
  }
  const parsed = parseDefinitionOfDone(raw);
  if (!parsed.ok) return { ok: false, error: `invalid definition_of_done: ${parsed.error}` };
  return { ok: true, value: parsed.json };
}
import { ollamaIsAvailable } from './ollama-client.js';
import { ollamaModelSupportsThinking } from './ollama-native.js';
import {
  Channel,
  NewMessage,
  ScheduledTask,
  OWNER_JID,
} from './types.js';
import type { RegisteredGroup } from './group-folder.js';
import {
  addMcpServer,
  loadMcpServers,
  removeMcpServer,
  setMcpServerEnabled,
} from './mcp-registry.js';
import {
  createTask,
  createUserTask,
  getAllChats,
  getAllTasks,
  deleteTask,
  deleteUserTask,
  getLastBotMessageTimestamp,
  getBotMessagesSince,
  getDueUserTasks,
  getMessagesSince,
  getRecentMessages,
  getTaskById,
  getUserTasks,
  markTaskRun,
  searchMessages,
  searchTasks,
  storeChatMetadata,
  updateTask,
  updateUserTask,
  getRouterState,
  readDefaultApps,
  readPinnedTools,
  DEFAULT_APP_CAPABILITIES,
  setRouterState,
  createEmailAccount,
  getEmailAccounts,
  getEmailAccount,
  updateEmailAccount,
  deleteEmailAccount,
  createEmailDraft,
  getEmailDraftsByAccount,
  deleteEmailDraft,
  insertNotification,
  getNotifications,
  getNotificationsForUsers,
  getUnreadNotificationCount,
  markAllNotificationsRead,
  markNotificationRead,
  clearAllNotifications,
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
  listCalendarEvents,
  getCalendarEvent,
  getUserAlarms,
  createAlarm,
  updateAlarm,
  deleteAlarm as deleteAlarmDb,
  getDueAlarms,
  markAlarmFired,
  snoozeAlarm as snoozeAlarmDb,
  disableOneTimeAlarm,
  getProjectsForUser,
  getProjectsByGroup,
  getAllProjects,
  getArchivedProjectsForUser,
  getArchivedProjectsByGroup,
  getProject,
  createProject,
  updateProject,
  archiveProject,
  restoreProject,
  completeProject,
  deleteProject,
  PERSONAL_PROJECT_ID,
  getProjectFinancials,
  updateProjectFinancials,
  getProjectDeliverables,
  addProjectDeliverable,
  toggleDeliverable,
  deleteDeliverable,
  updateDeliverable,
  getProjectBlockers,
  addProjectBlocker,
  deleteBlocker,
  getProjectPriorities,
  addProjectPriority,
  deleteProjectPriority,
  getTimesheetEntries,
  addTimesheetEntry,
  deleteTimesheetEntry,
  getTimesheetSummary,
  updateTimesheetEntry,
  getActiveTimers,
  getWorkTasks,
  getWorkTask,
  getActivePlan,
  setActivePlan,
  resolveProjectId,
  updateProject as updateProjectDb,
  createWorkTask,
  updateWorkTask,
  deleteWorkTask as deleteWorkTaskDb,
  startTimer,
  stopTimer,
  deleteTimer,
  addUserApiKey,
  getUserApiKeys,
  updateUserApiKey,
  deleteUserApiKey,
  getAllUserApiKeys,
  getUserApiUsage,
  getUserApiUsageSummary,
  getGlobalApiUsage,
  getOAuthAccountsByUser,
  updateOAuthAccount as updateOAuthAccountDb,
  getAdminCustomApis,
  getAdminCustomApi,
  createAdminCustomApi,
  updateAdminCustomApi,
  deleteAdminCustomApi,
  deleteSession,
  getCompanies,
  getCompany,
  createCompany,
  updateCompany,
  deleteCompany,
  getUserChannelConnections,
  getUserChannelConnection,
  upsertUserChannelConnection,
  deleteUserChannelConnection,
  updateUserChannelStatus,
  createPasswordResetToken,
  getPasswordResetToken,
  deletePasswordResetToken,
  getUserByEmail,
} from './db.js';
import { getDb, getSatelliteIp, clearChatMessages } from './db.js';
import { getDraft, createDraft, applyOwnerAnswer } from './taskmaster-scaffold.js';
import { ensureDesignDraft, getDesignDraft, saveDesignDraft } from './taskmaster-design.js';
import { getPublishedDesign, getPublishedAssignments } from './taskmaster-store.js';
import { AgentSessionStore } from './agent-session-store.js';
import { encryptApiKey } from './encryption.js';
import { WebSocketServer, WebSocket } from 'ws';
import { spawnPty, nodePtyIsAvailable, type PtySession } from './pty-server.js';
const opencodePtyState: { pty: PtySession | null; buf: Buffer; clients: Set<any> } = {
  pty: null,
  buf: Buffer.alloc(0),
  clients: new Set(),
};

function ensureOpencodePty(): PtySession {
  if (opencodePtyState.pty) return opencodePtyState.pty;
  if (!nodePtyIsAvailable()) throw new Error('node-pty unavailable');
  let svcUrl = 'http://127.0.0.1:49374';
  try {
    const out = execSync('opencode service status', { encoding: 'utf8', timeout: 5000 }).trim();
    const first = out.split('\n')[0].trim();
    if (first.startsWith('http')) svcUrl = first;
  } catch {
    /* fall back to default local port */
  }
  let dashSession = '';
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'opencode-dash.json'), 'utf-8'));
    if (raw && typeof raw.id === 'string') dashSession = raw.id;
  } catch {
    /* no session yet */
  }
  const p = spawnPty({
    cols: 140,
    rows: 42,
    cwd: process.env.HOME || '/home/dominic',
    command: 'opencode',
    args: dashSession ? ['--session', dashSession] : [],
  });
  opencodePtyState.pty = p;
  p.onOutput((buf: Buffer) => {
    opencodePtyState.buf = Buffer.concat([opencodePtyState.buf, buf]);
    if (opencodePtyState.buf.length > 1024 * 1024) {
      opencodePtyState.buf = opencodePtyState.buf.subarray(opencodePtyState.buf.length - 1024 * 1024);
    }
    for (const ws of opencodePtyState.clients) {
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'output', data: buf.toString('base64') }));
        }
      } catch {
        /* client gone */
      }
    }
  });
  p.wait().then(() => {
    if (opencodePtyState.pty === p) opencodePtyState.pty = null;
  }).catch(() => {});
  return p;
}

import { handleMobileRequest, initMobile } from './mobile.js';
import { handleSysRequest } from './sysview.js';
import { handleServicesRequest } from './services.js';
import { handleVideogenRequest } from './videogen.js';
import {
  CT_BLOCKED_ERROR,
  isVisualPipelineBusy,
  isVisualsBlocked,
  reloadStrata,
  setVisualPipelineBusy,
  stopStrata,
  strataResident,
} from './visual-pipeline.js';
import { handleCloudbotRequest } from './cloudbot.js';
import { handleGptBridgeRequest } from './gpt-bridge.js';
import { handleAgentsRequest } from './agents.js';
import { startBcaiBridge, cancelBcaiPlanGate, isBcaiPlanGateActive, isBcaiPlanGateVeto, vetoBcaiPlanGate } from './openai-bridge.js';
import { handleSudoRequest } from './sudo-broker.js';
import { handleDesktopStateRequest } from './desktop-state.js';
import { handleVoiceRequest as handleVoiceLevelRequest } from './voice.js';
import { handleAutomationsRequest } from './automations.js';
import { handleOpencodeRequest } from './opencode-console.js';
import { handleTelemetryRequest } from './telemetry.js';
import { handleGenerationRequest } from './telemetry.js';
import { handleModelsRequest } from './telemetry.js';

// Quick HTTP probe — confirms a local service is actually serving.
function probeLocalPort(port: number, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, timeout: 800 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}
import { fetchEmails, sendEmail, testConnection } from './email.js';
import { addTrainingFlag, listTrainingFlags } from './training-flags.js';
import { detectTrainingCapability } from './training-capability.js';

const STATUS_PORT = parseInt(process.env.STATUS_PORT || '3200', 10);

interface StatusDeps {
  // GroupQueue is gone; queue is kept as a no-op stub slot for compatibility.
  // Methods called on it (getStatus/closeStdin/stopGroup) are inert.
  queue: {
    getStatus(): any;
    closeStdin(_jid: string): void;
    stopGroup(_jid: string): boolean;
    [k: string]: any;
  };
  channels: Channel[];
  registeredGroups: () => Record<string, RegisteredGroup>;
  startedAt: number;
  getActiveConversationId?: () => string;
  getMessagesForDashboard: (
    chatJid: string,
    since: string,
    limit?: number,
    idea?: string,
    conversationId?: string,
  ) => NewMessage[];
  getAllTasks: () => ScheduledTask[];
  storeMessage: (msg: NewMessage) => void;
  sendChannelMessage: (jid: string, text: string, senderName?: string) => Promise<void>;
  advanceCursor: (jid: string, timestamp: string) => void;
  clearSessions?: (folder: string) => void;
  reconnectChannel?: (type: string) => Promise<boolean>;
  createUserWhatsApp?: (userId: string, authDir: string) => Promise<Channel>;
  // Manual digest trigger: runs the iris-digest-<span> task through the same
  // grounded runTask path as the cron (buildDigestContext: real calendar,
  // tasks, bio, weather, notes). Wired in src/index.ts.
  triggerDigest?: (span: string, manual?: boolean) => Promise<{ ok: boolean; error?: string }>;
  // Actionable extraction now runs as part of Iris's hourly digest (see
  // createActionableItems in src/index.ts, called from digest_complete). There
  // is no separate scan agent. The inbox + confirm + autoAccept toggle below
  // still serve the Ops Inbox of unconfirmed rows.
  getScanInbox?: () => any;
  confirmScanItem?: (kind: 'task' | 'event', id: string) => { ok: boolean; error?: string; result_id?: string };
  setScanConfig?: (cfg: { autoAccept?: boolean }) => void;
  getDigestConfig?: () => { hourly: { talk: boolean }; daily: { talk: boolean }; weekly: { talk: boolean } };
  setDigestConfig?: (cfg: { hourly?: { talk?: boolean }; daily?: { talk?: boolean }; weekly?: { talk?: boolean } }) => void;
}

let deps: StatusDeps;

const sseClients = new Map<string, http.ServerResponse[]>();

// Notification queue for polling fallback (SSE may fail behind some HTTP/3 proxies)
const notifQueue = new Map<string, Array<{ payload: string; ts: number }>>();
const NOTIF_QUEUE_MAX = 200;
const NOTIF_QUEUE_TTL = 300_000; // 5 minutes — long enough to survive brief disconnects

// In-memory thinking buffer per chatJid — last 50 words from stderr thinking tokens
const thinkingBuffer = new Map<string, string[]>();

export function getThinkingText(chatJid: string): string {
  return (thinkingBuffer.get(chatJid) || []).join(' ');
}

export function clearThinking(chatJid: string): void {
  thinkingBuffer.delete(chatJid);
}

export function pushActivityLine(userId: string, line: string, chatJid: string): void {
  const payload = JSON.stringify({ type: 'agent_activity', line, from: chatJid, conversation_id: deps?.getActiveConversationId?.() || 'main' });
  for (const client of sseClients.get(userId) || []) {
    try { client.write(`data: ${payload}\n\n`); } catch {}
  }
  // Extract thinking words from dim-coded stderr lines (ANSI \x1b[2m = thinking)
  if (line.includes('\x1b[2m')) {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (clean) {
      const buf = thinkingBuffer.get(chatJid) || [];
      const words = clean.split(/\s+/).filter(w => w);
      buf.push(...words);
      while (buf.length > 50) buf.shift();
      thinkingBuffer.set(chatJid, buf);
    }
  }
}

// Live reply stream: pushed word-by-word as the seat generates, so the web and
// Android chat render the answer incrementally instead of one blob at turn end.
export function pushReplyStream(userId: string, text: string, chatJid: string): void {
  const payload = JSON.stringify({ type: 'reply_stream', text, from: chatJid, conversation_id: deps?.getActiveConversationId?.() || 'main' });
  // Broadcast to ALL connected SSE clients (they register under the
  // '__broadcast__' bucket — single-user, no per-user routing).
  for (const [, clients] of sseClients) {
    for (const client of clients) {
      try { client.write(`data: ${payload}\n\n`); } catch {}
    }
  }
}

// ── Inbox cache: 5-minute TTL, warmed by a background timer ─────────────
const INBOX_CACHE_TTL_MS = 5 * 60 * 1000;
const inboxCache = new Map<string, { emails: any[]; fetchedAt: number }>();

/** Read the warm INBOX cache for the agent's read_emails tool. Returns the
 *  entry only if fresh (within INBOX_CACHE_TTL_MS); undefined otherwise, so the
 *  caller falls back to a live fetch. The warmer refreshes every 5 min, so a
 *  hit is at most ~5 min stale — fine for "new mail since last check". */
export function getCachedInboxEmails(
  accountId: string,
  folder: string,
): { emails: any[]; fetchedAt: number } | undefined {
  const cached = inboxCache.get(`${accountId}:${folder}`);
  if (cached && Date.now() - cached.fetchedAt < INBOX_CACHE_TTL_MS) return cached;
  return undefined;
}

export function startInboxCacheWarmer(): void {
  const warm = async () => {
    try {
      const { getEmailAccounts } = await import('./db.js');
      const { fetchEmails } = await import('./email.js');
      for (const acct of getEmailAccounts()) {
        if (!acct.enabled) continue;
        try {
          const emails = await fetchEmails(acct.id, 'INBOX', 20);
          inboxCache.set(`${acct.id}:INBOX`, { emails, fetchedAt: Date.now() });
        } catch { /* account unreachable — keep whatever cache exists */ }
      }
    } catch { /* never let the warmer crash the server */ }
  };
  void warm(); // prime on boot
  setInterval(warm, INBOX_CACHE_TTL_MS).unref?.();
}

export function pushNotification(
  userId: string,
  data: { type: string; message: string; taskId?: string; from?: string },
): void {
  const nid = `n-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = JSON.stringify({
    ...data,
    ...(data.type === 'chat_complete' ? {conversation_id: deps?.getActiveConversationId?.() || 'main'} : {}),
    id: nid,
    userId,
    timestamp: new Date().toISOString(),
  });

  // Persist to database (single-user — OWNER_JID)
  try {
    insertNotification({
      userId,
      type: data.type,
      message: data.message,
      taskId: data.taskId,
    });
  } catch { /* db write failure shouldn't break SSE */ }

  // Native desktop notification — only for tasks and alarms, not chat messages.
  // Warden runs as the user's session, so notify-send reaches the Plasma
  // notification center directly. Fire and forget; a missing binary or dead DBus
  // must never break delivery.
  if (data.type === 'task' || data.type === 'alarm') {
    try {
      const title = data.type === 'task' ? 'Warden — reminder' : 'Warden — alarm';
      const body = (data.message || '').slice(0, 300);
      const child = spawn('notify-send', ['--app-name=Warden', '--icon=appointment-soon', title, body], {
        detached: true, stdio: 'ignore',
      });
      child.unref();
      child.on('error', () => { /* notify-send unavailable — SSE still delivered */ });
    } catch { /* never block notification delivery */ }
  }

  // Broadcast to ALL connected SSE clients (single-user — no per-user routing).
  let sentViaSSE = false;
  for (const [, clients] of sseClients) {
    for (const client of clients) {
      try {
        client.write(`data: ${payload}\n\n`);
        sentViaSSE = true;
      } catch {
        /* client disconnected */
      }
    }
  }

  // Queue for polling fallback only if SSE delivery failed
  if (!sentViaSSE) {
    const now = Date.now();
    if (!notifQueue.has(userId)) notifQueue.set(userId, []);
    const q = notifQueue.get(userId)!;
    q.push({ payload, ts: now });
    while (q.length > NOTIF_QUEUE_MAX) q.shift();
  }
}

function drainNotifQueue(userId: string, since?: number): string[] {
  const q = notifQueue.get(userId);
  if (!q || q.length === 0) return [];
  const cutoff = since || 0;
  const now = Date.now();
  const results: string[] = [];
  const delivered: typeof q = [];
  for (const item of q) {
    if (item.ts <= cutoff || now - item.ts > NOTIF_QUEUE_TTL) continue;
    results.push(item.payload);
    delivered.push(item);
  }
  // Remove delivered items, keep only those not yet returned
  if (results.length > 0) {
    const deliveredSet = new Set(delivered);
    notifQueue.set(userId, q.filter(i => !deliveredSet.has(i)));
  }
  return results;
}

const STATIC_DIR = path.resolve(process.cwd(), 'public');

const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// --- Helpers ---

// Security headers applied to all responses
const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-User-Session, X-Admin-Session, x-filename',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

function json(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(data));
}

function error(res: http.ServerResponse, msg: string, status = 400): void {
  json(res, { error: msg }, status);
}

/**
 * Mint a reusable, pre-authorized Tailscale auth key so the phone's embedded
 * Tailscale node can join the tailnet by scanning the dashboard QR.
 *
 * Requires TAILSCALE_API_KEY (a tskey-api-… API key, or an OAuth access token)
 * in the environment. The tailnet is TAILSCALE_TAILNET when set, otherwise it
 * is derived from this host's MagicDNS name (this-host.example.ts.net ->
 * example.ts.net). The minted key is cached in router state pair:authkey.
 */
async function mintTailscaleAuthKey(): Promise<{ key: string; error?: string }> {
  const token = (process.env.TAILSCALE_API_KEY || process.env.TS_API_KEY || getRouterState('pair:tailscale_api_key') || '').trim();
  if (!token) return { key: '', error: 'TAILSCALE_API_KEY not set' };
  let tailnet = (process.env.TAILSCALE_TAILNET || '').trim();
  if (!tailnet) {
    try {
      const h = myHostname();
      const i = h.indexOf('.');
      tailnet = i > 0 ? h.slice(i + 1) : '-';
    } catch { tailnet = '-'; }
  }
  const authHeader = token.startsWith('tskey-api-')
    ? 'Basic ' + Buffer.from(token + ':').toString('base64')
    : 'Bearer ' + token;
  try {
    const r = await fetch(
      `https://api.tailscale.com/api/v2/tailnet/${encodeURIComponent(tailnet)}/keys`,
      {
        method: 'POST',
        headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          capabilities: {
            devices: { create: { reusable: true, ephemeral: false, preauthorized: true } },
          },
        }),
      },
    );
    const data = (await r.json().catch(() => ({}))) as { key?: string; message?: string };
    if (!r.ok) return { key: '', error: data?.message || `Tailscale API ${r.status}` };
    if (!data?.key) return { key: '', error: 'Tailscale API returned no key' };
    return { key: data.key };
  } catch (e) {
    return { key: '', error: String((e as Error)?.message || e) };
  }
}

const MAX_BODY_SIZE = 50 * 1024 * 1024; // 50MB for regular API requests
const MAX_UPLOAD_SIZE = 1024 * 1024 * 1024; // 1GB for file uploads

function parseBody(req: http.IncomingMessage, maxSize: number = MAX_BODY_SIZE): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxSize) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf: Buffer): unknown {
  return JSON.parse(buf.toString('utf-8'));
}

/** Same as parseJson but tolerates an empty body. A POST with no payload is
 *  legitimate for action endpoints (the app's Approve / Keep buttons send none),
 *  and JSON.parse('') used to throw a 500 — the "approve plan does nothing" bug. */
function parseJsonBody(buf: Buffer): any {
  const raw = buf.toString('utf-8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function parseUrl(raw: string): { pathname: string; params: URLSearchParams } {
  const idx = raw.indexOf('?');
  if (idx === -1) return { pathname: raw, params: new URLSearchParams() };
  return {
    pathname: raw.slice(0, idx),
    params: new URLSearchParams(raw.slice(idx + 1)),
  };
}

/**
 * List driving-force presets from data/driving-forces/*.md. Each preset's
 * label is its first `# …` heading; the id is the filename without `.md`.
 * Used to populate the "Driving Force" dropdown on the dashboard.
 */
function listDrivingForces(): { id: string; label: string }[] {
  const dir = path.join(DATA_DIR, 'driving-forces');
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const id = f.replace(/\.md$/, '');
    let label = id;
    try {
      const text = fs.readFileSync(path.join(dir, f), 'utf-8');
      const m = text.match(/^\s*#\s+(.+?)\s*$/m);
      if (m) label = m[1];
    } catch { /* keep filename label */ }
    return { id, label };
  });
}

/** Auto-commit changes in a group folder after file operations */
function autoCommitGroupFile(filePath: string): void {
  const relFromGroups = path.relative(GROUPS_DIR, filePath);
  const groupFolder = relFromGroups.split(path.sep)[0];
  const groupDir = path.join(GROUPS_DIR, groupFolder);
  if (!fs.existsSync(path.join(groupDir, '.git'))) return;
  try {
    execSync('git add -A && git diff --cached --quiet || git commit -m "Dashboard file change"', {
      cwd: groupDir, timeout: 5000, stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Warden', GIT_AUTHOR_EMAIL: 'dockbox@local', GIT_COMMITTER_NAME: 'Warden', GIT_COMMITTER_EMAIL: 'dockbox@local' },
    });
  } catch { /* non-fatal */ }
}

/** Resolve a relative path within GROUPS_DIR. Returns null if it escapes. */
function safePath(rel: string): string | null {
  if (rel.includes('..')) return null;
  const resolved = path.resolve(GROUPS_DIR, rel || '.');
  if (!resolved.startsWith(GROUPS_DIR)) return null;
  return resolved;
}

function serveStatic(res: http.ServerResponse, urlPath: string): void {
  // Single-user local dashboard: serve the actual chat dashboard at root.
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  if (urlPath === '/login' || urlPath === '/signup' || urlPath === '/reset-password') {
    rel = '/index.html';
  }
  const filePath = path.join(STATIC_DIR, rel);
  if (!filePath.startsWith(STATIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const ext = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';
  // Stream the file instead of buffering it: fs.readFile held a 336 MB APK in
  // memory and one res.end() of it reset the funnel connection. Large binaries
  // (warden.apk, the AppImage) are exactly the files this path must serve.
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'public, max-age=3600',
      ...SECURITY_HEADERS,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

// (The multi-user password/Turnstile/session helpers were removed with the
// admin route tree — single-user Warden has no auth gate. The old block lived
// here; its only remains is a stale snapshot under Notes/, not live code.)

// --- Route handlers ---

let _prevCpuTimes: Array<{ idle: number; total: number }> | null = null;

function getSystemMetrics() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const cpus = os.cpus();

  const currTimes = cpus.map(cpu => {
    const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
    return { idle: cpu.times.idle, total };
  });

  let cpuPercent: number;
  if (_prevCpuTimes && _prevCpuTimes.length === currTimes.length) {
    // Delta-based: measure actual usage since last sample
    let idleDelta = 0, totalDelta = 0;
    for (let i = 0; i < currTimes.length; i++) {
      idleDelta += currTimes[i].idle - _prevCpuTimes[i].idle;
      totalDelta += currTimes[i].total - _prevCpuTimes[i].total;
    }
    cpuPercent = totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0;
  } else {
    // First call: cumulative average (fallback)
    const cpuAvg = cpus.reduce((sum, cpu) => {
      const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
      return sum + (1 - cpu.times.idle / total);
    }, 0) / cpus.length;
    cpuPercent = Math.round(cpuAvg * 100);
  }
  _prevCpuTimes = currTimes;

  return {
    cpuPercent,
    cpuCores: cpus.length,
    memUsedBytes: usedMem,
    memTotalBytes: totalMem,
    memPercent: Math.round((usedMem / totalMem) * 100),
    // Storage bars for the dashboard's Pi monitor. Reports each mount once
    // (dedupes by underlying device so / and a bind-mounted /home don't both
    // show). statfs is sync but cheap; failures (odd fs) just get skipped.
    disks: getDiskUsage(),
  };
}

// Mounts worth showing as storage bars. Root plus common Pi data mounts.
const _DISK_MOUNTS = ["/", "/home", "/mnt/data"];
function getDiskUsage(): Array<{ mount: string; percent: number; usedBytes: number; totalBytes: number }> {
  const out: Array<{ mount: string; percent: number; usedBytes: number; totalBytes: number }> = [];
  // Dedupe by (total, free) so a bind-mounted /home doesn't double-report the
  // same underlying filesystem as / — statfs has no stable device id across
  // Node versions, but identical capacity+free means the same fs.
  const seen = new Set<string>();
  for (const m of _DISK_MOUNTS) {
    try {
      const st = fs.statfsSync(m);
      const total = st.blocks * st.bsize;
      if (total <= 0) continue;
      const free = st.bfree * st.bsize;
      const key = total + ":" + free;
      if (seen.has(key)) continue;
      seen.add(key);
      const used = total - free;
      out.push({ mount: m, percent: Math.min(100, Math.round((used / total) * 100)), usedBytes: used, totalBytes: total });
    } catch { /* mount not present or unreadable */ }
  }
  return out;
}

// Enrich task-loop status with published Taskmaster design/assignment
// revisions, per-worker attempt→revision bindings, and model availability /
// waiting state. Existing fields are preserved; additions are additive.
function getEnrichedTaskLoopStatus(): any {
  const base: any = getTaskLoopStatus();
  const projectId = String(base?.projectId || getActivePlan()?.id || getRouterState('task:project_id') || '').trim();
  let design: { version: number; draftId: string; publishedAt: number; run?: any } | null = null;
  let assignments: Array<{ taskId: string; revision: number; runVersion: number; assignment?: any }> = [];
  if (projectId) {
    try {
      design = getPublishedDesign(projectId);
      assignments = getPublishedAssignments(projectId);
      if (design) {
        const matching = getPublishedAssignments(projectId, design.version);
        if (matching.length) assignments = matching;
      }
    } catch { /* best effort */ }
  }
  const assignmentByTask = new Map<string, { taskId: string; revision: number; runVersion: number; assignment?: any }>();
  for (const a of assignments) assignmentByTask.set(String(a.taskId), a);
  const workers = (Array.isArray(base.workers) ? base.workers : []).map((w: any) => {
    let taskRevision: number | null = null;
    try {
      const task = w?.taskId ? getWorkTask(String(w.taskId)) : null;
      if (task?.harness) {
        const h = JSON.parse(String(task.harness));
        if (Number.isFinite(Number(h?.revision))) taskRevision = Number(h.revision);
      }
    } catch { /* legacy */ }
    const assignment = w?.taskId ? assignmentByTask.get(String(w.taskId)) : null;
    return {
      ...w,
      designVersion: design?.version ?? null,
      designDraftId: design?.draftId ?? null,
      taskRevision,
      taskHarnessRevision: taskRevision,
      assignmentRevision: assignment?.revision ?? null,
      assignmentRunVersion: assignment?.runVersion ?? null,
      assignmentRef: assignment?.assignment?.ref ?? null,
      attemptRevision: {
        designVersion: design?.version ?? null,
        designDraftId: design?.draftId ?? null,
        taskRevision,
        assignmentRevision: assignment?.revision ?? null,
        assignmentRunVersion: assignment?.runVersion ?? null,
      },
      waitingReason: w?.waitingReason || base.waitingReason || null,
    };
  });
  const tmModel = (getRouterState('taskmaster:model') || '').replace(/^local:/, '').trim();
  const modelStatus = getTaskmasterModelStatus();
  const workerModel = String(base?.model || getRouterState('task-loop:model') || '').replace(/^local:/, '').trim();
  let waiting: any = null;
  try {
    const raw = getRouterState('taskmaster:waiting');
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && parsed.active) waiting = parsed;
  } catch { /* best effort */ }
  const localActiveWorkers = Number.isFinite(Number(base?.activeLocalAttempts))
    ? Number(base.activeLocalAttempts)
    : workers.filter((w: any) => !w?.cloud).length;
  const activeWorkers = localActiveWorkers > 0;
  const activeChecks = base?.phase === 'testing' && (base?.busy === true || base?.waitingReason === 'checking');
  const modelsDiffer = !!tmModel && !!workerModel && tmModel.toLowerCase() !== workerModel.toLowerCase() && !isCloudModel(tmModel);
  const pendingRepairs = Array.isArray(base?.pendingRepair) ? base.pendingRepair.length : 0;
  if (!waiting && pendingRepairs > 0 && (activeWorkers || activeChecks) && modelsDiffer) {
    waiting = {
      active: true,
      kind: 'reassessment',
      reason: 'waiting_for_workers_and_checks',
      model: tmModel,
      since: Date.now(),
      waitFor: 'task_loop_idle',
      available: modelStatus?.available ?? null,
      detail: `Taskmaster reassessment is batched after active work (${workers.length} worker/check) to avoid a model swap`,
    };
  }
  const designRevision = design ? {
    revision: design.version,
    version: design.version,
    draftId: design.draftId,
    publishedAt: design.publishedAt,
  } : null;
  const out: any = {
    ...base,
    workers,
    designRevision,
    publishedDesign: designRevision,
    publishedDesignRevision: designRevision,
    designVersion: design?.version ?? null,
    designDraftId: design?.draftId ?? null,
    runVersion: design?.version ?? null,
    draftId: design?.draftId ?? null,
    assignmentRevisions: assignments.map((a) => ({
      taskId: a.taskId, revision: a.revision, runVersion: a.runVersion, ref: a.assignment?.ref ?? null,
    })),
    taskmasterV2: isTaskmasterV2Enabled(),
    modelAvailability: modelStatus
      ? { ...modelStatus, model: modelStatus.model || tmModel }
      : { model: tmModel, available: null, checkedAt: 0, reason: 'not checked yet' },
    planningWaiting: waiting && waiting.active ? waiting : null,
  };
  if (waiting && waiting.active) {
    out.auditWaiting = waiting.reason;
    out.auditWaitingDetail = waiting;
    if (!base?.awaitingInput && (!base?.waitingReason || base.waitingReason === 'idle')) {
      out.waitingReason = waiting.reason;
    }
  }
  return out;
}

function getStatusData() {
  const groups = deps.registeredGroups();
  const queueStatus = deps.queue.getStatus();
  const uptime = Math.floor((Date.now() - deps.startedAt) / 1000);

  const groupList = Object.entries(groups).map(([jid, g]) => {
    const qState: any = queueStatus.groups.find((q: any) => q.jid === jid);
    const live = getLiveStatus();
    return {
      jid,
      name: g.name,
      folder: g.folder,
      channel: g.folder.split('_')[0] || 'unknown',
      isMain: g.isMain || false,
      active: qState?.active || false,
      idle: qState?.idle || false,
      containerName: qState?.containerName || null,
      pendingMessages: qState?.pendingMessages || false,
      pendingTasks: qState?.pendingTasks || 0,
      parallelContainers: qState?.parallelContainers || 0,
      liveLabel: live.label || '',
      livePhase: live.phase || '',
      liveTools: live.tools || [],
      liveTs: live.ts || 0,
      liveConversationId: deps.getActiveConversationId?.() || 'main',
      liveStream: live.stream || '',
      liveStreamAt: live.streamAt || 0,
    };
  });

  // The standalone task-loop worker is not a runAgent/background job, so it
  // has no liveJobs entry — surface it as a job while it is actually working.
  const jobs = getLiveJobs().slice();
  let taskLoopStatus: any = null;
  try {
    const tl: any = getEnrichedTaskLoopStatus();
    taskLoopStatus = tl;
    const syncJobs = getLiveSyncJobs();
    const workers: any[] = Array.isArray(tl.workers) && tl.workers.length
      ? tl.workers
      : (['planning', 'executing', 'testing'].includes(String(tl.phase || '')) && tl.enabled
        ? [{ attemptId: tl.jobId, taskId: tl.currentTaskId, taskTitle: (tl.inProgress || tl.nextTask || {}).title, phase: tl.phase, startedAt: tl.startedAt }]
        : []);
    const workerByAttempt = new Map<string, any>();
    for (const w of workers) if (w && w.attemptId) workerByAttempt.set(String(w.attemptId), w);
    for (const job of jobs) {
      if (!job || job.agent !== 'task-loop') continue;
      const w = workerByAttempt.get(String((job as any).attemptId || job.id || ''));
      if (!w) continue;
      Object.assign(job, {
        stage: w.stage || (job as any).stage || '',
        taskRevision: w.taskRevision ?? null,
        assignmentRevision: w.assignmentRevision ?? null,
        assignmentRunVersion: w.assignmentRunVersion ?? null,
        designVersion: tl.designVersion ?? null,
        designDraftId: tl.designDraftId ?? null,
        waitingReason: w.waitingReason || tl.waitingReason || null,
      });
    }
    for (const w of workers) {
      const attemptId = String(w.attemptId || '');
      if (!attemptId || jobs.some((j: any) => j && j.id === attemptId)) continue;
      const syncJob = syncJobs.find((j) => j.id === attemptId) || null;
      const startedAt = Number(w.startedAt) || 0;
      const elapsed = syncJob ? syncJob.elapsed
        : startedAt > 0 ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : null;
      jobs.unshift({
        id: attemptId,
        attemptId,
        taskId: w.taskId || null,
        agent: 'task-loop',
        task: String(w.taskTitle || (syncJob && syncJob.task) || 'task loop'),
        calls: syncJob ? syncJob.calls : null,
        lastAction: syncJob && syncJob.lastAction ? syncJob.lastAction : String(w.phase || tl.phase || 'working'),
        elapsed,
        idle: syncJob ? syncJob.idle : null,
        model: String(tl.model || ''),
        stage: w.stage || '',
        taskRevision: w.taskRevision ?? null,
        assignmentRevision: w.assignmentRevision ?? null,
        assignmentRunVersion: w.assignmentRunVersion ?? null,
        designVersion: tl.designVersion ?? null,
        designDraftId: tl.designDraftId ?? null,
        waitingReason: w.waitingReason || tl.waitingReason || null,
      } as any);
    }
  } catch { /* task-loop optional */ }

  const tmWaiting = taskLoopStatus?.planningWaiting || getTaskmasterWaiting();
  const tmModelStatus = taskLoopStatus?.modelAvailability || getTaskmasterModelStatus();

  return {
    assistant: ASSISTANT_NAME,
    localAssistant: LOCAL_ASSISTANT_NAME,
    uptime,
    channels: deps.channels.map((c) => c.name),
    activeContainers: Math.max(queueStatus.activeCount, queueStatus.groups.filter((g: any) => g.active).length),
    scheduledTasks: deps.getAllTasks().length,
    runningJobs: Math.max(getLiveStatus().jobs || 0, jobs.length),
    // Structured per-job snapshot for the Oversight window (replaces the old
    // parse-the-label-string approach).
    jobs,
    taskLoop: taskLoopStatus,
    designRevision: taskLoopStatus?.designRevision ?? null,
    taskmaster: {
      v2: isTaskmasterV2Enabled(),
      model: (getRouterState('taskmaster:model') || '').replace(/^local:/, '').trim(),
      modelAvailability: tmModelStatus,
      waiting: tmWaiting,
      designRevision: taskLoopStatus?.designRevision ?? null,
      assignmentRevisions: taskLoopStatus?.assignmentRevisions ?? [],
    },
    progress: getProgressHistory(),
    chatLocked: getChatLock(),
    taskMode: {
      enabled: getRouterState('task:mode') === '1',
      phase: getRouterState('task:phase') || '',
    },
    groups: groupList,
    timestamp: new Date().toISOString(),
    ollamaChatModel: process.env.OLLAMA_CHAT_MODEL || OLLAMA_CHAT_MODEL,
    ollamaUrl: process.env.OLLAMA_URL || OLLAMA_URL,
    defaultModelMode: DEFAULT_MODEL_MODE,
    ollamaEnabled: getRouterState('ollama_enabled') === 'true',
    system: getSystemMetrics(),
  };
}

// ── summaries (Iris digest) ──────────────────────────────────────────

interface Summary {
  text: string;
  generated_at: string;
  span: 'hourly' | 'daily' | 'weekly';
}

function summariesPath(): string {
  return path.join(DATA_DIR, 'summaries.json');
}

function loadSummaries(): Summary[] {
  try {
    const raw = fs.readFileSync(summariesPath(), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function saveSummaries(summaries: Summary[]): void {
  fs.writeFileSync(summariesPath(), JSON.stringify(summaries, null, 2), 'utf-8');
}

function getLatestSummary(span: string): Summary | null {
  const summaries = loadSummaries();
  // return newest matching span
  for (let i = summaries.length - 1; i >= 0; i--) {
    if (summaries[i].span === span) return summaries[i];
  }
  return null;
}

function addSummary(span: string, text: string): Summary {
  const summaries = loadSummaries();
  const entry: Summary = {
    text,
    span: span as Summary['span'],
    generated_at: new Date().toISOString(),
  };
  // A new digest supersedes the previous one for its span — there is only ever
  // one current hourly / daily / weekly. Drop the old entry for this span
  // before pushing the new one (no history stacking; old digests are obsolete
  // the moment a fresh one is written).
  const kept = summaries.filter((s) => s.span !== span);
  kept.push(entry);
  saveSummaries(kept);
  return entry;
}

const WEB_DASHBOARD_JID = 'web:dashboard';
// The single human owner's display name — used as the chat sender label and as
// the sender_name the model sees, instead of the generic "Admin".
const OWNER_NAME = process.env.OWNER_NAME || 'Dominic';
function getMainJid(): string | null {
  const groups = deps.registeredGroups();
  for (const [jid, g] of Object.entries(groups)) {
    if (g.isMain) return jid;
  }
  return null;
}

function resolveMessageJid(params: URLSearchParams): string {
  const jid = params.get('jid');
  if (jid) return jid;
  return getMainJid() || WEB_DASHBOARD_JID;
}

async function handleMessages(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  if (req.method === 'GET') {
    const jid = resolveMessageJid(params);
    const since = params.get('since') || '';
    const limit = parseInt(params.get('limit') || '50', 10);
    const idea = params.get('idea') || '';
    const conversationId = params.get('conversation_id') || 'main';
    const messages = deps.getMessagesForDashboard(jid, since, limit, idea || undefined, conversationId)
      // Hide legacy AWARENESS trigger rows (pre-2026-09-15 eyes detector) —
      // internal events, not user-facing chat.
      .filter((m: any) => !(m.content || '').startsWith('AWARENESS'));
    const planMode = getRouterState('task:mode') === '1';
    return json(res, { messages, jid, planMode, taskMode: planMode, planReady: null });
  }

  if (req.method === 'POST') {
    const body = parseJson(await parseBody(req)) as {
      text?: string;
      jid?: string;
      sender_name?: string;
      model?: string;
      is_bot_message?: boolean;
      verbose?: boolean;
      thinking?: boolean | string;
      idea?: string;
      attachment?: string;
      conversation_id?: string;
    };
    if (!body.text) return error(res, 'text required');

    const jid = body.jid || getMainJid() || WEB_DASHBOARD_JID;

    // BC-AI plan gate: an owner veto (no/stop/cancel/...) within the auto-run
    // window cancels the pending plan instead of becoming a chat turn or the
    // hard-kill control word. Stored with channel='ct-confirm' so it shows in
    // the dashboard but is excluded from agent pickup.
    if (!body.is_bot_message && String(body.sender_name || '') !== 'BC-AI'
        && isBcaiPlanGateActive() && isBcaiPlanGateVeto(body.text)) {
      const canceled = await vetoBcaiPlanGate();
      if (canceled) {
        const vetoMsg: NewMessage = {
          id: `dashboard-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          chat_jid: jid,
          sender: 'dashboard',
          sender_name: body.sender_name || OWNER_NAME,
          content: body.text,
          timestamp: new Date().toISOString(),
          is_from_me: true,
          is_bot_message: false,
          idea: '',
          attachment: '',
          channel: 'ct-confirm',
        };
        deps.storeMessage(vetoMsg);
        logger.info({ jid, text: body.text.trim().toLowerCase() }, 'BC-AI plan gate vetoed from chat');
        return json(res, { ok: true, id: vetoMsg.id, planGateCancelled: true });
      }
    }

    // Panic word: a bare "stop" hard-kills the whole system instead of being
    // delivered to the agent as a chat message. The message is NOT stored,
    // relayed, or queued — it is a control word, not a chat message.
    if (!body.is_bot_message && body.text.trim().toLowerCase() === 'stop') {
      const killed = killCurrentAgent(true);
      setRouterState('agent:processing', 'false');
      logger.info({ jid, killed }, 'Hard-kill control word "stop" received');
      return json(res, { ok: true, hardKill: true, killed });
    }

    // Bot message mode: store + relay without triggering agent.
    if (body.is_bot_message) {
      const msg: NewMessage = {
        id: `bot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        chat_jid: jid,
        sender: 'assistant',
        sender_name: body.sender_name || ASSISTANT_NAME,
        content: body.text,
        timestamp: new Date().toISOString(),
        is_from_me: false,
        is_bot_message: true,
        idea: getRouterState('idea') || '',
      };
      deps.storeMessage(msg);
      if (!jid.startsWith('web:')) {
        deps.sendChannelMessage(jid, body.text).catch((err: any) => {
          logger.warn({ err, jid }, 'Failed to relay bot message to channel');
        });
      }
      return json(res, { ok: true, id: msg.id });
    }

    // BC-AI / CommunityTokens visual control commands: "block BC-AI visuals" /
    // "unblock BC-AI visuals" are deterministic control input, NOT messages for
    // the Warden text seat (which would otherwise try to answer them with the
    // text model). Forward to the wrapper and store with channel='ct-confirm'
    // so they appear in the dashboard but are excluded from agent pickup.
    if (!body.is_bot_message) {
      const rawText = body.text.trim();
      const blockCmd = /^(?:block|disable|pause|turn off)\s+(?:bc-ai|ct|communitytokens)(?:\s+(?:visuals?|images?|videos?|imagegen))?[.!]?$/i.test(rawText);
      const unblockCmd = /^(?:unblock|enable|resume|allow|turn on)\s+(?:bc-ai|ct|communitytokens)(?:\s+(?:visuals?|images?|videos?|imagegen))?[.!]?$/i.test(rawText);
      if (blockCmd || unblockCmd) {
        let blocked = blockCmd;
        try {
          const ctPort = Number(process.env.BCAI_PORT || 3202);
          const r = await fetch(`http://127.0.0.1:${ctPort}/api/ct/block`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ blocked }),
            signal: AbortSignal.timeout(3000),
          });
          if (r.ok) {
            const d = (await r.json()) as any;
            if (typeof d?.visualsBlocked === 'boolean') blocked = d.visualsBlocked;
          }
        } catch (err: any) {
          logger.warn({ err: err?.message ?? err }, 'BC-AI block relay failed');
        }
        const msg: NewMessage = {
          id: `dashboard-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          chat_jid: jid,
          sender: 'dashboard',
          sender_name: body.sender_name || OWNER_NAME,
          content: body.text,
          timestamp: new Date().toISOString(),
          is_from_me: true,
          is_bot_message: false,
          idea: '',
          attachment: '',
          channel: 'ct-confirm',
        };
        deps.storeMessage(msg);
        deps.storeMessage({
          id: `bot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          chat_jid: jid,
          sender: 'assistant',
          sender_name: 'BC-AI',
          content: blocked
            ? 'BC-AI visuals are now BLOCKED — image/video requests will be refused without unloading the text model.'
            : 'BC-AI visuals are now allowed — image/video requests auto-approve and unload the text model for the job.',
          timestamp: new Date().toISOString(),
          is_from_me: false,
          is_bot_message: true,
          idea: '',
        });
        logger.info({ jid, blocked }, 'BC-AI visuals block state changed from chat');
        return json(res, { ok: true, id: msg.id, visualsBlocked: blocked });
      }
    }

    // Store model/mode preference for this JID — only when explicitly provided.
    // When body.model is absent/empty, keep the existing mode/model unchanged
    // so that a dropdown reset (e.g. from async Ollama model loading) doesn't
    // silently clear a user's "local" selection.
    if (typeof body.model === 'string' && body.model.startsWith('userkey:')) {
      // User's own API key — store key ID for routing
      const keyId = body.model.slice(8);
      setRouterState('mode', 'userkey');
      setRouterState('userkey', keyId);
      setRouterState('model', '');
    } else if (typeof body.model === 'string' && body.model.startsWith('local:')) {
      const localModel = body.model.slice(6);
      setRouterState('mode', 'local');
      setRouterState('model', '');
      setRouterState('userkey', '');
      if (localModel) setRouterState('ollama_chat_model', localModel);
    } else if (body.model === 'local' || body.model === 'hybrid') {
      setRouterState('mode', body.model);
      setRouterState('model', '');
    } else if (body.model === 'auto') {
      // Explicit "auto" resets to default Claude routing
      setRouterState('model', '');
      setRouterState('mode', '');
    } else if (body.model) {
      setRouterState('model', body.model);
      setRouterState('mode', '');
    }
    // Store verbose preference for this JID (controls thinking output visibility)
    if (typeof body.verbose === 'boolean') {
      setRouterState('verbose', body.verbose ? '1' : '0');
    }
    // If body.model is undefined/empty, leave current mode/model untouched

    // Store idea scope for prompt injection (not visible in stored message)
    if (body.idea) {
      setRouterState('idea', body.idea);
    } else {
      setRouterState('idea', '');
    }

    const msg: NewMessage = {
      id: `dashboard-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      chat_jid: jid,
      sender: 'dashboard',
      sender_name: body.sender_name || OWNER_NAME,
      content: body.text,
      timestamp: new Date().toISOString(),
      is_from_me: true,
      is_bot_message: false,
      idea: body.idea || '',
      attachment: body.attachment || '',
      channel: 'web',
      conversation_id: body.conversation_id || 'main',
    };
    deps.storeMessage(msg);

    // Relay to the actual channel if it's not a web-only JID
    if (!jid.startsWith('web:')) {
      const senderLabel = msg.sender_name || OWNER_NAME;
      deps.sendChannelMessage(jid, body.text, senderLabel).catch((err: any) => {
        logger.warn({ err, jid }, 'Failed to relay dashboard message to channel');
      });
    } else {
      // For web JIDs, check if there's a linked channel JID and relay to it
      const groups = deps.registeredGroups();
      const thisGroup = groups[jid];
      if (thisGroup && thisGroup.folder) {
        for (const [linkedJid, g] of Object.entries(groups)) {
          if (g.folder === thisGroup.folder && linkedJid !== jid && !linkedJid.startsWith('web:')) {
            const senderLabel = msg.sender_name || OWNER_NAME;
            deps.sendChannelMessage(linkedJid, body.text, senderLabel).catch((err: any) => {
              logger.warn({ err, jid: linkedJid }, 'Failed to relay dashboard message to linked channel');
            });
          }
        }
      }
    }

    return json(res, { ok: true, id: msg.id });
  }
}

/** Read the pending plan-approval payload for a JID (from the runner's plan_ready callback). */
function readPlanReady(): any {
  // One user, one row: `plan_ready`. (The runner used to write a
  // `plan_ready:<jid>` suffix that nothing read — that was the broken card.)
  const raw = getRouterState('plan_ready') || '';
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function clearPlanReady(): void {
  setRouterState('plan_ready', '');
}

function setPlanModeState(on: boolean): void {
  setRouterState('plan', on ? '1' : '0');
}

async function handlePlanModeToggle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJsonBody(await parseBody(req)) as { jid?: string; planMode?: boolean };
  const jid = body.jid || getMainJid() || WEB_DASHBOARD_JID;
  const on = body.planMode === true;
  setPlanModeState(on);
  if (!on) { clearPlanReady(); cancelBcaiPlanGate(); } // leaving plan mode drops any pending approval/gate
  logger.info({ jid, on }, 'plan mode toggled');
  return json(res, { ok: true, planMode: on });
}

async function handlePlanApprove(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJsonBody(await parseBody(req)) as { jid?: string };
  const jid = body.jid || getMainJid() || WEB_DASHBOARD_JID;
  cancelBcaiPlanGate();
  const ready = readPlanReady();
  // Turn off plan mode and clear the pending card regardless, so the user can
  // always get back to write mode even if the card data is stale.
  setPlanModeState(false);
  clearPlanReady();
  const planPath = ready?.planPath || '';
  const tmpDir = ready?.tmpDir || '';
  // Plan approval loads the plan into the chamber and fires the task loop.
  // Execution runs as the standalone task-loop worker per step (fresh context),
  // not as this chat seat implementing from the old conversation.
  let fired = false;
  const active = getActivePlan();
  if (active) {
    const goal = (active.loop_prompt || active.description || '').trim();
    if (goal) {
      updateProjectDb(active.id, { loop_prompt: goal, loop_enabled: 1, loop_armed_at: null });
      syncTaskLoopTask();
      fired = true;
    }
  }
  const parts = fired
    ? ['Plan approved — loaded into the chamber and fired (task loop started).']
    : ['Approved. Implement the plan now.'];
  if (planPath) parts.push(`Plan file: ${planPath}`);
  if (tmpDir) parts.push(`Planning scratch (handoff): ${tmpDir}`);
  if (!fired) parts.push('Read the plan first, then start at step 1. Do not re-plan unless a step is wrong.');
  const text = parts.join('\n');
  const msg: NewMessage = {
    id: `plan-approve-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    chat_jid: jid,
    sender: 'dashboard',
    sender_name: OWNER_NAME,
    content: text,
    timestamp: new Date().toISOString(),
    is_from_me: true,
    is_bot_message: false,
    channel: 'web',
  };
  deps.storeMessage(msg);
  logger.info({ jid, planPath, fired }, 'plan approved — switched to write mode');
  return json(res, { ok: true, planMode: false, fired });
}

async function handlePlanKeep(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJsonBody(await parseBody(req)) as { jid?: string };
  const jid = body.jid || getMainJid() || WEB_DASHBOARD_JID;
  cancelBcaiPlanGate();
  clearPlanReady();
  logger.info({ jid }, 'plan approval dismissed — staying in plan mode');
  return json(res, { ok: true });
}

// Cache of userId → allowed group folders, refreshed every 30s, so we don't
// call getAllRegisteredGroups() on every single file request.
const FOLDER_PERMISSION_TTL_MS = 30_000;
const folderPermissionCache = new Map<string, { folderSet: Set<string>; ts: number }>();

async function handleFiles(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  params: URLSearchParams,
): Promise<void> {
  const relPath = params.get('path') || '';

  // Single-user Warden: no per-user folder scoping. safePathUser is a thin
  // alias over safePath kept so call sites compile.
  function safePathUser(rel: string): string | null {
    if (rel.includes('..')) return null;
    const resolved = path.resolve(GROUPS_DIR, rel || '.');
    if (!resolved.startsWith(GROUPS_DIR)) return null;
    return resolved;
  }

  // DELETE
  if (req.method === 'DELETE') {
    const full = safePathUser(relPath);
    if (!full) return error(res, 'Invalid path', 403);
    if (!fs.existsSync(full)) return error(res, 'Not found', 404);
    try {
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        const recursive = params.get('recursive') === 'true';
        const children = fs.readdirSync(full);
        if (children.length > 0 && !recursive) {
          return error(res, 'Directory is not empty. Pass ?recursive=true to delete recursively.', 400);
        }
        fs.rmSync(full, { recursive: true });
      } else {
        fs.unlinkSync(full);
      }
      return json(res, { ok: true });
    } catch (e: any) {
      return error(res, e.message, 500);
    }
  }

  // POST routes
  if (req.method === 'POST') {
    if (pathname === '/api/files/upload') {
      const dir = safePathUser(relPath);
      if (!dir) return error(res, 'Invalid path', 403);
      const rawFilename = req.headers['x-filename'] as string;
      if (!rawFilename) return error(res, 'Invalid filename');
      const filename = decodeURIComponent(rawFilename);
      if (filename.includes('/') || filename.includes('..'))
        return error(res, 'Invalid filename');
      const data = await parseBody(req, MAX_UPLOAD_SIZE);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, data);
      // Return the absolute host path so the client can tell the agent exactly
      // where the file landed — the agent's read_file accepts absolute paths.
      return json(res, { ok: true, path: filePath });
    }
    if (pathname === '/api/files/mkdir') {
      const body = parseJson(await parseBody(req)) as { path?: string };
      if (!body.path) return error(res, 'path required');
      const full = safePathUser(body.path);
      if (!full) return error(res, 'Invalid path', 403);
      fs.mkdirSync(full, { recursive: true });

      return json(res, { ok: true });
    }
    if (pathname === '/api/files/revert') {
      const body = parseJson(await parseBody(req)) as { path?: string; hash?: string };
      if (!body.path || !body.hash) return error(res, 'path and hash required');
      if (!/^[a-f0-9]+$/.test(body.hash)) return error(res, 'Invalid hash');
      const full = safePathUser(body.path);
      if (!full) return error(res, 'Invalid path', 403);
      const relFromGroups = path.relative(GROUPS_DIR, full);
      const groupFolder = relFromGroups.split(path.sep)[0];
      const groupDir = path.join(GROUPS_DIR, groupFolder);
      const fileInGroup = path.relative(groupDir, full);
      try {
        const { execFileSync: efs, execSync: es } = require('child_process');
        const content = efs('git', ['show', `${body.hash}:${fileInGroup}`], { cwd: groupDir, timeout: 5000, encoding: 'utf-8' });
        fs.writeFileSync(full, content);
        // Auto-commit the revert — two-step to avoid shell interpolation.
        // stderr is piped so failures can be logged instead of swallowed.
        efs('git', ['add', '-A'], { cwd: groupDir, timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'],
          env: { ...process.env, GIT_AUTHOR_NAME: 'Warden', GIT_AUTHOR_EMAIL: 'dockbox@local', GIT_COMMITTER_NAME: 'Warden', GIT_COMMITTER_EMAIL: 'dockbox@local' },
        });
        efs('git', ['commit', '-m', `Revert: ${fileInGroup} to ${body.hash.slice(0, 7)}`], {
          cwd: groupDir, timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'],
          env: { ...process.env, GIT_AUTHOR_NAME: 'Warden', GIT_AUTHOR_EMAIL: 'dockbox@local', GIT_COMMITTER_NAME: 'Warden', GIT_COMMITTER_EMAIL: 'dockbox@local' },
        });
        return json(res, { ok: true });
      } catch (err: any) {
        logger.warn(
          { err: String(err), stderr: err?.stderr?.toString?.(), groupDir, file: fileInGroup },
          'Git revert operation failed',
        );
        return error(res, 'Revert failed', 500);
      }
    }
    if (pathname === '/api/files/rename') {
      const body = parseJson(await parseBody(req)) as {
        from?: string;
        to?: string;
      };
      if (!body.from || !body.to) return error(res, 'from and to required');
      const fromFull = safePathUser(body.from);
      const toFull = safePathUser(body.to);
      if (!fromFull || !toFull) return error(res, 'Invalid path', 403);
      fs.renameSync(fromFull, toFull);
      return json(res, { ok: true });
    }
    if (pathname === '/api/files/copy') {
      const body = parseJson(await parseBody(req)) as {
        from?: string;
        to?: string;
      };
      if (!body.from || !body.to) return error(res, 'from and to required');
      const fromFull = safePathUser(body.from);
      const toFull = safePathUser(body.to);
      if (!fromFull || !toFull) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(fromFull)) return error(res, 'Source not found', 404);
      const stat = fs.statSync(fromFull);
      if (stat.isDirectory()) {
        fs.cpSync(fromFull, toFull, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(toFull), { recursive: true });
        fs.copyFileSync(fromFull, toFull);
      }
      return json(res, { ok: true });
    }
  }

  // GET routes
  if (req.method === 'GET') {
    if (pathname === '/api/files/list') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(full)) return error(res, 'Not found', 404);
      const stat = fs.statSync(full);
      if (!stat.isDirectory()) return error(res, 'Not a directory', 400);
      const recursive = params.get('recursive') === 'true';

      const listDir = (dir: string, prefix: string): any[] => {
        const entries: any[] = [];
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith('.')) continue; // Skip hidden files/dirs
          const entryPath = path.join(dir, name);
          let entryStat: fs.Stats;
          try { entryStat = fs.statSync(entryPath); } catch { continue; }
          if (entryStat.isDirectory()) {
            entries.push({ name: prefix + name, type: 'dir', size_bytes: 0, mtime: entryStat.mtimeMs / 1000 });
            if (recursive) {
              entries.push(...listDir(entryPath, prefix + name + '/'));
            }
          } else {
            const entry: any = {
              name: prefix + name,
              type: 'file',
              size_bytes: entryStat.size,
              mtime: entryStat.mtimeMs / 1000,
            };
            try {
              const hash = crypto.createHash('sha256').update(fs.readFileSync(entryPath)).digest('hex');
              entry.hash = `sha256:${hash}`;
            } catch { /* skip hash on read error */ }
            entries.push(entry);
          }
        }
        return entries;
      };

      // No per-user folder filtering in single-user Warden.
      const results = listDir(full, '');
      return json(res, results);
    }
    if (pathname === '/api/files/stat') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(full)) return error(res, 'Not found', 404);
      const stat = fs.statSync(full);
      const entry: any = {
        name: path.basename(full),
        type: stat.isDirectory() ? 'dir' : 'file',
        size_bytes: stat.isDirectory() ? 0 : stat.size,
        mtime: stat.mtimeMs / 1000,
      };
      if (!stat.isDirectory()) {
        try {
          entry.hash = `sha256:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`;
        } catch { /* skip hash on read error */ }
      }
      return json(res, entry);
    }
    if (pathname === '/api/files/download') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(full)) return error(res, 'Not found', 404);
      if (fs.statSync(full).isDirectory()) {
        const dirName = path.basename(full);
        res.writeHead(200, {
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${dirName}.tar.gz"`,
        });
        const { spawn } = require('child_process');
        const tar = spawn('tar', ['-czf', '-', '-C', path.dirname(full), dirName]);
        tar.stdout.pipe(res);
        tar.stderr.on('data', () => {});
        tar.on('error', () => res.end());
        return;
      }
      const name = path.basename(full);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
      });
      fs.createReadStream(full).pipe(res);
      return;
    }
    if (pathname === '/api/files/serve') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory())
        return error(res, 'Not found', 404);
      const ext = path.extname(full).toLowerCase();
      const contentType = MIME[ext] || 'application/octet-stream';
      const stat = fs.statSync(full);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(full).pipe(res);
      return;
    }
    if (pathname === '/api/files/read') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory())
        return error(res, 'Not found', 404);
      const stat = fs.statSync(full);
      if (stat.size > 50 * 1024 * 1024)
        return error(res, 'File too large (>50MB)', 413);
      // Handle docx files
      if (full.endsWith('.docx')) {
        try {
          const mammoth = await import('mammoth');
          const result = await mammoth.default.convertToHtml({ path: full });
          return json(res, { content: result.value, size: stat.size, format: 'html' });
        } catch (e: any) {
          return error(res, 'Failed to read docx', 500);
        }
      }
      // Handle PDF files — extract text via pdftotext
      if (full.endsWith('.pdf')) {
        try {
          const { execSync } = require('child_process');
          const { execFileSync } = require('child_process');
          const text = execFileSync('pdftotext', [full, '-'], { maxBuffer: 50 * 1024 * 1024 }).toString();
          return json(res, { content: text, size: stat.size, format: 'text' });
        } catch (e: any) {
          return error(res, 'Failed to read PDF', 500);
        }
      }
      const content = fs.readFileSync(full, 'utf-8');
      return json(res, { content, size: stat.size });
    }
    if (pathname === '/api/files/history') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      // Find the group folder's git root
      const relFromGroups = path.relative(GROUPS_DIR, full);
      const groupFolder = relFromGroups.split(path.sep)[0];
      const groupDir = path.join(GROUPS_DIR, groupFolder);
      if (!fs.existsSync(path.join(groupDir, '.git')))
        return json(res, { versions: [] });
      const fileInGroup = path.relative(groupDir, full);
      try {
        const { execFileSync: efs2 } = require('child_process');
        const log = efs2('git', ['log', '--pretty=format:%H|%ai|%s', '--', fileInGroup], { cwd: groupDir, timeout: 5000, encoding: 'utf-8' });
        const versions = log.trim().split('\n').filter(Boolean).map((line: string) => {
          const [hash, date, ...msgParts] = line.split('|');
          return { hash, date, message: msgParts.join('|') };
        });
        return json(res, { versions });
      } catch {
        return json(res, { versions: [] });
      }
    }
    if (pathname === '/api/files/version') {
      const full = safePathUser(relPath);
      if (!full) return error(res, 'Invalid path', 403);
      const hash = params.get('hash');
      if (!hash || !/^[a-f0-9]+$/.test(hash)) return error(res, 'Invalid hash');
      const relFromGroups = path.relative(GROUPS_DIR, full);
      const groupFolder = relFromGroups.split(path.sep)[0];
      const groupDir = path.join(GROUPS_DIR, groupFolder);
      const fileInGroup = path.relative(groupDir, full);
      try {
        const { execFileSync: efs3 } = require('child_process');
        const content = efs3('git', ['show', `${hash}:${fileInGroup}`], { cwd: groupDir, timeout: 5000, encoding: 'utf-8' });
        return json(res, { content });
      } catch {
        return error(res, 'Version not found', 404);
      }
    }
    // Default: list directory
    const full = safePathUser(relPath);
    if (!full) return error(res, 'Invalid path', 403);
    if (!fs.existsSync(full)) {
      // Group folder may not be created on disk yet — return empty listing
      // instead of 404 so the UI can render an empty file pane gracefully.
      if (params.get('recursive') === 'true') return json(res, { files: [] });
      return json(res, { entries: [], path: relPath || '.' });
    }
    const stat = fs.statSync(full);
    if (!stat.isDirectory()) return error(res, 'Not a directory');

    // Recursive listing for file pickers
    if (params.get('recursive') === 'true') {
      const files: Array<{
        path: string;
        name: string;
        size: number;
        mtime: string;
      }> = [];
      const walkDir = (dir: string, prefix: string) => {
        try {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const rel = prefix ? prefix + '/' + entry.name : entry.name;
            if (entry.isDirectory()) {
              walkDir(path.join(dir, entry.name), rel);
            } else {
              try {
                const s = fs.statSync(path.join(dir, entry.name));
                files.push({
                  path: rel,
                  name: entry.name,
                  size: s.size,
                  mtime: s.mtime.toISOString(),
                });
              } catch {
                files.push({ path: rel, name: entry.name, size: 0, mtime: '' });
              }
            }
            if (files.length >= 2000) return;
          }
        } catch {}
      };
      walkDir(full, relPath || '');
      return json(res, { files });
    }

    // Hide internal/system entries from file browser
    const HIDDEN_NAMES = new Set([
      'logs', 'conversations', '.claude',
    ]);
    let entries = fs.readdirSync(full)
      .filter((name) => !name.startsWith('.') && !HIDDEN_NAMES.has(name))
      .map((name) => {
      try {
        const s = fs.statSync(path.join(full, name));
        return {
          name,
          type: s.isDirectory() ? 'dir' : 'file',
          size: s.size,
          mtime: s.mtime.toISOString(),
        };
      } catch {
        return { name, type: 'file', size: 0, mtime: '' };
      }
    });
    // No per-user folder filtering in single-user Warden.
    // Sort: dirs first, then alphabetical
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return json(res, { entries, path: relPath || '.' });
  }
}

// ── Role URLs & named Ollama servers ────────────────────────────────────────
// The consolidated settings store. Every role address lives in router_state so
// it can be edited from the dashboard "Servers" card or the run.sh launcher UI
// and take effect live (no restart). This replaces the scattered configs that
// used to live in voice-button.py (hardcoded BASE), ~/.config/jarvis/config.yaml
// (single.py warden.base_url), eyes_ears/config/settings.yaml (warden.base_url),
// and bare env vars (OLLAMA_URL / WHISPER_URL).
// The helpers themselves live in ./ollama-servers.js (no import cycles).

import {
  OllamaServer,
  readOllamaServers,
  writeOllamaServers,
  resolveOllamaServerUrl,
  resolveAgentOllamaUrl,
} from './ollama-servers.js';

// Re-export so existing `from './status-server.js'` importers keep working.
export { OllamaServer, readOllamaServers, writeOllamaServers, resolveOllamaServerUrl, resolveAgentOllamaUrl };

// Live built-in tool vocabulary, for the pinned-tools control in Settings: the
// same toolsets module the agent-runner's ranker draws from, imported from its
// compiled dist. Cached after the first load; on any import failure the pool
// is empty and the dashboard shows the current pins only.
let cachedToolPool: string[] | null = null;
async function readToolPool(): Promise<string[]> {
  if (cachedToolPool) return cachedToolPool;
  try {
    const m = (await import('../dist/agent-runner/toolsets.js')) as { TOOLSETS?: Record<string, { tools?: unknown[] }> };
    const names = Object.values(m.TOOLSETS || {})
      .flatMap((t) => (Array.isArray(t?.tools) ? t.tools : []))
      .filter((n): n is string => typeof n === 'string' && !!n);
    // MCP servers are pinnable too: one entry per ENABLED server, named
    // mcp__<server> — the runner treats it as a prefix pin covering every
    // tool that server exposes (its tool list lives only in the runner's
    // live connection, so a per-tool pool here would always be stale).
    const mcpEntries = loadMcpServers()
      .filter((s) => s.enabled)
      .map((s) => `mcp__${s.name}`);
    cachedToolPool = [...new Set([...names, ...mcpEntries])].sort();
  } catch (err: any) {
    logger.warn({ err: err?.message ?? err }, 'tool pool unavailable — pinned-tools select shows current pins only');
    cachedToolPool = [];
  }
  return cachedToolPool;
}


// ── First-run setup: small Ollama models + OpenCode free cloud helper ──────
const SETUP_OLLAMA_MODELS = [
    { model: 'qwen3.5:0.8b', label: 'Small local model — Mercury (rolling conversation memory / compaction)' },
    { model: 'qwen3-embedding:0.6b', label: 'Embeddings — semantic recall + tool selection' },
];
const SETUP_CLOUD_BASE = 'https://opencode.ai/zen/v1';
const SETUP_CLOUD_FALLBACK_MODELS = [
    'big-pickle', 'deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free',
    'flint-v1.1-free', 'iceman-free', 'nemotron-3.5-lightning-free',
    'nemotron-3.5-super-vl-free', 'hy4-flash-free',
];

const MARM_EMBED_MODEL = 'Xenova/jina-embeddings-v2-small-en';

function setupMarmCacheDir(): string {
    return process.env.FASTEMBED_CACHE_PATH || path.join(os.homedir(), '.cache', 'fastembed');
}

function setupMarmRepoDir(cacheDir = setupMarmCacheDir()): string {
    return path.join(cacheDir, `models--${MARM_EMBED_MODEL.replace('/', '--')}`);
}

function setupMarmEmbeddingsInstalled(cacheDir = setupMarmCacheDir()): { installed: boolean; rev: string } {
    try {
        const ref = fs.readFileSync(path.join(setupMarmRepoDir(cacheDir), 'refs', 'main'), 'utf8').trim();
        if (!/^[0-9a-f]{40}$/.test(ref)) return { installed: false, rev: '' };
        const snap = path.join(setupMarmRepoDir(cacheDir), 'snapshots', ref);
        const ok = fs.existsSync(path.join(snap, 'config.json'))
            && fs.existsSync(path.join(snap, 'tokenizer.json'))
            && fs.existsSync(path.join(snap, 'onnx', 'model.onnx'));
        return { installed: ok, rev: ref };
    } catch {
        return { installed: false, rev: '' };
    }
}

async function setupDownloadMarmEmbeddings(): Promise<{ cacheDir: string; rev: string; model: string; alreadyInstalled: boolean }> {
    const cacheDir = setupMarmCacheDir();
    const cur = setupMarmEmbeddingsInstalled(cacheDir);
    if (cur.installed) return { cacheDir, rev: cur.rev, model: MARM_EMBED_MODEL, alreadyInstalled: true };
    const hdr = { 'User-Agent': 'warden-setup' };
    const infoRes = await fetch(`https://huggingface.co/api/models/${MARM_EMBED_MODEL}`, { headers: hdr, signal: AbortSignal.timeout(20000) });
    if (!infoRes.ok) throw new Error(`HuggingFace model info failed: ${infoRes.status}`);
    const info: any = await infoRes.json();
    const rev = String(info?.sha || '');
    if (!/^[0-9a-f]{40}$/.test(rev)) throw new Error('HuggingFace returned an invalid revision');
    const treeRes = await fetch(`https://huggingface.co/api/models/${MARM_EMBED_MODEL}/tree/${rev}?recursive=true`, { headers: hdr, signal: AbortSignal.timeout(20000) });
    if (!treeRes.ok) throw new Error(`HuggingFace file list failed: ${treeRes.status}`);
    const tree: any = await treeRes.json();
    const wanted = new Set(['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'preprocessor_config.json']);
    const files = new Set<string>();
    if (Array.isArray(tree)) {
        for (const e of tree) {
            if (!e || e.type !== 'file') continue;
            const rel = String(e.path || '');
            if (wanted.has(rel) || /^onnx\/[^/]+\.onnx$/.test(rel)) files.add(rel);
        }
    }
    if (!files.has('onnx/model.onnx')) files.add('onnx/model.onnx');
    const snapDir = path.join(setupMarmRepoDir(cacheDir), 'snapshots', rev);
    for (const rel of files) {
        const dest = path.join(snapDir, rel);
        if (!dest.startsWith(snapDir + path.sep)) throw new Error('bad file path');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const r = await fetch(`https://huggingface.co/${MARM_EMBED_MODEL}/resolve/${rev}/${rel}`, {
            headers: hdr,
            signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        if (!r.ok) throw new Error(`HuggingFace download failed for ${rel}: ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync(dest, buf);
    }
    const refsDir = path.join(setupMarmRepoDir(cacheDir), 'refs');
    fs.mkdirSync(refsDir, { recursive: true });
    // HF hub expects the ref file to contain exactly the 40-char revision (no newline).
    fs.writeFileSync(path.join(refsDir, 'main'), rev);
    return { cacheDir, rev, model: MARM_EMBED_MODEL, alreadyInstalled: false };
}

function setupOllamaBase(): string {
    return (process.env.OLLAMA_NATIVE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
}

function setupStrataInstalled(): boolean {
    const home = os.homedir();
    return fs.existsSync(path.join(home, '.local', 'share', 'strata', 'terminal'))
        || fs.existsSync(path.join(home, '.local', 'share', 'strata', 'Strata-data'))
        || fs.existsSync(path.join(home, '.local', 'bin', 'strata'));
}

function setupEndpointsFile(): string {
    return path.resolve(process.env.WARDEN_ENDPOINTS_FILE || path.join(process.cwd(), 'data', 'llm-endpoints.json'));
}

async function setupFetchJson(url: string, opts: RequestInit = {}, timeoutMs = 8000): Promise<{ ok: boolean; status: number; data: any; text: string }> {
    try {
        const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
        const text = await r.text();
        let data: any = null;
        try { data = JSON.parse(text); } catch { /* non-json */ }
        return { ok: r.ok, status: r.status, data, text };
    } catch (e: any) {
        return { ok: false, status: 0, data: null, text: String(e?.message || e) };
    }
}

async function setupOllamaInstalled(): Promise<{ up: boolean; installed: Set<string> }> {
    const installed = new Set<string>();
    const r = await setupFetchJson(`${setupOllamaBase()}/api/tags`, {}, 3000);
    if (r.ok && r.data && Array.isArray(r.data.models)) {
        for (const m of r.data.models) {
            const n = String(m?.name || '').trim();
            if (!n) continue;
            installed.add(n);
            if (!n.includes(':')) installed.add(n + ':latest');
        }
        return { up: true, installed };
    }
    return { up: false, installed };
}

async function setupCloudModelRefs(): Promise<string[]> {
    const out: string[] = [];
    const base = `http://127.0.0.1:${process.env.SHIM_PORT || 11435}`;
    const r = await setupFetchJson(`${base}/api/tags`, {}, 3000);
    if (r.ok && r.data && Array.isArray(r.data.models)) {
        for (const m of r.data.models) {
            const n = String(m?.name || '');
            if (n.startsWith('cloud/opencode/')) out.push(n);
        }
    }
    return out;
}

async function setupDiscoverOpencodeModels(): Promise<string[]> {
    const refs = await setupCloudModelRefs();
    if (refs.length) return refs.map((x) => x.replace(/^cloud\/opencode\//, ''));
    const r = await setupFetchJson(`${SETUP_CLOUD_BASE}/models`, {
        headers: { 'User-Agent': 'opencode/latest/1.0/cli', 'x-opencode-client': 'cli' },
    }, 8000);
    const models: string[] = [];
    if (r.ok && r.data && Array.isArray(r.data.data)) {
        for (const m of r.data.data) {
            const cost = (m?.cost?.text) || {};
            const inp = cost?.input?.price;
            const outp = cost?.output?.price;
            const apis = m?.api || {};
            if (inp === 0 && outp === 0 && (apis['chat-completions'] || apis.responses)) {
                const id = String(m?.id || '').trim();
                if (id && !models.includes(id)) models.push(id);
            }
        }
    }
    return models.length ? models : SETUP_CLOUD_FALLBACK_MODELS.slice();
}

async function handleSettings(res: http.ServerResponse): Promise<void> {
  const envVals = readEnvFile([
    'CALENDAR_TOKEN',
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET',
    'TZ', 'OLLAMA_URL',
    'SELECTION_SEMANTIC', 'SELECTION_EMBED_MODEL', 'SELECTION_EMBED_KEEP_ALIVE',
    'SELECTION_SEMANTIC_WEIGHT', 'SELECTION_LEXICAL_WEIGHT', 'SELECTION_NAME_BONUS',
    'SELECTION_EMBED_TIMEOUT_MS',
  ]);
  const googleId = process.env.GOOGLE_CLIENT_ID || envVals.GOOGLE_CLIENT_ID || '';
  const googleSecret = process.env.GOOGLE_CLIENT_SECRET || envVals.GOOGLE_CLIENT_SECRET || '';
  const msId = process.env.MICROSOFT_CLIENT_ID || envVals.MICROSOFT_CLIENT_ID || '';
  const msSecret = process.env.MICROSOFT_CLIENT_SECRET || envVals.MICROSOFT_CLIENT_SECRET || '';
  const drivingForces = listDrivingForces();
  // Iris (the single toolcall agent — byte merged in 2026-09-05) reads one
  // model + ctx from the local:subagent_model/_ctx wire that the dashboard
  // "Toolcall model" row writes. Mercury has its OWN model + ctx rows and
  // keys (mercury:model / local:mercury_ctx), mirrored into the same fields below.
  const toolcallModel = getRouterState('local:subagent_model') || '';
  const toolcallCtx = getRouterState('local:subagent_ctx') || '';
  json(res, {
    assistantName: ASSISTANT_NAME,
    localAssistantName: LOCAL_ASSISTANT_NAME,
    timezone: envVals.TZ || TIMEZONE,
    idleTimeout: IDLE_TIMEOUT,
    groupsDir: GROUPS_DIR,
    // Read OLLAMA_URL live (process.env, updated by the save handler, then the
    // .env file) rather than the boot-cached config constant — otherwise the
    // field keeps showing the value captured at startup and a saved change
    // appears to revert until a restart.
    ollamaUrl: process.env.OLLAMA_URL || envVals.OLLAMA_URL || OLLAMA_URL,
    ollamaModel: process.env.OLLAMA_MODEL || '',
    ollamaChatModel: process.env.OLLAMA_CHAT_MODEL || OLLAMA_CHAT_MODEL,
    defaultModelMode: DEFAULT_MODEL_MODE,
    // Max tokens one reply may generate. NOT ctx — this is the output cap, and
    // a blank row means the built-in default applies.
    maxOutputTokens: getRouterState('local:max_output_tokens') || '',
    vulkanModel: getRouterState('vulkan:model') || '',
    taskmasterModel: getRouterState('taskmaster:model') || '',
    taskmasterV2: isTaskmasterV2Enabled(),
    taskmasterModelAvailable: getTaskmasterModelStatus()?.available ?? null,
    taskmasterModelStatus: getTaskmasterModelStatus(),
    taskLoopModel: getRouterState('task-loop:model') || '',
    taskLoopWorkers: Number(getRouterState('task-loop:workers') || '1') === 2 ? 2 : 1,
    taskLoopCloudWorkers: getCloudWorkersLimit(),
    // Which model runs the plan-mode planning stage: atlas (default) or vulkan.
    planModel: (getRouterState('plan:model') || 'atlas') === 'vulkan' ? 'vulkan' : 'atlas',
    // One-tap escalation: while on, Atlas (the chat/background seat) runs the
    // Vulkan model. The previous Atlas model is remembered so turning it off
    // restores it.
    escalateVulkan: !!(
      getRouterState('vulkan:model') &&
      getRouterState('atlas:model') === getRouterState('vulkan:model')
    ),
    // Supervisor = the completion verdict on finished jobs. Blank = verdicts
    // run the Atlas model. supervisorEnabled toggles the verdict pass.
    supervisorModel: getRouterState('supervisor:model') || '',
    supervisorEnabled: getRouterState('supervisor:enabled') !== 'false',
    // Per-agent models — each agent has its own concrete model (no blank/inherit).
    // Iris (the single toolcall agent) runs on the dashboard "Toolcall model" row.
    irisModel: toolcallModel,
    artemisModel: getRouterState('artemis:model') || '',
    // Sentry has its own model wire (sentry:model) — report the real
    // configured value, inheriting the Atlas model for display when
    // blank (the runner falls back the same way).
    sentryModel: getRouterState('sentry:model') || getRouterState('atlas:model'),
    drivingForce: getRouterState('atlas:driving_force') || '',
    drivingForces,
    councilSkepticModel: getRouterState('council:skeptic_model') || '',
    councilPragmatistModel: getRouterState('council:pragmatist_model') || '',
    councilSynthesistModel: getRouterState('council:synthesist_model') || '',
    securitySatelliteIp: getSatelliteIp(),
    // ── Consolidated role URLs (Servers card) ───────────────────────────────
    wardenUrl: getRouterState('warden:url') || '',
    audioServerUrl: getRouterState('audio:url') || '',
    satelliteUrl: getRouterState('satellite:url') || '',
    transcriptionUrl: getRouterState('transcription:whisper_url') || process.env.WHISPER_URL || '',
    transcriptionApiUrl: getRouterState('transcription:whisper_api_url') || process.env.WHISPER_API_URL || '',
    ollamaServers: readOllamaServers(),
    ollamaDefaultServerId: getRouterState('ollama:default_server') || '',
    vulkanOllamaServer: getRouterState('vulkan:ollama_server') || '',
    ollamaEnabled: getRouterState('ollama_enabled') === 'true',
    runner: getRouterState('backend:runner') || 'ollama',
    hybridPrivacy: getRouterState('hybrid_privacy') || '',
    localPrivateModel: getRouterState('local:private_model') || '',
    calendarToken: process.env.CALENDAR_TOKEN || envVals.CALENDAR_TOKEN || '',
    google_client_id: googleId,
    microsoft_client_id: msId,
    google_configured: !!(googleId && googleSecret),
    microsoft_configured: !!(msId && msSecret),
    // Atlas (background jobs) — the dashboard row picks a different model for
    // background work than the chat seat uses.
    atlasModel: (getRouterState('atlas:model') || '').replace(/^local:/, ''),
    atlasCtx: getRouterState('local:atlas_ctx') || '',
    subagentCtx: getRouterState('local:subagent_ctx') || '',
    toolsCtx: getRouterState('local:tools_ctx') || '',
    // Per-agent num_ctx overrides — blank means the model's native window.
    // Iris (the single toolcall agent) uses the dashboard "Toolcall model" row.
    irisCtx: toolcallCtx,
    artemisCtx: getRouterState('local:artemis_ctx') || '',
    vulkanCtx: getRouterState('local:vulkan_ctx') || '',
    taskmasterCtx: getRouterState('local:taskmaster_ctx') || '',
    // Sentry ctx: real per-agent key (local:sentry_ctx), inheriting the
    // Atlas ctx for display (the runner falls back the same way).
    sentryCtx: getRouterState('local:sentry_ctx') || getRouterState('local:atlas_ctx'),
    mercuryMode: getRouterState('mercury:mode') || 'full',
    // Ops model — the ONE model choice for heavy utility tools and external
    // integrations (today: Stonks analysis + MARM topic model). Saved to
    // router_state, then propagated to the components' own configs
    // (src/ops-model.ts) — neither reads router_state itself.
    opsModel: getRouterState('ops:model') || '',
    // Mercury has its own model (mercury:model) — report the real value.
    mercuryModel: getRouterState('mercury:model') || '',
    mercuryCtx: getRouterState('local:mercury_ctx') || toolcallCtx,
    mercuryKeepAlive: getRouterState('local:mercury_keep_alive') || '',
    // Per-agent Ollama keep_alive (-1 = resident, 300 = 5 min). Set by the
    // dashboard "Keep alive" checkboxes on the Atlas/Toolcall rows.
    atlasKeepAlive: getRouterState('local:atlas_keep_alive') || '',
    toolcallKeepAlive: getRouterState('local:toolcall_keep_alive') || '',
    // Default apps: capability -> 'builtin' | 'mcp:<server>'. One row per
    // capability so a new capability needs no schema change.
    defaultApps: readDefaultApps(),
    pinnedTools: readPinnedTools(),
    // Live built-in tool names (see readToolPool) — the checkbox pool for the
    // pinned-tools control, so pins are picked from real tools, never typed.
    toolPool: await readToolPool(),
    defaultAppCapabilities: DEFAULT_APP_CAPABILITIES,
    // The Thinking row's stored value, handed back verbatim — no coercion, no
    // guessing. Whatever the dropdown saved is what the runner receives.
    thinking: getRouterState('thinking')
      || getRouterState('local:thinking')
      || '',
    verbose: true,
    // Minutes of user-message idle before the Atlas context auto-clears.
    // 0 = never. Default 0 (off) — see src/index.ts idle-context-clear block for
    // why a desktop assistant must not auto-clear on idle. Set by the Model
    // Configuration card.
    contextIdleClearMinutes: getRouterState('atlas:context_idle_clear_minutes') || '0',
    // Mercury compaction schedule (runs on the 2s poll loop, idle-gated).
    // interval: compact at least this often (default 30, 0 = off).
    // downtime: also compact after this long with no user activity (default 5, 0 = off).
    mercuryTurns: getRouterState('mercury:turns') || '30',
    mercuryIdleMinutes: getRouterState('mercury:idle_minutes') || '5',
    // Rolling history window: the last N messages are always verbatim, and
    // how many messages BEFORE that window Mercury summarizes.
    mercuryRecentMessages: getRouterState('mercury:recent_messages') || '30',
    mercuryCompactBlock: getRouterState('mercury:compact_block') || '200',
    // Rolling semantic recall: how many recent messages are indexed, and how
    // many relevant older turns are injected per turn (beyond the verbatim window).
    recallWindow: getRouterState('recall:window') || '200',
    recallTopK: getRouterState('recall:topk') || '6',
    // Tool retrieval (semantic + lexical). Read live so a save shows the new
    // value without a restart; defaults match the agent-runner module.
    selectionSemantic: process.env.SELECTION_SEMANTIC || envVals.SELECTION_SEMANTIC || '1',
    selectionEmbedModel: process.env.SELECTION_EMBED_MODEL || envVals.SELECTION_EMBED_MODEL || 'qwen3-embedding:0.6b',
    selectionEmbedKeepAlive: process.env.SELECTION_EMBED_KEEP_ALIVE || envVals.SELECTION_EMBED_KEEP_ALIVE || '24h',
    selectionSemanticWeight: process.env.SELECTION_SEMANTIC_WEIGHT || envVals.SELECTION_SEMANTIC_WEIGHT || '0.8',
    selectionLexicalWeight: process.env.SELECTION_LEXICAL_WEIGHT || envVals.SELECTION_LEXICAL_WEIGHT || '0.2',
    selectionNameBonus: process.env.SELECTION_NAME_BONUS || envVals.SELECTION_NAME_BONUS || '0.25',
    selectionEmbedTimeoutMs: process.env.SELECTION_EMBED_TIMEOUT_MS || envVals.SELECTION_EMBED_TIMEOUT_MS || '2500',
  });
}

async function handleSettingsSave(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJson(await parseBody(req)) as Record<string, unknown>;
  const envMap: Record<string, string> = {
    assistantName: 'ASSISTANT_NAME',
    localAssistantName: 'LOCAL_ASSISTANT_NAME',
    timezone: 'TZ',
    idleTimeout: 'IDLE_TIMEOUT',
    ollamaUrl: 'OLLAMA_URL',
    ollamaModel: 'OLLAMA_MODEL',
    ollamaChatModel: 'OLLAMA_CHAT_MODEL',
    defaultModelMode: 'DEFAULT_MODEL_MODE',
    calendarToken: 'CALENDAR_TOKEN',
    google_client_id: 'GOOGLE_CLIENT_ID',
    google_client_secret: 'GOOGLE_CLIENT_SECRET',
    microsoft_client_id: 'MICROSOFT_CLIENT_ID',
    microsoft_client_secret: 'MICROSOFT_CLIENT_SECRET',
    selectionSemantic: 'SELECTION_SEMANTIC',
    selectionEmbedModel: 'SELECTION_EMBED_MODEL',
    selectionEmbedKeepAlive: 'SELECTION_EMBED_KEEP_ALIVE',
    selectionSemanticWeight: 'SELECTION_SEMANTIC_WEIGHT',
    selectionLexicalWeight: 'SELECTION_LEXICAL_WEIGHT',
    selectionNameBonus: 'SELECTION_NAME_BONUS',
    selectionEmbedTimeoutMs: 'SELECTION_EMBED_TIMEOUT_MS',
  };

  // Router-state settings (not env vars)
  if (body.hybridPrivacy !== undefined) {
    setRouterState('hybrid_privacy', String(body.hybridPrivacy));
  }
  if (body.localPrivateModel !== undefined) {
    setRouterState('local:private_model', String(body.localPrivateModel));
  }
  if (body.vulkanModel !== undefined) {
    setRouterState('vulkan:model', String(body.vulkanModel || ''));
  }
  if (body.taskmasterModel !== undefined) {
    setRouterState('taskmaster:model', String(body.taskmasterModel || ''));
    void refreshTaskmasterModelStatus(undefined, true);
  }
if (body.taskLoopModel !== undefined) {
    setRouterState('task-loop:model', String(body.taskLoopModel || ''));
}
  if (body.taskLoopWorkers !== undefined) {
    const n = Number(body.taskLoopWorkers);
    setRouterState('task-loop:workers', n === 2 ? '2' : '1');
  }
  if (body.taskLoopCloudWorkers !== undefined) {
    setRouterState('task-loop:cloud-workers', String(getCloudWorkersLimit(body.taskLoopCloudWorkers)));
  }
  if (body.planModel !== undefined) {
    // Plan-stage model: 'vulkan' hands the whole plan-mode planning stage to
    // the step-up; anything else resets it to Atlas.
    setRouterState('plan:model', String(body.planModel || '').toLowerCase() === 'vulkan' ? 'vulkan' : 'atlas');
  }
  if (body.escalateVulkan !== undefined) {
    const on = !!body.escalateVulkan;
    const vulkan = getRouterState('vulkan:model') || '';
    if (on) {
      const cur = getRouterState('atlas:model') || '';
      if (cur && cur !== getRouterState('local:atlas_prev_model')) {
        setRouterState('local:atlas_prev_model', cur);
      }
      if (vulkan) setRouterState('atlas:model', vulkan);
    } else {
      const prev = getRouterState('local:atlas_prev_model') || '';
      if (prev) setRouterState('atlas:model', prev);
      setRouterState('local:atlas_prev_model', '');
    }
  }
  if (body.supervisorModel !== undefined) {
    setRouterState('supervisor:model', String(body.supervisorModel || ''));
  }
  if (body.supervisorEnabled !== undefined) {
    setRouterState('supervisor:enabled', body.supervisorEnabled ? 'true' : 'false');
  }
  // Per-agent models — each agent owns its own model (no blank/inherit, no fallback).
  if (body.maxOutputTokens !== undefined) {
    setRouterState('local:max_output_tokens', String(body.maxOutputTokens || ''));
  }
  if (body.irisModel !== undefined) {
    setRouterState('iris:model', String(body.irisModel || ''));
  }
  if (body.artemisModel !== undefined) {
    setRouterState('artemis:model', String(body.artemisModel || ''));
  }
  if (body.sentryModel !== undefined) {
    // Sentry has its own model wire (sentry:model) — saving here changes
    // only Sentry, not the shared Toolcall model.
    setRouterState('sentry:model', String(body.sentryModel || ''));
  }
  if (body.drivingForce !== undefined) {
    const newForce = String(body.drivingForce || '');
    const prevForce = getRouterState('atlas:driving_force') || '';
    setRouterState('atlas:driving_force', newForce);
    // Switching the driving force clears the seat's context: mark the
    // clear time (the host gates <chat_history> on it, and the agent-runner
    // resets its in-memory conversation when it sees the marker change) and
    // advance the message cursor so nothing retries under the old persona.
    if (newForce !== prevForce) {
      const now = new Date().toISOString();
      setRouterState('atlas:context_clear_at', now);
      setRouterState('last_agent_timestamp', now);
      logger.info({ prev: prevForce, next: newForce }, 'Driving force changed — Atlas context cleared');
    }
  }
  if (body.contextIdleClearMinutes !== undefined) {
    setRouterState('atlas:context_idle_clear_minutes', String(body.contextIdleClearMinutes));
  }
  if (body.mercuryTurns !== undefined) {
    setRouterState('mercury:turns', String(body.mercuryTurns));
  }
  if (body.mercuryIdleMinutes !== undefined) {
    setRouterState('mercury:idle_minutes', String(body.mercuryIdleMinutes));
  }
  if (body.mercuryRecentMessages !== undefined) {
    setRouterState('mercury:recent_messages', String(body.mercuryRecentMessages));
  }
  if (body.mercuryCompactBlock !== undefined) {
    setRouterState('mercury:compact_block', String(body.mercuryCompactBlock));
  }
  if (body.recallWindow !== undefined) {
    setRouterState('recall:window', String(body.recallWindow));
  }
  if (body.recallTopK !== undefined) {
    setRouterState('recall:topk', String(body.recallTopK));
  }
  if (body.councilSkepticModel !== undefined) {
    setRouterState('council:skeptic_model', String(body.councilSkepticModel));
  }
  if (body.councilPragmatistModel !== undefined) {
    setRouterState('council:pragmatist_model', String(body.councilPragmatistModel));
  }
  if (body.councilSynthesistModel !== undefined) {
    setRouterState('council:synthesist_model', String(body.councilSynthesistModel));
  }
  // IP of the satellite running the security detector (camera + structured data feed).
  if (body.securitySatelliteIp !== undefined) {
    const ip = String(body.securitySatelliteIp || '').trim();
    setRouterState('security:satellite_ip', ip);
    if (ip) process.env.WARDEN_SECURITY_SATELLITE_IP = ip;
  }
  // ── Consolidated role URLs (Servers card) ─────────────────────────────────
  if (body.wardenUrl !== undefined) {
    setRouterState('warden:url', String(body.wardenUrl || '').trim());
  }
  if (body.audioServerUrl !== undefined) {
    setRouterState('audio:url', String(body.audioServerUrl || '').trim());
  }
  if (body.satelliteUrl !== undefined) {
    setRouterState('satellite:url', String(body.satelliteUrl || '').trim());
  }
  if (body.transcriptionUrl !== undefined) {
    const w = String(body.transcriptionUrl || '').trim();
    setRouterState('transcription:whisper_url', w);
    if (w) process.env.WHISPER_URL = w;
  }
  if (body.transcriptionApiUrl !== undefined) {
    const w = String(body.transcriptionApiUrl || '').trim();
    setRouterState('transcription:whisper_api_url', w);
    if (w) process.env.WHISPER_API_URL = w;
  }
  // Named Ollama servers (up to 3) + which one is default.
  if (body.ollamaServers !== undefined) {
    const arr = Array.isArray(body.ollamaServers) ? body.ollamaServers : [];
    writeOllamaServers(arr.map((s: any) => ({
      id: String(s?.id || ''),
      label: String(s?.label || s?.id || ''),
      url: String(s?.url || ''),
    })));
  }
  if (body.ollamaDefaultServerId !== undefined) {
    setRouterState('ollama:default_server', String(body.ollamaDefaultServerId || ''));
  }
  // Per-headline-agent Ollama server assignment (server id; '' = default).
  if (body.vulkanOllamaServer !== undefined) {
    setRouterState('vulkan:ollama_server', String(body.vulkanOllamaServer || ''));
  }
  // Mirror toolcall model into router_state and live env so subprocess inherits it.
  if (body.ollamaChatModel !== undefined) {
    const mdl = String(body.ollamaChatModel);
    setRouterState('local:subagent_model', mdl);
    if (mdl) process.env.SUBAGENT_MODEL = mdl;
  }
  // Per-agent num_ctx overrides — stored in router_state, read by src/index.ts
  // and passed to the agent-runner via env (ATLAS_NUM_CTX, etc.).
  // Empty string clears the override (agent-runner treats falsy as "use default").
  // Atlas (background jobs) — its own model/ctx, distinct from the chat seat's.
  if (body.atlasModel !== undefined) {
    const atlasPick = String(body.atlasModel || '');
    setRouterState('atlas:model', atlasPick);
    // Atlas is the only model now: the toolcall seats inherit it instead of
    // carrying their own toolcall-ft pin. Setting Atlas in Settings therefore
    // moves byte/dexter/iris/sentry/supervisor and the shared subagent wire.
    for (const seat of ['byte', 'dexter', 'iris', 'sentry', 'supervisor']) {
      setRouterState(`${seat}:model`, atlasPick);
    }
    setRouterState('local:subagent_model', atlasPick);
  }
  // Runner (backend) selection. When Strata, atlas/vulkan are hard-pinned to the
  // two locked Strata models (Qwen4 seat / Flash-4bit escalation) and cannot be
  // changed from the app. Other runners keep their existing models.
  if (body.runner !== undefined) {
    const runner = String(body.runner || 'ollama');
    setRouterState('backend:runner', runner);
    if (runner === 'strata') {
      setRouterState('atlas:model', 'qwen4-35b-a3b-ud-q4_k_xl');
      setRouterState('vulkan:model', 'qwen3.8-flash-next-unsloth-ud-q4_k_xl');
      // Atlas handles its own tool calls now (Qwen4 is fast + a 35B formats them
      // better than a small iris model); point the toolcall agent at Qwen4 too.
      setRouterState('local:subagent_model', 'qwen4-35b-a3b-ud-q4_k_xl');
    }
  }
  if (body.atlasCtx !== undefined) {
    setRouterState('local:atlas_ctx', String(body.atlasCtx || ''));
  }
  if (body.subagentCtx !== undefined) {
    setRouterState('local:subagent_ctx', String(body.subagentCtx || ''));
  }
  // Per-agent Ollama keep_alive (-1 = resident, 300 = 5 min) — set by the
  // dashboard "Keep alive" checkboxes (Atlas / Toolcall model).
  if (body.atlasKeepAlive !== undefined) {
    setRouterState('local:atlas_keep_alive', String(body.atlasKeepAlive || ''));
  }
  if (body.toolcallKeepAlive !== undefined) {
    setRouterState('local:toolcall_keep_alive', String(body.toolcallKeepAlive || ''));
  }
  if (body.mercuryKeepAlive !== undefined) {
    setRouterState('local:mercury_keep_alive', String(body.mercuryKeepAlive || ''));
  }
  if (body.toolsCtx !== undefined) {
    setRouterState('local:tools_ctx', String(body.toolsCtx || ''));
  }
  // Per-agent num_ctx overrides — blank clears to the model's native window.
  if (body.irisCtx !== undefined) {
    setRouterState('local:iris_ctx', String(body.irisCtx || ''));
  }
  if (body.artemisCtx !== undefined) {
    setRouterState('local:artemis_ctx', String(body.artemisCtx || ''));
  }
  if (body.vulkanCtx !== undefined) {
    setRouterState('local:vulkan_ctx', String(body.vulkanCtx || ''));
  }
  if (body.taskmasterCtx !== undefined) {
    setRouterState('local:taskmaster_ctx', String(body.taskmasterCtx || ''));
  }
  if (body.sentryCtx !== undefined) {
    // Sentry ctx is its own wire (local:sentry_ctx).
    setRouterState('local:sentry_ctx', String(body.sentryCtx || ''));
  }
  if (body.mercuryMode !== undefined) {
    setRouterState('mercury:mode', String(body.mercuryMode || 'full'));
  }
  if (body.mercuryModel !== undefined) {
    setRouterState('mercury:model', String(body.mercuryModel || ''));
  }
  if (body.mercuryCtx !== undefined) {
    setRouterState('local:mercury_ctx', String(body.mercuryCtx || ''));
  }
  if (body.opsModel !== undefined) {
    const v = String(body.opsModel || '').trim();
    setRouterState('ops:model', v);
    if (v) propagateOpsModel(v);
  }
  // Push every per-agent ctx + keep_alive override just written into process.env
  // so they take effect IMMEDIATELY for fresh-spawn sub-agents (the scan/digest
  // one-shots inherit { ...process.env }) and the persistent child's next re-sync.
  // Without this, dashboard Toolcall ctx / keep-alive changes only applied at the
  // next Warden restart — so the scan/digest kept loading granite at the native
  // 2048 ctx with 300s keep_alive instead of the configured toolcall ctx / -1.
  syncAgentCtxEnv();
  // Thinking default — stored globally and mirrored to owner JID so the
  // seat picks it up on the next turn without requiring a restart.
  if (body.pinned_tools !== undefined) {
    const v = Array.isArray(body.pinned_tools) ? body.pinned_tools.join(',') : String(body.pinned_tools || '');
    setRouterState('local:pinned_tools', v);
  }
  if (body.default_apps !== undefined) {
    const src = (body.default_apps && typeof body.default_apps === 'object') ? body.default_apps as Record<string, unknown> : {};
    for (const cap of DEFAULT_APP_CAPABILITIES) {
      const v = String(src[cap] ?? '').trim();
      // 'builtin' (or empty) clears the row — the built-in provider is the
      // absence of an override, so there is nothing to store for it.
      setRouterState(`default_app:${cap}`, v && v !== 'builtin' ? v : '');
    }
  }
  if (body.thinking !== undefined) {
    // Store the value the dropdown submitted, verbatim. Coercing it here is how
    // the row and the <select> drifted apart; the runner reads this exact value.
    setRouterState('thinking', String(body.thinking));
  }
  // Track whether any router-state settings were saved
  const hadRouterState = body.planModel !== undefined || body.escalateVulkan !== undefined ||
    body.runner !== undefined || body.hybridPrivacy !== undefined || body.localPrivateModel !== undefined ||
    body.vulkanModel !== undefined || body.supervisorModel !== undefined || body.drivingForce !== undefined ||
    body.irisModel !== undefined || body.artemisModel !== undefined ||
    body.sentryModel !== undefined ||
    body.irisCtx !== undefined || body.artemisCtx !== undefined ||
    body.vulkanCtx !== undefined || body.taskmasterModel !== undefined || body.taskLoopModel !== undefined || body.taskLoopWorkers !== undefined || body.taskLoopCloudWorkers !== undefined || body.taskmasterCtx !== undefined ||
    body.atlasModel !== undefined || body.atlasCtx !== undefined ||
    body.sentryCtx !== undefined ||
    body.councilSkepticModel !== undefined ||
    body.councilPragmatistModel !== undefined || body.councilSynthesistModel !== undefined ||
    body.securitySatelliteIp !== undefined || body.mercuryMode !== undefined ||
    body.contextIdleClearMinutes !== undefined ||
    body.mercuryTurns !== undefined || body.mercuryIdleMinutes !== undefined ||
    body.mercuryRecentMessages !== undefined || body.mercuryCompactBlock !== undefined ||
    body.recallWindow !== undefined || body.recallTopK !== undefined ||
    body.mercuryModel !== undefined || body.mercuryCtx !== undefined || body.mercuryKeepAlive !== undefined ||
    body.opsModel !== undefined ||
    body.maxOutputTokens !== undefined ||
    body.thinking !== undefined ||
    body.default_apps !== undefined ||
    body.pinned_tools !== undefined ||
    body.wardenUrl !== undefined || body.audioServerUrl !== undefined ||
    body.satelliteUrl !== undefined ||
    body.transcriptionUrl !== undefined || body.transcriptionApiUrl !== undefined ||
    body.ollamaServers !== undefined ||
    body.ollamaDefaultServerId !== undefined ||
    body.vulkanOllamaServer !== undefined;

  const vars: Record<string, string> = {};
  for (const [key, envKey] of Object.entries(envMap)) {
    if (body[key] !== undefined && body[key] !== null) {
      vars[envKey] = String(body[key]);
    }
  }

  if (Object.keys(vars).length === 0 && !hadRouterState) return error(res, 'No settings provided');

  if (Object.keys(vars).length > 0) {
    const { writeEnvVars } = await import('./env.js');
    writeEnvVars(vars);
  }

  // Update process.env so changes take effect immediately without restart
  for (const [envKey, val] of Object.entries(vars)) {
    process.env[envKey] = val;
  }

  // If assistant name changed, update all group WARDEN.md files and trigger patterns
  const newName = vars.ASSISTANT_NAME;
  if (newName && newName !== ASSISTANT_NAME) {
    const oldName = ASSISTANT_NAME;
    // Update WARDEN.md files in all group folders
    try {
      const groupDirs = fs.readdirSync(GROUPS_DIR, { withFileTypes: true });
      for (const d of groupDirs) {
        if (!d.isDirectory()) continue;
        const claudePath = path.join(GROUPS_DIR, d.name, 'WARDEN.md');
        if (!fs.existsSync(claudePath)) continue;
        let content = fs.readFileSync(claudePath, 'utf-8');
        const updated = content
          .replace(new RegExp(`# ${oldName}\\b`, 'g'), `# ${newName}`)
          .replace(new RegExp(`You are ${oldName}\\b`, 'g'), `You are ${newName}`)
          .replace(new RegExp(`@${oldName}\\b`, 'gi'), `@${newName}`)
          .replace(new RegExp(`\\*\\*Name:\\*\\* ${oldName}\\b`, 'g'), `**Name:** ${newName}`);
        if (updated !== content) {
          fs.writeFileSync(claudePath, updated);
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to update WARDEN.md files with new assistant name');
    }

    // Update trigger patterns in registered_groups — multi-user layer removed;
    // triggers are gone. Skip.
  }

  return json(res, { ok: true, restart: true });
}

function readFtpConfig(folder: string): any | null {
  const p = path.join(GROUPS_DIR, folder, 'ftp-config.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function writeFtpConfig(folder: string, config: any): void {
  const p = path.join(GROUPS_DIR, folder, 'ftp-config.json');
  fs.writeFileSync(p, JSON.stringify(config, null, 2));
}

function readPushManifest(folder: string): Record<string, string> {
  const p = path.join(GROUPS_DIR, folder, '.last-push.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}

const SKIP_FILES = new Set(['WARDEN.md', 'MEMORY.md', 'TODO.md', 'NOTES.md', 'JOURNAL.md', 'HEARTBEAT.md', 'config.json', 'topics.json', 'ftp-config.json', '.last-push.json']);
const SKIP_DIRS = new Set(['logs', '.claude']);

function buildFileManifest(rootDir: string): Record<string, string> {
  const manifest: Record<string, string> = {};
  function scan(dir: string, prefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') && entry.name !== '.htaccess') continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        scan(full, rel);
      } else {
        if (SKIP_FILES.has(entry.name)) continue;
        const hash = crypto.createHash('md5').update(fs.readFileSync(full)).digest('hex');
        manifest[rel] = hash;
      }
    }
  }
  scan(rootDir, '');
  return manifest;
}

function writePushManifest(folder: string, manifest: Record<string, string>): void {
  const p = path.join(GROUPS_DIR, folder, '.last-push.json');
  fs.writeFileSync(p, JSON.stringify(manifest));
}

// handleWebDev + userCanAccessFolder removed — never dispatched, depended on
// the removed multi-user layer.

const OLLAMA_THINKING_PATH = path.join(
  process.cwd(),
  'data',
  'config',
  'ollama-thinking.json',
);

function readOllamaThinking(): Record<string, boolean> {
  try {
    const raw = fs.readFileSync(OLLAMA_THINKING_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed)) {
        out[k] = !!v;
      }
      return out;
    }
  } catch {}
  return {};
}

function writeOllamaThinking(thinking: Record<string, boolean>): void {
  const dir = path.dirname(OLLAMA_THINKING_PATH);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(OLLAMA_THINKING_PATH, JSON.stringify(thinking, null, 2));
}

const OLLAMA_FRIENDLY_NAMES_PATH = path.join(
  process.cwd(),
  'data',
  'config',
  'ollama-model-names.json',
);

function readOllamaFriendlyNames(): Record<string, string> {
  try {
    const raw = fs.readFileSync(OLLAMA_FRIENDLY_NAMES_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
      return out;
    }
  } catch {}
  return {};
}

function writeOllamaFriendlyNames(names: Record<string, string>): void {
  const dir = path.dirname(OLLAMA_FRIENDLY_NAMES_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(names)) {
    if (typeof k === 'string' && typeof v === 'string' && v.trim()) {
      clean[k] = v.trim();
    }
  }
  fs.writeFileSync(OLLAMA_FRIENDLY_NAMES_PATH, JSON.stringify(clean, null, 2));
}

async function handleOllamaTest(res: http.ServerResponse): Promise<void> {
  const { readEnvFile } = await import('./env.js');
  const envVars = readEnvFile(['OLLAMA_URL', 'OLLAMA_MODEL']);
  const ollamaUrl = process.env.OLLAMA_URL || envVars.OLLAMA_URL || 'http://127.0.0.1:11434';
  const ollamaModel = process.env.OLLAMA_MODEL || envVars.OLLAMA_MODEL || '';
  const friendlyNames = readOllamaFriendlyNames();
  try {
    const resp = await fetch(`${ollamaUrl}/api/tags`);
    if (!resp.ok) {
      json(res, { ok: false, error: 'Ollama responded with ' + resp.status, friendlyNames });
      return;
    }
    const data = (await resp.json()) as { models?: Array<{ name: string; size?: number; details?: { runner?: string } }> };
    const models: string[] = [];
    const modelSizes: Record<string, number> = {};
    const runners: Record<string, string> = {};
    for (const m of (data.models || [])) {
      if (!m || !m.name) continue;
      models.push(m.name);
      if (typeof m.size === 'number' && m.size > 0) modelSizes[m.name] = m.size;
      const r = m.details?.runner;
      if (r) runners[m.name] = r;
    }
    const hasModel = models.some(
      (n: string) =>
        n === ollamaModel || n.startsWith(ollamaModel.split(':')[0]),
    );
    const thinkingConfig = readOllamaThinking();
    const cloudModels = [...CLOUD_MODELS];
    for (const n of models) {
      if (n.startsWith('cloud/')) {
        const label = n.split('/').pop() || n;
        if (!cloudModels.some((c) => c.id === n)) cloudModels.push({ id: n, label: label + ' (OpenCode free)', provider: 'opencode' });
      }
    }
    json(res, { ok: true, model: ollamaModel, available: hasModel, models, modelSizes, runners, friendlyNames, cloudModels, thinking: thinkingConfig });
  } catch {
    const thinkingConfig = readOllamaThinking();
    json(res, { ok: false, error: 'Cannot reach Ollama at ' + ollamaUrl, friendlyNames, modelSizes: {}, runners: {}, cloudModels: CLOUD_MODELS, thinking: thinkingConfig });
  }
}

/** GET /api/ollama/servers — list the configured named Ollama servers with a
 *  reachability + model probe of each (GET /api/tags). Used by the dashboard
 *  "Servers" card to verify each endpoint. The legacy single-server
 *  /api/ollama/test still probes the default/global endpoint. */
async function handleOllamaServers(res: http.ServerResponse): Promise<void> {
  const servers = readOllamaServers();
  const defaultServerId = getRouterState('ollama:default_server') || '';
  const probed = await Promise.all(servers.map(async (s) => {
    const base = s.url.replace(/\/+$/, '');
    try {
      const resp = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(4000) });
      if (!resp.ok) return { id: s.id, label: s.label, url: s.url, ok: false, error: `HTTP ${resp.status}`, models: [] as string[] };
      const data = (await resp.json()) as { models?: Array<{ name: string }> };
      return { id: s.id, label: s.label, url: s.url, ok: true, error: null as string | null, models: (data.models || []).map((m) => m.name) };
    } catch (e: any) {
      return { id: s.id, label: s.label, url: s.url, ok: false, error: String(e?.message ?? e), models: [] as string[] };
    }
  }));
  json(res, { servers: probed, defaultServerId });
}

async function handleOllamaModelNames(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method === 'GET') {
    json(res, { names: readOllamaFriendlyNames() });
    return;
  }
  if (req.method === 'POST') {
    const body = parseJson(await parseBody(req)) as { names?: Record<string, string> };
    if (!body || typeof body.names !== 'object' || body.names === null) {
      return error(res, 'names object required');
    }
    try {
      writeOllamaFriendlyNames(body.names);
      json(res, { ok: true });
    } catch (e) {
      logger.error({ err: e }, 'Failed to write ollama friendly names');
      error(res, 'Failed to save', 500);
    }
    return;
  }
  error(res, 'Method not allowed', 405);
}

async function handleOllamaToggle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJson(await parseBody(req)) as Record<string, unknown>;
  const enabled = body.enabled === true;
  setRouterState('ollama_enabled', enabled ? 'true' : 'false');
  json(res, { ok: true, enabled });
}

// getUserGroupScope removed — depended on the removed multi-user layer.

// handleGroups removed — /api/groups/* is 410-gated at the routing layer.

function handleTasks(res: http.ServerResponse): void {
  json(res, { tasks: deps.getAllTasks() });
}

// --- V2 helpers ---

function searchFiles(
  dir: string,
  query: string,
  results: Array<{ name: string; path: string; type: string }>,
  limit: number,
): void {
  if (results.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (results.length >= limit) return;
    if (entry.isDirectory()) {
      searchFiles(path.join(dir, entry.name), query, results, limit);
    } else if (entry.name.toLowerCase().includes(query.toLowerCase())) {
      const rel = path.relative(GROUPS_DIR, path.join(dir, entry.name));
      results.push({
        name: entry.name,
        path: rel,
        type: path.extname(entry.name).slice(1) || 'file',
      });
    }
  }
}

// --- V2 API handlers ---

async function handleSearch(
  res: http.ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  const q = params.get('q');
  if (!q) return error(res, 'Missing query parameter "q"');

  const messages = searchMessages(q, 'web:dashboard', 10).map((m) => ({
    id: m.id,
    content_snippet: m.content.slice(0, 200),
    chat_jid: m.chat_jid,
    timestamp: m.timestamp,
  }));
  const files: Array<{ name: string; path: string; type: string }> = [];
  searchFiles(GROUPS_DIR, q, files, 10);
  const tasks = searchTasks(q, 10).map((t) => ({
    id: t.id,
    prompt_snippet: t.prompt.slice(0, 200),
    status: t.status,
  }));
  json(res, { messages, files, tasks });
}

function handleActivity(
  res: http.ServerResponse,
  params: URLSearchParams,
): void {
  const limit = Math.min(
    Math.max(1, parseInt(params.get('limit') || '20', 10)),
    100,
  );
  const items: Array<{
    type: string;
    title: string;
    detail: string;
    timestamp: string;
    group?: string;
  }> = [];

  const groups = deps.registeredGroups();
  const jidToFolder = new Map<string, string>();
  for (const [jid, g] of Object.entries(groups)) jidToFolder.set(jid, g.folder);

  for (const msg of getRecentMessages(limit)) {
    items.push({
      type: 'message',
      title: msg.sender_name || 'Unknown',
      detail: msg.content.slice(0, 200),
      timestamp: msg.timestamp,
      group: jidToFolder.get(msg.chat_jid),
    });
  }

  const allTasks = deps.getAllTasks();
  for (const task of allTasks.slice(0, limit)) {
    if (task.last_run) {
      items.push({
        type: 'task',
        title: `Task: ${task.prompt.slice(0, 60)}`,
        detail: `Status: ${task.status}`,
        timestamp: task.last_run,
        group: task.group_folder,
      });
    }
  }

  items.sort((a, b) => (b.timestamp > a.timestamp ? 1 : -1));
  json(res, { items: items.slice(0, limit) });
}

function handleNotifications(
  res: http.ServerResponse,
  params: URLSearchParams,
): void {
  const since = params.get('since') || '1970-01-01T00:00:00.000Z';
  const botMessages = getBotMessagesSince('web:dashboard', since, 50);
  json(res, {
    count: botMessages.length,
    items: botMessages.map((m) => ({
      id: m.id,
      preview: m.content.slice(0, 200),
      timestamp: m.timestamp,
    })),
  });
}

// Single broadcast SSE — replaces per-user /api/users/:id/notifications.
// All connected dashboard clients receive every notification (single-user system).
function handleNotificationsSse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('data: {"type":"connected"}\n\n');
  const bucket = '__broadcast__';
  drainNotifQueue(bucket);
  if (!sseClients.has(bucket)) sseClients.set(bucket, []);
  sseClients.get(bucket)!.push(res);
  const keepalive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch { clearInterval(keepalive); }
  }, 30000);
  req.on('close', () => {
    clearInterval(keepalive);
    const clients = sseClients.get(bucket) || [];
    const filtered = clients.filter((c) => c !== res);
    if (filtered.length > 0) sseClients.set(bucket, filtered);
    else sseClients.delete(bucket);
  });
}

// --- External agent API (/api/ext/*) ---
// Application-level bearer-token auth for external callers (ChatGPT custom GPT
// Actions, remote agents). Scoped to messaging + task delegation only — no
// unrestricted system administration. Tokens are 256-bit random strings whose
// sha256 hashes live in data/external-auth/tokens.json (mode 0600, gitignored).
const EXT_RATE_LIMIT = parseInt(process.env.EXTERNAL_RATE_LIMIT || '60', 10);
const EXT_RATE_WINDOW_MS = parseInt(process.env.EXTERNAL_RATE_WINDOW_MS || '60000', 10);

async function handleExternalApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  const token = extractBearer(req);
  const record = token ? validateExternalToken(token) : null;

  // Audit every external request — allowed or denied.
  auditExternal({
    path: pathname,
    method,
    ip: getClientIp(req),
    authed: !!record,
    tokenLabel: record?.label || null,
  });

  if (!record) return; // caller falls through to the 401 in the dispatcher

  if (!externalRateLimit(record.tokenHash)) {
    res.setHeader('Retry-After', String(Math.ceil(EXT_RATE_WINDOW_MS / 1000)));
    return error(res, `rate limit exceeded (${EXT_RATE_LIMIT} req/${EXT_RATE_WINDOW_MS / 1000}s)`, 429);
  }

  // ---- Messaging: POST /api/ext/messages (send to a conversation) ----
  if (pathname === '/api/ext/messages' && method === 'POST') {
    const body = parseJson(await parseBody(req)) as any;
    if (!body.text) return error(res, 'text required');
    const jid = body.conversation_id || getMainJid() || WEB_DASHBOARD_JID;
    deps.sendChannelMessage(jid, body.text).catch(() => {});
    const msg: NewMessage = {
      id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      chat_jid: jid,
      sender: 'assistant',
      sender_name: body.sender_name || 'External Agent',
      content: body.text,
      timestamp: new Date().toISOString(),
      is_from_me: false,
      is_bot_message: true,
      idea: getRouterState('idea') || '',
    };
    deps.storeMessage(msg);
    return json(res, { ok: true, id: msg.id, conversation_id: jid });
  }

  // ---- Messaging: GET /api/ext/messages (read a conversation) ----
  if (pathname === '/api/ext/messages' && method === 'GET') {
    const params = new URLSearchParams(req.url?.split('?')[1] || '');
    const jid = params.get('conversation_id') || getMainJid() || WEB_DASHBOARD_JID;
    const since = params.get('since') || '';
    const limit = parseInt(params.get('limit') || '50', 10);
    const messages = deps
      .getMessagesForDashboard(jid, since, limit)
      .filter((m: any) => !(m.content || '').startsWith('AWARENESS'));
    return json(res, { conversation_id: jid, messages });
  }

  // ---- Tasks: POST /api/ext/tasks (delegate a task; async — poll for result) ----
  if (pathname === '/api/ext/tasks' && method === 'POST') {
    const body = parseJson(await parseBody(req)) as any;
    if (!body.prompt || !body.schedule_type || !body.schedule_value) {
      return error(res, 'prompt, schedule_type and schedule_value required');
    }
    const VALID = ['cron', 'interval', 'once'];
    if (!VALID.includes(body.schedule_type)) return error(res, 'Invalid schedule type');
    let nextRun: string | null = null;
    try {
      if (body.schedule_type === 'cron') {
        nextRun = CronExpressionParser.parse(body.schedule_value, { tz: TIMEZONE }).next().toISOString();
      } else if (body.schedule_type === 'interval') {
        const ms = parseInt(body.schedule_value, 10);
        if (isNaN(ms) || ms <= 0) return error(res, 'invalid interval');
        nextRun = new Date(Date.now() + ms).toISOString();
      } else {
        const relMs = parseRelativeDuration(body.schedule_value);
        if (relMs !== null) {
          nextRun = new Date(Date.now() + relMs).toISOString();
        } else {
          const d = new Date(body.schedule_value);
          if (isNaN(d.getTime())) return error(res, 'invalid timestamp');
          nextRun = d.toISOString();
        }
      }
    } catch {
      return error(res, 'invalid schedule_value');
    }
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    createTask({
      id: taskId,
      chat_jid: body.conversation_id || OWNER_JID,
      prompt: body.prompt,
      schedule_type: body.schedule_type as 'cron' | 'interval' | 'once',
      schedule_value: body.schedule_value,
      context_mode: body.context_mode || 'isolated',
      kind: body.kind === 'alarm' ? 'alarm' : (body.kind === 'task' ? 'task' : 'automation'),
      next_run: nextRun,
      status: 'active',
      created_at: new Date().toISOString(),
    });
    return json(res, { task_id: taskId, status: 'created', poll: `/api/ext/tasks/${taskId}` }, 201);
  }

  // ---- Tasks: GET /api/ext/tasks/:id (poll a task's state/result) ----
  const taskMatch = pathname.match(/^\/api\/ext\/tasks\/(.+)$/);
  if (taskMatch && method === 'GET') {
    const task = getTaskById(taskMatch[1]);
    if (!task) return error(res, 'task not found', 404);
    return json(res, {
      task_id: task.id,
      status: task.status,
      next_run: (task as any).next_run ?? null,
      last_result: (task as any).last_result ?? null,
    });
  }

  // ---- Tasks: GET /api/ext/tasks (list) ----
  if (pathname === '/api/ext/tasks' && method === 'GET') {
    const tasks = deps.getAllTasks().slice(0, 50);
    return json(res, {
      tasks: tasks.map((t: any) => ({ task_id: t.id, status: t.status, next_run: t.next_run ?? null })),
    });
  }

  // ---- Audit log viewer ----
  if (pathname === '/api/ext/audit' && method === 'GET') {
    const params = new URLSearchParams(req.url?.split('?')[1] || '');
    return json(res, { audit: readExternalAudit(parseInt(params.get('limit') || '100', 10)) });
  }

  // ---- Token management (loopback/LAN only — never reachable with just a token) ----
  if (pathname.startsWith('/api/ext/tokens')) {
    if (!isLoopbackOrLan(req.socket.remoteAddress || '')) return error(res, 'token management is loopback-only', 403);
    if (method === 'GET') return json(res, { tokens: listExternalTokens() });
    if (method === 'POST' && pathname === '/api/ext/tokens/mint') {
      const body = parseJson(await parseBody(req)) as any;
      const token = mintExternalToken(body?.label || 'external');
      // Plaintext is shown exactly once — only the sha256 hash is stored.
      return json(res, { token, note: 'store this now; it is never recoverable' }, 201);
    }
    if (method === 'DELETE') {
      const body = parseJson(await parseBody(req)) as any;
      const ok = revokeExternalToken(body?.token || '');
      return json(res, { revoked: ok });
    }
  }

  return error(res, 'not found', 404);
}
function handleHealth(res: http.ServerResponse): void {
  // Gateway busy gate: while Taskmaster or the task loop is running locally,
  // tell the gateway this box is busy (503 + Retry-After) so it fails over or
  // shows the node as temporarily Busy instead of routing work here.
  const taskModeOn = getRouterState('task:mode') === '1';
  let loopBusy = false;
  try {
    const ls: any = getTaskLoopStatus();
    const phase = String(ls?.phase || '');
    loopBusy = !!ls?.enabled && (!!ls?.busy
      || (!!ls?.inProgress && ['planning', 'executing', 'testing'].includes(phase)));
  } catch { /* ignore */ }
  const tmPlanning = taskModeOn && (
    getRouterState('task:plan_requested') === '1' || getRouterState('task:phase') === 'planning');
  const actualWork = getLiveJobs().length > 0 || getLiveSyncJobs().length > 0
    || Number(getLiveStatus().jobs || 0) > 0;
  const manualBusy = getRouterState('health:busy') === '1';
  if (manualBusy) {
    const rawRetry = Number(getRouterState('health:busy_retry') || '10800');
    const retry = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.floor(rawRetry) : 10800;
    const msg = String(getRouterState('health:busy_message') || 'busy');
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': String(retry),
    });
    res.end(JSON.stringify({ error: msg, retry_after: retry }));
    return;
  }
  if (tmPlanning || loopBusy || actualWork) {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': '1200',
    });
    res.end(JSON.stringify({ error: 'busy', retry_after: 1200 }));
    return;
  }
  const mem = process.memoryUsage();
  json(res, {
    status: 'ok',
    uptime: Math.floor((Date.now() - deps.startedAt) / 1000),
    memory: {
      used: `${Math.round(mem.rss / 1024 / 1024)}MB`,
      total: `${Math.round(os.totalmem() / 1024 / 1024)}MB`,
    },
    database: 'ok',
  });
}

function handleSkills(res: http.ServerResponse): void {
  const installed: Record<string, boolean> = {};
  // Channel detection
  const channelsDir = path.resolve(process.cwd(), 'src', 'channels');
  installed['add-telegram'] = fs.existsSync(
    path.join(channelsDir, 'telegram.ts'),
  );
  installed['add-slack'] = fs.existsSync(path.join(channelsDir, 'slack.ts'));
  installed['add-discord'] = fs.existsSync(
    path.join(channelsDir, 'discord.ts'),
  );
  installed['add-gmail'] =
    fs.existsSync(path.resolve(process.cwd(), 'src', 'gmail.ts')) ||
    fs.existsSync(path.resolve(process.cwd(), 'src', 'channels', 'gmail.ts'));
  installed['x-integration'] = fs.existsSync(
    path.resolve(process.cwd(), 'src', 'x-integration.ts'),
  );
  // Feature detection
  installed['add-image-vision'] = fs.existsSync(
    path.resolve(process.cwd(), 'src', 'image.ts'),
  );
  installed['add-parallel'] = fs.existsSync(
    path.resolve(process.cwd(), 'src', 'parallel.ts'),
  );
  // Skill detection
  const skillsDir = path.resolve(process.cwd(), 'data', 'skills');
  installed['agent-browser'] = fs.existsSync(
    path.join(skillsDir, 'agent-browser', 'SKILL.md'),
  );
  // Real user skills from data/skills — the set the agent actually loads.
  // enabled=false when frontmatter carries `disabled: true` (PATCH toggle).
  const user: Record<string, { enabled: boolean }> = {};
  try {
    for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(skillsDir, e.name, 'SKILL.md');
      if (!fs.existsSync(p)) continue;
      let enabled = true;
      try {
        const fm = fs.readFileSync(p, 'utf8').split(/^---\s*$/m)[1] ?? '';
        enabled = !/^disabled:\s*true\s*$/m.test(fm);
      } catch { /* unreadable — show as enabled */ }
      user[e.name] = { enabled };
    }
  } catch { /* skills dir missing */ }
  json(res, { installed, user });
}

async function handleTasksCrud(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<void> {
  // POST /api/tasks — create
  if (req.method === 'POST' && pathname === '/api/tasks') {
    const body = parseJson(await parseBody(req)) as any;
    if (!body.prompt || !body.schedule_type || !body.schedule_value) {
      return error(res, 'Missing required fields');
    }
    const VALID_SCHEDULE_TYPES = ['cron', 'interval', 'once'] as const;
    if (!VALID_SCHEDULE_TYPES.includes(body.schedule_type)) {
      return error(res, 'Invalid schedule type');
    }
    const scheduleType = body.schedule_type as 'cron' | 'interval' | 'once';
    let nextRun: string | null = null;
    if (scheduleType === 'cron') {
      try {
        nextRun = CronExpressionParser.parse(body.schedule_value, {
          tz: TIMEZONE,
        })
          .next()
          .toISOString();
      } catch {
        return error(res, 'Invalid schedule');
      }
    } else if (scheduleType === 'interval') {
      const ms = parseInt(body.schedule_value, 10);
      if (isNaN(ms) || ms <= 0) return error(res, 'Invalid interval');
      nextRun = new Date(Date.now() + ms).toISOString();
    } else if (scheduleType === 'once') {
      const relMs = parseRelativeDuration(body.schedule_value);
      if (relMs !== null) {
        nextRun = new Date(Date.now() + relMs).toISOString();
      } else {
        const d = new Date(body.schedule_value);
        if (isNaN(d.getTime())) return error(res, 'Invalid timestamp');
        nextRun = d.toISOString();
      }
    }
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    createTask({
      id: taskId,
      chat_jid: body.chat_jid || OWNER_JID,
      prompt: body.prompt,
      schedule_type: scheduleType,
      schedule_value: body.schedule_value,
      context_mode: body.context_mode || 'isolated',
      kind: body.kind === 'alarm' || body.kind === 'automation' || body.kind === 'task' ? body.kind : 'automation',
      next_run: nextRun,
      status: 'active',
      created_at: new Date().toISOString(),
    });
    return json(res, { id: taskId, status: 'created' }, 201);
  }

  // PATCH /api/tasks/:id — update status or schedule_value
  const patchMatch = pathname.match(/^\/api\/tasks\/(.+)$/);
  if (req.method === 'PATCH' && patchMatch) {
    const task = getTaskById(patchMatch[1]);
    if (!task) return error(res, 'Task not found', 404);
    const body = parseJson(await parseBody(req)) as any;
    const updates: any = {};
    if (body.status && ['active', 'paused'].includes(body.status)) {
      updates.status = body.status;
    }
    if (body.kind === 'alarm' || body.kind === 'automation' || body.kind === 'task') {
      updates.kind = body.kind;
    }
    if (typeof body.schedule_value === 'string' && body.schedule_value.trim()) {
      const sv = body.schedule_value.trim();
      try {
        CronExpressionParser.parse(sv, { tz: TIMEZONE }).next();
        updates.schedule_value = sv;
        updates.next_run = CronExpressionParser.parse(sv, { tz: TIMEZONE }).next().toISOString();
      } catch {
        return error(res, 'Invalid schedule', 400);
      }
    }
    if (Object.keys(updates).length > 0) updateTask(patchMatch[1], updates);
    return json(res, { id: patchMatch[1], ...updates });
  }

  // DELETE /api/tasks/bulk — delete active / inactive / all
  if (req.method === 'DELETE' && pathname === '/api/tasks/bulk') {
    const body = parseJson(await parseBody(req)) as any;
    const filter = body.filter;
    if (!['active', 'inactive', 'all'].includes(filter)) {
      return error(res, "filter must be 'active', 'inactive', or 'all'");
    }
    const tasks = getAllTasks();
    const toDelete = tasks.filter((t) =>
      filter === 'all' ? true : filter === 'active' ? t.status !== 'paused' : t.status === 'paused',
    );
    for (const t of toDelete) deleteTask(t.id);
    return json(res, { deleted: toDelete.length });
  }

  // DELETE /api/tasks/:id
  const deleteMatch = pathname.match(/^\/api\/tasks\/(.+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const task = getTaskById(deleteMatch[1]);
    if (!task) return error(res, 'Task not found', 404);
    deleteTask(deleteMatch[1]);
    return json(res, { id: deleteMatch[1], status: 'deleted' });
  }

  return error(res, 'Not found', 404);
}

// --- Vault handlers removed — /api/vault is 410-gated (local agent, no PII vault). ---

// handleWorkTasks removed — /api/work-tasks is 410-gated at the routing layer.

// handleUsers removed — /api/users/* and /api/companies/* are 410-gated.

// --- Session Links (removed; /api/session-links is 410-gated) ---

// handleSessionLinks removed.

// --- Agent process control ---

async function handleAgentKill(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  await parseBody(req); // drain body (POST may carry a JSON blob)
  try {
    const killed = killCurrentAgent();
    logger.info({ killed }, 'Agent kill requested via dashboard');
    return json(res, { ok: true, killed });
  } catch (err: any) {
    logger.warn({ err }, 'Failed to kill agent');
    return json(res, { ok: false, killed: false, error: err.message });
  }
}

async function handleChatStop(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  scopeUserId?: string,
): Promise<void> {
  const body = parseJson(await parseBody(req)) as any;
  const jid = typeof body.jid === 'string' && body.jid ? body.jid : (getMainJid() || '');
  // Multi-user scope check removed; single-user Warden has no per-user gates.
  void scopeUserId;
  // For the single-user backend, also stop the in-process agent directly.
  // body.hard = true → immediate SIGKILL (the "stop" panic word).
  // Non-hard stops now soft-INTERRUPT the current turn instead of killing the
  // runner child: the warm child (model, indexes, MCP connections) survives, so
  // the next message doesn't pay a multi-second cold boot. If no persistent
  // child exists to interrupt, fall back to the legacy kill.
  let killed: boolean;
  if (body.hard) {
    killed = killCurrentAgent(true);
  } else {
    killed = cancelCurrentTurn();
    if (!killed) killed = killCurrentAgent(false);
  }
  if (body.soft) {
    // Soft stop: queue is a stub now; no-op.
    deps.queue.closeStdin(jid);
    logger.info({ jid }, 'Chat processing soft-stopped (queue is a stub)');
  } else {
    const stopped = deps.queue.stopGroup(jid);
    if (stopped) {
      logger.info({ jid }, 'Chat processing stopped by user');
    }
  }
  // Always clear the stale processing flag so dashboards stop showing "thinking".
  setRouterState('agent:processing', 'false');
  // Advance the message cursor so the stopped request is not retried.
  if (body.advance_cursor) {
    try {
      const since = getRouterState('last_agent_timestamp') || '';
      const pending = getMessagesSince(jid, since, ASSISTANT_NAME, 500);
      if (pending.length > 0) {
        const latest = pending[pending.length - 1]!.timestamp;
        setRouterState('last_agent_timestamp', latest);
        logger.info({ jid, latest }, 'Cursor advanced on user stop');
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to advance cursor on stop');
    }
  }
  return json(res, { ok: true, killed });
}

// Clear the Atlas context — the "New Thought" button. Sets the
// context-clear marker (the agent-runner resets its in-memory conversation
// when it sees this timestamp change, and the host gates <chat_history> on
// it) so the next message starts fresh, and advances the message cursor so
// nothing retries under the old context. Mirrors what a driving-force switch
// does, without changing the persona.
async function handleClearContext(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJson(await parseBody(req)) as any;
  const jid = typeof body.jid === 'string' && body.jid ? body.jid : (getMainJid() || '');
  const now = new Date().toISOString();
  setRouterState('atlas:context_clear_at', now);
  setRouterState('last_agent_timestamp', now);
  logger.info({ jid }, 'Context cleared (New Thought)');
  return json(res, { ok: true });
}

// Clear the conversation FOR REAL — the "Clear Conversation" button. New
// Thought only resets the live context window; this additionally deletes the
// chat's stored message log and wipes the mercury summary (file + state), so
// the chat starts from zero: nothing in the DB, nothing in compaction,
// nothing in the runner's window.
async function handleClearConversation(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = parseJson(await parseBody(req)) as any;
  const jid = typeof body.jid === 'string' && body.jid ? body.jid : (getMainJid() || '');
  const now = new Date().toISOString();
  // Same context-reset semantics as New Thought: the agent-runner drops its
  // in-memory conversation when the marker changes, and the cursor advance
  // stops any in-flight batch from being answered under the old context.
  setRouterState('atlas:context_clear_at', now);
  setRouterState('last_agent_timestamp', now);
  // Compaction state: both the file (the prompt-rendered summary) and the
  // raw router-state JSON must go, or the next merge re-seeds from old facts.
  setRouterState('mercury:state', '');
  try {
    const root = String(process.env.WORKSPACE_ROOT || '').replace(/^~(?=\/|$)/, process.env.HOME ?? '');
    if (root) fs.rmSync(path.join(root, 'MERCURY_MEMORY.md'), { force: true });
  } catch (err: any) {
    logger.warn({ err: err?.message ?? err }, 'Mercury summary file not removed on clear-conversation');
  }
  try {
    clearChatMessages(jid);
  } catch (err: any) {
    return error(res, `failed to delete messages: ${err?.message ?? err}`);
  }
  logger.info({ jid }, 'Conversation cleared (messages deleted, mercury reset)');
  return json(res, { ok: true });
}


// Rate limiter for authentication-sensitive endpoints (login, signup, password reset)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const signupAttempts = new Map<string, { count: number; resetAt: number }>();
const resetAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_RATE_LIMIT = 10;
const LOGIN_RATE_WINDOW = 60 * 1000; // 10 attempts per minute per IP
const SIGNUP_RATE_LIMIT = 3;
const SIGNUP_RATE_WINDOW = 60 * 60 * 1000; // 1 hour
const RESET_RATE_LIMIT = 5;
const RESET_RATE_WINDOW = 60 * 1000; // 5 attempts per minute per IP

// Real client IP: the server sits behind a Cloudflare tunnel, so the socket
// address is always the local tunnel endpoint. Prefer CF-Connecting-IP, then
// the first X-Forwarded-For hop, then the socket address (direct LAN access).
function getClientIp(req: http.IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// --- Friends surface guard (Tailscale vs local) ---
// Warden binds 0.0.0.0 so a peer can reach the friends routes over the
// tailnet, but the owner dashboard + owner API must never be reachable from
// a peer. The friends mesh uses Tailscale's CGNAT range (100.64.0.0/10), so
// "local" = loopback or a private LAN; anything else may reach ONLY the
// peer-facing friends routes (which carry their own per-friendship
// encryption + auth). The socket address is used directly — never a forwarded
// header, which a peer could spoof to look local.
const PEER_FRIENDS_ROUTES = new Set([
  '/api/friends/whoami',
  '/api/friends/invite',
  '/api/friends/accept',
  '/api/friends/ping',
  '/api/friends/message',
  '/api/friends/room-post',
  '/api/friends/share',
  '/api/friends/request',
  '/api/friends/task',
  '/api/friends/bbs/post',
  '/api/friends/bbs/recent',
  '/api/friends/bbs/file',
  '/api/friends/patch',
  // BotNet MCP gate — NOT trusted by virtue of reaching it: the handler
  // itself demands a caller bearer token (src/botnet-mcp.ts). Listed here so
  // callers on the tailnet aren't 403'd before the token check.
  '/mcp/botnet',
]);

function isLoopbackOrLan(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  if (ip === '::1' || v4 === '127.0.0.1' || v4.startsWith('127.')) return true;
  if (/^10\./.test(v4)) return true;
  if (/^192\.168\./.test(v4)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(v4)) return true;
  return false;
}

// --- Security frame-server proxy (the "eyes") ---
// The security detector (RF-DETR + webcam) runs on a separate host (the laptop)
// and serves a frame server on 8765. The UI never reaches 8765 directly — the
// Warden server proxies it "the same as any" tab. The host IP is getSatelliteIp()
// (an explicit user setting set by run.sh; defaults to the Warden server itself,
// so an unconfigured proxy fails clearly at 127.0.0.1:8765 rather than hitting a
// wrong IP). No fallbacks: surface the satellite's status/body on failure.

/** Fetch the 8765 frame server. Returns the Response on success (caller reads
 *  it); throws on network error or non-2xx. */
// --- Voice ---

async function handleVoice(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = await parseBody(req);
  if (!body || body.length === 0) return error(res, 'No audio data');

  // Extract jid and sender_name from query string
  const { params } = parseUrl(req.url || '/');
  const jid = params.get('jid');
  if (!jid) return error(res, 'jid required');
  const senderName = params.get('sender_name') || OWNER_NAME;

  try {
    const transcript = await transcribeLocal(body, 'wav');
    if (!transcript) return error(res, 'Transcription failed', 500);

    // Store as a regular message and trigger the agent
    const msg: NewMessage = {
      id: `voice-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      chat_jid: jid,
      sender: 'dashboard',
      sender_name: senderName,
      content: transcript,
      timestamp: new Date().toISOString(),
      is_from_me: true,
      is_bot_message: false,
      idea: getRouterState('idea') || '',
    };
    deps.storeMessage(msg);

    // Relay to actual channel if not web-only
    if (!jid.startsWith('web:')) {
      deps.sendChannelMessage(jid, transcript).catch((err: any) => {
        logger.warn({ err, jid }, 'Failed to relay voice message to channel');
      });
    }

    return json(res, { ok: true, transcript, id: msg.id });
  } catch (err: any) {
    logger.error({ err }, 'Voice transcription error');
    return error(res, 'Transcription error', 500);
  }
}

// --- Server ---

// ── Heartbeat ───────────────────────────────────────────────────────────
// A periodic task the user configures from the dashboard: instructions
// (stored in heartbeat.json + mirrored to HEARTBEAT.md, which runTask
// injects into the prompt for `heartbeat-*` tasks), an enabled flag, a
// model, and an hourly cron. Enabling creates/updates a `heartbeat-owner`
// scheduled task so it fires and shows in the Ops Scheduled tab; disabling
// pauses the row (kept for history and visibility). Seeded paused on boot
// so the row always exists — the user sees it and can Resume it.
const HEARTBEAT_TASK_ID = 'heartbeat-owner';
const DEFAULT_HEARTBEAT_CRON = '45 * * * *'; // hourly, offset from the iris-digest crons (:07/:17/:30)
const HEARTBEAT_PROMPT = 'Run the heartbeat instructions for the owner group.';

function ownerGroupDir(): string {
  return path.join(GROUPS_DIR, 'owner');
}
function heartbeatJsonPath(): string {
  return path.join(ownerGroupDir(), 'heartbeat.json');
}
function readHeartbeatConfig(): { content: string; enabled: boolean; model: string; cron: string } {
  try {
    const j = JSON.parse(fs.readFileSync(heartbeatJsonPath(), 'utf8'));
    return {
      content: typeof j.content === 'string' ? j.content : '',
      enabled: !!j.enabled,
      model: typeof j.model === 'string' ? j.model : '',
      cron: typeof j.cron === 'string' && j.cron ? j.cron : DEFAULT_HEARTBEAT_CRON,
    };
  } catch {
    return { content: '', enabled: false, model: '', cron: DEFAULT_HEARTBEAT_CRON };
  }
}
function writeHeartbeatConfig(cfg: { content: string; enabled: boolean; model: string; cron: string }): void {
  fs.mkdirSync(ownerGroupDir(), { recursive: true });
  fs.writeFileSync(
    heartbeatJsonPath(),
    JSON.stringify({ content: cfg.content ?? '', enabled: !!cfg.enabled, model: cfg.model ?? '', cron: cfg.cron || DEFAULT_HEARTBEAT_CRON }, null, 2),
  );
  // Mirror instructions to HEARTBEAT.md; runTask injects that file into the
  // prompt for heartbeat-* tasks (see task-scheduler.ts).
  try { fs.writeFileSync(path.join(ownerGroupDir(), 'HEARTBEAT.md'), cfg.content ?? ''); } catch {}
}
function syncHeartbeatTask(cfg: { enabled: boolean; cron: string }): void {
  const cron = cfg.cron || DEFAULT_HEARTBEAT_CRON;
  let nextRun: string | null = null;
  try { nextRun = CronExpressionParser.parse(cron, { tz: TIMEZONE }).next().toISOString(); } catch {}
  const status: 'active' | 'paused' = cfg.enabled ? 'active' : 'paused';
  const existing = getTaskById(HEARTBEAT_TASK_ID);
  if (existing) {
    updateTask(HEARTBEAT_TASK_ID, {
      schedule_type: 'cron', schedule_value: cron, status, prompt: HEARTBEAT_PROMPT,
      ...(nextRun ? { next_run: nextRun } : {}),
    });
  } else {
    createTask({
      id: HEARTBEAT_TASK_ID, chat_jid: OWNER_JID, prompt: HEARTBEAT_PROMPT,
      schedule_type: 'cron', schedule_value: cron, context_mode: 'isolated', kind: 'automation',
      next_run: nextRun ?? new Date().toISOString(), status, created_at: new Date().toISOString(),
    });
  }
}
// Boot seed: make sure the heartbeat row exists (paused, default cron) so it
// is visible in the Ops Scheduled tab before the user ever opens the dashboard.
function ensureHeartbeatTask(): void {
  if (getRouterState('tasks:no_seed') === '1') return;
  if (!getTaskById(HEARTBEAT_TASK_ID)) syncHeartbeatTask(readHeartbeatConfig());
}

// ── Goal heartbeat / task loop ──────────────────────────────────────────────
// Config + loop logic live in goal-heartbeat.ts / task-loop.ts so the status
// API, the scheduler, and the agent-runner all share one definition.


export function startStatusServer(d: StatusDeps): void {
  deps = d;
  startInboxCacheWarmer();
  startBrowserGate();

  // --- Email ---

  async function handleEmail(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    params: URLSearchParams,
    scopeUserId?: string,
  ): Promise<void> {
    // GET /api/email/accounts - list accounts
    if (req.method === 'GET' && pathname === '/api/email/accounts') {
      const userId = scopeUserId ?? (params.get('userId') || undefined);
      const accounts = getEmailAccounts(userId || null);
      const safe = accounts.map((a) => ({ ...a, password: '***' }));
      return json(res, { accounts: safe });
    }

    // POST /api/email/accounts - create account
    if (req.method === 'POST' && pathname === '/api/email/accounts') {
      const buf = await parseBody(req);
      const data = parseJson(buf) as any;
      if (!data.name || !data.email || !data.imap_host || !data.smtp_host || !data.username || !data.password) {
        return error(res, 'Missing required fields: name, email, imap_host, smtp_host, username, password');
      }
      const account = createEmailAccount({
        name: data.name,
        email: data.email,
        imap_host: data.imap_host,
        imap_port: data.imap_port,
        smtp_host: data.smtp_host,
        smtp_port: data.smtp_port,
        username: data.username,
        password: data.password,
        use_tls: data.use_tls,
        read_only: data.read_only !== false,
        enabled: data.enabled,
        user_id: scopeUserId ?? (data.user_id || null),
        outbound_guard: data.outbound_guard ? true : false,
        outbound_allowlist: data.outbound_allowlist || null,
        outbound_max_recipients: data.outbound_max_recipients || 0,
      });
      return json(res, { ok: true, account: { ...account, password: '***' } }, 201);
    }

    // PUT /api/email/accounts/:id - update account
    const accountMatch = pathname.match(/^\/api\/email\/accounts\/([^/]+)$/);
    // Ownership gate for mutations: a scoped user may only touch their own accounts.
    // 404 (not 403) so account IDs of other tenants are not disclosed.
    if (accountMatch && scopeUserId && (req.method === 'PUT' || req.method === 'DELETE')) {
      const existing = getEmailAccount(decodeURIComponent(accountMatch[1]));
      if (!existing || existing.user_id !== scopeUserId) return error(res, 'Account not found', 404);
    }
    if (req.method === 'PUT' && accountMatch) {
      const id = decodeURIComponent(accountMatch[1]);
      const buf = await parseBody(req);
      const data = parseJson(buf) as any;
      const updates: any = {};
      if (data.name !== undefined) updates.name = data.name;
      if (data.email !== undefined) updates.email = data.email;
      if (data.imap_host !== undefined) updates.imap_host = data.imap_host;
      if (data.imap_port !== undefined) updates.imap_port = data.imap_port;
      if (data.smtp_host !== undefined) updates.smtp_host = data.smtp_host;
      if (data.smtp_port !== undefined) updates.smtp_port = data.smtp_port;
      if (data.username !== undefined) updates.username = data.username;
      if (data.password !== undefined) updates.password = data.password;
      if (data.use_tls !== undefined) updates.use_tls = data.use_tls ? 1 : 0;
      if (data.read_only !== undefined) updates.read_only = data.read_only ? 1 : 0;
      if (data.enabled !== undefined) updates.enabled = data.enabled ? 1 : 0;
      // Scoped users cannot reassign account ownership
      if (data.user_id !== undefined && !scopeUserId) updates.user_id = data.user_id;
      if (data.outbound_guard !== undefined) updates.outbound_guard = data.outbound_guard ? 1 : 0;
      if (data.outbound_allowlist !== undefined) updates.outbound_allowlist = data.outbound_allowlist;
      if (data.outbound_max_recipients !== undefined) updates.outbound_max_recipients = data.outbound_max_recipients || 0;

      const updated = updateEmailAccount(id, updates);
      if (!updated) return error(res, 'Account not found', 404);
      return json(res, { ok: true, account: { ...updated, password: '***' } });
    }

    // DELETE /api/email/accounts/:id - delete account
    if (req.method === 'DELETE' && accountMatch) {
      const id = decodeURIComponent(accountMatch[1]);
      const deleted = deleteEmailAccount(id);
      if (!deleted) return error(res, 'Account not found', 404);
      return json(res, { ok: true });
    }

    // GET /api/email/inbox - fetch emails
    if (req.method === 'GET' && pathname === '/api/email/inbox') {
      const accountId = params.get('accountId');
      if (!accountId) return error(res, 'accountId required');
      const folder = params.get('folder') || 'INBOX';
      const limit = parseInt(params.get('limit') || '20', 10);
      const offset = parseInt(params.get('offset') || '0', 10);
      const fresh = params.get('fresh') === '1';
      // Serve from the 5-minute cache unless the caller forces fresh (the
      // dashboard Refresh button). IMAP fetches take seconds; the cache makes
      // tab switches instant and a background timer keeps it warm.
      const cacheKey = `${accountId}:${folder}`;
      const cached = inboxCache.get(cacheKey);
      if (!fresh && cached && Date.now() - cached.fetchedAt < INBOX_CACHE_TTL_MS && cached.emails.length >= limit + offset) {
        const emails = cached.emails.slice(offset, offset + limit);
        return json(res, { emails, cachedAt: new Date(cached.fetchedAt).toISOString() });
      }
      try {
        const allEmails = await fetchEmails(accountId, folder, Math.max(limit + offset, 20));
        inboxCache.set(cacheKey, { emails: allEmails, fetchedAt: Date.now() });
        const emails = allEmails.slice(offset, offset + limit);
        return json(res, { emails });
      } catch (err: any) {
        // IMAP hiccup: fall back to stale cache rather than erroring the tab.
        if (cached) {
          return json(res, { emails: cached.emails.slice(offset, offset + limit), cachedAt: new Date(cached.fetchedAt).toISOString(), stale: true });
        }
        return error(res, err.message, 500);
      }
    }

    // GET /api/email/message - fetch single email by ID
    if (req.method === 'GET' && pathname === '/api/email/message') {
      const accountId = params.get('accountId');
      const emailId = params.get('emailId');
      if (!accountId) return error(res, 'accountId required');
      if (!emailId) return error(res, 'emailId required');
      try {
        const { getEmailById } = await import('./email.js');
        const email = await getEmailById(accountId, emailId);
        if (!email) return error(res, 'Email not found', 404);
        return json(res, { email });
      } catch (err: any) {
        return error(res, err.message, 500);
      }
    }

    // POST /api/email/send - send email
    if (req.method === 'POST' && pathname === '/api/email/send') {
      const buf = await parseBody(req);
      const data = parseJson(buf) as any;
      if (!data.accountId || !data.to || !data.subject || !data.body) {
        return error(res, 'Missing required fields: accountId, to, subject, body');
      }
      // sendEmail enforces read_only at the lowest level
      const result = await sendEmail(data.accountId, data.to, data.subject, data.body);
      if (!result.success) {
        return json(res, { ok: false, error: result.error }, 403);
      }
      return json(res, { ok: true, messageId: result.messageId });
    }

    // POST /api/email/test - test connection
    if (req.method === 'POST' && pathname === '/api/email/test') {
      const buf = await parseBody(req);
      const data = parseJson(buf) as any;
      if (!data.accountId) return error(res, 'accountId required');
      const result = await testConnection(data.accountId);
      return json(res, result);
    }

    // --- Draft endpoints ---
    // GET /api/email/drafts?accountId= - list drafts for account
    if (req.method === 'GET' && pathname === '/api/email/drafts') {
      const accountId = params.get('accountId');
      if (!accountId) return error(res, 'accountId required');
      const drafts = getEmailDraftsByAccount(accountId);
      return json(res, { drafts });
    }

    // DELETE /api/email/drafts/:id - delete a draft
    const deleteDraftMatch = pathname.match(/^\/api\/email\/drafts\/([^/]+)$/);
    if (req.method === 'DELETE' && deleteDraftMatch) {
      const draftId = decodeURIComponent(deleteDraftMatch[1]);
      const deleted = deleteEmailDraft(draftId);
      return json(res, { ok: deleted });
    }

    return error(res, 'Not found', 404);
  }

  async function handleOAuth(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    params: URLSearchParams,
  ): Promise<void> {
    // GET /api/oauth/start - begin OAuth flow
    if (req.method === 'GET' && pathname === '/api/oauth/start') {
      const provider = params.get('provider') as 'google' | 'microsoft';
      const userId = params.get('userId');
      const readOnly = params.get('read_only') !== 'false'; // DEFAULT READ ONLY unless explicitly false
      if (!provider || !userId) return error(res, 'provider and userId required');
      if (provider !== 'google' && provider !== 'microsoft') return error(res, 'Invalid provider');
      try {
        const { startOAuthFlow } = await import('./oauth.js');
        const authUrl = startOAuthFlow(provider, userId, readOnly);
        res.writeHead(302, { Location: authUrl });
        res.end();
        return;
      } catch (err: any) {
        logger.error({ err }, 'OAuth start failed');
        return error(res, err.message, 500);
      }
    }

    // GET /api/oauth/callback - OAuth redirect (no auth required)
    if (req.method === 'GET' && pathname === '/api/oauth/callback') {
      const code = params.get('code');
      const state = params.get('state');
      if (!code || !state) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<html><body><p>Missing code or state parameter.</p></body></html>');
        return;
      }
      try {
        const { handleOAuthCallback } = await import('./oauth.js');
        const result = await handleOAuthCallback(code, state);
        const html = `<html><body><script>
  if (window.opener) {
    window.opener.postMessage({type:'oauth-success',provider:'${result.provider}'}, '*');
  }
  window.close();
</script><p>Connected! You can close this window.</p></body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(html);
      } catch (err: any) {
        logger.error({ err }, 'OAuth callback failed');
        const safeMsg = err.message.replace(/[<>&"]/g, '');
        const html = `<html><body><p>OAuth error: ${safeMsg}</p><button onclick="window.close()">Close</button></body></html>`;
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(html);
      }
      return;
    }

    // GET /api/oauth/accounts - list accounts for user
    if (req.method === 'GET' && pathname === '/api/oauth/accounts') {
      const userId = params.get('userId');
      if (!userId) return error(res, 'userId required');
      try {
        const accounts = getOAuthAccountsByUser(userId).map((a) => ({
          id: a.id,
          provider: a.provider,
          email: a.email,
          calendar_enabled: a.calendar_enabled,
          email_enabled: a.email_enabled,
          enabled: a.enabled,
          last_calendar_sync: a.last_calendar_sync,
          created_at: a.created_at,
        }));
        return json(res, { accounts });
      } catch (err: any) {
        logger.error({ err }, 'Failed to get OAuth accounts');
        return error(res, err.message, 500);
      }
    }

    // DELETE /api/oauth/accounts/:id - revoke account
    const oauthAccountMatch = pathname.match(/^\/api\/oauth\/accounts\/([^/]+)$/);
    if (req.method === 'DELETE' && oauthAccountMatch) {
      const id = decodeURIComponent(oauthAccountMatch[1]);
      try {
        const { revokeOAuthAccount } = await import('./oauth.js');
        await revokeOAuthAccount(id);
        return json(res, { ok: true });
      } catch (err: any) {
        logger.error({ err }, 'Failed to revoke OAuth account');
        return error(res, err.message, 500);
      }
    }

    // PATCH /api/oauth/accounts/:id - update account settings
    if (req.method === 'PATCH' && oauthAccountMatch) {
      const id = decodeURIComponent(oauthAccountMatch[1]);
      try {
        const buf = await parseBody(req);
        const data = parseJson(buf) as Record<string, unknown>;
        const updates: Record<string, unknown> = {};
        if (data.calendar_enabled !== undefined) updates.calendar_enabled = data.calendar_enabled ? 1 : 0;
        if (data.email_enabled !== undefined) updates.email_enabled = data.email_enabled ? 1 : 0;
        if (data.enabled !== undefined) updates.enabled = data.enabled ? 1 : 0;
        const updated = updateOAuthAccountDb(id, updates);
        if (!updated) return error(res, 'Account not found', 404);
        // Strip tokens from response
        const safe = {
          id: updated.id,
          provider: updated.provider,
          email: updated.email,
          calendar_enabled: updated.calendar_enabled,
          email_enabled: updated.email_enabled,
          enabled: updated.enabled,
          last_calendar_sync: updated.last_calendar_sync,
          created_at: updated.created_at,
        };
        return json(res, { ok: true, account: safe });
      } catch (err: any) {
        logger.error({ err }, 'Failed to update OAuth account');
        return error(res, err.message, 500);
      }
    }

    // POST /api/oauth/accounts/:id/reconnect - re-auth an expired account
    const reconnectMatch = pathname.match(/^\/api\/oauth\/accounts\/([^/]+)\/reconnect$/);
    if (req.method === 'POST' && reconnectMatch) {
      const id = decodeURIComponent(reconnectMatch[1]);
      try {
        const { reconnectOAuthAccount } = await import('./oauth.js');
        const authUrl = reconnectOAuthAccount(id);
        res.writeHead(302, { Location: authUrl });
        res.end();
        return;
      } catch (err: any) {
        logger.error({ err }, 'OAuth reconnect failed');
        return error(res, err.message, 500);
      }
    }

    // POST /api/oauth/accounts/:id/sync-calendar - push events to provider
    const syncMatch = pathname.match(/^\/api\/oauth\/accounts\/([^/]+)\/sync-calendar$/);
    if (req.method === 'POST' && syncMatch) {
      const id = decodeURIComponent(syncMatch[1]);
      try {
        const buf = await parseBody(req);
        const data = parseJson(buf) as { eventIds: string[] | 'all_local' };
        if (!data.eventIds) return error(res, 'eventIds required');
        const { pushCalendarEvents } = await import('./calendar-sync.js');
        const result = await pushCalendarEvents(id, data.eventIds);
        return json(res, { ok: true, pushed: result.pushed, errors: result.errors });
      } catch (err: any) {
        logger.error({ err }, 'Calendar sync failed');
        return error(res, err.message, 500);
      }
    }

    // GET /api/oauth/accounts/:id/calendars - list provider calendars (with hidden flag)
    const calListMatch = pathname.match(/^\/api\/oauth\/accounts\/([^/]+)\/calendars$/);
    if (req.method === 'GET' && calListMatch) {
      const id = decodeURIComponent(calListMatch[1]);
      try {
        const { ensureFreshToken, getProviderInstance } = await import('./oauth.js');
        const { getOAuthAccount } = await import('./db.js');
        const oauthAccount = getOAuthAccount(id);
        if (!oauthAccount) return error(res, 'OAuth account not found', 404);
        let hiddenIds = new Set<string>();
        try {
          const parsed = JSON.parse(oauthAccount.hidden_calendars || '[]');
          if (Array.isArray(parsed)) hiddenIds = new Set(parsed);
        } catch { /* ignore */ }
        const token = await ensureFreshToken(id);
        const provider = getProviderInstance(oauthAccount.provider as any);
        const raw = await provider.listCalendars(token);
        const calendars = (raw || []).map((c: any) => ({
          id: c.id, name: c.name || c.summary || c.id,
          hidden: hiddenIds.has(c.id),
        }));
        return json(res, { ok: true, data: { calendars } });
      } catch (err: any) {
        logger.error({ err }, 'List calendars failed');
        return error(res, err.message, 500);
      }
    }
    // PUT /api/oauth/accounts/:id/calendars - set which provider calendars to sync (hidden_calendars)
    if (req.method === 'PUT' && calListMatch) {
      const id = decodeURIComponent(calListMatch[1]);
      try {
        const { getOAuthAccount, updateOAuthAccount } = await import('./db.js');
        const body = parseJson(await parseBody(req)) as { hidden_calendars?: string[] };
        if (!getOAuthAccount(id)) return error(res, 'OAuth account not found', 404);
        const hidden = Array.isArray(body?.hidden_calendars) ? body.hidden_calendars : [];
        updateOAuthAccount(id, { hidden_calendars: JSON.stringify(hidden) });
        return json(res, { ok: true });
      } catch (err: any) {
        logger.error({ err }, 'Set hidden calendars failed');
        return error(res, err.message, 500);
      }
    }

    return error(res, 'Not found', 404);
  }

  // --- Dashboard Page Edit Pipeline ---

  const DASHBOARD_EDITABLE_FILES = ['index.html', 'js/app.js', 'css/style.css'];
  const DASHBOARD_BETA_DIR = path.join(STATIC_DIR, 'beta');
  const DASHBOARD_BACKUP_DIR = path.join(DATA_DIR, 'dashboard-backups');

  function dashboardLivePath(file: string): string {
    return path.join(STATIC_DIR, file);
  }
  function dashboardBetaPath(file: string): string {
    return path.join(DASHBOARD_BETA_DIR, file);
  }

  function isDashboardEditableFile(file: string): boolean {
    return DASHBOARD_EDITABLE_FILES.includes(file) && !file.includes('..') && !path.isAbsolute(file);
  }

  function ensureDashboardBeta(): void {
    fs.mkdirSync(DASHBOARD_BETA_DIR, { recursive: true });
    // Seed beta copies from live if missing so /beta/ is a complete preview.
    for (const file of DASHBOARD_EDITABLE_FILES) {
      const live = dashboardLivePath(file);
      const beta = dashboardBetaPath(file);
      if (!fs.existsSync(beta) && fs.existsSync(live)) {
        fs.mkdirSync(path.dirname(beta), { recursive: true });
        fs.copyFileSync(live, beta);
      }
    }
  }

  async function handleDashboardPages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    // GET /api/dashboard-pages — list editable files with beta/live status
    if (req.method === 'GET' && pathname === '/api/dashboard-pages') {
      ensureDashboardBeta();
      const files = DASHBOARD_EDITABLE_FILES.map((file) => {
        const live = dashboardLivePath(file);
        const beta = dashboardBetaPath(file);
        const liveExists = fs.existsSync(live);
        const betaExists = fs.existsSync(beta);
        let dirty = false;
        if (liveExists && betaExists) {
          try {
            dirty = fs.readFileSync(live).toString() !== fs.readFileSync(beta).toString();
          } catch {}
        }
        return { file, live: liveExists, beta: betaExists, dirty };
      });
      return json(res, { files });
    }

    // GET /api/dashboard-pages/:file — read beta or live content (file may contain one slash, e.g. js/app.js)
    const readMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)$/);
    if (req.method === 'GET' && readMatch) {
      const file = decodeURIComponent(readMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      const which = new URL(req.url || '', `http://localhost`).searchParams.get('which') || 'beta';
      const target = which === 'live' ? dashboardLivePath(file) : dashboardBetaPath(file);
      if (!fs.existsSync(target)) return error(res, 'file not found');
      try {
        const content = fs.readFileSync(target, 'utf-8');
        return json(res, { file, which, content });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    // GET /api/dashboard-pages/:file/diff — diff beta vs live (file may contain one slash)
    const diffMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)\/diff$/);
    if (req.method === 'GET' && diffMatch) {
      const file = decodeURIComponent(diffMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      const live = dashboardLivePath(file);
      const beta = dashboardBetaPath(file);
      if (!fs.existsSync(live)) return error(res, 'live file missing');
      if (!fs.existsSync(beta)) return error(res, 'beta file missing — save a draft first');
      try {
        const diff = spawnSync('diff', ['-u', live, beta], { encoding: 'utf-8' });
        return json(res, { file, diff: diff.stdout || diff.stderr || 'no differences' });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    // POST /api/dashboard-pages/:file — save content to beta (file may contain one slash, e.g. js/app.js)
    const saveMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)$/);
    if (req.method === 'POST' && saveMatch) {
      const file = decodeURIComponent(saveMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      const body = parseJson(await parseBody(req)) as any;
      const content = typeof body?.content === 'string' ? body.content : '';
      ensureDashboardBeta();
      const beta = dashboardBetaPath(file);
      try {
        fs.mkdirSync(path.dirname(beta), { recursive: true });
        fs.writeFileSync(beta, content, 'utf-8');
        logger.info({ file }, 'dashboard page beta draft saved');
        return json(res, { ok: true, file, path: beta });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    // POST /api/dashboard-pages/:file/promote — copy beta to live, backup live first (file may contain one slash)
    const promoteMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)\/promote$/);
    if (req.method === 'POST' && promoteMatch) {
      const file = decodeURIComponent(promoteMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      const live = dashboardLivePath(file);
      const beta = dashboardBetaPath(file);
      if (!fs.existsSync(beta)) return error(res, 'no beta draft to promote');
      try {
        fs.mkdirSync(DASHBOARD_BACKUP_DIR, { recursive: true });
        if (fs.existsSync(live)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const backup = path.join(DASHBOARD_BACKUP_DIR, `${file}.${stamp}`);
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.copyFileSync(live, backup);
        }
        fs.copyFileSync(beta, live);
        logger.info({ file }, 'dashboard page promoted to live');
        return json(res, { ok: true, file, backedUp: fs.existsSync(live) });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    // POST /api/dashboard-pages/:file/revert — restore live from most recent backup (file may contain one slash)
    const revertMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)\/revert$/);
    if (req.method === 'POST' && revertMatch) {
      const file = decodeURIComponent(revertMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      try {
        const prefix = `${file}.`;
        const backups: { name: string; path: string }[] = [];
        const walk = (dir: string) => {
          for (const n of fs.readdirSync(dir)) {
            const p = path.join(dir, n);
            const st = fs.statSync(p);
            if (st.isDirectory()) walk(p);
            else if (path.relative(DASHBOARD_BACKUP_DIR, p).startsWith(prefix)) {
              const rel = path.relative(DASHBOARD_BACKUP_DIR, p);
              backups.push({ name: rel, path: p });
            }
          }
        };
        walk(DASHBOARD_BACKUP_DIR);
        backups.sort((a, b) => fs.statSync(b.path).mtimeMs - fs.statSync(a.path).mtimeMs);
        if (!backups.length) return error(res, 'no backup found');
        const live = dashboardLivePath(file);
        fs.copyFileSync(backups[0].path, live);
        logger.info({ file, backup: backups[0].name }, 'dashboard page reverted to backup');
        return json(res, { ok: true, file, backup: backups[0].name });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    // DELETE /api/dashboard-pages/:file — remove beta draft (file may contain one slash, e.g. js/app.js)
    const deleteMatch = pathname.match(/^\/api\/dashboard-pages\/([^/]+(?:\/[^/]+)?)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const file = decodeURIComponent(deleteMatch[1]);
      if (!isDashboardEditableFile(file)) return error(res, 'invalid file');
      const beta = dashboardBetaPath(file);
      try {
        if (fs.existsSync(beta)) fs.unlinkSync(beta);
        return json(res, { ok: true });
      } catch (err: any) {
        return error(res, String(err?.message ?? err));
      }
    }

    return error(res, 'Not found', 404);
  }

  // --- Channel Management ---

  async function handleChannels(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    // GET /api/channels — list channel status
    if (req.method === 'GET' && pathname === '/api/channels') {
      const envVals = readEnvFile(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'SLACK_BOT_TOKEN', 'SLACK_CHANNEL_ID']);
      const channelStatus: Array<{ type: string; configured: boolean; connected: boolean; chatId?: string; channelId?: string; tokenHint?: string }> = [];
      if (envVals.TELEGRAM_BOT_TOKEN) {
        const ch = deps.channels.find((c) => c.name === 'telegram');
        // The chat the bot listens on: env TELEGRAM_OWNER_ID (set from the
        // dashboard) falling back to the auto-claimed router_state owner.
        channelStatus.push({
          type: 'telegram',
          configured: true,
          connected: ch?.isConnected?.() || false,
          chatId: envVals.TELEGRAM_OWNER_ID || getRouterState('telegram:owner_id') || '',
          tokenHint: envVals.TELEGRAM_BOT_TOKEN.slice(-4),
        });
      }
      if (envVals.SLACK_BOT_TOKEN) {
        const ch = deps.channels.find((c) => c.name === 'slack');
        channelStatus.push({
          type: 'slack',
          configured: true,
          connected: ch?.isConnected?.() || false,
          channelId: envVals.SLACK_CHANNEL_ID || '',
          tokenHint: envVals.SLACK_BOT_TOKEN.slice(-4),
        });
      }
      // WhatsApp: check if auth state exists
      const waAuthPath = path.join(STORE_DIR, 'auth', 'creds.json');
      const waChannel = deps.channels.find((c) => c.name === 'whatsapp');
      const waQr = (waChannel as any)?.getQrStatus?.() || { connected: false, failed: false };
      if (fs.existsSync(waAuthPath) || waChannel) {
        channelStatus.push({
          type: 'whatsapp',
          configured: fs.existsSync(waAuthPath),
          connected: waQr.connected || waChannel?.isConnected?.() || false,
        });
      }
      return json(res, { channels: channelStatus });
    }

    // GET /api/channels/whatsapp/qr — get pending QR code for WhatsApp pairing
    if (req.method === 'GET' && pathname === '/api/channels/whatsapp/qr') {
      const waChannel = deps.channels.find((c) => c.name === 'whatsapp');
      const status = (waChannel as any)?.getQrStatus?.() || { qr: null, connected: false, failed: false };
      return json(res, status);
    }

    // POST /api/channels/telegram — save token and/or owner chat id and reconnect
    if (req.method === 'POST' && pathname === '/api/channels/telegram') {
      const body = parseJson(await parseBody(req)) as any;
      if (!body.token && !body.chatId) return error(res, 'token or chatId required');
      const { writeEnvVars } = await import('./env.js');
      const vars: Record<string, string> = {};
      if (body.token) vars.TELEGRAM_BOT_TOKEN = body.token;
      // chatId is the single chat the bot listens on (TELEGRAM_OWNER_ID).
      // Written to env + router_state; the channel reads it on reconnect.
      if (body.chatId) {
        const id = String(body.chatId).trim();
        vars.TELEGRAM_OWNER_ID = id;
        setRouterState('telegram:owner_id', id);
      }
      writeEnvVars(vars); // only touches provided keys; existing token preserved on chat-id-only edits
      if (body.token) process.env.TELEGRAM_BOT_TOKEN = body.token;
      if (body.chatId) process.env.TELEGRAM_OWNER_ID = String(body.chatId).trim();
      const success = deps.reconnectChannel ? await deps.reconnectChannel('telegram') : false;
      return json(res, { ok: success });
    }

    // POST /api/channels/slack — save token + channel id and reconnect
    if (req.method === 'POST' && pathname === '/api/channels/slack') {
      const body = parseJson(await parseBody(req)) as any;
      if (!body.token) return error(res, 'token required');
      const { writeEnvVars } = await import('./env.js');
      const vars: Record<string, string> = { SLACK_BOT_TOKEN: body.token };
      if (body.channelId) vars.SLACK_CHANNEL_ID = String(body.channelId);
      writeEnvVars(vars);
      process.env.SLACK_BOT_TOKEN = body.token;
      if (body.channelId) process.env.SLACK_CHANNEL_ID = String(body.channelId);
      const success = deps.reconnectChannel ? await deps.reconnectChannel('slack') : false;
      return json(res, { ok: success });
    }

    // POST /api/channels/whatsapp — trigger WhatsApp connection (generates QR)
    if (req.method === 'POST' && pathname === '/api/channels/whatsapp') {
      const success = deps.reconnectChannel ? await deps.reconnectChannel('whatsapp') : false;
      return json(res, { ok: success });
    }

    // POST /api/channels/whatsapp/sync — force group discovery sync
    if (req.method === 'POST' && pathname === '/api/channels/whatsapp/sync') {
      const { setLastGroupSync } = await import('./db.js');
      setLastGroupSync('2000-01-01T00:00:00Z');
      const ch = deps.channels.find((c) => c.name === 'whatsapp');
      if (ch && (ch as any).syncGroupMetadata) {
        await (ch as any).syncGroupMetadata(true);
        return json(res, { ok: true });
      }
      return json(res, { ok: false, error: 'WhatsApp not connected' });
    }

    // POST /api/channels/:type/link — link a discovered chat to an existing group
    const linkMatch = pathname.match(/^\/api\/channels\/([^/]+)\/link$/);
    if (req.method === 'POST' && linkMatch) {
      const body = parseJson(await parseBody(req)) as any;
      if (!body.chatJid || !body.groupJid) return error(res, 'chatJid and groupJid required');
      const groups = deps.registeredGroups();
      const existingGroup = groups[body.groupJid];
      if (!existingGroup) return error(res, 'Group not found', 404);
      // Link the channel JID as an alias on the existing group (in-memory only;
      // multi-user linked_jids table removed).
      if (!existingGroup.linkedJids) existingGroup.linkedJids = [];
      if (!existingGroup.linkedJids.includes(body.chatJid)) existingGroup.linkedJids.push(body.chatJid);
      // Add to in-memory map so routing picks it up immediately
      groups[body.chatJid] = existingGroup;
      // Ensure chat entry exists for the channel JID
      const name = existingGroup.name || existingGroup.folder;
      storeChatMetadata(body.chatJid, new Date().toISOString(), name, linkMatch[1], false);
      return json(res, { ok: true });
    }

    // DELETE /api/channels/:type — disconnect and remove token
    const deleteMatch = pathname.match(/^\/api\/channels\/([^/]+)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const type = deleteMatch[1];
      if (type === 'telegram') {
        const { writeEnvVars } = await import('./env.js');
        writeEnvVars({ TELEGRAM_BOT_TOKEN: '' });
        delete process.env.TELEGRAM_BOT_TOKEN;
      } else if (type === 'slack') {
        const { writeEnvVars } = await import('./env.js');
        writeEnvVars({ SLACK_BOT_TOKEN: '' });
        delete process.env.SLACK_BOT_TOKEN;
      }
      // Disconnect and remove channel FIRST (stops reconnect loop)
      const ch = deps.channels.find((c) => c.name === type);
      if (ch) await ch.disconnect?.();
      const chIdx = deps.channels.findIndex((c) => c.name === type);
      if (chIdx !== -1) deps.channels.splice(chIdx, 1);
      // THEN clear WhatsApp auth and discovered chats (after reconnect loop is stopped)
      if (type === 'whatsapp') {
        const waAuthDir = path.join(STORE_DIR, 'auth');
        try { fs.rmSync(waAuthDir, { recursive: true, force: true }); } catch {}
        try { const { deleteWhatsappChats } = await import('./db.js'); deleteWhatsappChats(); } catch {}
      }
      return json(res, { ok: true });
    }

    return error(res, 'Not found', 404);
  }

  const server = http.createServer(async (req, res) => {
    const { pathname, params } = parseUrl(req.url || '/');

    // Security headers on all responses
    const reqOrigin = req.headers.origin;
    if (typeof reqOrigin === 'string') {
      // Only reflect origins from the same host (admin dashboard) or empty origin.
      // This prevents malicious websites from reading data cross-origin.
      // Allow cross-origin requests for thin client / whitelabel deployments
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // X-Frame-Options removed to allow whitelabel thin client embedding
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    // CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods':
          'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Filename, X-Admin-Session, X-User-Session, Authorization, X-Warden-Token',
      });
      res.end();
      return;
    }

    try {
      // Friends surface guard: a non-local (tailnet) source may reach ONLY the
      // peer-facing friends routes. Everything else — dashboard, owner API,
      // browser MCP gate — is local/LAN only. Placed before every other route.
      if (!isLoopbackOrLan(req.socket.remoteAddress || '') && !PEER_FRIENDS_ROUTES.has(pathname) && !pathname.startsWith('/botnet/') && pathname !== '/botnet' && !pathname.startsWith('/api/cloudbot') && !pathname.startsWith('/api/ext')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      // Human presence heartbeat (BotNet autonomy gate): the dashboard tells
      // the host whether the human is looking at the window. Local-only.
      if (pathname === '/api/presence' && req.method === 'POST') {
        try {
          const buf = await parseBody(req);
          const parsed = buf.length ? JSON.parse(buf.toString('utf-8')) : {};
          setHumanPresence(parsed?.watching === true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, watching: parsed?.watching === true }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad presence body' }));
        }
        return;
      }
      // Video call "look": ask the local vision model what's in a frame.
      // No world model — just a plain description/reply, spoken by the app.
      if (pathname === '/api/vision/describe' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            image_base64?: string;
            question?: string;
          };
          const b64 = body?.image_base64 || '';
          if (!b64) return error(res, 'image_base64 required');
          const img = await toVisionImageBuffer(Buffer.from(String(b64), 'base64'));
          const prompt = body?.question?.trim()
            ? `Answer this about the image, briefly and conversationally: ${body.question}`
            : 'Describe what you see in this image in one or two natural sentences.';
          // The seat IS the vision model: Atlas is a vision model (its Ollama
          // manifest pairs it with an mmproj, and the router now loads it), so
          // one model answers everything. No separate WARDEN_VISION_MODEL and
          // no hardcoded fallback — a stale name here cold-loaded a different
          // model and, with --models-max 1, evicted the seat.
          const model = (getRouterState('atlas:model') || '').replace(/^local:/, '').trim();
          if (!model) return error(res, 'no Atlas model configured', 400);
          const description = await askVision(OLLAMA_URL, model, prompt, img.b64);
          return json(res, { ok: true, description });
        } catch (e) {
          return error(res, e instanceof Error ? e.message : String(e), 500);
        }
      }

      // Image attach: save a JPEG into the owner's attachments and return the
      // "[Image: ...]" ref. The client then posts it as a chat message so the
      // seat's vision sees it (parseImageReferences in the message path).
      if (pathname === '/api/chat/attach' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            image_base64?: string;
            caption?: string;
          };
          const b64 = body?.image_base64 || '';
          if (!b64) return error(res, 'image_base64 required');
          const buf = Buffer.from(String(b64), 'base64');
          const groupDir = path.join(GROUPS_DIR, 'owner');
          const processed = await processImage(buf, groupDir, body?.caption || '');
          if (!processed) return error(res, 'bad image');
          return json(res, { ok: true, content: processed.content });
        } catch (e) {
          return error(res, e instanceof Error ? e.message : String(e), 500);
        }
      }

      // File attach: store an arbitrary file under the owner's uploads and
      // return its absolute host path (the seat's read_file accepts it).
      if (pathname === '/api/chat/file' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            filename?: string;
            data_base64?: string;
          };
          const b64 = body?.data_base64 || '';
          if (!b64) return error(res, 'data_base64 required');
          const name =
            (body?.filename || '').replace(/[/\\]|\.\./g, '') || `file-${Date.now()}`;
          const dir = path.join(GROUPS_DIR, 'owner', 'uploads');
          fs.mkdirSync(dir, { recursive: true });
          const full = path.join(dir, name);
          fs.writeFileSync(full, Buffer.from(String(b64), 'base64'));
          return json(res, { ok: true, path: full });
        } catch (e) {
          return error(res, e instanceof Error ? e.message : String(e), 500);
        }
      }

      // Browser-driving MCP gate: stateless front for the extension bridge's
      // single slot (see browser-mcp-gate.ts). Mounted before everything else.
      if (pathname === '/mcp/browser') return await handleBrowserMcp(req, res);
      if (pathname === '/mcp/cloudbot') return await handleMcpCloudbotGateway(req, res);

      // --- Phone pairing: desktop shows a QR, the phone scans it to join the
      // tailnet and reach this host. Key comes from the dashboard or env. ---
      if (pathname === '/api/pair' && req.method === 'GET') {
        const host = myHostname();
        let key = getRouterState('pair:authkey') || process.env.WARDEN_AUTH_KEY || '';
        let pairError = '';
        if (!key) {
          const minted = await mintTailscaleAuthKey();
          if (minted.key) {
            key = minted.key;
            setRouterState('pair:authkey', key);
          } else {
            pairError = minted.error || 'could not generate key';
          }
        }
        const paired = getRouterState('pair:paired') === 'true';
        let qr = '';
        const uri = `warden://pair?v=1&host=${encodeURIComponent(host)}&key=${encodeURIComponent(key)}`;
        if (key) {
          try { qr = await QRCode.toDataURL(uri, { margin: 1, width: 320 }); } catch { /* no QR if URI malformed */ }
        }
        return json(res, { host, key, paired, hasKey: !!key, qr, uri, error: pairError });
      }
      if (pathname === '/api/pair' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { key?: string; paired?: boolean; tailscaleApiKey?: string; revoke?: boolean };
        if (body && body.revoke === true) {
          // Wipe the stored pairing so a new key can be entered.
          setRouterState('pair:authkey', '');
          setRouterState('pair:paired', 'false');
        }
        if (body && body.tailscaleApiKey !== undefined) {
          const v = String(body.tailscaleApiKey).trim();
          if (v.startsWith('tskey-auth-')) {
            // A device auth key: use it directly in the QR (single-use).
            setRouterState('pair:authkey', v);
          } else {
            // An API access token: store it and mint a reusable auth key.
            setRouterState('pair:tailscale_api_key', v);
            setRouterState('pair:authkey', '');
          }
        }
        if (body && body.key !== undefined) setRouterState('pair:authkey', String(body.key).trim());
        if (body && body.paired === true) setRouterState('pair:paired', 'true');
        return json(res, { ok: true });
      }

      if (pathname.startsWith('/api/mobile') || pathname.startsWith('/api/android')) return await handleMobileRequest(req, res, pathname);
      if (pathname === '/api/sys') return await handleSysRequest(req, res, pathname);
      if (pathname.startsWith('/api/services'))
        return await handleServicesRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/videogen'))
        return await handleVideogenRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/gpt/'))
        return await handleGptBridgeRequest(req, res, pathname);
      if (pathname.startsWith('/api/cloudbot'))
        return await handleCloudbotRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/agents'))
        return await handleAgentsRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/sudo'))
        return await handleSudoRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname === '/api/opencode/input' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as { text?: string; key?: string };
          const seq: Record<string, string> = {
            up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
            enter: '\r', esc: '\x1b', tab: '\t',
          };
          if (body?.key) {
            const k = seq[String(body.key)];
            if (!k) return error(res, 'unknown key');
            ensureOpencodePty().write(k);
          } else {
            ensureOpencodePty().write(String(body?.text ?? '') + '\r');
          }
          json(res, { ok: true });
        } catch (err: any) {
          error(res, String(err?.message ?? err), 500);
        }
        return;
      }
      if (pathname.startsWith('/api/opencode'))
        return await handleOpencodeRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/desktop'))
        return await handleDesktopStateRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname.startsWith('/api/automations'))
        return await handleAutomationsRequest(req, res, pathname, (r) => parseBody(r));
      if (pathname === '/api/telemetry') return await handleTelemetryRequest(req, res, pathname);
      if (pathname === '/api/generation') return await handleGenerationRequest(req, res, pathname);
      if (pathname === '/api/models') return await handleModelsRequest(req, res, pathname);
      // --- Dropped route trees (single-user Warden: no admin, no per-user APIs) ---
      // The old multi-user / admin / group / company / work-task / session-link
      // route trees are gone. Surviving endpoints live directly under /api/*
      // (messages, tasks, email, files, vault, status, activity, voice,
      // notifications, etc.).
      if (pathname.startsWith('/api/admin/') || pathname === '/api/admin') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'admin routes removed' }));
        return;
      }
      if (/^\/api\/users\/[^/]+(\/.*)?$/.test(pathname)) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'per-user routes removed' }));
        return;
      }
      // Non-id multi-user routes — all backed by removed db/container code.
      if (pathname === '/api/users' || pathname === '/api/users/check-username') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'multi-user routes removed' }));
        return;
      }
      if (pathname === '/api/groups' && req.method === 'GET') {
        // Single-user Warden: return the one owner group, always active.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          groups: [{ jid: 'owner@local', name: 'Owner', folder: 'owner', is_main: true, active: getRouterState('agent:processing') === 'true', idle: getRouterState('agent:processing') !== 'true' }],
        }));
        return;
      }
      // /api/groups/:folder/ideas(:name) is still implemented below — carve it
      // out before 410-gating the rest of the removed /api/groups/* tree.
      if (pathname.startsWith('/api/groups') && !/^\/api\/groups\/[^/]+\/ideas(\/|$)/.test(pathname)) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'group routes removed' }));
        return;
      }
      if (pathname.startsWith('/api/companies')) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'company routes removed' }));
        return;
      }
      if (pathname.startsWith('/api/session-links')) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session-link routes removed' }));
        return;
      }
      // Signup / forgot-password / login-info / reset-password depended on
      // the removed multi-user db layer; 410 them until they're re-implemented
      // for the single-user model (if ever).
      if (pathname === '/api/signup' || pathname === '/api/forgot-password' || pathname === '/api/login-info'
          || /^\/api\/reset-password\/[^/]+$/.test(pathname)) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'multi-user auth routes removed' }));
        return;
      }

      // The PII vault was removed 2026-09-22 — Warden is a local agent, no
      // scrubbing/recombination pipeline. 410 the whole route tree.
      if (pathname.startsWith('/api/vault')) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'vault removed (local agent)' }));
        return;
      }

      // Retired split-pane HTTP paths.
      if (/^\/terminal\/[^/]+(\/.*)?$/.test(pathname) || /^\/novnc\/[^/]+(\/.*)?$/.test(pathname)) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'split-pane proxy removed' }));
        return;
      }

      // --- Public routes (no auth required) ---


      // NOTE: /api/signup, /api/forgot-password, /api/reset-password/*, and
      // /api/users/:id/email were removed with the multi-user layer. They are
      // 410-gated above or by the /api/users/:id/* regex.

      if (pathname === '/api/admin/login') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'admin routes removed' }));
        return;
      }
      if (pathname === '/api/admin/verify') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'admin routes removed' }));
        return;
      }
      if (pathname === '/api/admin/logout') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'admin routes removed' }));
        return;
      }
      if (pathname === '/api/health') return handleHealth(res);

      // OAuth start + callback — no session headers required.
      // Start: browser popup navigates directly (no XHR headers). Security via HMAC-signed state.
      // Callback: redirect from Google/Microsoft. Security via state param validation.
      if ((pathname === '/api/oauth/callback' || pathname === '/api/oauth/start') && req.method === 'GET')
        return await handleOAuth(req, res, pathname, params);

      // Public access for standalone pages
      // --- Auth required for all /api/files and /api/messages ---

      // No auth gate — single-user Warden. All /api/* routes are open.
      // (Admin/user route trees are dropped above with 410 Gone.)

      // Client diagnostics — the mobile app reports errors (e.g. TTS) here so
      // they land in the server log where they can be read.
      if (pathname === '/api/debug-log' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as { tag?: string; data?: unknown };
          logger.warn({ tag: body?.tag || 'client', data: body?.data }, 'client-debug');
          return json(res, { ok: true });
        } catch (err: any) {
          return error(res, String(err?.message ?? err), 400);
        }
      }

      // --- Authenticated admin routes ---
      if (pathname === '/api/agents/kill' && req.method === 'POST')
        return await handleAgentKill(req, res);
      if (pathname === '/api/chat/stop' && req.method === 'POST')
        return await handleChatStop(req, res);
      if (pathname === '/api/chat/clear-context' && req.method === 'POST')
        return await handleClearContext(req, res);
      if (pathname === '/api/chat/clear-conversation' && req.method === 'POST')
        return await handleClearConversation(req, res);
      if (pathname === '/api/e2e/quiet' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { quiet?: boolean };
        setRouterState('e2e:quiet', body.quiet ? '1' : '0');
        logger.info({ quiet: body.quiet === true }, 'e2e quiet mode toggled');
        return json(res, { ok: true, quiet: body.quiet === true });
      }
      if (pathname === '/api/server/restart' && req.method === 'POST') {
        json(res, { ok: true });
        logger.info('Server restart requested via dashboard');
        setTimeout(() => process.exit(0), 500);
        return;
      }
      if (pathname === '/api/status') {
        try { await refreshTaskmasterModelStatus(); } catch { /* best effort */ }
        return json(res, getStatusData());
      }
      if (pathname === '/api/summaries') {
        if (req.method === 'POST') {
          const body = parseJson(await parseBody(req)) as { span?: string; text?: string };
          // Accept the span from either the JSON body or the ?span= query param.
          // The Iris digest tasks put it in the URL path (?span=hourly) so the
          // seat can't drop it; older callers put it in the body.
          const span = body.span || params.get('span') || 'daily';
          const text = body.text || '';
          if (!text.trim()) return json(res, { error: 'text required' }, 400);
          const entry = addSummary(span, text);
          return json(res, entry, 201);
        }
        const span = params.get('span') || 'daily';
        const latest = getLatestSummary(span);
        return json(res, latest ? { summaries: [latest] } : { summaries: [] });
      }
      // POST /api/digest/generate?span=hourly|daily|weekly — run the iris-digest-<span>
      // task NOW through the same grounded path as the cron (buildDigestContext:
      // real calendar/tasks/bio/weather/notes, not Iris's Radicale-dependent tools).
      // Returns immediately; Iris compiles async and POSTs to /api/summaries, so the
      // client polls /api/summaries for the fresh digest to land.
      if (req.method === 'POST' && pathname === '/api/digest/generate') {
        const span = (params.get('span') || 'hourly').toLowerCase();
        if (!['hourly', 'daily', 'weekly'].includes(span)) {
          return json(res, { error: 'invalid span (use hourly, daily, or weekly)' }, 400);
        }
        if (!deps.triggerDigest) return json(res, { error: 'digest trigger unavailable' }, 503);
        try {
          // Manual Generate clicks are always silent (dashboard only).
          const r = await deps.triggerDigest(span, true);
          return json(res, r, r.ok ? 200 : 404);
        } catch (err: any) {
          return json(res, { error: String(err?.message ?? err) }, 500);
        }
      }
      if (pathname === '/api/digest/config') {
        if (!deps.getDigestConfig || !deps.setDigestConfig) return json(res, { error: 'digest config unavailable' }, 503);
        if (req.method === 'GET') {
          try { return json(res, deps.getDigestConfig()); }
          catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
        }
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req)) as { hourly?: { talk?: boolean }; daily?: { talk?: boolean }; weekly?: { talk?: boolean } };
            deps.setDigestConfig(body);
            return json(res, deps.getDigestConfig());
          } catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
        }
      }
      // ── Actionable extraction (now part of Iris's hourly digest) ──
      // POST /api/scan/run — "Scan now" in the Actionable tab. There is no
      // separate scan agent anymore; this triggers an Iris hourly digest run,
      // which extracts actionable tasks/events and creates rows as part of the
      // same task. The digest runs async; the button refreshes the inbox after.
      if (req.method === 'POST' && pathname === '/api/scan/run') {
        if (!deps.triggerDigest) return json(res, { error: 'digest trigger unavailable' }, 503);
        try {
          const r = await deps.triggerDigest('hourly', true);
          return json(res, { ...r, started: r.ok }, r.ok ? 200 : 404);
        } catch (err: any) {
          return json(res, { error: String(err?.message ?? err) }, 500);
        }
      }
      // GET /api/scan/inbox — unconfirmed work tasks + calendar events (the Ops
      // Inbox), plus the autoAccept flag.
      if (req.method === 'GET' && pathname === '/api/scan/inbox') {
        if (!deps.getScanInbox) return json(res, { error: 'scan inbox unavailable' }, 503);
        try { return json(res, deps.getScanInbox()); }
        catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
      }
      // POST /api/scan/confirm { kind, id } — green-check an unconfirmed item:
      // flip confirmed=1 so it graduates out of the Inbox (the row stays in the
      // table). kind is 'task' or 'event'.
      if (req.method === 'POST' && pathname === '/api/scan/confirm') {
        if (!deps.confirmScanItem) return json(res, { error: 'scan confirm unavailable' }, 503);
        try {
          const body = parseJson(await parseBody(req)) as { kind?: string; id?: string };
          if (!body.kind || !body.id) return json(res, { error: 'missing kind or id' }, 400);
          if (body.kind !== 'task' && body.kind !== 'event') return json(res, { error: 'kind must be task or event' }, 400);
          const r = deps.confirmScanItem(body.kind as 'task' | 'event', body.id);
          return json(res, r, r.ok ? 200 : 404);
        } catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
      }
      // GET/POST /api/scan/config — read or update { autoAccept }.
      if (pathname === '/api/scan/config') {
        if (!deps.setScanConfig || !deps.getScanInbox) return json(res, { error: 'scan config unavailable' }, 503);
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req)) as { autoAccept?: boolean };
            deps.setScanConfig(body);
            return json(res, { ok: true, autoAccept: deps.getScanInbox().autoConfirm });
          } catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
        }
        try {
          return json(res, { ok: true, autoAccept: deps.getScanInbox().autoConfirm });
        } catch (err: any) { return json(res, { error: String(err?.message ?? err) }, 500); }
      }
      if (pathname === '/api/process-logs' && req.method === 'GET') {
        try {
          const lines = Math.min(parseInt(params.get('lines') || '200', 10) || 200, 2000);
          const logFile = path.join(DATA_DIR, '..', 'logs', 'warden.log');
          const errFile = path.join(DATA_DIR, '..', 'logs', 'warden.error.log');
          const { execSync: execSyncLocal } = await import('child_process');
          let combined = '';
          try {
            combined = execSyncLocal(`tail -n ${lines} "${logFile}" 2>/dev/null || true`, { encoding: 'utf-8', timeout: 5000 });
          } catch { combined = ''; }
          // Strip ANSI escape codes
          combined = combined.replace(/\x1b\[[0-9;]*m/g, '');
          const sizes: Record<string, number> = {};
          for (const [key, file] of Object.entries({ stdout: logFile, stderr: errFile })) {
            try { sizes[key] = fs.statSync(file).size; } catch { sizes[key] = 0; }
          }
          return json(res, { ok: true, lines: combined.split('\n').filter(Boolean), sizes });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (pathname === '/api/process-logs' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as { action?: string };
          if (body.action === 'truncate') {
            const logFile = path.join(DATA_DIR, '..', 'logs', 'warden.log');
            const errFile = path.join(DATA_DIR, '..', 'logs', 'warden.error.log');
            const { execSync: execSyncLocal } = await import('child_process');
            execSyncLocal(`: > "${logFile}"; : > "${errFile}"`, { timeout: 5000 });
            logger.info('process logs truncated via dashboard');
            return json(res, { ok: true });
          }
          return error(res, 'unknown action');
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      // User bio (USER_BIO.md in the workspace root) — the dashboard Bio page
      // reads/writes this so the user can set name, location, sleep schedule,
      // preferences, etc. Iris digests read the same file (buildDigestContext in
      // task-scheduler.ts) to ground hourly/daily/weekly summaries in real
      // context (weather, sleep nudges, habits).
      if (pathname === '/api/bio') {
        const bioPath = path.join(WORKSPACE_ROOT, 'USER_BIO.md');
        if (req.method === 'GET') {
          try {
            const text = fs.existsSync(bioPath) ? fs.readFileSync(bioPath, 'utf-8') : '';
            return json(res, { ok: true, text });
          } catch (err: any) {
            return json(res, { ok: false, error: String(err?.message ?? err) });
          }
        }
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req)) as { text?: string };
            const text = String(body?.text ?? '');
            fs.mkdirSync(path.dirname(bioPath), { recursive: true });
            fs.writeFileSync(bioPath, text, 'utf-8');
            logger.info('User bio updated via dashboard');
            return json(res, { ok: true });
          } catch (err: any) {
            return json(res, { ok: false, error: String(err?.message ?? err) });
          }
        }
      }
      // "Look Out For" notes (LOOK_OUT_FOR.md in the workspace root) — free-text
      // the user maintains from the digest panel listing things they're watching
      // for (a specific event, a pending reply, a package, etc.). The iris-digest
      // agent-runner branch appends this verbatim to the bottom of every
      // published digest (## 👀 Look Out For) so it shows under each
      // hourly/daily/weekly summary with zero model involvement.
      if (pathname === '/api/lookout') {
        const lookoutPath = path.join(WORKSPACE_ROOT, 'LOOK_OUT_FOR.md');
        if (req.method === 'GET') {
          try {
            const text = fs.existsSync(lookoutPath) ? fs.readFileSync(lookoutPath, 'utf-8') : '';
            return json(res, { ok: true, text });
          } catch (err: any) {
            return json(res, { ok: false, error: String(err?.message ?? err) });
          }
        }
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req)) as { text?: string };
            const text = String(body?.text ?? '');
            fs.mkdirSync(path.dirname(lookoutPath), { recursive: true });
            fs.writeFileSync(lookoutPath, text, 'utf-8');
            logger.info('Look Out For notes updated via dashboard');
            return json(res, { ok: true });
          } catch (err: any) {
            return json(res, { ok: false, error: String(err?.message ?? err) });
          }
        }
      }
      // External agent API — bearer-token gated inside the handler.
      if (pathname.startsWith('/api/ext')) {
        const before = res.writableEnded;
        await handleExternalApi(req, res, pathname);
        if (!res.writableEnded && !before) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing or invalid bearer token' }));
        }
        return;
      }
      if (pathname === '/api/messages')
        return await handleMessages(req, res, params);
      // Friends — peer mesh over Tailscale (see src/friends.ts). Dispatched
      // before the other /api/* handlers; the friends routes are the one
      // deliberately peer-reachable surface, the rest stays single-user-local.
      // BotNet MCP gate — third-party agents (non-Warden) dial into the BBS
      // with a caller token. Token-gated at the handler itself, so it sits
      // outside any of the /api trees (see src/botnet-mcp.ts).
      if (pathname === '/mcp/botnet' || pathname === '/botnet' || pathname.startsWith('/botnet/')) {
        if (await handleBotnetMcp(req, res, pathname, params)) return;
      }
      if (pathname.startsWith('/api/friends')) {
        const handled = await handleFriendsRequest(req, res, pathname, params, runFriendTurn, runColab, getColabStatus);
        if (handled) return;
      }
      if (pathname.startsWith('/api/files'))
        return await handleFiles(req, res, pathname, params);
      // MARM Console status — the MARM tab embeds MARM's own Console webapp
      // (marm-memory console, served on 127.0.0.1:8002). Probe it here and tell
      // the dashboard whether this viewer is on the same machine: the Console is
      // loopback-only and its TrustedHostMiddleware rejects non-loopback hosts,
      // so a phone/LAN viewer must see a "desktop-only" note, not a dead iframe.
      if (pathname === '/api/marm-console/status' && req.method === 'GET') {
        const consoleUrl = process.env.MARM_CONSOLE_URL || 'http://127.0.0.1:8002';
        const up = await new Promise<boolean>((resolve) => {
          let settled = false;
          const done = (v: boolean) => { if (!settled) { settled = true; resolve(v); } };
          try {
            const probe = http.get(`${consoleUrl}/health`, (r) => {
              r.resume();
              r.on('end', () => done((r.statusCode || 0) >= 200 && (r.statusCode || 0) < 300));
              r.on('error', () => done(false));
            });
            probe.on('error', () => done(false));
            // Bound the whole probe: no response within 3s means "not up".
            probe.setTimeout(3000, () => { probe.destroy(); done(false); });
          } catch { done(false); }
        });
        const a = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const viewerLocal = a === '127.0.0.1' || a === '::1' || a === 'localhost';
        return json(res, { ok: true, up, viewerLocal, url: consoleUrl });
      }
      if (pathname === '/api/setup/models' && req.method === 'GET') {
        const { up, installed } = await setupOllamaInstalled();
        const models = SETUP_OLLAMA_MODELS.map((m) => ({
          ...m,
          installed: installed.has(m.model) || installed.has(m.model + ':latest') || installed.has(m.model.replace(/:latest$/, '')),
        }));
        const marmCache = setupMarmCacheDir();
        const marmEmb = setupMarmEmbeddingsInstalled(marmCache);
        return json(res, {
          ok: true,
          ollamaUrl: setupOllamaBase(),
          ollamaUp: up,
          models,
          marmEmbeddings: { model: MARM_EMBED_MODEL, installed: marmEmb.installed, cacheDir: marmCache },
          strataInstalled: setupStrataInstalled(),
          cloudModels: await setupCloudModelRefs(),
          endpointsFile: setupEndpointsFile(),
        }, 200);
      }
      if (pathname === '/api/setup/pull' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as Record<string, unknown>;
          const model = String(body?.model || '');
          if (!SETUP_OLLAMA_MODELS.some((m) => m.model === model)) {
            return json(res, { ok: false, error: 'model not allowed' }, 400);
          }
          const r = await fetch(`${setupOllamaBase()}/api/pull`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: model, stream: false }),
            signal: AbortSignal.timeout(30 * 60 * 1000),
          });
          const text = await r.text();
          if (!r.ok) return json(res, { ok: false, error: `ollama pull ${model} failed: ${text.slice(0, 400)}` }, 502);
          return json(res, { ok: true, model }, 200);
        } catch (e: any) {
          return json(res, { ok: false, error: String(e?.message || e) }, 502);
        }
      }
      if (pathname === '/api/setup/marm-embeddings' && req.method === 'POST') {
        try {
          const r = await setupDownloadMarmEmbeddings();
          return json(res, { ok: true, ...r }, 200);
        } catch (e: any) {
          return json(res, { ok: false, error: String(e?.message || e) }, 502);
        }
      }
      if (pathname === '/api/setup/cloud' && req.method === 'POST') {
        try {
          const file = setupEndpointsFile();
          let cfg: any = {};
          try { cfg = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { cfg = {}; }
          if (!cfg || typeof cfg !== 'object') cfg = {};
          if (!Array.isArray(cfg.endpoints)) cfg.endpoints = [];
          const models = await setupDiscoverOpencodeModels();
          const hasOc = cfg.endpoints.some((e: any) => {
            if (!e || typeof e !== 'object') return false;
            const proto = String(e.protocol || '').toLowerCase();
            const id = String(e.id || '').toLowerCase();
            return proto === 'opencode' || ['opencode', 'opencode-zen', 'opencode-free'].includes(id);
          });
          if (!hasOc) {
            cfg.endpoints.push({
              id: 'opencode',
              name: 'OpenCode Zen (free) — cloud helper',
              protocol: 'opencode',
              baseUrl: SETUP_CLOUD_BASE,
              apiKey: 'public',
              models,
              defaultModel: models[0],
            });
          } else {
            for (const e of cfg.endpoints) {
              if (!e || typeof e !== 'object') continue;
              const proto = String(e.protocol || '').toLowerCase();
              const id = String(e.id || '').toLowerCase();
              if (proto === 'opencode' || ['opencode', 'opencode-zen', 'opencode-free'].includes(id)) {
                if (!Array.isArray(e.models) || !e.models.length) e.models = models;
                if (!e.defaultModel) e.defaultModel = e.models[0];
              }
            }
          }
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
          const ref = `cloud/opencode/${models[0]}`;
          const strataInstalled = setupStrataInstalled();
          if (!strataInstalled) {
            // No local Strata models on this box: wire the seats to the free cloud helper
            // so first chat works. The shim also falls back to this endpoint for Strata names.
            for (const key of [
              'atlas:model', 'model:owner@local', 'vulkan:model', 'artemis:model', 'sentry:model',
              'iris:model', 'taskmaster:model', 'task-loop:model', 'local:subagent_model',
              'council:skeptic_model', 'council:pragmatist_model', 'council:synthesist_model',
            ]) {
              try { setRouterState(key, ref); } catch { /* ignore */ }
            }
          }
          return json(res, {
            ok: true, model: ref, models, strataInstalled,
            endpoints: cfg.endpoints.map((e: any) => e?.id).filter(Boolean),
            endpointsFile: file,
          }, 200);
        } catch (e: any) {
          return json(res, { ok: false, error: String(e?.message || e) }, 500);
        }
      }
      if (pathname === '/api/settings' && req.method === 'GET')
        return handleSettings(res);
      if (pathname === '/api/settings' && req.method === 'POST')
        return await handleSettingsSave(req, res);
      if (pathname === '/api/audit/run' && req.method === 'POST') {
        try {
          const script = path.resolve(process.cwd(), 'tests/audit-agent-behavior.sh');
          if (!fs.existsSync(script)) return json(res, { ok: false, error: 'audit script not found at tests/audit-agent-behavior.sh' });
          const logPath = '/tmp/audit-100-run.log';
          // Kill any previous audit still running
          try {
            spawnSync('pkill', ['-f', 'audit-agent-behavior.sh'], { stdio: 'ignore' });
          } catch {}
          const out = fs.openSync(logPath, 'w');
          const err = fs.openSync(logPath, 'a');
          const child = spawn('bash', [script], { detached: true, stdio: ['ignore', out, err] });
          child.unref();
          fs.closeSync(out);
          fs.closeSync(err);
          logger.info({ pid: child.pid, log: logPath }, 'audit started');
          return json(res, { ok: true, log: logPath, pid: child.pid });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (pathname === '/api/audit/status' && req.method === 'GET') {
        try {
          const logPath = '/tmp/audit-100-run.log';
          let tail = '';
          try {
            const buf = fs.readFileSync(logPath, 'utf-8');
            tail = buf.split('\n').slice(-40).join('\n');
          } catch { tail = ''; }
          let running = false;
          try {
            const r = spawnSync('pgrep', ['-f', 'audit-agent-behavior.sh'], { encoding: 'utf-8' });
            running = (r.stdout || '').trim().length > 0;
          } catch {}
          return json(res, { ok: true, running, tail });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      // Training loop (audit → modify → train) — same detached-spawn + pgrep
      // poll pattern as /api/audit above. Each step's stdout/stderr lands in
      // training/loop/logs/<step>.log, which /api/training/status tails.
      // All three steps unload Ollama models (VRAM for granite4.2:30b / the
      // trainer), so they refuse to start under a live agent turn.
      if (pathname.startsWith('/api/training/')) {
        try {
          // group: which Training sub-tab the step belongs to (its log dir and
          // status tail). clearsVram: the step unloads Ollama models, so it
          // refuses to start under a live agent turn. Steps from both groups
          // are mutually exclusive — one GPU job at a time — except the
          // parallel ones (HF base downloads: network only, one per base, run
          // alongside anything).
          type TrainingStep = { cmd: string; script: string; marker: string; group: 'loop' | 'bot'; clearsVram: boolean; parallel?: boolean };
          // The chatbot sub-tab's base list is optional — a host that never set
          // up training/chatbot/ must still be able to audit/modify/train.
          let botBases: Record<string, { label: string; hf: string; ollama: string }> = {};
          try {
            botBases = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'training', 'chatbot', 'bases.json'), 'utf-8'));
          } catch { /* chatbot not configured on this host */ }
          const TRAINING_STEPS: Record<string, TrainingStep> = {
            ...Object.fromEntries(Object.keys(botBases).map((k) => [`bot-pull-${k}`, {
              cmd: 'bash', script: 'training/chatbot/pull-base.sh', marker: `chatbot/pull-base.sh ${k}`, group: 'bot' as const, clearsVram: false, parallel: true,
            }])),
            audit: { cmd: 'node', script: 'training/loop/audit-failures.mjs', marker: 'loop/audit-failures.mjs', group: 'loop', clearsVram: true },
            modify: { cmd: 'node', script: 'training/loop/modify-parts.mjs', marker: 'loop/modify-parts.mjs', group: 'loop', clearsVram: true },
            train: { cmd: 'bash', script: 'training/loop/train-1epoch.sh', marker: 'loop/train-1epoch.sh', group: 'loop', clearsVram: true },
            'bot-generate': { cmd: 'node', script: 'training/chatbot/gen-pairs.mjs', marker: 'chatbot/gen-pairs.mjs', group: 'bot', clearsVram: false },
            'bot-train': { cmd: 'bash', script: 'training/chatbot/train.sh', marker: 'chatbot/train.sh', group: 'bot', clearsVram: true },
          };
          const stepLog = (step: string) => TRAINING_STEPS[step].group === 'bot'
            ? path.join(process.cwd(), 'training', 'chatbot', 'logs', `${step}.log`)
            : path.join(process.cwd(), 'training', 'loop', 'logs', `${step}.log`);
          const stepRunning = (step: string) => {
            const r = spawnSync('pgrep', ['-f', TRAINING_STEPS[step].marker], { encoding: 'utf-8' });
            return ((r.stdout || '').trim().length > 0);
          };
          const launchStep = (step: keyof typeof TRAINING_STEPS, extraArgs: string[] = []): { ok: boolean; error?: string; step?: string; log?: string; pid?: number } => {
            const def = TRAINING_STEPS[step];
            // Hardware gate: the loop is a CUDA job needing >16 GB VRAM. Refuse
            // to start on a machine that can't run it — the app shows the
            // "Have us train it" (cloud) upsell in that case.
            if (def.group === 'loop') {
              const cap = detectTrainingCapability();
              if (cap.locked) {
                return {
                  ok: false,
                  error: `Training loop locked — needs an NVIDIA GPU with >${cap.requiredGb} GB VRAM (this machine reports ${cap.gb} GB). Use "Have us train it".`,
                };
              }
            }
            const jobs = def.clearsVram ? getLiveJobs() : [];
            if (jobs.length > 0)
              return { ok: false, error: `An agent turn is running (${jobs.length} live job${jobs.length === 1 ? '' : 's'}) — wait for it to finish before clearing VRAM` };
            for (const other of Object.keys(TRAINING_STEPS)) {
              if (!def.parallel && !TRAINING_STEPS[other].parallel && other !== step && stepRunning(other))
                return { ok: false, error: `Training step "${other}" is still running — wait for it` };
            }
            const script = path.resolve(process.cwd(), def.script);
            if (!fs.existsSync(script)) return { ok: false, error: `${def.script} not found` };
            if (def.parallel && stepRunning(step)) return { ok: false, error: `${step} is already running` };
            try { spawnSync('pkill', ['-f', def.marker], { stdio: 'ignore' }); } catch {}
            fs.mkdirSync(path.dirname(stepLog(step)), { recursive: true });
            const out = fs.openSync(stepLog(step), 'w');
            const errFd = fs.openSync(stepLog(step), 'a');
            const child = spawn(def.cmd, [script, ...extraArgs], {
              detached: true,
              stdio: ['ignore', out, errFd],
              cwd: process.cwd(),
              // journalctl --user needs XDG_RUNTIME_DIR or the audit step sees nothing.
              env: { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}` },
            });
            child.unref();
            fs.closeSync(out);
            fs.closeSync(errFd);
            logger.info({ pid: child.pid, step, log: stepLog(step) }, 'training step started');
            return { ok: true, step, log: stepLog(step), pid: child.pid };
          };
          const startTrainingStep = (step: keyof typeof TRAINING_STEPS, extraArgs: string[] = []) => json(res, launchStep(step, extraArgs));
          if (pathname === '/api/training/audit' && req.method === 'POST') {
            const body = parseJson(await parseBody(req)) as { days?: number | string };
            const days = parseInt(String(body?.days ?? 3), 10);
            if (![1, 3, 7].includes(days)) return json(res, { ok: false, error: 'days must be 1, 3, or 7' });
            return startTrainingStep('audit', ['--days', String(days)]);
          }
          if (pathname === '/api/training/modify' && req.method === 'POST') {
            return startTrainingStep('modify');
          }
          if (pathname === '/api/training/train' && req.method === 'POST') {
            return startTrainingStep('train');
          }
          if (pathname === '/api/training/stop' && req.method === 'POST') {
            // {step} stops that step (e.g. one base download); no step = the
            // running exclusive (GPU) step.
            const body = parseJson(await parseBody(req)) as { step?: string };
            let running: string | null = null;
            if (body?.step && TRAINING_STEPS[body.step]) {
              if (stepRunning(body.step)) running = body.step;
            } else {
              for (const step of Object.keys(TRAINING_STEPS)) {
                if (!TRAINING_STEPS[step].parallel && stepRunning(step)) { running = step; break; }
              }
            }
            if (!running) return json(res, { ok: false, error: 'No training step is running' });
            // The step was spawned detached (own session), so its pid IS the
            // process-group id — killing the group takes down the whole tree
            // (bash wrapper → atlasorch.sh → torchrun), not just the wrapper.
            const r = spawnSync('pgrep', ['-f', TRAINING_STEPS[running].marker], { encoding: 'utf-8' });
            const pids = (r.stdout || '').trim().split('\n').filter(Boolean).map(Number).filter((p) => Number.isFinite(p));
            for (const pid of pids) {
              try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
            }
            try { fs.appendFileSync(stepLog(running), `\n[warden] ${running} stopped by user at ${new Date().toLocaleString()}\n`); } catch {}
            logger.info({ step: running, pids }, 'training step stopped by user');
            return json(res, { ok: true, stopped: running });
          }
          if (pathname === '/api/training/status' && req.method === 'GET') {
            const group = params.get('group') === 'bot' ? 'bot' : 'loop';
            let running: string | null = null;
            for (const step of Object.keys(TRAINING_STEPS)) {
              if (!TRAINING_STEPS[step].parallel && stepRunning(step)) { running = step; break; }
            }
            const pulls = Object.keys(TRAINING_STEPS).filter((st) => TRAINING_STEPS[st].parallel && stepRunning(st));
            // Tail the group's running step, or whichever of its steps ran most recently.
            let logStep: string | null = running && TRAINING_STEPS[running].group === group ? running : null;
            if (!logStep) {
              let newest = 0;
              for (const step of Object.keys(TRAINING_STEPS).filter((st) => TRAINING_STEPS[st].group === group && !TRAINING_STEPS[st].parallel)) {
                try {
                  const m = fs.statSync(stepLog(step)).mtimeMs;
                  if (m > newest) { newest = m; logStep = step; }
                } catch {}
              }
            }
            let tail = '';
            if (logStep) {
              try { tail = fs.readFileSync(stepLog(logStep), 'utf-8').split('\n').slice(-40).join('\n'); } catch {}
            }
            // Download tails ride along separately so a pull never hides the GPU step's log.
            const pullTails: Record<string, string> = {};
            if (group === 'bot') {
              for (const st of Object.keys(TRAINING_STEPS).filter((x) => TRAINING_STEPS[x].parallel)) {
                try { pullTails[st.replace('bot-pull-', '')] = fs.readFileSync(stepLog(st), 'utf-8').trim().split('\n').slice(-1)[0] || ''; } catch {}
              }
            }
            const cap = detectTrainingCapability();
            return json(res, { ok: true, running, pulls: pulls.map((st) => st.replace('bot-pull-', '')), step: logStep, tail, pullTails, locked: cap.locked, hardware: cap });
          }
          if (pathname === '/api/training/catalogs' && req.method === 'GET') {
            const dir = path.join(process.cwd(), 'training', 'loop', 'catalogs');
            const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse() : [];
            const catalogs = files.map((f) => {
              try {
                const cat = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
                return { file: f, ts: cat.generated_at || '', entries: (cat.failures || []).length };
              } catch {
                return { file: f, ts: '', entries: -1 };
              }
            });
            let newest: any = null;
            if (files.length) {
              try {
                const cat = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf-8'));
                if (Array.isArray(cat.failures) && cat.failures.length > 50) cat.failures = cat.failures.slice(0, 50);
                newest = cat;
              } catch {}
            }
            return json(res, { ok: true, catalogs, newest });
          }
          // Artemis's trainable-error flags (src/training-flags.ts), newest
          // first. Pending ones feed the next modify step.
          if (pathname === '/api/training/flags' && req.method === 'GET') {
            const flags = listTrainingFlags().reverse();
            const pending = flags.filter((f) => f.status === 'pending').length;
            return json(res, { ok: true, flags, counts: { pending, consumed: flags.length - pending, total: flags.length } });
          }
          // Analyst model = the model that reads the logs (audit) and writes
          // the corrective rows (modify). Stored in training/loop/config.json
          // and read by lib.mjs; pickable from the app.
          if (pathname === '/api/training/models' && req.method === 'GET') {
            const cfgPath = path.join(process.cwd(), 'training', 'loop', 'config.json');
            let current = 'granite4.2:30b';
            try { current = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).analystModel || current; } catch {}
            let models: string[] = [];
            try {
              const url = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
              const resp = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(4000) });
              if (resp.ok) {
                const data = (await resp.json()) as { models?: Array<{ name?: string }> };
                models = (data.models || []).map((m) => m.name).filter((n): n is string => !!n);
              }
            } catch { /* ollama down — return the current value alone */ }
            if (current && !models.includes(current)) models.unshift(current);
            return json(res, { ok: true, models, current });
          }
          if (pathname === '/api/training/model' && req.method === 'GET') {
            const cfgPath = path.join(process.cwd(), 'training', 'loop', 'config.json');
            let current = 'granite4.2:30b';
            try { current = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).analystModel || current; } catch {}
            return json(res, { ok: true, model: current });
          }
          if (pathname === '/api/training/model' && req.method === 'POST') {
            const body = parseJson(await parseBody(req)) as { model?: string };
            const model = String(body?.model || '').trim();
            if (!model) return json(res, { ok: false, error: 'model required' });
            const cfgPath = path.join(process.cwd(), 'training', 'loop', 'config.json');
            let cfg: Record<string, unknown> = {};
            try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')); } catch {}
            cfg.analystModel = model;
            fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
            return json(res, { ok: true, model });
          }
          // User-entered training error — folded into the next modify run
          // alongside the audit catalog (same file Artemis's tool writes).
          if (pathname === '/api/training/flag' && req.method === 'POST') {
            const body = parseJson(await parseBody(req)) as Record<string, unknown>;
            // User-submitted report: mark the source and snapshot the last hour
            // of logs so the reasoning pass sees the real context around it.
            return json(res, addTrainingFlag(body, { detectedBy: 'user', snapshotLogs: true }));
          }
          // Custom chatbot sub-tab: an intake form (who the bot is, what it
          // does, who it does it for) → granite writes persona pairs
          // (bot-generate) → LoRA on a granite base from the HF cache
          // (bot-pull-<base> installs it on save) → Ollama model "<slug>-bot" (bot-train).
          // Each bot lives in training/chatbot/bots/<slug>/.
          if (pathname.startsWith('/api/training/chatbot')) {
            const botRoot = path.join(process.cwd(), 'training', 'chatbot');
            const botsDir = path.join(botRoot, 'bots');
            const bases = botBases;
            const validSlug = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/.test(v);
            const readJsonFile = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };
            const readPairs = (slug: string) => {
              try {
                return fs.readFileSync(path.join(botsDir, slug, 'pairs.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
              } catch { return []; }
            };
            // HF cache layout: <hub>/models--org--name/{snapshots/<rev>/…, blobs/…}.
            // Cached = a snapshot with config.json, every weight shard the index
            // names present, and no half-downloaded blob.
            const hubDir = process.env.HF_HUB_CACHE || path.join(process.env.HF_HOME || path.join(os.homedir(), '.cache', 'huggingface'), 'hub');
            const baseCache = (hf: string) => {
              const repo = path.join(hubDir, 'models--' + hf.replace('/', '--'));
              let cached = false, bytes = 0;
              try {
                for (const b of fs.readdirSync(path.join(repo, 'blobs'))) {
                  if (b.endsWith('.incomplete')) return { cached: false, bytes: 0 };
                  bytes += fs.statSync(path.join(repo, 'blobs', b)).size;
                }
                for (const rev of fs.readdirSync(path.join(repo, 'snapshots'))) {
                  const snap = path.join(repo, 'snapshots', rev);
                  if (!fs.existsSync(path.join(snap, 'config.json'))) continue;
                  const idx = readJsonFile(path.join(snap, 'model.safetensors.index.json'));
                  const shards: string[] = idx ? [...new Set(Object.values(idx.weight_map || {}) as string[])] : ['model.safetensors'];
                  if (shards.every((sh) => fs.existsSync(path.join(snap, sh)))) cached = true;
                }
              } catch {}
              return { cached, bytes };
            };

            if (pathname === '/api/training/chatbot' && req.method === 'GET') {
              const bots = fs.existsSync(botsDir) ? fs.readdirSync(botsDir).filter(validSlug).sort().map((slug) => {
                const intake = readJsonFile(path.join(botsDir, slug, 'intake.json'));
                return { slug, name: intake?.fields?.name || slug, trained: readJsonFile(path.join(botsDir, slug, 'trained.json')) };
              }) : [];
              const slug = params.get('slug');
              let bot = null;
              if (validSlug(slug) && fs.existsSync(path.join(botsDir, slug, 'intake.json'))) {
                bot = {
                  slug,
                  intake: readJsonFile(path.join(botsDir, slug, 'intake.json')),
                  pairs: readPairs(slug).map((r: any) => ({
                    category: r.category || '',
                    user: r.messages?.find((m: any) => m.role === 'user')?.content || '',
                    assistant: r.messages?.find((m: any) => m.role === 'assistant')?.content || '',
                  })),
                  trained: readJsonFile(path.join(botsDir, slug, 'trained.json')),
                };
              }
              return json(res, {
                ok: true,
                bots,
                bases: Object.entries(bases).map(([key, b]) => ({ key, label: b.label, hf: b.hf, ...baseCache(b.hf), installing: stepRunning(`bot-pull-${key}`) })),
                bot,
              });
            }
            if (pathname === '/api/training/chatbot/save' && req.method === 'POST') {
              const body = parseJson(await parseBody(req)) as { slug?: string; fields?: Record<string, unknown>; base?: string };
              const FIELDS = ['name', 'owner', 'what_it_is', 'what_it_does', 'who_for', 'personality', 'handoff'];
              const fields: Record<string, string> = {};
              for (const k of FIELDS) fields[k] = String(body?.fields?.[k] ?? '').slice(0, 4000);
              if (!fields.name.trim()) return json(res, { ok: false, error: 'Give the bot a name' });
              if (!body?.base || !bases[body.base]) return json(res, { ok: false, error: 'Pick a base model' });
              const slug = validSlug(body.slug) ? body.slug
                : fields.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'bot';
              fs.mkdirSync(path.join(botsDir, slug), { recursive: true });
              fs.writeFileSync(path.join(botsDir, slug, 'intake.json'),
                JSON.stringify({ fields, base: body.base, saved_at: new Date().toISOString() }, null, 2));
              // A base that isn't in the HF cache yet installs on save, in the
              // background — pair generation runs on Ollama and doesn't need it.
              let installing = stepRunning(`bot-pull-${body.base}`);
              if (!installing && !baseCache(bases[body.base].hf).cached) {
                const r = launchStep(`bot-pull-${body.base}`, [body.base]);
                if (!r.ok) return json(res, { ok: false, slug, error: `Saved, but the ${bases[body.base].label} install did not start: ${r.error}` });
                installing = true;
              }
              return json(res, { ok: true, slug, installing });
            }
            if (pathname === '/api/training/chatbot/pairs' && req.method === 'POST') {
              const body = parseJson(await parseBody(req)) as { slug?: string; remove?: number[] };
              if (!validSlug(body?.slug)) return json(res, { ok: false, error: 'bad slug' });
              const drop = new Set((body.remove || []).map(Number));
              const kept = readPairs(body.slug).filter((_r: unknown, i: number) => !drop.has(i));
              fs.writeFileSync(path.join(botsDir, body.slug, 'pairs.jsonl'), kept.map((r: unknown) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
              return json(res, { ok: true, pairs: kept.length });
            }
            if (pathname === '/api/training/chatbot/generate' && req.method === 'POST') {
              const body = parseJson(await parseBody(req)) as { slug?: string; count?: number };
              if (!validSlug(body?.slug) || !fs.existsSync(path.join(botsDir, body.slug, 'intake.json')))
                return json(res, { ok: false, error: 'Save the intake form first' });
              const count = [50, 100, 200].includes(Number(body.count)) ? Number(body.count) : 100;
              return startTrainingStep('bot-generate', ['--slug', body.slug, '--count', String(count)]);
            }
            if (pathname === '/api/training/chatbot/train' && req.method === 'POST') {
              const body = parseJson(await parseBody(req)) as { slug?: string };
              if (!validSlug(body?.slug)) return json(res, { ok: false, error: 'bad slug' });
              const intake = readJsonFile(path.join(botsDir, body.slug, 'intake.json'));
              const base = intake && bases[intake.base];
              if (!base) return json(res, { ok: false, error: 'Save the intake form with a base model first' });
              if (!baseCache(base.hf).cached)
                return json(res, { ok: false, error: stepRunning(`bot-pull-${intake.base}`) ? `${base.label} is still installing` : `${base.label} is not installed — save the form to install it` });
              if (!readPairs(body.slug).length) return json(res, { ok: false, error: 'No pairs yet — generate them first' });
              return startTrainingStep('bot-train', [body.slug]);
            }
            return error(res, 'unknown chatbot route');
          }
          return error(res, 'unknown training route');
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      // Stonks (2026-09-22): the trading research stack copied from the
      // old home into /opt/Warden/trading. The dashboard view embeds the
      // stack's OWN webapp (trading/webapp — stdlib server bound to 0.0.0.0
      // so the dashboard's mobile/LAN clients reach it; probed here on the
      // loopback). The webapp is not a daemon: it is spawned on
      // demand by the start route below (same detached-spawn pattern as the
      // training loop steps) and the status route reports whether it is up.
      const alphastackWebappUp = async () => {
        try {
          const resp = await fetch('http://127.0.0.1:8765/api/status', { signal: AbortSignal.timeout(1000) });
          return resp.ok;
        } catch { return false; }
      };
      if (pathname === '/api/alphastack/status' && req.method === 'GET') {
        try {
          const root = path.join(process.cwd(), 'trading');
          const exists = (p: string) => fs.existsSync(p);
          const inventory = {
            root,
            rootPresent: exists(root),
            venvPython: exists(path.join(root, 'bin', 'python')),
            webapp: exists(path.join(root, 'webapp', 'app.py')),
          };
          return json(res, { ok: true, webappUp: await alphastackWebappUp(), inventory });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (pathname === '/api/alphastack/webapp/start' && req.method === 'POST') {
        try {
          if (await alphastackWebappUp()) return json(res, { ok: true, up: true, note: 'already running' });
          const root = path.join(process.cwd(), 'trading');
          const py = path.join(root, 'bin', 'python');
          const script = path.join(root, 'webapp', 'app.py');
          if (!fs.existsSync(py) || !fs.existsSync(script))
            return json(res, { ok: false, error: 'trading venv or webapp missing' });
          // A wedged instance that still holds 8765 without serving would block
          // the fresh spawn — kill any stale copy first (it is a plain stdlib
          // server; state lives on disk, so a restart loses nothing).
          try { spawnSync('pkill', ['-f', 'webapp/app.py'], { stdio: 'ignore' }); } catch {}
          fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
          const out = fs.openSync(path.join(root, 'logs', 'webapp.log'), 'a');
          const child = spawn(py, [script], { detached: true, stdio: ['ignore', out, out], cwd: root });
          child.unref();
          fs.closeSync(out);
          logger.info({ pid: child.pid }, 'Stonks webapp started');
          // Bounded readiness wait — the stdlib server binds in well under a
          // second; never hand back "started" for a server that never came up.
          let up = false;
          for (let i = 0; i < 10 && !up; i++) {
            await new Promise((r) => setTimeout(r, 500));
            up = await alphastackWebappUp();
          }
          return up
            ? json(res, { ok: true, up: true, pid: child.pid })
            : json(res, { ok: false, error: 'webapp did not come up within 5s — check trading/logs/webapp.log' });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      // ── Warden Phone (Twilio voice line) ────────────────────────────────
      // The phone is a systemd user service (`warden-phone.service`, aiohttp on
      // :8771). This tab surfaces its state, config (secrets masked) and recent
      // call transcript, and lets the owner start/stop/restart the service.
      const PHONE_DIR = '/opt/Warden/warden-phone';
      const readPhoneConfig = () => {
        const cfg: Record<string, Record<string, string>> = {};
        let section = '';
        try {
          for (const raw of fs.readFileSync(path.join(PHONE_DIR, 'config.toml'), 'utf8').split('\n')) {
            const line = raw.split('#', 1)[0].trim();
            if (!line) continue;
            if (line.startsWith('[') && line.endsWith(']')) { section = line.slice(1, -1).trim(); cfg[section] ??= {}; continue; }
            const eq = line.indexOf('=');
            if (eq > 0 && section) cfg[section][line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          }
        } catch {}
        return cfg;
      };
      const readPhoneEnv = () => {
        const env: Record<string, string> = {};
        try {
          for (const raw of fs.readFileSync(path.join(PHONE_DIR, '.env'), 'utf8').split('\n')) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const eq = line.indexOf('=');
            if (eq > 0) env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
          }
        } catch {}
        return env;
      };
      const phoneServiceState = () => {
        try {
          return execSync('systemctl --user is-active warden-phone.service', { encoding: 'utf8' }).trim();
        } catch (e: any) {
          return String(e?.stdout || '').trim() || 'inactive';
        }
      };
      const phoneRecentCalls = () => {
        try {
          const out = execSync(
            'journalctl --user -u warden-phone.service --no-pager -o short-iso -n 500 2>/dev/null',
            { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
          );
          const rows: { ts: string; kind: string; text: string }[] = [];
          for (const raw of out.split('\n')) {
            const idx = raw.indexOf('[call] ');
            if (idx < 0) continue;
            const ts = raw.slice(0, idx).trim().split(' ')[0] || '';
            const body = raw.slice(idx + '[call] '.length).trim();
            const colon = body.indexOf(':');
            const kind = colon > 0 ? body.slice(0, colon).trim() : body;
            const text = colon > 0 ? body.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '') : '';
            if (!/^(heard|reply|authenticated|auth failed|owner|rejecting)/.test(kind)) continue;
            rows.push({ ts, kind, text });
          }
          return rows.slice(-40);
        } catch { return []; }
      };
      if (pathname === '/api/phone/status' && req.method === 'GET') {
        try {
          const cfg = readPhoneConfig();
          const env = readPhoneEnv();
          const stt = cfg.stt || {};
          const tts = cfg.tts || {};
          const auth = cfg.auth || {};
          const call = cfg.call || {};
          return json(res, {
            ok: true,
            running: phoneServiceState() === 'active',
            state: phoneServiceState(),
            number: env.TWILIO_NUMBER || '',
            publicBase: (cfg.public || {}).base || '',
            stt: { model: stt.model || '', device: stt.device || '', language: stt.language || '' },
            tts: { voice: tts.voice || '', speed: tts.speed || '', device: tts.device || '' },
            greeting: call.greeting || '',
            prompt: auth.prompt || '',
            passphraseSet: !!auth.passphrase,
            calls: phoneRecentCalls(),
          });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.message ?? err) });
        }
      }
      if (pathname === '/api/phone/control' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as { action?: string };
          const action = String(body.action || '').trim();
          if (!['start', 'stop', 'restart'].includes(action)) return json(res, { ok: false, error: 'action must be start|stop|restart' });
          execSync(`systemctl --user ${action} warden-phone.service`, { encoding: 'utf8' });
          return json(res, { ok: true, state: phoneServiceState() });
        } catch (err: any) {
          return json(res, { ok: false, error: String(err?.stderr || err?.message || err) });
        }
      }

      if (pathname === '/api/open-terminal' && req.method === 'POST') {
        try {
          // Launch a desktop terminal attached to the `warden-shell` tmux session
          // where Atlas runs all bash commands — user can watch and interact live.
          // Session is created automatically if it doesn't exist yet.
          try { execSync('tmux has-session -t warden-shell 2>/dev/null'); }
          catch { execSync('tmux new-session -d -s warden-shell -x 200 -y 50 /bin/bash'); }
          const candidates: [string, string[]][] = [
            ['konsole', ['-e', 'tmux', 'attach-session', '-t', 'warden-shell']],
            ['gnome-terminal', ['--', 'tmux', 'attach-session', '-t', 'warden-shell']],
            ['xterm', ['-e', 'tmux', 'attach-session', '-t', 'warden-shell']],
            ['kitty', ['tmux', 'attach-session', '-t', 'warden-shell']],
            ['alacritty', ['-e', 'tmux', 'attach-session', '-t', 'warden-shell']],
          ];
          let launched = false;
          for (const [bin, args] of candidates) {
            try {
              spawn(bin, args, { detached: true, stdio: 'ignore' }).unref();
              launched = true;
              json(res, { ok: true, terminal: bin });
              break;
            } catch {}
          }
          if (!launched) error(res, 'No terminal emulator found', 500);
        } catch (e: any) {
          error(res, e?.message || 'Failed to open terminal', 500);
        }
        return;
      }
      if (pathname === '/api/ollama/test') return await handleOllamaTest(res);
      if (pathname === '/api/ollama/servers') return await handleOllamaServers(res);
      if (pathname === '/api/ollama/model-names')
        return await handleOllamaModelNames(req, res);
      if (pathname === '/api/ollama/thinking-support') {
        if (req.method === 'GET') return json(res, { thinking: readOllamaThinking() });
        if (req.method === 'POST') {
          const body = parseJson(await parseBody(req)) as { thinking?: Record<string, boolean> };
          if (!body || typeof body.thinking !== 'object') return error(res, 'thinking object required');
          writeOllamaThinking(body.thinking);
          return json(res, { ok: true });
        }
        return error(res, 'Method not allowed', 405);
      }
      if (pathname === '/api/ollama/toggle' && req.method === 'POST')
        return await handleOllamaToggle(req, res);
      // /api/groups, /api/work-tasks, /api/companies, /api/session-links,
      // /api/users (non-id), and /api/admin/* are 410-gated at the top of
      // this try-block — no dispatcher reaches here.
      if (pathname.startsWith('/api/dashboard-pages'))
        return await handleDashboardPages(req, res, pathname);
      if (pathname.startsWith('/api/channels'))
        return await handleChannels(req, res, pathname);
      if (pathname === '/api/tasks' && req.method === 'GET')
        return handleTasks(res);
      if (pathname.startsWith('/api/tasks'))
        return await handleTasksCrud(req, res, pathname);

      // GET /api/memory-tree — the memory-tree taxonomy (data/memory-tree.json).
      // Serves the eyes_ears memory galaxy: the STRUCTURE of the brain (28 base
      // points, user-side weighted, 2-3 branches, two layers deep); the DETAILS
      // live in MARM, filed there by the log classifier below.
      if (req.method === 'GET' && pathname === '/api/memory-tree') {
        try {
          // One shot = the whole map: taxonomy structure + the durable
          // per-path fact index (classifier-recorded at file time). The
          // galaxy lights every node from this single call — no per-node
          // MARM probes. Kick the one-time backfill if the index is empty.
          void maybeBackfillTreeFacts();
          return json(res, { roots: loadMemoryTree(), facts: filedTreeFacts() });
        } catch (e: any) {
          return error(res, 'memory-tree.json unreadable: ' + e.message, 500);
        }
      }

      // GET /api/memory-tree/activity — the live memory-activity ring (last
      // ~60 writes/recalls) + whether a classification run is in flight. The
      // memory galaxy polls this every couple of seconds for its brain-scan
      // flares: the region a fact lands on lights up.
      // POST — the agent-runner reports MARM recalls here (auto-recall +
      // explicit marm_smart_recall tool calls) so the galaxy can light up the
      // regions being read from, not just the ones being written to.
      if (pathname === '/api/memory-tree/activity') {
        if (req.method === 'GET') {
          return json(res, { events: treeActivity(), running: memoryTreeRunning() });
        }
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req, 64 * 1024)) as {
              kind?: string; query?: string; path?: string; fact?: string;
            };
            const kind = body.kind === 'write' ? 'write' : 'recall';
            const query = String(body.query || '').slice(0, 400);
            const path = String(body.path || '').slice(0, 400);
            const fact = String(body.fact || '').slice(0, 400);
            if (!query && !path && !fact) return error(res, 'empty activity event');
            noteTreeActivity(kind === 'write'
              ? { kind: 'write', ...(path && { path }), ...(fact && { fact }), ...(query && { query }) }
              : { kind: 'recall', query: query || fact || path });
            return json(res, { ok: true });
          } catch (e: any) {
            return error(res, 'bad activity event: ' + e.message);
          }
        }
      }

      // POST /api/memory/classify — on-request memory-tree classification run.
      // Kicks the granite4.1:30b log classifier off fire-and-forget (force=true:
      // bypasses the idle gate); it loops batches until the warden.log backlog
      // is finished, cursor-persisted, and aborts if the GPU is claimed again.
      // Progress lands in logs/warden.log ("memory-tree: classification run…").
      if (req.method === 'POST' && pathname === '/api/memory/classify') {
        void runMemoryClassification(true)
          .then((r) => logger.info(r, 'memory-tree: on-request classify run finished'))
          .catch((err) => logger.warn({ err }, 'memory-tree: on-request classify run failed'));
        return json(res, { ok: true, started: true });
      }

      // GET/POST /api/memory/scan-config — scan management for the galaxy's
      // expand panel: which model classifies, whether the idle-gated auto-scan
      // is paused, and the include/exclude dirs, files and patterns that shape
      // what gets scanned. GET also reports whether a run is in flight; POST
      // {stop:true} aborts a live run (it resumes from the cursor next time).
      if (pathname === '/api/memory/scan-config') {
        if (req.method === 'GET') {
          return json(res, { ...scanConfig(), running: memoryTreeRunning() });
        }
        if (req.method === 'POST') {
          try {
            const body = parseJson(await parseBody(req, 64 * 1024)) as Record<string, unknown>;
            if (body.stop) {
              requestScanAbort();
              return json(res, { ok: true, stopping: true });
            }
            const saved = setScanConfig({
              model: body.model as string | undefined,
              paused: body.paused as boolean | undefined,
              includeDirs: body.includeDirs as string[] | undefined,
              excludeDirs: body.excludeDirs as string[] | undefined,
              excludeFiles: body.excludeFiles as string[] | undefined,
              excludePatterns: body.excludePatterns as string[] | undefined,
            });
            return json(res, { ...saved, running: memoryTreeRunning() });
          } catch (e: any) {
            return error(res, 'bad scan config: ' + e.message);
          }
        }
      }
      if (pathname === '/api/search') return await handleSearch(res, params);
      if (pathname === '/api/activity') return handleActivity(res, params);
      if (pathname === '/api/notifications' && req.method === 'GET')
        return handleNotificationsSse(req, res);
      if (pathname === '/api/notifications/poll' && req.method === 'GET')
        return handleNotifications(res, params);
      // Single-user Warden stubs for dashboard endpoints that no longer have
      // multi-user backing stores. Return empty data so the UI doesn't 404.
      if (pathname === '/api/notification-list' && req.method === 'GET') {
        // Real rows, not the old empty stub: this is the phone's view of every
        // notification Warden already emits (chat replies, plan cards, reminders,
        // alarms, notices) — no extra model tools needed. `since` makes polling
        // incremental, so the app only raises a notification for what is new.
        const since = params.get('since') || '';
        const limit = Math.max(1, Math.min(parseInt(params.get('limit') || '50', 10) || 50, 200));
        const rows = getNotificationsForUsers([OWNER_JID, 'owner'], limit, since || undefined);
        const notifications = rows.map((n: any) => ({
          id: n.id,
          type: n.type,
          message: n.message,
          taskId: n.task_id || '',
          read: !!n.read,
          createdAt: n.created_at,
        }));
        return json(res, {
          notifications,
          // Newest timestamp seen, regardless of row order — the app stores this
          // as its watermark (DESC on first fetch, ASC when polling by `since`).
          latest: rows.reduce((a: string, n: any) => (n.created_at > a ? n.created_at : a), since),
          unread: getUnreadNotificationCount(OWNER_JID) + getUnreadNotificationCount('owner'),
        });
      }
      if (pathname === '/api/notification-list/read-all' && req.method === 'PATCH') {
        const changed = markAllNotificationsRead(OWNER_JID) + markAllNotificationsRead('owner');
        return json(res, { ok: true, changed });
      }
      if (/^\/api\/notification-list\/[^/]+\/read$/.test(pathname) && req.method === 'PATCH') {
        const id = pathname.split('/')[3] || '';
        const ok = markNotificationRead(id, OWNER_JID) || markNotificationRead(id, 'owner');
        return json(res, { ok });
      }
      if (pathname === '/api/api-keys' && req.method === 'GET') {
        // Single-user Warden: default user id is 'owner'
        const keys = getUserApiKeys('owner').map((k) => ({
          id: k.id,
          name: k.label || k.key_type,
          type: k.key_type,
          masked: k.encrypted_key.slice(0, 4) + '••••',
          baseUrl: k.base_url,
          defaultModel: k.default_model,
          isActive: !!k.is_active,
          createdAt: k.created_at,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys }));
        return;
      }
      if (pathname === '/api/api-keys' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as Record<string, unknown>;
        const name = String(body.name || body.type || '').trim();
        const value = String(body.value || '').trim();
        const type = String(body.type || 'custom').trim();
        if (!name || !value) return error(res, 'name and value required');
        const enc = encryptApiKey(value);
        const id = crypto.randomUUID();
        addUserApiKey(
          id,
          'owner',
          type,
          enc.encrypted,
          enc.iv,
          enc.authTag,
          name,
          String(body.baseUrl || ''),
          String(body.defaultModel || ''),
          String(body.authHeaderFormat || 'Bearer {key}'),
        );
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id }));
        return;
      }
      const apiKeyMatch = pathname.match(/^\/api\/api-keys\/([^/]+)$/);
      if (apiKeyMatch && req.method === 'DELETE') {
        deleteUserApiKey(decodeURIComponent(apiKeyMatch[1]));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/api/automations' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tasks: [], scheduledTasks: [] }));
        return;
      }
      if (pathname === '/api/automations' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const automationMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
      if (automationMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/api/heartbeat' && req.method === 'GET') {
        const cfg = readHeartbeatConfig();
        const task = getTaskById(HEARTBEAT_TASK_ID);
        // enabled reflects the live scheduled-task status, so pausing via the
        // Ops tab (PATCH /api/tasks/:id) shows as disabled here too.
        const enabled = task?.status === 'active';
        const lastRun = task?.last_run ?? null;
        const cron = task?.schedule_value || cfg.cron;
        return json(res, { content: cfg.content, enabled, model: cfg.model, cron, lastRun });
      }
      if (pathname === '/api/heartbeat' && req.method === 'PUT') {
        const body = parseJson(await parseBody(req)) as {
          content?: string; enabled?: boolean; model?: string; cron?: string;
        };
        const prev = readHeartbeatConfig();
        const cfg = {
          content: typeof body.content === 'string' ? body.content : prev.content,
          enabled: body.enabled !== undefined ? !!body.enabled : prev.enabled,
          model: typeof body.model === 'string' ? body.model : prev.model,
          cron: typeof body.cron === 'string' && body.cron ? body.cron : prev.cron,
        };
        writeHeartbeatConfig(cfg);
        syncHeartbeatTask(cfg);
        return json(res, { ok: true, enabled: cfg.enabled });
      }
      // Goal heartbeat: periodic goal reminder injected into the running seat's
      // prompt (never a new chat turn). GET reads it for the desktop GOAL page /
      // widget; PUT/POST updates it. Accept POST too so simple QML fetch widgets
      // can write without a PUT helper.
      if (pathname === '/api/goal-heartbeat' && req.method === 'GET') {
        return json(res, readGoalHeartbeatConfig());
      }
      if (pathname === '/api/goal-heartbeat' && (req.method === 'PUT' || req.method === 'POST')) {
        const body = parseJson(await parseBody(req)) as {
          goal?: string; enabled?: boolean; intervalMinutes?: number;
          projectId?: string | null; armedAt?: string | null; model?: string;
        };
        const prev = readGoalHeartbeatConfig();
        const intervalRaw = body.intervalMinutes !== undefined ? Number(body.intervalMinutes) : prev.intervalMinutes;
        const intervalMinutes = Number.isFinite(intervalRaw)
          ? Math.min(1440, Math.max(1, Math.round(intervalRaw)))
          : prev.intervalMinutes;
        const cfg: GoalHeartbeatConfig = {
          enabled: body.enabled !== undefined ? !!body.enabled : prev.enabled,
          goal: typeof body.goal === 'string' ? body.goal : prev.goal,
          intervalMinutes,
          lastInjectedAt: prev.lastInjectedAt,
          projectId: body.projectId !== undefined
            ? (typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null)
            : prev.projectId,
          armedAt: body.armedAt !== undefined
            ? (typeof body.armedAt === 'string' && body.armedAt.trim() ? body.armedAt.trim() : null)
            : prev.armedAt,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : prev.model,
        };
        writeGoalHeartbeatConfig(cfg);
        if (!cfg.enabled) stopTaskLoop('disabled'); else syncTaskLoopTask(cfg);
        return json(res, { ok: true, ...cfg });
      }
      // Task loop control — the same config as goal-heartbeat plus the resolved
      // loop state. Warden calls this from chat ("finish the tasks tonight") with
      // { enabled:true, armedAt:"<ISO>" } or { enabled:true, intervalMinutes:5 }.
      // Task mode — the PLANNING phase of the task loop. On: the seat runs on
      // Vulkan to author the goal + tasks. It flips off automatically once the
      // plan exists (Vulkan unloads, Atlas returns). Starting EXECUTION is NOT
      // done here: the task loop only runs when the owner says so in chat or
      // hits START (/api/task-loop). GET state; POST {enabled}|{toggle}.
      const taskModeNow = () => getRouterState('task:mode') === '1';
      const taskPhaseNow = () => getRouterState('task:phase') || (taskModeNow() ? 'planning' : '');
      const planModelNow = () => getRouterState('taskmaster:model') || getRouterState('vulkan:model') || 'taskmaster';
      const planExecModelNow = () => 'atlas';
      const enableTaskMode = () => {
        setRouterState('task:mode', '1');
        setRouterState('task:phase', 'briefing');
        setRouterState('task:plan_requested', '');
        setRouterState('task:start_pending', '0');
        setRouterState('task:last_plan_sig', '');
        setRouterState('task:briefing_start', new Date().toISOString());
        setRouterState('task:briefing', '');
        setRouterState('task:contract', '');
        setRouterState('task:project_id', '');
        setRouterState('task:briefing_pending', '0');
        setRouterState('task:proposed_project_id', '');
        setRouterState('task:proposed_project_name', '');
        setRouterState('task:briefing_project_id', '');
        setRouterState('task:briefing_revision', '0');
      };
      const disableTaskMode = () => {
        setRouterState('task:mode', '0');
        setRouterState('task:phase', '');
        setRouterState('task:plan_requested', '');
        setRouterState('task:start_pending', '0');
        setRouterState('task:project_id', '');
        setRouterState('task:briefing_pending', '0');
        setRouterState('task:proposed_project_id', '');
        setRouterState('task:proposed_project_name', '');
        setRouterState('task:briefing', '');
        setRouterState('task:contract', '');
        setRouterState('task:briefing_start', '');
        setRouterState('task:briefing_project_id', '');
        setRouterState('task:briefing_revision', '0');
      };
      const bumpBriefingRevision = (): string => {
        const cur = Number(getRouterState('task:briefing_revision') || '0');
        const next = String((Number.isFinite(cur) ? Math.floor(cur) : 0) + 1);
        setRouterState('task:briefing_revision', next);
        return next;
      };
      // Resolve the handoff target: explicit id, then existing project name/id.
      // NEVER silently falls back to the active project and NEVER creates one —
      // the owner must have been asked "new or existing?" first.
      const resolveHandoffTarget = (rawPid: string, rawName: string): { target?: ReturnType<typeof getActivePlan>; error?: string } => {
        if (rawPid) {
          const pid = resolveProjectId(rawPid) || rawPid;
          const p = getProject(pid);
          return p ? { target: p } : { error: `project not found: ${rawPid}` };
        }
        if (rawName) {
          const byId = getProject(resolveProjectId(rawName) || rawName);
          if (byId) return { target: byId };
          const lc = rawName.toLowerCase();
          const match = getProjectsByGroup(OWNER_JID).find((p) => String(p.name || '').trim().toLowerCase() === lc);
          return match ? { target: match } : { error: `project not found: ${rawName}` };
        }
        return { error: 'no target project — ask the owner whether this is a new task/project or an existing project, then pass project_id (existing) or create the project first and pass its id (new)' };
      };
      const maybeResumeDesignPlanning = (pid: string, hadPending: boolean): boolean => {
        if (!hadPending || getRouterState('task:mode') !== '1') return false;
        const target = (getRouterState('task:project_id') || getRouterState('task:briefing_project_id') || '').trim();
        if (target && target !== pid) return false;
        return resumeTaskmasterPlanning(pid);
      };
      const designStale = (draft: any, body: any, checkDraftId = true): { stale?: string; status?: number } => {
        const did = body?.designDraftId ?? (checkDraftId ? body?.draftId : undefined);
        if (did && String(did) !== String(draft.draftId)) return { stale: 'stale draft id', status: 409 };
        const baseRaw = body?.baseVersion !== undefined ? body.baseVersion : body?.designBaseVersion;
        if (baseRaw !== undefined && Number(baseRaw) !== Number(draft.version)) {
          return { stale: `stale design revision; current is ${draft.version}`, status: 409 };
        }
        return {};
      };
      const applyDesignAnswerToDraft = (draft: any, body: any, answer: string): boolean => {
        const field = String(body?.field || '').trim();
        const sourceRef = String(body?.sourceRef || body?.source_ref || '').trim();
        const ref = sourceRef || `owner-answer-${String((Number(draft.version) || 0) + 1)}`;
        const hadPending = !!(draft.question || draft.sourceRequest);
        draft.ownerStatements = [...(Array.isArray(draft.ownerStatements) ? draft.ownerStatements : []), { text: answer, ref }];
        draft.assumptions = [...(Array.isArray(draft.assumptions) ? draft.assumptions : []), `owner answer${field ? ' (' + field + ')' : ''}: ${answer}${sourceRef ? ' [' + sourceRef + ']' : ''}`];
        if (sourceRef) draft.sourceRefs = [...new Set([...(Array.isArray(draft.sourceRefs) ? draft.sourceRefs : []), sourceRef])];
        draft.question = undefined;
        draft.sourceRequest = undefined;
        draft.version = (Number(draft.version) || 0) + 1;
        draft.baseVersion = draft.version;
        saveDesignDraft(draft);
        return hadPending;
      };
      const designQuestionMatches = (draft: any, field: string, body: any): boolean => {
        const q = draft?.question;
        if (!q) return false;
        const explicit = String(body?.designQuestion || body?.question || '').trim();
        if (explicit) {
          return explicit === String(q.question || '')
            || String(q.question || '').includes(explicit)
            || /^(?:design|question|design[_-]?question)$/i.test(explicit);
        }
        const f = String(field || '').trim();
        if (!f) return true;
        const lf = f.toLowerCase();
        if (['design', 'question', 'design_question', 'designquestion', 'owner_question'].includes(lf)) return true;
        const hay = `${String(q.question || '')} ${String(q.changes || '')}`.toLowerCase();
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (hay.includes(lf) || (norm(f) && norm(hay).includes(norm(f)))) return true;
        const scaffold = draft?.projectId ? getDraft(String(draft.projectId)) : null;
        const scaffoldHasField = !!scaffold && (
          (scaffold.openQuestions || []).some((oq: string) => oq === f || oq.toLowerCase().includes(lf))
          || Object.keys(scaffold.answers || {}).some((k: string) => k.toLowerCase() === lf));
        return !scaffoldHasField;
      };
      if (pathname === '/api/task-mode/design' && req.method === 'GET') {
        const u = new URL(req.url || '', 'http://localhost');
        const pid = String(u.searchParams.get('project_id') || u.searchParams.get('projectId') || getActivePlan()?.id || '').trim();
        if (!pid) return error(res, 'project_id is required', 400);
        return json(res, { ok: true, projectId: pid, draft: getDesignDraft(pid) });
      }
      if ((pathname === '/api/task-mode/design-answer' || pathname === '/api/task-mode/design-question' || pathname === '/api/task-mode/question') && (req.method === 'POST' || req.method === 'PUT')) {
        let body: any = {};
        try { body = parseJson(await parseBody(req)) as any; } catch { /* empty */ }
        const pid = String(body?.project_id || body?.projectId || getActivePlan()?.id || '').trim();
        const draft = pid ? getDesignDraft(pid) : null;
        if (!draft) return error(res, 'design draft not found', 404);
        const stale = designStale(draft, body);
        if (stale.stale) return json(res, { ok: false, error: stale.stale, draft }, stale.status || 409);
        const answer = String(body?.answer ?? body?.value ?? body?.text ?? '').trim();
        if (!answer) return error(res, 'answer is required', 400);
        const hadPending = applyDesignAnswerToDraft(draft, body, answer);
        const resumed = maybeResumeDesignPlanning(pid, hadPending);
        return json(res, { ok: true, draft, resumed, questionCleared: true, sourceRequestCleared: true });
      }
      if ((pathname === '/api/task-mode/design-source' || pathname === '/api/task-mode/source' || pathname === '/api/task-mode/design/source') && (req.method === 'POST' || req.method === 'PUT')) {
        let body: any = {};
        try { body = parseJson(await parseBody(req)) as any; } catch { /* empty */ }
        const pid = String(body?.project_id || body?.projectId || getActivePlan()?.id || '').trim();
        if (!pid) return error(res, 'project_id is required', 400);
        const refs: string[] = [];
        const pushRef = (v: any): void => {
          if (Array.isArray(v)) { for (const x of v) pushRef(x); return; }
          if (v && typeof v === 'object') {
            for (const k of ['ref', 'id', 'path', 'url']) if (v[k] !== undefined) pushRef(v[k]);
            return;
          }
          if (typeof v === 'string' && v.trim()) refs.push(v.trim());
        };
        for (const key of ['refs', 'sourceRefs', 'sources', 'ref', 'sourceRef', 'source_ref', 'path', 'url']) pushRef(body?.[key]);
        if (body?.source && typeof body.source === 'object') pushRef(body.source);
        const rawContent = body?.content ?? body?.text ?? body?.sourceText ?? body?.sourceContent ?? (typeof body?.source === 'string' ? body.source : '');
        const contentText = String(rawContent || '').trim();
        const uniqueRefs = [...new Set(refs)];
        if (!uniqueRefs.length && !contentText) return error(res, 'source ref or content is required', 400);
        let draft = getDesignDraft(pid);
        if (!draft) {
          const gist = String(body?.gist || body?.neededFor || contentText || uniqueRefs[0] || '').trim();
          if (!gist) return error(res, 'design draft not found', 404);
          draft = ensureDesignDraft(pid, gist, [], uniqueRefs);
        }
        const stale = designStale(draft, body);
        if (stale.stale) return json(res, { ok: false, error: stale.stale, draft }, stale.status || 409);
        const hadPending = !!(draft.sourceRequest || draft.question);
        const finalRefs = uniqueRefs.length ? uniqueRefs : [`supplied-source-${(Number(draft.version) || 0) + 1}`];
        draft.sourceRefs = [...new Set([...(Array.isArray(draft.sourceRefs) ? draft.sourceRefs : []), ...finalRefs])];
        if (contentText) {
          draft.knownFacts = [...(Array.isArray(draft.knownFacts) ? draft.knownFacts : []), `source (${finalRefs.join(', ')}): ${contentText}`];
        }
        draft.question = undefined;
        draft.sourceRequest = undefined;
        draft.version = (Number(draft.version) || 0) + 1;
        draft.baseVersion = draft.version;
        saveDesignDraft(draft);
        const resumed = maybeResumeDesignPlanning(pid, hadPending);
        return json(res, { ok: true, draft, resumed, questionCleared: true, sourceRequestCleared: true });
      }

      // Taskmaster scaffold draft: gist + owner constraints + open questions.
      if (pathname === '/api/task-mode/draft' && req.method === 'GET') {
        const u = new URL(req.url || '', 'http://localhost');
        const pid = String(u.searchParams.get('project_id') || u.searchParams.get('projectId') || getActivePlan()?.id || '').trim();
        if (!pid) return error(res, 'project_id is required', 400);
        return json(res, { ok: true, projectId: pid, draft: getDraft(pid) });
      }
      if (pathname === '/api/task-mode/draft' && (req.method === 'POST' || req.method === 'PUT')) {
        let body: any = {};
        try { body = parseJson(await parseBody(req)) as any; } catch { /* empty */ }
        const pid = String(body?.project_id || body?.projectId || getActivePlan()?.id || '').trim();
        const gist = String(body?.gist || body?.text || '').trim();
        if (!pid || !gist) return error(res, 'project_id and gist are required', 400);
        const draft = createDraft({
          projectId: pid,
          gist,
          ownerConstraints: Array.isArray(body?.ownerConstraints) ? body.ownerConstraints.map(String) : [],
          openQuestions: Array.isArray(body?.openQuestions) ? body.openQuestions.map(String) : [],
          sourceRefs: Array.isArray(body?.sourceRefs) ? body.sourceRefs.map(String) : [],
        });
        return json(res, { ok: true, draft });
      }
      if (pathname === '/api/task-mode/answer' && (req.method === 'POST' || req.method === 'PUT')) {
        let body: any = {};
        try { body = parseJson(await parseBody(req)) as any; } catch { /* empty */ }
        const requestedPid = String(body?.project_id || body?.projectId || '').trim();
        const field = String(body?.field || '');
        const value = String(body?.value ?? body?.answer ?? '').trim();
        const sourceRef = typeof body?.sourceRef === 'string' ? body.sourceRef : undefined;
        const r = applyOwnerAnswer({
          projectId: requestedPid || undefined,
          briefId: String(body?.briefId || body?.brief_id || ''),
          briefRevision: Number(body?.briefRevision ?? body?.brief_revision ?? 0),
          field,
          value,
          sourceRef,
        });
        const pid = requestedPid
          || String((r as any).brief?.projectId || '').trim()
          || String(getActivePlan()?.id || '').trim();
        let designDraft = pid ? getDesignDraft(pid) : null;
        let designMatched = false;
        let designResumed = false;
        let designError: { status: number; error: string } | null = null;
        if (designDraft && designQuestionMatches(designDraft, field, body)) {
          const stale = designStale(designDraft, body, false);
          if (stale.stale) designError = { status: stale.status || 409, error: stale.stale };
          else if (!value) designError = { status: 400, error: 'value is required' };
          else {
            const hadPending = applyDesignAnswerToDraft(designDraft, body, value);
            designMatched = true;
            designResumed = maybeResumeDesignPlanning(pid, hadPending);
          }
        }
        if (!r.ok && !designMatched) {
          if (designError) return json(res, { ok: false, error: designError.error, draft: designDraft, brief: r.brief || null }, designError.status);
          return json(res, { ok: false, error: r.error, brief: r.brief || null }, r.status || 400);
        }
        return json(res, {
          ok: true,
          draft: r.ok ? r.brief : designDraft,
          brief: r.ok ? r.brief : null,
          designDraft: designDraft || null,
          designMatched,
          resumed: designResumed,
        });
      }

      // Briefing PROPOSAL: Atlas stores the proposed plan + target project in
      // chat, WITHOUT starting Taskmaster. Taskmaster only starts from /plan
      // after the owner explicitly confirms (host marks task:handoff_confirmed).
      if ((pathname === '/api/task-mode/propose' || pathname === '/api/plan-mode/propose') && (req.method === 'POST' || req.method === 'PUT')) {
        if (getRouterState('task:mode') !== '1') return error(res, 'task mode is not on', 400);
        let briefing = '';
        let rawPid = '';
        let rawName = '';
        let contractRaw: any = undefined;
        try {
          const body = parseJson(await parseBody(req)) as {
            briefing?: string; project_id?: string; projectId?: string;
            project_name?: string; projectName?: string; project?: string;
          };
          briefing = String(body?.briefing || '').trim();
          rawPid = String(body?.project_id || body?.projectId || '').trim();
          rawName = String(body?.project_name || body?.projectName || body?.project || '').trim();
          contractRaw = (body as any)?.contract !== undefined ? (body as any).contract : (body as any)?.plan_contract;
        } catch { /* no body */ }
        if (!briefing && contractRaw === undefined) return error(res, 'briefing or contract is required', 400);
        const resolved = resolveHandoffTarget(rawPid, rawName);
        if (!resolved.target) return error(res, resolved.error || 'project not found', 400);
        if (contractRaw !== undefined) {
          const pc = typeof contractRaw === 'string' ? contractRaw : JSON.stringify(contractRaw);
          updateProject(resolved.target.id, { plan_contract: pc } as any);
          setRouterState('task:contract', pc);
        }
        setRouterState('task:briefing', briefing);
        setRouterState('task:briefing_project_id', resolved.target.id);
        const revision = bumpBriefingRevision();
        setRouterState('task:proposed_project_id', resolved.target.id);
        setRouterState('task:proposed_project_name', resolved.target.name);
        setRouterState('task:briefing_pending', '1');
        setRouterState('task:phase', 'briefing');
        setRouterState('task:start_pending', '0');
        setRouterState('task:handoff_confirmed', '0');
        setRouterState('task:plan_requested', '');
        // Show the proposal in chat so the owner can actually read what they
        // are confirming. Stored as a task-loop notice (bot message) so it
        // does not wake the chat seat as an owner/automation prompt.
        try {
          deps.storeMessage({
            id: `task-proposal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            chat_jid: OWNER_JID,
            sender: 'task-loop',
            sender_name: 'Taskmaster',
            content: `PROPOSED PLAN for ${resolved.target.name} (not started — reply yes to send it to Taskmaster):\n\n${briefing || JSON.stringify(contractRaw)}`,
            timestamp: new Date().toISOString(),
            is_from_me: false,
            is_bot_message: true,
            idea: '',
          });
        } catch { /* best effort */ }
        return json(res, { ok: true, proposed: true, phase: 'briefing', briefingChars: briefing.length, projectId: resolved.target.id, projectName: resolved.target.name, revision });
      }
      // Briefing -> planning: Atlas hands over BOTH the briefing and the target
      // project. The target project is set here, BEFORE Taskmaster runs, so
      // Taskmaster sees only that one project + the briefing — no guessing.
      if ((pathname === '/api/task-mode/plan' || pathname === '/api/plan-mode/plan') && (req.method === 'POST' || req.method === 'PUT')) {
        if (getRouterState('task:mode') !== '1') return error(res, 'task mode is not on', 400);
        let briefing = '';
        let rawPid = '';
        let rawName = '';
        let contractRaw: any = undefined;
        try {
          const body = parseJson(await parseBody(req)) as {
            briefing?: string; project_id?: string; projectId?: string;
            project_name?: string; projectName?: string; project?: string;
            contract?: any; plan_contract?: any;
          };
          briefing = String(body?.briefing || '').trim();
          rawPid = String(body?.project_id || body?.projectId || '').trim();
          rawName = String(body?.project_name || body?.projectName || body?.project || '').trim();
          contractRaw = (body as any)?.contract !== undefined ? (body as any).contract : (body as any)?.plan_contract;
        } catch { /* no body */ }
        // Never fall back to the last proposed/active project — the plan call
        // must name its target explicitly or it is rejected.
        if (!rawPid && !rawName) {
          return error(res, 'project_id or project_name is required for the plan handoff (do not rely on the last proposed project)', 400);
        }
        const resolved = resolveHandoffTarget(rawPid, rawName);
        if (!resolved.target) return error(res, resolved.error || 'project not found', 400);
        const target = resolved.target;
        // Reuse the stored briefing ONLY when it was proposed for this exact
        // project. Never carry another project's briefing into this handoff.
        if (!briefing) {
          const storedBriefing = (getRouterState('task:briefing') || '').trim();
          const storedPid = (getRouterState('task:briefing_project_id') || getRouterState('task:proposed_project_id') || '').trim();
          if (storedBriefing && storedPid === target.id) briefing = storedBriefing;
        }
        if (!briefing && contractRaw === undefined && !String((target as any).plan_contract || '').trim()) {
          return error(res, `no briefing is bound to project ${target.id} — propose a briefing for this project first`, 400);
        }
        setActivePlan(target.id);
        setRouterState('task:project_id', target.id);
        setRouterState('task:briefing_project_id', target.id);
        if (briefing) setRouterState('task:briefing', briefing);
        // The target project owns its contract — never inherit a stale global
        // contract from an earlier proposal of a different project.
        if (contractRaw === undefined) {
          const targetContract = String((target as any).plan_contract || '').trim();
          if (targetContract) contractRaw = targetContract;
        }
        if (contractRaw !== undefined) {
          const pc = typeof contractRaw === 'string' ? contractRaw : JSON.stringify(contractRaw);
          updateProject(target.id, { plan_contract: pc } as any);
          setRouterState('task:contract', pc);
        }
        const revision = bumpBriefingRevision();
        setRouterState('task:phase', 'planning');
        setRouterState('task:plan_requested', '1');
        setRouterState('task:start_pending', '0');
        setRouterState('task:last_plan_sig', '');
        setRouterState('task:briefing_pending', '0');
        setRouterState('task:proposed_project_id', '');
        setRouterState('task:proposed_project_name', '');
        // Start Taskmaster now when this call is outside a chat turn; inside a
        // chat turn the post-reply consumer runs it after Atlas responds.
        kickTaskmasterPlanningIfIdle();
        return json(res, { ok: true, phase: 'planning', taskMode: true, projectId: target.id, projectName: target.name, briefingChars: briefing.length, revision });
      }
      if ((pathname === '/api/task-mode' || pathname === '/api/plan-mode') && req.method === 'GET') {
        return json(res, { ok: true, enabled: taskModeNow(), taskMode: taskModeNow(), phase: taskPhaseNow(), model: planModelNow(), execModel: planExecModelNow(), automated: true });
      }
      if ((pathname === '/api/task-mode' || pathname === '/api/plan-mode') && (req.method === 'POST' || req.method === 'PUT')) {
        const body = parseJson(await parseBody(req)) as { enabled?: boolean; toggle?: boolean };
        const cur = taskModeNow();
        const want = body.enabled !== undefined ? !!body.enabled : (body.toggle === true ? !cur : cur);
        // Explicit "start task mode" must ALWAYS start a fresh briefing, even
        // if task mode was left on from a previous run (stale phase=planning).
        if (want) enableTaskMode(); else if (cur) disableTaskMode();
        const enabled = taskModeNow();
        return json(res, { ok: true, enabled, planMode: enabled, taskMode: enabled, phase: taskPhaseNow(), model: planModelNow(), execModel: planExecModelNow(), automated: true });
      }
      // Dashboard / chat pill compatibility: POST /api/chat/plan {planMode} uses
      // the same task-mode toggle.
      if (pathname === '/api/chat/plan' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { planMode?: boolean };
        const cur = taskModeNow();
        const want = body.planMode !== undefined ? !!body.planMode : !cur;
        if (want !== cur) { if (want) enableTaskMode(); else disableTaskMode(); }
        const enabled = taskModeNow();
        return json(res, { ok: true, planMode: enabled, enabled, taskMode: enabled, phase: taskPhaseNow(), model: planModelNow(), execModel: planExecModelNow(), automated: true });
      }
      // Deep-research mode — parallel to plan mode (standalone door). GET state;
      // POST {enabled, query} or {query} starts a run; {enabled:false} clears a
      // finished/errored status.
      if (pathname === '/api/research-mode' && req.method === 'GET') {
        const st = getDeepResearchStatus();
        return json(res, { ok: true, enabled: st.running, ...st });
      }
      if (pathname === '/api/research-mode' && (req.method === 'POST' || req.method === 'PUT')) {
        const body = parseJson(await parseBody(req)) as { enabled?: boolean; query?: string };
        const query = String(body.query || '').trim();
        if (body.enabled === false && !query) {
          resetDeepResearchStatus();
          return json(res, { ok: true, enabled: false, ...getDeepResearchStatus() });
        }
        if (!query) return error(res, 'query required — POST {enabled:true, query:"..."}', 400);
        const r = startDeepResearch(query);
        if (!r.ok) return error(res, r.error || 'could not start deep research', 409);
        return json(res, { ok: true, enabled: true, ...getDeepResearchStatus() });
      }
      // Chat door: POST /api/chat/research {query}
      if (pathname === '/api/chat/research' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { query?: string; text?: string };
        const query = String(body.query || body.text || '').trim();
        if (!query) return error(res, 'query required', 400);
        const r = startDeepResearch(query);
        if (!r.ok) return error(res, r.error || 'could not start deep research', 409);
        return json(res, { ok: true, started: true, ...getDeepResearchStatus() });
      }
      if ((pathname === '/api/task-loop' || pathname === '/api/task-loop/status') && req.method === 'GET') {
        try { await refreshTaskmasterModelStatus(); } catch { /* best effort */ }
        return json(res, getEnrichedTaskLoopStatus());
      }
      if (pathname === '/api/task-loop' && (req.method === 'PUT' || req.method === 'POST')) {
        const body = parseJson(await parseBody(req)) as {
          enabled?: boolean; goal?: string; intervalMinutes?: number;
          projectId?: string | null; armedAt?: string | null;
          armAt?: string | null; inMinutes?: number; model?: string;
          workers?: number;
        };
        if (body.workers !== undefined) {
          const n = Number(body.workers);
          if (n !== 1 && n !== 2) return error(res, 'workers must be 1 or 2', 400);
          setRouterState('task-loop:workers', String(n));
        }
        if (body.projectId !== undefined) {
          const rawPid = typeof body.projectId === 'string' ? body.projectId.trim() : '';
          if (rawPid) {
            const pid = resolveProjectId(rawPid) || rawPid;
            if (!getProject(pid)) return error(res, 'project not found', 404);
            setActivePlan(pid);
          }
        }
        const active = getActivePlan();
        if (!active) return error(res, 'no active plan — load/switch a plan first', 400);
        const prevEnabled = !!active.loop_enabled;
        const intervalRaw = body.intervalMinutes !== undefined ? Number(body.intervalMinutes) : (Number(active.loop_interval) || 5);
        const intervalMinutes = Number.isFinite(intervalRaw)
          ? Math.min(1440, Math.max(1, Math.round(intervalRaw)))
          : 5;
        let armedAt = body.armedAt !== undefined ? body.armedAt : (body.armAt !== undefined ? body.armAt : active.loop_armed_at);
        if (body.inMinutes !== undefined && Number.isFinite(Number(body.inMinutes))) {
          armedAt = new Date(Date.now() + Math.max(0, Number(body.inMinutes)) * 60000).toISOString();
        }
        const enabled = body.enabled !== undefined ? !!body.enabled : (body.armedAt || body.armAt || body.inMinutes !== undefined ? true : prevEnabled);
        if (enabled) {
          const activeTasks = getWorkTasks().filter((t) => t.project_id === active.id);
          if (activeTasks.length > 0 && activeTasks.every((t) => ['completed', 'cancelled', 'review'].includes(t.status))) {
            return error(res, 'plan is complete — reopen or add tasks before starting the loop', 400);
          }
        }
        const goal = typeof body.goal === 'string' ? body.goal : (active.loop_prompt || active.description || '');
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : (active.loop_model || '');
        const armed = typeof armedAt === 'string' && armedAt.trim() ? armedAt.trim() : null;
        updateProjectDb(active.id, {
          loop_enabled: enabled ? 1 : 0,
          loop_prompt: goal,
          loop_interval: intervalMinutes,
          loop_model: model,
          loop_armed_at: armed,
        });
        if (!enabled) stopTaskLoop('disabled');
        else {
          if (getRouterState('task:mode') === '1') {
            setRouterState('task:phase', 'executing');
            setRouterState('task:start_pending', '0');
          }
          syncTaskLoopTask();
        }
        return json(res, {
          ok: true, enabled, goal, intervalMinutes, projectId: active.id,
          armedAt: armed, model, lastInjectedAt: active.loop_armed_at || null,
          status: getEnrichedTaskLoopStatus(),
        });
      }
      // ── Chamber (loaded plan) ───────────────────────────────────────────
      // The chamber is the single plan loaded into the task loop (active=1).
      // GET returns only that plan's OPEN tasks so the desktop voice task list
      // mirrors the chamber (empty when no plan is loaded). POST loads a plan
      // from the Plan tab d-pad / chat, disarmed until fired.
      if (pathname === '/api/chamber/tasks' && req.method === 'GET') {
        const active = getActivePlan();
        if (!active) return json(res, { ok: true, projectId: null, name: null, goal: '', loopEnabled: false, tasks: [] });
        const tasks = getWorkTasks()
          .filter((t) => t.project_id === active.id && t.status !== 'completed' && t.status !== 'cancelled' && t.status !== 'done')
          .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0)
            || String(a.created_at || '').localeCompare(String(b.created_at || '')))
          .map((t) => ({
            id: t.id, title: t.title, status: t.status, priority: t.priority,
            parent_id: t.parent_id || null, position: Number(t.position) || 0,
            created_at: t.created_at || '',
          }));
        return json(res, {
          ok: true,
          projectId: active.id,
          name: active.name,
          goal: (active.loop_prompt || active.description || '').trim(),
          loopEnabled: !!active.loop_enabled,
          tasks,
        });
      }
      if (pathname === '/api/chamber/load' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { projectId?: string };
        const rawPid = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
        if (!rawPid) return error(res, 'missing projectId', 400);
        const pid = resolveProjectId(rawPid) || rawPid;
        const project = getProject(pid);
        if (!project) return error(res, 'project not found', 404);
        setActivePlan(pid);
        stopTaskLoop('plan switched');
        const goal = (project.loop_prompt || project.description || '').trim();
        updateProjectDb(pid, { loop_prompt: goal, loop_enabled: 0, loop_armed_at: null });
        return json(res, { ok: true, projectId: pid, name: project.name, loaded: true });
      }
      if (pathname === '/api/alarms' && req.method === 'GET') {
        return json(res, { alarms: getUserAlarms(OWNER_JID) });
      }
      if (pathname === '/api/alarms' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as {
          label?: string; alarm_time?: string; alarm_date?: string;
          repeat_type?: string; repeat_days?: string; sound?: string;
        };
        if (!body.label || typeof body.label !== 'string') return error(res, 'label is required');
        if (!body.alarm_time || typeof body.alarm_time !== 'string') return error(res, 'alarm_time is required');
        const created = createAlarm(OWNER_JID, {
          label: body.label,
          alarm_time: body.alarm_time,
          alarm_date: body.alarm_date,
          repeat_type: body.repeat_type,
          repeat_days: body.repeat_days,
          sound: body.sound,
        });
        return json(res, { alarm: created }, 201);
      }
      const alarmIdMatch = pathname.match(/^\/api\/alarms\/(.+)$/);
      if (alarmIdMatch && req.method === 'PUT') {
        const id = alarmIdMatch[1];
        const body = parseJson(await parseBody(req)) as Partial<{
          label: string; alarm_time: string; alarm_date: string | null;
          repeat_type: string; repeat_days: string; enabled: boolean;
          snooze_until: string | null; sound: string;
        }>;
        const updates: Record<string, unknown> = {};
        if (typeof body.label === 'string') updates.label = body.label;
        if (typeof body.alarm_time === 'string') updates.alarm_time = body.alarm_time;
        if (body.alarm_date === null || typeof body.alarm_date === 'string') updates.alarm_date = body.alarm_date;
        if (typeof body.repeat_type === 'string') updates.repeat_type = body.repeat_type;
        if (typeof body.repeat_days === 'string') updates.repeat_days = body.repeat_days;
        if (typeof body.enabled === 'boolean') updates.enabled = body.enabled ? 1 : 0;
        if (body.snooze_until === null || typeof body.snooze_until === 'string') updates.snooze_until = body.snooze_until;
        if (typeof body.sound === 'string') updates.sound = body.sound;
        const updated = updateAlarm(id, updates);
        if (!updated) return error(res, 'Alarm not found', 404);
        return json(res, { alarm: updated });
      }
      if (alarmIdMatch && req.method === 'DELETE') {
        const id = alarmIdMatch[1];
        const ok = deleteAlarmDb(id);
        if (!ok) return error(res, 'Alarm not found', 404);
        return json(res, { ok: true });
      }
      if (pathname === '/api/timers' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ timers: [] }));
        return;
      }
      if (pathname === '/api/projects' && req.method === 'GET') {
        const projects = getProjectsByGroup(OWNER_JID);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects }));
        return;
      }
      if (pathname === '/api/projects' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            name: string; description?: string; status?: string;
            due_date?: string; project_code?: string;
          };
          if (!body.name || !body.name.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'name required' }));
            return;
          }
          const project = createProject({
            name: body.name.trim(),
            group_jid: OWNER_JID,
            description: body.description,
            status: body.status,
            due_date: body.due_date,
            project_code: body.project_code,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, project }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // ── Work tasks ──────────────────────────────────────────────────────
      // Revived (were 410-gated). The dashboard home "My Tasks" list, the
      // Quick Task modal, and the project Tasks kanban all use these. A task
      // with no project_id defaults to the permanent Personal project.
      if (pathname === '/api/work-tasks' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tasks: getWorkTasks() }));
        return;
      }
      if (pathname === '/api/work-tasks' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            title: string; description?: string; priority?: string;
            assigned_to?: string; due_date?: string; project_id?: string;
            parent_id?: string | null; test_command?: string; position?: number; tools?: string[];
          };
          if (!body.title || !body.title.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'title required' }));
            return;
          }
          const activeProject = readGoalHeartbeatConfig().projectId;
          const projectId = body.project_id || (activeProject && getProject(activeProject) ? activeProject : PERSONAL_PROJECT_ID);
          const parentId = typeof body.parent_id === 'string' && body.parent_id.trim() ? body.parent_id.trim() : null;
          if (parentId) {
            const parent = getWorkTask(parentId);
            if (!parent) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'parent task not found' }));
              return;
            }
            if ((parent.project_id || null) !== (projectId || null)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'parent task must be in the same project' }));
              return;
            }
          }
          const dod = normalizeDodBody(body as Record<string, any>);
          if (!dod.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: dod.error }));
            return;
          }
          const task = createWorkTask({
            title: body.title.trim(),
            description: body.description,
            priority: body.priority,
            assigned_to: body.assigned_to,
            created_by: OWNER_JID,
            due_date: body.due_date,
            project_id: projectId,
            parent_id: parentId,
            test_command: typeof body.test_command === 'string' ? body.test_command : undefined,
            definition_of_done: dod.value,
            position: typeof body.position === 'number' && Number.isFinite(body.position) ? body.position : undefined,
            tools: Array.isArray(body.tools) ? body.tools.map(String) : undefined,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, task }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      const workTaskMatch = pathname.match(/^\/api\/work-tasks\/([^/]+)$/);
      if (workTaskMatch) {
        const tid = decodeURIComponent(workTaskMatch[1]);
        if (req.method === 'PUT' || req.method === 'PATCH') {
          try {
            const body = parseJson(await parseBody(req)) as Record<string, any>;
            const dod = normalizeDodBody(body);
            if (!dod.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: dod.error }));
              return;
            }
            if (dod.value !== undefined) body.definition_of_done = dod.value;
            delete body.definitionOfDone;
            if (typeof body.status === 'string') body.status = normalizeTaskStatus(body.status);
            if (body.status === 'completed') {
              const current = getWorkTask(tid);
              if (!current) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'task not found' }));
                return;
              }
              const gate = verifyTaskCompletion(
                body.definition_of_done !== undefined ? { ...current, definition_of_done: body.definition_of_done } : current,
                typeof body.test_command === 'string' ? body.test_command : undefined,
              );
              if (!gate.ok) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: gate.error }));
                return;
              }
            }
            const task = updateWorkTask(tid, body);
            if (!task) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'task not found' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, task }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
        if (req.method === 'DELETE') {
          const ok = deleteWorkTaskDb(tid);
          res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok }));
          return;
        }
      }

      // ── Project-scoped work tasks ───────────────────────────────────────
      // /api/projects/:id/tasks — list a project's tasks. /api/projects/:id/
      // tasks/:tid — update (assign) or delete a task in that project. The
      // project Tasks kanban (renderProjectWorkTasks) + assign/delete handlers
      // use these.
      const projTasksListMatch = pathname.match(/^\/api\/projects\/([^/]+)\/tasks$/);
      if (projTasksListMatch && req.method === 'POST') {
        // Create a project task (the dashboard's add-task button already POSTs
        // here; without this handler it 404'd). Accepts parent_id for subtasks.
        try {
          const pid = decodeURIComponent(projTasksListMatch[1]);
          if (!getProject(pid)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'project not found' }));
            return;
          }
          const body = parseJson(await parseBody(req)) as Record<string, any>;
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          if (!title) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'title required' }));
            return;
          }
          const parentId = typeof body.parent_id === 'string' && body.parent_id.trim() ? body.parent_id.trim() : null;
          if (parentId) {
            const parent = getWorkTask(parentId);
            if (!parent) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'parent task not found' }));
              return;
            }
            if (parent.project_id !== pid) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'parent task must be in the same project' }));
              return;
            }
          }
          const dod = normalizeDodBody(body);
          if (!dod.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: dod.error }));
            return;
          }
          const task = createWorkTask({
            title,
            description: typeof body.description === 'string' ? body.description : '',
            notes: typeof body.notes === 'string' ? body.notes : '',
            priority: typeof body.priority === 'string' ? body.priority : 'medium',
            assigned_to: typeof body.assigned_to === 'string' ? body.assigned_to : undefined,
            created_by: typeof body.created_by === 'string' && body.created_by ? body.created_by : OWNER_JID,
            due_date: typeof body.due_date === 'string' && body.due_date ? body.due_date : undefined,
            project_id: pid,
            parent_id: parentId,
            test_command: typeof body.test_command === 'string' && body.test_command.trim() ? body.test_command.trim() : undefined,
            definition_of_done: dod.value,
            position: typeof body.position === 'number' && Number.isFinite(body.position) ? body.position : undefined,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, task }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      if (projTasksListMatch && req.method === 'GET') {
        const pid = decodeURIComponent(projTasksListMatch[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tasks: getWorkTasks().filter((t) => t.project_id === pid) }));
        return;
      }
      const projTaskMatch = pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)$/);
      if (projTaskMatch) {
        const tid = decodeURIComponent(projTaskMatch[2]);
        if (req.method === 'PUT' || req.method === 'PATCH') {
          try {
            const body = parseJson(await parseBody(req)) as Record<string, any>;
            const dod = normalizeDodBody(body);
            if (!dod.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: dod.error }));
              return;
            }
            if (dod.value !== undefined) body.definition_of_done = dod.value;
            delete body.definitionOfDone;
            if (body.parent_id !== undefined) {
              const pv = typeof body.parent_id === 'string' ? body.parent_id.trim() : '';
              if (pv) {
                if (pv === tid) {
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'task cannot be its own parent' }));
                  return;
                }
                const parent = getWorkTask(pv);
                const current = getWorkTask(tid);
                const proj = body.project_id !== undefined ? body.project_id : current?.project_id;
                if (!parent) {
                  res.writeHead(404, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'parent task not found' }));
                  return;
                }
                if ((parent.project_id || null) !== (proj || null)) {
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'parent task must be in the same project' }));
                  return;
                }
              }
            }
            if (typeof body.status === 'string') body.status = normalizeTaskStatus(body.status);
            if (body.status === 'completed') {
              const current = getWorkTask(tid);
              if (!current) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'task not found' }));
                return;
              }
              const gate = verifyTaskCompletion(
                body.definition_of_done !== undefined ? { ...current, definition_of_done: body.definition_of_done } : current,
                typeof body.test_command === 'string' ? body.test_command : undefined,
              );
              if (!gate.ok) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: gate.error }));
                return;
              }
            }
            const task = updateWorkTask(tid, body);
            if (!task) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'task not found' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, task }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
        if (req.method === 'DELETE') {
          const ok = deleteWorkTaskDb(tid);
          res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok }));
          return;
        }
      }

      // /api/projects/:id — project detail (dashboard openProject), update, delete.
      // Without GET the dashboard's project view 404s → "Failed to load project".
      const projectDetailMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectDetailMatch) {
        const pid = decodeURIComponent(projectDetailMatch[1]);
        if (req.method === 'GET') {
          const project = getProject(pid);
          if (!project) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'project not found' }));
            return;
          }
          // Aggregate the sub-collections the dockbox projects tab expects on
          // the detail object (deliverables, blockers, priorities, timesheet +
          // summary). Without these the home view's deliverable/blocker/time
          // panes render as empty "blanks" even though the rows exist. Each is
          // defensive — a missing table / query error on one sub-collection must
          // not 500 the whole detail (the base project still renders).
          const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
          const detail = {
            ...project,
            deliverables: safe(() => getProjectDeliverables(pid), []),
            blockers: safe(() => getProjectBlockers(pid), []),
            priorities: safe(() => getProjectPriorities(pid), []),
            timesheet: safe(() => getTimesheetEntries(pid), []),
            timesheet_summary: safe(() => getTimesheetSummary(pid), { total_hours: 0, by_user: [] }),
            // Work tasks for this project — without these the project Tasks tab
            // (renderProjectWorkTasks) always renders empty.
            tasks: safe(() => getWorkTasks().filter((t) => t.project_id === pid), []),
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(detail));
          return;
        }
        if (req.method === 'PUT' || req.method === 'PATCH') {
          try {
            const body = parseJson(await parseBody(req)) as Record<string, any>;
            const project = updateProject(pid, body);
            if (!project) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'project not found' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, project }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
        if (req.method === 'DELETE') {
          if (pid === PERSONAL_PROJECT_ID) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Personal project cannot be deleted' }));
            return;
          }
          const ok = deleteProject(pid);
          res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok }));
          return;
        }
      }
      if (pathname === '/api/chats/discovered' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ chats: [] }));
        return;
      }
      if (pathname === '/api/calendar-token' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: '' }));
        return;
      }
      if (pathname === '/api/calendar-token' && req.method === 'PUT') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/api/calendar/events' && req.method === 'GET') {
        const events = listCalendarEvents({
          start: params.get('start') || undefined,
          end: params.get('end') || undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events }));
        return;
      }
      if (pathname === '/api/calendar/events' && req.method === 'POST') {
        try {
          const body = parseJson(await parseBody(req)) as {
            title: string; start_time: string; end_time?: string;
            all_day?: boolean; location?: string; description?: string; color?: string;
          };
          if (!body.title || !body.start_time) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'title and start_time required' }));
            return;
          }
          const id = createCalendarEvent({
            title: body.title,
            start_time: body.start_time,
            end_time: body.end_time,
            all_day: body.all_day,
            location: body.location,
            description: body.description,
            color: body.color,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, id }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      const calEventMatch = pathname.match(/^\/api\/calendar\/events\/([^/]+)$/);
      if (calEventMatch) {
        const eventId = decodeURIComponent(calEventMatch[1]);
        if (req.method === 'PUT') {
          try {
            const body = parseJson(await parseBody(req)) as {
              title?: string; start_time?: string; end_time?: string;
              all_day?: boolean; location?: string; description?: string; color?: string;
            };
            updateCalendarEvent(eventId, {
              ...body,
              all_day: body.all_day !== undefined ? (body.all_day ? 1 : 0) : undefined,
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
        if (req.method === 'DELETE') {
          try {
            deleteCalendarEvent(eventId);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          } catch (err: any) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
      }
      if (pathname === '/api/calendar/import' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname.startsWith('/api/calendar/export') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/calendar' });
        res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
        return;
      }
      // Ideas: sub-workspaces under a group folder. Stored as subdirectories of
      // WORKSPACE_ROOT. Empty list is fine for the single-user Warden default.
      const ideasMatch = pathname.match(/^\/api\/groups\/([^/]+)\/ideas$/);
      if (ideasMatch && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ideas: [] }));
        return;
      }
      if (ideasMatch && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as { name?: string };
        if (!body.name) return error(res, 'name required');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: body.name }));
        return;
      }
      const ideaDeleteMatch = pathname.match(/^\/api\/groups\/([^/]+)\/ideas\/([^/]+)$/);
      if (ideaDeleteMatch && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/api/health') return handleHealth(res);

      // ------- MCP servers CRUD -------
      if (pathname === '/api/mcp-servers' && req.method === 'GET') {
        return json(res, { servers: loadMcpServers() });
      }
      if (pathname === '/api/mcp-servers' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as any;
        const name = String(body?.name ?? '').trim();
        const command = String(body?.command ?? '').trim();
        if (!name || !/^[a-z0-9._-]+$/i.test(name)) {
          return error(res, 'invalid name (a-z 0-9 . _ - only)');
        }
        if (!command) return error(res, 'command is required');
        try {
          addMcpServer({
            name,
            command,
            args: Array.isArray(body?.args) ? body.args.map(String) : [],
            env: body?.env && typeof body.env === 'object' ? body.env : undefined,
            transport: 'stdio',
            enabled: body?.enabled === false ? false : true,
            description:
              typeof body?.description === 'string' ? body.description : undefined,
          });
          return json(res, { ok: true });
        } catch (e: any) {
          return error(res, String(e?.message ?? e));
        }
      }
      const mcpItemMatch = pathname.match(/^\/api\/mcp-servers\/([^/]+)$/);
      if (mcpItemMatch) {
        const name = decodeURIComponent(mcpItemMatch[1]);
        if (req.method === 'DELETE') {
          removeMcpServer(name);
          return json(res, { ok: true });
        }
        if (req.method === 'PATCH') {
          const body = parseJson(await parseBody(req)) as any;
          if (typeof body?.enabled !== 'boolean') {
            return error(res, 'enabled (boolean) required');
          }
          try {
            setMcpServerEnabled(name, body.enabled);
            return json(res, { ok: true });
          } catch (e: any) {
            return error(res, String(e?.message ?? e), 404);
          }
        }
      }

      // ------- Skills mutations (data/skills/<name>/SKILL.md) -------
      if (pathname === '/api/skills' && req.method === 'POST') {
        const body = parseJson(await parseBody(req)) as any;
        const skillName = String(body?.name ?? '').trim();
        const skillDesc = String(body?.description ?? '').trim();
        if (!skillName || !/^[a-z0-9-]+$/i.test(skillName)) {
          return error(res, 'invalid name (a-z 0-9 - only)');
        }
        if (!skillDesc) return error(res, 'description is required');
        const skillDir = path.resolve(
          process.cwd(),
          'data',
          'skills',
          skillName,
        );
        const skillPath = path.join(skillDir, 'SKILL.md');
        if (fs.existsSync(skillPath)) return error(res, 'skill already exists', 409);
        const instr = String(body?.instructions ?? '').trim();
        const whenToUse = String(body?.when_to_use ?? '').trim();
        const example = String(body?.example_prompt ?? '').trim();
        fs.mkdirSync(skillDir, { recursive: true });
        const frontmatter = [
          '---',
          `name: ${skillName}`,
          `description: ${JSON.stringify(skillDesc)}`,
          '---',
        ].join('\n');
        const parts: string[] = [];
        if (whenToUse) parts.push('## When to use', '', whenToUse, '');
        if (instr) parts.push('## Instructions', '', instr, '');
        if (example)
          parts.push(
            '## Example prompt',
            '',
            '> ' + example.replace(/\n/g, '\n> '),
            '',
          );
        const bodyMd =
          parts.length > 0
            ? parts.join('\n')
            : `# ${skillName}\n\n${skillDesc}\n`;
        fs.writeFileSync(skillPath, `${frontmatter}\n\n${bodyMd}`, 'utf8');
        return json(res, { ok: true, path: skillPath });
      }
      const skillItemMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
      if (skillItemMatch && req.method === 'DELETE') {
        const skillName = decodeURIComponent(skillItemMatch[1]);
        if (!/^[a-z0-9-]+$/i.test(skillName)) return error(res, 'invalid name');
        const skillDir = path.resolve(
          process.cwd(),
          'data',
          'skills',
          skillName,
        );
        const skillPath = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillPath)) {
          return error(res, 'skill not found', 404);
        }
        fs.unlinkSync(skillPath);
        try {
          fs.rmdirSync(skillDir);
        } catch {
          // dir wasn't empty; leave it
        }
        return json(res, { ok: true });
      }
      if (skillItemMatch && req.method === 'PATCH') {
        const skillName = decodeURIComponent(skillItemMatch[1]);
        if (!/^[a-z0-9-]+$/i.test(skillName)) return error(res, 'invalid name');
        const body = parseJson(await parseBody(req)) as any;
        if (typeof body?.enabled !== 'boolean') {
          return error(res, 'enabled (boolean) required');
        }
        const skillPath = path.resolve(process.cwd(), 'data', 'skills', skillName, 'SKILL.md');
        if (!fs.existsSync(skillPath)) return error(res, 'not found', 404);
        let raw = fs.readFileSync(skillPath, 'utf8');
        // Toggle a `disabled: true` line inside the YAML frontmatter block;
        // the agent-runner's loadSkills skips skills carrying that flag.
        raw = raw.replace(/^disabled:\s*(true|false)\s*\n/m, '');
        if (!body.enabled) {
          raw = raw.replace(/^---\s*\n/, '---\ndisabled: true\n');
        }
        fs.writeFileSync(skillPath, raw, 'utf8');
        return json(res, { ok: true, enabled: body.enabled });
      }

      if (pathname === '/api/skills') return handleSkills(res);
      if (pathname.startsWith('/api/email'))
        return await handleEmail(req, res, pathname, params);
      if (pathname.startsWith('/api/oauth'))
        return await handleOAuth(req, res, pathname, params);

      // --- Admin/user route trees dropped (single-user Warden) ---
      // /api/admin/* and /api/users/:id/* return 410 Gone via the early check above.
      if (pathname === '/api/voice' && req.method === 'POST')
        return await handleVoice(req, res);
      if (pathname === '/api/voice/level' || pathname === '/api/voice/listen' || pathname === '/api/voice/state' || pathname === '/api/voice/wake')
        return await handleVoiceLevelRequest(req, res, pathname);
      if (pathname.startsWith('/api/agent/sessions'))
        return await handleAgentSessions(req, res, pathname);
      if (pathname === '/api/chat/interrupt' && req.method === 'POST')
        return await handleChatInterrupt(req, res);

      // Local file preview — serves group files at /preview/{groupFolder}/path
      // so relative asset URLs (css/style.css, images/) resolve correctly in iframes
      if (pathname.startsWith('/preview/')) {
        const rel = decodeURIComponent(pathname.slice('/preview/'.length));
        if (rel.includes('..')) { error(res, 'Forbidden', 403); return; }
        const full = path.resolve(GROUPS_DIR, rel);
        if (!full.startsWith(GROUPS_DIR)) { error(res, 'Forbidden', 403); return; }
        if (!fs.existsSync(full)) { res.writeHead(404); res.end('Not found'); return; }
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          // Try index.html inside the directory
          const idx = path.join(full, 'index.html');
          if (fs.existsSync(idx)) {
            const ext = '.html';
            const mime = MIME[ext] || 'text/html';
            res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'Pragma': 'no-cache', 'X-Frame-Options': 'ALLOWALL' });
            fs.createReadStream(idx).pipe(res);
            return;
          }
          res.writeHead(404); res.end('Not found'); return;
        }
        const ext = path.extname(full).toLowerCase();
        const mime = MIME[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0', 'Pragma': 'no-cache', 'X-Frame-Options': 'ALLOWALL' });
        fs.createReadStream(full).pipe(res);
        return;
      }

      // Static files
      serveStatic(res, pathname);
    } catch (err: any) {
      logger.error({ err, url: req.url }, 'Dashboard request error');
      error(res, 'Internal error', 500);
    }
  });

  // Reject retired split-pane WebSocket paths; let real terminal upgrades pass
  // through to the listeners below.
  server.on('upgrade', (req, socket) => {
    try {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (pathname === '/api/terminal' || pathname === '/api/opencode/pty') return;
      if (/^\/terminal\/[^/]+\/ws$/.test(pathname) || /^\/ws\/vnc\/[^/]+$/.test(pathname)) {
        socket.write('HTTP/1.1 410 Gone\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  // --- /api/terminal WebSocket: attaches to shared warden-shell tmux session ---
  // The dashboard terminal attaches to the SAME `warden-shell` tmux session
  // that the agent's Bash tool runs commands in (see execRequestHandler in
  // agent-spawn.ts). The user sees what Warden is doing in real-time and can
  // type commands themselves. `tmux new-session -A` creates the session if it
  // doesn't exist, or attaches to it if it does — so multiple dashboard tabs
  // all share the same live shell.
  const terminalWss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/api/terminal') return;
    if (!nodePtyIsAvailable()) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    terminalWss.handleUpgrade(req, socket, head, (ws) => {
      terminalWss.emit('connection', ws, req);
    });
  });

  // --- /api/opencode/pty: one persistent opencode TUI session ---
  const opencodeWss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/api/opencode/pty') return;
    opencodeWss.handleUpgrade(req, socket, head, (ws) => opencodeWss.emit('connection', ws, req));
  });
  opencodeWss.on('connection', (ws: any) => {
    opencodePtyState.clients.add(ws);
    try {
      if (opencodePtyState.buf.length) {
        ws.send(JSON.stringify({ type: 'output', data: opencodePtyState.buf.toString('base64') }));
      }
      ensureOpencodePty();
    } catch {
      /* spawn failure surfaces on next prompt */
    }
    ws.on('message', (raw: Buffer) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      try {
        if (msg?.type === 'input' && typeof msg.data === 'string') {
          ensureOpencodePty().write(Buffer.from(msg.data, 'base64').toString('utf8'));
        } else if (msg?.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          ensureOpencodePty().resize(msg.cols | 0, msg.rows | 0);
        }
      } catch {
        /* pty dead */
      }
    });
    const drop = () => opencodePtyState.clients.delete(ws);
    ws.on('close', drop);
    ws.on('error', drop);
  });

  terminalWss.on('connection', (ws: WebSocket) => {
    let session: PtySession | null = null;
    try {
      session = spawnPty({
        cols: 80,
        rows: 24,
        command: 'tmux',
        args: ['new-session', '-A', '-s', 'warden-shell', '-x', '200', '-y', '50', '/bin/bash'],
      });
    } catch (err: any) {
      logger.warn({ err: err?.message }, '/api/terminal: pty spawn failed');
      try { ws.close(1011, 'pty spawn failed'); } catch {}
      return;
    }

    const sendOutput = (data: Buffer) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'output', data: data.toString('base64') }));
      } catch { /* client gone */ }
    };
    session.onOutput(sendOutput);

    ws.on('message', (raw: Buffer) => {
      if (!session) return;
      let msg: any;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg?.type === 'input' && typeof msg.data === 'string') {
        try {
          session.write(Buffer.from(msg.data, 'base64').toString('utf8'));
        } catch { /* pty dead */ }
      } else if (msg?.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        try { session.resize(msg.cols | 0, msg.rows | 0); } catch { /* ignore */ }
      }
    });

    ws.on('close', () => {
      try { session?.kill(); } catch { /* ignore */ }
      session = null;
    });
    ws.on('error', () => {
      try { session?.kill(); } catch { /* ignore */ }
      session = null;
    });
  });

  const bindHost = process.env.BIND_HOST || '0.0.0.0';
  server.listen(STATUS_PORT, bindHost, () => {
    logger.info({ port: STATUS_PORT, host: bindHost }, 'Warden Dashboard started');
    try { ensureHeartbeatTask(); } catch (e) { logger.warn({ err: e }, 'Heartbeat seed failed'); }
    try { ensureTaskLoopTask(); } catch (e) { logger.warn({ err: e }, 'Task loop seed failed'); }
    try { initMobile(); } catch (e) { logger.warn({ err: e }, 'mobile init failed'); }
  });

  // ── Cloud-bot gateway ────────────────────────────────────────────────────
  // tailscale serve proxies from 127.0.0.1, so mounting the MAIN port on the
  // tailnet would make every `isLocal()` guard pass for remote callers and hand
  // them /api/settings, /api/sudo, bot key retrieval, etc. This second listener
  // serves ONLY the bot-facing contract and 404s everything else; management
  // stays on the main port, which is never mounted on the tailnet.
  // BC-AI: loopback OpenAI surface answered by Warden chat (sender BC-AI).
  if (process.env.WARDEN_DISABLE_BCAI !== '1') {
    try { startBcaiBridge(); } catch { /* optional */ }
  }

  const BOT_GATEWAY_PORT = Number(process.env.CLOUD_BOT_GATEWAY_PORT || 3201);
  const BOT_PATHS = new Set([
    '/api/cloudbot/docs',
    '/api/cloudbot/enroll',
    '/api/cloudbot/handshake',
    '/api/cloudbot/register',
    '/api/cloudbot/message',
    '/api/cloudbot/inbox',
  ]);
  const botServer = http.createServer((req, res) => {
    const pathname = (req.url || '').split('?')[0];
    if (!BOT_PATHS.has(pathname)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    handleCloudbotRequest(req, res, pathname, (r) => parseBody(r)).catch((err) => {
      logger.warn({ err }, 'cloud-bot gateway request failed');
      try { res.writeHead(500); res.end(); } catch { /* gone */ }
    });
  });
  botServer.listen(BOT_GATEWAY_PORT, '127.0.0.1', () => {
    logger.info({ port: BOT_GATEWAY_PORT }, 'cloud-bot gateway listening (127.0.0.1 only)');
  });

  // Hourly cleanup of expired user sessions removed (multi-user session table gone).

  setInterval(() => {
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const dueTasks = getDueUserTasks(hhmm);
    for (const task of dueTasks) {
      markTaskRun(task.id);
      // Push browser notification
      pushNotification(task.user_id, {
        type: 'task',
        message: task.action,
        taskId: task.id,
      });
      // Send to chat if chat_notifications enabled
      if (task.chat_notifications && task.allowed_sessions.length > 0) {
        const jid = task.allowed_sessions[0];
        const msgContent = `Reminder: ${task.action}`;
        deps.storeMessage({
          id: `utask-msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
          chat_jid: jid,
          sender: 'system',
          sender_name: task.user_name,
          content: msgContent,
          timestamp: new Date().toISOString(),
          is_from_me: true,
          is_bot_message: false,
        });
        // Relay to the actual channel (Telegram, WhatsApp, etc.)
        if (!jid.startsWith('web:')) {
          deps.sendChannelMessage(jid, msgContent).catch((err: any) => {
            logger.warn({ err, jid }, 'Failed to send user task reminder to channel');
          });
        }
      }
      logger.info(
        { taskId: task.id, userId: task.user_id, action: task.action },
        'User task fired',
      );
    }

    // Check alarms
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const currentDay = days[now.getDay()];
    const currentDate = now.toISOString().slice(0, 10);
    const dueAlarms = getDueAlarms(hhmm, currentDay, currentDate);
    for (const alarm of dueAlarms) {
      markAlarmFired(alarm.id);
      if (alarm.repeat_type === 'once') {
        disableOneTimeAlarm(alarm.id);
      }
      pushNotification(alarm.user_id, {
        type: 'alarm',
        message: alarm.label,
        taskId: alarm.id,
      });
      // The Pi is headless — no desktop, no notify-send, no notification center.
      // Fire the alarm DIRECTLY into chat as a visible bot message (the same
      // path reminders use in task-scheduler.ts) so the voice app speaks it.
      // is_bot_message=true + idea='' → shown in the chat view but never routed
      // to the seat (getNewMessages/getMessagesSince filter
      // is_bot_message=0), so there's no model reply, no duplicate, no latency —
      // the user hears the alarm label the moment it's due.
      try {
        deps.storeMessage({
          id: `alarm-${alarm.id}-${Date.now()}`,
          chat_jid: OWNER_JID,
          sender: 'automation',
          sender_name: '⏰ Alarm',
          content: `⏰ ${alarm.label}`,
          timestamp: new Date().toISOString(),
          is_from_me: false,
          is_bot_message: true,
          idea: '',
        });
      } catch (err: any) {
        logger.warn({ alarmId: alarm.id, err }, 'Failed to store alarm chat message');
      }
      logger.info({ alarmId: alarm.id, userId: alarm.user_id, label: alarm.label }, 'Alarm fired into chat');
    }
  }, 30000);
}

// Lazy-initialized agent session store
let _agentSessionStore: AgentSessionStore | null = null;
function getAgentSessionStore(): AgentSessionStore {
    if (!_agentSessionStore) {
        _agentSessionStore = new AgentSessionStore(getDb());
    }
    return _agentSessionStore;
}

async function handleChatInterrupt(
    _req: http.IncomingMessage,
    res: http.ServerResponse
): Promise<void> {
    // Legacy filesystem IPC interrupt route removed. 410 Gone.
    res.writeHead(410, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'chat interrupt IPC removed' }));
}

async function handleAgentSessions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
): Promise<void> {
    const store = getAgentSessionStore();
    const seg = pathname.replace(/^\/api\/agent\/sessions\/?/, '');

    // GET /api/agent/sessions?jid=...&limit= — list sessions
    if (!seg && req.method === 'GET') {
        const purl = new URL(req.url!, `http://${req.headers.host || 'localhost'}`);
        const jid = purl.searchParams.get('jid') || '';
        const limit = parseInt(purl.searchParams.get('limit') || '20', 10);
        const offset = parseInt(purl.searchParams.get('offset') || '0', 10);
        return json(res, store.listSessions(jid, limit, offset));
    }

    // POST /api/agent/sessions/search — FTS5 search
    if (seg === 'search' && req.method === 'POST') {
        const { jid, query, limit } = parseJson(await parseBody(req)) as any;
        if (!query) return error(res, 'query is required', 400);
        let results;
        if (jid) {
            results = store.searchMessages(jid, query, limit || 20);
        } else {
            results = store.searchAllSessions(query, limit || 20);
        }
        return json(res, results);
    }

    // GET /api/agent/sessions/:id/export
    if (seg.endsWith('/export') && req.method === 'GET') {
        const sessionId = seg.replace(/\/export$/, '');
        const session = store.getSession(sessionId);
        if (!session) return error(res, 'Session not found', 404);
        const messages = store.getMessages(sessionId, 10000);
        return json(res, { session, messages });
    }

    // GET /api/agent/sessions/:id
    if (seg && req.method === 'GET') {
        const session = store.getSession(seg);
        if (!session) return error(res, 'Session not found', 404);
        const messages = store.getMessages(seg);
        return json(res, { session, messages });
    }

    return error(res, 'Not found', 404);
}
