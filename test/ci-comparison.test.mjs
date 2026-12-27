import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { execute, COMPARE } from '../supabase/functions/_shared/ci-task.mjs';
import { handleProcesses } from '../src/ciProcesses.mjs';
import { compareInstructions } from '../src/ciInstructionGithub.mjs';
import core from '../src/ciMcpCore.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const signal = { type: 'task', requestedAction: COMPARE, signalId: 'pr132-instructions-v1' };
const approved = {
  action: COMPARE, approval_state: 'approved', approval_ref: 'pr-132-read-only',
  signal_id: signal.signalId, revision: '1.16',
  accepted_commit_sha: '7a9709001cbf70d87d616224ed94ab131ef89752',
  blob_sha: '80a3538c67a0eaf04d99aeb99a1aee7e4e6cdeef',
  content_sha256: 'def56e17cc639c1db93225d9ca70c82905ca594b999d94903b6b205e76562870',
};

test('comparison rejects client authority, conflicting actions and proof overrides', async () => {
  const task = execute(signal);
  assert.equal(task.status, 'PENDING');
  for (const field of [{ classification:'fact' }, { command:'deploy' }, { action:'repo_action' },
    { permissions:{repoWrite:true} }, { receipt:{} }, { url:'https://example.invalid' },
    { requiredVerifiers:['result_outcome'] }, {completionPolicy:'any_verifier'}]) {
    assert.equal(execute({...signal, ...field}).status, 'BLOCKED');
  }
  let calls = 0;
  for (const policy of [null, {}, {...approved, base_sha:'a'.repeat(40), signal_id:'wrong'},
    {...approved, base_sha:'a'.repeat(40), approval_state:'pending'}]) {
    const result = await compareInstructions(task, {CI_INSTRUCTION_COMPARISON:policy}, () => { calls++; });
    assert.equal(result.status, 'BLOCKED');
    assert.deepEqual(result.verificationResults, []);
  }
  assert.equal(calls, 0);
});

test('a provider failure or wrong bytes cannot produce a receipt', async () => {
  const env = {CI_INSTRUCTION_COMPARISON:{...approved,base_sha:'a'.repeat(40)}};
  for (const reply of [new Response('', {status:403}), Response.json({path:'AGENTS.md',type:'file',
    encoding:'base64',sha:approved.blob_sha,size:1,content:'YQ=='})]) {
    const t = await compareInstructions(execute(signal), env, async () => reply);
    assert.equal(t.status,'BLOCKED');
    assert.deepEqual(t.verificationResults,[]);
  }
});

// Run the actual MCP handlers with isolated SQLite and a process-only bearer.
// No deployed Worker, production database, GitHub token or user session is used.
async function runComparison(base) {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: { exec(query, ...args) {
      const statement = db.prepare(query);
      if (!/^SELECT/i.test(query)) return statement.run(...args);
      const rows = statement.all(...args);
      return { one: () => rows[0], toArray: () => rows };
    }},
    async setAlarm() {}, // This database lives only for the duration of this process.
  };
  const env = { CI_MCP_WRITE_ENABLED:'true', CI_MCP_TOKEN:randomUUID(),
    CI_INSTRUCTION_COMPARISON:{ ...approved, base_sha:base } };
  async function tool(name,args) {
    const {response} = await core.handleCiMcpMessage({
      message: {jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},
      headers: {authorization:'Bearer ' + env.CI_MCP_TOKEN}, env, baseUrl:'https://pr.invalid',
      fetchImpl: (url,init) => handleProcesses(new Request(url,init),storage,env),
    });
    assert.equal(response.result?.isError,false);
    return response.result.structuredContent;
  }
  try {
    const {task} = await tool('ci_resolve',{signal});
    assert.equal(task.status,'PENDING');
    const args = {task_id:task.id};
    const result = (await tool('ci_execute',args)).task;
    assert.equal(result.status,'COMPLETED',result.result.reason);
    const verified = await tool('ci_verify',args);
    assert.equal(verified.task_id, task.id);
    assert.equal(verified.verification.status,'verified');
    assert.equal(verified.verificationResults.length,1);
    const [receipt] = verified.verificationResults;
    assert.equal(receipt.status,'pass');
    assert.equal(receipt.evidence.task_id, task.id);
    assert.equal(receipt.evidence.base.commit, base);
    assert.equal(receipt.evidence.accepted.content_sha256, approved.content_sha256);
    assert.deepEqual((await tool('ci_state',args)).task,result);
    assert.deepEqual((await tool('ci_execute',args)).task,result);
    assert.equal((await tool('ci_resolve',{signal})).replayed,true);
    return receipt;
  } finally { db.close(); }
}

if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'pull_request' &&
    process.env.GITHUB_REPOSITORY === 'Ihorog/Ci-Contact-Kernel' &&
    process.env.GITHUB_HEAD_REF === 'ci-route-contract-dedup-20261223') {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
  if (event.number === 132) test('PR 132: compare actual GitHub AGENTS.md revisions through Ci MCP', async () => {
    const base = event.pull_request.base.sha;
    assert.equal(event.pull_request.base.ref,'main');
    assert.match(base,/^[0-9a-f]{40}$/);
    const receipt = await runComparison(base);
    const checkout = execFileSync('git',['show',base + ':AGENTS.md']);
    assert.equal(receipt.evidence.base.content_sha256,sha256(checkout));
    assert.equal(receipt.evidence.identical,sha256(checkout) === approved.content_sha256);
    console.log('CI_INSTRUCTION_RECEIPT ' + JSON.stringify({head:event.pull_request.head.sha, ...receipt}));
  });
}

test('Worker, queue, webhook and Ci Point inputs retain their permission boundaries', () => {
  const actions = {repo:'repo_action',deploy:'deploy_action',service:'service_action',device:'device_action',approve:'human_action'};
  for (const [action, classification] of Object.entries(actions)) {
    const t = execute({type:'task',action},'task');
    assert.equal(t.classification,classification);
    assert.equal(t.status,'BLOCKED');
    assert.match(t.permissionDecision,/^BLOCKED:/);
    assert.equal(execute({type:'task',action,source:'task'},'signal').classification,'unknown');
    for (const alternative of Object.keys(actions)) {
      const route = execute({type:'task',classification,action:alternative},'task');
      assert.equal(route.classification, alternative === action ? classification : 'unknown');
    }
  }
  for (const queue of [true,false,null,1,'true',[],{}]) {
    assert.equal(execute({queue,type:'event'},'task').status, typeof queue === 'boolean' ? 'COMPLETED' : 'BLOCKED');
  }
  const hook = {type:'webhook',message:'event',context:{}};
  assert.equal(execute(hook,'ciopen.webhook').status,'COMPLETED');
  assert.equal(execute({...hook,context:{action:'deploy'}},'ciopen.webhook').status,'BLOCKED');
  assert.equal(execute({...hook,source:'ciopen.webhook'},'signal').status,'BLOCKED');
  assert.equal(execute({message:'Запам’ятай папір'}).classification,'memory');
  assert.equal(execute({message:'виклич АПІ.'}).classification,'service_action');
  assert.equal(execute({classification:'event',requestedAction:'deploy'}).status,'BLOCKED');
});
