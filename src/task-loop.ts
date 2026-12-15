/**
 * Task loop — standalone unattended worker that finishes a project's open work
 * tasks sequentially. For each task it spawns the dedicated `task-loop`
 * run-mode (its own process/context), which plans the task, executes it, then
 * the host runs the task's test_command and marks it completed. If the worker
 * genuinely needs user input, the task is deferred to the end and all deferrals
 * are asked at once when nothing else is runnable.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { getWorkTasks, updateWorkTask, getProject, getTaskById, deleteTask, type WorkTask } from './db.js';
import { OWNER_JID, type ScheduledTask } from './types.js';
import {
  readGoalHeartbeatConfig,
  writeGoalHeartbeatConfig,
  DEFAULT_TASK_LOOP_GOAL,
  type GoalHeartbeatConfig,
} from './goal-heartbeat.js';

export const TASK_LOOP_TASK_ID = 'task-loop-owner';
const TASK_LOOP_PROMPT = 'Run the next open work task for the task loop.';
/** How many times the loop will retry one task before parking it as failed. */
export const MAX_TASK_ATTEMPTS = 2;
/** Consecutive failed tasks before the loop pauses itself. */
const MAX_CONSECUTIVE_FAILURES = 3;

const DATA_DIR = path.resolve(process.env.WARDEN_DATA_DIR || path.join(process.cwd(), 'data'));
const LOOP_DIR = path.join(DATA_DIR, 'task-loop');
const PLANS_DIR = path.join(LOOP_DIR, 'plans');
const STATE_FILE = path.join(LOOP_DIR, 'state.json');

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export interface TaskLoopDeps {
  runWorker(prompt: string, model: string): Promise<{ content: string; exitCode: number | null }>;
  notify(text: string, senderName?: string): void;
  /** Kill the live worker child (STOP button / loop disabled). */
  killWorker?: () => void;
}

let deps: TaskLoopDeps | null = null;
export function setTaskLoopDeps(d: TaskLoopDeps): void {
  deps = d;
}

export type TaskLoopPhase = 'idle' | 'planning' | 'executing' | 'testing' | 'awaiting_input';

interface DeferredEntry {
  title: string;
  questions: string[];
}

export interface TaskLoopState {
  busy: boolean;
  phase: TaskLoopPhase;
  currentTaskId: string | null;
  jobId: string | null;
  planPath: string | null;
  startedAt: number | null;
  lastCompletedAt: string | null;
  lastSummary: string | null;
  consecutiveFailures: number;
  deferred: Record<string, DeferredEntry>;
  awaitingInput: boolean;
  answers: string | null;
}

function freshState(): TaskLoopState {
  return {
    busy: false,
    phase: 'idle',
    currentTaskId: null,
    jobId: null,
    planPath: null,
    startedAt: null,
    lastCompletedAt: null,
    lastSummary: null,
    consecutiveFailures: 0,
    deferred: {},
    awaitingInput: false,
    answers: null,
  };
}

export function readTaskLoopState(): TaskLoopState {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    const base = freshState();
    return {
      ...base,
      ...j,
      deferred: j && typeof j.deferred === 'object' && j.deferred ? j.deferred : {},
    };
  } catch {
    return freshState();
  }
}

function writeTaskLoopState(s: TaskLoopState): void {
  try {
    fs.mkdirSync(LOOP_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* best effort */ }
}

function isOpen(t: WorkTask): boolean {
  return t.status !== 'completed' && t.status !== 'cancelled';
}

function openTasks(projectId: string | null): WorkTask[] {
  return getWorkTasks().filter((t) => {
    if (!isOpen(t)) return false;
    if (projectId && t.project_id !== projectId) return false;
    return true;
  });
}

function sortPending(tasks: WorkTask[]): WorkTask[] {
  return [...tasks].sort((a, b) => {
    // Deferred (needs-input) tasks go to the end of the queue.
    const da = Number(a.deferred) ? 1 : 0;
    const db = Number(b.deferred) ? 1 : 0;
    if (da !== db) return da - db;
    const pa = PRIORITY_RANK[String(a.priority || 'medium')] ?? 2;
    const pb = PRIORITY_RANK[String(b.priority || 'medium')] ?? 2;
    if (pa !== pb) return pa - pb;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
}

function leafFirst(tasks: WorkTask[]): WorkTask[] {
  const ids = new Set(tasks.map((t) => t.id));
  const parentIds = new Set<string>();
  for (const t of tasks) {
    if (t.parent_id && ids.has(t.parent_id)) parentIds.add(t.parent_id);
  }
  const leaves = tasks.filter((t) => !parentIds.has(t.id));
  return leaves.length > 0 ? leaves : tasks;
}

function runTestCommand(cmd: string): boolean {
  try {
    const r = spawnSync('bash', ['-lc', cmd], { timeout: 180_000, stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

function taskSummary(t: WorkTask) {
  const project = t.project_id ? getProject(t.project_id) : null;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
    project_id: t.project_id,
    project_name: project?.name ?? null,
    attempts: Number(t.attempts) || 0,
    test_command: t.test_command || null,
    deferred: Number(t.deferred) || 0,
  };
}

let loopTimer: ReturnType<typeof setTimeout> | null = null;

function cancelLoopTick(): void {
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
}

/** Internal self-scheduling: the loop runs continuously while enabled and
 *  chains task → task; there is no hard-wired scheduled_tasks row. If a
 *  schedule is wanted, Warden creates its own scheduled task via its task tool. */
function scheduleLoopTick(delayMs = 500): void {
  const cfg = readGoalHeartbeatConfig();
  if (!cfg.enabled) return;
  const st = readTaskLoopState();
  if (st.awaitingInput) return;
  cancelLoopTick();
  loopTimer = setTimeout(() => {
    loopTimer = null;
    void runTaskLoopStep();
  }, delayMs);
  // Don't keep the process alive solely for this timer.
  const t: any = loopTimer;
  if (t && typeof t.unref === 'function') t.unref();
}

/** More tasks are runnable — keep the loop rolling right away. */
function chainNextSoon(_projectId: string | null): void {
  scheduleLoopTick(650);
}

function planPathFor(task: WorkTask): string {
  const safe = String(task.id).replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.join(PLANS_DIR, `${safe}.md`);
}

function cleanText(s: unknown): string {
  return String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function oneLine(s: unknown, max = 200): string {
  const t = cleanText(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function newJobId(): string {
  return `loop-${Math.random().toString(36).slice(2, 8)}`;
}

function buildWorkerPrompt(
  task: WorkTask,
  cfg: GoalHeartbeatConfig,
  planPath: string,
  answers: string | null,
  jobId: string,
): string {
  const project = task.project_id ? getProject(task.project_id) : null;
  const goal = (cfg.goal || '').trim() || DEFAULT_TASK_LOOP_GOAL;
  const testLine = task.test_command
    ? `Test command (the host runs this after you): ${task.test_command}`
    : 'No explicit test command. Verify the deliverable against the Done-when criteria.';
  return [
    "You are Warden's Task Loop — a standalone unattended worker. You get ONE work task.",
    '',
    `Standing goal: ${goal}`,
    `Project: ${project ? `${project.name} (${project.id})` : (cfg.projectId || 'All projects')}`,
    `Job ID: ${jobId}`,
    `Task: [${task.id}] ${task.title}`,
    `Priority: ${task.priority}`,
    `Description / Done when:\n${(task.description || '(no description)').slice(0, 6000)}`,
    '',
    testLine,
    answers ? `\nUser answers (they answered your deferred questions):\n${answers}` : '',
    '',
    'STRUCTURE (do this every time):',
    `1. PLAN FIRST — write a concise markdown plan to this exact path (mkdir -p if needed):\n   ${planPath}`,
    '   Shape: # Title / ## Goal / ## Approach / ## Steps (numbered: action — file or command — done when) / ## Files / ## Verification / ## Risks.',
    '2. EXECUTE the plan step by step with your tools until the deliverable exists and your own verification passes.',
    '3. Do NOT update the task status — the host runs the test and marks it.',
    '',
    'RULES:',
    '- This is unattended: never ask the user a question in prose and never stop to wait for permission. Do everything you can yourself.',
    '- NEVER edit eval scripts, tasks/tasks.json, test files, or acceptance criteria to make a test pass — that is cheating the task and violates the objective. Fix the deliverable itself; if the spec seems impossible, report it honestly via NEEDS_INPUT or as a failure.',
    '- Do not modify files outside what the task expectations require (helper scripts in /tmp are fine).',
    '- If (and only if) a task truly cannot proceed without info only the user has (a decision, credential, missing fact), do what you can, then end your final message with exactly one line:',
    '  NEEDS_INPUT: ["question one", "question two"]',
    '  (must be a valid JSON array of plain questions). The loop will defer this task, continue the others, and ask all questions at once at the end.',
    '- Otherwise end with a short one-line summary of what you did and your verification result.',
    '- You can read/write files and run shell commands in this workspace; use your tools.',
  ].join('\n');
}

function parseNeedsInput(text: string): string[] | null {
  const m = text.match(/NEEDS_INPUT\s*:\s*(\[[\s\S]*?\])\s*$/m) || text.match(/NEEDS_INPUT\s*:\s*(\[[\s\S]*?\])/);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1]);
    if (Array.isArray(arr)) {
      const qs = arr.map((x) => String(x || '').trim()).filter(Boolean);
      return qs.length ? qs : null;
    }
  } catch { /* fall through */ }
  return null;
}

/** If only deferred (needs-input) tasks remain, ask all their questions at
 *  once and pause the loop awaiting the user's reply. */
function maybeAskDeferred(
  projectId: string | null,
  state: TaskLoopState,
): boolean {
  const all = openTasks(projectId);
  // Failed tasks are NOT runnable — only pending/in_progress non-deferred work
  // counts. Otherwise a queue of only failed + deferred tasks never reaches
  // the "ask all deferrals at once" step and the loop just stops.
  const runnable = all.filter((t) => !Number(t.deferred) && t.status !== 'failed');
  if (runnable.length > 0) return false;

  const deferredEntries = Object.entries(state.deferred || {});
  const deferredTasks = all.filter((t) => Number(t.deferred));
  if (deferredEntries.length === 0 && deferredTasks.length === 0) return false;

  const lines: string[] = [];
  lines.push('TASK LOOP — needs your input before it can finish.');
  lines.push('It completed everything else it could. These tasks were pushed to the end because they need answers only you have:');
  lines.push('');
  let n = 0;
  const seen = new Set<string>();
  for (const [taskId, entry] of deferredEntries) {
    seen.add(taskId);
    n++;
    lines.push(`${n}. [${taskId}] ${entry.title}`);
    for (const q of entry.questions) lines.push(`   - ${q}`);
  }
  for (const t of deferredTasks) {
    if (seen.has(t.id)) continue;
    n++;
    lines.push(`${n}. [${t.id}] ${t.title}`);
    lines.push('   - (see task notes)');
  }
  lines.push('');
  if (state.answers) {
    lines.push('Previous answers on file were used; any remaining questions are above.');
    lines.push('');
  }
  lines.push('Reply in this chat with your answers and the loop will resume and finish them.');

  if (!deps) return false;
  deps.notify(lines.join('\n'), 'task-loop');
  state.awaitingInput = true;
  state.phase = 'awaiting_input';
  state.currentTaskId = null;
  state.jobId = null;
  state.planPath = null;
  writeTaskLoopState(state);
  return true;
}

export async function runTaskLoopStep(): Promise<void> {
  if (!deps) return;
  const state0 = readTaskLoopState();
  if (state0.busy) return;
  state0.busy = true;
  writeTaskLoopState(state0);

  const state = state0;
  try {
    const cfg = readGoalHeartbeatConfig();
    if (!cfg.enabled) { state.busy = false; writeTaskLoopState(state); return; }
    if (cfg.armedAt) {
      writeGoalHeartbeatConfig({ ...cfg, armedAt: null });
    }
    const projectId = (cfg.projectId || '').trim() || null;

    // Host-side test gate: an in_progress task with a test_command is verified
    // here. If it passes, mark completed without trusting the model's prose.
    let all = openTasks(projectId);
    for (const t of all.filter((x) => x.status === 'in_progress' && x.test_command)) {
      if (runTestCommand(String(t.test_command))) {
        updateWorkTask(t.id, { status: 'completed' });
        state.lastCompletedAt = new Date().toISOString();
        state.lastSummary = `verified ${t.title}`;
        state.consecutiveFailures = 0;
        void t;
        delete state.deferred[t.id];
      }
    }
    all = openTasks(projectId);
    if (all.length === 0) {
      // Ask deferrals if any, otherwise stop cleanly.
      if (maybeAskDeferred(projectId, state)) { state.busy = false; writeTaskLoopState(state); return; }
      stopTaskLoop('no open work tasks');
      state.phase = 'idle';
      state.currentTaskId = null;
      state.busy = false;
      writeTaskLoopState(state);
      return;
    }

    // 1. Resume an in_progress task if attempts remain; an exhausted one is
    //    parked as failed until the rest of the queue has been tried.
    let chosen: WorkTask | undefined;
    let parkedFailed = 0;
    for (const t of all.filter((x) => x.status === 'in_progress')) {
      const attempts = Number(t.attempts) || 0;
      if (attempts >= MAX_TASK_ATTEMPTS) {
        updateWorkTask(t.id, { status: 'failed', attempts: 0, deferred: 0 });
        delete state.deferred[t.id];
        parkedFailed++;
        continue;
      }
      if (!chosen) chosen = t;
    }
    if (parkedFailed > 0) {
      all = openTasks(projectId);
      if (deps) {
        deps.notify(`TASK LOOP ↻ ${parkedFailed} task(s) failed — will retry from the top once the rest are done.`, 'task-loop');
      }
    }

    // 2. Otherwise pick the highest-priority runnable (non-deferred, non-failed)
    //    pending task.
    if (!chosen) {
      const pending = leafFirst(all.filter((t) => t.status !== 'failed' && t.status !== 'in_progress' && !Number(t.deferred)));
      const pick = sortPending(pending)[0];
      if (pick) chosen = pick;
    }

    // 2b. Nothing runnable left: deferred tasks need the user's answers first.
    if (!chosen && maybeAskDeferred(projectId, state)) {
      state.busy = false;
      writeTaskLoopState(state);
      return;
    }

    // 2c. Retry pass: only when the rest is done, requeue the failed tasks at
    //     the top and try them again (no looping a failing task in place).
    let retrying = 0;
    if (!chosen) {
      const failedNow = all.filter((t) => t.status === 'failed');
      if (failedNow.length > 0) {
        retrying = failedNow.length;
        for (const t of failedNow) {
          updateWorkTask(t.id, { status: 'pending', attempts: 0, deferred: 0, priority: 'urgent' });
        }
        const refreshed = openTasks(projectId);
        const retryQueue = leafFirst(refreshed.filter((t) => t.status === 'pending' && !Number(t.deferred)));
        chosen = sortPending(retryQueue)[0];
        if (deps) {
          deps.notify(`TASK LOOP ↻ retrying ${retrying} failed task(s) from the top.`, 'task-loop');
        }
      }
    }

    if (!chosen) {
      stopTaskLoop('no open work tasks');
      state.phase = 'idle';
      state.currentTaskId = null;
      state.busy = false;
      writeTaskLoopState(state);
      return;
    }

    const attempts = (Number(chosen.attempts) || 0) + 1;
    updateWorkTask(chosen.id, { status: 'in_progress', attempts });
    chosen = { ...chosen, status: 'in_progress', attempts };

    try { fs.mkdirSync(PLANS_DIR, { recursive: true }); } catch { /* best effort */ }
    const planPath = planPathFor(chosen);
    const jobId = newJobId();
    state.currentTaskId = chosen.id;
    state.jobId = jobId;
    state.planPath = planPath;
    state.phase = 'planning';
    state.startedAt = Date.now();
    writeTaskLoopState(state);
    if (deps) {
      const projName = chosen.project_id ? getProject(chosen.project_id)?.name : null;
      deps.notify(
        `TASK LOOP ▶ ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 90)} (${oneLine(projName || cfg.projectId || 'all projects', 40)})`,
        'task-loop',
      );
    }

    const prompt = buildWorkerPrompt(chosen, cfg, planPath, state.answers, jobId);
    const model = (cfg.model || '').trim().replace(/^local:/, '') || 'qwen4-35b-a3b-unlocked';
    let worker: { content: string; exitCode: number | null };
    try {
      worker = await deps.runWorker(prompt, model);
    } catch (err: any) {
      worker = { content: `worker error: ${String(err?.message ?? err)}`, exitCode: 1 };
    }
    const content = cleanText(worker?.content || '');

    // Stopped while the worker was running? Discard its result and stay idle.
    if (!readGoalHeartbeatConfig().enabled) {
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      state.busy = false;
      writeTaskLoopState(state);
      return;
    }

    // Needs user input? Defer this task to the end; ask all at once later.
    const questions = parseNeedsInput(content);
    if (questions && questions.length) {
      updateWorkTask(chosen.id, { status: 'pending', deferred: 1, attempts: 0 });
      state.deferred[chosen.id] = { title: chosen.title, questions };
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      state.busy = false;
      writeTaskLoopState(state);
      // Continue immediately with the next runnable task, or ask all
      // deferrals at once if this was the last non-deferred one.
      if (!maybeAskDeferred(projectId, state)) chainNextSoon(projectId);
      return;
    }

    // Host test gate.
    let testOk = true;
    if (chosen.test_command) {
      state.phase = 'testing';
      writeTaskLoopState(state);
      testOk = runTestCommand(String(chosen.test_command));
    }

    if (testOk) {
      updateWorkTask(chosen.id, { status: 'completed' });
      state.lastCompletedAt = new Date().toISOString();
      state.lastSummary = oneLine(content, 240);
      state.consecutiveFailures = 0;
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      delete state.deferred[chosen.id];
      // Clear stored answers once no deferred tasks remain open.
      const deferredRemain = getWorkTasks().some((t) => isOpen(t) && Number(t.deferred));
      if (!deferredRemain) state.answers = null;
      if (deps) {
        const summaryLine = oneLine(content, 240);
        deps.notify(
          `TASK LOOP ✓ ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 80)}${chosen.test_command ? ' — test passed' : ''}${summaryLine ? `\n${summaryLine}` : ''}`,
          'task-loop',
        );
      }
      writeTaskLoopState(state);
      // If only deferred tasks remain, ask all questions now; otherwise keep
      // chaining straight into the next task without waiting for the interval.
      if (!maybeAskDeferred(projectId, state)) chainNextSoon(projectId);
    } else {
      // Leave in_progress so the next fire retries it (bounded by attempts) —
      // chain immediately instead of idling for the whole interval.
      state.phase = 'executing';
      writeTaskLoopState(state);
      chainNextSoon(projectId);
    }
  } catch (err: any) {
    state.phase = 'idle';
    state.lastSummary = `loop error: ${String(err?.message ?? err)}`;
  } finally {
    state.busy = false;
    writeTaskLoopState(state);
  }
}

const LOOP_DISABLE_RE =
  /\b(?:stop|disable|end|turn\s+off|pause|kill|exit|cancel)\b[^.\n]{0,40}\b(?:task\s+|nudge\s+)?loop(?:\s+mode)?\b/i;
const LOOP_OFF_RE = /\bloop(?:\s+mode)?\s*(?:off|stop|disabled?|paused?)\b/i;
const LOOP_START_RE =
  /\b(?:run|start|enable|begin|resume|turn\s+on|kick\s+off|fire\s+up)\b[^.\n]{0,40}\b(?:task\s+|nudge\s+)?loop(?:\s+mode)?\b/i;
const LOOP_GO_RE = /\b(?:task\s+|nudge\s+)?loop(?:\s+mode)?\s*(?:on|go|start|run)\b/i;
const FINISH_TASKS_RE =
  /\b(?:finish|do|work|clear|complete|knock\s+out|burn\s+down)\b[^.\n]{0,30}\b(?:the\s+|my\s+|open\s+|all\s+)?(?:tasks?|task\s+list|backlog)\b/i;
const FINISH_THEM_RE = /\bfinish\s+(?:them|these|those)\b/i;

/** Parse a simple arm time from chat ("at 9pm", "tonight", "in 30 minutes"). */
function parseArmTime(text: string): { iso: string | null; note: string } {
  const t = text.toLowerCase();
  const inM = t.match(/\bin\s+(\d+)\s*(?:min|mins|minutes?)\b/);
  if (inM) {
    return { iso: new Date(Date.now() + Number(inM[1]) * 60000).toISOString(), note: `in ${inM[1]}m` };
  }
  const atM = t.match(/\b(?:at|@)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
  let hh: number | null = null;
  let mm = 0;
  if (atM) {
    hh = parseInt(atM[1], 10);
    mm = atM[2] ? parseInt(atM[2], 10) : 0;
    const ap = atM[3];
    if (hh >= 1 && hh <= 12 && ap) {
      if (ap === 'pm' && hh < 12) hh += 12;
      if (ap === 'am' && hh === 12) hh = 0;
    }
  }
  if (hh === null && /\btonight\b/.test(t)) { hh = 23; mm = 0; }
  if (hh === null || hh < 0 || hh > 23 || mm < 0 || mm > 59) return { iso: null, note: '' };
  const now = new Date();
  const d = new Date(now);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= now.getTime() + 500) d.setDate(d.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { iso: d.toISOString(), note: `${pad(hh)}:${pad(mm)}` };
}

/** Chat commands while away: enable/arm the loop ("run the task loop",
 *  "finish my tasks", "finish them tonight", "at 9pm") and disable it
 *  ("stop the loop mode"). Deterministic — does not rely on the seat model. */
export function handleTaskLoopChatCommand(text: string): boolean {
  const t = cleanText(text).trim();
  if (!t) return false;
  const cfg = readGoalHeartbeatConfig();
  const st = readTaskLoopState();

  const isStop = LOOP_DISABLE_RE.test(t) || LOOP_OFF_RE.test(t);
  if (isStop) {
    if (!cfg.enabled && !st.awaitingInput && !st.busy) return false;
    stopTaskLoop('user requested via chat');
    st.awaitingInput = false;
    st.phase = 'idle';
    st.busy = false;
    st.currentTaskId = null;
    st.jobId = null;
    st.planPath = null;
    writeTaskLoopState(st);
    if (deps) deps.notify('TASK LOOP ⏹ disabled by user (chat request).', 'task-loop');
    return true;
  }

  // While the loop is waiting for answers, any non-stop reply is the answer —
  // don't mistake it for a start/arm command.
  if (st.awaitingInput) return false;

  const isStart = LOOP_START_RE.test(t) || LOOP_GO_RE.test(t) || FINISH_TASKS_RE.test(t) || FINISH_THEM_RE.test(t);
  if (!isStart) return false;

  const nextCfg: GoalHeartbeatConfig = { ...cfg, enabled: true, armedAt: null };
  writeGoalHeartbeatConfig(nextCfg);
  syncTaskLoopTask(nextCfg);
  if (st.awaitingInput) {
    st.awaitingInput = false;
    st.phase = 'idle';
    writeTaskLoopState(st);
  }
  if (deps) deps.notify('TASK LOOP ▶ enabled — starting now.', 'task-loop');
  return true;
}

/** User replied in chat while the loop is awaiting answers: store the answers,
 *  un-defer the tasks, and re-arm the loop so it finishes them off. */
export function handleTaskLoopUserReply(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  const state = readTaskLoopState();
  if (!state.awaitingInput) return false;

  state.answers = clean;
  state.awaitingInput = false;
  state.phase = 'idle';
  state.deferred = {};
  // Clear prior answers when the new batch starts fresh.
  for (const t of getWorkTasks()) {
    if (Number(t.deferred)) updateWorkTask(t.id, { deferred: 0 });
  }
  writeTaskLoopState(state);

  const cfg = readGoalHeartbeatConfig();
  const nextCfg: GoalHeartbeatConfig = { ...cfg, enabled: true, armedAt: null };
  writeGoalHeartbeatConfig(nextCfg);
  syncTaskLoopTask(nextCfg);
  return true;
}

/** Start/stop the internal loop timer from config (no scheduled_tasks row). */
export function syncTaskLoopTask(cfgIn?: GoalHeartbeatConfig): void {
  const cfg = cfgIn || readGoalHeartbeatConfig();
  if (!cfg.enabled) {
    cancelLoopTick();
    return;
  }
  scheduleLoopTick(150);
}

/** Stop the loop immediately: cancel the timer, kill the worker, go idle. */
export function stopTaskLoop(reason: string): void {
  const cfg = readGoalHeartbeatConfig();
  writeGoalHeartbeatConfig({ ...cfg, enabled: false, armedAt: null });
  cancelLoopTick();
  // Kill the in-flight worker child so STOP actually stops immediately.
  try { deps?.killWorker?.(); } catch { /* best effort */ }
  const st = readTaskLoopState();
  st.busy = false;
  st.phase = 'idle';
  st.currentTaskId = null;
  st.jobId = null;
  st.planPath = null;
  writeTaskLoopState(st);
  void reason;
}

export function ensureTaskLoopTask(): void {
  // Drop any legacy hard-wired scheduler row for the task loop.
  try { if (getTaskById(TASK_LOOP_TASK_ID)) deleteTask(TASK_LOOP_TASK_ID); } catch { /* ignore */ }
  // A crash mid-run can leave busy=true in the state file; clear it on boot.
  const st = readTaskLoopState();
  if (st.busy || st.phase === 'planning' || st.phase === 'executing' || st.phase === 'testing') {
    st.busy = false;
    st.phase = st.awaitingInput ? 'awaiting_input' : 'idle';
    st.currentTaskId = null;
    st.jobId = null;
    st.planPath = null;
    writeTaskLoopState(st);
  }
  // Resume an enabled loop after a restart (internal timer, not a schedule).
  if (readGoalHeartbeatConfig().enabled && !st.awaitingInput) scheduleLoopTick(1000);
}

export function getTaskLoopStatus() {
  const cfg = readGoalHeartbeatConfig();
  const projectId = (cfg.projectId || '').trim() || null;
  const state = readTaskLoopState();
  const open = openTasks(projectId);
  const inProgress = open.find((t) => t.status === 'in_progress') || null;
  const pending = sortPending(leafFirst(open.filter((t) => t.status !== 'failed' && t.status !== 'in_progress')));
  const next = inProgress || pending[0] || null;
  return {
    enabled: cfg.enabled,
    goal: cfg.goal,
    intervalMinutes: cfg.intervalMinutes,
    projectId: cfg.projectId,
    armedAt: cfg.armedAt,
    lastInjectedAt: cfg.lastInjectedAt,
    openCount: open.length,
    inProgress: inProgress ? taskSummary(inProgress) : null,
    nextTask: next ? taskSummary(next) : null,
    scheduledNextRun: null,
    taskStatus: cfg.enabled ? (state.awaitingInput ? 'waiting' : 'active') : 'paused',
    phase: state.awaitingInput ? 'awaiting_input' : state.phase,
    jobId: state.jobId,
    planPath: state.planPath,
    awaitingInput: state.awaitingInput,
    deferredCount: Object.keys(state.deferred || {}).filter((id) => open.some((t) => t.id === id)).length,
    lastCompletedAt: state.lastCompletedAt,
    lastSummary: state.lastSummary,
    model: cfg.model || 'qwen4-35b-a3b-unlocked',
  };
}
