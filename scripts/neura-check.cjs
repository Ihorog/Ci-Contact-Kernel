'use strict';
// Local-only. Pipe JSON { map, snapshots? } on stdin. No writes, no network.
const { readFileSync } = require('node:fs');
const { loadMap } = require('../src/ci/neuraMap');

async function check({ map, snapshots = {} }) {
  const { graph, references, duplicates } = loadMap(map);
  const scope = 'local-snapshot';
  const monitor = graph.monitorChanges({ scope });
  const results = {};
  // A successful, matching read is distinct from Worker availability. It
  // proves data access only for this snapshot, not persistence after restart.
  const read = snapshots.storageRead;
  if (read) {
    const at = Date.parse(snapshots.private?.timestamp);
    if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 300000 ||
        snapshots.private?.taskCountScope !== 'private-mcp' ||
        snapshots.private?.storage !== 'cloudflare-durable-object-sqlite' ||
        snapshots.private.durableStorage !== true || read.sameTask !== true ||
        read.status !== 'COMPLETED' || read.verification !== 'verified' ||
        graph.registry.get('do')?.provider !== 'private') throw new Error('Invalid storage read');
    graph.registerAdapter('private', {observe: async (u, event) => ({
      status: 'healthy', evidence: { ...event, unitId: u.id, ref: 'ci_state+ci_verify', verified: true }
    })});
    await monitor.submit({ context: scope, operationId: 'CI-NEURA-001.read', unitId: 'do', revision: at });
    results.storageRead = graph.registry.get('do').observed_status;
  }
  for (const [id, expected, storage, durable] of [
    ['private','private-mcp','cloudflare-durable-object-sqlite',true],
    ['link','public-isolate','isolate-memory',false],
  ]) {
    const snapshot = snapshots[id];
    if (!snapshot) continue;
    const unit = graph.registry.get(id);
    if (!unit || unit.provider !== id) throw new Error('Source mismatch');
    const at = Date.parse(snapshot.timestamp);
    const age = Date.now() - at;
    if (!Number.isFinite(at) || age < -30000 || age > 300000 ||
        snapshot.taskCountScope !== expected) throw new Error('Stale or mismatched snapshot');
    graph.registerAdapter(id, { observe: async (u, event) => {
      const healthy = snapshot.status === 'ok' && snapshot.workerActive === true &&
        snapshot.storage === storage && snapshot.durableStorage === durable &&
        (!durable || snapshot.privateProcessStoreBound === true);
      return { status: healthy ? 'healthy' : 'degraded',
        evidence: { ...event, unitId: u.id, ref: snapshot.timestamp, verified: true } };
    } });
    const event = { context: scope, operationId: 'CI-NEURA-001.' + id, unitId: id, revision: at };
    const first = await monitor.submit(event);
    const replay = await monitor.submit(event);
    results[id] = { measured: graph.registry.get(id).observed_status,
      affected: first.units.length, blockers: first.units[0].blockers, reused: replay.reused };
  }
  monitor.close();
  return { nodes: graph.registry.list().length, references, duplicates,
    operationalEdges: graph.reconciler.dependencyPairs().length, results };
}

if (require.main === module) {
  check(JSON.parse(readFileSync(0, 'utf8'))).then(r => console.log(JSON.stringify(r)),
    () => { console.error('Map or snapshot rejected'); process.exitCode = 1; });
}
module.exports = { check };
