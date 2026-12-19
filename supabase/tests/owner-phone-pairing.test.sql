-- Isolated pgTAP coverage for owner-only QR pairing lifecycle.
-- Synthetic users and shop only; transaction is rolled back.
begin;

select plan(21);

insert into auth.users (
  id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at
) values
(
  'a7100000-0000-4000-8000-000000000001',
  'authenticated','authenticated','pair-admin@example.invalid','',
  now(),'{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,now(),now()
),
(
  'a7100000-0000-4000-8000-000000000002',
  'authenticated','authenticated','pair-manager@example.invalid','',
  now(),'{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,now(),now()
);

insert into public.profiles (id,email,full_name,role)
values
('a7100000-0000-4000-8000-000000000001','pair-admin@example.invalid','Pair Admin','admin'),
('a7100000-0000-4000-8000-000000000002','pair-manager@example.invalid','Pair Manager','manager')
on conflict (id) do nothing;

insert into public.shops (id,name)
values ('a7200000-0000-4000-8000-000000000001','Owner Pairing Test Shop');

insert into public.shop_memberships (user_id,shop_id,role,active)
values
('a7100000-0000-4000-8000-000000000001','a7200000-0000-4000-8000-000000000001','admin',true),
('a7100000-0000-4000-8000-000000000002','a7200000-0000-4000-8000-000000000001','manager',true);

set local role service_role;

select has_table('public','phone_sales_pairings','pairing session table exists');
select ok(
  (select relrowsecurity from pg_class where oid='public.phone_sales_pairings'::regclass),
  'pairing table has RLS enabled'
);
select ok(
  not has_table_privilege('anon','public.phone_sales_pairings','SELECT'),
  'anonymous clients cannot read pairing rows directly'
);
select ok(
  not has_table_privilege('authenticated','public.phone_sales_pairings','SELECT'),
  'authenticated clients cannot read pairing rows directly'
);

select ok(
  not has_function_privilege('anon','public.create_phone_sales_pairing(uuid,uuid,text)','EXECUTE'),
  'anonymous clients cannot execute pairing creation'
);
select ok(
  not has_function_privilege('authenticated','public.create_phone_sales_pairing(uuid,uuid,text)','EXECUTE'),
  'authenticated clients cannot execute pairing creation'
);
select ok(
  has_function_privilege('service_role','public.create_phone_sales_pairing(uuid,uuid,text)','EXECUTE'),
  'only service role can execute the PostgREST pairing wrapper'
);

select lives_ok(
  $$select * from public.create_phone_sales_pairing(
    'a7100000-0000-4000-8000-000000000001',
    'a7200000-0000-4000-8000-000000000001',
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    '123456'
  )$$,
  'active shop admin can create a pairing request'
);

select is(
  (select state from public.phone_sales_pairings
   where pairing_hash='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
  'pending',
  'new pairing starts pending'
);

select ok(
  (select expires_at <= now() + interval '5 minutes'
          and expires_at > now() + interval '4 minutes'
   from public.phone_sales_pairings
   where pairing_hash='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
  'pairing request expires after approximately five minutes'
);

select throws_ok(
  $$select * from private.create_phone_sales_pairing(
    'a7100000-0000-4000-8000-000000000002',
    'a7200000-0000-4000-8000-000000000001',
    'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
  )$$,
  'P0001',
  'Only an active shop administrator can pair an owner phone',
  'manager cannot create owner pairing request'
);

select is(
  (select count(*)::integer from public.claim_phone_sales_pairing(
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA','Owner Android'
  )),
  1,
  'phone can claim the QR once'
);

select is(
  (select verification_code from public.phone_sales_pairings
   where pairing_hash='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
  '123456',
  'phone receives the same six-digit visual code shown on the POS'
);

select is(
  (select count(*)::integer from private.claim_phone_sales_pairing(
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA','Second browser'
  )),
  0,
  'same QR cannot be claimed twice'
);

select throws_ok(
  $$select public.approve_phone_sales_pairing(
    'a7100000-0000-4000-8000-000000000002',
    (select id from public.phone_sales_pairings
     where pairing_hash='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
  )$$,
  'P0001',
  'Only an active shop administrator can approve an owner phone',
  'manager cannot approve owner phone'
);

select ok(
  private.approve_phone_sales_pairing(
    'a7100000-0000-4000-8000-000000000001',
    (select id from public.phone_sales_pairings
     where pairing_hash='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
  ),
  'shop admin can approve a claimed phone'
);

select is(
  (select count(*)::integer from public.exchange_phone_sales_pairing(
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
  )),
  1,
  'approved phone exchanges pairing secret for a session'
);

select is(
  (select state from public.phone_sales_pairings
   where session_hash='CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'),
  'paired',
  'successful exchange creates paired session'
);

select is(
  (select count(*)::integer from private.exchange_phone_sales_pairing(
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD'
  )),
  0,
  'pairing secret cannot be exchanged a second time'
);

select ok(
  public.revoke_phone_sales_pairing(
    'a7100000-0000-4000-8000-000000000001',
    (select id from public.phone_sales_pairings
     where session_hash='CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
  ),
  'shop admin can revoke paired phone'
);

select is(
  (select session_hash from public.phone_sales_pairings
   where state='revoked' and phone_label='Owner Android'),
  null::text,
  'revocation deletes the stored session hash'
);

select * from finish();
rollback;
