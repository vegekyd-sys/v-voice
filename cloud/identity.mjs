// The billing account is independent of the phone identity. A browser session
// never authorizes a call, Gateway tool, change of tenant or operator access.
import {createHash, randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';

const kdf = promisify(scrypt);
const token = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value);
const loginName = name =>
  typeof name === 'string' && /^[a-z0-9][a-z0-9._@+-]{2,95}$/i.test(name.trim())
    ? name.trim().toLowerCase()
    : null;
const minute = 60000;
const passwordOk = p =>
  typeof p === 'string' && Array.from(p).length >= 12 && Buffer.byteLength(p) <= 256 && p.trim().length >= 10;
const invalid = () => Error('账号或密码不正确，或当前账号已停用');
const expired = () => Error('凭据已过期或已使用，请重新申请');
const slow = () => Object.assign(Error('操作过于频繁，请稍后重试'), {status: 429});
const hashPassword = async (password, salt) =>
  kdf(password, salt, 32, {N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024});

export const credentials = {token, digest, valid, loginName, passwordOk, hashPassword, invalid, expired, slow};

export function identities(ledger, {now = Date.now} = {}) {
  const {db, transaction} = ledger.store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_users(
      login TEXT PRIMARY KEY, tenant TEXT NOT NULL, enabled INTEGER NOT NULL, salt TEXT, verifier TEXT,
      invitation TEXT UNIQUE, expires INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP, changed TEXT DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE TABLE IF NOT EXISTS portal_sessions(
      secret TEXT PRIMARY KEY, actor TEXT NOT NULL, tenant TEXT, auth TEXT NOT NULL,
      expires INTEGER NOT NULL, created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS portal_user_sessions ON portal_sessions(actor);
    CREATE TABLE IF NOT EXISTS portal_grants(
      secret TEXT PRIMARY KEY, purpose TEXT NOT NULL, code TEXT UNIQUE, actor TEXT, tenant TEXT,
      expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS portal_throttle(
      bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS portal_events(
      seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, tenant TEXT, action TEXT NOT NULL,
      reference TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
  `);
  const log = (actor, tenant, action, ref = null) =>
    db
      .prepare('INSERT INTO portal_events(actor,tenant,action,reference) VALUES(?,?,?,?)')
      .run(actor, tenant, action, ref);
  function events(tenant, before = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(before)) throw Error('无效的分页');
    const rows = db
      .prepare(`SELECT * FROM portal_events WHERE tenant=? AND seq<? ORDER BY seq DESC LIMIT 51`)
      .all(tenant, before);
    const next = rows.length > 50 ? rows[49].seq : null;
    return {rows: rows.slice(0, 50), next};
  }
  const user = login => db.prepare('SELECT * FROM portal_users WHERE login=?').get(login);
  const findSession = secret =>
    db.prepare('SELECT * FROM portal_sessions WHERE secret=? AND expires>?').get(secret, now());
  const revoke = login => db.prepare('DELETE FROM portal_sessions WHERE actor=?').run(login);
  const enabled = t => Boolean(t && ledger.profile(t)?.enabled);
  let nextCleanup = 0,
    active = 0;
  function cleanup() {
    if (now() < nextCleanup) return;
    nextCleanup = now() + minute;
    for (const name of ['portal_grants', 'portal_sessions', 'portal_throttle'])
      db.prepare('DELETE FROM ' + name + ' WHERE expires<=?').run(now());
    db.prepare('UPDATE portal_users SET invitation=NULL,expires=NULL WHERE expires<=?').run(now());
  }
  function throttle(bucket, limit, minutes = 5) {
    cleanup();
    const n = db
      .prepare(
        `INSERT INTO portal_throttle VALUES(?,1,?)
      ON CONFLICT(bucket) DO UPDATE SET count=CASE WHEN expires<=? THEN 1 ELSE count+1 END,
        expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING count`
      )
      .get(digest(bucket), now() + minutes * minute, now(), now()).count;
    if (n > limit) throw slow();
  }
  function issue(actor, tenant, auth) {
    if (!actor || (!tenant && auth !== 'operator') || (tenant && !enabled(tenant))) throw expired();
    const value = token(),
      age = auth === 'operator' ? 2 * 3600 : auth === 'password' ? 7 * 86400 : 8 * 3600;
    db.prepare('INSERT INTO portal_sessions VALUES(?,?,?,?,?,?)').run(
      digest(value),
      actor,
      tenant,
      auth,
      now() + age * 1000,
      now()
    );
    log(actor, tenant, 'login.' + auth);
    return {value, age};
  }
  function session(value, staff = false) {
    const s = valid(value) && findSession(digest(value));
    if (!s || (s.auth === 'operator') !== staff) return null;
    if (!staff && (!enabled(s.tenant) || (s.auth === 'password' && !user(s.actor)?.enabled))) return null;
    return {actor: s.actor, tenant: s.tenant, auth: s.auth, expires: s.expires};
  }
  function logout(value) {
    if (!valid(value)) return;
    const s = findSession(digest(value));
    if (s) log(s.actor, s.tenant, 'logout');
    db.prepare('DELETE FROM portal_sessions WHERE secret=?').run(digest(value));
  }
  function users(tenant) {
    return db
      .prepare(
        `SELECT login,enabled,created,changed,verifier IS NOT NULL AS active,
      CASE WHEN invitation IS NOT NULL AND expires>? THEN expires ELSE NULL END AS invitedUntil
      FROM portal_users WHERE tenant=? ORDER BY login`
      )
      .all(now(), tenant);
  }
  function manage(actor, tenant, {login, action}) {
    const name = loginName(login);
    if (!name || !ledger.profile(tenant)) throw Error('请填写有效账号，使用 3 至 96 位英文、数字或邮箱');
    return transaction(() => {
      const existing = user(name);
      if (action === 'invite') {
        if (existing) throw Error('账号已存在，请为原账号重设密码');
        db.prepare('INSERT INTO portal_users(login,tenant,enabled) VALUES(?,?,1)').run(name, tenant);
      } else if (!existing || existing.tenant !== tenant || !['reset', 'disable', 'enable'].includes(action))
        throw Error('无法修改该账号');
      log(actor, tenant, 'account.' + action, name);
      if (action === 'disable' || action === 'enable') {
        db.prepare(
          'UPDATE portal_users SET enabled=?,invitation=NULL,expires=NULL,changed=CURRENT_TIMESTAMP WHERE login=?'
        ).run(action === 'enable' ? 1 : 0, name);
        revoke(name);
        return {};
      }
      if (existing && !existing.enabled) throw Error('请先启用账号');
      const code = token(),
        expires = now() + 24 * 60 * minute;
      db.prepare(
        `UPDATE portal_users SET invitation=?,expires=?,salt=NULL,verifier=NULL,
        changed=CURRENT_TIMESTAMP WHERE login=?`
      ).run(digest(code), expires, name);
      revoke(name);
      return {code, expires};
    });
  }
  async function derive(password, salt) {
    if (active >= 3) throw slow();
    active++;
    try {
      return await hashPassword(password, salt);
    } finally {
      active--;
    }
  }
  async function activate(code, password) {
    if (!valid(code)) throw expired();
    if (!passwordOk(password)) throw Error('请使用至少 12 个字符的密码，最长 256 字节');
    const query = db.prepare('SELECT * FROM portal_users WHERE enabled=1 AND invitation=? AND expires>?');
    const row = query.get(digest(code), now());
    if (!row || !enabled(row.tenant)) throw expired();
    const salt = token(),
      verifier = (await derive(password, salt)).toString('hex');
    return transaction(() => {
      if (!query.get(digest(code), now())) throw expired();
      db.prepare(
        `UPDATE portal_users SET invitation=NULL,expires=NULL,salt=?,verifier=?,
        changed=CURRENT_TIMESTAMP WHERE login=?`
      ).run(salt, verifier, row.login);
      revoke(row.login);
      log(row.login, row.tenant, 'account.activated');
      return issue(row.login, row.tenant, 'password');
    });
  }
  async function login(input) {
    const name = loginName(input.login),
      pass = input.password;
    if (!name || typeof pass !== 'string' || Buffer.byteLength(pass) > 256) throw invalid();
    throttle('login:' + name, 12, 10);
    const row = user(name);
    const computed = await derive(pass, row?.salt || token());
    if (!row?.enabled || !row.verifier || !timingSafeEqual(computed, Buffer.from(row.verifier, 'hex')))
      throw invalid();
    return transaction(() => {
      const latest = user(name);
      if (!latest?.enabled || latest.verifier !== row.verifier || !enabled(row.tenant)) throw invalid();
      db.prepare('DELETE FROM portal_throttle WHERE bucket=?').run(digest('login:' + name));
      return issue(name, row.tenant, 'password');
    });
  }
  async function change(value, {password, next}) {
    const s = session(value);
    if (s?.auth !== 'password' || !passwordOk(password) || !passwordOk(next) || next === password)
      throw Error('请输入当前密码和不同的新密码，至少 12 个字符');
    throttle('change:' + s.actor, 8, 10);
    const row = user(s.actor);
    const computed = await derive(password, row.salt);
    if (!timingSafeEqual(computed, Buffer.from(row.verifier, 'hex'))) throw invalid();
    const salt = token(),
      verifier = (await derive(next, salt)).toString('hex');
    return transaction(() => {
      if (!session(value) || user(s.actor)?.verifier !== row.verifier) throw expired();
      db.prepare(`UPDATE portal_users SET verifier=?,salt=?,changed=CURRENT_TIMESTAMP WHERE login=?`).run(
        verifier,
        salt,
        s.actor
      );
      revoke(s.actor);
      log(s.actor, s.tenant, 'account.password');
      return issue(s.actor, s.tenant, 'password');
    });
  }
  // Login tickets are issued only by the local operator command. For in-app
  // approval the short code identifies a pending browser, never a session.
  function grant(purpose, actor = null, tenant = null) {
    cleanup();
    const value = token(),
      code = purpose.endsWith('-pair') ? randomBytes(6).toString('hex').toUpperCase() : null;
    const expires = now() + 3 * minute;
    db.prepare('INSERT INTO portal_grants VALUES(?,?,?,?,?,?)').run(
      digest(value),
      purpose,
      code,
      actor,
      tenant,
      expires
    );
    return {value, code, expires};
  }
  function approve(code, actor, tenant = null) {
    if (!/^[A-F0-9]{12}$/.test(code) || !actor || (tenant && !enabled(tenant))) throw expired();
    if (
      !db
        .prepare(
          `UPDATE portal_grants SET actor=?,tenant=? WHERE purpose=?
      AND code=? AND actor IS NULL AND expires>?`
        )
        .run(actor, tenant, tenant ? 'customer-pair' : 'operator-pair', code, now()).changes
    )
      throw expired();
    log(actor, tenant, 'device.approved');
  }
  function consume(value, purpose, staff, feishuTenant = null) {
    if (!valid(value)) throw expired();
    return transaction(() => {
      const row = db
        .prepare('SELECT * FROM portal_grants WHERE secret=? AND purpose=? AND expires>?')
        .get(digest(value), purpose, now());
      if (!row) throw expired();
      if (purpose.endsWith('-pair') && !row.actor) return null;
      const tenant = purpose === 'feishu' ? feishuTenant : row.tenant;
      if (staff !== !tenant || (purpose === 'feishu' && !tenant)) throw expired();
      db.prepare('DELETE FROM portal_grants WHERE secret=?').run(digest(value));
      return issue(
        purpose === 'feishu' ? '@feishu-owner' : row.actor,
        tenant,
        staff ? 'operator' : purpose === 'feishu' ? 'feishu' : 'delegated'
      );
    });
  }
  function suspend(tenant) {
    db.prepare('DELETE FROM portal_sessions WHERE tenant=?').run(tenant);
    db.prepare('DELETE FROM portal_grants WHERE tenant=?').run(tenant);
  }
  return {
    session,
    logout,
    manage,
    users,
    activate,
    login,
    change,
    grant,
    approve,
    consume,
    throttle,
    log,
    events,
    suspend,
  };
}
