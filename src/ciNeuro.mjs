// The admin route requires a signed Cloudflare Access assertion in addition
// to the existing MCP authorization. Never trust a forwarded email header.
const decode = part => Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const parse = part => JSON.parse(new TextDecoder().decode(decode(part)));

export async function isKazkar(request, env) {
  const { CI_ACCESS_ISSUER: issuer, CI_ACCESS_AUD: audience, CI_KAZKAR_EMAIL: email } = env;
  if (!issuer || !audience || !email || !env.CI_ACCESS_JWKS) return false;
  try {
    const parts = request.headers.get('cf-access-jwt-assertion')?.split('.');
    if (parts?.length !== 3) return false;
    const [header, payload, signature] = parts;
    const { alg, kid } = parse(header);
    if (alg !== 'RS256' || !kid) return false;
    const jwk = JSON.parse(env.CI_ACCESS_JWKS).keys.find(k => k.kid === kid && k.kty === 'RSA');
    if (!jwk) return false;
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['verify']);
    const data = new TextEncoder().encode(header + '.' + payload);
    if (!await crypto.subtle.verify(algorithm, key, decode(signature), data)) return false;
    const claims = parse(payload);
    const now = Math.floor(Date.now() / 1000);
    return claims.iss === issuer && Array.isArray(claims.aud) && claims.aud.includes(audience)
      && claims.type === 'app' && typeof claims.sub === 'string' && !!claims.sub
      && Number.isInteger(claims.exp) && claims.exp > now
      && Number.isInteger(claims.iat) && claims.iat <= now
      && (claims.nbf === undefined || (Number.isInteger(claims.nbf) && claims.nbf <= now))
      && claims.email === email;
  } catch {
    return false;
  }
}

export function neuroMessage(body, admin) {
  const intent = typeof body?.intent === 'string' ? body.intent.trim() : '';
  const status = /^(?:@ci\s+)?(?:[шщ]о в нас|статус|стан ci|status)[?!.]*$/iu.test(intent);
  if (!status && (!admin || typeof body?.tool !== 'string')) return null;
  return {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: status ? { name: 'ci_status', arguments: {} } : { name: body.tool, arguments: body.arguments },
  };
}
