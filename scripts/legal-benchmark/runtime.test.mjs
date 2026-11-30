import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openEvidence } from './evidence.mjs';

test('the deadline receipt reports a journal completion that arrives after the last poll', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-deadline-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = await openEvidence(root, process.cwd());
  const pi = path.join(root, 'pi');
  await writeFile(pi, `#!${process.execPath}
const { DatabaseSync } = require('node:sqlite');
const readline = require('node:readline');
const path = require('node:path');
process.umask(0o077);
const file = path.join(process.cwd(), 'journal.sqlite');
const db = new DatabaseSync(file);
db.exec(\`
  CREATE TABLE runs (id TEXT, status TEXT, error TEXT, started_at TEXT, completed_at TEXT, result_markdown TEXT);
  CREATE TABLE checkpoints (run_id TEXT, id TEXT, kind TEXT, title TEXT, status TEXT, requested_at TEXT, decided_at TEXT, decision_comment TEXT);
  CREATE TABLE run_events (run_id TEXT, seq INTEGER, type TEXT);
  CREATE TABLE evaluations (run_id TEXT, rubric TEXT, decision TEXT, model TEXT, input_tokens INTEGER, at TEXT);
\`);
function reply(op, data) {
  console.log(JSON.stringify({type:'message_start',message:{customType:'orchestrator:reply',content:JSON.stringify({op,ok:true,...data})}}));
}
process.on('SIGTERM', () => {
  db.prepare("UPDATE runs SET status = 'completed', completed_at = ?, result_markdown = 'Synthetic report'").run(new Date().toISOString());
  db.close();
  process.exit(0);
});
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line).message;
  if (message.startsWith('/orchestrator ping ')) return reply('ping', {store:file});
  const config = JSON.parse(message.slice('/orchestrator start '.length));
  db.prepare("INSERT INTO runs (id,status,started_at) VALUES (?, 'running', ?)").run(config.runId,new Date().toISOString());
  reply('start');
});
`, { mode: 0o700 });
  const { drive } = await import('./runtime.mjs');
  const result = await drive({ project: root, agent: root, launcher: pi, dbPath: path.join(root, 'journal.sqlite') },
    'deal-memo', { target: 'synthetic.md' }, evidence, root, 1000, new AbortController().signal);
  assert.equal(result.status, 'completed');
  assert.equal(result.journal_status, 'completed');
  assert.equal(result.report, 'Synthetic report');
  assert.equal(result.error, null);
});

test('a committed .pi tree larger than the default child-process buffer installs intact', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-archive-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const work = path.join(root, 'work');
  const project = path.join(work, 'project');
  await mkdir(path.join(repo, '.pi/extensions'), { recursive: true });
  await mkdir(project, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Synthetic fixture');
  git('config', 'commit.gpgsign', 'false');
  const large = randomBytes(3 * 1024 * 1024);
  await writeFile(path.join(repo, '.pi/extensions/large.bin'), large);
  await writeFile(path.join(repo, '.pi/settings.json'), '{}\n');
  await writeFile(path.join(repo, 'outside.txt'), 'not part of the archive\n');
  git('add', '.');
  git('commit', '-qm', 'Synthetic .pi tree');
  const revision = git('rev-parse', 'HEAD');
  // The fixture must exceed the buffer that used to fail with ENOBUFS.
  assert.throws(() => execFileSync('git', ['archive', revision, '.pi'], { cwd: repo }), { code: 'ENOBUFS' });

  const { extractTree } = await import('./runtime.mjs');
  await extractTree(repo, revision, work, project);
  assert.deepEqual(await readFile(path.join(project, '.pi/extensions/large.bin')), large);
  assert.equal(await readFile(path.join(project, '.pi/settings.json'), 'utf8'), '{}\n');
  assert.deepEqual(await readdir(project), ['.pi']);
  assert.deepEqual(await readdir(work), ['project']);

  await assert.rejects(extractTree(repo, '0'.repeat(40), work, project));
  assert.deepEqual(await readdir(work), ['project']);
});

async function smallTree(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-archive-paths-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await mkdir(path.join(repo, '.pi'), { recursive: true });
  await mkdir(path.join(root, 'work/project'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Synthetic fixture');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(path.join(repo, '.pi/settings.json'), '{}\n');
  git('add', '.');
  git('commit', '-qm', 'Synthetic .pi tree');
  return { root, repo, revision: git('rev-parse', 'HEAD') };
}

test('a relative work directory is resolved where the runner stands, not where git runs', async (t) => {
  const { root, repo, revision } = await smallTree(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  const { extractTree } = await import('./runtime.mjs');
  await extractTree(repo, revision, 'work', path.join('work', 'project'));
  assert.equal(await readFile(path.join(root, 'work/project/.pi/settings.json'), 'utf8'), '{}\n');
  assert.deepEqual(await readdir(path.join(root, 'work')), ['project']);
  assert.deepEqual((await readdir(repo)).sort(), ['.git', '.pi']);
});

test('a revision that looks like a git option is rejected and writes nothing', async (t) => {
  const { root, repo } = await smallTree(t);
  const work = path.join(root, 'work');
  const escaped = path.join(root, 'escaped.tar');
  const { extractTree } = await import('./runtime.mjs');
  await assert.rejects(extractTree(repo, `--output=${escaped}`, work, path.join(work, 'project')),
    /not a valid object name/);
  assert.deepEqual((await readdir(root)).sort(), ['repo', 'work']);
  assert.deepEqual(await readdir(work), ['project']);
  assert.deepEqual(await readdir(path.join(work, 'project')), []);
});
