'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { GitHubAdapter } = require('../src/adapters/githubAdapter');

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function buildAction(overrides = {}) {
  return {
    type: 'github.repository.create',
    owner: 'Ihorog',
    name: 'ci-kernel',
    private: true,
    authorized_intent: true,
    idempotency_key: 'repo-create-key',
    env: { GITHUB_TOKEN: 'ghs_test' },
    ...overrides,
  };
}

test('GitHubAdapter apply requires approvalId for writes', async () => {
  const adapter = new GitHubAdapter({ fetchImpl: async () => jsonResponse({}, 200) });
  const result = await adapter.apply({ name: 'github' }, buildAction(), '');
  assert.equal(result.applied, false);
  assert.match(result.error, /approvalId required/);
});

test('GitHubAdapter blocks repository targets outside allowlist', async () => {
  const calls = [];
  const adapter = new GitHubAdapter({
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse({}, 500);
    },
  });
  const result = await adapter.apply({ name: 'github' }, buildAction({ name: 'other-repo' }), 'approval-1');
  assert.equal(result.applied, false);
  assert.match(result.error, /restricted to allowlist target/);
  assert.equal(calls.length, 0);
});

test('GitHubAdapter creates allowlisted private repository and verifies by independent GET', async () => {
  let repoExists = false;
  const calls = [];
  const adapter = new GitHubAdapter({
    fetchImpl: async (url, init = {}) => {
      const target = new URL(url);
      calls.push([init.method || 'GET', target.pathname]);
      if (target.pathname === '/repos/Ihorog/ci-kernel' && (init.method || 'GET') === 'GET') {
        return repoExists
          ? jsonResponse({ id: 1, name: 'ci-kernel', full_name: 'Ihorog/ci-kernel', private: true, html_url: 'https://github.com/Ihorog/ci-kernel' }, 200)
          : jsonResponse({ message: 'Not Found' }, 404);
      }
      if (target.pathname === '/user/repos' && (init.method || 'GET') === 'POST') {
        repoExists = true;
        return jsonResponse({ id: 1, name: 'ci-kernel', full_name: 'Ihorog/ci-kernel', private: true }, 201);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    },
  });

  const result = await adapter.apply({ name: 'github', credential_ref: 'env:GITHUB_TOKEN' }, buildAction(), 'approval-2');
  assert.equal(result.applied, true);
  assert.equal(result.error, null);
  assert.equal(result.result.status, 'created');
  assert.equal(result.result.verified, true);
  assert.deepEqual(calls, [
    ['GET', '/repos/Ihorog/ci-kernel'],
    ['POST', '/user/repos'],
    ['GET', '/repos/Ihorog/ci-kernel'],
  ]);
});

test('GitHubAdapter idempotency key returns cached result without new calls', async () => {
  let repoExists = false;
  const calls = [];
  const adapter = new GitHubAdapter({
    fetchImpl: async (url, init = {}) => {
      const target = new URL(url);
      calls.push([init.method || 'GET', target.pathname]);
      if (target.pathname === '/repos/Ihorog/ci-kernel' && (init.method || 'GET') === 'GET') {
        return repoExists
          ? jsonResponse({ id: 1, name: 'ci-kernel', full_name: 'Ihorog/ci-kernel', private: true }, 200)
          : jsonResponse({ message: 'Not Found' }, 404);
      }
      if (target.pathname === '/user/repos' && (init.method || 'GET') === 'POST') {
        repoExists = true;
        return jsonResponse({ id: 1, name: 'ci-kernel', full_name: 'Ihorog/ci-kernel', private: true }, 201);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    },
  });

  const action = buildAction({ idempotency_key: 'repo-create-key-2' });
  const first = await adapter.apply({ name: 'github' }, action, 'approval-3');
  const second = await adapter.apply({ name: 'github' }, action, 'approval-3');
  assert.equal(first.applied, true);
  assert.equal(second.applied, true);
  assert.equal(second.result.idempotent_replay, true);
  assert.deepEqual(calls, [
    ['GET', '/repos/Ihorog/ci-kernel'],
    ['POST', '/user/repos'],
    ['GET', '/repos/Ihorog/ci-kernel'],
  ]);
});
