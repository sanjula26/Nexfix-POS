-- Regression tests for immutable sale event time and shop-timezone business dates.
-- Synthetic fixtures only; the transaction is rolled back.
begin;

select plan(38);

select has_column('public', 'shops', 'business_timezone', 'shops stores an IANA business timezone');
select has_column('public', 'sales', 'business_date', 'sales stores an immutable business date');
select has_column('public', 'sales', 'business_timezone', 'sales snapshots the shop timezone');
select has_column('public', 'sales', 'client_created_at', 'sales stores the client event timestamp');
select has_column('public', 'sales', 'client_timezone', 'sales stores the device timezone for diagnostics');
select has_column('public', 'sales', 'client_bill_no', 'sales retains the original local bill number');
select has_column('public', 'sales', 'time_source', 'sales records timestamp provenance');
select has_column('public', 'sales', 'server_received_at', 'sales stores server receipt time separately');
select has_column('public', 'sales', 'clock_anomaly_detected', 'sales can record a detected clock anomaly');
select has_index('public', 'sales', 'idx_sales_shop_business_date', 'sales has a shop business-date index');
select has_index('public', 'sales', 'idx_sales_shop_branch_business_date', 'sales has a shop/branch business-date index');

select ok(
  to_regprocedure('public.complete_sale_atomic_for_device_branch_with_time(uuid,uuid,text,uuid,uuid,numeric,numeric,numeric,integer,text,uuid,jsonb,jsonb,timestamptz,text,text,text,boolean)') is not null,
  'the additive device-bound sale-time RPC exists'
);

insert into auth.users (
  id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at
) values (
  'b1000000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'sale-time-regression@example.invalid',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Sale Time Regression"}'::jsonb,
  now(),
  now()
);

insert into public.profiles (id, email, full_name, role)
values (
  'b1000000-0000-4000-8000-000000000001',
  'sale-time-regression@example.invalid',
  'Sale Time Regression',
  'admin'
)
on conflict (id) do update
set email = excluded.email, full_name = excluded.full_name, role = excluded.role;

insert into public.shops (id, name)
values ('b2000000-0000-4000-8000-000000000001', 'Sale Time Integrity Test Shop');

insert into public.shop_memberships (user_id, shop_id, role, active)
values (
  'b1000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000001',
  'admin',
  true
);

insert into public.branches (id, shop_id, name, code, active, is_default)
values (
  'b3000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000001',
  'CI Main',
  'CI-MAIN',
  true,
  true
);

insert into public.products (id, shop_id, name, cost, price, stock)
values (
  'b4000000-0000-4000-8000-000000000001',
  'b2000000-0000-4000-8000-000000000001',
  'Sale Time Test Product',
  10,
  100,
  5
);

select set_config('request.jwt.claim.sub', 'b1000000-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b1000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);

select is(
  (select business_timezone from public.shops where id = 'b2000000-0000-4000-8000-000000000001'),
  'Asia/Colombo',
  'new shops default to the Sri Lankan business timezone'
);

select lives_ok(
  $$select public.complete_sale_atomic_for_device_branch_with_time(
    'b2000000-0000-4000-8000-000000000001',
    'b3000000-0000-4000-8000-000000000001',
    'ci-sale-time-device',
    'b5000000-0000-4000-8000-000000000001',
    null,
    0,
    0,
    0,
    0,
    null,
    null,
    '[{"product_id":"b4000000-0000-4000-8000-000000000001","qty":1,"price":100}]'::jsonb,
    '[{"method":"cash","amount":100}]'::jsonb,
    '2026-01-31T23:45:00Z'::timestamptz,
    'Asia/Singapore',
    'NFX-20260131-0001',
    'offline_device_unverified',
    false
  )$$,
  'offline sale with original event metadata commits successfully'
);

select is(
  (select business_date from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  '2026-02-01'::date,
  'offline business date is calculated in Asia/Colombo, not the device timezone'
);
select is(
  (select business_timezone from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'Asia/Colombo',
  'offline sale snapshots the shop timezone'
);
select is(
  (select client_created_at from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  '2026-01-31T23:45:00Z'::timestamptz,
  'offline sale retains its original client event instant'
);
select is(
  (select client_timezone from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'Asia/Singapore',
  'device timezone is retained as diagnostic metadata only'
);
select is(
  (select client_bill_no from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'NFX-20260131-0001',
  'original offline bill number is preserved separately'
);
select is(
  (select time_source from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'offline_device_unverified',
  'offline client time is explicitly marked unverified'
);
select ok(
  (select server_received_at is not null from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'server receipt timestamp is recorded separately'
);

select is(
  (select completed_sales_count from public.owner_daily_sales
   where shop_id = 'b2000000-0000-4000-8000-000000000001' and sale_date = '2026-02-01'),
  1::bigint,
  'Owner Web aggregate follows the persisted offline business date'
);
select lives_ok(
  $$select * from public.get_owner_daily_sales(
    'b2000000-0000-4000-8000-000000000001',
    '2026-02-01'::date,
    '2026-02-01'::date
  )$$,
  'Owner Web aggregate refresh reads by business_date'
);
select is(
  (select gross_total from public.owner_daily_sales
   where shop_id = 'b2000000-0000-4000-8000-000000000001' and sale_date = '2026-02-01'),
  100::numeric,
  'Owner Web daily gross total remains attached to the original business date'
);

select lives_ok(
  $$select * from public.get_owner_branch_daily_sales(
    'b2000000-0000-4000-8000-000000000001',
    '2026-02-01'::date,
    '2026-02-01'::date,
    'b3000000-0000-4000-8000-000000000001'
  )$$,
  'Owner Web branch report reads by the persisted business date'
);
select is(
  (select gross_total from public.get_owner_branch_daily_sales(
    'b2000000-0000-4000-8000-000000000001',
    '2026-02-01'::date,
    '2026-02-01'::date,
    'b3000000-0000-4000-8000-000000000001'
  )),
  100::numeric,
  'Owner Web branch report includes the offline sale on its original business date'
);

select lives_ok(
  $$select public.complete_sale_atomic_for_device_branch_with_time(
    'b2000000-0000-4000-8000-000000000001',
    'b3000000-0000-4000-8000-000000000001',
    'ci-sale-time-device',
    'b5000000-0000-4000-8000-000000000001',
    null,
    0,
    0,
    0,
    0,
    null,
    null,
    '[{"product_id":"b4000000-0000-4000-8000-000000000001","qty":1,"price":100}]'::jsonb,
    '[{"method":"cash","amount":100}]'::jsonb,
    '2026-02-03T12:00:00Z'::timestamptz,
    'Asia/Singapore',
    'NFX-20260203-9999',
    'offline_device_unverified',
    false
  )$$,
  'replaying an already committed sale remains idempotent'
);
select is(
  (select business_date from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  '2026-02-01'::date,
  'retry cannot rewrite the original business date'
);
select is(
  (select client_bill_no from public.sales where id = 'b5000000-0000-4000-8000-000000000001'),
  'NFX-20260131-0001',
  'retry cannot replace the original local bill number'
);

select lives_ok(
  $$select public.complete_sale_atomic_for_device_branch(
    'b2000000-0000-4000-8000-000000000001',
    'b3000000-0000-4000-8000-000000000001',
    'ci-sale-time-device',
    'b5000000-0000-4000-8000-000000000002',
    null,
    0,
    0,
    0,
    0,
    null,
    null,
    '[{"product_id":"b4000000-0000-4000-8000-000000000001","qty":1,"price":100}]'::jsonb,
    '[{"method":"cash","amount":100}]'::jsonb
  )$$,
  'older device-bound sale RPC remains backward-compatible'
);
select is(
  (select time_source from public.sales where id = 'b5000000-0000-4000-8000-000000000002'),
  'legacy_server_recorded',
  'older clients are marked as server-recorded legacy'
);
select is(
  (select business_date from public.sales where id = 'b5000000-0000-4000-8000-000000000002'),
  (select (created_at at time zone business_timezone)::date from public.sales where id = 'b5000000-0000-4000-8000-000000000002'),
  'older RPC inserts use the shop business timezone'
);
select ok(
  has_function_privilege(
    'authenticated',
    'public.complete_sale_atomic_for_device_branch_with_time(uuid,uuid,text,uuid,uuid,numeric,numeric,numeric,integer,text,uuid,jsonb,jsonb,timestamptz,text,text,text,boolean)',
    'EXECUTE'
  ),
  'authenticated members can execute the new RPC'
);
select lives_ok(
  $$select public.complete_sale_atomic_for_device_branch_with_time(
    'b2000000-0000-4000-8000-000000000001',
    'b3000000-0000-4000-8000-000000000001',
    'ci-sale-time-device',
    'b5000000-0000-4000-8000-000000000003',
    null,
    0,
    0,
    0,
    0,
    null,
    null,
    '[{"product_id":"b4000000-0000-4000-8000-000000000001","qty":1,"price":100}]'::jsonb,
    '[{"method":"cash","amount":100}]'::jsonb,
    '2020-01-01T00:00:00Z'::timestamptz,
    'America/Los_Angeles',
    null,
    'server_confirmed',
    false
  )$$,
  'online sale records client time as diagnostic metadata'
);
select is(
  (select time_source from public.sales where id = 'b5000000-0000-4000-8000-000000000003'),
  'server_confirmed',
  'online sale is marked server-confirmed'
);
select is(
  (select client_created_at from public.sales where id = 'b5000000-0000-4000-8000-000000000003'),
  '2020-01-01T00:00:00Z'::timestamptz,
  'online sale retains client timestamp for diagnostics'
);
select is(
  (select business_date from public.sales where id = 'b5000000-0000-4000-8000-000000000003'),
  (select (created_at at time zone business_timezone)::date from public.sales where id = 'b5000000-0000-4000-8000-000000000003'),
  'online business date is derived from server created_at, not the client clock'
);

select ok(
  not has_function_privilege(
    'anon',
    'public.complete_sale_atomic_for_device_branch_with_time(uuid,uuid,text,uuid,uuid,numeric,numeric,numeric,integer,text,uuid,jsonb,jsonb,timestamptz,text,text,text,boolean)',
    'EXECUTE'
  ),
  'anonymous users cannot execute the new RPC'
);

select * from finish();
rollback;
