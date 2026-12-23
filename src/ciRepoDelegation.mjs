// The owner-held WebAuthn credential is the independent authority. Neither
// an Access login nor MCP input can create or replace that credential.
import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
const encoder = new TextEncoder();
const rpID = 'ciplus.cimeika.com.ua';
const expectedOrigin = 'https://' + rpID;
const lifetime = 300_000;

function fromBase64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error('invalid_encoding');
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}
async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}
async function canonicalDigest(value) {
  return sha256(JSON.stringify(value, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
}
export async function repositoryTaskRevision(task) { return canonicalDigest(task); }

function operationBinding(task) {
  return canonicalDigest({
    id: task.id, classification: task.classification, permissionLevel: task.permissionLevel,
    requestedAction: task.requestedAction, executionCenter: task.executionCenter, payload: task.payload,
  });
}
const denied = (error, status = 403) => ({ ok: false, error, status });

function eligibleTask(task, now) {
  if (!task || task.status !== 'BLOCKED' || task.classification !== 'repo_action'
      || task.permissionLevel !== 'L3_REPO_WRITE'
      || task.requestedAction !== 'prepare_existing_repository_patch'
      || task.executionCenter !== 'repo' || task.approvalState !== 'required'
      || !['BLOCKED: Missing explicit repository delegation.',
        'BLOCKED: Task-bound repository delegation expired.'].includes(task.permissionDecision)) return false;
  if (task.delegation && task.delegation.expiresAt > now) return false;
  const {target, sourceRef, evidence} = task.payload || {};
  return typeof target === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target)
    && typeof sourceRef === 'string' && sourceRef.startsWith(target + '@')
    && /^[a-f0-9]{40}$/.test(sourceRef.slice(target.length + 1))
    && typeof evidence?.patchSha256 === 'string' && /^[a-f0-9]{64}$/.test(evidence.patchSha256);
}

// Provision only by an independent, owner-authorized enrollment ceremony.
// No registration endpoint is exposed to the authenticated MCP principal.
export async function repositoryOwnerCredential(env) {
  try {
    const raw = env.CI_AUTH_GATEWAY_OWNER_PASSKEY;
    if (!raw || raw.length > 16384) return null;
    const credential = JSON.parse(raw);
    if (!credential.id || credential.id.length > 2048 || credential.publicKey?.length > 8192
        || !Number.isSafeInteger(credential.counter) || credential.counter < 0 || credential.counter > 0xffffffff
        || credential.rpID !== rpID || credential.origin !== expectedOrigin) return null;
    const idBytes = fromBase64url(credential.id);
    const publicKey = fromBase64url(credential.publicKey);
    if (!idBytes.length || !publicKey.length) return null;
    return {id:credential.id, publicKey, counter:credential.counter,
      fingerprint:await canonicalDigest({id:credential.id,publicKey:credential.publicKey,rpID,expectedOrigin})};
  } catch { return null; }
}

export async function prepareRepositoryChallenge(task, env, now = Date.now()) {
  const credential = await repositoryOwnerCredential(env);
  if (!credential) return denied('delegation_trust_unavailable', 503);
  if (!eligibleTask(task, now)) return denied('task_not_eligible', 409);
  const options = await generateAuthenticationOptions({
    rpID, allowCredentials:[{id:credential.id}], userVerification:'required', timeout:120000,
  });
  const challenge = { id:crypto.randomUUID(), taskId:task.id,
    taskRevision:await repositoryTaskRevision(task), credentialFingerprint:credential.fingerprint,
    options, expiresAt:now+lifetime };
  return {ok:true, challenge, review:{taskId:task.id, target:task.payload.target,
    sourceRef:task.payload.sourceRef, patchSha256:task.payload.evidence.patchSha256,
    action:task.requestedAction, scope:task.permissionLevel, merge:false, deploy:false}};
}

// Called only after the matching durable challenge is atomically consumed.
export async function verifyRepositoryDelegation(assertion, task, env, challenge, previousCounter, now = Date.now()) {
  const credential = await repositoryOwnerCredential(env);
  if (!credential) return denied('delegation_trust_unavailable',503);
  if (!eligibleTask(task, now)) return denied('task_not_eligible',409);
  if (!challenge || challenge.taskId !== task.id || challenge.expiresAt <= now
      || challenge.taskRevision !== await repositoryTaskRevision(task)
      || challenge.credentialFingerprint !== credential.fingerprint) return denied('challenge_binding_mismatch',409);
  if (!assertion || typeof assertion !== 'object' || assertion.id !== credential.id
      || assertion.rawId !== credential.id || !Number.isSafeInteger(previousCounter) || previousCounter < 0) return denied('invalid_assertion');
  try {
    // Reject embedded/cross-origin ceremonies even when authenticators and
    // verifier defaults allow an iframe. The signed client data is subsequently
    // verified by SimpleWebAuthn, including the exact challenge and origin.
    const clientData = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fromBase64url(assertion.response.clientDataJSON)));
    if (clientData.crossOrigin === true || clientData.topOrigin !== undefined) return denied('cross_origin_assertion');
    const verified = await verifyAuthenticationResponse({
      response:assertion, expectedChallenge:challenge.options.challenge, expectedOrigin, expectedRPID:rpID,
      credential:{id:credential.id,publicKey:credential.publicKey,counter:Math.max(credential.counter,previousCounter)},
      requireUserVerification:true,
    });
    if (!verified.verified || verified.authenticationInfo.userVerified !== true) return denied('invalid_assertion');
    const expiresAt = now+lifetime;
    const { target, sourceRef, evidence } = task.payload;
    return {ok:true,counter:verified.authenticationInfo.newCounter,grant:{
      grantId:challenge.id,issuer:'CI.AUTH.GATEWAY/WebAuthn',scope:'L3_REPO_WRITE',executor:'ci.repo.node',
      handoff:'private-mcp-owner-review',operationDigest:await operationBinding(task),
      taskId:task.id,taskRevision:challenge.taskRevision,target,sourceRef,patchSha256:evidence.patchSha256,
      action:task.requestedAction,verifiedAt:now,expiresAt,credentialFingerprint:credential.fingerprint,
      assertionDigest:await canonicalDigest(assertion),state:'VERIFIED_UNCLAIMED',uses:0,maxUses:1,
    }};
  } catch { return denied('invalid_assertion'); }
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
