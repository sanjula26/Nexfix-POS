'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const PHASES = ['snapshotting', 'copying', 'verifying', 'ready_to_cutover', 'folder_primary'];
const TIMEOUT_MS = 120000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function findPackagedQaExecutable(input) {
  const location = path.resolve(input || path.join('release-qa', 'win-unpacked'));
  if (fs.existsSync(location) && fs.statSync(location).isFile()) return location;
  const candidates = [
    path.join(location, 'Nexfix-POS-Storage-QA.exe'),
    path.join(location, 'Nexfix POS Storage QA.exe'),
  ];
  const match = candidates.find(candidate => fs.existsSync(candidate));
  if (!match) throw new Error('Packaged Nexfix QA executable was not found in ' + location);
  return match;
}

function flushChromiumSafeStorageState(userDataDirectory) {
  const localStatePath = path.join(userDataDirectory, 'Local State');
  if (!fs.existsSync(localStatePath)) {
    throw new Error('Electron Chromium Local State was not persisted before the forced restart.');
  }
  let localState;
  try {
    localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  } catch {
    throw new Error('Electron Chromium Local State is not valid JSON before the forced restart.');
  }
  const encryptedKey = localState?.os_crypt?.encrypted_key;
  if (typeof encryptedKey !== 'string' || encryptedKey.length < 16) {
    throw new Error('Electron Chromium Local State is missing its DPAPI-protected OS encryption key.');
  }
  const descriptor = fs.openSync(localStatePath, 'r+');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  return crypto.createHash('sha256').update(encryptedKey, 'utf8').digest('hex');
}

function spawnFixture(executable, root, mode, phase) {
  const child = spawn(executable, [], {
    cwd: path.dirname(executable),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NEXFIX_QA_PROCESS_RESTART: mode,
      NEXFIX_QA_PROCESS_PHASE: phase,
      NEXFIX_QA_PROCESS_ROOT: root,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return { child, closed, getOutput: () => ({ stdout, stderr }) };
}

async function waitForJson(filePath, processHandle, errorPath, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(errorPath)) {
      const failure = JSON.parse(fs.readFileSync(errorPath, 'utf8'));
      throw new Error(label + ': ' + (failure.error || 'packaged QA child reported a failure'));
    }
    if (fs.existsSync(filePath)) {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (value && value.ok === false) {
        throw new Error(label + ': ' + (value.error || 'packaged QA fixture failed'));
      }
      return value;
    }
    if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) {
      const output = processHandle.getOutput();
      throw new Error(label + ': packaged QA process exited early (' +
        processHandle.child.exitCode + '/' + processHandle.child.signalCode + '). ' +
        output.stderr.slice(-8000) + output.stdout.slice(-2000));
    }
    await sleep(100);
  }
  const output = processHandle.getOutput();
  throw new Error(label + ': timed out waiting for the packaged QA process. ' +
    output.stderr.slice(-8000) + output.stdout.slice(-2000));
}

async function killProcessTree(processHandle) {
  const child = processHandle.child;
  if (child.exitCode !== null || child.signalCode !== null) return processHandle.closed;
  try {
    execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
  return Promise.race([
    processHandle.closed,
    sleep(15000).then(() => { throw new Error('Packaged QA process did not terminate after taskkill.'); }),
  ]);
}

async function waitForExit(processHandle, label) {
  const outcome = await Promise.race([
    processHandle.closed,
    sleep(TIMEOUT_MS).then(() => { throw new Error(label + ': timed out waiting for Electron to exit.'); }),
  ]);
  return outcome;
}

async function runPhase(executable, tempRoot, phase) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'Nexfix-Packaged-QA-Restart-'));
  const readyPath = path.join(root, 'seed-ready.json');
  const resultPath = path.join(root, 'resume-result.json');
  const userDataDirectory = path.join(root, 'qa-user-data');
  let seedProcess = null;
  let resumeProcess = null;
  try {
    seedProcess = spawnFixture(executable, root, 'seed', phase);
    const ready = await waitForJson(readyPath, seedProcess, resultPath, phase + ' seed');
    assert.deepEqual(ready, {
      ok: true,
      phase,
      folderPath: ready.folderPath,
      profileId: ready.profileId,
      storageMode: phase === 'folder_primary' ? 'folder_primary' : 'migration_pending',
      journalPhase: phase,
    });
    assert.ok(typeof ready.folderPath === 'string' && ready.folderPath.length > 0);
    assert.ok(typeof ready.profileId === 'string' && ready.profileId.length > 0);
    // Electron safeStorage on Windows uses Chromium OSCrypt. Persist and
    // flush its DPAPI-wrapped Local State key before simulating a hard crash.
    const seedSafeStorageKeyHash = flushChromiumSafeStorageState(userDataDirectory);
    await killProcessTree(seedProcess);

    resumeProcess = spawnFixture(executable, root, 'resume', phase);
    const result = await waitForJson(resultPath, resumeProcess, readyPath + '.resume-error', phase + ' resume')
      .catch(async error => {
        // The QA main process writes resume failures beside the test root.
        if (fs.existsSync(resultPath)) throw error;
        const output = resumeProcess.getOutput();
        let resumeSafeStorageState = 'unavailable';
        try {
          const resumeHash = flushChromiumSafeStorageState(userDataDirectory);
          resumeSafeStorageState = resumeHash === seedSafeStorageKeyHash ? 'same DPAPI key persisted' : 'DPAPI key changed';
        } catch (stateError) {
          resumeSafeStorageState = stateError instanceof Error ? stateError.message : 'Local State check failed';
        }
        throw new Error(error.message + ' [safeStorage Local State: ' + resumeSafeStorageState + ']\n' +
          output.stderr.slice(-8000) + output.stdout.slice(-2000));
      });
    const resumeSafeStorageKeyHash = flushChromiumSafeStorageState(userDataDirectory);
    assert.equal(resumeSafeStorageKeyHash, seedSafeStorageKeyHash, phase + ': Chromium DPAPI key should persist across restart');
    assert.deepEqual(result, {
      ok: true,
      phase,
      localMode: phase === 'folder_primary' ? 'folder_primary' : 'migration_pending',
      journalPreserved: true,
      freshBeginRejected: true,
    });
    const exit = await waitForExit(resumeProcess, phase + ' resume');
    assert.equal(exit.code, 0, phase + ': resumed QA Electron process should exit cleanly');
    console.log('PASS packaged Electron forced restart: ' + phase);
  } finally {
    if (seedProcess) {
      try { await killProcessTree(seedProcess); } catch {}
    }
    if (resumeProcess && resumeProcess.child.exitCode === null && resumeProcess.child.signalCode === null) {
      try { await killProcessTree(resumeProcess); } catch {}
    }
    // Do not recursively delete the encrypted POS fixture here. The production
    // profile ACL intentionally removes inherited permissions and restricts
    // access to the test user + SYSTEM. Hosted GitHub runners discard the whole
    // RUNNER_TEMP tree when the job ends, so leaving this unique disposable root
    // until runner teardown is safer than weakening ACLs for test cleanup.
  }
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('The packaged Electron process-restart test must run on Windows.');
  }
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp || !fs.existsSync(runnerTemp)) {
    throw new Error('RUNNER_TEMP must be available to isolate packaged QA userData and data folders.');
  }
  const tempRoot = fs.realpathSync(runnerTemp);
  const executable = findPackagedQaExecutable(process.argv[2]);
  if (!fs.existsSync(executable)) throw new Error('Packaged QA executable is missing.');
  for (const phase of PHASES) await runPhase(executable, tempRoot, phase);
  console.log('PASS all packaged Electron migration process-restart phases: ' + PHASES.join(', '));
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
