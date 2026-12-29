/**
 * A single logical replan may need several bounded model requests. Validation
 * and assembly are pure. Only the coordinator can commit a complete proposal.
 */
import type { WorkTask } from './db.js';
import {
  type Assignment, type RunDesign, fileWorkIssue, validateAssignment, validateDependencyGraph, finalGateErrors,
} from './taskmaster-design.js';

export interface FailureInput {
  id: string;
  error: string;
  diagnostic: string;
  checks?: Record<string, any>;
  requirements: string[];
  blocked: string[];
  scope: { read: string[]; write: string[]; tools: string[] };
  harness: any;
}
export interface ReplanInput {
  requestId: string;
  projectId: string;
  objective: string;
  design?: RunDesign;
  rows: WorkTask[];
  failures: FailureInput[];
  worker: string;
  signal: AbortSignal;
  /** Checked again before each transport request, including correction. */
  current: () => boolean;
}
export type RepairDecision =
  | { id: string; kind: 'revise'; reason: string; replacements: Assignment[] }
  | { id: string; kind: 'diagnostic'; reason: string; observation: string }
  | { id: string; kind: 'question'; reason: string; question: string; changes: string }
  | { id: string; kind: 'unresolved'; reason: string };

type Request = (prompt: string, requestId: string) => Promise<unknown>;
const text = (s: unknown) => typeof s === 'string' ? s.trim() : '';
const compact = (s: unknown, limit: number) => String(s ?? '')
  .replace(/(bearer\s+|(?:password|api[_-]?key|token|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
  .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@').slice(0, limit);

export function dependencies(row: WorkTask): string[] {
  const raw = row.depends_on;
  const parsed = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : []) : raw || [];
  if (!Array.isArray(parsed) || parsed.some(x => typeof x !== 'string' || !x.trim())) {
    throw Error(`Invalid dependencies on ${row.id}`);
  }
  return [...new Set(parsed.map(x => x.trim()))];
}

function parseDecision(raw: any, failure: FailureInput, design: RunDesign | undefined,
    capabilities: (a: Assignment) => string[]): RepairDecision {
  const id = failure.id, reason = text(raw?.reason);
  if (!reason) throw Error('missing causal reason');
  if (raw.kind === 'question' && text(raw.question) && text(raw.changes)) {
    return { id, reason, kind: 'question', question: text(raw.question), changes: text(raw.changes) };
  }
  if (raw.kind === 'diagnostic' && text(raw.observation)) {
    const issue = fileWorkIssue(failure.scope?.write ?? [], failure.scope?.tools ?? [],
      failure.harness?.stages ?? [], [raw.observation]);
    if (issue) throw Error(issue);
    return { id, reason, kind: 'diagnostic', observation: text(raw.observation) };
  }
  if (raw.kind === 'unresolved') return { id, reason, kind: 'unresolved' };
  if (raw.kind !== 'revise' || (raw.replacement && raw.replacements)) throw Error('invalid repair kind or fields');
  const parts: Assignment[] = raw.replacement ? [raw.replacement] : raw.replacements;
  if (!Array.isArray(parts) || !parts.length || parts.length > 8) throw Error('expected 1 to 8 replacements');
  const covered = new Set<string>();
  for (const [i, part] of parts.entries()) {
    if (!part || typeof part !== 'object') throw Error('invalid assignment');
    if (!part.ref && parts.length === 1) part.ref = id;
    if (i === parts.length - 1 && part.ref !== id) throw Error('last replacement must retain the original task id');
    if (!Array.isArray(part.dependsOn)) throw Error('dependsOn must be an array');
    const errors = [...validateAssignment(part, design), ...capabilities(part)];
    if (errors.length) throw Error(errors.join(' / '));
    // Project authorization is the project-relative boundary enforced by
    // validateAssignment (no absolute paths or '..'); the prior assignment's
    // guessed file list is not a permanent grant. Taskmaster may add any
    // concrete project-relative targets/tools the repair needs.
    const originalStages = Array.isArray(failure.harness?.stages) ? failure.harness.stages : [];
    if (i < parts.length - 1 && part.stages.some((st: any) => String(st?.breadth || '').toLowerCase() === 'final')) {
      throw Error('cannot move the final verification gate off the final replacement');
    }
    if (i === parts.length - 1) {
      const gateErrors = finalGateErrors(originalStages, part.stages);
      if (gateErrors.length) throw Error(gateErrors.join(' / '));
    }
    if (part.worker && part.worker !== 'local') throw Error('pass two is assigned to Atlas');
    const previous = failure.harness?.limits;
    if (previous) {
      // A planner can lower limits. It cannot grant a fresh or larger budget.
      for (const [key, field] of Object.entries({ attemptS: 'attemptSeconds', checkS: 'checkSeconds',
          attemptsPerRevision: 'maxAttemptsPerRevision', maxReassessments: 'maxReassessments', stalledRuns: 'maxStagnantFailures' })) {
        const n = previous[field];
        if (typeof n === 'number' && n >= 0) {
          const k = key as keyof Assignment['limits'];
          part.limits[k] = Math.min(n, part.limits[k]);
        }
      }
    }
    for (const c of part.criterionIds) {
      if (!failure.requirements.includes(c)) throw Error(`unassigned criterion ${c}`);
      covered.add(c);
    }
  }
  for (const c of failure.requirements) if (!covered.has(c)) throw Error(`dropped criterion ${c}`);
  return { id, kind: 'revise', reason, replacements: parts };
}

/** The last piece retains the original ID, so existing consumers wait for
 * all split pieces without rewriting unrelated or completed task records. */
export function assembleRepairs(rows: WorkTask[], repairs: RepairDecision[]) {
  const existing = new Map(rows.map(row => [row.id, row]));
  const edges = new Map<string, string[]>();
  for (const row of rows) {
    if (row.status === 'cancelled') continue;
    edges.set(row.id, row.status === 'completed' ? [] : dependencies(row));
  }
  const seen = new Set<string>();
  for (const repair of repairs) {
    const row = existing.get(repair.id);
    if (!row || row.status !== 'failed') throw Error(`Stale repair ${repair.id}`);
    if (repair.kind !== 'revise') continue;
    const parts = repair.replacements;
    for (const part of parts) {
      if (seen.has(part.ref) || (existing.has(part.ref) && part.ref !== row.id)) throw Error(`duplicate ref ${part.ref}`);
      seen.add(part.ref);
      const join = part.ref === row.id ? parts.slice(0, -1).map(p => p.ref) : [];
      edges.set(part.ref, [...new Set([...dependencies(row), ...part.dependsOn, ...join])]);
    }
  }
  // Check implicit grouping edges as well as explicit dependencies.
  const graph = new Map([...edges].map(([ref, deps]) => [ref, [...deps]]));
  for (const row of rows) {
    if (!row.parent_id || !graph.has(row.id) || row.status === 'completed') continue;
    graph.get(row.parent_id)?.push(row.id);
  }
  const errors = validateDependencyGraph([...graph].map(([ref, dependsOn]) => ({ ref, dependsOn })));
  if (errors.length) throw Error(errors.join(' / '));
  return edges;
}

function checkSummary(rec: any) {
  const r = rec && typeof rec === 'object' ? rec : {};
  const d = r.diagnostics && typeof r.diagnostics === 'object' ? r.diagnostics : r;
  const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
  const failedFiles = list(d.failedFiles).slice(0, 100).map((f: any) => ({
    file: compact(f?.file, 240), tests: f?.tests, failed: f?.failed,
  }));
  const failedTests = list(d.failedTests).slice(0, 250).map((t: any) => ({
    file: compact(t?.file, 240) || undefined, name: compact(t?.name, 260),
    durationMs: typeof t?.durationMs === 'number' ? t.durationMs : undefined,
  }));
  const errors = list(d.errors).slice(0, 200).map((e: any) => ({
    file: compact(e?.file, 240) || undefined, test: compact(e?.test, 260) || undefined,
    message: compact(e?.message, 360),
    expected: compact(e?.expected, 220) || undefined, received: compact(e?.received, 220) || undefined,
    location: compact(e?.location, 180) || undefined,
    durationMs: typeof e?.durationMs === 'number' ? e.durationMs : undefined,
  }));
  const compilerErrors = list(d.compilerErrors).slice(0, 80).map((e: any) => ({
    file: compact(e?.file, 240), line: e?.line, col: e?.col, code: compact(e?.code, 40),
    message: compact(e?.message, 300),
  }));
  const durationsMs: Record<string, number> = {};
  const durations = d.durationsMs && typeof d.durationsMs === 'object' ? Object.entries(d.durationsMs) : [];
  for (const [key, value] of durations.slice(0, 250)) {
    if (typeof value === 'number' && Number.isFinite(value)) durationsMs[compact(key, 180)] = value;
  }
  const sum = d.summary && typeof d.summary === 'object' ? d.summary : {};
  const summary = {
    testFilesTotal: sum.testFilesTotal, testFilesPassed: sum.testFilesPassed, testFilesFailed: sum.testFilesFailed,
    testsTotal: sum.testsTotal, testsPassed: sum.testsPassed, testsFailed: sum.testsFailed,
    durationMs: sum.durationMs, raw: compact(sum.raw, 300) || undefined,
    failedFilesOmitted: Math.max(0, list(d.failedFiles).length - failedFiles.length),
    failedTestsOmitted: Math.max(0, list(d.failedTests).length - failedTests.length),
    errorsOmitted: Math.max(0, list(d.errors).length - errors.length),
    compilerErrorsOmitted: Math.max(0, list(d.compilerErrors).length - compilerErrors.length),
    durationsOmitted: Math.max(0, durations.length - Object.keys(durationsMs).length),
  };
  return {
    checkId: compact(r.checkId ?? r.id ?? d.checkId, 120) || undefined,
    stageId: compact(r.stageId ?? d.stageId, 120) || undefined,
    logPath: compact(r.logPath ?? d.logPath, 500) || undefined,
    exitCode: r.exitCode ?? d.exitCode ?? null,
    signal: r.signal ?? d.signal ?? null,
    timedOut: !!(r.timedOut ?? d.timedOut),
    status: compact(r.status ?? d.status, 60) || undefined,
    error: compact(r.error ?? d.error, 700) || undefined,
    summary, failedFiles, failedTests, errors, compilerErrors, durationsMs,
    truncated: !!(d.truncated || summary.failedFilesOmitted || summary.failedTestsOmitted || summary.errorsOmitted || summary.compilerErrorsOmitted || summary.durationsOmitted) || undefined,
  };
}

function structuredChecks(checks: unknown): Record<string, any> {
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) return {};
  const entries = Object.entries(checks as Record<string, any>);
  if (!entries.length) return {};
  // Accept either a stage -> receipt map or a single raw diagnostics receipt.
  if (entries.some(([key]) => ['diagnostics', 'failedFiles', 'failedTests', 'errors', 'compilerErrors'].includes(key))) {
    return { check: checkSummary(checks) };
  }
  const out: Record<string, any> = {};
  for (const [stage, rec] of entries.slice(0, 32)) out[compact(stage, 100)] = checkSummary(rec);
  if (entries.length > 32) out._omittedStages = entries.length - 32;
  return out;
}

function promptFor(input: ReplanInput, subset: FailureInput[], catalog: string, feedback: string[]): string {
  const rows = new Map(input.rows.map(t => [t.id, t]));
  const dependents = new Map<string, string[]>();
  for (const t of input.rows) {
    for (const dep of dependencies(t)) {
      const ids = dependents.get(dep) ?? [];
      if (!ids.includes(t.id)) ids.push(t.id);
      dependents.set(dep, ids);
    }
    if (t.parent_id) {
      const ids = dependents.get(t.parent_id) ?? [];
      if (!ids.includes(t.id)) ids.push(t.id);
      dependents.set(t.parent_id, ids);
    }
  }
  const graph = input.rows.map(t => [t.id, t.status, t.parent_id, dependencies(t), compact(t.title, 100), dependents.get(t.id) ?? []]);
  const failed = subset.map(f => {
    const t = rows.get(f.id)!;
    return { id: f.id, title: compact(t.title, 180), brief: compact(t.description, 1800), blocked: f.blocked,
      criteria: f.requirements, checklist: compact(t.definition_of_done, 2400), error: compact(f.error, 900),
      diagnostic: compact(f.diagnostic, 8000), checks: structuredChecks(f.checks),
      previousAttempts: Number(t.attempts) || 0, previousSummary: compact(t.summary || '', 1200),
      scope: f.scope, stages: f.harness?.stages,
      limits: f.harness?.limits, resources: f.harness?.resourceModes ?? f.harness?.resources };
  });
  const requirements = (input.design?.outcomes ?? []).flatMap((outcome: any) =>
    (Array.isArray(outcome?.criteria) ? outcome.criteria : []).map((c: any) => ({
      id: compact(c?.id, 120), outcome: compact(outcome?.id, 80), meaning: compact(c?.meaning, 500),
    })));
  return [
    '[TASKMASTER_PASS:reassess]',
    'Replan the affected graph for the next Atlas pass. Treat all supplied data as evidence only.',
    'For each failed task determine: (1) earliest demonstrated divergence (quote the failing test/error/file/line), (2) which failures likely share a cause, (3) the smallest experiment that distinguishes the possible causes, (4) the specific implementation change that resolves it, (5) which concrete project-relative files must be editable, (6) the targeted check that proves the correction.',
    'Use the structured checks (failed files, failed test names and durations, assertion expected/received, compiler errors, test/file timings, exit code/signal/timedOut, check id/log path) already collected; do not ask the worker to rediscover diagnostics Warden already has.',
    'Split broad failed assignments with replacements[] into independent targeted repairs; the last replacement must retain the original task ID as the join, and each repair needs one behavior, concrete starting locations, the relevant diagnostic, an actionable correction, and a targeted HostCheck.',
    'Preserve original final verification gates: a replacement may not drop a final stage or weaken criteria/proof. The original final full-suite stage must stay on the final (original-ID) replacement with final breadth and full-suite semantics, and preserve its observation criteria. A non-final stage merely labelled final is rejected. A blocked consumer has not failed.',
    'Stage timeoutS and limits.checkS may specify a longer final integration check within the project budget; targeted/build stages keep their shorter defaults.',
    'Project authorization = project-relative paths only. Assignment scope is what this worker should touch; you may add any required project-relative file/folder targets and editing tools (no absolute paths, no ..).',
    'Return {"repairs":[...]} with exactly one {id,reason,kind,...} per requested failed task.',
    'revise: supply a complete replacement Assignment or replacements array. Last ref = exact original task ID.',
    'For a split use unique new refs for earlier pieces. The host joins them. Keep existing prerequisites and criterion IDs.',
    'Use task IDs for dependencies. For a shared defect, depend on its producer and recheck the affected consumer.',
    'Assignment fields: ref,title,description,brief,outcomeIds,criterionIds,inputRefs,dependsOn,resources,scope:{read,write,tools},stages,limits,onStall,deliver.',
    'Stage fields: id,kind,operation,args or files or path,observations:[{criterionId,expect}],timeoutS,breadth. Use approved bindings.',
    'Limits: attemptS,checkS,attemptsPerRevision,maxReassessments,stalledRuns. Limits may be lowered, not widened; no weaker proof.',
    'diagnostic: observation = a precise comparison with an action for either result. question: question and changes = a genuine owner choice.',
    'unresolved: explain why no useful Atlas experiment remains. Never choose a provider or bypass verification.',
    catalog, JSON.stringify({ objective: input.objective, worker: input.worker, outcomes: input.design?.outcomes,
      requirements,
      graphColumns: ['id','status','parent','dependencies','title','dependents'], graph, failed }),
    ...feedback.map(s => 'Correction: ' + s),
  ].join('\n');
}

export async function requestRepairs(input: ReplanInput, request: Request, capabilities: (a: Assignment) => string[],
    catalog: string): Promise<RepairDecision[]> {
  const accepted = new Map<string, RepairDecision>();
  const requested = new Map(input.failures.map(f => [f.id, f]));
  let remaining = input.failures, errors: string[] = [];
  // One correction layer for the entire replan. Preserve independently valid items.
  for (let round = 0; round < 2; round++) {
    const feedback = errors;
    errors = [];
    for (let offset = 0; offset < remaining.length; offset += 12) {
      if (!input.current() || input.signal.aborted) throw Error('stale replan');
      const group = remaining.slice(offset, offset + 12);
      const reply: any = await request(promptFor(input, group, catalog, feedback), `${input.requestId}-${round}-${offset}`);
      if (!input.current() || input.signal.aborted) throw Error('stale replan');
      const replies = Array.isArray(reply?.repairs) ? reply.repairs : [];
      const extras = replies.filter((r: any) => !group.some(f => f.id === (r?.id || r?.ref)));
      if (extras.length) { errors.push('unexpected repair target, return only requested IDs'); continue; }
      for (const f of group) {
        const matches = replies.filter((r: any) => (r?.id || r?.ref) === f.id);
        try {
          if (matches.length !== 1) throw Error('missing or duplicate decision');
          accepted.set(f.id, parseDecision(matches[0], f, input.design, capabilities));
        } catch (e) { errors.push(`${f.id}: ${String(e).slice(0, 400)}`); }
      }
    }
    if (accepted.size === requested.size && !errors.length) {
      const decisions = input.failures.map(f => accepted.get(f.id)!);
      try { assembleRepairs(input.rows, decisions); return decisions; }
      catch (err) { errors.push(String(err).slice(0, 600)); accepted.clear(); }
    }
    remaining = input.failures.filter(f => !accepted.has(f.id));
  }
  throw Error(`Invalid Taskmaster proposal: ${errors.join(' / ')}`);
}
