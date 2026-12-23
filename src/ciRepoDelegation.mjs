// Ci+ consumes a task-bound grant from an independently trusted owner
// authorization gateway. It never mints a grant from MCP input.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const audience = 'ci+repo-delegation';
const maxLifetime = 300;

function fromBase64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('invalid_encoding');
  }
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}

function parsePart(value) {
  return JSON.parse(decoder.decode(fromBase64url(value)));
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}

async function canonicalDigest(value) {
  return sha256(JSON.stringify(value, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value));
}

export async function repositoryTaskRevision(task) {
  return canonicalDigest(task);
}

function operationBinding(task) {
  return canonicalDigest({
    id: task.id, classification: task.classification, permissionLevel: task.permissionLevel,
    requestedAction: task.requestedAction, executionCenter: task.executionCenter,
    payload: task.payload,
  });
}

const denied = (error, status = 403) => ({ ok: false, error, status });

export async function verifyRepositoryDelegation(assertion, task, env, now = Date.now()) {
  const issuer = env.CI_AUTH_GATEWAY_ISSUER;
  const subject = env.CI_AUTH_GATEWAY_OWNER_SUBJECT;
  const trustedJwk = env.CI_AUTH_GATEWAY_PUBLIC_JWK;
  if (!issuer || !subject || !trustedJwk) {
    return denied('delegation_trust_unavailable', 503);
  }
  if (!task || task.status !== 'BLOCKED' || task.classification !== 'repo_action'
      || task.permissionLevel !== 'L3_REPO_WRITE'
      || task.requestedAction !== 'prepare_existing_repository_patch'
      || task.executionCenter !== 'repo' || task.approvalState !== 'required'
      || !['BLOCKED: Missing explicit repository delegation.',
        'BLOCKED: Task-bound repository delegation expired.'].includes(task.permissionDecision)) {
    return denied('task_not_eligible', 409);
  }
  if (task.delegation && task.delegation.expiresAt > now) {
    return denied('active_delegation_exists', 409);
  }
  const target = task.payload?.target;
  const sourceRef = task.payload?.sourceRef;
  const patchSha256 = task.payload?.evidence?.patchSha256;
  if (typeof target !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target)
      || typeof sourceRef !== 'string' || !sourceRef.startsWith(target + '@')
      || !/^[a-f0-9]{40}$/.test(sourceRef.slice(target.length + 1))
      || typeof patchSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(patchSha256)) {
    return denied('task_binding_incomplete', 409);
  }
  if (typeof assertion !== 'string' || assertion.length > 16384) {
    return denied('invalid_assertion');
  }
  try {
    const parts = assertion.split('.');
    if (parts.length !== 3) return denied('invalid_assertion');
    const header = parsePart(parts[0]);
    const claims = parsePart(parts[1]);
    const jwk = JSON.parse(trustedJwk);
    // Never use a key, URL or algorithm selected by an input claim.
    if (header.alg !== 'RS256' || header.crit || header.b64 !== undefined
        || !header.kid || jwk.kid !== header.kid
        || jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256')
        || !jwk.n || !jwk.e || jwk.d) {
      return denied('untrusted_signer');
    }
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    if (key.algorithm.modulusLength < 2048) return denied('weak_trust_key');
    if (!await crypto.subtle.verify(algorithm, key, fromBase64url(parts[2]),
      encoder.encode(parts[0] + '.' + parts[1]))) {
      return denied('invalid_signature');
    }
    const seconds = Math.floor(now / 1000);
    if (claims.iss !== issuer || claims.sub !== subject || claims.aud !== audience
        || claims.kind !== 'ci.owner.repo-delegation'
        || claims.authenticator !== 'webauthn-uv' || claims.user_verified !== true
        || claims.scope !== 'L3_REPO_WRITE' || claims.executor !== 'ci.repo.node'
        || claims.handoff !== 'private-mcp-owner-review'
        || claims.max_uses !== 1 || typeof claims.jti !== 'string'
        || !/^[A-Za-z0-9._:-]{16,128}$/.test(claims.jti)
        || !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp)
        || claims.iat > seconds || claims.exp <= seconds
        || (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > seconds))
        || claims.exp - claims.iat > maxLifetime || claims.exp <= claims.iat) {
      return denied('invalid_authorization_scope');
    }
    const revision = await repositoryTaskRevision(task);
    if (claims.task_id !== task.id || claims.task_revision !== revision
        || claims.target !== target || claims.source_ref !== sourceRef
        || claims.action !== task.requestedAction || claims.patch_sha256 !== patchSha256
        || claims.merge !== false || claims.deploy !== false) {
      return denied('task_binding_mismatch', 409);
    }
    return { ok: true, grant: {
      grantId: claims.jti, issuer, scope: claims.scope, executor: claims.executor,
      handoff: claims.handoff, operationDigest: await operationBinding(task),
      taskId: task.id, taskRevision: revision, target, sourceRef, patchSha256,
      action: claims.action, verifiedAt: now, expiresAt: claims.exp * 1000,
      assertionDigest: await sha256(assertion), state: 'VERIFIED_UNCLAIMED',
      uses: 0, maxUses: 1,
    } };
  } catch {
    return denied('invalid_assertion');
  }
}

// A grant by itself is not a lease, execution or completion proof. Only the
// separately authenticated owner MCP review path can claim this exact grant.
export function recordRepositoryDelegation(task, grant, now = Date.now()) {
  return {
    ...task, updatedAt: new Date(now).toISOString(), status: 'BLOCKED',
    permissionDecision: 'ALLOWED: Task-bound repository delegation verified.',
    approvalState: 'approved', delegation: grant,
    result: { outcome: 'blocked', message: 'Verified delegation; no executor claim yet.' },
    verification: { status: 'blocked', method: 'executor_unclaimed' },
    nextSuggestedAction: 'Claim via the authenticated owner review path before grant expiry.',
  };
}

export function expireRepositoryDelegation(task, now = Date.now()) {
  if (!task.delegation || task.delegation.expiresAt > now
      || task.delegation.state !== 'VERIFIED_UNCLAIMED') return task;
  return {
    ...task, updatedAt: new Date(task.delegation.expiresAt).toISOString(), status: 'BLOCKED',
    permissionDecision: 'BLOCKED: Task-bound repository delegation expired.',
    approvalState: 'required',
    delegation: { ...task.delegation, state: 'EXPIRED' },
    result: { outcome: 'blocked', message: 'Repository delegation expired without execution.' },
    verification: { status: 'blocked', method: 'delegation_expired' },
    nextSuggestedAction: 'Obtain a new independently verified task-bound authorization.',
  };
}

// Only callable by the server-internal verified owner route. The lease is a
// one-time handoff, not provider success. A lost response must be reconciled,
// never retried as a second mutation.
export async function claimRepositoryDelegation(task, now = Date.now()) {
  const projected = repositoryEffectiveTask(task, now);
  const grant = projected.delegation;
  if (!grant || grant.state !== 'VERIFIED_UNCLAIMED' || grant.expiresAt <= now
      || grant.uses !== 0 || grant.maxUses !== 1 || projected.status !== 'BLOCKED'
      || projected.approvalState !== 'approved'
      || grant.handoff !== 'private-mcp-owner-review'
      || grant.executor !== 'ci.repo.node' || grant.taskId !== projected.id
      || grant.operationDigest !== await operationBinding(projected)) {
    return projected;
  }
  return {
    ...projected, updatedAt: new Date(now).toISOString(), status: 'PENDING',
    delegation: { ...grant, state: 'CLAIMED', uses: 1 },
    lease: { id: crypto.randomUUID(), executor: grant.executor, fencingToken: 1,
      issuedAt: now, expiresAt: grant.expiresAt },
    result: { outcome: 'pending', message: 'One bounded review operation claimed; provider write and read-back not verified.' },
    verification: { status: 'pending', method: 'independent_provider_verification_required' },
    nextSuggestedAction: 'Use the claimed review scope once; record provider execution and independently verify the exact result. Do not retry an ambiguous write.',
  };
}

export function expireRepositoryLease(task, now = Date.now()) {
  if (task.delegation?.state !== 'CLAIMED' || task.lease?.expiresAt > now) return task;
  const at = Number.isFinite(task.lease?.expiresAt) ? task.lease.expiresAt
    : Number.isFinite(task.delegation.expiresAt) ? task.delegation.expiresAt : now;
  return {
    ...task, updatedAt: new Date(at).toISOString(), status: 'BLOCKED',
    delegation: {...task.delegation, state: 'RECONCILIATION_REQUIRED'},
    permissionDecision: 'BLOCKED: Claimed repository lease expired; reconcile provider state.',
    result: {outcome: 'unknown', message: 'Lease expired; provider outcome has not been reconciled.'},
    verification: {status: 'blocked', method: 'provider_reconciliation_required'},
    nextSuggestedAction: 'Read the actual provider state before any further write; do not reissue this grant.',
  };
}

export function repositoryEffectiveTask(task, now = Date.now()) {
  return expireRepositoryLease(expireRepositoryDelegation(task, now), now);
}
