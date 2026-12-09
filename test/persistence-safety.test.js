'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MemoryStore } = require('../src/memoryStore');
const failure = { code: 'CI_PERSISTENCE_UNAVAILABLE' };
function journal(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'journal.jsonl');
}
function record(id, status = 'COMPLETED') {
  return { taskId: id, taskSnapshot: { id, idempotencyKey: 'key:' + id, status,
    createdAt: '2026-01-01T00:00:00.000Z', result: { outcome: 'ok' } } };
}
function seed(file, records) {
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
}

test('store: full recovery index, bounded recent buffer, latest wins', t => {
  const file = journal(t);
  seed(file, [record('old', 'RUNNING'), record('old'), ...Array.from({length: 2101}, (_, i) => record('filler-' + i))]);
  const store = new MemoryStore(file);
  assert.equal(store.all().length, 2000);
  assert.equal(store.latestTaskSnapshots().length, 2102);
  assert.equal(store.latestTaskSnapshots().find(r => r.id === 'old').status, 'COMPLETED');
});

test('store: write failure is sticky, flush rejects, no later write or false record', async t => {
  const file = journal(t);
  const store = new MemoryStore(file);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => store.append(record('lost')), failure);
  await assert.rejects(store.flush(), failure);
  fs.rmdirSync(file);
  fs.writeFileSync(file, '');
  assert.throws(() => store.append(record('later')), failure);
  await assert.rejects(store.flush(), failure);
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  assert.equal(store.recent().length, 0);
});

test('store: fsync failure is sticky even if bytes reached the file', async t => {
  const store = new MemoryStore(journal(t));
  const mock = t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('injected EIO'), {code:'EIO'}); });
  assert.throws(() => store.append(record('uncertain')), failure);
  mock.mock.restore();
  await assert.rejects(store.flush(), failure);
  assert.equal(store.recent().length, 0);
  assert.throws(() => store.append(record('later')), failure);
});

test('store: corrupt interior or torn tail never silently drops history', t => {
  const file = journal(t);
  for (const damaged of ['{broken}\n', '{"taskId":']) {
    fs.writeFileSync(file, JSON.stringify(record('old')) + '\n' + damaged);
    assert.throws(() => new MemoryStore(file), failure);
  }
});

test('store: acknowledged records survive reopen', async t => {
  const file = journal(t);
  const store = new MemoryStore(file);
  store.append(record('a', 'RUNNING'));
  store.append(record('a'));
  await store.flush();
  assert.equal(new MemoryStore(file).latestTaskSnapshots()[0].status, 'COMPLETED');
});

test('runtime: old operation identity, evidence and terminal replay survive 2101 later tasks', async t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const original = new CiOrchestrator({memoryFilePath:file});
  const task = original.createTask({signalId:'historic', fact:true}, 'test', false);
  const done = await original.runTaskNow(task.id);
  assert.equal(done.status, 'COMPLETED');
  const evidence = JSON.parse(JSON.stringify(done.verificationResults));
  fs.appendFileSync(file, Array.from({length:2101}, (_,i) => JSON.stringify(record('later-' + i))).join('\n') + '\n');
  const recovered = new CiOrchestrator({memoryFilePath:file, maxTasksInMemory:1});
  const replay = recovered.createTask({signalId:'historic',fact:true}, 'test', true);
  assert.equal(replay.id, task.id);
  assert.deepEqual(replay.verificationResults,evidence);
  const bytes = fs.readFileSync(file);
  recovered._runHandler = async () => assert.fail('terminal replay must not enter executor');
  assert.equal((await recovered.runTaskNow(task.id)).status,'COMPLETED');
  assert.deepEqual(fs.readFileSync(file),bytes);
});

test('runtime: ambiguous restart stays UNKNOWN and cannot re-enter handler', async t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const first = new CiOrchestrator({memoryFilePath:file});
  const task = first.createTask({signalId:'uncertain',fact:true}, 'test', false);
  first.transition(task,'RUNNING');
  const next = new CiOrchestrator({memoryFilePath:file});
  next._runHandler = async () => assert.fail('ambiguous replay must not execute');
  assert.equal(next.createTask({signalId:'uncertain',fact:true}).id,task.id);
  const result = await next.runTaskNow(task.id);
  assert.equal(result.status,'UNKNOWN');
  assert.match(result.nextSuggestedAction,/verify external state/i);
});

test('runtime: failure at RUNNING boundary prevents executor entry', async t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const ci = new CiOrchestrator({memoryFilePath:file});
  ci.createTask({signalId:'no-write',fact:true});
  ci._runHandler = async () => assert.fail('executor entered before durable RUNNING');
  fs.unlinkSync(file); fs.mkdirSync(file);
  await assert.rejects(ci.processNext(),failure);
  await assert.rejects(ci.flushPersistence(),failure);
  assert.throws(() => ci.createTask({signalId:'later',fact:true}),failure);
});

test('runtime: terminal write failure after executor leaves operation ambiguous on restart', async t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const ci = new CiOrchestrator({memoryFilePath:file});
  const task = ci.createTask({signalId:'post-exec',fact:true});
  let calls=0;
  const append = ci.memoryStore.append.bind(ci.memoryStore);
  ci.memoryStore.append = r => r.statusAfter === 'COMPLETED'
    ? ci.memoryStore.fail(new Error('injected ENOSPC')) : append(r);
  ci._runHandler = async () => { calls++; return {outcome:'ok'}; };
  await assert.rejects(ci.runTaskNow(task.id),failure);
  assert.equal(calls,1);
  const recovered = new CiOrchestrator({memoryFilePath:file});
  recovered._runHandler = async () => assert.fail('duplicate executor call');
  assert.equal(recovered.createTask({signalId:'post-exec',fact:true}).id,task.id);
  assert.equal((await recovered.runTaskNow(task.id)).status,'UNKNOWN');
});

test('runtime: explicit resume of recovered queued operation executes once', async t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const first = new CiOrchestrator({memoryFilePath:file});
  const task = first.createTask({signalId:'queued',fact:true});
  const recovered = new CiOrchestrator({memoryFilePath:file});
  assert.equal(recovered.queue.length,0);
  let calls=0;
  recovered._runHandler = async () => {calls++; return {outcome:'ok'};};
  assert.equal((await recovered.runTaskNow(task.id)).status,'COMPLETED');
  await recovered.runTaskNow(task.id);
  assert.equal(calls,1);
});

test('runtime: duplicate historical key across distinct tasks blocks startup', t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const file = journal(t);
  const a=record('a'), b=record('b'); b.taskSnapshot.idempotencyKey=a.taskSnapshot.idempotencyKey;
  seed(file,[a,b]);
  assert.throws(() => new CiOrchestrator({memoryFilePath:file}), failure);
});

test('runtime: API returns 503, not accepted or verified, when persistence fails', async t => {
  const request=require('supertest');
  const {createApp}=require('../src/server');
  const file=journal(t);
  const app=createApp({memoryFilePath:file});
  fs.unlinkSync(file); fs.mkdirSync(file);
  await request(app).post('/ci/signal').send({signalId:'failed',fact:true}).expect(503);
  await request(app).post('/ci/signal').send({signalId:'failed',fact:true}).expect(503);
  await request(app).get('/ci/status').expect(503);
});

test('store: deleted journal is not silently recreated by append', async t => {
  const file = journal(t);
  const store = new MemoryStore(file);
  store.append(record('old'));
  fs.unlinkSync(file);
  assert.throws(() => store.append(record('new')), failure);
  await assert.rejects(store.flush(), failure);
  assert.equal(fs.existsSync(file), false);
});

test('store: replaced journal is not silently accepted', t => {
  const file = journal(t);
  const store = new MemoryStore(file);
  store.append(record('old'));
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, '');
  assert.throws(() => store.append(record('new')), failure);
  assert.equal(fs.readFileSync(file,'utf8'), '');
});

test('runtime: live eviction cannot destroy idempotency identity', t => {
  const { CiOrchestrator } = require('../src/ciOrchestrator');
  const ci = new CiOrchestrator({memoryFilePath:journal(t), maxTasksInMemory:1});
  const first = ci.createTask({signalId:'first',fact:true}, 'test', false);
  ci.createTask({signalId:'second',fact:true}, 'test', false);
  assert.equal(ci.createTask({signalId:'first',fact:true}).id, first.id);
});

test('store: concurrent exclusive creation preserves existing journal and recovery', t => {
  const file = journal(t);
  const open = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (target === file && flags === 'wx') seed(file, [record('first')]);
    return open.call(fs, target, flags, ...args);
  });
  const store = new MemoryStore(file);
  mock.mock.restore();
  assert.equal(store.latestTaskSnapshots()[0].id, 'first');
  store.append(record('second'));
  assert.deepEqual(new MemoryStore(file).latestTaskSnapshots().map(r => r.id), ['first', 'second']);
});

test('store: exclusive creation errors other than a regular-file race fail closed', t => {
  const file = journal(t);
  const open = fs.openSync;
  const denied = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (target === file && flags === 'wx') throw Object.assign(new Error('injected EACCES'), {code:'EACCES'});
    return open.call(fs, target, flags, ...args);
  });
  assert.throws(() => new MemoryStore(file), failure);
  denied.mock.restore();
  const directoryRace = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (target === file && flags === 'wx') fs.mkdirSync(file);
    return open.call(fs, target, flags, ...args);
  });
  assert.throws(() => new MemoryStore(file), failure);
  directoryRace.mock.restore();
});
