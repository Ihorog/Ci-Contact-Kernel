import { execute } from '../supabase/functions/_shared/ci-task.mjs';
import { verifyRepositoryDelegation, recordRepositoryDelegation, repositoryEffectiveTask, claimRepositoryDelegation } from './ciRepoDelegation.mjs';

const retention = 7 * 24 * 3600 * 1000;
const reply = (body, status = 200) => Response.json(body, { status });

// Only Worker-internal calls reach this object. Scope prefixes separate
// authenticated Link principals from the MCP bearer, regardless of payload.
export async function processRequest(request, env, scope) {
  const objects = env.CI_LINK_SNAPSHOTS;
  if (!objects) return reply({ error: 'process_store_unavailable' }, 503);
  const stub = objects.get(objects.idFromName('ci_process:' + scope));
  return stub.fetch(request);
}

export function pruneProcesses(storage) {
  const sql = storage.sql;
  sql.exec('DELETE FROM processes WHERE expires <= ?', Date.now());
  return sql.exec('SELECT min(expires) AS next FROM processes').one().next;
}

// Executed under CiLinkSnapshots.blockConcurrencyWhile. Classification is
// local and synchronous. There is no remote side effect before the commit.
export async function handleProcesses(request, storage, env = {}) {
  const { pathname, searchParams } = new URL(request.url);
  const sql = storage.sql;
  // A status read must interrogate the existing SQLite store without creating
  // tables, pruning records, scheduling alarms or disclosing task contents.
  if (pathname === '/ci/status' && request.method === 'GET') {
    try {
      const hasTable = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='processes'").toArray().length > 0;
      const taskCount = hasTable
        ? Number(sql.exec('SELECT count(*) AS count FROM processes WHERE expires > ?', Date.now()).one().count)
        : 0;
      return reply({ storage: 'cloudflare-durable-object-sqlite', durableStorage: true, taskCountScope: 'private-mcp', taskCount });
    } catch {
      return reply({ error: 'process_store_unavailable', durableStorage: false }, 503);
    }
  }
  sql.exec('CREATE TABLE IF NOT EXISTS processes (id TEXT PRIMARY KEY, replay TEXT UNIQUE, input TEXT, task TEXT, expires INTEGER)');
  sql.exec('CREATE INDEX IF NOT EXISTS process_expiry ON processes(expires)');
  const next = pruneProcesses(storage);
  if (pathname === '/ci/signal' && request.method === 'POST') {
    const signal = await request.json();
    // Object key order can change across reconnects. Preserve array order.
    const canonical = JSON.stringify(signal, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
    const input = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    const key = signal.signalId;
    if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) {
      return reply({ error: 'stable signalId required' }, 400);
    }
    const prior = sql.exec('SELECT input, task FROM processes WHERE replay = ?', key).toArray()[0];
    if (prior) return prior.input === input
      ? reply({ task: repositoryEffectiveTask(JSON.parse(prior.task)), replayed: true })
      : reply({ error: 'signalId conflict' }, 409);

    const expires = Date.now() + retention;
    if (!next) await storage.setAlarm(expires);
    const task = execute({ ...signal, type: signal.type || 'signal' }, 'signal');
    sql.exec('INSERT INTO processes VALUES (?, ?, ?, ?, ?)', task.id, key, input, JSON.stringify(task), expires);
    return reply({ task }, 202);
  }
  if (pathname === '/ci/tasks' && request.method === 'GET') {
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(searchParams.get('limit'))) || 20));
    const rows = sql.exec('SELECT task FROM processes ORDER BY rowid DESC LIMIT ?', limit);
    return reply({ tasks: Array.from(rows, row => repositoryEffectiveTask(JSON.parse(row.task))) });
  }
  // Internal owner endpoint, not part of the MCP tool surface. The signed
  // authorization is verified inside the same serialized durable store.
  if (pathname === '/ci/owner/task-delegation' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return reply({ error: 'invalid_body' }, 400); }
    if (typeof body?.task_id !== 'string' || !/^[\w-]{1,128}$/.test(body.task_id)) {
      return reply({ error: 'task_id_required' }, 400);
    }
    const row = sql.exec('SELECT task FROM processes WHERE id = ?', body.task_id).toArray()[0];
    if (!row) return reply({ error: 'Task not found' }, 404);
    const task = repositoryEffectiveTask(JSON.parse(row.task));
    const decision = await verifyRepositoryDelegation(body.assertion, task, env);
    if (!decision.ok) return reply({ error: decision.error }, decision.status);
    if (decision.grant.expiresAt <= Date.now()) return reply({ error: 'delegation_expired' }, 409);
    const updated = recordRepositoryDelegation(task, decision.grant);
    sql.exec('UPDATE processes SET task = ? WHERE id = ?', JSON.stringify(updated), task.id);
    return reply({ task: updated }, 202);
  }
  const ownerClaim = pathname.match(/^\/ci\/owner\/task\/([\w-]+)\/claim$/);
  if (ownerClaim && request.method === 'POST') {
    const row = sql.exec('SELECT task FROM processes WHERE id = ?', ownerClaim[1]).toArray()[0];
    if (!row) return reply({ error: 'Task not found' }, 404);
    const task = JSON.parse(row.task);
    let updated = await claimRepositoryDelegation(task);
    let created = task.delegation?.state === 'VERIFIED_UNCLAIMED'
      && updated.delegation?.state === 'CLAIMED';
    if (created && updated.lease.expiresAt <= Date.now()) {
      updated = repositoryEffectiveTask(task);
      created = false;
    }
    if (updated !== task) {
      sql.exec('UPDATE processes SET task = ? WHERE id = ?', JSON.stringify(updated), task.id);
    }
    return reply({ task: updated, claim: { created,
      replayed: !created && updated.delegation?.state === 'CLAIMED' } });
  }
  const match = pathname.match(/^\/ci\/task\/([\w-]+)(\/run)?$/);
  if (match && request.method === (match[2] ? 'POST' : 'GET')) {
    const row = sql.exec('SELECT task FROM processes WHERE id = ?', match[1]).toArray()[0];
    if (!row) return reply({ error: 'Task not found' }, 404);
    const task = JSON.parse(row.task);
    const updated = repositoryEffectiveTask(task);
    if (!match[2]) return reply({ task: updated });
    if (updated !== task) {
      sql.exec('UPDATE processes SET task = ? WHERE id = ?', JSON.stringify(updated), task.id);
    }
    // No provider action is performed here. Never claim execution merely
    // because the grant is present or the request was accepted.
    return reply({ task: updated });
  }
  return reply({ error: 'Unknown process route' }, 404);
}
