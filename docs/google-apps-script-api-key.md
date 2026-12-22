# Google Apps Script transport API key — current configuration

The current Nexfix POS Google Drive backup integration **does use a shared transport API-key value**. Older notes that say no API key is used are obsolete.

## Exact configuration names

- Apps Script **Script Property**: `NEXFIX_BACKUP_API_KEY`
- POS build-time environment variable: `VITE_GOOGLE_BACKUP_API_KEY`
- Current Apps Script version in GitHub `main`: **3.3.5**
- Current POS version gate in `src/lib/driveSync.ts`: **3.3.5**

The Script Property and the value supplied to the POS build must match. Do not create the legacy names `NEXFIX_API_KEY` or `VITE_GOOGLE_SCRIPT_API_KEY`; the current code does not read those names.

## Important security limitation

The shared value is a **transport gate, not a true secret**. It is embedded in the released desktop application's client bundle and can be extracted by someone with access to the installed application. It must not be treated as POS login, Cloud shop membership, shop authorization, or a replacement for Supabase Row Level Security.

The Apps Script stores the server-side copy in Script Properties. Backup requests also validate the shop ID, request identity and Recovery-Key-derived shop proof, and Drive files are partitioned by stable shop identity. These controls are separate; do not publish the key value or put it in chat, Notion, screenshots, source code, or customer-facing documentation.

The `ping` action is a public version/liveness response only. Protected backup operations and authenticated diagnostics require the matching transport value. The Apps Script Web App must be reachable by the POS browser and is deployed to execute as the Drive owner/operator.

## Rotation / release coordination

Changing only the Script Property will cause an already-released POS build with the old embedded value to fail the API-key check. Coordinate any rotation with a new POS build that contains the matching build-time value, then verify the new build and live Apps Script together. Do not share the actual value while coordinating the change.

## Restore safety

Google Drive restore replaces the local POS dataset after Admin confirmation and validation. The application creates a local safety checkpoint before applying the snapshot and preserves local authentication/security data. It is not a multi-PC merge operation.

For deployment steps and the live acceptance checklist, see `google-apps-script/README.md` and `docs/google-apps-script.md`.
