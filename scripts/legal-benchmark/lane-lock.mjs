// The cooperative Ollama lane lock that generation takes, so two benchmark
// runs never share one Ollama instance.
//
// It used to be `mkdir /tmp/orchestratorai-legal-ollama.lock`: a fixed name in
// a shared folder that any account could create first (holding the lane
// forever), and a lock a crash left behind was never recovered. Now the lock
// lives in a per-user folder, `ORCHESTRATORAI_LEGAL_LOCK_DIR` or
// `/tmp/orchestratorai-legal-<uid>`, used only when it is an absolute path
// with no `.` or `..` component and no control character, to a real folder
// (not a symlink) owned by this user with mode 0700 exactly (no setuid, setgid
// or sticky bit). The default folder is created 0700 when missing; one someone
// else planted is refused, never used.
//
// Inside it, `ollama.lock` is a 0600 regular file holding `<pid>\n`. It is
// written to a private temporary name (O_CREAT | O_EXCL | O_NOFOLLOW) and
// hard-linked into place, which fails if the name exists, so the lock never
// exists half-written; the temporary file is removed whatever happens, also
// when the chmod, write or sync fails. A held lock is opened with O_NOFOLLOW
// and O_NONBLOCK (so a FIFO planted at the lock name cannot hang the open
// waiting for a writer) and checked with fstat: a symlink, non-regular file, foreign owner, wrong mode, or anything
// but a positive integer PID is refused and left alone. A lock whose PID is
// alive (or not ours to signal) holds the lane; one whose PID is gone is moved
// aside by rename, checked to be the same file that was read, and removed.
// Release removes the lock only while it is still the file this process made.
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const lockDirEnv = 'ORCHESTRATORAI_LEGAL_LOCK_DIR';
export const lockName = 'ollama.lock';
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const uid = () => process.getuid();

export class LaneLockError extends Error {}
const refuse = (message) => { throw new LaneLockError(message); };

/** The lock folder to use, from the override or the per-user default under `base` (tests pass their own). */
export function lockDirectory(env = process.env, base = '/tmp') {
  if (!Object.hasOwn(env, lockDirEnv) || env[lockDirEnv] === undefined) {
    return { dir: path.join(base, `orchestratorai-legal-${uid()}`), create: true };
  }
  const value = String(env[lockDirEnv]);
  if (!value.trim()) refuse(`${lockDirEnv} is empty`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(value)) refuse(`${lockDirEnv} has a control character`);
  if (!value.startsWith('/')) refuse(`${lockDirEnv} is not an absolute path`);
  const trimmed = value.replace(/\/+$/u, '');
  if (!trimmed) refuse(`${lockDirEnv} is /, not a folder of its own`);
  if (trimmed.split('/').some((part) => part === '.' || part === '..')) refuse(`${lockDirEnv} has a . or .. component`);
  return { dir: trimmed, create: false };
}

function checkMode(info, want, what) {
  if (info.uid !== uid()) refuse(`${what} is not owned by you`);
  const mode = info.mode & 0o7777;
  if (mode !== want) refuse(`${what} has mode ${mode.toString(8).padStart(4, '0')}, need ${want.toString(8).padStart(4, '0')}`);
}

/** The lock folder, created when it is the default and missing, and checked. */
export async function privateLockDir(env = process.env, base = '/tmp') {
  const { dir, create } = lockDirectory(env, base);
  if (create) {
    await mkdir(dir, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  }
  const info = await lstat(dir).catch((error) => {
    if (error.code === 'ENOENT') refuse(`lock folder ${dir} does not exist (create it with: mkdir -m 700 "${dir}")`);
    throw error;
  });
  if (info.isSymbolicLink()) refuse(`lock folder ${dir} is a symlink`);
  if (!info.isDirectory()) refuse(`lock folder ${dir} is not a folder`);
  checkMode(info, 0o700, `lock folder ${dir}`);
  return dir;
}

/** Strictly `<positive integer>\n`, nothing else. */
export function parseLockPid(content) {
  const match = /^([1-9]\d{0,9})\n$/u.exec(content);
  const pid = match && Number(match[1]);
  return pid && Number.isSafeInteger(pid) && pid <= 0x7fffffff ? pid : null;
}

/** alive: the PID runs (or is not ours to signal); gone: no such process. */
export function pidState(pid) {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error.code === 'ESRCH') return 'gone';
    return 'alive';
  }
}

/** Read a lock file without following a symlink; refuse anything not ours. */
async function readLock(file) {
  let handle;
  try {
    handle = await open(file, readFlags);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP' || error.code === 'EMLINK') refuse(`lock ${file} is a symlink; remove it by hand`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) refuse(`lock ${file} is not a regular file; remove it by hand`);
    checkMode(info, 0o600, `lock ${file}`);
    const content = info.size <= 64 ? (await handle.readFile('utf8')) : '';
    const pid = parseLockPid(content);
    if (!pid) refuse(`lock ${file} does not hold a valid PID; remove it by hand once no run uses the lane`);
    return { pid, dev: info.dev, ino: info.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Write `<pid>\n` to a fresh private file and link it in as the lock. The
 * temporary file is unlinked on every path, including a failed chmod, write,
 * sync, stat or close. `openFile` is fs/promises `open`; tests pass a wrapper.
 */
async function tryCreate(dir, file, pid, openFile) {
  const temp = path.join(dir, `.${lockName}.${pid}.${randomBytes(6).toString('hex')}`);
  const handle = await openFile(temp, createFlags, 0o600);
  try {
    let info;
    try {
      await handle.chmod(0o600);
      await handle.writeFile(`${pid}\n`);
      await handle.sync();
      info = await handle.stat();
    } finally {
      await handle.close();
    }
    try {
      await link(temp, file);
      return { dev: info.dev, ino: info.ino };
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      throw error;
    }
  } finally {
    await unlink(temp).catch(() => {});
  }
}

/** Move a stale lock aside, then remove it only if it is the file we read. */
async function breakStale(dir, file, held) {
  const aside = path.join(dir, `.${lockName}.stale.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    await rename(file, aside);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const moved = await lstat(aside);
  if (moved.dev === held.dev && moved.ino === held.ino) {
    await unlink(aside);
    return;
  }
  // Another run took the lane between the read and the rename: put its lock back.
  await link(aside, file).catch(() => {});
  await unlink(aside).catch(() => {});
  refuse('Exclusive Ollama lane is held by another run');
}

/**
 * Take the lane or throw. Never waits: a live holder fails at once.
 * Returns { file, release } where release() is safe to call more than once.
 */
export async function acquireLaneLock({ env = process.env, base = '/tmp', pid = process.pid, attempts = 3, openFile = open } = {}) {
  const dir = await privateLockDir(env, base);
  const file = path.join(dir, lockName);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const mine = await tryCreate(dir, file, pid, openFile);
    if (mine) {
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        const info = await lstat(file).catch(() => null);
        if (info && !info.isSymbolicLink() && info.dev === mine.dev && info.ino === mine.ino) await unlink(file);
      };
      return { file, release };
    }
    const held = await readLock(file);
    if (!held) continue;
    if (held.pid === pid || pidState(held.pid) === 'alive') {
      refuse(`Exclusive Ollama lane is held by another run (pid ${held.pid}, lock ${file})`);
    }
    await breakStale(dir, file, held);
  }
  return refuse(`Could not take the Ollama lane lock at ${file}`);
}
