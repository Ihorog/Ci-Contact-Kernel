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
const MAX_REQUESTS = 64;
const MAX_RECORDS = 2 * MAX_REQUESTS;
const MAX_BYTES = 128 * 1024;

function integer(value, max) {
  if (!/^[1-9][0-9]*$/.test(String(value || ''))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n <= max ? n : null;
}

function configuration(env, testOnlyAllowEphemeralJournal = false) {
  const model = typeof env.CI_GROK_MODEL === 'string' ? env.CI_GROK_MODEL : '';
  const key = typeof env.XAI_API_KEY === 'string' ? env.XAI_API_KEY : '';
  const journal = typeof env.CI_GROK_JOURNAL_PATH === 'string' ? env.CI_GROK_JOURNAL_PATH : '';
  const maxRequests = integer(env.CI_GROK_MAX_REQUESTS, MAX_REQUESTS);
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

function journalState(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') throw preconditionError('journal not provisioned');
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('invalid journal file');
  const raw = fs.readFileSync(file);
  if (raw.length !== stat.size) throw new Error('journal changed');
  const records = raw.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 0);
  if ((raw.length && raw[raw.length - 1] !== 10) || records > MAX_RECORDS) throw new Error('invalid journal size');
  return { version: 1, dev: stat.dev, ino: stat.ino, bytes: raw.length, records,
    hash: crypto.createHash('sha256').update(raw).digest('hex') };
}

function writeMarker(file, state, initial = false) {
  const marker = `${file}.integrity`;
  const tmp = initial ? marker : `${marker}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (!initial) fs.renameSync(tmp, marker);
  syncDirectory(path.dirname(file));
}

function preconditionError(message) {
  const error = new Error(message);
  error.code = 'CI_GROK_PRECONDITION';
  return error;
}

// Explicit provisioning only: never infer a new history for an existing ledger.
function provisionGrokJournal(file) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('invalid journal path');
  return withLock(file, markMutation => {
    const state = journalState(file);
    if (state.bytes !== 0) throw preconditionError('only a new empty journal can be provisioned');
    try {
      fs.lstatSync(`${file}.integrity`);
      throw preconditionError('journal already provisioned');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    markMutation();
    const fd = fs.openSync(file, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    writeMarker(file, state, true);
  });
}

// The durable lock is also the reconciliation barrier after a possible write.
function withLock(file, fn) {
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
  syncDirectory(dir);
  let mutated = false;
  let result;
  try {
    result = fn(() => { mutated = true; });
  } catch (error) {
    if (!mutated && error.code === 'CI_GROK_PRECONDITION') fs.rmdirSync(lock);
    throw error;
  }
  fs.rmdirSync(lock);
  return result;
}

function checkMainJournal(file, state, mainJournal) {
  // Standalone contacts have no orchestrator. Server-bound contacts always
  // supply a resolver, even when the orchestrator's store is unavailable.
  if (mainJournal === undefined) return;
  const resolved = typeof mainJournal === 'function' ? mainJournal() : mainJournal;
  const stores = Array.isArray(resolved) ? resolved : [resolved];
  if (!stores.length) throw new Error('main journal identity unavailable');
  const marker = fs.statSync(`${file}.integrity`);
  const lock = fs.statSync(`${file}.lock`);
  for (const store of stores) {
    if (!store || typeof store.filePath !== 'string' || !store.filePath || !store.identity) throw new Error('main journal identity unavailable');
    const current = fs.statSync(store.filePath);
    if (!current.isFile() || current.dev !== store.identity.dev || current.ino !== store.identity.ino ||
        [state, marker, lock].some(protectedFile => protectedFile.dev === current.dev && protectedFile.ino === current.ino)) {
      throw new Error('main journal identity conflict');
    }
  }
}

function withJournal(file, fn, mainJournal, settlement = false) {
  return withLock(file, markMutation => {
    if (settlement) markMutation();
    const before = journalState(file);
    const markerPath = `${file}.integrity`;
    let markerStat;
    try { markerStat = fs.lstatSync(markerPath); }
    catch (error) {
      if (error.code === 'ENOENT') throw preconditionError('journal not provisioned');
      throw error;
    }
    if (!markerStat.isFile() || markerStat.nlink !== 1 || markerStat.size > 1024) throw new Error('invalid integrity marker');
    checkMainJournal(file, before, mainJournal);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (JSON.stringify(marker) !== JSON.stringify(before)) throw new Error('journal continuity lost');
    const store = new MemoryStore(file);
    const result = fn(store, markMutation);
    const after = journalState(file);
    if (after.dev !== before.dev || after.ino !== before.ino || after.bytes < before.bytes ||
        after.records < before.records) throw new Error('journal identity changed');
    checkMainJournal(file, after, mainJournal);
    if (JSON.stringify(after) !== JSON.stringify(before)) writeMarker(file, after);
    return result;
  });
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

function persist(store, task, markMutation) {
  const record = { taskId: task.id, taskSnapshot: task };
  const state = journalState(store.filePath);
  if (state.records >= MAX_RECORDS || state.bytes + Buffer.byteLength(JSON.stringify(record) + '\n') > MAX_BYTES) throw new Error('journal limit reached');
  markMutation();
  store.append(record);
}

function publicResult(task, key) {
  if (!task) return null;
  if (task.status === 'verified') {
    if (key && (task.providerResponseId.includes(key) || task.output.includes(key))) return { status: 'blocked' };
    return { task_id: task.id, status: 'verified', provider_response_id: task.providerResponseId, output: task.output };
  }
  const result = { task_id: task.id, status: 'uncertain', next_action: 'Reconcile before any retry.' };
  if (typeof task.providerResponseId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/.test(task.providerResponseId) &&
      (!key || !task.providerResponseId.includes(key))) result.provider_response_id = task.providerResponseId;
  return result;
}

class GrokContact {
  constructor({ env = process.env, fetchImpl, registry = new CapabilityRegistry(), testOnlyAllowEphemeralJournal = false, mainJournal } = {}) {
    this.env = env;
    this.mainJournal = mainJournal;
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

  bindMainJournal(resolver) {
    if (typeof resolver !== 'function') throw new TypeError('main journal resolver required');
    if (this.mainJournalBound) throw new Error('Grok contact already bound');
    this.mainJournal = resolver;
    this.mainJournalBound = true;
  }

  status() {
    const config = configuration(this.env, this.testOnlyAllowEphemeralJournal);
    const status = { enabled: config.enabled, configured: config.configured, verified: false, scope: 'handshake' };
    if (!config.journalConfigured) return status;
    try {
      const tasks = withJournal(config.journal, store => snapshots(store), this.mainJournal);
      if (tasks.some(task => task.policy !== config.policy)) status.policy_conflict = true;
      else status.verified = tasks.some(task => task.status === 'verified');
    } catch {
      status.journal = 'unavailable';
    }
    return status;
  }

  result(taskId) {
    const config = configuration(this.env, this.testOnlyAllowEphemeralJournal);
    if (!config.journalConfigured || typeof taskId !== 'string' || !ID_PATTERN.test(taskId)) return { status: 'blocked' };
    try {
      return withJournal(config.journal, store => publicResult(snapshots(store).find(task => task.id === taskId.toLowerCase()), config.key), this.mainJournal) || { status: 'not_found' };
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
        typeof taskId !== 'string' || !ID_PATTERN.test(taskId)) return { status: 'blocked' };

    taskId = taskId.toLowerCase();
    let reserved;
    try {
      reserved = withJournal(config.journal, (store, markMutation) => {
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
        persist(store, task, markMutation);
        return { task };
      }, this.mainJournal);
    } catch (error) {
      if (error?.code === 'CI_GROK_LOCK_BUSY') {
        return { status: 'blocked', reason: 'Journal locked; retry with the same task_id. If the lock persists, reconciliation is required; do not remove it.' };
      }
      return { status: 'blocked', reason: 'Journal unavailable; reconciliation required.' };
    }
    if (reserved.existing) return reserved.existing;
    if (reserved.blocked) return { status: 'blocked', reason: 'Reservation limit reached.' };

    const task = reserved.task;
    const evidence = await this.adapter.dispatch({
      key: config.key, model: config.model, nonce: task.nonce,
      timeoutMs: config.timeoutMs, maxOutputTokens: config.outputTokens,
    });
    const settled = evidence?.verified === true
      ? { ...task, status: 'verified', providerResponseId: evidence.providerResponseId, output: evidence.output }
      : { ...task, status: 'uncertain', ...(evidence?.providerResponseId && { providerResponseId: evidence.providerResponseId }) };
    try {
      const deadline = Date.now() + 500;
      while (true) {
        try {
          withJournal(config.journal, (store, markMutation) => {
            const latest = snapshots(store).find(item => item.id === task.id);
            if (!latest || latest.status !== 'reserved' || latest.nonce !== task.nonce) throw new Error('reservation changed');
            persist(store, settled, markMutation);
          }, this.mainJournal, true);
          break;
        } catch (error) {
          if (error.code !== 'CI_GROK_LOCK_BUSY' || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      return publicResult(settled, config.key);
    } catch {
      const result = publicResult({ ...task, status: 'uncertain', providerResponseId: evidence?.providerResponseId }, config.key);
      if (result.provider_response_id) result.provider_response_id_persisted = false;
      return result;
    }
  }
}

module.exports = { GrokContact, provisionGrokJournal };
