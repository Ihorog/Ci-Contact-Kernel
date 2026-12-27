import { execute } from '../supabase/functions/_shared/ci-task.mjs';
import { isGithubReadbackAuthorized, projectGithubReadback, runGithubReadback } from './ciInstructionGithub.mjs';

import { approvePreview, routePreview, runPreview } from './ciPreview.mjs';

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
  if (pathname === '/ci/preview/approve' && request.method === 'POST') {
    try {
      const result = approvePreview(await request.json(), storage, env);
      if (result) return reply(result);
    } catch { /* No policy or storage details on denial. */ }
    return reply({error:'approval_denied'},403);
  }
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
      ? reply({ task: projectGithubReadback(JSON.parse(prior.task), env), replayed: true })
      : reply({ error: 'signalId conflict' }, 409);

    const expires = Date.now() + retention;
    if (!next) await storage.setAlarm(expires);
    const task = execute({ ...signal, type: signal.type || 'signal' }, 'signal');
    if (env.CI_STAGE === 'preview' && routePreview(task) && task.verification.method === 'safe_stub') {
      task.verification.method = 'preview_policy_required';
      task.result = {outcome:'blocked', message:'Awaiting server policy and explicit run.'};
    }
    sql.exec('INSERT INTO processes VALUES (?, ?, ?, ?, ?)', task.id, key, input, JSON.stringify(task), expires);
    return reply({ task }, 202);
  }
  if (pathname === '/ci/tasks' && request.method === 'GET') {
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(searchParams.get('limit'))) || 20));
    const rows = sql.exec('SELECT task FROM processes ORDER BY rowid DESC LIMIT ?', limit);
    return reply({ tasks: Array.from(rows, row => projectGithubReadback(JSON.parse(row.task), env)) });
  }
  const match = pathname.match(/^\/ci\/task\/([\w-]+)(\/run)?$/);
  if (match && request.method === (match[2] ? 'POST' : 'GET')) {
    const row = sql.exec('SELECT task FROM processes WHERE id = ?', match[1]).toArray()[0];
    if (!row) return reply({ error: 'Task not found' }, 404);
    const task = JSON.parse(row.task);
    if (match[2] && env.CI_STAGE === 'preview' && routePreview(task)) {
      return reply({task: await runPreview(task, env, storage)});
    }
    if (!match[2] || !isGithubReadbackAuthorized(task, env)) return reply({ task: projectGithubReadback(task, env) });
    const updated = await runGithubReadback(task, env);
    sql.exec('UPDATE processes SET task = ? WHERE id = ?', JSON.stringify(updated), task.id);
    return reply({ task: updated });
  }
  return reply({ error: 'Unknown process route' }, 404);
}
