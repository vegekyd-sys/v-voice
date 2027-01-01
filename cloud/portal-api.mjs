import {readFileSync} from 'node:fs';
import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {models, prices, markup} from './catalog.mjs';
import {apiTariff, usdCredits} from './api-prices.mjs';
import {json} from './http.mjs';
import {identities} from './identity.mjs';
import {orders} from './orders.mjs';
import {trialLooks} from './trial-looks.mjs';

const cookie = (req, name) =>
  String(req.headers.cookie ?? '')
    .split(/;\s*/)
    .find(t => t.startsWith(name + '='))
    ?.slice(name.length + 1);
const reject = (message, status = 400) => {
  throw Object.assign(Error(message), {status});
};
async function bytes(req, limit) {
  let length = 0;
  const parts = [];
  for await (const chunk of req) {
    if ((length += chunk.length) > limit) reject('请求过大', 413);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
const filter = ({from, to, kind, before, limit}) => ({from, to, kind, before, limit});
const clientEntry = ({seq, id, kind, delta, created, detail: d, review, reserved, decision, decided}) => ({
  seq,
  id,
  kind,
  delta,
  created,
  review: Boolean(review),
  reserved,
  decision,
  decided,
  detail: {
    qty: d.qty,
    revision: d.revision,
    trial: d.trial,
    tariff: d.tariff,
    connected: d.connected,
    connectedMs: d.usage?.connectedMs,
    reactionReceipts: d.usage?.reactionReceipts,
    reactionUnpriced: d.usage?.reactionUnpriced,
    started: d.started,
    durationMs: d.durationMs,
    estimate: Number.isSafeInteger(d.cost) ? d.cost * (d.markup ?? markup) : undefined,
    source: d.source,
    order: d.order,
    method: d.method,
    model: d.model,
    routeKnown: Boolean(d.route),
    meter: d.meter,
    status: d.status,
    shortfall: d.shortfall,
    decision: d.decision,
    // Sell prices of this call only. Private notes, cost, access IDs,
    // upstream dollar amounts, raw diagnostics and identity never leave here.
    price: Object.fromEntries(
      Object.keys(d.qty ?? {}).map(k => [k, d.rates?.[k] == null ? null : d.rates[k] * (d.markup ?? markup)])
    ),
  },
});
async function customerStatement(ledger, tenant, body) {
  const result = await ledger.statement(tenant, filter(body));
  return {
    next: result.next,
    entries: result.entries.map(clientEntry),
    summary: result.summary.map(({kind, count, delta, review}) => ({kind, count, delta, review})),
  };
}
function view(ledger, a, services) {
  return {
    tenant: a.tenant,
    name: a.name,
    models: a.models,
    enabled: a.enabled,
    concurrency: a.concurrency,
    revision: a.revision,
    tariff: a.tariff,
    ...(a.funds ?? {
      balance: ledger.balance(a.tenant),
      held: ledger.held(a.tenant),
      reviewHold: ledger.reviewHold(a.tenant),
      active: ledger.pending(a.tenant).filter(p => p.kind !== 'images').length,
      available: ledger.available(a.tenant),
    }),
    supported: a.models.filter(m => services.includes(m)),
    prices: Object.fromEntries(Object.entries(a.rates).map(([k, v]) => [k, v * markup])),
  };
}
export function validateSite(value) {
  const base = new URL(value);
  if (
    !['/console/', '/voice/console/', '/'].includes(base.pathname) ||
    base.href !== value ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname)))
  )
    throw Error('Use a dedicated HTTPS origin and a fixed public path');
  return base;
}
export function portal({
  ledger,
  publicURL,
  services,
  defaults = {},
  site,
  phones = {},
  looks,
  processor = null,
  offers,
  assets,
  clock,
  edgeTenant,
  hosted,
}) {
  const base = validateSite(publicURL);
  const ssl = base.protocol === 'https:';
  const prefix = base.pathname;
  const previews = trialLooks(looks, {trial: ledger.trial, site, edgeTenant, prefix});
  if (
    site &&
    (!(hosted ? site.tenant === edgeTenant : ledger.profile(site.tenant)) ||
      !/^https:\/\//.test(site.phone) ||
      new URL(site.phone).origin !== base.origin ||
      new URL(site.phone).pathname !== '/voice/cloud/' ||
      site.phone !== base.origin + '/voice/cloud/' ||
      (site.key && !/^[0-9a-f]{64}$/.test(site.key)))
  )
    throw Error('Invalid site');
  // Return links are operator configuration, never browser input. An
  // ordinary installation always performs its own authorization on arrival.
  if (!phones || typeof phones !== 'object' || Array.isArray(phones)) throw Error('Invalid phone list');
  const phoneLinks = new Map(Object.entries(phones));
  for (const [tenant, value] of phoneLinks) {
    const url = typeof value === 'string' && URL.parse(value);
    if (
      !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tenant) ||
      !url ||
      url.protocol !== 'https:' ||
      !['/voice/', '/voice/cloud/'].includes(url.pathname) ||
      value !== url.origin + url.pathname ||
      tenant === site?.tenant
    )
      throw Error('Invalid phone link');
  }
  if (site) phoneLinks.set(site.tenant, site.phone);
  const files = new Map();
  if (assets) {
    const load = name => assets instanceof Map ? assets.get(name) : readFileSync(new URL(name, assets));
    const html = load('index.html').toString().replaceAll('%%BASE%%', prefix);
    files.set('', [html.replace('%%AREA%%', 'customer'), 'text/html; charset=utf-8']);
    files.set('admin/', [html.replace('%%AREA%%', 'admin'), 'text/html; charset=utf-8']);
    for (const [file, mime] of [
      ['portal.js', 'text/javascript; charset=utf-8'],
      ['portal.css', 'text/css; charset=utf-8'],
      ['wave.webp', 'image/webp'],
      ['brand.png', 'image/png'],
      ...(previews ? [['agent-avatar.svg', 'image/svg+xml']] : []),
    ])
      files.set(file, [load(file), mime]);
  }
  const auth = hosted?.auth ?? identities(ledger, {now: clock});
  const shop = hosted?.shop ?? orders(ledger, auth, {processor, base: publicURL, offers});
  const publicTariff = shop.offers.every(o => o.cents * usdCredits === o.credits * 100) ? apiTariff : null;
  if (!publicTariff && (hosted || ledger.tenants().some(a => a.tariff)))
    throw Error('API prices require the published USD to credit conversion');
  const config = {
    trial: ledger.trial,
    mode: shop.mode,
    offers: shop.offers,
    models,
    prices,
    feishu: Boolean(site?.key),
  };
  const account = a => ({
    ...view(ledger, a, !edgeTenant || edgeTenant === a.tenant ? services : []),
    meter: edgeTenant === a.tenant ? 'delivered' : undefined,
  });
  const admin = (actor, route, body) => {
    const {tenant} = body;
    if (route === 'overview')
      return {
        ...config,
        services,
        defaults,
        publicTariff,
        markup,
        edgeTenant,
        tenants: ledger.tenants().map(a => ({...a, ...account(a)})),
        counts: ledger.store.db
          .prepare(
            `SELECT
        (SELECT count(*) FROM billing_reviews WHERE decision IS NULL) reviews,
        (SELECT count(*) FROM topups WHERE status='pending') orders`
          )
          .get(),
      };
    if (route === 'orders') return shop.history(body);
    if (route === 'reviews') return ledger.reviews(body);
    if (['create', 'save'].includes(route) && body.tariff != null && body.tariff !== publicTariff)
      throw Error('价表与当前充值汇率不匹配');
    if (route === 'create') {
      const {token} = ledger.create(body);
      auth.log(actor, tenant, 'tenant.create');
      return {token};
    }
    if (!ledger.profile(tenant)) throw Error('租户不存在');
    switch (route) {
      case 'statement':
        return ledger.statement(tenant, filter(body));
      case 'audit':
        return {versions: ledger.audit(tenant), ...auth.events(tenant, body.before)};
      case 'users':
        return {users: auth.users(tenant)};
      case 'user':
        return auth.manage(actor, tenant, body);
      case 'save': {
        const a = ledger.update(body);
        if (!a.enabled) auth.suspend(tenant);
        auth.log(actor, tenant, 'tenant.save', String(a.revision));
        return {revision: a.revision};
      }
      case 'rotate': {
        const a = ledger.rotate(body);
        auth.log(actor, tenant, 'tenant.rotate', String(a.revision));
        return {token: a.token};
      }
      case 'adjust': {
        if (!Number.isSafeInteger(body.amount) || !body.note?.trim()) throw Error('请核对积分并填写调整原因');
        const posted = ledger.adjust(tenant, body.receipt, body.amount, body.note, actor) === 1;
        if (posted) auth.log(actor, tenant, 'wallet.adjust', body.receipt);
        return {posted};
      }
      case 'decision':
        if (!['approve', 'reject'].includes(body.action)) throw Error('请选择处理方式');
        return shop.decide(actor, body);
      case 'resolve': {
        const result = ledger.decide(tenant, body.id, body.decision, body.note, actor);
        if (result.posted) auth.log(actor, tenant, 'review.' + body.decision, body.id);
        return result;
      }
      case 'refresh':
        return shop.refresh(tenant, body.id);
      default:
        reject('无法识别该操作', 404);
    }
  };
  const customer = async (who, route, body) => {
    const tenant = who.tenant;
    switch (route) {
      case 'overview':
        return {
          ...config,
          account: account(await ledger.profile(tenant)),
          ...(hosted && tenant === edgeTenant ? {installations: hosted.installations} : {}),
          ...(phoneLinks.has(tenant) ? {phone: phoneLinks.get(tenant)} : {}),
          ...(previews && tenant === edgeTenant ? {looks: previews.list} : {}),
        };
      case 'statement':
        return customerStatement(ledger, tenant, body);
      case 'orders':
        return shop.history({...body, tenant});
      case 'order':
        return shop.checkout(who, body);
      case 'refresh':
        return shop.refresh(tenant, body.id);
      case 'cancel':
        return shop.decide(who.actor, {...body, action: 'cancel', tenant, reply: ''});
      default:
        reject('无法识别该操作', 404);
    }
  };
  async function handle(req, res) {
    res.setHeader(
      'content-security-policy',
      `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`
    );
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('permissions-policy', 'microphone=(), camera=(), geolocation=()');
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-robots-tag', 'noindex, nofollow');
    try {
      if (req.headers.host !== base.host || !req.url.startsWith(prefix)) return json(res, 404, {});
      const path = req.url.slice(prefix.length).split('?')[0];
      if (path.startsWith('api/preview/') && req.method === 'GET') {
        const session = await auth.session(cookie(req, (ssl ? '__Secure-' : '') + 'vv_customer'), false);
        const asset = previews?.images.get(path);
        if (!asset || !session || session.tenant !== edgeTenant) return json(res, 404, {});
        res.writeHead(200, {
          'content-type': asset.type,
          'content-length': asset.bytes.length,
          'cross-origin-resource-policy': 'same-origin',
        });
        return res.end(asset.bytes);
      }
      if (['GET', 'HEAD'].includes(req.method) && files.has(path)) {
        const [data, type] = files.get(path);
        res.writeHead(200, {'content-type': type});
        return res.end(req.method === 'GET' ? data : undefined);
      }
      if (req.method === 'POST' && path === 'stripe/webhook' && processor) {
        const raw = await bytes(req, 262144);
        try {
          await shop.webhook(raw, req.headers['stripe-signature']);
          return json(res, 200, {received: true});
        } catch (e) {
          return json(res, e.status === 400 ? 400 : 503, {received: false});
        }
      }
      const match = /^(api|control)\/([a-z-]+)$/.exec(path);
      if (!match || req.method !== 'POST') return json(res, 404, {});
      if (
        req.headers.origin !== base.origin ||
        req.headers['x-voice-client'] !== 'portal' ||
        req.headers['content-type'] !== 'application/json'
      )
        return json(res, 403, {error: '请从本站操作'});
      const staff = match[1] === 'control',
        route = match[2];
      const key = (ssl ? '__Secure-' : '') + (staff ? 'vv_staff' : 'vv_customer');
      const value = cookie(req, key);
      const writeCookie = (name, data, age) =>
        res.setHeader(
          'set-cookie',
          name +
            '=' +
            data +
            '; Path=' +
            prefix +
            match[1] +
            '/; HttpOnly; SameSite=Lax; Max-Age=' +
            age +
            (ssl ? '; Secure' : '')
        );
      const result = data => json(res, 200, data);
      const enter = async issued => {
        if (!issued) return result({waiting: true});
        await auth.logout(value);
        writeCookie(key, issued.value, issued.age);
        return result({ok: true});
      };
      let body;
      try {
        body = JSON.parse(await bytes(req, 16384));
      } catch {
        reject('无法读取请求');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) reject('请求无效');
      const who = await auth.session(value, staff);
      // Only a trusted reverse proxy can reach the loopback listener. It
      // overwrites the visitor address and forwards no browser Authorization.
      const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress).slice(0, 64);
      // Cookies are shared by tabs. A form opened before a different account
      // signed in must never debit, credit or log out the newly active account.
      // This tag only detects stale views. The cookie remains the sole authority.
      const viewId = who
        ? createHash('sha256')
            .update('view:' + value)
            .digest('base64url')
        : null;
      if (route === 'status') return result({who, viewId, feishu: config.feishu, mode: shop.mode});
      if (req.headers['x-voice-view'] && req.headers['x-voice-view'] !== viewId)
        return json(res, 401, {error: '登录状态已改变，请刷新后核对当前账号'});
      if (route === 'logout') {
        await auth.logout(value);
        writeCookie(key, '', 0);
        return result({ok: true});
      }
      if (['login', 'activate', 'pair', 'ticket', 'challenge', 'feishu'].includes(route))
        await auth.throttle('auth:' + ip, 30, 5);
      if (!staff && route === 'login') return await enter(await auth.login(body));
      if (!staff && route === 'activate') return await enter(await auth.activate(body.code, body.password));
      if (!staff && site?.key && route === 'challenge') return result({nonce: (await auth.grant('feishu')).value});
      if (!staff && site?.key && route === 'feishu') {
        if (!/^[a-f0-9]{64}$/.test(body.proof) || typeof body.proof !== 'string') reject('飞书登录未确认', 403);
        const expected = createHmac('sha256', site.key)
          .update(JSON.stringify(['vvoice-owner-v1', base.origin, body.nonce]))
          .digest();
        if (!timingSafeEqual(Buffer.from(body.proof, 'hex'), expected)) reject('登录请求不匹配', 403);
        return await enter(await auth.consume(body.nonce, 'feishu', false, site.tenant));
      }
      if (route === 'ticket') return await enter(await auth.consume(body.ticket, 'ticket', staff));
      const deviceKey = key + '_pending';
      const pairing = staff ? 'operator-pair' : 'customer-pair';
      if (route === 'pair') {
        const grant = await auth.grant(pairing);
        writeCookie(deviceKey, grant.value, 180);
        return result({code: grant.code, expires: grant.expires});
      }
      if (route === 'poll') return await enter(await auth.consume(cookie(req, deviceKey), pairing, staff));
      if (!who) return json(res, 401, {error: '登录已失效，请重新登录'});
      if (!staff && route === 'password') return await enter(await auth.change(value, body));
      await auth.throttle('actor:' + who.actor + ':' + who.tenant, 300, 1);
      if (route === 'order' || route === 'refresh') await auth.throttle('pay:' + who.actor, 24, 1);
      if (staff) {
        if (hosted) return result(await hosted.admin(who.actor, route, body,
          {config,services,defaults,publicTariff,markup,edgeTenant,account}));
        // Changes and their audit entries commit together. No DB transaction
        // spans a network call.
        const run = () => admin(who.actor, route, body);
        return result(route === 'refresh' ? await run() : ledger.store.transaction(run));
      }
      return result(await customer(who, route, body));
    } catch (error) {
      const safe = /^[\p{Script=Han}]/u.test(error.message);
      const status = [400, 401, 403, 404, 413, 429].includes(error.status) ? error.status : safe ? 400 : 503;
      if (hosted && status === 503)
        console.warn('Voice portal unavailable',/^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : 'INTERNAL');
      json(res, status, {error: safe ? error.message : '服务暂不可用，请刷新后核对订单状态'});
    }
  }
  return {handle, auth, shop};
}
