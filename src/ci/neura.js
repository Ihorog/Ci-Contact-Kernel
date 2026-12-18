'use strict';

const { createHash } = require('node:crypto');
const { classifyDrift } = require('./reconciler');
const { isNativeContactCandidate } = require('./registry');
const { AUDIT_EVENT_TYPES } = require('./audit');

// One instance per trust scope. Events only invalidate observations. Health,
// evidence and expiry come from registered adapters, never the event payload.
function monitorChanges(graph, { scope, hub, mapTask, clock = Date.now, ttlMs = 60000 } = {}) {
  if (!scope || typeof scope !== 'string' || !Number.isSafeInteger(ttlMs) || ttlMs < 1)
    throw new Error('Invalid monitoring scope or TTL');
  const receipts = new Map();
  const watermarks = new Map();
  let queue = Promise.resolve();
  let stopped = false;

  function reason(id, now) {
    const u = graph.registry.get(id);
    if (!u) return 'missing';
    if (isNativeContactCandidate(u)) return 'candidate';
    if (u.metadata.participation === null) return 'unclassified';
    if (u.metadata.participation === 0 || u.desired_status !== 'active') return 'inactive';
    if (u.metadata.participation !== 1) return 'unclassified';
    if (u.expires_at != null && !(Date.parse(u.expires_at) > now)) return 'authorization_expired';
    const receipt = receipts.get(id);
    if (!receipt || receipt.until <= now || receipt.version !== version(u)) return 'unverified';
    return u.observed_status === 'healthy' ? null : u.observed_status;
  }

  function version(u) {
    return createHash('sha256').update(JSON.stringify([scope, u.id, u.owner_ref, u.provider,
      u.environment, u.permissions, u.scopes, u.approval_class, u.credential_ref,
      u.expires_at, u.desired_status, u.observed_status, u.last_verified_at, u.metadata,
      u.updated_at])).digest('hex');
  }

  function report(root) {
    const now = clock();
    const forward = new Map(), reverse = new Map();
    function index(map, a, b) {
      if (!map.has(a)) map.set(a, []);
      map.get(a).push(b);
    }
    for (const [a,b] of graph.reconciler.dependencyPairs()) {
      index(forward,a,b);
      index(reverse,b,a);
    }
    // Both traversals are cycle-safe. Visit a dependent once even in a diamond.
    function closure(start, edges) {
      const seen = new Set([start]);
      for (const id of seen) for (const next of edges.get(id) || []) seen.add(next);
      return seen;
    }
    return Array.from(closure(root, reverse), id => {
      const blockers = [];
      for (const ref of closure(id, forward)) {
        const cause = reason(ref, now);
        if (cause) blockers.push({ id: ref, cause });
      }
      const u = graph.registry.get(id);
      return { id, drift: u ? classifyDrift(u) : 'unknown', blockers,
        status: blockers.length ? 'BLOCKED' : 'OBSERVED_HEALTHY' };
    });
  }

  async function handle({ operationId, unitId, revision, context }) {
    const unit = graph.registry.get(unitId);
    if (stopped || !unit || unitId === 'all' || context !== scope ||
        !Number.isSafeInteger(revision) || revision < 0 ||
        typeof operationId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(operationId))
      throw new Error('Invalid observation event');
    const last = watermarks.get(unitId);
    if (last && (revision < last.revision ||
        (revision === last.revision && operationId !== last.operationId)))
      throw new Error('Stale or conflicting observation');
    const gate = graph.policyGate(unitId, 'observe');
    const denied = gate.decision !== 'allowed' ||
      ['candidate','inactive','authorization_expired','unclassified'].includes(reason(unitId,clock()));
    const prior = receipts.get(unitId);
    const reuse = !denied && revision === last?.revision && prior &&
      prior.until > clock() && prior.version === version(unit) && unit.observed_status === 'healthy';
    if (!reuse) {
      receipts.delete(unitId);
      watermarks.set(unitId, { revision, operationId });
      if (!denied) {
        const before = version(unit);
        const result = await graph.observer.observeUnit(unitId,
          Object.freeze({ operationId, revision, context: scope }));
        if (stopped || graph.registry.get(unitId) !== unit || before !== version(unit)) throw new Error('Observation cancelled');
        const valid = result && ['healthy','offline','degraded'].includes(result.status) &&
          typeof result.evidence?.ref === 'string' && result.evidence.ref.trim() &&
          result.evidence.verified === true && result.evidence.unitId === unitId &&
          result.evidence.context === scope && result.evidence.operationId === operationId &&
          result.evidence.revision === revision;
        const status = valid ? result.status : 'unverified';
        graph.registry.updateObserved(unitId, { observed_status: status,
          last_verified_at: valid ? result.observedAt : null });
        if (valid) receipts.set(unitId, { version: version(unit), until: clock() + ttlMs });
      }
    }
    const units = report(unitId);
    const outcome = { context: scope, operationId, revision, unitId, reused: Boolean(reuse), units };
    if (!reuse) graph.audit.record(AUDIT_EVENT_TYPES.RECONCILE, unitId, {
      operationId, revision, status: units[0].status, affected: units.length });
    return outcome;
  }

  function submit(event) {
    const input = { ...event };
    const task = queue.then(() => handle(input));
    queue = task.catch(() => {});
    return task;
  }
  function onEvent(event) {
    if (event?.context !== scope) return;
    submit(event).then(result => hub.emit('neura.result', result),
      () => hub.emit('neura.rejected', { context: scope, reason: 'observation_failed' }));
  }
  // Only a trusted host can associate a task with a node and scope.
  // No task payload, approval flags or provider data pass to the monitor.
  function onTask(change) {
    const input = { taskId: change?.taskId, from: change?.from, to: change?.to };
    if (typeof input.taskId !== 'string') return;
    try {
      const match = mapTask(input);
      if (match) onEvent({ operationId: input.taskId, unitId: match.unitId,
        revision: match.revision, context: scope });
    } catch {
      hub.emit('neura.rejected', { context: scope, reason: 'binding_failed' });
    }
  }
  if (mapTask) hub?.on('task.status.changed', onTask);
  hub?.on('neura.changed', onEvent);
  return { submit, report, close() {
    stopped = true;
    hub?.off('neura.changed', onEvent);
    hub?.off('task.status.changed', onTask);
  } };
}
module.exports = { monitorChanges };
