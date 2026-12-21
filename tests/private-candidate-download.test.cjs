'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('candidate download endpoint authenticates one registered, active shop-admin device', () => {
  const source = read('supabase/functions/desktop-candidate-download/index.ts');
  assert.match(source, /\^\[a-f0-9\]\{40\}\$/i);
  assert.match(source, /x-nexfix-update-token/);
  assert.match(source, /updater_token_hash/);
  assert.match(source, /admin\.auth\.getUser\(accessToken\)/);
  assert.match(source, /\.eq\("user_id", authData\.user\.id\)/);
  assert.match(source, /revoked_at/);
  assert.match(source, /\.eq\("active", true\)/);
  assert.match(source, /Only the active shop admin/);
  assert.match(source, /15 \* 60/);
  assert.match(source, /metadata\.sourceSha/);
  assert.match(source, /key !== `\$\{prefix\}\$\{name\}`/);
  assert.match(source, /installerSha512/);
  assert.match(source, /HeadObjectCommand/);
  assert.match(source, /installerHead\.ContentLength/);
  assert.doesNotMatch(source, /desktop_releases/);
  assert.doesNotMatch(source, /channel.*latest|win32\/latest/);
  assert.match(source, /Response\.redirect\("https:\/\/sanjula26\.github\.io\/Nexfix-POS-Public\/candidate-download\/", 302\)/);
  assert.doesNotMatch(source, /renderCandidateDownloadPage/);
  assert.match(source, /Access-Control-Allow-Origin": "https:\/\/sanjula26\.github\.io/);
  assert.doesNotMatch(source, /Access-Control-Allow-Origin": "\*"/);
});

test('OTP download page uses existing accounts and keeps bearer session in memory only', () => {
  const page = read('supabase/functions/desktop-candidate-download/page.ts');
  assert.match(page, /create_user:false/);
  assert.match(page, /type:"email"/);
  assert.match(page, /accessToken=session\.access_token/);
  assert.match(page, /"Authorization":"Bearer "\+accessToken/);
  assert.match(page, /x-nexfix-device/);
  assert.ok(page.includes('endsWith(".r2.cloudflarestorage.com")'));
  assert.doesNotMatch(page, /localStorage|sessionStorage|document\.cookie/);
  assert.doesNotMatch(page, /passwordInput|passwordField|type="password"/);
});


test('static candidate OTP page is deployed separately and keeps auth tokens in memory only', () => {
  const page = read('apps/candidate-download/index.html');
  const pagesWorkflow = read('.github/workflows/github-pages.yml');
  assert.match(page, /<meta charset="utf-8">/);
  assert.match(page, /Content-Security-Policy/);
  assert.match(page, /create_user:false/);
  assert.match(page, /type:"email"/);
  assert.match(page, /accessToken=session\.access_token/);
  assert.match(page, /desktop-candidate-download\?sha=/);
  assert.ok(page.includes('endsWith(".r2.cloudflarestorage.com")'));
  assert.doesNotMatch(page, /localStorage|sessionStorage|document\.cookie|type="password"/);
  assert.match(pagesWorkflow, /apps\/candidate-download\/\*\*/);
  assert.match(pagesWorkflow, /cp apps\/candidate-download\/index\.html dist\/candidate-download\/index\.html/);
  assert.match(pagesWorkflow, /publish_dir: \.\/dist/);
});

test('candidate workflow is manual, explicitly confirmed, allowlisted, and writes only immutable candidate objects', () => {
  const workflow = read('.github/workflows/desktop-candidate.yml');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /candidate_branch:/);
  assert.match(workflow, /type: choice/);
  assert.match(workflow, /feat\/candidate-otp-download-page-20261220/);
  assert.match(workflow, /confirm_candidate_upload/);
  assert.match(workflow, /ref: \$\{\{ inputs\.candidate_branch \}\}/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.ok(workflow.includes("sourceSha -notmatch '^[a-f0-9]{40}$'"));
  assert.ok(workflow.includes('"SOURCE_SHA=$sourceSha"'));
  assert.ok(workflow.includes('$env:SOURCE_SHA'));
  assert.match(workflow, /candidates\/\$env:SOURCE_SHA/);
  assert.match(workflow, /metadata\.json/);
  assert.match(workflow, /installerSha512/);
  assert.match(workflow, /head-object/);
  assert.match(workflow, /refusing to overwrite an immutable candidate/i);
  assert.doesNotMatch(workflow, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(workflow, /publish_desktop_release|desktop_releases/);
  assert.doesNotMatch(workflow, /win32\/latest|retain-private-r2-installers|git tag|gh release/);
  assert.doesNotMatch(workflow, /upload-artifact/);
});

test('Electron candidate handoff saves to a user-selected path and verifies size plus SHA-512 without installing', () => {
  const main = read('electron/main.cjs');
  const preload = read('electron/preload.cjs');
  const start = main.indexOf('async function downloadPrivateCandidate(commitSha)');
  const end = main.indexOf('function setupAutoUpdater()', start);
  assert.ok(start >= 0 && end > start, 'candidate downloader function must exist');
  const candidate = main.slice(start, end);
  assert.match(candidate, /dialog\.showSaveDialog/);
  assert.match(candidate, /writeBufferFully/);
  assert.match(candidate, /\\.r2\\.cloudflarestorage\\.com/);
  assert.match(candidate, /redirect:'error'/);
  assert.match(candidate, /createHash\('sha512'\)/);
  assert.match(candidate, /total!==expectedSize/);
  assert.match(candidate, /digest\.toString\('hex'\)/);
  assert.match(candidate, /digest\.toString\('base64'\)/);
  assert.match(candidate, /fs\.promises\.rename/);
  assert.doesNotMatch(candidate, /spawn\(|app\.quit\(|handoffDownloadedInstaller/);
  assert.match(main, /update:downloadCandidate/);
  assert.match(preload, /downloadPrivateCandidate:.*update:downloadCandidate/);
});

test('Settings limits candidate download to Admin and explains that it is not installed', () => {
  const settings = read('src/pages/Settings.tsx');
  assert.match(settings, /user\?\.role !== 'admin'/);
  assert.match(settings, /\^\[a-f0-9\]\{40\}\$/);
  assert.match(settings, /confirmSensitiveAdmin\('download a private Windows candidate installer'\)/);
  assert.match(settings, /downloadPrivateCandidate\?\./);
  assert.match(settings, /It is never installed/);
  assert.match(settings, /It was NOT installed/);
});

test('Supabase candidate function explicitly uses custom device-token authentication', () => {
  const config = read('supabase/config.toml');
  assert.match(config, /\[functions\.desktop-candidate-download\]\s+verify_jwt = false/);
});
/);
  assert.match(workflow, /SOURCE_SHA=\$sourceSha/);
  assert.match(workflow, /\$env:SOURCE_SHA/);
  assert.match(workflow, /candidates\/\$env:SOURCE_SHA/);
  assert.match(workflow, /metadata\.json/);
  assert.match(workflow, /installerSha512/);
  assert.match(workflow, /head-object/);
  assert.match(workflow, /refusing to overwrite an immutable candidate/i);
  assert.doesNotMatch(workflow, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(workflow, /publish_desktop_release|desktop_releases/);
  assert.doesNotMatch(workflow, /win32\/latest|retain-private-r2-installers|git tag|gh release/);
  assert.doesNotMatch(workflow, /upload-artifact/);
});

test('Electron candidate handoff saves to a user-selected path and verifies size plus SHA-512 without installing', () => {
  const main = read('electron/main.cjs');
  const preload = read('electron/preload.cjs');
  const start = main.indexOf('async function downloadPrivateCandidate(commitSha)');
  const end = main.indexOf('function setupAutoUpdater()', start);
  assert.ok(start >= 0 && end > start, 'candidate downloader function must exist');
  const candidate = main.slice(start, end);
  assert.match(candidate, /dialog\.showSaveDialog/);
  assert.match(candidate, /writeBufferFully/);
  assert.match(candidate, /\\.r2\\.cloudflarestorage\\.com/);
  assert.match(candidate, /redirect:'error'/);
  assert.match(candidate, /createHash\('sha512'\)/);
  assert.match(candidate, /total!==expectedSize/);
  assert.match(candidate, /digest\.toString\('hex'\)/);
  assert.match(candidate, /digest\.toString\('base64'\)/);
  assert.match(candidate, /fs\.promises\.rename/);
  assert.doesNotMatch(candidate, /spawn\(|app\.quit\(|handoffDownloadedInstaller/);
  assert.match(main, /update:downloadCandidate/);
  assert.match(preload, /downloadPrivateCandidate:.*update:downloadCandidate/);
});

test('Settings limits candidate download to Admin and explains that it is not installed', () => {
  const settings = read('src/pages/Settings.tsx');
  assert.match(settings, /user\?\.role !== 'admin'/);
  assert.match(settings, /\^\[a-f0-9\]\{40\}\$/);
  assert.match(settings, /confirmSensitiveAdmin\('download a private Windows candidate installer'\)/);
  assert.match(settings, /downloadPrivateCandidate\?\./);
  assert.match(settings, /It is never installed/);
  assert.match(settings, /It was NOT installed/);
});

test('Supabase candidate function explicitly uses custom device-token authentication', () => {
  const config = read('supabase/config.toml');
  assert.match(config, /\[functions\.desktop-candidate-download\]\s+verify_jwt = false/);
});
