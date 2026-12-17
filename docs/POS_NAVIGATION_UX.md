# NexFix POS Navigation UX

**Status:** Implemented on the PR #320 feature branch; awaiting exact-head CI and physical Windows acceptance.  
**Date:** 2026-12-17

## Problem and goal

The POS had a long vertical list of destinations that made staff scroll to locate common work areas. The goal is to reduce page-finding time and navigation effort without changing route behavior, sale state, offline storage, role permissions, or business workflows.

## Research basis

- [W3C WCAG 2.2](https://www.w3.org/TR/WCAG22/) — keyboard operability, visible focus, understandable navigation, focus not obscured, and usable controls.
- [W3C WAI Accessibility Principles](https://www.w3.org/WAI/fundamentals/accessibility-principles/) — users should have more than one way to find content and should know their current location.
- [Android Developers: Build responsive navigation](https://developer.android.com/develop/ui/views/layout/build-responsive-navigation) — choose persistent drawer, rail, or compact drawer based on window size and destination count.
- [Shopify POS smart grid](https://help.shopify.com/en/manual/sell-in-person/getting-started/smart-grid) and [custom smart-grid templates](https://help.shopify.com/en/manual/sell-in-person/shopify-pos/customize-pos/smart-grid-management) — shortcut tiles and customizable frequent actions reduce repeated navigation.
- [Square POS redesign](https://squareup.com/us/en/the-bottom-line/inside-square/square-pos-redesign?country_redirection=true) — frequently used tools can be surfaced as shortcuts/favorites.
- [Toast menu hierarchy](https://support.toasttab.com/en/article/Get-Started-With-Menus) — use clear top-level groups with related destinations below; avoid unnecessary nesting because each extra selection adds effort.

These are design references, not a claim that NexFix implements those products' interfaces.

## NexFix navigation model

Use one-level task groups, not a long flat list and not deep fly-out menus:

1. Overview — Dashboard and Mobile Dashboard
2. Billing — POS/Sales, Mobile Sales, Quotations, Sales History, Exchanges
3. Inventory — Inventory, Kits/BOM, IMEI/Serial, Low Stock/Reorder, Price Tags
4. Credit — Customers, Credit Settle, Credit Statements
5. Purchasing & GRN — Suppliers, Supplier Payments, Purchases, GRN, GRN Report, Purchase Return and admin-only Purchase Return Report
6. Services — Repairs, Warranty Claims
7. Reports & Finance — Expenses, Reports, Salesman Commission, Cashier Balance Report, admin-only Day Close Report
8. Administration — Users, Permissions, Audit Log, CSV Import, Today Sales Links
9. Settings — Settings

The desktop sidebar remains persistent and independently scrollable. Groups expand/collapse; the current route's group is automatically expanded when the route changes. Overview and Billing start expanded; other groups start collapsed to reduce the initial menu height.

## Quick access

Keep five predictable shortcuts at the top: POS, Stock, Credit, GRN, Reports. Each shortcut is filtered through the same visibility rules as its destination; do not expose an inaccessible destination in quick access.

The existing command palette is the second discovery path:
- Ctrl+K / Cmd+K, header search, or sidebar search opens it.
- Search destinations, products, and IMEI/serial identifiers.
- Filter navigation results using the same `can(permission)` and admin-role checks as the sidebar.
- Include common Sinhala search terms/transliterations for Billing, Inventory, Credit, GRN and Settings.
- Arrow keys move through results, Enter opens, Escape closes.
- Treat it as a modal combobox/listbox: announce results, expose the active option, contain keyboard focus, and restore focus to the opening control.

## Compact-window behavior

On compact windows, use the existing modal sidebar drawer rather than trying to squeeze the full desktop sidebar into the content area. The drawer must:
- expose dialog semantics and a clear close action;
- close after selecting a destination or pressing Escape;
- keep Tab/Shift+Tab focus inside while open;
- return focus to the menu trigger after closing.

Do not add a bottom navigation bar for all destinations: this POS has substantially more than five top-level destinations. Keep the persistent drawer as the primary navigation and the five quick shortcuts as the compact fast path.

## Permission and data safety

- Do not change route paths or protected-route checks as part of navigation styling.
- Sidebar, quick shortcuts and command palette must use the existing page permission checks.
- Admin-only destinations remain admin-only.
- Navigation must not write sales, inventory, GRN, customer-credit or cloud data.
- Do not add Supabase tables or remote preference storage for menu state.
- Keep the existing POS route and offline-first data behavior unchanged.

## Deferred improvements

Only after physical usability testing:
- Consider user-configurable favorites/shortcut tiles if different cashier, manager and admin roles demonstrate different daily workflows.
- If preferences are persisted, use the existing local per-user settings mechanism; do not add a new cloud dependency or Supabase usage solely for menu preferences.
- Consider a compact icon-only desktop rail only if staff feedback shows the full sidebar consumes too much workspace.
- A full bilingual UI language switch is a separate localization project. For this iteration, Sinhala search aliases are included without changing all page labels.

## Acceptance checklist

- [ ] Admin, manager and cashier see only the destinations they are authorized to open.
- [ ] All visible sidebar destinations have valid routes and appear in command search.
- [ ] Quick shortcuts hide destinations not permitted to the current user.
- [ ] Current group opens after navigation; groups can still be manually collapsed.
- [ ] Ctrl+K, sidebar search, arrow navigation, Enter and Escape work.
- [ ] Dialog focus returns to its trigger; Tab does not escape the command palette or mobile drawer.
- [ ] Small window/mobile drawer closes after navigation and with Escape.
- [ ] Search works with English, Sinhala and common transliterations.
- [ ] Opening navigation does not clear or mutate an in-progress sale or offline data.
- [ ] Verify with actual Windows 10 and Windows 11 shop-PC display sizes and mouse/keyboard use.
