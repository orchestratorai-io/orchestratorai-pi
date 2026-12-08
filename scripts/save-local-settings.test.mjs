import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('an interrupted settings write preserves the previous file and can be retried', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'pi-save-settings-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const scripts = join(workspace, 'scripts');
  const save = join(scripts, 'save-local-settings.mjs');
  const draft = join(workspace, '.env.draft');
  const destination = join(workspace, '.env');
  const previous = 'DECISION_MODEL=previous\n';
  const replacement = '# Local configuration\n' + '# Comment\n'.repeat(4096) + 'DECISION_MODEL=updated\n';
  await mkdir(scripts);
  await copyFile(new URL('./save-local-settings.mjs', import.meta.url), save);
  await writeFile(destination, previous);
  await writeFile(draft, replacement);

  // Limit the subprocess's file size so the OS fails its write partway through.
  const command = [process.execPath, save, draft];
  const failed = spawnSync('/bin/sh', ['-c', 'ulimit -f 4 && exec "$@"', 'save-settings', ...command],
    { encoding: 'utf8' });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /EFBIG/);
  assert.equal(await readFile(destination, 'utf8'), previous);
  assert.deepEqual((await readdir(workspace)).sort(), ['.env', '.env.draft', 'scripts']);

  const saved = spawnSync(command[0], command.slice(1), { encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(await readFile(destination, 'utf8'), replacement);
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
});

test('a failed settings flush preserves the previous file and can be retried', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'pi-save-settings-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const scripts = join(workspace, 'scripts');
  const draft = join(workspace, '.env.draft');
  const destination = join(workspace, '.env');
  const previous = 'DECISION_MODEL=previous\n';
  const replacement = 'DECISION_MODEL=updated\n';
  await mkdir(scripts);
  await copyFile(new URL('./save-local-settings.mjs', import.meta.url), join(scripts, 'save-local-settings.mjs'));
  await writeFile(destination, previous);
  await writeFile(draft, replacement);
  await writeFile(join(workspace, 'fail-fsync.mjs'), `
    import fs from 'node:fs';
    fs.fsync = (_fd, callback) => queueMicrotask(() => {
      callback(Object.assign(new Error('EIO: injected settings flush failure'), { code: 'EIO' }));
    });
  `);

  const args = ['scripts/save-local-settings.mjs', '.env.draft'];
  const options = { cwd: workspace, encoding: 'utf8' };
  const failed = spawnSync(process.execPath, ['--import', './fail-fsync.mjs', ...args], options);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /EIO: injected settings flush failure/);
  assert.equal(await readFile(destination, 'utf8'), previous);
  assert.deepEqual((await readdir(workspace)).sort(), ['.env', '.env.draft', 'fail-fsync.mjs', 'scripts']);

  const saved = spawnSync(process.execPath, args, options);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(await readFile(destination, 'utf8'), replacement);
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(workspace)).sort(), ['.env', '.env.draft', 'fail-fsync.mjs', 'scripts']);
});
