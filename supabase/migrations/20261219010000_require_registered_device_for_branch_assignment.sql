-- Require a live device registration before an Admin/Manager can assign a POS branch.
-- Settings registers this exact machine identity first; transaction RPCs independently
-- enforce the same owner/revocation check before accepting multi-branch writes.
create or replace function public.set_pos_device_branch(
  p_shop_id uuid,
  p_device_id text,
  p_branch_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_device_id text := btrim(coalesce(p_device_id, ''));
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select m.role into v_role
  from public.shop_memberships m
  where m.shop_id = p_shop_id
    and m.user_id = v_uid
    and m.active;

  if v_role is null or v_role not in ('admin', 'manager') then
    raise exception 'Only an admin or manager can assign a POS device to a branch';
  end if;

  if v_device_id = '' or length(v_device_id) > 200 then
    raise exception 'Valid POS device id is required';
  end if;

  if not exists (
    select 1
    from public.pos_devices pd
    where pd.shop_id = p_shop_id::text
      and pd.device_id = v_device_id
      and pd.user_id = v_uid
      and pd.revoked_at is null
  ) then
    raise exception 'POS device is not registered to this user for this shop';
  end if;

  if not exists (
    select 1
    from public.branches b
    where b.id = p_branch_id
      and b.shop_id = p_shop_id
      and b.active
  ) then
    raise exception 'Selected branch is not active in this shop';
  end if;

  insert into public.pos_device_branches (
    shop_id, device_id, branch_id, assigned_by, created_at, updated_at
  )
  values (
    p_shop_id, v_device_id, p_branch_id, v_uid, now(), now()
  )
  on conflict (shop_id, device_id) do update
    set branch_id = excluded.branch_id,
        assigned_by = excluded.assigned_by,
        updated_at = now();

  insert into public.audit_log(shop_id, user_id, action, entity, details)
  values (
    p_shop_id,
    v_uid,
    'BRANCH_BIND',
    'POSDevice',
    format('Device %s assigned to branch %s', left(v_device_id, 80), p_branch_id)
  );

  return jsonb_build_object(
    'ok', true,
    'shop_id', p_shop_id,
    'device_id', v_device_id,
    'branch_id', p_branch_id
  );
end;
$function$;

revoke all on function public.set_pos_device_branch(uuid, text, uuid) from public, anon;
grant execute on function public.set_pos_device_branch(uuid, text, uuid) to authenticated;
