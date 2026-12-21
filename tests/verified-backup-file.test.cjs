const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { saveVerifiedFile } = require('../electron/verified-backup.cjs');

async function withTempDirectory(run) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-test-'));
  try {
    await run(directory);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

test('verified backup writer saves exact UTF-8 bytes and SHA-256 atomically', async () => {
  await withTempDirectory(async directory => {
    const targetPath = path.join(directory, 'nexfix-backup.json');
    const content = JSON.stringify({ shop: 'Nexfix', note: 'සිංහල UTF-8', rows: [1, 2, 3] });
    const result = await saveVerifiedFile({ targetPath, content });

    assert.equal(result.ok, true);
    assert.equal(result.bytes, Buffer.byteLength(content, 'utf8'));
    assert.equal(result.sha256, require('node:crypto').createHash('sha256').update(content, 'utf8').digest('hex'));
    assert.equal(await fs.promises.readFile(targetPath, 'utf8'), content);
    assert.deepEqual((await fs.promises.readdir(directory)).sort(), ['nexfix-backup.json']);
  });
});

test('failed read-back verification restores the previous backup and removes temporary files', async () => {
  await withTempDirectory(async directory => {
    const targetPath = path.join(directory, 'nexfix-backup.json');
    await fs.promises.writeFile(targetPath, 'previous-good-backup', 'utf8');

    const promises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readFile') return async () => Buffer.from('tampered-read-back');
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'promises') return promises;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await assert.rejects(
      saveVerifiedFile({ targetPath, content: 'new-backup-content' }, { fileSystem }),
      /read-back verification failed/,
    );
    assert.equal(await fs.promises.readFile(targetPath, 'utf8'), 'previous-good-backup');
    assert.deepEqual((await fs.promises.readdir(directory)).sort(), ['nexfix-backup.json']);
  });
});

test('failed read-back verification does not leave a corrupt new backup behind', async () => {
  await withTempDirectory(async directory => {
    const targetPath = path.join(directory, 'first-backup.json');
    const promises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readFile') return async () => Buffer.from('tampered-read-back');
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const fileSystem = new Proxy(fs, {
      get(target, property) {
        if (property === 'promises') return promises;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    await assert.rejects(
      saveVerifiedFile({ targetPath, content: 'first-backup-content' }, { fileSystem }),
      /read-back verification failed/,
    );
    assert.equal(fs.existsSync(targetPath), false);
    assert.deepEqual(await fs.promises.readdir(directory), []);
  });
});

test('verified backup writer rejects unsafe arguments and empty payloads', async () => {
  await assert.rejects(saveVerifiedFile({ targetPath: 'relative.json', content: 'data' }), /Invalid backup save request/);
  await withTempDirectory(async directory => {
    await assert.rejects(saveVerifiedFile({ targetPath: path.join(directory, 'empty.json'), content: '' }), /size is outside/);
  });
});
