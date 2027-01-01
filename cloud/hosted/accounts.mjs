// Device codes identify a waiting browser. Only an offline operator can bind
// one to an account. Browser sessions and invites are stored by digest.
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {credentials} from '../identity.mjs';
import {event, locked} from './database.mjs';

const {token, digest, valid, loginName, passwordOk, hashPassword, invalid, expired, slow} = credentials;
const minute = 60_000;
let deriving = 0;
async function derive(pass, salt) {
  if (deriving >= 3) throw slow();
  deriving++;
  try {
    return await hashPassword(pass, salt);
  } finally {
    deriving--;
  }
}
async function enabled(tx, tenant) {
  if (!(await locked(tx, tenant)).profile.enabled) throw expired();
}
async function issue(tx, actor, tenant, auth) {
  if (!actor || (auth === 'operator') !== (tenant === null)) throw expired();
  const age = auth === 'operator' ? 7200 : auth === 'password' ? 604800 : 28800;
  const value = token();
  await tx`insert into voice_trial.sessions(secret,actor,tenant,auth,expires)
    values(${digest(value)},${actor},${tenant},${auth},${Date.now() + age * 1000})`;
  await event(tx, actor, tenant, 'login.' + auth);
  return {value, age};
}
export async function manage(tx, actor, tenant, {login, action}) {
  const name = loginName(login);
  if (!name) throw Error('请填写有效账号，使用 3 至 96 位英文、数字或邮箱');
  if (action === 'invite') {
    const created = await tx`insert into voice_trial.users(login,tenant) values(${name},${tenant})
      on conflict do nothing returning login`;
    if (!created.length) throw Error('账号已存在，请为原账号重设密码');
  } else if (!['disable', 'enable', 'reset'].includes(action)) throw Error('无法修改该账号');
  const [row] =
    await tx`select enabled from voice_trial.users where login=${name} and tenant=${tenant} for update`;
  if (!row) throw Error('无法修改该账号');
  await event(tx, actor, tenant, 'account.' + action, name);
  await tx`delete from voice_trial.sessions where actor=${name} and tenant=${tenant}`;
  if (action === 'disable' || action === 'enable') {
    await tx`update voice_trial.users set enabled=${action === 'enable'},invitation=null,expires=null,changed=now()
      where login=${name}`;
    return {};
  }
  if (!row.enabled) throw Error('请先启用账号');
  const code = token(),
    expires = Date.now() + 1440 * minute;
  await tx`update voice_trial.users set invitation=${digest(code)},expires=${expires},
    salt=null,verifier=null,changed=now() where login=${name}`;
  return {code, expires};
}

export function accounts(sql) {
  let nextCleanup = 0;
  async function cleanup() {
    const now = Date.now();
    if (now < nextCleanup) return;
    nextCleanup = now + minute;
    await sql`with expired as (delete from voice_trial.sessions where expires<=${now}),
        grants as (delete from voice_trial.grants where expires<=${now}),
        buckets as (delete from voice_trial.throttle where expires<=${now})
      update voice_trial.users set invitation=null,expires=null where expires<=${now}`;
  }
  async function throttle(bucket, limit, minutes = 5) {
    await cleanup();
    const now = Date.now();
    const [row] =
      await sql`insert into voice_trial.throttle as b values(${digest(bucket)},1,${now + minutes * minute})
      on conflict(bucket) do update set count=case when b.expires<=${now} then 1 else b.count+1 end,
      expires=case when b.expires<=${now} then excluded.expires else b.expires end returning count`;
    if (row.count > limit) throw slow();
  }
  async function session(value, staff = false, conn = sql) {
    if (!valid(value)) return null;
    const [s] = await conn`select s.actor,s.tenant,s.auth,s.expires from voice_trial.sessions s
      left join voice_trial.tenants t on t.tenant=s.tenant
      left join voice_trial.users u on u.login=s.actor and u.tenant=s.tenant
      where s.secret=${digest(value)} and s.expires>${Date.now()} and (s.auth='operator')=${staff}
        and (s.auth='operator' or ((t.profile->>'enabled')::boolean and (s.auth<>'password' or u.enabled)))`;
    return s ?? null;
  }
  async function logout(value) {
    if (!valid(value)) return;
    await sql`with revoked as (delete from voice_trial.sessions where secret=${digest(value)} returning actor,tenant)
      insert into voice_trial.events(actor,tenant,action) select actor,tenant,'logout' from revoked`;
  }
  async function grant(purpose, actor = null, tenant = null) {
    if (purpose === 'ticket' && !actor) throw expired();
    const value = token(),
      code = purpose.endsWith('-pair') ? randomBytes(6).toString('hex').toUpperCase() : null;
    const expires = Date.now() + 3 * minute;
    await sql`insert into voice_trial.grants(secret,purpose,code,actor,tenant,expires)
      values(${digest(value)},${purpose},${code},${actor},${tenant},${expires})`;
    return {value, code, expires};
  }
  async function consume(value, purpose, staff, feishuTenant = null) {
    if (!valid(value)) throw expired();
    return sql.begin(async (tx) => {
      const key = digest(value);
      const [g] = await tx`select actor,tenant from voice_trial.grants
        where secret=${key} and purpose=${purpose} and expires>${Date.now()}`;
      if (!g) throw expired();
      if (purpose.endsWith('-pair') && !g.actor) return null;
      const site = purpose === 'feishu',
        tenant = site ? feishuTenant : g.tenant;
      if (staff !== !tenant || (site && !tenant)) throw expired();
      if (tenant) await enabled(tx, tenant);
      const used = await tx`delete from voice_trial.grants where secret=${key} and purpose=${purpose}
        and expires>${Date.now()} returning secret`;
      if (!used.length) throw expired();
      return issue(
        tx,
        site ? '@feishu-owner' : g.actor,
        tenant,
        staff ? 'operator' : site ? 'feishu' : 'delegated'
      );
    });
  }
  async function activate(code, password) {
    if (!valid(code)) throw expired();
    if (!passwordOk(password)) throw Error('请使用至少 12 个字符的密码，最长 256 字节');
    const key = digest(code);
    const [row] = await sql`select login,tenant from voice_trial.users where enabled and invitation=${key}
      and expires>${Date.now()}`;
    if (!row) throw expired();
    const salt = token(),
      verifier = (await derive(password, salt)).toString('hex');
    return sql.begin(async (tx) => {
      await enabled(tx, row.tenant);
      const changed =
        await tx`update voice_trial.users set invitation=null,expires=null,salt=${salt},verifier=${verifier},changed=now()
        where enabled and invitation=${key} and expires>${Date.now()} returning login`;
      if (!changed.length) throw expired();
      await tx`delete from voice_trial.sessions where actor=${row.login}`;
      await event(tx, row.login, row.tenant, 'account.activated');
      return issue(tx, row.login, row.tenant, 'password');
    });
  }
  async function verify(name, password) {
    if (!name || typeof password !== 'string' || Buffer.byteLength(password) > 256) throw invalid();
    await throttle('login:' + name, 12, 10);
    const [row] = await sql`select tenant,salt,verifier,enabled from voice_trial.users where login=${name}`;
    const computed = await derive(password, row?.salt || token());
    if (!row?.enabled || !row.verifier || !timingSafeEqual(computed, Buffer.from(row.verifier, 'hex')))
      throw invalid();
    return row;
  }
  async function login({login, password}) {
    const name = loginName(login),
      row = await verify(name, password);
    return sql.begin(async (tx) => {
      await enabled(tx, row.tenant);
      const [user] =
        await tx`select verifier from voice_trial.users where enabled and login=${name} for update`;
      if (user?.verifier !== row.verifier) throw invalid();
      await tx`delete from voice_trial.throttle where bucket=${digest('login:' + name)}`;
      return issue(tx, name, row.tenant, 'password');
    });
  }
  async function change(value, {password, next}) {
    const s = await session(value);
    if (s?.auth !== 'password' || !passwordOk(password) || !passwordOk(next) || next === password)
      throw Error('请输入当前密码和不同的新密码，至少 12 个字符');
    const row = await verify(s.actor, password);
    const salt = token(),
      verifier = (await derive(next, salt)).toString('hex');
    return sql.begin(async (tx) => {
      await enabled(tx, s.tenant);
      if (!(await session(value, false, tx))) throw expired();
      const changed = await tx`update voice_trial.users set verifier=${verifier},salt=${salt},changed=now()
        where enabled and login=${s.actor} and verifier=${row.verifier} returning login`;
      if (!changed.length) throw expired();
      await tx`delete from voice_trial.sessions where actor=${s.actor}`;
      await event(tx, s.actor, s.tenant, 'account.password');
      return issue(tx, s.actor, s.tenant, 'password');
    });
  }
  return {session, logout, grant, consume, activate, change, login, throttle};
}
