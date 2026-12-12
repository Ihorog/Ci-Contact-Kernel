'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const hub = require('../src/ciHub');
const { MemoryStore } = require('../src/memoryStore');
const { isolatedContact } = require('../tools/telegram118');

const secret = 's'.repeat(40);
const chat = { id: -100, type: 'supergroup' };
const bot = { id: 7, is_bot: true };
function update(id = 1, patch = {}) {
  return { update_id: id, message: { message_id: 10 + id, chat,
    message_thread_id: 3, from: { id: 12, is_bot: false },
    text: '/ci@Cimeika_bot synthetic-first', ...patch } };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci118-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'contact.jsonl');
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  const spends = [], calls = [], sends = [], messages = [];
  const options = {
    directory, key: crypto.randomBytes(32),
    config: { secret, botId: '7', bindings: [
      { chatId: '-100', userId: '12' }, { chatId: '-100', userId: '13' },
      { chatId: '-101', userId: '12' }] },
    reserveSpend(grant) {
      spends.push(grant);
      return { authorized: grant.model === 'mock' && grant.maxOutputTokens === 512,
        operationId: grant.operationId };
    },
    mockGpt(operationId, url, options) {
      const body = JSON.parse(options.body);
      calls.push({ operationId, body });
      return Response.json({ status: 'completed', id: 'mock-' + calls.length,
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'synthetic-answer-' + calls.length }] }] });
    },
    mockTelegram(operationId, request) {
      sends.push({ operationId, request });
      const result = { message_id: 100 + sends.length, chat, from: bot,
        message_thread_id: request.message_thread_id, text: request.text,
        reply_to_message: { message_id: request.reply_parameters.message_id } };
      messages.push(result);
      return { ok: true, result };
    }
  };
  return { options, file, spends, calls, sends, messages,
    open: overrides => isolatedContact({ ...options, ...overrides }),
    snapshots: () => new MemoryStore(file).latestTaskSnapshots() };
}

test('command → Ci → GPT → topic, then reply after journal reopen, replay both', async t => {
  const f = fixture(t);
  const prior = hub.modules.get('orchestrator');
  const events = [];
  const listener = event => events.push(event);
  hub.on('task.status.changed', listener);
  t.after(() => hub.off('task.status.changed', listener));
  const receive = f.open();
  const [first, concurrent] = await Promise.all([receive(secret, update()), receive(secret, update())]);
  assert.equal(first.code, 'COMPLETED');
  assert.equal(concurrent.code, 'duplicate');
  const reply = update(2, { text: 'synthetic-next',
    reply_to_message: { ...f.messages[0], text: 'untrusted-quote' } });
  const second = await f.open()(secret, reply);
  assert.equal(second.code, 'COMPLETED');
  assert.notEqual(first.operationId, second.operationId);
  for (const u of [update(), reply]) assert.equal((await f.open()(secret, u)).code, 'duplicate');
  const tasks = f.snapshots();
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].payload.parentId, first.operationId);
  for (const stage of [f.spends, f.calls, f.sends]) {
    assert.deepEqual(stage.map(x => x.operationId), [first.operationId, second.operationId]);
  }
  for (const [i, task] of tasks.entries()) {
    assert.equal(task.id, f.calls[i].operationId);
    assert.equal(task.idempotencyKey, 'telegram:7:' + (i + 1));
    assert.equal(task.status, 'COMPLETED');
    assert.equal(task.verification.method, 'mock_receipt');
    assert.deepEqual(task.verificationResults.map(v => v.evidence.operationId), [task.id, task.id]);
    assert.equal(f.calls[i].body.store, false);
    assert.equal(f.spends[i].input, f.calls[i].body.input);
    assert.deepEqual(f.sends[i].request, { chat_id: '-100', message_thread_id: 3,
      text: 'synthetic-answer-' + (i + 1),
      reply_parameters: { message_id: 11 + i, allow_sending_without_reply: false } });
  }
  assert.equal(f.calls[0].body.input, 'synthetic-first');
  assert.deepEqual(JSON.parse(f.calls[1].body.input), {
    previous: { user: 'synthetic-first', assistant: 'synthetic-answer-1' }, current: 'synthetic-next' });
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8') + JSON.stringify([first, second]),
    /synthetic|untrusted-quote|ssssssss|chat_id|message_thread_id/);
  assert.deepEqual(events, []);
  assert.equal(hub.modules.get('orchestrator'), prior);
});

test('two different updates with identical text remain separate operations', async t => {
  const f = fixture(t);
  const receive = f.open();
  for (const id of [1, 2]) assert.equal((await receive(secret, update(id))).code, 'COMPLETED');
  assert.equal(new Set(f.sends.map(s => s.operationId)).size, 2);
});

test('unauthorized, unrelated and forged replies do not read context or dispatch', async t => {
  const f = fixture(t);
  const receive = f.open();
  assert.equal((await receive('bad', update())).status, 401);
  assert.equal((await receive(secret, update())).code, 'COMPLETED');
  const r = f.messages[0];
  const other = { ...chat, id: -101 };
  for (const patch of [
    { from: { id: 14, is_bot: false } }, { from: { id: 13, is_bot: false } },
    { reply_to_message: null }, { reply_to_message: { ...r, message_id: 500 } },
    { reply_to_message: { ...r, from: { ...bot, id: 8 } } },
    { reply_to_message: { ...r, from: { ...bot, is_bot: false } } },
    { chat: other, reply_to_message: { ...r, chat: other } },
    { message_thread_id: 4, reply_to_message: { ...r, message_thread_id: 4 } },
    { message_thread_id: 0 }, { text: '/ci@other hello' }, { chat: { ...chat, type: 'channel' } }
  ]) {
    assert.equal((await receive(secret, update(2, { text: 'next', reply_to_message: r, ...patch }))).code, 'ignored');
  }
  assert.deepEqual([f.spends.length, f.calls.length, f.sends.length, f.snapshots().length], [1, 1, 1, 1]);
});

test('wrong grant identity blocks dispatch', async t => {
  const f = fixture(t);
  const receive = f.open({ reserveSpend: () => ({ authorized: true, operationId: 'other' }) });
  assert.equal((await receive(secret, update())).code, 'BLOCKED');
  assert.equal(f.calls.length + f.sends.length, 0);
});

test('ambiguous GPT dispatch cannot be retried on replay', async t => {
  const f = fixture(t);
  const receive = f.open({ mockGpt() { throw new Error('ambiguous'); } });
  assert.equal((await receive(secret, update())).code, 'UNKNOWN');
  assert.equal((await f.open()(secret, update())).code, 'duplicate');
  assert.equal(f.spends.length, 1);
  assert.equal(f.sends.length, 0);
});

for (const fault of ['timeout', 'topic', 'chat', 'bot', 'target', 'text']) {
  test('unverified Telegram ' + fault + ' cannot complete, seed context or resend', async t => {
    const f = fixture(t);
    const receive = f.open({ mockTelegram(...args) {
      const receipt = f.options.mockTelegram(...args);
      if (fault === 'timeout') throw new Error('ambiguous');
      Object.assign(receipt.result, {
        topic: { message_thread_id: 4 }, chat: { chat: { id: -101 } },
        bot: { from: { ...bot, id: 8 } }, target: { reply_to_message: { message_id: 1 } },
        text: { text: 'wrong' }
      }[fault]);
      return receipt;
    } });
    assert.equal((await receive(secret, update())).code, 'UNKNOWN');
    assert.equal((await f.open()(secret, update())).code, 'duplicate');
    const reply = { message_id: 101, chat, from: bot, message_thread_id: 3 };
    assert.equal((await receive(secret, update(2, { text: 'next', reply_to_message: reply }))).code, 'ignored');
    assert.deepEqual([f.calls.length, f.sends.length], [1, 1]);
    assert.equal(f.snapshots()[0].status, 'UNKNOWN');
  });
}

test('missing, exposed, locked or torn journal fails closed before spend', async t => {
  const f = fixture(t);
  const receive = f.open();
  const locked = path.join(f.options.directory, 'writer.lock');
  fs.mkdirSync(locked);
  const check = async () => assert.equal((await receive(secret, update())).status, 503);
  await check();
  fs.rmdirSync(locked);
  fs.chmodSync(f.file, 0o644);
  await check();
  fs.chmodSync(f.file, 0o600);
  fs.appendFileSync(f.file, '{');
  await check();
  fs.unlinkSync(f.file);
  await check();
  assert.equal(f.spends.length, 0);
});

test('fresh process reopens private context and rejects prior update', async t => {
  const f = fixture(t);
  assert.equal((await f.open()(secret, update())).code, 'COMPLETED');
  const reply = update(2, { text: 'synthetic-next', reply_to_message: f.messages[0] });
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `
    const { isolatedContact } = require('./tools/telegram118');
    const { config, directory, key, first, reply } = JSON.parse(require('node:fs').readFileSync(0));
    let calls = 0;
    const receive = isolatedContact({ config, directory, key: Buffer.from(key, 'base64'),
      reserveSpend({ operationId }) { return { authorized: true, operationId }; },
      mockGpt(id, url, options) {
        calls++;
        const { previous, current } = JSON.parse(JSON.parse(options.body).input);
        if (previous.user !== 'synthetic-first' || previous.assistant !== 'synthetic-answer-1' ||
            current !== 'synthetic-next') throw new Error();
        return Response.json({ status: 'completed', id: 'mock-restart',
          output: [{ type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'synthetic-answer-2' }] }] });
      },
      mockTelegram(id, request) {
        return { ok: true, result: { ...reply.message.reply_to_message, message_id: 102,
          text: request.text, reply_to_message: { message_id: reply.message.message_id } } };
      }
    });
    (async () => {
      if ((await receive(config.secret, first)).code !== 'duplicate' ||
          (await receive(config.secret, reply)).code !== 'COMPLETED' || calls !== 1) process.exitCode = 1;
    })();
  `], { cwd: path.resolve(__dirname, '..'), env: {}, timeout: 10000,
    input: JSON.stringify({ config: f.options.config, directory: f.options.directory,
      key: f.options.key.toString('base64'), first: update(), reply }) });
  assert.equal(child.status, 0);
  assert.equal((await f.open()(secret, reply)).code, 'duplicate');
  assert.equal(f.snapshots().length, 2);
});

test('secret and sender admission precede private journal access', async t => {
  const f = fixture(t);
  const receive = f.open();
  fs.unlinkSync(f.file);
  assert.equal((await receive('wrong', update())).status, 401);
  assert.equal((await receive(secret, update(1, { from: { id: 99, is_bot: false } }))).code, 'ignored');
  assert.equal((await receive(secret, update())).status, 503);
  assert.equal(fs.existsSync(f.file), false);
});

test('another writer cannot dispatch the same update while GPT is pending', async t => {
  const f = fixture(t);
  let release, started;
  const wait = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const first = f.open({ async mockGpt(...args) {
    started();
    await wait;
    return f.options.mockGpt(...args);
  } })(secret, update());
  await ready;
  const other = f.open();
  try { assert.equal((await other(secret, update())).status, 503); }
  finally { release(); }
  assert.equal((await first).code, 'COMPLETED');
  assert.equal((await other(secret, update())).code, 'duplicate');
  assert.deepEqual([f.spends.length, f.calls.length, f.sends.length], [1, 1, 1]);
});
