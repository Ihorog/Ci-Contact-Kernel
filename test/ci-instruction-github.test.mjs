import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isGithubReadbackAuthorized, runGithubReadback, projectGithubReadback } from '../src/ciInstructionGithub.mjs';
import { handleProcesses } from '../src/ciProcesses.mjs';
const text = '# AGENTS.md\n## Ci manifest §1.16\n';
const bytes = Buffer.from(text);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const blob = createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');
const current = 'a'.repeat(40), accepted = 'b'.repeat(40);
const now = Date.now();
const task = {id:'fixture-op',signalId:'fixture-signal',requestedAction:'read_only',targetNode:'ci.ai.node',
  executionCenter:'ai',permissionLevel:'L1_DRAFT',permissionDecision:'ALLOWED: Low-risk permission level.',
  verification:{status:'blocked',method:'safe_stub'},status:'BLOCKED',approvalState:'required',result:{outcome:'stub'},
  payload:{private:'DO_NOT_SEND'},branches:[{node_id:'independent-fixture',state:'unavailable'}]};
const policy={operation_id:task.id,signal_id:task.signalId,action:'read_only',approval_state:'approved',
  approval_ref:'fixture-approval',revision:'1.16',accepted_commit_sha:accepted,blob_sha:blob,content_sha256:sha256};
const env={CI_DEP_015_GITHUB_POLICY:policy};
const file={path:'AGENTS.md',type:'file',encoding:'base64',size:bytes.length,sha:blob,content:bytes.toString('base64')};
const good=(trace=[],transform=(url,obj)=>obj)=>async (url,opts)=>{
  trace.push(url);const u=new URL(url);
  assert.equal(u.hostname,'api.github.com');assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');
  assert(!url.includes('fixture-op'));assert(!url.includes('DO_NOT_SEND'));assert(!('authorization' in opts.headers));
  return Response.json(transform(url,u.pathname.endsWith('/git/ref/heads/main')?{ref:'refs/heads/main',object:{type:'commit',sha:current}}:file));
};
test('no policy or exact operation mismatch means no fetch',async()=>{
  for(const candidate of [{},{CI_DEP_015_GITHUB_POLICY:{...policy,operation_id:'other'}},{CI_DEP_015_GITHUB_POLICY:{...policy,approval_state:'required'}}]) {
    assert.equal(isGithubReadbackAuthorized(task,candidate),false);
    assert.equal(await runGithubReadback(task,candidate,()=>assert.fail('unauthorized fetch')),task);
  }
});
test('one actual source observation does not complete other nodes',async()=>{
  const trace=[];const r=await runGithubReadback(task,env,good(trace),now);
  assert.equal(trace.length,3);assert.equal(r.id,task.id);assert.equal(r.status,'BLOCKED');
  assert.equal(r.result.github_source_observation.state,'verified_current');
  assert.equal(r.result.github_source_observation.blob_sha,blob);assert.equal(r.result.github_source_observation.content_sha256,sha256);
  assert.equal(r.result.github_source_observation.delivery_ack,false);assert.equal(r.result.github_source_observation.node_application_ack,false);
  assert.equal(r.result.acceptance_verified,false);assert.deepEqual(r.branches,task.branches);
});
test('blob SHA or SHA256 mismatch is fail-closed',async()=>{
  for(const p of [{...policy,blob_sha:'d'.repeat(40)},{...policy,content_sha256:'e'.repeat(64)}]){
    const r=await runGithubReadback(task,{CI_DEP_015_GITHUB_POLICY:p},good(),now);
    assert.equal(r.result.github_source_observation.state,'unavailable_or_mismatch');
    assert.equal(r.result.github_source_observation.reason,'github_revision_mismatch');
  }
});
test('content tampering fails even with a claimed matching blob',async()=>{
  const r=await runGithubReadback(task,env,good([],(_,o)=>o.path?{...o,content:Buffer.from('x'.repeat(bytes.length)).toString('base64')}:o),now);
  assert.equal(r.result.github_source_observation.reason,'github_revision_mismatch');
});
test('accepted immutable ref and observed ref must both match',async()=>{
  const r=await runGithubReadback(task,env,good([], (u,o)=>u.endsWith(accepted)?{...o,sha:'d'.repeat(40)}:o),now);
  assert.equal(r.result.github_source_observation.state,'unavailable_or_mismatch');
});
test('rate limit is blocked, incidents deduplicate and recover with new read-back',async()=>{
  const failure=async()=>new Response('',{status:429});
  const a=await runGithubReadback(task,env,failure,now);
  const b=await runGithubReadback(a,env,failure,now+1000);
  assert.equal(b.result.github_source_observation.incident.first_seen,a.result.github_source_observation.incident.first_seen);
  assert.equal(b.result.github_source_observation.reason,'github_rate_or_access_limited');
  const c=await runGithubReadback(b,env,good(),now+2000);
  assert.equal(c.result.github_source_observation.incident.state,'closed');assert.equal(c.status,'BLOCKED');
});
test('stale observation or removed authorization never remains current',async()=>{
  const r=await runGithubReadback(task,env,good(),now);
  assert.equal(projectGithubReadback(r,env,now+3599999).result.github_source_observation.state,'verified_current');
  assert.equal(projectGithubReadback(r,env,now+3600000).result.github_source_observation.state,'no_current_telemetry');
  assert.equal(projectGithubReadback(r,{},now+100).result.github_source_observation.state,'no_current_telemetry');
});
test('private process POST runs only exact authorized operation and persists same record; GET performs no fetch',async()=>{
  const db=new DatabaseSync(':memory:');
  const storage={sql:{exec(q,...args){const st=db.prepare(q);if(/^\s*SELECT/i.test(q)){const rs=st.all(...args);return {toArray:()=>rs,one:()=>rs[0],[Symbol.iterator]:()=>rs[Symbol.iterator]()};}st.run(...args);return {};}},setAlarm:async()=>{}};
  storage.sql.exec('CREATE TABLE processes (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, task TEXT, expires INTEGER)');
  storage.sql.exec('INSERT INTO processes VALUES (?,?,?,?,?)',task.id,task.signalId,'fixture',JSON.stringify(task),now+86400000);
  const original=globalThis.fetch, trace=[];globalThis.fetch=good(trace);
  try{
    const path='https://fixture.invalid/ci/task/'+task.id;
    let res=await handleProcesses(new Request(path),storage,env);assert.equal((await res.json()).task.verification.method,'safe_stub');assert.equal(trace.length,0);
    res=await handleProcesses(new Request(path+'/run',{method:'POST'}),storage,env);const t=(await res.json()).task;
    assert.equal(t.verification.matrix.what.feature, 'AGENTS.md');
    assert.equal(t.verification.matrix.result.value, 1);
    assert.equal(t.verification.matrix.external_completion_verified, false);
    assert.equal(t.result.github_source_observation.state,'verified_current');assert.equal(t.status,'BLOCKED');assert.equal(trace.length,3);
    res=await handleProcesses(new Request(path),storage,env);assert.equal((await res.json()).task.result.github_source_observation.state,'verified_current');
    assert.equal(trace.length,3);assert.equal(db.prepare('SELECT count(*) AS n FROM processes').get().n,1);
  }finally{globalThis.fetch=original;db.close();}
});
test('signal replay projects freshness and removed policy without modifying stored evidence',async()=>{
  const db=new DatabaseSync(':memory:');
  const storage={sql:{exec(q,...args){const st=db.prepare(q);if(/^\s*SELECT/i.test(q)){const rs=st.all(...args);return {toArray:()=>rs,one:()=>rs[0],[Symbol.iterator]:()=>rs[Symbol.iterator]()};}st.run(...args);return {};}},setAlarm:async()=>{}};
  const signal={signalId:task.signalId};
  const input=createHash('sha256').update(JSON.stringify(signal)).digest('hex');
  const fresh=await runGithubReadback(task,env,good(),Date.now());
  const stale=await runGithubReadback(task,env,good(),Date.now()-3600001);
  storage.sql.exec('CREATE TABLE processes (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, task TEXT, expires INTEGER)');
  const replay=async(t,e)=>{
    storage.sql.exec('INSERT OR REPLACE INTO processes VALUES (?,?,?,?,?)',task.id,task.signalId,input,JSON.stringify(t),Date.now()+86400000);
    const response=await handleProcesses(new Request('https://fixture.invalid/ci/signal',{method:'POST',body:JSON.stringify(signal)}),storage,e);
    const result=await response.json();
    assert.equal(response.status,200);assert.equal(result.replayed,true);
    assert.deepEqual(JSON.parse(db.prepare('SELECT task FROM processes').get().task),t);
    const state = result.task.result.github_source_observation.state;
    assert.equal(result.task.verification.matrix.result.value, state === 'verified_current' ? 1 : null);
    return state;
  };
  try{
    assert.equal(await replay(fresh,env),'verified_current');
    assert.equal(await replay(stale,env),'no_current_telemetry');
    assert.equal(await replay(fresh,{}),'no_current_telemetry');
  }finally{db.close();}
});

function localStore(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = { setAlarm: async () => {}, sql: { exec(query, ...args) {
    const stmt = db.prepare(query);
    if (!query.startsWith('SELECT')) return stmt.run(...args);
    const rows = stmt.all(...args);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } } };
  const call = (path, options) => handleProcesses(new Request('https://fixture.invalid/ci/' + path, options), storage, env);
  const send = body => call('signal', { method: 'POST', body: JSON.stringify(body) });
  return { db, call, send };
}

test('4x3: local readback, reconnect and conflicting replay', async t => {
  const { db, call, send } = localStore(t);
  const first = (await (await send({ signalId: 'A', type: 'fact' })).json()).task;
  assert.equal(first.status, 'COMPLETED');
  const m = first.verification.matrix;
  for (const k of ['where', 'what', 'why', 'result']) {
    assert.deepEqual(Object.keys(m[k]), ['feature', 'unit', 'value']);
  }
  assert.equal(m.operation_id, first.id);
  assert.equal(m.external_completion_verified, false);
  const again = await (await send({ type: 'fact', signalId: 'A' })).json();
  assert.equal(again.replayed, true);
  assert.deepEqual(again.task, first);
  assert.equal((await send({ signalId: 'A', type: 'task' })).status, 409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM processes').get().n, 1);
  assert.deepEqual((await (await call('tasks')).json()).tasks, [first]);
});

test('4x3: input cannot turn a saved signal into a completed action', async t => {
  const { db, call, send } = localStore(t);
  const result = await send({ signalId: 'B', type: 'fact', action: 'publish',
    matrix: { external_completion_verified: true }, approvalState: 'approved' });
  const { task } = await result.json();
  assert.equal(task.status, 'BLOCKED');
  assert.equal(task.verification.matrix.external_completion_verified, false);
  assert.equal(task.verification.method, 'action_readback_required');
  assert.deepEqual(task.verificationResults, []);
  assert.equal(JSON.parse(db.prepare('SELECT task FROM processes').get().task).status, 'BLOCKED');
  assert.deepEqual((await (await call('task/' + task.id)).json()).task, task);
});

test('CI-DEP-014: a mismatched row cannot select a different authorized operation', async t => {
  const { db, call, send } = localStore(t);
  const first = (await (await send({ signalId: 'A' })).json()).task;
  db.prepare('UPDATE processes SET task=?').run(JSON.stringify(task));
  assert.equal((await call('task/' + first.id + '/run', { method: 'POST' })).status, 409);
  assert.equal((await send({ signalId: 'A' })).status, 409);
  assert.equal((await call('task/unknown')).status, 404);
});
