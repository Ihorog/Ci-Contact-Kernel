import { execute } from '../supabase/functions/_shared/ci-task.mjs';
import { isGithubReadbackAuthorized, projectGithubReadback, runGithubReadback } from './ciInstructionGithub.mjs';

const retention = 7 * 24 * 3600 * 1000;
const reply = (body, status = 200) => Response.json(body, { status });

// CI-REG-0002 · 4x3. Only the server selects the scope and the measure.
// A successful local read-back never attests delivery or node readiness.
function projectRow(row, env) {
  const task = projectGithubReadback(JSON.parse(row.task), env);
  const obs = task.result?.github_source_observation;
  const github = Boolean(obs);
  const observed = github ? obs.state === 'verified_current' : true;
  const matrix = {
    where: { feature: github ? 'github:main' : 'private-process-store', unit: 'target', value: 1 },
    what: { feature: github ? 'AGENTS.md' : 'signal', unit: github ? 'file' : 'record', value: 1 },
    why: { feature: github ? 'match-approved-revision' : 'retain-signal', unit: 'match', value: 1 },
    result: { feature: github ? obs.state : 'stored', unit: 'match', value: observed ? 1 : null },
    operation_id: task.id, external_completion_verified: false
  };
  const checked = scopeResult(task);
  return { ...checked, verification: { ...checked.verification, matrix } };
}

function scopeResult(task) {
  // Classification alone cannot satisfy an explicit request for execution.
  if (task.verification?.method === 'direct_result' && task.requestedAction && task.status === 'COMPLETED') {
    return { ...task, status: 'BLOCKED', result: { outcome: 'blocked', message: 'Signal stored. Action unverified.' },
      verification: { status: 'blocked', method: 'action_readback_required' },
      verificationResults: [], nextSuggestedAction: 'Verify this operation at the authorized destination.' };
  }
  return task;
}

function bound(row, expectedId) {
  if (!row) return false;
  const task = JSON.parse(row.task);
  return Boolean(row.id && row.replay && task.id === row.id && row.id === expectedId && task.signalId === row.replay);
}

const mismatch = () => reply({ error: 'operation_binding_mismatch' }, 409);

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
    const prior = sql.exec('SELECT id, replay, input, task FROM processes WHERE replay = ?', key).toArray()[0];
    if (prior && !bound(prior, prior.id)) return mismatch();
    if (prior) return prior.input === input
      ? reply({ task: projectRow(prior, env), replayed: true })
      : reply({ error: 'signalId conflict' }, 409);

    const expires = Date.now() + retention;
    if (!next) await storage.setAlarm(expires);
    const task = scopeResult(execute({ ...signal, type: signal.type || 'signal' }, 'signal'));
    sql.exec('INSERT INTO processes VALUES (?, ?, ?, ?, ?)', task.id, key, input, JSON.stringify(task), expires);
    const stored = sql.exec('SELECT id, replay, task FROM processes WHERE id = ?', task.id).toArray()[0];
    if (!bound(stored, task.id) || stored.replay !== key || stored.task !== JSON.stringify(task)) return mismatch();
    return reply({ task: projectRow(stored, env) }, 202);
  }
  if (pathname === '/ci/tasks' && request.method === 'GET') {
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(searchParams.get('limit'))) || 20));
    const rows = sql.exec('SELECT id, replay, task FROM processes ORDER BY rowid DESC LIMIT ?', limit);
    const entries = Array.from(rows);
    if (entries.some(row => !bound(row, row.id))) return mismatch();
    return reply({ tasks: entries.map(row => projectRow(row, env)) });
  }
  const match = pathname.match(/^\/ci\/task\/([\w-]+)(\/run)?$/);
  if (match && request.method === (match[2] ? 'POST' : 'GET')) {
    const row = sql.exec('SELECT id, replay, task FROM processes WHERE id = ?', match[1]).toArray()[0];
    if (!row) return reply({ error: 'Task not found' }, 404);
    if (!bound(row, match[1])) return mismatch();
    const task = JSON.parse(row.task);
    if (!match[2] || !isGithubReadbackAuthorized(task, env)) return reply({ task: projectRow(row, env) });
    const updated = await runGithubReadback(task, env);
    sql.exec('UPDATE processes SET task = ? WHERE id = ?', JSON.stringify(updated), task.id);
    const stored = sql.exec('SELECT id, replay, task FROM processes WHERE id = ?', task.id).toArray()[0];
    if (!bound(stored, task.id) || stored.replay !== row.replay || stored.task !== JSON.stringify(updated)) return mismatch();
    return reply({ task: projectRow(stored, env) });
  }
  return reply({ error: 'Unknown process route' }, 404);
}
