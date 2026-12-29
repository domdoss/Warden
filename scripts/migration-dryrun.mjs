#!/usr/bin/env node
/**
 * Read-only dry run for normalizing pending user_work_tasks through the built
 * task-verification and taskmaster-design modules. Never writes to the database.
 */
import Database from 'better-sqlite3';
import { normalizeTaskVerification } from '../dist/task-verification.js';
import { validateRunDesign, validateAssignment, validateDependencyGraph, assignmentToTaskItem } from '../dist/taskmaster-design.js';

const DB_PATH = '/opt/Warden/store/messages.db';

function parseJson(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}
function asArray(raw) {
  const v = parseJson(raw, []);
  return Array.isArray(v) ? v : [];
}
function canonical(v) { return JSON.stringify(v); }

function criteriaFromRow(row) {
  const raw = asArray(row.definition_of_done);
  const criteria = [];
  for (const [i, item] of raw.entries()) {
    if (typeof item === 'string') {
      const [criterion, proof] = item.split(/\s+(?:—|--|-)\s+/);
      if (criterion && criterion.trim()) criteria.push({ id: `req-${row.id}-${i + 1}`, meaning: criterion.trim(), proof: (proof || 'host observation').trim() });
    } else if (item && typeof item === 'object') {
      const text = String(item.criterion ?? item.item ?? item.requirement ?? '').trim();
      if (text) criteria.push({ id: String(item.id || `req-${row.id}-${i + 1}`), meaning: text, proof: String(item.proof || item.evidence || 'host observation').trim() });
    }
  }
  if (!criteria.length) {
    criteria.push({ id: `req-${row.id}`, meaning: String(row.title || 'Task deliverable'), proof: 'host observation' });
  }
  return criteria;
}

function buildAssignmentAndRun(row, verification) {
  const criteria = criteriaFromRow(row);
  const parsedScope = parseJson(row.scope, null);
  const reads = Array.isArray(parsedScope?.reads) ? parsedScope.reads.map(String) : [];
  const writes = Array.isArray(parsedScope?.writes) ? parsedScope.writes.map(String) : [];
  const tools = asArray(row.tools).map(String);
  const dependsOn = asArray(row.depends_on).map(String);
  const criterionIds = criteria.map((c) => c.id);
  const observations = criteria.map((c) => ({ criterionId: c.id, expect: c.proof || 'host observation' }));
  const cmd = verification.test_command;
  let stage;
  if (cmd) {
    const breadth = verification.kind === 'final' ? 'final' : 'targeted';
    const operation = verification.kind === 'final'
      ? 'project.fullTest'
      : /^npm\s+run\s+build\b/.test(cmd) ? 'project.build'
        : /^test\s+-[sf]\b/.test(cmd) ? 'artifact.check' : 'targeted-test';
    stage = {
      id: 'check', kind: 'host_check', operation, command: cmd,
      ...(breadth === 'final' ? { breadth: 'final' } : { breadth: 'targeted' }),
      observations, timeoutS: verification.kind === 'final' ? 300 : 90,
    };
  } else {
    stage = { id: 'review', kind: 'review', operation: 'review_draft', observations, timeoutS: 90 };
  }
  const run = {
    schemaVersion: 1,
    objective: String(row.title || 'Pending task'),
    ownerRefs: ['migration-dryrun'],
    outcomes: [{ id: 'R1', label: String(row.title || 'Task outcome'), criteria: criteria.map((c) => ({ id: c.id, meaning: c.meaning })) }],
    brief: String(row.description || row.title || ''),
    rationale: 'Preserve existing pending task intent during normalization.',
    reconsiderIf: 'Owner changes the objective or constraints.',
    finish: 'Deliverable satisfies the declared definition of done.',
  };
  const assignment = {
    ref: String(row.id),
    title: String(row.title || row.id),
    description: String(verification.description || row.title || ''),
    brief: String(verification.description || row.title || ''),
    outcomeIds: ['R1'],
    criterionIds,
    inputRefs: [],
    dependsOn,
    resources: [],
    scope: { read: reads, write: writes, tools },
    stages: [stage],
    limits: { attemptS: 600, checkS: 300, attemptsPerRevision: 2, maxReassessments: 3, stalledRuns: 3 },
    onStall: 'Report the blocker and required owner decision.',
    deliver: 'Completed result satisfying the definition of done.',
  };
  return { run, assignment };
}

function normalizeRow(row) {
  const verification = normalizeTaskVerification({
    title: String(row.title || ''),
    description: String(row.description || ''),
    test_command: typeof row.test_command === 'string' ? row.test_command : null,
  });
  const { run, assignment } = buildAssignmentAndRun(row, verification);
  const errors = [...validateRunDesign(run), ...validateAssignment(assignment, run)];
  const item = errors.length ? null : assignmentToTaskItem(assignment, run);
  const changes = [];
  if (!item) return { row: { ...row }, changes, errors };

  const next = { ...row };
  if (String(next.description ?? '') !== String(item.description ?? '')) {
    changes.push({ field: 'description', from: String(next.description ?? ''), to: String(item.description ?? '') });
    next.description = item.description;
  }
  const oldCmd = next.test_command ?? null;
  const newCmd = item.test_command ?? null;
  if (oldCmd !== newCmd) {
    changes.push({ field: 'test_command', from: oldCmd, to: newCmd });
    next.test_command = newCmd;
  }
  const oldTools = asArray(next.tools).map(String);
  const newTools = Array.isArray(item.tools) ? item.tools.map(String) : [];
  if (canonical(oldTools) !== canonical(newTools) || (String(next.tools || '').trim() && canonical(parseJson(next.tools, null)) !== canonical(newTools))) {
    changes.push({ field: 'tools', from: next.tools, to: canonical(newTools) });
    next.tools = canonical(newTools);
  }
  const oldDeps = asArray(next.depends_on).map(String);
  const newDeps = Array.isArray(item.depends_on) ? item.depends_on.map(String) : [];
  if (canonical(oldDeps) !== canonical(newDeps) || (String(next.depends_on || '').trim() && canonical(parseJson(next.depends_on, null)) !== canonical(newDeps))) {
    changes.push({ field: 'depends_on', from: next.depends_on, to: canonical(newDeps) });
    next.depends_on = canonical(newDeps);
  }
  return { row: next, changes, errors, verificationKind: verification.kind };
}

const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_work_tasks'").get();
if (!table) {
  console.error('user_work_tasks table not found');
  process.exit(1);
}
const rows = db.prepare("SELECT * FROM user_work_tasks WHERE status = 'pending' ORDER BY COALESCE(position, 0), id").all();
const allGraphRows = db.prepare('SELECT id, depends_on FROM user_work_tasks').all();
db.close();

// Validate the full persisted dependency graph, then attach any graph defect
// (cycle or unknown dependency) to the pending rows involved so they are
// blocked in the dry run instead of being normalized into an invalid plan.
const fullGraph = allGraphRows.map((row) => ({ ref: String(row.id), dependsOn: asArray(row.depends_on).map(String) }));
const graphErrors = validateDependencyGraph(fullGraph);
const pendingIds = new Set(rows.map((row) => String(row.id)));
for (const err of graphErrors) {
  const refs = new Set();
  if (err.startsWith('dependency cycle:')) {
    for (const token of err.slice('dependency cycle:'.length).split('->')) {
      const id = token.trim();
      if (pendingIds.has(id)) refs.add(id);
    }
  } else {
    const m = err.match(/^assignment (.+?) (?:unknown dependency|cannot depend on itself|has invalid|dependencies must|dependency ids|dependency list)/);
    if (m && pendingIds.has(m[1])) refs.add(m[1]);
  }
  for (const id of refs) {
    const row = rows.find((r) => String(r.id) === id);
    if (row) (row._graphErrors ||= []).push(err);
  }
}

const first = rows.map((row) => {
  const result = normalizeRow(row);
  if (row._graphErrors?.length) {
    return { row: { ...row }, result: { ...result, changes: [], errors: [...new Set([...result.errors, ...row._graphErrors])] } };
  }
  return { row, result };
});
let planned = 0;
const blocked = [];
const appliedRows = [];
for (const { row, result } of first) {
  if (result.errors.length) blocked.push({ id: row.id, errors: result.errors });
  for (const ch of result.changes) {
    planned++;
    console.log(`PLAN ${row.id} [${result.verificationKind}] ${ch.field}: ${JSON.stringify(ch.from)} -> ${JSON.stringify(ch.to)}`);
  }
  appliedRows.push(result.row);
}
if (!planned) console.log(`PLAN none — ${rows.length} pending task(s) already normalize cleanly`);
if (blocked.length) {
  for (const b of blocked) console.log(`BLOCKED ${b.id}: ${b.errors.join('; ')}`);
}
console.log(`SUMMARY pending=${rows.length} planned_changes=${planned} blocked=${blocked.length}`);

const second = appliedRows.map((row) => normalizeRow(row));
const secondChanges = second.reduce((n, r) => n + r.changes.length, 0);
if (secondChanges !== 0) {
  console.error(`IDEMPOTENCE FAILED: second run planned ${secondChanges} change(s)`);
  for (let i = 0; i < second.length; i++) {
    for (const ch of second[i].changes) console.log(`SECOND-CHANGE ${appliedRows[i].id} ${ch.field}: ${JSON.stringify(ch.from)} -> ${JSON.stringify(ch.to)}`);
  }
  process.exit(1);
}
console.log(`IDEMPOTENCE OK: second run planned 0 changes across ${rows.length} pending task(s)`);
console.log('DRYRUN: database opened read-only; no writes performed');
