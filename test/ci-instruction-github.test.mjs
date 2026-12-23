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
const proof={blob_sha:blob,content_sha256:sha256,section_present:true};
const good=(trace=[],transform=x=>x)=>({readCiAgents116:async (...args)=>{
  assert.deepEqual(args,[]);trace.push('readCiAgents116');
  return transform({head:current,accepted_commit_sha:accepted,current:proof,accepted:proof});
}});
const withReader=(reader,base=env)=>({...base,CI_REVIEW_READER:reader});
const noFallback=()=>assert.fail('public fallback forbidden');
test('no policy or exact operation mismatch means no fetch',async()=>{
  for(const candidate of [{},{CI_DEP_015_GITHUB_POLICY:{...policy,operation_id:'other'}},{CI_DEP_015_GITHUB_POLICY:{...policy,approval_state:'required'}}]) {
    assert.equal(isGithubReadbackAuthorized(task,candidate),false);
    assert.equal(await runGithubReadback(task,candidate,()=>assert.fail('unauthorized fetch')),task);
  }
});
test('one actual source observation does not complete other nodes',async()=>{
  const trace=[];const r=await runGithubReadback(task,withReader(good(trace)),noFallback,now);
  assert.equal(trace.length,1);assert.equal(r.id,task.id);assert.equal(r.status,'BLOCKED');
  assert.equal(r.result.github_source_observation.state,'verified_current');
  assert.equal(r.result.github_source_observation.blob_sha,blob);assert.equal(r.result.github_source_observation.content_sha256,sha256);
  assert.equal(r.result.github_source_observation.delivery_ack,false);assert.equal(r.result.github_source_observation.node_application_ack,false);
  assert.equal(r.result.acceptance_verified,false);assert.deepEqual(r.branches,task.branches);
});
test('blob SHA or SHA256 mismatch is fail-closed',async()=>{
  for(const p of [{...policy,blob_sha:'d'.repeat(40)},{...policy,content_sha256:'e'.repeat(64)}]){
    const r=await runGithubReadback(task,withReader(good(),{CI_DEP_015_GITHUB_POLICY:p}),noFallback,now);
    assert.equal(r.result.github_source_observation.state,'unavailable_or_mismatch');
    assert.equal(r.result.github_source_observation.reason,'github_revision_mismatch');
  }
});
test('content tampering fails even with a claimed matching blob',async()=>{
  const r=await runGithubReadback(task,withReader(good([],o=>({...o,current:{...proof,content_sha256:'e'.repeat(64)}}))),noFallback,now);
  assert.equal(r.result.github_source_observation.reason,'github_revision_mismatch');
});
test('accepted immutable ref and observed ref must both match',async()=>{
  const r=await runGithubReadback(task,withReader(good([],o=>({...o,accepted:{...proof,blob_sha:'d'.repeat(40)}}))),noFallback,now);
  assert.equal(r.result.github_source_observation.state,'unavailable_or_mismatch');
});
test('rate limit is blocked, incidents deduplicate and recover with new read-back',async()=>{
  const failure={readCiAgents116:async()=>{throw Error('reader_rate_limited')}};
  const a=await runGithubReadback(task,withReader(failure),noFallback,now);
  const b=await runGithubReadback(a,withReader(failure),noFallback,now+1000);
  assert.equal(b.result.github_source_observation.incident.first_seen,a.result.github_source_observation.incident.first_seen);
  assert.equal(b.result.github_source_observation.reason,'reader_rate_limited');
  const c=await runGithubReadback(b,withReader(good()),noFallback,now+2000);
  assert.equal(c.result.github_source_observation.incident.state,'closed');assert.equal(c.status,'BLOCKED');
});
test('stale observation or removed authorization never remains current',async()=>{
  const r=await runGithubReadback(task,withReader(good()),noFallback,now);
  assert.equal(projectGithubReadback(r,env,now+3599999).result.github_source_observation.state,'verified_current');
  assert.equal(projectGithubReadback(r,env,now+3600000).result.github_source_observation.state,'no_current_telemetry');
  assert.equal(projectGithubReadback(r,{},now+100).result.github_source_observation.state,'no_current_telemetry');
});
test('private process POST runs only exact authorized operation and persists same record; GET performs no fetch',async()=>{
  const db=new DatabaseSync(':memory:');
  const storage={sql:{exec(q,...args){const st=db.prepare(q);if(/^\s*SELECT/i.test(q)){const rs=st.all(...args);return {toArray:()=>rs,one:()=>rs[0],[Symbol.iterator]:()=>rs[Symbol.iterator]()};}st.run(...args);return {};}},setAlarm:async()=>{}};
  storage.sql.exec('CREATE TABLE processes (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, task TEXT, expires INTEGER)');
  storage.sql.exec('INSERT INTO processes VALUES (?,?,?,?,?)',task.id,task.signalId,'fixture',JSON.stringify(task),now+86400000);
  const original=globalThis.fetch, trace=[];globalThis.fetch=noFallback;const actual=withReader(good(trace));
  try{
    const path='https://fixture.invalid/ci/task/'+task.id;
    let res=await handleProcesses(new Request(path),storage,actual);assert.equal((await res.json()).task.verification.method,'safe_stub');assert.equal(trace.length,0);
    res=await handleProcesses(new Request(path+'/run',{method:'POST'}),storage,actual);const t=(await res.json()).task;
    assert.equal(t.result.github_source_observation.state,'verified_current');assert.equal(t.status,'BLOCKED');assert.equal(trace.length,1);
    res=await handleProcesses(new Request(path),storage,actual);assert.equal((await res.json()).task.result.github_source_observation.state,'verified_current');
    assert.equal(trace.length,1);assert.equal(db.prepare('SELECT count(*) AS n FROM processes').get().n,1);
  }finally{globalThis.fetch=original;db.close();}
});
test('signal replay projects freshness and removed policy without modifying stored evidence',async()=>{
  const db=new DatabaseSync(':memory:');
  const storage={sql:{exec(q,...args){const st=db.prepare(q);if(/^\s*SELECT/i.test(q)){const rs=st.all(...args);return {toArray:()=>rs,one:()=>rs[0],[Symbol.iterator]:()=>rs[Symbol.iterator]()};}st.run(...args);return {};}},setAlarm:async()=>{}};
  const signal={signalId:task.signalId};
  const input=createHash('sha256').update(JSON.stringify(signal)).digest('hex');
  const fresh=await runGithubReadback(task,withReader(good()),noFallback,Date.now());
  const stale=await runGithubReadback(task,withReader(good()),noFallback,Date.now()-3600001);
  storage.sql.exec('CREATE TABLE processes (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, task TEXT, expires INTEGER)');
  const replay=async(t,e)=>{
    storage.sql.exec('INSERT OR REPLACE INTO processes VALUES (?,?,?,?,?)',task.id,task.signalId,input,JSON.stringify(t),Date.now()+86400000);
    const response=await handleProcesses(new Request('https://fixture.invalid/ci/signal',{method:'POST',body:JSON.stringify(signal)}),storage,e);
    const result=await response.json();
    assert.equal(response.status,200);assert.equal(result.replayed,true);
    assert.deepEqual(JSON.parse(db.prepare('SELECT task FROM processes').get().task),t);
    return result.task.result.github_source_observation.state;
  };
  try{
    assert.equal(await replay(fresh,env),'verified_current');
    assert.equal(await replay(stale,env),'no_current_telemetry');
    assert.equal(await replay(fresh,{}),'no_current_telemetry');
  }finally{db.close();}
});

