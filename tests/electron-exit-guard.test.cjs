'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createExitGuard } = require('../electron/exitGuard.cjs');

function makeWindow() {
  const sent = [];
  return {
    sent,
    isDestroyed: () => false,
    webContents: { send: (...args) => sent.push(args) },
  };
}

test('native close requests one backup handshake while repeated close attempts are pending', () => {
  const guard = createExitGuard();
  const win = makeWindow();

  assert.equal(guard.shouldPreventQuit(), true);
  assert.equal(guard.request(() => win), true);
  assert.equal(guard.isBackupPending(), true);
  assert.equal(guard.request(() => win), false);
  assert.deepEqual(win.sent, [['app:exit-request']]);
  assert.equal(guard.shouldPreventQuit(), true);
});

test('failed backup confirmation cancels the handshake but never permits quit', () => {
  const guard = createExitGuard();
  const win = makeWindow();

  assert.equal(guard.request(() => win), true);
  assert.deepEqual(guard.confirm(false), { accepted: true, quit: false });
  assert.equal(guard.isBackupPending(), false);
  assert.equal(guard.shouldPreventQuit(), true);
  assert.equal(guard.isQuitAllowed(), false);
  assert.equal(guard.request(() => win), true);
});

test('only a positive backup confirmation permits the application to quit', () => {
  const guard = createExitGuard();
  const win = makeWindow();

  assert.equal(guard.request(() => win), true);
  assert.deepEqual(guard.confirm(true), { accepted: true, quit: true });
  assert.equal(guard.shouldPreventQuit(), false);
  assert.equal(guard.isQuitAllowed(), true);
  assert.equal(guard.request(() => win), false);
});

test('confirmation without a pending trusted exit handshake is rejected', () => {
  const guard = createExitGuard();

  assert.deepEqual(guard.confirm(true), { accepted: false, quit: false });
  assert.equal(guard.shouldPreventQuit(), true);
});

test('a missing or destroyed window cannot mark backup as pending or allow quit', () => {
  const guard = createExitGuard();

  assert.equal(guard.request(() => null), false);
  assert.equal(guard.request(() => ({ isDestroyed: () => true })), false);
  assert.equal(guard.isBackupPending(), false);
  assert.equal(guard.shouldPreventQuit(), true);
});

test('a renderer IPC send race resets pending state so the handshake can be retried', () => {
  const guard = createExitGuard();
  const brokenWindow = {
    isDestroyed: () => false,
    webContents: { send: () => { throw new Error('renderer gone'); } },
  };
  const win = makeWindow();

  assert.equal(guard.request(() => brokenWindow), false);
  assert.equal(guard.isBackupPending(), false);
  assert.equal(guard.shouldPreventQuit(), true);
  assert.equal(guard.request(() => win), true);
});

test('duplicate startup process can quit without a POS backup handshake', () => {
  const guard = createExitGuard({ initialQuitAllowed: true });
  const win = makeWindow();

  assert.equal(guard.isQuitAllowed(), true);
  assert.equal(guard.shouldPreventQuit(), false);
  assert.equal(guard.request(() => win), false);
  assert.equal(guard.isBackupPending(), false);
  assert.deepEqual(win.sent, []);
});

test('cancelled or failed renderer confirmation clears the pending handshake but keeps quit blocked', () => {
  const guard = createExitGuard();
  const win = makeWindow();

  assert.equal(guard.request(() => win), true);
  assert.equal(guard.cancel(), true);
  assert.equal(guard.isBackupPending(), false);
  assert.equal(guard.shouldPreventQuit(), true);
  assert.equal(guard.isQuitAllowed(), false);
  assert.equal(guard.cancel(), false);
  assert.equal(guard.request(() => win), true);
});
