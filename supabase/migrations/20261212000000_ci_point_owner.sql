-- Only the verified-user Edge handler may call this transition.
create table public.ci_point_operations (
  owner_id uuid not null references auth.users(id) on delete cascade,
  operation_id text not null,
  intent text not null,
  task jsonb not null,
  approved_at timestamptz,
  primary key (owner_id, operation_id)
);
alter table public.ci_point_operations enable row level security;
revoke all on public.ci_point_operations from public, anon, authenticated;
grant select, insert, update on public.ci_point_operations to service_role;

-- A memory operation is complete only after the owner's record can be read back.
create table public.ci_point_memory (
  owner_id uuid not null,
  operation_id text not null,
  note text not null,
  recorded_at timestamptz not null default now(),
  primary key (owner_id, operation_id),
  foreign key (owner_id, operation_id) references public.ci_point_operations on delete cascade
);
alter table public.ci_point_memory enable row level security;
revoke all on public.ci_point_memory from public, anon, authenticated;
grant select, insert on public.ci_point_memory to service_role;

create function public.ci_point_transition(
  p_owner uuid, p_operation text, p_mode text, p_intent text, p_task jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  op public.ci_point_operations%rowtype;
begin
  if p_mode = 'point.contact' then
    insert into public.ci_point_operations(owner_id, operation_id, intent, task)
      values (p_owner, p_operation, p_intent, p_task)
      on conflict (owner_id, operation_id) do nothing;
  end if;
  select * into op from public.ci_point_operations
    where owner_id = p_owner and operation_id = p_operation for update;
  if not found then
    return jsonb_build_object('error','operation_not_found','status',404);
  end if;
  if p_mode = 'point.contact' and op.intent is distinct from p_intent then
    return jsonb_build_object('error','operation_intent_conflict','status',409);
  end if;
  if p_mode = 'point.contact' and op.task->>'status' = 'RUNNING'
     and op.task#>>'{verification,method}' = 'owner_record' then
    insert into public.ci_point_memory(owner_id, operation_id, note)
      values (p_owner, p_operation, op.intent) on conflict do nothing;
    if not exists (select 1 from public.ci_point_memory
        where owner_id = p_owner and operation_id = p_operation and note = op.intent) then
      raise exception 'memory_readback_failed';
    end if;
    update public.ci_point_operations set task = task || jsonb_build_object(
        'status','COMPLETED','verificationAttempt',1,
        'verification',jsonb_build_object('status','verified','method','owner_record_readback'),
        'verificationResults',jsonb_build_array(jsonb_build_object('verifierId','result_outcome',
          'status','pass','evidence',jsonb_build_object('operationId',p_operation,'outcome','ok'))),
        'nextSuggestedAction',null,
        'result',jsonb_build_object('outcome','ok','message','Запис збережено.'))
      where owner_id = p_owner and operation_id = p_operation returning * into op;
  end if;
  if p_mode = 'point.approve' and op.approved_at is null then
    if op.task->>'status' <> 'WAITING_APPROVAL' then
      return jsonb_build_object('error','approval_not_requested','status',409);
    end if;
    -- The existing sensitive executors are stubs. Record consent once and
    -- keep execution blocked until an executor supplies verifiable evidence.
    update public.ci_point_operations set approved_at = now(),
      task = task || jsonb_build_object('approvalState','approved','status','BLOCKED',
        'nextSuggestedAction','Await an authorized executor.',
        'result',jsonb_build_object('outcome','blocked','message','Approval recorded. Execution pending.'))
      where owner_id = p_owner and operation_id = p_operation returning * into op;
  end if;
  return jsonb_build_object('task',op.task);
end
$$;
revoke all on function public.ci_point_transition(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.ci_point_transition(uuid,text,text,text,jsonb) to service_role;
