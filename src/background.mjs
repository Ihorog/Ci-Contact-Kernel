import { execute } from '../supabase/functions/_shared/ci-task.mjs';

const reply = (data, status = 200) => Response.json(data, {
  status, headers: { 'cache-control': 'no-store' }
});

// This object has its own alarm and never shares rows with Link, MCP or snapshots.
export async function backgroundRequest(request, env, authorize) {
  const url = new URL(request.url);
  const path = url.pathname.slice('/ci/background'.length);
  if (path !== '/status' || request.method !== 'GET') {
    const auth = await authorize(request, env);
    if (!auth.ok) return reply({ error: auth.error }, auth.status);
  }
  const binding = env.CI_LINK_SNAPSHOTS;
  if (!binding) return reply({ error: 'storage_unavailable' }, 503);
  const headers = new Headers();
  const key = request.headers.get('idempotency-key');
  if (key) headers.set('idempotency-key', key);
  let body;
  if (request.method === 'POST') {
    if (Number(request.headers.get('content-length')) > 65536) return reply({ error: 'too_large' }, 413);
    body = await request.text();
    if (new TextEncoder().encode(body).length > 65536) return reply({ error: 'too_large' }, 413);
  }
  return binding.get(binding.idFromName('ci_background:v1')).fetch(
    'https://background.internal' + url.pathname + url.search, { method: request.method, headers, body });
}

function init(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, state TEXT, task TEXT, finished INTEGER)');
  sql.exec('CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state)');
  sql.exec('CREATE INDEX IF NOT EXISTS jobs_finished ON jobs(finished)');
}

async function wake(storage) {
  if (await storage.getAlarm() == null) await storage.setAlarm(Date.now() + 100);
}

export async function handleJobs(request, storage) {
  const { sql } = storage;
  init(sql);
  const url = new URL(request.url);
  const path = url.pathname.slice('/ci/background'.length);
  const match = /^\/task\/([a-f0-9-]{36})(\/run)?$/.exec(path);
  if (request.method === 'GET' && path === '/status') {
    const byState = Object.fromEntries(sql.exec('SELECT state, count(*) AS n FROM jobs GROUP BY state').toArray().map(r => [r.state, r.n]));
    const last = sql.exec('SELECT max(finished) AS t FROM jobs').one().t;
    const next = await storage.getAlarm();
    const queueDepth = byState.QUEUED || 0;
    return reply({ workerActive: Boolean(last || next) && (!queueDepth || (next != null && next > Date.now() - 60000)),
      workerMode: 'durable-object-alarm', lastRunAt: last ? new Date(last).toISOString() : null,
      storage: 'cloudflare-durable-object-sqlite', durableStorage: true, queueDepth,
      totalTasks: Object.values(byState).reduce((a,b) => a+b, 0), byState, activeTaskId: null });
  }
  if (request.method === 'GET' && ['/tasks', '/memory'].includes(path)) {
    const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit'), 10) || 50));
    const tasks = sql.exec('SELECT task FROM jobs ORDER BY rowid DESC LIMIT ?', limit).toArray().map(r => JSON.parse(r.task));
    return reply(path === '/tasks' ? { tasks } : { records: tasks.map(task => ({
      taskId: task.id, timestamp: task.updatedAt, status: task.status, signal: task.payload, result: task.result
    })) });
  }
  if (match && request.method === (match[2] ? 'POST' : 'GET')) {
    const row = sql.exec('SELECT task FROM jobs WHERE id=?', match[1]).toArray()[0];
    if (!row) return reply({ error: 'task_not_found' }, 404);
    const task = JSON.parse(row.task);
    if (match[2] && task.status === 'CREATED') {
      await wake(storage);
      task.status = 'QUEUED';
      sql.exec("UPDATE jobs SET state='QUEUED', task=? WHERE id=?", JSON.stringify(task), task.id);
    }
    return reply({ task });
  }
  if (request.method !== 'POST' || !['/task','/signal','/command','/webhook'].includes(path)) {
    return reply({ error: 'unsupported_background_operation' }, 404);
  }
  let data;
  try { data = JSON.parse(await request.text()); } catch { return reply({ error: 'invalid_json' }, 400); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return reply({ error: 'invalid_payload' }, 400);
  const key = request.headers.get('idempotency-key') || data.idempotencyKey || data.signalId || crypto.randomUUID();
  if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) return reply({ error: 'invalid_key' }, 400);
  if (data.source === 'ci-point' && data.type === 'event' && data.evidenceHash &&
      (key !== data.signalId || !/^ci-op-[0-9a-f-]{36}$/.test(key) || !/^[a-f0-9]{64}$/.test(data.evidenceHash))) {
    return reply({ error: 'invalid_receipt' }, 400);
  }
  const input = JSON.stringify([path, data], (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  const existing = sql.exec('SELECT input,task FROM jobs WHERE replay=?', key).toArray()[0];
  if (existing) {
    if (existing.input !== input) return reply({ error: 'idempotency_conflict' }, 409);
    const task = JSON.parse(existing.task);
    if (task.status === 'QUEUED') await wake(storage);
    return reply({ task, replayed: true });
  }
  const status = path === '/task' && data.queue === false ? 'CREATED' : 'QUEUED';
  const now = new Date().toISOString();
  const task = { id: crypto.randomUUID(), idempotencyKey: key, signalId: data.signalId || key,
    source: path.slice(1), createdAt: now, updatedAt: now, status, payload: data };
  if (status === 'QUEUED') await wake(storage);
  sql.exec('INSERT INTO jobs VALUES (?,?,?,?,?,NULL)', task.id, key, input, status, JSON.stringify(task));
  return reply({ task }, path === '/task' ? 201 : 202);
}

// Only the pure, local Ci classifier runs inside this transaction. Never replay
// external operations or accept client-supplied permission overrides.
export async function drainJobs(storage) {
  const { sql } = storage;
  const batch = sql.exec("SELECT task FROM jobs WHERE state='QUEUED' ORDER BY rowid LIMIT 11").toArray();
  if (batch.length > 10) await storage.setAlarm(Date.now() + 100);
  storage.transactionSync(() => {
    for (const row of batch.slice(0, 10)) {
      const job = JSON.parse(row.task);
      const { permissions, permissionLevel, approvalState, approvalPolicy, classification, ...input } = job.payload;
      const result = execute({ ...input, source: job.source, signalId: job.signalId }, job.source);
      const task = { ...result, id: job.id, idempotencyKey: job.idempotencyKey, createdAt: job.createdAt };
      sql.exec("UPDATE jobs SET state=?,task=?,finished=? WHERE id=? AND state='QUEUED'",
        task.status, JSON.stringify(task), Date.now(), task.id);
    }
  });
}
