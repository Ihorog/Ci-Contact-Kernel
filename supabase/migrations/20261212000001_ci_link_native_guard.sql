-- Optional challenge-only ingress. No self-registration or execution privileges.
-- The operator provisions a binding for one authenticated client session.
create table public.ci_link_native_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null,
  session_id uuid not null,
  binding jsonb not null check ((binding->>'permission' = 'challenge-only') is true),
  valid_until timestamptz not null,
  state jsonb not null default '{}'::jsonb,
  primary key (user_id, client_id, session_id)
);
alter table public.ci_link_native_sessions enable row level security;
revoke all on public.ci_link_native_sessions from public, anon, authenticated, service_role;
grant select, update(state) on public.ci_link_native_sessions to service_role;

create function public.ci_link_native_guard_v1(
  p_user uuid, p_client uuid, p_session uuid, p_exp bigint,
  p_action text, p_previous jsonb, p_next jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  item public.ci_link_native_sessions%rowtype;
  snapshot jsonb;
  deadline timestamptz;
  instant timestamptz;
begin
  select * into item from public.ci_link_native_sessions
    where user_id=p_user and client_id=p_client and session_id=p_session for update;
  if not found or p_exp is null or item.binding->>'validUntil' is null then return null; end if;
  instant := clock_timestamp();
  deadline := least(item.valid_until, (item.binding->>'validUntil')::timestamptz, to_timestamp(p_exp));
  if deadline <= instant then return null; end if;
  snapshot := item.state || jsonb_build_object('binding',item.binding);
  if p_action='read' then return snapshot; end if;
  if p_previous is distinct from snapshot or item.state ? 'candidate'
     or jsonb_typeof(p_next) is distinct from 'object' then return null; end if;

  if p_action='challenge' then
    if (p_next->>'hash' ~ '^[a-f0-9]{64}$' and p_next->>'until' ~ '^[0-9]{13}$') is not true
       or to_timestamp((p_next->>'until')::bigint / 1000.0) <= instant
       or to_timestamp((p_next->>'until')::bigint / 1000.0) > least(deadline, instant + interval '55 seconds')
       then return null; end if;
    item.state := jsonb_build_object('pending',p_next);
  elsif p_action='response' then
    if (item.state#>>'{pending,hash}' = p_next->>'proofHash'
        and to_timestamp((item.state#>>'{pending,until}')::bigint / 1000.0) > instant
        and jsonb_typeof(p_next->'candidate')='object'
        and p_next->>'signature' ~ '^[A-Za-z0-9_-]{86}$') is not true then return null; end if;
    item.state := jsonb_build_object('candidate',p_next->'candidate','proofHash',p_next->'proofHash',
                                    'signature',p_next->'signature');
  else
    return null;
  end if;
  update public.ci_link_native_sessions set state=item.state
    where user_id=p_user and client_id=p_client and session_id=p_session;
  return item.state || jsonb_build_object('binding',item.binding);
end
$$;
revoke all on function public.ci_link_native_guard_v1(uuid,uuid,uuid,bigint,text,jsonb,jsonb)
  from public, anon, authenticated;
grant execute on function public.ci_link_native_guard_v1(uuid,uuid,uuid,bigint,text,jsonb,jsonb)
  to service_role;
