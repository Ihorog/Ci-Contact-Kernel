// Only forward the caller's Ci Link bearer to the fixed queue origin.
// No fallback to temporary local storage when the durable service is down.
function backgroundProxy(orchestrator, fetchImpl) {
  return async (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    if (path === '/ci/signal' && String(req.body?.mode || '').startsWith('point.')) return next();
    const route = path === '/ciopen/webhook' ? '/webhook' : path.slice(3);
    if (path !== '/ciopen/webhook' && (!path.startsWith('/ci/') ||
        !/^\/(status|signal|command|tasks|memory|task(?:\/[^/]+(?:\/[^/]+)?)?)$/.test(route))) return next();
    res.set('Cache-Control', 'no-store');
    const status = route === '/status' && ['GET', 'HEAD'].includes(req.method);
    const headers = { accept: 'application/json' };
    if (!status) {
      const auth = req.get('Authorization') || '';
      if (!/^Bearer [^ ]+$/i.test(auth)) return res.status(401).json({ error: 'ci_link_required' });
      headers.authorization = auth;
      if (req.get('Idempotency-Key')) headers['idempotency-key'] = req.get('Idempotency-Key');
    }
    if (!/^\/[a-z0-9/-]+$/.test(route)) return res.sendStatus(400);
    const url = new URL('https://ci-vercel-queue.iglu963.workers.dev/ci/background' + route);
    if (req.query.limit) url.searchParams.set('limit', String(req.query.limit));
    const options = { method: status ? 'GET' : req.method, headers, redirect: 'error', signal: AbortSignal.timeout(10000) };
    if (req.method === 'POST') {
      headers['content-type'] = 'application/json';
      options.body = JSON.stringify(req.body || {});
    }
    try {
      const upstream = await fetchImpl(url, options);
      const data = await upstream.json();
      if (status) {
        if (!upstream.ok || !data.durableStorage || typeof data.queueDepth !== 'number') throw new Error();
        return res.json({ knownModules: orchestrator.status().knownModules, ...data });
      }
      return res.status(upstream.status).json(data);
    } catch {
      return res.status(503).json({ error: 'queue_unavailable', workerActive: false, durableStorage: false });
    }
  };
}

module.exports = { backgroundProxy };
