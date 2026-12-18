import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const settings = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
const layout = readFileSync(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8');
const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const types = readFileSync(new URL('../src/lib/types.ts', import.meta.url), 'utf8');

test('session auto-lock is optional and defaults on for existing installations', () => {
  assert.match(types, /securityIdleLockEnabled\?:boolean/);
  assert.match(settings, /securityIdleLockEnabled: rest\.securityIdleLockEnabled !== false/);
  assert.match(settings, /Toggle checked=\{form\.securityIdleLockEnabled !== false\}/);
  assert.match(layout, /state\.settings\.securityIdleLockEnabled === false\) return/);
  assert.match(app, /Route path="\/settings" element=\{<PermissionProtected adminOnly>/);
  assert.match(layout, /Math\.min\(1440, Math\.max\(1, configured\)\)/);
});

test('session lock duration uses alarm-style hour and minute selectors up to 24 hours', () => {
  assert.match(settings, /Array\.from\(\{ length: 25 \}/);
  assert.match(settings, /Array\.from\(\{ length: 60 \}/);
  assert.match(settings, /securityIdleMinutes < 1 \|\| securityIdleMinutes > 1440/);
  assert.match(settings, /hours === 24 \? 1440/);
});

test('idle timeout locks the POS without a competing fixed 30-minute sign-out', () => {
  assert.match(layout, /setSessionLocked\(true\)/);
  assert.match(layout, /PIN \/ PASSWORD/);
  assert.match(layout, /Your password or admin unlock PIN/);
  assert.match(app, /Inactivity is handled by AppLayout's configurable lock overlay/);
  assert.doesNotMatch(app, /IDLE_LIMIT/);
  assert.doesNotMatch(app, /lastActivity >= IDLE_LIMIT/);
});
