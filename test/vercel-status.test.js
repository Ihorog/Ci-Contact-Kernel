const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

test('Vercel cold start serves /ci/status when local data directory cannot be created', async (t) => {
  const cwd = process.cwd();
  const vercel = process.env.VERCEL;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-status-'));
  t.after(() => {
    process.chdir(cwd);
    if (vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = vercel;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // Block mkdir even when tests run as root.
  fs.writeFileSync(path.join(root, 'data'), '');
  process.chdir(root);
  process.env.VERCEL = '1';
  const app = require('../src/server').createApp({
    fetchImpl: async () => Response.json({ durableStorage: true, queueDepth: 0, workerActive: true })
  });
  const { body } = await request(app).get('/ci/status').expect(200).expect('Content-Type', /json/);
  assert.equal(typeof body.queueDepth, 'number');
});
