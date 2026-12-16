-- Stock transfers touch both source and destination branch balances.
-- Until both branch grants can be checked, only the shop Admin may complete one.
begin;

select plan(2);

insert into auth.users (
  id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at
) values
(
  'd1000000-0000-4000-8000-000000000001',
  'authenticated', 'authenticated',
  'transfer-manager@example.invalid', '',
  now(), '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Transfer Manager"}'::jsonb, now(), now()
),
(
  'd1000000-0000-4000-8000-000000000002',
  'authenticated', 'authenticated',
  'transfer-admin@example.invalid', '',
  now(), '{"provider":"email","providers":["email"]}'::jsonb,
  '{"full_name":"Transfer Admin"}'::jsonb, now(), now()
);

insert into public.shops (id, name)
values ('d2000000-0000-4000-8000-000000000001', 'Transfer Authorization Test Shop');

insert into public.shop_memberships (user_id, shop_id, role, active)
values
  ('d1000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'manager', true),
  ('d1000000-0000-4000-8000-000000000002', 'd2000000-0000-4000-8000-000000000001', 'admin', true);

insert into public.pos_shops (shop_id, created_by)
values ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000002');

insert into public.branches (id, shop_id, name, code, active, is_default)
values
  ('d3000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'Transfer Branch A', 'TA-A', true, true),
  ('d3000000-0000-4000-8000-000000000002', 'd2000000-0000-4000-8000-000000000001', 'Transfer Branch B', 'TA-B', true, false);

select set_config('request.jwt.claim.sub', 'd1000000-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"d1000000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);

select throws_ok(
  $$select public.complete_stock_transfer(
    'd2000000-0000-4000-8000-000000000001',
    'd4000000-0000-4000-8000-000000000001',
    'd3000000-0000-4000-8000-000000000001',
    'd3000000-0000-4000-8000-000000000002',
    '[]'::jsonb
  )$$,
  'P0001',
  'Stock transfer requires active shop admin permission',
  'a shop Manager cannot move stock across branches without explicit grants'
);

select set_config('request.jwt.claim.sub', 'd1000000-0000-4000-8000-000000000002', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"d1000000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);

select throws_ok(
  $$select public.complete_stock_transfer(
    'd2000000-0000-4000-8000-000000000001',
    'd4000000-0000-4000-8000-000000000002',
    'd3000000-0000-4000-8000-000000000001',
    'd3000000-0000-4000-8000-000000000002',
    '[]'::jsonb
  )$$,
  'P0001',
  'At least one transfer line is required',
  'an Admin passes the authorization check and reaches transfer payload validation'
);

select * from finish();
rollback;
