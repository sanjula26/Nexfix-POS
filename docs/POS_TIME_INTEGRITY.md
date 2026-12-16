# POS Time Integrity and Clock-Change Protection

Status: implementation added to PR #320 (migration and client changes are in the feature branch); local CI verification is pending. The migration has NOT been applied to staging or production, and no Windows settings or shop-PC configuration has been changed.

## Confirmed source findings (2026-12-16)

- Online sale completion maps the saved sale date from the cloud row's `created_at` when returned by the cloud transaction. This is the strongest existing timestamp path.
- Offline sale completion falls back to the local `completeSale` path, which creates `Sale.date` with `new Date().toISOString()`. The Windows PC clock therefore influences the timestamp assigned to a new offline bill.
- Credit settlements, supplier payments, audit events, GRN/PO activity, returns, sessions and other operational events also use local `new Date().toISOString()` in the local store.
- Offline/local fallback bill numbers include a date prefix (`NFX-YYYYMMDD-####`) generated from the device clock; the cloud atomic sale path generates its bill number using the server transaction timestamp in UTC.
- Existing sale timestamps are stored as ISO instants and are not rewritten merely because the Windows clock's date/time is changed. However, display and reporting use the PC's current timezone in `toLocaleDateString`, `toLocaleTimeString`, local date getters and `dkey`. Changing the PC timezone can therefore move an existing timestamp to a different displayed calendar date and can change date-filter/report grouping.
- Changing only the PC clock date/time does not normally rewrite existing stored ISO strings. It can affect new offline records, bill-number date prefixes, report presets such as Today, and any logic that asks for the current date. A timezone change is a separate issue and can change how old timestamps are grouped.

## Required design

1. **Keep event time immutable.** Every sale, settlement, refund, GRN receipt, stock movement and audit event must retain its original recorded UTC instant. Never recalculate historical event timestamps from the current Windows clock or timezone.
2. **Persist business date separately.** Store the shop's IANA timezone (Sri Lankan default: `Asia/Colombo`) and the event's business calendar date at creation. Reports filter by the persisted business date, not by the PC's later timezone setting.
3. **Online trusted time.** Use the database/server-generated timestamp for online commits. Preserve it as the authoritative server-accepted time. Keep client-submitted time separately for diagnostics where useful.
4. **Offline honest time.** When offline, record the device wall-clock timestamp and label its provenance as unverified. Keep the last trusted server-time anchor and a monotonic elapsed-time sample while the app process is running. Do not claim that a local PC clock can provide cryptographically trusted time while fully offline.
5. **Clock anomaly detection.** The current PR implementation compares `Date.now()` progression with `performance.now()` in the running POS renderer. A detected jump greater than 15 seconds is written to the POS audit log and flagged on subsequent sale records for that app session. The monitor deliberately resets rather than interpreting long suspension gaps as clock changes. It cannot detect changes while the app is closed or reliably during long sleep/suspension. On Windows, the built-in `Microsoft-Windows-Time-Service/Operational` event log is supporting evidence; it is not tamper-proof because a local administrator can alter or clear local logs.
6. **Reconciliation after reconnect.** Save server-received time as a separate field when queued offline events synchronize. If the offline event time differs materially from the server time or the trusted anchor, flag it for admin review. Do not silently replace the original event time or historical business date.
7. **Protect report output.** Show the shop timezone in report metadata, use one shared timezone-aware date formatter/parser across POS, Sales History, credit receipts, GRN and Report Center, and add tests proving that changing the Windows timezone does not move a saved bill between report dates.
8. **Preserve legacy history.** Do not rewrite historic `created_at` values. Legacy cloud rows receive a separate `business_date` derived from their existing server-recorded `created_at` in the shop timezone and are labelled `legacy_server_recorded`; this is not represented as a recovered original offline event time. If an old offline sale synced late, its true original timestamp can only be recovered from a retained local backup/record, not inferred from the old cloud row.

## Acceptance tests required before release

- Create an online bill, change Windows date/time and timezone, restart POS, and verify the original bill date/time and report day remain unchanged.
- Create an offline bill while online time is unavailable; change the clock while POS remains open; verify the monotonic clock detects the jump and the event is flagged.
- Restart while offline with the clock moved backward and forward; verify the POS warns that time cannot be trusted, preserves offline operation according to the shop's policy, and does not silently backdate or rewrite previous bills.
- Reconnect and sync; verify server-received time is stored separately and the original offline event timestamp remains unchanged.
- Repeat for credit settlement, refunds, GRN processing, stock movement and audit history.
- Verify date-only filters and daily/monthly XLSX/PDF totals are stable under a different Windows timezone.

## Research

- Microsoft documents that Windows Time synchronizes system clocks using NTP: https://learn.microsoft.com/en-us/windows-server/networking/windows-time-service/how-the-windows-time-service-works
- Microsoft documents Windows time traceability logs, including events for system-clock changes and the Operational event channel: https://learn.microsoft.com/en-us/windows-server/networking/windows-time-service/windows-time-for-traceability
- RFC 3339 recommends UTC for interoperability and requires a stated relationship to UTC for timestamps: https://www.rfc-editor.org/rfc/rfc3339

## Implementation added in PR #320

The following additive implementation is now present in the feature branch:

- `shops.business_timezone` defaults to `Asia/Colombo`. Each new sale snapshots the shop timezone into `sales.business_timezone`.
- `sales.business_date` stores the stable shop-calendar date. `created_at` remains the server-created timestamp; it is not rewritten.
- `sales.client_created_at` and `sales.client_timezone` retain the original device-reported event instant and device timezone for diagnostics.
- `sales.server_received_at` records when the server first received the sale, separately from the client event time.
- `sales.time_source` distinguishes `server_confirmed`, `offline_device_unverified`, and `legacy_server_recorded`.
- `sales.client_bill_no` retains the original offline/local receipt number as a reconciliation reference. `sales.bill_no` remains server-issued to avoid duplicate bill numbers across multiple offline devices.
- A `BEFORE INSERT` trigger supplies business date/time metadata for older clients that continue using the legacy RPC.
- Owner Web shop-level and branch-level daily sales aggregates, refresh helpers, invoice date filters and invoice date display now use `business_date`; offline invoice rows display the original event time with an explicit unverified-time label.
- New clients call `complete_sale_atomic_for_device_branch_with_time`. It delegates the actual sale to the existing device/branch-bound RPC, retaining the existing membership and branch checks, then saves the time metadata in the same transaction.
- The offline queue now carries the original local sale timestamp and bill number. If the local sale record is missing its timestamp, the queue is left pending rather than syncing an invented timestamp.
- POS date keys, date formatting, period presets and inclusive report filters now use the fixed shop timezone (`Asia/Colombo`) rather than the Windows PC timezone. Sales History, Dashboard, cashier/day-end totals, Report Center, P&L, recorded-tax, daily series, forecast and operations report calculations use the stored business date where available.
- Report Center CSV/XLSX Sales sheets include business date, event time, server-received time, time-source, clock-anomaly flag and original local bill number. Local legacy sales without provenance are labelled `legacy_time_source_unknown` rather than incorrectly claiming a server-confirmed timestamp. Phone Sales reads/filter by `business_date` and returns the offline event time when available.
- SQL regression coverage is added in `supabase/tests/sale-time-integrity.test.sql`; UI/date regression coverage is added in `tests/reporting.test.ts`.

## Known limits and remaining work

- The migration backfills historic cloud rows using `created_at` converted to the shop timezone and marks them `legacy_server_recorded`. If an old offline bill reached the cloud later than the original sale, the original event time cannot be reconstructed from the old cloud row alone. The migration leaves `created_at` unchanged and does not claim to recover missing historical offline timestamps.
- Offline device time remains untrusted. A manual clock change while the POS is closed, or a device that stays suspended for a long period, cannot be reliably detected by the current in-app monitor. Offline sales are always labelled `offline_device_unverified`; admins should review flagged records.
- The POS currently uses `Asia/Colombo` as its client-side business-timezone default. A timezone settings UI for shops in other countries is not included in this PR; the database shop timezone must be configured deliberately before using another timezone.
- This first implementation covers sale/bill dates and the sales reports that depend on them. Credit settlements, GRNs, refunds, expenses, stock movements and audit events still need the same explicit event-time/business-date treatment in a later reviewed pass.
- CI has not yet verified the new migration and code in this branch. The migration is code only; it has not been applied to staging or production.

## Implementation boundary

This is a backward-compatible, additive migration in PR #320, approved for code preparation and automated tests only. Do not apply it to staging or production, merge the PR, or publish a release without separate explicit approval. Normal offline sales remain available, but offline timestamps are clearly marked unverified.


## CI verification — 2026-12-17

The first migration-only database-test run stopped before database startup because `supabase/setup-cli@v1` attempted to resolve `version: latest` and GitHub returned `rate limit exceeded`. The workflow was updated to `supabase/setup-cli@v3` with `version: v2.stable`. The updated action successfully installed the CLI and the local migration replay/pgTAP run passed.

Exact-head verification for `edd66ad8ce0608d829e3fd3c7227809b51d014e1` (PR #320):

| Workflow | Run | Result |
| --- | ---: | --- |
| POS Security Audit | 49914602636 | Passed |
| Owner Web CI | 49914602500 | Passed |
| Supabase Local Database Tests | 49914602567 | Passed |
| Nexfix POS CI | 49914602512 | Passed |
| Windows Desktop Build (No Publish) | 49914602560 | Passed |
| Windows Desktop QA (No Publish) | 49914602518 | Passed |

All six workflow jobs completed successfully; no failed or cancelled steps were reported. The Supabase job rebuilt the local schema, replayed the migration and completed pgTAP tests. The Windows build and QA generated and verified installer/portable EXE artifacts without publishing them. The final follow-up also exposes the clock-anomaly flag in POS and Owner Web sales exports.

References: [Supabase CLI v3 migration guidance](https://supabase.com/docs/guides/local-development/cli/migrating-to-v3) and [Supabase setup-cli action](https://github.com/supabase/setup-cli).
