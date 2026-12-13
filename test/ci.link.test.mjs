import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../src/workerWithCiMcp.mjs';

function makeKv() {
  const values = new Map();
  return {
    async get(key, options = {}) {
      const value = values.get(key);
      if (value === undefined) return null;
      return options.type === 'json' ? JSON.parse(value) : value;
    },
    async put(key, value) {
      values.set(key, value);
    },
  };
}

function makeEnv() {
  return {
    CI_LINK_TOKEN: 'test-ci-link-token',
    CI_MEMORY_KV: makeKv(),
    ASSETS: {
      async fetch() {
        return new Response('asset', { status: 200 });
      },
    },
  };
}

function authHeaders(extra = {}) {
  return {
    authorization: 'Bearer test-ci-link-token',
    'content-type': 'application/json',
    ...extra,
  };
}

test('Ci Link fails closed when auth is not configured', async () => {
  const response = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'status' }),
  }), { CI_MEMORY_KV: makeKv() });
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.error, 'ci_link_auth_not_configured');
});

test('Ci Link rejects an invalid bearer token', async () => {
  const response = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'status' }),
  }), makeEnv());
  assert.equal(response.status, 401);
});

test('Ci Link stores a sanitized coordinate snapshot', async () => {
  const env = makeEnv();
  const response = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      mode: 'sync',
      source: 'chatgpt.ci',
      surface: {
        tools: ['web', 'github'],
        connectors: ['GitHub'],
        apiKey: 'must-not-survive',
        nested: { password: 'must-not-survive', status: 'active' },
      },
    }),
  }), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.link.coordinate, 'CI.LINK');
  assert.equal(body.link.contract, 'ci-link/v1');
  assert.equal(body.link.durableSnapshot, true);
  assert.deepEqual(body.surface.tools, ['web', 'github']);
  assert.equal(Object.hasOwn(body.surface, 'apiKey'), false);
  assert.equal(Object.hasOwn(body.surface.nested, 'password'), false);
  assert.equal(body.surface.nested.status, 'active');

  const readBack = await worker.fetch(new Request('https://example.test/ci', {
    headers: { authorization: 'Bearer test-ci-link-token' },
  }), env);
  const readBody = await readBack.json();
  assert.equal(readBack.status, 200);
  assert.deepEqual(readBody.surface.tools, ['web', 'github']);
});

test('Ci Link carries intent through the existing Ci control plane', async () => {
  const env = makeEnv();
  const response = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      mode: 'contact',
      source: 'chatgpt.ci',
      intent: 'Перевір актуальний стан Ci',
      context: { project: 'ci+' },
      surface: { actionSurface: 'verified-at-contact' },
    }),
  }), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.link.state, 'VERIFIED_CONTACT');
  assert.equal(body.task.classification, 'fact');
  assert.equal(body.task.status, 'COMPLETED');
  assert.equal(body.evidence.taskId, body.task.id);
  assert.equal(body.evidence.verification.status, 'verified');
});

test('dedicated KV restores the snapshot in another session without rewriting it', async () => {
  const store = makeKv();
  const data = { mode: 'sync', principal: 'probe', surface: { marker: 'persisted' } };
  const result = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(data),
  }), { ...makeEnv(), CI_LINK_KV: store });
  assert.equal(result.status, 200);
  const env = { ...makeEnv(), CI_LINK_KV: { get: store.get, put: assert.fail } };
  for (const principal of ['probe', 'other']) {
    const response = await worker.fetch(new Request('https://example.test/ci', {
      headers: authHeaders({ 'x-ci-principal': principal }),
    }), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.link.durableSnapshot, principal === 'probe');
    assert.deepEqual(body.surface, principal === 'probe' ? data.surface : null);
  }
});

test('a failed snapshot read cannot overwrite prior context', async () => {
  let writes = 0;
  const response = await worker.fetch(new Request('https://example.test/ci', {
    method: 'POST', headers: authHeaders(), body: '{"mode":"sync"}',
  }), { ...makeEnv(), CI_LINK_KV: {
    async get() { throw new Error('offline'); },
    async put() { writes++; },
  } });
  assert.equal(response.status, 503);
  assert.equal(writes, 0);
});

test('Ci Link source labels cannot turn a status query into a deployment or authorize one', async () => {
  for (const [intent, classification, status] of [
    ['Перевір актуальний стан Ci', 'fact', 'COMPLETED'],
    ['Deploy a release', 'deploy_action', 'BLOCKED'],
  ]) {
    const response = await worker.fetch(new Request('https://example.test/ci', {
      method: 'POST', headers: authHeaders(),
      body: JSON.stringify({ source: 'github.actions.deploy', intent }),
    }), makeEnv());
    const { task } = await response.json();
    assert.equal(task.source, 'ci.link:github.actions.deploy');
    assert.equal(task.classification, classification);
    assert.equal(task.status, status);
  }
});

test('legacy snapshots remain readable when introducing a dedicated binding', async () => {
  const env = makeEnv();
  await env.CI_MEMORY_KV.put('ci_link:owner', JSON.stringify({ surface: { prior: true } }));
  env.CI_LINK_KV = makeKv();
  const response = await worker.fetch(new Request('https://example.test/ci', { headers: authHeaders() }), env);
  assert.deepEqual((await response.json()).surface, { prior: true });
});

test('a delayed write cannot replace a newer snapshot for the same principal', async () => {
  const { CiLinkSnapshots } = await import('../src/ciLink.mjs');
  const values = new Map();
  const ctx = {
    blockConcurrencyWhile: callback => callback(),
    storage: {
      get: key => values.get(key), put: (key, value) => values.set(key, value),
      async setAlarm() {}, delete: key => values.delete(key),
    },
  };
  const env = { CI_LINK_KV: makeKv() };
  const object = new CiLinkSnapshots(ctx, env);
  const key = 'ci_link:owner';
  function write(time) {
    const state = { lastSeenAt: time, lastSnapshotAt: time, surface: { time } };
    return object.fetch(new Request('https://snapshot.internal/', {
      method: 'POST', body: JSON.stringify({ key, state }),
    }));
  }
  const latest = '2026-12-13T00:00:02.000Z';
  assert.equal((await write(latest)).status, 200);
  assert.equal((await write('2026-12-13T00:00:01.000Z')).status, 409);
  assert.equal((await env.CI_LINK_KV.get(key, { type: 'json' })).surface.time, latest);
  values.get('latest').expires = 0;
  await object.alarm();
  assert.equal(values.has('latest'), false);
});
