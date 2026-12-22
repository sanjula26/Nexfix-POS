# Google Apps Script — Nexfix POS Direct Drive Backup

Google Drive backup is centrally configured in the released POS build:

```text
Nexfix POS -> Google Apps Script Web App -> dedicated Google Drive folder
```

This direct backup path does **not** require Supabase. The backup Google Sheet is separate and is not required for Drive backup.

## 1. Approved source and version

- Deployment source: `google-apps-script/Code.gs`
- Current repository server version: **3.3.5**
- Current POS client version gate: **3.3.5** (`EXPECTED_GOOGLE_SCRIPT_VERSION` in `src/lib/driveSync.ts`)
- Keep `docs/GoogleAppsScript_Code.gs` byte-for-byte identical to `google-apps-script/Code.gs`; the repository test checks this mirror.

The repository source version does **not** prove that the live Apps Script Web App has been updated. After deployment, verify the live `/exec?action=ping` response reports `version: "3.3.5"`. The POS also performs authenticated diagnostics before backup operations.

## 2. Configure and deploy

1. Open the Apps Script project using the Google account that should own the backups.
2. Replace the project's `Code.gs` with the complete current `google-apps-script/Code.gs` from the repository.
3. Save the project.
4. In **Project Settings → Script Properties**, configure:
   - `NEXFIX_BACKUP_API_KEY`: the shared transport value corresponding to the released POS build's `VITE_GOOGLE_BACKUP_API_KEY`.
   - `ROOT_BACKUP_FOLDER_ID`: optional; if omitted, the script uses the master folder ID already defined in `Code.gs`.
5. Deploy as a **Web app**:
   - **Execute as:** Me
   - **Who has access:** choose a setting that allows the POS browser to reach the Web App, subject to the Google account's deployment policy.
6. Use the deployed HTTPS `/macros/s/.../exec` URL. The current POS build has a centrally configured endpoint; shop operators do not enter the URL or transport value in Settings.
7. After every code change, create a new deployment version or update the existing deployment to serve that version. Saving the editor or changing GitHub alone does not update the deployed Web App.

**Important:** do not paste the API-key value into chat, Notion, source files, screenshots, or support messages.

## 3. Transport-key model and diagnostics

The current script requires `NEXFIX_BACKUP_API_KEY` for backup POSTs and protected reads/diagnostics. The released POS sends the matching build-time `VITE_GOOGLE_BACKUP_API_KEY` value.

This value is **not a true secret**: it is included in the desktop application's client bundle and can be extracted by someone with access to the installed application. Treat it only as a transport gate, not as POS user authentication, Cloud authorization, or a substitute for Supabase RLS. Shop isolation and Recovery-Key-derived shop proof remain separate checks.

The unauthenticated `action=ping` endpoint is a version/liveness check only; it does not prove that protected operations are authorized. The authenticated, read-only `action=diagnostics` preflight checks the transport value and Drive access, and can check an existing shop's authorization without creating or modifying its authorization record.

A healthy preflight should show:
- server version **3.3.5**;
- API key accepted;
- master Drive folder accessible;
- shop authorization either `authorized` or `not_initialized` for a shop that has never completed its first backup.

If the Script Property value changes, the already-released POS build will no longer match. Coordinate the Script Property change with a new POS build/release containing the matching build-time value. Never expose the value while doing this.

## 4. Shop folders and isolation

The script uses the supplied master Drive folder (or the optional `ROOT_BACKUP_FOLDER_ID` Script Property). Each shop is assigned a deterministic partition derived from its stable Shop Backup ID and receives its own folder and metadata. Folder names are for display; immutable shop authorization metadata is used to resolve the correct folder.

- Do not manually merge shop folders.
- A shop-name change updates descriptive metadata; it must not change the stable Shop Backup ID.
- Restore and backup artifact lookup are scoped to the matching shop identity and partition.
- Conflicting or duplicate shop identities fail closed rather than selecting an arbitrary folder.

## 5. Backup confirmation and restore

A successful Drive backup must be confirmed by the server, not inferred from a successful browser POST. The client checks the backup status and can verify the exact committed Drive artifact by shop, backup ID and date/time when status records are delayed or missing.

Restore reads the latest valid snapshot for the resolved shop identity, validates it, creates a local safety checkpoint, and only then applies the restored dataset after Admin confirmation. Current local authentication/security data is preserved by the restore flow. Cloud restore is not a multi-PC merge.

## 6. Acceptance tests required before live business use

After deploying version 3.3.5, test with disposable data and two separate test shops:

1. Confirm `/exec?action=ping` reports version 3.3.5.
2. Run the POS authenticated backup diagnostics.
3. Create a manual backup and confirm the exact artifact in the correct shop folder.
4. Run an automatic backup twice on the same local date and confirm the daily automatic artifact is updated/reused as designed, without duplicate daily restore points.
5. Restore the latest snapshot into a disposable profile and verify the expected data and local authentication preservation.
6. Attempt cross-shop lookup/restore and verify it is rejected.
7. Test offline Safe Exit, local encrypted recovery-file restore, and independent Cloud/Drive retry on a disposable Windows PC.

A passing CI run or successful EXE release does not replace these live Drive and physical Windows tests.
