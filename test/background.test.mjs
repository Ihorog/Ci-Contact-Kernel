import relay from '../src/queueRelay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import request from 'supertest';
import server from '../src/server.js';

test('Vercel queue survives Worker restart and runs without polling or external effects', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ci-queue-'));
  const { outputFiles } = await build({
    entryPoints: ['src/workerWithCiMcp.mjs'], bundle: true, format: 'esm', write: false
  });
  const start = () => new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: '2026-08-29',
    resourcePersistencePath: dir,
    durableObjects: { CI_LINK_SNAPSHOTS: { className: 'CiLinkSnapshots', useSQLite: true } },
    bindings: { CI_LINK_TOKEN: 'test-only' },
    outboundService() { throw new Error('no outbound calls'); }
  }));
  let mf = start();
  t.after(async () => {
    await mf.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const app = server.createApp({ env: { VERCEL: '1' }, fetchImpl: (url, opts) => {
    assert.equal(url.hostname, 'ci-vercel-queue.iglu963.workers.dev');
    return relay.fetch(new Request(url, opts), {
      KERNEL: { fetch: async req => mf.dispatchFetch(req.url, {
        method: req.method, headers: Object.fromEntries(req.headers),
        body: req.method === 'POST' ? await req.text() : undefined
      }) }
    });
  } });
  const api = request(app);
  const auth = { Authorization: 'Bearer test-only' };
  const payload = { signalId: 'once', message: 'status', type: 'fact' };
  await api.get('/ci/tasks').expect(401);
  await api.post('/ci/task').set('Authorization','Bearer wrong').send(payload).expect(401);
  const first = await api.post('/ci/task').set(auth).send(payload).expect(201);
  const { id, status } = first.body.task;
  assert.equal(status, 'QUEUED');
  await api.post('/ci/task').set(auth).send({ ...payload, message: 'changed' }).expect(409);
  const blocked = await api.post('/ci/signal').set(auth).send({
    type: 'deploy_action', permissions: { deployOrDeviceConfirm: true }, permissionLevel: 'L0_READ'
  }).expect(202);
  await new Promise(resolve => setTimeout(resolve, 1500));
  const check = async () => {
    const info = (await api.get('/ci/status').expect(200)).body;
    assert.equal(info.workerActive, true);
    assert.equal(info.durableStorage, true);
    assert.equal(info.totalTasks, 2);
    assert.equal(info.queueDepth, 0);
    assert.ok(info.lastRunAt);
    const read = (await api.get('/ci/task/' + id).set(auth).expect(200)).body.task;
    assert.equal(read.status, 'COMPLETED');
    assert.equal(read.verification.status, 'verified');
    const denied = (await api.get('/ci/task/' + blocked.body.task.id).set(auth).expect(200)).body.task;
    assert.equal(denied.status, 'BLOCKED');
    assert.match(denied.permissionDecision, /^BLOCKED/);
    const retry = await api.post('/ci/task').set(auth).send(payload).expect(200);
    assert.equal(retry.body.task.id, id);
    assert.equal(retry.body.replayed, true);
  };
  await check();
  await mf.dispose();
  mf = start();
  await check();
  const held = await api.post('/ci/task').set(auth).send({queue:false,message:'status'}).expect(201);
  assert.equal(held.body.task.status, 'CREATED');
  await api.post('/ci/task/' + held.body.task.id + '/run').set(auth).send({}).expect(200);
  assert.equal((await api.get('/ci/tasks').set(auth).expect(200)).body.tasks.length, 3);
});

test('queue outages cannot fall back to a local acceptance', async () => {
  const app = server.createApp({env:{VERCEL:'1'},fetchImpl: async () => { throw new Error(); }});
  await request(app).get('/ci/status').expect(503);
  await request(app).post('/ci/task').set('Authorization','Bearer test-only').send({message:'status'}).expect(503);
});
