import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireLaneLock, lockDirectory, lockDirEnv, LaneLockError, parseLockPid, pidState, privateLockDir } from './lane-lock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const roots = [];
after(async () => {
  for (const root of roots) {
    spawnSync('/bin/chmod', ['-R', 'u+rwx', root]);
    await rm(root, { recursive: true, force: true });
  }
});

async function tempRoot() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-lane-lock-')));
  roots.push(root);
  return root;
}

async function lockDir(root, name = 'lock', mode = 0o700) {
  const dir = path.join(root, name);
  await mkdir(dir);
  await chmod(dir, mode);
  return dir;
}

const env = (dir) => ({ [lockDirEnv]: dir });
const modeOf = async (p) => (await lstat(p)).mode & 0o7777;

/** The PID of a process that has already exited. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(child.stdout);
  assert.equal(pidState(pid), 'gone');
  return pid;
}

test('lockDirectory defaults to a per-user folder and refuses unsafe overrides', () => {
  assert.deepEqual(lockDirectory({}), { dir: `/tmp/orchestratorai-legal-${process.getuid()}`, create: true });
  assert.deepEqual(lockDirectory({ [lockDirEnv]: '/var/x/foo..bar//' }), { dir: '/var/x/foo..bar', create: false });
  const bad = {
    '': /is empty/, '   ': /is empty/, '\t': /is empty/, '/a/b\0c': /control character/, '/a/b\nc': /control character/,
    '/a/\u001bb': /control character/, 'relative/dir': /not an absolute path/, './x': /not an absolute path/,
    '/': /is \//, '///': /is \//, '/a/../b': /\. or \.\. component/, '/a/..': /\. or \.\. component/,
    '/a/../': /\. or \.\. component/, '/a/./b': /\. or \.\. component/, '/..': /\. or \.\. component/,
  };
  for (const [value, pattern] of Object.entries(bad)) {
    assert.throws(() => lockDirectory({ [lockDirEnv]: value }), (error) => error instanceof LaneLockError && pattern.test(error.message), JSON.stringify(value));
  }
});

test('parseLockPid accepts only a positive integer and a newline', () => {
  assert.equal(parseLockPid('1\n'), 1);
  assert.equal(parseLockPid('4242\n'), 4242);
  for (const value of ['', '\n', '0\n', '-1\n', '012\n', '12', '12\n\n', '12\n13\n', ' 12\n', '12 \n', '1e3\n', 'abc\n',
    '0x10\n', '99999999999\n', '4294967296\n', '12.5\n']) {
    assert.equal(parseLockPid(value), null, JSON.stringify(value));
  }
});

test('privateLockDir accepts a clean 0700 folder of ours and refuses everything else', async () => {
  const root = await tempRoot();
  const good = await lockDir(root, 'good');
  assert.equal(await privateLockDir(env(good)), good);
  assert.equal(await privateLockDir(env(`${good}/`)), good);

  const target = await lockDir(root, 'target');
  await symlink(target, path.join(root, 'link'));
  await assert.rejects(privateLockDir(env(path.join(root, 'link'))), /is a symlink/);
  await assert.rejects(privateLockDir(env(`${path.join(root, 'link')}/`)), /is a symlink/);

  await writeFile(path.join(root, 'file'), '');
  await assert.rejects(privateLockDir(env(path.join(root, 'file'))), /is not a folder/);
  await assert.rejects(privateLockDir(env(path.join(root, 'missing'))), /does not exist/);
  assert.equal(existsSync(path.join(root, 'missing')), false, 'an override folder was created');

  for (const mode of [0o755, 0o750, 0o770, 0o777, 0o701, 0o711, 0o1700, 0o1777]) {
    const dir = await lockDir(root, `m${mode.toString(8)}`, mode);
    assert.equal(await modeOf(dir), mode, `chmod ${mode.toString(8)} did not stick`);
    await assert.rejects(privateLockDir(env(dir)), /has mode/, mode.toString(8));
  }
  // A folder of another account (root's /usr) is refused for its owner.
  await assert.rejects(privateLockDir(env('/usr')), /not owned by you/);
});

test('acquire writes a 0600 PID file, leaves no temp file, and release removes only its own lock', async () => {
  const dir = await lockDir(await tempRoot());
  const file = path.join(dir, 'ollama.lock');
  const lane = await acquireLaneLock({ env: env(dir) });
  assert.equal(lane.file, file);
  assert.equal(await readFile(file, 'utf8'), `${process.pid}\n`);
  assert.equal(await modeOf(file), 0o600);
  assert.ok((await lstat(file)).isFile());
  assert.deepEqual(await readdir(dir), ['ollama.lock']);
  await lane.release();
  assert.deepEqual(await readdir(dir), []);
  await lane.release();

  // Another run's lock that replaced ours is not removed by our release.
  const second = await acquireLaneLock({ env: env(dir) });
  await rm(file);
  await writeFile(file, '777\n', { mode: 0o600 });
  await second.release();
  assert.equal(await readFile(file, 'utf8'), '777\n');
});

test('the default per-user folder is made 0700 when missing and refused when planted', async () => {
  const base = await tempRoot();
  const dir = path.join(base, `orchestratorai-legal-${process.getuid()}`);
  const lane = await acquireLaneLock({ env: {}, base });
  assert.equal(lane.file, path.join(dir, 'ollama.lock'));
  assert.equal(await modeOf(dir), 0o700);
  await lane.release();
  await rm(dir, { recursive: true });

  // Planted first as a symlink to a folder, or left open: refused, nothing written.
  const elsewhere = await lockDir(base, 'elsewhere');
  await symlink(elsewhere, dir);
  await assert.rejects(acquireLaneLock({ env: {}, base }), /is a symlink/);
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(dir);
  await lockDir(base, path.basename(dir), 0o777);
  await assert.rejects(acquireLaneLock({ env: {}, base }), /has mode 0777/);
  assert.deepEqual(await readdir(dir), []);
});

test('a live holder fails a second run at once and keeps its lock', async () => {
  const dir = await lockDir(await tempRoot());
  const lane = await acquireLaneLock({ env: env(dir) });
  const started = Date.now();
  await assert.rejects(acquireLaneLock({ env: env(dir), pid: process.pid + 1 }), new RegExp(`held by another run \\(pid ${process.pid},`));
  await assert.rejects(acquireLaneLock({ env: env(dir) }), /held by another run/);
  assert.ok(Date.now() - started < 2000, 'contention waited instead of failing fast');
  assert.equal(await readFile(lane.file, 'utf8'), `${process.pid}\n`);
  assert.deepEqual(await readdir(dir), ['ollama.lock']);
  await lane.release();
});

test('a lock left by a process that no longer exists is recovered', async () => {
  const dir = await lockDir(await tempRoot());
  const file = path.join(dir, 'ollama.lock');
  const dead = deadPid();
  await writeFile(file, `${dead}\n`, { mode: 0o600 });
  const lane = await acquireLaneLock({ env: env(dir) });
  assert.equal(await readFile(file, 'utf8'), `${process.pid}\n`);
  assert.deepEqual(await readdir(dir), ['ollama.lock']);
  await lane.release();
});

test('a symlinked lock is refused and neither the link nor its target is touched', async () => {
  const root = await tempRoot();
  const dir = await lockDir(root);
  const file = path.join(dir, 'ollama.lock');
  // A link to a victim file, and a dangling link that would create a file elsewhere.
  const victim = path.join(root, 'victim');
  await writeFile(victim, `${deadPid()}\n`, { mode: 0o600 });
  await symlink(victim, file);
  await assert.rejects(acquireLaneLock({ env: env(dir) }), /is a symlink/);
  assert.equal(await readlink(file), victim);
  assert.equal(await readFile(victim, 'utf8').then((s) => parseLockPid(s) !== null), true);
  await rm(file);
  const planted = path.join(root, 'planted');
  await symlink(planted, file);
  await assert.rejects(acquireLaneLock({ env: env(dir) }), /is a symlink/);
  assert.equal(existsSync(planted), false, 'the lock followed a dangling symlink');
  assert.equal(await readlink(file), planted);
  assert.deepEqual((await readdir(dir)).sort(), ['ollama.lock']);
});

test('a lock that is not a 0600 regular file holding a PID is refused and left alone', async () => {
  const root = await tempRoot();
  const dead = deadPid();
  const cases = [
    ['folder', async (file) => { await mkdir(file); }, /not a regular file/],
    ['0644', async (file) => { await writeFile(file, `${dead}\n`); await chmod(file, 0o644); }, /has mode 0644/],
    ['0666', async (file) => { await writeFile(file, `${dead}\n`); await chmod(file, 0o666); }, /has mode 0666/],
    ['0700', async (file) => { await writeFile(file, `${dead}\n`); await chmod(file, 0o700); }, /has mode 0700/],
    ['empty', async (file) => { await writeFile(file, '', { mode: 0o600 }); }, /valid PID/],
    ['zero', async (file) => { await writeFile(file, '0\n', { mode: 0o600 }); }, /valid PID/],
    ['negative', async (file) => { await writeFile(file, '-1\n', { mode: 0o600 }); }, /valid PID/],
    ['text', async (file) => { await writeFile(file, 'pid=12\n', { mode: 0o600 }); }, /valid PID/],
    ['large', async (file) => { await writeFile(file, `${'1'.repeat(200)}\n`, { mode: 0o600 }); }, /valid PID/],
  ];
  for (const [name, make, pattern] of cases) {
    const dir = await lockDir(root, name);
    const file = path.join(dir, 'ollama.lock');
    await make(file);
    const before = await lstat(file);
    await assert.rejects(acquireLaneLock({ env: env(dir) }), pattern, name);
    const now = await lstat(file);
    assert.equal(now.ino, before.ino, `${name} lock was replaced`);
    assert.deepEqual(await readdir(dir), ['ollama.lock'], `${name} left a temp file`);
  }
});

test('an unsafe lock folder is refused before any lock file is written', async () => {
  const root = await tempRoot();
  const open = await lockDir(root, 'open', 0o777);
  await assert.rejects(acquireLaneLock({ env: env(open) }), /has mode 0777/);
  assert.deepEqual(await readdir(open), []);
  await assert.rejects(acquireLaneLock({ env: env(`${open}/../open`) }), /\. or \.\. component/);
  await assert.rejects(acquireLaneLock({ env: env('') }), /is empty/);
});

test('contending runners: exactly one of several processes takes the lane', async () => {
  const dir = await lockDir(await tempRoot());
  const script = `
    import { acquireLaneLock } from ${JSON.stringify(path.join(here, 'lane-lock.mjs'))};
    try {
      const lane = await acquireLaneLock();
      process.stdout.write('took');
      await new Promise((resolve) => setTimeout(resolve, 600));
      await lane.release();
    } catch (error) { process.stdout.write('refused:' + error.message); }`;
  const runs = Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env(dir) } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  }));
  const results = await Promise.all(runs);
  assert.ok(results.every(({ code }) => code === 0), JSON.stringify(results));
  assert.equal(results.filter(({ out }) => out === 'took').length, 1, JSON.stringify(results));
  assert.ok(results.filter(({ out }) => out !== 'took').every(({ out }) => /^refused:.*held by another run/.test(out)), JSON.stringify(results));
  assert.deepEqual(await readdir(dir), [], 'the lane was not released');
});

test('run.mjs takes the lane through lane-lock.mjs, not a fixed /tmp lock', async () => {
  const source = await readFile(path.join(here, 'run.mjs'), 'utf8');
  assert.ok(!source.includes('/tmp/orchestratorai-legal-ollama.lock'));
  assert.doesNotMatch(source, /mkdir\(lock|rmdir\(lock/);
  assert.match(source, /import \{ acquireLaneLock \} from '\.\/lane-lock\.mjs';/);
  assert.match(source, /const lane = await acquireLaneLock\(\);/);
  assert.match(source, /finally \{\n\s+await lane\.release\(\);/);
});
