-- A dedicated *trial* database. No real-money orders, auth tokens, media or
-- transcripts. Never expose this schema through PostgREST or GraphQL.
create schema voice_trial;
revoke all on schema voice_trial from public;
create role voice_web nologin noinherit;
create role voice_meter nologin noinherit;
grant usage on schema voice_trial to voice_web, voice_meter;
alter default privileges in schema voice_trial revoke execute on functions from public;

create table voice_trial.tenants (
  tenant text primary key check (tenant ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'),
  digest text not null unique check (digest ~ '^[0-9a-f]{64}$'),
  profile jsonb not null check (profile->>'tenant' = tenant),
  revision integer not null check (revision > 0)
);
create table voice_trial.versions (
  tenant text not null references voice_trial.tenants, revision integer not null,
  action text not null, profile jsonb not null, created timestamptz not null default now(),
  primary key (tenant, revision)
);
create table voice_trial.entries (
  seq bigint generated always as identity unique,
  tenant text not null references voice_trial.tenants, id text not null, kind text not null,
  delta bigint not null check (delta between -9007199254740991 and 9007199254740991),
  detail jsonb not null, created timestamptz not null default now(),
  primary key (tenant,id)
);
create index entries_history on voice_trial.entries(tenant,seq desc);
create index entries_dates on voice_trial.entries(tenant,created);
create table voice_trial.pending (
  id uuid primary key, tenant text not null references voice_trial.tenants, kind text not null,
  reserved bigint not null check (reserved >= 0), detail jsonb not null, updated timestamptz not null default now()
);
create index pending_site on voice_trial.pending(tenant);
create table voice_trial.reviews (
  tenant text not null, entry text not null, reserved bigint not null check(reserved >= 0),
  decision text check (decision in ('waive','confirm')), operator text, note text, decided timestamptz,
  primary key(tenant,entry), foreign key(tenant,entry) references voice_trial.entries
);
create index open_reviews on voice_trial.reviews(tenant) where decision is null;
create table voice_trial.topups (
  seq bigint generated always as identity unique, id uuid primary key,
  tenant text not null references voice_trial.tenants, actor text not null, request uuid not null,
  method text not null check(method in ('application','simulation')), fingerprint text not null,
  status text not null check(status in ('pending','credited','cancelled','rejected')),
  pack text, credits integer not null check(credits between 1 and 1000000),
  cents integer not null, note text not null, reply text, operator text,
  created timestamptz not null default now(), changed timestamptz not null default now(),
  unique(tenant,request),
  check ((method='application' and pack is null and cents=0)
    or (method='simulation' and pack is not null and cents=credits and status='credited'))
);
create index topup_history on voice_trial.topups(tenant,seq desc);
create table voice_trial.users (
  login text primary key, tenant text not null references voice_trial.tenants,
  enabled boolean not null default true, salt text, verifier text, invitation text unique, expires bigint,
  created timestamptz not null default now(), changed timestamptz not null default now()
);
create index user_tenant on voice_trial.users(tenant);
create table voice_trial.sessions (
  secret text primary key, actor text not null, tenant text references voice_trial.tenants,
  auth text not null check(auth in ('operator','password','delegated','feishu')),
  expires bigint not null, check ((auth='operator')=(tenant is null))
);
create index sessions_actor on voice_trial.sessions(actor);
create index sessions_tenant on voice_trial.sessions(tenant);
create index sessions_expire on voice_trial.sessions(expires);
create table voice_trial.grants (
  secret text primary key, purpose text not null check(purpose in ('ticket','operator-pair','customer-pair','feishu')),
  code text unique, actor text, tenant text references voice_trial.tenants, expires bigint not null
);
create index grants_tenant on voice_trial.grants(tenant);
create index grants_expire on voice_trial.grants(expires);
create table voice_trial.throttle (bucket text primary key, count integer not null, expires bigint not null);
create index throttle_expire on voice_trial.throttle(expires);
create table voice_trial.events (
  seq bigint generated always as identity primary key, actor text not null,
  tenant text references voice_trial.tenants, action text not null, reference text,
  created timestamptz not null default now()
);
create index events_history on voice_trial.events(tenant,seq desc);

-- Only a migration operator can bind a database login to a particular installation.
-- Web and meter credentials are provisioned separately, never in migrations.
create table voice_trial.sites (
  principal name primary key, tenant text not null unique references voice_trial.tenants
);
alter table voice_trial.sites enable row level security;
do $$
declare t text;
begin
  foreach t in array array['tenants','versions','entries','reviews','topups','users','sessions','grants','throttle','events','pending'] loop
    execute format('alter table voice_trial.%I enable row level security',t);
    execute format('create policy web_only on voice_trial.%I to voice_web using (true) with check (true)',t);
    execute format('grant select on voice_trial.%I to voice_web',t);
  end loop;
end $$;
grant insert,update on voice_trial.tenants,voice_trial.reviews,voice_trial.topups,voice_trial.users to voice_web;
grant insert on voice_trial.versions,voice_trial.entries,voice_trial.events to voice_web;
grant insert,delete on voice_trial.sessions,voice_trial.grants to voice_web;
grant insert,update,delete on voice_trial.throttle to voice_web;
grant usage on all sequences in schema voice_trial to voice_web;

-- Fixed units throughout. Every balance-affecting writer locks the same tenant
-- first. A new statement after FOR UPDATE sees the winning transaction.
create view voice_trial.wallets with (security_invoker=true) as
select t.*,
  coalesce((select sum(e.delta) from voice_trial.entries e where e.tenant=t.tenant),0)::bigint balance,
  coalesce((select sum(r.reserved) from voice_trial.reviews r where r.tenant=t.tenant and r.decision is null),0)::bigint review_hold,
  coalesce((select sum(p.reserved) from voice_trial.pending p where p.tenant=t.tenant),0)::bigint pending_hold,
  (select count(*) from voice_trial.pending p where p.tenant=t.tenant and p.kind<>'images') active
from voice_trial.tenants t;
grant select on voice_trial.wallets to voice_web;
-- One transaction per admission, checkpoint or final receipt. The meter has
-- EXECUTE only. It can never select another tenant or modify login or top-up
-- data. The connection authenticates as the mapped role (not SET ROLE).
create function voice_trial.meter(
  op text, site text, job uuid default null, model text default null,
  snapshot jsonb default null, outcome text default null, proof text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  w record;
  p voice_trial.pending;
  available bigint;
  charge bigint;
  covered bigint;
  uncertain boolean;
  final jsonb;
  result jsonb;
  key text := 'call/' || job;
begin
  if not exists (select from voice_trial.sites s where s.principal=session_user and s.tenant=site) then
    raise exception 'Unknown installation' using errcode='42501';
  end if;
  if op='pending' then
    return (select coalesce(jsonb_agg(id),'[]') from voice_trial.pending where tenant=site);
  end if;
  if op <> 'catalog' then
    perform 1 from voice_trial.tenants t where t.tenant=site for update;
  end if;
  select * into strict w from voice_trial.wallets t where t.tenant=site;
  available := w.balance - w.review_hold - w.pending_hold;
  result := jsonb_build_object('digest',w.digest,'revision',w.revision,'profile',w.profile,'available',available);
  if op='catalog' then return result; end if;
  if job is null then raise exception 'Missing call'; end if;
  if op='open' then
    if not (w.profile->>'enabled')::boolean or w.digest is distinct from proof
      or not (w.profile->'models' ? model) or model='reactions'
      or w.revision is distinct from (snapshot->>'revision')::int
      or (model<>'images' and w.active >= (w.profile->>'concurrency')::int)
      or (model='images' and (select count(*) from voice_trial.pending where tenant=site and kind='images') >= 8)
      or exists (select from voice_trial.entries where tenant=site and id=key) then
      raise exception 'Call not permitted';
    end if;
    charge := case when model='images' then ceil((w.profile->'rates'->>'images')::numeric * 2)::bigint else 0 end;
    if charge is null or available < greatest(1,charge) then raise exception 'Insufficient funds'; end if;
    insert into voice_trial.pending(id,tenant,kind,reserved,detail) values(job,site,model,charge,snapshot);
    return result;
  end if;
  select * into p from voice_trial.pending where tenant=site and id=job;
  if not found then
    if op in ('settle','recover') then
      select detail into strict final from voice_trial.entries where tenant=site and id=key;
      return final;
    end if;
    raise exception 'No pending call';
  end if;
  if op='recover' then
    snapshot := p.detail;
    outcome := 'interrupted';
  end if;
  if snapshot->>'started' is distinct from p.detail->>'started'
    or snapshot->'rates' is distinct from p.detail->'rates'
    or snapshot->>'revision' is distinct from p.detail->>'revision'
    or snapshot->>'tariff' is distinct from p.detail->>'tariff'
    or snapshot->>'route' is distinct from p.detail->>'route'
    or snapshot->>'trial' is distinct from 'true' or snapshot->>'markup' is distinct from '2'
    or snapshot->>'cost' is null or (snapshot->>'cost')::bigint not between 0 and 4503599627370495 then
    raise exception 'Invalid usage snapshot';
  end if;
  charge := (snapshot->>'cost')::bigint * 2;
  available := greatest(0,available + p.reserved);
  covered := least(charge,available);
  if op='checkpoint' then
    update voice_trial.pending set reserved=covered, detail=snapshot, updated=now() where id=job;
    return result || jsonb_build_object('funded',available>charge);
  end if;
  if op not in ('settle','recover') or outcome is null or outcome not in
    ('complete','revoked','balance','failed','interrupted','provider-error','accounting','setup-failed') then
    raise exception 'Invalid disposition';
  end if;
  uncertain := coalesce((snapshot->>'unconfirmed')::int,0)>0 or coalesce(jsonb_array_length(snapshot->'missing'),0)>0
    or coalesce((snapshot->'usage'->>'ttsFailed')::int,0)>0 or outcome='interrupted'
    or (charge>0 and outcome in ('provider-error','accounting','setup-failed'));
  final := snapshot || jsonb_build_object('status',outcome, 'shortfall',charge-covered,
    'deferred',case when uncertain then covered else 0 end);
  insert into voice_trial.entries(tenant,id,kind,delta,detail)
    values(site,key,p.kind,case when uncertain then 0 else -covered end,final);
  if uncertain or covered<charge then
    insert into voice_trial.reviews(tenant,entry,reserved) values(site,key,case when uncertain then covered else 0 end);
  end if;
  delete from voice_trial.pending where id=job;
  return final;
end $$;
revoke all on function voice_trial.meter from public;
grant execute on function voice_trial.meter to voice_meter;
