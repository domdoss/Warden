import { spawn, spawnSync, execSync, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentInput, AgentOutput } from './types.js';
import { logger } from './logger.js';
import { getRouterState } from './db.js';
import { isOpencodeRunner, runOpencodeTurn } from './opencode-runner.js';

// IPC input directory — matches the agent runner's IPC_DIR/input path
const IPC_INPUT_DIR = path.join(
  process.env.WARDEN_IPC_DIR || path.join(os.tmpdir(), 'warden-ipc'),
  'input',
);

const DEFAULT_EXECUTABLE = 'node';
// Absolute so the agent-runner child can be spawned with cwd = WORKSPACE_ROOT
// (the data dir). A relative path would resolve against the CHILD's cwd (~/warden)
// and miss the agent-runner, which lives in the repo's dist/agent-runner/. Uses
// process.cwd() (the host's WorkingDirectory = repo root, same convention as
// PROJECT_ROOT in config.ts) — not __dirname, which is undefined under ESM.
const DEFAULT_EXECUTABLE_ARGS = [path.resolve(process.cwd(), 'dist', 'agent-runner', 'index.js')];

// Config home for the agent-runner child: the REPO's data dir, never the
// workspace. The workspace (~/Warden) is for document output only. The runner
// used to resolve data/mcp-servers.json and data/skills against its cwd
// (= WORKSPACE_ROOT), so a second copy of each lived there and drifted from
// the repo's — servers and skills the user installed in /opt never reached
// the agent (2026-09-19: defaults pointed at servers the runner couldn't
// even see). One canonical copy, in the repo.
const RUNNER_CONFIG_ENV = {
  MCP_SERVERS_CONFIG: path.resolve(process.cwd(), 'data', 'mcp-servers.json'),
  SKILLS_DIR: path.resolve(process.cwd(), 'data', 'skills'),
};

// Per-spawn secret proving the child was spawned by the Warden host. The
// agent-runner consumes and deletes it before running tools, so a tool-spawned
// subprocess does not inherit it. Anything else invoking the runner directly
// (benchmark adapters, scripts) has no token and is refused at startup.
function runnerSpawnEnv(workspaceRoot: string, timeoutMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...RUNNER_CONFIG_ENV,
    WORKSPACE_ROOT: workspaceRoot,
    AGENT_TIMEOUT: String(timeoutMs),
    WARDEN_SPAWN_TOKEN: randomUUID(),
  };
}

export type CallbackHandler = (args: any) => Promise<any>;
export type CallbackMap = Record<string, CallbackHandler>;

let pushActivityLineFn: ((userId: string, line: string, chatJid: string) => void) | null = null;
export function setActivityPublisher(fn: (userId: string, line: string, chatJid: string) => void): void {
  pushActivityLineFn = fn;
}

let pushStreamFn: ((userId: string, text: string, chatJid: string) => void) | null = null;
export function setStreamPublisher(fn: (userId: string, text: string, chatJid: string) => void): void {
  pushStreamFn = fn;
}

export type AgentRunInput = AgentInput & {
  executable?: string;
  executableArgs?: string[];
  callbacks?: CallbackMap;
  /** When set (e.g. 'sentry'), runSubAgentBackground spawns the named sub-agent
   *  directly instead of the seat. */
  agent?: string;
  chatJid?: string;
  groupFolder?: string;
  isMain?: boolean;
  /** Host attempt ID for standalone task-loop workers (loop-xxxx). */
  taskLoopAttemptId?: string;
};

/**
 * Spawn a background sub-agent (e.g. Sentry, the security scanner) in a
 * FRESH child process with its OWN self-contained CALLBACK pump — it does NOT
 * touch the global `agentState`/persistent seat child, so it runs
 * alongside the main loop without clashing. Fire-and-forget: the host does not
 * await it; the child runs the sub-agent, its tool calls are handled by
 * `input.callbacks`, and it exits when done. User-facing output goes via its
 * own send_message callback.
 */
export function runSubAgentBackground(input: AgentRunInput): void {
  const exe = input.executable ?? DEFAULT_EXECUTABLE;
  const exeArgs = input.executableArgs ?? DEFAULT_EXECUTABLE_ARGS;
  const env = runnerSpawnEnv(input.workspaceRoot, input.timeoutMs);
  // Run the agent in WORKSPACE_ROOT (the data dir), NOT the host's WorkingDirectory
  // (the code/repo dir). The agent's file tools resolve relative paths against
  // process.cwd(); without this the child inherits the repo cwd and writes
  // MEMORY.md / notes / uploads into the code tree where the seat never
  // reads them — so conversational remembrances (Atlas appending to MEMORY.md)
  // silently vanished. Cwd-ing to WORKSPACE_ROOT keeps all agent data writes in
  // ~/warden, matching what the seat loads each turn.
  const child = spawn(exe, exeArgs, { env, cwd: input.workspaceRoot, stdio: ['pipe', 'pipe', 'pipe'] });
  const callbacks = input.callbacks ?? {};
  const agentName = input.agent;
  if (!agentName) throw new Error('runSubAgentBackground: agent is required');

  let stdoutBuf = '';
  let insideCallback = false;
  let callbackLines: string[] = [];

  const writeResp = (payload: any) => {
    try {
      child.stdin.write('CALLBACK_RESPONSE_START\n');
      child.stdin.write(JSON.stringify(payload) + '\n');
      child.stdin.write('CALLBACK_RESPONSE_END\n');
    } catch { /* child gone */ }
  };

  const handleCb = async (raw: string) => {
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { writeResp({ error: 'bad callback JSON' }); return; }
    const tool = parsed.tool;
    const handler = callbacks[tool];
    if (!handler) { writeResp({ id: parsed.id, error: `no handler for tool: ${tool}` }); return; }
    try {
      const r = await handler(parsed.args);
      writeResp({ ...(r || {}), id: parsed.id });
    } catch (err: any) {
      writeResp({ id: parsed.id, ok: false, error: err?.message ?? String(err) });
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString();
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (insideCallback) {
        if (line === 'CALLBACK_END') {
          insideCallback = false;
          void handleCb(callbackLines.join('\n'));
          callbackLines = [];
          continue;
        }
        callbackLines.push(line);
        continue;
      }
      if (line === 'CALLBACK_START') { insideCallback = true; callbackLines = []; continue; }
      // Live status from the background agent → surface in the dashboard's
      // progress bar (shared with the seat's, but labeled by phase).
      if (line.startsWith('---WARDEN_STATUS---')) {
        try {
          const e = JSON.parse(line.slice('---WARDEN_STATUS---'.length).trim());
          if (e.label && e.label !== lastProgressLabel) {
            lastProgressLabel = e.label;
            pushProgress({ ts: e.ts || Date.now(), kind: 'status', phase: e.phase || agentName, label: e.label, jobs: 0 });
          }
        } catch { /* malformed */ }
        continue;
      }
      // OUTPUT_START/END and other stdout lines are ignored (fire-and-forget;
      // the agent's user-facing output went out via send_message callbacks).
    }
  });
  child.stderr.on('data', (c: Buffer) => {
    const t = c.toString().trim();
    if (t) logger.info(`bg-agent[${agentName}]: ${t.slice(0, 300)}`);
  });
  child.on('exit', (code, signal) => {
    logger.info({ agent: agentName, code, signal }, `bg-agent[${agentName}]: exited`);
  });
  child.on('error', (err) => {
    logger.warn({ err, agent: agentName }, `bg-agent[${agentName}]: spawn error`);
  });

  // ctx comes from SETTINGS, in the payload, per spawn. It used to travel only
  // as an inherited environment variable, and this payload — the one every
  // background atlas job is spawned with — carried no ctx at all, so the child
  // fell through to "no override" and Ollama picked its own window: atlas ran
  // at 32k while `local:atlas_ctx` said 65536, and the mismatch relaunched the
  // same model at a second context size (2026-09-18). The value the user saved
  // is read here and handed over explicitly.
  const agentCtx = (getRouterState(`local:${agentName}_ctx`) || '').trim();
  const maxOutputTokens = (getRouterState('local:max_output_tokens') || '').trim();
  const payload = JSON.stringify({
    agent: agentName,
    prompt: input.prompt,
    model: input.model,
    agentCtx,
    maxOutputTokens,
    workspaceRoot: input.workspaceRoot,
    chatJid: input.chatJid || 'owner@local',
    groupFolder: input.groupFolder || 'owner',
    isMain: input.isMain ?? true,
    timeoutMs: input.timeoutMs,
  });
  logger.info({ agent: agentName, model: input.model, ctx: agentCtx || '(settings blank)' }, `bg-agent[${agentName}]: settings for this spawn`);
  logger.info({ agent: agentName, payloadLen: payload.length }, `bg-agent[${agentName}]: spawning`);
  try { child.stdin.write(payload); } catch (err) { logger.warn({ err }, `bg-agent[${agentName}]: stdin write failed`); }
}

/**
 * Spawn a sub-agent synchronously and return its final stdout result. Unlike
 * runSubAgentBackground, this waits for the child to exit and captures the JSON
 * payload inside the first OUTPUT_START/OUTPUT_END block. Callbacks are still
 * handled live, but the agent's final textual output is returned to the host.
 */
// Live synchronous sub-agent children (e.g. the standalone task-loop worker),
// tracked so the host can kill them when the user hits STOP / disables loop mode.
const activeSyncChildren = new Map<any, string>();
interface SyncJobState {
  id: string;
  task: string;
  calls: number;
  lastAction: string;
  recent: string[];
  researchStreak: number;
  startedAt: number;
  lastActionAt: number;
}
const activeSyncJobs = new Map<any, SyncJobState>();
export function getLiveSyncJobs(): LiveJob[] {
  const now = Date.now();
  return [...activeSyncJobs.values()].map((j) => ({
    id: j.id,
    agent: 'task-loop',
    task: j.task,
    calls: j.calls,
    lastAction: j.lastAction,
    elapsed: Math.round((now - j.startedAt) / 1000),
    idle: Math.round((now - j.lastActionAt) / 1000),
  }));
}

export function getSyncAgentActivity(attemptId?: string): {
  id: string; calls: number; researchStreak: number; recent: string[];
  lastAction: string; idle: number; elapsed: number;
} | null {
  const now = Date.now();
  for (const j of activeSyncJobs.values()) {
    if (attemptId && j.id !== attemptId) continue;
    return {
      id: j.id, calls: j.calls, researchStreak: j.researchStreak,
      recent: [...j.recent], lastAction: j.lastAction,
      idle: Math.round((now - j.lastActionAt) / 1000),
      elapsed: Math.round((now - j.startedAt) / 1000),
    };
  }
  return null;
}

/** Inject a live user nudge into a running synchronous worker (task loop). */
export function sendSyncAgentNudge(attemptId: string, text: string): boolean {
  const msg = String(text || '').trim();
  if (!msg) return false;
  for (const [child, name] of activeSyncChildren) {
    if (name !== 'task-loop') continue;
    const job = activeSyncJobs.get(child);
    if (attemptId && job && job.id !== attemptId) continue;
    try {
      if ((child as any).exitCode !== null || child.stdin.destroyed || !child.stdin.writable) return false;
      child.stdin.write('WORKER_NUDGE_START\n' + JSON.stringify({ text: msg }) + '\nWORKER_NUDGE_END\n');
      return true;
    } catch { return false; }
  }
  return false;
}

export function killSyncAgents(agentName?: string): number {
  let n = 0;
  for (const [child, name] of activeSyncChildren) {
    if (agentName && name !== agentName) continue;
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        const t = setTimeout(() => {
          try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
        }, 2500);
        if (typeof (t as any).unref === 'function') (t as any).unref();
        n++;
      }
    } catch { /* already gone */ }
  }
  return n;
}

export function killSyncAgentAttempt(attemptId: string): boolean {
  if (!attemptId) return false;
  for (const [child, name] of activeSyncChildren) {
    if (name !== 'task-loop') continue;
    const job = activeSyncJobs.get(child);
    if (!job || job.id !== attemptId) continue;
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        const t = setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ } }, 2500);
        if (typeof (t as any).unref === 'function') (t as any).unref();
        return true;
      }
    } catch { /* already gone */ }
  }
  return false;
}

export function runSubAgentSync(input: AgentRunInput): Promise<{ content: string; exitCode: number | null; status?: string | null; error?: string | null }> {
  return new Promise((resolve) => {
    const exe = input.executable ?? DEFAULT_EXECUTABLE;
    const exeArgs = input.executableArgs ?? DEFAULT_EXECUTABLE_ARGS;
    const env = runnerSpawnEnv(input.workspaceRoot, input.timeoutMs);
    // Run the agent in WORKSPACE_ROOT (the data dir), NOT the host's WorkingDirectory
  // (the code/repo dir). The agent's file tools resolve relative paths against
  // process.cwd(); without this the child inherits the repo cwd and writes
  // MEMORY.md / notes / uploads into the code tree where the seat never
  // reads them — so conversational remembrances (Atlas appending to MEMORY.md)
  // silently vanished. Cwd-ing to WORKSPACE_ROOT keeps all agent data writes in
  // ~/warden, matching what the seat loads each turn.
  const child = spawn(exe, exeArgs, { env, cwd: input.workspaceRoot, stdio: ['pipe', 'pipe', 'pipe'] });
    const callbacks = input.callbacks ?? {};
    const agentName = input.agent;
    if (!agentName) throw new Error('runSubAgentSync: agent is required');
    activeSyncChildren.set(child, agentName);
    if (agentName === 'task-loop') {
      activeSyncJobs.set(child, {
        id: input.taskLoopAttemptId || 'task-loop',
        task: String(input.prompt || '').split('\n')[0].slice(0, 140),
        calls: 0,
        lastAction: 'starting',
        recent: [],
        researchStreak: 0,
        startedAt: Date.now(),
        lastActionAt: Date.now(),
      });
    }

    let stdoutBuf = '';
    let insideCallback = false;
    let callbackLines: string[] = [];
    let capturedOutput: string | null = null;
    let capturedStatus: string | null = null;
    let capturedError: string | null = null;
    let outputOpen = false;
    let outputLines: string[] = [];
    let resolved = false;
    let timedOut = false;
    let timeoutErrorMessage: string | null = null;

    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutKillTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutForceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (content: string, exitCode: number | null, errorOverride?: string | null) => {
      if (resolved) return;
      resolved = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (timeoutKillTimer) clearTimeout(timeoutKillTimer);
      if (timeoutForceTimer) clearTimeout(timeoutForceTimer);
      try { child.stdin.end(); } catch { /* ignore */ }
      const error = errorOverride !== undefined ? errorOverride : capturedError;
      resolve({ content, exitCode, status: capturedStatus, error: error ?? null });
    };

    const writeResp = (payload: any) => {
      try {
        child.stdin.write('CALLBACK_RESPONSE_START\n');
        child.stdin.write(JSON.stringify(payload) + '\n');
        child.stdin.write('CALLBACK_RESPONSE_END\n');
      } catch { /* child gone */ }
    };

    const handleCb = async (raw: string) => {
      let parsed: any;
      try { parsed = JSON.parse(raw); } catch { writeResp({ error: 'bad callback JSON' }); return; }
      const tool = parsed.tool;
      const handler = callbacks[tool];
      if (!handler) { writeResp({ id: parsed.id, error: `no handler for tool: ${tool}` }); return; }
      try {
        const r = await handler(parsed.args);
        writeResp({ ...(r || {}), id: parsed.id });
      } catch (err: any) {
        writeResp({ id: parsed.id, ok: false, error: err?.message ?? String(err) });
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (resolved) return; // late output from a finished/stopped attempt updates no live state
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (insideCallback) {
          if (line === 'CALLBACK_END') {
            insideCallback = false;
            void handleCb(callbackLines.join('\n'));
            callbackLines = [];
            continue;
          }
          callbackLines.push(line);
          continue;
        }
        if (line === 'CALLBACK_START') { insideCallback = true; callbackLines = []; continue; }
        if (line === '---WARDEN_OUTPUT_START---') {
          outputOpen = true;
          outputLines = [];
          continue;
        }
        if (line === '---WARDEN_OUTPUT_END---') {
          outputOpen = false;
          try {
            const raw = outputLines.join('\n');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.status === 'string') capturedStatus = parsed.status;
            if (parsed && (parsed.status === 'error' || (parsed.result == null && parsed.error))) {
              capturedError = String(parsed.error || 'runner reported an error');
            }
            if (parsed && typeof parsed.result === 'string') {
              capturedOutput = parsed.result;
            } else if (parsed && typeof parsed.result?.result === 'string') {
              capturedOutput = parsed.result.result;
            } else {
              capturedOutput = raw;
            }
          } catch {
            capturedOutput = outputLines.join('\n');
          }
          continue;
        }
        if (outputOpen) { outputLines.push(line); continue; }
        if (line.startsWith('---WARDEN_STATUS---')) {
          try {
            const e = JSON.parse(line.slice('---WARDEN_STATUS---'.length).trim());
            // The standalone task-loop worker runs the atlas toolset internally;
            // report its activity as task-loop (a job), not as the atlas seat.
            const phase = agentName === 'task-loop' ? 'task-loop' : (e.phase || agentName);
            const label = agentName === 'task-loop' ? String(e.label || '').replace(/^atlas:/, 'task-loop:') : e.label;
            if (agentName === 'task-loop') {
              const sj = activeSyncJobs.get(child);
              if (sj) {
                const action = typeof e.lastAction === 'string' && e.lastAction.trim()
                  ? e.lastAction.trim()
                  : String(label || '').replace(/^task-loop:\s*/, '');
                if (typeof e.calls === 'number' && Number.isFinite(e.calls)) {
                  const nextCalls = Math.max(0, Math.floor(e.calls));
                  if (nextCalls > sj.calls) {
                    const a = action || 'tool';
                    sj.recent.push(a.slice(0, 120));
                    if (sj.recent.length > 16) sj.recent.shift();
                    const tool = a.split('(')[0].trim();
                    if (['Read', 'Grep', 'Glob', 'Bash', 'WebSearch', 'WebFetch'].includes(tool)
                        || tool.startsWith('mcp__marm__marm_')) sj.researchStreak++;
                    else sj.researchStreak = 0;
                  }
                  sj.calls = nextCalls;
                }
                if (action) sj.lastAction = action.slice(0, 160);
                sj.lastActionAt = Date.now();
              }
            }
            if (label && label !== lastProgressLabel) {
              lastProgressLabel = label;
              pushProgress({ ts: e.ts || Date.now(), kind: 'status', phase, label, jobs: 0 });
            }
          } catch { /* malformed */ }
          continue;
        }
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      const t = c.toString().trim();
      if (t) logger.info(`sync-agent[${agentName}]: ${t.slice(0, 300)}`);
    });
    child.on('close', (code, signal) => {
      activeSyncChildren.delete(child);
      activeSyncJobs.delete(child);
      logger.info({ agent: agentName, code, signal }, `sync-agent[${agentName}]: exited`);
      if (resolved) return;
      if (timedOut) {
        // Prefer the host's structured deadline error, but keep any chat/output
        // the worker emitted before termination as the result content.
        const content = capturedOutput ?? `agent timeout after ${Math.round((Number(input.timeoutMs) || 0) / 60000)}m`;
        finish(content, -1, timeoutErrorMessage || capturedError);
        return;
      }
      let error = capturedError;
      if (!error && (code !== 0 || signal)) {
        error = JSON.stringify({
          code: typeof code === 'number' && code > 0 ? code : 1,
          reason: 'worker_exit',
          message: `worker stopped: exited with ${code === null ? 'no exit code' : `code ${code}`}${signal ? ` (signal ${signal})` : ''}`,
          diagnostic: `child exited with code ${code}${signal ? ` signal ${signal}` : ''}`,
        });
      }
      finish(capturedOutput ?? '', code, error ?? null);
    });
    child.on('error', (err) => {
      activeSyncChildren.delete(child);
      activeSyncJobs.delete(child);
      logger.warn({ err, agent: agentName }, `sync-agent[${agentName}]: spawn error`);
      if (timedOut) finish(capturedOutput ?? `agent timeout`, -1, timeoutErrorMessage || capturedError);
      else finish(`spawn error: ${err?.message ?? String(err)}`, null, `spawn error: ${err?.message ?? String(err)}`);
    });

    const timeoutMs = Number(input.timeoutMs) || 0;
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        const mins = Math.round(timeoutMs / 60000);
        const message = `attempt deadline (${mins}m) exceeded`;
        timeoutErrorMessage = JSON.stringify({
          code: 124,
          reason: 'attempt_deadline',
          message: `worker stopped: ${message} — BLOCKED: deadline exceeded`,
          diagnostic: `agent timeout after ${timeoutMs}ms`,
        });
        logger.warn({ agent: agentName, timeoutMs }, `sync-agent[${agentName}]: attempt timeout — aborting model and tool waits`);
        // SIGTERM lets the runner abort its model request, pending HostCheck/tool
        // callbacks and owned Bash children, then write its reportedError and
        // exit. Wait for that cleanup before falling back to SIGKILL.
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        timeoutKillTimer = setTimeout(() => {
          try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* gone */ }
        }, 2500);
        if (typeof (timeoutKillTimer as any).unref === 'function') (timeoutKillTimer as any).unref();
        timeoutForceTimer = setTimeout(() => {
          const content = capturedOutput ?? `agent timeout after ${mins}m`;
          finish(content, -1, timeoutErrorMessage || capturedError);
        }, 5000);
        if (typeof (timeoutForceTimer as any).unref === 'function') (timeoutForceTimer as any).unref();
      }, timeoutMs);
      if (typeof (timeoutTimer as any).unref === 'function') (timeoutTimer as any).unref();
    }
    const payload = JSON.stringify({
      agent: agentName,
      prompt: input.prompt,
      model: input.model,
      tools: (input as any).tools,
      workspaceRoot: input.workspaceRoot,
      chatJid: input.chatJid || 'owner@local',
      groupFolder: input.groupFolder || 'owner',
      isMain: input.isMain ?? true,
      timeoutMs: input.timeoutMs,
    });
    logger.info({ agent: agentName, payloadLen: payload.length }, `sync-agent[${agentName}]: spawning`);
    try { child.stdin.write(payload); } catch (err: any) {
      logger.warn({ err }, `sync-agent[${agentName}]: stdin write failed`);
      finish(`stdin write failed: ${err?.message ?? String(err)}`, null);
    }
  });
}

/**
 * Default `exec_request` callback handler. The agent-runner's Bash tool emits
 * an exec_request callback with `{ command, args, cwd, env }`; this handler
 * runs the command in a VISIBLE tmux session named `warden-shell` so the user
 * can watch commands execute in real-time by attaching to that session.
 *
 * The command is sent as-is — no wrapper, no marker echo. The shell's own
 * `PROMPT_COMMAND` writes the exit code of each command to a sentinel file
 * (`/tmp/.warden_last_exit`); we poll that file's mtime to detect completion.
 * The pane shows only the real command + real output, exactly like a normal
 * interactive bash session.
 *
 * If the `warden-shell` session doesn't exist, it's created automatically
 * with an init script that installs the PROMPT_COMMAND hook.
 */
const WARDEN_SHELL_SESSION = 'warden-shell';
const WARDEN_SHELL_INIT = '/tmp/warden-shell-init.sh';
const WARDEN_LAST_EXIT = '/tmp/.warden_last_exit';

function ensureWardenShellSession(): boolean {
  try {
    // Write the init script that installs our PROMPT_COMMAND hook. Idempotent.
    try {
      writeFileSync(WARDEN_SHELL_INIT,
        `[ -f /etc/bash.bashrc ] && source /etc/bash.bashrc\n` +
        `[ -f ~/.bashrc ] && source ~/.bashrc\n` +
        `__warden_precmd() { local ec=$?; echo "$ec" > ${WARDEN_LAST_EXIT}; }\n` +
        `PROMPT_COMMAND="__warden_precmd${'$'}{PROMPT_COMMAND:+;${'$'}PROMPT_COMMAND}"\n` +
        `export PS1='[warden] \\w\\$ '\n`,
        { mode: 0o644 });
    } catch { /* best-effort */ }

    try {
      execSync(`tmux has-session -t ${WARDEN_SHELL_SESSION} 2>/dev/null`, { encoding: 'utf-8' });
      // Session exists — but PROMPT_COMMAND may not be active if the session was
      // created outside of ensureWardenShellSession (e.g. manually, or via start.sh).
      // Source the init script into the live session if the sentinel file is absent.
      if (!existsSync(WARDEN_LAST_EXIT)) {
        try {
          spawnSync('tmux', ['send-keys', '-t', WARDEN_SHELL_SESSION, `source ${WARDEN_SHELL_INIT}`, 'Enter'], { encoding: 'utf-8', timeout: 3000 });
          const start = Date.now();
          while (Date.now() - start < 2000) {
            if (existsSync(WARDEN_LAST_EXIT)) break;
            try { execSync('sleep 0.05', { encoding: 'utf-8' }); } catch { break; }
          }
        } catch { /* best-effort */ }
      }
      return true;
    } catch {
      execSync(`tmux new-session -d -s ${WARDEN_SHELL_SESSION} -x 200 -y 50 bash --rcfile ${WARDEN_SHELL_INIT}`, { encoding: 'utf-8' });
      // Give bash a moment to source its init and fire the first PROMPT_COMMAND.
      const start = Date.now();
      while (Date.now() - start < 2000) {
        if (existsSync(WARDEN_LAST_EXIT)) break;
        try { execSync('sleep 0.05', { encoding: 'utf-8' }); } catch { break; }
      }
      return true;
    }
  } catch {
    return false;
  }
}

export const execRequestHandler: CallbackHandler = async (args: any) => {
  const command: string = typeof args?.command === 'string' ? args.command : '';
  if (!command) return { ok: false, error: 'missing command' };
  const cwd: string | undefined = typeof args?.cwd === 'string' ? args.cwd : undefined;
  const timeoutMs: number = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 120000;

  // Try the visible tmux session first. If tmux isn't available, fall back to direct spawn.
  const hasTmux = ensureWardenShellSession();
  if (hasTmux) {
    try {
      // Snapshot the sentinel file's mtime *before* sending — we detect completion
      // by watching this file's mtime change (PROMPT_COMMAND writes to it after
      // each command returns).
      let beforeMtime = 0;
      try { beforeMtime = statSync(WARDEN_LAST_EXIT).mtimeMs; } catch { /* not yet created */ }

      // Snapshot pane line count before sending so we know where new output starts.
      const capBefore = spawnSync('tmux', ['capture-pane', '-t', WARDEN_SHELL_SESSION, '-p', '-S', '-5000'], { encoding: 'utf-8', timeout: 5000 });
      const beforeLines = (capBefore.stdout || '').split('\n').length;

      // Send the command as-is — no cd prefix, no markers. The shell's cwd is
      // managed by the agent's own cd calls; prepending one here just pollutes
      // the pane and the captured output.
      const rawCmd = command;
      spawnSync('tmux', ['send-keys', '-t', WARDEN_SHELL_SESSION, '-l', rawCmd], { encoding: 'utf-8', timeout: 5000 });
      spawnSync('tmux', ['send-keys', '-t', WARDEN_SHELL_SESSION, 'Enter'], { encoding: 'utf-8', timeout: 5000 });

      // Poll the sentinel file's mtime — PROMPT_COMMAND writes to it after each
      // command completes. No marker text ever appears in the pane.
      const deadline = Date.now() + timeoutMs;
      let done = false;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 80));
        try {
          const mtime = statSync(WARDEN_LAST_EXIT).mtimeMs;
          if (mtime > beforeMtime) { done = true; break; }
        } catch { /* file gone briefly — keep waiting */ }
      }

      if (!done) {
        // Abort the still-running command so the shared shell isn't left wedged.
        try { spawnSync('tmux', ['send-keys', '-t', WARDEN_SHELL_SESSION, 'C-c'], { encoding: 'utf-8', timeout: 3000 }); } catch {}
        return { ok: false, error: `Command timed out after ${timeoutMs}ms` };
      }

      // Read the exit code written by PROMPT_COMMAND.
      let exitCode = 0;
      try { exitCode = parseInt(readFileSync(WARDEN_LAST_EXIT, 'utf-8').trim(), 10) || 0; } catch { /* missing */ }

      // Capture the pane after the command completes.
      const cap = spawnSync('tmux', ['capture-pane', '-t', WARDEN_SHELL_SESSION, '-p', '-S', '-5000'], { encoding: 'utf-8', timeout: 5000 });
      const lines = (cap.stdout || '').split('\n');
      // The new lines added since we sent the command start at beforeLines.
      // Layout: [0..beforeLines-1] = old content, [beforeLines] = command echo, [beforeLines+1..] = output, [last] = new prompt.
      const newLines = lines.slice(beforeLines);
      // Strip trailing blanks then the trailing prompt line.
      let outEnd = newLines.length;
      while (outEnd > 0 && !newLines[outEnd - 1].trim()) outEnd--;
      if (outEnd > 0 && /[\$%#]\s*$/.test(newLines[outEnd - 1])) outEnd--;
      // Skip index 0 (the command echo line) — always the first new line.
      const outLines = newLines.slice(1, outEnd);
      while (outLines.length && !outLines[outLines.length - 1].trim()) outLines.pop();
      const stdout = outLines.join('\n').trim();

      return { ok: true, result: { stdout, exitCode } };
    } catch (err: any) {
      // fall through to direct spawn
    }
  }

  // Fallback: direct spawn (no tmux available)
  try {
    const child = spawn(command, {
      cwd: cwd || process.cwd(),
      shell: '/bin/bash',
      env: { ...process.env, ...(args?.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* dead */ }
    }, timeoutMs);
    const exitInfo = await new Promise<{ code: number }>((resolve) => {
      child.on('close', (code) => resolve({ code: code ?? -1 }));
      child.on('error', () => resolve({ code: -1 }));
    });
    clearTimeout(timer);
    if (exitInfo.code !== 0 && stderr && !stdout) {
      stdout = stderr;
    }
    return { ok: true, result: { stdout, exitCode: exitInfo.code } };
  } catch (err: any) {
    return { ok: false, error: String(err?.message ?? err) };
  }
};

// Persistent agent child — kept alive between messages to avoid MCP reconnect
// overhead. Replaced only when it dies or is explicitly killed.
let persistentChild: ChildProcess | null = null;
// currentAgent is the same as persistentChild; kept for killCurrentAgent compat.
let currentAgent: ChildProcess | null = null;
let userStoppedAgent = false;

// Per-turn shared state — reset at the start of each runAgent call and
// mutated by the shared stdout listener that stays open across turns.
const agentState = {
  callbacks: {} as CallbackMap,
  startedAt: 0,
  resolve: null as ((out: AgentOutput) => void) | null,
  stderr: '',
  stdoutBuf: '',
  captured: '',
  insideOutput: false,
  insideCallback: false,
  callbackLines: [] as string[],
  turnTimeout: null as ReturnType<typeof setTimeout> | null,
  sentMessageCallback: false,
  chatJid: 'owner@local',
  suppressStream: false,
};

// Live verbose-status label emitted by the agent-runner child via
// ---WARDEN_STATUS---{...json} markers on stdout. The dashboard polls
// /api/status and renders this so the user can see what Warden is doing
// right now (e.g. "The Council: round 2 of 4 — Skeptic, Pragmatist
// deliberating..."). Cleared on turn end.
export const liveStatus = {
  jid: 'owner@local',
  phase: '',
  label: '',
  tools: [] as string[],
  jobs: 0,
  ts: 0,
  // Live reply content streamed by the seat's runner (see runSubAgentInner
  // `stream` on the throttled ---WARDEN_STATUS---), so the chat frontends can
  // render the answer token-by-token instead of one blob at turn end.
  stream: '',
  streamAt: 0,
};

// True while the runner child is executing a seat turn — including
// SPONTANEOUS digest turns (the report-back reply after a background job
// finishes), which run inside the persistent child with no host runAgent
// wrapper, so agent:processing never goes true for them. Set by the first
// fg-tagged status the runner streams, cleared at turn end (OUTPUT_END) and
// on child exit. The /api/status group active/idle flags OR this in.
let fgTurnActive = false;
export function isForegroundTurnActive(): boolean { return fgTurnActive; }

// Structured per-job snapshot for the dashboard Oversight window. The runner
// attaches `jobsList` to its ---WARDEN_STATUS--- heartbeats (emitJobsStatus);
// the latest snapshot is the source of truth — each entry fully replaces it
// (jobs disappear from the list the moment they finish).
export interface LiveJob {
  id: string;        // e.g. "atlas-s4q4"
  agent: string;     // atlas | artemis | vulkan | …
  task: string;
  calls: number;
  lastAction: string;
  elapsed: number;   // seconds since job start
  idle: number;      // seconds since last tool call
  // Live output scrollby — tail of the job's most recent streamed
  // thinking/content (runner keeps them capped on the job record) plus the
  // ms timestamp of the last chunk, so Oversight can show what the model is
  // producing right now and distinguish "actively generating" from a stall.
  streamThinking?: string;
  streamContent?: string;
  streamAt?: number;
}
let liveJobs: LiveJob[] = [];
export function getLiveJobs(): LiveJob[] {
  return liveJobs;
}

// Ring buffer of recent progress events for the dashboard's collapsible
// "Live activity" panel. Each entry is one real status change (an atlas tool
// call, a council round, a delegation). The dashboard polls /api/status and
// renders the last N here as a grouped, expandable history — so progress lives
// in the dashboard instead of as a stream of canned chat bubbles.
export interface ProgressEvent {
  ts: number;
  kind: 'status' | 'done' | 'error';
  phase: string;
  label: string;
  jobs: number;
}
const PROGRESS_MAX = 40;
export const progressHistory: ProgressEvent[] = [];
let lastProgressLabel = '';

export function getProgressHistory(): ProgressEvent[] {
  return progressHistory.slice(-PROGRESS_MAX);
}

function pushProgress(entry: ProgressEvent): void {
  progressHistory.push(entry);
  if (progressHistory.length > PROGRESS_MAX) {
    progressHistory.splice(0, progressHistory.length - PROGRESS_MAX);
  }
}

/** Publish a one-off agent status line to the progress ring buffer, for
 *  background processes that aren't spawned via runAgent (e.g. Mercury memory
 *  distillation). Lets them appear on the dashboard's Agents panel — the
 *  most-recent event for a phase becomes that card's activity line, and
 *  jobs>0 lights the card green while the process runs. */
export function pushAgentStatus(phase: string, label: string, jobs = 0): void {
  const trimmed = (label || '').trim();
  if (!trimmed) return;
  pushProgress({
    ts: Date.now(),
    kind: 'status',
    phase,
    label: trimmed.slice(0, 240),
    jobs,
  });
}

/** Update the newest matching status entry's timestamp (or append one) so a
 *  long-running isolated worker stays visible on the status pill without
 *  flooding the progress ring. */
export function touchAgentStatus(phase: string, label: string, jobs = 0): void {
  const trimmed = (label || '').trim();
  if (!trimmed) return;
  const last = progressHistory[progressHistory.length - 1];
  if (last && last.kind === 'status' && last.phase === phase && last.label === trimmed) {
    last.ts = Date.now();
    last.jobs = jobs;
    return;
  }
  progressHistory.push({ ts: Date.now(), kind: 'status', phase, label: trimmed.slice(0, 240), jobs });
  if (progressHistory.length > PROGRESS_MAX) {
    progressHistory.splice(0, progressHistory.length - PROGRESS_MAX);
  }
}

export function getLiveStatus() {
  return { ...liveStatus };
}

export function clearLiveStatus() {
  liveStatus.phase = '';
  liveStatus.label = '';
  liveStatus.tools = [];
  liveStatus.jobs = 0;
  liveStatus.ts = 0;
  liveStatus.stream = '';
  liveStatus.streamAt = 0;
  fgTurnActive = false;
}

function resetTurnState(callbacks: CallbackMap, resolve: (out: AgentOutput) => void, timeoutMs: number) {
  if (agentState.turnTimeout) { clearTimeout(agentState.turnTimeout); agentState.turnTimeout = null; }
  agentState.callbacks = callbacks;
  agentState.startedAt = Date.now();
  agentState.resolve = resolve;
  agentState.stderr = '';
  agentState.stdoutBuf = '';
  agentState.captured = '';
  agentState.insideOutput = false;
  agentState.insideCallback = false;
  agentState.callbackLines = [];
  agentState.sentMessageCallback = false;
  agentState.chatJid = (resolve as any)?.chatJid || 'owner@local';
  agentState.suppressStream = (resolve as any)?.suppressStream === true;
  liveStatus.stream = '';
  liveStatus.streamAt = 0;
  agentState.turnTimeout = setTimeout(() => {
    const r = agentState.resolve;
    if (!r) return;
    agentState.resolve = null;
    // Kill the stuck persistent child
    if (persistentChild) {
      try { persistentChild.kill('SIGTERM'); } catch { /* dead */ }
      persistentChild = null;
      currentAgent = null;
    }
    r({ text: agentState.captured, exitCode: -1, durationMs: Date.now() - agentState.startedAt, error: `agent timeout after ${timeoutMs}ms` });
  }, timeoutMs);
}

function writeCallbackResponse(payload: any) {
  if (!persistentChild?.stdin) return;
  try {
    persistentChild.stdin.write('CALLBACK_RESPONSE_START\n');
    persistentChild.stdin.write(JSON.stringify(payload) + '\n');
    persistentChild.stdin.write('CALLBACK_RESPONSE_END\n');
  } catch (err) {
    logger.warn({ err }, 'agent-spawn: failed to write callback response');
  }
}

async function handleCallback(raw: string) {
  let parsed: { tool?: string; args?: any; id?: string };
  try { parsed = JSON.parse(raw); } catch (err) {
    logger.warn({ err, raw }, 'agent-spawn: bad callback JSON');
    writeCallbackResponse({ error: 'bad callback JSON' });
    return;
  }
  const tool = parsed.tool;
  const id = parsed.id;
  if (!tool) { writeCallbackResponse({ id, error: 'missing tool field' }); return; }
  const handler = agentState.callbacks[tool];
  if (!handler) {
    logger.warn({ tool }, 'agent-spawn: callback with no registered handler');
    writeCallbackResponse({ id, error: `no handler for tool: ${tool}` });
    return;
  }
  try {
    const result = await handler(parsed.args);
    if (result && (result as any).ok === false) {
      logger.warn({ tool, error: (result as any).error }, 'agent-spawn: callback handler returned error');
    }
    // Note: a sub-agent's send_message callback must NOT suppress the
    // seat's own captured final reply — the host delivers both. So we
    // no longer flip a sentMessageCallback flag here.
    writeCallbackResponse({ id, ...result });
  } catch (err: any) {
    logger.warn({ tool, err }, 'agent-spawn: callback handler threw');
    writeCallbackResponse({ id, ok: false, error: err?.message ?? String(err) });
  }
}

function onPersistentStdoutData(chunk: Buffer) {
  agentState.stdoutBuf += chunk.toString();
  logger.info(
    { chunkLen: chunk.length, totalLen: agentState.stdoutBuf.length, preview: chunk.toString().slice(0, 200) },
    'agent-spawn: stdout chunk',
  );
  const lines = agentState.stdoutBuf.split('\n');
  agentState.stdoutBuf = lines.pop() ?? '';
  for (const line of lines) {
    if (agentState.insideCallback) {
      if (line === 'CALLBACK_END') {
        agentState.insideCallback = false;
        const raw = agentState.callbackLines.join('\n');
        agentState.callbackLines = [];
        void handleCallback(raw);
        continue;
      }
      agentState.callbackLines.push(line);
      continue;
    }
    if (line === 'CALLBACK_START') { agentState.insideCallback = true; agentState.callbackLines = []; continue; }
    // Live verbose-status updates from the agent-runner child. The child
    // writes `---WARDEN_STATUS---{json}` to stdout whenever it wants to
    // surface what it's doing right now (e.g. council round progress,
    // sub-agent delegation, tool execution). We stash the latest one and
    // expose it via /api/status → dashboard "verbose bar".
    if (line.startsWith('---WARDEN_STATUS---')) {
      try {
        const json = line.slice('---WARDEN_STATUS---'.length).trim();
        const entry = JSON.parse(json);
        // fg:1 marks the SEAT'S OWN turn status. Only fg entries drive
        // the dashboard live label — background-job heartbeats share this
        // stdout stream and used to clobber the foreground label mid-turn
        // (e.g. "atlas: iteration 44" showing while the seat composed
        // its reply). fg entries also flag a turn in flight: spontaneous
        // digest turns (report-back replies) have no runAgent wrapper, so
        // this is the only in-flight signal the host gets for them.
        if (entry.fg) {
          liveStatus.phase = entry.phase || '';
          liveStatus.label = entry.label || '';
          liveStatus.tools = Array.isArray(entry.tools) ? entry.tools : [];
          liveStatus.ts = entry.ts || Date.now();
          fgTurnActive = true;
        }
        // Live reply content stream — carried on the throttled status line of
        // the seat's own turn (any entry may carry it; fg only gates the label).
        if (typeof entry.stream === 'string' && !agentState.suppressStream) {
          liveStatus.stream = entry.stream;
          liveStatus.streamAt = entry.ts || Date.now();
          // Push to SSE so frontends render word-by-word, not by polling.
          if (pushStreamFn) pushStreamFn('owner', entry.stream, agentState.chatJid || 'owner@local');
        }
        // Structured job snapshot for the Oversight window — the runner's
        // heartbeat carries the full running list; replace on every update.
        if (Array.isArray(entry.jobsList)) {
          liveJobs = entry.jobsList;
        }
        // Running-jobs count comes only from entries that carry it (the
        // heartbeats) — non-carrying fg statuses used to zero it out and make
        // runningJobs flicker mid-turn.
        if (typeof entry.jobs === 'number') liveStatus.jobs = entry.jobs;
        // Buffer real progress for the dashboard panel — only when the label
        // actually changes, so a job that emits the same status repeatedly
        // doesn't flood the history with identical entries.
        if (entry.label && entry.label !== lastProgressLabel) {
          lastProgressLabel = entry.label;
          pushProgress({
            ts: entry.ts || Date.now(),
            kind: 'status',
            phase: entry.phase || '',
            label: entry.label,
            jobs: typeof entry.jobs === 'number' ? entry.jobs : 0,
          });
        }
      } catch { /* ignore malformed status lines */ }
      continue;
    }
    if (line === 'OUTPUT_START' || line === '---WARDEN_OUTPUT_START---') { agentState.insideOutput = true; continue; }
    if (line === 'OUTPUT_END' || line === '---WARDEN_OUTPUT_END---') {
      agentState.insideOutput = false;
      // Turn ended — clear the live verbose-status so the dashboard doesn't
      // keep showing "The Council round 2..." after the turn is over.
      clearLiveStatus();
      const r = agentState.resolve;
      if (r) {
        agentState.resolve = null;
        if (agentState.turnTimeout) { clearTimeout(agentState.turnTimeout); agentState.turnTimeout = null; }
        const wasUserStopped = userStoppedAgent;
        if (wasUserStopped) {
          userStoppedAgent = false;
          r({ text: '', exitCode: 0, durationMs: Date.now() - agentState.startedAt, userStopped: true });
          return;
        }
        // Always deliver the captured output. Sub-agent send_message callbacks
        // must not suppress the seat's final reply.
        r({ text: agentState.captured, exitCode: 0, durationMs: Date.now() - agentState.startedAt });
      }
      // Keep child alive for next turn — do NOT end stdin or kill
      continue;
    }
    if (agentState.insideOutput) agentState.captured += line + '\n';
  }
}

function setupPersistentChild(child: ChildProcess, startedAt: number) {
  persistentChild = child;
  currentAgent = child;
  child.stdout!.on('data', onPersistentStdoutData);
  // Runner diagnostics arrive on stderr. Log them live: the persistent child
  // never exits, so the exit-time stderr dump below never fires for it and
  // warnings (stream aborts, degenerate-generation strips) were invisible.
  let stderrLineBuf = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    agentState.stderr += text;
    if (agentState.stderr.length > 200_000) agentState.stderr = agentState.stderr.slice(-100_000);
    stderrLineBuf += text;
    const lines = stderrLineBuf.split('\n');
    stderrLineBuf = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (t) logger.info(`agent-runner: ${t.slice(0, 500)}`);
      // Forward dim-coded stderr thinking tokens to the dashboard so the live
      // thinking bar can stream them word-by-word.
      if (pushActivityLineFn && t.includes('[2m')) {
        pushActivityLineFn('owner', t, agentState.chatJid || 'owner@local');
      }
    }
  });
  child.on('exit', (code, signal) => {
    const exitCode = code ?? (signal ? -1 : -1);
    if (exitCode !== 0 && agentState.stderr) {
      try { writeFileSync('/tmp/agent-runner-last-error.log', agentState.stderr); } catch { /* ignore */ }
    }
    logger.info({ exitCode, signal, stderrLen: agentState.stderr.length, stderrTail: agentState.stderr.slice(-2000) }, 'agent-spawn: child exited');
    if (persistentChild === child) { persistentChild = null; currentAgent = null; }
    liveJobs = []; // runner died — all its background jobs went with it
    fgTurnActive = false; // …and any in-flight digest turn died with it
    const r = agentState.resolve;
    if (r) {
      agentState.resolve = null;
      if (agentState.turnTimeout) { clearTimeout(agentState.turnTimeout); agentState.turnTimeout = null; }
      const wasUserStopped = userStoppedAgent;
      if (wasUserStopped) {
        userStoppedAgent = false;
        r({ text: '', exitCode: 0, durationMs: Date.now() - startedAt, userStopped: true });
        return;
      }
      r({ text: agentState.captured, exitCode, durationMs: Date.now() - startedAt,
        error: exitCode !== 0 ? `agent exited with code ${exitCode}${signal ? ` (signal ${signal})` : ''}; stderr: ${agentState.stderr.slice(-1500)}` : undefined });
    }
  });
  child.on('error', (err) => {
    if (persistentChild === child) { persistentChild = null; currentAgent = null; }
    liveJobs = []; // runner died — all its background jobs went with it
    fgTurnActive = false; // …and any in-flight digest turn died with it
    const r = agentState.resolve;
    if (r) {
      agentState.resolve = null;
      r({ text: agentState.captured, exitCode: -1, durationMs: Date.now() - startedAt, error: `spawn error: ${err.message}` });
    }
  });
}

/**
 * Soft-stop the current turn WITHOUT killing the runner child: writes an
 * {type:'interrupt'} file to the IPC input dir, which the runner drains once
 * per tool-loop iteration and then ends its turn (emitting OUTPUT_END, which
 * resolves the pending promise with userStopped: true via userStoppedAgent).
 * The warm child — its loaded model, skill/fabric indexes, and MCP connections
 * — survives, so the next message doesn't pay a full cold boot.
 *
 * Caveat: an in-flight HTTP stream from Ollama cannot be aborted this way; the
 * interrupt lands at the next loop-iteration boundary. Returns false when no
 * persistent child exists to interrupt (callers should fall back to no-op).
 */
export function cancelCurrentTurn(): boolean {
  const proc = persistentChild && !persistentChild.killed && persistentChild.exitCode === null
    ? persistentChild
    : null;
  if (!proc) return false;
  try {
    userStoppedAgent = true;
    mkdirSync(IPC_INPUT_DIR, { recursive: true });
    writeFileSync(`${IPC_INPUT_DIR}/interrupt-${Date.now()}.json`, JSON.stringify({ type: 'interrupt' }));
    return true;
  } catch (err) {
    logger.warn({ err }, 'cancelCurrentTurn: failed to write interrupt file');
    return false;
  }
}

/**
 * Kill the currently-running agent child process, if any.
 * Returns true if a process was killed, false if none was running.
 *
 * Pass hard=true for an immediate SIGKILL (the "stop" panic word) instead of
 * the default SIGTERM → SIGKILL-after-2s grace.
 */
export function killCurrentAgent(hard = false): boolean {
  const proc = persistentChild || currentAgent;
  if (!proc || proc.killed) {
    persistentChild = null;
    currentAgent = null;
    return false;
  }
  try {
    userStoppedAgent = true;
    proc.kill(hard ? 'SIGKILL' : 'SIGTERM');
    if (!hard) {
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch { /* dead */ }
        }
      }, 2000).unref();
    }
    return true;
  } catch {
    persistentChild = null;
    currentAgent = null;
    return false;
  } finally {
    persistentChild = null;
    currentAgent = null;
  }
}

export function runAgent(input: AgentRunInput): Promise<AgentOutput> {
  // OpenCode runner: hand the whole seat turn to OpenCode instead of the
  // in-process agent-runner. Kept here (not at the call sites) so every seat
  // path — owner message, friend ask, BotNet sweep — routes the same way.
  if (isOpencodeRunner()) {
    return runOpencodeTurn(input);
  }

  return new Promise((resolve) => {
    const callbacks = input.callbacks ?? {};
    userStoppedAgent = false;

    // Reuse the persistent child if it's still alive.
    if (persistentChild && !persistentChild.killed && persistentChild.exitCode === null) {
      (resolve as any).chatJid = input.chatJid || 'owner@local';
      (resolve as any).suppressStream = input.silentTurn === true;
      resetTurnState(callbacks, resolve, input.timeoutMs);
      try {
        mkdirSync(IPC_INPUT_DIR, { recursive: true });
        // Re-sync ALL dashboard model/ctx settings to the persistent child every turn.
        // The child captured env at spawn and only got models on its first stdin payload;
        // without this, dashboard changes never reach the running seat (the
        // "settings didn't apply" bug). Models come from AgentInput (the host already
        // resolved atlas:model); ctx overrides live in process.env, which the
        // host refreshes per turn before calling runAgent.
        writeFileSync(
          `${IPC_INPUT_DIR}/msg-${Date.now()}.json`,
          JSON.stringify({
            type: 'message',
            text: input.prompt,
            showThinking: input.showThinking,
            planMode: input.planMode === true,
          taskPhase: input.taskPhase || '',
            defaultApps: input.defaultApps,
            assistantName: input.assistantName,
            pinnedTools: input.pinnedTools,
            verbose: input.verbose,
            sideTurn: input.sideTurn === true,
            conversationId: (input as any).conversationId || 'main',
            maxOutputTokens: input.maxOutputTokens || '',
            model: input.model,
            vulkanModel: input.vulkanModel,
            supervisorModel: input.supervisorModel,
            supervisorEnabled: input.supervisorEnabled,
            irisModel: input.irisModel,
            artemisModel: input.artemisModel,
            sentryModel: input.sentryModel,
            councilSkepticModel: input.councilSkepticModel,
            councilPragmatistModel: input.councilPragmatistModel,
            councilSynthesistModel: input.councilSynthesistModel,
            drivingForce: input.drivingForce || '',
            contextClearAt: input.contextClearAt || '',
            memoryContext: input.memoryContext,
            subagentModel: process.env.SUBAGENT_MODEL || '',
            subagentCtx: process.env.SUBAGENT_NUM_CTX || '',
            atlasCtx: process.env.ATLAS_NUM_CTX || '',
            visionModel: process.env.VISION_MODEL || '',
            toolsCtx: process.env.TOOLS_NUM_CTX || '',
            mercuryCtx: process.env.MERCURY_NUM_CTX || '',
            irisCtx: process.env.IRIS_NUM_CTX || '',
            artemisCtx: process.env.ARTEMIS_NUM_CTX || '',
            vulkanCtx: process.env.VULKAN_NUM_CTX || '',
            taskmasterCtx: process.env.TASKMASTER_NUM_CTX || '',
            atlasKeepAlive: process.env.ATLAS_KEEP_ALIVE || '',
            toolcallKeepAlive: process.env.TOOLCALL_KEEP_ALIVE || '',
          }),
        );
        logger.info({ promptLen: input.prompt.length }, 'agent-spawn: routed via IPC (persistent agent)');
      } catch (err) {
        logger.warn({ err }, 'agent-spawn: IPC write failed — will spawn fresh next turn');
        persistentChild = null;
        currentAgent = null;
        // Fall through to spawn a fresh child for this turn via a tail call.
        // (resolve is already set in agentState, so just recurse once)
        void runAgent(input).then(resolve);
      }
      return;
    }

    // Spawn a fresh persistent child. Discard IPC files left over from a
    // previous host/runner (a stale interrupt-*.json would abort the first
    // turn immediately before the model is even called).
    try {
      mkdirSync(IPC_INPUT_DIR, { recursive: true });
      for (const f of readdirSync(IPC_INPUT_DIR)) {
        if (f.endsWith('.json')) unlinkSync(path.join(IPC_INPUT_DIR, f));
      }
    } catch { /* best effort */ }
    const exe = input.executable ?? DEFAULT_EXECUTABLE;
    const exeArgs = input.executableArgs ?? DEFAULT_EXECUTABLE_ARGS;
    const env = runnerSpawnEnv(input.workspaceRoot, input.timeoutMs);
    // Run the agent in WORKSPACE_ROOT (the data dir), NOT the host's WorkingDirectory
  // (the code/repo dir). The agent's file tools resolve relative paths against
  // process.cwd(); without this the child inherits the repo cwd and writes
  // MEMORY.md / notes / uploads into the code tree where the seat never
  // reads them — so conversational remembrances (Atlas appending to MEMORY.md)
  // silently vanished. Cwd-ing to WORKSPACE_ROOT keeps all agent data writes in
  // ~/warden, matching what the seat loads each turn.
  const child = spawn(exe, exeArgs, { env, cwd: input.workspaceRoot, stdio: ['pipe', 'pipe', 'pipe'] });

    (resolve as any).chatJid = input.chatJid || 'owner@local';
    (resolve as any).suppressStream = input.silentTurn === true;
    resetTurnState(callbacks, resolve, input.timeoutMs);
    setupPersistentChild(child, agentState.startedAt);

    const payload = JSON.stringify({
      prompt: input.prompt,
      maxOutputTokens: input.maxOutputTokens || '',
      model: input.model,
      vulkanModel: input.vulkanModel,
      supervisorModel: input.supervisorModel,
      supervisorEnabled: input.supervisorEnabled,
      irisModel: input.irisModel,
      artemisModel: input.artemisModel,
      sentryModel: input.sentryModel,
      councilSkepticModel: input.councilSkepticModel,
      councilPragmatistModel: input.councilPragmatistModel,
      councilSynthesistModel: input.councilSynthesistModel,
      drivingForce: input.drivingForce || '',
      contextClearAt: input.contextClearAt || '',
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      history: input.history,
      timeoutMs: input.timeoutMs,
      memoryContext: input.memoryContext,
      images: input.images,
      showThinking: input.showThinking,
      planMode: input.planMode === true,
          taskPhase: input.taskPhase || '',
      defaultApps: input.defaultApps,
      assistantName: input.assistantName,
      pinnedTools: input.pinnedTools,
      verbose: input.verbose,
      sideTurn: input.sideTurn === true,
            conversationId: (input as any).conversationId || 'main',
    });
    logger.info({ payloadLen: payload.length, historyLen: input.history?.length ?? 0 }, 'agent-spawn: writing payload to child stdin');
    try {
      child.stdin.write(payload);
      // Keep stdin open — needed for callback responses and future IPC turns.
    } catch (err) {
      logger.warn({ err }, 'agent-spawn: failed to write stdin');
    }
  });
}