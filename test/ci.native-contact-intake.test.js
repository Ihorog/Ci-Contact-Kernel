'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {MemoryStore}=require('../src/memoryStore');
const {ControlPlaneRegistry}=require('../src/ci/registry');
const {createNativeContactIntake}=require('../src/ci/nativeContactIntake');
const now=Date.parse('2026-12-09T00:00:00.000Z');
const until='2026-12-10T00:00:00.000Z';
const ports=[{id:'CI.IMAGE',contractVersion:'1'}];
const grant={operatorId:'native.alpha',provider:'alpha',contactId:'alpha.contact',allowRegistration:true,validUntil:until,taskId:'task-1',signalId:'signal-1',memoryId:1,ports,transportRefs:['native.route'],returnRefs:['ci.return'],resourceRefs:['resource.ref'],evidenceRefs:['memory:1']};
const body={oauthClientId:'client-alpha',oauthExpiresAt:Date.parse(until)/1000,request:{taskId:'task-1',signalId:'signal-1',memoryId:1,declaration:{operatorId:grant.operatorId,contactId:grant.contactId,manifestVersion:'1',ports,transportRef:'native.route',returnRef:'ci.return',resourceRef:'resource.ref',evidenceRef:'memory:1',expiresAt:until}}};
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ci-native-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'memory.jsonl');
  const env={CI_NATIVE_CONTACT_ENABLED:'true',CI_NATIVE_CONTACT_BINDINGS:JSON.stringify({'client-alpha':grant})};
  const task={id:'task-1',signalId:'signal-1',status:'BLOCKED'};
  function make() { const registry=new ControlPlaneRegistry(); const memoryStore=new MemoryStore(file);
    return {registry,memoryStore,admit:createNativeContactIntake({orchestrator:{getTask:id=>id===task.id?task:null,memoryStore},registry,env})}; }
  return {env,task,make};
}
test('native intake persists a private inactive candidate, repeats as NO-OP and restores on demand',t=>{
  const {make,task}=setup(t); const a=make(); const first=a.admit(body,now);
  assert.equal(first.status,201); assert.equal(first.body.eligible,false); assert.equal(first.body.taskId,task.id);
  assert.equal(task.status,'BLOCKED'); assert.deepEqual(a.memoryStore.recent(),[]);
  const b=make(); const again=b.admit(body,now); assert.equal(again.status,200); assert.equal(again.body.changed,false);
  assert.equal(again.body.contactId,first.body.contactId); assert.equal(b.registry.get(first.body.contactId).desired_status,'inactive');
  assert.deepEqual(b.registry.get(first.body.contactId).permissions,[]);
});
test('scope alone, mismatched task, manifest privileges, and expired proof cannot register',t=>{
  const {make,env,task}=setup(t); const a=make();
  assert.equal(a.admit({...body,oauthClientId:'unbound'},now).status,403);
  assert.equal(a.admit({...body,oauthExpiresAt:now/1000},now).status,400);
  assert.equal(a.admit({...body,request:{...body.request,taskId:'another'}},now).status,403);
  assert.equal(a.admit({...body,request:{...body.request,memoryId:2}},now).status,403);
  assert.equal(a.admit({...body,request:{...body.request,declaration:{...body.request.declaration,permissions:['admin']}}},now).status,400);
  task.signalId='different'; assert.equal(a.admit(body,now).status,409);
  task.signalId='signal-1'; env.CI_NATIVE_CONTACT_ENABLED='false'; assert.equal(a.admit(body,now).status,503);
  assert.equal(a.registry.list().length,0);
});
test('journal failure cannot produce a candidate receipt or mutate runtime registry',t=>{
  const {make}=setup(t); const a=make(); a.memoryStore.append=()=>{throw Error('disk failure')};
  assert.equal(a.admit(body,now).status,503); assert.equal(a.registry.list().length,0);
});
test('receipt is pinned to original operation even when server grants change',t=>{
  const {make,env,task}=setup(t); const a=make();
  assert.equal(a.admit(body,now).status,201);
  task.signalId='signal-2'; env.CI_NATIVE_CONTACT_BINDINGS=JSON.stringify({'client-alpha':{...grant,signalId:'signal-2'}});
  const result=a.admit({...body,request:{...body.request,signalId:'signal-2'}},now);
  assert.equal(result.status,409); assert.equal(a.registry.list().length,1);
});

test('Ci Link mixer requires both the manifest and a separate bound operation', t => {
  const { declaration } = require('../config/ci-link.manifest.json');
  const { env, make } = setup(t);
  const candidate = {
    ...body,
    request: { ...body.request, declaration: { ...declaration, evidenceRef: 'memory:1', expiresAt: until } },
  };
  const runtime = make();
  assert.equal(runtime.admit(candidate, now).status, 403);
  env.CI_NATIVE_CONTACT_BINDINGS = JSON.stringify({ 'client-alpha': {
    ...grant, operatorId: declaration.operatorId, contactId: declaration.contactId,
    ports: declaration.ports, transportRefs: [declaration.transportRef, 'other'],
    resourceRefs: [declaration.resourceRef], returnRefs: [declaration.returnRef],
  } });
  const changed = structuredClone(candidate);
  changed.request.declaration.transportRef = 'other';
  assert.equal(runtime.admit(changed, now).body.error, 'ci_link_manifest_mismatch');
  const outcome = runtime.admit(candidate, now);
  assert.equal(outcome.status, 201);
  assert.equal(outcome.body.eligible, false);
  assert.equal(make().admit(candidate, now).body.changed, false);
});
