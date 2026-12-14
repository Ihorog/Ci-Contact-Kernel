// Only forward the background API. The kernel owns all authorization and state.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = url.pathname;
    const allowed = request.method === 'GET'
      ? /^\/ci\/background\/(status|tasks|memory|task\/[a-f0-9-]{36})$/
      : request.method === 'POST'
        ? /^\/ci\/background\/(task|signal|command|webhook|task\/[a-f0-9-]{36}\/run)$/
        : null;
    if (!allowed?.test(route)) return new Response(null, { status: 404 });
    const dest = new URL('https://ciplus.cimeika.com.ua' + route);
    if (url.searchParams.has('limit')) dest.searchParams.set('limit', url.searchParams.get('limit'));
    const headers = new Headers();
    if (route !== '/ci/background/status') {
      const authorization = request.headers.get('authorization');
      if (!/^Bearer [^ ]+$/i.test(authorization || '')) {
        return Response.json({ error: 'ci_link_required' }, { status: 401 });
      }
      headers.set('authorization', authorization);
    }
    if (request.method === 'POST') {
      headers.set('content-type', 'application/json');
      const key = request.headers.get('idempotency-key');
      if (key) headers.set('idempotency-key', key);
    }
    return env.KERNEL.fetch(new Request(dest, {
      method: request.method, headers, redirect: 'manual', duplex: 'half', body: request.body
    }));
  }
};
