# POS Time Integrity and Clock-Change Protection

Status: design and source-audit findings only. No Windows settings, production database schema, or shop-PC configuration has been changed.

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
5. **Clock anomaly detection.** In the Electron main process, monitor wall-clock progression against a monotonic clock while the app is open. Record forward/backward jumps and timezone changes as audit events. On Windows, inspect the built-in `Microsoft-Windows-Time-Service/Operational` event log as supporting evidence; the OS records system-clock changes made through `SetSystemTime`. This is diagnostic evidence, not a tamper-proof guarantee because a local administrator can alter or clear local logs.
6. **Reconciliation after reconnect.** Save server-received time as a separate field when queued offline events synchronize. If the offline event time differs materially from the server time or the trusted anchor, flag it for admin review. Do not silently replace the original event time or historical business date.
7. **Protect report output.** Show the shop timezone in report metadata, use one shared timezone-aware date formatter/parser across POS, Sales History, credit receipts, GRN and Report Center, and add tests proving that changing the Windows timezone does not move a saved bill between report dates.
8. **Preserve legacy history.** Do not rewrite old bill dates during migration. Records that lack timezone provenance must be marked legacy/unknown rather than guessed. A migration can set the shop timezone for future events while leaving historic raw timestamps intact.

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

## Implementation boundary

The first implementation should be local-first and additive: add a shop timezone setting with a safe default, persist business-date/time provenance on new operational events, add Electron clock-anomaly monitoring, and add regression tests. Server schema/RLS work is a separate reviewed migration and must not be applied to production as part of this report/payment PR. The design must not block normal offline sales solely because the network is unavailable, but it must clearly flag time-unverified records.
