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
