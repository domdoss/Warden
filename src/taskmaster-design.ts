/**
 * Generalist Taskmaster design records + host validation.
 * Shapes follow Warden-Taskmaster-Handover.md §10 (RunDesign / Assignment / Repair).
 */
import path from 'path';
import { getRouterState, setRouterState } from './db.js';
import { loadScaffold } from './taskmaster-scaffold.js';

export interface Criterion { id: string; meaning: string; }
export interface Outcome { id: string; label: string; criteria: Criterion[]; }
export interface RunDesign {
  schemaVersion: 1;
  objective: string;
  ownerRefs: string[];
  outcomes: Outcome[];
  brief: string;
  rationale: string;
  reconsiderIf: string;
  finish: string;
}
export interface Limits {
  attemptS: number;
  checkS: number;
  attemptsPerRevision: number;
  maxReassessments: number;
  stalledRuns: number;
}
export interface StageObservation { criterionId: string; expect: string; }
export type Stage = {
  id: string;
  operation: string;
  inputRefs?: string[];
  observations: StageObservation[];
  timeoutS: number;
  command?: string;
  args?: string[];
  files?: string[];
  path?: string;
  workspaceRef?: string;
  breadth?: 'targeted' | 'build' | 'final';
  expectedExit?: number;
  kind?: 'review' | 'observe' | 'host_check';
};
export interface Assignment {
  ref: string;
  title: string;
  description: string;
  brief: string;
  outcomeIds: string[];
  criterionIds: string[];
  inputRefs: string[];
  dependsOn: string[];
  resources: Array<{ ref: string; mode: 'shared' | 'exclusive' } | string>;
  scope: { read: string[]; write: string[]; tools: string[] };
  stages: Stage[];
  limits: Limits;
  onStall: string;
  deliver: string;
  /** Preferred executor seat chosen by Taskmaster: local worker or cloud Vulkan. */
  worker?: 'local' | 'vulkan';
  existing_id?: string;
  disposition?: string;
  parent_key?: string;
  position?: number;
  priority?: string;
}
export type Repair = { ref: string; id?: string; reason: string } & (
  | { kind: 'revise'; replacement?: Assignment; replacements?: Assignment[] }
  | { kind: 'diagnostic'; observation: string }
  | { kind: 'question'; question: string; changes: string }
  | { kind: 'unresolved' }
);
export type PlanReply =
  | { kind: 'source'; refs: string[]; neededFor: string; draft: string }
  | { kind: 'question'; question: string; changes: string; draft: string }
  | { kind: 'design'; run: RunDesign };
export type AssignmentsReply = { assignments: Assignment[] };

export interface DesignDraft {
  draftId: string;
  projectId: string;
  baseVersion: number;
  gist: string;
  ownerStatements: Array<{ text: string; ref: string }>;
  sourceRefs: string[];
  knownFacts: string[];
  assumptions: string[];
  draft?: string;
  question?: { question: string; changes: string };
  sourceRequest?: { refs: string[]; neededFor: string };
  run?: RunDesign;
  version: number;
  updatedAt: number;
}

const keyFor = (projectId: string) => `taskmaster:design:${projectId}`;
export function getDesignDraft(projectId: string): DesignDraft | null {
  try {
    const raw = getRouterState(keyFor(projectId));
    if (!raw) return null;
    const d = JSON.parse(raw);
    return d && typeof d === 'object' ? d as DesignDraft : null;
  } catch { return null; }
}
export function saveDesignDraft(draft: DesignDraft): void {
  draft.updatedAt = Date.now();
  setRouterState(keyFor(draft.projectId), JSON.stringify(draft));
}
export function ensureDesignDraft(projectId: string, gist: string, ownerStatements: Array<{ text: string; ref: string }> = [], sourceRefs: string[] = []): DesignDraft {
  const existing = getDesignDraft(projectId);
  if (existing && existing.gist === gist) return existing;
  const now = Date.now();
  const draft: DesignDraft = {
    draftId: 'design-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    projectId, baseVersion: (existing?.version || 0) + 1,
    gist, ownerStatements, sourceRefs: [...new Set(sourceRefs)],
    knownFacts: [], assumptions: [], version: 1, updatedAt: now,
  };
  saveDesignDraft(draft);
  return draft;
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\0\r\n]/.test(value);
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonBlank);
}

function safeRel(value: unknown): value is string {
  return nonBlank(value) && !path.isAbsolute(value) && !path.win32.isAbsolute(value)
    && !/^[a-z]:/i.test(value) && !value.replace(/\\/g, '/').split('/').includes('..');
}

function positive(n: unknown): boolean { return Number.isFinite(Number(n)) && Number(n) > 0; }

export function validateRunDesign(run: any): string[] {
  const errs: string[] = [];
  if (!run || typeof run !== 'object') return ['run design missing'];
  if (run.schemaVersion !== 1) errs.push('schemaVersion must be 1');
  if (!String(run.objective || '').trim()) errs.push('objective is required');
  if (!Array.isArray(run.ownerRefs)) errs.push('ownerRefs must be an array');
  if (!String(run.brief || '').trim()) errs.push('brief is required');
  if (!String(run.rationale || '').trim()) errs.push('rationale is required');
  if (!String(run.finish || '').trim()) errs.push('finish is required');
  if (!Array.isArray(run.outcomes) || !run.outcomes.length) errs.push('outcomes must be a non-empty array');
  const outcomeIds = new Set<string>();
  const critIds = new Set<string>();
  for (const o of Array.isArray(run.outcomes) ? run.outcomes : []) {
    if (!o || !nonBlank(o.id) || !String(o.label || '').trim()) { errs.push('each outcome needs id and label'); continue; }
    if (outcomeIds.has(o.id)) errs.push(`duplicate outcome id ${o.id}`);
    outcomeIds.add(o.id);
    if (!Array.isArray(o.criteria) || !o.criteria.length) errs.push(`outcome ${o.id} has no criteria`);
    for (const c of Array.isArray(o.criteria) ? o.criteria : []) {
      if (!c || !nonBlank(c.id) || !String(c.meaning || '').trim()) { errs.push(`outcome ${o.id} criterion needs id and meaning`); continue; }
      if (critIds.has(c.id)) errs.push(`duplicate criterion id ${c.id}`);
      critIds.add(c.id);
    }
  }
  return errs;
}

export function criterionMap(run: RunDesign): Map<string, Criterion> {
  const m = new Map<string, Criterion>();
  for (const o of run.outcomes || []) for (const c of o.criteria || []) m.set(c.id, c);
  return m;
}

function dependencyList(value: unknown): { list: string[] | null; error?: string } {
  if (value === undefined || value === null) return { list: [] };
  let raw = value;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { list: [] };
    try { raw = JSON.parse(text); } catch { return { list: null, error: 'dependency list is not valid JSON' }; }
  }
  if (!Array.isArray(raw)) return { list: null, error: 'dependencies must be an array' };
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' && typeof item !== 'number') return { list: null, error: 'dependency ids must be non-empty strings' };
    const id = String(item).trim();
    if (!id) return { list: null, error: 'dependency ids must be non-empty strings' };
    list.push(id);
  }
  return { list };
}

function dependencyRef(item: any): string {
  return String(item?.ref ?? item?.id ?? item?.taskId ?? item?.task_id ?? '').trim();
}

function dependencyIds(item: any): { list: string[] | null; error?: string } {
  const raw = item?.dependsOn !== undefined ? item.dependsOn : item?.depends_on;
  return dependencyList(raw);
}

/**
 * Validate a dependency graph of assignments (or task-like nodes carrying
 * ref/id/taskId and dependsOn/depends_on). Rejects missing refs, duplicate
 * refs, malformed dependency lists, self-dependencies, unknown dependency IDs
 * and cycles. Independent branches are valid; no parallelism is required.
 */
export function validateDependencyGraph(nodes: any[]): string[] {
  const errors: string[] = [];
  if (!Array.isArray(nodes)) return ['dependency graph must be an array'];
  const refs = new Set<string>();
  const edges = new Map<string, string[]>();
  const duplicateReported = new Set<string>();
  for (const item of nodes) {
    if (!item || typeof item !== 'object') { errors.push('dependency graph node must be an object'); continue; }
    const ref = dependencyRef(item);
    if (!ref) { errors.push('dependency graph node missing ref'); continue; }
    if (refs.has(ref) && !duplicateReported.has(ref)) {
      duplicateReported.add(ref);
      errors.push(`duplicate assignment ref ${ref}`);
    }
    refs.add(ref);
    const deps = dependencyIds(item);
    if (deps.error || !deps.list) { errors.push(`assignment ${ref} ${deps.error || 'has invalid dependencies'}`); continue; }
    const normalized: string[] = [];
    for (const dep of deps.list) {
      if (dep === ref) { errors.push(`assignment ${ref} cannot depend on itself`); continue; }
      if (!normalized.includes(dep)) normalized.push(dep);
    }
    edges.set(ref, normalized);
  }
  for (const [ref, deps] of edges) {
    for (const dep of deps) {
      if (!refs.has(dep)) errors.push(`assignment ${ref} unknown dependency ${dep}`);
    }
  }
  const state = new Map<string, number>();
  const stack: string[] = [];
  const reported = new Set<string>();
  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of edges.get(node) || []) {
      if (!refs.has(dep)) continue;
      const s = state.get(dep) || 0;
      if (s === 1) {
        const idx = stack.indexOf(dep);
        if (idx !== -1) {
          const cycle = [...stack.slice(idx), dep];
          const key = cycle.slice().sort().join('|');
          if (!reported.has(key)) {
            reported.add(key);
            errors.push(`dependency cycle: ${cycle.join(' -> ')}`);
          }
        }
      } else if (s === 0) visit(dep);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const ref of refs) if (!state.get(ref)) visit(ref);
  return [...new Set(errors)];
}

/** Validate each assignment plus the complete dependency graph. */
export function validateAssignmentGraph(assignments: any[], run?: RunDesign | null): string[] {
  if (!Array.isArray(assignments)) return ['assignments must be an array'];
  const errors: string[] = [];
  for (const ass of assignments) errors.push(...validateAssignment(ass, run));
  errors.push(...validateDependencyGraph(assignments));
  return [...new Set(errors)];
}

function validateScope(scope: any, label: string): string[] {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return [`${label} missing scope`];
  const errors: string[] = [];
  for (const key of Object.keys(scope)) {
    if (!['read', 'write', 'tools'].includes(key)) errors.push(`${label} unknown scope field ${key}`);
  }
  if (!Array.isArray(scope.read) || !Array.isArray(scope.write)) errors.push(`${label} scope needs read and write arrays`);
  else for (const f of [...scope.read, ...scope.write]) if (!safeRel(f)) errors.push(`unsafe scope path ${f}`);
  if (!Array.isArray(scope.tools)) return [...errors, `${label} scope.tools must be an explicit array`];
  let allowed: Set<string> | undefined;
  try {
    const tools = loadScaffold()?.allowedTools;
    if (Array.isArray(tools) && tools.length) allowed = new Set(tools.map(String));
  } catch { /* The scaffold may be absent during draft validation. */ }
  for (const tool of scope.tools) {
    if (!nonBlank(tool)) errors.push(`${label} scope tool must be a non-empty string`);
    else if (allowed && !allowed.has(tool)) errors.push(`${label} unknown tool ${tool}`);
  }
  return errors;
}

function validateStages(stages: unknown, label: string, criteria: Set<string>): string[] {
  if (!Array.isArray(stages) || !stages.length) return [`${label} needs at least one stage`];
  const errors: string[] = [];
  const ids = new Set<string>();
  const observed = new Set<string>();
  for (const st of stages) {
    if (!nonBlank(st?.id)) { errors.push(`${label} stage missing id`); continue; }
    const name = `stage ${st.id}`;
    if (ids.has(st.id)) errors.push(`${label} duplicate ${name}`);
    ids.add(st.id);
    if (!nonBlank(st.operation)) errors.push(`${name} missing operation`);
    if (!positive(st.timeoutS)) errors.push(`${name} missing timeoutS`);
    if (st.kind !== undefined && !['host_check', 'review', 'observe'].includes(st.kind)) {
      errors.push(`${name} unknown stage kind ${st.kind}`);
    } else if (st.kind === 'host_check' || !st.kind) {
      if (st.breadth && !['targeted', 'build', 'final'].includes(st.breadth)) errors.push(`${name} invalid breadth`);
      if (st.breadth === 'final' && /^(?:targeted-test|vitest\.targeted|project\.build|build)$/i.test(String(st.operation || '').trim())) {
        errors.push(`${name} uses final breadth for a non-final stage`);
      }
      const commandText = `${String(st.operation || '')} ${Array.isArray(st.args) ? st.args.join(' ') : ''} ${String(st.command || '')}`;
      const fullSuite = FULL_SUITE.test(String(st.operation || '')) || /\b(?:npm\s+(?:run\s+)?test|vitest\s+run\s+tests\/kingdom\s+--maxWorkers|node\s+--test)\b/i.test(commandText);
      if (fullSuite && st.breadth !== 'final') errors.push(`${name} runs full suite without final breadth`);
      else if (!resolveHostStage(st)) errors.push(`${name} has no valid host binding for ${st.operation}${(st.command || (Array.isArray(st.args) && st.args.length)) ? ` (${JSON.stringify({ command: st.command, args: st.args, breadth: st.breadth })})` : ''}`);
      if (st.expectedExit !== undefined && st.expectedExit !== 0) errors.push(`${name} requires a successful exit`);
    }
    if (!Array.isArray(st.observations) || !st.observations.length) {
      errors.push(`${name} needs observations`);
      continue;
    }
    for (const ob of st.observations) {
      if (!nonBlank(ob?.criterionId) || !nonBlank(ob?.expect)) {
        errors.push(`${name} observation needs criterionId and expect`);
        continue;
      }
      for (const key of Object.keys(ob)) {
        if (!['criterionId', 'expect'].includes(key)) errors.push(`${name} unknown observation field ${key}`);
      }
      if (!criteria.has(ob.criterionId)) errors.push(`${name} unknown criterion ${ob.criterionId} for ${label}`);
      observed.add(ob.criterionId);
    }
  }
  const missingObservations = [...criteria].filter((id) => !observed.has(id));
  if (missingObservations.length) errors.push(`${label} criteria have no stage observation: ${missingObservations.join(', ')}`);
  return errors;
}

function criterionOwners(run?: RunDesign | null): Map<string, string> {
  const owners = new Map<string, string>();
  for (const o of run?.outcomes ?? []) for (const c of o.criteria) owners.set(c.id, o.id);
  return owners;
}

// Tools describe what the worker can do. Scope names the project targets.
// Check instructions can reveal a contradiction, but never grant permission.
export function fileWorkIssue(writes: string[], tools: string[], stages: any[], instructions: unknown[]): string | null {
  const editor = tools.includes('Write') || tools.includes('Edit');
  const projectCheck = stages.some(s => /^(?:project\.|vitest\.|targeted-test$|fullTest$)/i.test(s?.operation ?? ''));
  // A final test can also ask for a repair. Catch explicit directives even
  // when the planner forgot both the editing tool and the target paths.
  const asksForEdit = !editor && instructions.some(value => {
    if (typeof value !== 'string') return false;
    const line = value.replace(/\b(?:do not|don't|never|without|must not|no)\s+(?:edit|modify|fix|repair|change|write|update)\b/gi, '');
    return /(?:^|[.:;,\n"!?]\s*|\b(?:and|then|must|to|also)\s+)(?:edit|modify|fix|repair|patch|update|rewrite|implement|create|write|change)\s+\S/i.test(line)
      && (projectCheck || /\b(?:files?|source code|configuration|failing tests?|test failures?)\b|[\w/-]+\.[a-z\d]{1,8}\b/i.test(line));
  });
  const workspacePath = (p: unknown) => typeof p === 'string' && p.endsWith('/') ? p.slice(0, -1) : p;
  if (writes.some(p => typeof p !== 'string' || !p.trim() || /^(?:\.\/)?\.warden\/plans(?:\/|$)/.test(String(workspacePath(p)))
      || /[*?[\]{}\\]/.test(p) || String(workspacePath(p)).split('/').some(part => !part || part === '.' || part === '..'))) {
    return 'scope.write needs concrete project-relative files or directories. Omit worker notes and wildcards.';
  }
  if ((editor || asksForEdit) && !writes.length) {
    return 'File changes require actual project targets in scope.write and Edit or Write in scope.tools. Supply the files needed to complete the work.';
  }
  if (!editor && (asksForEdit || (projectCheck && writes.length)) &&
      !tools.some(t => ['create_docx', 'generate_pdf', 'convert_file'].includes(t))) {
    return 'The worker needs Edit or Write in scope.tools to change the assigned files. HostCheck only verifies.';
  }
  return null;
}

export function validateAssignment(ass: any, run?: RunDesign | null): string[] {
  if (!ass || typeof ass !== 'object' || Array.isArray(ass)) return ['assignment must be an object'];
  const label = `assignment ${ass.ref || '?'}`;
  const errors: string[] = [];
  if (!nonBlank(ass.ref)) errors.push('assignment ref is required');
  if (!nonBlank(ass.title)) errors.push(`${label} missing title`);
  if (!nonBlank(ass.description) && !nonBlank(ass.brief)) errors.push(`${label} needs description or brief`);
  if (ass.worker !== undefined && !['local', 'vulkan'].includes(ass.worker)) errors.push(`${label} unknown worker ${ass.worker}`);
  errors.push(...validateScope(ass.scope, label));
  const ids = new Set<string>(stringList(ass.criterionIds) ? ass.criterionIds : []);
  const outcomes = new Set<string>(stringList(ass.outcomeIds) ? ass.outcomeIds : []);
  if (!ids.size) errors.push(`${label} needs criterionIds`);
  if (!outcomes.size) errors.push(`${label} needs outcomeIds`);
  if (run) {
    const owners = criterionOwners(run);
    const known = new Set(run.outcomes.map(o => o.id));
    for (const id of outcomes) if (!known.has(id)) errors.push(`${label} unknown outcome ${id}`);
    for (const id of ids) {
      const owner = owners.get(id);
      if (!owner) errors.push(`${label} unknown criterion ${id}`);
      else if (!outcomes.has(owner)) errors.push(`${label} criterion ${id} belongs to ${owner}`);
    }
  }
  errors.push(...validateStages(ass.stages, label, ids));
  if (Array.isArray(ass.scope?.write) && Array.isArray(ass.scope?.tools) && Array.isArray(ass.stages)) {
    const expectations = ass.stages.flatMap((s: any) => Array.isArray(s?.observations)
      ? s.observations.map((o: any) => o?.expect) : []);
    const issue = fileWorkIssue(ass.scope.write, ass.scope.tools, ass.stages,
      [ass.title, ass.brief, ass.description, ass.deliver, ...expectations,
       ...(run ? [...ids].map(id => criterionMap(run).get(id)?.meaning) : [])]);
    if (issue) errors.push(`${label}: ${issue}`);
  }
  const deps = dependencyList(ass.dependsOn);
  if (!deps.list) errors.push(`${label} ${deps.error || 'invalid dependsOn'}`);
  else if (deps.list.includes(ass.ref)) errors.push(`${label} cannot depend on itself`);
  if (ass.resources != null && (!Array.isArray(ass.resources) || ass.resources.some((r: any) =>
    !nonBlank(r) && !(nonBlank(r?.ref) && ['shared', 'exclusive'].includes(r.mode))))) errors.push(`${label} invalid resources`);
  const limits = ass.limits;
  if (!positive(limits?.attemptS) || !positive(limits?.checkS)
    || ![limits?.attemptsPerRevision, limits?.maxReassessments, limits?.stalledRuns].every(Number.isSafeInteger)
    || limits.attemptsPerRevision < 1 || limits.maxReassessments < 0 || limits.stalledRuns < 1) errors.push(`${label} limits incomplete`);
  if (!nonBlank(ass.onStall)) errors.push(`${label} missing onStall`);
  if (!nonBlank(ass.deliver)) errors.push(`${label} missing deliver`);
  return errors;
}


function shellArg(value: string): string {
  const v = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

export interface HostStageBinding {
  command: string;
  argv: { exe: string; args: string[] };
}

const VITEST = './node_modules/.bin/vitest';
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

/** True when a stage actually runs the project full/integration suite. */
export function isFullSuiteStage(st: any): boolean {
  if (!st || typeof st !== 'object') return false;
  const op = String(st.operation || '').trim();
  if (/^(?:project\.fulltest|full[-_]?test|full[-_]?suite|final\.e2e|e2e)$/i.test(op)) return true;
  const commandText = `${op} ${String(st.command || '')} ${Array.isArray(st.args) ? st.args.join(' ') : ''}`;
  return /\b(?:npm\s+(?:run\s+)?test|(?:npx\s+)?vitest\s+run\s+tests\/kingdom\b|node\s+--test)\b/i.test(commandText);
}

function normalizedStageOperation(st: any): string {
  const op = String(st?.operation || '').trim().toLowerCase();
  if (op === 'fulltest' || op === 'project.fulltest' || op === 'full-test' || op === 'full_test' || op === 'full-suite' || op === 'full_suite') return 'project.fulltest';
  if (op === 'vitest.targeted' || op === 'targeted-test') return 'targeted-test';
  if (op === 'project.build' || op === 'build') return 'project.build';
  if (op === 'artifact.check' || op === 'artifact' || op === 'file.check') return 'artifact.check';
  return op;
}

function finalStageMatches(original: any, candidate: any): boolean {
  if (String(candidate?.breadth || '').toLowerCase() !== 'final') return false;
  if (isFullSuiteStage(original)) return isFullSuiteStage(candidate);
  if (normalizedStageOperation(original) !== normalizedStageOperation(candidate)) return false;
  if (normalizedStageOperation(original) === 'shell.command') {
    const a = String(original.command || '').trim();
    const b = String(candidate.command || '').trim();
    if (a && b && a !== b) return false;
  }
  return true;
}

/**
 * The original final verification gates (and their criteria) must survive a
 * repair on the final/original-ID replacement. A non-final stage merely
 * labelled "final" cannot stand in for the original full-suite gate.
 */
export function finalGateErrors(originalStages: any[], replacementStages: any[]): string[] {
  const originals = (Array.isArray(originalStages) ? originalStages : [])
    .filter(st => st && typeof st === 'object' && String(st.breadth || '').toLowerCase() === 'final');
  const candidates = (Array.isArray(replacementStages) ? replacementStages : [])
    .filter(st => st && typeof st === 'object' && String(st.breadth || '').toLowerCase() === 'final');
  if (!originals.length) {
    return candidates.length ? ['cannot add a final gate to an incremental task'] : [];
  }
  const errors: string[] = [];
  for (const original of originals) {
    const match = candidates.find(candidate => finalStageMatches(original, candidate));
    const label = String(original.id || original.operation || 'final');
    if (!match) {
      const fake = candidates.find(candidate => isFullSuiteStage(original) && !isFullSuiteStage(candidate))
        || candidates.find(candidate => !finalStageMatches(original, candidate));
      errors.push(fake
        ? `cannot fake final breadth with non-final stage ${String(fake.id || fake.operation || '')} in place of the final verification gate ${label}`
        : `cannot drop the final verification gate ${label}`);
      continue;
    }
    const requiredCriteria = new Set<string>(
      (Array.isArray(original.observations) ? original.observations : [])
        .map((ob: any) => String(ob?.criterionId || '').trim()).filter(Boolean),
    );
    const observed = new Set<string>(
      (Array.isArray(match.observations) ? match.observations : [])
        .map((ob: any) => String(ob?.criterionId || '').trim()).filter(Boolean),
    );
    for (const criterion of requiredCriteria) {
      if (!observed.has(criterion)) errors.push(`cannot drop final gate criteria ${criterion} from ${label}`);
    }
  }
  for (const candidate of candidates) {
    if (!originals.some(original => finalStageMatches(original, candidate))) {
      errors.push(`cannot fake final breadth with non-final stage ${String(candidate.id || candidate.operation || '')}`);
    }
  }
  return [...new Set(errors)];
}
const FULL_SUITE = /^(?:project\.fulltest|full[-_]?test|full[-_]suite)$/i;

export function displayArgv({ exe, args }: HostStageBinding['argv']): string {
  return [exe, ...args].map(shellArg).join(' ');
}

function binding(exe: string, ...args: string[]): HostStageBinding {
  const argv = { exe, args };
  return { argv, command: displayArgv(argv) };
}

// Decode only simple persisted argv displays, including quoted paths. No
// interpolation, redirection, pipelines or shell evaluation are needed here.
function parseDisplay(raw: string): string[] | null {
  if (/[\r\n\0]/.test(raw)) return null;
  const words: string[] = [];
  let word = '', quote = '', started = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (/\s/.test(c)) {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '\\' && raw[i + 1] === "'") word += raw[++i];
    else if (/[;&|<>$`\\]/.test(c)) return null;
    else word += c;
    started = true;
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

function validOperand(value: unknown): value is string {
  return safeRel(value) && !value.startsWith('-') && value === value.trim();
}

function artifactBinding(st: any, raw: string, args: string[], files: string[]): HostStageBinding | null {
  const pathArg = st.path ?? files[0];
  const words = raw ? parseDisplay(raw) : args;
  if (!words || files.length > 1) return null;
  const [exe, flag, ...operands] = words;
  let result: HostStageBinding | null = null;
  if (exe === 'grep' || exe === 'rg') {
    const values = operands[0] === '--' ? operands.slice(1) : operands;
    if (flag === '-q' && values.length === 2 && values[0] && validOperand(values[1])) {
      result = binding(exe, '-q', '--', ...values);
    }
  } else if (exe === 'test') {
    if (/^-[sfe]$/.test(flag) && operands.length === 1 && validOperand(operands[0])) {
      result = binding('test', flag, operands[0]);
    }
  } else if (!raw && words.length <= 1 && validOperand(pathArg ?? exe)) {
    result = binding('test', '-s', pathArg ?? exe);
  }
  if (result && [st.path, ...files].some(p => p != null && p !== result!.argv.args.at(-1))) return null;
  return result;
}

function testSelectors(words: string[]): string[] {
  const first = words[0] === 'npx' ? 1 : 0;
  if ([VITEST, 'vitest'].includes(words[first]) && words[first + 1] === 'run') return words.slice(first + 2);
  return words[0] === 'run' ? words.slice(1) : words;
}

const SAFE_TEST_FLAG = /^--(?:maxWorkers(?:=\d+)?|minWorkers(?:=\d+)?|pool=[\w-]+|reporter=[\w-]+|run|silent)$/;
function targetedBinding(raw: string, args: string[], files: string[]): HostStageBinding | null {
  // Accept Taskmaster's natural command strings in args/command as well as
  // structured file selectors ("npx vitest run tests/x.test.ts --maxWorkers=1").
  const expanded: string[] = [];
  const looksLikeCommand = (a: string) => /\s/.test(a) && /^(?:npx\s+|npm\s+|\.?\/?(?:node_modules\/\.bin\/)?vitest\s+|node\s+)/.test(a.trim());
  for (const a of args) {
    if (looksLikeCommand(a)) {
      const words = parseDisplay(a);
      if (!words) return null;
      expanded.push(...words);
    } else {
      expanded.push(a);
    }
  }
  if (expanded.some(a => a.startsWith('-') && !SAFE_TEST_FLAG.test(a))) return null;
  const argSelectors = testSelectors(expanded).filter(a => !a.startsWith('-'));
  const structured = [...new Set([...files, ...argSelectors])];
  const words = raw && !structured.includes(raw) ? parseDisplay(raw) : [];
  if (!words) return null;
  if (words.some(a => a.startsWith('-') && !SAFE_TEST_FLAG.test(a))) return null;
  const saved = testSelectors(words).filter(a => !a.startsWith('-'));
  const selectors = structured.length ? structured : [...new Set(saved)];
  if (!selectors.length || selectors.some(s => !validOperand(s) || !TEST_FILE.test(s))) return null;
  if (saved.some(s => !selectors.includes(s))) return null;
  return binding(VITEST, 'run', ...selectors);
}

/** One operation binding drives validation, worker prompts, receipts and execution. */
export function resolveHostStage(st: any): HostStageBinding | null {
  if (!st || typeof st !== 'object' || (st.kind && st.kind !== 'host_check')) return null;
  const op = String(st.operation || '').trim().toLowerCase();
  const raw = String(st.command || '').trim();
  const args = st.args ?? [], files = st.files ?? [];
  if (!stringList(args) || !stringList(files)) return null;
  if (op === 'project.build' || op === 'build') {
    return !raw || /^npm\s+run\s+build$/.test(raw) ? binding('npm', 'run', 'build') : null;
  }
  const joined = [raw, ...args].filter(Boolean).join(' ').trim();
  const fullSuiteCmd = /^(?:npm\s+(?:run\s+)?test|(?:npx\s+)?vitest\s+run|node\s+--test)(?:\s+[-\w=./]+)*$/.test(joined)
    || /^npm\s+run\s+build\s*&&\s*npm\s+(?:run\s+)?test$/.test(joined);
  if (FULL_SUITE.test(op) || (op === 'test' && fullSuiteCmd)) {
    if (st.breadth !== 'final') return null;
    return !joined || fullSuiteCmd ? binding('npm', 'test') : null;
  }
  if (/^(?:vitest\.targeted|targeted[-_]?test)$/.test(op)) {
    const tb = targetedBinding(raw, args, files);
    if (tb) return tb;
  }
  if (/^(?:artifact(?:\.check)?|file\.check)$/.test(op)) {
    const ab = artifactBinding(st, raw, args, files);
    if (ab) return ab;
  }
  // Explicit shell-command stages are runnable command strings; unknown or
  // malformed canonical operations stay invalid.
  const cmdString = raw || (args.length === 1 && /\s/.test(args[0]) ? String(args[0]).trim() : '');
  if (cmdString && /^(?:shell\.command|shell|command|host_check)$/.test(op)) {
    return { command: cmdString, argv: { exe: '/bin/sh', args: ['-c', cmdString] } };
  }
  return null;
}

export function resolveStageCommand(st: any): string | null {
  return resolveHostStage(st)?.command ?? null;
}

export function resolveStageCommandArgv(st: any): HostStageBinding['argv'] | null {
  return resolveHostStage(st)?.argv ?? null;
}

export function stageCommand(st: Stage): string | null {
  return resolveStageCommand(st);
}


export function assignmentToTaskItem(ass: Assignment, run?: RunDesign | null): any {
  const cmap = run ? criterionMap(run) : new Map<string, Criterion>();
  const owners = criterionOwners(run);
  const proofs = new Map<string, Set<string>>();
  for (const stage of ass.stages) for (const ob of stage.observations) {
    const values = proofs.get(ob.criterionId) ?? new Set<string>();
    values.add(ob.expect);
    proofs.set(ob.criterionId, values);
  }
  const requirements = ass.criterionIds.map(criterion => ({
    criterion,
    outcome: owners.get(criterion) ?? ass.outcomeIds[0],
    proof: [...(proofs.get(criterion) ?? [])].join(' / ') || 'host observation',
  }));
  const dod = requirements.map(({ criterion, proof }) => `${cmap.get(criterion)?.meaning || criterion} — ${proof}`);
  const dependsOn = dependencyList(ass.dependsOn).list ?? [];
  const stages = (ass.stages || []).map((st) => ({
    id: st.id,
    kind: st.kind || 'host_check',
    operation: st.operation,
    command: stageCommand(st) || undefined,
    args: st.args,
    path: st.path,
    inputRefs: st.inputRefs,
    workspaceRef: st.workspaceRef,
    files: Array.isArray(st.files) && st.files.length
      ? st.files.map(String)
      : (st.args || []).filter((a) => /\.test\.[cm]?[jt]sx?$/i.test(a)),
    case: st.observations?.[0]?.expect,
    expect: { exit: st.expectedExit ?? 0 },
    timeoutSeconds: Number(st.timeoutS) || 90,
    observations: st.observations,
    breadth: st.breadth,
  }));
  const hostStage = stages.find((s) => s.command);
  const harness = {
    taskId: ass.ref,
    revision: 1,
    kind: stages.some(st => st.breadth === 'final') ? 'final' : 'incremental',
    intent: ass.brief || ass.description || ass.title,
    requirements,
    dependsOn,
    scope: {
      read: ass.scope?.read || [],
      write: ass.scope?.write || [],
      tools: ass.scope?.tools || [],
    },
    stages,
    resources: (ass.resources || []).map((r: any) => typeof r === 'string' ? r : r?.ref).filter(Boolean),
    resourceModes: (ass.resources || []).map(r => typeof r === 'string' ? { ref: r, mode: 'exclusive' } : r),
    limits: {
      attemptSeconds: Number(ass.limits?.attemptS || 600),
      checkSeconds: Number(ass.limits?.checkS || 300),
      maxAttemptsPerRevision: Number(ass.limits?.attemptsPerRevision || 2),
      maxReassessments: Number(ass.limits?.maxReassessments ?? 3),
      maxStagnantFailures: Number(ass.limits?.stalledRuns || 3),
    },
    failurePolicy: 'diagnose-before-retry-v1',
    onStall: ass.onStall,
    deliver: ass.deliver,
    worker: ass.worker === 'vulkan' ? 'vulkan' : 'local',
    designRef: run?.objective?.slice(0, 120),
  };
  return {
    ref: ass.ref,
    existing_id: ass.existing_id,
    disposition: ass.disposition,
    parent_key: ass.parent_key,
    position: ass.position,
    priority: ass.priority || 'medium',
    title: ass.title,
    description: ass.brief || ass.description,
    test_command: hostStage?.command || null,
    definition_of_done: dod.length ? dod : [`${ass.title} delivered — ${ass.deliver || ass.onStall || 'verified by host observation'}`],
    scope: { reads: ass.scope?.read || [], writes: ass.scope?.write || [] },
    tools: ass.scope?.tools || [],
    depends_on: dependsOn,
    _harness: harness,
    _assignment: ass,
  };
}

function repairReplacements(repair: any): any[] {
  if (repair.replacement != null) return [repair.replacement];
  return Array.isArray(repair.replacements) ? repair.replacements : [];
}

export function validateRepair(repair: any, run?: RunDesign | null): string[] {
  if (!repair || typeof repair !== 'object') return ['repair must be an object'];
  const errs: string[] = [];
  const ref = String(repair.ref || repair.id || '').trim();
  if (!ref) errs.push('repair ref/id is required');
  if (!String(repair.reason || '').trim()) errs.push(`repair ${ref || '?'} missing reason`);
  const kind = repair.kind;
  if (!['revise', 'diagnostic', 'question', 'unresolved'].includes(kind)) errs.push(`repair ${ref || '?'} invalid kind`);
  if (kind === 'revise') {
    if (repair.replacement != null && repair.replacements != null) errs.push(`repair ${ref} must use replacement or replacements`);
    const replacements = repairReplacements(repair);
    if (!replacements.length) errs.push(`repair ${ref || '?'} missing replacement`);
    else for (const replacement of replacements) {
      errs.push(...validateAssignment(replacement, run).map((e) => `repair ${ref || '?'}: ${e}`));
    }
  }
  if (kind === 'diagnostic' && !String(repair.observation || '').trim()) errs.push(`repair ${ref || '?'} missing diagnostic observation`);
  if (kind === 'question' && (!String(repair.question || '').trim() || !String(repair.changes || '').trim())) errs.push(`repair ${ref || '?'} question needs question and changes`);
  return errs;
}


// ── Draft revision / scratch validation and pure answer/source updates ──────
// Planning and reassessment both run against a scratch draft. Stale replies
// must never mutate or replace the persisted draft.

export interface DraftRevisionBinding {
  projectId?: string;
  draftId?: string;
  baseVersion?: number;
  version?: number;
}

export function validateDraftRevision(draft: DesignDraft | null | undefined, binding: DraftRevisionBinding = {}): string[] {
  const errs: string[] = [];
  if (!draft || typeof draft !== 'object') return ['design draft not found'];
  if (!String(draft.draftId || '').trim()) errs.push('design draft missing draftId');
  if (binding.projectId !== undefined && String(binding.projectId) !== String(draft.projectId)) {
    errs.push(`design draft project mismatch: expected ${binding.projectId}, found ${draft.projectId}`);
  }
  if (binding.draftId !== undefined && String(binding.draftId) !== String(draft.draftId)) {
    errs.push('stale draft id');
  }
  const expectedRaw = binding.baseVersion !== undefined ? binding.baseVersion : binding.version;
  if (expectedRaw !== undefined && Number(expectedRaw) !== Number(draft.version)) {
    errs.push(`stale design revision; current is ${draft.version}`);
  }
  return errs;
}

export type PlanReplyValidation =
  | { ok: true; kind: 'source'; reply: Extract<PlanReply, { kind: 'source' }> }
  | { ok: true; kind: 'question'; reply: Extract<PlanReply, { kind: 'question' }> }
  | { ok: true; kind: 'design'; reply: Extract<PlanReply, { kind: 'design' }> }
  | { ok: false; status: number; errors: string[] };

export function validatePlanReply(reply: any, draft?: DesignDraft | null, binding: DraftRevisionBinding = {}): PlanReplyValidation {
  if (draft) {
    const stale = validateDraftRevision(draft, binding);
    if (stale.length) return { ok: false, status: 409, errors: stale };
    if (reply && typeof reply === 'object' && (reply as any).projectId !== undefined && String((reply as any).projectId) !== String(draft.projectId)) {
      return { ok: false, status: 409, errors: [`project mismatch: ${String((reply as any).projectId)} != ${draft.projectId}`] };
    }
  }
  if (!reply || typeof reply !== 'object') return { ok: false, status: 400, errors: ['plan reply must be an object'] };
  const kind = String(reply.kind || '').trim();
  const errors: string[] = [];
  if (kind === 'source') {
    if (!Array.isArray(reply.refs) || !reply.refs.length || reply.refs.some((r: any) => !String(r || '').trim())) errors.push('source reply requires refs array');
    if (!String(reply.neededFor || '').trim()) errors.push('source reply requires neededFor');
    if (typeof reply.draft !== 'string') errors.push('source reply requires draft text');
    if (errors.length) return { ok: false, status: 400, errors };
    return { ok: true, kind: 'source', reply: { kind: 'source', refs: reply.refs.map(String), neededFor: String(reply.neededFor), draft: String(reply.draft) } };
  }
  if (kind === 'question') {
    if (!String(reply.question || '').trim()) errors.push('question reply requires question');
    if (!String(reply.changes || '').trim()) errors.push('question reply requires changes');
    if (typeof reply.draft !== 'string') errors.push('question reply requires draft text');
    if (errors.length) return { ok: false, status: 400, errors };
    return { ok: true, kind: 'question', reply: { kind: 'question', question: String(reply.question), changes: String(reply.changes), draft: String(reply.draft) } };
  }
  if (kind === 'design') {
    if (!reply.run || typeof reply.run !== 'object') errors.push('design reply requires run');
    else errors.push(...validateRunDesign(reply.run));
    if (errors.length) return { ok: false, status: 400, errors };
    return { ok: true, kind: 'design', reply: { kind: 'design', run: reply.run as RunDesign } };
  }
  return { ok: false, status: 400, errors: [`unknown plan reply kind ${kind || '(empty)'}`] };
}

export function validateAssignmentsReply(
  reply: any,
  draft?: DesignDraft | null,
  run?: RunDesign | null,
  binding: DraftRevisionBinding = {},
): { ok: true; assignments: Assignment[] } | { ok: false; status: number; errors: string[] } {
  if (draft) {
    const stale = validateDraftRevision(draft, binding);
    if (stale.length) return { ok: false, status: 409, errors: stale };
  }
  if (!reply || typeof reply !== 'object') return { ok: false, status: 400, errors: ['assignments reply must be an object'] };
  if (!Array.isArray(reply.assignments) || !reply.assignments.length) return { ok: false, status: 400, errors: ['reply.assignments must be a non-empty array'] };
  const deduped = validateAssignmentGraph(reply.assignments, run || draft?.run || null);
  if (deduped.length) return { ok: false, status: 400, errors: deduped };
  return { ok: true, assignments: reply.assignments as Assignment[] };
}

/**
 * Validate a set of repairs against the existing assignment set before assembly.
 * A revise replacement is an assembly of the current plan, so it must:
 *  - preserve every parent criterion assigned to the replaced task,
 *  - preserve the replaced task's own dependencies and every existing
 *    consumer's dependency on it (unless the consumer is also being revised
 *    to depend on the replacement), and
 *  - leave the resulting assignment graph acyclic with only known dependency IDs.
 * Split replacements (`repair.replacements`) are checked as a union so the
 * pieces together must cover the original criteria and dependencies.
 */
export function validateRepairAssembly(repairs: any[], existingAssignments: any[], run?: RunDesign | null): string[] {
  const errors: string[] = [];
  if (!Array.isArray(repairs)) return ['repairs must be an array'];
  if (!Array.isArray(existingAssignments)) return ['existing assignments must be an array'];
  type Node = { ref: string; criterionIds: string[]; outcomeIds: string[]; dependsOn: string[] };
  const normalize = (a: any): Node | null => {
    if (!a || typeof a !== 'object') return null;
    const ref = dependencyRef(a);
    if (!ref) return null;
    const deps = dependencyIds(a);
    const crit: string[] = Array.isArray(a.criterionIds) ? a.criterionIds.map(String) : [];
    const outcomes: string[] = Array.isArray(a.outcomeIds) ? a.outcomeIds.map(String) : [];
    const depList: string[] = deps.list || [];
    return { ref, criterionIds: [...new Set(crit)], outcomeIds: [...new Set(outcomes)], dependsOn: [...new Set(depList)] };
  };
  const existing = new Map<string, Node>();
  const rawExisting = new Map<string, any>();
  for (const raw of existingAssignments) {
    const node = normalize(raw);
    if (node) { existing.set(node.ref, node); rawExisting.set(node.ref, raw); }
  }
  const replacementsByTarget = new Map<string, any[]>();
  for (const repair of repairs) {
    if (!repair || typeof repair !== 'object') { errors.push('repair must be an object'); continue; }
    const target = String(repair.ref ?? repair.id ?? '').trim();
    errors.push(...validateRepair(repair, run));
    if (repair.kind !== 'revise') continue;
    if (!target) { errors.push('repair ref/id is required'); continue; }
    const list = repairReplacements(repair).filter(r => r && typeof r === 'object');
    if (!list.length) continue;
    if (replacementsByTarget.has(target)) errors.push(`duplicate revise replacement for ${target}`);
    replacementsByTarget.set(target, list);

  }
  const effective = new Map(existing);
  const splitMap = new Map<string, string[]>();
  for (const [target, replacements] of replacementsByTarget) {
    const refs = [...new Set(replacements.map((r) => dependencyRef(r)).filter(Boolean))];
    if (refs.length) splitMap.set(target, refs);
  }
  const depPreservedBy = (replacement: any, dep: string): boolean => {
    const deps = dependencyIds(replacement).list || [];
    if (deps.includes(dep)) return true;
    const mapped = splitMap.get(dep);
    return !!mapped && mapped.length > 0 && mapped.every((r) => deps.includes(r));
  };

  for (const [target, replacements] of replacementsByTarget) {
    const original = existing.get(target);
    const replacementRefs = [...new Set(replacements.map((r) => dependencyRef(r)).filter(Boolean))];
    const originalRaw = rawExisting.get(target);
    if (originalRaw && Array.isArray(originalRaw.stages)) {
      const last = replacements[replacements.length - 1];
      for (const earlier of replacements.slice(0, -1)) {
        if (Array.isArray(earlier?.stages) && earlier.stages.some((s: any) => String(s?.breadth || '').toLowerCase() === 'final')) {
          errors.push(`repair ${target} cannot move the final gate off the final replacement`);
        }
      }
      errors.push(...finalGateErrors(originalRaw.stages, Array.isArray(last?.stages) ? last.stages : [])
        .map(e => `repair ${target} ${e}`));
    }
    if (original) {
      const coveredCriteria = new Set<string>();
      for (const replacement of replacements) {
        for (const c of Array.isArray(replacement.criterionIds) ? replacement.criterionIds.map(String) : []) coveredCriteria.add(c);
      }
      for (const criterion of original.criterionIds) {
        if (!coveredCriteria.has(criterion)) errors.push(`repair ${target} replacement drops parent criterion ${criterion}`);
      }
      for (const dep of original.dependsOn) {
        const kept = replacements.some((replacement) => depPreservedBy(replacement, dep));
        if (!kept) errors.push(`repair ${target} replacement drops dependency ${dep}`);
      }
    }
    const targetRetained = replacementRefs.includes(target);
    for (const [otherRef, consumer] of existing) {
      if (otherRef === target) continue;
      if (!consumer.dependsOn.includes(target)) continue;
      const consumerRepairs = replacementsByTarget.get(otherRef);
      if (consumerRepairs?.length) {
        const replacementDeps = new Set<string>();
        for (const replacement of consumerRepairs) {
          const deps = dependencyIds(replacement);
          for (const dep of deps.list || []) replacementDeps.add(dep);
        }
        if (targetRetained) {
          if (!replacementDeps.has(target)) errors.push(`repair ${otherRef} replacement drops consumer dependency on ${target}`);
        } else if (replacementRefs.length && !replacementRefs.every((r) => replacementDeps.has(r))) {
          errors.push(`repair ${otherRef} replacement drops consumer dependency on ${target}`);
        }
      } else if (!targetRetained) {
        errors.push(`repair ${target} replacement changes ref but consumer ${otherRef} depends on ${target}`);
      }
    }
  }

  const claimed = new Set<string>();
  for (const [target, replacements] of replacementsByTarget) {
    effective.delete(target);
    for (const replacement of replacements) {
      const node = normalize(replacement);
      if (!node) continue;
      if (claimed.has(node.ref) || (node.ref !== target && existing.has(node.ref))) {
        errors.push(`repair ${target} duplicate assignment ref ${node.ref}`);
        continue;
      }
      claimed.add(node.ref);
      effective.set(node.ref, node);
    }
  }
  errors.push(...validateDependencyGraph([...effective.values()]));
  return [...new Set(errors)];
}

export function validateReassessmentReply(
  reply: any,
  draft?: DesignDraft | null,
  run?: RunDesign | null,
  requestedRefs?: string[],
  binding: DraftRevisionBinding = {},
  existingAssignments?: any[],
): { ok: true; repairs: Repair[] } | { ok: false; status: number; errors: string[] } {
  if (draft) {
    const stale = validateDraftRevision(draft, binding);
    if (stale.length) return { ok: false, status: 409, errors: stale };
  }
  if (!reply || typeof reply !== 'object') return { ok: false, status: 400, errors: ['reassessment reply must be an object'] };
  if (!Array.isArray(reply.repairs)) return { ok: false, status: 400, errors: ['reply.repairs must be an array'] };
  const effectiveRun = run || draft?.run || null;
  const requested = Array.isArray(requestedRefs) ? new Set(requestedRefs.map(String)) : null;
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const repair of reply.repairs) {
    const ref = String(repair?.ref || repair?.id || '').trim();
    if (ref && seen.has(ref)) errors.push(`duplicate repair ref ${ref}`);
    if (ref) seen.add(ref);
    if (requested && ref && !requested.has(ref)) errors.push(`repair ${ref} was not requested`);
    if (!existingAssignments) errors.push(...validateRepair(repair, effectiveRun));
  }
  for (const ref of requested ?? []) if (!seen.has(ref)) errors.push(`missing repair for ${ref}`);
  if (existingAssignments) errors.push(...validateRepairAssembly(reply.repairs, existingAssignments, effectiveRun));
  const deduped = [...new Set(errors)];
  if (deduped.length) return { ok: false, status: 400, errors: deduped };
  return { ok: true, repairs: reply.repairs as Repair[] };
}

export function applyDesignAnswer(
  draft: DesignDraft,
  input: {
    projectId?: string;
    draftId?: string;
    baseVersion?: number;
    version?: number;
    field?: string;
    answer?: string;
    value?: string;
    text?: string;
    sourceRef?: string;
    source_ref?: string;
  },
): { ok: true; draft: DesignDraft; hadPending: boolean } | { ok: false; status: number; error: string; draft?: DesignDraft } {
  const stale = validateDraftRevision(draft, {
    projectId: input.projectId,
    draftId: input.draftId,
    baseVersion: input.baseVersion,
    version: input.version,
  });
  if (stale.length) return { ok: false, status: 409, error: stale.join('; '), draft };
  const answer = String(input.answer ?? input.value ?? input.text ?? '').trim();
  if (!answer) return { ok: false, status: 400, error: 'answer is required', draft };
  const next: DesignDraft = JSON.parse(JSON.stringify(draft));
  const field = String(input.field || '').trim();
  const sourceRef = String(input.sourceRef ?? input.source_ref ?? '').trim();
  const ref = sourceRef || `owner-answer-${String((Number(next.version) || 0) + 1)}`;
  const hadPending = !!(next.question || next.sourceRequest);
  next.ownerStatements = [...(Array.isArray(next.ownerStatements) ? next.ownerStatements : []), { text: answer, ref }];
  next.assumptions = [...(Array.isArray(next.assumptions) ? next.assumptions : []), `owner answer${field ? ' (' + field + ')' : ''}: ${answer}${sourceRef ? ' [' + sourceRef + ']' : ''}`];
  if (sourceRef) next.sourceRefs = [...new Set([...(Array.isArray(next.sourceRefs) ? next.sourceRefs : []), sourceRef])];
  next.question = undefined;
  next.sourceRequest = undefined;
  next.version = (Number(next.version) || 0) + 1;
  next.baseVersion = next.version;
  if (next.projectId) saveDesignDraft(next);
  return { ok: true, draft: next, hadPending };
}

export function applyDesignSource(
  draft: DesignDraft,
  input: {
    projectId?: string;
    draftId?: string;
    baseVersion?: number;
    version?: number;
    refs?: string[];
    sourceRefs?: string[];
    ref?: string;
    sourceRef?: string;
    content?: string;
    text?: string;
  },
): { ok: true; draft: DesignDraft; hadPending: boolean } | { ok: false; status: number; error: string; draft?: DesignDraft } {
  const stale = validateDraftRevision(draft, {
    projectId: input.projectId,
    draftId: input.draftId,
    baseVersion: input.baseVersion,
    version: input.version,
  });
  if (stale.length) return { ok: false, status: 409, error: stale.join('; '), draft };
  const rawRefs = [
    ...(Array.isArray(input.refs) ? input.refs : []),
    ...(Array.isArray(input.sourceRefs) ? input.sourceRefs : []),
    ...(input.ref !== undefined ? [input.ref] : []),
    ...(input.sourceRef !== undefined ? [input.sourceRef] : []),
  ].map((r) => String(r || '').trim()).filter(Boolean);
  const uniqueRefs = [...new Set(rawRefs)];
  const contentText = String(input.content ?? input.text ?? '').trim();
  if (!uniqueRefs.length && !contentText) return { ok: false, status: 400, error: 'source ref or content is required', draft };
  const next: DesignDraft = JSON.parse(JSON.stringify(draft));
  const hadPending = !!(next.sourceRequest || next.question);
  const finalRefs = uniqueRefs.length ? uniqueRefs : [`supplied-source-${(Number(next.version) || 0) + 1}`];
  next.sourceRefs = [...new Set([...(Array.isArray(next.sourceRefs) ? next.sourceRefs : []), ...finalRefs])];
  if (contentText) {
    next.knownFacts = [...(Array.isArray(next.knownFacts) ? next.knownFacts : []), `source (${finalRefs.join(', ')}): ${contentText}`];
  }
  next.question = undefined;
  next.sourceRequest = undefined;
  next.version = (Number(next.version) || 0) + 1;
  next.baseVersion = next.version;
  if (next.projectId) saveDesignDraft(next);
  return { ok: true, draft: next, hadPending };
}
