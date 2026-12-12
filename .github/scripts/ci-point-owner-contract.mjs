// Only run against the disposable, loopback Supabase stack on the CI runner.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const api = 'http://127.0.0.1:54321';
const key = process.env.ANON_KEY;
assert.ok(key, 'Missing local Supabase anon key');
async function post(path, body, token, expected = 200) {
  const headers = { 'content-type': 'application/json', apikey: key };
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(api + path, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(res.status, expected, path);
  return res.json();
}
async function signIn() {
  const credentials = { email: randomUUID() + '@example.test', password: randomUUID() };
  await post('/auth/v1/signup', credentials);
  return post('/auth/v1/token?grant_type=password', credentials);
}
// Warm the disposable Edge process before starting the short-lived token clock.
// The concurrent replay test below still makes six requests without retries.
const edge = '/functions/v1/ci-link';
for (let attempt = 0; ; attempt++) {
  const probe = await fetch(api + edge, {
    method: 'POST', headers: { apikey: key, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'point.read', operationId: 'ci-op-' + randomUUID() })
  });
  await probe.arrayBuffer();
  if (probe.status === 401) break;
  if (![502, 503, 504].includes(probe.status) || attempt >= 9) {
    throw new Error('Local Edge readiness returned ' + probe.status);
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
const [owner, other] = await Promise.all([signIn(), signIn()]);
const id = 'ci-op-' + randomUUID();
const contact = { mode: 'point.contact', operationId: id, point: { intent: 'remember this local test event' } };
const read = { mode: 'point.read', operationId: id };
const approve = { ...read, mode: 'point.approve' };
const concurrent = await Promise.all(Array.from({ length: 6 }, () => post(edge, contact, owner.access_token)));
const initial = concurrent[0].core.task;
assert.equal(initial.signalId, id);
assert.equal(initial.status, 'COMPLETED');
assert.equal(initial.verification.status, 'verified');
assert.equal(initial.result.outcome, 'ok');
assert.equal(initial.verification.method, 'owner_record_readback');
assert.equal(initial.verificationResults[0].evidence.operationId, id);
for (const response of concurrent) assert.deepEqual(response.core.task, initial);

const renewed = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: owner.refresh_token });
assert.equal(renewed.user.id, owner.user.id);
assert.notEqual(renewed.refresh_token, owner.refresh_token);
for (const request of [read, contact]) {
  const response = await post(edge, request, renewed.access_token);
  assert.equal(response.operationId, id);
  assert.deepEqual(response.core.task, initial);
}
await post(edge, { ...contact, point: { intent: 'different' } }, renewed.access_token, 409);
for (const request of [read, approve]) {
  await post(edge, request, undefined, 401);
  await post(edge, request, 'unusable', 401);
  await post(edge, request, other.access_token, 404);
}
const classified = await post(edge, { ...contact, operationId: 'ci-op-' + randomUUID(),
  point: { intent: 'What time is it?' } }, renewed.access_token);
assert.equal(classified.core.task.status, 'BLOCKED');
assert.equal(classified.core.task.verification.status, 'unverified');
assert.deepEqual(classified.core.task.verificationResults, []);
const gated = { ...contact, operationId: 'ci-op-' + randomUUID(), point: { intent: 'deploy service' } };
const waiting = (await post(edge, gated, renewed.access_token)).core.task;
assert.equal(waiting.status, 'WAITING_APPROVAL');
const consent = { mode: 'point.approve', operationId: gated.operationId };
await post(edge, consent, other.access_token, 404);
const approved = (await post(edge, consent, renewed.access_token)).core.task;
assert.equal(approved.id, waiting.id);
assert.equal(approved.approvalState, 'approved');
assert.equal(approved.status, 'BLOCKED');
assert.deepEqual((await post(edge, consent, renewed.access_token)).core.task, approved);
const expires = JSON.parse(Buffer.from(owner.access_token.split('.')[1], 'base64url')).exp;
const delay = Math.max(0, expires * 1000 - Date.now() + 3000);
assert.ok(delay < 70000, 'Local Auth fixture must use short-lived access tokens');
await new Promise(resolve => setTimeout(resolve, delay));
await post(edge, read, owner.access_token, 401);
console.log('Owner sign-in, refresh, durable readback, concurrent replay, isolated consent: passed.');
