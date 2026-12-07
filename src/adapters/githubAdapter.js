'use strict';

/**
 * GitHub adapter for Ci+ Control Plane.
 *
 * Repository creation is deliberately narrower than general GitHub writes:
 * only Ihorog/ci-kernel with private=true is supported. Writes require both
 * the ResponsibilityGraph's approved request and an injected verifier for
 * the authoritative Ci task/checkpoint. A durable idempotency store is also
 * mandatory; this adapter never substitutes a process-local map for it.
 */

const { BaseAdapter } = require('./baseAdapter');

const REPOSITORY_CREATE_ACTION = 'github.repository.create';
const REPOSITORY_OWNER = 'Ihorog';
const REPOSITORY_NAME = 'ci-kernel';
const GITHUB_API_BASE = 'https://api.github.com';
const REQUIRED_PERMISSION_CLAIMS = Object.freeze(['repoWrite', 'externalApiWrite']);
const SAFE_ERRORS = new Set([
  'unsupported_github_action',
  'github_unit_required',
  'approved_request_required',
  'approved_intent_binding_required',
  'ci_authorization_unavailable',
  'ci_authorization_not_verified',
  'ci_authorization_permissions_missing',
  'durable_idempotency_unavailable',
  'idempotency_result_invalid',
  'idempotency_state_unknown',
  'github_credential_unavailable',
  'github_transport_unavailable',
  'authenticated_owner_mismatch',
  'github_create_request_failed',
  'created_but_not_verified',
  'repository_state_not_verified',
  'github_request_outcome_unknown',
  'approved_execution_path_unavailable',
]);

function failure(error, extra = {}) {
  return {
    applied: false,
    result: null,
    error,
    evidence: { provider: 'github', verified: false, ...extra },
    version: '1.0.0',
  };
}

function validIdentity(value) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= 200
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validOperationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function httpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function sanitizeStoredResult(value, taskId, operationId, version) {
  const baseEvidence = {
    provider: 'github',
    verified: false,
    task_id: taskId,
    operation_id: operationId,
  };
  if (value.applied !== true) {
    const evidence = value.evidence && typeof value.evidence === 'object' ? value.evidence : {};
    return failure(
      SAFE_ERRORS.has(value.error) ? value.error : 'idempotency_result_invalid',
      {
        ...baseEvidence,
        ...(typeof evidence.owner_verified === 'boolean' ? { owner_verified: evidence.owner_verified } : {}),
        ...(httpStatus(evidence.create_http_status) ? { create_http_status: httpStatus(evidence.create_http_status) } : {}),
        ...(httpStatus(evidence.verification_http_status) ? { verification_http_status: httpStatus(evidence.verification_http_status) } : {}),
      },
    );
  }

  const result = value.result && typeof value.result === 'object' ? value.result : {};
  const evidence = value.evidence && typeof value.evidence === 'object' ? value.evidence : {};
  const created = result.outcome === 'created' && result.created === true;
  const alreadyExists = result.outcome === 'already_exists' && result.created === false;
  if (
    (!created && !alreadyExists)
    || result.verified !== true
    || result.repository !== `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`
    || evidence.verified !== true
    || evidence.repository !== `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`
    || evidence.private !== true
    || httpStatus(evidence.create_http_status) === null
    || httpStatus(evidence.verification_http_status) === null
  ) {
    return failure('idempotency_result_invalid', baseEvidence);
  }

  return {
    applied: true,
    result: {
      outcome: created ? 'created' : 'already_exists',
      created,
      verified: true,
      repository: `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
    },
    evidence: {
      provider: 'github',
      action: REPOSITORY_CREATE_ACTION,
      task_id: taskId,
      operation_id: operationId,
      owner_verified: true,
      repository: `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
      private: true,
      create_http_status: httpStatus(evidence.create_http_status),
      verification_http_status: httpStatus(evidence.verification_http_status),
      verified: true,
    },
    version,
  };
}

function matchesIntent(value, expected) {
  return value
    && value.action === expected.action
    && value.owner === expected.owner
    && value.name === expected.name
    && value.private === true;
}

async function responseJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

class GitHubAdapter extends BaseAdapter {
  constructor(options = {}) {
    super('github');
    this.version = '1.0.0';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.tokenProvider = options.tokenProvider || (() => process.env.GITHUB_TOKEN || '');
    this.verifyCiAuthorization = options.verifyCiAuthorization || null;
    this.idempotencyStore = options.idempotencyStore || null;
  }

  /**
   * Observe GitHub connectivity and token configuration without exposing it.
   */
  async observe(unit) {
    const hasTokenRef = !!(unit?.credential_ref || process.env.GITHUB_TOKEN);
    return {
      status: hasTokenRef ? 'healthy' : 'unverified',
      evidence: {
        credential_ref_present: !!unit?.credential_ref,
        token_env_configured: !!process.env.GITHUB_TOKEN,
        provider: 'github',
        note: 'Credential presence is not proof of API access or write authorization.',
      },
      version: this.version,
    };
  }

  async verify(unit) {
    const obs = await this.observe(unit);
    return {
      verified: false,
      checks: [
        { check: 'credential_ref_present', passed: !!unit?.credential_ref },
        { check: 'token_configured', passed: !!process.env.GITHUB_TOKEN },
        { check: 'provider_access_verified', passed: false },
      ],
      version: this.version,
      note: obs.evidence.note,
    };
  }

  async plan(unit, desiredState) {
    return {
      actions: desiredState?.desired_status === 'active'
        ? [{ action: 'verify', description: 'Verify GitHub connectivity; writes remain separately authorized.' }]
        : [],
      version: this.version,
    };
  }

  canCreateRepository() {
    return typeof this.verifyCiAuthorization === 'function'
      && !!this.idempotencyStore
      && typeof this.idempotencyStore.runOnce === 'function'
      && typeof this.tokenProvider === 'function'
      && typeof this.fetchImpl === 'function';
  }

  /**
   * GitHub REST API request helper. Response bodies are consumed only to
   * validate the returned identity/state; they are never returned or logged.
   */
  async request(path, method, token, body) {
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, init);
    return { response, data: await responseJson(response) };
  }

  /**
   * Apply only a ResponsibilityGraph-approved request. approvalId is merely a
   * locator: the graph supplies its own approved request, which is checked and
   * then independently bound to the authoritative Ci task/checkpoint verifier.
   */
  async apply(unit, action, approvalId, approvedRequest) {
    if (action !== REPOSITORY_CREATE_ACTION) {
      return failure('unsupported_github_action');
    }
    if (unit?.provider !== 'github') {
      return failure('github_unit_required');
    }
    if (
      !approvalId
      || !approvedRequest
      || approvedRequest.requestId !== approvalId
      || approvedRequest.status !== 'approved'
      || approvedRequest.decision !== 'approved'
      || approvedRequest.action !== REPOSITORY_CREATE_ACTION
      || !validIdentity(approvedRequest.decidedBy)
    ) {
      return failure('approved_request_required');
    }

    const extra = approvedRequest.context || {};
    const taskId = extra.task_id || extra.taskId;
    const checkpointId = extra.checkpoint_id || extra.checkpointId;
    const operationId = extra.operation_id || extra.operationId || extra.idempotency_key;
    const expectedIntent = {
      action: REPOSITORY_CREATE_ACTION,
      owner: REPOSITORY_OWNER,
      name: REPOSITORY_NAME,
      private: true,
    };
    if (
      !validIdentity(taskId)
      || !validIdentity(checkpointId)
      || !validOperationId(operationId)
      || !matchesIntent(extra, expectedIntent)
    ) {
      return failure('approved_intent_binding_required');
    }

    if (typeof this.verifyCiAuthorization !== 'function') {
      return failure('ci_authorization_unavailable', { task_id: taskId, operation_id: operationId });
    }

    let authorization;
    try {
      authorization = await this.verifyCiAuthorization({
        taskId,
        checkpointId,
        operationId,
        intent: expectedIntent,
        requiredPermissions: [...REQUIRED_PERMISSION_CLAIMS],
      });
    } catch {
      return failure('ci_authorization_unavailable', { task_id: taskId, operation_id: operationId });
    }
    if (
      authorization?.verified !== true
      || authorization.taskId !== taskId
      || authorization.checkpointId !== checkpointId
      || authorization.operationId !== operationId
      || !matchesIntent(authorization.intent, expectedIntent)
    ) {
      return failure('ci_authorization_not_verified', { task_id: taskId, operation_id: operationId });
    }
    if (!REQUIRED_PERMISSION_CLAIMS.every((permission) => authorization.grantedPermissions?.[permission] === true)) {
      return failure('ci_authorization_permissions_missing', { task_id: taskId, operation_id: operationId });
    }

    if (!this.idempotencyStore || typeof this.idempotencyStore.runOnce !== 'function') {
      return failure('durable_idempotency_unavailable', { task_id: taskId, operation_id: operationId });
    }

    const key = JSON.stringify([taskId, operationId]);
    const fingerprint = `${REPOSITORY_CREATE_ACTION}:${REPOSITORY_OWNER}/${REPOSITORY_NAME}:private`;
    try {
      const result = await this.idempotencyStore.runOnce({ key, fingerprint }, () => (
        this.createAllowlistedRepository({ taskId, operationId })
      ));
      if (!result || typeof result !== 'object' || typeof result.applied !== 'boolean') {
        return failure('idempotency_result_invalid', { task_id: taskId, operation_id: operationId });
      }
      return sanitizeStoredResult(result, taskId, operationId, this.version);
    } catch {
      // The store may have lost the outcome after the provider request began.
      // Never retry the POST from this layer or claim that the state is known.
      return failure('idempotency_state_unknown', { task_id: taskId, operation_id: operationId });
    }
  }

  async createAllowlistedRepository({ taskId, operationId }) {
    let token;
    try {
      token = await this.tokenProvider();
    } catch {
      return failure('github_credential_unavailable', { task_id: taskId, operation_id: operationId });
    }
    if (typeof token !== 'string' || !token.trim()) {
      return failure('github_credential_unavailable', { task_id: taskId, operation_id: operationId });
    }
    token = token.trim();
    if (typeof this.fetchImpl !== 'function') {
      return failure('github_transport_unavailable', { task_id: taskId, operation_id: operationId });
    }

    try {
      const account = await this.request('/user', 'GET', token);
      if (!account.response.ok || account.data?.login !== REPOSITORY_OWNER) {
        return failure('authenticated_owner_mismatch', {
          task_id: taskId,
          operation_id: operationId,
          owner_verified: false,
        });
      }

      const created = await this.request(
        '/user/repos',
        'POST',
        token,
        { name: REPOSITORY_NAME, private: true },
      );
      const newlyCreated = created.response.status === 201;
      if (!newlyCreated && created.response.status !== 422) {
        return failure('github_create_request_failed', {
          task_id: taskId,
          operation_id: operationId,
          create_http_status: created.response.status,
        });
      }

      // This separate canonical GET is required even if POST returned 201.
      const verification = await this.request(
        `/repos/${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
        'GET',
        token,
      );
      const verified = verification.response.status === 200
        && verification.data?.full_name === `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`
        && verification.data?.private === true;
      if (!verified) {
        return failure(newlyCreated ? 'created_but_not_verified' : 'repository_state_not_verified', {
          task_id: taskId,
          operation_id: operationId,
          owner_verified: true,
          create_http_status: created.response.status,
          verification_http_status: verification.response.status,
        });
      }

      return {
        applied: true,
        result: {
          outcome: newlyCreated ? 'created' : 'already_exists',
          created: newlyCreated,
          verified: true,
          repository: `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
        },
        evidence: {
          provider: 'github',
          action: REPOSITORY_CREATE_ACTION,
          task_id: taskId,
          operation_id: operationId,
          owner_verified: true,
          repository: `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
          private: true,
          create_http_status: created.response.status,
          verification_http_status: verification.response.status,
          verified: true,
        },
        version: this.version,
      };
    } catch {
      return failure('github_request_outcome_unknown', {
        task_id: taskId,
        operation_id: operationId,
      });
    }
  }
}

/**
 * Register the semantic capability with the existing registry. It can only
 * dispatch through ResponsibilityGraph.apply(), never directly from MCP args.
 */
function registerGithubRepositoryCapability(registry, adapter) {
  return registry.register({
    toolId: REPOSITORY_CREATE_ACTION,
    adapterId: 'github',
    name: 'Create allowlisted private GitHub repository',
    version: '1.0.0',
    schemaVersion: '1',
    policyVersion: 'github-repository-create-v1',
    riskClass: 'CRITICAL',
    declaredSideEffects: ['create-private-repository'],
    requiredPermissionLevel: 'L4_EXTERNAL_API_WRITE',
    requiredPermissions: [...REQUIRED_PERMISSION_CLAIMS],
    inputsSchema: {
      type: 'object',
      properties: {
        unit_id: { type: 'string', minLength: 1 },
        approval_id: { type: 'string', minLength: 1 },
      },
      required: ['unit_id', 'approval_id'],
      additionalProperties: false,
    },
    execute: async ({ responsibilityGraph, unit_id: unitId, approval_id: approvalId } = {}) => {
      if (!responsibilityGraph || typeof responsibilityGraph.apply !== 'function') {
        return failure('approved_execution_path_unavailable');
      }
      return responsibilityGraph.apply(unitId, REPOSITORY_CREATE_ACTION, approvalId, adapter);
    },
  });
}

module.exports = {
  GITHUB_API_BASE,
  GitHubAdapter,
  REQUIRED_PERMISSION_CLAIMS,
  REPOSITORY_CREATE_ACTION,
  registerGithubRepositoryCapability,
};
