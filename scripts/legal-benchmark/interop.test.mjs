import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { evidenceChild, openEvidence } from './evidence.mjs';
import { currentReportProjection, deliverableForJudge, diligenceRecord, loadHarness, markdownPacket, roomFile } from './interop.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = (file, value) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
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

test('new projection preserves substantive review notes beside synthetic approvals', () => {
  const summary = '# Report\r\n\r\n';
  const approval = 'Approved by the synthetic benchmark runner. No substantive attorney direction.';
  const decisions = '## Reviewer decisions\r\n' +
    '*   **Gate 1 Decision:** DECISION: approved. COMMENT: ' + approval + '\r\n' +
    '* **Assessment:** Keep the consent condition for final review.\r\n' +
    'Gate 2 Decision: APPROVED. Comment: ' + approval + '\r\n\r\n';
  const changes = '## Change log\r\n' +
    '- Corrected the cited consent deadline.\r\n' +
    '- Transaction approved by synthetic benchmark runner with no substantive attorney direction.\r\n' +
    '- Flag the missing approval exhibit. ' + approval + '\r\n\r\n';
  const empty = '## Reviewer decisions\r\n\r\n' + approval + '\r\n\r\n';
  const ending = '## Limitations\r\nNo substantive attorney direction was recorded for the second exhibit.';
  const report = summary + decisions + changes + empty + ending;
  assert.equal(deliverableForJudge(report, currentReportProjection), summary +
    '## Reviewer decisions\r\n* **Assessment:** Keep the consent condition for final review.\r\n\r\n' +
    '## Change log\r\n- Corrected the cited consent deadline.\r\n' +
    '- Flag the missing approval exhibit. No substantive attorney direction.\r\n\r\n' + ending);
  for (const historical of [undefined, 'exclude-source-excerpts-v1', 'exclude-source-excerpts-v2']) {
    assert.equal(deliverableForJudge(report, historical), summary + ending);
  }
});

test('v3 drops the approval-only partner change log and preserves mixed notes', () => {
  const approved = 'The Partner Decision was "Approved" with no substantive attorney direction.';
  const boilerplate = 'No changes were made to the memo body; this version marks the document as final and appends the required review, reference, change log, and limitations sections.';
  const heading = '## Change log\r\n\r\n';
  const findings = '## Findings\r\nThe consent condition remains open.\r\n\r\n';
  const ending = '## Limitations\r\nThe consent exhibit was missing.';
  const approvalOnly = findings + heading + approved + ' ' + boilerplate + '\r\n\r\n' + ending;
  const correction = '- Corrected the consent deadline.\r\n';
  const mixedLine = '- ' + approved + ' Counsel still requires the consent exhibit.\r\n';
  const mixed = findings + heading + '- ' + approved + '\r\n' + correction + mixedLine + '\r\n' + ending;
  assert.equal(deliverableForJudge(approvalOnly, currentReportProjection), findings + ending);
  assert.equal(deliverableForJudge(mixed, currentReportProjection), findings + heading + correction + mixedLine + '\r\n' + ending);
  assert.equal(deliverableForJudge(heading.replace('Change log', 'Reviewer decisions') + approved, currentReportProjection),
    '## Reviewer decisions\r\n\r\n' + approved);
  for (const historical of [undefined, 'exclude-source-excerpts-v1', 'exclude-source-excerpts-v2']) {
    assert.equal(deliverableForJudge(approvalOnly, historical), findings + ending);
    assert.equal(deliverableForJudge(mixed, historical), findings + ending);
  }
});

test('new judge packets exclude attached context while legacy projection is byte-for-byte unchanged', () => {
  const claim = "# Memo\n\n## Findings\nThe contract says “Consent is required.”\n\n";
  const legacy = "## Verified source passages\n\n> This archival line was included.\n\n";
  const context = "## Source excerpts (mechanically attached)\n\n> This new line is context.\n\n";
  const ending = "## Limitations\nA single contract was supplied.";
  const report = claim + legacy + context + ending;
  assert.equal(deliverableForJudge(report), report);
  assert.equal(deliverableForJudge(report, currentReportProjection), claim + ending);
  assert.throws(() => deliverableForJudge(report, 'unknown'), /Unknown report projection/);
});

test('v2 retains authored checklist evidence while omitting the context-only copy', () => {
  const quote = 'Closing shall not occur unless both consents are obtained.';
  const authored = '# Deal memo - CloudBridge\n\n## Attorney review focus\n' +
    '- [ ] SEVERITY HIGH - Resolve the customer consent condition.\n' +
    '  Evidence: `room/01-term-sheet.pdf.md` — "' + quote + '"\n\n';
  const context = '## Source excerpts (mechanically attached)\n\n> ' + quote + '\n';
  assert.equal(deliverableForJudge(authored + context, currentReportProjection), authored);
  assert.equal(deliverableForJudge(authored + context, 'exclude-source-excerpts-v1'), authored);
  assert.equal(deliverableForJudge(authored + context), authored + context);
});

const sectionOnlyProjection = 'exclude-source-excerpts-v1';
const sourceCopy = `Source: room/01-synthetic-terms.md (SHA-256 ${'a'.repeat(64)})`;
const otherSource = `Source: room/02-synthetic-schedule.md (SHA-256 ${'b'.repeat(64)})`;
const copiedClause = 'Signing requires written approval from the customer.';
const otherClause = 'Schedule A describes the warranties of the seller.';
const attachment = '## Source excerpts (mechanically attached)\n\nRoom excerpts for context only.\n\n' +
  sourceCopy + '\n\n> ' + copiedClause + '\n\n' + otherSource + '\n\n> ' + otherClause + '\n';

test('v2 removes copied References metadata and exact excerpts while retaining the v1 projection', () => {
  const findings = '# Synthetic memo\n\n## Findings\nFinding R-1 [Term Sheet §4] cites “' + copiedClause + '”\n\n';
  const references = '## References\n' +
    '* ' + sourceCopy + '\n    * Excerpt: "' + copiedClause + '"\n' +
    '2. ' + otherSource.replace('Source:', '**Source**:') + '\n   - **Excerpt:** “' + otherClause + '”\n' +
    '* [R-1] Synthetic Term Sheet §4.\n\n';
  const end = '## Limitations\nOne source reviewed.\n';
  const report = findings + references + attachment + end;
  assert.equal(deliverableForJudge(report), report);
  assert.equal(deliverableForJudge(report, sectionOnlyProjection), findings + references + end);
  assert.equal(deliverableForJudge(report, currentReportProjection),
    findings + '## References\n* [R-1] Synthetic Term Sheet §4.\n\n' + end);
  assert.equal(deliverableForJudge(findings + '## References\n' + sourceCopy + '\n\n> ' + copiedClause + '\n' + attachment, currentReportProjection), findings);
});

test('v2 keeps independent, annotated and unmatched citations', () => {
  const independent = '* [R-1] room/01-synthetic-terms.md §4.\n' +
    '  * Excerpt: "' + copiedClause + '"\n' +
    '* ' + sourceCopy + ' — see §4 for the consent condition.\n' +
    '* ' + sourceCopy.replace('a'.repeat(64), 'c'.repeat(64)) + '\n' +
    '  * Excerpt: "' + copiedClause + '"\n';
  const unrelated = '  * Excerpt: "' + otherClause + '"\n' +
    '  * Excerpt: "' + copiedClause + '" — [D1 §4]\n';
  const prefix = '# Memo\n\n## References\n' + independent;
  assert.equal(deliverableForJudge(prefix + '* ' + sourceCopy + '\n' + unrelated + attachment, currentReportProjection),
    prefix + unrelated);
  assert.equal(deliverableForJudge(prefix + '* ' + sourceCopy + '\n' + unrelated, currentReportProjection),
    prefix + '* ' + sourceCopy + '\n' + unrelated);
});

async function fixtureHarness(context, workflow = 'contract-review') {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-benchmark-test-')));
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
  const fixture = { workflow, showcase_case: 'synthetic', issues: [],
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
  await writeFile(path.join(caseDir, 'record.json'), recordBytes, { mode: 0o600 });
  await writeFile(path.join(caseDir, 'judge-prompt.txt'), prompt, { mode: 0o600 });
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
  const tryReplay = () => spawnSync(process.execPath, [cli, 'replay', ...args], { encoding: 'utf8' });
  const rejectReplay = (pattern) => {
    const rejected = tryReplay();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, pattern);
  };
  const outside = path.join(directory, 'untouched.txt');
  await writeFile(outside, 'Outside synthetic sentinel', { mode: 0o600 });
  await unlink(originalPath);
  await symlink(outside, originalPath);
  rejectReplay(/owner-only file without links/);
  assert.equal(await readFile(outside, 'utf8'), 'Outside synthetic sentinel');
  assert.ok((await lstat(originalPath)).isSymbolicLink());
  await unlink(originalPath);
  replay();
  assert.deepEqual(await readFile(originalPath), original);

  await chmod(caseDir, 0o750);
  rejectReplay(/owner-only directory without links/);
  await chmod(caseDir, 0o700);
  const savedCase = path.join(directory, 'saved-case');
  await rename(caseDir, savedCase);
  await symlink(savedCase, caseDir);
  rejectReplay(/owner-only directory without links/);
  await unlink(caseDir);
  await rename(savedCase, caseDir);

  const promptFile = path.join(caseDir, 'judge-prompt.txt');
  await writeFile(promptFile, prompt + '\nChanged synthetic text');
  rejectReplay(/Reviewed prompt or generation record changed/);
  await writeFile(promptFile, prompt);
  replay();
  assert.deepEqual(await readFile(originalPath), original);

  await writeJson(path.join(caseDir, 'input-proof.json'), { ...proof, documents: [] });
  rejectReplay(/Reviewed prompt or generation record changed/);
  const unapproved = spawnSync(process.execPath, [cli, 'judge', ...args], { encoding: 'utf8' });
  assert.equal(unapproved.status, 1);
  assert.match(unapproved.stderr, /Usage: run.mjs check\|generate\|prepare\|judge\|replay/);
});

test('offline replay uses the saved report projection without changing saved evidence', async (context) => {
  const { directory, evaluator, fixtureRevision, fixture, content } = await fixtureHarness(context, 'deal-memo');
  const shared = await loadHarness(evaluator, { fixtureRevision }, path.join(directory, 'trusted'));
  const evidence = path.join(directory, 'private');
  const caseDir = path.join(evidence, runId, fixture.workflow);
  await mkdir(evidence, { mode: 0o700 });
  await mkdir(caseDir, { recursive: true, mode: 0o700 });
  const findings = '# Memo\n\nSee the Term Sheet §4.\n\n';
  const copy = '## References\n- ' + sourceCopy + '\n  - Excerpt: "' + copiedClause + '"\n\n';
  const correction = '## Change log\n- Corrected a cited date.\n';
  const approval = '- Transaction approved by synthetic benchmark runner with no substantive attorney direction.\n';
  const draft = findings + copy + correction + approval + '\n' + attachment;
  const date = '2000-01-01T00:00:00.000Z';
  const documents = [{ document: 'D1', name: 'source.md', file_sha256: sha256(content), input_text_sha256: sha256(content) }];
  for (const [projection, expected] of [
    [sectionOnlyProjection, findings + copy],
    ['exclude-source-excerpts-v2', findings],
    [currentReportProjection, findings + correction + '\n'],
  ]) {
    const record = { stack: 'pi', run_id: runId, workflow: fixture.workflow, showcase_case: fixture.showcase_case,
      fixture_revision: fixtureRevision, report_projection: projection, status: 'completed', input: { documents },
      runs: [{ workflow: fixture.workflow, status: 'completed', started_at: date, completed_at: date,
        report: draft + '\n\n## Guard outcome', metrics: { requests: [] },
        checkpoints: [], guards: [], steps: [{ type: 'node_completed', label: 'report', detail: draft }] }],
    };
    const prompt = shared.buildPrompt({ fixture, sources: shared.sources[fixture.workflow], report: expected });
    const recordBytes = JSON.stringify(record);
    const proof = { record_sha256: sha256(recordBytes), prompt_sha256: sha256(prompt), documents };
    const verdict = { prompt_sha256: proof.prompt_sha256, envelope: { modelUsage: { 'saved-judge': {} },
      structured_output: { score: 5 } } };
    await writeFile(path.join(caseDir, 'record.json'), recordBytes, { mode: 0o600 });
    await writeFile(path.join(caseDir, 'judge-prompt.txt'), prompt, { mode: 0o600 });
    await writeJson(path.join(caseDir, 'input-proof.json'), proof);
    await writeJson(path.join(caseDir, 'judge.json'), verdict);
    const run = () => execFileSync(process.execPath, [cli, 'replay', `--evaluator=${evaluator}`,
      `--fixture-revision=${fixtureRevision}`, `--evidence=${evidence}`, `--run=${runId}`,
      `--case=${fixture.workflow}`, '--judge-model=saved-judge']);
    const resultFile = path.join(caseDir, `replay-${fixtureRevision}.json`);
    run();
    const first = await readFile(resultFile);
    const result = JSON.parse(first);
    assert.equal(result.provenance.report_projection, projection);
    assert.equal(result.excerpt, expected);
    run();
    assert.deepEqual(await readFile(resultFile), first);
    assert.equal(await readFile(path.join(caseDir, 'record.json'), 'utf8'), recordBytes);
    assert.equal(await readFile(path.join(caseDir, 'judge-prompt.txt'), 'utf8'), prompt);
  }
});

test('new evidence paths enforce private modes and safely replace an existing output', async (context) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-evidence-path-test-')));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'private');
  const rootAlias = path.join(directory, 'alias');
  const workspace = path.dirname(cli);
  await mkdir(root, { mode: 0o700 });
  await symlink(root, rootAlias);
  await assert.rejects(openEvidence(rootAlias, workspace), /owner-only directory without links/);
  const parentAlias = path.join(directory, 'parent-alias');
  await symlink(directory, parentAlias);
  await assert.rejects(openEvidence(path.join(parentAlias, 'private'), workspace), /canonical/);
  const evidence = await openEvidence(root, workspace);
  const run = evidenceChild(root, runId);
  await evidence.createDirectory(run, { reuse: true });
  await evidence.createDirectory(run, { reuse: true });

  const work = evidenceChild(run, 'contract-review');
  await evidence.createDirectory(work);
  await assert.rejects(evidence.createDirectory(work), { code: 'EEXIST' });
  const [rootStat, runStat, workStat] = await Promise.all([lstat(root), lstat(run), lstat(work)]);
  for (const info of [rootStat, runStat, workStat]) {
    assert.equal(info.uid, process.getuid());
    assert.equal(info.mode & 0o777, 0o700);
  }
  const result = evidenceChild(work, 'record.json');
  await evidence.write(result, 'First synthetic record');
  const initial = await lstat(result);
  await evidence.write(result, 'Replacement synthetic record');
  const replacement = await lstat(result);
  assert.notEqual(replacement.ino, initial.ino);
  assert.equal(replacement.mode & 0o777, 0o600);
  assert.equal(replacement.uid, process.getuid());
  assert.equal((await evidence.read(result)).toString(), 'Replacement synthetic record');
  await assert.rejects(evidence.write(result, {}), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal((await evidence.read(result)).toString(), 'Replacement synthetic record');
  assert.deepEqual(await readdir(work), ['record.json']);
  await chmod(result, 0o640);
  await assert.rejects(evidence.write(result, 'Rejected'), /owner-only file without links/);
  await chmod(result, 0o600);
  assert.equal((await evidence.read(result)).toString(), 'Replacement synthetic record');

  const outside = path.join(directory, 'outside');
  await mkdir(outside, { mode: 0o700 });
  await symlink(outside, evidenceChild(root, 'another-run'));
  await assert.rejects(evidence.createDirectory(evidenceChild(root, 'another-run'), { reuse: true }),
    /owner-only directory without links/);
  const outsideFile = path.join(outside, 'record.json');
  await assert.rejects(evidence.write(outsideFile, 'Rejected'), /escaped its private root/);
  await assert.rejects(lstat(outsideFile), { code: 'ENOENT' });
  assert.throws(() => evidenceChild(work, '../other-case/record.json'), /canonical relative evidence path/);

  await rename(root, path.join(directory, 'original'));
  await mkdir(root, { mode: 0o700 });
  await assert.rejects(evidence.createDirectory(run, { reuse: true }), /Private evidence root changed/);
});

test('prepare checks reused memo paths and rejects linked journals, inputs and outputs', async (context) => {
  const { directory, evaluator, fixtureRevision, fixture, content } = await fixtureHarness(context, 'deal-memo');
  const evidence = path.join(directory, 'private');
  const priorId = '2000-01-02T00-00-00-000Z';
  const previous = path.join(evidence, priorId, fixture.workflow);
  const current = path.join(evidence, runId, fixture.workflow);
  const sourceFile = 'room/01-source.md';
  const handoffFile = 'completed-diligence.md';
  const parentDraft = '# Synthetic diligence';
  const parent = { id: 'parent', workflow: 'due-diligence', status: 'completed', params: { target: 'room' },
    report: parentDraft + '\n\n## Guard outcome',
    steps: [
      { type: 'node_completed', label: 'report', detail: parentDraft },
      { type: 'node_completed', label: 'inventory', detail: JSON.stringify({ documents: [{ path: sourceFile }] }) },
    ],
  };
  const childDraft = '# Synthetic memo';
  const child = { id: 'child', workflow: 'deal-memo', status: 'completed', params: { target: handoffFile },
    report: childDraft + '\n\n## Guard outcome',
    steps: [{ type: 'node_completed', label: 'report', detail: childDraft }],
  };

  async function journal(work, phase, draft) {
    const project = path.join(work, 'project');
    const data = path.join(project, 'data');
    await mkdir(data, { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(path.join(project, sourceFile)), { mode: 0o700 });
    await writeFile(path.join(project, sourceFile), content, { mode: 0o600 });
    const dbPath = path.join(data, 'orchestrator.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE runs(id TEXT, workflow TEXT, params_json TEXT, status TEXT, result_markdown TEXT);
        CREATE TABLE run_events(run_id TEXT, type TEXT, label TEXT, detail TEXT, seq INTEGER)`);
      db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?)')
        .run(phase.id, phase.workflow, JSON.stringify(phase.params), phase.status, phase.report);
      db.prepare('INSERT INTO run_events VALUES (?, ?, ?, ?, 1)').run(phase.id, 'node_completed', 'report', draft);
    } finally {
      db.close();
    }
    await chmod(dbPath, 0o600);
    return dbPath;
  }

  await mkdir(evidence, { mode: 0o700 });
  const priorDb = await journal(previous, parent, parentDraft);
  await journal(current, child, childDraft);
  const handoff = diligenceRecord(parentDraft);
  await writeFile(path.join(current, 'project', handoffFile), handoff, { mode: 0o600 });
  const previousRecord = path.join(previous, 'record.json');
  await writeJson(previousRecord, { run_id: priorId, workflow: 'deal-memo', fixture_revision: fixtureRevision,
    runs: [parent] });
  await writeJson(path.join(current, 'record.json'), {
    run_id: runId, workflow: fixture.workflow, showcase_case: fixture.showcase_case, fixture_revision: fixtureRevision,
    status: 'completed', runs: [parent, child],
    reused_parent: { run_id: priorId, record_sha256: sha256(await readFile(previousRecord)) },
    input: {
      documents: [{ document: 'D1', name: 'source.md', file_sha256: sha256(content), input_text_sha256: sha256(content) }],
      adapter_files: [{ file: sourceFile, sha256: sha256(content) }],
      memo_handoff: { file: handoffFile, sha256: sha256(handoff) },
    },
  });
  const args = [cli, 'prepare', `--evaluator=${evaluator}`, `--fixture-revision=${fixtureRevision}`,
    `--evidence=${evidence}`, `--run=${runId}`, `--case=${fixture.workflow}`];
  const prepare = () => execFileSync(process.execPath, args);
  const deny = (message) => {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  prepare();
  const prompt = path.join(current, 'judge-prompt.txt');
  const proof = path.join(current, 'input-proof.json');
  const promptBytes = await readFile(prompt);
  const proofBytes = await readFile(proof);
  prepare();
  assert.deepEqual(await readFile(prompt), promptBytes);
  assert.deepEqual(await readFile(proof), proofBytes);

  const outside = path.join(directory, 'sentinel.txt');
  await writeFile(outside, 'Outside synthetic sentinel', { mode: 0o600 });
  await unlink(prompt);
  await symlink(outside, prompt);
  deny(/owner-only file without links/);
  assert.equal(await readFile(outside, 'utf8'), 'Outside synthetic sentinel');
  assert.deepEqual(await readFile(proof), proofBytes);
  await unlink(prompt);
  await unlink(proof);
  await symlink(outside, proof);
  deny(/owner-only file without links/);
  assert.equal(await readFile(outside, 'utf8'), 'Outside synthetic sentinel');
  await assert.rejects(lstat(prompt), { code: 'ENOENT' });
  await unlink(proof);

  await chmod(priorDb, 0o640);
  deny(/owner-only file without links/);
  await chmod(priorDb, 0o600);
  await symlink(outside, priorDb + '-wal');
  deny(/owner-only file without links/);
  await unlink(priorDb + '-wal');

  const oldRoom = path.join(previous, 'project', 'room');
  const outsideRoom = path.join(directory, 'moved-room');
  await rename(oldRoom, outsideRoom);
  await symlink(outsideRoom, oldRoom);
  deny(/owner-only directory without links/);
  await unlink(oldRoom);
  await rename(outsideRoom, oldRoom);
  prepare();
  assert.deepEqual(await readFile(prompt), promptBytes);
  assert.deepEqual(await readFile(proof), proofBytes);
});

test('offline replay re-anchors judge excerpts that only drop emphasis, and still refuses altered words', async (context) => {
  const { directory, evaluator, fixtureRevision, fixture, content } = await fixtureHarness(context);
  // A scorer revision with the pinned scorer's contract: every unsupported-claim excerpt must be in the report.
  const strict = path.join(evaluator, 'scripts/legal-benchmark/score.mjs');
  await writeFile(strict, `const fold = (text) => text.replace(/\\s+/gu, ' ').trim();
export const grade = ({ report }, verdict) => {
  for (const claim of verdict.unsupported_claims) {
    if (!fold(report).includes(fold(claim.excerpt))) throw new Error('Invalid judge proof: unsupported claim with report excerpt');
  }
  return { score: verdict.score, unsupported: verdict.unsupported_claims.length };
};`);
  const git = (...args) => execFileSync('git', ['-C', evaluator, ...args], { encoding: 'utf8' }).trim();
  git('add', '.');
  git('commit', '-qm', 'Strict synthetic scorer');
  const scorerRevision = git('rev-parse', 'HEAD');
  const shared = await loadHarness(evaluator, { fixtureRevision }, path.join(directory, 'trusted'));
  const evidence = path.join(directory, 'private');
  const caseDir = path.join(evidence, runId, fixture.workflow);
  await mkdir(caseDir, { recursive: true, mode: 0o700 });
  await chmod(evidence, 0o700);
  const report = '# Synthetic report\n\n**Section 4 (Assignment):** Requires prior written consent.\nMultiply 2 * 3 units.';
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
  await writeFile(path.join(caseDir, 'record.json'), recordBytes, { mode: 0o600 });
  await writeFile(path.join(caseDir, 'judge-prompt.txt'), prompt, { mode: 0o600 });
  await writeJson(path.join(caseDir, 'input-proof.json'), { record_sha256: sha256(recordBytes), prompt_sha256: sha256(prompt), documents: record.input.documents });
  const judge = async (excerpts) => {
    const bytes = JSON.stringify({ prompt_sha256: sha256(prompt), envelope: { modelUsage: { 'saved-judge': {} },
      structured_output: { score: 5, unsupported_claims: excerpts.map((excerpt) => ({ excerpt })) } } });
    await writeFile(path.join(caseDir, 'judge.json'), bytes, { mode: 0o600 });
    return bytes;
  };
  const replay = () => spawnSync(process.execPath, [cli, 'replay', `--evaluator=${evaluator}`, `--fixture-revision=${fixtureRevision}`,
    `--scorer-revision=${scorerRevision}`, `--evidence=${evidence}`, `--run=${runId}`, `--case=${fixture.workflow}`,
    '--judge-model=saved-judge'], { encoding: 'utf8' });
  const resultFile = path.join(caseDir, `replay-${scorerRevision}.json`);

  const saved = await judge(['Section 4 (Assignment): Requires prior written consent.', 'Multiply 2 * 3 units.']);
  const accepted = replay();
  assert.equal(accepted.status, 0, accepted.stderr);
  const result = JSON.parse(await readFile(resultFile, 'utf8'));
  assert.equal(result.unsupported, 2);
  assert.deepEqual(result.provenance.judge_excerpt_anchoring, { revision: 'emphasis-tolerant-v1', reanchored: 1 });
  assert.equal(result.provenance.judge_response_sha256, sha256(saved), 'the saved verdict bytes are what the scorecard binds');
  assert.equal(await readFile(path.join(caseDir, 'judge.json'), 'utf8'), saved, 'the saved verdict is not rewritten');

  for (const altered of [
    'Section 4 (Assignment): Requires prior oral consent.',
    'Section 4 (Assignment): Requires the prior written consent.',
    'Section 4 (Assignment): Requires written consent.',
    'Multiply 2 3 units.',
  ]) {
    await rm(resultFile, { force: true });
    await judge([altered]);
    const refused = replay();
    assert.equal(refused.status, 1, altered);
    assert.match(refused.stderr, /Invalid judge proof/);
  }
});
