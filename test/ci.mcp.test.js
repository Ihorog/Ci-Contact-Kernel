'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createCiMcpApp } = require('../src/ciMcpServer');
const { GitHubAdapter, REPOSITORY_CREATE_ACTION } = require('../src/adapters/githubAdapter');
const { CapabilityRegistry } = require('../src/capabilityRegistry');
const { ResponsibilityGraph } = require('../src/ci/responsibilityGraph');
const { handleCiMcpMessage } = require('../src/ciMcpCore');

function rpc(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

function responseJson(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createHarness(env = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    calls.push({ url: target.toString(), path: `${target.pathname}${target.search}`, method: init.method || 'GET', body: init.body || '' });
    if (target.pathname === '/ci/status') return responseJson({ status: 'ok', runtime: 'test' });
    if (target.pathname === '/ci/tasks') return responseJson({ tasks: [{ id: 't1', status: 'BLOCKED' }] });
    if (target.pathname === '/ci/task/t1' && (init.method || 'GET') === 'GET') {
      return responseJson({
        task: {
          id: 't1',
          status: 'BLOCKED',
          permissionDecision: 'BLOCKED: confirmation required',
          verification: { status: 'blocked', method: 'safe_stub' },
          nextSuggestedAction: 'Confirm externally.',
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      });
    }
    if (target.pathname === '/ci/signal') return responseJson({ task: { id: 't2', status: 'BLOCKED' } }, 202);
    if (target.pathname === '/ci/task/t1/run') return responseJson({ task: { id: 't1', status: 'BLOCKED' } });
    return responseJson({ error: 'not found' }, 404);
  };
  const app = createCiMcpApp({
    env,
    fetchImpl,
    baseUrl: 'https://ciplus.cimeika.com.ua',
  });
  return { app, calls };
}

function testResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function testIdempotencyStore() {
  const entries = new Map();
  return {
    async runOnce({ key, fingerprint }, work) {
      const prior = entries.get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error('conflict');
        return prior.promise;
      }
      const entry = { fingerprint, promise: Promise.resolve().then(work) };
      entries.set(key, entry);
      return entry.promise;
    },
  };
}

test('Ci MCP initialize negotiates the stable protocol and advertises tools', async () => {
  const { app } = createHarness();
  const response = await request(app)
    .post('/mcp/ci')
    .send(rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }));

  assert.equal(response.status, 200);
  assert.equal(response.body.result.protocolVersion, '2025-06-18');
  assert.equal(response.body.result.serverInfo.name, 'ci-plus-mcp');
  assert.equal(response.body.result.capabilities.tools.listChanged, false);
});

test('Ci MCP is read-only by default', async () => {
  const { app } = createHarness();
  const response = await request(app).post('/mcp/ci').send(rpc(2, 'tools/list'));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.result.tools.map((tool) => tool.name), ['ci_status', 'ci_state', 'ci_verify']);
  for (const tool of response.body.result.tools) assert.equal(tool.annotations.readOnlyHint, true);
});

test('Ci MCP advertises write tools only with both server enablement and bearer authorization', async () => {
  const { app } = createHarness({ CI_MCP_WRITE_ENABLED: 'true', CI_MCP_TOKEN: 'secret' });
  const response = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer secret')
    .send(rpc(3, 'tools/list'));

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.result.tools.map((tool) => tool.name), ['ci_status', 'ci_state', 'ci_verify', 'ci_resolve', 'ci_execute']);
  const executeTool = response.body.result.tools.find((tool) => tool.name === 'ci_execute');
  assert.equal(executeTool.annotations.readOnlyHint, false);
  assert.equal(executeTool.annotations.destructiveHint, true);
  assert.equal(executeTool.annotations.openWorldHint, true);
});

test('ci_status reads only the Ci+ control-plane status endpoint', async () => {
  const { app, calls } = createHarness();
  const response = await request(app)
    .post('/mcp/ci')
    .send(rpc(4, 'tools/call', { name: 'ci_status', arguments: {} }));

  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, false);
  assert.deepEqual(calls.map((call) => [call.method, call.path]), [['GET', '/ci/status']]);
});

test('direct write calls fail closed when MCP write capability is disabled', async () => {
  const { app, calls } = createHarness();
  const response = await request(app)
    .post('/mcp/ci')
    .send(rpc(5, 'tools/call', { name: 'ci_resolve', arguments: { signal: { message: 'run' } } }));

  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, true);
  assert.equal(calls.length, 0);
});

test('ci_execute never forwards client-supplied permission overrides', async () => {
  const { app, calls } = createHarness({ CI_MCP_WRITE_ENABLED: 'true', CI_MCP_TOKEN: 'secret' });
  const response = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer secret')
    .send(rpc(6, 'tools/call', {
      name: 'ci_execute',
      arguments: {
        task_id: 't1',
        permissions: { repoWrite: true, externalApiWrite: true, deployOrDeviceConfirm: true },
      },
    }));

  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, false);
  assert.deepEqual(calls.map((call) => [call.method, call.path, call.body]), [['POST', '/ci/task/t1/run', '{}']]);
});

test('ci_verify returns verification evidence without changing task state', async () => {
  const { app, calls } = createHarness();
  const response = await request(app)
    .post('/mcp/ci')
    .send(rpc(7, 'tools/call', { name: 'ci_verify', arguments: { task_id: 't1' } }));

  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, false);
  assert.equal(response.body.result.structuredContent.task_id, 't1');
  assert.deepEqual(response.body.result.structuredContent.verification, { status: 'blocked', method: 'safe_stub' });
  assert.deepEqual(calls.map((call) => [call.method, call.path]), [['GET', '/ci/task/t1']]);
});

test('Ci MCP rejects unexpected browser origins', async () => {
  const { app } = createHarness();
  const response = await request(app)
    .post('/mcp/ci')
    .set('Origin', 'https://example.com')
    .send(rpc(8, 'tools/list'));

  assert.equal(response.status, 403);
  assert.equal(response.body.error, 'Origin not allowed.');
});

test('repository creation is hidden and fails closed when the approved path is not configured', async () => {
  const calls = [];
  const app = createCiMcpApp({
    env: {
      CI_MCP_WRITE_ENABLED: 'true',
      CI_MCP_TOKEN: 'secret',
      CI_GITHUB_REPOSITORY_CREATE_ENABLED: 'true',
    },
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      return testResponse({});
    },
    githubFetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      return testResponse({ login: 'Ihorog' });
    },
  });

  const list = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer ' + 'se' + 'cret')
    .send(rpc(20, 'tools/list'));
  const names = list.body.result.tools.map((tool) => tool.name);
  assert.equal(names.includes('github_repository_create'), false);

  const call = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer ' + 'se' + 'cret')
    .send(rpc(21, 'tools/call', {
      name: 'github_repository_create',
      arguments: { unit_id: 'unit', approval_id: 'approval' },
    }));
  assert.equal(call.body.result.isError, true);
  assert.deepEqual(calls, []);
});

test('MCP dispatches repository creation only through registered capability and approved Ci path', async () => {
  const graph = new ResponsibilityGraph();
  const unit = graph.registerUnit({
    name: 'github-account',
    provider: 'github',
    approval_class: 'critical',
  });
  const gate = graph.policyGate(unit.id, REPOSITORY_CREATE_ACTION, {
    extra: {
      action: REPOSITORY_CREATE_ACTION,
      owner: 'Ihorog',
      name: 'ci-kernel',
      private: true,
      task_id: 'mcp-task-111',
      checkpoint_id: 'mcp-checkpoint-111',
      operation_id: 'mcp-operation-111',
    },
  });
  graph.approveRequest(gate.approvalRequest.requestId, 'user');

  const githubCalls = [];
  const app = createCiMcpApp({
    env: {
      CI_MCP_WRITE_ENABLED: 'true',
      CI_MCP_TOKEN: 'secret',
      CI_GITHUB_REPOSITORY_CREATE_ENABLED: 'true',
      GITHUB_TOKEN: 'test-only-fake-github-token',
    },
    fetchImpl: async () => testResponse({}),
    githubFetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      githubCalls.push([init.method, path, init.body || null]);
      if (path === '/user') return testResponse({ login: 'Ihorog' });
      if (path === '/user/repos') return testResponse({ id: 1 }, 201);
      return testResponse({ full_name: 'Ihorog/ci-kernel', private: true });
    },
    githubIdempotencyStore: testIdempotencyStore(),
    verifyCiAuthorization: async ({ taskId, checkpointId, operationId, intent, requiredPermissions }) => ({
      verified: true,
      taskId,
      checkpointId,
      operationId,
      intent,
      grantedPermissions: {
        repoWrite: requiredPermissions.includes('repoWrite'),
        externalApiWrite: requiredPermissions.includes('externalApiWrite'),
      },
    }),
    responsibilityGraph: graph,
  });

  const listed = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer ' + 'se' + 'cret')
    .send(rpc(22, 'tools/list'));
  const tool = listed.body.result.tools.find((entry) => entry.name === 'github_repository_create');
  assert.ok(tool, JSON.stringify(listed.body.result.tools.map((entry) => entry.name)));
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.idempotentHint, true);

  const result = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer ' + 'se' + 'cret')
    .send(rpc(23, 'tools/call', {
      name: 'github_repository_create',
      arguments: { unit_id: unit.id, approval_id: gate.approvalRequest.requestId },
    }));

  assert.equal(result.body.result.isError, false);
  assert.equal(result.body.result.structuredContent.applied, true);
  assert.deepEqual(githubCalls.map(([method, path]) => [method, path]), [
    ['GET', '/user'],
    ['POST', '/user/repos'],
    ['GET', '/repos/Ihorog/ci-kernel'],
  ]);
  assert.deepEqual(JSON.parse(githubCalls[1][2]), { name: 'ci-kernel', private: true });
  assert.equal(JSON.stringify(result.body).includes('test-only-fake-github-token'), false);
});

test('MCP caller cannot override repository target or supply approval booleans', async () => {
  const graph = new ResponsibilityGraph();
  const unit = graph.registerUnit({ name: 'github-account', provider: 'github', approval_class: 'critical' });
  const calls = [];
  const githubAdapter = new GitHubAdapter({
    fetchImpl: async (url) => {
      calls.push(new URL(url).pathname);
      return testResponse({ login: 'Ihorog' });
    },
    tokenProvider: async () => 'fake-github-token',
    idempotencyStore: testIdempotencyStore(),
    verifyCiAuthorization: async () => ({ verified: true }),
  });
  const app = createCiMcpApp({
    env: {
      CI_MCP_WRITE_ENABLED: 'true',
      CI_MCP_TOKEN: 'secret',
      CI_GITHUB_REPOSITORY_CREATE_ENABLED: 'true',
    },
    githubAdapter,
    responsibilityGraph: graph,
  });

  const response = await request(app)
    .post('/mcp/ci')
    .set('Authorization', 'Bearer ' + 'se' + 'cret')
    .send(rpc(24, 'tools/call', {
      name: 'github_repository_create',
      arguments: {
        unit_id: unit.id,
        approval_id: 'caller-chosen',
        authorized: true,
        owner: 'attacker',
        name: 'public-repo',
        private: false,
      },
    }));

  assert.equal(response.body.result.isError, true);
  assert.equal(calls.length, 0);
});

for (const missingPermission of ['repoWrite', 'externalApiWrite']) {
  test(`MCP rejects registered GitHub capability missing ${missingPermission}`, async () => {
    let executeCalls = 0;
    const registry = new CapabilityRegistry();
    registry.register({
      toolId: 'github.repository.create',
      riskClass: 'CRITICAL',
      requiredPermissionLevel: 'L4_EXTERNAL_API_WRITE',
      requiredPermissions: ['repoWrite', 'externalApiWrite'].filter((permission) => permission !== missingPermission),
      execute: async () => {
        executeCalls += 1;
        return { applied: true };
      },
    });

    const result = await handleCiMcpMessage({
      message: rpc(25, 'tools/call', {
        name: 'github_repository_create',
        arguments: { unit_id: 'github-unit', approval_id: 'approved-request-locator' },
      }),
      headers: { authorization: 'Bearer ' + 'se' + 'cret' },
      env: {
        CI_MCP_WRITE_ENABLED: 'true',
        CI_MCP_TOKEN: 'secret',
        CI_GITHUB_REPOSITORY_CREATE_ENABLED: 'true',
      },
      capabilityRegistry: registry,
      responsibilityGraph: { apply: async () => ({ applied: true }) },
      githubRepositoryCreateEnabled: true,
    });

    assert.equal(result.response.result.isError, true);
    assert.equal(result.response.result.structuredContent.error, 'GitHub repository creation capability is unavailable.');
    assert.equal(executeCalls, 0);
  });
}
