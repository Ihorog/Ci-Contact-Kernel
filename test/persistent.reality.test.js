'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const appModule = require('../src/server');
const { createApp } = appModule;
const { TASK_STATUS } = require('../src/constants');

test('P1: completed operation, evidence and idempotency survive restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const signal = {
    signalId: 'sig-p1-persistent-001',
    fact: true,
    value: 'persistent-reality'
  };

  const app1 = createApp({ memoryFilePath });

  const created = await request(app1)
    .post('/ci/signal')
    .set('Idempotency-Key', 'p1:persistent-reality:001')
    .send(signal)
    .expect(202);

  const operationId = created.body.task.id;
  assert.ok(operationId);
  assert.equal(created.body.task.idempotencyKey, 'p1:persistent-reality:001');

  const executed = await request(app1)
    .post(`/ci/task/${operationId}/run`)
    .send({})
    .expect(200);

  assert.equal(executed.body.task.status, 'COMPLETED');
  assert.equal(executed.body.task.verification.status, 'verified');
  assert.ok(
    executed.body.task.verificationResults.some(
      (entry) => entry.verifierId === 'result_outcome' && entry.status === 'pass'
    ),
    'completion evidence must be persisted'
  );

  await app1.locals.ciOrchestrator.flushPersistence();
  const recordsBeforeRestart = app1.locals.ciOrchestrator
    .recentMemory(200)
    .filter((record) => record.taskId === operationId).length;

  // New Runtime instance, same durable journal.
  const app2 = createApp({ memoryFilePath });

  const recovered = await request(app2)
    .get(`/ci/task/${operationId}`)
    .expect(200);

  assert.equal(recovered.body.task.id, operationId);
  assert.equal(recovered.body.task.status, 'COMPLETED');
  assert.deepEqual(recovered.body.task.result, executed.body.task.result);
  assert.deepEqual(
    recovered.body.task.verificationResults,
    executed.body.task.verificationResults
  );

  // Replay the same causal operation after restart.
  const replay = await request(app2)
    .post('/ci/signal')
    .set('Idempotency-Key', 'p1:persistent-reality:001')
    .send(signal)
    .expect(202);

  assert.equal(replay.body.task.id, operationId, 'replay must reuse the same operation');

  // Even an explicit run request must not execute a terminal operation again.
  const replayRun = await request(app2)
    .post(`/ci/task/${operationId}/run`)
    .send({})
    .expect(200);

  assert.equal(replayRun.body.task.id, operationId);
  assert.equal(replayRun.body.task.status, 'COMPLETED');

  await app2.locals.ciOrchestrator.flushPersistence();

  const matchingTasks = app2.locals.ciOrchestrator
    .recentTasks(200)
    .filter((task) => task.id === operationId);
  assert.equal(matchingTasks.length, 1, 'restart/replay must not create a duplicate operation');

  const recordsAfterReplay = app2.locals.ciOrchestrator
    .recentMemory(200)
    .filter((record) => record.taskId === operationId).length;
  assert.equal(
    recordsAfterReplay,
    recordsBeforeRestart,
    'terminal replay must not append execution transitions or re-enter the executor'
  );
});

test('P1: signalId alone is a stable idempotency identity across restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-signal-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath });
  const first = await request(app1)
    .post('/ci/signal')
    .send({ signalId: 'sig-p1-only-001', fact: true })
    .expect(202);

  await app1.locals.ciOrchestrator.flushPersistence();

  const app2 = createApp({ memoryFilePath });
  const second = await request(app2)
    .post('/ci/signal')
    .send({ signalId: 'sig-p1-only-001', fact: true })
    .expect(202);

  assert.equal(second.body.task.id, first.body.task.id);
});


test('P1: ambiguous in-flight operation fails closed after restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-ambiguous-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath });
  const orchestrator1 = app1.locals.ciOrchestrator;
  const task = orchestrator1.createTask(
    { signalId: 'sig-p1-ambiguous-001', fact: true },
    'test',
    false
  );

  orchestrator1.transition(task, TASK_STATUS.RUNNING);
  await orchestrator1.flushPersistence();

  const app2 = createApp({ memoryFilePath });
  const recovered = await request(app2)
    .get(`/ci/task/${task.id}`)
    .expect(200);

  assert.equal(recovered.body.task.status, 'UNKNOWN');
  assert.match(
    recovered.body.task.nextSuggestedAction,
    /Verify external state before retrying/i
  );

  const replay = await request(app2)
    .post('/ci/signal')
    .send({ signalId: 'sig-p1-ambiguous-001', fact: true })
    .expect(202);

  assert.equal(replay.body.task.id, task.id);
  assert.equal(replay.body.task.status, 'UNKNOWN');
});

test('P1: queued work is requeued only when current permissions still allow it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-queued-recovery-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath, permissions: { repoWrite: true } });
  const orchestrator1 = app1.locals.ciOrchestrator;
  const resumable = orchestrator1.createTask(
    { signalId: 'sig-p1-safe-queued-001', fact: true },
    'test',
    true
  );
  const permissionSensitive = orchestrator1.createTask(
    {
      signalId: 'sig-p1-protected-queued-001',
      classification: 'repo_action',
      permissionLevel: 'L3_REPO_WRITE'
    },
    'test',
    true
  );
  await orchestrator1.flushPersistence();

  const app2 = createApp({ memoryFilePath });
  const orchestrator2 = app2.locals.ciOrchestrator;

  assert.ok(orchestrator2.queue.includes(resumable.id));
  assert.equal(orchestrator2.getTask(resumable.id).status, TASK_STATUS.QUEUED);
  assert.equal(orchestrator2.queue.includes(permissionSensitive.id), false);
  assert.equal(orchestrator2.getTask(permissionSensitive.id).status, TASK_STATUS.BLOCKED);

  const run = await request(app2)
    .post(`/ci/task/${resumable.id}/run`)
    .send({})
    .expect(200);
  assert.equal(run.body.task.status, TASK_STATUS.COMPLETED);
  await orchestrator2.flushPersistence();
});

test('P1: rehydration reads task snapshots older than the recent journal buffer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-full-journal-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath });
  const task = app1.locals.ciOrchestrator.createTask(
    { signalId: 'sig-p1-old-journal-snapshot-001', fact: true },
    'test',
    false
  );
  await app1.locals.ciOrchestrator.flushPersistence();

  const noise = Array.from({ length: 2100 }, (_, index) =>
    JSON.stringify({ event: 'journal_buffer_filler', index })
  ).join('\n');
  fs.appendFileSync(memoryFilePath, `${noise}\n`);

  const app2 = createApp({ memoryFilePath });
  const orchestrator2 = app2.locals.ciOrchestrator;
  assert.equal(orchestrator2.memoryStore.buffer.length, 2000);
  assert.ok(orchestrator2.memoryStore.all().length > 2000);
  assert.equal(orchestrator2.getTask(task.id).id, task.id);
  assert.equal(orchestrator2.getTask(task.id).status, TASK_STATUS.WAITING_PERMISSION);
});

test('P1: complete approval checkpoints survive restart and remain actionable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-checkpoint-recovery-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath, permissions: { repoWrite: true } });
  const orchestrator1 = app1.locals.ciOrchestrator;
  const approvedTask = orchestrator1.createTask({
    classification: 'repo_action',
    permissionLevel: 'L3_REPO_WRITE',
    approvalPolicy: 'require_human'
  }, 'test', false);
  const rejectedTask = orchestrator1.createTask({
    classification: 'repo_action',
    permissionLevel: 'L3_REPO_WRITE',
    approvalPolicy: 'require_human'
  }, 'test', false);

  assert.equal(
    (await orchestrator1.runTaskNow(approvedTask.id)).status,
    TASK_STATUS.WAITING_APPROVAL
  );
  assert.equal(
    (await orchestrator1.runTaskNow(rejectedTask.id)).status,
    TASK_STATUS.WAITING_APPROVAL
  );
  const approvedCheckpointId = approvedTask.checkpointId;
  const rejectedCheckpointId = rejectedTask.checkpointId;
  await orchestrator1.flushPersistence();

  const app2 = createApp({ memoryFilePath, permissions: { repoWrite: true } });
  const orchestrator2 = app2.locals.ciOrchestrator;
  assert.equal(orchestrator2.getTask(approvedTask.id).status, TASK_STATUS.WAITING_APPROVAL);
  assert.equal(orchestrator2.getTask(rejectedTask.id).status, TASK_STATUS.WAITING_APPROVAL);

  const restoredApproval = await request(app2)
    .get(`/ci/checkpoint/${approvedCheckpointId}`)
    .expect(200);
  assert.equal(restoredApproval.body.checkpoint.taskId, approvedTask.id);
  assert.equal(restoredApproval.body.checkpoint.status, 'pending_approval');
  assert.deepEqual(restoredApproval.body.checkpoint.context, {
    center: 'repo',
    phase: 'pre_execution'
  });
  assert.equal(restoredApproval.body.checkpoint.taskSnapshot.status, TASK_STATUS.RUNNING);

  const approve = await request(app2)
    .post(`/ci/task/${approvedTask.id}/approve`)
    .send({
      checkpointId: approvedCheckpointId,
      actor: 'restart-approver',
      reason: 'restored checkpoint is valid'
    })
    .expect(200);
  assert.equal(approve.body.task.approvalState, 'approved');

  const reject = await request(app2)
    .post(`/ci/task/${rejectedTask.id}/reject`)
    .send({
      checkpointId: rejectedCheckpointId,
      actor: 'restart-reviewer',
      reason: 'restored checkpoint rejected'
    })
    .expect(200);
  assert.equal(reject.body.task.status, TASK_STATUS.BLOCKED);
  assert.equal(reject.body.task.approvalState, 'rejected');

  const rejectedCheckpoint = await request(app2)
    .get(`/ci/checkpoint/${rejectedCheckpointId}`)
    .expect(200);
  assert.equal(rejectedCheckpoint.body.checkpoint.status, 'rejected');
  assert.equal(rejectedCheckpoint.body.checkpoint.approvalActor, 'restart-reviewer');
  assert.equal(rejectedCheckpoint.body.checkpoint.approvalReason, 'restored checkpoint rejected');

  await orchestrator2.flushPersistence();
});

test('P1: restored approval remains blocked until its permission is re-granted', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-approval-permission-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath, permissions: { repoWrite: true } });
  const orchestrator1 = app1.locals.ciOrchestrator;
  const task = orchestrator1.createTask({
    classification: 'repo_action',
    permissionLevel: 'L3_REPO_WRITE',
    approvalPolicy: 'require_human'
  }, 'test', false);
  assert.equal(
    (await orchestrator1.runTaskNow(task.id)).status,
    TASK_STATUS.WAITING_APPROVAL
  );
  const checkpointId = task.checkpointId;
  await orchestrator1.flushPersistence();

  // New Runtime instance has no repository-write permission.
  const app2 = createApp({ memoryFilePath });
  const orchestrator2 = app2.locals.ciOrchestrator;
  const deniedApproval = await request(app2)
    .post(`/ci/task/${task.id}/approve`)
    .send({ checkpointId, actor: 'restart-approver', reason: 'permission check' })
    .expect(400);

  assert.match(deniedApproval.body.error, /delegation|permission/i);
  assert.equal(orchestrator2.getTask(task.id).status, TASK_STATUS.BLOCKED);
  assert.equal(orchestrator2.getCheckpoint(checkpointId).status, 'pending_approval');

  // Permission is restored in the new Runtime; the same pending checkpoint can
  // now be approved, but the repository executor remains a local stub.
  orchestrator2.permissions.repoWrite = true;
  const restoredApproval = await request(app2)
    .post(`/ci/task/${task.id}/approve`)
    .send({ checkpointId, actor: 'restart-approver', reason: 'permission restored' })
    .expect(200);

  assert.equal(restoredApproval.body.task.approvalState, 'approved');
  assert.equal(restoredApproval.body.task.permissionDecision, 'ALLOWED: Explicit repository delegation granted.');
  assert.equal(restoredApproval.body.task.status, TASK_STATUS.BLOCKED);
  assert.equal(orchestrator2.getTask(task.id).result.outcome, 'stub');
  assert.equal(orchestrator2.getCheckpoint(checkpointId).status, 'approved');
  await orchestrator2.flushPersistence();
});

test('P1: queued executor rechecks permission immediately before execution', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-queue-permission-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app = createApp({ memoryFilePath, permissions: { repoWrite: true } });
  const orchestrator = app.locals.ciOrchestrator;
  const task = orchestrator.createTask({
    classification: 'repo_action',
    permissionLevel: 'L3_REPO_WRITE',
    approvalPolicy: 'auto'
  }, 'test', true);

  // Simulate permission revocation while queued, before the worker enters the executor.
  orchestrator.permissions.repoWrite = false;
  await orchestrator.processNext();
  assert.equal(task.status, TASK_STATUS.BLOCKED);
  assert.equal(task.result, null);

  orchestrator.permissions.repoWrite = true;
  const resumed = await orchestrator.runTaskNow(task.id);
  assert.equal(resumed.status, TASK_STATUS.BLOCKED);
  assert.equal(resumed.result.outcome, 'stub');
  await orchestrator.flushPersistence();
});

test('P1: runTaskNow permission override follows its task through an in-process queue only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-p1-transient-permission-'));
  const memoryFilePath = path.join(dir, 'ci-memory.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app1 = createApp({ memoryFilePath });
  const orchestrator1 = app1.locals.ciOrchestrator;
  const task = orchestrator1.createTask({
    classification: 'repo_action',
    permissionLevel: 'L3_REPO_WRITE',
    approvalPolicy: 'auto'
  }, 'test', false);

  // Hold the queue as if another task is active, then authorize this operation
  // with the historical one-call override.
  orchestrator1.activeTaskId = 'simulated-active-task';
  const queued = await orchestrator1.runTaskNow(task.id, { repoWrite: true });
  assert.equal(queued.status, TASK_STATUS.QUEUED);
  assert.ok(orchestrator1.queue.includes(task.id));
  await orchestrator1.flushPersistence();

  // A new Runtime must not inherit the in-memory override from the old instance.
  const app2 = createApp({ memoryFilePath });
  const orchestrator2 = app2.locals.ciOrchestrator;
  assert.equal(orchestrator2.getTask(task.id).status, TASK_STATUS.BLOCKED);
  await orchestrator2.flushPersistence();

  // The original Runtime does retain the transient context until this queued
  // operation reaches its executor.
  orchestrator1.activeTaskId = null;
  await orchestrator1.processNext();
  assert.equal(task.permissionDecision, 'ALLOWED: Explicit repository delegation granted.');
  assert.equal(task.result.outcome, 'stub');
  assert.equal(orchestrator1.transientPermissionOverrides.has(task.id), false);
  await orchestrator1.flushPersistence();
});
