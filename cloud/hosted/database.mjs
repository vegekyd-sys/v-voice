// Server-only. Never fall back to POSTGRES_URL, a service_role key, or the
// installer account. The Supavisor transaction endpoint cannot keep session state.
import postgres from 'postgres';

export function connect(options, role) {
  const {host, ref, password, ca} = options;
  const principal = options.principal ?? role;
  if (
    !/^voice_(web|meter)$/.test(role) ||
    (role === 'voice_web' ? principal !== role : !/^voice_meter(?:_[a-z0-9_]{1,40})?$/.test(principal)) ||
    !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(host) ||
    !/^[a-z0-9]{20}$/.test(ref) ||
    !/^[a-z0-9_-]{32,128}$/i.test(password) ||
    !ca?.includes('BEGIN CERTIFICATE')
  )
    throw Error('Missing Voice database credentials');
  return database(
    {
      host,
      port: 6543,
      user: principal + '.' + ref,
      database: 'postgres',
      password,
      ssl: {ca, servername: host, rejectUnauthorized: true},
    },
    role
  );
}

export function database(connection, role) {
  const integer = (value) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw Error('Invalid credit amount');
    return n;
  };
  return postgres({
    ...connection,
    prepare: false,
    fetch_types: false,
    // Supavisor's transaction endpoint can lose pipelined replies. Keep
    // concurrency across connections, never multiplex a single socket.
    max_pipeline: 1,
    max: role === 'voice_meter' ? 3 : 2,
    connect_timeout: 5,
    query_timeout: 6,
    queue_timeout: 6,
    idle_timeout: role === 'voice_meter' ? 90 : 3,
    max_lifetime: 480,
    connection: {application_name: role},
    onnotice() {},
    types: {
      int8: {to: 20, from: [20], serialize: String, parse: integer},
      utc: {
        to: 1184,
        from: [1184],
        serialize: String,
        parse: (v) => new Date(v).toISOString().slice(0, 19).replace('T', ' '),
      },
    },
  });
}

export async function locked(sql, tenant) {
  const [row] = await sql`select * from voice_trial.tenants where tenant=${tenant} for update`;
  if (!row) throw Error('租户不存在');
  return row;
}
export async function event(sql, actor, tenant, action, reference = null) {
  await sql`insert into voice_trial.events(actor, tenant, action, reference)
    values(${actor},${tenant},${action},${reference})`;
}
export function page(rows, limit) {
  const more = rows.length > limit;
  return {rows: rows.slice(0, limit), next: more ? rows[limit - 1].seq : null};
}
export function paging({before = Number.MAX_SAFE_INTEGER, limit = 50}, max = 100) {
  if (!Number.isSafeInteger(before) || !Number.isInteger(limit) || limit < 1 || limit > max)
    throw Error('请检查分页');
  return {before, limit};
}
