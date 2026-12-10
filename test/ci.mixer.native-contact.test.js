'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ControlPlaneRegistry } = require('../src/ci/registry');
const at = Date.parse('2026-12-09T00:00:00.000Z');
const ports = [{ id: 'CI.IMAGE', contractVersion: '1' }];
const binding = (operatorId) => ({ authenticated: true, allowRegistration: true,
  operatorId, provider: operatorId, ports, transportRefs: ['native.route'],
  returnRefs: ['ci.result'], resourceRefs: ['capacity.ref'], evidenceRefs: ['proof.ref'] });
const manifest = (operatorId) => ({ operatorId, contactId: 'contact-1',
  manifestVersion: '1', ports, transportRef: 'native.route', returnRef: 'ci.result',
  resourceRef: 'capacity.ref', evidenceRef: 'proof.ref', expiresAt: '2026-12-10T00:00:00.000Z' });

test('two independent native contacts share one functional port, remain inactive candidates', () => {
  const registry = new ControlPlaneRegistry();
  const a = registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const b = registry.registerNativeContact(manifest('beta'), binding('beta'), at);
  assert.ok(a.accepted && b.accepted);
  assert.notEqual(a.id, b.id);
  assert.equal(registry.list().length, 2);
  for (const r of [a, b]) {
    const unit = registry.get(r.id);
    assert.equal(r.eligible, false);
    assert.equal(unit.observed_status, 'unverified');
    assert.equal(unit.desired_status, 'inactive');
    assert.deepEqual(unit.permissions, []);
    assert.deepEqual(unit.scopes, []);
    assert.deepEqual(unit.metadata.nativeContact.manifest.ports, ports);
  }
});
test('repeated declaration is a NO-OP', () => {
  const registry = new ControlPlaneRegistry();
  const a = registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const before = JSON.stringify(registry.list());
  const b = registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  assert.equal(b.id, a.id);
  assert.equal(b.changed, false);
  assert.equal(JSON.stringify(registry.list()), before);
});
test('untrusted, spoofed, expired and unbound declarations cannot register', () => {
  const registry = new ControlPlaneRegistry();
  const m = manifest('alpha'), b = binding('alpha');
  for (const [input, context, time, reason] of [
    [m, {}, at, 'UNAUTHORIZED'],
    [m, {...b, allowRegistration:false}, at, 'UNAUTHORIZED'],
    [m, binding('beta'), at, 'IDENTITY_MISMATCH'],
    [m, b, Date.parse(m.expiresAt), 'EXPIRED_OR_INVALID'],
    [{...m, ports:[{id:'CI.OTHER',contractVersion:'1'}]}, b, at, 'UNBOUND_PORT'],
    [{...m, transportRef:'arbitrary'}, b, at, 'UNBOUND_REFERENCE'],
    [{...m, permissions:['admin']}, b, at, 'INVALID_DECLARATION'],
    [{...m, evidenceRef:'untrusted'}, b, at, 'UNBOUND_REFERENCE'],
    [{...m, ports:[...ports,...ports]}, b, at, 'INVALID_PORTS']
  ]) assert.deepEqual(registry.registerNativeContact(input, context, time), {accepted:false,reason});
  assert.equal(registry.list().length, 0);
});
test('conflicting declaration cannot replace an existing identity', () => {
  const registry = new ControlPlaneRegistry();
  const m = manifest('alpha'), b = binding('alpha');
  const a = registry.registerNativeContact(m,b,at);
  const before = JSON.stringify(registry.get(a.id));
  assert.deepEqual(registry.registerNativeContact({...m,manifestVersion:'2'},b,at),
    {accepted:false,reason:'CONTACT_CONFLICT'});
  assert.equal(JSON.stringify(registry.get(a.id)),before);
});

test('generic observation never contacts or promotes an inactive native candidate', async () => {
  const { ControlPlaneObserver } = require('../src/ci/observer');
  const registry = new ControlPlaneRegistry();
  const { id } = registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const observer = new ControlPlaneObserver(registry);
  let calls = 0;
  observer.registerAdapter('alpha', { async observe() { calls++; return {status:'healthy'}; } });
  const result = await observer.observeUnit(id);
  assert.equal(calls, 0);
  assert.equal(result.status, 'unverified');
  assert.equal(result.evidence.reason, 'independent_native_contact_verification_required');
  assert.equal(registry.updateObserved(id, {observed_status:'healthy', metadata:{}}), null);
  assert.equal(registry.updateDesired(id, {desired_status:'active', permissions:['write']}), null);
  assert.equal(registry.get(id).observed_status, 'unverified');
  assert.equal(registry.get(id).desired_status, 'inactive');
  assert.deepEqual(registry.get(id).permissions, []);
});

test('candidate permits local inspection but no generic verification or execution', async () => {
  const { ResponsibilityGraph } = require('../src/ci/responsibilityGraph');
  const { POLICY_DECISION } = require('../src/ci/policy');
  const graph = new ResponsibilityGraph();
  const { id } = graph.registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  assert.equal(graph.policyGate(id, 'inspect').decision, POLICY_DECISION.ALLOWED);
  for (const action of ['observe','verify','health_check','apply_write','authorize_external']) {
    assert.equal(graph.policyGate(id, action).decision, POLICY_DECISION.BLOCKED);
  }
  const other = graph.registerUnit({name:'other', provider:'alpha'});
  const {approvalRequest} = graph.policyGate(other.id, 'apply_write');
  graph.approveRequest(approvalRequest.requestId);
  let calls = 0;
  const result = await graph.apply(id, 'apply_write', approvalRequest.requestId, {
    async apply() { calls++; return {applied:true}; }
  });
  assert.equal(result.applied, false);
  assert.equal(calls, 0);
});


test('generic registration and returned candidate references cannot overwrite or promote contact identity', () => {
  const registry = new ControlPlaneRegistry();
  const {id} = registry.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const before = JSON.stringify(registry.get(id));
  assert.throws(() => registry.register({id, provider:'alpha', observed_status:'healthy'}), /reserved/);
  assert.throws(() => registry.register({name:id, provider:'alpha'}), /reserved/);
  for (const unit of [registry.get(id), registry.list()[0], registry.findByName('alpha',id)]) {
    assert.throws(() => { unit.desired_status = 'active'; }, TypeError);
    assert.throws(() => { unit.metadata.nativeContact.manifest.ports[0].id = 'CI.OTHER'; }, TypeError);
    assert.throws(() => { unit.permissions.push('write'); }, TypeError);
  }
  assert.equal(JSON.stringify(registry.get(id)), before);
  assert.equal(registry.findByName('alpha',id).id,id);
});

test('candidate journal record round trips into the same inactive identity under current grants', () => {
  const original = new ControlPlaneRegistry();
  const a = original.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const b = original.registerNativeContact(manifest('beta'), binding('beta'), at);
  const records = JSON.parse(JSON.stringify([a,b].map(r => original.nativeContactRecord(r.id))));
  const restarted = new ControlPlaneRegistry();
  for (const record of records) {
    const grant = binding(record.manifest.operatorId);
    const result = restarted.restoreNativeContact(record, grant, at);
    assert.equal(result.accepted, true);
    assert.equal(result.id, record.id);
    assert.equal(result.hash, record.hash);
    assert.equal(result.eligible, false);
    assert.equal(restarted.get(record.id).desired_status, 'inactive');
    assert.equal(restarted.get(record.id).observed_status, 'unverified');
    assert.deepEqual(restarted.get(record.id).permissions, []);
    assert.equal(restarted.restoreNativeContact(record, grant, at).changed, false);
  }
  assert.equal(restarted.list().length, 2);
  assert.equal(original.nativeContactRecord('missing'), null);
  records[0].manifest.ports[0].id = 'changed';
  assert.equal(original.nativeContactRecord(a.id).manifest.ports[0].id, 'CI.IMAGE');
});

test('candidate replay rejects altered records, stale or revoked grants, and spoofing before mutation', () => {
  const original = new ControlPlaneRegistry();
  const a = original.registerNativeContact(manifest('alpha'), binding('alpha'), at);
  const record = original.nativeContactRecord(a.id);
  const restarted = new ControlPlaneRegistry();
  for (const [input, grant, time, reason] of [
    [{...record, hash:'0'.repeat(64)}, binding('alpha'), at, 'CANDIDATE_RECORD_MISMATCH'],
    [{...record, id:'native-contact:'+'0'.repeat(64)}, binding('alpha'), at, 'CANDIDATE_RECORD_MISMATCH'],
    [{...record, provider:'beta'}, binding('alpha'), at, 'CANDIDATE_RECORD_MISMATCH'],
    [{...record, manifest:{...record.manifest, manifestVersion:'2'}}, binding('alpha'), at, 'CANDIDATE_RECORD_MISMATCH'],
    [{...record, eligible:true}, binding('alpha'), at, 'INVALID_CANDIDATE_RECORD'],
    [record, {...binding('alpha'), allowRegistration:false}, at, 'UNAUTHORIZED'],
    [record, binding('beta'), at, 'IDENTITY_MISMATCH'],
    [record, {...binding('alpha'), ports:[]}, at, 'UNBOUND_PORT'],
    [record, binding('alpha'), Date.parse(record.manifest.expiresAt), 'EXPIRED_OR_INVALID']
  ]) assert.deepEqual(restarted.restoreNativeContact(input,grant,time), {accepted:false,reason});
  assert.equal(restarted.list().length,0);
});
