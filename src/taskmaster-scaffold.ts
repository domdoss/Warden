/**
 * Taskmaster scaffold: host-owned template families, project check catalog,
 * draft/clarification persistence and expansion into a versioned per-task harness.
 * Taskmaster proposes intent/checkRef only; the host binds facts, allowed writes,
 * checks, observations and limits, and enforces the result.
 */
import fs from 'fs';
import path from 'path';
import { getDb, getRouterState, setRouterState } from './db.js';
import { classifyTaskKind } from './task-verification.js';

export interface ScaffoldStageObservation {
  criterionId: string;
  expect: string;
}

export interface ScaffoldStage {
  id: string;
  operation: string;
  command?: string;
  args?: string[];
  files?: string[];
  case?: string;
  path?: string;
  inputRefs?: string[];
  workspaceRef?: string;
  breadth?: string;
  kind?: string;
  expect?: Record<string, unknown>;
  timeoutSeconds?: number;
  observations?: ScaffoldStageObservation[];
  justified?: boolean;
  expectedExit?: number;
}

export type ScaffoldKind = 'incremental' | 'docs' | 'final' | 'discovery' | 'owner';

export interface ScaffoldHarness {
  taskId: string;
  revision: number;
  kind: ScaffoldKind;
  intent: string;
  requirements: Array<{ outcome: string; criterion: string; proof: string }>;
  dependsOn: string[];
  scope: { read: string[]; write: string[]; tools: string[] };
  stages: ScaffoldStage[];
  resources: string[];
  limits: {
    attemptSeconds: number;
    checkSeconds: number;
    maxAttemptsPerRevision: number;
    maxReassessments: number;
    maxStagnantFailures: number;
  };
  failurePolicy: string;
  serial?: boolean;
  workerRequired?: boolean;
  question?: string;
  changes?: string;
}

export interface BriefDraft {
  briefId: string;
  projectId: string;
  briefRevision: number;
  gist: string;
  ownerConstraints: string[];
  openQuestions: string[];
  sourceRefs: string[];
  fields: Record<string, unknown>;
  answers: Record<string, { value: string; sourceRef: string; revision: number }>;
  createdAt: number;
  updatedAt: number;
}

export interface HostBindingContext {
  projectId: string;
  briefId: string;
  briefRevision: number;
  taskId: string;
  revision: number;
  outcome: string;
  criterion: string;
  dependsOn: string[];
  allowedReads: string[];
  allowedWrites: string[];
  tools?: string[];
  requirements?: Array<{ outcome: string; criterion: string; proof: string }>;
  resources?: string[];
  limits?: Partial<ScaffoldHarness['limits']>;
  kind?: ScaffoldHarness['kind'];
  buildJustified?: boolean;
  answers?: Record<string, unknown>;
}

export interface TaskmasterReply {
  action: 'clarify' | 'discover' | 'fill' | 'blocked' | string;
  briefId?: string;
  briefRevision?: number;
  field?: string;
  question?: string;
  affects?: string[];
  template?: string;
  values?: Record<string, unknown>;
  missingFact?: string;
  boundedRead?: string;
  settles?: string;
  reason?: string;
}

export interface CheckCatalog {
  format?: string;
  operations: Record<string, any>;
  checks: Record<string, any>;
  allowedTools?: string[];
  allowedObservations?: string[] | Record<string, unknown>;
  allowedObservationFields?: string[];
  [key: string]: unknown;
}

const SCAFFOLD_KINDS = new Set<ScaffoldKind>(['incremental', 'docs', 'final', 'discovery', 'owner']);
const OPERATION_BINDING_KEYS = ['vitest.targeted', 'project.build', 'artifact.check', 'project.fullTest', 'shell.command', 'review', 'observe'];
const OPERATION_ALIASES: Record<string, string> = {
  'targeted-test': 'vitest.targeted',
  'fullTest': 'project.fullTest',
  'fulltest': 'project.fullTest',
  'project.fulltest': 'project.fullTest',
};
const REVIEW_ALLOWED_OPERATIONS = new Set(['review_draft', 'observe', 'review']);
const FULL_SUITE_MARKER = /\bfullTest\b|npm\s+(?:run\s+)?test\b|(?:npx\s+)?vitest\s+run\s+tests\/kingdom\b/i;
const SOURCE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|c|cc|cpp|h|hpp|java|kt|swift|rb|php|sh|zsh)$/i;
const ALLOWED_STAGE_FIELDS = new Set([
  'id', 'operation', 'command', 'args', 'files', 'case', 'path', 'inputRefs', 'workspaceRef',
  'breadth', 'kind', 'expect', 'timeoutSeconds', 'observations', 'justified', 'expectedExit',
]);

let scaffoldCache: { file: string; mtimeMs: number; data: any } | null = null;

function findConfigFile(filename: string, envVar?: string): string {
  const candidates = [
    envVar ? process.env[envVar] || '' : '',
    path.join(process.cwd(), 'config', filename),
    `/opt/Warden/config/${filename}`,
  ].filter(Boolean);
  for (const file of candidates) {
    try { if (fs.existsSync(file)) return file; } catch { /* try next */ }
  }
  throw new Error(`taskmaster config not found (config/${filename})`);
}

export function loadScaffold(): any {
  const file = findConfigFile('taskmaster-scaffold.json', 'WARDEN_TASKMASTER_SCAFFOLD');
  try {
    const stat = fs.statSync(file);
    if (scaffoldCache && scaffoldCache.file === file && scaffoldCache.mtimeMs === stat.mtimeMs) return scaffoldCache.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    scaffoldCache = { file, mtimeMs: stat.mtimeMs, data };
    return data;
  } catch (err: any) {
    throw new Error(`taskmaster scaffold invalid: ${err?.message || err}`);
  }
}

export function loadCheckCatalog(file?: string): CheckCatalog {
  const resolved = file || findConfigFile('taskmaster-checks.json', 'WARDEN_TASKMASTER_CHECKS');
  let catalog: any;
  try {
    catalog = JSON.parse(fs.readFileSync(resolved, 'utf-8'));
  } catch (err: any) {
    throw new Error(`taskmaster check catalog unreadable: ${err?.message || err}`);
  }
  const errors = validateCheckCatalog(catalog, loadScaffold());
  if (errors.length) throw new Error(`taskmaster check catalog invalid: ${errors.join('; ')}`);
  return catalog as CheckCatalog;
}

export function loadApprovedChecks(file?: string): Record<string, any> {
  return loadCheckCatalog(file).checks;
}

function observationAllowlist(catalog: any): Set<string> | null {
  const raw = catalog?.allowedObservations;
  if (Array.isArray(raw)) return new Set(raw.map(String));
  if (raw && typeof raw === 'object') return new Set(Object.keys(raw));
  return null;
}

function observationFieldAllowlist(catalog: any): Set<string> {
  const fields = catalog?.allowedObservationFields;
  if (Array.isArray(fields) && fields.length) return new Set(fields.map(String));
  return new Set(['criterionId', 'expect']);
}

function toolAllowlist(scaffold: any, catalog: any): Set<string> | null {
  const out = new Set<string>();
  if (Array.isArray(scaffold?.allowedTools)) for (const t of scaffold.allowedTools) out.add(String(t));
  if (Array.isArray(catalog?.allowedTools)) for (const t of catalog.allowedTools) out.add(String(t));
  return out.size ? out : null;
}

function safeRelPath(p: string): boolean {
  const s = String(p || '').replace(/\\/g, '/').trim();
  return !!s && !path.isAbsolute(s) && !s.split('/').includes('..');
}

function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

function commandAllowed(command: string, allow: any): boolean {
  const c = String(command || '').trim();
  if (!c) return false;
  if (!Array.isArray(allow) || !allow.length) return false;
  for (const raw of allow) {
    const a = String(raw || '').trim();
    if (!a) continue;
    if (a === '*' || a === c) return true;
    if (a.endsWith('*') && c.startsWith(a.slice(0, -1))) return true;
    if (c.startsWith(a + ' ')) return true;
  }
  return false;
}

function argsAllowed(args: string[], binding: any): boolean {
  if (!Array.isArray(args) || !args.length) return false;
  if (Array.isArray(binding?.fixedArgs)) {
    const fixed = binding.fixedArgs.map(String);
    if (args.length === fixed.length && args.every((a, i) => a === fixed[i])) return true;
  }
  const joined = args.join(' ');
  if (commandAllowed(joined, binding?.allow)) return true;
  if (Array.isArray(binding?.allowedArgs) && args.every((a) => binding.allowedArgs.map(String).includes(a))) return true;
  return false;
}

function hasDangerousShell(command: string): boolean {
  return /[;&|`><\n]/.test(String(command || ''));
}

function resolveOperationBinding(operation: string, catalog: any): { key: string; operation: string; binding: any; kind: string } | null {
  const raw = String(operation || '').trim();
  if (!raw) return null;
  const ops = catalog?.operations;
  if (!ops || typeof ops !== 'object') return null;
  const alias = OPERATION_ALIASES[raw] || raw;
  for (const candidate of [raw, alias]) {
    if (ops[candidate] && typeof ops[candidate] === 'object') {
      const binding = ops[candidate];
      const kind = String(binding.kind || (candidate === 'review' ? 'review' : candidate === 'observe' ? 'observe' : 'host_check'));
      return { key: candidate, operation: raw, binding, kind };
    }
  }
  // review/observe bindings may allow additional operation names.
  for (const key of ['review', 'observe']) {
    const binding = ops[key];
    if (binding && Array.isArray(binding.allow) && binding.allow.map(String).includes(raw)) {
      return { key, operation: raw, binding, kind: String(binding.kind || key) };
    }
  }
  for (const [key, binding] of Object.entries(ops)) {
    if (!binding || typeof binding !== 'object') continue;
    const b = binding as any;
    if (Array.isArray(b.allow) && b.allow.map(String).includes(raw)) {
      return { key, operation: raw, binding: b, kind: String(b.kind || 'host_check') };
    }
  }
  return null;
}

function validateObservationList(
  observations: any,
  where: string,
  catalog: any,
  errors: string[],
  requireNonEmpty = false,
): void {
  if (observations === undefined) {
    if (requireNonEmpty) errors.push(`${where} needs observations`);
    return;
  }
  if (!Array.isArray(observations) || !observations.length) {
    errors.push(`${where} observations must be a non-empty array`);
    return;
  }
  const allowedFields = observationFieldAllowlist(catalog);
  for (const ob of observations) {
    if (!ob || typeof ob !== 'object') { errors.push(`${where} observation must be an object`); continue; }
    for (const k of Object.keys(ob)) {
      if (!allowedFields.has(k)) errors.push(`${where} unknown observation field ${k}`);
    }
    if (!isNonEmptyString((ob as any).criterionId)) errors.push(`${where} observation needs criterionId and expect`);
    if (!isNonEmptyString((ob as any).expect)) errors.push(`${where} observation needs criterionId and expect`);
  }
}

export function validateCheckEntry(ref: string, check: any, catalog: any): string[] {
  const errors: string[] = [];
  const prefix = `check ${ref || '(empty)'}`;
  if (!isNonEmptyString(ref)) errors.push('check ref is required');
  if (!check || typeof check !== 'object') return [...errors, `${prefix} must be an object`];
  if (!isNonEmptyString(check.criterion)) errors.push(`${prefix} missing criterion`);
  if (!isNonEmptyString(check.proof)) errors.push(`${prefix} missing proof`);
  if (check.tieRule !== undefined && !isNonEmptyString(check.tieRule)) errors.push(`${prefix} tieRule must be a string`);
  if (check.families !== undefined && (!Array.isArray(check.families) || check.families.some((f: any) => !isNonEmptyString(f)))) {
    errors.push(`${prefix} families must be an array of template names`);
  }
  validateObservationList(check.observations, prefix, catalog, errors, false);
  if (!check.stage || typeof check.stage !== 'object') {
    errors.push(`${prefix} missing stage`);
    return errors;
  }
  const stage = check.stage;
  for (const k of Object.keys(stage)) {
    if (!ALLOWED_STAGE_FIELDS.has(k)) errors.push(`${prefix} stage has unknown field ${k}`);
  }
  if (!isNonEmptyString(stage.id)) errors.push(`${prefix} stage missing id`);
  if (!isNonEmptyString(stage.operation)) errors.push(`${prefix} stage missing operation`);
  if (check.observations !== undefined && stage.observations !== undefined) {
    errors.push(`${prefix} define observations either on the check or on the stage, not both`);
  }
  if (stage.observations !== undefined) validateObservationList(stage.observations, `${prefix} stage ${stage.id || '?'}`, catalog, errors, true);

  const resolved = resolveOperationBinding(String(stage.operation || ''), catalog);
  if (!resolved) {
    errors.push(`${prefix} uses unknown operation ${String(stage.operation || '(empty)')}`);
    return errors;
  }
  const { binding, kind: bindingKind, key } = resolved;
  const stageKind = stage.kind === undefined ? null : String(stage.kind);
  if (bindingKind === 'host_check') {
    if (stageKind !== null && stageKind !== 'host_check') errors.push(`${prefix} stage ${stage.id} operation ${stage.operation} must use kind host_check`);
  } else {
    if (stageKind !== null && stageKind !== 'review' && stageKind !== 'observe') {
      errors.push(`${prefix} stage ${stage.id} operation ${stage.operation} cannot use kind ${stageKind}`);
    }
    if (bindingKind === 'review' && stageKind === 'observe') { /* review_draft may be used by an observe pass */ }
    if (stageKind === 'review' && bindingKind === 'observe' && key === 'observe' && !['review_draft'].includes(String(stage.operation))) {
      errors.push(`${prefix} stage ${stage.id} observe operation cannot use kind review`);
    }
  }
  if (bindingKind === 'host_check') {
    if (!(Number(stage.timeoutSeconds) > 0)) errors.push(`${prefix} stage ${stage.id} missing timeoutSeconds`);
    if (binding.breadth && !['targeted', 'build', 'final'].includes(String(binding.breadth))) errors.push(`${prefix} operation binding ${key} has invalid breadth`);
    if (stage.breadth !== undefined) {
      if (!['targeted', 'build', 'final'].includes(String(stage.breadth))) errors.push(`${prefix} stage ${stage.id} invalid breadth`);
      else if (binding.breadth && String(stage.breadth) !== String(binding.breadth)) errors.push(`${prefix} stage ${stage.id} breadth ${stage.breadth} conflicts with binding ${binding.breadth}`);
    }
    if (!stage.expect || typeof stage.expect !== 'object' || Array.isArray(stage.expect)) {
      errors.push(`${prefix} stage ${stage.id} missing expect`);
    } else {
      const keys = Object.keys(stage.expect);
      if (!keys.length) errors.push(`${prefix} stage ${stage.id} missing observations in expect`);
      const allow = observationAllowlist(catalog);
      if (!allow) errors.push(`${prefix} catalog has no allowedObservations`);
      else for (const k of keys) if (!allow.has(k)) errors.push(`${prefix} stage ${stage.id} unknown observation ${k}`);
    }
    const opKey = OPERATION_ALIASES[String(stage.operation)] || String(stage.operation);
    if (opKey === 'vitest.targeted') {
      if (!Array.isArray(stage.files) || !stage.files.length) errors.push(`${prefix} stage ${stage.id} vitest.targeted requires files`);
      else {
        const pattern = binding.filesPattern ? new RegExp(String(binding.filesPattern), 'i') : /\.test\.[cm]?[jt]sx?$/i;
        for (const f of stage.files) {
          if (!safeRelPath(String(f))) errors.push(`${prefix} stage ${stage.id} unsafe test file ${f}`);
          else if (!pattern.test(String(f))) errors.push(`${prefix} stage ${stage.id} file is not a targeted test: ${f}`);
        }
      }
      if (stage.command !== undefined && (!isNonEmptyString(stage.command) || !commandAllowed(String(stage.command), binding.allow) || FULL_SUITE_MARKER.test(String(stage.command)) || hasDangerousShell(String(stage.command)))) {
        errors.push(`${prefix} stage ${stage.id} command is not an approved targeted vitest command`);
      }
      if (stage.args !== undefined && !argsAllowed((stage.args as any[]).map(String), binding)) errors.push(`${prefix} stage ${stage.id} args are not approved for vitest.targeted`);
    } else if (opKey === 'project.build') {
      if (stage.files !== undefined) errors.push(`${prefix} stage ${stage.id} project.build must not declare files`);
      if (stage.command !== undefined && (!isNonEmptyString(stage.command) || !commandAllowed(String(stage.command), binding.allow) || hasDangerousShell(String(stage.command)))) {
        errors.push(`${prefix} stage ${stage.id} command is not an approved build command`);
      }
      if (stage.args !== undefined && !argsAllowed((stage.args as any[]).map(String), binding)) errors.push(`${prefix} stage ${stage.id} args are not approved for project.build`);
    } else if (opKey === 'artifact.check') {
      if (!safeRelPath(String(stage.path || ''))) errors.push(`${prefix} stage ${stage.id} artifact.check requires a safe project-relative path`);
      if (stage.command === undefined && stage.args === undefined) errors.push(`${prefix} stage ${stage.id} artifact.check requires command or args`);
      if (stage.command !== undefined && (!isNonEmptyString(stage.command) || !commandAllowed(String(stage.command), binding.allow) || hasDangerousShell(String(stage.command)))) {
        errors.push(`${prefix} stage ${stage.id} command is not an approved artifact check`);
      }
      if (stage.args !== undefined && !argsAllowed((stage.args as any[]).map(String), binding)) errors.push(`${prefix} stage ${stage.id} args are not approved for artifact.check`);
    } else if (opKey === 'project.fullTest') {
      if (stage.files !== undefined) errors.push(`${prefix} stage ${stage.id} project.fullTest must not declare files`);
      if (stage.breadth !== undefined && stage.breadth !== 'final') errors.push(`${prefix} stage ${stage.id} project.fullTest requires final breadth`);
      if (stage.command !== undefined && (!isNonEmptyString(stage.command) || !commandAllowed(String(stage.command), binding.allow) || hasDangerousShell(String(stage.command)))) {
        errors.push(`${prefix} stage ${stage.id} command is not an approved full-suite command`);
      }
      if (stage.args !== undefined && !argsAllowed((stage.args as any[]).map(String), binding)) errors.push(`${prefix} stage ${stage.id} args are not approved for project.fullTest`);
    } else if (opKey === 'shell.command') {
      if (stage.command === undefined && stage.args === undefined) errors.push(`${prefix} stage ${stage.id} shell.command requires command or args`);
      const cmdText = stage.command !== undefined ? String(stage.command) : (Array.isArray(stage.args) ? stage.args.map(String).join(' ') : '');
      if (!commandAllowed(cmdText, binding.allow)) errors.push(`${prefix} stage ${stage.id} shell command is not in the approved allowlist`);
      if (hasDangerousShell(cmdText)) errors.push(`${prefix} stage ${stage.id} shell command contains a disallowed separator`);
      if (FULL_SUITE_MARKER.test(cmdText)) errors.push(`${prefix} stage ${stage.id} shell command cannot launch the full suite`);
    }
  } else {
    if (!(Number(stage.timeoutSeconds) > 0)) errors.push(`${prefix} stage ${stage.id} missing timeoutSeconds`);
    if (stage.command !== undefined || stage.args !== undefined) errors.push(`${prefix} stage ${stage.id} ${bindingKind} stage cannot request shell commands`);
    if (!stage.expect || typeof stage.expect !== 'object' || Array.isArray(stage.expect)) {
      errors.push(`${prefix} stage ${stage.id} missing expect`);
    } else {
      const keys = Object.keys(stage.expect);
      if (!keys.length) errors.push(`${prefix} stage ${stage.id} missing observations in expect`);
      const allow = observationAllowlist(catalog);
      if (!allow) errors.push(`${prefix} catalog has no allowedObservations`);
      else for (const k of keys) if (!allow.has(k)) errors.push(`${prefix} stage ${stage.id} unknown observation ${k}`);
    }
    if (stage.inputRefs !== undefined && (!Array.isArray(stage.inputRefs) || stage.inputRefs.some((r: any) => !isNonEmptyString(r)))) {
      errors.push(`${prefix} stage ${stage.id} inputRefs must be strings`);
    }
    if (stage.kind === 'review' && bindingKind === 'observe' && !['review_draft', 'observe'].includes(String(stage.operation))) {
      errors.push(`${prefix} stage ${stage.id} operation ${stage.operation} is not in the approved observe allowlist`);
    }
  }
  if (check.observations !== undefined && !Array.isArray(check.observations)) errors.push(`${prefix} observations must be an array`);
  return errors;
}

export function validateCheckCatalog(catalog: any, scaffold: any = loadScaffold()): string[] {
  const errors: string[] = [];
  if (!catalog || typeof catalog !== 'object') return ['check catalog must be an object'];
  if (catalog.format !== undefined && !/^warden\.taskmaster-checks\.v1$/.test(String(catalog.format))) {
    errors.push(`unknown check catalog format ${String(catalog.format)}`);
  }
  const ops = catalog.operations;
  if (!ops || typeof ops !== 'object' || Array.isArray(ops)) {
    errors.push('operations must be a non-empty object');
  } else {
    for (const key of Object.keys(ops)) {
      if (!OPERATION_BINDING_KEYS.includes(key)) errors.push(`unknown operation binding ${key}`);
    }
    for (const key of OPERATION_BINDING_KEYS) {
      if (!ops[key] || typeof ops[key] !== 'object') { errors.push(`missing operation binding ${key}`); continue; }
      const b = ops[key];
      const kind = String(b.kind || '');
      if (!['host_check', 'review', 'observe'].includes(kind)) { errors.push(`operation binding ${key} has invalid kind ${kind || '(empty)'}`); continue; }
      if (kind === 'host_check') {
        if (!['targeted', 'build', 'final'].includes(String(b.breadth || ''))) errors.push(`operation binding ${key} has invalid breadth ${String(b.breadth || '')}`);
        if (b.timeoutSeconds !== undefined && !(Number(b.timeoutSeconds) > 0)) errors.push(`operation binding ${key} timeoutSeconds must be positive`);
        if (b.allow !== undefined && (!Array.isArray(b.allow) || b.allow.some((x: any) => !isNonEmptyString(x)))) errors.push(`operation binding ${key} allow must be an array of commands`);
        if (b.fixedArgs !== undefined && (!Array.isArray(b.fixedArgs) || b.fixedArgs.some((x: any) => !isNonEmptyString(x)))) errors.push(`operation binding ${key} fixedArgs must be an array of strings`);
        if (b.allowedArgs !== undefined && (!Array.isArray(b.allowedArgs) || b.allowedArgs.some((x: any) => !isNonEmptyString(x)))) errors.push(`operation binding ${key} allowedArgs must be an array of strings`);
        if (key === 'shell.command' && (!Array.isArray(b.allow) || !b.allow.length)) errors.push('shell.command binding requires an allowlist');
      } else {
        if (!Array.isArray(b.allow) || !b.allow.length) errors.push(`operation binding ${key} requires an allowlist`);
        else for (const op of b.allow) {
          if (!isNonEmptyString(op) || !REVIEW_ALLOWED_OPERATIONS.has(String(op))) errors.push(`operation binding ${key} allowlist contains unknown operation ${String(op)}`);
        }
      }
    }
    const expectedBreadth: Record<string, string> = {
      'vitest.targeted': 'targeted',
      'project.build': 'build',
      'artifact.check': 'targeted',
      'project.fullTest': 'final',
      'shell.command': 'targeted',
    };
    for (const [key, breadth] of Object.entries(expectedBreadth)) {
      const b = ops[key];
      if (b && String(b.kind) === 'host_check' && b.breadth && String(b.breadth) !== breadth) {
        errors.push(`operation binding ${key} must use ${breadth} breadth`);
      }
    }
  }
  if (catalog.allowedTools !== undefined && (!Array.isArray(catalog.allowedTools) || catalog.allowedTools.some((t: any) => !isNonEmptyString(t)))) {
    errors.push('allowedTools must be an array of tool names');
  }
  const allowRoles = observationAllowlist(catalog);
  if (!allowRoles || !allowRoles.size) errors.push('allowedObservations must list permitted observation names');
  if (catalog.allowedObservationFields !== undefined && (!Array.isArray(catalog.allowedObservationFields) || catalog.allowedObservationFields.some((f: any) => !isNonEmptyString(f)))) {
    errors.push('allowedObservationFields must be an array of field names');
  }
  if (!catalog.checks || typeof catalog.checks !== 'object' || Array.isArray(catalog.checks)) {
    errors.push('checks must be an object');
  } else {
    for (const [ref, check] of Object.entries(catalog.checks)) {
      errors.push(...validateCheckEntry(ref, check, catalog));
    }
  }
  return errors;
}

function draftKey(projectId: string): string {
  return `taskmaster:draft:${projectId}`;
}

export function getDraft(projectId: string): BriefDraft | null {
  try {
    const raw = getRouterState(draftKey(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as BriefDraft : null;
  } catch { return null; }
}

export function saveDraft(draft: BriefDraft): void {
  draft.updatedAt = Date.now();
  setRouterState(draftKey(draft.projectId), JSON.stringify(draft));
}

export function createDraft(input: {
  projectId: string;
  gist: string;
  ownerConstraints?: string[];
  openQuestions?: string[];
  sourceRefs?: string[];
  briefId?: string;
}): BriefDraft {
  const now = Date.now();
  const draft: BriefDraft = {
    briefId: input.briefId || ('brief-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 6)),
    projectId: input.projectId,
    briefRevision: 1,
    gist: String(input.gist || '').trim(),
    ownerConstraints: [...new Set((input.ownerConstraints || []).map(String).map((x) => x.trim()).filter(Boolean))],
    openQuestions: [...new Set((input.openQuestions || []).map(String).map((x) => x.trim()).filter(Boolean))],
    sourceRefs: [...new Set((input.sourceRefs || []).map(String).map((x) => x.trim()).filter(Boolean))],
    fields: {},
    answers: {},
    createdAt: now,
    updatedAt: now,
  };
  saveDraft(draft);
  return draft;
}

function findDraftByBriefId(briefId: string): BriefDraft | null {
  try {
    const rows = getDb().prepare("SELECT key, value FROM router_state WHERE key LIKE 'taskmaster:draft:%'").all() as any[];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row?.value || ''));
        if (parsed && parsed.briefId === briefId) return parsed as BriefDraft;
      } catch { /* skip malformed */ }
    }
  } catch { /* database may not be ready */ }
  return null;
}

export function applyOwnerAnswer(input: {
  projectId?: string;
  briefId: string;
  briefRevision: number;
  field: string;
  value: string;
  sourceRef?: string;
}): { ok: true; brief: BriefDraft } | { ok: false; error: string; status?: number; brief?: BriefDraft } {
  const briefId = String(input.briefId || '').trim();
  const field = String(input.field || '').trim();
  const value = String(input.value || '').trim();
  if (!briefId || !field || !value) return { ok: false, error: 'briefId, field and value are required', status: 400 };
  let draft: BriefDraft | null = input.projectId ? getDraft(input.projectId) : findDraftByBriefId(briefId);
  if (draft && draft.briefId !== briefId) draft = null;
  if (!draft && !input.projectId) draft = findDraftByBriefId(briefId);
  if (!draft) return { ok: false, error: 'draft not found', status: 404 };
  if (Number(input.briefRevision) !== Number(draft.briefRevision)) {
    return { ok: false, error: `stale brief revision ${input.briefRevision}; current is ${draft.briefRevision}`, status: 409, brief: draft };
  }
  // Work on a copy so a rejected or failed update cannot mutate the persisted draft.
  const next: BriefDraft = JSON.parse(JSON.stringify(draft));
  const nextRevision = next.briefRevision + 1;
  next.answers = next.answers && typeof next.answers === 'object' ? next.answers : {};
  next.fields = next.fields && typeof next.fields === 'object' ? next.fields : {};
  next.sourceRefs = Array.isArray(next.sourceRefs) ? next.sourceRefs : [];
  next.openQuestions = Array.isArray(next.openQuestions) ? next.openQuestions : [];
  const sourceRef = String(input.sourceRef || '').trim() || `owner-turn-${nextRevision}`;
  next.answers[field] = { value, sourceRef, revision: nextRevision };
  next.fields[field] = value;
  next.openQuestions = next.openQuestions.filter((q) => q !== field && !q.includes(field) && q !== sourceRef);
  const answered = new Set(Object.keys(next.answers).map((k) => k.toLowerCase()));
  next.openQuestions = next.openQuestions.filter((q) => {
    const low = q.toLowerCase();
    return ![...answered].some((k) => low.includes(k));
  });
  if (input.sourceRef) next.sourceRefs.push(String(input.sourceRef));
  next.sourceRefs = [...new Set(next.sourceRefs)];
  next.briefRevision = nextRevision;
  saveDraft(next);
  return { ok: true, brief: next };
}

function normalizeAnswerValues(host: HostBindingContext, draft?: BriefDraft | null): Record<string, string> {
  const values: Record<string, string> = {};
  const rawHost = (host as any)?.answers;
  if (rawHost && typeof rawHost === 'object') {
    for (const [k, v] of Object.entries(rawHost)) {
      if (v && typeof v === 'object' && typeof (v as any).value === 'string') values[k] = String((v as any).value);
      else if (typeof v === 'string') values[k] = v;
    }
  }
  if (draft && draft.answers && typeof draft.answers === 'object') {
    for (const [k, v] of Object.entries(draft.answers)) {
      if (v && typeof v.value === 'string') values[k] = v.value;
    }
  }
  return values;
}

/**
 * Validate the dependency graph across scaffolded harnesses/assignments.
 * Rejects duplicate task ids, malformed/self/unknown dependencies and cycles.
 * Independent branches are valid.
 */
export function validateHarnessDependencyGraph(harnesses: any[]): string[] {
  const errors: string[] = [];
  if (!Array.isArray(harnesses)) return ['harness graph must be an array'];
  const refs = new Set<string>();
  const edges = new Map<string, string[]>();
  for (const h of harnesses) {
    if (!h || typeof h !== 'object') { errors.push('harness node must be an object'); continue; }
    const ref = String(h.taskId ?? h.ref ?? h.id ?? '').trim();
    if (!ref) { errors.push('harness node missing taskId'); continue; }
    if (refs.has(ref)) errors.push(`duplicate harness taskId ${ref}`);
    refs.add(ref);
    const raw = h.dependsOn !== undefined ? h.dependsOn : h.depends_on;
    let list: unknown = raw;
    if (typeof list === 'string') {
      const text = list.trim();
      if (!text) list = [];
      else {
        try { list = JSON.parse(text); } catch { errors.push(`task ${ref} dependency list is not valid JSON`); list = []; }
      }
    }
    if (list === undefined || list === null) list = [];
    if (!Array.isArray(list)) { errors.push(`task ${ref} dependencies must be an array`); edges.set(ref, []); continue; }
    const deps: string[] = [];
    for (const item of list) {
      if (!isNonEmptyString(item)) { errors.push(`task ${ref} dependency ids must be non-empty strings`); continue; }
      const id = String(item).trim();
      if (id === ref) { errors.push(`task ${ref} cannot depend on itself`); continue; }
      if (!deps.includes(id)) deps.push(id);
    }
    edges.set(ref, deps);
  }
  for (const [ref, deps] of edges) {
    for (const dep of deps) if (!refs.has(dep)) errors.push(`task ${ref} unknown dependency ${dep}`);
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

export function validateHarness(
  harness: ScaffoldHarness,
  host: HostBindingContext,
  scaffold: any = loadScaffold(),
  catalog?: CheckCatalog | null,
): string[] {
  const errors: string[] = [];
  if (!harness || typeof harness !== 'object') return ['harness is missing'];
  let catalogObj: any = catalog || null;
  if (!catalogObj) {
    try { catalogObj = loadCheckCatalog(); } catch { catalogObj = null; }
  }
  if (!harness.taskId) errors.push('taskId is required');
  if (!Number.isFinite(Number(harness.revision)) || Number(harness.revision) < 1) errors.push('revision must be >= 1');
  if (!SCAFFOLD_KINDS.has(harness.kind)) errors.push(`unknown task kind ${String(harness.kind)}`);
  if (!String(harness.intent || '').trim()) errors.push('intent is required');
  if (!Array.isArray(harness.requirements) || !harness.requirements.length) errors.push('requirements are required');
  for (const r of harness.requirements || []) {
    if (!r || !String(r.outcome || '').trim() || !String(r.criterion || '').trim() || !String(r.proof || '').trim()) {
      errors.push('each requirement needs outcome, criterion and proof'); break;
    }
  }
  if (host.outcome && harness.requirements?.length && !harness.requirements.some((r) => r.outcome === host.outcome)) {
    errors.push(`requirements do not cover host outcome ${host.outcome}`);
  }
  if (host.criterion && harness.requirements?.length && !harness.requirements.some((r) => r.criterion === host.criterion)) {
    errors.push(`requirements do not cover host criterion ${host.criterion}`);
  }

  if (!harness.scope || typeof harness.scope !== 'object') errors.push('scope is required');
  const scope: any = (harness.scope && typeof harness.scope === 'object') ? harness.scope : {};
  for (const k of Object.keys(scope)) {
    if (!['read', 'write', 'tools'].includes(k)) errors.push(`unknown scope field ${k}`);
  }
  if (!Array.isArray(scope.read)) errors.push('scope.read must be an array');
  if (!Array.isArray(scope.write)) errors.push('scope.write must be an array');
  if (!Array.isArray(scope.tools)) errors.push('scope.tools must be an explicit array');
  for (const f of [...(scope.read || []), ...(scope.write || [])]) if (!safeRelPath(f)) errors.push(`unsafe/non-relative scope path: ${f}`);
  if (Array.isArray(host.allowedReads)) {
    const allowed = new Set(host.allowedReads);
    for (const f of scope.read || []) if (!allowed.has(f)) errors.push(`read not granted: ${f}`);
  }
  if (Array.isArray(host.allowedWrites)) {
    const allowed = new Set(host.allowedWrites);
    for (const f of scope.write || []) if (!allowed.has(f)) errors.push(`write not granted: ${f}`);
  }
  if (Array.isArray(scope.tools)) {
    const allowTools = toolAllowlist(scaffold, catalogObj);
    for (const tool of scope.tools) {
      if (!isNonEmptyString(tool)) errors.push(`invalid scope tool ${JSON.stringify(tool)}`);
      else if (allowTools && !allowTools.has(tool)) errors.push(`unknown scope tool ${tool}`);
    }
    if (harness.kind !== 'owner' && !scope.tools.length) errors.push('scope.tools is required');
  }

  const kindConfig = scaffold?.templates?.[templateNameForKind(harness.kind, scaffold)] || {};
  if (harness.kind === 'discovery') {
    const readOnly = new Set((kindConfig.readOnlyTools || ['Read', 'Glob', 'Grep', 'HostCheck']).map(String));
    for (const tool of scope.tools || []) {
      if (!readOnly.has(tool)) errors.push(`discovery task cannot grant write/unsafe tool ${tool}`);
    }
  }
  if (harness.kind === 'owner') {
    if ((scope.write || []).length) errors.push('owner decision task must not grant writes');
    if ((scope.tools || []).length) errors.push('owner decision task must not grant tools');
    if ((scope.read || []).length) errors.push('owner decision task must not grant reads');
  }

  if (harness.dependsOn !== undefined && !Array.isArray(harness.dependsOn)) {
    errors.push('dependsOn must be an array');
  } else if (Array.isArray(harness.dependsOn)) {
    const seenDeps = new Set<string>();
    for (const dep of harness.dependsOn) {
      if (!isNonEmptyString(dep)) { errors.push('dependsOn entries must be non-empty strings'); continue; }
      const id = String(dep).trim();
      if (id === String(harness.taskId || '').trim()) errors.push(`task ${harness.taskId} cannot depend on itself`);
      else if (seenDeps.has(id)) errors.push(`duplicate dependency ${id} on task ${harness.taskId}`);
      seenDeps.add(id);
    }
  }
  if (!Array.isArray(harness.stages)) errors.push('stages must be an array');
  const criteria = new Set((harness.requirements || []).map((r) => r.criterion));
  if (host.criterion) criteria.add(host.criterion);
  const obsAllow = catalogObj ? observationAllowlist(catalogObj) : null;
  const ids = new Set<string>();
  const stages = Array.isArray(harness.stages) ? harness.stages : [];
  if (harness.kind === 'owner' && stages.length) errors.push('owner decision task must not have worker stages');
  for (const st of stages) {
    if (!st || !String(st.id || '').trim()) { errors.push('stage id is required'); continue; }
    if (ids.has(st.id)) errors.push(`duplicate stage id ${st.id}`);
    ids.add(st.id);
    if (!String(st.operation || '').trim()) errors.push(`stage ${st.id} missing operation`);
    else if (catalogObj && !resolveOperationBinding(String(st.operation), catalogObj)) {
      errors.push(`stage ${st.id} uses unknown operation ${st.operation}`);
    }
    if (!st.expect || typeof st.expect !== 'object') errors.push(`stage ${st.id} missing expect`);
    else if (obsAllow) {
      for (const k of Object.keys(st.expect)) {
        if (!obsAllow.has(k)) errors.push(`stage ${st.id} unknown observation ${k}`);
      }
    }
    if (!(Number(st.timeoutSeconds) > 0)) errors.push(`stage ${st.id} missing timeoutSeconds`);
    if (st.observations !== undefined) {
      validateObservationList(st.observations, `stage ${st.id}`, catalogObj || { allowedObservationFields: undefined }, errors, true);
      for (const ob of Array.isArray(st.observations) ? st.observations : []) {
        if (ob && isNonEmptyString(ob.criterionId) && criteria.size && !criteria.has(ob.criterionId)) {
          errors.push(`stage ${st.id} unknown observation criterion ${ob.criterionId}`);
        }
      }
    }
    if (harness.kind !== 'final' && isFullSuiteStage(st)) {
      errors.push(`stage ${st.id} runs a full suite on ${harness.kind} task`);
    }
  }

  if (harness.kind === 'docs') {
    const docsStages = stages;
    const hasContent = docsStages.some((st) => isDocsContentStage(st));
    if (!hasContent) errors.push('docs task requires an artifact/content check stage');
    for (const st of docsStages) {
      if (!isDocsContentStage(st) && !(String(st.operation) === 'project.build' || isBuildStage(st))) {
        errors.push(`docs task does not allow operation ${st.operation}`);
      }
      if (isBuildStage(st) && !(st.justified === true || host.buildJustified === true)) {
        errors.push(`stage ${st.id} build requires host justification for docs task`);
      }
      if (isFullSuiteStage(st)) errors.push(`stage ${st.id} runs a full suite on docs task`);
    }
    for (const f of scope.write || []) {
      const norm = String(f).replace(/\\/g, '/');
      if (norm.startsWith('src/') || SOURCE_EXT.test(norm)) errors.push(`docs task cannot write source path ${f}`);
    }
  } else if (harness.kind === 'incremental') {
    const targeted = stages.some((st) => isTargetedTestStage(st));
    const build = stages.some((st) => isBuildStage(st));
    if (!targeted) errors.push('incremental task requires a targeted test stage');
    if (!build) errors.push('incremental task requires a build stage');
    for (const st of stages) {
      if (!isTargetedTestStage(st) && !isBuildStage(st)) errors.push(`incremental task does not allow operation ${st.operation}`);
    }
  } else if (harness.kind === 'final') {
    const hasFinal = stages.some((st) => isFullSuiteStage(st));
    if (!hasFinal) errors.push('final task requires a full suite/E2E stage');
    for (const st of stages) {
      if (!isFullSuiteStage(st)) errors.push(`final task only allows full suite/E2E stages (${st.id}: ${st.operation})`);
    }
  } else if (harness.kind === 'discovery') {
    if ((scope.write || []).length) errors.push('discovery task must be read-only (scope.write must be empty)');
    if (!stages.length) errors.push('discovery task requires a bounded observation stage');
    for (const st of stages) {
      const op = String(st.operation || '');
      if (isFullSuiteStage(st) || isBuildStage(st) || isTargetedTestStage(st) || op === 'artifact.check') {
        errors.push(`discovery task does not allow operation ${op}`);
      }
    }
  }

  const lim = harness.limits;
  if (!lim || !(Number(lim.attemptSeconds) > 0) || !(Number(lim.checkSeconds) > 0)
    || !(Number(lim.maxAttemptsPerRevision) >= 1) || !(Number(lim.maxReassessments) >= 0)
    || !(Number(lim.maxStagnantFailures) >= 1)) errors.push('limits are incomplete');
  if (!String(harness.failurePolicy || '').trim()) errors.push('failurePolicy is required');
  else if (!scaffold?.failurePolicies?.[harness.failurePolicy]) errors.push(`unknown failurePolicy ${harness.failurePolicy}`);
  return errors;
}

function templateNameForKind(kind: ScaffoldKind, scaffold: any): string {
  const templates = scaffold?.templates || {};
  for (const name of Object.keys(templates)) {
    if (templates[name]?.kind === kind) return name;
  }
  return kind === 'final' ? 'final.v1' : kind === 'owner' ? 'owner.v1' : kind === 'docs' ? 'docs.v1' : kind === 'discovery' ? 'discovery.v1' : 'incremental.v1';
}

function isBuildStage(st: any): boolean {
  return String(st?.operation || '').toLowerCase() === 'project.build';
}

function isTargetedTestStage(st: any): boolean {
  const op = String(st?.operation || '');
  return op === 'vitest.targeted' || op === 'targeted-test';
}

function isDocsContentStage(st: any): boolean {
  const op = String(st?.operation || '');
  return op === 'artifact.check' || op === 'review_draft' || op === 'observe' || op === 'review';
}

function isFullSuiteStage(st: any): boolean {
  const op = String(st?.operation || '');
  if (['project.fullTest', 'fullTest', 'full-suite', 'final.e2e', 'e2e'].includes(op)) return true;
  const text = `${op} ${st?.command || ''} ${Array.isArray(st?.args) ? st.args.join(' ') : ''}`;
  return FULL_SUITE_MARKER.test(text);
}

function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }

function buildFallbackStage(): ScaffoldStage {
  return { id: 'build', operation: 'project.build', expect: { exit: 0 }, timeoutSeconds: 180 };
}

export function expandHarness(
  host: HostBindingContext,
  templateName: string,
  values: Record<string, unknown>,
  checkRef: string,
  checks: Record<string, any>,
  scaffold: any = loadScaffold(),
  catalog?: CheckCatalog | null,
): { ok: true; harness: ScaffoldHarness } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const template = scaffold?.templates?.[templateName];
  if (!template) errors.push(`unknown template ${templateName}`);
  const allowed = scaffold?.allowedFillFields?.[templateName];
  const fill = values && typeof values === 'object' ? values : {};
  if (!Array.isArray(allowed)) errors.push(`template ${templateName} has no allowed fill fields`);
  else for (const k of Object.keys(fill)) if (!allowed.includes(k)) errors.push(`field "${k}" is not allowed for ${templateName}`);
  const intent = String(fill.intent || '').trim();
  if (!intent) errors.push('intent is required');

  let catalogObj: any = catalog || null;
  if (!catalogObj) {
    try { catalogObj = loadCheckCatalog(); } catch (err: any) { errors.push(String(err?.message || err)); }
  }

  const templateKind = (template?.kind || 'incremental') as ScaffoldKind;
  if (host.kind && host.kind !== templateKind) {
    errors.push(`host kind ${host.kind} conflicts with template ${templateName} kind ${templateKind}`);
  }
  const requiresCheck = template?.requiredCheck !== false && Array.isArray(allowed) && allowed.includes('checkRef');
  if (requiresCheck && !String(fill.checkRef || '').trim() && !String(checkRef || '').trim()) errors.push('checkRef is required');
  if (fill.checkRef && checkRef && String(fill.checkRef) !== String(checkRef)) errors.push('checkRef values conflict');
  const ref = String(fill.checkRef || checkRef || '').trim();
  const check = ref && checks && typeof checks === 'object' ? checks[ref] : undefined;
  if (requiresCheck && !check) errors.push(`unknown approved checkRef ${ref || '(missing)'}`);
  if (check) {
    if (catalogObj) errors.push(...validateCheckEntry(ref, check, catalogObj));
    if (host.criterion && check.criterion && check.criterion !== host.criterion) errors.push(`check ${ref} criterion ${check.criterion} does not match ${host.criterion}`);
    const answerValues = normalizeAnswerValues(host);
    const ownerTie = String(answerValues.tieRule || '');
    if (check.tieRule && ownerTie && check.tieRule !== ownerTie) errors.push(`check ${ref} tieRule ${check.tieRule} conflicts with owner answer ${ownerTie}`);
    const hostTie = String((host as any).tieRule || '');
    if (hostTie && check.tieRule && hostTie !== check.tieRule) errors.push(`check ${ref} tieRule mismatch`);
    if (Array.isArray(check.families) && check.families.length
      && !check.families.includes(templateName) && !check.families.includes(templateKind)) {
      errors.push(`check ${ref} is not approved for ${templateName}`);
    }
    const op = String(check.stage?.operation || '');
    const allowedOps = Array.isArray(template?.allowedCheckOperations) ? template.allowedCheckOperations.map(String) : null;
    if (allowedOps && !allowedOps.includes(op) && !allowedOps.includes(OPERATION_ALIASES[op] || op)) {
      errors.push(`check ${ref} operation ${op} is not allowed for ${templateName}`);
    }
  }
  if (templateName === 'owner.v1' && !String(fill.question || '').trim() && !String(fill.changes || '').trim()) {
    // An owner decision without a concrete choice/consequence is still valid only if the intent names it.
    if (!String(fill.intent || '').trim()) errors.push('owner decision requires intent, question or changes');
  }
  if (errors.length) return { ok: false, errors };

  const kind = templateKind;
  const buildJustified = host.buildJustified === true || check?.buildJustified === true || check?.requiresBuild === true;
  const stages: ScaffoldStage[] = [];
  if (kind !== 'owner') {
    if (check?.stage) {
      const stage = clone(check.stage) as ScaffoldStage;
      if (!stage.expect) stage.expect = { exit: 0 };
      if (!stage.timeoutSeconds) {
        const binding = catalogObj ? resolveOperationBinding(String(stage.operation || ''), catalogObj)?.binding : null;
        stage.timeoutSeconds = Number(binding?.timeoutSeconds) || 90;
      }
      if (!stage.breadth && kind === 'final' && String(stage.operation || '') === 'project.fullTest') {
        stage.breadth = 'final';
      }
      if (!stage.kind && catalogObj) {
        const resolved = resolveOperationBinding(String(stage.operation || ''), catalogObj);
        if (resolved && resolved.kind !== 'host_check') stage.kind = resolved.kind;
      }
      if (!Array.isArray(stage.observations) || !stage.observations.length) {
        if (Array.isArray(check?.observations) && check.observations.length) {
          stage.observations = clone(check.observations);
        } else {
          stage.observations = [{
            criterionId: String(check?.criterion || host.criterion || ''),
            expect: String(check?.proof || 'host observation'),
          }];
        }
      }
      stages.push(stage);
    }
    for (const entry of template.stages || []) {
      if (entry === '$check.stage') continue;
      if (entry && typeof entry === 'object') stages.push(clone(entry));
    }
    if (kind === 'docs' && buildJustified) {
      for (const extra of template.optionalStages || []) {
        if (extra && typeof extra === 'object') {
          const st = clone(extra) as ScaffoldStage;
          st.justified = true;
          if (!stages.some((x) => x.id === st.id)) stages.push(st);
        }
      }
    }
    if (kind === 'incremental' && !stages.some((s) => isBuildStage(s))) stages.push(buildFallbackStage());
    if (kind === 'docs' && !buildJustified) {
      // Never inherit a build stage on documentation unless explicitly justified.
      for (let i = stages.length - 1; i >= 0; i--) if (isBuildStage(stages[i])) stages.splice(i, 1);
    }
  }

  const readRaw = kind === 'owner' ? [] : (host.allowedReads || []);
  const writeRaw = kind === 'owner' || kind === 'discovery' ? [] : (host.allowedWrites || []);
  const toolsRaw = kind === 'owner'
    ? []
    : (host.tools !== undefined ? host.tools : (template.scope?.tools || []));
  const scope = {
    read: [...new Set((readRaw as unknown[]).map(String))],
    write: [...new Set((writeRaw as unknown[]).map(String))],
    tools: [...new Set((toolsRaw as unknown[]).map(String).filter(Boolean))],
  };
  if (kind === 'owner') {
    // Explicit empty grants must stay empty, never fall back to template defaults.
    scope.read = [];
    scope.write = [];
    scope.tools = [];
  }
  const reqs = host.requirements?.length
    ? clone(host.requirements)
    : [{ outcome: host.outcome, criterion: host.criterion, proof: check?.proof || (kind === 'owner' ? 'owner.decision' : 'host observation') }];
  const limits = { ...(template.limits || {}), ...(host.limits || {}) };
  const harness: ScaffoldHarness = {
    taskId: host.taskId,
    revision: host.revision,
    kind,
    intent,
    requirements: reqs,
    dependsOn: [...new Set(host.dependsOn || [])],
    scope,
    stages,
    resources: [...new Set(((host.resources || template.resources || []) as unknown[]).map(String))],
    limits: {
      attemptSeconds: Number(limits.attemptSeconds || 600),
      checkSeconds: Number(limits.checkSeconds || 300),
      maxAttemptsPerRevision: Number(limits.maxAttemptsPerRevision || 2),
      maxReassessments: Number(limits.maxReassessments >= 0 ? limits.maxReassessments : 3),
      maxStagnantFailures: Number(limits.maxStagnantFailures || 3),
    },
    failurePolicy: String(template.failurePolicy || 'diagnose-before-retry-v1'),
  };
  if (template.serial === true || kind === 'final') harness.serial = true;
  if (kind === 'owner') {
    harness.workerRequired = false;
    if (String(fill.question || '').trim()) harness.question = String(fill.question).trim();
    if (String(fill.changes || '').trim()) harness.changes = String(fill.changes).trim();
  }
  const verr = validateHarness(harness, host, scaffold, catalogObj);
  if (verr.length) return { ok: false, errors: verr };
  return { ok: true, harness };
}

function stageObservationsFor(check: any, host: HostBindingContext): ScaffoldStageObservation[] {
  return [{
    criterionId: String(check?.criterion || host.criterion || ''),
    expect: String(check?.proof || 'host observation'),
  }];
}

function resolveChecksForReply(
  checks: Record<string, any> | undefined,
  scaffold: any,
  catalog?: CheckCatalog | null,
): { checks: Record<string, any>; catalog: any } {
  let catalogObj: any = catalog || null;
  if (!catalogObj) {
    try { catalogObj = loadCheckCatalog(); } catch { catalogObj = null; }
  }
  if (checks) return { checks, catalog: catalogObj };
  const fallback = catalogObj?.checks || scaffold?.example?.approvedChecks || {};
  const merged = { ...(scaffold?.example?.approvedChecks || {}), ...fallback };
  return { checks: merged, catalog: catalogObj };
}

export function validateTaskmasterReply(
  reply: TaskmasterReply,
  draft: BriefDraft,
  host: HostBindingContext,
  checks?: Record<string, any>,
  scaffold: any = loadScaffold(),
  catalog?: CheckCatalog | null,
): { ok: true; action: string; question?: any; discovery?: any; harness?: ScaffoldHarness } | { ok: false; status: number; errors: string[] } {
  if (!reply || typeof reply !== 'object') return { ok: false, status: 400, errors: ['reply must be an object'] };
  const action = String(reply.action || '').trim();
  if (!['clarify', 'discover', 'fill', 'blocked'].includes(action)) return { ok: false, status: 400, errors: [`unknown action ${action || '(empty)'}`] };
  if (!draft || typeof draft !== 'object' || !String(draft.briefId || '').trim()) {
    return { ok: false, status: 400, errors: ['saved brief draft is required'] };
  }
  if (!String(reply.briefId || '').trim() || reply.briefId !== draft.briefId) {
    return { ok: false, status: 409, errors: ['briefId does not match draft'] };
  }
  if (reply.briefRevision === undefined || !Number.isFinite(Number(reply.briefRevision))) {
    return { ok: false, status: 409, errors: ['briefRevision is required'] };
  }
  if (Number(reply.briefRevision) !== Number(draft.briefRevision)) {
    return { ok: false, status: 409, errors: [`stale brief revision ${reply.briefRevision}; current is ${draft.briefRevision}`] };
  }
  const openQuestions = Array.isArray(draft.openQuestions) ? draft.openQuestions : [];
  const answers = draft.answers && typeof draft.answers === 'object' ? draft.answers : {};
  if (action === 'clarify') {
    const field = String(reply.field || '').trim();
    const question = String(reply.question || '').trim();
    if (!field || !question) return { ok: false, status: 400, errors: ['clarify requires field and question'] };
    if (answers[field]) return { ok: false, status: 409, errors: [`field ${field} is already answered`] };
    if (!openQuestions.some((q) => q === field || q === question)) {
      draft.openQuestions = [...openQuestions, field];
    }
    saveDraft(draft);
    return { ok: true, action, question: { action: 'clarify', briefId: draft.briefId, briefRevision: draft.briefRevision, field, question, affects: Array.isArray(reply.affects) ? reply.affects.map(String) : [] } };
  }
  if (action === 'discover') {
    const missingFact = String(reply.missingFact || '').trim();
    const boundedRead = String(reply.boundedRead || '').trim();
    if (!missingFact || !boundedRead) return { ok: false, status: 400, errors: ['discover requires missingFact and boundedRead'] };
    return { ok: true, action, discovery: { missingFact, boundedRead, settles: String(reply.settles || missingFact) } };
  }
  if (action === 'blocked') {
    const reason = String(reply.reason || '').trim();
    if (!reason) return { ok: false, status: 400, errors: ['blocked requires a reason'] };
    return { ok: true, action, discovery: { reason } };
  }
  // fill
  if (openQuestions.length) {
    return { ok: false, status: 409, errors: ['open owner questions remain: ' + openQuestions.join('; ')] };
  }
  const templateName = String(reply.template || 'incremental.v1');
  if (scaffold?.templates && !scaffold.templates[templateName]) return { ok: false, status: 400, errors: [`unknown template ${templateName}`] };
  const resolved = resolveChecksForReply(checks, scaffold, catalog);
  const effectiveHost: HostBindingContext = {
    ...host,
    answers: normalizeAnswerValues(host, draft),
  };
  const expanded = expandHarness(
    effectiveHost,
    templateName,
    reply.values && typeof reply.values === 'object' ? reply.values : {},
    String((reply.values as any)?.checkRef || ''),
    resolved.checks,
    scaffold,
    resolved.catalog,
  );
  if ('ok' in expanded && !expanded.ok) return { ok: false, status: 400, errors: expanded.errors };
  return { ok: true, action, harness: (expanded as any).harness };
}

function stageForSegment(seg: string, n: number, kind: ScaffoldKind): ScaffoldStage | null {
  let id = `stage-${n}`;
  const base: ScaffoldStage = { id, operation: 'shell.command', command: seg, expect: { exit: 0 }, timeoutSeconds: 90 };
  if (/^(?:npm\s+run\s+build|npx\s+tsc(?:\s|$)|tsc(?:\s|$))/i.test(seg)) {
    if (kind !== 'incremental' && kind !== 'docs') return null;
    return { id: 'build', operation: 'project.build', command: seg, expect: { exit: 0 }, timeoutSeconds: 180, ...(kind === 'docs' ? { justified: true } : {}) };
  }
  if (/^(?:npx\s+)?vitest\s+run\s+/i.test(seg)) {
    if (kind !== 'incremental') return null;
    const files = seg.split(/\s+/).filter((x) => /\.test\.[cm]?[jt]sx?$/i.test(x)).map((x) => x.replace(/^['"]|['"]$/g, ''));
    const isFull = /--maxWorkers|^tests\/kingdom$/i.test(seg) || !files.length;
    if (isFull) return null;
    return { id, operation: 'vitest.targeted', command: seg, files, case: 'targeted regression', expect: { exit: 0, passed: 1 }, timeoutSeconds: 180 };
  }
  if (/^test\s+-[sfe]\s+/.test(seg)) {
    if (kind !== 'docs') return null;
    const file = seg.split(/\s+/)[2]?.replace(/^['"]|['"]$/g, '') || '';
    return { id, operation: 'artifact.check', command: seg, path: file, case: 'artifact exists', expect: { exit: 0, exists: true, nonEmpty: true }, timeoutSeconds: 30 };
  }
  if (/^npm\s+(?:run\s+)?test\b/i.test(seg)) {
    if (kind !== 'final') return null;
    return { id: 'final', operation: 'project.fullTest', command: seg, breadth: 'final', case: 'full suite', expect: { exit: 0 }, timeoutSeconds: 300 };
  }
  if (/^(?:npx\s+)?vitest\s+run\s+tests\/kingdom(?:\s|$)/i.test(seg)) {
    if (kind !== 'final') return null;
    return { id: 'final', operation: 'project.fullTest', command: seg, breadth: 'final', case: 'full suite', expect: { exit: 0 }, timeoutSeconds: 300 };
  }
  return null;
}

function deriveTemplateKind(input: { title: string; description: string; test_command: string | null; kind?: ScaffoldHarness['kind'] }): ScaffoldKind {
  if (input.kind && SCAFFOLD_KINDS.has(input.kind)) return input.kind;
  const classified = classifyTaskKind({ title: input.title, description: input.description, test_command: input.test_command });
  return classified as ScaffoldKind;
}

export function deriveTaskHarness(input: {
  taskId: string;
  revision: number;
  title: string;
  description: string;
  test_command: string | null;
  scope?: { reads?: string[]; writes?: string[] } | null;
  tools?: string[];
  dependsOn?: string[];
  kind?: ScaffoldHarness['kind'];
  requirementIds?: string[];
  outcome?: string;
  criterion?: string;
  buildJustified?: boolean;
}): ScaffoldHarness {
  const scaffold = loadScaffold();
  const kind = deriveTemplateKind(input);
  const templateName = templateNameForKind(kind, scaffold);
  const tpl = scaffold.templates?.[templateName] || {};
  const command = String(input.test_command || '').trim();
  const stageList: ScaffoldStage[] = [];
  const segments = command ? command.split(/\s*&&\s*/).map((x) => x.trim()).filter(Boolean) : [];
  let n = 0;
  for (const seg of segments) {
    n++;
    const stage = stageForSegment(seg, n, kind);
    if (stage) {
      if (kind === 'docs' && stage.operation === 'project.build' && input.buildJustified === false) continue;
      stageList.push(stage);
    }
  }
  // Documentation without a command but naming an artifact gets a content/size check.
  if (kind === 'docs' && !stageList.some((s) => isDocsContentStage(s))) {
    const file = /([A-Za-z0-9_./-]+\.(?:md|mdx|txt|rst|adoc|json|ya?ml))/i.exec(`${input.title} ${input.description}`)?.[1];
    if (file) {
      stageList.unshift({
        id: 'artifact', operation: 'artifact.check', command: `test -s ${file}`, path: file,
        case: 'documentation artifact exists', expect: { exit: 0, exists: true, nonEmpty: true }, timeoutSeconds: 30,
      });
    }
  }
  if (kind === 'incremental' && !stageList.some((s) => isBuildStage(s))) {
    // Preserve the build half of the incremental policy; targeted-segment matching decides the other half.
    stageList.push(buildFallbackStage());
  }
  const writes = kind === 'owner' || kind === 'discovery' ? [] : [...new Set((input.scope?.writes || []).filter(Boolean))];
  const reads = kind === 'owner' ? [] : [...new Set([...(input.scope?.reads || []), ...writes].filter(Boolean))];
  const defaultTools = Array.isArray(tpl.scope?.tools) ? tpl.scope.tools : (kind === 'owner' ? [] : ['Read', 'Edit', 'HostCheck']);
  const tools = input.tools !== undefined
    ? [...new Set(input.tools.map(String).filter(Boolean))]
    : [...new Set((defaultTools as unknown[]).map(String).filter(Boolean))];
  const criterion = input.criterion || (input.requirementIds?.[0] || `req-${input.taskId}`);
  const reqs = (input.requirementIds?.length ? input.requirementIds : [criterion]).map((id) => ({
    outcome: input.outcome || 'R1',
    criterion: id,
    proof: stageList.find((s) => s.operation !== 'project.build')?.operation || stageList[0]?.operation || (kind === 'owner' ? 'owner.decision' : 'host observation'),
  }));
  if (kind !== 'owner' && stageList.length) {
    for (const st of stageList) {
      if (!st.observations) {
        st.observations = reqs.map((r) => ({
          criterionId: r.criterion,
          expect: st.case || `${st.operation} exit ${Number(st.expect?.exit ?? 0)}`,
        }));
      }
    }
  }
  const limitsRaw = { ...(tpl.limits || {}) };
  const harness: ScaffoldHarness = {
    taskId: input.taskId,
    revision: input.revision,
    kind,
    intent: String(input.description || input.title || '').trim(),
    requirements: reqs,
    dependsOn: [...new Set(input.dependsOn || [])],
    scope: { read: reads, write: writes, tools },
    stages: kind === 'owner' ? [] : stageList,
    resources: [...new Set(((tpl.resources || (kind === 'owner' ? [] : ['workspace:check'])) as unknown[]).map(String))],
    limits: {
      attemptSeconds: Number(limitsRaw.attemptSeconds || 600),
      checkSeconds: Number(limitsRaw.checkSeconds || 300),
      maxAttemptsPerRevision: Number(limitsRaw.maxAttemptsPerRevision || 2),
      maxReassessments: Number(limitsRaw.maxReassessments >= 0 ? limitsRaw.maxReassessments : 3),
      maxStagnantFailures: Number(limitsRaw.maxStagnantFailures || 3),
    },
    failurePolicy: String(tpl.failurePolicy || 'diagnose-before-retry-v1'),
  };
  if (kind === 'final') harness.serial = true;
  if (kind === 'owner') harness.workerRequired = false;
  return harness;
}
