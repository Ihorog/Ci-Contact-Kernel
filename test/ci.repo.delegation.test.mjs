import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createSign,generateKeyPairSync,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Script} from 'node:vm';
import {prepareRepositoryChallenge,verifyRepositoryDelegation,recordRepositoryDelegation,repositoryEffectiveTask,claimRepositoryDelegation} from '../src/ciRepoDelegation.mjs';
import {handleProcesses} from '../src/ciProcesses.mjs';
import {repositoryApprovalPage} from '../src/ciRepositoryApprovalPage.mjs';

const rpID='ciplus.cimeika.com.ua',origin='https://'+rpID;
const task={id:'test-task-001',updatedAt:'2026-12-23T00:00:00.000Z',status:'BLOCKED',classification:'repo_action',permissionLevel:'L3_REPO_WRITE',permissionDecision:'BLOCKED: Missing explicit repository delegation.',approvalState:'required',requestedAction:'prepare_existing_repository_patch',executionCenter:'repo',payload:{target:'owner/example',sourceRef:'owner/example@'+'a'.repeat(40),evidence:{patchSha256:'b'.repeat(64)},constraints:['No merge or deploy']}};
function identity(){
  const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const jwk=keys.publicKey.export({format:'jwk'});
  // COSE EC2 P-256 ES256 key, encoded as a CBOR map for the test authenticator.
  const publicKey=Buffer.concat([Buffer.from('a5010203262001215820','hex'),Buffer.from(jwk.x,'base64url'),Buffer.from('225820','hex'),Buffer.from(jwk.y,'base64url')]).toString('base64url');
  const credential={id:randomBytes(32).toString('base64url'),publicKey,counter:0,rpID,origin};
  return {keys,credential,env:{CI_AUTH_GATEWAY_OWNER_PASSKEY:JSON.stringify(credential)}};
}
const owner=identity();
const challengeFor=async(t=task,env=owner.env)=> {
  const result=await prepareRepositoryChallenge(t,env);
  assert.equal(result.ok,true);return result.challenge;
};
function sign(challenge,{who=owner,flags=5,counter=1,clientOrigin=origin,clientChallenge=challenge.options.challenge,clientType='webauthn.get',clientRpID=rpID,crossOrigin=false,credentialId=who.credential.id}={}){
  const clientData=Buffer.from(JSON.stringify({type:clientType,challenge:clientChallenge,origin:clientOrigin,crossOrigin}));
  const authData=Buffer.alloc(37);createHash('sha256').update(clientRpID).digest().copy(authData);authData[32]=flags;authData.writeUInt32BE(counter,33);
  const signature=createSign('SHA256').update(Buffer.concat([authData,createHash('sha256').update(clientData).digest()])).sign(who.keys.privateKey);
  return {id:credentialId,rawId:credentialId,type:'public-key',response:{clientDataJSON:clientData.toString('base64url'),authenticatorData:authData.toString('base64url'),signature:signature.toString('base64url'),userHandle:null},clientExtensionResults:{}};
}
test('fresh challenge binds exactly one existing task and pins the independent credential',async()=>{
  const r=await prepareRepositoryChallenge(task,owner.env);
  assert.equal(r.review.target,task.payload.target);assert.equal(r.review.merge,false);assert.equal(r.review.deploy,false);
  assert.equal(r.challenge.options.userVerification,'required');assert.equal(r.challenge.options.rpId,rpID);
  assert.equal(r.challenge.options.allowCredentials[0].id,owner.credential.id);
  assert.notEqual((await challengeFor()).options.challenge,r.challenge.options.challenge);
});
test('real signed ES256 assertion produces a grant, never execution',async()=>{
  const c=await challengeFor();const assertion=sign(c);
  const decision=await verifyRepositoryDelegation(assertion,task,owner.env,c,0);
  assert.equal(decision.ok,true);assert.equal(decision.counter,1);assert.equal(decision.grant.uses,0);
  const updated=recordRepositoryDelegation(task,decision.grant);
  assert.equal(updated.status,'BLOCKED');assert.equal(updated.verification.method,'executor_unclaimed');
  assert.equal(updated.approvalState,'approved');assert.ok(!JSON.stringify(updated).includes(assertion.response.signature));
});
for(const [name,opts] of [
  ['wrong origin',{clientOrigin:'https://evil.invalid'}],['wrong RP',{clientRpID:'evil.invalid'}],
  ['wrong challenge',{clientChallenge:'YXNkZg'}],['wrong type',{clientType:'webauthn.create'}],
  ['missing user verification',{flags:1}],['missing user presence',{flags:4}],
  ['cross origin iframe',{crossOrigin:true}],['unknown credential',{who:identity()}],
  ['forged signature',{who:identity(),credentialId:owner.credential.id}],
]){
  test('denies '+name,async()=>{const c=await challengeFor();assert.equal((await verifyRepositoryDelegation(sign(c,opts),task,owner.env,c,0)).ok,false)});
}
for(const [name,change] of [
  ['changed task id',t=>({...t,id:'different'})],
  ['changed source',t=>({...t,payload:{...t.payload,sourceRef:'owner/example@'+'c'.repeat(40)}})],
  ['changed patch',t=>({...t,payload:{...t.payload,evidence:{patchSha256:'c'.repeat(64)}}})],
  ['changed repository',t=>({...t,payload:{...t.payload,target:'owner/other',sourceRef:'owner/other@'+'a'.repeat(40)}})],
  ['changed scope',t=>({...t,permissionLevel:'L5_DEPLOY_OR_DEVICE_ACTION'})],
  ['changed action',t=>({...t,requestedAction:'delete_repository'})],
  ['changed constraints',t=>({...t,payload:{...t.payload,constraints:['merge allowed']}})],
  ['separate risk denial',t=>({...t,permissionDecision:'BLOCKED: Risk denied.'})],
]){
  test('denies '+name,async()=>{const c=await challengeFor();assert.equal((await verifyRepositoryDelegation(sign(c),change(task),owner.env,c,0)).ok,false)});
}
test('no trusted enrollment or caller override can grant access',async()=>{
  assert.equal((await prepareRepositoryChallenge(task,{})).status,503);
  const c=await challengeFor();
  assert.equal((await verifyRepositoryDelegation({permissions:{repoWrite:true}},task,owner.env,c,0)).ok,false);
  assert.equal((await verifyRepositoryDelegation(sign(c),task,identity().env,c,0)).ok,false);
});
test('expired challenge and repeated authenticator counter fail closed',async()=>{
  const c=await challengeFor();
  assert.equal((await verifyRepositoryDelegation(sign(c),task,owner.env,c,0,c.expiresAt)).ok,false);
  assert.equal((await verifyRepositoryDelegation(sign(c),task,owner.env,c,1)).ok,false);
});
function store(){
  const db=new DatabaseSync(':memory:');
  return {db,sql:{exec(query,...params){const stmt=db.prepare(query);if(/^SELECT/i.test(query)){const rows=stmt.all(...params);return {toArray:()=>rows,one:()=>rows[0],[Symbol.iterator]:()=>rows[Symbol.iterator]()}}stmt.run(...params);return {toArray:()=>[]}}},setAlarm:async()=>{}};
}
const req=(path,body)=>new Request('https://ci.internal'+path,body===undefined?{}:{method:'POST',body:JSON.stringify(body)});
async function seededStore(){const s=store();await handleProcesses(req('/ci/tasks'),s,owner.env);s.sql.exec('INSERT INTO processes VALUES (?, ?, ?, ?, ?)',task.id,'test-replay','test-input',JSON.stringify(task),Date.now()+86400000);return s}
async function post(s,path,body={},env=owner.env){return handleProcesses(req('/ci/owner/task-delegation/'+path,{task_id:task.id,...body}),s,env)}
test('durable challenge lifecycle, authentic counter, one grant and one lease',async()=>{
  const s=await seededStore();
  try{
    const a=await post(s,'challenge');assert.equal(a.status,200);const first=await a.json();
    const repeated=await (await post(s,'challenge')).json();assert.equal(repeated.challengeId,first.challengeId);
    const assertion=sign({options:first.publicKey});
    const missing=await post(s,'verify',{challenge_id:'wrong',assertion});assert.equal(missing.status,409);
    const approved=await post(s,'verify',{challenge_id:first.challengeId,assertion});assert.equal(approved.status,202);
    const {task:updated}=await approved.json();assert.equal(updated.approvalState,'approved');assert.equal(updated.status,'BLOCKED');
    assert.equal((await post(s,'verify',{challenge_id:first.challengeId,assertion})).status,409);
    const row=s.sql.exec('SELECT task FROM processes WHERE id = ?',task.id).one();assert.ok(!row.task.includes(assertion.response.signature));
    const legacy=await handleProcesses(req('/ci/task/'+task.id+'/run',{permissions:{repoWrite:true}}),s,owner.env);
    assert.equal((await legacy.json()).task.verification.method,'executor_unclaimed');
    const claimed=await (await handleProcesses(req('/ci/owner/task/'+task.id+'/claim',{}),s,owner.env)).json();
    assert.deepEqual(claimed.claim,{created:true,replayed:false});assert.equal(claimed.task.status,'PENDING');assert.equal(claimed.task.lease.fencingToken,1);
    const again=await (await handleProcesses(req('/ci/owner/task/'+task.id+'/claim',{}),s,owner.env)).json();
    assert.deepEqual(again.claim,{created:false,replayed:true});assert.equal(again.task.lease.id,claimed.task.lease.id);
    assert.equal(repositoryEffectiveTask(claimed.task,claimed.task.lease.expiresAt).delegation.state,'RECONCILIATION_REQUIRED');
  }finally{s.db.close()}
});
test('a failed attempt consumes the challenge, not the permission',async()=>{
  const s=await seededStore();
  try{
    const a=await (await post(s,'challenge')).json();const assertion=sign({options:a.publicKey},{flags:1});
    assert.equal((await post(s,'verify',{challenge_id:a.challengeId,assertion})).status,403);
    assert.equal((await post(s,'verify',{challenge_id:a.challengeId,assertion})).status,409);
    const b=await (await post(s,'challenge')).json();assert.notEqual(b.challengeId,a.challengeId);
    assert.equal((await post(s,'verify',{challenge_id:b.challengeId,assertion:sign({options:b.publicKey})})).status,202);
  }finally{s.db.close()}
});
test('mutated granted operation rejected; lease is not completion',async()=>{
  const c=await challengeFor();const d=await verifyRepositoryDelegation(sign(c),task,owner.env,c,0);
  const approved=recordRepositoryDelegation(task,d.grant);
  assert.equal((await claimRepositoryDelegation({...approved,payload:{...approved.payload,target:'owner/other'}})).lease,undefined);
  const claimed=await claimRepositoryDelegation(approved);assert.equal(claimed.verification.status,'pending');
  assert.equal((await claimRepositoryDelegation(claimed)).lease.id,claimed.lease.id);
});
test('private UI has restrictive CSP and parseable browser code, no registration or provider write',async()=>{
  const r=repositoryApprovalPage();const html=await r.text();
  assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.match(r.headers.get('cache-control'),/no-store/);
  new Script(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]);
  assert.match(html,/navigator.credentials.get/);assert.doesNotMatch(html,/navigator.credentials.create/);
});
