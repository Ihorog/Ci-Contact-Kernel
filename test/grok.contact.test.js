'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const request = require('supertest');
const { GrokContact } = require('../src/grokContact');
const { MemoryStore } = require('../src/memoryStore');
const { createApp } = require('../src/server');

const KEY = 'synthetic-provider-key-for-test';
const TOKEN = 'synthetic-maintainer-token';
const id = () => crypto.randomUUID();

function harness(t, overrides = {}, fetchImpl = async () => { throw new Error('unexpected network'); }) {
  // Only this trusted test injection permits disposable /tmp journals.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    CI_GROK_ENABLED: 'true', CI_GROK_ALLOWED_SCOPES: 'handshake',
    CI_GROK_MODEL: 'approved-test-model', XAI_API_KEY: KEY,
    CI_GROK_JOURNAL_PATH: path.join(dir, 'journal.jsonl'),
    CI_GROK_MAX_REQUESTS: '2', CI_GROK_MAX_CONCURRENT: '1',
    CI_GROK_REQUEST_MAX_MICROUSD: '100', CI_GROK_BUDGET_MICROUSD: '200',
    CI_GROK_PRICE_BOUND_CONFIRMED: 'true',
    CI_GROK_TIMEOUT_MS: '100', CI_GROK_MAX_OUTPUT_TOKENS: '64',
    CI_MAINTAINER_TOKEN: TOKEN,
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'journal.jsonl'), '', { mode: 0o600 });
  return { env, dir, service: new GrokContact({ env, fetchImpl, testOnlyAllowEphemeralJournal: true }) };
}

function authorized(service, taskId, overrides = {}) {
  return service.send({ taskId, scope: 'handshake', confirmed: true, ...overrides },
    { authenticated: true, paidRequestAuthorized: true });
}

function success(init, changes = {}) {
  const input = JSON.parse(init.body);
  const nonce = input.input[0].content.match(/[0-9a-f]{32}$/)[0];
  return new Response(JSON.stringify({
    id: 'resp_test_123', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: nonce }] }],
    ...changes,
  }), { status: 200 });
}

test('mock handshake requires durable reservation and validates exact provider evidence', async t => {
  let calls = 0;
  const h = harness(t, {}, async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.x.ai/v1/responses');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.equal(body.model, 'approved-test-model');
    assert.equal(body.max_output_tokens, 64);
    assert.deepEqual(Object.keys(body).sort(), ['input', 'max_output_tokens', 'model', 'store']);
    assert.equal(body.input.length, 1);
    assert.equal(body.input[0].role, 'user');
    assert.equal(new MemoryStore(h.env.CI_GROK_JOURNAL_PATH).latestTaskSnapshots()[0].status, 'reserved');
    return success(init);
  });
  const taskId = id();
  const result = await authorized(h.service, taskId);
  assert.equal(result.status, 'verified');
  assert.equal(result.provider_response_id, 'resp_test_123');
  assert.match(result.output, /^[0-9a-f]{32}$/);
  assert.deepEqual(await authorized(h.service, taskId), result);
  assert.deepEqual(new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true }).result(taskId), result);
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(h.env.CI_GROK_JOURNAL_PATH, 'utf8').includes(KEY), false);
  assert.deepEqual(h.service.status(), { enabled: true, configured: true, verified: true, scope: 'handshake' });
});

test('disabled, missing secret, unapproved scope, budget authority, and permissions never dispatch', async t => {
  for (const overrides of [
    { CI_GROK_ENABLED: 'false' }, { XAI_API_KEY: '' },
    { CI_GROK_ALLOWED_SCOPES: 'other' }, { CI_GROK_PRICE_BOUND_CONFIRMED: '' },
    { CI_GROK_MODEL: '' }, { VERCEL: '1' },
  ]) {
    let calls = 0;
    const h = harness(t, overrides, async () => { calls++; throw new Error('unexpected'); });
    assert.equal((await authorized(h.service, id())).status, 'blocked');
    assert.equal(calls, 0);
  }
  const h = harness(t);
  assert.equal((await authorized(new GrokContact({ env: h.env }), id())).status, 'blocked');
  assert.equal((await authorized(h.service, id(), { scope: 'other' })).status, 'blocked');
  assert.equal((await authorized(h.service, id(), { confirmed: false })).status, 'blocked');
  assert.equal((await h.service.send({ taskId: id(), scope: 'handshake', confirmed: true }, { authenticated: true })).status, 'blocked');
  assert.equal((await h.service.send({ taskId: id(), scope: 'handshake', confirmed: true }, { paidRequestAuthorized: true })).status, 'blocked');
  assert.equal(fs.readFileSync(h.env.CI_GROK_JOURNAL_PATH, 'utf8'), '');
});

test('simultaneous instances and restart cannot dispatch a duplicate or exceed concurrency', async t => {
  let release;
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => {
    calls++;
    return new Promise(resolve => { release = () => resolve(success(init)); });
  });
  const taskId = id();
  const first = authorized(h.service, taskId);
  const other = new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true, fetchImpl: async () => { calls++; throw new Error('duplicate'); } });
  assert.equal((await authorized(other, taskId)).status, 'uncertain');
  assert.equal((await authorized(other, id())).status, 'blocked');
  assert.equal(other.result(taskId).status, 'uncertain');
  release();
  assert.equal((await first).status, 'verified');
  assert.equal(calls, 1);
});

test('separate processes serialize reservations on the same simulated journal', { timeout: 5000 }, async t => {
  const h = harness(t);
  const taskId = id();
  const script = `
    const { GrokContact } = require('./src/grokContact');
    process.once('message', ({ env, taskId }) => {
      const service = new GrokContact({ env, testOnlyAllowEphemeralJournal: true, fetchImpl: async (_url, init) => {
        process.send('reserved');
        await new Promise(resolve => process.once('message', resolve));
        const nonce = JSON.parse(init.body).input[0].content.match(/[0-9a-f]{32}$/)[0];
        return new Response(JSON.stringify({ id: 'mock-id', status: 'completed', output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: nonce }] }
        ] }));
      } });
      service.send({ taskId, scope: 'handshake', confirmed: true },
        { authenticated: true, paidRequestAuthorized: true }).then(result => {
          process.send(result.status, () => process.disconnect());
        });
    });
  `;
  const child = spawn(process.execPath, ['-e', script], { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const ready = once(child, 'message');
  child.send({ env: h.env, taskId });
  assert.equal((await ready)[0], 'reserved');
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  const done = once(child, 'message');
  child.send('finish');
  assert.equal((await done)[0], 'verified');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(h.service.result(taskId).status, 'verified');
});

test('request and monetary reservations persist and mismatched policies fail closed', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  assert.equal((await authorized(h.service, id())).status, 'verified');
  const changed = new GrokContact({ env: { ...h.env, CI_GROK_BUDGET_MICROUSD: '300' }, testOnlyAllowEphemeralJournal: true, fetchImpl: async () => assert.fail('must not dispatch') });
  assert.equal((await authorized(changed, id())).status, 'blocked');
  assert.equal(changed.status().verified, false);
  assert.equal(changed.status().policy_conflict, true);
  const changedModel = new GrokContact({ env: { ...h.env, CI_GROK_MODEL: 'different-model' }, testOnlyAllowEphemeralJournal: true });
  assert.equal(changedModel.status().verified, false);
  assert.equal(changedModel.status().policy_conflict, true);
  assert.equal((await authorized(h.service, id())).status, 'verified');
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(calls, 2);
});

test('UUID case variants cannot bypass reservation and completed results remain readable after disablement', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  const taskId = id();
  const result = await authorized(h.service, taskId.toUpperCase());
  assert.equal(result.task_id, taskId);
  assert.deepEqual(await authorized(h.service, taskId), result);
  assert.deepEqual(h.service.result(taskId.toUpperCase()), result);
  const disabled = new GrokContact({
    env: { ...h.env, CI_GROK_ENABLED: 'false', XAI_API_KEY: '' },
    testOnlyAllowEphemeralJournal: true,
  });
  assert.deepEqual(disabled.result(taskId.toUpperCase()), result);
  assert.equal(disabled.status().verified, true);
  assert.equal((await authorized(disabled, id())).status, 'blocked');
  assert.equal(calls, 1);
});

test('transient lock contention during settlement preserves mock evidence', async t => {
  const h = harness(t, {}, async (_url, init) => {
    fs.mkdirSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`);
    setTimeout(() => fs.rmdirSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), 60);
    return success(init);
  });
  const taskId = id();
  const result = await authorized(h.service, taskId);
  assert.equal(result.status, 'verified');
  assert.deepEqual(h.service.result(taskId), result);
});

test('a stale settlement lock times out and leaves a non-replayable reservation', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => {
    calls++;
    fs.mkdirSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`);
    return success(init);
  });
  const taskId = id();
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  fs.rmdirSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`);
  assert.equal(h.service.result(taskId).status, 'uncertain');
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  assert.equal(calls, 1);
});

test('HTTP errors, timeout, malformed output, mismatches and exceptions remain uncertain and redacted', async t => {
  for (const fetchImpl of [
    async () => new Response(KEY, { status: 401 }),
    async () => new Response(KEY, { status: 429 }),
    async () => new Response(KEY, { status: 503 }),
    async () => new Promise(() => {}),
    async () => new Response('{bad', { status: 200 }),
    async (_url, init) => success(init, { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'wrong' }] }] }),
    async (_url, init) => success(init, { output: [{ type: 'function_call' }] }),
    async (_url, init) => success(init, { id: `resp_${KEY}` }),
    async () => { throw new Error(KEY); },
  ]) {
    const h = harness(t, { CI_GROK_TIMEOUT_MS: '10' }, fetchImpl);
    const taskId = id();
    const result = await authorized(h.service, taskId);
    assert.equal(result.status, 'uncertain');
    assert.equal(JSON.stringify(result).includes(KEY), false);
    assert.equal(new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true }).result(taskId).status, 'uncertain');
    assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
    assert.equal((await authorized(h.service, id())).status, 'blocked');
  }
});

test('failed terminal persistence and abandoned lock never cause automatic replay', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  const original = MemoryStore.prototype.append;
  const mock = t.mock.method(MemoryStore.prototype, 'append', function (record) {
    if (record.taskSnapshot?.status === 'verified') throw new Error('injected failure');
    return original.call(this, record);
  });
  const taskId = id();
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  mock.mock.restore();
  assert.equal(new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true }).result(taskId).status, 'uncertain');
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  fs.mkdirSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`);
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(h.service.status().journal, 'unavailable');
  assert.equal(calls, 1);
});

test('failed reservation persistence prevents any dispatch', async t => {
  let calls = 0;
  const h = harness(t, {}, async () => { calls++; throw new Error('must not dispatch'); });
  t.mock.method(MemoryStore.prototype, 'append', () => { throw new Error('injected failure'); });
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(calls, 0);
});

test('a deleted journal is never recreated to reset reservations', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  assert.equal((await authorized(h.service, id())).status, 'verified');
  fs.unlinkSync(h.env.CI_GROK_JOURNAL_PATH);
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(h.service.status().journal, 'unavailable');
  assert.equal(fs.existsSync(h.env.CI_GROK_JOURNAL_PATH), false);
  assert.equal(calls, 1);
});

test('bounded reasoning output is ignored; non-prefixed provider IDs are accepted', async t => {
  const h = harness(t, {}, async (_url, init) => {
    const body = await success(init).json();
    body.id = 'provider-id-123';
    body.output.unshift({ type: 'reasoning', summary: [] });
    return new Response(JSON.stringify(body));
  });
  assert.equal(h.service.status().verified, false);
  const result = await authorized(h.service, id());
  assert.equal(result.status, 'verified');
  assert.equal(result.provider_response_id, 'provider-id-123');
  assert.equal(new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true }).status().verified, true);
});

test('maintainer routes require auth and explicit paid action, ignoring body permissions', async t => {
  let calls = 0;
  const h = harness(t);
  const app = createApp({
    env: h.env, memoryFilePath: path.join(h.dir, 'ci.jsonl'),
    grokContact: new GrokContact({ env: h.env, testOnlyAllowEphemeralJournal: true,
      fetchImpl: async (_url, init) => { calls++; return success(init); } }),
  });
  await request(app).get('/ci/maintainer/grok/status').expect(401);
  await request(app).post('/ci/maintainer/grok/send').send({ task_id: id(), scope: 'handshake', confirm_paid_request: true }).expect(401);
  const denied = await request(app).post('/ci/maintainer/grok/send')
    .set('Authorization', ['Bearer', TOKEN].join(' '))
    .send({ task_id: id(), scope: 'handshake', permissions: { externalApiWrite: true } }).expect(200);
  assert.equal(denied.body.status, 'blocked');
  assert.equal(calls, 0);
  const taskId = id();
  const sent = await request(app).post('/ci/maintainer/grok/send')
    .set('Authorization', ['Bearer', TOKEN].join(' '))
    .send({ task_id: taskId, scope: 'handshake', confirm_paid_request: true }).expect(200);
  assert.equal(sent.body.status, 'verified');
  const result = await request(app).get(`/ci/maintainer/grok/result/${taskId}`)
    .set('Authorization', ['Bearer', TOKEN].join(' ')).expect(200);
  assert.deepEqual(result.body, sent.body);
  assert.equal(calls, 1);
});
