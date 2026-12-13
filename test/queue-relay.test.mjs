import test from 'node:test';
import assert from 'node:assert/strict';
import relay from '../src/queueRelay.mjs';

test('queue relay limits routes and headers to the kernel background service', async () => {
  const base = 'https://ci-vercel-queue.iglu963.workers.dev';
  const env = { KERNEL: { fetch: req => req } };
  for (const path of ['/ci', '/ci/background/../tasks', '/mcp/ci', '/ci/background/task/other', '/ci/background/status/']) {
    assert.equal((await relay.fetch(new Request(base + path), env)).status, 404);
  }
  const call = (path, options) => relay.fetch(new Request(base + '/ci/background/' + path, options), env);
  assert.equal((await call('tasks')).status, 401);
  const headers = { authorization: 'Bearer test-only', cookie: 'unused', 'idempotency-key': 'example' };
  const status = await call('status?extra=ignored', { headers });
  assert.equal(status.url, 'https://ciplus.cimeika.com.ua/ci/background/status');
  assert.equal(status.headers.has('authorization'), false);
  const job = await call('task', { method: 'POST', headers, body: '{}'});
  assert.equal(job.headers.get('authorization'), headers.authorization);
  assert.equal(job.headers.get('idempotency-key'), 'example');
  assert.equal(job.headers.has('cookie'), false);
  assert.equal(await job.text(), '{}');
});
