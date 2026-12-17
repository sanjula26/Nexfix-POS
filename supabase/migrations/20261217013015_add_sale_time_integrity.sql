-- Preserve immutable sale event time separately from server receipt time.
-- This is additive and backward-compatible: legacy RPCs keep working, while new
-- clients use the device-bound *_with_time RPC below.
begin;

alter table public.shops
  add column if not exists business_timezone text not null default 'Asia/Colombo';

-- Normalize any pre-existing blank/invalid value before enforcing the invariant.
update public.shops sh
set business_timezone = 'Asia/Colombo'
where nullif(btrim(sh.business_timezone), '') is null
   or not exists (
     select 1 from pg_catalog.pg_timezone_names tz
     where tz.name = sh.business_timezone
   );

alter table public.sales
  add column if not exists business_date date,
  add column if not exists business_timezone text,
  add column if not exists client_created_at timestamptz,
  add column if not exists client_timezone text,
  add column if not exists client_bill_no text,
  add column if not exists time_source text not null default 'legacy_server_recorded',
  add column if not exists server_received_at timestamptz,
  add column if not exists clock_anomaly_detected boolean not null default false;

-- Existing cloud rows only contain the server-recorded created_at. Do not pretend
-- this is the original offline event time: mark it as legacy server-recorded time.
update public.sales s
set business_timezone = sh.business_timezone,
    business_date = (s.created_at at time zone sh.business_timezone)::date,
    server_received_at = coalesce(s.server_received_at, s.created_at),
    time_source = 'legacy_server_recorded'
from public.shops sh
where sh.id = s.shop_id
  and (s.business_date is null
    or s.business_timezone is null
    or s.server_received_at is null
    or s.time_source is null);

alter table public.sales
  alter column business_date set not null,
  alter column business_timezone set not null,
  alter column server_received_at set not null;

alter table public.sales
  drop constraint if exists sales_time_source_check;
alter table public.sales
  add constraint sales_time_source_check
  check (time_source in ('server_confirmed', 'offline_device_unverified', 'legacy_server_recorded'));

alter table public.sales
  drop constraint if exists sales_business_timezone_nonempty_check;
alter table public.sales
  add constraint sales_business_timezone_nonempty_check
  check (length(btrim(business_timezone)) between 1 and 100);

create index if not exists idx_sales_shop_business_date
  on public.sales(shop_id, business_date desc);
create index if not exists idx_sales_shop_client_bill_no
  on public.sales(shop_id, client_bill_no)
  where client_bill_no is not null;

create index if not exists idx_sales_shop_branch_business_date
  on public.sales(shop_id, branch_id, business_date desc);

-- Owner Web branch aggregates must use the same persisted business date as POS reports.
create or replace function public.get_owner_branch_daily_sales(
  p_shop_id uuid,
  p_from date,
  p_to date,
  p_branch_id uuid default null
)
returns table(branch_id uuid, sale_date date, completed_sales_count bigint, gross_total numeric)
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if p_shop_id is null or p_from is null or p_to is null or p_from > p_to then
    raise exception 'Shop and valid date range are required';
  end if;
  if p_to - p_from > 365 then raise exception 'Date range must be 366 days or less'; end if;
  if not exists (
    select 1 from public.shop_memberships m
    where m.shop_id = p_shop_id and m.user_id = auth.uid() and m.active
  ) then raise exception 'Active shop membership required'; end if;
  if p_branch_id is not null and not exists (
    select 1 from public.branches b
    where b.id = p_branch_id and b.shop_id = p_shop_id and b.active
  ) then raise exception 'Selected branch is unavailable for this shop'; end if;

  return query
  select s.branch_id, s.business_date,
         count(*)::bigint, coalesce(sum(s.total), 0)::numeric
  from public.sales s
  where s.shop_id = p_shop_id
    and s.status = 'completed'
    and s.business_date between p_from and p_to
    and (p_branch_id is null or s.branch_id = p_branch_id)
  group by s.branch_id, s.business_date
  order by s.business_date, s.branch_id;
end;
$function$;
revoke all on function public.get_owner_branch_daily_sales(uuid,date,date,uuid) from public, anon;
grant execute on function public.get_owner_branch_daily_sales(uuid,date,date,uuid) to authenticated;

-- Keep old desktop clients safe. Any sale inserted through an older RPC gets a
-- shop-timezone business date and is explicitly labelled as server-recorded legacy.
create or replace function private.set_sale_time_integrity_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_timezone text;
begin
  select sh.business_timezone
    into v_timezone
  from public.shops sh
  where sh.id = new.shop_id;

  if v_timezone is null then
    raise exception 'Sale shop timezone is not configured';
  end if;

  if not exists (
    select 1 from pg_catalog.pg_timezone_names tz
    where tz.name = v_timezone
  ) then
    raise exception 'Sale shop timezone is invalid';
  end if;

  new.business_timezone := v_timezone;
  new.business_date := coalesce(
    new.business_date,
    (coalesce(new.created_at, now()) at time zone v_timezone)::date
  );
  new.time_source := coalesce(nullif(new.time_source, ''), 'legacy_server_recorded');
  new.server_received_at := coalesce(new.server_received_at, clock_timestamp());

  return new;
end;
$function$;

revoke all on function private.set_sale_time_integrity_defaults() from public, anon, authenticated;
drop trigger if exists trg_sales_time_integrity_defaults on public.sales;
create trigger trg_sales_time_integrity_defaults
before insert on public.sales
for each row execute function private.set_sale_time_integrity_defaults();

-- Keep the Owner Web daily aggregate aligned with the persisted shop business date.
-- The existing read RPC still performs the membership-checked refresh; only its
-- private implementation and the best-effort trigger are switched off created_at.
create or replace function private.sync_owner_daily_sales()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  old_day date;
  new_day date;
begin
  begin
    if TG_OP <> 'INSERT' then
      old_day := OLD.business_date;
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(OLD.shop_id::text, 0));
      if OLD.status = 'completed' then
        update public.owner_daily_sales as ods
           set completed_sales_count = greatest(0, ods.completed_sales_count - 1),
               gross_total = case
                 when ods.completed_sales_count <= 1 then 0
                 else ods.gross_total - coalesce(OLD.total, 0)
               end,
               updated_at = now()
         where ods.shop_id = OLD.shop_id and ods.sale_date = old_day;
      end if;
    end if;

    if TG_OP <> 'DELETE' then
      new_day := NEW.business_date;
      if TG_OP = 'INSERT' then
        perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.shop_id::text, 0));
      elsif NEW.shop_id is distinct from OLD.shop_id then
        perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.shop_id::text, 0));
      end if;
      if NEW.status = 'completed' then
        insert into public.owner_daily_sales(shop_id, sale_date, completed_sales_count, gross_total, updated_at)
        values (NEW.shop_id, new_day, 1, coalesce(NEW.total, 0), now())
        on conflict (shop_id, sale_date) do update
          set completed_sales_count = public.owner_daily_sales.completed_sales_count + 1,
              gross_total = public.owner_daily_sales.gross_total + excluded.gross_total,
              updated_at = now();
      end if;
    end if;
  exception when others then
    raise warning 'Owner daily sales aggregate update failed; read fallback will rebuild it: %', SQLERRM;
  end;

  if TG_OP = 'DELETE' then return OLD; end if;
  return NEW;
end;
$function$;

drop trigger if exists trg_sync_owner_daily_sales on public.sales;
create trigger trg_sync_owner_daily_sales
after insert or update of shop_id, status, created_at, total, business_date or delete
on public.sales
for each row execute function private.sync_owner_daily_sales();

create or replace function private.refresh_owner_daily_sales(
  p_shop_id uuid,
  p_from date,
  p_to date
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_shop_id is null or not private.is_shop_member(p_shop_id) then
    raise exception 'Unauthorized shop' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Invalid date range';
  end if;
  if p_to - p_from > 365 then
    raise exception 'Date range cannot exceed 366 days';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_shop_id::text, 0));
  delete from public.owner_daily_sales as ods
   where ods.shop_id = p_shop_id and ods.sale_date between p_from and p_to;

  insert into public.owner_daily_sales(shop_id, sale_date, completed_sales_count, gross_total, updated_at)
  select s.shop_id,
         s.business_date,
         count(*)::bigint,
         coalesce(sum(s.total), 0),
         now()
  from public.sales s
  where s.shop_id = p_shop_id
    and s.status = 'completed'
    and s.business_date between p_from and p_to
  group by s.shop_id, s.business_date;
end;
$function$;

-- New RPC keeps the existing device/branch/member authorization boundary by
-- delegating the sale itself to the already-guarded device-bound RPC.
-- Only the metadata update is added here; created_at and bill_no remain server
-- generated, while client_bill_no preserves the original offline receipt number.
create or replace function public.complete_sale_atomic_for_device_branch_with_time(
  p_shop_id uuid,
  p_branch_id uuid,
  p_device_id text,
  p_sale_id uuid,
  p_customer_id uuid default null,
  p_shipping numeric default 0,
  p_discount numeric default 0,
  p_tax_pct numeric default 0,
  p_points_redeemed integer default 0,
  p_note text default null,
  p_salesman_id uuid default null,
  p_lines jsonb default '[]'::jsonb,
  p_payments jsonb default '[]'::jsonb,
  p_client_created_at timestamptz default null,
  p_client_timezone text default null,
  p_client_bill_no text default null,
  p_time_source text default 'server_confirmed',
  p_clock_anomaly_detected boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_result jsonb;
  v_timezone text;
  v_sale public.sales%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  if p_time_source is null
     or p_time_source not in ('server_confirmed', 'offline_device_unverified') then
    raise exception 'Invalid sale time source';
  end if;

  if p_time_source = 'offline_device_unverified' and p_client_created_at is null then
    raise exception 'Offline sale requires its original client timestamp';
  end if;

  if p_client_timezone is not null and length(p_client_timezone) > 100 then
    raise exception 'Client timezone value is too long';
  end if;

  if p_client_bill_no is not null
     and (length(btrim(p_client_bill_no)) < 1 or length(p_client_bill_no) > 120) then
    raise exception 'Client bill number must contain 1 to 120 characters';
  end if;

  select sh.business_timezone
    into v_timezone
  from public.shops sh
  where sh.id = p_shop_id;

  if v_timezone is null then
    raise exception 'Shop not found or business timezone is not configured';
  end if;

  if not exists (
    select 1 from pg_catalog.pg_timezone_names tz
    where tz.name = v_timezone
  ) then
    raise exception 'Shop business timezone is invalid';
  end if;

  v_result := public.complete_sale_atomic_for_device_branch(
    p_shop_id,
    p_branch_id,
    p_device_id,
    p_sale_id,
    p_customer_id,
    p_shipping,
    p_discount,
    p_tax_pct,
    p_points_redeemed,
    p_note,
    p_salesman_id,
    p_lines,
    p_payments
  );

  if coalesce((v_result->>'ok')::boolean, false) is not true then
    return v_result;
  end if;

  update public.sales s
  set client_created_at = coalesce(s.client_created_at, p_client_created_at),
      client_timezone = coalesce(s.client_timezone, nullif(btrim(p_client_timezone), '')),
      client_bill_no = coalesce(s.client_bill_no, nullif(btrim(p_client_bill_no), '')),
      business_timezone = coalesce(s.business_timezone, v_timezone),
      business_date = case
        when s.time_source = 'legacy_server_recorded'
         and p_time_source = 'offline_device_unverified'
        then (p_client_created_at at time zone coalesce(s.business_timezone, v_timezone))::date
        else s.business_date
      end,
      time_source = case
        when s.time_source = 'legacy_server_recorded' then p_time_source
        else s.time_source
      end,
      server_received_at = coalesce(s.server_received_at, clock_timestamp()),
      clock_anomaly_detected = s.clock_anomaly_detected or coalesce(p_clock_anomaly_detected, false)
  where s.id = p_sale_id
    and s.shop_id = p_shop_id
  returning s.* into v_sale;

  if not found then
    raise exception 'Committed sale row was not found while saving time integrity metadata';
  end if;

  return v_result || jsonb_build_object(
    'sale', to_jsonb(v_sale),
    'bill_no', v_sale.bill_no,
    'business_date', v_sale.business_date,
    'business_timezone', v_sale.business_timezone,
    'client_created_at', v_sale.client_created_at,
    'client_bill_no', v_sale.client_bill_no,
    'time_source', v_sale.time_source,
    'server_received_at', v_sale.server_received_at
  );
end;
$function$;

revoke all on function public.complete_sale_atomic_for_device_branch_with_time(
  uuid, uuid, text, uuid, uuid, numeric, numeric, numeric, integer, text, uuid,
  jsonb, jsonb, timestamptz, text, text, text, boolean
) from public, anon;
grant execute on function public.complete_sale_atomic_for_device_branch_with_time(
  uuid, uuid, text, uuid, uuid, numeric, numeric, numeric, integer, text, uuid,
  jsonb, jsonb, timestamptz, text, text, text, boolean
) to authenticated;

comment on column public.sales.business_date is
  'Immutable shop-calendar date used for reports; derived using business_timezone at sale commit or from the recorded offline event time.';
comment on column public.sales.business_timezone is
  'IANA timezone snapshot for the shop when this sale was recorded.';
comment on column public.sales.client_created_at is
  'Client-reported original event instant. Offline values are unverified and never replace server_received_at.';
comment on column public.sales.client_bill_no is
  'Original local/offline receipt number retained for reconciliation; bill_no remains the unique server-issued number.';
comment on column public.sales.server_received_at is
  'Server timestamp when the sale first reached the cloud; retained separately from client event time.';
comment on column public.sales.time_source is
  'server_confirmed, offline_device_unverified, or legacy_server_recorded.';

commit;
