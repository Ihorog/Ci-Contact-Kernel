'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const hub = require('../src/ciHub');
const { ResponsibilityGraph } = require('../src/ci/responsibilityGraph');
const { loadMap } = require('../src/ci/neuraMap');
const { check } = require('../scripts/neura-check.cjs');

function fixture() {
  const graph = new ResponsibilityGraph();
  const state = { now: Date.now(), network: 'healthy', calls: 0 };
  for (const id of ['contact','point','result','other']) {
    graph.registerUnit({ id, environment: 'local', provider: 'fixture', metadata: { participation: 1 } });
  }
  graph.addDependencyEdge('point','contact');
  graph.addDependencyEdge('result','point');
  graph.addDependencyEdge('other','contact','evidence_for');
  graph.registerAdapter('fixture', { observe: async (unit, event) => {
    state.calls++;
    return { status: unit.id === 'contact' ? state.network : 'healthy',
      evidence: { ...event, unitId: unit.id, verified: true, ref: 'fixture' } };
  } });
  const monitor = graph.monitorChanges({ scope: 'test', clock: () => state.now, ttlMs: 1000 });
  const event = (unitId, revision = 1) => ({ operationId: 'case.' + revision, unitId, revision, context: 'test' });
  return { graph, monitor, state, event };
}

test('Ci Point: loss and recovery propagate once through a cycle; ownership links ignored', async () => {
  const { graph, monitor, state, event } = fixture();
  graph.addDependencyEdge('result','contact');
  graph.addDependencyEdge('contact','result');
  for (const id of ['point','result','contact']) await monitor.submit(event(id));
  state.network = 'offline';
  const loss = await monitor.submit(event('contact',2));
  assert.deepEqual(loss.units.map(u=>u.id), ['contact','point','result']);
  assert.ok(loss.units.every(u=>u.status==='BLOCKED' && u.blockers[0].cause==='offline'));
  assert.equal(graph.registry.get('point').observed_status,'healthy');
  state.network = 'healthy';
  assert.ok((await monitor.submit(event('contact',3))).units.every(u=>!u.blockers.length));
});

test('expiring authorization blocks even a recent receipt; no writes', async () => {
  const { graph, monitor, state, event } = fixture();
  graph.registry.updateDesired('contact', { expires_at: new Date(state.now+50).toISOString() });
  await monitor.submit(event('contact'));
  state.now += 50;
  const r = await monitor.submit(event('contact'));
  assert.equal(r.units[0].blockers[0].cause,'authorization_expired');
  assert.equal(state.calls,1);
  assert.equal(graph.audit.byType('action_applied').length,0);
});

test('same revision is single flight; stale, conflicting and cross-scope events fail', async () => {
  const { monitor, event, state, graph } = fixture();
  const e = event('contact');
  const two = await Promise.all([monitor.submit(e),monitor.submit(e)]);
  assert.deepEqual(two.map(x=>x.reused),[false,true]);
  assert.equal(state.calls,1);
  for (const override of [{revision:0},{operationId:'other'},{context:'public'}])
    await assert.rejects(monitor.submit({...e,...override}));
  graph.registry.updateDesired('contact',{ scopes:['new'] });
  assert.equal((await monitor.submit(e)).reused,false);
  state.now += 1000;
  assert.equal((await monitor.submit(e)).reused,false);
  assert.equal(state.calls,3);
});

test('only the registered reader can supply evidence, never the triggering event', async () => {
  const { monitor, graph, event } = fixture();
  for (const evidence of [{}, { verified:true, ref:'x', context:'other', unitId:'contact' }]) {
    graph.registerAdapter('fixture',{ observe: async () => ({status:'healthy',evidence}) });
    const r = await monitor.submit({...event('contact'), verified:true, status:'healthy'});
    assert.equal(r.units[0].status,'BLOCKED');
    assert.equal(graph.registry.get('contact').last_verified_at,null);
  }
});

test('inactive, unknown and absent units fail closed without calling a provider', async () => {
  const { monitor, graph, event, state } = fixture();
  for (const [p,cause] of [[0,'inactive'],[null,'unclassified']]) {
    graph.registry.updateObserved('contact',{metadata:{participation:p}});
    assert.equal((await monitor.submit(event('contact'))).units[0].blockers[0].cause,cause);
  }
  await assert.rejects(monitor.submit(event('missing')));
  assert.equal(state.calls,0);
});

test('in-flight permission change discards result', async () => {
  const { monitor, graph, event } = fixture();
  graph.registerAdapter('fixture',{observe: async () => {
    graph.registry.updateDesired('contact',{permissions:['changed']});
    return {status:'healthy'};
  }});
  await assert.rejects(monitor.submit(event('contact')), /cancelled/);
  assert.equal(graph.registry.get('contact').observed_status,'unknown');
});

test('CiHub event returns the same operationId and detaches cleanly', async () => {
  const { graph, event } = fixture();
  const count = hub.listenerCount('neura.changed');
  const m = graph.monitorChanges({scope:'test',hub});
  try {
    const outcome = once(hub,'neura.result');
    hub.emit('neura.changed',event('contact'));
    const [result] = await outcome;
    assert.equal(result.operationId,'case.1');
    assert.equal(result.units[0].status,'OBSERVED_HEALTHY');
  } finally { m.close(); }
  assert.equal(hub.listenerCount('neura.changed'),count);
});

function mapFixture() {
  const n = {participation:1,evidence:'link',parent:'owner'};
  const edge = {source:'link',target:'owner',relation:'link',evidence:'link'};
  return {id:'CI-NEURA-001',nodes:{owner:{...n,parent:null},link:n},sources:{link:'test'},edges:[edge,edge]};
}
test('map reduces repeated references without promoting hyperlinks to dependencies', () => {
  const map = mapFixture();
  const r = loadMap(map);
  assert.equal(r.duplicates,1);
  assert.deepEqual(r.graph.reconciler.dependencyPairs(),[]);
  map.nodes.link.parent='link';
  assert.throws(()=>loadMap(map),/cycle/);
  map.nodes.link.parent='missing';
  assert.throws(()=>loadMap(map),/reference/);
});
test('snapshot check rejects wrong scopes and stale samples', async () => {
  const map = mapFixture();
  const link = {taskCountScope:'public-isolate', timestamp:new Date(0).toISOString()};
  await assert.rejects(check({map,snapshots:{link}}));
  link.taskCountScope='private-mcp';
  link.timestamp=new Date().toISOString();
  await assert.rejects(check({map,snapshots:{link}}));
});

test('sandbox only: bound proof required, no replay after revocation event', async () => {
  const { paymentReader } = require('../src/ci/neuraPayment');
  const g = new ResponsibilityGraph();
  g.registerUnit({id:'verify',environment:'local',metadata:{participation:1},provider:'fixture'});
  const proof = { operationId:'pay', environment:'sandbox', orderId:'o', artifactOrderId:'o',
    artifactId:'a', orderArtifactId:'a', orderStatus:'fulfilled', verification:'verified',
    amountCents:1700, currency:'USD' };
  let current = proof;
  g.registerAdapter('fixture',paymentReader(async () => current));
  const m = g.monitorChanges({scope:'sandbox'});
  const e = {operationId:'pay',unitId:'verify',context:'sandbox',revision:1};
  assert.equal((await m.submit(e)).units[0].status,'OBSERVED_HEALTHY');
  assert.equal((await m.submit(e)).reused,true);
  for (const change of [{verification:'revoked'},{orderArtifactId:'b'},{amountCents:1699},
    {environment:'live'},{operationId:'wrong'},{orderStatus:'pending'},{currency:'EUR'}]) {
    current = {...proof,...change};
    e.revision++;
    assert.equal((await m.submit(e)).units[0].status,'BLOCKED');
  }
});

test('existing task event keeps causal ID and excludes untrusted task payload', async () => {
  const { graph } = fixture();
  const m = graph.monitorChanges({scope:'trusted',hub,mapTask: info =>
    info.taskId === 'op-1' && info.to === 'COMPLETED' && !info.task ?
      {unitId:'contact',revision:7} : null });
  try {
    const out = once(hub,'neura.result');
    hub.emit('task.status.changed',{ taskId:'op-1', to:'COMPLETED',task:{unitId:'other'} });
    const [result] = await out;
    assert.equal(result.operationId,'op-1');
    assert.equal(result.unitId,'contact');
    assert.equal(result.units[0].status,'OBSERVED_HEALTHY');
  } finally { m.close(); }
});

test('private Worker status alone cannot verify a storage read', async () => {
  const map = mapFixture();
  map.sources.private='fixture';
  for (const id of ['private','do']) map.nodes[id]={parent:'owner',participation:1,evidence:'private'};
  map.edges.push({source:'private',target:'do',relation:'storage',evidence:'private'});
  const snapshots={private:{timestamp:new Date().toISOString(),status:'ok',workerActive:true,
    taskCountScope:'private-mcp',storage:'cloudflare-durable-object-sqlite',
    durableStorage:true,privateProcessStoreBound:true}};
  assert.equal((await check({map,snapshots})).results.private.blockers[0].id,'do');
  snapshots.storageRead={sameTask:false,status:'COMPLETED',verification:'verified'};
  await assert.rejects(check({map,snapshots}));
  snapshots.storageRead.sameTask=true;
  assert.deepEqual((await check({map,snapshots})).results.private.blockers,[]);
});
