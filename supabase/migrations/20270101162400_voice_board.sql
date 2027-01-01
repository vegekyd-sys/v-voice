-- A phone can request illustrations while it occupies the last call slot.
-- Keep the original view shape, RPC signature, site check and privileges.
create or replace view voice_trial.wallets with (security_invoker=true) as
select t.*,
  coalesce((select sum(e.delta) from voice_trial.entries e where e.tenant=t.tenant),0)::bigint balance,
  coalesce((select sum(r.reserved) from voice_trial.reviews r where r.tenant=t.tenant and r.decision is null),0)::bigint review_hold,
  coalesce((select sum(p.reserved) from voice_trial.pending p where p.tenant=t.tenant),0)::bigint pending_hold,
  (select count(*) from voice_trial.pending p where p.tenant=t.tenant and p.kind not in ('images','deepseek-images','board','summary')) active
from voice_trial.tenants t;
grant select on voice_trial.wallets to voice_web;
-- One transaction per admission, checkpoint or final receipt. The meter has
-- EXECUTE only. It can never select another tenant or modify login or top-up
-- data. The connection authenticates as the mapped role (not SET ROLE).
create or replace function voice_trial.meter(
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
      or (model not in ('images','deepseek-images','board','summary') and w.active >= (w.profile->>'concurrency')::int)
      or (model in ('images','deepseek-images','board','summary') and (select count(*) from voice_trial.pending
        where tenant=site and kind in ('images','deepseek-images','board','summary')) >= 8)
      or exists (select from voice_trial.entries where tenant=site and id=key) then
      raise exception 'Call not permitted';
    end if;
    charge := case
      when model='images' then ceil((w.profile->'rates'->>'images')::numeric)::bigint * 2
      when model='deepseek-images' then ceil((w.profile->'rates'->>'imageSearch')::numeric)::bigint * 2
      else 0 end;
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
