import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deliverableForJudge, diligenceRecord, loadHarness, markdownPacket, roomFile } from './interop.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));
const cli = fileURLToPath(new URL('./run.mjs', import.meta.url));
const runId = '2000-01-01T00-00-00-000Z';

test('the input adapters preserve source order and text', () => {
  const sources = [{ name: 'z-last.pdf', content: 'First document.\n\nPage two.' },
    { name: 'a-first.md', content: '## Original heading\nSecond document.' }];
  assert.deepEqual(sources.map(roomFile), ['01-z-last.pdf.md', '02-a-first.md']);
  assert.equal(markdownPacket(sources),
    '# Source document: z-last.pdf\n\nFirst document.\n\nPage two.\n\n---\n\n' +
    '# Source document: a-first.md\n\n## Original heading\nSecond document.');
  assert.equal(diligenceRecord(sources[1].content), '# Completed diligence report\n\n' + sources[1].content);
});

test('judge projection removes an automated checkpoint transcript', () => {
  const summary = '# Report\n\n## Findings\nA source-backed finding.\n\n';
  const decisions = '## Reviewer decisions\nApproved by the synthetic benchmark runner. No substantive attorney direction.\n\n';
  const remainder = '## Limitations\nOnly one document was supplied.\n\n## Change log\nCorrected a cited date.';
  assert.equal(deliverableForJudge(summary + decisions + remainder), summary + remainder);
});

async function fixtureHarness(context) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-benchmark-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const evaluator = path.join(directory, 'evaluator');
  const scripts = path.join(evaluator, 'scripts/legal-benchmark');
  await mkdir(scripts, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', evaluator, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Synthetic fixture');
  git('config', 'commit.gpgsign', 'false');
  const content = 'A synthetic document.';
  const fixture = { workflow: 'contract-review', showcase_case: 'synthetic', issues: [],
    documents: [{ id: 'D1', path: 'source.md', sha256: sha256(content) }] };
  await writeFile(path.join(evaluator, 'source.md'), content);
  await writeJson(path.join(scripts, 'pack.json'), { version: 'test', classification: 'repository-authored synthetic showcases', cases: [fixture] });
  await writeFile(path.join(scripts, 'rubric.md'), 'Fixture rubric');
  await writeJson(path.join(scripts, 'judge-schema.json'), {});
  await writeFile(path.join(scripts, 'run.mjs'), 'throw new Error("Do not execute the upstream CLI");');
  await writeFile(path.join(scripts, 'synthetic.mjs'), `
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const blindReport = (report) => report;
export const assertNoCredentialMarkers = () => {};
export async function loadSources(root, fixture) {
  return Promise.all(fixture.documents.map(async ({id, path: file, sha256: hash}) => {
    const content = await readFile(path.join(root, file), 'utf8');
    if (sha256(content) !== hash) throw new Error('Dirty source bytes');
    return { id, name: file, file, content, sha256: hash, parts: [{ location: 'document text', text: content }] };
  }));
}
`);
  const grader = path.join(scripts, 'score.mjs');
  await writeFile(grader, 'export const grade = ({ report }, verdict) => ({ score: verdict.score, excerpt: report });');
  git('add', '.');
  git('commit', '-qm', 'Original synthetic scorer');
  const fixtureRevision = git('rev-parse', 'HEAD');
  await writeFile(grader, 'export const grade = ({ report }, verdict) => ({ score: verdict.score + 1, excerpt: report });');
  git('add', '.');
  git('commit', '-qm', 'Corrected synthetic scorer');
  const scorerRevision = git('rev-parse', 'HEAD');
  return { directory, evaluator, fixture, content, fixtureRevision, scorerRevision };
}

test('separate revisions reuse the pinned synthetic sources and load only the chosen grader', async (context) => {
  const { directory, evaluator, fixtureRevision, scorerRevision, fixture, content } = await fixtureHarness(context);
  const original = await loadHarness(evaluator, { fixtureRevision }, path.join(directory, 'original'));
  const corrected = await loadHarness(evaluator, { fixtureRevision, scorerRevision }, path.join(directory, 'corrected'));
  const data = { fixture, sources: original.sources[fixture.workflow], report: content };
  assert.equal(corrected.buildPrompt(data), original.buildPrompt(data));
  assert.deepEqual(corrected.sources, original.sources);
  assert.notEqual(corrected.scoringSha, original.scoringSha);
  assert.deepEqual(original.grade(data, { score: 5 }), { score: 5, excerpt: content });
  assert.deepEqual(corrected.grade(data, { score: 5 }), { score: 6, excerpt: content });
  await writeFile(path.join(evaluator, 'source.md'), 'Changed fixture text.');
  await assert.rejects(loadHarness(evaluator, { fixtureRevision }, path.join(directory, 'dirty')), /Dirty source bytes/);
});

test('offline replay binds the fixture receipt, prompt and saved judge, and writes a scorer-specific output', async (context) => {
  const { directory, evaluator, fixtureRevision, scorerRevision, fixture, content } = await fixtureHarness(context);
  const shared = await loadHarness(evaluator, { fixtureRevision }, path.join(directory, 'trusted'));
  const evidence = path.join(directory, 'private');
  const caseDir = path.join(evidence, runId, fixture.workflow);
  await mkdir(evidence, { mode: 0o700 });
  await mkdir(caseDir, { recursive: true, mode: 0o700 });
  const report = '# Synthetic report';
  const date = '2000-01-01T00:00:00.000Z';
  const record = {
    stack: 'pi', run_id: runId, workflow: fixture.workflow, showcase_case: fixture.showcase_case,
    fixture_revision: fixtureRevision, status: 'completed',
    input: { documents: [{ document: 'D1', name: 'source.md', file_sha256: sha256(content), input_text_sha256: sha256(content) }] },
    runs: [{ workflow: fixture.workflow, status: 'completed', started_at: date, completed_at: date,
      report: report + '\n\n## Guard outcome', metrics: { requests: [] },
      checkpoints: [], guards: [], steps: [{ type: 'node_completed', label: 'summary-generation', detail: report }] }],
  };
  const prompt = shared.buildPrompt({ fixture, sources: shared.sources[fixture.workflow], report });
  const recordBytes = JSON.stringify(record);
  await writeFile(path.join(caseDir, 'record.json'), recordBytes);
  await writeFile(path.join(caseDir, 'judge-prompt.txt'), prompt);
  const proof = { record_sha256: sha256(recordBytes), prompt_sha256: sha256(prompt), documents: record.input.documents };
  await writeJson(path.join(caseDir, 'input-proof.json'), proof);
  await writeJson(path.join(caseDir, 'judge.json'), { prompt_sha256: sha256(prompt), envelope: {
    modelUsage: { 'saved-judge': {} }, structured_output: { score: 5 },
  } });
  const args = [
    `--evaluator=${evaluator}`, `--fixture-revision=${fixtureRevision}`,
    `--evidence=${evidence}`, `--run=${runId}`, `--case=${fixture.workflow}`, '--judge-model=saved-judge',
  ];
  const replay = (...flags) => execFileSync(process.execPath, [cli, 'replay', ...args, ...flags]);
  replay();
  replay(`--scorer-revision=${scorerRevision}`);
  const originalPath = path.join(caseDir, `replay-${fixtureRevision}.json`);
  const correctedPath = path.join(caseDir, `replay-${scorerRevision}.json`);
  const original = await readFile(originalPath);
  const corrected = await readFile(correctedPath);
  assert.equal(JSON.parse(original).score, 5);
  assert.equal(JSON.parse(corrected).score, 6);
  assert.equal(JSON.parse(corrected).provenance.scorer_revision, scorerRevision);
  replay(`--scorer-revision=${scorerRevision}`);
  assert.deepEqual(await readFile(correctedPath), corrected);
  assert.deepEqual(await readFile(originalPath), original);
  await writeJson(path.join(caseDir, 'input-proof.json'), { ...proof, documents: [] });
  const rejected = spawnSync(process.execPath, [cli, 'replay', ...args], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Reviewed prompt or generation record changed/);
  const outbound = spawnSync(process.execPath, [cli, 'judge', ...args], { encoding: 'utf8' });
  assert.equal(outbound.status, 1);
  assert.match(outbound.stderr, /Usage: run.mjs check\|generate\|prepare\|replay/);
});
