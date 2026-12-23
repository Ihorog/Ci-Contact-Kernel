import { handleJobs, drainJobs } from './background.mjs';
import { handleProcesses, pruneProcesses, processRequest } from './ciProcesses.mjs';
import manifest from '../config/ci-link.manifest.json' with { type: 'json' };

const LINK_KEY_PREFIX = 'ci_link:';
const snapshot = manifest.resources[manifest.declaration.resourceRef];
const LINK_TTL_SECONDS = snapshot.ttlSeconds;
const MAX_BODY_BYTES = 65_536;
const MAX_SURFACE_BYTES = 32_768;
const CONTRACT = manifest.contract;
const COORDINATE = manifest.coordinate;
const SENSITIVE_KEY = /(token|secret|password|authorization|cookie|api[-_]?key|private[-_]?key|credential)/i;

function responseHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-ci-principal',
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...extra,
  };
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: responseHeaders(extraHeaders),
  });
}

function readBearerToken(headers) {
  const auth = (headers?.get?.('authorization') || '').trim();
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

async function secureEqual(left, right) {
  if (!left || !right) return false;
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right)),
  ]);
  const a = new Uint8Array(aHash);
  const b = new Uint8Array(bHash);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) diff |= a[i % a.length] ^ b[i % b.length];
  return diff === 0;
}

export async function authorize(request, env = {}) {
  const expected = String(env.CI_LINK_TOKEN || env.CI_MCP_TOKEN || '').trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'ci_link_auth_not_configured',
      message: 'Configure CI_LINK_TOKEN or reuse CI_MCP_TOKEN before enabling Ci Link.',
    };
  }
  const supplied = readBearerToken(request.headers);
  if (!(await secureEqual(supplied, expected))) {
    return {
      ok: false,
      status: 401,
      error: 'unauthorized',
      message: 'Valid Ci Link bearer token required.',
    };
  }
  return { ok: true };
}

function normalizePrincipal(value) {
  const text = String(value || 'owner').trim();
  return /^[A-Za-z0-9._:@-]{1,120}$/.test(text) ? text : 'owner';
}

function sanitize(value, depth = 0) {
  if (depth > 6) return '[depth-limit]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.slice(0, 4_000);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitize(item, depth + 1));
  if (typeof value !== 'object') return String(value).slice(0, 4_000);

  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, 100)) {
    if (SENSITIVE_KEY.test(key)) continue;
    out[key] = sanitize(item, depth + 1);
  }
  return out;
}

async function readJson(request) {
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object-required');
    return parsed;
  } catch {
    throw Object.assign(new Error('Request body must be a JSON object.'), { status: 400 });
  }
}

function kvBinding(env = {}) {
  const kv = env[snapshot.binding] ?? env.CI_MEMORY_KV;
  return kv && typeof kv.get === 'function' && typeof kv.put === 'function' ? kv : null;
}

async function readSnapshot(key, env) {
  const kv = kvBinding(env);
  if (!kv) return null;
  const state = await kv.get(key, { type: 'json' });
  if (state || !env.CI_MEMORY_KV || kv === env.CI_MEMORY_KV) return state;
  // An old namespace may still hold snapshots during a rolling migration.
  return env.CI_MEMORY_KV.get(key, { type: 'json' });
}

// One private object per principal serializes writes across Worker isolates.
// Retain the latest acknowledged value for strongly consistent reads while
// Workers KV propagates. No bearer credential enters this object.
export class CiLinkSnapshots {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (new URL(request.url).pathname.startsWith('/ci/background/')) {
      return this.ctx.blockConcurrencyWhile(() => handleJobs(request, this.ctx.storage));
    }
    if (new URL(request.url).pathname.startsWith('/ci/')) {
      return this.ctx.blockConcurrencyWhile(() => handleProcesses(request, this.ctx.storage, this.env));
    }
    const { key, state } = await request.json();
    const storage = this.ctx.storage;
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = await storage.get('latest');
      const latest = record && record.expires > Date.now()
        ? record.state : await readSnapshot(key, this.env);
      if (!state) return Response.json(latest);
      if (latest && state.lastSeenAt <= latest.lastSeenAt) {
        return Response.json({ error: 'ci_link_stale_write' }, { status: 409 });
      }
      if (!state.lastSnapshotAt && latest) {
        state.surface = latest.surface;
        state.lastSnapshotAt = latest.lastSnapshotAt;
      }
      await kvBinding(this.env).put(key, JSON.stringify(state), { expirationTtl: LINK_TTL_SECONDS });
      const expires = Date.now() + LINK_TTL_SECONDS * 1000;
      await storage.setAlarm(expires);
      await storage.put('latest', { state, expires });
      return Response.json(state);
    });
  }

  async alarm() {
    const { storage } = this.ctx;
    if (storage.sql?.exec("SELECT name FROM sqlite_master WHERE name='jobs'").toArray().length) {
      return this.ctx.blockConcurrencyWhile(() => drainJobs(storage));
    }
    if (storage.sql?.exec("SELECT name FROM sqlite_master WHERE name='processes'").toArray().length) {
      const next = pruneProcesses(storage);
      if (next) await storage.setAlarm(next);
      return;
    }
    const record = await storage.get('latest');
    if (record && record.expires <= Date.now()) await this.ctx.storage.delete('latest');
  }
}

async function exchangeSnapshot(principal, state, env) {
  const key = LINK_KEY_PREFIX + principal;
  const objects = env.CI_LINK_SNAPSHOTS;
  if (objects) {
    const response = await objects.get(objects.idFromName(key)).fetch('https://snapshot.internal/', {
      method: 'POST', body: JSON.stringify({ key, state }),
    });
    if (response.status === 409) return { conflict: true };
    if (!response.ok) throw new Error('Snapshot store unavailable');
    return { data: await response.json(), durable: true };
  }
  const kv = kvBinding(env);
  const previous = await readSnapshot(key, env);
  if (!state) return { data: previous, durable: Boolean(previous) };
  if (!state.lastSnapshotAt && previous) {
    state.surface = previous.surface;
    state.lastSnapshotAt = previous.lastSnapshotAt;
  }
  if (kv) await kv.put(key, JSON.stringify(state), { expirationTtl: LINK_TTL_SECONDS });
  return { data: state, durable: Boolean(kv) };
}

async function readResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 8_192) };
  }
}

function localRequest(request, path, init = {}) {
  const target = new URL(path, request.url);
  return new Request(target.toString(), init);
}

function nextSyncAt(now) {
  return new Date(new Date(now).getTime() + 24 * 60 * 60 * 1000).toISOString();
}

export async function handleCiLink(request, env = {}, baseFetch) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: responseHeaders() });
  }
  if (!['GET', 'POST'].includes(request.method)) {
    return json({ error: 'Method not allowed.' }, 405, { allow: 'GET, POST, OPTIONS' });
  }

  const auth = await authorize(request, env);
  if (!auth.ok) {
    return json(
      { error: auth.error, message: auth.message },
      auth.status,
      auth.status === 401 ? { 'www-authenticate': 'Bearer realm="Ci Link"' } : {},
    );
  }

  const now = new Date().toISOString();
  let payload = {};
  if (request.method === 'POST') {
    try {
      payload = await readJson(request);
    } catch (error) {
      return json({ error: error.message }, error.status || 400);
    }
  }

  const principal = normalizePrincipal(payload.principal || request.headers.get('x-ci-principal'));
  const requestedMode = String(payload.mode || 'contact');
  const mode = request.method === 'GET'
    ? 'status'
    : ['contact', 'sync', 'status'].includes(requestedMode) ? requestedMode : 'contact';

  const rawSurface = mode === 'status' ? null : payload.surface ?? payload.snapshot ?? payload.coordinateMap;
  let surface = null;
  let acceptedSurface = false;
  if (rawSurface && typeof rawSurface === 'object' && !Array.isArray(rawSurface)) {
    const sanitized = sanitize(rawSurface);
    const bytes = new TextEncoder().encode(JSON.stringify(sanitized)).length;
    if (bytes > MAX_SURFACE_BYTES) return json({ error: 'Coordinate surface is too large.' }, 413);
    surface = sanitized;
    acceptedSurface = true;
  }

  const source = String(payload.source || 'ci.client').slice(0, 160);
  const update = mode === 'status' ? null : {
    contract: CONTRACT,
    coordinate: COORDINATE,
    principal,
    source,
    lastSeenAt: now,
    lastSnapshotAt: acceptedSurface ? now : null,
    surface,
  };
  let stored;
  try {
    stored = await exchangeSnapshot(principal, update, env);
  } catch {
    return json({ error: 'ci_link_storage_unavailable' }, 503);
  }
  if (stored.conflict) return json({ error: 'ci_link_stale_write' }, 409);
  const state = stored.data;
  surface = state?.surface ?? null;
  const durable = stored.durable && Boolean(surface);

  const statusResponse = await baseFetch(localRequest(request, '/ci/status'));
  const ciStatus = await readResponse(statusResponse);

  let task = null;
  const intent = typeof payload.intent === 'string' ? payload.intent.trim() : '';
  if (request.method === 'POST' && mode === 'contact' && intent) {
    const signal = {
      message: intent.slice(0, 12_000),
      source: `ci.link:${source}`,
      context: sanitize(payload.context || {}),
    };
    const signalRequest = localRequest(request, '/ci/signal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...signal, signalId: payload.signalId ?? crypto.randomUUID() }),
    });
    const taskResponse = env.CI_LINK_SNAPSHOTS
      ? await processRequest(signalRequest, env, 'link:' + principal)
      : await baseFetch(signalRequest);
    const taskEnvelope = await readResponse(taskResponse);
    if (!taskResponse.ok) {
      return json({ error: 'ci_signal_failed', upstream: taskEnvelope }, 502);
    }
    task = taskEnvelope?.task || null;
  }

  return json({
    ok: true,
    link: {
      contract: CONTRACT,
      coordinate: COORDINATE,
      principal,
      mode,
      state: 'VERIFIED_CONTACT',
      receivedAt: now,
      durableSnapshot: durable,
      snapshotAccepted: acceptedSurface,
      lastSnapshotAt: state?.lastSnapshotAt ?? null,
      nextSyncSuggestedAt: nextSyncAt(now),
    },
    ci: ciStatus,
    surface,
    task,
    evidence: {
      auth: 'bearer',
      requestAccepted: true,
      durableSnapshot: durable,
      taskId: task?.id || null,
      taskStatus: task?.status || null,
      verification: task?.verification || null,
    },
  });
}
