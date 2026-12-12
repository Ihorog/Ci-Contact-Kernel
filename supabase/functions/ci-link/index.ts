import { pointContact } from "./point-contact.mjs";
import { nativeMcp } from "./native-mcp.js";
import { nativePost } from "./native-guard.js";
import { denyLegacyOAuth, isNativeRequest, isNativeMode, nativeDecision } from "./native-ingress.js";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CONTRACT = "ci-link/supabase-v1";
const CORE = "https://ciplus.cimeika.com.ua";
const MODES = new Set(["contact", "sync", "status"]);
const SENSITIVE = /(token|secret|password|authorization|cookie|api[-_]?key|private[-_]?key|credential|permission|approval|authority)/i;

function respond(value: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(value), { status, headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-ci-client",
    "x-content-type-options": "nosniff",
  }});
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.slice(0, 4000);
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => sanitize(v, depth + 1));
  if (typeof value !== "object") return String(value).slice(0, 4000);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    if (!SENSITIVE.test(key)) out[key] = sanitize(item, depth + 1);
  }
  return out;
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function parseBody(req: Request) {
  const raw = await req.text();
  if (raw.length > 64_000) throw new Error("body_too_large");
  if (!raw) return {} as Record<string, unknown>;
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body_must_be_object");
  return value as Record<string, unknown>;
}

async function core(path: string, init: RequestInit = {}) {
  try {
    const r = await fetch(`${CORE}${path}`, {
      ...init,
      headers: { accept: "application/json", ...(init.headers || {}) },
      signal: AbortSignal.timeout(6000),
    });
    const text = await r.text();
    let data: unknown = null;
    if (text) { try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2048) }; } }
    return { reachable: true, ok: r.ok, status: r.status, data };
  } catch (error) {
    return { reachable: false, ok: false, status: null, data: null, error: String((error as Error)?.message || error).slice(0, 240) };
  }
}

async function db(url: string, service: string, path: string, init: RequestInit) {
  const r = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: service,
      authorization: `Bearer ${service}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(8000),
  });
  return { ok: r.ok, status: r.status };
}

async function dbRead(url: string, service: string, path: string) {
  const r = await fetch(`${url}/rest/v1/${path}`, {
    method: "GET",
    headers: { apikey: service, authorization: `Bearer ${service}`, accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  let data: unknown = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  return { ok: r.ok, status: r.status, data };
}

async function optionalUser(req: Request, url: string, anon: string) {
  const auth = req.headers.get("authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token || token === anon) return null;
  try {
    const r = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anon, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const user = await r.json();
    return typeof user?.id === "string" ? { id: user.id as string, anonymous: user.is_anonymous === true } : null;
  } catch { return null; }
}

async function channelAuthorization(url: string, service: string, coordinateKey: string) {
  const path = `ci_link_authorizations?coordinate_key=eq.${encodeURIComponent(coordinateKey)}&revoked_at=is.null&select=principal,scopes,write_authority,transport_attested,authorized_at,expires_at&limit=1`;
  const result = await dbRead(url, service, path);
  if (!result.ok || !Array.isArray(result.data) || result.data.length === 0) return null;
  const row = result.data[0] as Record<string, unknown>;
  if (typeof row.expires_at === "string" && Date.parse(row.expires_at) <= Date.now()) return null;
  return {
    principal: typeof row.principal === "string" ? row.principal : "authorized-channel",
    scopes: Array.isArray(row.scopes) ? row.scopes.filter((x) => typeof x === "string") : [],
    writeAuthority: row.write_authority === true,
    transportAttested: row.transport_attested === true,
    authorizedAt: typeof row.authorized_at === "string" ? row.authorized_at : null,
  };
}

async function identityFor(req: Request, url: string, anon: string, service: string, source: string) {
  const user = anon ? await optionalUser(req, url, anon) : null;
  const seed = user?.id ? `user:${user.id}` : `public:${source}`;
  const coordinateKey = (await sha256(`${CONTRACT}:${seed}`)).slice(0, 48);
  const authorization = user ? null : await channelAuthorization(url, service, coordinateKey);
  const trustState = user ? "USER_VERIFIED" : authorization ? "CHANNEL_AUTHORIZED" : "PUBLIC_UNPRIVILEGED";
  return { user, coordinateKey, authorization, trustState };
}

Deno.serve(async (req: Request) => {

  const nativeUrl = new URL(req.url);
  const isCanonicalMcp = ["/ci-link/native/mcp", "/functions/v1/ci-link/native/mcp"].includes(nativeUrl.pathname) && !nativeUrl.search;
  const reservedMcpPath = ["/ci-link/native/mcp", "/functions/v1/ci-link/native/mcp"].some(p => nativeUrl.pathname === p || nativeUrl.pathname.startsWith(p + "/"));
  if (reservedMcpPath && !isCanonicalMcp) return respond({error:"invalid_native_resource"}, 400);
  if (isCanonicalMcp || isNativeRequest(nativeUrl.pathname, nativeUrl.searchParams.has("native"))) {
    if (isCanonicalMcp || nativeUrl.search === "?native=1&mcp=1" || nativeUrl.search === "?native=1&resource_metadata=1") {
      return nativeMcp(req, Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_ANON_KEY") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
    }
    if (req.method === "POST" && nativeUrl.search === "?native=1") {
      const outcome = await nativePost(req, Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_ANON_KEY") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "");
      return respond(outcome.body, outcome.status);
    }
    const result = nativeDecision(req.method);
    if (result.status === 204) return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, x-ci-client",
      "cache-control": "no-store",
    }});
    return respond(result.body, result.status);
  }
  if (req.method !== "OPTIONS" && denyLegacyOAuth(req.headers.get("authorization"))) {
    return respond({ok:false,error:"oauth_client_requires_native_route"},403);
  }
  if (req.method === "OPTIONS") return respond({}, 204);
  if (!["GET", "POST"].includes(req.method)) return respond({ error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") || "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !service) return respond({ ok: false, error: "storage_not_configured" }, 503);
  const now = new Date().toISOString();

  if (req.method === "GET") {
    const requestUrl = new URL(req.url);
    const source = String(requestUrl.searchParams.get("source") || req.headers.get("x-ci-client") || "ci.link.public").slice(0, 160);
    const identity = await identityFor(req, url, anon, service, source);
    const status = await core("/ci/status");
    return respond({
      ok: true,
      link: {
        contract: CONTRACT,
        coordinate: "CI.LINK",
        coordinateKey: identity.coordinateKey,
        state: "VERIFIED_INTAKE",
        trustState: identity.trustState,
        principal: identity.authorization?.principal || (identity.user ? "supabase-user" : null),
        scopes: identity.authorization?.scopes || [],
        writableAuthority: false,
        checkedAt: now,
      },
      core: { reachable: status.reachable, httpStatus: status.status, verified: status.ok, data: status.ok ? status.data : null },
      evidence: {
        edgeFunction: true,
        durableLedgerConfigured: true,
        channelAuthorizationLedger: Boolean(identity.authorization),
        transportAttested: identity.authorization?.transportAttested === true,
        externalWriteAuthorityGranted: false,
      },
    });
  }

  let body: Record<string, unknown>;
  try { body = await parseBody(req); }
  catch (error) {
    const message = String((error as Error)?.message || error);
    return respond({ ok: false, error: message }, message === "body_too_large" ? 413 : 400);
  }

  if (body.mode === "point.contact" || body.mode === "point.read" || body.mode === "point.approve") {
    const user = await optionalUser(req, url, anon);
    if (!user || user.anonymous) return respond({ error: "sign_in_required" }, 401);
    return pointContact(body, user.id, async (args: Record<string, unknown>) => {
      const response = await fetch(url + "/rest/v1/rpc/ci_point_transition", {
        method: "POST",
        headers: { apikey: service, authorization: "Bearer " + service, "content-type": "application/json" },
        body: JSON.stringify(args), signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error("point_store_unavailable");
      return response.json();
    });
  }
  if (isNativeMode(body.mode)) { const result = nativeDecision("POST"); return respond(result.body, result.status); }
  const mode = MODES.has(String(body.mode)) ? String(body.mode) : "contact";
  const source = String(body.source || req.headers.get("x-ci-client") || "ci.link.public").slice(0, 160);
  const surface = sanitize(body.surface || body.snapshot || body.coordinateMap || {}) as Record<string, unknown>;
  const context = sanitize(body.context || {}) as Record<string, unknown>;
  const intent = String(body.intent || body.message || "").trim().slice(0, 12000);
  if (mode === "contact" && !intent) return respond({ ok: false, error: "intent_required" }, 400);

  const identity = await identityFor(req, url, anon, service, source);
  const snapshotProvided = Object.keys(surface).length > 0;
  const principal = identity.authorization?.principal || null;

  const stored = await db(url, service, "ci_link_state?on_conflict=coordinate_key", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      coordinate_key: identity.coordinateKey,
      contract: CONTRACT,
      source,
      trust_state: identity.trustState,
      user_id: identity.user?.id || null,
      surface,
      evidence: { intake: "edge_function", lastRequestAt: now, principal, channelAuthorized: Boolean(identity.authorization) },
      last_seen_at: now,
      last_snapshot_at: snapshotProvided ? now : null,
      updated_at: now,
    }),
  });
  if (!stored.ok) return respond({ ok: false, error: "coordinate_persistence_failed", storageStatus: stored.status }, 502);

  if (mode === "status") {
    const status = await core("/ci/status");
    return respond({
      ok: true,
      link: { contract: CONTRACT, coordinate: "CI.LINK", coordinateKey: identity.coordinateKey, state: "VERIFIED_CONTACT", trustState: identity.trustState, principal, scopes: identity.authorization?.scopes || [], writableAuthority: false, receivedAt: now },
      core: { reachable: status.reachable, httpStatus: status.status, verified: status.ok },
      surface,
      evidence: { coordinatePersisted: true, channelAuthorizationLedger: Boolean(identity.authorization), requestAccepted: true, externalWriteAuthorityGranted: false },
    });
  }

  if (mode === "sync") {
    const status = await core("/ci/status");
    const eventStored = await db(url, service, "ci_link_events", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        coordinate_key: identity.coordinateKey,
        mode,
        source,
        trust_state: identity.trustState,
        user_id: identity.user?.id || null,
        intent: null,
        surface,
        context,
        route_state: "SYNC_STORED",
        upstream_status: status.status,
        upstream_task_id: null,
        evidence: { coordinatePersisted: true, channelAuthorized: Boolean(identity.authorization), principal, coreReachable: status.reachable, coreVerified: status.ok, recordedAt: now },
      }),
    });
    return respond({
      ok: true,
      link: { contract: CONTRACT, coordinate: "CI.LINK", coordinateKey: identity.coordinateKey, state: "VERIFIED_CONTACT", trustState: identity.trustState, principal, scopes: identity.authorization?.scopes || [], writableAuthority: false, receivedAt: now },
      core: { reachable: status.reachable, httpStatus: status.status, verified: status.ok, task: null },
      surface,
      evidence: { coordinatePersisted: true, eventPersisted: eventStored.ok, channelAuthorizationLedger: Boolean(identity.authorization), requestAccepted: true, syncOnly: true, externalWriteAuthorityGranted: false },
    }, 202);
  }

  const signal = {
    message: intent,
    source: `ci.link:${source}`,
    context: { linkCoordinate: "CI.LINK", coordinateKey: identity.coordinateKey, trustState: identity.trustState, principal },
  };
  const routed = await core("/ci/signal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signal) });
  const task = routed.ok && routed.data && typeof routed.data === "object" ? (routed.data as Record<string, unknown>).task as Record<string, unknown> | undefined : undefined;
  const routeState = routed.ok ? "CORE_ACCEPTED" : routed.reachable ? "CORE_BLOCKED" : "CORE_UNREACHABLE";
  const eventStored = await db(url, service, "ci_link_events", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      coordinate_key: identity.coordinateKey,
      mode,
      source,
      trust_state: identity.trustState,
      user_id: identity.user?.id || null,
      intent,
      surface,
      context,
      route_state: routeState,
      upstream_status: routed.status,
      upstream_task_id: typeof task?.id === "string" ? task.id : null,
      evidence: { coordinatePersisted: true, channelAuthorized: Boolean(identity.authorization), principal, coreReachable: routed.reachable, coreAccepted: routed.ok, recordedAt: now },
    }),
  });

  return respond({
    ok: true,
    link: { contract: CONTRACT, coordinate: "CI.LINK", coordinateKey: identity.coordinateKey, state: "VERIFIED_CONTACT", trustState: identity.trustState, principal, scopes: identity.authorization?.scopes || [], writableAuthority: false, receivedAt: now },
    core: { reachable: routed.reachable, httpStatus: routed.status, accepted: routed.ok, task: task || null },
    surface,
    evidence: { coordinatePersisted: true, eventPersisted: eventStored.ok, channelAuthorizationLedger: Boolean(identity.authorization), requestAccepted: true, coreAccepted: routed.ok, externalWriteAuthorityGranted: false },
  }, 202);
});
