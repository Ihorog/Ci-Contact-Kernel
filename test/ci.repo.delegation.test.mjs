import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  repositoryTaskRevision, verifyRepositoryDelegation,
  recordRepositoryDelegation, expireRepositoryDelegation, claimRepositoryDelegation, repositoryEffectiveTask,
} from '../src/ciRepoDelegation.mjs';
import { handleProcesses } from '../src/ciProcesses.mjs';

const task = {
  id: 'test-task-001', updatedAt: '2026-12-23T00:00:00.000Z',
  status: 'BLOCKED', classification: 'repo_action', permissionLevel: 'L3_REPO_WRITE',
  permissionDecision: 'BLOCKED: Missing explicit repository delegation.',
  approvalState: 'required', requestedAction: 'prepare_existing_repository_patch',
  executionCenter: 'repo',
  payload: {
    target: 'owner/example', sourceRef: 'owner/example@' + 'a'.repeat(40),
    evidence: { patchSha256: 'b'.repeat(64) },
    constraints: ['No merge or deploy'],
  },
};
let keyPair, env;
const now = 1797984000000;
before(() => {
  keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  env = {
    CI_AUTH_GATEWAY_ISSUER: 'https://authority.example.invalid',
    CI_AUTH_GATEWAY_OWNER_SUBJECT: 'verified-owner-subject',
    CI_AUTH_GATEWAY_PUBLIC_JWK: JSON.stringify({
      ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256',
    }),
  };
});

async function sign(overrides = {}, targetTask = task, at = now, otherKey = keyPair) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
  const claims = {
    iss: env.CI_AUTH_GATEWAY_ISSUER, sub: env.CI_AUTH_GATEWAY_OWNER_SUBJECT,
    aud: 'ci+repo-delegation', kind: 'ci.owner.repo-delegation',
    authenticator: 'webauthn-uv', user_verified: true,
    scope: 'L3_REPO_WRITE', executor: 'ci.repo.node', handoff: 'private-mcp-owner-review', max_uses: 1,
    jti: 'independently-issued-id-001',
    iat: Math.floor(at / 1000), exp: Math.floor(at / 1000) + 120,
    task_id: targetTask.id, task_revision: await repositoryTaskRevision(targetTask),
    target: targetTask.payload.target, source_ref: targetTask.payload.sourceRef,
    action: targetTask.requestedAction, patch_sha256: targetTask.payload.evidence.patchSha256,
    merge: false, deploy: false, ...overrides,
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input = header + '.' + body;
  const signature = createSign('RSA-SHA256').update(input).sign(otherKey.privateKey).toString('base64url');
  return input + '.' + signature;
}

test('valid independently signed grant is bound to the task and never completes execution', async () => {
  const assertion = await sign();
  const decision = await verifyRepositoryDelegation(assertion, task, env, now);
  assert.equal(decision.ok, true);
  assert.equal(decision.grant.uses, 0);
  assert.equal(decision.grant.maxUses, 1);
  assert.equal(decision.grant.target, task.payload.target);
  assert.match(decision.grant.assertionDigest, /^[a-f0-9]{64}$/);
  const updated = recordRepositoryDelegation(task, decision.grant, now);
  assert.equal(updated.status, 'BLOCKED');
  assert.equal(updated.verification.method, 'executor_unclaimed');
  assert.equal(updated.approvalState, 'approved');
  assert.ok(!JSON.stringify(updated).includes(assertion));
});

for (const [name, override] of [
  ['wrong task', { task_id: 'different-task' }],
  ['wrong revision', { task_revision: 'wrong' }],
  ['wrong repository', { target: 'owner/another' }],
  ['wrong source revision', { source_ref: 'owner/example@' + 'c'.repeat(40) }],
  ['wrong patch hash', { patch_sha256: 'c'.repeat(64) }],
  ['wrong action', { action: 'delete_repository' }],
  ['merge request', { merge: true }],
  ['deployment request', { deploy: true }],
  ['wrong permission', { scope: 'L5_DEPLOY_OR_DEVICE_ACTION' }],
  ['wrong executor', { executor: 'untrusted' }],
  ['wrong handoff', { handoff: 'public' }],
  ['multi-use grant', { max_uses: 2 }],
  ['missing strong auth', { user_verified: false }],
  ['wrong authenticator', { authenticator: 'password' }],
  ['wrong owner', { sub: 'another-owner' }],
  ['wrong audience', { aud: 'another-service' }],
  ['wrong issuer', { iss: 'https://other.invalid' }],
  ['not yet valid', { nbf: Math.floor(now / 1000) + 30 }],
  ['expired', { exp: Math.floor(now / 1000) - 1 }],
  ['excessive lifetime', { exp: Math.floor(now / 1000) + 301 }],
]) {
  test('fails closed: ' + name, async () => {
    assert.equal((await verifyRepositoryDelegation(await sign(override), task, env, now)).ok, false);
  });
}

test('missing server trust cannot grant authority', async () => {
  const decision = await verifyRepositoryDelegation(await sign(), task, {}, now);
  assert.deepEqual(decision, { ok: false, error: 'delegation_trust_unavailable', status: 503 });
});

test('forged signature and caller-provided permissions do not grant authority', async () => {
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal((await verifyRepositoryDelegation(await sign({}, task, now, other), task, env, now)).ok, false);
  assert.equal((await verifyRepositoryDelegation({ permissions: { repoWrite: true } }, task, env, now)).ok, false);
});

test('grant cannot be reused; expiry returns to a deterministic blocked state', async () => {
  const assertion = await sign();
  const { grant } = await verifyRepositoryDelegation(assertion, task, env, now);
  const updated = recordRepositoryDelegation(task, grant, now);
  assert.equal((await verifyRepositoryDelegation(assertion, updated, env, now)).ok, false);
  const expired = expireRepositoryDelegation(updated, grant.expiresAt + 1);
  assert.equal(expired.approvalState, 'required');
  assert.equal(expired.delegation.state, 'EXPIRED');
  assert.equal(expired.status, 'BLOCKED');
  assert.deepEqual(expired, expireRepositoryDelegation(updated, grant.expiresAt + 2000));
  assert.equal((await verifyRepositoryDelegation(assertion, expired, env, grant.expiresAt + 1)).ok, false);
  const newProof = await sign({jti:'new-independent-grant-001'}, expired, grant.expiresAt + 1);
  assert.equal((await verifyRepositoryDelegation(newProof, expired, env, grant.expiresAt + 1)).ok, true);
});

test('cannot override a separate risk denial', async () => {
  const denied = { ...task, permissionDecision: 'BLOCKED: Risk denied.' };
  assert.equal((await verifyRepositoryDelegation(await sign({}, denied), denied, env, now)).ok, false);
});

function store() {
  const db = new DatabaseSync(':memory:');
  return { db, sql: { exec(query, ...params) {
    const stmt = db.prepare(query);
    if (/^SELECT/i.test(query)) {
      const rows = stmt.all(...params);
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
    }
    stmt.run(...params);
    return { toArray: () => [] };
  } }, setAlarm: async () => {} };
}
const request = (path, body) => new Request('https://ci.internal' + path, body === undefined ? {} : {
  method: 'POST', body: JSON.stringify(body),
});

test('durable route preserves grant, strips raw assertion, and run never simulates execution', async () => {
  const storage = store();
  try {
    await handleProcesses(request('/ci/tasks'), storage, env);
    storage.sql.exec('INSERT INTO processes VALUES (?, ?, ?, ?, ?)',
      task.id, 'test-replay', 'test-input', JSON.stringify(task), Date.now() + 86400000);
    const baseline = await handleProcesses(request('/ci/task/' + task.id + '/run', {
      permissions: { repoWrite: true },
    }), storage, env);
    assert.equal((await baseline.json()).task.approvalState, 'required');
    const assertion = await sign({}, task, Date.now());
    const invalid = await handleProcesses(request('/ci/owner/task-delegation', {
      task_id: task.id, assertion: 'invalid',
    }), storage, env);
    assert.equal(invalid.status, 403);
    const missingTrust = await handleProcesses(request('/ci/owner/task-delegation', {
      task_id: task.id, assertion,
    }), storage, {});
    assert.equal(missingTrust.status, 503);
    const approved = await handleProcesses(request('/ci/owner/task-delegation', {
      task_id: task.id, assertion,
    }), storage, env);
    assert.equal(approved.status, 202);
    const { task: persisted } = await approved.json();
    assert.equal(persisted.approvalState, 'approved');
    const row = storage.sql.exec('SELECT task FROM processes WHERE id = ?', task.id).one();
    assert.ok(!row.task.includes(assertion));
    const retry = await handleProcesses(request('/ci/owner/task-delegation', {
      task_id: task.id, assertion,
    }), storage, env);
    assert.equal(retry.status, 409);
    const run = await handleProcesses(request('/ci/task/' + task.id + '/run', {}), storage, env);
    assert.equal((await run.json()).task.verification.method, 'executor_unclaimed');
    assert.equal(JSON.parse(row.task).status, 'BLOCKED');
    const ownerClaim = await handleProcesses(request('/ci/owner/task/' + task.id + '/claim', {}), storage, env);
    const {task: claimed, claim} = await ownerClaim.json();
    assert.deepEqual(claim, {created: true, replayed: false});
    assert.equal(claimed.delegation.state, 'CLAIMED');
    assert.equal(claimed.delegation.uses, 1);
    assert.equal(claimed.status, 'PENDING');
    assert.equal(claimed.verification.status, 'pending');
    assert.equal(claimed.lease.fencingToken, 1);
    const replay = await handleProcesses(request('/ci/owner/task/' + task.id + '/claim', {}), storage, env);
    const repeated = await replay.json();
    assert.equal(repeated.task.lease.id, claimed.lease.id);
    assert.deepEqual(repeated.claim, {created: false, replayed: true});
    const expired = repositoryEffectiveTask(claimed, claimed.lease.expiresAt);
    assert.equal(expired.delegation.state, 'RECONCILIATION_REQUIRED');
    assert.equal(expired.status, 'BLOCKED');
    assert.equal((await claimRepositoryDelegation(expired, claimed.lease.expiresAt + 1)).delegation.uses, 1);
    assert.equal((await claimRepositoryDelegation(claimed, claimed.lease.expiresAt + 1)).delegation.state, 'RECONCILIATION_REQUIRED');
    const lateGrant = await verifyRepositoryDelegation(await sign({}, expired), expired, env, now);
    assert.equal(lateGrant.ok, false);
  } finally { storage.db.close(); }
});

test('claim rejects changed operation and does not issue a second lease', async () => {
  const {grant} = await verifyRepositoryDelegation(await sign(), task, env, now);
  const approved = recordRepositoryDelegation(task, grant, now);
  const changed = {...approved, payload: {...approved.payload, target: 'owner/another'}};
  assert.equal((await claimRepositoryDelegation(changed, now)).lease, undefined);
  const claim = await claimRepositoryDelegation(approved, now);
  assert.equal(claim.delegation.uses, 1);
  assert.equal((await claimRepositoryDelegation(claim, now)).lease.id, claim.lease.id);
});
