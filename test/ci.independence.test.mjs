import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const base = 'https://ciplus.cimeika.com.ua';
const developer = 'test-developer';
const user = 'test-user';

test('CI-MCP-INDEPENDENCE-001 • isolated Worker, durable replay and privacy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-mcp-'));
  const { outputFiles } = await build({
    entryPoints: ['src/workerWithCiMcp.mjs'], bundle: true, format: 'esm', write: false,
  });
  const keys = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const issuer = 'https://test.cloudflareaccess.com';
  const email = 'admin@example.test';
  async function assertion(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: ['neuro'], sub: 'owner', email, type: 'app', exp: now + 120, iat: now, ...overrides };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const data = encode({ alg: 'RS256', kid: 'one' }) + '.' + encode(claims);
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, Buffer.from(data));
    return { 'cf-access-jwt-assertion': data + '.' + Buffer.from(signature).toString('base64url') };
  }
  let outbound = 0;
  const start = () => new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: '2026-08-29',
    outboundService() { outbound++; return new Response(null, { status: 503 }); },
    resourcePersistencePath: dir,
    durableObjects: { CI_LINK_SNAPSHOTS: { className: 'CiLinkSnapshots', useSQLite: true } },
    kvNamespaces: ['CI_LINK_KV'],
    bindings: {
      CI_ACCESS_ISSUER: issuer, CI_ACCESS_AUD: 'neuro', CI_KAZKAR_EMAIL: email,
      CI_ACCESS_JWKS: JSON.stringify({ keys: [{ ...jwk, kid: 'one' }] }),
      CI_MCP_TOKEN: developer, CI_MCP_WRITE_ENABLED: 'true', CI_LINK_TOKEN: user },
  }));

  let mf = start();
  t.after(async () => {
    await mf.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (path, body, token, headers = {}) => mf.dispatchFetch(base + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { ...headers, 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
  });
  let id = 0;
  async function rpc(method, params, token) {
    const response = await post('/mcp/ci', { jsonrpc: '2.0', id: ++id, method, params }, token);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.result, JSON.stringify(body.error));
    return body.result;
  }
  const call = (name, args = {}, token) => rpc('tools/call', { name, arguments: args }, token);
  const init = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.equal((await post('/mcp/ci', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await rpc('tools/list')).tools.map(x => x.name), ['ci_status', 'ci_state', 'ci_verify']);
  const publicHealth = (await call('ci_status')).structuredContent;
  assert.equal(publicHealth.workerActive, true);
  assert.equal(publicHealth.durableStorage, false);
  assert.equal(publicHealth.taskCountScope, 'public-isolate');
  const privateHealth = (await call('ci_status', {}, developer)).structuredContent;
  assert.equal(privateHealth.durableStorage, true);
  assert.equal(privateHealth.taskCountScope, 'private-mcp');
  assert.equal(privateHealth.taskCount, 0);
  assert.equal((await call('ci_verify', { task_id: 'missing' })).isError, true);
  const signal = { signalId: 'op-1', message: 'private marker' };
  const resolve = () => call('ci_resolve', { signal }, developer);
  assert.equal((await call('ci_resolve', { signal }, user)).isError, true);
  const results = await Promise.all([resolve(), resolve()]);
  const task = results[0].structuredContent.task;
  assert.ok(task?.id, JSON.stringify(results));
  assert.equal(results[1].structuredContent.task.id, task.id);
  assert.equal(results.filter(x => x.structuredContent.replayed).length, 1);
  const link = await post('/ci', { intent: 'link private marker', signalId: signal.signalId }, user);
  assert.equal(link.status, 200);
  const other = (await link.json()).task;
  assert.notEqual(other.id, task.id);
  assert.deepEqual((await call('ci_state')).structuredContent.tasks, []);
  assert.equal((await mf.dispatchFetch(base + '/ci/task/' + task.id)).status, 404);
  assert.equal((await mf.dispatchFetch(base + '/ci/task/' + other.id)).status, 404);

  await mf.dispose();
  mf = start();
  const restartedHealth = (await call('ci_status', {}, developer)).structuredContent;
  assert.equal(restartedHealth.durableStorage, true);
  assert.equal(restartedHealth.storage, 'cloudflare-durable-object-sqlite');
  assert.equal(restartedHealth.taskCount, 1);
  assert.equal((await call('ci_status')).structuredContent.taskCount, 0);
  assert.equal((await resolve()).structuredContent.replayed, true);
  const reordered = { message: signal.message, signalId: signal.signalId };
  assert.equal((await call('ci_resolve', { signal: reordered }, developer)).structuredContent.task.id, task.id);
  assert.equal((await call('ci_resolve', { signal: {} }, developer)).isError, true);
  const args = { task_id: task.id };
  assert.deepEqual((await call('ci_state', args, developer)).structuredContent.task, task);
  assert.deepEqual((await call('ci_verify', args, developer)).structuredContent.verification, task.verification);
  assert.deepEqual((await call('ci_execute', args, developer)).structuredContent.task, task);
  assert.equal((await call('ci_resolve', { signal: { ...signal, message: 'different' } }, developer)).isError, true);
  assert.equal((await call('ci_state', {}, developer)).structuredContent.tasks.length, 1);
  assert.equal((await call('ci_state', { task_id: other.id }, developer)).isError, true);
  assert.equal((await call('ci_state', args)).isError, true);
  assert.deepEqual((await call('ci_state')).structuredContent.tasks, []);
  const publicStatus = await post('/ci/neuro', { intent: '@Ci Шо в нас', role: 'kazkar' }, null,
    { origin: 'https://app.cimeika.com.ua' });
  const status = await publicStatus.json();
  assert.equal(status.role, 'user');
  assert.equal(status.tool, 'ci_status');
  assert.equal(status.result.workerActive, true);
  assert.equal((await post('/ci/neuro', { intent: 'status' }, null, { origin: 'https://cimeika.com.ua.example.com' })).status, 403);
  const read = { tool: 'ci_state', arguments: args };
  assert.equal((await post('/ci/neuro', read, developer)).status, 400);
  const admin = (headers, token = developer) => post('/ci/neuro/admin', read, token, headers);
  assert.equal((await admin({ 'cf-access-authenticated-user-email': email })).status, 403);
  for (const claims of [{ email: 'user@example.test' }, { exp: 1 }, { aud: ['other'] }, { iss: 'other' }]) {
    assert.equal((await admin(await assertion(claims))).status, 403);
  }
  const signed = await assertion();
  assert.equal((await admin(signed, user)).status, 403);
  const authorized = await (await admin(signed)).json();
  assert.equal(authorized.role, 'kazkar');
  assert.deepEqual(authorized.result.task, task);
  assert.equal(outbound, 0);
});
