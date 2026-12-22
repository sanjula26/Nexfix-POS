# Nexfix POS Google Drive Backup — Production Deployment

## Current production contract

- GitHub `main` Apps Script source: `google-apps-script/Code.gs`
- Current server version: **3.3.5**
- Current POS client version gate: **3.3.5**
- Documentation mirror: `docs/GoogleAppsScript_Code.gs` (must remain byte-for-byte identical to the deployment source)
- Production endpoint: centrally configured HTTPS `script.google.com/macros/s/.../exec` URL in `src/lib/driveSync.ts`
- Master Drive root: `1CQZ746hm3pTKOOx2BDVj3NEmTj82yEeK`
- Required Script Property: `NEXFIX_BACKUP_API_KEY`
- Optional Script Property: `ROOT_BACKUP_FOLDER_ID` (if set, it must point to the intended master root)
- POS build-time variable: `VITE_GOOGLE_BACKUP_API_KEY` (must match the Script Property value)
- Web app execution: **Execute as: Me**
- Access: retain a setting that allows the released POS browser to reach the Web App.

The shared transport value is embedded in the desktop client bundle. It is not a true secret and is not POS authentication. Do not put its value in documentation, chat, Notion, screenshots or source code.

## Required deployment after Code.gs changes

1. Open the Google Apps Script project associated with the production Web App URL.
2. Replace `Code.gs` with the current repository file `google-apps-script/Code.gs`.
3. Save the project.
4. Open **Deploy → Manage deployments**.
5. Edit the existing Web App deployment and select **New version**.
6. Keep **Execute as: Me** and the existing access setting that lets the POS reach the Web App.
7. Deploy/update the deployment and confirm the existing production `/exec` URL remains the same.
8. In **Project Settings → Script properties**, confirm `NEXFIX_BACKUP_API_KEY` matches the value used to build the released POS and that `ROOT_BACKUP_FOLDER_ID` is absent or points to the intended master root.

Editing GitHub or saving the Apps Script editor does not update an already deployed Web App. A new deployment version is required.

## Version and diagnostics checks

1. Open the production `/exec?action=ping` endpoint. It must return `version: "3.3.5"`. This public ping confirms version/liveness only.
2. In the released POS, run the authenticated Google Drive backup diagnostics by starting a manual backup.
3. Diagnostics must accept the shared transport value and confirm that the Apps Script execution account can access the master Drive folder.
4. For an existing shop, the Recovery-Key-derived shop proof must match its stored shop authorization. A never-initialized test shop may report `not_initialized` before its first backup.

If the Script Property value changes, an already-installed POS build containing the old value will fail the API-key check. Coordinate a new POS build/release with the matching build-time value; do not rotate only one side.

## Backup and restore acceptance

Use disposable data and two separate test shops before relying on this integration for live customer data:

1. Create a manual backup and confirm the exact committed artifact appears under the correct shop folder.
2. Run the automatic backup flow twice on the same local date and confirm the stable shop/day automatic artifact is updated/reused as designed, not duplicated as a second daily restore point.
3. Restore the latest snapshot into a disposable Windows profile and verify the expected POS data is present.
4. Verify local login/security state is preserved.
5. Attempt to access or restore the other shop's backup and confirm the identity check rejects it.
6. Test offline Safe Exit, encrypted local recovery-file read-back/restore, and independent Cloud/Drive retry.
7. Record actual app version, Windows version, test shop IDs (never Recovery Keys), and outcomes.

A green GitHub Actions run or successful R2 installer publication does not prove that the live Apps Script deployment, Google Drive upload, restore, or physical Windows Safe Exit works end to end.

For full implementation details, see `google-apps-script/README.md` and `docs/google-apps-script.md`.
