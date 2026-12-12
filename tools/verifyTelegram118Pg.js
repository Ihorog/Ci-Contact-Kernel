'use strict';
// Explicit offline suite. Never read a project connection string or connect via TCP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork, execFileSync } = require('node:child_process');
const { Client } = require('pg');
const { isolatedContact } = require('./telegram118');
const { localRegistry } = require('./telegram118Registry');
const database = 'ci118_synthetic';
const secret = 'x'.repeat(40);
const chat = { id: -100, type: 'supergroup' };
const bot = { id: 7, is_bot: true };

async function connect(host, db = database, user = 'fixture') {
  const client = new Client({ host, port: 5432, user, database: db, ssl: false,
    password: 'synthetic', connectionTimeoutMillis: 5000 });
  await client.connect();
  return client;
}

async function worker({ root, key, id, reply, sender = 12, fault }) {
  const client = await connect(root, database, 'contact');
  const directory = fs.mkdtempSync(path.join(root, 'instance-'));
  fs.writeFileSync(path.join(directory, 'contact.jsonl'), '', { mode: 0o600 });
  const calls = [];
  const registry = localRegistry(client);
  const receive = isolatedContact({ directory, registry, key: Buffer.from(key, 'hex'),
    config: { secret, botId: '7', bindings: [12, 13].map(user => ({
      chatId: '-100', userId: String(user), threadId: 3 })) },
    reserveSpend({ operationId }) {
      calls.push('reserve');
      return { authorized: true, operationId };
    },
    mockGpt(operationId, url, options) {
      calls.push('gpt');
      const input = JSON.parse(options.body).input;
      if (reply) assert.deepEqual(JSON.parse(input), {
        previous: { user: 'fixture-question', assistant: 'fixture-answer' }, current: 'fixture-next' });
      else assert.equal(input, 'fixture-question');
      if (fault === 'timeout') throw new Error('unconfirmed');
      return Response.json({ status: 'completed', id: 'synthetic-' + id, output: [
        { type: 'message', status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', text: 'fixture-answer' }] }
      ] });
    },
    mockTelegram(operationId, request) {
      calls.push('telegram');
      assert.equal(request.chat_id, '-100');
      assert.equal(request.message_thread_id, 3);
      assert.equal(request.reply_parameters.message_id, 10 + id);
      if (fault === 'crash') process.exit(42);
      return { ok: true, result: { message_id: 100 + id, chat, from: bot,
        message_thread_id: 3, reply_to_message: { message_id: 10 + id }, text: 'fixture-answer' } };
    } });
  const update = { update_id: id, message: { message_id: 10 + id, chat,
    from: { id: sender, is_bot: false }, message_thread_id: 3,
    text: reply ? 'fixture-next' : '/ci@Cimeika_bot fixture-question',
    ...(reply && { reply_to_message: { message_id: reply, chat, from: bot, message_thread_id: 3 } }) } };
  if (fault === 'disconnect') await client.end();
  process.send('ready');
  await new Promise(resolve => process.once('message', resolve));
  const result = await receive(secret, update);
  if (fault !== 'disconnect') await client.end();
  process.send({ ...result, calls });
  process.disconnect();
}

if (process.argv[2] === 'instance') {
  process.once('message', worker);
} else {
  const test = require('node:test');
  test('isolated PostgreSQL registry', { timeout: 60000 }, async t => {
    const bin = path.resolve(process.env.PG118_BIN);
    const root = fs.mkdtempSync('/tmp/ci118-pg-');
    const data = path.join(root, 'data');
    const run = (cmd, ...args) => execFileSync(path.join(bin, cmd), ['-D', data, ...args],
      { env: { PATH: process.env.PATH, LC_ALL: 'C', HOME: root }, cwd: root, stdio: 'pipe' });
    const start = () => run('pg_ctl', '-w', 'start', '-l', path.join(root, 'server.log'),
      '-o', "-c listen_addresses='' -k " + root + " -c unix_socket_permissions=0700");
    const stop = () => run('pg_ctl', '-w', 'stop', '-m', 'fast');
    let admin;
    t.after(async () => {
      if (admin) await admin.end();
      if (fs.existsSync(path.join(data, 'postmaster.pid'))) stop();
      fs.rmSync(root, { recursive: true, force: true });
    });
    run('initdb', '-U', 'fixture', '--auth-local=trust', '--auth-host=reject', '--no-locale');
    start();
    const bootstrap = await connect(root, 'postgres');
    await bootstrap.query('CREATE DATABASE ci118_synthetic');
    await bootstrap.end();
    admin = await connect(root);
    await admin.query('CREATE ROLE anon LOGIN; CREATE ROLE authenticated LOGIN; CREATE ROLE contact LOGIN');
    await admin.query(fs.readFileSync(path.resolve(__dirname,
      '../supabase/migrations/20260831_ci_exec_coordinator.sql'), 'utf8'));
    const key = crypto.randomBytes(32).toString('hex');
    // Fresh processes and journals, distinct database sessions, synchronized start.
    async function race(...inputs) {
      const children = inputs.map(input => {
        const p = fork(__filename, ['instance'], { env: { NODE_PATH: process.env.NODE_PATH } });
        const ready = new Promise((resolve, reject) => {
          p.once('message', resolve);
          p.once('exit', () => reject(new Error('Instance exited before start')));
        });
        const done = new Promise(resolve => {
          let result;
          p.on('message', m => { result = m; });
          p.once('exit', exit => resolve(exit === 0 ? result : { exit }));
        });
        p.send({ root, key, ...input });
        return { p, ready, done };
      });
      await Promise.all(children.map(c => c.ready));
      children.forEach(c => c.p.send('go'));
      return Promise.all(children.map(c => c.done));
    }
    const one = async input => (await race(input))[0];
    const states = async () => (await admin.query(
      "SELECT ci_id, state, scope FROM ci_exec.changesets WHERE package_code = 'telegram118.mock' ORDER BY created_at")).rows;

    await t.test('migration denies both public roles and ungranted runtime; storage sync on', async () => {
      for (const name of ['anon', 'authenticated', 'contact']) {
        const client = await connect(root, database, name);
        try {
          await assert.rejects(client.query('SELECT * FROM ci_exec.changesets'), { code: '42501' });
          await assert.rejects(client.query('INSERT INTO ci_exec.changesets DEFAULT VALUES'), { code: '42501' });
        } finally { await client.end(); }
      }
      for (const setting of ['fsync', 'synchronous_commit'])
        assert.equal((await admin.query('SHOW ' + setting)).rows[0][setting], 'on');
      assert.equal((await admin.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
      assert.deepEqual(await one({ id: 1 }), { status: 503, code: 'reconcile', calls: [] });
    });

    // Fixture-only access to synthetic rows. No privilege or policy in the migration is modified in Git.
    await admin.query(`
      GRANT USAGE ON SCHEMA ci_exec TO contact;
      GRANT SELECT, INSERT, UPDATE ON ci_exec.changesets TO contact;
      CREATE POLICY fixture_only ON ci_exec.changesets TO contact
        USING (package_code = 'telegram118.mock' AND revision = '1')
        WITH CHECK (package_code = 'telegram118.mock' AND revision = '1')`);

    await t.test('fixture policy cannot read or create unrelated changesets', async () => {
      const client = await connect(root, database, 'contact');
      try {
        await admin.query('BEGIN');
        const sql = "INSERT INTO ci_exec.changesets (ci_id, package_code, revision, state) VALUES ($1, 'other', '1', 'READY')";
        await admin.query(sql, [crypto.randomUUID()]);
        await admin.query('COMMIT');
        assert.equal((await client.query('SELECT * FROM ci_exec.changesets')).rowCount, 0);
        await assert.rejects(client.query(sql, [crypto.randomUUID()]), { code: '42501' });
      } finally { await client.end(); }
    });

    await t.test('parallel instances claim one update once before budget and dispatch', async () => {
      const results = await race({ id: 1 }, { id: 1 }, { id: 1 });
      assert.deepEqual(results.map(r => r.code).sort(), ['COMPLETED', 'duplicate', 'duplicate']);
      assert.deepEqual(results.flatMap(r => r.calls), ['reserve', 'gpt', 'telegram']);
      const rows = await states();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].ci_id, results.find(r => r.code === 'COMPLETED').operationId);
      assert.equal(rows[0].state, 'VERIFIED');
      assert.ok(rows[0].scope.grant);
      assert.doesNotMatch(JSON.stringify(rows), /fixture-question|fixture-answer|telegram:7:|senderId|returnAddress/);
    });

    await t.test('database restart, no shared files, reply context and replay isolation', async () => {
      await admin.end();
      admin = null;
      run('pg_ctl', '-w', 'stop', '-m', 'immediate');
      start();
      admin = await connect(root);
      const otherKey = crypto.randomBytes(32).toString('hex');
      for (const input of [{ id: 1, key: otherKey }, { id: 1 }])
        assert.deepEqual(await one(input), { status: 200, code: 'duplicate', calls: [] });
      for (const extra of [{ sender: 13 }, { key: otherKey }])
        assert.deepEqual(await one({ id: 2, reply: 101, ...extra }), { status: 200, code: 'ignored', calls: [] });
      const next = await one({ id: 2, reply: 101 });
      assert.equal(next.code, 'COMPLETED');
      assert.deepEqual(next.calls, ['reserve', 'gpt', 'telegram']);
      assert.deepEqual(await one({ id: 2, reply: 101 }), { status: 200, code: 'duplicate', calls: [] });
      assert.deepEqual((await states()).map(r => r.state), ['VERIFIED', 'VERIFIED']);
    });

    await t.test('swapping encrypted snapshots cannot impersonate another operation', async () => {
      const [first, second] = await states();
      await admin.query(`UPDATE ci_exec.changesets SET scope = scope || $2::jsonb
        WHERE ci_id = $1`, [first.ci_id, { snapshot: second.scope.snapshot }]);
      assert.deepEqual(await one({ id: 9, reply: 101 }), { status: 503, code: 'reconcile', calls: [] });
    });

    await t.test('connection loss, timeout and process exit never open a retry path', async () => {
      assert.deepEqual(await one({ id: 3, fault: 'disconnect' }), { status: 503, code: 'reconcile', calls: [] });
      assert.equal((await one({ id: 3, fault: 'timeout' })).code, 'UNKNOWN');
      assert.equal((await one({ id: 4, fault: 'crash' })).exit, 42);
      for (const id of [3, 4])
        assert.deepEqual(await one({ id }), { status: 200, code: 'duplicate', calls: [] });
      assert.deepEqual((await states()).slice(2).map(r => r.state), ['QUARANTINED', 'EXECUTING']);
      assert.equal((await one({ id: 5, reply: 104 })).code, 'ignored');
    });
  });
}
