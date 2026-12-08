import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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

// ------------------------------------------------- #100 review: FIFO, temp file, EPERM

/** Run acquireLaneLock() in a child with the lock folder set, killed after `ms`. */
function acquireInChild(dir, ms = 5000) {
  const script = `
    import { acquireLaneLock } from ${JSON.stringify(path.join(here, 'lane-lock.mjs'))};
    try { const lane = await acquireLaneLock(); process.stdout.write('took'); await lane.release(); }
    catch (error) { process.stdout.write('refused:' + error.message); }`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...env(dir) }, encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL',
  });
}

test('a FIFO planted at the lock name is refused at once, not waited on for a writer', async () => {
  const dir = await lockDir(await tempRoot());
  const file = path.join(dir, 'ollama.lock');
  const made = spawnSync('/usr/bin/mkfifo', ['-m', '600', file]);
  assert.equal(made.status, 0, String(made.stderr));
  const started = Date.now();
  const r = acquireInChild(dir);
  assert.equal(r.signal, null, 'opening the FIFO hung until the child was killed');
  assert.ok(Date.now() - started < 4000, 'opening the FIFO waited');
  assert.match(r.stdout, /^refused:lock .* is not a regular file; remove it by hand$/);
  assert.ok((await lstat(file)).isFIFO(), 'the FIFO was replaced');
  assert.deepEqual(await readdir(dir), ['ollama.lock'], 'a temp file was left');
});

test('the temporary lock file is removed when its chmod, write, sync, stat or close fails', async () => {
  const root = await tempRoot();
  for (const failing of ['chmod', 'writeFile', 'sync', 'stat', 'close']) {
    const dir = await lockDir(root, failing);
    const boom = Object.assign(new Error(`injected ${failing} failure`), { code: 'EIO' });
    let opened = 0;
    const openFile = async (...args) => {
      opened += 1;
      const handle = await open(...args);
      const call = (name) => async (...rest) => {
        if (name === 'close') { await handle.close(); }
        if (name === failing) throw boom;
        return name === 'close' ? undefined : handle[name](...rest);
      };
      return { chmod: call('chmod'), writeFile: call('writeFile'), sync: call('sync'), stat: call('stat'), close: call('close') };
    };
    await assert.rejects(acquireLaneLock({ env: env(dir), openFile }), (error) => error === boom, failing);
    assert.equal(opened, 1, failing);
    assert.deepEqual(await readdir(dir), [], `${failing} failure left a temp lock file`);
  }
});

test('EPERM from process.kill(pid, 0) means the holder is alive, not stale', async () => {
  // A live process of another account: signalling it is not allowed.
  if (process.getuid() !== 0) assert.equal(pidState(1), 'alive');
  const dead = deadPid();
  const realKill = process.kill;
  const fail = (code) => (pid, signal) => {
    if (pid === dead && signal === 0) throw Object.assign(new Error(code), { code });
    return realKill.call(process, pid, signal);
  };
  try {
    process.kill = fail('EPERM');
    assert.equal(pidState(dead), 'alive');
    const dir = await lockDir(await tempRoot());
    const file = path.join(dir, 'ollama.lock');
    await writeFile(file, `${dead}\n`, { mode: 0o600 });
    const before = await lstat(file);
    await assert.rejects(acquireLaneLock({ env: env(dir) }), new RegExp(`held by another run \\(pid ${dead},`));
    assert.equal((await lstat(file)).ino, before.ino, 'an EPERM holder was treated as stale');
    assert.equal(await readFile(file, 'utf8'), `${dead}\n`);
    assert.deepEqual(await readdir(dir), ['ollama.lock']);
    process.kill = fail('ESRCH');
    assert.equal(pidState(dead), 'gone');
  } finally {
    process.kill = realKill;
  }
});

// ------------------------------------- scripts/ollama-lock.sh: the shell side of the lock

const shellLock = path.join(here, '..', 'ollama-lock.sh');
const SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin';
const shellEnv = (dir) => ({ PATH: SYSTEM, ...(dir === undefined ? {} : env(dir)) });

/** Run ollama-lock.sh to completion. */
function lockSh(dir, args, extra = {}) {
  return spawnSync(shellLock, args, { env: { ...shellEnv(dir), ...extra }, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
}

/** Start ollama-lock.sh in the background; `done` resolves with its status and output. */
function lockShAsync(dir, args) {
  const child = spawn(shellLock, args, { env: shellEnv(dir) });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out, err }));
  });
  return { child, done };
}

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) assert.fail('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('ollama-lock.sh is an executable bash script', async () => {
  assert.equal((await lstat(shellLock)).mode & 0o777, 0o755);
  assert.equal((await readFile(shellLock, 'utf8')).split('\n', 1)[0], '#!/bin/bash');
  assert.equal(spawnSync('/bin/bash', ['-n', shellLock]).status, 0);
});

test('ollama-lock.sh holds a 0600 PID lock while the command runs, passes its status through and releases', async () => {
  const dir = await lockDir(await tempRoot());
  const r = lockSh(dir, ['/bin/sh', '-c', 'cat "$1/ollama.lock"; ls -A "$1"; stat -f %Lp "$1/ollama.lock"; exit 7', 'sh', dir]);
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, `${r.pid}\nollama.lock\n600\n`);
  assert.deepEqual(await readdir(dir), [], 'the lane was not released');
  const ok = lockSh(dir, ['--', '/usr/bin/true']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(await readdir(dir), []);
  for (const args of [[], ['--wait'], ['--wait', 'x', '/usr/bin/true'], ['--wait', '1']]) {
    assert.equal(lockSh(dir, args).status, 64, JSON.stringify(args));
  }
});

test('ollama-lock.sh refuses at once while lane-lock.mjs holds the lane, and lane-lock.mjs refuses while it does', async () => {
  const dir = await lockDir(await tempRoot());
  const marker = path.join(dir, '..', 'ran');
  const lane = await acquireLaneLock({ env: env(dir) });
  const started = Date.now();
  const r = lockSh(dir, ['/usr/bin/touch', marker]);
  assert.equal(r.status, 75, r.stderr);
  assert.match(r.stderr, new RegExp(`held by another run \\(pid ${process.pid},`));
  assert.ok(Date.now() - started < 3000, 'contention waited instead of failing fast');
  assert.equal(existsSync(marker), false, 'the command ran without the lane');
  assert.equal(await readFile(lane.file, 'utf8'), `${process.pid}\n`);
  await lane.release();

  // The shell holds it: lane-lock.mjs and a second shell run both refuse.
  const holder = lockShAsync(dir, ['/bin/sleep', '1']);
  await waitFor(() => existsSync(path.join(dir, 'ollama.lock')));
  await assert.rejects(acquireLaneLock({ env: env(dir) }), new RegExp(`held by another run \\(pid ${holder.child.pid},`));
  const second = lockSh(dir, ['/usr/bin/touch', marker]);
  assert.equal(second.status, 75, second.stderr);
  assert.equal(existsSync(marker), false);
  const done = await holder.done;
  assert.equal(done.status, 0, done.err);
  assert.deepEqual(await readdir(dir), []);
  const after = await acquireLaneLock({ env: env(dir) });
  await after.release();
});

test('ollama-lock.sh --wait takes the lane once the holder releases it', async () => {
  const dir = await lockDir(await tempRoot());
  const lane = await acquireLaneLock({ env: env(dir) });
  const waiter = lockShAsync(dir, ['--wait', '10', '/bin/sh', '-c', 'cat "$1/ollama.lock"', 'sh', dir]);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await lane.release();
  const r = await waiter.done;
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, `${waiter.child.pid}\n`);
  assert.deepEqual(await readdir(dir), []);
});

/**
 * A folder with one shim for `tool` that, the first time it is run on the lock
 * file, runs `action` (shell code, with $lock set) before the real tool: a
 * deterministic stand-in for another run racing between two steps of a check.
 */
async function raceShim(root, tool, action) {
  const bin = path.join(root, 'shim-bin');
  await mkdir(bin, { mode: 0o700 });
  const marker = path.join(root, `${tool}-raced`);
  await writeFile(path.join(bin, tool), [
    '#!/bin/sh',
    `for lock in "$@"; do :; done`,
    `case "$lock" in */ollama.lock) if [ ! -e ${JSON.stringify(marker)} ]; then : > ${JSON.stringify(marker)}; ${action}; fi ;; esac`,
    `exec /usr/bin/${tool} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return { PATH: `${bin}:${SYSTEM}`, marker };
}

test('ollama-lock.sh takes the lane when the held lock is released between its existence check and its stat', async () => {
  const root = await tempRoot();
  const dir = await lockDir(root);
  const file = path.join(dir, 'ollama.lock');
  await writeFile(file, `${process.pid}\n`, { mode: 0o600 });
  const { PATH, marker } = await raceShim(root, 'stat', 'rm -f -- "$lock"');
  const r = lockSh(dir, ['--wait', '5', '/bin/cat', file], { PATH });
  assert.ok(existsSync(marker), 'the race was not exercised');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /cannot be read/);
  assert.equal(r.stdout, `${r.pid}\n`);
  assert.deepEqual(await readdir(dir), []);
});

test('ollama-lock.sh takes the lane when the held lock is released while its PID is read', async () => {
  const root = await tempRoot();
  const dir = await lockDir(root);
  const file = path.join(dir, 'ollama.lock');
  await writeFile(file, `${process.pid}\n`, { mode: 0o600 });
  const { PATH, marker } = await raceShim(root, 'head', 'rm -f -- "$lock"');
  const r = lockSh(dir, ['--wait', '5', '/bin/cat', file], { PATH });
  assert.ok(existsSync(marker), 'the race was not exercised');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /valid PID|cannot be read/);
  assert.equal(r.stdout, `${r.pid}\n`);
  assert.deepEqual(await readdir(dir), []);
});

test('ollama-lock.sh still fails closed on a lock that stays in place but cannot be read', async () => {
  const root = await tempRoot();
  const dir = await lockDir(root);
  const file = path.join(dir, 'ollama.lock');
  const ranMarker = path.join(root, 'ran');
  await writeFile(file, `${process.pid}\n`, { mode: 0o600 });
  const bin = path.join(root, 'fail-bin');
  await mkdir(bin, { mode: 0o700 });
  await writeFile(path.join(bin, 'stat'), [
    '#!/bin/sh',
    'for last in "$@"; do :; done',
    'case "$last" in */ollama.lock) echo "stat: Permission denied" >&2; exit 1 ;; esac',
    'exec /usr/bin/stat "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const r = lockSh(dir, ['--wait', '2', '/usr/bin/touch', ranMarker], { PATH: `${bin}:${SYSTEM}` });
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /lock .* cannot be read/);
  assert.equal(existsSync(ranMarker), false, 'the command ran without the lane');
  assert.equal(await readFile(file, 'utf8'), `${process.pid}\n`, 'the unreadable lock was touched');
});

test('ollama-lock.sh releases the lane when it is stopped with TERM', async () => {
  const dir = await lockDir(await tempRoot());
  const holder = lockShAsync(dir, ['/bin/sleep', '1']);
  await waitFor(() => existsSync(path.join(dir, 'ollama.lock')));
  holder.child.kill('SIGTERM');
  const r = await holder.done;
  assert.equal(r.status, 143, r.err);
  assert.deepEqual(await readdir(dir), [], 'TERM left the lock behind');
});

test('ollama-lock.sh recovers a stale lock but keeps one whose holder exists, even another account\'s', async () => {
  const dir = await lockDir(await tempRoot());
  const file = path.join(dir, 'ollama.lock');
  await writeFile(file, `${deadPid()}\n`, { mode: 0o600 });
  const r = lockSh(dir, ['/bin/cat', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${r.pid}\n`);
  assert.deepEqual(await readdir(dir), []);
  if (process.getuid() !== 0) {
    // PID 1 is root's: kill -0 is refused (EPERM), and it is alive.
    await writeFile(file, '1\n', { mode: 0o600 });
    const held = lockSh(dir, ['/usr/bin/true']);
    assert.equal(held.status, 75, held.stderr);
    assert.equal(await readFile(file, 'utf8'), '1\n');
  }
});

test('ollama-lock.sh refuses an unsafe lock folder before writing anything or running the command', async () => {
  const root = await tempRoot();
  const marker = path.join(root, 'ran');
  const target = await lockDir(root, 'target');
  await symlink(target, path.join(root, 'link'));
  await writeFile(path.join(root, 'file'), '');
  const cases = [
    [path.join(root, 'link'), /is a symlink/],
    [`${path.join(root, 'link')}/`, /is a symlink/],
    [`${path.join(root, 'link')}//`, /is a symlink/],
    [path.join(root, 'file'), /is not a folder/],
    [path.join(root, 'missing'), /does not exist/],
    [`${target}/../target`, /\. or \.\. component/],
    [`${target}/./`, /\. or \.\. component/],
    [`${target}/..`, /\. or \.\. component/],
    ['relative/dir', /not an absolute path/],
    ['', /is empty/],
    ['  ', /is empty/],
    ['/', /is \//],
    ['///', /is \//],
    [`${target}\u001b`, /control character/],
    [`${target}\nx`, /control character/],
    ['/usr', /not owned by you/],
  ];
  for (const mode of [0o755, 0o750, 0o770, 0o777, 0o701, 0o711, 0o1700, 0o2700, 0o1777]) {
    const dir = await lockDir(root, `m${mode.toString(8)}`, mode);
    if (await modeOf(dir) !== mode) continue; // the setgid bit may not stick for a non-member group
    cases.push([dir, new RegExp(`has mode ${mode.toString(8).padStart(4, '0')}, need 0700`)]);
  }
  for (const [dir, pattern] of cases) {
    const r = lockSh(dir, ['/usr/bin/touch', marker]);
    assert.equal(r.status, 78, `${JSON.stringify(dir)}: ${r.stderr}`);
    assert.match(r.stderr, pattern, JSON.stringify(dir));
    assert.equal(existsSync(marker), false, `${JSON.stringify(dir)}: the command ran`);
  }
  assert.equal(existsSync(path.join(root, 'missing')), false, 'an override folder was created');
  assert.deepEqual(await readdir(target), [], 'something was written through the symlink');
});

test('ollama-lock.sh refuses a lock that is not a 0600 regular PID file of ours and leaves it alone', async () => {
  const root = await tempRoot();
  const dead = deadPid();
  const victim = path.join(root, 'victim');
  await writeFile(victim, `${dead}\n`, { mode: 0o600 });
  const elsewhere = await lockDir(root, 'elsewhere');
  const cases = [
    ['symlink', async (file) => { await symlink(victim, file); }, /is a symlink/],
    ['dangling', async (file) => { await symlink(path.join(root, 'planted'), file); }, /is a symlink/],
    ['fifo', async (file) => { assert.equal(spawnSync('/usr/bin/mkfifo', ['-m', '600', file]).status, 0); }, /not a regular file/],
    ['folder', async (file) => { await mkdir(file); }, /not a regular file/],
    ['folder link', async (file) => { await symlink(elsewhere, file); }, /is a symlink/],
    ['0644', async (file) => { await writeFile(file, `${dead}\n`); await chmod(file, 0o644); }, /has mode 0644/],
    ['0700', async (file) => { await writeFile(file, `${dead}\n`); await chmod(file, 0o700); }, /has mode 0700/],
    ['empty', async (file) => { await writeFile(file, '', { mode: 0o600 }); }, /valid PID/],
    ['zero', async (file) => { await writeFile(file, '0\n', { mode: 0o600 }); }, /valid PID/],
    ['no newline', async (file) => { await writeFile(file, `${dead}`, { mode: 0o600 }); }, /valid PID/],
    ['two lines', async (file) => { await writeFile(file, `${dead}\n1\n`, { mode: 0o600 }); }, /valid PID/],
    ['text', async (file) => { await writeFile(file, 'pid=12\n', { mode: 0o600 }); }, /valid PID/],
    ['large', async (file) => { await writeFile(file, `${'1'.repeat(200)}\n`, { mode: 0o600 }); }, /valid PID/],
    ['too big', async (file) => { await writeFile(file, '4294967296\n', { mode: 0o600 }); }, /valid PID/],
  ];
  for (const [name, make, pattern] of cases) {
    const dir = await lockDir(root, name);
    const file = path.join(dir, 'ollama.lock');
    await make(file);
    const before = await lstat(file);
    const started = Date.now();
    const r = lockSh(dir, ['/usr/bin/true']);
    assert.equal(r.status, 78, `${name}: ${r.stderr}`);
    assert.match(r.stderr, pattern, name);
    assert.ok(Date.now() - started < 3000, `${name}: waited`);
    assert.equal((await lstat(file)).ino, before.ino, `${name} lock was replaced`);
    assert.deepEqual(await readdir(dir), ['ollama.lock'], `${name} left a temp file`);
    if (before.isDirectory()) assert.deepEqual(await readdir(file), [], `${name}: a link was put inside it`);
  }
  assert.deepEqual(await readdir(elsewhere), [], 'a link was put in the folder a symlinked lock points at');
  assert.equal(existsSync(path.join(root, 'planted')), false, 'the lock followed a dangling symlink');
  assert.equal(await readFile(victim, 'utf8'), `${dead}\n`);
});

test('contending shell and node runners: exactly one takes the lane', async () => {
  const dir = await lockDir(await tempRoot());
  const shells = Array.from({ length: 4 }, () => lockShAsync(dir, ['/bin/sh', '-c', 'printf took; sleep 0.6']).done);
  const script = `
    import { acquireLaneLock } from ${JSON.stringify(path.join(here, 'lane-lock.mjs'))};
    try { const lane = await acquireLaneLock(); process.stdout.write('took'); await new Promise((r) => setTimeout(r, 600)); await lane.release(); }
    catch (error) { process.stdout.write('refused:' + error.message); }`;
  const nodes = Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env(dir) } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status: out === 'took' ? 0 : 75, out }));
  }));
  const results = await Promise.all([...shells, ...nodes]);
  assert.equal(results.filter(({ out }) => out === 'took').length, 1, JSON.stringify(results));
  assert.ok(results.filter(({ out }) => out !== 'took').every(({ status }) => status === 75), JSON.stringify(results));
  assert.deepEqual(await readdir(dir), [], 'the lane was not released');
});

test('AGENTS.md and the integrity rule point at the private per-user lock helper, not a shared /tmp lock', async () => {
  const repo = path.join(here, '..', '..');
  for (const doc of ['AGENTS.md', '.agents/rules/integrity-and-anti-gaming.md']) {
    const text = await readFile(path.join(repo, doc), 'utf8');
    assert.ok(!text.includes('/tmp/orchestratorai-ollama.lock'), `${doc} still names the shared /tmp lock`);
    assert.match(text, /scripts\/ollama-lock\.sh/, doc);
  }
});
