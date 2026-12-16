# Branch Data Isolation — Source Audit (2026-12-16)

Status: read-only source audit; **not** proof of live exploitability or production database state.
Related blocker: https://github.com/sanjula26/Nexfix-POS/issues/259
Audited PR #320 source baseline: `938690a4a6251b9fca7d91519b8800c5d0cfdff0`.

## Executive result

The branch model and several branch-aware transaction RPCs exist, but branch-only cloud access is **not safe to enable** yet. The current SQL contains shop-member SELECT policies on branch-owned or branch-sensitive records. A client-side branch filter, local POS role, or device-to-branch binding does not replace server-enforced per-user branch authorization.

No SQL migration, application code, production query, data write, grant, RLS policy, device assignment, or release was changed during this audit.

## Confirmed source findings

| Area | Source-level finding | Risk / required gate |
|---|---|---|
| Core tenant tables | The baseline tenant SELECT policies use `public.is_shop_member(shop_id)` for products, customers, sales, repairs, inventory units, purchases, purchase items, sale items, sale payments, quotations, quotation items, warranty claims, expenses, day sessions, audit log and counters. | Shop membership is not branch authorization. Classify each table as shop-shared or branch-private, then enforce branch scope in RLS and parent-child policies. |
| Branch catalogue and stock | The branch-model migration uses shop-member SELECT policies for `branches` and `branch_stock`. | Branch members can be exposed to other branches' stock/listing unless policy is narrowed or data is intentionally owner-only. |
| Stock transfers | `stock_transfers` and `stock_transfer_lines` are readable by shop members. The transfer header stores both source and destination branch IDs. | A branch member should see a transfer only when authorized for the relevant end(s); line access must follow the authorized header. |
| Full POS snapshot | `pos_state_snapshots` SELECT remains shop-member scoped in the initial snapshot migration. Later hardening makes publishing admin-only but does not itself replace the original member-read policy. | A single shop-wide snapshot can disclose another branch's operational data. Keep snapshot read unavailable to branch-only roles until a branch-safe protocol or explicit privileged-only read policy is verified. |
| Cloud member identity | Device-to-branch binding is present, but no explicit cloud-member-to-branch grant relation is defined in the reviewed branch model. | Device assignment alone cannot scope a shared cloud identity to an individual employee. Effective access needs explicit user grant intersected with active device binding. |
| Device assignment RPC | `set_pos_device_branch` validates shop role and active target branch in the reviewed source, but the function itself does not prove that the supplied device ID is currently registered and not revoked. | Bind only a verified active device owned by the authenticated shop/member; reject unknown, foreign-shop and revoked device IDs. |
| Repairs / warranty | The reviewed schema and plan identify repairs and warranty history without a durable branch key. Repair delivery can rely on current device branch while the repair record itself is branchless. | Do not expose repair/warranty history to branch-only staff until a trustworthy branch attribution/backfill and immutable offline-queue metadata are defined. |
| Customer / credit / supplier / quotation data | Existing project decisions leave some of these datasets shop-shared or undecided. | Do not silently split customer balances, settlements or supplier history by branch. Obtain owner decision for the sharing matrix before schema or RLS changes. |
| Offline sync / cache | Device binding and branch IDs appear in several normalized transaction paths, but a shop-wide snapshot and branchless or incomplete queued operations remain separate paths to review. | Revalidate original shop/branch/device/actor on replay; never reroute stale queued work after device reassignment. Partition local cache and quarantine stale branch data. |

## Source files inspected

- `supabase/production_security.sql`
- `supabase/003_sync_snapshot.sql`
- `supabase/migrations/20260914071540_bridge_cloud_snapshot_to_shop_memberships.sql`
- `supabase/migrations/20260923180000_harden_cloud_snapshot_admin_only.sql`
- `supabase/migrations/20261009080000_add_branch_model_and_backfill.sql`
- `supabase/migrations/20261009081500_add_branch_aware_transaction_rpcs.sql`
- `supabase/migrations/20261009083000_bind_pos_devices_to_branches.sql`
- `supabase/migrations/20261009084500_add_branch_provisioning_rpc.sql`
- `supabase/migrations/20261014091202_enforce_registered_device_branch_binding.sql`
- `supabase/migrations/20261014093600_enforce_grn_device_branch_binding.sql`
- `supabase/migrations/20261110120537_add_expected_branch_stock_guard.sql`
- `docs/BRANCH_DATA_ISOLATION_IMPLEMENTATION_PLAN.md`
- GitHub Issue #259.

This was a static source review of the PR branch. It did not impersonate a second employee identity, execute PostgREST requests against staging/production, or inspect live customer/stock data. The effective deployed policy set must be confirmed separately in a disposable or isolated staging database before implementation.

## Required owner decisions before a migration

1. Confirm whether product catalogue and pricing are shared across branches, and whether purchase cost/supplier details are visible to branch staff.
2. Decide whether customers, credit balances, credit collections, quotations and warranty history are shop-wide or branch-private. Keep customer credit as one authoritative ledger unless the owner explicitly approves a different accounting model.
3. Confirm whether a cloud account may be shared across terminals. Recommended safe default: distinct cloud identities for staff; where shared identity is unavoidable, intersect the user's explicit grants with each device's active branch binding.
4. Confirm whether a manager may have multiple explicit branch grants or whether cross-branch management is an owner-only privilege.

## Staging-only implementation sequence

1. Inventory all tables, views, materialized views, RLS policies, grants, SECURITY DEFINER / INVOKER RPCs, triggers, Edge Functions, snapshot endpoints and offline queue payloads.
2. Build disposable synthetic fixtures for Shop A with Branch A and Branch B, two staff identities, two registered devices, one owner identity, and deliberately cross-branch IDs.
3. Implement a private authorization helper with fixed empty `search_path`, strict `auth.uid()`, active shop membership, active branch grant and active registered-device binding. Revoke PUBLIC/anon execution and grant only what RLS/RPCs require.
4. Apply branch-aware SELECT and write policies to branch-private parent tables; child rows must authorize through their parent. Scope transfer visibility to authorized source/destination branches.
5. Gate full-shop snapshots to explicit owner/admin until a branch-safe sync format exists.
6. Test direct PostgREST reads/writes, RPC argument forgery, joins/views, revoked memberships/devices, inactive branches, two devices under one cloud identity, stale offline replay, backup/restore and Owner Web all-branch calls.
7. Verify rollback in the disposable environment. Only after review and explicit owner approval should a migration be considered for production.

## Minimum negative acceptance tests

- Branch A cannot select Branch B sales, sale items/payments, purchases/GRNs, expenses, sessions, stock, units, adjustments, repairs, warranty or transfer data by changing filters or IDs.
- Branch A cannot mutate Branch B rows or move a row to Branch B by changing a client-supplied `branch_id`.
- A transfer is not visible to unrelated Branch C and cannot be completed unless both ends are authorized according to the approved role policy.
- A revoked or unknown device cannot be bound or used for branch RPCs.
- A cloud user assigned only Branch A cannot use a Branch B device to expand access; a shared user on two devices is constrained by each active device binding.
- A branch-only user cannot download the full-shop POS snapshot or call Owner Web all-branch RPCs.
- A queued operation created on Branch A is rejected/quarantined if the device is reassigned to Branch B before replay; it is never re-attributed to Branch B.
- Repair delivery and warranty access fail closed until the repair's immutable branch ownership is represented and validated.
- Owner/admin cross-branch access remains explicitly authorized and audited.

## Release gate

Issue #259 remains open. Keep detailed reports Admin-only and do not enable branch-only manager/cashier/technician cloud access until the staging negative tests pass and the owner-approved sharing matrix is implemented. No production schema/data change is authorized by this source audit.


## External security guidance cross-check — 2026-12-16

Reviewed current official documentation:

- Supabase Row Level Security: https://supabase.com/docs/guides/database/postgres/row-level-security
  - Enable RLS and align table grants for every exposed table.
  - Write explicit policies for each operation and name the target role (for example, `TO authenticated`).
  - For authorization that reads another table, use a narrowly scoped helper where appropriate; Supabase recommends `SECURITY DEFINER` with `SET search_path = ''` and schema-qualified references, and warns about recursive policy evaluation.
  - Add pgTAP tests under `supabase/tests/` and run `supabase test db`.
  - Test denied SELECT by asserting zero rows (a SELECT policy filters rows rather than necessarily raising an exception); test denied writes with the appropriate error/unchanged-row assertions. An allowed write test must assert the returned row, not merely that the statement raised no error.
  - Wrap stable helper calls such as `auth.uid()` in `(select ...)` where appropriate so the planner can evaluate them once per statement; index columns used by policies.
- Supabase API security: https://supabase.com/docs/guides/api/securing-your-api
  - RLS does not automatically protect RPC execution. Review function EXECUTE grants and every SECURITY DEFINER function separately.
- PostgreSQL CREATE FUNCTION security guidance: https://www.postgresql.org/docs/current/sql-createfunction.html
  - SECURITY DEFINER functions must not resolve object names through schemas writable by untrusted users; pin a safe search_path and schema-qualify references.

These sources support the staging test approach only. They do not prove NexFix production policy state and do not authorize a production migration. No SQL or grants were changed.
