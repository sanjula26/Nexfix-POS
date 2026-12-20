'use strict';

function createExitGuard(options = {}) {
  let backupPending = false;
  // A duplicate Electron process has no POS window/state to back up. Its
  // startup app.quit() must bypass the normal renderer backup handshake.
  let quitAllowed = options.initialQuitAllowed === true;

  function request(getWindow) {
    if (quitAllowed || backupPending) return false;
    const win = typeof getWindow === 'function' ? getWindow() : null;
    if (!win || win.isDestroyed()) return false;

    try {
      win.webContents.send('app:exit-request');
      backupPending = true;
      return true;
    } catch {
      // A renderer can disappear between the destroyed check and IPC send.
      // Leave the guard retryable, but never allow an unconfirmed quit.
      backupPending = false;
      return false;
    }
  }

  function cancel() {
    if (!backupPending) return false;
    backupPending = false;
    return true;
  }

  function confirm(backupConfirmed) {
    if (!backupPending) return { accepted: false, quit: false };
    backupPending = false;
    if (backupConfirmed !== true) return { accepted: true, quit: false };
    quitAllowed = true;
    return { accepted: true, quit: true };
  }

  return {
    request,
    confirm,
    cancel,
    shouldPreventQuit: () => !quitAllowed,
    isBackupPending: () => backupPending,
    isQuitAllowed: () => quitAllowed,
  };
}

module.exports = { createExitGuard };
