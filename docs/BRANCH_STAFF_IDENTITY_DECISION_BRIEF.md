# Issue #259 — Staff Cloud Identity Decision Brief

**Status:** Design proposal only — owner decision required before schema, Auth, RLS, or production changes  
**Prepared:** 2026-12-08  
**Reviewed baseline:** `main` at `a9a3447047830252a2ccf6316b8c90cf9af989bb`

## 1. Decision needed

Choose how NexFix proves the identity and branch scope of the person using a POS terminal when several local POS employees share a Windows PC.

The existing local POS login must remain distinct from Supabase Auth. A local role label, local employee ID, branch ID, URL parameter, localStorage value, or renderer-supplied `device_id` is not a trusted server identity.

**No option is approved yet.** This document recommends a direction for owner review; it does not authorize a database schema, migration, Auth-account provisioning, policy change, production setting change, or data write.

## 2. Verified current constraints

- `src/lib/supabase.ts` creates one persistent Supabase client using one durable Auth storage adapter. Electron stores that session through the secure desktop storage IPC.
- `src/lib/cloudAuth.ts` uses that same client/session to restore the Cloud account, register the POS device, and initially provision the private updater device token.
- The updater's high-entropy device token is subsequently stored separately using the desktop secure-storage API and can operate independently of the interactive Auth session. It must not be repurposed as a staff/data-access credential.
- `src/lib/cloudSync.ts` performs direct table reads and cloud RPC calls using the shared Supabase client. The full POS snapshot is still read through a direct `pos_state_snapshots` SELECT and uploaded through `upsert_pos_snapshot`.
- The branch-binding migration stores `pos_device_branches(shop_id, device_id, branch_id)`, but its SELECT policy is shop-member scoped. Several write RPCs accept a renderer-supplied device ID and compare it with this table. This is not cryptographic proof of the terminal.
- The current snapshot SELECT policy in `20260911002628_optimize_rls_auth_evaluation.sql` is shop-member scoped. The snapshot contains operational state beyond local credentials, so this is a cross-branch exposure path if non-admin staff can read it.
- Existing design notes and the 2026-11-17 read-only production audit recorded six active devices sharing one Cloud Auth identity, with only three device-to-branch bindings. Treat those counts as a dated observation, not a current live count.
- The connected staging project was previously confirmed to be a minimal fixture, not a complete NexFix production-schema clone. Full isolated staging is still a prerequisite.

## 3. Options

### Option A — Individual Cloud Auth identity per staff member

Each staff member who needs cloud access signs in with their own Supabase Auth identity. Server-side membership/branch grants determine the data they can access. Cloud Admin all-branch access is an explicit server-side privilege; managers and other staff receive only explicitly assigned branches.

**Advantages**
- Native Supabase `auth.uid()` gives RLS a distinct, cryptographically authenticated person identity.
- Direct PostgREST reads can remain available where carefully scoped RLS policies are practical.
- Individual attribution, revocation and branch-grant changes are easier to audit.
- Does not require every branch data read to be converted to an RPC-only API.

**Costs and constraints**
- Staff need individual Cloud accounts and a clear sign-in / sign-out workflow; offline local POS login remains available, but cloud operations need a valid staff Cloud session.
- The current single Supabase client cannot be casually switched between staff and updater users. Create isolated Auth clients and storage namespaces: one updater/recovery client and one staff/data client. Staff sign-out or refresh must not overwrite, sign out, restore or rotate the updater session.
- Never use the updater device token as a staff credential. Keep the two token lifecycles and IPC capabilities separate.
- A Cloud account left signed in on a shared terminal grants that account's server permissions to whoever can use the terminal. Require staff session lock/re-auth or a safe sign-out on local user/shift change; do not assume local POS logout revokes a Cloud identity.
- Local POS role remains a separate local permission layer. Server authorization must derive from the authenticated Cloud identity and server-side grants, never from a client-supplied local role. If the Cloud account and local POS user are inconsistent, fail closed for cloud-sensitive actions rather than silently treating one as the other.
- If strict terminal-specific branch restriction is required in addition to person-level grants, the terminal also needs a server-verifiable device credential. A raw `device_id` remains insufficient.

### Option B — Server-issued short-lived staff/device authorization credential

A trusted backend issues a short-lived, signed credential after verifying the employee, shop, branch grants and device authorization. Every branch-sensitive RPC validates it. Direct table reads that cannot validate this credential are removed or blocked and replaced with narrow server APIs.

**Advantages**
- Can preserve one shared updater Auth account while introducing a separate staff/device authorization lifecycle.
- Can encode a narrow branch scope and short expiry, with backend-controlled issuance and revocation.
- Can support terminals or staff that do not have individual Supabase Auth accounts.

**Costs and constraints**
- A renderer-supplied ID or locally generated token is not sufficient. Credential issuance, signing keys, expiry, revocation and secure storage must be designed first.
- The current client makes many direct table reads. Any table path that bypasses credential validation must be denied; otherwise an RPC-only design is incomplete.
- Every relevant RPC, legacy overload, view, trigger, child-table read and write path must validate the same credential and related parent branch.
- This is a larger migration than it first appears. A missed direct SELECT or legacy RPC would bypass the new boundary.
- Do not reuse the updater's device token or updater authorization RPC. The updater credential has a different purpose, lifetime and trust boundary.

## 4. Recommendation for owner review

**Prefer Option A as the primary person-identity model**, with explicit server-side branch grants and isolated updater/staff Auth clients.

Reasons:
1. The central unresolved risk is that six terminals historically shared one `auth.uid()`; individual identities directly solve that person-identity ambiguity.
2. Supabase RLS can authorize direct reads using authenticated identity and branch grants without introducing a second custom token protocol across every data endpoint.
3. Individual identity provides useful staff attribution and straightforward revocation.
4. The existing updater device token is already independent after initial provisioning, so it can remain a separate native updater credential while the staff/data session is isolated.

This recommendation is **not** a recommendation to merge local POS login with Supabase Auth. Local POS login, offline operation, local password hashes and local role checks remain separate. Staff Cloud Auth is a second identity for cloud authorization only.

If the owner does not want individual Cloud accounts for staff, Option B is the alternative, but it must be treated as an RPC-only authorization architecture with complete endpoint inventory and a separate credential design—not as a quick RLS patch.

## 5. Proposed authorization contract

Regardless of option:

- Active Cloud membership is required for the selected shop.
- Branch access comes only from active server-side grants. Manager is not automatically all-branch; all-branch access is reserved for active Cloud Admin or a future explicitly approved owner entitlement.
- A branch grant cannot be widened by changing local state, URL/query filters, RPC arguments, device IDs or local role labels.
- Where device binding is used as a security condition, the server must authenticate the device credential; a plain renderer-supplied device ID is not sufficient.
- Parent-child rows inherit authorization from the parent branch (sales → sale items/payments; purchases → purchase items; repairs → parts/warranty where applicable).
- Repairs without reliable historical branch attribution remain owner/admin-only until a defensible backfill is approved.
- Full shop-wide snapshots and shop-wide backup/restore remain Cloud Admin-only until a safe branch-scoped sync protocol replaces them. Do not add a permissive policy beside an existing policy; PostgreSQL permissive policies OR together.
- Customer profiles, invoices, settlements and credit follow the owner decisions already recorded in Issue #259: Owner/Admin may see the canonical shop-wide picture; branch staff see only explicitly linked profiles and branch invoices/settlements, with server-computed branch-only outstanding amounts. Branch FIFO allocations must not cross branch boundaries.
- Revocation or inactive membership/grant/device must deny the next server request. Cached data and offline queues are not authorization.
- Offline queue entries retain immutable shop, branch, actor/device context and idempotency keys. Replay after reassignment or account change must be rejected, not silently rerouted.

## 6. Mandatory negative-test contract

Use synthetic Branch A and Branch B fixtures and separate authenticated identities. Test direct PostgREST access as well as every RPC and legacy overload.

| Actor / scenario | Expected result |
|---|---|
| Branch A cashier reads Branch A sales/GRNs/stock/units | Allow only permitted Branch A rows |
| Branch A cashier changes filter or supplies Branch B UUID | Branch B rows denied / invisible |
| Branch A guesses Branch B sale or GRN parent ID and reads child rows | Denied |
| Branch A attempts Branch B write, reassignment or transfer endpoint | Denied; no partial mutation |
| Branch B identity attempts Branch A data | Denied |
| Manager with grants A+B | Only A and B; never an implicit all-branch scope |
| Cloud Admin with active membership | All authorized branches |
| Inactive/revoked membership or branch grant | Denied on next request |
| Revoked/inactive device credential, if device credential is adopted | Denied on next request |
| Client changes local role, employee ID, URL, localStorage or device ID | No increase in server privileges |
| Staff signs out / changes local POS user | Staff cloud session is locked or re-authenticated; updater token/session remains intact |
| Updater refresh, app restart or updater recovery | Does not sign in as a staff member or overwrite the staff session |
| Offline queue created in A then device/user switches to B | A queue is not replayed as B; reject/quarantine with a clear recovery path |
| Branch staff reads full shop snapshot or shop-wide backup | Denied |
| Repair with missing/ambiguous branch attribution | Not visible to branch-only users |
| Existing single-branch shop | Backward-compatible only after explicit regression coverage |

Also test expired credentials, token replay, concurrent refresh, app restart, two staff accounts on one Windows profile, and a Cloud Admin session accidentally left active while a cashier uses the local POS.

## 7. Safe implementation sequence after owner decision

1. **Decision gate:** owner selects Option A or B and confirms staff Cloud account provisioning, branch grants, shift/session UX and whether terminal-level restriction is also required.
2. **Inventory gate:** enumerate every direct table read, view, RPC overload, Edge Function, export, snapshot, backup and offline queue path. Reconcile repository migrations with deployed production definitions.
3. **Staging gate:** provision an isolated disposable database with the complete current schema and synthetic Branch A/B data. Do not copy production customer or sales data into staging.
4. **Identity foundation:** implement the selected identity mechanism in a feature branch. For Option A, first isolate updater Auth storage/client from staff Auth storage/client and test restart/refresh/sign-out independence.
5. **Server enforcement:** add branch grants and replace all applicable SELECT/INSERT/UPDATE/DELETE policies and RPC checks in one reviewed migration set. Avoid overlapping permissive policies.
6. **Snapshot transition:** replace staff use of the full shop snapshot with normalized branch-scoped synchronization or a separately designed branch snapshot protocol. Keep the full snapshot admin-only until the replacement is proven.
7. **Client/offline transition:** partition cache and queues by shop + branch + actor; clear/quarantine stale data before rendering; enforce safe replay and restore rules.
8. **Verification:** run direct PostgREST and RPC negative tests, clean migration replay, security audit, CI, Windows build/QA, then physical Windows Branch A/B acceptance.
9. **Release gate:** deploy only after compatible desktop build, backup/recovery validation, production rollout plan and explicit owner approval.

## 8. Explicitly out of scope for this design-only PR

- No Supabase migration, schema, RLS, grant, Auth user or production setting changes.
- No production data inspection or writes.
- No local POS login/password redesign.
- No updater token reuse or updater credential change.
- No change to customer credit policy beyond the already recorded owner decisions.
- No merge, release, R2 upload, Google Drive write or EXE publication.

## 9. Source files reviewed

- `src/lib/supabase.ts` — single Supabase client and secure Electron Auth storage adapter.
- `src/lib/cloudAuth.ts` — Cloud session restore and updater token provisioning.
- `src/lib/cloudSync.ts` — shop membership, direct data reads, RPCs and full-state snapshot sync.
- `src/pages/Settings.tsx` — current local-role-gated device branch assignment UI.
- `supabase/migrations/20261009083000_bind_pos_devices_to_branches.sql` — device binding table, member SELECT policy and branch-aware write wrappers.
- `supabase/migrations/20260914071540_bridge_cloud_snapshot_to_shop_memberships.sql` — device registration and snapshot RPCs.
- `supabase/migrations/20260911002628_optimize_rls_auth_evaluation.sql` — shop-member snapshot SELECT policy.
- `docs/BRANCH_DATA_ISOLATION_PLAN.md` and `docs/BRANCH_DATA_ISOLATION_IMPLEMENTATION_PLAN.md` — existing branch isolation contracts.

**Bottom line:** decide the trusted staff identity model first. Do not ship a policy-only snapshot fix, client-side branch filtering, or a raw-device-ID authorization patch.
