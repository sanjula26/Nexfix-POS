-- Isolated pgTAP regression for registered-device branch assignment.
-- Synthetic identities only; transaction is rolled back and hosted data is untouched.
begin;

select plan(5);

insert into auth.users (
  id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at
) values
(
  'a6100000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'branch-bind-admin@example.invalid',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now()
),
(
  'a6100000-0000-4000-8000-000000000002',
  'authenticated',
  'authenticated',
  'branch-bind-other@example.invalid',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now()
);

insert into public.profiles (id, email, full_name, role)
values
(
  'a6100000-0000-4000-8000-000000000001',
  'branch-bind-admin@example.invalid',
  'Branch Bind Admin',
  'admin'
),
(
  'a6100000-0000-4000-8000-000000000002',
  'branch-bind-other@example.invalid',
  'Branch Bind Other',
  'admin'
)
on conflict (id) do nothing;

insert into public.shops (id, name)
values ('a6200000-0000-4000-8000-000000000001', 'Branch Bind Isolated Test Shop');

insert into public.shop_memberships (user_id, shop_id, role, active)
values
(
  'a6100000-0000-4000-8000-000000000001',
  'a6200000-0000-4000-8000-000000000001',
  'admin',
  true
),
(
  'a6100000-0000-4000-8000-000000000002',
  'a6200000-0000-4000-8000-000000000001',
  'admin',
  true
);

-- pos_devices references the legacy POS shop registry as well as the newer shops table.
-- Seed that registry explicitly for this isolated synthetic shop.
insert into public.pos_shops (shop_id, created_by)
values (
  'a6200000-0000-4000-8000-000000000001',
  'a6100000-0000-4000-8000-000000000001'
);

insert into public.branches (id, shop_id, name, code, active, is_default)
values
(
  'a6300000-0000-4000-8000-000000000001',
  'a6200000-0000-4000-8000-000000000001',
  'CI Main',
  'BIND-MAIN',
  true,
  true
),
(
  'a6300000-0000-4000-8000-000000000002',
  'a6200000-0000-4000-8000-000000000001',
  'CI Second',
  'BIND-SECOND',
  true,
  false
);

insert into public.pos_devices (shop_id, device_id, user_id, revoked_at)
values
(
  'a6200000-0000-4000-8000-000000000001',
  'ci-branch-bind-own',
  'a6100000-0000-4000-8000-000000000001',
  null
),
(
  'a6200000-0000-4000-8000-000000000001',
  'ci-branch-bind-other',
  'a6100000-0000-4000-8000-000000000002',
  null
),
(
  'a6200000-0000-4000-8000-000000000001',
  'ci-branch-bind-revoked',
  'a6100000-0000-4000-8000-000000000001',
  now()
);

select set_config('request.jwt.claim.sub', 'a6100000-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a6100000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);

select lives_ok(
  $$select public.set_pos_device_branch(
    'a6200000-0000-4000-8000-000000000001',
    'ci-branch-bind-own',
    'a6300000-0000-4000-8000-000000000002'
  )$$,
  'an admin can assign their own active registered device'
);

select throws_ok(
  $$select public.set_pos_device_branch(
    'a6200000-0000-4000-8000-000000000001',
    'ci-branch-bind-unregistered',
    'a6300000-0000-4000-8000-000000000002'
  )$$,
  'P0001',
  'POS device is not registered to this user for this shop',
  'an unregistered device cannot be assigned'
);

select throws_ok(
  $$select public.set_pos_device_branch(
    'a6200000-0000-4000-8000-000000000001',
    'ci-branch-bind-other',
    'a6300000-0000-4000-8000-000000000002'
  )$$,
  'P0001',
  'POS device is not registered to this user for this shop',
  'a device registered to another user cannot be assigned'
);

select throws_ok(
  $$select public.set_pos_device_branch(
    'a6200000-0000-4000-8000-000000000001',
    'ci-branch-bind-revoked',
    'a6300000-0000-4000-8000-000000000002'
  )$$,
  'P0001',
  'POS device is not registered to this user for this shop',
  'a revoked device cannot be assigned'
);

select is(
  (select count(*)::integer
   from public.pos_device_branches
   where shop_id = 'a6200000-0000-4000-8000-000000000001'),
  1,
  'only the authorized active device receives a branch assignment'
);

select * from finish();
rollback;
