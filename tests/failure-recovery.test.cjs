// Run with node --test tests/failure-recovery.test.cjs (Node 22.13+ and TypeScript).
// Actual modules are transpiled in memory. Only the surrounding Warden adapters
// are replaced. SQLite, filesystem, subprocesses and cancellation are real.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');
const compile = (name, extra = '') => {
  const file = path.resolve(__dirname, '../src', name + '.ts');
  const src = fs.readFileSync(name==='taskmaster-design' && !fs.existsSync(file)
    ? path.resolve(__dirname, '../compat/taskmaster-design.ts.txt') : file, 'utf8');
  const {outputText} = ts.transpileModule(src + '\n' + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  });
  const execute = new Function('require', 'exports', 'process', 'fetch', outputText);
  return (imports, data, fetch) => {
    const out = {};
    const lookup = id => id.startsWith('.') ? (imports[id] ?? (() => {throw Error('Missing fixture ' + id)})()) : require(id);
    const proc = Object.create(process, {env:{value:{...process.env, WARDEN_DATA_DIR:data}}});
    execute(lookup, out, proc, fetch);
    return out;
  };
};
const scaffold = {loadScaffold: () => ({allowedTools:['Read','Write','Edit','HostCheck']})};
const design = compile('taskmaster-design')({'./db.js':{}, './taskmaster-scaffold.js':scaffold});
const loadPass = compile('task-pass');
const replan = compile('task-replan')({'./taskmaster-design.js':design});
const loadLoop = compile('task-loop', `
export const probe = {checkTask, checkPlan, taskRevision, scopeCompatible, hostProofLinks, mayAcceptExisting,
  checkpoint, saveCheckpoint, currentRequirementCoverage, claimNextAttempt, recoverStaleProjectAttempts,
  activeAttempts, completedChecks, runningChecks, freshState, buildQueue, readLoopConfig, objectiveKey,
   setRun: r => activeRun = r};
`);
const obs = (id,expect = 'nonempty ' + id) => ({criterionId:id,expect});
const stage = (id, file, criterion = id) => ({
  id, operation:'artifact.check', path:file, observations:[obs(criterion)], timeoutS:5
});
const runDesign = {schemaVersion:1,ownerRefs:[],objective:'Two outcomes', brief:'brief', rationale:'purpose', finish:'delivered',
  outcomes:['a','b'].map((id,i) => ({id:'R'+(i+1),label:id,criteria:[{id,meaning:'deliver '+id}]}))};
const assignment = (ref='one') => ({
  ref, title:'deliver '+ref, description:'Produce documents', brief:'Write results',
  outcomeIds:['R1','R2'], criterionIds:['a','b'], dependsOn:[], resources:[{ref:'source',mode:'shared'}],
  scope:{read:[],write:['a','b'],tools:['Write','HostCheck']}, stages:[stage('s1','a','a'),stage('s2','b','b')],
  limits:{attemptS:600,checkS:10,attemptsPerRevision:2,maxReassessments:0,stalledRuns:2},
  onStall:'investigate', deliver:'two files'
});
function task(id, stages=[stage('s',id,id)], opts={}) {
  const scope = {read:[],write:[id],tools:['Write','HostCheck']};
  return {id,project_id:'p',title:'create '+id,description:'produce '+id,status:'pending',attempts:0,
    test_command:design.resolveStageCommand(stages[0]),definition_of_done:JSON.stringify([{criterion:id,proof:'nonempty '+id,id}]),
    harness:JSON.stringify({scope,requirements:[{criterion:id,outcome:'R1',proof:'nonempty '+id}],stages}),
    tools:JSON.stringify(scope.tools), ...opts};
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'warden-failure-'));
  const data = path.join(root,'state'), cwd = path.join(root,'work');
  fs.mkdirSync(cwd);
  const sql = new DatabaseSync(':memory:');
  t.after(()=>{ sql.close(); fs.rmSync(root,{recursive:true,force:true}); });
  sql.exec(`CREATE TABLE work (id TEXT PRIMARY KEY, row TEXT);
    CREATE TABLE task_loop_attempts (id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,task_id TEXT,input_digest TEXT,
    state TEXT,started_at INTEGER,finished_at INTEGER,result TEXT);`);
  const db = {prepare: sql.prepare.bind(sql), transaction: fn=>()=>{
    sql.exec('BEGIN');
    try {const r=fn(); sql.exec('COMMIT');return r;} catch(e){sql.exec('ROLLBACK');throw e;}
  }};
  const add = r=>sql.prepare('INSERT OR REPLACE INTO work VALUES (?,?)').run(r.id,JSON.stringify(r));
  const get = id=>JSON.parse(sql.prepare('SELECT row FROM work WHERE id=?').get(id)?.row || 'null');
  const rows = ()=>sql.prepare('SELECT row FROM work ORDER BY id').all().map(r=>JSON.parse(r.row));
  const project={id:'p',name:'fixture',loop_enabled:1,loop_prompt:'Deliver the requested outputs',loop_model:'localA'};
  const settings={'task-loop:workers':'2'};
  const metrics = {slots:0,peak:0,limit:1};
  const imports={
    './db.js': {getDb:()=>db,createWorkTask:r=>{
        const obj={...r,id:'child-'+rows().length,status:'pending',attempts:0};add(obj);return obj;},
      getWorkTask:get,getWorkTasks:rows,updateWorkTask:(id,patch)=>add({...get(id),...patch}),
      getActivePlan:()=>project,getProject:()=>project,updateProject:(_,patch)=>Object.assign(project,patch),
      getRouterState:k=>settings[k],setRouterState:(k,v)=>settings[k]=v},
    './taskmaster-design.js':design, './taskmaster-scaffold.js':scaffold,
    './goal-heartbeat.js':{readGoalHeartbeatConfig:()=>({})}, './deep-research.js':{},
    './task-verification.js':{normalizeTaskVerification:t=>({...t,changed:false})},
    './config.js':{WORKSPACE_ROOT:cwd,OLLAMA_URL:'mock://reviewer'},
    './plan-contract.js':{parsePlanContract:()=>({}),resolveWorkingDirectory:()=>cwd}, './agent-spawn.js':{},
    './definition-of-done.js':{
      parseDefinitionOfDone:v=>({ok:true,items:JSON.parse(v).map(x=>typeof x==='string'? {criterion:x.split(' — ')[0],proof:x.split(' — ')[1],id:x.split(' — ')[0]}:x)}),doneRequirementIds:items=>items.map(it=>it.id),
      requirementIdFor:c=>c,formatDefinitionOfDoneForPrompt:JSON.stringify,stripDoneEvidenceLine:v=>v,
      extractDoneEvidence:()=>[],verifyDoneEvidence:(_,ev)=>ev?.length ? {ok:true,json:JSON.stringify(ev)} : {ok:false,error:'missing'}},
    './task-cloud-capacity.js':{isCloudModel:m=>m.startsWith('cloud:'),getCloudWorkersLimit:()=>metrics.limit,
      tryAcquireCloudSlot:()=>{if(metrics.slots>=metrics.limit)return null; metrics.slots++;
        metrics.peak=Math.max(metrics.peak,metrics.slots);return {release:()=>metrics.slots--};},
      waitForCloudCapacity:()=>new Promise(r=>setTimeout(r,25)),cloudCapacitySnapshot:()=>({})}
  };
  const reviewer=async (_,opt)=>{
    const [sys,input]=JSON.parse(opt.body).messages;
    const payload=JSON.parse(input.content);
    const verdict=sys.content.includes('objective planning') ? {outcomes:['Each requested file exists']} :
      {decision:'pass',summary:'All files checked',repairs:[],coverage:payload.coverage.map(r=>({
        requirementId:r.id,outcome:1,taskId:r.taskId,proof:r.proof}))};
    return {ok:true,json:async()=>({message:{content:JSON.stringify(verdict)}})};
  };
  const roles=loadPass(imports,data);
  imports['./task-pass.js']=roles;
  imports['./task-replan.js']=replan;
  imports['./taskmaster-store.js']={getPublishedDesign:()=>null,getPublishedAssignments:()=>[],publishAssignmentRevision:()=>{}};
  const api=loadLoop(imports,data,reviewer);
  const {probe}=api;
  const cfg=probe.readLoopConfig();
  const run={projectId:'p',runId:'run',cfg,controller:new AbortController(),deps:{notify:()=>{}},
    state:{...probe.freshState(),pass:roles.newPass('test'),projectId:'p',objective:{key:probe.objectiveKey(cfg),receipts:{},outcomes:['deliver']}}};
  const write=(f,s)=>{const dest=path.join(cwd,f);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,s);};
  const check=(id,requestId,stageId='s')=>api.runDeclaredHostCheck(requestId,{projectId:'p',taskId:id},stageId);
  return {api,probe,imports,reviewer,roles,loadAgain:()=>loadLoop(imports,data,reviewer),project,settings,metrics,run,cwd,data,sql,add,get,rows,write,check};
}

const stall = () => ({exitCode:1,content:'stalled',reportedError:'no progress'});
const success = (write,id) => {
  write(id,'ok');
  return {exitCode:0,content:'Produced\nARTIFACTS: '+JSON.stringify([id])};
};
const diagnose = ({id}) => ({id,kind:'diagnostic',reason:'source and destination differ',
  observation:'Compare the source count and the output count. Copy missing rows or repair the filter.'});
const dependent = (id,parent)=>task(id,undefined,{depends_on:JSON.stringify([parent])});
const state = api=>api.readTaskLoopState();
const partAssignment = (id,ref,crit,outcome,extra={}) => ({
  ...assignment(ref), title:'Deliver '+id, description:'Copy '+id, brief:'Compare and then write '+id,
  outcomeIds:[outcome], criterionIds:[crit], scope:{read:[],write:[id],tools:['Write','HostCheck']},
  stages:[stage('copy-'+id,id,crit)], ...extra
});

test('large check logs keep early failures in receipt diagnostics while the raw log stays complete', async t=>{
  const {api,write,cwd,data}=fixture(t);
  write('fake-check.cjs', [
    "const lines = [",
    "  ' ❯ tests/early.test.ts (2 tests | 1 failed)',",
    "  ' ✓ passes early 7ms',",
    "  ' × early failure case 23ms',",
    "  ' AssertionError: expected 1 to be 2',",
    "  '- Expected',",
    "  '+ Received',",
    "  '- 1',",
    "  '+ 2',",
    "  ' ✓ tests/other.test.ts (1 test)',",
    "  ' Test Files 1 failed | 1 passed (2)',",
    "  ' Tests 1 failed | 2 passed (3)',",
    "];",
    "process.stdout.write(lines.join('\\n') + '\\n');",
    "for (let i = 0; i < 900; i++) process.stdout.write('trailing noise ' + i + ' ' + 'x'.repeat(24) + '\\n');",
    "process.exitCode = 1;",
  ].join('\n'));
  const result=await api.runTestCommand('node fake-check.cjs',cwd,new AbortController().signal);
  assert.equal(result.exitCode,1);
  assert.match(result.error,/exit 1/);
  const log=fs.readFileSync(result.logPath,'utf8');
  assert.ok(log.length>10_000);
  assert.match(log,/early failure case/);
  assert.match(log,/trailing noise 899/);
  assert.doesNotMatch(result.output,/early failure case/);
  assert.match(result.output,/trailing noise 899/);
  const d=result.diagnostics;
  assert.deepEqual(d.failedFiles.find(f=>f.file==='tests/early.test.ts'),{file:'tests/early.test.ts',tests:2,failed:1});
  const testRec=d.failedTests.find(x=>x.name==='early failure case');
  assert.equal(testRec.file,'tests/early.test.ts');
  assert.equal(testRec.durationMs,23);
  const err=d.errors.find(e=>e.test==='early failure case');
  assert.equal(d.durationsMs['passes early'],7);
  assert.equal(d.summary.testFilesFailed,1);
  assert.equal(d.summary.testFilesPassed,1);
  assert.equal(d.summary.testFilesTotal,2);
  assert.equal(d.summary.testsTotal,3);
  assert.equal(d.summary.testsPassed,2);
  assert.equal(d.summary.testsFailed,1);
  assert.equal(d.exitCode,1);
  assert.equal(d.status,'failed');
  assert.equal(d.logPath,result.logPath);
  const receipt=JSON.parse(fs.readFileSync(path.join(data,'task-loop/checks',result.id+'.json'),'utf8'));
  assert.equal(receipt.status,'failed');
  assert.equal(receipt.diagnostics.logPath,result.logPath);
  const persisted=receipt.diagnostics.errors.find(e=>e.test==='early failure case');
  assert.equal(err.received,'2');
  assert.equal(persisted.received,'2');
  assert.equal(err.expected,'1');
  assert.equal(persisted.expected,'1');
  assert.ok(fs.statSync(result.logPath).size>10_000);
});

test('a failing HostCheck followed by a worker read-loop error keeps structured failureChecks for Taskmaster', async t=>{
  const {api,write,cwd,add,probe}=fixture(t);
  write('node_modules/.bin/vitest',`#!/bin/sh
echo " ❯ tests/early.test.ts (1 test | 1 failed)"
echo " × early failure case 23ms"
echo " AssertionError: expected 1 to be 2"
echo "- Expected"
echo "+ Received"
echo "- 1"
echo "+ 2"
exit 1
`);
  fs.chmodSync(path.join(cwd,'node_modules/.bin/vitest'),0o755);
  add(task('a',[{id:'s',operation:'targeted-test',args:['early.test.ts'],observations:[obs('a')],timeoutS:5}]));
  let seen;
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,binding)=>{
    const result=await api.runDeclaredHostCheck('worker-fail',binding,'s');
    assert.ok(result.error);
    return {content:'Worker stopped in a read loop',exitCode:1,reportedError:'read loop: no progress'};
  },replan:async input=>{seen=input;throw Error('capture only');}});
  await api.runTaskLoopStep();
  const current=state(api);
  const checks=current.failureChecks?.a?.s;
  assert.ok(checks,JSON.stringify(current.failureChecks));
  assert.equal(checks.exitCode,1);
  assert.equal(checks.diagnostics.failedTests.find(x=>x.name==='early failure case').durationMs,23);
  assert.ok(checks.diagnostics.failedFiles.some(f=>f.file==='tests/early.test.ts'));
  const failureError=checks.diagnostics.errors.find(e=>e.test==='early failure case');
  assert.ok(failureError);
  assert.match(failureError.message,/AssertionError/);
  assert.equal(checks.logPath,checks.diagnostics.logPath);
  assert.ok(seen,'Taskmaster replan was not called');
  assert.equal(seen.failures.length,1);
  assert.equal(seen.failures[0].id,'a');
  assert.deepEqual(JSON.parse(JSON.stringify(seen.failures[0].checks)),current.failureChecks.a);
  assert.ok(seen.failures[0].checks.s.diagnostics.failedFiles.some(f=>f.file.includes('early.test.ts')));
  assert.ok(probe.checkpoint('p').failureChecks?.a?.s?.diagnostics?.failedTests?.length);
  assert.equal(current.pass.wait.reason,'replan_pending');
});

test('Taskmaster splits a failed assignment into replacements with the last ref retaining the original ID and join edges', async t=>{
  const {api,imports,add,get,write,rows}=fixture(t);
  const published=[];
  Object.assign(imports['./taskmaster-store.js'],{getPublishedDesign:()=>({version:3,draftId:'plan',run:runDesign}),
    getPublishedAssignments:()=>[{taskId:'root',revision:3}],publishAssignmentRevision:r=>published.push(r)});
  const old=design.assignmentToTaskItem({...assignment('root'),limits:{...assignment().limits,maxReassessments:1}},runDesign);
  add(task('root',old._harness.stages,{definition_of_done:JSON.stringify(old.definition_of_done),
    harness:JSON.stringify(old._harness)}));
  add(dependent('after','root'));
  const input={objective:'two',design:runDesign,requestId:'split',rows:[task('root',undefined,{status:'failed'})],
    failures:[{id:'root',requirements:['a','b'],scope:assignment('root').scope}],current:()=>true,signal:new AbortController().signal};
  const wrongTail=partAssignment('b','renamed-tail','b','R2');
  await assert.rejects(replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'split',replacements:[partAssignment('a','first','a','R1'),wrongTail]}
  ]}),()=>[],''),/Invalid Taskmaster proposal/);
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'separate the two outputs',replacements:[
      partAssignment('a','first','a','R1'), partAssignment('b','root','b','R2')]}
  ]}),()=>[],''),runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    if(calls.length===1)return stall();
    return success(write,JSON.parse(get(id).harness).scope.write[0]);
  }});
  await api.runTaskLoopStep();
  const child=rows().find(r=>r.id!=='root'&&r.id!=='after');
  assert.ok(child);
  assert.deepEqual(calls,['root',child.id,'root','after'],JSON.stringify(calls));
  assert.deepEqual(JSON.parse(get('root').depends_on),[child.id]);
  assert.deepEqual(JSON.parse(get(child.id).depends_on),[]);
  assert.deepEqual(JSON.parse(get('after').depends_on),['root']);
  assert.equal(JSON.parse(get('root').harness).revision,4);
  assert.equal(get('root').test_command,design.resolveStageCommand(stage('copy-b','b','b')));
  assert.equal(published.length,2);
  assert.ok(published.some(p=>p.taskId===child.id&&p.assignment.scope.write[0]==='a'));
  assert.ok(published.some(p=>p.taskId==='root'&&p.assignment.scope.write[0]==='b'));
  assert.equal(state(api).objective.result,'verified');
});

test('a repair may add concrete project-relative files and editing tools, and concurrency conflicts use the revised scope', async t=>{
  const {api,imports,add,get,write,rows,probe}=fixture(t);
  const published=[];
  Object.assign(imports['./taskmaster-store.js'],{getPublishedDesign:()=>({version:5,draftId:'plan',run:runDesign}),
    getPublishedAssignments:()=>[],publishAssignmentRevision:r=>published.push(r)});
  add(task('a'));
  const other=task('b',[stage('s','shared/config.ts','b')],{scope:JSON.stringify({reads:[],writes:['shared/config.ts']})});
  const oh=JSON.parse(other.harness);
  oh.scope={read:[],write:['shared/config.ts'],tools:['Write','HostCheck']};
  oh.requirements=[{criterion:'b',outcome:'R2',proof:'nonempty b'}];
  other.harness=JSON.stringify(oh);
  other.tools=JSON.stringify(['Write','HostCheck']);
  let added=false, live=0, peak=0;
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'a',kind:'revise',reason:'needs config and shared file',replacement:{
      ...assignment('a'), outcomeIds:['R1'], criterionIds:['a'],
      scope:{read:['src'],write:['a','shared/config.ts'],tools:['Edit','Write','HostCheck']},
      stages:[stage('s','a','a')]
    }}
  ]}),()=>[],''),runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    live++; peak=Math.max(peak,live);
    try {
      if(id==='a'&&!added){ added=true; add(other); return stall(); }
      await new Promise(r=>setTimeout(r,25));
      if(id==='a'){
        write('a','ok');
        write('shared/config.ts','root');
        return {exitCode:0,content:'Produced\nARTIFACTS: ["a","shared/config.ts"]'};
      }
      write('shared/config.ts','other');
      return {exitCode:0,content:'Produced\nARTIFACTS: ["shared/config.ts"]'};
    } finally { live--; }
  }});
  await api.runTaskLoopStep();
  assert.equal(added,true);
  const root=rows().find(r=>r.id==='a');
  const otherRow=rows().find(r=>r.id==='b');
  assert.deepEqual(JSON.parse(root.scope).writes,['a','shared/config.ts']);
  assert.deepEqual(root.tools,['Edit','Write','HostCheck']);
  assert.deepEqual(JSON.parse(root.harness).scope.write,['a','shared/config.ts']);
  assert.deepEqual(JSON.parse(root.harness).scope.tools,['Edit','Write','HostCheck']);
  assert.equal(published.length,1);
  assert.deepEqual(published[0].assignment.scope.write,['a','shared/config.ts']);
  assert.ok(published[0].assignment.scope.tools.includes('Edit'));
  assert.equal(probe.scopeCompatible(root,otherRow),false);
  assert.deepEqual(calls.slice().sort(),['a','a','b']);
  assert.equal(peak,1);
  assert.equal(get('a').status,'completed');
  assert.equal(get('b').status,'completed');
  assert.equal(state(api).objective.result,'verified');
});

test('independent repairs execute concurrently with two local workers and finish', async t=>{
  const {api,add,get,write}=fixture(t);
  add(task('a'));add(task('b'));
  let live=0, peak=0;
  const calls=[];
  const secondPass=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'a',kind:'revise',reason:'repair a',replacements:[{
      ...assignment('a'), outcomeIds:['R1'], criterionIds:['a'],
      scope:{read:[],write:['a'],tools:['Write','HostCheck']},stages:[stage('s','a','a')]}]},
    {id:'b',kind:'revise',reason:'repair b',replacements:[{
      ...assignment('b'), outcomeIds:['R2'], criterionIds:['b'],
      scope:{read:[],write:['b'],tools:['Write','HostCheck']},stages:[stage('s','b','b')]}]}
  ]}),()=>[],''),runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    if(get(id).attempts===1)return stall();
    live++; peak=Math.max(peak,live); secondPass.push(id);
    await new Promise(r=>setTimeout(r,30));
    live--;
    return success(write,id);
  }});
  await api.runTaskLoopStep();
  assert.equal(calls.length,4);
  assert.equal(peak,2);
  assert.deepEqual(secondPass.slice().sort(),['a','b']);
  assert.equal(get('a').status,'completed');
  assert.equal(get('b').status,'completed');
  assert.equal(state(api).objective.result,'verified');
});

test('the original final gate waits for every split repair branch before completion and verification', async t=>{
  const {api,imports,add,get,write,rows}=fixture(t);
  const published=[];
  Object.assign(imports['./taskmaster-store.js'],{getPublishedDesign:()=>({version:3,draftId:'plan',run:runDesign}),
    getPublishedAssignments:()=>[{taskId:'root',revision:3}],publishAssignmentRevision:r=>published.push(r)});
  const old=design.assignmentToTaskItem({...assignment('root'),limits:{...assignment().limits,maxReassessments:1}},runDesign);
  add(task('root',old._harness.stages,{definition_of_done:JSON.stringify(old.definition_of_done),
    harness:JSON.stringify(old._harness)}));
  add(dependent('final','root'));
  const calls=[];
  const completed=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'separate branches',replacements:[
      partAssignment('a','branch-a','a','R1'), partAssignment('b','root','b','R2')]}
  ]}),()=>[],''),runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    if(calls.length===1)return stall();
    const row=get(id);
    const files=JSON.parse(row.harness).scope.write;
    for(const f of files)write(f,'done');
    completed.push(id);
    return {exitCode:0,content:'Produced\nARTIFACTS: '+JSON.stringify(files)};
  }});
  await api.runTaskLoopStep();
  const branch=rows().find(r=>r.id!=='root'&&r.id!=='final');
  assert.ok(branch);
  assert.deepEqual(calls,['root',branch.id,'root','final']);
  assert.deepEqual(completed,[branch.id,'root','final']);
  assert.equal(get('final').status,'completed');
  assert.deepEqual(JSON.parse(get('final').depends_on),['root']);
  assert.deepEqual(JSON.parse(get('root').depends_on),[branch.id]);
  assert.equal(published.length,2);
  assert.equal(state(api).objective.result,'verified');
});

function finalAssignment(ref='root'){
  return {...assignment(ref), title:'Release verification',
    description:'Run the final checks and fix failures.', brief:'Run the suite. Diagnose and fix failures in tests/kingdom or vitest.config.ts.',
    outcomeIds:['R1','R2'], criterionIds:['a','b'],
    scope:{read:['src'],write:['tests/kingdom','vitest.config.ts'],tools:['Edit','HostCheck']},
    stages:[{id:'suite',kind:'host_check',operation:'project.fullTest',breadth:'final',
      observations:[obs('a'),obs('b')],timeoutS:8}]};
}

test('a repair cannot drop the original final verification gate', async ()=>{
  const final=finalAssignment();
  const row=task('root',undefined,{status:'failed',
    harness:JSON.stringify({...design.assignmentToTaskItem(final,runDesign)._harness,revision:1})});
  const input={objective:'release',design:runDesign,requestId:'repair',rows:[row],
    failures:[{id:'root',requirements:['a','b'],scope:final.scope,harness:JSON.parse(row.harness)}],
    current:()=>true,signal:new AbortController().signal};
  const replacement={...final,stages:[{id:'edit',operation:'artifact.check',path:'tests/kingdom',
    observations:[obs('a'),obs('b')],timeoutS:5}]};
  await assert.rejects(replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'skip final suite',replacement}
  ]}),()=>[],''),/Invalid Taskmaster proposal/);
});

test('a fake final-breadth non-full-suite stage cannot replace the final verification gate', async ()=>{
  const final=finalAssignment();
  const row=task('root',undefined,{status:'failed',
    harness:JSON.stringify({...design.assignmentToTaskItem(final,runDesign)._harness,revision:1})});
  const input={objective:'release',design:runDesign,requestId:'repair',rows:[row],
    failures:[{id:'root',requirements:['a','b'],scope:final.scope,harness:JSON.parse(row.harness)}],
    current:()=>true,signal:new AbortController().signal};
  const fake={...final,stages:[{id:'fake-final',operation:'artifact.check',path:'tests/kingdom/fake',
    breadth:'final',observations:[obs('a'),obs('b')],timeoutS:5}]};
  await assert.rejects(replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'fake final gate',replacement:fake}
  ]}),()=>[],''),/Invalid Taskmaster proposal/,
    'fake final-breadth artifact.check stage was accepted as the final verification gate');
});

test('restart with a pending replan preserves checkpoint and request snapshot without losing it or double-spending', async t=>{
  const {api,probe,loadAgain,data,add,get,write}=fixture(t);
  const row=task('a');
  row.harness=JSON.stringify({...JSON.parse(row.harness),limits:{maxReassessments:1}});
  add(row);
  const calls=[];
  const replanRequests=[];
  const deps={notify:()=>{},runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    if(calls.length===1)return stall();
    return success(write,id);
  },replan:async input=>{
    replanRequests.push(input.requestId);
    if(replanRequests.length===1)throw Error('Taskmaster temporarily unavailable');
    return input.failures.map(diagnose);
  }};
  api.setTaskLoopDeps(deps);
  await api.runTaskLoopStep();
  const first=probe.checkpoint('p');
  assert.equal(first.pass.stage,'replan');
  assert.equal(first.pass.revision,0);
  assert.equal(first.pass.wait.reason,'replan_pending');
  assert.equal(first.pass.requested?.snapshot?.length>0,true);
  assert.deepEqual(first.pass.requested.ids,['a']);
  const requestId=first.pass.requested.id;
  assert.equal(replanRequests[0],requestId);
  assert.equal(calls.length,1);
  // Simulate a crash while the reassessment was in flight: busy flag persisted
  // in SQLite with the same requested snapshot. Remove the projection file.
  probe.saveCheckpoint({...first,busy:true,phase:'planning',currentTaskId:'stale-job'});
  fs.rmSync(path.join(data,'task-loop','state.json'),{force:true});
  const next=loadAgain();
  next.setTaskLoopDeps(deps);
  await next.runTaskLoopStep();
  assert.equal(replanRequests.length,2);
  assert.equal(replanRequests[1],requestId);
  assert.equal(calls.length,2);
  const after=next.probe.checkpoint('p');
  assert.equal(after.pass.revision,1);
  assert.equal(after.pass.requested,undefined);
  assert.equal(after.busy,false);
  assert.equal(get('a').status,'completed');
  assert.equal(state(next).objective.result,'verified');
  await next.runTaskLoopStep();
  assert.equal(replanRequests.length,2);
});
