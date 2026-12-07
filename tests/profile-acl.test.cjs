'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const {
  buildWindowsAclCommands,
  normalizeProfileDirectory,
  applyWindowsProfileAcl,
  verifyWindowsProfileAcl,
  verifyWindowsProfileOwnership,
  buildWindowsPowerShellEnv,
  isValidWindowsSid,
} = require('../electron/profile-acl.cjs');

const USER_SID = 'S-1-5-21-111111111-222222222-333333333-1001';
const PROFILE_PATH = 'D:\\NexfixData\\profile-001';

function fakeFs() {
  return {
    realpathSync: value => value,
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
    readdirSync: () => [],
  };
}

test('Windows ACL command plan removes inherited access before granting the current user and SYSTEM', () => {
  const commands = buildWindowsAclCommands(PROFILE_PATH, USER_SID);
  assert.equal(commands[0].name, 'remove-inherited-permissions');
  assert.ok(commands[0].args.includes('/inheritance:r'));
  assert.equal(commands[1].name, 'grant-current-user-and-system');
  assert.ok(commands[1].args.includes('*' + USER_SID + ':(OI)(CI)F'));
  assert.ok(commands[1].args.includes('*S-1-5-18:(OI)(CI)F'));
  assert.ok(commands[2].args.includes('*S-1-1-0'));
  assert.ok(commands[2].args.includes('*S-1-5-32-545'));
  assert.ok(commands[3].args.includes('/remove:d'));
  assert.equal(commands[4].name, 'remove-unapproved-access-entries');
  assert.equal(commands[4].executable, 'powershell.exe');
  assert.match(commands[4].args.at(-1), /Import-Module Microsoft.PowerShell.Security -ErrorAction Stop/);
  assert.doesNotMatch(commands[4].args.at(-1), /Remove-TypeData/);
  assert.match(commands[4].args.at(-1), /RemoveAccessRuleSpecific/);
  assert.match(commands[4].args.at(-1), /FileSystemAccessRule/);
  assert.match(commands[4].args.at(-1), /SetAccessRule/);
  assert.match(commands[4].args.at(-1), /FullControl/);
  assert.match(commands[4].args.at(-1), /Set-Acl/);
  assert.equal(commands.at(-1).name, 'verify-canonical-acls');
  for (const command of commands) {
    if (command.name === 'remove-unapproved-access-entries') assert.equal(command.executable, 'powershell.exe');
    else assert.equal(command.executable, 'icacls.exe');
  }
});

test('Windows profile path must be local, absolute and not a drive root', () => {
  assert.equal(normalizeProfileDirectory(PROFILE_PATH), PROFILE_PATH);
  assert.throws(() => normalizeProfileDirectory('NexfixData\\\\profile'), /absolute local path/);
  assert.throws(() => normalizeProfileDirectory('D:\\\\'), /drive root/);
  assert.throws(() => normalizeProfileDirectory('\\\\\\\\server\\\\share\\\\profile'), /Network and device paths/);
});

test('Windows SID validation rejects malformed or injected values', () => {
  assert.equal(isValidWindowsSid(USER_SID), true);
  assert.equal(isValidWindowsSid('S-1-5-21-1;whoami'), false);
  assert.throws(() => buildWindowsAclCommands(PROFILE_PATH, 'S-1-5-21-1;whoami'), /SID is invalid/);
});

test('ACL hardening is Windows-only and does not run commands on another platform', async () => {
  let calls = 0;
  await assert.rejects(
    () => applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
      platform: 'linux',
      runCommand: async () => { calls += 1; return { stdout: '' }; },
    }),
    /supported only on Windows NTFS/,
  );
  assert.equal(calls, 0);
});

test('ACL hardening rejects a profile folder that contains a junction or symbolic link', async () => {
  const fsApi = {
    ...fakeFs(),
    readdirSync: directory => directory === PROFILE_PATH ? [{ name: 'linked', isDirectory: () => true }] : [],
    lstatSync: value => ({
      isSymbolicLink: () => value.endsWith('linked'),
      isDirectory: () => true,
    }),
  };
  await assert.rejects(
    () => applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
      platform: 'win32',
      fsApi,
      runCommand: async () => ({ stdout: '' }),
    }),
    /symbolic link or junction/,
  );
});

test('ACL hardening runs commands without a shell and verifies every profile entry', async () => {
  const calls = [];
  const result = await applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
    platform: 'win32',
    fsApi: fakeFs(),
    runCommand: async (executable, args, options) => {
      calls.push({ executable, args, options });
      return { stdout: '' };
    },
    verifyOwnership: async (directory, sid, options) => {
      assert.equal(directory, PROFILE_PATH);
      assert.equal(sid, USER_SID);
      assert.equal(options.runCommand instanceof Function, true);
      return { checkedEntries: 4 };
    },
    verifyAcl: async () => ({ checkedEntries: 4 }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.checkedEntries, 4);
  assert.equal(calls.length, 6, 'skip recursive owner change when the owner-only preflight confirms ownership');
  assert.ok(calls.every(call => call.options.shell === false));
  assert.equal(calls[4].options.env.NEXFIX_PROFILE_ACL_PATH, PROFILE_PATH);
  assert.equal(calls[4].options.env.NEXFIX_PROFILE_ACL_USER_SID, USER_SID);
  assert.equal(calls[0].options.env, process.env);
  assert.ok(result.commandsApplied.includes('owner-already-current'));
  assert.equal(calls.some(call => call.args.includes('/setowner')), false);
});

test('ACL hardening retains strict set-owner fallback when ownership is not already compliant', async () => {
  const calls = [];
  let verifications = 0;
  const result = await applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
    platform: 'win32',
    fsApi: fakeFs(),
    runCommand: async (executable, args, options) => {
      calls.push({ executable, args, options });
      return { stdout: '' };
    },
    verifyOwnership: async () => {
      verifications += 1;
      throw new Error('profile owner is not the selected Windows user');
    },
    verifyAcl: async () => ({ checkedEntries: 4 }),
  });
  assert.equal(result.ok, true);
  assert.equal(verifications, 1);
  assert.equal(calls.length, 7);
  assert.ok(calls.some(call => call.args.includes('/setowner')));
  assert.ok(result.commandsApplied.includes('set-profile-owner'));
});

test('ACL owner repair failure reports the exact owner mismatch without weakening permissions', async () => {
  const commands = [];
  await assert.rejects(
    () => applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
      platform: 'win32',
      fsApi: fakeFs(),
      runCommand: async (_executable, args) => {
        commands.push(args);
        if (args.includes('/setowner')) throw new Error('icacls access denied');
        return { stdout: '' };
      },
      verifyOwnership: async () => {
        throw new Error('Windows profile ownership could not be verified. nested\\nexfix-key-envelope.json: profile owner is S-1-5-18, expected ' + USER_SID);
      },
      verifyAcl: async () => ({ checkedEntries: 4 }),
    }),
    /profile owner is S-1-5-18.*icacls access denied/,
  );
  assert.ok(commands.some(args => args.includes('/setowner')));
});

test('ACL hardening fails closed if any Windows ACL command fails', async () => {
  let calls = 0;
  await assert.rejects(
    () => applyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
      platform: 'win32',
      fsApi: fakeFs(),
      runCommand: async () => {
        calls += 1;
        if (calls === 2) throw new Error('icacls failed');
        return { stdout: '' };
      },
      verifyAcl: async () => ({ checkedEntries: 1 }),
    }),
    /icacls failed/,
  );
  assert.equal(calls, 2);
});


test('PowerShell 5.1 environment excludes incompatible PowerShell 7 module paths', () => {
  const { buildWindowsPowerShellEnv } = require('../electron/profile-acl.cjs');
  const env = buildWindowsPowerShellEnv({
    PATH: 'C:\\Windows\\System32',
    PSModulePath: [
      'C:\\Users\\Runner\\Documents\\WindowsPowerShell\\Modules',
      'C:\\Users\\Runner\\Documents\\PowerShell\\Modules',
      'C:\\Program Files\\PowerShell\\7\\Modules',
      'C:\\Program Files\\PowerShell\\Modules',
      'C:\\Program Files\\WindowsPowerShell\\Modules',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    ].join(';'),
  });
  assert.match(env.PSModulePath, /WindowsPowerShell/);
  assert.doesNotMatch(env.PSModulePath, /Documents\\PowerShell\\Modules/i);
  assert.doesNotMatch(env.PSModulePath, /Program Files\\PowerShell(?:\\7)?\\Modules/i);
  assert.equal(env.PATH, 'C:\\Windows\\System32');
});


test('ACL verification uses the sanitized Windows PowerShell environment', async () => {
  let seen;
  await verifyWindowsProfileAcl(PROFILE_PATH, USER_SID, {
    runCommand: async (_executable, _args, options) => {
      seen = options.env;
      return { stdout: JSON.stringify({ ok: true, checked: 1, issues: [] }) };
    },
  });
  assert.equal(seen.NEXFIX_PROFILE_ACL_PATH, PROFILE_PATH);
  assert.equal(seen.NEXFIX_PROFILE_ACL_USER_SID, USER_SID);
  assert.equal(seen.PSModulePath, buildWindowsPowerShellEnv({
    ...process.env,
    NEXFIX_PROFILE_ACL_PATH: PROFILE_PATH,
    NEXFIX_PROFILE_ACL_USER_SID: USER_SID,
  }).PSModulePath);
});

test('ACL ownership preflight is independent from strict permission verification', async () => {
  const { POWERSHELL_OWNER_VERIFY } = require('../electron/profile-acl.cjs');
  assert.match(POWERSHELL_OWNER_VERIFY, /profile owner is/);
  assert.match(POWERSHELL_OWNER_VERIFY, /\$allowedOwners -notcontains \$ownerSid/);
  assert.doesNotMatch(POWERSHELL_OWNER_VERIFY, /FileSystemRights/);
  let seen;
  const result = await verifyWindowsProfileOwnership(PROFILE_PATH, USER_SID, {
    runCommand: async (_executable, _args, options) => {
      seen = options.env;
      return { stdout: JSON.stringify({ ok: true, checked: 2, issues: [] }) };
    },
  });
  assert.deepEqual(result, { checkedEntries: 2 });
  assert.equal(seen.NEXFIX_PROFILE_ACL_PATH, PROFILE_PATH);
  assert.equal(seen.NEXFIX_PROFILE_ACL_USER_SID, USER_SID);
});

test('ACL verification rejects unapproved explicit SIDs and all deny entries', () => {
  const { POWERSHELL_ACL_VERIFY } = require('../electron/profile-acl.cjs');
  assert.match(POWERSHELL_ACL_VERIFY, /Import-Module Microsoft.PowerShell.Security -ErrorAction Stop/);
  assert.doesNotMatch(POWERSHELL_ACL_VERIFY, /Remove-TypeData/);
  assert.match(POWERSHELL_ACL_VERIFY, /unapproved access ACE remains/);
  assert.match(POWERSHELL_ACL_VERIFY, /access-deny ACE remains/);
  assert.match(POWERSHELL_ACL_VERIFY, /required/);
});

test('ACL verification permits Administrators as owner but keeps explicit access limited to user and SYSTEM', () => {
  const { POWERSHELL_OWNER_VERIFY, POWERSHELL_ACL_VERIFY } = require('../electron/profile-acl.cjs');
  assert.match(POWERSHELL_OWNER_VERIFY, /S-1-5-32-544/);
  assert.match(POWERSHELL_ACL_VERIFY, /S-1-5-32-544/);
  assert.match(POWERSHELL_ACL_VERIFY, /required = @\(\$userSid, 'S-1-5-18'\)/);
  assert.match(POWERSHELL_ACL_VERIFY, /unapproved access ACE remains/);
});

test('ACL verification allows the selected user or Administrators group as owner', () => {
  const { POWERSHELL_ACL_VERIFY } = require('../electron/profile-acl.cjs');
  assert.match(POWERSHELL_ACL_VERIFY, /profile owner is neither the selected Windows user nor BUILTIN/);
  assert.match(POWERSHELL_ACL_VERIFY, /\$allowedOwners -notcontains \$ownerSid/);
});

test('real Windows NTFS ACL hardening removes an explicit other-user grant on a disposable folder', {
  skip: process.platform !== 'win32',
}, async () => {
  const whoami = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });
  const sidMatches = whoami.match(/S-1-(?:\d+-){1,14}\d+/g) || [];
  assert.equal(sidMatches.length, 1, 'whoami must return exactly one current-user SID');
  const currentSid = sidMatches[0];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-profile-acl-'));
  try {
    const nested = path.join(root, 'nested');
    fs.mkdirSync(nested);
    const file = path.join(nested, 'sample.dat');
    fs.writeFileSync(file, 'disposable ACL test only');
    execFileSync('icacls.exe', [file, '/grant', '*S-1-5-32-545:R'], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
    });

    const result = await applyWindowsProfileAcl(root, currentSid);
    assert.equal(result.ok, true);
    assert.ok(result.checkedEntries >= 3);
    const verification = await verifyWindowsProfileAcl(root, currentSid);
    assert.ok(verification.checkedEntries >= 3);
    const aclDump = execFileSync('icacls.exe', [root, '/T'], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
    });
    assert.doesNotMatch(aclDump, /BUILTIN\\Users|S-1-5-32-545/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
