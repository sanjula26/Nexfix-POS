import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const storeSource = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'store.tsx'), 'utf8');

function section(startMarker: string, endMarker: string): string {
  const start = storeSource.indexOf(startMarker);
  const end = storeSource.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing source section: ${startMarker}`);
  assert.ok(end > start, `missing source boundary: ${endMarker}`);
  return storeSource.slice(start, end);
}

test('Cashier idle unlock uses one per-Cashier attempt gate for own-password and Admin fallback', () => {
  const unlock = section('  const unlockSession =', '  const sensitiveAuthRef =');
  assert.ok(unlock.includes('const unlockScope: LocalAuthAttemptScope = current.role ==='));
  assert.ok(unlock.includes('cashier-unlock:${initiatingUser.id}'));
  assert.equal(unlock.split('runLocalAuthAttempt(').length - 1, 1,
    'a single entered credential must consume only one attempt');
  assert.ok(unlock.includes('ownPasswordOk'));
  assert.ok(unlock.includes('findActiveAdminByCredential'));
  assert.ok(unlock.includes('verifyPasswordWithLegacyUpgrade'));
  assert.ok(unlock.includes('}, unlockScope)'));
});

test('Cashier to Admin role elevation uses the initiating Cashier guard, not the shared Admin budget', () => {
  const switchRole = section('  const switchRole =', '  const changeAdminPin =');
  assert.ok(switchRole.includes('findActiveAdminByCredential'));
  assert.ok(switchRole.includes('cashier-unlock:${initiatingUser.id}'));
  assert.ok(!switchRole.includes("}, 'admin');"));
});

test('Admin PIN checks use the Admin budget only for an Admin session', () => {
  const verify = section('  const verifyAdminPin =', '  const unlockSession =');
  assert.ok(verify.includes("user.role === 'admin' ? 'admin' : "));
  assert.ok(verify.includes('cashier-unlock:${user.id}'));
});
