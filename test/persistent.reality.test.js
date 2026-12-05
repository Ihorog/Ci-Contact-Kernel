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
