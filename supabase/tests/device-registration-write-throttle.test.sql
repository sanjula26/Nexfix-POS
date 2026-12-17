-- Isolated pgTAP coverage for low-write POS device registration.
-- Synthetic users only; transaction is rolled back and hosted Supabase is untouched.
begin;

select plan(11);

insert into auth.users (
  id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at
) values
(
  'a1100000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'device-write-throttle-admin@example.invalid',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now()
),
(
  'a1100000-0000-4000-8000-000000000002',
  'authenticated',
  'authenticated',
  'device-write-throttle-other@example.invalid',
  '',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now()
);

insert into public.shops (id, name)
values ('a2100000-0000-4000-8000-000000000001', 'Device Write Throttle Test Shop');

insert into public.shop_memberships (user_id, shop_id, role, active)
values
(
  'a1100000-0000-4000-8000-000000000001',
  'a2100000-0000-4000-8000-000000000001',
  'admin',
  true
),
(
  'a1100000-0000-4000-8000-000000000002',
  'a2100000-0000-4000-8000-000000000001',
  'admin',
  true
);

select set_config('request.jwt.claim.sub', 'a1100000-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1100000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);

select lives_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'an active shop admin can register a device'
);

select is(
  (select role from public.pos_shop_members
   where shop_id = 'a2100000-0000-4000-8000-000000000001'
     and user_id = 'a1100000-0000-4000-8000-000000000001'),
  'admin',
  'the cloud admin role is mirrored as the POS admin role'
);

select set_config(
  'test.expected_seen_at',
  (now() - interval '1 minute')::text,
  true
);
update public.pos_devices
set last_seen_at = current_setting('test.expected_seen_at')::timestamptz
where shop_id = 'a2100000-0000-4000-8000-000000000001'
  and device_id = 'ci-device-write-throttle';

select lives_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'a recently seen device can be re-registered'
);

select is(
  (select last_seen_at from public.pos_devices
   where shop_id = 'a2100000-0000-4000-8000-000000000001'
     and device_id = 'ci-device-write-throttle'),
  current_setting('test.expected_seen_at')::timestamptz,
  'registration does not rewrite a device heartbeat newer than 15 minutes'
);

update public.pos_devices
set last_seen_at = now() - interval '20 minutes'
where shop_id = 'a2100000-0000-4000-8000-000000000001'
  and device_id = 'ci-device-write-throttle';

select lives_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'a stale device heartbeat is refreshed'
);

select ok(
  (select last_seen_at >= now() - interval '1 second' from public.pos_devices
   where shop_id = 'a2100000-0000-4000-8000-000000000001'
     and device_id = 'ci-device-write-throttle'),
  'a device unseen for more than 15 minutes receives a fresh heartbeat'
);

update public.shop_memberships
set role = 'cashier'
where shop_id = 'a2100000-0000-4000-8000-000000000001'
  and user_id = 'a1100000-0000-4000-8000-000000000001';

select lives_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'registration still reconciles a changed membership role'
);


select is(
  (select role from public.pos_shop_members
   where shop_id = 'a2100000-0000-4000-8000-000000000001'
     and user_id = 'a1100000-0000-4000-8000-000000000001'),
  'member',
  'a cashier membership is mirrored as a POS member role'
);

select set_config('request.jwt.claim.sub', 'a1100000-0000-4000-8000-000000000002', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1100000-0000-4000-8000-000000000002","role":"authenticated"}',
  true
);

select throws_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'P0001',
  'POS device is already registered to another user',
  'another active shop member cannot take over a registered device'
);

select set_config('request.jwt.claim.sub', 'a1100000-0000-4000-8000-000000000001', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1100000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
update public.pos_devices
set revoked_at = now()
where shop_id = 'a2100000-0000-4000-8000-000000000001'
  and device_id = 'ci-device-write-throttle';

select lives_ok(
  $$select public.register_pos_device(
    'a2100000-0000-4000-8000-000000000001',
    'ci-device-write-throttle'
  )$$,
  'registration does not clear revocation metadata'
);

select ok(
  (select revoked_at is not null from public.pos_devices
   where shop_id = 'a2100000-0000-4000-8000-000000000001'
     and device_id = 'ci-device-write-throttle'),
  'a revoked device remains revoked after registration'
);

select * from finish();
rollback;
