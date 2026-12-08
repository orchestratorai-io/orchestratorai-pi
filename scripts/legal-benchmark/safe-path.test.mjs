import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizePath, withSafePath } from './safe-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.dirname(process.execPath);
// The real tools, with Node's own folder first so `node` and `npm` resolve.
const realPath = [nodeDir, ...String(process.env.PATH ?? '').split(':').filter((entry) => entry.startsWith('/'))].join(':');

test('sanitizePath keeps only absolute, clean folders in first-seen order', () => {
  assert.equal(sanitizePath('.:./bin:bin:/usr/bin::/bin:'), '/usr/bin:/bin');
  assert.equal(sanitizePath(':/usr/bin'), '/usr/bin');
  assert.equal(sanitizePath('/usr/bin::/bin'), '/usr/bin:/bin');
  assert.equal(sanitizePath('/usr/bin:'), '/usr/bin');
  assert.equal(sanitizePath('/opt/../evil:/opt/x/..:/../bin:/usr/bin'), '/usr/bin');
  assert.equal(sanitizePath('/opt/foo..bar/bin:/opt/..hidden:/opt/x../bin'), '/opt/foo..bar/bin:/opt/..hidden:/opt/x../bin');
  assert.equal(sanitizePath('/a\0b:/a\rb:/a\nb:/usr/bin'), '/usr/bin');
  assert.equal(sanitizePath('/usr/bin:/bin:/usr/bin:/opt/homebrew/bin:/bin'), '/usr/bin:/bin:/opt/homebrew/bin');
  assert.equal(sanitizePath('/opt/./bin'), '/opt/./bin');
});

test('sanitizePath falls back to the system folders when nothing safe is left', () => {
  for (const value of [undefined, null, '', ':', '::', '.', 'bin:./bin', '/a/../b']) {
    assert.equal(sanitizePath(value), '/usr/bin:/bin');
  }
});

test('withSafePath filters only PATH and keeps every other variable', () => {
  assert.deepEqual(withSafePath({ PATH: '.:/usr/bin', HOME: '/h', X: '1' }), { PATH: '/usr/bin', HOME: '/h', X: '1' });
  assert.deepEqual(withSafePath({ HOME: '/h' }), { HOME: '/h', PATH: '/usr/bin:/bin' });
});

// A planted tool that leaves a marker file and prints a word no real tool does.
async function plant(dir, names) {
  for (const name of names) {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\necho planted > "$(dirname "$0")/${name}.ran"\necho PLANTED\n`);
    await chmod(file, 0o755);
  }
}

// Run a module snippet in a fresh Node whose own PATH is `prefix` plus the real
// tools, from `cwd`. Node is started by its absolute path, so only the
// helpers' own lookups can reach the planted tools.
const runWith = (cwd, prefix, source) => spawnSync(process.execPath, ['--input-type=module', '-e', source],
  { cwd, env: { ...process.env, PATH: prefix + realPath }, encoding: 'utf8' });

for (const prefix of ['.:', ':', 'bin:', './bin:']) {
  test(`git, tar, node and npm run the real tools with PATH="${prefix}<real>" and a planted copy in the working folder`, async (t) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-safe-path-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const project = path.join(root, 'project');
    const work = path.join(root, 'work');
    for (const dir of [repo, project, work, path.join(repo, '.pi')]) await mkdir(dir, { recursive: true });
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: withSafePath() }).trim();
    g('init', '-q');
    await writeFile(path.join(repo, '.pi/marker.txt'), 'pinned\n');
    g('add', '.pi');
    g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture');
    const revision = g('rev-parse', 'HEAD');
    // Planted after the commit, as untracked files, both directly in the
    // working folders and in a relative `bin`.
    for (const dir of [repo, project]) {
      await mkdir(path.join(dir, 'bin'));
      await plant(dir, ['git', 'tar', 'node', 'npm']);
      await plant(path.join(dir, 'bin'), ['git', 'tar', 'node', 'npm']);
    }

    const interop = JSON.stringify(path.join(here, 'interop.mjs'));
    const runtime = JSON.stringify(path.join(here, 'runtime.mjs'));
    const gitRun = runWith(repo, prefix, `const { text } = await import(${interop});
      process.stdout.write(text(process.cwd(), ['--version']));`);
    assert.equal(gitRun.status, 0, gitRun.stderr);
    assert.match(gitRun.stdout, /^git version /u);

    const tarRun = runWith(repo, prefix, `const { extractTree } = await import(${runtime});
      await extractTree(process.cwd(), ${JSON.stringify(revision)}, ${JSON.stringify(work)}, ${JSON.stringify(project)});`);
    assert.equal(tarRun.status, 0, tarRun.stderr);
    assert.equal(await readFile(path.join(project, '.pi/marker.txt'), 'utf8'), 'pinned\n');

    const npmRun = runWith(project, prefix, `const { execFileSync } = await import('node:child_process');
      const { npmEnv } = await import(${runtime});
      const opts = { cwd: process.cwd(), env: npmEnv, encoding: 'utf8' };
      process.stdout.write(JSON.stringify({ node: execFileSync('node', ['-p', '"real-node"'], opts).trim(),
        npm: execFileSync('npm', ['--version'], opts).trim() }));`);
    assert.equal(npmRun.status, 0, npmRun.stderr);
    const tools = JSON.parse(npmRun.stdout);
    assert.equal(tools.node, 'real-node');
    assert.match(tools.npm, /^\d+\.\d+\.\d+/u);

    for (const dir of [repo, project, path.join(repo, 'bin'), path.join(project, 'bin')]) {
      for (const name of ['git', 'tar', 'node', 'npm']) {
        assert.equal(existsSync(path.join(dir, `${name}.ran`)), false, `planted ${path.relative(root, dir)}/${name} ran`);
      }
    }
  });
}
