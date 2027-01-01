-- Allow the installation to verify a specific receipt after acknowledgement.
-- No listing, actor identifiers, order data or other tenant visibility.
create function voice_trial.call_receipt(site text, job uuid)
returns table (id text, delta bigint, detail jsonb, held bigint)
language sql stable security definer set search_path = '' as $$
  select e.id,e.delta,e.detail,w.review_hold+w.pending_hold
  from voice_trial.entries e
  join voice_trial.sites s on e.tenant=s.tenant and s.principal=session_user
  join voice_trial.wallets w on w.tenant=s.tenant
  where e.tenant=site and e.id='call/'||job and e.detail->>'meter'='delivered';
$$;
revoke all on function voice_trial.call_receipt from public;
grant execute on function voice_trial.call_receipt to voice_meter;
