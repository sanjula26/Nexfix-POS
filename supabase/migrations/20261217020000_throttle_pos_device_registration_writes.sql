-- Reduce redundant device-registry writes during repeated POS registration.
-- Authorization, membership checks, device ownership checks and revocation state
-- remain unchanged. Successful snapshot writes continue to refresh last_seen_at.
create or replace function private.register_pos_device_impl(p_shop_id text, p_device_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  normalized_shop text := btrim(p_shop_id);
  normalized_device text := btrim(p_device_id);
  membership_role text;
  shop_uuid uuid;
  existing_device_user uuid;
begin
  if uid is null then raise exception 'Authentication required'; end if;
  if normalized_shop = '' or length(normalized_shop) > 100 then raise exception 'Invalid shop id'; end if;
  if normalized_device = '' or length(normalized_device) > 200 then raise exception 'Invalid device id'; end if;

  begin
    shop_uuid := normalized_shop::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid shop id';
  end;

  select sm.role into membership_role
  from public.shop_memberships sm
  where sm.shop_id = shop_uuid
    and sm.user_id = uid
    and sm.active = true
  limit 1;

  if membership_role is null then
    raise exception 'User is not an active member of this shop';
  end if;

  insert into public.pos_shops(shop_id, created_by)
  values (normalized_shop, uid)
  on conflict (shop_id) do nothing;

  -- Avoid a no-op UPDATE on every registration. Role changes still propagate.
  insert into public.pos_shop_members as current_member(shop_id, user_id, role)
  values (
    normalized_shop,
    uid,
    case when membership_role = 'admin' then 'admin'
         when membership_role = 'manager' then 'admin'
         else 'member' end
  )
  on conflict (shop_id, user_id) do update
    set role = excluded.role
    where current_member.role is distinct from excluded.role;

  select d.user_id into existing_device_user
  from public.pos_devices d
  where d.shop_id = normalized_shop and d.device_id = normalized_device
  for update;

  if existing_device_user is not null and existing_device_user <> uid then
    raise exception 'POS device is already registered to another user';
  end if;

  -- Snapshot publication independently refreshes last_seen_at on successful
  -- sync. For other registration paths, retain a 15-minute heartbeat refresh.
  -- Do not touch revoked_at or weaken device ownership validation.
  insert into public.pos_devices as current_device(shop_id, device_id, user_id)
  values (normalized_shop, normalized_device, uid)
  on conflict (shop_id, device_id) do update
    set user_id = excluded.user_id,
        last_seen_at = now()
    where current_device.user_id is distinct from excluded.user_id
       or current_device.last_seen_at < now() - interval '15 minutes';

  return jsonb_build_object('ok', true, 'shop_id', normalized_shop, 'device_id', normalized_device);
end;
$$;
