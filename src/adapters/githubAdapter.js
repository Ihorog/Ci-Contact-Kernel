'use strict';

/**
 * GitHub adapter stub for Ci+ Control Plane.
 *
 * Semantic ownership: WORK/SOURCE_CONTROL for repos/code/PRs.
 * Role: source provenance, Cigrafin mailbox source, code change executor,
 *       CI/test evidence source.
 *
 * Actual GitHub API calls require GITHUB_TOKEN env var (reference only, never stored).
 */

const { BaseAdapter } = require('./baseAdapter');

const GITHUB_API_BASE = 'https://api.github.com';
const ALLOWLIST_OWNER = 'Ihorog';
const ALLOWLIST_REPO = 'ci-kernel';
const ALLOWLIST_FULL_NAME = `${ALLOWLIST_OWNER}/${ALLOWLIST_REPO}`;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asString(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

async function safeJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sanitizeRepo(payload) {
  const repo = asObject(payload);
  return {
    id: repo.id || null,
    name: repo.name || null,
    full_name: repo.full_name || null,
    private: repo.private === true,
    html_url: repo.html_url || null,
    default_branch: repo.default_branch || null,
    visibility: repo.visibility || null,
  };
}

class GitHubAdapter extends BaseAdapter {
  constructor(options = {}) {
    super('github');
    this.version = '1.0.0';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.idempotency = new Map();
  }

  /**
   * Observe GitHub connectivity and token health.
   * Returns status based on whether GITHUB_TOKEN ref is configured.
   */
  async observe(unit) {
    const hasTokenRef = !!(unit.credential_ref || process.env.GITHUB_TOKEN);
    return {
      status: hasTokenRef ? 'healthy' : 'unverified',
      evidence: {
        credential_ref_present: !!unit.credential_ref,
        token_env_configured: !!process.env.GITHUB_TOKEN,
        provider: 'github',
        note: 'Stub: actual API call requires live network access.',
      },
      version: this.version,
    };
  }

  async verify(unit) {
    const obs = await this.observe(unit);
    return {
      verified: obs.status === 'healthy',
      checks: [
        { check: 'credential_ref_present', passed: !!unit.credential_ref },
        { check: 'token_configured', passed: !!process.env.GITHUB_TOKEN },
      ],
      version: this.version,
    };
  }

  async plan(unit, desiredState) {
    return {
      actions: desiredState.desired_status === 'active'
        ? [{ action: 'verify', description: 'Verify GitHub token is valid and scopes are sufficient.' }]
        : [],
      version: this.version,
    };
  }

  /**
   * apply() requires an explicit approvalId.
   * External GitHub mutations are NOT executed without policy approval.
   */
  async apply(unit, action, approvalId) {
    if (!approvalId) {
      return { applied: false, result: null, error: 'approvalId required for GitHub write operations.', version: this.version };
    }
    const operation = asObject(action);
    if (operation.type !== 'github.repository.create') {
      return {
        applied: false,
        result: null,
        error: `Unsupported GitHub action "${asString(operation.type) || asString(action)}".`,
        version: this.version,
      };
    }

    const owner = asString(operation.owner || ALLOWLIST_OWNER);
    const name = asString(operation.name || operation.repo || ALLOWLIST_REPO);
    const fullName = `${owner}/${name}`;
    if (fullName !== ALLOWLIST_FULL_NAME) {
      return {
        applied: false,
        result: null,
        error: `Repository creation is restricted to allowlist target "${ALLOWLIST_FULL_NAME}".`,
        version: this.version,
      };
    }

    if (operation.private !== true) {
      return {
        applied: false,
        result: null,
        error: 'Repository creation requires private=true.',
        version: this.version,
      };
    }

    if (operation.authorized_intent !== true) {
      return {
        applied: false,
        result: null,
        error: 'authorized_intent=true is required for repository creation.',
        version: this.version,
      };
    }

    const idempotencyKey = asString(operation.idempotency_key || operation.idempotencyKey);
    if (!idempotencyKey) {
      return {
        applied: false,
        result: null,
        error: 'idempotency_key is required.',
        version: this.version,
      };
    }

    const cached = this.idempotency.get(idempotencyKey);
    if (cached) {
      return {
        ...cached,
        result: { ...cached.result, idempotent_replay: true },
      };
    }

    const env = asObject(operation.env);
    const tokenEnvName = asString(unit && unit.credential_ref).replace(/^env:/, '') || 'GITHUB_TOKEN';
    const token = asString(env[tokenEnvName] || process.env[tokenEnvName] || env.GITHUB_TOKEN || process.env.GITHUB_TOKEN);
    if (!token) {
      return {
        applied: false,
        result: null,
        error: `Missing credential reference "${tokenEnvName}".`,
        version: this.version,
      };
    }

    if (typeof this.fetchImpl !== 'function') {
      return {
        applied: false,
        result: null,
        error: 'GitHub adapter fetch implementation is unavailable.',
        version: this.version,
      };
    }

    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ci-contact-kernel',
      'Content-Type': 'application/json',
    };
    const requests = [];
    const track = (method, path, status) => {
      requests.push({ method, path, status: Number(status) || 0 });
    };

    const readRepo = async () => {
      const path = `/repos/${ALLOWLIST_FULL_NAME}`;
      const response = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, { method: 'GET', headers });
      track('GET', path, response.status);
      return { status: response.status, data: await safeJson(response) };
    };

    const preflight = await readRepo();
    if (preflight.status === 200) {
      const repo = sanitizeRepo(preflight.data);
      if (!repo.private) {
        return {
          applied: false,
          result: null,
          error: `Allowlisted repository "${ALLOWLIST_FULL_NAME}" exists but is not private.`,
          evidence: { provider: 'github', operation: 'github.repository.create', requests },
          version: this.version,
        };
      }
      const output = {
        applied: true,
        result: {
          status: 'already_exists',
          operation_id: idempotencyKey,
          repository: repo,
          verified: true,
          idempotent_replay: false,
        },
        error: null,
        evidence: { provider: 'github', operation: 'github.repository.create', requests },
        version: this.version,
      };
      this.idempotency.set(idempotencyKey, output);
      return output;
    }
    if (preflight.status !== 404) {
      return {
        applied: false,
        result: null,
        error: `GitHub preflight check failed with HTTP ${preflight.status}.`,
        evidence: { provider: 'github', operation: 'github.repository.create', requests },
        version: this.version,
      };
    }

    const createPath = '/user/repos';
    const createResponse = await this.fetchImpl(`${GITHUB_API_BASE}${createPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: ALLOWLIST_REPO, private: true }),
    });
    track('POST', createPath, createResponse.status);
    if (![201, 202, 422].includes(createResponse.status)) {
      return {
        applied: false,
        result: null,
        error: `GitHub repository create failed with HTTP ${createResponse.status}.`,
        evidence: { provider: 'github', operation: 'github.repository.create', requests },
        version: this.version,
      };
    }

    const verify = await readRepo();
    if (verify.status !== 200) {
      return {
        applied: false,
        result: null,
        error: `Repository verification failed with HTTP ${verify.status}.`,
        evidence: { provider: 'github', operation: 'github.repository.create', requests },
        version: this.version,
      };
    }

    const repo = sanitizeRepo(verify.data);
    if (repo.full_name !== ALLOWLIST_FULL_NAME || repo.private !== true) {
      return {
        applied: false,
        result: null,
        error: 'Repository verification failed: target mismatch or private=false.',
        evidence: { provider: 'github', operation: 'github.repository.create', requests, repository: repo },
        version: this.version,
      };
    }

    const output = {
      applied: true,
      result: {
        status: createResponse.status === 422 ? 'already_exists' : 'created',
        operation_id: idempotencyKey,
        repository: repo,
        verified: true,
        idempotent_replay: false,
      },
      error: null,
      evidence: {
        provider: 'github',
        operation: 'github.repository.create',
        requests,
      },
      version: this.version,
    };
    this.idempotency.set(idempotencyKey, output);
    return output;
  }
}

module.exports = { GitHubAdapter };
