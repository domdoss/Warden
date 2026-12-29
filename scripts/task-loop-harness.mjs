#!/usr/bin/env node
// Isolated end-to-end task-loop check harness.
// Runs in a temp cwd/data dir so it never touches live Warden DB/data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';

// Ephemeral in-process Ollama-compatible mock. No live service is contacted:
// tests control reviewer verdicts explicitly and everything else gets 503.
let ollamaResponder = null;
const mockOllama = http.createServer((req, res) => {
  let bodyText = '';
  req.on('data', (chunk) => { bodyText += chunk; });
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(bodyText); } catch { /* malformed */ }
    const system = String(body?.messages?.[0]?.content || '');
    let reply = null;
    try { reply = ollamaResponder ? ollamaResponder(system, body) : null; } catch { reply = null; }
    if (reply) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
    } else {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock reviewer unavailable' }));
    }
  });
});
await new Promise((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
mockOllama.unref();
const mockAddr = mockOllama.address();
process.env.OLLAMA_URL = `http://127.0.0.1:${mockAddr.port}`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-loop-harness-'));
const ws = path.join(root, 'workspace');
const data = path.join(root, 'data');
const store = path.join(root, 'store');
for (const d of [ws, path.join(ws, 'tests', 'kingdom'), path.join(ws, 'node_modules', '.bin'), data, store]) fs.mkdirSync(d, { recursive: true });
process.chdir(root);
process.env.WARDEN_DATA_DIR = data;
process.env.WORKSPACE_ROOT = ws;

// Fake project primitives: build succeeds or fails with stderr marker; local vitest records argv.
fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'harness', version: '1.0.0', scripts: { build: 'node build.js' } }));
fs.writeFileSync(path.join(ws, 'build.js'), "const fs=require('node:fs');const mode=fs.existsSync('fail-build.txt')?'fail':'ok';if(mode==='fail'){fs.writeSync(2,'BUILD_ERR_1411\\n');process.exitCode=2;}else{fs.writeSync(1,'BUILD_OK_1411\\n');}\n");
fs.writeFileSync(path.join(ws, 'tests', 'kingdom', 'dimensions.test.ts'), '// fixture\n');
const rec = path.join(root, 'vitest-argv.json');
fs.writeFileSync(path.join(ws, 'node_modules', '.bin', 'vitest'), `#!/usr/bin/env node\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(rec)},JSON.stringify(process.argv.slice(2)));console.log('VITEST_OK_1411');\n`);
fs.chmodSync(path.join(ws, 'node_modules', '.bin', 'vitest'), 0o755);

const dbMod = await import('/opt/Warden/dist/db.js');
const loopMod = await import('/opt/Warden/dist/task-loop.js');
const designMod = await import('/opt/Warden/dist/taskmaster-design.js');
const { initDatabase, createProject, updateProject, createWorkTask, getWorkTask } = dbMod;
const { runDeclaredHostCheck, normalizeTaskHarnessCommands } = loopMod;
const { resolveStageCommand, resolveStageCommandArgv } = designMod;

initDatabase();
const project = createProject({ name: 'Harness Project', group_jid: 'owner@local' });
updateProject(project.id, { plan_contract: JSON.stringify({ working_directory: ws, repo_root: ws }) });

function makeTask(title, harness) {
  const task = createWorkTask({ title, description: title, created_by: 'harness', project_id: project.id, test_command: 'npm run build', definition_of_done: [{ criterion: 'build and targeted test pass', proof: 'host checks', id: 'req-harness' }] });
  dbMod.getDb().prepare('UPDATE user_work_tasks SET harness = ? WHERE id = ?').run(JSON.stringify(harness), task.id);
  return getWorkTask(task.id);
}
function writeState(taskId) {
  fs.mkdirSync(path.join(data, 'task-loop'), { recursive: true });
  fs.writeFileSync(path.join(data, 'task-loop', 'state.json'), JSON.stringify({
    busy: false, phase: 'idle', projectId: project.id, currentTaskId: taskId, jobId: null,
    planPath: null, startedAt: null, lastCompletedAt: null, lastSummary: null, lastTaskId: null, lastTaskParentId: null,
    consecutiveFailures: 0, failedRetries: {}, replanRetries: {}, deferred: {}, awaitingInput: false, answers: null,
  }));
}
function writeStateFor(projectId, taskId = null, extra = {}) {
  fs.mkdirSync(path.join(data, 'task-loop'), { recursive: true });
  fs.writeFileSync(path.join(data, 'task-loop', 'state.json'), JSON.stringify({
    busy: false, phase: 'idle', projectId, currentTaskId: taskId, jobId: null,
    planPath: null, startedAt: null, lastCompletedAt: null, lastSummary: null, lastTaskId: null, lastTaskParentId: null,
    consecutiveFailures: 0, failedRetries: {}, replanRetries: {}, deferred: {}, awaitingInput: false, answers: null,
    ...extra,
  }));
}
function freshLoopProject(name, goal) {
  const p = createProject({ name, group_jid: 'owner@local' });
  updateProject(p.id, {
    plan_contract: JSON.stringify({ working_directory: ws, repo_root: ws }),
    loop_prompt: goal, loop_enabled: 1, loop_interval: 5,
  });
  dbMod.setActivePlan(p.id);
  writeStateFor(p.id);
  return p;
}
function setVitestScript(source) {
  const file = path.join(ws, 'node_modules', '.bin', 'vitest');
  fs.writeFileSync(file, source);
  fs.chmodSync(file, 0o755);
}
function addHarnessTask(projectId, input) {
  const {
    title, criteria, stages, reads = [], writes = [], deps = [], testCommand = null,
    harnessKind = 'incremental', review = false,
  } = input;
  const critIds = criteria.map((c) => typeof c === 'string' ? c : c.id);
  const dod = criteria.map((c) => {
    if (typeof c === 'string') return { criterion: c, proof: 'host check', id: c };
    return { criterion: c.criterion, proof: c.proof || 'host check', id: c.id };
  });
  const task = createWorkTask({
    title, description: title, created_by: 'harness', project_id: projectId,
    test_command: testCommand, definition_of_done: dod, depends_on: deps,
  });
  const h = {
    taskId: task.id, revision: 1, kind: harnessKind, intent: title,
    requirements: critIds.map((id) => ({ outcome: 'R1', criterion: id, proof: 'host check' })),
    dependsOn: deps,
    scope: { read: [...new Set([...reads, ...writes])], write: [...new Set(writes)], tools: review ? ['Read', 'HostCheck'] : ['Read', 'Edit', 'Write', 'HostCheck'] },
    stages,
    limits: { attemptSeconds: 60, checkS: 60, attemptsPerRevision: 2, maxReassessments: 3, stalledRuns: 3 },
    onStall: 'stop', deliver: 'tests',
  };
  dbMod.getDb().prepare('UPDATE user_work_tasks SET harness = ?, scope = ? WHERE id = ?')
    .run(JSON.stringify(h), JSON.stringify({ reads: [...new Set([...reads, ...writes])], writes: [...new Set(writes)] }), task.id);
  return getWorkTask(task.id);
}
function stageCmdFor(file) {
  return `./node_modules/.bin/vitest run ${file}`;
}
function hostStage(id, criterion, file) {
  return {
    id, kind: 'host_check', operation: 'targeted-test', command: stageCmdFor(file),
    args: [file], files: [file], observations: [{ criterionId: criterion, expect: 'targeted test' }],
    timeoutS: 60, breadth: 'targeted',
  };
}

function harness(stages) {
  return { taskId: 'a3', revision: 1, kind: 'incremental', intent: 'grid', requirements: [{ outcome: 'R1', criterion: 'req-harness', proof: 'checks' }], dependsOn: [], scope: { read: [], write: ['src/kingdom/grid.ts', 'tests/kingdom/dimensions.test.ts'], tools: ['Read', 'Edit', 'Write', 'HostCheck'] }, stages, limits: { attemptS: 600, checkS: 300, attemptsPerRevision: 2, maxReassessments: 3, stalledRuns: 3 }, onStall: 'stop', deliver: 'tests' };
}
const stages = [
  { id: 's1', kind: 'host_check', operation: 'project.build', command: 'npm run build', args: [], files: [], observations: [{ criterionId: 'req-harness', expect: 'build' }], timeoutS: 60, breadth: 'build' },
  // Deliberately malformed projection: bare test path stored as command.
  { id: 's2', kind: 'host_check', operation: 'targeted-test', command: 'tests/kingdom/dimensions.test.ts', args: ['tests/kingdom/dimensions.test.ts'], files: ['tests/kingdom/dimensions.test.ts'], observations: [{ criterionId: 'req-harness', expect: 'tests' }], timeoutS: 60, breadth: 'targeted' },
];

// 1. Success path through actual HostCheck persistence/logs/canonical argv.
const okTask = makeTask('Harness success task', harness(stages));
writeState(okTask.id);
const rBuild = await runDeclaredHostCheck('harness-build-ok', { projectId: project.id, taskId: okTask.id }, 's1');
assert.equal(rBuild.exitCode, 0, 'build exit');
assert.match(String(rBuild.output), /BUILD_OK_1411/);
assert.ok((rBuild.stdoutBytes || 0) > 0);
assert.ok(fs.readFileSync(String(rBuild.logPath), 'utf8').includes('BUILD_OK_1411'));
const receiptPath = path.join(data, 'task-loop', 'checks', `${rBuild.id}.json`);
const savedBuild = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
assert.equal(savedBuild.status, 'done');
assert.match(savedBuild.output, /BUILD_OK_1411/);
assert.ok(savedBuild.stdoutBytes > 0);
assert.equal(savedBuild.command, 'npm run build');

const rTest = await runDeclaredHostCheck('harness-test-ok', { projectId: project.id, taskId: okTask.id }, 's2');
assert.equal(rTest.exitCode, 0, 'targeted-test exit');
assert.match(String(rTest.output), /VITEST_OK_1411/);
const argv = JSON.parse(fs.readFileSync(rec, 'utf8'));
assert.deepEqual(argv, ['run', 'tests/kingdom/dimensions.test.ts'], 'vitest argv must use canonical runner, not raw file execution');
const savedTask = getWorkTask(okTask.id);
const norm = normalizeTaskHarnessCommands(JSON.parse(savedTask.harness));
assert.equal(norm.changed, false, 'persisted malformed stage was repaired and is idempotent');
assert.match(JSON.parse(savedTask.harness).stages[1].command, /^\.\/node_modules\/\.bin\/vitest run /);
const savedTest = JSON.parse(fs.readFileSync(path.join(data, 'task-loop', 'checks', `${rTest.id}.json`), 'utf8'));
assert.match(savedTest.command, /^\.\/node_modules\/\.bin\/vitest run /);
assert.equal(savedTest.status, 'done');

// 2. Failure diagnostics: stderr marker reaches output, byte count, log and receipt.
fs.writeFileSync(path.join(ws, 'fail-build.txt'), 'fail');
const failTask = makeTask('Harness failure task', harness([stages[0]]));
writeState(failTask.id);
const rFail = await runDeclaredHostCheck('harness-build-fail', { projectId: project.id, taskId: failTask.id }, 's1');
assert.equal(rFail.exitCode, 2);
assert.match(String(rFail.output), /BUILD_ERR_1411/);
assert.ok((rFail.stderrBytes || 0) > 0);
assert.ok(fs.readFileSync(String(rFail.logPath), 'utf8').includes('BUILD_ERR_1411'));
const savedFail = JSON.parse(fs.readFileSync(path.join(data, 'task-loop', 'checks', `${rFail.id}.json`), 'utf8'));
assert.equal(savedFail.status, 'failed');
assert.match(savedFail.output, /BUILD_ERR_1411/);
assert.ok(savedFail.stderrBytes > 0);

// 3. Invalid selector is rejected before spawn (no option-like/escaped selector).
const badStage = { id: 's9', kind: 'host_check', operation: 'targeted-test', args: ['--config'], files: ['../escape.test.ts'], observations: [{ criterionId: 'req-harness', expect: 'x' }], timeoutS: 30 };
assert.equal(resolveStageCommand(badStage), null);
assert.equal(resolveStageCommandArgv(badStage), null);
const badTask = makeTask('Harness bad selector task', harness([badStage]));
writeState(badTask.id);
const rBad = await runDeclaredHostCheck('harness-bad-selector', { projectId: project.id, taskId: badTask.id }, 's9');
assert.equal(rBad.ok, false);
assert.match(String(rBad.error), /no valid host-runnable command/i);
assert.equal(fs.existsSync(rec) ? JSON.parse(fs.readFileSync(rec, 'utf8')).includes('--config') : false, false);

console.log('PASS task-loop harness: HostCheck success, targeted-test canonical argv, output/log/receipt capture, failure diagnostics, invalid selector rejection');

// 4. R5 regression replay through the real coordinator: a green local test must
// not release dependents while leaving a broken project build.
{
  const { createWorkTask: mk, updateWorkTask: upd, setActivePlan, getDb: db } = dbMod;
  const { setTaskLoopDeps, runTaskLoopStep } = loopMod;
  const p2 = createProject({ name: 'Handoff Regression', group_jid: 'owner@local' });
  updateProject(p2.id, {
    plan_contract: JSON.stringify({ working_directory: ws, repo_root: ws }),
    loop_prompt: 'handoff regression replay', loop_enabled: 1, loop_interval: 5,
  });
  setActivePlan(p2.id);
  // Reset workspace to healthy baseline.
  try { fs.unlinkSync(path.join(ws, 'fail-build.txt')); } catch {}
  try { fs.unlinkSync(path.join(ws, 'break-by-worker.txt')); } catch {}
  fs.writeFileSync(path.join(ws, 'build.js'), "const fs=require('node:fs');if(fs.existsSync('break-by-worker.txt')){fs.writeSync(2,'HANDOFF_BUILD_BROKEN\\n');process.exitCode=2;}else{fs.writeSync(1,'BUILD_OK_1411\\n');}\n");
  for (const f of ['tests/kingdom/a.test.ts', 'tests/kingdom/b.test.ts', 'tests/kingdom/c.test.ts']) fs.writeFileSync(path.join(ws, f), '// fixture\n');
  fs.writeFileSync(path.join(ws, 'node_modules', '.bin', 'vitest'), `#!/usr/bin/env node\nconst fs=require('node:fs');const args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(rec)},JSON.stringify(args));if(args.includes('tests/kingdom/a.test.ts')&&!fs.existsSync('worker-a-ran')){console.log('NEED_WORKER_A');process.exit(1);}console.log('VITEST_OK_1411');\n`);
  fs.chmodSync(path.join(ws, 'node_modules', '.bin', 'vitest'), 0o755);

  const mkHarness = (taskId, stageFile, criterion) => ({
    taskId, revision: 1, kind: 'incremental', intent: 'slice', requirements: [{ outcome: 'R1', criterion, proof: 'targeted test' }],
    dependsOn: [], scope: { read: [], write: [stageFile, 'break-by-worker.txt'], tools: ['Read', 'Edit', 'Write', 'HostCheck'] },
    stages: [{ id: 's1', kind: 'host_check', operation: 'targeted-test', command: stageFile, args: [stageFile], files: [stageFile], observations: [{ criterionId: criterion, expect: 'targeted test' }], timeoutS: 60, breadth: 'targeted' }],
    limits: { attemptS: 60, checkS: 60, attemptsPerRevision: 2, maxReassessments: 3, stalledRuns: 3 }, onStall: 'stop', deliver: 'test',
  });
  const add = (title, stageFile, criterion, depends = []) => {
    const t = mk({ title, description: title, created_by: 'harness', project_id: p2.id, test_command: stageFile, definition_of_done: [{ criterion, proof: 'targeted test', id: criterion }], depends_on: depends });
    db().prepare('UPDATE user_work_tasks SET harness = ? WHERE id = ?').run(JSON.stringify(mkHarness(title, stageFile, criterion)), t.id);
    return t.id;
  };
  const idA = add('A: producer edits shared type', 'tests/kingdom/a.test.ts', 'req-h-a');
  const idB = add('B: consumer', 'tests/kingdom/b.test.ts', 'req-h-b', [idA]);
  const idC = add('C: independent sibling', 'tests/kingdom/c.test.ts', 'req-h-c');
  assert.ok(process.cwd() === root);

  const calls = [];
  setTaskLoopDeps({
    notify: () => {},
    runWorker: async (prompt, model, opts) => {
      calls.push(opts?.taskId);
      if (opts?.taskId === idA) {
        // Worker breaks project build while its targeted test still passes.
        fs.writeFileSync(path.join(ws, 'worker-a-ran'), '1\n');
        fs.writeFileSync(path.join(ws, 'break-by-worker.txt'), 'broken shared type\n');
      }
      const stageId = 's1';
      const r = await runDeclaredHostCheck(`reg-${opts?.taskId}-${calls.length}`, { attemptId: opts?.attemptId, taskId: opts?.taskId, projectId: opts?.projectId }, stageId);
      assert.equal(r.exitCode, 0, `targeted check passes for ${opts?.taskId}: ${r.error || ''} ${r.output || ''}`);
      return { content: `Slice ${opts?.taskId} attempt ${calls.length} targeted check passed.`, exitCode: 0 };
    },
    reassessFailed: async () => [],
  });
  await runTaskLoopStep();
  const aRow = db().prepare('SELECT status, summary FROM user_work_tasks WHERE id = ?').get(idA);
  const bRow = db().prepare('SELECT status FROM user_work_tasks WHERE id = ?').get(idB);
  const cRow = db().prepare('SELECT status FROM user_work_tasks WHERE id = ?').get(idC);
  assert.notEqual(aRow.status, 'completed', 'A must not complete when it leaves build broken');
  assert.match(String(aRow.summary), /Handoff compatibility failed|HANDOFF_BUILD_BROKEN/i);
  assert.ok(!calls.includes(idB), 'B must not start while A handoff is broken');
  assert.equal(bRow.status, 'pending');
  assert.equal(cRow.status, 'completed', 'independent C continues despite A failure');
  console.log('PASS handoff regression replay: green targeted test did not release consumer when build broke; independent sibling completed');
}

// 5. Pre-existing broken build control: a task must not be blamed for an
// already-failing build baseline it did not introduce.
{
  const { createWorkTask: mk, setActivePlan, getDb: db } = dbMod;
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep } = loopMod;
  const p3 = createProject({ name: 'Preexisting Broken Baseline', group_jid: 'owner@local' });
  updateProject(p3.id, {
    plan_contract: JSON.stringify({ working_directory: ws, repo_root: ws }),
    loop_prompt: 'preexisting broken baseline control', loop_enabled: 1, loop_interval: 5,
  });
  setActivePlan(p3.id);
  // Workspace build is already broken from the previous scenario; keep it broken.
  fs.writeFileSync(path.join(ws, 'tests/kingdom/d.test.ts'), '// fixture\n');
  fs.writeFileSync(path.join(ws, 'tests/kingdom/e.test.ts'), '// fixture\n');
  const mkH = (taskId, file, crit) => ({
    taskId, revision: 1, kind: 'incremental', intent: 'slice', requirements: [{ outcome: 'R1', criterion: crit, proof: 'targeted test' }], dependsOn: [],
    scope: { read: [], write: [file], tools: ['Read', 'Edit', 'Write', 'HostCheck'] },
    stages: [{ id: 's1', kind: 'host_check', operation: 'targeted-test', command: file, args: [file], files: [file], observations: [{ criterionId: crit, expect: 'targeted test' }], timeoutS: 60, breadth: 'targeted' }],
    limits: { attemptS: 60, checkS: 60, attemptsPerRevision: 2, maxReassessments: 3, stalledRuns: 3 }, onStall: 'stop', deliver: 'test',
  });
  const addT = (title, file, crit, deps = []) => {
    const t = mk({ title, description: title, created_by: 'harness', project_id: p3.id, test_command: file, definition_of_done: [{ criterion: crit, proof: 'targeted test', id: crit }], depends_on: deps });
    db().prepare('UPDATE user_work_tasks SET harness = ? WHERE id = ?').run(JSON.stringify(mkH(title, file, crit)), t.id);
    return t.id;
  };
  const idD = addT('D: task on pre-broken baseline', 'tests/kingdom/d.test.ts', 'req-h-d');
  const idE = addT('E: consumer on pre-broken baseline', 'tests/kingdom/e.test.ts', 'req-h-e', [idD]);
  setDeps({ notify: () => {}, runWorker: async () => ({ content: 'unused', exitCode: 0 }), reassessFailed: async () => [] });
  await runStep();
  const dRow = db().prepare('SELECT status, summary FROM user_work_tasks WHERE id = ?').get(idD);
  const eRow = db().prepare('SELECT status FROM user_work_tasks WHERE id = ?').get(idE);
  assert.equal(dRow.status, 'completed', 'pre-existing build failure must not fail the task');
  assert.ok(!/Handoff compatibility failed/i.test(String(dRow.summary)));
  assert.equal(eRow.status, 'completed');
  console.log('PASS pre-existing broken baseline control: build failure was not attributed to the task');
}

// 6. Stale evidence: changing an artifact after a pass invalidates the old
// observation fingerprint so requirement coverage becomes stale.
{
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep, getTaskLoopStatus } = loopMod;
  const p = freshLoopProject('Stale evidence', 'stale evidence artifact fingerprint');
  const staleTest = 'tests/kingdom/stale.test.ts';
  const artifact = 'stale-artifact.txt';
  fs.writeFileSync(path.join(ws, staleTest), '// fixture\n');
  try { fs.unlinkSync(path.join(ws, artifact)); } catch {}
  setVitestScript(`#!/usr/bin/env node
const fs=require('node:fs');
const content=fs.existsSync(${JSON.stringify(artifact)})?fs.readFileSync(${JSON.stringify(artifact)},'utf8').trim():'';
if(content==='v1'){console.log('VITEST_OK_STALE');process.exit(0);}
console.error('STALE_EVIDENCE_FAIL');process.exit(1);
`);
  const staleTask = addHarnessTask(p.id, {
    title: 'Stale artifact producer', criteria: ['req-stale'],
    stages: [hostStage('s1', 'req-stale', staleTest)],
    reads: [staleTest], writes: [staleTest, artifact],
    testCommand: stageCmdFor(staleTest),
  });
  const deferred = addHarnessTask(p.id, {
    title: 'Deferred sibling', criteria: ['req-deferred'],
    stages: [hostStage('s1', 'req-deferred', staleTest)],
    reads: [staleTest], writes: [staleTest],
    testCommand: stageCmdFor(staleTest),
  });
  dbMod.updateWorkTask(deferred.id, { deferred: 1 });
  let staleCalls = 0;
  setDeps({
    notify: () => {},
    runWorker: async (_prompt, _model, opts) => {
      staleCalls++;
      assert.equal(opts?.taskId, staleTask.id);
      fs.writeFileSync(path.join(ws, artifact), 'v1\n');
      return {
        content: `Produced v1 artifact.\nARTIFACTS: ${JSON.stringify([artifact])}\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'req-stale', evidence: 'host check passed on v1 artifact' }])}`,
        exitCode: 0,
      };
    },
    reassessFailed: async () => [],
  });
  await runStep();
  const row = getWorkTask(staleTask.id);
  assert.equal(row.status, 'completed', 'stale fixture task completes on v1');
  let status = getTaskLoopStatus();
  let cov = (status.requirementCoverage || []).find((r) => r.id === 'req-stale');
  assert.ok(cov && cov.verified && cov.status === 'verified', `expected verified coverage before mutation: ${JSON.stringify(cov)}`);
  fs.writeFileSync(path.join(ws, artifact), 'v2\n');
  status = getTaskLoopStatus();
  cov = (status.requirementCoverage || []).find((r) => r.id === 'req-stale');
  assert.ok(cov && !cov.verified && cov.status === 'stale', `expected stale coverage after artifact change: ${JSON.stringify(cov)}`);
  assert.equal(staleCalls, 1);
  console.log('PASS stale evidence: artifact change invalidated prior observation coverage');
}

// 7. Reviewer/partial coverage honesty: a reviewer pass cannot fill a missing
// required proof or override a missing artifact check.
{
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep } = loopMod;
  const partialResponder = (system) => {
    if (/checklist evidence recovery|step evidence review|harness stage review/i.test(system)) {
      return {
        decision: 'pass',
        reason: 'partial reviewer approval',
        evidence: [{ criterion: 'Criterion A', evidence: 'only Criterion A was observed' }],
      };
    }
    return { outcomes: ['partial outcome'] };
  };
  ollamaResponder = partialResponder;
  const p = freshLoopProject('Partial coverage', 'partial proof must not complete');
  const partialTask = addHarnessTask(p.id, {
    title: 'Two criteria review task',
    criteria: [
      { id: 'req-b1a', criterion: 'Criterion A' },
      { id: 'req-b1b', criterion: 'Criterion B' },
    ],
    stages: [{
      id: 'review', kind: 'review', operation: 'review_draft',
      observations: [
        { criterionId: 'req-b1a', expect: 'Criterion A proof' },
        { criterionId: 'req-b1b', expect: 'Criterion B proof' },
      ],
      timeoutS: 60,
    }],
    review: true,
  });
  let partialCalls = 0;
  setDeps({
    notify: () => {},
    runWorker: async () => {
      partialCalls++;
      return {
        content: `Partial proof only.\nARTIFACTS: []\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'Criterion A', evidence: 'only A' }])}`,
        exitCode: 0,
      };
    },
    reassessFailed: async () => [],
  });
  await runStep();
  const partialRow = getWorkTask(partialTask.id);
  assert.notEqual(partialRow.status, 'completed', 'reviewer approval cannot complete a task missing mandatory evidence');
  assert.match(`${partialRow.summary}\n${partialRow.completion_evidence}`, /req-b1b|missing evidence|Criterion B/i);
  assert.ok(!/DONE_EVIDENCE.*Criterion B/.test(String(partialRow.completion_evidence || '')), 'missing criterion must not be synthesized');
  assert.ok(partialCalls >= 1);

  ollamaResponder = (system) => (/checklist evidence recovery|step evidence review|harness stage review/i.test(system)
    ? {
        decision: 'pass',
        reason: 'reviewer claims artifact is fine',
        evidence: [
          { criterion: 'Artifact criterion', evidence: 'reviewer says it exists' },
        ],
      }
    : { outcomes: ['artifact outcome'] });
  const pArt = freshLoopProject('Missing artifact', 'missing required artifact must not complete');
  const artifactPath = 'missing-proof-artifact.txt';
  try { fs.unlinkSync(path.join(ws, artifactPath)); } catch {}
  const artTask = addHarnessTask(pArt.id, {
    title: 'Artifact required task',
    criteria: [{ id: 'req-artifact', criterion: 'Artifact criterion' }],
    stages: [{
      id: 'artifact', kind: 'host_check', operation: 'artifact.check',
      path: artifactPath, command: `test -s ${artifactPath}`,
      observations: [{ criterionId: 'req-artifact', expect: 'artifact exists' }],
      expect: { exit: 0 }, timeoutS: 30,
    }],
    writes: [artifactPath],
    testCommand: `test -s ${artifactPath}`,
  });
  let artCalls = 0;
  setDeps({
    notify: () => {},
    runWorker: async () => {
      artCalls++;
      return {
        content: `Claimed artifact exists.\nARTIFACTS: []\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'Artifact criterion', evidence: 'claimed by worker' }])}`,
        exitCode: 0,
      };
    },
    reassessFailed: async () => [],
  });
  await runStep();
  const artRow = getWorkTask(artTask.id);
  assert.notEqual(artRow.status, 'completed', 'missing artifact cannot be completed by reviewer/worker claim');
  assert.equal(fs.existsSync(path.join(ws, artifactPath)), false);
  assert.match(`${artRow.summary}\n${artRow.completion_evidence}`, /artifact|test exited|exit 1/i);
  assert.ok(artCalls >= 1);
  ollamaResponder = null;
  console.log('PASS reviewer/partial coverage honesty: missing proof and missing artifact blocked');
}

// 8. Malformed Taskmaster reassessment reply consumes a correction round
// without corrupting criteria/commands; a corrected second reply recovers.
{
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep } = loopMod;
  ollamaResponder = null;
  const p = freshLoopProject('Malformed reassessment', 'malformed reassessment reply recovery');
  const cTest = 'tests/kingdom/c-malformed.test.ts';
  const cArtifact = 'c-artifact.txt';
  fs.writeFileSync(path.join(ws, cTest), '// fixture\n');
  try { fs.unlinkSync(path.join(ws, cArtifact)); } catch {}
  setVitestScript(`#!/usr/bin/env node
const fs=require('node:fs');
if(fs.existsSync(${JSON.stringify(cArtifact)})){console.log('VITEST_OK_C');process.exit(0);}
console.error('C_ARTIFACT_MISSING');process.exit(1);
`);
  const task = addHarnessTask(p.id, {
    title: 'Malformed reassess target', criteria: ['req-c'],
    stages: [hostStage('s1', 'req-c', cTest)],
    reads: [cTest], writes: [cTest, cArtifact],
    testCommand: stageCmdFor(cTest),
  });
  let workerCalls = 0;
  let reassessCalls = 0;
  setDeps({
    notify: () => {},
    runWorker: async () => {
      workerCalls++;
      if (workerCalls === 1) {
        return {
          content: `Declared a missing file.\nARTIFACTS: ${JSON.stringify(['c-missing.txt'])}\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'req-c', evidence: 'claimed' }])}`,
          exitCode: 0,
        };
      }
      fs.writeFileSync(path.join(ws, cArtifact), 'fixed\n');
      return {
        content: `Wrote the corrected artifact.\nARTIFACTS: ${JSON.stringify([cArtifact])}\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'req-c', evidence: 'host check passed on c-artifact.txt' }])}`,
        exitCode: 0,
      };
    },
    reassessFailed: async (_projectId, failed) => {
      reassessCalls++;
      const id = failed[0].id;
      if (reassessCalls === 1) {
        return [
          { id: 'unknown-task-should-be-ignored', description: 'bogus' },
          {
            id,
            title: 'Should not overwrite title',
            description: 'Malformed revision that drops proof and clears command.',
            test_command: null,
            definition_of_done: ['dropped criterion — n/a: trying to skip proof'],
          },
        ];
      }
      return [{ id, description: 'Corrected: write c-artifact.txt before declaring it.' }];
    },
  });
  await runStep();
  const row = getWorkTask(task.id);
  assert.equal(row.status, 'completed', `corrected reassessment should recover: ${row.status} ${row.summary}`);
  assert.equal(reassessCalls, 2, 'malformed first reply consumed one round; second corrected reply used');
  assert.equal(workerCalls, 2);
  assert.equal(row.title, 'Malformed reassess target', 'malformed revision title must not partially apply');
  assert.match(String(row.description), /Corrected: write c-artifact.txt/);
  assert.equal(row.test_command, stageCmdFor(cTest), 'malformed revision must not clear declared test_command');
  assert.match(String(row.definition_of_done), /req-c/, 'malformed revision must not drop the parent criterion');
  console.log('PASS malformed reassessment: correction round consumed, malformed fields rejected, second reply recovered');
}

// 9. Restart/death recovery: a fresh process clears persisted busy state and
// releases an interrupted running attempt so the task can complete. A stale
// callback from the old attempt cannot complete the replacement attempt.
{
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep, stopTaskLoop } = loopMod;
  ollamaResponder = null;
  const p = freshLoopProject('Fresh restart', 'restart recovery');
  const rTest = 'tests/kingdom/r-restart.test.ts';
  const rArtifact = 'r-restart-artifact.txt';
  fs.writeFileSync(path.join(ws, rTest), '// fixture\n');
  try { fs.unlinkSync(path.join(ws, rArtifact)); } catch {}
  setVitestScript(`#!/usr/bin/env node
console.log('VITEST_OK_R');process.exit(0);
`);
  const task = addHarnessTask(p.id, {
    title: 'Interrupted persisted task', criteria: [{ id: 'req-r', criterion: 'req-r', proof: `test -s ${rArtifact}` }],
    stages: [hostStage('s1', 'req-r', rTest)],
    reads: [rTest], writes: [rTest, rArtifact],
    testCommand: stageCmdFor(rTest),
  });
  const oldAttemptId = 'attempt-dead-before-restart';
  dbMod.updateWorkTask(task.id, { status: 'in_progress', attempts: 1 });
  dbMod.getDb().prepare(`INSERT INTO task_loop_attempts
    (id, project_id, run_id, task_id, input_digest, state, started_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?)`)
    .run(oldAttemptId, p.id, 'run-dead', task.id, 'digest-old', Date.now() - 5000);
  writeStateFor(p.id, task.id, { busy: true, phase: 'executing', jobId: oldAttemptId, startedAt: Date.now() - 5000 });
  const childScript = `
    import fs from 'node:fs';
    const db = await import('/opt/Warden/dist/db.js');
    const loop = await import('/opt/Warden/dist/task-loop.js');
    db.initDatabase();
    loop.setTaskLoopDeps({
      notify: () => {},
      runWorker: async () => {
        fs.writeFileSync(${JSON.stringify(path.join(ws, rArtifact))}, 'fresh process artifact\\n');
        return { content: 'Fresh process completed the recovered task.\\nARTIFACTS: ' + JSON.stringify([${JSON.stringify(rArtifact)}]) + '\\nDONE_EVIDENCE: ' + JSON.stringify([{ criterion: 'req-r', evidence: 'host check passed in fresh process' }]), exitCode: 0 };
      },
      reassessFailed: async () => [],
    });
    await loop.runTaskLoopStep();
    const task = db.getWorkTask(${JSON.stringify(task.id)});
    const attempts = db.getDb().prepare('SELECT id, state, finished_at FROM task_loop_attempts WHERE project_id = ? ORDER BY started_at').all(${JSON.stringify(p.id)});
    const state = loop.readTaskLoopState();
    console.log('CHILD_RESULT ' + JSON.stringify({ task, attempts, state }));
  `;
  const { spawnSync } = await import('node:child_process');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: root, env: { ...process.env, OLLAMA_URL: 'http://127.0.0.1:1' }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(child.status, 0, `fresh process failed: ${child.stderr || child.stdout}`);
  const line = String(child.stdout || '').split(/\r?\n/).find((l) => l.startsWith('CHILD_RESULT '));
  assert.ok(line, `child result missing: ${child.stdout}\n${child.stderr}`);
  const result = JSON.parse(line.slice('CHILD_RESULT '.length));
  assert.equal(result.task.status, 'completed', 'fresh process recovered interrupted task');
  const oldAttempt = result.attempts.find((a) => a.id === oldAttemptId);
  assert.ok(oldAttempt && oldAttempt.state === 'interrupted' && oldAttempt.finished_at, `old attempt must be terminal interrupted: ${JSON.stringify(oldAttempt)}`);
  assert.ok(result.attempts.some((a) => a.id !== oldAttemptId && a.state === 'completed'), `replacement attempt should complete: ${JSON.stringify(result.attempts)}`);
  assert.equal(result.state.busy, false, 'fresh process cleared stale persisted busy flag');

  // Parent-process stale callback vs replacement attempt after STOP/restart.
  const p2 = freshLoopProject('Stale callback', 'stale callback cannot complete replacement');
  const cbTest = 'tests/kingdom/cb-stale.test.ts';
  const cbArtifact = 'cb-replacement-artifact.txt';
  fs.writeFileSync(path.join(ws, cbTest), '// fixture\n');
  try { fs.unlinkSync(path.join(ws, cbArtifact)); } catch {}
  setVitestScript(`#!/usr/bin/env node
console.log('VITEST_OK_CB');process.exit(0);
`);
  const cbTask = addHarnessTask(p2.id, {
    title: 'Stale callback task', criteria: [{ id: 'req-cb', criterion: 'req-cb', proof: `test -s ${cbArtifact}` }],
    stages: [hostStage('s1', 'req-cb', cbTest)],
    reads: [cbTest], writes: [cbTest, cbArtifact],
    testCommand: stageCmdFor(cbTest),
  });
  let cbCalls = 0;
  let staleResolve = null;
  let replacementResolve = null;
  let staleEntered = null;
  let replacementEntered = null;
  const staleGate = new Promise((resolve) => { staleEntered = resolve; });
  const replacementGate = new Promise((resolve) => { replacementEntered = resolve; });
  const waitFor = async (gate) => { await Promise.race([gate, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout waiting for worker')), 5000))]); };
  const cbContent = (marker, file) => `Marker ${marker}.\nARTIFACTS: ${JSON.stringify([file])}\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'req-cb', evidence: `${marker} evidence` }])}`;
  setDeps({
    notify: () => {},
    runWorker: async () => {
      cbCalls++;
      if (cbCalls === 1) {
        staleEntered();
        return await new Promise((resolve) => { staleResolve = resolve; });
      }
      if (cbCalls === 2) {
        replacementEntered();
        return await new Promise((resolve) => { replacementResolve = resolve; });
      }
      throw new Error(`unexpected worker call ${cbCalls}`);
    },
    reassessFailed: async () => [],
  });
  const firstStep = runStep();
  await waitFor(staleGate);
  stopTaskLoop('owner stop');
  updateProject(p2.id, { loop_enabled: 1 });
  const secondStep = runStep();
  await waitFor(replacementGate);
  // Resolve the old attempt callback after the replacement attempt was claimed.
  fs.writeFileSync(path.join(ws, 'cb-stale-artifact.txt'), 'stale\n');
  staleResolve({
    content: cbContent('STALE_OLD_ATTEMPT', 'cb-stale-artifact.txt'),
    exitCode: 0,
  });
  await firstStep;
  assert.notEqual(getWorkTask(cbTask.id).status, 'completed', 'stale callback must not complete the replacement attempt');
  fs.writeFileSync(path.join(ws, cbArtifact), 'replacement\n');
  replacementResolve({
    content: cbContent('REPLACEMENT_WORKER', cbArtifact),
    exitCode: 0,
  });
  await secondStep;
  const cbRow = getWorkTask(cbTask.id);
  assert.equal(cbRow.status, 'completed', `replacement attempt should complete: ${cbRow.status} ${cbRow.summary}`);
  assert.match(String(cbRow.summary), /REPLACEMENT_WORKER/);
  assert.match(String(cbRow.completion_evidence), /REPLACEMENT_WORKER/);
  assert.ok(!String(cbRow.summary).includes('STALE_OLD_ATTEMPT'));
  assert.ok(!String(cbRow.completion_evidence).includes('STALE_OLD_ATTEMPT'));
  assert.equal(cbCalls, 2);
  console.log('PASS restart/death recovery: fresh process recovered busy + interrupted attempt; stale callback could not complete replacement');
}

// 10. Stop wins: loop_enabled=0 prevents new claims and in-flight results.
{
  const { setTaskLoopDeps: setDeps, runTaskLoopStep: runStep, stopTaskLoop } = loopMod;
  ollamaResponder = null;
  const p = freshLoopProject('Stop wins', 'stop wins scenario');
  const sTest = 'tests/kingdom/stop.test.ts';
  const sArtifact = 'stop-artifact.txt';
  fs.writeFileSync(path.join(ws, sTest), '// fixture\n');
  try { fs.unlinkSync(path.join(ws, sArtifact)); } catch {}
  setVitestScript(`#!/usr/bin/env node
console.log('VITEST_OK_STOP');process.exit(0);
`);
  const task = addHarnessTask(p.id, {
    title: 'Stop controlled task', criteria: [{ id: 'req-stop', criterion: 'req-stop', proof: `test -s ${sArtifact}` }],
    stages: [hostStage('s1', 'req-stop', sTest)],
    reads: [sTest], writes: [sTest, sArtifact],
    testCommand: stageCmdFor(sTest),
  });
  let stopCalls = 0;
  let entered = null;
  const gate = new Promise((resolve) => { entered = resolve; });
  let resolveWorker = null;
  setDeps({
    notify: () => {},
    runWorker: async () => {
      stopCalls++;
      entered();
      return await new Promise((resolve) => { resolveWorker = resolve; });
    },
    reassessFailed: async () => [],
  });
  const running = runStep();
  await Promise.race([gate, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout waiting for stop worker')), 5000))]);
  stopTaskLoop('owner stop');
  assert.equal(dbMod.getProject(p.id).loop_enabled, 0, 'stop disables loop');
  fs.writeFileSync(path.join(ws, sArtifact), 'late but real artifact\n');
  resolveWorker({
    content: `STOPPED_BUT_LATE_SUCCESS\nARTIFACTS: ${JSON.stringify([sArtifact])}\nDONE_EVIDENCE: ${JSON.stringify([{ criterion: 'req-stop', evidence: 'late result' }])}`,
    exitCode: 0,
  });
  await running;
  const row = getWorkTask(task.id);
  assert.notEqual(row.status, 'completed', 'late worker result after STOP must not complete the task');
  assert.ok(!String(row.summary).includes('STOPPED_BUT_LATE_SUCCESS'));
  assert.equal(stopCalls, 1);
  await runStep();
  assert.equal(stopCalls, 1, 'disabled loop must not claim new work');
  assert.notEqual(getWorkTask(task.id).status, 'completed');
  console.log('PASS stop wins: disabled loop prevented claims and rejected late result');
}

// 11. Duplicate request_id: same payload rejoins/reuses the saved result;
// a different payload/specification is rejected.
{
  const { setTaskLoopDeps: setDeps, runDeclaredHostCheck: runCheck } = loopMod;
  const p = freshLoopProject('Duplicate request id', 'duplicate request id scenario');
  const qTest = 'tests/kingdom/req-dup.test.ts';
  const q2Test = 'tests/kingdom/req-dup2.test.ts';
  fs.writeFileSync(path.join(ws, qTest), '// fixture\n');
  fs.writeFileSync(path.join(ws, q2Test), '// fixture\n');
  const countFile = path.join(root, 'req-run-count.txt');
  try { fs.unlinkSync(countFile); } catch {}
  setVitestScript(`#!/usr/bin/env node
const fs=require('node:fs');
const n=(fs.existsSync(${JSON.stringify(countFile)})?Number(fs.readFileSync(${JSON.stringify(countFile)},'utf8')):0)+1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
console.log('REQ_RUN_'+n);
process.exit(0);
`);
  const q = addHarnessTask(p.id, {
    title: 'Dup request task 1', criteria: ['req-dup'],
    stages: [hostStage('s1', 'req-dup', qTest)],
    reads: [qTest], writes: [qTest], testCommand: stageCmdFor(qTest),
  });
  const q2 = addHarnessTask(p.id, {
    title: 'Dup request task 2', criteria: ['req-dup2'],
    stages: [hostStage('s1', 'req-dup2', q2Test)],
    reads: [q2Test], writes: [q2Test], testCommand: stageCmdFor(q2Test),
  });
  writeStateFor(p.id, q.id);
  const binding = { projectId: p.id, taskId: q.id };
  const first = await runCheck('dup-request-1', binding, 's1');
  assert.equal(first.exitCode, 0, `first duplicate request check failed: ${first.error || first.output}`);
  assert.match(String(first.output), /REQ_RUN_1/);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1);
  const second = await runCheck('dup-request-1', binding, 's1');
  assert.equal(second.exitCode, 0);
  assert.equal(second.cached, true, 'same request_id/payload must reuse cached result');
  assert.match(String(second.output), /REQ_RUN_1/);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, 'duplicate same request_id must not relaunch');
  const conflict = await runCheck('dup-request-1', { projectId: p.id, taskId: q2.id }, 's1');
  assert.equal(conflict.ok, false, 'different payload with reused request_id must be rejected');
  assert.match(String(conflict.error), /already used for a different check specification/i);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, 'rejected different request_id must not launch');
  console.log('PASS duplicate request_id: same payload reused saved result, different payload rejected');
}

// 12. Unwritable log, silent failure and cancellation still return terminal results.
{
  const { runTestCommand } = loopMod;
  const checkLogsDir = path.join(data, 'task-loop', 'check-logs');
  fs.mkdirSync(checkLogsDir, { recursive: true });
  let unwritableResult = null;
  const canRestrict = typeof process.getuid === 'function' ? process.getuid() !== 0 : true;
  if (canRestrict) {
    fs.chmodSync(checkLogsDir, 0o500);
    try {
      unwritableResult = await runTestCommand("node -e \"console.log('UNWRITABLE_OK')\"", ws, new AbortController().signal, { requestId: 'harness-unwritable-log' });
    } finally {
      fs.chmodSync(checkLogsDir, 0o700);
    }
    assert.equal(unwritableResult.exitCode, 0);
    assert.match(String(unwritableResult.output), /UNWRITABLE_OK/);
    assert.equal(unwritableResult.logPath, '', 'unwritable log dir must yield terminal result with empty logPath');
    const receipt = JSON.parse(fs.readFileSync(path.join(data, 'task-loop', 'checks', `${unwritableResult.id}.json`), 'utf8'));
    assert.equal(receipt.status, 'done');
    assert.match(String(receipt.output), /UNWRITABLE_OK/);
  }
  const silent = await runTestCommand('exit 2', ws, new AbortController().signal, { requestId: 'harness-silent-result' });
  assert.equal(silent.exitCode, 2);
  assert.equal(silent.output, '');
  assert.equal(silent.stdoutBytes, 0);
  assert.equal(silent.stderrBytes, 0);
  const silentReceipt = JSON.parse(fs.readFileSync(path.join(data, 'task-loop', 'checks', `${silent.id}.json`), 'utf8'));
  assert.equal(silentReceipt.status, 'failed');
  assert.equal(silentReceipt.output, '');
  const ac = new AbortController();
  const pending = runTestCommand('sleep 5', ws, ac.signal, { requestId: 'harness-cancel-result' });
  setTimeout(() => ac.abort(), 100);
  const canceled = await pending;
  assert.equal(canceled.stopped, true);
  assert.equal(canceled.error, 'stopped');
  assert.equal(canceled.exitCode, null);
  const cancelReceipt = JSON.parse(fs.readFileSync(path.join(data, 'task-loop', 'checks', `${canceled.id}.json`), 'utf8'));
  assert.equal(cancelReceipt.status, 'stopped');
  assert.equal(cancelReceipt.stopped, true);
  console.log(`PASS unwritable/silent/cancel terminal results${canRestrict ? '' : ' (unwritable log skipped: running as root)'}`);
}

await new Promise((resolve) => mockOllama.close(resolve));
fs.rmSync(root, { recursive: true, force: true });
