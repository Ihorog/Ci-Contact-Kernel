const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const request = require('supertest');
const { createApp } = require('../src/server');

const tempMemory = path.join(__dirname, 'tmp-memory.jsonl');

test.beforeEach(() => {
  if (fs.existsSync(tempMemory)) fs.unlinkSync(tempMemory);
});

test('POST /ci/signal creates a normalized queued task', async () => {
  const app = createApp({ memoryFilePath: tempMemory });

  const response = await request(app)
    .post('/ci/signal')
    .send({ text: 'fact: system status is stable' })
    .expect(202);

  assert.equal(response.body.task.classification, 'fact');
  assert.equal(response.body.task.targetNode, 'ci.memory.node');
  assert.equal(response.body.task.executionCenter, 'memory');
  assert.equal(response.body.task.status, 'QUEUED');
});

test('POST /ci/task/:id/run completes safe local task with verification', async () => {
  const app = createApp({ memoryFilePath: tempMemory });

  const createResponse = await request(app)
    .post('/ci/signal')
    .send({ text: 'fact: system status is stable' })
    .expect(202);

  const runResponse = await request(app)
    .post(`/ci/task/${createResponse.body.task.id}/run`)
    .send({})
    .expect(200);

  assert.equal(runResponse.body.task.status, 'COMPLETED');
  assert.equal(runResponse.body.task.verification.status, 'verified');
  assert.equal(runResponse.body.task.verification.method, 'direct_result');
});

test('unsafe external actions are blocked by default', async () => {
  const app = createApp({ memoryFilePath: tempMemory });

  const response = await request(app)
    .post('/ci/signal')
    .send({ text: 'deploy service now' })
    .expect(202);

  assert.equal(response.body.task.classification, 'deploy_action');
  assert.equal(response.body.task.status, 'BLOCKED');
  assert.equal(response.body.task.verification.status, 'blocked');
  assert.match(response.body.task.permissionDecision, /BLOCKED/);
});

test('POST /ciopen/webhook normalizes as webhook event input', async () => {
  const app = createApp({ memoryFilePath: tempMemory });

  const response = await request(app)
    .post('/ciopen/webhook')
    .send({ event: 'push', payload: { type: 'event' } })
    .expect(202);

  assert.equal(response.body.task.source, 'ciopen.webhook');
  assert.equal(response.body.task.classification, 'event');
  assert.equal(response.body.task.targetNode, 'ci.local.node');
});

test('webhook payload with privileged action keywords is permission-gated', async () => {
  const app = createApp({ memoryFilePath: tempMemory });

  const response = await request(app)
    .post('/ciopen/webhook')
    .send({ payload: { action: 'deploy' } })
    .expect(202);

  assert.equal(response.body.task.classification, 'deploy_action');
  assert.equal(response.body.task.status, 'BLOCKED');
  assert.match(response.body.task.permissionDecision, /deploy/);
});

test('owner signal binds the bearer and idempotency key to the same task', async t => {
  const app = createApp({ memoryFilePath: tempMemory });
  const operationId = 'ci-op-' + crypto.randomUUID();
  const payload = { mode: 'point.read', operationId };
  const send = () => request(app).post('/ci/signal').send(payload);
  const upstream = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).pathname, '/functions/v1/ci-link');
    assert.equal(init.headers.authorization, 'Bearer fixture');
    assert.equal(init.headers['idempotency-key'], operationId);
    assert.deepEqual(JSON.parse(init.body), payload);
    return Response.json({ operationId, core: { task: { signalId: operationId } } });
  });
  await send().expect(401);
  await send().set('Authorization', 'Bearer fixture').set('Idempotency-Key', 'wrong').expect(400);
  assert.equal(upstream.mock.callCount(), 0);
  await send().set('Authorization', 'Bearer fixture').set('Idempotency-Key', operationId).expect(200);
  upstream.mock.mockImplementation(async () => Response.json({ operationId: 'other' }));
  await send().set('Authorization', 'Bearer fixture').set('Idempotency-Key', operationId).expect(502);
});

test('native MCP allows only the supported browser origin', async () => {
  const { nativeMcp } = await import('../supabase/functions/ci-link/native-mcp.js');
  const base = 'https://example.test';
  const call = (origin, method) => nativeMcp(new Request(base, { method, headers: { origin } }), base);
  const origin = 'https://grok.com';
  const preflight = await call(origin, 'OPTIONS');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  assert.equal((await call(origin, 'POST')).status, 401);
  assert.equal((await call('https://other.test', 'OPTIONS')).status, 403);
});

test('a local evidence receipt keeps one Runtime identity across servers', async () => {
  const signalId = 'ci-op-' + crypto.randomUUID();
  const payload = { signalId, source: 'ci-point', type: 'event', evidenceHash: 'a'.repeat(64) };
  const send = app => request(app).post('/ci/signal').set('Idempotency-Key', signalId).send(payload);
  const app = createApp({ memoryFilePath: tempMemory });
  const first = await send(app).expect(202);
  const replay = await send(createApp({ memoryFilePath: tempMemory })).expect(202);
  assert.equal(first.body.task.id, 'receipt-' + signalId);
  assert.equal(first.body.task.id, replay.body.task.id);
  payload.evidenceHash = 'b'.repeat(64);
  await send(app).expect(409);
});
