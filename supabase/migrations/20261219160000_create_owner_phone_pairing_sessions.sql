grant usage on schema private to service_role;

-- Owner-approved, short-lived QR pairing and per-phone read-only sessions.
-- Pairing/session secrets are stored only as SHA-256 hashes; this table is
-- accessed by the Edge Function service role and is not directly exposed.
create table if not exists public.phone_sales_pairings (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  pairing_hash text unique,
  session_hash text unique,
  state text not null default 'pending'
    check (state in ('pending','claimed','approved','paired','revoked','expired')),
  phone_label text,
  verification_code text not null check (verification_code ~ '^[0-9]{6} timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  approved_at timestamptz,
  session_expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint phone_sales_pairings_pairing_hash_check
    check (pairing_hash is null or pairing_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_session_hash_check
    check (session_hash is null or session_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_paired_session_check
    check (state <> 'paired' or (session_hash is not null and session_expires_at is not null))
);

create index if not exists phone_sales_pairings_shop_created_idx
  on public.phone_sales_pairings(shop_id, created_at desc);
create index if not exists phone_sales_pairings_active_expiry_idx
  on public.phone_sales_pairings(expires_at)
  where state in ('pending','claimed','approved');
create index if not exists phone_sales_pairings_active_session_idx
  on public.phone_sales_pairings(session_hash)
  where state = 'paired' and revoked_at is null;

alter table public.phone_sales_pairings enable row level security;
revoke all on table public.phone_sales_pairings from public, anon, authenticated;
grant select, insert, update, delete on table public.phone_sales_pairings to service_role;

create or replace function private.create_phone_sales_pairing(
  p_user_id uuid,
  p_shop_id uuid,
  p_pairing_hash text,
  p_verification_code text
)
returns table(pairing_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_id uuid;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_shop_id is null then
    raise exception 'User and shop are required';
  end if;
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at, verification_code)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes', p_verification_code)
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz, verification_code text)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at, p.verification_code;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text, p_verification_code text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3,$4);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz, verification_code text)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  approved_at timestamptz,
  session_expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint phone_sales_pairings_pairing_hash_check
    check (pairing_hash is null or pairing_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_session_hash_check
    check (session_hash is null or session_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_paired_session_check
    check (state <> 'paired' or (session_hash is not null and session_expires_at is not null))
);

create index if not exists phone_sales_pairings_shop_created_idx
  on public.phone_sales_pairings(shop_id, created_at desc);
create index if not exists phone_sales_pairings_active_expiry_idx
  on public.phone_sales_pairings(expires_at)
  where state in ('pending','claimed','approved');
create index if not exists phone_sales_pairings_active_session_idx
  on public.phone_sales_pairings(session_hash)
  where state = 'paired' and revoked_at is null;

alter table public.phone_sales_pairings enable row level security;
revoke all on table public.phone_sales_pairings from public, anon, authenticated;
grant select, insert, update, delete on table public.phone_sales_pairings to service_role;

create or replace function private.create_phone_sales_pairing(
  p_user_id uuid,
  p_shop_id uuid,
  p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_id uuid;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_shop_id is null then
    raise exception 'User and shop are required';
  end if;
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid pairing request hash';
  end if;
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes')
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
 then
    raise exception 'Invalid pairing request hash';
  end if;
  if p_verification_code is null or p_verification_code !~ '^[0-9]{6}
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes')
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  approved_at timestamptz,
  session_expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint phone_sales_pairings_pairing_hash_check
    check (pairing_hash is null or pairing_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_session_hash_check
    check (session_hash is null or session_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_paired_session_check
    check (state <> 'paired' or (session_hash is not null and session_expires_at is not null))
);

create index if not exists phone_sales_pairings_shop_created_idx
  on public.phone_sales_pairings(shop_id, created_at desc);
create index if not exists phone_sales_pairings_active_expiry_idx
  on public.phone_sales_pairings(expires_at)
  where state in ('pending','claimed','approved');
create index if not exists phone_sales_pairings_active_session_idx
  on public.phone_sales_pairings(session_hash)
  where state = 'paired' and revoked_at is null;

alter table public.phone_sales_pairings enable row level security;
revoke all on table public.phone_sales_pairings from public, anon, authenticated;
grant select, insert, update, delete on table public.phone_sales_pairings to service_role;

create or replace function private.create_phone_sales_pairing(
  p_user_id uuid,
  p_shop_id uuid,
  p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_id uuid;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_shop_id is null then
    raise exception 'User and shop are required';
  end if;
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid pairing request hash';
  end if;
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes')
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
 then
    raise exception 'Invalid phone verification code';
  end if;
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes')
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  approved_at timestamptz,
  session_expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint phone_sales_pairings_pairing_hash_check
    check (pairing_hash is null or pairing_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_session_hash_check
    check (session_hash is null or session_hash ~ '^[A-Za-z0-9_-]{43}$'),
  constraint phone_sales_pairings_paired_session_check
    check (state <> 'paired' or (session_hash is not null and session_expires_at is not null))
);

create index if not exists phone_sales_pairings_shop_created_idx
  on public.phone_sales_pairings(shop_id, created_at desc);
create index if not exists phone_sales_pairings_active_expiry_idx
  on public.phone_sales_pairings(expires_at)
  where state in ('pending','claimed','approved');
create index if not exists phone_sales_pairings_active_session_idx
  on public.phone_sales_pairings(session_hash)
  where state = 'paired' and revoked_at is null;

alter table public.phone_sales_pairings enable row level security;
revoke all on table public.phone_sales_pairings from public, anon, authenticated;
grant select, insert, update, delete on table public.phone_sales_pairings to service_role;

create or replace function private.create_phone_sales_pairing(
  p_user_id uuid,
  p_shop_id uuid,
  p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_id uuid;
  v_expires_at timestamptz;
begin
  if p_user_id is null or p_shop_id is null then
    raise exception 'User and shop are required';
  end if;
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid pairing request hash';
  end if;
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can pair an owner phone';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_shop_id::text));

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      revoked_at = now()
  where p.shop_id = p_shop_id
    and p.state in ('pending','claimed','approved')
    and p.revoked_at is null;

  insert into public.phone_sales_pairings(shop_id, created_by, pairing_hash, state, expires_at)
  values (p_shop_id, p_user_id, p_pairing_hash, 'pending', now() + interval '5 minutes')
  returning id, phone_sales_pairings.expires_at into v_id, v_expires_at;

  return query select v_id, v_expires_at;
end;
$function$;

create or replace function private.claim_phone_sales_pairing(
  p_pairing_hash text,
  p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'claimed',
      claimed_at = now(),
      phone_label = left(coalesce(nullif(btrim(p_phone_label),''),'Owner phone'),80)
  where p.pairing_hash = p_pairing_hash
    and p.state = 'pending'
    and p.revoked_at is null
    and p.expires_at > now()
  returning p.id, p.shop_id, p.expires_at;
end;
$function$;

create or replace function private.approve_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state = 'claimed'
    and p.revoked_at is null
    and p.expires_at > now()
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can approve an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'approved', approved_at = now()
  where p.id = p_pairing_id and p.state = 'claimed';

  return found;
end;
$function$;

create or replace function private.exchange_phone_sales_pairing(
  p_pairing_hash text,
  p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if p_pairing_hash is null or p_pairing_hash !~ '^[A-Za-z0-9_-]{43}$'
     or p_session_hash is null or p_session_hash !~ '^[A-Za-z0-9_-]{43}$' then
    return;
  end if;

  return query
  update public.phone_sales_pairings p
  set state = 'paired',
      pairing_hash = null,
      session_hash = p_session_hash,
      session_expires_at = now() + interval '30 days'
  where p.pairing_hash = p_pairing_hash
    and p.state = 'approved'
    and p.revoked_at is null
    and p.expires_at > now()
    and p.session_hash is null
  returning p.id, p.shop_id, p.session_expires_at;
end;
$function$;

create or replace function private.revoke_phone_sales_pairing(
  p_user_id uuid,
  p_pairing_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_shop_id uuid;
begin
  if p_user_id is null or p_pairing_id is null then
    return false;
  end if;

  select p.shop_id into v_shop_id
  from public.phone_sales_pairings p
  where p.id = p_pairing_id
    and p.state <> 'revoked'
  for update;

  if v_shop_id is null then
    return false;
  end if;

  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = v_shop_id
      and m.user_id = p_user_id
      and m.active = true
      and m.role = 'admin'
  ) then
    raise exception 'Only an active shop administrator can revoke an owner phone';
  end if;

  update public.phone_sales_pairings p
  set state = 'revoked',
      pairing_hash = null,
      session_hash = null,
      session_expires_at = null,
      revoked_at = now()
  where p.id = p_pairing_id;

  return found;
end;
$function$;

revoke all on function private.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function private.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function private.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function private.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function private.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function private.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function private.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function private.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function private.revoke_phone_sales_pairing(uuid,uuid) to service_role;

-- PostgREST-facing invoker wrappers. Only the Edge Function service role can
-- execute these; the private implementation functions remain unexposed.
create or replace function public.create_phone_sales_pairing(
  p_user_id uuid, p_shop_id uuid, p_pairing_hash text
)
returns table(pairing_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.create_phone_sales_pairing($1,$2,$3);
$function$;

create or replace function public.claim_phone_sales_pairing(
  p_pairing_hash text, p_phone_label text
)
returns table(pairing_id uuid, shop_id uuid, expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.claim_phone_sales_pairing($1,$2);
$function$;

create or replace function public.approve_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.approve_phone_sales_pairing($1,$2);
$function$;

create or replace function public.exchange_phone_sales_pairing(
  p_pairing_hash text, p_session_hash text
)
returns table(pairing_id uuid, shop_id uuid, session_expires_at timestamptz)
language sql
security invoker
set search_path to ''
as $function$
  select * from private.exchange_phone_sales_pairing($1,$2);
$function$;

create or replace function public.revoke_phone_sales_pairing(
  p_user_id uuid, p_pairing_id uuid
)
returns boolean
language sql
security invoker
set search_path to ''
as $function$
  select private.revoke_phone_sales_pairing($1,$2);
$function$;

revoke all on function public.create_phone_sales_pairing(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.claim_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.approve_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
revoke all on function public.exchange_phone_sales_pairing(text,text) from public, anon, authenticated;
revoke all on function public.revoke_phone_sales_pairing(uuid,uuid) from public, anon, authenticated;
grant execute on function public.create_phone_sales_pairing(uuid,uuid,text) to service_role;
grant execute on function public.claim_phone_sales_pairing(text,text) to service_role;
grant execute on function public.approve_phone_sales_pairing(uuid,uuid) to service_role;
grant execute on function public.exchange_phone_sales_pairing(text,text) to service_role;
grant execute on function public.revoke_phone_sales_pairing(uuid,uuid) to service_role;
