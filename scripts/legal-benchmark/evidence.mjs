import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;

async function entry(file, kind, optional = false) {
  const info = await lstat(file).catch((error) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  return info && validate(file, kind, info);
}

function validate(file, kind, info) {
  const validType = kind === 'directory' ? info.isDirectory() : info.isFile() && info.nlink === 1;
  if (!validType || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error(`Evidence path must be an owner-only ${kind} without links: ${file}`);
  }
  return info;
}

async function canonicalDirectory(directory) {
  const info = await entry(directory, 'directory');
  if (await realpath(directory) !== directory) {
    throw new Error(`Evidence path must be canonical and contain no symlinks: ${directory}`);
  }
  return info;
}

export async function openEvidence(root, workspace) {
  root = path.resolve(root);
  if (root === workspace || root.startsWith(workspace + path.sep)) {
    throw new Error('Use a private evidence directory outside the Pi worktree');
  }
  const approved = await canonicalDirectory(root);

  function assertContained(target) {
    if (target !== root && (!target.startsWith(root + path.sep) || path.resolve(target) !== target)) {
      throw new Error('Evidence path escaped its private root');
    }
  }

  async function directory(target) {
    assertContained(target);
    const relative = path.relative(root, target);
    let info = await canonicalDirectory(root);
    if (!sameEntry(info, approved)) throw new Error('Private evidence root changed');
    let current = root;
    for (const part of relative ? relative.split(path.sep) : []) {
      current = path.join(current, part);
      info = await entry(current, 'directory');
    }
    if (await realpath(target) !== target) throw new Error('Evidence directory is no longer canonical');
    return info;
  }

  async function unchanged(target, before) {
    if (!sameEntry(await directory(target), before)) throw new Error('Evidence directory changed');
  }

  async function file(target, optional = false) {
    assertContained(target);
    await directory(path.dirname(target));
    return entry(target, 'file', optional);
  }

  async function createDirectory(target, { reuse = false } = {}) {
    assertContained(target);
    const parent = path.dirname(target);
    const before = await directory(parent);
    try {
      await mkdir(target, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST' || !reuse) throw error;
    }
    await unchanged(parent, before);
    await directory(target);
  }

  async function read(target) {
    assertContained(target);
    const parent = path.dirname(target);
    const before = await directory(parent);
    const expected = await entry(target, 'file');
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!sameEntry(validate(target, 'file', await handle.stat()), expected)) {
        throw new Error('Evidence file changed');
      }
      await unchanged(parent, before);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  async function write(target, content) {
    assertContained(target);
    const parent = path.dirname(target);
    const before = await directory(parent);
    await entry(target, 'file', true);
    const temporary = path.join(parent, `.evidence-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    let published = false;
    const identity = await handle.stat();
    try {
      await unchanged(parent, before);
      await handle.writeFile(content);
      if (!sameEntry(await entry(temporary, 'file'), identity)) {
        throw new Error('Temporary evidence file changed');
      }
      await entry(target, 'file', true);
      await unchanged(parent, before);
      // Rename replaces the directory entry atomically and never follows a final symlink.
      await rename(temporary, target);
      published = true;
    } finally {
      await handle.close();
      if (!published) {
        // Clean up only our entry in the original directory.
        await unchanged(parent, before).then(async () => {
          const info = await entry(temporary, 'file', true);
          if (info && sameEntry(info, identity)) await unlink(temporary);
        }).catch(() => {});
      }
    }
  }

  return { root, directory, createDirectory, file, read, write };
}

export function evidenceChild(parent, name) {
  if (typeof name !== 'string' || name.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Expected a canonical relative evidence path');
  }
  return path.join(parent, name);
}
