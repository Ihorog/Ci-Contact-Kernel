import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker, { CiLinkSnapshots } from '../src/workerWithCiMcp.mjs';

const base = 'https://ciplus.cimeika.com.ua';
const issuer = 'https://cimeika.cloudflareaccess.com';

test('CI-POINT-001: private status reads existing SQLite, public stays isolated', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-private-status-'));
  const path = join(dir, 'process.sqlite');
  let db = new DatabaseSync(path);
  let alarms = 0;
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const storage = {
    sql: { exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows, one: () => rows[0] };
    } },
    setAlarm: async () => { alarms++; },
  };
  const obj = new CiLinkSnapshots({ storage, blockConcurrencyWhile: fn => fn() }, {});
  let reads = 0;
  const binding = { idFromName(name) { assert.equal(name, 'ci_process:mcp'); return name; },
    get() { return { fetch: request => { reads++; return obj.fetch(request); } }; } };
  const keys = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const jwks = JSON.stringify({ keys: [{ ...jwk, kid: 'test', alg: 'RS256' }] });
  const env = { CI_LINK_SNAPSHOTS: binding, CI_MCP_TOKEN: 'test-only', CI_MCP_WRITE_ENABLED: 'true',
    CI_PRIVATE_MCP_ENABLED: 'true', CI_ACCESS_ISSUER: issuer, CI_ACCESS_AUD: 'test-audience',
    CI_KAZKAR_EMAIL: 'owner@example.test', CI_ACCESS_JWKS: jwks,
    CI_ACCESS_JWKS_VALID_UNTIL: new Date(Date.now() + 60_000).toISOString() };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline; pinned test keys'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  async function assertion(email = env.CI_KAZKAR_EMAIL) {
    const now = Math.floor(Date.now() / 1000);
    const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
    const data = encode({ alg: 'RS256', kid: 'test' }) + '.' +
      encode({ iss: issuer, aud: [env.CI_ACCESS_AUD], sub: 'test-owner', email, type: 'app', iat: now, exp: now + 60 });
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, Buffer.from(data));
    return data + '.' + Buffer.from(sig).toString('base64url');
  }
  async function call(name, args = {}, headers = {}, url = '/mcp/ci', bindings = env) {
    const response = await worker.fetch(new Request(base + url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), bindings);
    return { status: response.status, body: await response.json() };
  }
  const owner = { 'cf-access-jwt-assertion': await assertion() };
  const privatePath = '/mcp/ci/private';
  const privateStatus = async (bindings = env) => (await call('ci_status', {}, owner, privatePath, bindings)).body.result;
  const pub = (await call('ci_status')).body.result.structuredContent;
  assert.equal(pub.durableStorage, false);
  assert.equal(pub.taskCountScope, 'public-isolate');
  assert.equal(reads, 0);
  assert.equal((await call('ci_status', {}, {}, privatePath)).status, 403);
  assert.equal((await call('ci_status', {}, { 'cf-access-jwt-assertion': await assertion('other@example.test') }, privatePath)).status, 403);
  assert.equal(reads, 0);
  const empty = (await privateStatus()).structuredContent;
  assert.equal(empty.durableStorage, true);
  assert.equal(empty.taskCountScope, 'private-mcp');
  assert.equal(empty.taskCount, 0);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='processes'").all().length, 0);
  assert.equal(alarms, 0);

  const signal = { signalId: 'private-status-test-1', classification: 'fact', message: 'synthetic' };
  const resolved = (await call('ci_resolve', { signal }, owner, privatePath)).body.result.structuredContent.task;
  assert.ok(resolved.id);
  assert.equal(alarms, 1);
  db.close();
  db = new DatabaseSync(path);
  const result = (await privateStatus()).structuredContent;
  assert.equal(result.durableStorage, true);
  assert.equal(result.storage, 'cloudflare-durable-object-sqlite');
  assert.equal(result.taskCountScope, 'private-mcp');
  assert.equal(result.taskCount, 1);
  assert.equal(alarms, 1);
  assert.equal((await call('ci_status')).body.result.structuredContent.taskCount, 0);
  assert.equal((await call('ci_state', { task_id: resolved.id })).body.result.isError, true);
  assert.equal((await call('ci_state', { task_id: resolved.id }, owner, privatePath)).body.result.structuredContent.task.id, resolved.id);
  const bearer = (await call('ci_status', {}, { authorization: 'Bearer test-only' })).body.result.structuredContent;
  assert.equal(bearer.durableStorage, true);
  assert.equal(bearer.taskCount, 1);
  const unavailable = await privateStatus({ ...env, CI_LINK_SNAPSHOTS: {
    idFromName: x => x, get() { throw new Error('unavailable'); },
  } });
  assert.equal(unavailable.isError, true);
  assert.equal((await call('ci_status', {}, owner, privatePath, { ...env, CI_LINK_SNAPSHOTS: undefined })).status, 503);
});
