import {Readable} from 'node:stream';
import {attachDatabasePool} from '@vercel/functions/db-connections';
import {connect} from './database.mjs';
import {billing} from './billing.mjs';
import {portal} from '../portal-api.mjs';
import {json} from '../response.mjs';
import {allowedPath, matches, payload, signature} from './link.mjs';

export function preview({env, db, assets, config}) {
  const {tenant, origin, services, proxy} = config;
  if (
    env.VERCEL_ENV !== 'preview' ||
    !env.VERCEL_URL ||
    !tenant ||
    !/^https:\/\/[a-z0-9.-]+$/.test(origin) ||
    !/^[a-f0-9]{64}$/.test(proxy)
  )
    throw Error('Preview configuration required');
  const hosts = [env.VERCEL_URL, env.VERCEL_BRANCH_URL].filter(Boolean);
  const installations = [
    {label: '个人 V', href: origin + '/voice/run/'},
    {label: 'Mirror V', href: origin + '/voice/run-mirror/'},
  ];
  const backend = billing(db, installations);
  // Opt in only on the Preview paired with a verified managed worker.
  const available = env.VOICE_TRIAL_BOARD === 'deepseek'
    ? [...new Set([...services, 'board', 'deepseek-images', 'summary'])]
    : services;
  const options = {...backend, services:available, assets, edgeTenant: tenant};
  const direct = new Map(
    hosts.map((host) => [host, portal({...options, publicURL: 'https://' + host + '/'})])
  );
  const linked = portal({
    ...options,
    publicURL: origin + '/console/',
    site: {tenant, key: proxy},
  });
  return async (req, res) => {
    res.setHeader('x-voice-portal', 'hosted');
    const app = direct.get(req.headers.host);
    if (!app) return json(res, 404, {});
    const url = new URL(req.url, 'https://' + req.headers.host);
    const path = url.pathname === '/api/entry' ? url.searchParams.get('voicePath') : url.pathname.slice(1);
    if (path === null || !allowedPath.test(path)) return json(res, 404, {});
    const h = req.headers;
    const body = await payload(req);
    const request = Readable.from(body.length ? [body] : []);
    request.method = req.method;
    request.headers = {...h};
    request.socket = req.socket;
    request.url = '/' + path;
    const proof = h['x-voice-install'];
    if (!proof) return app.handle(request, res);
    const time = h['x-voice-time'],
      ip = h['x-voice-address'];
    if (
      !/^\d{13}$/.test(time) ||
      Math.abs(Date.now() - Number(time)) > 60000 ||
      !ip ||
      !matches(proof, signature(proxy, time, req.method, path, ip, h, body))
    )
      return json(res, 403, {});
    request.headers.host = new URL(origin).host;
    request.headers['x-real-ip'] = ip;
    request.url = '/console/' + path;
    return linked.handle(request, res);
  };
}

let serve;
export default async function handler(req, res) {
  try {
    if (!serve) {
      const config = JSON.parse(process.env.VOICE_TRIAL_WEB);
      const db = connect(config, 'voice_web');
      attachDatabasePool(db);
      const assets = new Map(
        Object.entries(VOICE_PORTAL_FILES).map(([k, v]) => [k, Buffer.from(v, 'base64')])
      );
      serve = preview({env: process.env, db, assets, config});
    }
    await serve(req, res);
  } catch (e) {
    console.error('Voice preview unavailable', String(e.code || e.name).slice(0, 40));
    if (!res.headersSent) json(res, 503, {error: '服务暂不可用，请稍后刷新'});
    else res.end();
  }
}
