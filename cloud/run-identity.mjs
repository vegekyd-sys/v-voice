// Workload Identity Federation for a non-Google relay. The only private key
// stays on that relay. The provider pins its public JWKS, issuer and subject.
// There are no Google service account keys or browser-visible Google tokens.
import {createPrivateKey, randomUUID, sign} from 'node:crypto';
import {readFileSync, lstatSync} from 'node:fs';

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const shortId = /^[a-zA-Z0-9_-]{1,96}$/;
const providerName =
  /^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
export function issuerConfig(path) {
  if (!path.startsWith('/')) throw Error('Expected an absolute identity path');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const key = config.key;
  if (!key?.startsWith('/')) throw Error('Expected a private identity key');
  const stat = lstatSync(key);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid())
    throw Error('Expected an owner-only identity key');
  return {...config, key: createPrivateKey(readFileSync(key))};
}
export function federation(config, origin, {fetchImpl = fetch, now = Date.now, observe = () => {}} = {}) {
  const {issuer, subject, kid, key, provider, invoker} = config;
  const uri = new URL(issuer);
  if (
    uri.protocol !== 'https:' ||
    uri.username ||
    uri.password ||
    uri.search ||
    uri.hash ||
    key.asymmetricKeyType !== 'rsa' ||
    !(key.asymmetricKeyDetails?.modulusLength >= 2048) ||
    !shortId.test(kid) ||
    !shortId.test(subject) ||
    !providerName.test(provider) ||
    !/^[a-z][a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(invoker) ||
    !/^https:\/\/[a-z0-9.-]+\.run\.app$/.test(origin)
  )
    throw Error('Invalid relay identity');
  let jwt,
    expires = 0,
    refreshing,
    timer,
    closed = false;
  async function post(url, body, bearer) {
    const result = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: {'content-type': 'application/json', ...(bearer ? {authorization: 'Bearer ' + bearer} : {})},
      body: JSON.stringify(body),
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw Error(
        'Voice identity exchange failed (' + (bearer ? 'invoker' : 'federation') + ' ' + result.status + ')'
      );
    }
    return result.json();
  }
  async function exchange() {
    const iat = Math.floor(now() / 1000);
    const data =
      b64({alg: 'RS256', typ: 'JWT', kid}) +
      '.' +
      b64({iss: issuer, sub: subject, aud: provider, iat, exp: iat + 180, jti: randomUUID()});
    const assertion = data + '.' + sign('RSA-SHA256', Buffer.from(data), key).toString('base64url');
    const access = await post('https://sts.googleapis.com/v1/token', {
      grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
      audience: provider,
      requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      subjectToken: assertion,
    });
    if (typeof access.access_token !== 'string' || !access.access_token)
      throw Error('No identity exchange token');
    const {token} = await post(
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + invoker + ':generateIdToken',
      {audience: origin, includeEmail: true},
      access.access_token
    );
    if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))
      throw Error('Invalid relay ID token');
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
    if (
      claims.aud !== origin ||
      claims.email !== invoker ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp * 1000 <= now() + 60000
    )
      throw Error('Wrong relay ID token');
    if (closed) return;
    jwt = token;
    expires = claims.exp * 1000;
    observe({event: 'identity.ready', ttl: Math.floor((expires - now()) / 1000)});
  }
  function refresh() {
    if (closed) return Promise.reject(Error('Identity closed'));
    if (refreshing) return refreshing;
    clearTimeout(timer);
    refreshing = exchange()
      .then(
        () => schedule(Math.max(30000, expires - now() - 600000)),
        (err) => {
          schedule(30000);
          observe({event: 'identity.retry'});
          throw err;
        }
      )
      .finally(() => (refreshing = null));
    return refreshing;
  }
  function schedule(ms) {
    if (!closed) timer = setTimeout(() => void refresh().catch(() => {}), ms).unref();
  }
  return {
    async ready() {
      if (!jwt || expires <= now() + 30000) await refresh();
    },
    current() {
      if (!jwt || expires <= now() + 15000) throw Error('Invoker temporarily unavailable');
      return jwt;
    },
    refresh,
    close() {
      closed = true;
      clearTimeout(timer);
      jwt = undefined;
    },
  };
}
