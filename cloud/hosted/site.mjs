// Same-origin bridge for the phone's existing billing button. The standalone
// Preview also works directly. No general proxy, OAuth cookie or bearer token.
import {json} from '../response.mjs';
import {allowedPath, matches, payload, sessionCookies, sign, signature} from './link.mjs';

const headersAllowed = [
  'content-type',
  'cache-control',
  'content-security-policy',
  'x-frame-options',
  'x-content-type-options',
  'permissions-policy',
  'referrer-policy',
  'x-robots-tag',
];
export function sitePortal({publicURL, site}, {deployment, protection, proxy}, send = fetch) {
  const base = new URL(publicURL);
  if (
    base.protocol !== 'https:' ||
    base.pathname !== '/console/' ||
    !/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(deployment) ||
    !/^[a-f0-9]{64}$/.test(proxy) ||
    !site?.key ||
    !protection
  )
    throw Error('Invalid Voice preview link');
  return async (req, res) => {
    try {
      const raw = req.url.split('?')[0];
      const path = raw.slice(base.pathname.length);
      if (req.headers.host !== base.host || !raw.startsWith(base.pathname) || !allowedPath.test(path))
        return json(res, 404, {});
      const post = req.method === 'POST',
        api = /^(api|control)\//.test(path);
      if (api !== post || (!post && !['GET', 'HEAD'].includes(req.method))) return json(res, 404, {});
      if (
        post &&
        (req.headers.origin !== base.origin ||
          req.headers['content-type'] !== 'application/json' ||
          req.headers['x-voice-client'] !== 'portal')
      )
        return json(res, 403, {});
      const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress).slice(0, 64);
      const time = String(Date.now());
      const headers = {
        'x-vercel-protection-bypass': protection,
        'x-voice-time': time,
        'x-voice-address': ip,
        'accept-encoding': 'identity',
        cookie: sessionCookies(req.headers.cookie),
      };
      let body = Buffer.alloc(0);
      if (post) {
        headers.origin = base.origin;
        headers['content-type'] = 'application/json';
        headers['x-voice-client'] = 'portal';
        headers['x-voice-view'] = String(req.headers['x-voice-view'] || '').slice(0, 64);
        body = await payload(req);
        if (path === 'api/feishu') {
          const {nonce, proof} = JSON.parse(body);
          const challenge = ['vvoice-owner-v1', base.origin, nonce];
          if (!matches(proof, sign(site.key, challenge))) return json(res, 403, {error: '飞书登录未确认'});
          // Re-attest locally. Vercel never receives the phone's signing key.
          body = Buffer.from(JSON.stringify({nonce, proof: sign(proxy, challenge)}));
        }
      }
      headers['x-voice-install'] = signature(proxy, time, req.method, path, ip, headers, body);
      const upstream = await send(deployment + '/' + path, {
        method: req.method,
        headers,
        redirect: 'error',
        body: post ? body : undefined,
        signal: AbortSignal.timeout(16000),
      });
      if (
        upstream.headers.get('x-voice-portal') !== 'hosted' ||
        (post && !upstream.headers.get('content-type')?.startsWith('application/json'))
      ) {
        await upstream.body?.cancel();
        throw Error('Preview unavailable');
      }
      const cookies = upstream.headers
        .getSetCookie()
        .filter((v) => /^__Secure-vv_(staff|customer)(_pending)?=/.test(v));
      if (cookies.length) res.setHeader('set-cookie', cookies);
      for (const key of headersAllowed)
        if (upstream.headers.has(key)) res.setHeader(key, upstream.headers.get(key));
      res.setHeader('x-voice-portal', 'hosted');
      const data = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status);
      res.end(data);
    } catch {
      if (!res.headersSent) json(res, 503, {error: '账单服务暂不可用，请刷新后核对'});
      else res.end();
    }
  };
}
