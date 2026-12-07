'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MemoryStore } = require('./memoryStore');
const { CapabilityRegistry } = require('./capabilityRegistry');
const { evaluatePermission } = require('./permissionGate');
const { PERMISSION_LEVELS } = require('./constants');
const { GrokAdapter } = require('./adapters/grokAdapter');

const CAPABILITY_ID = 'ci.contact.grok.handshake';
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function integer(value, max) {
  if (!/^[1-9][0-9]*$/.test(String(value || ''))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n <= max ? n : null;
}

function configuration(env, testOnlyAllowEphemeralJournal = false) {
  const model = typeof env.CI_GROK_MODEL === 'string' ? env.CI_GROK_MODEL : '';
  const key = typeof env.XAI_API_KEY === 'string' ? env.XAI_API_KEY : '';
  const journal = typeof env.CI_GROK_JOURNAL_PATH === 'string' ? env.CI_GROK_JOURNAL_PATH : '';
  const maxRequests = integer(env.CI_GROK_MAX_REQUESTS, 100000);
  const maxConcurrent = integer(env.CI_GROK_MAX_CONCURRENT, 100);
  const requestMicros = integer(env.CI_GROK_REQUEST_MAX_MICROUSD, 1000000000);
  const budgetMicros = integer(env.CI_GROK_BUDGET_MICROUSD, 1000000000000);
  const timeoutMs = integer(env.CI_GROK_TIMEOUT_MS, 30000);
  const outputTokens = integer(env.CI_GROK_MAX_OUTPUT_TOKENS, 128);
  const enabled = env.CI_GROK_ENABLED === 'true';
  const scope = env.CI_GROK_ALLOWED_SCOPES === 'handshake';
  const resolved = path.resolve(journal || '.');
  const ephemeral = ['/tmp', '/var/tmp', '/dev/shm', '/run']
    .some(root => resolved === root || resolved.startsWith(`${root}${path.sep}`));
  const persistent = !env.VERCEL && path.isAbsolute(journal) && journal === resolved &&
    (!ephemeral || testOnlyAllowEphemeralJournal);
  const priceBoundApproved = env.CI_GROK_PRICE_BOUND_CONFIRMED === 'true';
  const configured = enabled && scope && persistent && priceBoundApproved && key.length >= 16 &&
    /^[A-Za-z0-9._-]{1,100}$/.test(model) &&
    !!maxRequests && !!maxConcurrent && !!requestMicros && !!budgetMicros &&
    requestMicros <= budgetMicros && !!timeoutMs && !!outputTokens;
  const policy = crypto.createHash('sha256').update(JSON.stringify({
    model, maxRequests, maxConcurrent, requestMicros, budgetMicros, timeoutMs, outputTokens,
  })).digest('hex');
  return { enabled, configured, journalConfigured: persistent, model, key, journal, maxRequests, maxConcurrent, requestMicros, budgetMicros, timeoutMs, outputTokens, policy };
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Each critical section reopens/replays the journal while holding the same
// atomic filesystem lock. A crash leaves the lock in place: never steal it.
function withJournal(file, fn) {
  const dir = path.dirname(file);
  const lock = `${file}.lock`;
  if (fs.realpathSync(dir) !== dir) throw new Error('journal directory must be canonical');
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if (error.code === 'EEXIST') {
      const busy = new Error('Journal lock busy');
      busy.code = 'CI_GROK_LOCK_BUSY';
      throw busy;
    }
    throw error;
  }
  try {
    syncDirectory(dir);
    // Never let MemoryStore recreate a deleted journal and reset the budget
    // or idempotency index. Provision the initial file separately.
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid journal file');
    return fn(new MemoryStore(file));
  } finally {
    fs.rmdirSync(lock);
    syncDirectory(dir);
  }
}

function snapshots(store) {
  const tasks = store.latestTaskSnapshots();
  if (tasks.some((task) => task.kind !== 'grok-handshake' || !ID_PATTERN.test(task.id) || task.id !== task.id.toLowerCase() ||
      !['reserved', 'verified', 'uncertain'].includes(task.status) ||
      !Number.isSafeInteger(task.reservedMicros) || task.reservedMicros <= 0 ||
      !/^[0-9a-f]{64}$/.test(task.policy || '') || !/^[0-9a-f]{32}$/.test(task.nonce || '') ||
      (task.status === 'verified' && (task.output !== task.nonce ||
        typeof task.providerResponseId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/.test(task.providerResponseId))))) {
    throw new Error('invalid journal');
  }
  return tasks;
}

function persist(store, task) {
  store.append({ taskId: task.id, taskSnapshot: task });
}

function publicResult(task, key) {
  if (!task) return null;
  if (task.status === 'verified') {
    if (key && (task.providerResponseId.includes(key) || task.output.includes(key))) return { status: 'blocked' };
    return { task_id: task.id, status: 'verified', provider_response_id: task.providerResponseId, output: task.output };
  }
  return { task_id: task.id, status: 'uncertain', next_action: 'Reconcile before any retry.' };
}

class GrokContact {
  constructor({ env = process.env, fetchImpl, registry = new CapabilityRegistry(), testOnlyAllowEphemeralJournal = false } = {}) {
    this.env = env;
    // Internal test injection only; never sourced from environment or requests.
    this.testOnlyAllowEphemeralJournal = testOnlyAllowEphemeralJournal === true;
    this.adapter = new GrokAdapter({ fetchImpl });
    this.registry = registry;
    registry.register({
      capabilityId: CAPABILITY_ID, toolId: CAPABILITY_ID, adapterId: 'grok',
      name: 'Grok synthetic handshake', version: '1.0.0', riskClass: 'HIGH',
      declaredSideEffects: ['paid-external-api'], requiredPermissionLevel: PERMISSION_LEVELS.L4_EXTERNAL_API_WRITE,
    });
  }

  status() {
    const config = configuration(this.env, this.testOnlyAllowEphemeralJournal);
    const status = { enabled: config.enabled, configured: config.configured, verified: false, scope: 'handshake' };
    if (!config.journalConfigured) return status;
    try {
      const tasks = withJournal(config.journal, store => snapshots(store));
      if (tasks.some(task => task.policy !== config.policy)) status.policy_conflict = true;
      else status.verified = tasks.some(task => task.status === 'verified');
    } catch {
      status.journal = 'unavailable';
    }
    return status;
  }

  result(taskId) {
    const config = configuration(this.env, this.testOnlyAllowEphemeralJournal);
    if (!config.journalConfigured || !ID_PATTERN.test(taskId || '')) return { status: 'blocked' };
    try {
      return withJournal(config.journal, store => publicResult(snapshots(store).find(task => task.id === taskId.toLowerCase()), config.key)) || { status: 'not_found' };
    } catch {
      return { status: 'blocked', reason: 'Journal unavailable; reconciliation required.' };
    }
  }

  async send({ taskId, scope, confirmed }, authorization) {
    const config = configuration(this.env, this.testOnlyAllowEphemeralJournal);
    const capability = this.registry.lookup(CAPABILITY_ID);
    if (!config.configured || !capability || scope !== 'handshake' || confirmed !== true ||
        authorization?.authenticated !== true ||
        !evaluatePermission({ permissionLevel: PERMISSION_LEVELS.L4_EXTERNAL_API_WRITE },
          { externalApiWrite: authorization?.paidRequestAuthorized === true }).allowed ||
        !ID_PATTERN.test(taskId || '')) return { status: 'blocked' };

    taskId = taskId.toLowerCase();
    let reserved;
    try {
      reserved = withJournal(config.journal, store => {
        const tasks = snapshots(store);
        const previous = tasks.find(task => task.id === taskId);
        if (previous) return { existing: publicResult(previous, config.key) };
        if (tasks.some(task => task.policy !== config.policy)) return { blocked: true };
        const count = tasks.length;
        const outstanding = tasks.filter(task => task.status !== 'verified').length;
        const spent = tasks.reduce((sum, task) => sum + task.reservedMicros, 0);
        if (count >= config.maxRequests || outstanding >= config.maxConcurrent ||
            !Number.isSafeInteger(spent) || spent + config.requestMicros > config.budgetMicros) return { blocked: true };
        let nonce;
        do { nonce = crypto.randomBytes(16).toString('hex'); } while (nonce.includes(config.key));
        const task = { id: taskId, kind: 'grok-handshake', status: 'reserved', reservedMicros: config.requestMicros, nonce, policy: config.policy };
        persist(store, task);
        return { task };
      });
    } catch {
      return { status: 'blocked', reason: 'Journal unavailable; reconciliation required.' };
    }
    if (reserved.existing) return reserved.existing;
    if (reserved.blocked) return { status: 'blocked', reason: 'Reservation limit reached.' };

    const task = reserved.task;
    const evidence = await this.adapter.dispatch({
      key: config.key, model: config.model, nonce: task.nonce,
      timeoutMs: config.timeoutMs, maxOutputTokens: config.outputTokens,
    });
    const settled = evidence
      ? { ...task, status: 'verified', providerResponseId: evidence.providerResponseId, output: evidence.output }
      : { ...task, status: 'uncertain' };
    try {
      const deadline = Date.now() + 500;
      while (true) {
        try {
          withJournal(config.journal, store => {
            const latest = snapshots(store).find(item => item.id === task.id);
            if (!latest || latest.status !== 'reserved' || latest.nonce !== task.nonce) throw new Error('reservation changed');
            persist(store, settled);
          });
          break;
        } catch (error) {
          if (error.code !== 'CI_GROK_LOCK_BUSY' || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      return publicResult(settled, config.key);
    } catch {
      return { task_id: task.id, status: 'uncertain', next_action: 'Reconcile before any retry.' };
    }
  }
}

module.exports = { GrokContact };
