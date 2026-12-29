// Run with node --test tests/local-first.test.cjs (Node 22.13+ and TypeScript).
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

test('assignment keeps outcome ownership, scope, resource modes, zero budget and stage operands', () => {
  const ass = assignment();
  ass.dependsOn = '["prep"]';
  assert.deepEqual(design.validateAssignment(ass,runDesign),[]);
  const task = design.assignmentToTaskItem(ass,runDesign);
  const h = task._harness;
  assert.deepEqual(h.requirements.map(r=>[r.outcome,r.criterion]),[['R1','a'],['R2','b']]);
  assert.deepEqual(h.resourceModes,ass.resources);
  assert.equal(h.limits.maxReassessments,0);
  assert.equal(h.stages[0].path,'a');
  assert.deepEqual(task.depends_on,['prep']);
  assert.deepEqual(design.resolveStageCommandArgv(h.stages[0]),{exe:'test',args:['-s','a']});
});

test('malformed shapes, cross-outcome links, unknown tools and uncovered criteria return errors', () => {
  for (const bad of [{stages:{}},{scope:{read:1,write:{},tools:true}},{criterionIds:1},
    {stages:[{...stage('s','f'),observations:{}}]},{outcomeIds:['R1']},
    {scope:{read:[],write:[],tools:['Search']}},{stages:[stage('s1','a','a')]}]) {
    assert.ok(design.validateAssignment({...assignment(), ...bad},runDesign).length);
  }
  assert.ok(design.validateRunDesign({outcomes:{}}).length);
  assert.ok(design.validateRunDesign({...runDesign,outcomes:[{id:'A',label:'A',criteria:2}]}).length);
  assert.deepEqual(design.validateRunDesign(runDesign),[]);
});

test('repair validation rejects dropped IDs, omitted targets, collisions and cycles', () => {
  const a=assignment(), b=assignment('two');
  const repair = r => ({ref:'one', kind:'revise', reason:'diagnosis', replacement:r});
  const validate = (repairs,requested=['one']) => design.validateReassessmentReply({repairs},null,runDesign,requested,{},[a,b]);
  assert.equal(validate([repair(a)]).ok,true);
  assert.equal(validate([repair(b)]).ok,false);
  assert.equal(validate([repair(a)],['one','two']).ok,false);
  assert.equal(validate([repair({...a,criterionIds:['a'],stages:a.stages.slice(0,1)})]).ok,false);
  assert.ok(design.validateAssignmentGraph([{...a,dependsOn:['two']},{...b,dependsOn:['one']}],runDesign).length);
  assert.deepEqual(design.validateAssignmentGraph([a,b],runDesign),[]);
});

test('canonical bindings round-trip quoted paths and never execute a bare selector', () => {
  const file = "tests/owner's case.test.ts";
  const binding = design.resolveHostStage({operation:'targeted-test',args:[file],command:file});
  assert.deepEqual(binding.argv,{exe:'./node_modules/.bin/vitest',args:['run',file]});
  assert.deepEqual(design.resolveHostStage({operation:'vitest.targeted',command:binding.command}),binding);
  assert.equal(design.resolveStageCommand({operation:'project.fullTest',breadth:'final'}),'npm test');
  assert.equal(design.resolveStageCommand({operation:'project.build'}),'npm run build');
  for (const st of [{operation:'review',kind:'review',command:'npm test'},{operation:'arbitrary',command:'npm test'},
    {operation:'targeted-test',command:'npx vitest run'}, {operation:'targeted-test',args:['a.test.ts','--root']},
    {operation:'project.fullTest',breadth:'targeted'}, {operation:'project.build',command:'npm run build && exit 0'},
    {operation:'artifact.check',command:'test -s file || true'}, {operation:'artifact.check',path:'../x'},
    ...['--a.test.ts','../x.test.ts','/x.test.ts','C:\\x.test.ts'].map(f=>({operation:'targeted-test',args:[f]}))]) {
    assert.equal(design.resolveHostStage(st),null,JSON.stringify(st));
  }
});

function task(id, stages=[stage('s',id,id)], opts={}) {
  const scope = {read:[],write:[id],tools:['Write','HostCheck']};
  return {id,project_id:'p',title:'create '+id,description:'produce '+id,status:'pending',attempts:0,
    test_command:design.resolveStageCommand(stages[0]),definition_of_done:JSON.stringify([{criterion:id,proof:'nonempty '+id,id}]),
    harness:JSON.stringify({scope,requirements:[{criterion:id,outcome:'R1',proof:'nonempty '+id}],stages}),
    tools:JSON.stringify(scope.tools), ...opts};
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'warden-task-'));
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


test('worker, acceptance and audit use the same argv, with fresh replay for each complete plan', async t=>{
  const {write,check,add,get,cwd,run,probe}=fixture(t);
  write('common','ready');
  write('node_modules/.bin/vitest',`#!/bin/sh
printf "%s\\n" "$@" >> node_modules/calls
echo "checking $2"
[ "$2" != "other.test.ts" ] || { echo "bad second stage" >&2; exit 2; }
`);
  fs.chmodSync(path.join(cwd,'node_modules/.bin/vitest'),0o755);
  for(const [id,file] of [['a','case one.test.ts'],['b','other.test.ts']]){
    write(file,'fixture');
    add(task(id,[stage('first','common',id),{id:'s',operation:'targeted-test',args:[file],command:file,observations:[obs(id)]}]));
  }
  const worker=await check('a','worker');
  assert.equal(worker.error,null);
  assert.match(worker.output,/case one/);
  assert.equal(JSON.parse(get('a').harness).stages[1].command,worker.command);
  assert.equal((await probe.checkTask(run,get('a'))).error,null);
  assert.equal((await probe.checkTask(run,get('a'),undefined,true)).error,null);
  const failure=await probe.checkTask(run,get('b'),undefined,true);
  assert.match(failure.error,/stage s: .*exit 2/);
  assert.match(failure.output,/bad second stage/);
  assert.ok(failure.stderrBytes>0);
  assert.match(fs.readFileSync(failure.logPath,'utf8'),/bad second stage/);
  assert.deepEqual(fs.readFileSync(path.join(cwd,'node_modules/calls'),'utf8').trim().split('\n'),
    ['run','case one.test.ts','run','case one.test.ts','run','other.test.ts']);
});

test('malformed later stage prevents any launch and a review never becomes a shell check',async t=>{
  const {api,add,check,cwd}=fixture(t);
  add(task('a',[stage('s','a'),{id:'later',operation:'targeted-test',args:['--wrong']}]));
  assert.match((await check('a','bad')).error,/later/);
  add(task('b',[{kind:'review',id:'s',operation:'review',command:'touch bad'}],{test_command:'touch bad'}));
  assert.match((await check('b','review')).error,/review/i);
  assert.equal(fs.existsSync(path.join(cwd,'bad')),false);
  assert.match((await api.runDeclaredHostCheck('bad',{projectId:'p',taskId:'a',attemptId:'gone'},'s')).error,/no longer active/);
});

test('request aliases bind before cache hits, survive restart and reject cross-task or stale inputs',async t=>{
  const {add,write,check,probe}=fixture(t);
  for(const id of ['a','b']) {add(task(id));write(id,'yes');}
  const [one,two]=await Promise.all([check('a','one'),check('a','two')]);
  assert.ok(one.id && !one.error);
  assert.equal(one.id,two.id);
  assert.equal((await check('a','three')).id,one.id);
  assert.equal((await check('b','four')).error,null);
  for(const alias of ['one','two','three']) assert.match((await check('b',alias)).error,/different check/);
  probe.completedChecks.clear();
  const saved=await check('a','two');
  assert.equal(saved.cached,true);
  assert.equal(saved.id,one.id);
  write('a','new');
  assert.match((await check('a','one')).error,/different check/);
  assert.notEqual((await check('a','fresh')).id,one.id);
});

test('tail-only edits in large files invalidate reuse, including directories in scope',async t=>{
  const {add,write,check}=fixture(t);
  write('a','present');
  add(task('a',undefined,{scope:JSON.stringify({reads:['inputs'],writes:['a']})}));
  const prefix='x'.repeat(600000);
  write('inputs/data',prefix+'a');
  const first=await check('a','one');
  write('inputs/data',prefix+'b');
  assert.notEqual((await check('a','two')).id,first.id);
});

test('stage timeout and abort finish the child and persist terminal receipts',async t=>{
  const {api,cwd,data,probe,add,check,write}=fixture(t);
  write('node_modules/.bin/vitest','#!/bin/sh\necho waiting >&2\nsleep 10\n');
  fs.chmodSync(path.join(cwd,'node_modules/.bin/vitest'),0o755);
  add(task('a',[{id:'s',operation:'targeted-test',args:['x.test.ts'],timeoutS:0.1}]));
  const result=await check('a','slow');
  assert.equal(result.timedOut,true);
  assert.match(result.output,/waiting/);
  assert.equal(probe.runningChecks.size,0);
  const controller=new AbortController();
  const p=api.runTestCommand('sleep 10',cwd,controller.signal);
  setTimeout(()=>controller.abort(),60);
  for(const stopped of [await p,await api.runTestCommand('exit 1',cwd,controller.signal)]){
    assert.ok(stopped.stopped);
    const receipt=JSON.parse(fs.readFileSync(path.join(data,'task-loop/checks',stopped.id+'.json')));
    assert.equal(receipt.status,'stopped');
  }
});

test('only a pure host check with complete declared evidence may skip dispatch',t=>{
  const {probe}=fixture(t);
  const a=task('a');
  assert.equal(probe.mayAcceptExisting(a),false);
  const h=JSON.parse(a.harness);
  h.scope.write=[];
  assert.equal(probe.mayAcceptExisting({...a,harness:JSON.stringify(h)}),false);
  h.scope.tools=['HostCheck'];
  assert.equal(probe.mayAcceptExisting({...a,harness:JSON.stringify(h)}),true);
  h.stages[0].observations=[obs('b')];
  assert.equal(probe.mayAcceptExisting({...a,harness:JSON.stringify(h)}),false);
});

test('scope checks reject unknown access, hierarchy, shared writes and exclusive resources in either pool',t=>{
  const {probe}=fixture(t);
  const a=task('a'),b=task('b');
  assert.ok(probe.scopeCompatible(a,b));
  assert.ok(!probe.scopeCompatible(a,{...b,harness:null}));
  assert.ok(!probe.scopeCompatible(a,{...b,parent_id:'a'}));
  assert.ok(!probe.scopeCompatible(a,task('a/nested')));
  const resource=(r,mode)=>({...r,harness:JSON.stringify({...JSON.parse(r.harness),resourceModes:[{ref:'ledger',mode}]})});
  assert.ok(probe.scopeCompatible(resource(a,'shared'),resource(b,'shared')));
  assert.ok(!probe.scopeCompatible(resource(a,'shared'),resource(b,'exclusive')));
});

test('failed attempt insert rolls back SQLite, counters and cloud slot together',t=>{
  const {add,get,run,sql,probe,metrics,project}=fixture(t);
  project.loop_model="cloud:primary";
  add(task('a'));probe.setRun(run);
  run.cfg.model='cloud:primary'; run.deps={};
  sql.exec("CREATE TRIGGER reject_claim BEFORE INSERT ON task_loop_attempts BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  assert.throws(()=>probe.claimNextAttempt(run,'cloud'),/test rollback/);
  assert.equal(get('a').status,'pending');
  assert.equal(probe.activeAttempts.size,0);
  assert.equal(metrics.slots,0);
  assert.equal(run.state.budgetTurns || 0,0);

});

test('startup recovers interrupted rows and running escalations on the current state object',t=>{
  const {add,get,run,sql,probe}=fixture(t);
  add(task('a',undefined,{status:'in_progress'}));
  sql.exec("INSERT INTO task_loop_attempts (id,project_id,task_id,state) VALUES ('old','p','a','running')");
  run.state.escalations={a:{status:'running'}};
  probe.recoverStaleProjectAttempts('p',run.state);
  probe.recoverStaleProjectAttempts('p',run.state);
  assert.equal(get('a').status,'failed');
  assert.equal(run.state.escalations.a.status,'failed');
  assert.equal(sql.prepare('SELECT state FROM task_loop_attempts').get().state,'interrupted');
});

test('healthy first pass uses Atlas only, even with an obsolete worker hint, and verifies once', {timeout:5000},async t=>{
  const {api,add,get,rows,settings,metrics,write,sql}=fixture(t);
  settings['vulkan:model']='cloud:finish1';
  for(const id of ['a','b','c']) {
    const item=task(id);
    if(id==='c')item.harness=JSON.stringify({...JSON.parse(item.harness),worker:'vulkan'});
    add(item);
  }
  const calls=[],notes=[];
  let live=0, peak=0;
  api.setTaskLoopDeps({notify:n=>notes.push(n),runWorker:async(_,model,binding)=>{
    calls.push([binding.taskId,model]);
    live++;peak=Math.max(peak,live);
    await new Promise(r=>setTimeout(r,25));
    write(binding.taskId,'completed');
    const result=await api.runDeclaredHostCheck('req-'+binding.taskId,binding,'s');
    live--;
    return {exitCode:result.error?1:0,content:'Produced output\nARTIFACTS: '+JSON.stringify([binding.taskId])};
  }});
  await api.runTaskLoopStep();
  const details=()=>JSON.stringify({calls,notes,tasks:rows().map(r=>[r.id,r.status,r.summary])});
  assert.equal(peak,2,details());
  assert.deepEqual(calls.sort(),[['a','localA'],['b','localA'],['c','localA']]);
  assert.equal(metrics.slots,0);
  assert.equal(metrics.peak,0);
  for(const id of ['a','b','c'])assert.equal(get(id).status,'completed',details());
  assert.equal(sql.prepare("SELECT count(*) AS n FROM task_loop_attempts WHERE state='completed'").get().n,3);
  assert.equal(api.readTaskLoopState().objective.result,'verified',details());
});


test('Stop cancels a real HostCheck, drains both workers, and rejects late results', {timeout:5000},async t=>{
  const {api,add,get,write,cwd,settings,metrics,sql,probe}=fixture(t);
  settings['vulkan:model']='cloud:finish1';
  write('node_modules/.bin/vitest','#!/bin/sh\necho running > node_modules/started\nsleep 10\n');
  fs.chmodSync(path.join(cwd,'node_modules/.bin/vitest'),0o755);
  add(task('a',[{id:'s',operation:'targeted-test',args:['slow.test.ts'],observations:[obs('a')]}]));
  const b=task('b'); b.harness=JSON.stringify({...JSON.parse(b.harness),worker:'vulkan'});add(b);
  let stopped, release, launched=0;
  const gate=new Promise(r=>{release=r;});
  api.setTaskLoopDeps({notify:()=>{},killWorker:release,runWorker:async(_,model,binding)=>{
    launched++;
    if(binding.taskId==='a')stopped=await api.runDeclaredHostCheck('kill',binding,'s');
    else await gate;
    return {content:'Late success',exitCode:0};
  }});
  const ticking=api.runTaskLoopStep();
  const ready=path.join(cwd,'node_modules/started');
  for(let i=0;i<100&&!fs.existsSync(ready);i++)await new Promise(r=>setTimeout(r,10));
  api.stopTaskLoop('test');
  await ticking;
  assert.equal(launched,2);
  assert.equal(stopped?.stopped,true);
  assert.equal(metrics.slots,0);
  assert.equal(probe.activeAttempts.size,0);
  assert.equal(api.readTaskLoopState().busy,false);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM task_loop_attempts WHERE state='interrupted'").get().n,2);
  for(const id of ['a','b'])assert.notEqual(get(id).status,'completed');
});

test('an invalidated second stage with a shared first check prevents final success', {timeout:5000}, async t=>{
  const {api,add,get,write,cwd}=fixture(t);
  write('common','ready');
  for (const id of ['a','b']) add(task(id,[stage('first','common',id),stage('s',id,id)]));
  let deleted=false;
  api.setTaskLoopDeps({notify:n=>{
    if(!deleted && n.includes('assembled result')){
      deleted=true;
      fs.unlinkSync(path.join(cwd,'b'));
    }
  },runWorker:async(_,model,binding)=>{
    write(binding.taskId,'ready');
    return {exitCode:0,content:'Produced\nARTIFACTS: []'};
  }});
  await api.runTaskLoopStep();
  assert.equal(deleted,true);
  assert.equal(get('a').status,'completed');
  assert.equal(get('b').status,'failed');
  assert.notEqual(api.readTaskLoopState().objective.result,'verified');
  api.stopTaskLoop('test');
});


test('changing the assignment while a worker runs invalidates its check and late success', {timeout:5000},async t=>{
  const {api,add,get,write,sql}=fixture(t);
  add(task('a'));
  let calls=0,stale;
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,binding)=>{
    calls++;
    if(calls===1){
      const item=get('a');
      add({...item,harness:JSON.stringify({...JSON.parse(item.harness),revision:2})});
      stale=await api.runDeclaredHostCheck('stale',binding,'s');
    }
    write('a','completed');
    return {exitCode:0,content:'Produced\nARTIFACTS: ["a"]'};
  }});
  await api.runTaskLoopStep();
  assert.equal(calls,2);
  assert.match(stale.error,/assignment changed/);
  assert.equal(get('a').status,'completed');
  assert.deepEqual(sql.prepare('SELECT state FROM task_loop_attempts ORDER BY rowid').all().map(r=>r.state),['interrupted','completed']);
});


const stall = () => ({exitCode:1,content:'stalled',reportedError:'no progress'});
const success = (write,id) => {
  write(id,'ok');
  return {exitCode:0,content:'Produced\nARTIFACTS: '+JSON.stringify([id])};
};
const diagnose = ({id}) => ({id,kind:'diagnostic',reason:'source and destination differ',
  observation:'Compare the source count and the output count. Copy missing rows or repair the filter.'});
const dependent = (id,parent)=>task(id,undefined,{depends_on:JSON.stringify([parent])});
const state = api=>api.readTaskLoopState();

test('drain Atlas, replan producers together, rerun Atlas, finish only residuals, release consumers to Atlas',async t=>{
  const {api,settings,metrics,add,write,rows,get}=fixture(t);
  settings['vulkan:model']='cloud:finish1';
  for(const item of [task('a'),task('b'),dependent('c','a'),task('d'),dependent('e','b')])add(item);
  const calls=[], batches=[], errors=[];
  const count={};
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(prompt,model,{taskId:id})=>{
    calls.push([id,model]);
    count[id]=(count[id]||0)+1;
    if (id==='b')await new Promise(r=>setTimeout(r,15));
    if (['a','d'].includes(id) && count[id]===2 && !prompt.includes('source count')) errors.push('missing repair');
    if ((id==='a' && model==='localA') || (id==='d' && count[id]===1))return stall();
    return success(write,id);
  },replan:async input=>{
    batches.push({ids:input.failures.map(f=>[f.id,f.blocked]),e:get('e').status,active:rows().filter(r=>r.status==='in_progress').length});
    return input.failures.map(diagnose);
  }});
  await api.runTaskLoopStep();
  assert.deepEqual(batches,[{ids:[['a',['c']],['d',[]]],e:'completed',active:0}],JSON.stringify({calls,wait:state(api).pass?.wait}));
  assert.deepEqual(calls.filter(([id])=>id==='a'),[['a','localA'],['a','localA'],['a','cloud:finish1']]);
  assert.deepEqual(calls.slice(-2),[['a','cloud:finish1'],['c','localA']]);
  assert.deepEqual(errors,[]);
  assert.equal(count.d,2);
  assert.equal(metrics.peak,1);
  assert.equal(metrics.slots,0);
  assert.equal(state(api).pass.revision,1);
  assert.equal(state(api).objective.result,'verified');
});

test('dashboard changes bind on the next claim and the selected route determines seat use',async t=>{
  const {api,roles,project,settings,add,metrics,write}=fixture(t);
  project.loop_model='';
  settings['atlas:model']='local:chosenA';
  settings['taskmaster:model']='cloud:planner';
  assert.equal(roles.taskModel('Taskmaster'),'cloud:planner');
  assert.equal(roles.taskModel('Vulkan'),'');
  add(task('a')); add(dependent('b','a'));
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,{taskId:id})=>{
    calls.push([model,metrics.slots]);
    settings['atlas:model']='cloud:chosenB';
    return success(write,id);
  }});
  await api.runTaskLoopStep();
  assert.deepEqual(calls,[['chosenA',0],['cloud:chosenB',1]]);
  assert.equal(metrics.slots,0);
  assert.equal(state(api).objective.result,'verified');
});

test('no seat is a durable wait. Restart reads SQLite and runs only the remaining finish',async t=>{
  const {api,settings,loadAgain,metrics,data,add,write}=fixture(t);
  settings['vulkan:model']='cloud:finish1';metrics.limit=0;
  add(task('a'));
  let plans=0;
  const calls=[];
  const deps={notify:()=>{},runWorker:async(_,model,{taskId:id})=>{
    calls.push(model);
    return model==='localA'?stall():success(write,id);
  },replan:async input=>{plans++;return input.failures.map(diagnose);}};
  api.setTaskLoopDeps(deps);await api.runTaskLoopStep();
  assert.equal(state(api).pass.wait?.reason,'cloud_disabled');
  fs.rmSync(path.join(data,'task-loop','state.json'),{force:true});
  const next=loadAgain();
  settings['vulkan:model']='cloud:finish2';metrics.limit=1;
  next.setTaskLoopDeps(deps);await next.runTaskLoopStep();
  assert.equal(plans,1);
  assert.deepEqual(calls,['localA','localA','cloud:finish2']);
  assert.equal(state(next).objective.result,'verified');
});

test('Stop during Taskmaster discards the late proposal and never starts pass two',async t=>{
  const {api,add,get,probe}=fixture(t);
  add(task('a'));
  let unblock, enter, calls=0;
  const started=new Promise(r=>enter=r),gate=new Promise(r=>unblock=r);
  api.setTaskLoopDeps({notify:()=>{},runWorker:async()=>{calls++;return stall();},cancelPlanner:unblock,
    replan:async input=>{enter();await gate;return input.failures.map(diagnose);}});
  const executing=api.runTaskLoopStep();
  await started;
  api.stopTaskLoop('owner stopped');
  await executing;
  assert.equal(calls,1);
  assert.equal(get('a').status,'failed');
  assert.equal(probe.checkpoint('p').pass.revision,0);
  assert.equal(state(api).busy,false);
});

test('invalid replies get one correction retaining valid siblings across chunks',async()=>{
  const rows=Array.from({length:13},(_,i)=>task('f'+i,undefined,{status:'failed'}));
  const input={objective:'deliver',requestId:'batch',rows,failures:rows.map(r=>({id:r.id,error:'token=private'})),
    current:()=>true,signal:new AbortController().signal};
  const sizes=[];
  const repairs=await replan.requestRepairs(input,async prompt=>{
    const {failed}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"objective"')));
    assert.ok(!prompt.includes('token=private'));
    sizes.push(failed.length);
    return {repairs:failed.filter(f=>sizes.length!==1||f.id!=='f4').map(diagnose)};
  },()=>[],'');
  assert.deepEqual(sizes,[12,1,1]);
  assert.deepEqual(repairs.map(r=>r.id),rows.map(r=>r.id));
  let count=0;
  await assert.rejects(replan.requestRepairs(input,async()=>{count++;return {};},()=>[],''),/Invalid Taskmaster proposal/);
  assert.equal(count,4);
});

test('an incomplete decision set cannot spend the replan or leak half a revision',async t=>{
  const {api,add,get,probe}=fixture(t);
  add(task('a'));add(task('b'));
  api.setTaskLoopDeps({notify:()=>{},runWorker:async()=>stall(),replan:async()=>[diagnose({id:'a'})]});
  await api.runTaskLoopStep();
  assert.equal(probe.checkpoint('p').pass.revision,0);
  assert.equal(get('a').description,'produce a');
  assert.equal(get('b').status,'failed');
  assert.equal(state(api).pass.wait.reason,'replan_pending');
});

test('zero reassessments skips planning. A failing Vulkan attempt cannot recurse',async t=>{
  const {api,settings,add,get}=fixture(t);
  settings['vulkan:model']='local:other';
  const a=task('a');
  a.harness=JSON.stringify({...JSON.parse(a.harness),limits:{maxReassessments:0}});
  add(a);
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model)=>{calls.push(model);return stall();},
    replan:async()=>{calls.push('replan');return [];}});
  await api.runTaskLoopStep();
  assert.deepEqual(calls,['localA','other']);
  assert.equal(get('a').status,'failed');
  assert.equal(state(api).pass.revision,0);
  assert.notEqual(state(api).objective.result,'verified');
});


test('a real split commits new checks, keeps the stable join and preserves the consumer dependency',async t=>{
  const {api,imports,get,add,write,rows}=fixture(t);
  const part=(id,ref)=>({...assignment(ref),title:'Deliver '+id,description:'Copy '+id,brief:'Compare and then write '+id,
    outcomeIds:[id==='a'?'R1':'R2'],criterionIds:[id],scope:{read:[],write:[id],tools:['Write','HostCheck']},
    stages:[stage('copy-'+id,id,id)]});
  const published=[];
  Object.assign(imports['./taskmaster-store.js'],{getPublishedDesign:()=>({version:3,draftId:'plan',run:runDesign}),
    getPublishedAssignments:()=>[{taskId:'root',revision:3}],publishAssignmentRevision:r=>published.push(r)});
  const old=design.assignmentToTaskItem({...assignment('root'),limits:{...assignment().limits,maxReassessments:1}},runDesign);
  add(task('root',old._harness.stages,{definition_of_done:JSON.stringify(old.definition_of_done),
    harness:JSON.stringify(old._harness)}));
  add(dependent('after','root'));
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'separate the two outputs',replacements:[part('a','first'),part('b','root')]}
  ]}),()=>[],''),runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);
    if (calls.length===1)return stall();
    return success(write,JSON.parse(get(id).harness).scope.write[0]);
  }});
  await api.runTaskLoopStep();
  assert.deepEqual(calls,['root','child-2','root','after'],JSON.stringify({wait:state(api).pass.wait,rows:rows().map(r=>[r.id,r.status,r.summary])}));
  assert.deepEqual(JSON.parse(get('after').depends_on),['root']);
  assert.deepEqual(JSON.parse(get('root').depends_on),['child-2']);
  assert.equal(JSON.parse(get('root').harness).revision,4);
  assert.equal(get('root').test_command,design.resolveStageCommand(stage('copy-b','b','b')));
  assert.deepEqual(JSON.parse(get('root').scope).writes,['b']);
  assert.equal(published.length,2);
  assert.equal(state(api).pass.causes['child-2'],'root');
  assert.equal(state(api).objective.result,'verified',state(api).lastSummary);
});

test('scope expansion accepts concrete project-relative targets and authorized tools while unsafe paths, dropped criteria, unknown tools, invalid final gates and cycles reject',async()=>{
  const base=assignment('root');
  const input={objective:'two',design:runDesign,requestId:'batch',rows:[task('root',undefined,{status:'failed'}),dependent('c','root')],
    failures:[{id:'root',requirements:['a','b'],scope:base.scope}],current:()=>true,signal:new AbortController().signal};
  const request=replacement=>replan.requestRepairs(input,async()=>({repairs:[
    {id:'root',kind:'revise',reason:'change',replacement}
  ]}),()=>[],'');
  const expanded=await request({...base,scope:{...base.scope,write:['a','b','tests/kingdom','vitest.config.ts'],
    tools:['Edit','Write','HostCheck']}});
  assert.deepEqual(expanded[0].replacements[0].scope.write,['a','b','tests/kingdom','vitest.config.ts']);
  assert.deepEqual(expanded[0].replacements[0].scope.tools,['Edit','Write','HostCheck']);
  for(const bad of [
    {scope:{...base.scope,write:['/etc/passwd']}},
    {scope:{...base.scope,read:['../outside']}},
    {scope:{...base.scope,write:['tests/kingdom/**']}},
    {scope:{...base.scope,write:['.warden/plans/root.md']}},
    {scope:{...base.scope,tools:['Search']}},
    {criterionIds:['a'],outcomeIds:['R1'],stages:[stage('s','a','a')]},
    {stages:[{id:'suite',kind:'host_check',operation:'project.fullTest',breadth:'final',
      observations:[obs('a'),obs('b')],timeoutS:8}]},
    {dependsOn:['c']},
  ]) await assert.rejects(request({...base,...bad}),/Invalid Taskmaster proposal/,JSON.stringify(bad));
});

test('Vulkan can finish another failure while Atlas handles a newly available consumer',async t=>{
  const {api,settings,metrics,write,add}=fixture(t);
  settings['vulkan:model']='cloud:finish1';
  add(task('a'));add(dependent('c','a'));add(task('b'));
  const seen=[];
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>input.failures.map(diagnose),
    runWorker:async(_,model,{taskId:id})=>{
      if(model==='localA' && id!=='c')return stall();
      if(id==='b')await new Promise(r=>setTimeout(r,35));
      seen.push([id,model,metrics.slots]);
      return success(write,id);
    }});
  await api.runTaskLoopStep();
  assert.deepEqual(seen,[['a','cloud:finish1',1],['c','localA',1],['b','cloud:finish1',1]]);
  assert.equal(state(api).objective.result,'verified');
});

test('an owner question defers only that producer and its dependents',async t=>{
  const {api,get,add,write}=fixture(t);
  add(task('a'));add(dependent('c','a'));add(task('b'));
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,{taskId:id})=>id==='a'?
    {content:'NEEDS_INPUT: ["Which account do you authorize?"]',exitCode:0}:success(write,id)});
  await api.runTaskLoopStep();
  assert.equal(get('a').deferred,1);
  assert.equal(get('b').status,'completed');
  assert.equal(get('c').attempts,0);
  assert.equal(state(api).awaitingInput,true);
  api.stopTaskLoop('test');
});


test('a rejected route waits without consuming a product retry or triggering Taskmaster',async t=>{
  const {api,settings,project,add,get,write}=fixture(t);
  add(task('a'));add(task('b'));
  settings['task-loop:workers']='1';
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,{taskId:id})=>{
    calls.push(model);
    if(model==='localA')return {content:'',exitCode:1,reportedError:'HTTP 503 model unavailable'};
    return success(write,id);
  }});
  await api.runTaskLoopStep();
  assert.deepEqual(calls,['localA']);
  assert.equal(get('a').attempts,0);
  assert.equal(state(api).pass.wait?.reason,'provider_unavailable');
  project.loop_model='restored';
  await api.runTaskLoopStep();
  assert.deepEqual(calls,['localA','restored','restored']);
  assert.equal(state(api).objective.result,'verified');
});

test('restart preserves an uncertain send for confirmation while recovering ordinary work',t=>{
  const {add,get,run,probe}=fixture(t);
  const mail=task('send',undefined,{status:'in_progress',tools:'["email"]'});
  mail.harness=JSON.stringify({scope:{tools:['email']}});
  add(mail);add(task('draft',undefined,{status:'in_progress'}));
  probe.recoverStaleProjectAttempts('p',run.state);
  assert.equal(get('draft').status,'pending');
  assert.equal(get('send').deferred,1);
  assert.match(probe.checkpoint('p').deferred.send.questions[0],/already happen/);
});

test('Taskmaster uses the current settings for planning and replan, releases capacity and rejects stale results',async t=>{
  const {roles,settings,imports,metrics}=fixture(t);
  const host=fs.readFileSync(path.resolve(__dirname,'../src/index.ts'),'utf8');
  const start=host.indexOf('async function taskmasterCall');
  const end=host.indexOf('async function runTaskmasterPlanning',start);
  assert.ok(start>0 && end>start);
  const code=ts.transpileModule(host.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const env={taskModel:roles.taskModel,...imports['./task-cloud-capacity.js'],getTaskmasterWaiting:()=>null,
    taskLoopActiveLoad:()=>({active:false}),taskmasterModelsDiffer:()=>false};
  const dispatch=new Function(...Object.keys(env),code+'\nreturn taskmasterCall;')(...Object.values(env));
  let current=true;
  const call=(kind,cb)=>dispatch('p',kind,'test',()=>current,cb);
  await assert.rejects(call('planning',async()=>{}),/Select the Taskmaster/);
  settings['taskmaster:model']='cloud:planner';
  const result=await call('planning',async model=>{
    assert.equal(metrics.slots,1);
    return {content:model,exitCode:0};
  });
  assert.equal(result.content,'cloud:planner');
  assert.equal(metrics.slots,0);
  await assert.rejects(call('reassessment',async()=>({exitCode:1,error:'provider error'})),/provider error/);
  assert.equal(metrics.slots,0);
  settings['taskmaster:model']='local:planner2';
  await assert.rejects(call('reassessment',async model=>{
    assert.equal(model,'planner2');
    assert.equal(metrics.slots,0);
    current=false;
    return {content:'stale',exitCode:0};
  }),/superseded/);
});

test('plan changed during replan invalidates the frozen decisions before publication',async t=>{
  const {api,add,get}=fixture(t);
  add(task('a'));
  api.setTaskLoopDeps({notify:()=>{},runWorker:async()=>stall(),replan:async input=>{
    add({...get('a'),description:'Updated by the owner'});
    return input.failures.map(diagnose);
  }});
  await api.runTaskLoopStep();
  assert.equal(get('a').description,'Updated by the owner');
  assert.equal(state(api).pass.revision,0);
});

test('disabled auto-finish is a wait and a changed dashboard route resumes without a second replan',async t=>{
  const {api,settings,add,write}=fixture(t);
  add(task('a'));
  settings['task-loop:vulkan-auto-retry']='0';
  let calls=0;
  api.setTaskLoopDeps({notify:()=>{},replan:async input=>{calls++;return input.failures.map(diagnose);},
    runWorker:async(_,model,{taskId:id})=>model==='localA'?stall():success(write,id)});
  await api.runTaskLoopStep();
  assert.equal(state(api).pass.wait.reason,'vulkan_disabled');
  settings['task-loop:vulkan-auto-retry']='1';
  await api.runTaskLoopStep();
  assert.equal(state(api).pass.wait.reason,'vulkan_unset');
  settings['vulkan:model']='local:chosenFinisher';
  await api.runTaskLoopStep();
  assert.equal(state(api).objective.result,'verified');
  assert.equal(calls,1);
});


function fileAssignment(){
  const plan=assignment('release');
  return {...plan, title:'Release verification', brief:'Run the suite. Diagnose and fix failures in tests/kingdom or vitest.config.ts.',
    description:'Correct defects and run the final checks.', deliver:'Verified working result',
    stages:[{id:'suite',kind:'host_check',operation:'project.fullTest',breadth:'final',
      observations:[obs('a'),obs('b')],timeoutS:8}],
    scope:{read:['src'],write:[],tools:['Edit','HostCheck']}};
}

test('a repair assignment needs usable project paths and an editor before publication',()=>{
  const a=fileAssignment(), validate=()=>design.validateAssignment(a,runDesign);
  assert.match(validate().join(' '),/scope.write/);
  a.scope.write=['.warden/plans/release.md'];
  assert.match(validate().join(' '),/worker notes/);
  a.scope.write=['tests/kingdom/**'];
  assert.match(validate().join(' '),/wildcards/);
  a.scope.write=['tests/kingdom','vitest.config.ts'];
  assert.deepEqual(validate(),[]);
  a.scope.tools=['HostCheck'];
  assert.match(validate().join(' '),/Edit or Write/);
  a.scope.write=[];
  assert.match(validate().join(' '),/scope.write/);
  a.brief='Run the final checks. Do not edit files.';
  a.description='Report the observed result.';
  assert.deepEqual(validate(),[]);
  a.stages[0].observations[0].expect='Fix failing tests and rerun the suite';
  assert.match(validate().join(' '),/scope.write/);
});

test('a saved edit without targets cannot pass from a green check or consume a worker attempt',async t=>{
  const {api,add,get,write,sql,settings}=fixture(t);
  settings['vulkan:model']='cloud:finish1';
  const bad=task('r10');
  const h=JSON.parse(bad.harness);
  h.scope.write=[];
  bad.harness=JSON.stringify(h);
  bad.description='Edit tests/kingdom/dimensions.test.ts and fix failures.';
  bad.scope=JSON.stringify({reads:[],writes:['tests/kingdom']});
  write('r10','old artifact');
  add(bad);add(task('unrelated'));add(dependent('child','r10'));
  const calls=[];
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(_,model,{taskId:id})=>{
    calls.push(id);return success(write,id);
  }});
  await api.runTaskLoopStep();
  assert.deepEqual(calls,['unrelated']);
  assert.equal(get('unrelated').status,'completed');
  assert.equal(get('r10').attempts,0);
  assert.equal(get('r10').status,'pending');
  assert.equal(get('child').attempts,0);
  assert.equal(state(api).pass.wait.reason,'assignment_scope');
  assert.match(state(api).pass.wait.detail,/r10.*scope.write/);
  assert.equal(sql.prepare("SELECT count(*) as n FROM task_loop_attempts WHERE task_id='r10'").get().n,0);
});

test('the editing worker receives exactly the supplied paths and no private notes requirement',async t=>{
  const {api,add,write,get,cwd}=fixture(t);
  const file='tests/kingdom/dimensions.test.ts';
  const row=task(file);
  const h=JSON.parse(row.harness);
  const writes=['tests/kingdom','vitest.config.ts'];
  h.scope.write=writes;
  h.scope.tools=['Edit','HostCheck'];
  row.tools=JSON.stringify(h.scope.tools);
  row.harness=JSON.stringify(h);
  row.description='Fix failing tests and verify.';
  add(row);
  let sent;
  api.setTaskLoopDeps({notify:()=>{},runWorker:async(prompt,model,binding)=>{
    sent={prompt,tools:binding.tools};
    return success(write,file);
  }});
  await api.runTaskLoopStep();
  assert.equal(get(file).status,'completed');
  assert.deepEqual(sent.tools,['Edit','HostCheck']);
  const match=sent.prompt.match(/^WRITE_SCOPE_JSON: (.+)$/m);
  assert.ok(match);
  assert.deepEqual(JSON.parse(match[1]),{workingDirectory:cwd,writes});
  assert.doesNotMatch(sent.prompt,/\.warden\/plans|keep a brief plan/i);
  assert.equal(fs.existsSync(path.join(cwd,'.warden','plans')),false);
});

test('a failed verification cannot spawn a worker with zero writable targets or starve a second check',async t=>{
  const {api,add,get,write}=fixture(t);
  for(const id of ['missing','present']){
    const row=task(id),h=JSON.parse(row.harness);
    row.title='Verify existing output';
    row.description='Check the file and report the result.';
    row.tools='["HostCheck"]';
    h.scope={read:[id],write:[],tools:['HostCheck']};
    row.harness=JSON.stringify(h);add(row);
  }
  write('present','ok');
  let calls=0;
  api.setTaskLoopDeps({notify:()=>{},runWorker:async()=>{calls++;return stall();}});
  await api.runTaskLoopStep();
  assert.equal(calls,0);
  assert.equal(get('present').status,'completed');
  assert.equal(get('missing').attempts,0);
  assert.equal(state(api).pass.wait.reason,'verification_failed');
  assert.notEqual(state(api).objective.result,'verified');
});

test('Taskmaster correction must preserve working edit authority on the second pass',async()=>{
  const a=fileAssignment(), granted=['tests/kingdom','vitest.config.ts'];
  const input={objective:'release',design:runDesign,requestId:'repair',rows:[task(a.ref,undefined,{status:'failed'})],
    failures:[{id:a.ref,scope:{...a.scope,write:granted},requirements:['a','b'],harness:{stages:a.stages}}],
    current:()=>true,signal:new AbortController().signal};
  const prompts=[];
  const reply=await replan.requestRepairs(input,async prompt=>{
    prompts.push(prompt);
    const replacement=prompts.length===1?a:{...a,scope:{...a.scope,write:granted}};
    return {repairs:[{id:a.ref,kind:'revise',reason:'Incorrect fixture',replacement}]};
  },()=>[],'');
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/Correction: .*scope.write/);
  assert.deepEqual(reply[0].replacements[0].scope.write,granted);
});

