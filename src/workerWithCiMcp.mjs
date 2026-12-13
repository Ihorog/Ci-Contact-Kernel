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

async function handleCiMcp(request, env, neuro) {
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
    const localUrl = new URL(`${requestedUrl.pathname}${requestedUrl.search}`, originUrl.origin);
    const headers = new Headers(init.headers || {});
    const localRequest = new Request(localUrl.toString(), {
      method: init.method || 'GET',
      headers,
      body: init.body,
    });
    if (requestedUrl.pathname !== '/ci/status' && await ciMcpCore.canWrite(request.headers, env)) {
      return processRequest(localRequest, env, 'mcp');
    }
    return baseWorker.fetch(localRequest, env);
  };

  const result = await handleCiMcpMessage({
    message,
    headers: request.headers,
    env,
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
