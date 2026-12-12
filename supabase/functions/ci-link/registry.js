// Ci-Contact-Kernel ce0aed05d993df8a77260f9ae07346fd60beb6f2 src/ci/registry.js (ESM imports/exports)
'use strict';

/**
 * Ci+ Control Plane Registry
 *
 * Canonical metadata inventory for all managed units: accounts, services,
 * credential references, devices, environments and nodes.
 *
 * NEVER stores plaintext passwords, private keys or API secrets.
 * Only references, scopes, ownership, health/expiry metadata and approval policy.
 */

import crypto from 'node:crypto';

function now() {
  return new Date().toISOString();
}

/**
 * Canonical managed-unit state model.
 *
 * id             — stable UUID assigned at registration, never changes
 * type           — 'account'|'service'|'credential_ref'|'node'|'device'|'environment'
 * provider       — 'github'|'vercel'|'supabase'|'cloudflare'|'google'|'openai'|'local'|…
 * name           — human-readable label
 * owner_ref      — ci_id of the owning account/identity (never a secret)
 * environment    — 'production'|'staging'|'development'|'local'
 * service_ref    — ci_id of associated service/node (optional)
 * auth_method    — 'oauth'|'token'|'key_ref'|'cert'|'none'
 * credential_ref — opaque reference (e.g. vault path, env-var name) — never the secret
 * scopes         — string[]
 * permissions    — string[]
 * observed_status  — 'healthy'|'degraded'|'offline'|'unverified'|'unknown'
 * desired_status   — 'active'|'inactive'|'decommissioned'
 * last_verified_at — ISO timestamp or null
 * expires_at       — ISO timestamp or null
 * rotation_due_at  — ISO timestamp or null
 * approval_class   — 'read_only'|'low_risk'|'high_risk'|'critical'
 * source_of_truth  — where the authoritative record lives
 * drift_status     — 'in_sync'|'drift'|'conflict'|'unknown'
 * created_at / updated_at
 * metadata         — arbitrary JSON metadata (no secrets)
 */
function createUnit(fields = {}) {
  const id = fields.id || crypto.randomUUID();
  const ts = now();
  return {
    id,
    type: fields.type || 'service',
    provider: fields.provider || 'unknown',
    name: fields.name || id,
    owner_ref: fields.owner_ref || null,
    environment: fields.environment || 'production',
    service_ref: fields.service_ref || null,
    auth_method: fields.auth_method || 'none',
    credential_ref: fields.credential_ref || null,
    scopes: Array.isArray(fields.scopes) ? fields.scopes : [],
    permissions: Array.isArray(fields.permissions) ? fields.permissions : [],
    observed_status: fields.observed_status || 'unknown',
    desired_status: fields.desired_status || 'active',
    last_verified_at: fields.last_verified_at || null,
    expires_at: fields.expires_at || null,
    rotation_due_at: fields.rotation_due_at || null,
    approval_class: fields.approval_class || 'low_risk',
    source_of_truth: fields.source_of_truth || 'registry',
    drift_status: fields.drift_status || 'unknown',
    created_at: fields.created_at || ts,
    updated_at: ts,
    metadata: fields.metadata || {},
  };
}

// Reserved identity namespace: candidate contacts are not ordinary service units.
// Until an independent verifier is implemented, generic updates cannot promote them.
function isNativeContactCandidate(unit) {
  return typeof unit?.id === 'string' && unit.id.startsWith('native-contact:');
}

function freezeCandidate(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeCandidate(child);
    Object.freeze(value);
  }
  return value;
}

class ControlPlaneRegistry {
  constructor() {
    /** @type {Map<string, object>} id → unit */
    this._units = new Map();
    /** @type {Map<string, string>} "provider:name" → id */
    this._index = new Map();
  }

  /**
   * Register a new managed unit.  Returns the created unit.
   */
  register(fields = {}) {
    if (isNativeContactCandidate(fields) ||
        (typeof fields.name === 'string' && fields.name.startsWith('native-contact:'))) {
      throw new Error('Native contact identity is reserved for registerNativeContact.');
    }
    return this.#insert(createUnit(fields));
  }

  #insert(unit) {
    this._units.set(unit.id, unit);
    this._index.set(`${unit.provider}:${unit.name}`, unit.id);
    return unit;
  }


  /**
   * CI-MIXER-001: accept an operator-native contact as an INACTIVE candidate.
   * binding is constructed by the existing trusted ingress, never from the
   * declaration body. This method does not authenticate requests, execute a
   * transport, grant permissions, or verify a live contact.
   */
  registerNativeContact(declaration, binding, at = Date.now()) {
    return this.#registerNativeContact(declaration, binding, at);
  }

  /**
   * Canonical, secret-free candidate record for the existing durable journal.
   * Export is not a durable write and must not be treated as a receipt.
   */
  nativeContactRecord(id) {
    const unit = this.get(id);
    if (!isNativeContactCandidate(unit)) return null;
    const { manifest, hash } = unit.metadata.nativeContact;
    return JSON.parse(JSON.stringify({
      schema: 'ci.native-contact.candidate/v1', id: unit.id,
      provider: unit.provider, hash, manifest
    }));
  }

  /**
   * Replay one previously persisted record from a trusted journal, using
   * the CURRENT authoritative binding (not permissions in the journal).
   * Replay never verifies, activates, or executes the contact. A mismatch
   * must be rejected before mutating either registry index.
   */
  restoreNativeContact(record, binding, at = Date.now()) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).sort().join(',') !== 'hash,id,manifest,provider,schema' ||
        record.schema !== 'ci.native-contact.candidate/v1' ||
        typeof record.id !== 'string' || typeof record.hash !== 'string' ||
        !/^native-contact:[a-f0-9]{64}$/.test(record.id) ||
        !/^[a-f0-9]{64}$/.test(record.hash)) {
      return { accepted: false, reason: 'INVALID_CANDIDATE_RECORD' };
    }
    return this.#registerNativeContact(record.manifest, binding, at, record);
  }

  #registerNativeContact(declaration, binding, at, persisted = null) {
    const reject = (reason) => ({ accepted: false, reason });
    const token = (value) => typeof value === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
    if (!binding || binding.authenticated !== true ||
        binding.allowRegistration !== true || !token(binding.operatorId) ||
        !token(binding.provider)) return reject('UNAUTHORIZED');
    const fields = ['operatorId', 'contactId', 'manifestVersion', 'ports',
      'transportRef', 'returnRef', 'resourceRef', 'evidenceRef', 'expiresAt'];
    if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration) ||
        Object.keys(declaration).some((key) => !fields.includes(key))) {
      return reject('INVALID_DECLARATION');
    }
    if (declaration.operatorId !== binding.operatorId) return reject('IDENTITY_MISMATCH');
    for (const key of fields.filter((key) => key !== 'ports' && key !== 'expiresAt')) {
      if (!token(declaration[key])) return reject('INVALID_REFERENCE');
    }
    for (const key of ['transportRef', 'returnRef', 'resourceRef', 'evidenceRef']) {
      if (!Array.isArray(binding[key + 's']) || !binding[key + 's'].includes(declaration[key])) {
        return reject('UNBOUND_REFERENCE');
      }
    }
    const expires = Date.parse(declaration.expiresAt);
    if (typeof declaration.expiresAt !== 'string' || !Number.isFinite(at) ||
        !Number.isFinite(expires) || expires <= at ||
        new Date(expires).toISOString() !== declaration.expiresAt) return reject('EXPIRED_OR_INVALID');
    if (!Array.isArray(declaration.ports) || !declaration.ports.length ||
        declaration.ports.length > 32 || !Array.isArray(binding.ports)) return reject('INVALID_PORTS');
    const ports = [];
    const seen = new Set();
    for (const port of declaration.ports) {
      if (!port || typeof port !== 'object' || Array.isArray(port) ||
          Object.keys(port).some((key) => !['id', 'contractVersion'].includes(key)) ||
          !token(port.id) || !token(port.contractVersion) || seen.has(port.id)) {
        return reject('INVALID_PORTS');
      }
      if (!binding.ports.some((p) => p.id === port.id && p.contractVersion === port.contractVersion)) {
        return reject('UNBOUND_PORT');
      }
      seen.add(port.id);
      ports.push({ id: port.id, contractVersion: port.contractVersion });
    }
    ports.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const manifest = { operatorId: binding.operatorId, contactId: declaration.contactId,
      manifestVersion: declaration.manifestVersion, ports,
      transportRef: declaration.transportRef, returnRef: declaration.returnRef,
      resourceRef: declaration.resourceRef, evidenceRef: declaration.evidenceRef,
      expiresAt: declaration.expiresAt };
    const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const id = 'native-contact:' + digest([binding.operatorId, declaration.contactId]);
    const hash = digest(manifest);
    if (persisted && (persisted.id !== id || persisted.hash !== hash ||
        persisted.provider !== binding.provider)) return reject('CANDIDATE_RECORD_MISMATCH');
    const old = this.get(id);
    if (old) {
      if (old.owner_ref !== binding.operatorId || old.provider !== binding.provider ||
          old.metadata?.nativeContact?.hash !== hash) return reject('CONTACT_CONFLICT');
      return { accepted: true, id, hash, state: 'CANDIDATE', changed: false, eligible: false };
    }
    if (this.findByName(binding.provider, id)) return reject('CONTACT_CONFLICT');
    this.#insert(freezeCandidate(createUnit({ id, type: 'service', name: id, provider: binding.provider,
      owner_ref: binding.operatorId, observed_status: 'unverified', desired_status: 'inactive',
      approval_class: 'read_only', auth_method: 'none', scopes: [], permissions: [],
      expires_at: manifest.expiresAt, metadata: { nativeContact: { manifest, hash, state: 'CANDIDATE' } } })));
    return { accepted: true, id, hash, state: 'CANDIDATE', changed: true, eligible: false };
  }

  /**
   * Update observed state for a managed unit.
   * Does NOT allow changing id, created_at, or provider/name index key.
   */
  updateObserved(id, observedFields = {}) {
    const unit = this._units.get(id);
    if (!unit || isNativeContactCandidate(unit)) return null;
    const allowed = ['observed_status', 'last_verified_at', 'drift_status', 'metadata'];
    for (const key of allowed) {
      if (key in observedFields) {
        unit[key] = observedFields[key];
      }
    }
    unit.updated_at = now();
    return unit;
  }

  /**
   * Update desired state for a managed unit.
   */
  updateDesired(id, desiredFields = {}) {
    const unit = this._units.get(id);
    if (!unit || isNativeContactCandidate(unit)) return null;
    const allowed = ['desired_status', 'scopes', 'permissions', 'approval_class', 'expires_at', 'rotation_due_at'];
    for (const key of allowed) {
      if (key in desiredFields) {
        unit[key] = desiredFields[key];
      }
    }
    unit.updated_at = now();
    return unit;
  }

  get(id) {
    return this._units.get(id) || null;
  }

  findByProvider(provider) {
    return [...this._units.values()].filter((u) => u.provider === provider);
  }

  findByType(type) {
    return [...this._units.values()].filter((u) => u.type === type);
  }

  findByName(provider, name) {
    const id = this._index.get(`${provider}:${name}`);
    return id ? this._units.get(id) : null;
  }

  list() {
    return [...this._units.values()];
  }

  /**
   * Returns units with drift_status === 'drift' or 'conflict'.
   */
  listDrifted() {
    return [...this._units.values()].filter(
      (u) => u.drift_status === 'drift' || u.drift_status === 'conflict'
    );
  }

  /**
   * Returns units whose observed_status is not 'healthy'.
   */
  listUnhealthy() {
    return [...this._units.values()].filter((u) => u.observed_status !== 'healthy');
  }
}

export { ControlPlaneRegistry, createUnit, isNativeContactCandidate };
