'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GitHubAdapter,
  REPOSITORY_CREATE_ACTION,
  registerGithubRepositoryCapability,
} = require('../src/adapters/githubAdapter');
const { CapabilityRegistry } = require('../src/capabilityRegistry');
const { ResponsibilityGraph } = require('../src/ci/responsibilityGraph');

const TASK_ID = 'task-111';
const CHECKPOINT_ID = 'checkpoint-111';
const OPERATION_ID = 'operation-111';
const TOKEN = 'test-only-fake-token';
const TARGET = {
  action: REPOSITORY_CREATE_ACTION,
  owner: 'Ihorog',
  name: 'ci-kernel',
  private: true,
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMemoryStoreForTest() {
  // Test simulation only; production must inject a durable atomic store.
  const rows = new Map();
  return {
    rows,
    async runOnce({ key, fingerprint }, work) {
      const prior = rows.get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error('conflicting idempotency fingerprint');
        return prior.promise;
      }
      const entry = { fingerprint, promise: Promise.resolve().then(work) };
      rows.set(key, entry);
      return entry.promise;
    },
  };
}

function authorizedCiVerifier() {
  return async ({ taskId, checkpointId, operationId, intent, requiredPermissions }) => {
    assert.deepEqual(requiredPermissions, ['repoWrite', 'externalApiWrite']);
    return {
      verified: true,
      taskId,
      checkpointId,
      operationId,
      intent,
      grantedPermissions: { repoWrite: true, externalApiWrite: true },
    };
  };
}

function approvedGraph(adapter, context = {}) {
  const graph = new ResponsibilityGraph();
  const unit = graph.registerUnit({
    name: 'github-account',
    provider: 'github',
    approval_class: 'critical',
  });
  const gate = graph.policyGate(unit.id, REPOSITORY_CREATE_ACTION, {
    extra: { ...TARGET, task_id: TASK_ID, checkpoint_id: CHECKPOINT_ID, operation_id: OPERATION_ID, ...context },
  });
  assert.equal(gate.decision, 'requires_approval');
  const approvalId = gate.approvalRequest.requestId;
  graph.approveRequest(approvalId, 'user');
  return { graph, unit, approvalId, approvalRequest: gate.approvalRequest, adapter };
}

function createAdapter(fetchImpl, overrides = {}) {
  return new GitHubAdapter({
    fetchImpl,
    tokenProvider: async () => TOKEN,
    idempotencyStore: createMemoryStoreForTest(),
    verifyCiAuthorization: authorizedCiVerifier(),
    ...overrides,
  });
}

test('github.repository.create posts only the allowlisted private repo and independently verifies it', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const target = new URL(url);
    calls.push({
      path: target.pathname,
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    if (target.pathname === '/user') return response({ login: 'Ihorog' });
    if (target.pathname === '/user/repos' && init.method === 'POST') {
      return response({ id: 1001, full_name: 'Ihorog/ci-kernel', private: true }, 201);
    }
    if (target.pathname === '/repos/Ihorog/ci-kernel') {
      return response({ id: 1001, full_name: 'Ihorog/ci-kernel', private: true, token: 'provider-body-secret' });
    }
    return response({ message: 'not found' }, 404);
  };
  const adapter = createAdapter(fakeFetch);
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, true);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['GET', '/user'],
    ['POST', '/user/repos'],
    ['GET', '/repos/Ihorog/ci-kernel'],
  ]);
  assert.deepEqual(JSON.parse(calls[1].body), { name: 'ci-kernel', private: true });
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + TOKEN);
  assert.deepEqual(result.evidence, {
    provider: 'github',
    action: REPOSITORY_CREATE_ACTION,
    task_id: TASK_ID,
    operation_id: OPERATION_ID,
    owner_verified: true,
    repository: 'Ihorog/ci-kernel',
    private: true,
    create_http_status: 201,
    verification_http_status: 200,
    verified: true,
  });
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes('provider-body-secret'), false);
});

test('MCP bearer and approval id alone cannot authorize repository creation', async () => {
  let fetchCalls = 0;
  const adapter = createAdapter(async () => {
    fetchCalls += 1;
    return response({ login: 'Ihorog' });
  }, { verifyCiAuthorization: null });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'ci_authorization_unavailable');
  assert.equal(fetchCalls, 0);
});

test('ResponsibilityGraph rejects an approved request reused for another unit or action', async () => {
  let fetchCalls = 0;
  const adapter = createAdapter(async () => {
    fetchCalls += 1;
    return response({ login: 'Ihorog' });
  });
  const { graph, unit, approvalId } = approvedGraph(adapter);
  const other = graph.registerUnit({ name: 'other', provider: 'github', approval_class: 'critical' });

  const wrongUnit = await graph.apply(other.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);
  const wrongAction = await graph.apply(unit.id, 'delete', approvalId, adapter);

  assert.equal(wrongUnit.applied, false);
  assert.equal(wrongAction.applied, false);
  assert.equal(fetchCalls, 0);
});

test('authenticated GitHub account must be Ihorog before POST', async () => {
  const calls = [];
  const adapter = createAdapter(async (url, init) => {
    calls.push([new URL(url).pathname, init.method]);
    return response({ login: 'someone-else' });
  });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'authenticated_owner_mismatch');
  assert.deepEqual(calls, [['/user', 'GET']]);
});

test('non-private independent GET verification fails closed without exposing response body', async () => {
  const adapter = createAdapter(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/user') return response({ login: 'Ihorog' });
    if (path === '/user/repos') return response({ id: 1001 }, 201);
    return response({ full_name: 'Ihorog/ci-kernel', private: false, token: 'sensitive-body' });
  });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'created_but_not_verified');
  assert.equal(JSON.stringify(result).includes('sensitive-body'), false);
});

test('missing durable idempotency store fails closed before provider requests', async () => {
  let fetchCalls = 0;
  const adapter = createAdapter(async () => {
    fetchCalls += 1;
    return response({ login: 'Ihorog' });
  }, { idempotencyStore: null });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'durable_idempotency_unavailable');
  assert.equal(fetchCalls, 0);
});

test('replaying the same approved operation reuses durable result without another POST', async () => {
  let postCount = 0;
  const adapter = createAdapter(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/user') return response({ login: 'Ihorog' });
    if (path === '/user/repos') {
      postCount += 1;
      return response({ id: 1001 }, 201);
    }
    return response({ id: 1001, full_name: 'Ihorog/ci-kernel', private: true });
  });
  const { graph, unit, approvalId, approvalRequest } = approvedGraph(adapter);
  const first = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);
  const replay = await adapter.apply(unit, REPOSITORY_CREATE_ACTION, approvalId, approvalRequest);

  assert.equal(first.applied, true);
  assert.equal(replay.applied, true);
  assert.equal(postCount, 1);
});

test('caller-supplied target cannot broaden the approved intent', async () => {
  let fetchCalls = 0;
  const adapter = createAdapter(async () => {
    fetchCalls += 1;
    return response({ login: 'Ihorog' });
  });
  const { graph, unit, approvalId } = approvedGraph(adapter, { name: 'other-repo' });

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'approved_intent_binding_required');
  assert.equal(fetchCalls, 0);
});

test('github.repository.create always requires explicit approval even on a low-risk unit', () => {
  const graph = new ResponsibilityGraph();
  const unit = graph.registerUnit({
    name: 'github-account',
    provider: 'github',
    approval_class: 'low_risk',
  });

  const gate = graph.policyGate(unit.id, REPOSITORY_CREATE_ACTION, {
    extra: { ...TARGET, task_id: TASK_ID, checkpoint_id: CHECKPOINT_ID, operation_id: OPERATION_ID },
  });

  assert.equal(gate.decision, 'requires_approval');
  assert.equal(gate.approvalRequest.action, REPOSITORY_CREATE_ACTION);
});

test('HTTP 422 is not reported as created; it requires independent private-state verification', async () => {
  const calls = [];
  const adapter = createAdapter(async (url, init) => {
    const path = new URL(url).pathname;
    calls.push([init.method, path]);
    if (path === '/user') return response({ login: 'Ihorog' });
    if (path === '/user/repos') return response({ message: 'already exists' }, 422);
    return response({ full_name: 'Ihorog/ci-kernel', private: true });
  });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, true);
  assert.equal(result.result.outcome, 'already_exists');
  assert.equal(result.result.created, false);
  assert.deepEqual(calls, [
    ['GET', '/user'],
    ['POST', '/user/repos'],
    ['GET', '/repos/Ihorog/ci-kernel'],
  ]);
});

test('Ci verifier must bind its approval to the same task, checkpoint, operation, and target', async () => {
  let fetchCalls = 0;
  const adapter = createAdapter(async () => {
    fetchCalls += 1;
    return response({ login: 'Ihorog' });
  }, {
    verifyCiAuthorization: async ({ taskId, checkpointId, operationId, intent, requiredPermissions }) => ({
      verified: true,
      taskId,
      checkpointId: 'different-checkpoint',
      operationId,
      intent,
      grantedPermissions: {
        repoWrite: requiredPermissions.includes('repoWrite'),
        externalApiWrite: requiredPermissions.includes('externalApiWrite'),
      },
    }),
  });
  const { graph, unit, approvalId } = approvedGraph(adapter);

  const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

  assert.equal(result.applied, false);
  assert.equal(result.error, 'ci_authorization_not_verified');
  assert.equal(fetchCalls, 0);
});

for (const missingPermission of ['repoWrite', 'externalApiWrite']) {
  test(`Ci authorization fails closed when ${missingPermission} is not granted`, async () => {
    let fetchCalls = 0;
    const adapter = createAdapter(async () => {
      fetchCalls += 1;
      return response({ login: 'Ihorog' });
    }, {
      verifyCiAuthorization: async ({ taskId, checkpointId, operationId, intent, requiredPermissions }) => {
        assert.deepEqual(requiredPermissions, ['repoWrite', 'externalApiWrite']);
        return {
          verified: true,
          taskId,
          checkpointId,
          operationId,
          intent,
          grantedPermissions: {
            repoWrite: missingPermission !== 'repoWrite',
            externalApiWrite: missingPermission !== 'externalApiWrite',
          },
        };
      },
    });
    const { graph, unit, approvalId } = approvedGraph(adapter);

    const result = await graph.apply(unit.id, REPOSITORY_CREATE_ACTION, approvalId, adapter);

    assert.equal(result.applied, false);
    assert.equal(result.error, 'ci_authorization_permissions_missing');
    assert.equal(fetchCalls, 0);
  });
}

test('registered GitHub capability declares both required permission claims', () => {
  const registry = new CapabilityRegistry();
  registerGithubRepositoryCapability(registry, new GitHubAdapter());
  const capability = registry.lookupByToolId(REPOSITORY_CREATE_ACTION);

  assert.equal(capability.requiredPermissionLevel, 'L4_EXTERNAL_API_WRITE');
  assert.deepEqual(capability.requiredPermissions, ['repoWrite', 'externalApiWrite']);
});
