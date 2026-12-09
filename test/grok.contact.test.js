'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const request = require('supertest');
const { GrokContact, provisionGrokJournal } = require('../src/grokContact');
const { MemoryStore } = require('../src/memoryStore');
const { createApp } = require('../src/server');

const KEY = 'synthetic-provider-key-for-test';
const TOKEN = 'synthetic-maintainer-token';
const id = () => crypto.randomUUID();
const noNetwork = async () => { throw new Error('unexpected network'); };

function harness(t, overrides = {}, fetchImpl = noNetwork) {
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
  provisionGrokJournal(path.join(dir, 'journal.jsonl'));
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
  assert.deepEqual(new GrokContact({ env: h.env, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true }).result(taskId), result);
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
  let blockedCalls = 0;
  const blocked = new GrokContact({ env: { ...h.env, CI_GROK_JOURNAL_PATH: '/tmp/ci-grok-blocked-test.jsonl' },
    fetchImpl: async () => { blockedCalls++; throw new Error('unexpected network'); } });
  assert.equal(blocked.status().configured, false);
  assert.equal((await authorized(blocked, id())).status, 'blocked');
  assert.equal(blockedCalls, 0);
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

test('separate processes serialize reservations on the same simulated journal', { timeout: 20000 }, async t => {
  // IPC scheduling under CI load must not accidentally exercise provider timeout.
  const h = harness(t, { CI_GROK_TIMEOUT_MS: '12000' });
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
  const changedModel = new GrokContact({ env: { ...h.env, CI_GROK_MODEL: 'different-model' }, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true });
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
    testOnlyAllowEphemeralJournal: true, fetchImpl: noNetwork,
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
  const result = await authorized(h.service, taskId);
  assert.equal(result.status, 'uncertain');
  assert.equal(result.provider_response_id, 'resp_test_123');
  assert.equal(result.provider_response_id_persisted, false);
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
    assert.equal(new GrokContact({ env: h.env, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true }).result(taskId).status, 'uncertain');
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
  const result = await authorized(h.service, taskId);
  assert.equal(result.status, 'uncertain');
  assert.equal(result.provider_response_id, 'resp_test_123');
  assert.equal(result.provider_response_id_persisted, false);
  mock.mock.restore();
  assert.equal(new GrokContact({ env: h.env, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true }).result(taskId).status, 'blocked');
  assert.equal((await authorized(h.service, taskId)).status, 'blocked');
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
  assert.equal(new GrokContact({ env: h.env, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true }).status().verified, true);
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

test('continuity marker detects replacement, truncation and old content across restart and process', async t => {
  for (const mutation of ['replace', 'truncate', 'rollback', 'missing-marker']) {
    let calls = 0;
    const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
    const file = h.env.CI_GROK_JOURNAL_PATH;
    const taskId = id();
    assert.equal((await authorized(h.service, taskId)).status, 'verified');
    const old = fs.readFileSync(file);
    if (mutation === 'rollback') assert.equal((await authorized(h.service, id())).status, 'verified');
    if (mutation === 'replace') {
      fs.renameSync(file, `${file}.old`);
      fs.writeFileSync(file, '');
    } else if (mutation === 'truncate') fs.truncateSync(file, 0);
    else if (mutation === 'rollback') fs.writeFileSync(file, old);
    else fs.unlinkSync(`${file}.integrity`);
    const child = spawnSync(process.execPath, ['-e', `
      const {GrokContact} = require('./src/grokContact');
      const env = JSON.parse(process.argv[1]);
      const service = new GrokContact({env, testOnlyAllowEphemeralJournal:true,
        fetchImpl: async () => { throw Error('network forbidden'); }});
      service.send({taskId:process.argv[2], scope:'handshake', confirmed:true},
        {authenticated:true, paidRequestAuthorized:true}).then(r => console.log(r.status));
    `, JSON.stringify(h.env), taskId], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'blocked');
    assert.equal(h.service.result(taskId).status, 'blocked');
    assert.equal(calls, mutation === 'rollback' ? 2 : 1);
  }
});

test('provisioning is explicit and refuses missing marker on a used journal', async t => {
  const h = harness(t, {}, async (_url, init) => success(init));
  assert.equal((await authorized(h.service, id())).status, 'verified');
  fs.unlinkSync(`${h.env.CI_GROK_JOURNAL_PATH}.integrity`);
  assert.throws(() => provisionGrokJournal(h.env.CI_GROK_JOURNAL_PATH), /empty journal/);
  assert.equal(h.service.status().journal, 'unavailable');
});

test('unprovisioned reads and refused repeat provisioning do not leave a lock', async t => {
  const h = harness(t, {}, async (_url, init) => success(init));
  const file = h.env.CI_GROK_JOURNAL_PATH;
  createApp({ env:h.env, memoryFilePath:path.join(h.dir, 'ci'), grokContact:h.service });
  fs.unlinkSync(`${file}.integrity`);
  assert.equal(h.service.status().journal, 'unavailable');
  assert.equal(h.service.result(id()).status, 'blocked');
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(fs.existsSync(`${file}.lock`), false);
  provisionGrokJournal(file);
  assert.throws(() => provisionGrokJournal(file), /already provisioned/);
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.equal((await authorized(h.service, id())).status, 'verified');
  assert.throws(() => provisionGrokJournal(file), /empty journal/);
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.equal(h.service.status().verified, true);
});

test('a missing marker during settlement retains the reconciliation barrier', async t => {
  const h = harness(t, {}, async (_url, init) => {
    fs.unlinkSync(`${h.env.CI_GROK_JOURNAL_PATH}.integrity`);
    return success(init);
  });
  const result = await authorized(h.service, id());
  assert.equal(result.status, 'uncertain');
  assert.equal(result.provider_response_id_persisted, false);
  assert.equal(fs.existsSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), true);
});

test('a used journal emptied after marker loss is never automatically reprovisioned', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  const file = h.env.CI_GROK_JOURNAL_PATH;
  const taskId = id();
  assert.equal((await authorized(h.service, taskId)).status, 'verified');
  fs.unlinkSync(`${file}.integrity`);
  fs.truncateSync(file, 0);

  const child = spawnSync(process.execPath, ['-e', `
    const {GrokContact} = require('./src/grokContact');
    const c = new GrokContact({env:JSON.parse(process.argv[1]), testOnlyAllowEphemeralJournal:true,
      fetchImpl:async () => {throw Error('network forbidden')}});
    c.send({taskId:process.argv[2], scope:'handshake', confirmed:true},
      {authenticated:true, paidRequestAuthorized:true}).then(r => console.log(r.status));
  `, JSON.stringify(h.env), taskId], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'blocked');
  assert.equal(h.service.result(taskId).status, 'blocked');
  assert.equal(fs.existsSync(`${file}.integrity`), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  assert.equal(calls, 1);
});

test('unprovisioned empty journals and oversized journals fail before replay', async t => {
  const h = harness(t);
  const file = h.env.CI_GROK_JOURNAL_PATH;
  fs.unlinkSync(`${file}.integrity`);
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(fs.existsSync(`${file}.integrity`), false);

  const large = harness(t);
  fs.writeFileSync(large.env.CI_GROK_JOURNAL_PATH, Buffer.alloc(128 * 1024 + 1));
  const original = fs.readFileSync;
  let journalReads = 0;
  const mock = t.mock.method(fs, 'readFileSync', function (target, ...args) {
    if (target === large.env.CI_GROK_JOURNAL_PATH) journalReads++;
    return original.call(this, target, ...args);
  });
  assert.equal(large.service.status().journal, 'unavailable');
  mock.mock.restore();
  assert.equal(journalReads, 0);
});

test('complete terminal bytes followed by fsync failure retain durable barrier across processes', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
  const original = fs.fsyncSync;
  let failed = false;
  const mock = t.mock.method(fs, 'fsyncSync', function (fd) {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (!failed && target === h.env.CI_GROK_JOURNAL_PATH &&
        fs.readFileSync(target, 'utf8').includes('"status":"verified"')) {
      failed = true;
      throw new Error('injected fsync failure');
    }
    return original(fd);
  });
  const taskId = id();
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  mock.mock.restore();
  assert.equal(failed, true);
  assert.equal(new MemoryStore(h.env.CI_GROK_JOURNAL_PATH).latestTaskSnapshots()[0].status, 'verified');
  assert.equal(fs.existsSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), true);
  const child = spawnSync(process.execPath, ['-e', `
    const {GrokContact} = require('./src/grokContact');
    const c = new GrokContact({env:JSON.parse(process.argv[1]), testOnlyAllowEphemeralJournal:true,
      fetchImpl:async () => {throw Error('network forbidden')}});
    console.log(c.result(process.argv[2]).status);
  `, JSON.stringify(h.env), taskId], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'blocked');
  assert.equal((await authorized(h.service, taskId)).status, 'blocked');
  assert.equal(calls, 1);
});

test('failed reservation and checkpoint fsync retain the barrier and cannot dispatch', async t => {
  for (const phase of ['reservation', 'marker']) {
    let calls = 0;
    const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
    const file = h.env.CI_GROK_JOURNAL_PATH;
    const original = fs.fsyncSync;
    let failed = false;
    const mock = t.mock.method(fs, 'fsyncSync', function (fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (!failed && (phase === 'reservation' ? target === file : target.startsWith(`${file}.integrity.`))) {
        failed = true;
        throw Error('injected fsync failure');
      }
      return original(fd);
    });
    assert.equal((await authorized(h.service, id())).status, 'blocked');
    mock.mock.restore();
    assert.equal(failed, true);
    assert.equal(fs.existsSync(`${file}.lock`), true);
    assert.equal(new GrokContact({ env:h.env, testOnlyAllowEphemeralJournal:true, fetchImpl:noNetwork }).status().journal, 'unavailable');
    assert.equal(calls, 0);
  }
});

test('checkpoint directory fsync failure after rename keeps verified bytes behind barrier', async t => {
  const h = harness(t, {}, async (_url, init) => success(init));
  const file = h.env.CI_GROK_JOURNAL_PATH;
  const original = fs.fsyncSync;
  let failed = false;
  const mock = t.mock.method(fs, 'fsyncSync', function (fd) {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (!failed && target === h.dir && fs.readFileSync(file, 'utf8').includes('"status":"verified"')) {
      failed = true;
      throw Error('directory fsync failed');
    }
    return original(fd);
  });
  const taskId = id();
  assert.equal((await authorized(h.service, taskId)).status, 'uncertain');
  mock.mock.restore();
  assert.equal(failed, true);
  assert.equal(fs.existsSync(`${file}.lock`), true);
  assert.equal(new GrokContact({ env:h.env, testOnlyAllowEphemeralJournal:true, fetchImpl:noNetwork }).result(taskId).status, 'blocked');
});

test('UUID types are blocked including via HTTP route', async t => {
  let calls = 0;
  const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
  const app = createApp({ env: h.env, memoryFilePath: path.join(h.dir, 'ci.jsonl'), grokContact: h.service });
  for (const value of [[id()], {}, 123, null]) {
    assert.equal((await authorized(h.service, value)).status, 'blocked');
    assert.equal(h.service.result(value).status, 'blocked');
    const response = await request(app).post('/ci/maintainer/grok/send')
      .set('Authorization', ['Bearer', TOKEN].join(' '))
      .send({ task_id: value, scope: 'handshake', confirm_paid_request: true }).expect(200);
    assert.equal(response.body.status, 'blocked');
  }
  assert.equal(calls, 0);
});

test('supported lifetime limit preserves all records and rejects larger configurations', async t => {
  let calls = 0;
  const h = harness(t, { CI_GROK_MAX_REQUESTS: '64', CI_GROK_BUDGET_MICROUSD: '6400' },
    async (_url, init) => { calls++; return success(init); });
  const first = id();
  assert.equal((await authorized(h.service, first)).status, 'verified');
  for (let i = 1; i < 64; i++) assert.equal((await authorized(h.service, id())).status, 'verified');
  assert.equal((await authorized(h.service, id())).status, 'blocked');
  assert.equal(h.service.result(first).status, 'verified');
  assert.equal(calls, 64);
  const tooLarge = new GrokContact({ env: { ...h.env, CI_GROK_MAX_REQUESTS: '65' },
    testOnlyAllowEphemeralJournal: true, fetchImpl: noNetwork });
  assert.equal(tooLarge.status().configured, false);
  assert.equal((await authorized(tooLarge, id())).status, 'blocked');
});

test('actual orchestrator journal is rejected for same path, symlink and hardlink', async t => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), 'grok-identity-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const alias of ['same', 'symlink', 'hardlink']) {
    const folder = path.join(dir, alias);
    fs.mkdirSync(folder);
    const main = path.join(folder, 'main.jsonl');
    fs.writeFileSync(main, '');
    if (alias === 'same') provisionGrokJournal(main);
    const target = alias === 'same' ? main : path.join(folder, 'alias.jsonl');
    if (alias === 'symlink') fs.symlinkSync(main, target);
    if (alias === 'hardlink') fs.linkSync(main, target);
    let calls = 0;
    const env = { CI_GROK_ENABLED:'true', CI_GROK_ALLOWED_SCOPES:'handshake',
      CI_GROK_MODEL:'approved-test-model', XAI_API_KEY:KEY, CI_GROK_JOURNAL_PATH:target,
      CI_GROK_MAX_REQUESTS:'2', CI_GROK_MAX_CONCURRENT:'1', CI_GROK_REQUEST_MAX_MICROUSD:'100',
      CI_GROK_BUDGET_MICROUSD:'200', CI_GROK_PRICE_BOUND_CONFIRMED:'true',
      CI_GROK_TIMEOUT_MS:'100', CI_GROK_MAX_OUTPUT_TOKENS:'64', CI_MAINTAINER_TOKEN:TOKEN };
    const orchestrator = { memoryStore: { filePath: main, identity: fs.statSync(main) } };
    assert.throws(() => createApp({ env, orchestrator, memoryFilePath: path.join(folder, 'misleading.jsonl'),
      grokFetchImpl: async () => { calls++; throw Error('network forbidden'); } }), /journals must be separate/, alias);
    assert.equal(fs.readFileSync(main, 'utf8'), '');
    assert.equal(calls, 0);
  }
});

test('injected contacts fail closed when injected orchestrator identity is unknown', async t => {
  for (const kind of ['missing-store', 'missing-path', 'missing-identity', 'missing-file']) {
      let calls = 0;
      const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
      const main = path.join(h.dir, 'missing-main');
      const stores = {
        'missing-store': undefined,
        'missing-path': { identity: { dev: 1, ino: 1 } },
        'missing-identity': { filePath: main },
        'missing-file': { filePath: main, identity: { dev: 1, ino: 1 } },
      };
      assert.throws(() => createApp({ env: h.env, orchestrator: { memoryStore: stores[kind] }, grokContact: h.service }), kind === 'missing-file' ? /ENOENT/ : /identity unavailable/);
      assert.equal(calls, 0);
  }
});

test('injected contact cannot bypass an actual main-journal collision', async t => {
  let calls = 0;
  const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
  const file = h.env.CI_GROK_JOURNAL_PATH;
  const orchestrator = { memoryStore: { filePath: file, identity: fs.statSync(file) } };
  assert.throws(() => createApp({ env: h.env, orchestrator, grokContact: h.service }), /journals must be separate/);
  assert.equal(fs.readFileSync(h.env.CI_GROK_JOURNAL_PATH, 'utf8'), '');
  assert.equal(calls, 0);
});

test('preflight rejects populated Grok journals before orchestrator or kernel reads them', async t => {
  for (const injected of [false, true]) {
    for (const alias of ['same', 'symlink', 'hardlink']) {
      let calls = 0;
      const h = harness(t, {}, async (_url, init) => { calls++; return success(init); });
      const file = h.env.CI_GROK_JOURNAL_PATH;
      assert.equal((await authorized(h.service, id())).status, 'verified');
      const before = fs.readFileSync(file, 'utf8');
      const ciFile = alias === 'same' ? file : path.join(h.dir, `ci-${alias}`);
      if (alias === 'symlink') fs.symlinkSync(file, ciFile);
      if (alias === 'hardlink') fs.linkSync(file, ciFile);
      const orchestrator = injected ? { memoryStore: new MemoryStore(path.join(h.dir, 'separate-main')) } : undefined;
      const originalRead = fs.readFileSync;
      let grokReads = 0, replays = 0;
      const readMock = t.mock.method(fs, 'readFileSync', function (target, ...args) {
        if (target === file || target === ciFile) grokReads++;
        return originalRead.call(this, target, ...args);
      });
      const originalLoad = MemoryStore.prototype.loadBuffer;
      const loadMock = t.mock.method(MemoryStore.prototype, 'loadBuffer', function (...args) {
        replays++;
        return originalLoad.apply(this, args);
      });
      assert.throws(() => createApp({ env:h.env, grokContact:h.service, orchestrator,
        memoryFilePath:ciFile }), /journals must be separate/, `${injected}/${alias}`);
      readMock.mock.restore();
      loadMock.mock.restore();
      assert.equal(grokReads, 0, `${injected}/${alias}`);
      assert.equal(replays, 0, `${injected}/${alias}`);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(calls, 1);
    }
  }
});

test('preflight resolves symlink and parent traversal before replay', async t => {
  const h = harness(t, {}, async (_url, init) => success(init));
  assert.equal((await authorized(h.service, id())).status, 'verified');
  const folder = path.join(h.dir, 'other');
  const subdir = path.join(h.dir, 'subdir');
  fs.mkdirSync(folder);
  fs.mkdirSync(subdir);
  fs.symlinkSync(subdir, path.join(folder, 'link'));
  const alias = `${folder}/link/../journal.jsonl`;
  let replays = 0;
  const original = MemoryStore.prototype.loadBuffer;
  const mock = t.mock.method(MemoryStore.prototype, 'loadBuffer', function (...args) {
    replays++;
    return original.apply(this, args);
  });
  assert.throws(() => createApp({ env:h.env, memoryFilePath:alias, grokContact:h.service }), /journals must be separate/);
  mock.mock.restore();
  assert.equal(replays, 0);
});

test('static serving rejects private journal locations and filesystem aliases', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-static-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const root = process.cwd();
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const request = require(process.argv[1] + '/node_modules/supertest');
    const {createApp} = require(process.argv[1] + '/src/server');
    const {provisionGrokJournal} = require(process.argv[1] + '/src/grokContact');
    const pub = path.join(process.cwd(), 'public');
    const privateDir = path.join(process.cwd(), 'private');
    fs.mkdirSync(pub); fs.mkdirSync(privateDir);
    const file = path.join(privateDir, 'journal');
    fs.writeFileSync(file, ''); provisionGrokJournal(file);
    fs.symlinkSync(privateDir, path.join(pub, 'alias'));
    fs.linkSync(file, path.join(pub, 'hardlink'));
    fs.mkdirSync(path.join(pub, 'open'));
    fs.linkSync(file, path.join(pub, 'open', 'index.html'));
    fs.mkdirSync(path.join(pub, 'marker'));
    fs.symlinkSync(file + '.integrity', path.join(pub, 'marker', 'index.html'));
    fs.writeFileSync(path.join(pub, 'ordinary.txt'), 'public');
    const env = {CI_GROK_JOURNAL_PATH:file};
    const app = createApp({env, memoryFilePath:path.join(process.cwd(), 'ci'), grokFetchImpl:async () => {throw Error('network forbidden')}});
    (async () => {
      for (const url of ['/alias/journal', '/alias/journal.integrity', '/hardlink',
        '//alias/journal', '//alias/journal.integrity', '//hardlink', '/open/', '/marker/',
        '/%2e%2e/private/journal']) await request(app).get(url).expect(404);
      await request(app).get('/ordinary.txt').expect(200, 'public');
      for (const pathInStatic of [path.join(pub, 'journal'), path.join(pub, 'alias', '..', 'journal')]) {
        let blocked = false;
        try { createApp({env:{CI_GROK_JOURNAL_PATH:pathInStatic}, memoryFilePath:path.join(process.cwd(), 'ci')}); }
        catch (error) { blocked = /outside static root/.test(error.message); }
        if (!blocked) throw Error('static journal accepted');
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-e', script, root], { cwd:dir, encoding:'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('preflight rejects Ci journal aliases of integrity and lock sidecars', t => {
  for (const sidecar of ['integrity', 'lock']) {
    for (const alias of ['same', 'symlink', 'hardlink']) {
      for (const injected of [false, true]) {
        const h = harness(t);
        const protectedFile = `${h.env.CI_GROK_JOURNAL_PATH}.${sidecar}`;
        if (sidecar === 'lock') fs.writeFileSync(protectedFile, '');
        const original = fs.readFileSync(protectedFile, 'utf8');
        const ciFile = alias === 'same' ? protectedFile : path.join(h.dir, `ci-${sidecar}-${alias}`);
        if (alias === 'symlink') fs.symlinkSync(protectedFile, ciFile);
        if (alias === 'hardlink') fs.linkSync(protectedFile, ciFile);
        const orchestrator = injected ? { memoryStore: new MemoryStore(path.join(h.dir, 'other-main')) } : undefined;
        const originalLoad = MemoryStore.prototype.loadBuffer;
        let replays = 0;
        const mock = t.mock.method(MemoryStore.prototype, 'loadBuffer', function (...args) {
          replays++;
          return originalLoad.apply(this, args);
        });
        assert.throws(() => createApp({ env:h.env, grokContact:h.service, orchestrator,
          memoryFilePath:ciFile }), /journals must be separate/, `${sidecar}/${alias}/${injected}`);
        mock.mock.restore();
        assert.equal(replays, 0);
        assert.equal(fs.readFileSync(protectedFile, 'utf8'), original);
      }
    }
  }
});

test('preflight checks injected Ci stores against integrity and lock sidecars', t => {
  for (const sidecar of ['integrity', 'lock']) {
    for (const owner of ['orchestrator', 'kernel']) {
      const h = harness(t);
      const protectedFile = `${h.env.CI_GROK_JOURNAL_PATH}.${sidecar}`;
      if (sidecar === 'lock') fs.writeFileSync(protectedFile, '');
      const options = { env:h.env, grokContact:h.service, memoryFilePath:path.join(h.dir, 'other') };
      options[owner] = { memoryStore:{ filePath:protectedFile, identity:fs.statSync(protectedFile) } };
      assert.throws(() => createApp(options), /journals must be separate/, `${sidecar}/${owner}`);
      assert.equal(fs.existsSync(options.memoryFilePath), false);
    }
  }
});

test('integrity-sidecar alias introduced after startup blocks Grok dispatch', async t => {
  let calls = 0;
  const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
  const main = path.join(h.dir, 'main');
  const orchestrator = { memoryStore:new MemoryStore(main) };
  const app = createApp({ env:h.env, orchestrator, memoryFilePath:path.join(h.dir, 'kernel'), grokContact:h.service });
  fs.unlinkSync(main);
  fs.linkSync(`${h.env.CI_GROK_JOURNAL_PATH}.integrity`, main);
  const response = await request(app).post('/ci/maintainer/grok/send')
    .set('Authorization', ['Bearer', TOKEN].join(' '))
    .send({ task_id:id(), scope:'handshake', confirm_paid_request:true }).expect(200);
  assert.equal(response.body.status, 'blocked');
  assert.equal(fs.existsSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), true);
  assert.equal(calls, 0);
});

test('preflight rejects a dangling journal alias and an unknown injected kernel', t => {
  const h = harness(t);
  const dangling = path.join(h.dir, 'dangling');
  fs.symlinkSync(path.join(h.dir, 'missing-grok'), dangling);
  assert.throws(() => createApp({ env:{ ...h.env, CI_GROK_JOURNAL_PATH:path.join(h.dir, 'missing-grok') },
    memoryFilePath:dangling, grokFetchImpl:noNetwork }), /Journal path unavailable/);
  assert.throws(() => createApp({ env:h.env, memoryFilePath:path.join(h.dir, 'separate'),
    kernel:{}, grokContact:h.service }), /Journal identity unavailable/);
});

test('preflight uses the different Vercel orchestrator and kernel defaults', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-defaults-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const root = process.cwd();
  for (const kind of ['orchestrator', 'kernel']) {
    const file = kind === 'orchestrator'
      ? path.resolve('/tmp/ci-contact-kernel/ci-memory.jsonl')
      : path.join(dir, 'data', 'ci-memory.jsonl');
    const script = `
      const {createApp} = require(process.argv[1] + '/src/server');
      const {MemoryStore} = require(process.argv[1] + '/src/memoryStore');
      const originalLoad = MemoryStore.prototype.loadBuffer;
      let replays = 0;
      MemoryStore.prototype.loadBuffer = function (...args) { replays++; return originalLoad.apply(this, args); };
      process.env.VERCEL = '1';
      try {
        createApp({env:{CI_GROK_JOURNAL_PATH:process.argv[2]},
          grokFetchImpl:async () => {throw Error('network forbidden')}});
        process.exitCode = 1;
      } catch (error) {
        if (!/journals must be separate/.test(error.message)) throw error;
        if (replays) throw Error('orchestrator rehydrated before preflight');
        console.log('blocked before app creation');
      }
    `;
    const child = spawnSync(process.execPath, ['-e', script, root, file], {
      cwd:dir, env:{ ...process.env, VERCEL:'', CI_GROK_ENABLED:'false', CI_GROK_JOURNAL_PATH:'' }, encoding:'utf8',
    });
    assert.equal(child.status, 0, `${kind}: ${child.stderr}`);
    assert.equal(child.stdout.trim(), 'blocked before app creation');
  }
});

test('importing the factory does not replay the default journal before preflight', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-eager-import-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  fs.mkdirSync(path.join(dir, 'data'));
  const file = path.join(dir, 'data', 'ci-memory.jsonl');
  const taskId = id();
  fs.writeFileSync(file, JSON.stringify({ taskId, taskSnapshot:{ id:taskId,
    kind:'grok-handshake', status:'verified' } }) + '\n');
  const script = `
    const {MemoryStore} = require(process.argv[1] + '/src/memoryStore');
    let replays = 0;
    const original = MemoryStore.prototype.loadBuffer;
    MemoryStore.prototype.loadBuffer = function (...args) { replays++; return original.apply(this, args); };
    const app = require(process.argv[1] + '/src/server');
    let blocked = false;
    try { app.createApp({env:{CI_GROK_JOURNAL_PATH:process.argv[2]},
      memoryFilePath:process.argv[2], grokFetchImpl:async () => {throw Error('network forbidden')}}); }
    catch (error) { blocked = /journals must be separate/.test(error.message); }
    console.log(JSON.stringify({replays, blocked}));
  `;
  const child = spawnSync(process.execPath, ['-e', script, process.cwd(), file, taskId], {
    cwd:dir, env:{ ...process.env, VERCEL:'', CI_GROK_ENABLED:'false', CI_GROK_JOURNAL_PATH:'' },
    encoding:'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { replays:0, blocked:true });
});

test('an injected kernel journal is checked before constructing the default orchestrator', t => {
  const h = harness(t);
  const file = h.env.CI_GROK_JOURNAL_PATH;
  const kernel = { memoryStore: { filePath:file, identity:fs.statSync(file) } };
  let replays = 0;
  const original = MemoryStore.prototype.loadBuffer;
  const mock = t.mock.method(MemoryStore.prototype, 'loadBuffer', function (...args) {
    replays++;
    return original.apply(this, args);
  });
  assert.throws(() => createApp({ env:h.env, kernel, memoryFilePath:path.join(h.dir, 'other'),
    grokContact:h.service }), /journals must be separate/);
  mock.mock.restore();
  assert.equal(replays, 0);
  assert.equal(fs.existsSync(path.join(h.dir, 'other')), false);
});

test('unknown injected stores do not block unrelated routes when Grok is unconfigured', async () => {
  const app = createApp({ env:{}, orchestrator:{}, kernel:{ repoRegistry:{ list:() => [] } },
    grokFetchImpl:noNetwork });
  const response = await request(app).get('/ci/registry/repos').expect(200);
  assert.deepEqual(response.body.repositories, []);
});

test('main journal rename and hardlink changes after app initialization fail closed', async t => {
  for (const mutation of ['rename', 'hardlink', 'store-change']) {
    let calls = 0;
    const h = harness(t, {}, async () => { calls++; throw Error('network forbidden'); });
    const main = path.join(h.dir, 'main.jsonl');
    const orchestrator = { memoryStore: new MemoryStore(main) };
    const app = createApp({ env:h.env, orchestrator, grokContact:h.service });
    if (mutation === 'rename') {
      fs.renameSync(main, `${main}.old`);
      fs.writeFileSync(main, '');
    } else if (mutation === 'hardlink') {
      fs.unlinkSync(main);
      fs.linkSync(h.env.CI_GROK_JOURNAL_PATH, main);
    } else {
      orchestrator.memoryStore = {};
    }
    const response = await request(app).post('/ci/maintainer/grok/send')
      .set('Authorization', ['Bearer', TOKEN].join(' '))
      .send({ task_id:id(), scope:'handshake', confirm_paid_request:true }).expect(200);
    assert.equal(response.body.status, 'blocked', mutation);
    assert.equal(fs.readFileSync(h.env.CI_GROK_JOURNAL_PATH, 'utf8'), '');
    assert.equal(calls, 0);
  }
});

test('kernel journal identity is dynamically checked after app initialization and dispatch', async t => {
  for (const phase of ['before', 'settlement']) {
    let calls = 0, kernelFile;
    const h = harness(t, {}, async (_url, init) => {
      calls++;
      if (phase === 'settlement') {
        fs.renameSync(kernelFile, `${kernelFile}.old`);
        fs.writeFileSync(kernelFile, '');
      }
      return success(init);
    });
    const orchestrator = { memoryStore: new MemoryStore(path.join(h.dir, 'main')) };
    kernelFile = path.join(h.dir, 'kernel');
    const app = createApp({ env:h.env, orchestrator, memoryFilePath:kernelFile, grokContact:h.service });
    if (phase === 'before') {
      fs.unlinkSync(kernelFile);
      fs.linkSync(h.env.CI_GROK_JOURNAL_PATH, kernelFile);
    }
    const response = await request(app).post('/ci/maintainer/grok/send')
      .set('Authorization', ['Bearer', TOKEN].join(' '))
      .send({ task_id:id(), scope:'handshake', confirm_paid_request:true }).expect(200);
    assert.equal(response.body.status, phase === 'before' ? 'blocked' : 'uncertain');
    assert.equal(calls, phase === 'before' ? 0 : 1);
    assert.equal(fs.existsSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), true);
  }
});

test('settlement rechecks the main identity after mock dispatch', async t => {
  let calls = 0;
  let main;
  const h = harness(t, {}, async (_url, init) => {
    calls++;
    fs.renameSync(main, `${main}.old`);
    fs.writeFileSync(main, '');
    return success(init);
  });
  main = path.join(h.dir, 'main.jsonl');
  const orchestrator = { memoryStore: new MemoryStore(main) };
  const app = createApp({ env:h.env, orchestrator, grokContact:h.service });
  const taskId = id();
  const response = await request(app).post('/ci/maintainer/grok/send')
    .set('Authorization', ['Bearer', TOKEN].join(' '))
    .send({ task_id:taskId, scope:'handshake', confirm_paid_request:true }).expect(200);
  assert.equal(response.body.status, 'uncertain');
  assert.equal(new MemoryStore(h.env.CI_GROK_JOURNAL_PATH).latestTaskSnapshots()[0].status, 'reserved');
  assert.equal(fs.existsSync(`${h.env.CI_GROK_JOURNAL_PATH}.lock`), true);
  assert.equal(h.service.result(taskId).status, 'blocked');
  assert.equal(calls, 1);
});

test('an inconclusive handshake keeps only its receipt across restart and never dispatches twice', async t => {
  let calls = 0;
  const h = harness(t, {}, async (_url, init) => {
    calls++;
    return success(init, { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'wrong-private-output' }] }] });
  });
  const taskId = id();
  const result = await authorized(h.service, taskId);
  assert.equal(result.status, 'uncertain');
  assert.equal(result.provider_response_id, 'resp_test_123');
  assert.equal(result.output, undefined);
  const reopened = new GrokContact({ env: h.env, fetchImpl: noNetwork, testOnlyAllowEphemeralJournal: true });
  assert.deepEqual(reopened.result(taskId), result);
  assert.deepEqual(await authorized(reopened, taskId), result);
  assert.equal(reopened.status().verified, false);
  assert.ok(!fs.readFileSync(h.env.CI_GROK_JOURNAL_PATH, 'utf8').includes('wrong-private-output'));
  assert.equal(calls, 1);
});

test('authorized result lookups share a single per-client quota across task IDs', async t => {
  const h = harness(t);
  const app = createApp({ env: h.env, memoryFilePath: path.join(h.dir, 'ci.jsonl'),
    grokContact: h.service, rateLimit: { windowMs: 60000, maxRequests: 1 } });
  const read = () => request(app).get(`/ci/maintainer/grok/result/${id()}`).set('Authorization', ['Bearer', TOKEN].join(' '));
  await read().expect(200);
  await read().expect(429);
});
