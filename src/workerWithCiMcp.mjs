import { repositoryApprovalPage } from './ciRepositoryApprovalPage.mjs';
import { isKazkar, neuroMessage } from './ciNeuro.mjs';
import { processRequest } from './ciProcesses.mjs';
import baseWorker, { VodyanyiState } from './worker.mjs';
import ciMcpCore from './ciMcpCore.js';
import { backgroundRequest } from './background.mjs';
import { authorize, handleCiLink } from './ciLink.mjs';

const {
  handleCiMcpMessage,
  validateOrigin,
} = ciMcpCore;

export { VodyanyiState };
export { CiLinkSnapshots } from './ciLink.mjs';

function corsHeaders(request, env) {
  const origin = request.headers.get('origin') || '';
  const allowed = validateOrigin(request.headers, env);
  return {
    'access-control-allow-origin': origin && allowed.ok ? origin : '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name',
    'access-control-expose-headers': 'mcp-session-id',
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  };
}

function json(value, status, request, env, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...corsHeaders(request, env), ...extraHeaders },
  });
}

async function readJson(request, env) {
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > 65_536) {
    return { errorResponse: json({ error: 'Request body is too large.' }, 413, request, env) };
  }
  const raw = await request.text();
  if (raw.length > 65_536) {
    return { errorResponse: json({ error: 'Request body is too large.' }, 413, request, env) };
  }
  try {
    return { value: raw ? JSON.parse(raw) : {} };
  } catch {
    return { errorResponse: json({ error: 'Request body must be valid JSON.' }, 400, request, env) };
  }
}

async function handleCiMcp(request, env, neuro, ownerAuthorized = false) {
  const origin = request.headers.get('origin');
  if (neuro === '/ci/neuro' && !env.CI_MCP_ALLOWED_ORIGINS
      && /^https:\/\/(?:[a-z0-9-]+\.)*cimeika\.com\.ua$/i.test(origin)) {
    env = { ...env, CI_MCP_ALLOWED_ORIGINS: origin };
  }
  const allowed = validateOrigin(request.headers, env);
  if (!allowed.ok) return json({ error: 'Origin not allowed.' }, 403, request, env);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method === 'GET') {
    return json(
      { error: 'SSE stream is not enabled; use Streamable HTTP POST.' },
      405,
      request,
      env,
      { allow: 'POST, OPTIONS' },
    );
  }
  if (request.method === 'DELETE') {
    return json(
      { error: 'This MCP endpoint is stateless and does not create sessions.' },
      405,
      request,
      env,
      { allow: 'POST, OPTIONS' },
    );
  }
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed.' }, 405, request, env, { allow: 'POST, OPTIONS' });
  }

  const admin = neuro === '/ci/neuro/admin';
  if (admin && (!await ciMcpCore.canWrite(request.headers, env) || !await isKazkar(request, env))) {
    return json({ error: 'Forbidden' }, 403, request, env);
  }
  const parsed = await readJson(request, env);
  if (parsed.errorResponse) return parsed.errorResponse;

  const message = neuro ? neuroMessage(parsed.value, admin) : parsed.value;
  if (neuro && !message) return json({ error: 'Unsupported intent' }, 400, request, env);
  const originUrl = new URL(request.url);
  const fetchControlPlane = async (input, init = {}) => {
    const requestedUrl = new URL(typeof input === 'string' ? input : input.url);
    // A legacy bearer may still read the earlier recorded outcome; only the
    // verified private-owner transport may request the task-bound claim route.
    const runMatch = ownerAuthorized === true && init.method === 'POST'
      ? requestedUrl.pathname.match(/^\/ci\/task\/([\w-]+)\/run$/) : null;
    const internalPath = runMatch ? `/ci/owner/task/${runMatch[1]}/claim` : requestedUrl.pathname;
    const localUrl = new URL(`${internalPath}${requestedUrl.search}`, originUrl.origin);
    const headers = new Headers(init.headers || {});
    const localRequest = new Request(localUrl.toString(), {
      method: init.method || 'GET',
      headers,
      body: init.body,
    });
    if (ownerAuthorized === true || await ciMcpCore.canWrite(request.headers, env)) {
      if (requestedUrl.pathname !== '/ci/status') return processRequest(localRequest, env, 'mcp');
      // Preserve public health fields, but report durability and count only
      // from the authenticated MCP process store. Never fall back to public state.
      try {
        const privateResponse = await processRequest(localRequest, env, 'mcp');
        if (!privateResponse.ok) return privateResponse;
        const privateStatus = await privateResponse.json();
        if (privateStatus.durableStorage !== true || privateStatus.taskCountScope !== 'private-mcp') {
          return Response.json({ error: 'process_store_unavailable', durableStorage: false }, { status: 503 });
        }
        const publicResponse = await baseWorker.fetch(localRequest, env);
        if (!publicResponse.ok) return publicResponse;
        return Response.json({ ...await publicResponse.json(), ...privateStatus });
      } catch {
        return Response.json({ error: 'process_store_unavailable', durableStorage: false }, { status: 503 });
      }
    }
    return baseWorker.fetch(localRequest, env);
  };

  const result = await handleCiMcpMessage({
    message,
    headers: request.headers,
    env,
    ownerAuthorized,
    fetchImpl: fetchControlPlane,
    baseUrl: originUrl.origin,
  });

  if (neuro && result.response?.result) {
    const { structuredContent, isError } = result.response.result;
    return json({ role: admin ? 'kazkar' : 'user', tool: message.params.name, result: structuredContent, isError },
      isError ? 422 : 200, request, env);
  }
  if (result.notification || result.response == null) {
    return new Response(null, { status: result.httpStatus || 202, headers: corsHeaders(request, env) });
  }
  return json(result.response, result.httpStatus || 200, request, env);
}

// CI-POINT-001: owner-only OAuth; a bounded, trusted JWKS fallback survives transport faults.
let ciPrivateKeyCache = null;
function ciParsePublicKeys(raw) {
  if (typeof raw !== "string" || raw.length > 65536) throw Error("Invalid key set size");
  const data = JSON.parse(raw);
  if (!Array.isArray(data.keys) || !data.keys.length || data.keys.length > 10 ||
     data.keys.some(k => k.kty !== "RSA" || (k.alg && k.alg !== "RS256") || !k.kid || !k.n || !k.e)) throw Error("Invalid RSA key set");
  return JSON.stringify({keys:data.keys});
}
async function handleCiPrivateMcp(request, env) {
  if (new URL(request.url).hostname !== "ciplus.cimeika.com.ua" ||
      env.CI_PRIVATE_MCP_ENABLED !== "true" ||
      env.CI_ACCESS_ISSUER !== "https://cimeika.cloudflareaccess.com" ||
      !env.CI_ACCESS_AUD || !env.CI_KAZKAR_EMAIL || !env.CI_LINK_SNAPSHOTS) {
    return json({error:"Private MCP unavailable"},503,request,env);
  }
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (!assertion || assertion.length > 16384) return json({error:"Forbidden"},403,request,env);
  let jwks = ciPrivateKeyCache;
  if (!jwks || jwks.expires <= Date.now()) {
    let refresh = "network";
    try {
      const res = await fetch(env.CI_ACCESS_ISSUER + "/cdn-cgi/access/certs", {redirect:"error", headers:{accept:"application/json"}});
      refresh = "http_" + res.status;
      if (!res.ok) throw Error("Key retrieval failed");
      refresh = "invalid_key_set";
      const value = ciParsePublicKeys(await res.text());
      jwks = {value,expires:Date.now()+300000,source:"live",refresh:"ok"};
    } catch {
      const until = Date.parse(env.CI_ACCESS_JWKS_VALID_UNTIL || "");
      try {
        if (!Number.isFinite(until) || until <= Date.now()) throw Error("Pinned set expired");
        const value = ciParsePublicKeys(env.CI_ACCESS_JWKS);
        jwks = {value,expires:Math.min(Date.now()+300000,until),source:"pinned",refresh};
      } catch {
        return json({error:"Private authorization unavailable"},503,request,env);
      }
      console.warn("ci_private_jwks_refresh",refresh);
    }
    ciPrivateKeyCache = jwks;
  }
  if (!await isKazkar(request,{...env,CI_ACCESS_JWKS:jwks.value})) return json({error:"Forbidden"},403,request,env);
  // Existing Access owner identity plus task-bound independent WebAuthn.
  const delegationPath = new URL(request.url).pathname;
  if (delegationPath === "/mcp/ci/private/delegation") {
    if (request.method !== "GET") return json({error:"Method not allowed"},405,request,env);
    return repositoryApprovalPage();
  }
  const ceremony = delegationPath.match(/^\/mcp\/ci\/private\/delegation\/(challenge|verify)$/);
  if (ceremony) {
    if (request.method !== "POST") return json({error:"Method not allowed"},405,request,env);
    if (request.headers.get("origin") !== new URL(request.url).origin
        || !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") || "")) {
      return json({error:"Forbidden"},403,request,env);
    }
    const parsed = await readJson(request,env);
    if (parsed.errorResponse) return parsed.errorResponse;
    const response = await processRequest(new Request("https://ci.internal/ci/owner/task-delegation/"+ceremony[1],{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(parsed.value),
    }),env,"mcp");
    return new Response(response.body,{status:response.status,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"}});
  }

  if (request.method === "GET" && (request.headers.get("accept") || "").includes("text/html")) {
    return json({status:"ok",role:"owner",private_mcp:"available",key_source:jwks.source,key_refresh:jwks.refresh,public_write:false,timestamp:new Date().toISOString()},200,request,env);
  }
  return handleCiMcp(request, env, null, true);
}

export default {
  async fetch(request, env = {}) {
    const pathname = new URL(request.url).pathname;

    if (pathname.startsWith('/ci/background/')) {
      try { return await backgroundRequest(request, env, authorize); }
      catch { return Response.json({ error: 'queue_unavailable' }, { status: 503 }); }
    }
    if (pathname === '/ci' || pathname === '/ci/') {
      try {
        return await handleCiLink(
          request,
          env,
          (localRequest) => baseWorker.fetch(localRequest, env),
        );
      } catch (error) {
        console.error('Ci Link Worker request failed', error);
        return json({ error: 'Internal Ci Link error.' }, 500, request, env);
      }
    }

    if (pathname.startsWith('/ci/owner/')) return json({error:'Not found'},404,request,env);
    if (pathname === '/mcp/ci/private' || /^\/mcp\/ci\/private\/delegation(?:\/(?:challenge|verify))?$/.test(pathname)) {
      return handleCiPrivateMcp(request, env);
    }
    const neuro = pathname === '/ci/neuro' || pathname === '/ci/neuro/admin';
    if (neuro || pathname === '/mcp/ci' || pathname === '/mcp/ci/') {
      try {
        return await handleCiMcp(request, env, neuro ? pathname : null);
      } catch (error) {
        console.error('Ci MCP Worker request failed', error);
        return json({ error: 'Internal Ci MCP error.' }, 500, request, env);
      }
    }
    return baseWorker.fetch(request, env);
  },
};
