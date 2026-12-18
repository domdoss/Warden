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
import { spawn } from 'child_process';
import { getWorkTasks, updateWorkTask, getProject, getActivePlan, setActivePlan, updateProject, getTaskById, deleteTask, getRouterState, setRouterState, type WorkTask } from './db.js';
import { OLLAMA_URL, WORKSPACE_ROOT } from './config.js';
import { runDeepResearch } from './deep-research.js';
import { OWNER_JID, type ScheduledTask } from './types.js';
import {
  readGoalHeartbeatConfig,
  writeGoalHeartbeatConfig,
  DEFAULT_TASK_LOOP_GOAL,
  type GoalHeartbeatConfig,
} from './goal-heartbeat.js';
import {
  parseDefinitionOfDone,
  formatDefinitionOfDoneForPrompt,
  extractDoneEvidence,
  verifyDoneEvidence,
  stripDoneEvidenceLine,
} from './definition-of-done.js';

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
  runWorker(prompt: string, model: string, opts?: { tools?: string[] }): Promise<{ content: string; exitCode: number | null }>;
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
  lastTaskId: string | null;
  lastTaskParentId: string | null;
  consecutiveFailures: number;
  failedRetries: Record<string, number>;
  deferred: Record<string, DeferredEntry>;
  awaitingInput: boolean;
  answers: string | null;
  /** Signature of the plan last pre-flight validated (graph + artifact). */
  validatedSig?: string;
}

/**
 * The plan IS the loop config. Run state lives on the active plan row
 * (projects.active), with the plan's loop_prompt as the standing goal.
 * The legacy goal-heartbeat.json is still read for migration/lastInjectedAt
 * (its nudge feature is separate), but it is no longer the loop's switch.
 */
function readLoopConfig(): GoalHeartbeatConfig {
  const gh = readGoalHeartbeatConfig();
  let p = getActivePlan();
  if (!p) {
    // One-time migration: adopt the project named in the legacy goal-heartbeat
    // config (Cloud Bot etc.) and copy its loop fields onto the plan.
    const legacyId = (gh.projectId || '').trim();
    const legacy = legacyId ? getProject(legacyId) : undefined;
    if (legacy) {
      setActivePlan(legacy.id);
      const loopPrompt = (legacy.loop_prompt || '').trim() || (gh.goal || '').trim() || (legacy.description || '').trim();
      updateProject(legacy.id, {
        loop_prompt: loopPrompt,
        loop_enabled: gh.enabled ? 1 : 0,
        loop_interval: gh.intervalMinutes || 5,
        loop_model: gh.model || legacy.loop_model || '',
        loop_armed_at: gh.armedAt || null,
      });
      p = getProject(legacy.id);
    }
  }
  if (!p) {
    return {
      enabled: false,
      goal: gh.goal || '',
      intervalMinutes: gh.intervalMinutes || 5,
      lastInjectedAt: gh.lastInjectedAt,
      projectId: null,
      armedAt: null,
      model: gh.model || '',
    };
  }
  return {
    enabled: !!p.loop_enabled,
    goal: (p.loop_prompt || '').trim() || (p.description || '').trim(),
    intervalMinutes: Number(p.loop_interval) >= 1 ? Math.round(Number(p.loop_interval)) : 5,
    lastInjectedAt: gh.lastInjectedAt,
    projectId: p.id,
    armedAt: p.loop_armed_at || null,
    model: (p.loop_model || '').trim() || 'qwen4-35b-a3b-unlocked',
  };
}

function writeLoopConfig(cfg: GoalHeartbeatConfig): void {
  const p = (cfg.projectId ? getProject(cfg.projectId) : undefined) || getActivePlan();
  if (!p) {
    writeGoalHeartbeatConfig(cfg);
    return;
  }
  updateProject(p.id, {
    loop_enabled: cfg.enabled ? 1 : 0,
    loop_prompt: cfg.goal || '',
    loop_interval: Math.max(1, Math.round(Number(cfg.intervalMinutes) || 5)),
    loop_model: cfg.model || '',
    loop_armed_at: cfg.armedAt || null,
  });
}

function taskTools(t: WorkTask): string[] {
  try {
    const v = JSON.parse(String(t.tools || '[]'));
    return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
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
    lastTaskId: null,
    lastTaskParentId: null,
    consecutiveFailures: 0,
    failedRetries: {},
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
      failedRetries: j && typeof j.failedRetries === 'object' && j.failedRetries ? j.failedRetries : {},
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

/** Statuses that need no more loop work: completed, cancelled, or review
 *  (finished/no checker or parked for owner attention). */
const TERMINAL_LOOP_STATUSES = new Set(['completed', 'cancelled', 'review']);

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
    // Explicit order wins (per project / per parent), then priority/age.
    const oa = Number(a.position) || 0;
    const ob = Number(b.position) || 0;
    if (oa !== ob) return oa - ob;
    const pa = PRIORITY_RANK[String(a.priority || 'medium')] ?? 2;
    const pb = PRIORITY_RANK[String(b.priority || 'medium')] ?? 2;
    if (pa !== pb) return pa - pb;
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });
}

/** Every task of the active project (or all tasks when unscoped), including
 *  completed ones so parent/child completion can be judged. */
function projectTasksFor(projectId: string | null): WorkTask[] {
  return getWorkTasks().filter((t) => !projectId || t.project_id === projectId);
}

function childrenIndex(tasks: WorkTask[]): Map<string, WorkTask[]> {
  const byParent = new Map<string, WorkTask[]>();
  for (const t of tasks) {
    if (!t.parent_id) continue;
    const list = byParent.get(t.parent_id) || [];
    list.push(t);
    byParent.set(t.parent_id, list);
  }
  return byParent;
}

/** A parent is gated until all its children are completed/cancelled. */
function hasIncompleteChildren(t: WorkTask, byParent: Map<string, WorkTask[]>): boolean {
  const kids = byParent.get(t.id) || [];
  return kids.some((k) => k.status !== 'completed' && k.status !== 'cancelled');
}

/** Dependency graph: JSON array of prerequisite task ids (layered on parent/child). */
function taskDependsOn(t: WorkTask): string[] {
  try {
    const raw = (t as any).depends_on;
    if (!raw) return [];
    const v = JSON.parse(String(raw));
    return Array.isArray(v) ? v.map((x: any) => String(x || '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function isRunnablePending(t: WorkTask, byParent: Map<string, WorkTask[]>): boolean {
  if (t.status !== 'pending' || Number(t.deferred) || hasIncompleteChildren(t, byParent)) return false;
  const deps = taskDependsOn(t);
  if (deps.length) {
    const byId = new Map(getWorkTasks().map((x) => [x.id, x]));
    for (const d of deps) {
      const dep = byId.get(d);
      if (!dep) continue; // unknown dep — ignore rather than deadlock
      if (dep.status !== 'completed' && dep.status !== 'cancelled') return false;
    }
  }
  return true;
}

/** Pure grouping parents (children, no test_command of their own) close
 *  automatically once every child is done. Parents WITH a test_command run as
 *  a task after their children and must pass their own checker. */
function autoCompleteGroupParents(projectId: string | null): number {
  const all = projectTasksFor(projectId);
  const byParent = childrenIndex(all);
  let done = 0;
  for (const t of all) {
    if (t.status !== 'pending') continue;
    const kids = byParent.get(t.id) || [];
    if (kids.length === 0) continue;
    if (kids.some((k) => k.status !== 'completed' && k.status !== 'cancelled')) continue;
    if ((t.test_command || '').trim()) continue;
    const dod = parseDefinitionOfDone(t.definition_of_done);
    if (!dod.ok) continue; // missing checklist: let dispatch gate park it for planning
    const evidence = dod.items.map((it) => ({
      criterion: it.criterion,
      evidence: `auto-completed: all ${kids.length} child task(s) completed`,
    }));
    updateWorkTask(t.id, {
      status: 'completed',
      summary: 'completed automatically (all subtasks done)',
      completion_evidence: JSON.stringify(evidence),
    });
    done++;
  }
  return done;
}

/** Run the host-side test gate without blocking Warden's event loop. spawnSync
 *  froze the whole status API (dashboard pill, telemetry, task-loop) for up to
 *  three minutes while a test suite ran. */
function runTestCommand(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('bash', ['-lc', cmd], { stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(false);
    }, 180_000);
    const t: any = timer;
    if (t && typeof t.unref === 'function') t.unref();
    child.on('error', () => finish(false));
    child.on('exit', (code, signal) => finish(code === 0 && signal === null));
  });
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
    definition_of_done: t.definition_of_done || null,
    position: Number(t.position) || 0,
    parent_id: t.parent_id || null,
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
  const cfg = readLoopConfig();
  if (!cfg.enabled) return;
  const st = readTaskLoopState();
  if (st.awaitingInput) return;
  // Respect a delayed arm time ("finish them tonight", in N minutes) instead
  // of firing immediately and discarding armedAt.
  if (cfg.armedAt) {
    const armedMs = Date.parse(cfg.armedAt);
    if (Number.isFinite(armedMs) && armedMs > Date.now()) {
      delayMs = armedMs - Date.now();
    }
  }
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
  previousSummary: string,
): string {
  const project = task.project_id ? getProject(task.project_id) : null;
  // Standing goal: explicit loop goal, else the project's own instructions
  // (description) when the loop is scoped to a project, else the default.
  const goal = (cfg.goal || '').trim()
    || (project?.description || '').trim()
    || DEFAULT_TASK_LOOP_GOAL;
  const testLine = task.test_command
    ? `Test command (the host runs this after you): ${task.test_command}`
    : 'No explicit test command. Verify the deliverable against the Done-when criteria.';
  const dod = parseDefinitionOfDone(task.definition_of_done);
  const dodBlock = dod.ok
    ? formatDefinitionOfDoneForPrompt(dod.items)
    : '(missing definition_of_done — the task should not have started)';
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
    '',
    'DEFINITION OF DONE (declared before start — every item must be backed by evidence):',
    dodBlock,
    previousSummary ? `Previous step summary (handoff — do not redo that work):\n${previousSummary}` : '',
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
    '- The host will NOT mark the task complete without a DONE_EVIDENCE line covering every definition-of-done item. End your final message with exactly one line:',
    '  DONE_EVIDENCE: [{"criterion":"<checklist item>","evidence":"<concrete proof: command output, file path/content, observation, or n/a: reason>"}]',
    '  One entry per definition-of-done item in order; never invent evidence — run the check and report what it actually produced.',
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
  // Only pending/in_progress non-deferred work is runnable. Failed, review
  // (worker finished, waiting for the owner) and deferred tasks are not — so
  // a queue of only those still reaches the "ask all deferrals at once" step.
  const runnable = all.filter((t) => !Number(t.deferred) && (t.status === 'pending' || t.status === 'in_progress'));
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

// ── Plan-mode improvements: pre-flight validation, artifact, Mercury
// validator, research-step dispatch ────────────────────────────────────────

const PLANS_ARTIFACT_DIR = path.join(
  WORKSPACE_ROOT.replace(/^~(?=\/|$)/, process.env.HOME ?? ''),
  'plans',
);

function slugForPlan(s: string): string {
  return String(s || 'plan').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'plan';
}

/** Persist the plan artifact at ~/Warden/plans/<slug>.md (goal/approach/steps/
 *  risks/verification) the first time the loop sees the project. */
function writePlanArtifact(projectId: string | null): string | null {
  try {
    const project = projectId ? getProject(projectId) : null;
    const name = project?.name || (projectId || 'plan');
    const tasks = projectTasksFor(projectId);
    if (tasks.length === 0) return null;
    fs.mkdirSync(PLANS_ARTIFACT_DIR, { recursive: true });
    const file = path.join(PLANS_ARTIFACT_DIR, `${slugForPlan(name)}.md`);
    const goal = (project?.loop_prompt || project?.description || '').trim() || DEFAULT_TASK_LOOP_GOAL;
    const lines: string[] = [`# ${name}`, '', '## Goal', goal, '', '## Approach', 'Ordered task breakdown executed by the task loop (Atlas).', '', '## Steps'];
    const ordered = [...tasks].sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0));
    for (const t of ordered) {
      const dod = parseDefinitionOfDone(t.definition_of_done);
      const dodTxt = dod.ok ? dod.items.map((i) => `${i.criterion} — ${i.proof}`).join('; ') : '(no checklist)';
      lines.push(`- [${t.status}] ${t.title}${t.parent_id ? ` (parent ${t.parent_id})` : ''}`);
      lines.push(`  - DoD: ${dodTxt}`);
      if (t.test_command) lines.push(`  - Test: \`${t.test_command}\``);
    }
    lines.push('', '## Verification', 'Host test_command + definition-of-done evidence + Mercury binary validator.');
    lines.push('', '## Risks', '- Steps without a test_command park in review for the owner.');
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf-8');
    return file;
  } catch {
    return null;
  }
}

interface PlanValidation {
  fatal: string[];
  warnings: string[];
}

/** Deterministic pre-flight graph validation: no self/cyclic depends_on, no
 *  missing parents/deps, and a warning for any step missing its DoD. */
function validatePlanGraph(projectId: string | null): PlanValidation {
  const tasks = projectTasksFor(projectId);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const fatal: string[] = [];
  const warnings: string[] = [];
  for (const t of tasks) {
    if (t.status === 'completed' || t.status === 'cancelled') continue;
    if (t.parent_id && t.parent_id === t.id) fatal.push(`task [${t.id}] is its own parent`);
    if (t.parent_id && !byId.has(t.parent_id)) warnings.push(`[${t.id}] ${oneLine(t.title, 40)} has missing parent ${t.parent_id}`);
    const dod = parseDefinitionOfDone(t.definition_of_done);
    if (!dod.ok) warnings.push(`missing definition_of_done: ${oneLine(t.title, 40)}`);
    for (const d of taskDependsOn(t)) {
      if (d === t.id) fatal.push(`task [${t.id}] depends on itself`);
      else if (!byId.has(d)) warnings.push(`[${t.id}] depends on unknown task ${d}`);
    }
  }
  const mark = new Map<string, number>();
  const hasCycle = (id: string): boolean => {
    const m = mark.get(id) || 0;
    if (m === 1) return true;
    if (m === 2) return false;
    mark.set(id, 1);
    for (const d of taskDependsOn(byId.get(id)!)) {
      if (byId.has(d) && hasCycle(d)) return true;
    }
    mark.set(id, 2);
    return false;
  };
  for (const t of tasks) {
    if (hasCycle(t.id)) { fatal.push(`dependency cycle involving [${t.id}]`); break; }
  }
  return { fatal, warnings };
}

const MERCURY_VALIDATOR_SYSTEM = `You are Warden's task validator. Given a task's definition-of-done checklist and the worker's DONE_EVIDENCE, decide whether every item is backed by concrete proof (a command output, file path, observation, or a genuine "n/a: reason").
Return ONLY JSON: {"pass": true|false, "missing": ["<DoD item>", ...]}.
A "pass" requires EVERY item to have concrete, non-invented evidence. Vague claims ("it works"), invented evidence, or a lazy n/a on a checkable item = fail.`;

/** Mercury binary validator: {pass, missing} for a step's evidence vs its DoD.
 *  Returns null when Mercury is unconfigured or the call fails — the
 *  deterministic evidence gate stays the source of truth in that case. */
async function mercuryValidate(
  task: WorkTask,
  evidence: unknown,
  evidenceJson: string,
): Promise<{ pass: boolean; missing: string[] } | null> {
  const model = (getRouterState('mercury:model') || '').replace(/^local:/, '').trim();
  if (!model) return null;
  try {
    const dod = parseDefinitionOfDone(task.definition_of_done);
    if (!dod.ok) return null;
    const dodText = dod.items.map((it, i) => `${i + 1}. ${it.criterion} — ${it.proof}`).join('\n');
    const evText = Array.isArray(evidence) ? JSON.stringify(evidence) : (evidenceJson || '(none)');
    const resp = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        model,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: MERCURY_VALIDATOR_SYSTEM },
          { role: 'user', content: `DOD:\n${dodText}\n\nEVIDENCE:\n${evText}\n\nVERDICT:` },
        ],
      }),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as any;
    const raw = String(data?.message?.content || '').trim();
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) { try { parsed = JSON.parse(m[0]); } catch { /* ignore */ } }
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.pass !== 'boolean') return null;
    const missing = Array.isArray(parsed.missing) ? parsed.missing.map(String).filter(Boolean) : [];
    return { pass: parsed.pass, missing };
  } catch {
    return null;
  }
}

/** Detect a research step: DoD says "research report ... exists" (or the title
 *  is "research <query>"). Returns the research query, or null. */
function researchStepQuery(t: WorkTask): string | null {
  const title = String(t.title || '').trim();
  const m = title.match(/^(?:deep\s+)?research\b[\s:—-]+(.+)$/i);
  if (m && m[1].trim()) return m[1].trim();
  const dod = String(t.definition_of_done || '');
  if (/research\s+report/i.test(dod) && /\bexists\b/i.test(dod)) {
    return (String(t.description || '').replace(/\s+/g, ' ').trim() || title).slice(0, 500) || title;
  }
  return null;
}

/** Build a DONE_EVIDENCE message for a research step from its report path. */
function researchDoneContent(t: WorkTask, reportPath: string): string {
  const dod = parseDefinitionOfDone(t.definition_of_done);
  const items = dod.ok ? dod.items.map((it) => it.criterion) : [t.title];
  const ev = items.map((c) => ({ criterion: c, evidence: `research report: ${reportPath}` }));
  return `Deep research complete — report written to ${reportPath}.\nDONE_EVIDENCE: ${JSON.stringify(ev)}`;
}

/** End task mode (the planning session): called when the loop completes,
 *  fails, or is stopped by the owner. */
function endTaskMode(): void {
  try {
    setRouterState('task:mode', '0');
    setRouterState('task:phase', '');
    setRouterState('task:start_pending', '0');
    setRouterState('task:last_plan_sig', '');
    setRouterState('task:project_id', '');
    setRouterState('task:briefing_pending', '0');
    setRouterState('task:handoff_confirmed', '0');
    setRouterState('task:proposed_project_id', '');
    setRouterState('task:proposed_project_name', '');
    setRouterState('task:briefing', '');
    setRouterState('task:briefing_start', '');
  } catch { /* best effort */ }
}

export async function runTaskLoopStep(): Promise<void> {
  if (!deps) return;
  const state0 = readTaskLoopState();
  if (state0.busy) return;
  state0.busy = true;
  writeTaskLoopState(state0);

  const state = state0;
  try {
    const cfg = readLoopConfig();
    if (!cfg.enabled) { state.busy = false; writeTaskLoopState(state); return; }
    if (cfg.armedAt) {
      const armedMs = Date.parse(cfg.armedAt);
      if (Number.isFinite(armedMs) && armedMs > Date.now()) {
        state.busy = false;
        writeTaskLoopState(state);
        scheduleLoopTick(armedMs - Date.now());
        return;
      }
      writeLoopConfig({ ...cfg, armedAt: null });
    }
    const projectId = (cfg.projectId || '').trim() || null;

    // Pre-flight plan validation: once per plan signature — deterministic graph
    // checks (cycles, orphan deps, missing DoD) + plan artifact write before
    // any execution starts.
    try {
      const ptasks = projectTasksFor(projectId);
      const sig = ptasks.map((t) => `${t.id}:${t.status}:${t.title}`).join('|') + '|' + (cfg.goal || '');
      if (ptasks.length > 0 && state.validatedSig !== sig) {
        state.validatedSig = sig;
        const pv = validatePlanGraph(projectId);
        writePlanArtifact(projectId);
        writeTaskLoopState(state);
        if (pv.fatal.length) {
          if (deps) deps.notify(`TASK LOOP ⚠ plan invalid — not starting:\n- ${pv.fatal.join('\n- ')}`, 'task-loop');
          writeLoopConfig({ ...cfg, enabled: false, armedAt: null });
  endTaskMode();
          state.busy = false;
          writeTaskLoopState(state);
          return;
        }
        if (pv.warnings.length > 0) {
          if (deps) deps.notify(`TASK LOOP ⚠ plan pre-flight — ${pv.warnings.length} warning(s):\n- ${pv.warnings.slice(0, 6).join('\n- ')}`, 'task-loop');
        }
      }
    } catch { /* non-fatal */ }

    // Host-side test gate: an in_progress task with a test_command is verified
    // here. If it passes AND the declared definition-of-done checklist has
    // complete recorded evidence, mark completed without trusting prose.
    let all = openTasks(projectId);
    for (const t of all.filter((x) => x.status === 'in_progress' && x.test_command)) {
      const dodGate = parseDefinitionOfDone(t.definition_of_done);
      if (!dodGate.ok) continue;
      const recorded = t.completion_evidence
        ? extractDoneEvidence(`DONE_EVIDENCE: ${t.completion_evidence}`)
        : null;
      const evGate = verifyDoneEvidence(dodGate.items, recorded);
      if (!evGate.ok) continue;
      if (await runTestCommand(String(t.test_command))) {
        updateWorkTask(t.id, { status: 'completed' });
        state.lastCompletedAt = new Date().toISOString();
        state.lastSummary = `verified ${t.title}`;
        state.consecutiveFailures = 0;
        delete state.deferred[t.id];
        delete state.failedRetries[t.id];
      }
    }
    all = openTasks(projectId);
    const groupedParents = autoCompleteGroupParents(projectId);
    if (groupedParents > 0) {
      all = openTasks(projectId);
      if (deps) deps.notify(`TASK LOOP ✓ ${groupedParents} parent task(s) completed (all subtasks done).`, 'task-loop');
    }
    const planSteps = projectTasksFor(projectId);
    const allDone = planSteps.length > 0
      && planSteps.every((t) => TERMINAL_LOOP_STATUSES.has(t.status));
    if (all.length === 0 || (allDone && !all.some((t) => t.status === 'failed'))) {
      // Ask deferrals if any.
      if (maybeAskDeferred(projectId, state)) { state.busy = false; writeTaskLoopState(state); return; }
      // Plan complete: every step is completed/cancelled/review → send the final
      // confirmation report and turn the loop OFF so the UI doesn't look
      // stuck "active" on the last task. (If the plan is empty — no steps at
      // all — keep the old stay-enabled idle behavior so the loop can pick up
      // tasks added later.)
      if (allDone) {
        const plan = projectId ? getProject(projectId) : null;
        const doneCount = planSteps.filter((t) => t.status === 'completed').length;
        const reviewCount = planSteps.filter((t) => t.status === 'review').length;
        if (deps) {
          const summary = (state.lastSummary || '').trim();
          const head = reviewCount > 0
            ? `TASK LOOP 👁 PLAN FINISHED — ${plan ? plan.name : 'plan'}: ${doneCount}/${planSteps.length} steps completed, ${reviewCount} need review.`
            : `TASK LOOP ✓ PLAN COMPLETE — ${plan ? plan.name : 'plan'}: ${doneCount}/${planSteps.length} steps completed.`;
          deps.notify(
            `${head}${summary ? `\nLast step: ${summary}` : ''}`,
            'task-loop',
          );
        }
        writeLoopConfig({ ...cfg, enabled: false, armedAt: null });
  endTaskMode();
        // Unload the finished plan from the chamber so a later bare start cannot
        // re-fire the completed plan; it must be explicitly loaded again.
        if (projectId) updateProject(projectId, { active: 0, loop_enabled: 0, loop_armed_at: null });
        state.phase = 'idle';
        state.currentTaskId = null;
        state.jobId = null;
        state.planPath = null;
        state.busy = false;
        writeTaskLoopState(state);
        return;
      }
      // No open tasks yet (empty plan / waiting) — stay enabled and idle so
      // START keeps watching for newly added tasks.
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      state.busy = false;
      writeTaskLoopState(state);
      scheduleLoopTick(Math.max(1, cfg.intervalMinutes || 5) * 60_000);
      return;
    }

    // 1. Resume an in_progress task if attempts remain; an exhausted one is
    //    parked as failed until the rest of the queue has been tried.
    let chosen: WorkTask | undefined;
    let parkedFailed = 0;
    for (const t of all.filter((x) => x.status === 'in_progress')) {
      const attempts = Number(t.attempts) || 0;
      if (attempts >= MAX_TASK_ATTEMPTS) {
        updateWorkTask(t.id, { status: 'failed', attempts: 0, deferred: 0, completion_evidence: '' });
        delete state.deferred[t.id];
        state.consecutiveFailures = (Number(state.consecutiveFailures) || 0) + 1;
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
      if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        if (deps) {
          deps.notify(
            `TASK LOOP ⏸ paused — ${state.consecutiveFailures} consecutive task failure(s). Fix the failing task/test, then restart the loop.`,
            'task-loop',
          );
        }
        writeLoopConfig({ ...cfg, enabled: false, armedAt: null });
  endTaskMode();
        state.phase = 'idle';
        state.currentTaskId = null;
        state.jobId = null;
        state.planPath = null;
        state.lastSummary = `paused after ${state.consecutiveFailures} consecutive failures`;
        writeTaskLoopState(state);
        return;
      }
    }

    // 2. Otherwise pick the next runnable pending task in explicit position
    //    order; a parent waits until all of its subtasks are completed.
    if (!chosen) {
      const byParent = childrenIndex(projectTasksFor(projectId));
      const pick = sortPending(all.filter((t) => isRunnablePending(t, byParent)))[0];
      if (pick) chosen = pick;
    }

    // 2b. Nothing runnable left: deferred tasks need the user's answers first.
    if (!chosen && maybeAskDeferred(projectId, state)) {
      state.busy = false;
      writeTaskLoopState(state);
      return;
    }

    // 2c. Retry pass: only when the rest is done, requeue still-retryable
    //     failed tasks at the top ONCE; if they fail again the loop stops so a
    //     test that cannot be fixed does not loop forever.
    if (!chosen) {
      const failedNow = all.filter((t) => t.status === 'failed');
      const retryable = failedNow.filter((t) => (Number(state.failedRetries?.[t.id]) || 0) < 1);
      if (retryable.length > 0) {
        for (const t of retryable) {
          state.failedRetries[t.id] = (Number(state.failedRetries[t.id]) || 0) + 1;
          updateWorkTask(t.id, { status: 'pending', attempts: 0, deferred: 0, priority: 'urgent', completion_evidence: '' });
        }
        const refreshed = openTasks(projectId);
        const byParent = childrenIndex(projectTasksFor(projectId));
        const retryQueue = refreshed.filter((t) => isRunnablePending(t, byParent));
        chosen = sortPending(retryQueue)[0];
        if (deps) {
          deps.notify(`TASK LOOP ↻ retrying ${retryable.length} failed task(s) from the top.`, 'task-loop');
        }
      } else if (failedNow.length > 0) {
        if (deps) {
          deps.notify(
            `TASK LOOP ⛔ STOPPED — ${failedNow.length} task(s) failed after retries: ${failedNow.map((t) => `[${t.id}] ${oneLine(t.title, 60)}`).join(', ')}. Fix the task/test and reopen it, then restart the loop.`,
            'task-loop',
          );
        }
        writeLoopConfig({ ...cfg, enabled: false, armedAt: null });
  endTaskMode();
        state.phase = 'idle';
        state.currentTaskId = null;
        state.jobId = null;
        state.planPath = null;
        state.lastSummary = `stopped: ${failedNow.length} failed task(s) could not be fixed`;
        writeTaskLoopState(state);
        return;
      }
    }

    if (!chosen) {
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      state.busy = false;
      writeTaskLoopState(state);
      scheduleLoopTick(Math.max(1, cfg.intervalMinutes || 5) * 60_000);
      return;
    }

    // Evidence discipline gate: a task cannot start without a declared
    // definition-of-done checklist (proof per item, or n/a with a reason).
    const dodCheck = parseDefinitionOfDone(chosen.definition_of_done);
    if (!dodCheck.ok) {
      const msg = `NOT STARTED — definition_of_done required before the task loop can run this task (${dodCheck.error}). Add a proof checklist and reopen as pending.`;
      updateWorkTask(chosen.id, { status: 'review', summary: msg });
      state.lastSummary = msg.slice(0, 240);
      if (deps) {
        deps.notify(
          `TASK LOOP ⚠ [${chosen.id}] ${oneLine(chosen.title, 80)} — ${msg}`,
          'task-loop',
        );
      }
      writeTaskLoopState(state);
      chainNextSoon(projectId);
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

    // Minimal context: only pass a handoff from the previous task when this
    // task is a direct sibling under the same parent (or a retry of the same
    // task). Independent tasks start with no prior-task summary.
    const sameTask = state.lastTaskId === chosen.id;
    const sameParentSibling = !!chosen.parent_id && state.lastTaskParentId === chosen.parent_id;
    const previousSummary = (sameTask || sameParentSibling) ? (state.lastSummary || '') : '';
    const prompt = buildWorkerPrompt(chosen, cfg, planPath, state.answers, jobId, previousSummary);
    // Automated plan mode: the plan is authored on Vulkan (the seat), and the
    // execution worker always runs on Atlas (the fast model). No manual toggle.
    const atlasModel = (getRouterState('atlas:model') || '').trim().replace(/^local:/, '');
    const model = atlasModel || (cfg.model || '').trim().replace(/^local:/, '') || 'qwen4-35b-a3b-unlocked';
    const stepTools = taskTools(chosen);
    try { console.error(`[task-loop] step ${chosen.id} tools=${stepTools.length ? stepTools.join(',') : 'default'} model=${model}`); } catch { /* ignore */ }
    let worker: { content: string; exitCode: number | null };
    // Babysitter: a 5-minute check-in while a step is running so a stalled step
    // is visible/accounted for, not a silent hang.
    const watchdog = setInterval(() => {
      try {
        const mins = Math.max(1, Math.round((Date.now() - (state.startedAt || Date.now())) / 60000));
        deps?.notify(`TASK LOOP ⏱ check-in — [${chosen.id}] still running (${mins}m, phase ${state.phase})`, 'task-loop');
      } catch { /* best effort */ }
    }, 5 * 60 * 1000);
    const wd: any = watchdog;
    if (wd && typeof wd.unref === 'function') wd.unref();
    try {
      // Research steps dispatch the deep-research pipeline as their worker body
      // (one pipeline, three doors — see deep-research.ts).
      const rq = researchStepQuery(chosen);
      if (rq) {
        try {
          const rs = await runDeepResearch(rq);
          const reportPath = rs.reportPath || '';
          worker = (rs.phase === 'done' && reportPath)
            ? { content: researchDoneContent(chosen, reportPath), exitCode: 0 }
            : { content: `deep research failed: ${rs.error || rs.phase}`, exitCode: 1 };
        } catch (err: any) {
          worker = { content: `deep research error: ${String(err?.message ?? err)}`, exitCode: 1 };
        }
      } else {
        worker = await deps.runWorker(prompt, model, { tools: stepTools });
      }
    } catch (err: any) {
      worker = { content: `worker error: ${String(err?.message ?? err)}`, exitCode: 1 };
    } finally {
      clearInterval(watchdog);
    }
    const content = cleanText(worker?.content || '');

    // Stopped while the worker was running? Discard its result and stay idle.
    if (!readLoopConfig().enabled) {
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
      updateWorkTask(chosen.id, { status: 'pending', deferred: 1, attempts: 0, completion_evidence: '' });
      delete state.failedRetries[chosen.id];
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

    // Evidence gate: every declared definition-of-done item must be backed by
    // concrete evidence in the worker's final message before the task can be
    // marked completed (or parked for review).
    const evidenceItems = extractDoneEvidence(content);
    const evidenceGate = verifyDoneEvidence(dodCheck.items, evidenceItems);
    let outcome: 'completed' | 'review' | 'retry';
    if (!evidenceGate.ok) {
      outcome = 'retry';
      if (deps) {
        deps.notify(
          `TASK LOOP ↻ ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 80)} — completion evidence incomplete: ${oneLine(evidenceGate.error || 'invalid DONE_EVIDENCE', 240)}`,
          'task-loop',
        );
      }
    } else {
      // Mercury binary validator — an independent model check of the evidence
      // against the DoD. Unavailable => skip (the deterministic gate stays the
      // source of truth). A confident fail sends the task back for a retry.
      const mcheck = await mercuryValidate(chosen, evidenceItems, evidenceGate.json || '');
      if (mcheck && !mcheck.pass) {
        outcome = 'retry';
        if (deps) {
          deps.notify(
            `TASK LOOP ↻ ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 80)} — mercury validator: incomplete${mcheck.missing.length ? ` (missing: ${oneLine(mcheck.missing.join('; '), 200)})` : ''}`,
            'task-loop',
          );
        }
      } else if (chosen.test_command) {
        // Host test gate. A task with a test_command completes only if it passes
        // AND evidence covers every checklist item.
        state.phase = 'testing';
        writeTaskLoopState(state);
        updateWorkTask(chosen.id, { completion_evidence: evidenceGate.json || '' });
        outcome = (await runTestCommand(String(chosen.test_command))) ? 'completed' : 'retry';
      } else {
        // A task WITHOUT a test_command never self-completes from the worker's
        // prose — it is parked in `review` for the owner with its evidence.
        updateWorkTask(chosen.id, { completion_evidence: evidenceGate.json || '' });
        outcome = 'review';
      }
    }

    if (outcome === 'completed' || outcome === 'review') {
      const finalStatus = outcome === 'completed' ? 'completed' : 'review';
      const summaryText = stripDoneEvidenceLine(content);
      const stepSummary = oneLine(summaryText, 400);
      updateWorkTask(chosen.id, { status: finalStatus, summary: stepSummary });
      state.lastCompletedAt = new Date().toISOString();
      state.lastSummary = oneLine(summaryText, 240);
      state.lastTaskId = chosen.id;
      state.lastTaskParentId = chosen.parent_id || null;
      state.consecutiveFailures = 0;
      state.phase = 'idle';
      state.currentTaskId = null;
      state.jobId = null;
      state.planPath = null;
      delete state.deferred[chosen.id];
      delete state.failedRetries[chosen.id];
      // Clear stored answers once no deferred tasks remain open.
      const deferredRemain = getWorkTasks().some((t) => isOpen(t) && Number(t.deferred));
      if (!deferredRemain) state.answers = null;
      if (deps) {
        const summaryLine = oneLine(summaryText, 240);
        const evidenceNote = `${dodCheck.items.length}/${dodCheck.items.length} proof items evidenced`;
        if (outcome === 'completed') {
          deps.notify(
            `TASK LOOP ✓ ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 80)} — test passed (${evidenceNote})${summaryLine ? `\n${summaryLine}` : ''}`,
            'task-loop',
          );
        } else {
          deps.notify(
            `TASK LOOP 👁 ${jobId} — [${chosen.id}] ${oneLine(chosen.title, 80)} — needs review (no test_command; ${evidenceNote})${summaryLine ? `\n${summaryLine}` : ''}`,
            'task-loop',
          );
        }
      }
      writeTaskLoopState(state);
      // If only deferred tasks remain, ask all questions now; otherwise keep
      // chaining straight into the next task without waiting for the interval.
      if (!maybeAskDeferred(projectId, state)) chainNextSoon(projectId);
    } else {
      // Leave in_progress so the next fire retries it (bounded by attempts) —
      // clear evidence from this attempt so a stale proof cannot complete a
      // later retry, then chain immediately instead of idling.
      updateWorkTask(chosen.id, { completion_evidence: '' });
      state.phase = 'executing';
      writeTaskLoopState(state);
      chainNextSoon(projectId);
    }
  } catch (err: any) {
    state.phase = 'idle';
    state.lastSummary = `loop error: ${String(err?.message ?? err)}`;
    try {
      const c = readLoopConfig();
      const mins = Math.max(1, Number(c.intervalMinutes) || 5);
      deps?.notify(`TASK LOOP ⚠ loop error: ${String(err?.message ?? err).slice(0, 240)} — retrying in ${mins}m`, 'task-loop');
      if (c.enabled && !state.awaitingInput) scheduleLoopTick(mins * 60_000);
    } catch { /* best effort */ }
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
const LOOP_GO_RE = /\b(?:task\s+|nudge\s+)?loop(?:\s+mode)?\s*(?:on|go|start|run)\b(?!\s+(?:your|its|their|our)\b)/i;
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
// ── Task mode (planning phase) chat commands ────────────────────────────────
// Task mode = the planning phase: the seat runs on Vulkan to author the goal
// + tasks; it flips off automatically once the plan exists. Execution is a
// separate, explicit action (handleTaskLoopChatCommand / START button).
const TASK_MODE_ON_RE = /\b(?:enter|start|turn\s+on|enable|switch\s+(?:in)?to|go\s+(?:in)?to|begin|do|use|open)\s+(?:the\s+)?(?:task|plan)\s+mode\b|\b(?:the\s+)?(?:task|plan)\s+mode\s*(?:on|go|start|begin|again)\b/i;
const TASK_MODE_OFF_RE = /\b(?:exit|leave|stop|end|turn\s+off|disable|cancel)\s+(?:the\s+)?(?:task|plan)\s+mode\b|\b(?:the\s+)?(?:task|plan)\s+mode\s*(?:off|stop|end)\b/i;

/** Deterministic chat hook for task mode (planning phase). Returns true when
 *  the text was a task-mode command. */
export function handleTaskModeChatCommand(text: string): boolean {
  const t = cleanText(text).trim();
  if (!t) return false;
  const cur = getRouterState('task:mode') === '1';
  if (TASK_MODE_OFF_RE.test(t)) {
    if (cur) {
      endTaskMode();
      if (deps) deps.notify('TASK MODE off — back to Atlas.', 'task-loop');
    }
    return true;
  }
  if (TASK_MODE_ON_RE.test(t)) {
    if (!cur) {
      setRouterState('task:mode', '1');
      setRouterState('task:phase', 'briefing');
      setRouterState('task:start_pending', '0');
      setRouterState('task:last_plan_sig', '');
      setRouterState('task:briefing_start', new Date().toISOString());
      setRouterState('task:briefing', '');
      setRouterState('task:project_id', '');
      setRouterState('task:briefing_pending', '0');
      setRouterState('task:handoff_confirmed', '0');
      setRouterState('task:proposed_project_id', '');
      setRouterState('task:proposed_project_name', '');
      if (deps) deps.notify('TASK MODE on', 'task-loop');
    }
    return true;
  }
  return false;
}

let confirmStartFired = false;

/** True when the last handleTaskLoopChatCommand call started the loop from a
 *  bare yes/go/start confirmation — the caller should skip the seat turn so
 *  the result is identical to hitting START (no chat reply). */
export function consumeTaskLoopAutoStart(): boolean {
  const v = confirmStartFired;
  confirmStartFired = false;
  return v;
}

export function handleTaskLoopChatCommand(text: string): boolean {
  const t = cleanText(text).trim();
  if (!t) return false;
  confirmStartFired = false;
  const cfg = readLoopConfig();
  const st = readTaskLoopState();

  // Pending "start it?" confirmation after task mode completes: a bare
  // yes/go/start starts the loop (the owner was just asked). Anything else
  // clears the pending flag and falls through to the normal commands.
  if (getRouterState('task:start_pending') === '1') {
    const confirm = /^\s*(?:yes+|yeah+|yep|yup|sure|ok(?:ay)?|start|go|run|do\s+it|go\s+ahead|please\s+start|start\s+it)\b/i.test(t);
    setRouterState('task:start_pending', '0');
    if (confirm) {
      const nextCfg: GoalHeartbeatConfig = { ...cfg, enabled: true, armedAt: null };
      writeLoopConfig(nextCfg);
      syncTaskLoopTask(nextCfg);
      if (getRouterState('task:mode') === '1') setRouterState('task:phase', 'executing');
      confirmStartFired = true;
      if (deps) deps.notify('TASK LOOP ▶ enabled — starting now.', 'task-loop');
      return true;
    }
  }

  // Task mode owns its own execution boundary. No generic chat loop command
  // (start/finish/stop/arm) may touch the task loop while task mode is active —
  // execution only starts from the explicit post-plan confirmation / START.
  if (getRouterState('task:mode') === '1') return false;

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

  const isStart = LOOP_START_RE.test(t) || LOOP_GO_RE.test(t) || FINISH_THEM_RE.test(t);
  if (!isStart) return false;

  setRouterState('task:start_pending', '0');
  if (getRouterState('task:mode') === '1') setRouterState('task:phase', 'executing');
  const nextCfg: GoalHeartbeatConfig = { ...cfg, enabled: true, armedAt: null };
  writeLoopConfig(nextCfg);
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
    if (Number(t.deferred)) updateWorkTask(t.id, { deferred: 0, completion_evidence: '' });
  }
  writeTaskLoopState(state);

  const cfg = readLoopConfig();
  const nextCfg: GoalHeartbeatConfig = { ...cfg, enabled: true, armedAt: null };
  writeLoopConfig(nextCfg);
  syncTaskLoopTask(nextCfg);
  return true;
}

/** Start/stop the internal loop timer from config (no scheduled_tasks row). */
export function syncTaskLoopTask(cfgIn?: GoalHeartbeatConfig): void {
  const cfg = cfgIn || readLoopConfig();
  if (!cfg.enabled) {
    cancelLoopTick();
    return;
  }
  scheduleLoopTick(150);
}

/** Stop the loop immediately: cancel the timer, kill the worker, go idle. */
export function stopTaskLoop(reason: string): void {
  const cfg = readLoopConfig();
  writeLoopConfig({ ...cfg, enabled: false, armedAt: null });
  endTaskMode();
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
  if (readLoopConfig().enabled && !st.awaitingInput) scheduleLoopTick(1000);
}

export function getTaskLoopStatus() {
  const cfg = readLoopConfig();
  const projectId = (cfg.projectId || '').trim() || null;
  const state = readTaskLoopState();
  const open = openTasks(projectId);
  const inProgress = open.find((t) => t.status === 'in_progress') || null;
  const byParent = childrenIndex(projectTasksFor(projectId));
  const pending = sortPending(open.filter((t) => isRunnablePending(t, byParent)));
  const review = open.filter((t) => t.status === 'review');
  const next = inProgress || pending[0] || null;
  return {
    enabled: cfg.enabled,
    goal: cfg.goal,
    intervalMinutes: cfg.intervalMinutes,
    projectId: cfg.projectId,
    armedAt: cfg.armedAt,
    lastInjectedAt: cfg.lastInjectedAt,
    openCount: open.length,
    reviewCount: review.length,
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
