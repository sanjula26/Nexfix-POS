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
  assert.match(unlock, /const unlockScope(?:: LocalAuthAttemptScope)? = current\\.role === 'admin'[\\s\\S]*?\\`cashier-unlock:\\$\\{initiatingUser\\.id\\}\\`/);
  assert.equal((unlock.match(/runLocalAuthAttempt\(/g) || []).length, 1,
    'a single entered credential must consume only one attempt');
  assert.match(unlock, /ownPasswordOk/);
  assert.match(unlock, /findActiveAdminByCredential/);
  assert.match(unlock, /verifyPasswordWithLegacyUpgrade/);
  assert.match(unlock, /}, unlockScope\)/);
});

test('Cashier to Admin role elevation uses the initiating Cashier guard, not the shared Admin budget', () => {
  const switchRole = section('  const switchRole =', '  const changeAdminPin =');
  assert.match(switchRole, /findActiveAdminByCredential/);
  assert.match(switchRole, /runLocalAuthAttempt\([\s\S]*?\`cashier-unlock:\$\{initiatingUser\.id\}\`\)/);
  assert.doesNotMatch(switchRole, /runLocalAuthAttempt\([\s\S]*?\}, 'admin'\)/);
});

test('Admin PIN checks use the Admin budget only for an Admin session', () => {
  const verify = section('  const verifyAdminPin =', '  const unlockSession =');
  assert.match(verify, /user\.role === 'admin' \? 'admin' : \`cashier-unlock:\$\{user\.id\}\`/);
});
