import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
  const originalPath = process.env.PATH;
  let drive;
  try {
    process.env.PATH = root + path.delimiter + originalPath;
    ({ drive } = await import('./runtime.mjs'));
  } finally {
    process.env.PATH = originalPath;
  }
  const result = await drive({ project: root, agent: root, dbPath: path.join(root, 'journal.sqlite') },
    'deal-memo', { target: 'synthetic.md' }, evidence, root, 1000, new AbortController().signal);
  assert.equal(result.status, 'completed');
  assert.equal(result.journal_status, 'completed');
  assert.equal(result.report, 'Synthetic report');
  assert.equal(result.error, null);
});
