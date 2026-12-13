import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { getPlatformProxy } from 'wrangler';
import manifest from '../config/ci-link.manifest.json' with { type: 'json' };

const token = process.env.CI_LINK_TOKEN || process.env.CI_MCP_TOKEN;
if (!token) throw new Error('Missing Ci Link credential');
const principal = 'deployment-' + randomUUID();
const url = manifest.transports[manifest.declaration.transportRef].url;
const proxy = await getPlatformProxy({ configPath: 'config/ci-link.probe.json', persist: false });
const kernel = proxy.env.KERNEL;

async function contact(payload) {
  const response = await kernel.fetch(url, {
    method: payload ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: {
      authorization: 'Bearer ' + token,
      'x-ci-principal': principal,
      'content-type': 'application/json',
    },
    body: payload && JSON.stringify(payload),
  });
  if (!response.ok) {
    const challenge = response.headers.get('cf-mitigated') === 'challenge';
    throw new Error('Ci Link HTTP ' + response.status + (challenge ? ' (Cloudflare challenge)' : ''));
  }
  return response.json();
}

try {
  const page = await kernel.fetch('https://cimeika.com.ua/ci-point/action/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Дія Ci<\/title>/);
  assert.equal((await kernel.fetch(url)).status, 401);
  const result = await contact({
    mode: 'contact',
    principal,
    source: 'github.actions.deploy',
    intent: 'Перевір актуальний стан Ci',
    surface: { contract: 'ci-link/v1', probe: principal },
  });
  assert.equal(result.ci?.status, 'ok');
  assert.equal(result.ci.workerActive, true);
  assert.equal(result.link.state, 'VERIFIED_CONTACT');
  assert.equal(result.link.durableSnapshot, true);
  assert.equal(result.evidence.requestAccepted, true);
  assert.ok(result.task?.id);
  assert.equal(result.evidence.taskId, result.task.id);
  assert.equal(result.task.status, 'COMPLETED');
  assert.equal(result.evidence.verification.status, 'verified');

  // A new request must load the marker from storage without receiving it in the body.
  for (let attempt = 0; ; attempt++) {
    const read = await contact();
    if (read.surface?.probe === principal && read.link.durableSnapshot) break;
    if (attempt >= 6) throw new Error('Snapshot not recovered after KV propagation window');
    await new Promise(resolve => setTimeout(resolve, 11000));
  }
  console.log('Ci Link verified, status task completed, snapshot restored. Task ID', result.task.id);
} finally {
  await proxy.dispose();
}
