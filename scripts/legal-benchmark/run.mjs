#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { currentReportProjection, deliverableForJudge, diligenceRecord, fullRevision, loadHarness, markdownPacket, roomFile, stageName, text } from './interop.mjs';
import { drive, model, modelInfo, setup, verifyJournalFiles } from './runtime.mjs';
import { evidenceChild, openEvidence } from './evidence.mjs';
import { withSafePath } from './safe-path.mjs';
import { acquireLaneLock } from './lane-lock.mjs';
import { judgeEnvelope, judgeRequest, localJudgeProofRevision, ollamaVersion, reportQuoteIndex, requestJudge, requireJudgeModel } from './local-judge.mjs';
import { anchorVerdictExcerpts, excerptAnchoringRevision } from './judge-excerpts.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort());
const { values: options, positionals: [command, ...extra] } = parseArgs({
  allowPositionals: true,
  options: {
    evaluator: { type: 'string' }, 'fixture-revision': { type: 'string' },
    'approved-prompt-sha256': { type: 'string' }, 'judge-digest': { type: 'string' },
    'scorer-revision': { type: 'string' }, 'judge-model': { type: 'string' },
    evidence: { type: 'string' }, run: { type: 'string' }, case: { type: 'string' },
    'inline-term-sheet': { type: 'boolean' }, 'memo-thinking-off': { type: 'boolean' },
    'reuse-parent': { type: 'string' }, 'timeout-sec': { type: 'string', default: '1500' },
  },
});
const timeout = Number(options['timeout-sec']);
const runPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/u;
const fixtureRevision = options['fixture-revision'] ?? '';
const scorerRevision = options['scorer-revision'] ?? fixtureRevision;
if (extra.length || !options.evaluator || !fullRevision.test(fixtureRevision) ||
    !['check', 'generate', 'prepare', 'judge', 'replay'].includes(command) ||
    (command !== 'check' && (!options.evidence || !runPattern.test(options.run ?? ''))) ||
    (['judge', 'replay'].includes(command) ? !options['judge-model'] : options['judge-model']) ||
    (command !== 'replay' && options['scorer-revision']) ||
    (command === 'judge'
      ? ![options['approved-prompt-sha256'], options['judge-digest']].every((hash) => /^[a-f0-9]{64}$/u.test(hash ?? ''))
      : options['approved-prompt-sha256'] || options['judge-digest']) ||
    !Number.isSafeInteger(timeout) || timeout < 1) {
  throw new Error('Usage: run.mjs check|generate|prepare|judge|replay --evaluator=REPO --fixture-revision=SHA ' +
    '[--evidence=PRIVATE_DIR --run=UTC-ID --case=WORKFLOW] [--judge-model=ID --scorer-revision=SHA | --judge-model=ID --judge-digest=SHA --approved-prompt-sha256=SHA]');
}
// Keep SQLite sidecars and delegated outputs private as well as the files written here.
process.umask(0o077);
const evidence = command === 'check' ? null : await openEvidence(options.evidence, await realpath(root));
const harnessDir = await mkdtemp(path.join(os.tmpdir(), 'pi-legal-harness-'));
const shared = await loadHarness(options.evaluator, { fixtureRevision, scorerRevision }, harnessDir)
  .finally(() => rm(harnessDir, { recursive: true, force: true }));
const fixture = shared.pack.cases.find(({ workflow }) => workflow === options.case);
if (!fixture && command !== 'check') throw new Error('Choose --case from the supplied synthetic pack');
const sources = shared.sources[options.case];
const memoThinkingOff = options['memo-thinking-off'] ?? false;
if ((options['inline-term-sheet'] || memoThinkingOff || options['reuse-parent']) &&
    (command !== 'generate' || fixture.workflow !== 'deal-memo' || sources.length !== 1)) {
  throw new Error('Memo input and thinking overrides are limited to pinned Deal Memo generation');
}
const inlineSourceBytes = options['inline-term-sheet'] ? Buffer.byteLength(sources[0].content) : null;
if (options['reuse-parent'] && (options['inline-term-sheet'] || options['reuse-parent'] === options.run ||
    !runPattern.test(options['reuse-parent']))) {
  throw new Error('Use a distinct completed-parent run ID without --inline-term-sheet');
}

const run = evidence && evidenceChild(evidence.root, options.run);
const work = run && evidenceChild(run, fixture.workflow);
const writeJson = (file, value) => evidence.write(file, JSON.stringify(value, null, 2) + '\n');

const recordFile = path.join(work ?? '', 'record.json');
const promptFile = path.join(work ?? '', 'judge-prompt.txt');
const judgeFile = path.join(work ?? '', 'judge.json');
const judgeAttempt = path.join(work ?? '', 'local-judge');
const judgeRawFile = path.join(judgeAttempt, 'raw.json');
const judgeRequestFile = path.join(judgeAttempt, 'request.json');
const proofFile = path.join(work ?? '', 'input-proof.json');
const scoreFile = path.join(work ?? '', `replay-${scorerRevision}.json`);

function step(runRecord, label) {
  const event = runRecord.steps.findLast((item) => item.type === 'node_completed' && item.label === label);
  if (!event?.detail) throw new Error(`Missing final journal output: ${label}`);
  return event.detail;
}

function finalDraft(runRecord) {
  if (runRecord.status !== 'completed' || !runRecord.report) throw new Error('No completed workflow deliverable');
  const name = runRecord.workflow === 'contract-review' ? 'summary-generation' : 'report';
  const draft = step(runRecord, name);
  if (!runRecord.report.startsWith(draft + '\n\n')) throw new Error('Final report differs from the journaled draft');
  return draft;
}

async function stageInput(runtime) {
  const target = fixture.workflow === 'contract-review' ? 'contract-packet.md' : 'room';
  const files = fixture.workflow === 'contract-review'
    ? [[target, markdownPacket(sources)]]
    : sources.map((source, index) => [`room/${roomFile(source, index)}`, source.content]);
  if (target === 'room') await evidence.createDirectory(path.join(runtime.project, target));
  for (const [file, content] of files) await evidence.write(evidenceChild(runtime.project, file), content);
  return { target, files };
}

function params(target, workflow) {
  if (workflow === 'contract-review') {
    return { target, reviewer_side: 'Buyer or customer',
      context: 'Buyer-side issue spotting and negotiation preparation for the full contract packet. Cite the original filename and clause for each material finding. Include proposed fallback redline language for material issues under Recommended actions, clearly marked as proposed.' };
  }
  const transaction = 'Proposed acquisition, buyer-side review.';
  return workflow === 'deal-memo' ? { target, transaction } : {
    target, transaction,
    context: 'Identify material risks, deal-breakers and missing materials for buyer-side counsel. Cite the original source filename and section.',
  };
}

async function verifyInputs(runtime, { files, target }, caseRuns) {
  const receipts = [];
  for (const [file, expected] of files) {
    const actual = await evidence.read(evidenceChild(runtime.project, file));
    if (!actual.equals(Buffer.from(expected))) throw new Error(`Staged input changed: ${file}`);
    receipts.push({ file, sha256: shared.sha256(actual) });
  }
  const inputRun = caseRuns[0];
  if (inputRun.params.target !== target) throw new Error('First workflow did not use the staged input');
  let inventory = null;
  if (target === 'room' && inputRun.status === 'completed') {
    inventory = JSON.parse(step(inputRun, 'inventory')).documents.map(({ path: file }) =>
      path.relative(runtime.project, path.resolve(runtime.project, file)));
    if (JSON.stringify([...inventory].sort()) !== JSON.stringify(files.map(([file]) => file).sort())) {
      throw new Error('Inventory did not cover the complete pinned room exactly once');
    }
  }
  return { adapter_files: receipts, inventory, documents: sourceReceipt() };
}

function sourceReceipt() {
  return sources.map(({ id, name, sha256, content }) =>
    ({ document: id, name, file_sha256: sha256, input_text_sha256: shared.sha256(content) }));
}

async function loadReusableParent(runId, inputs) {
  if (!runPattern.test(runId)) throw new Error('Invalid prior run ID');
  const prior = evidenceChild(evidence.root, `${runId}/deal-memo`);
  const bytes = await evidence.read(path.join(prior, 'record.json'));
  const record = JSON.parse(bytes);
  const [parent] = record.runs;
  if (record.run_id !== runId || (record.fixture_revision ?? record.local_revision) !== fixtureRevision || record.workflow !== 'deal-memo' ||
      parent?.workflow !== 'due-diligence' || parent.status !== 'completed') {
    throw new Error('Previous run has no completed pinned Deal Memo parent');
  }
  const project = path.join(prior, 'project');
  await verifySavedRun(project, parent);
  await verifyInputs({ project }, inputs, [parent]);
  return { parent, reference: { run_id: runId, commit_sha: record.commit_sha,
    record_sha256: shared.sha256(bytes), runtime: record.runtime } };
}

async function generate() {
  if (text(root, ['status', '--porcelain', '--untracked-files=normal'])) throw new Error('Commit Pi benchmark and workflow code before generation');
  const revision = text(root, ['rev-parse', 'HEAD']);
  await evidence.createDirectory(run, { reuse: true });
  await evidence.createDirectory(work);
  const record = { stack: 'pi', run_id: options.run, workflow: fixture.workflow, showcase_case: fixture.showcase_case,
    commit_sha: revision, fixture_revision: fixtureRevision, status: 'failed', error: null, input: null, runs: [], report_projection: currentReportProjection };
  try {
    const runtime = await setup(root, revision, evidence, work, { inlineSourceBytes, memoThinkingOff });
    const inputs = await stageInput(runtime);
    record.runtime = { node: process.version, platform: os.platform(), arch: os.arch(), host_model: os.cpus()[0]?.model,
      os_release: os.release(), pi: execFileSync(runtime.launcher, ['--version'], { env: withSafePath(), encoding: 'utf8' }).trim(),
      pi_agents: '0.21.0', ...await modelInfo(), timeout_sec: timeout, inline_term_sheet_max_bytes: inlineSourceBytes, memo_thinking_off: memoThinkingOff ? 'sections' : false };
    // A single case owns the lane, including both Deal Memo stages.
    // Owner-only lock folder, symlink-safe lock file, stale locks recovered (lane-lock.mjs).
    const lane = await acquireLaneLock();
    try {
      const phase = stageName(fixture.workflow);
      const first = phase === 'memo-parent' ? 'due-diligence' : phase;
      if (options['reuse-parent']) {
        const previous = await loadReusableParent(options['reuse-parent'], inputs);
        record.runs.push(previous.parent);
        record.reused_parent = previous.reference;
      } else {
        console.log(`Starting ${phase} on ${model}`);
        record.runs.push(await drive(runtime, first, params(inputs.target, first), evidence, work, timeout * 1000, abort.signal));
      }
      await writeJson(recordFile, record);
      record.input = await verifyInputs(runtime, inputs, record.runs);
      if (record.runs[0].status !== 'completed') throw new Error(record.runs[0].error ?? 'Input workflow failed');
      if (phase === 'memo-parent') {
        const memoTarget = 'completed-diligence.md';
        const content = diligenceRecord(finalDraft(record.runs[0]));
        const file = path.join(runtime.project, memoTarget);
        await evidence.write(file, content);
        record.input.memo_handoff = { parent_run_id: record.runs[0].id, file: memoTarget,
          sha256: shared.sha256(content), parent_export_sha256: shared.sha256(record.runs[0].report) };
        await writeJson(recordFile, record);
        console.log(`Starting deal-memo on ${model}`);
        const memoParams = params(memoTarget, 'deal-memo');
        if (!record.reused_parent) memoParams.parent_run_id = record.runs[0].id;
        const memo = await drive(runtime, 'deal-memo', memoParams, evidence, work, timeout * 1000, abort.signal);
        record.runs.push(memo);
        if (memo.params.target !== memoTarget || !(await evidence.read(file)).equals(Buffer.from(content))) {
          throw new Error('Deal Memo input did not match the completed diligence report');
        }
        record.input.memo_handoff.child_run_id = memo.id;
        if (record.reused_parent) {
          const { reference } = await loadReusableParent(record.reused_parent.run_id, inputs);
          if (reference.record_sha256 !== record.reused_parent.record_sha256) throw new Error('Reused memo parent changed during generation');
        }
        if (memo.status !== 'completed') throw new Error(memo.error ?? 'Memo workflow failed');
      }
      finalDraft(record.runs.at(-1));
      record.status = 'completed';
    } finally {
      await lane.release();
    }
  } catch (error) {
    record.error = error.message;
  }
  await writeJson(recordFile, record);
  console.log(`${fixture.workflow}: ${record.status}${record.error ? ' — ' + record.error : ''}`);
  if (record.status !== 'completed') process.exitCode = 1;
}

async function verifySavedRun(project, phase) {
  const dbPath = path.join(project, 'data/orchestrator.sqlite');
  await verifyJournalFiles(evidence, dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT workflow, params_json, status, result_markdown FROM runs WHERE id = ?').get(phase.id);
    const label = phase.workflow === 'contract-review' ? 'summary-generation' : 'report';
    const step = db.prepare(`SELECT detail FROM run_events
      WHERE run_id = ? AND type = 'node_completed' AND label = ? ORDER BY seq DESC LIMIT 1`).get(phase.id, label);
    if (row?.workflow !== phase.workflow || row.status !== 'completed' ||
        JSON.parse(row.params_json).target !== phase.params.target || row.result_markdown !== phase.report ||
        step?.detail !== finalDraft(phase)) {
      throw new Error('Saved deliverable does not match the completed Pi journal');
    }
  } finally {
    db.close();
  }
}

async function verifyJournal(record) {
  const project = path.join(work ?? '', 'project');
  const localRuns = record.reused_parent ? record.runs.slice(1) : record.runs;
  for (const phase of localRuns) await verifySavedRun(project, phase);
  if (record.reused_parent) {
    const inputs = { target: 'room', files: sources.map((source, index) => [`room/${roomFile(source, index)}`, source.content]) };
    const previous = await loadReusableParent(record.reused_parent.run_id, inputs);
    if (previous.reference.record_sha256 !== record.reused_parent.record_sha256 ||
        previous.parent.id !== record.runs[0].id ||
        finalDraft(previous.parent) !== finalDraft(record.runs[0])) {
      throw new Error('Reused memo parent differs from the recorded handoff');
    }
  }
  const handoff = record.input.memo_handoff;
  if (handoff?.parent_export_sha256 !== undefined) {
    const [parent, memo] = record.runs;
    if (handoff.parent_run_id !== parent.id || handoff.parent_export_sha256 !== shared.sha256(parent.report) ||
        handoff.child_run_id !== memo.id) {
      throw new Error('Deal Memo parent export differs from the pinned handoff');
    }
    if (!record.reused_parent) {
      const db = new DatabaseSync(path.join(project, 'data/orchestrator.sqlite'), { readOnly: true });
      try {
        const row = db.prepare('SELECT deal_memo_handoff_json FROM runs WHERE id = ?').get(memo.id);
        const pin = JSON.parse(row?.deal_memo_handoff_json ?? 'null');
        if (pin?.parent?.id !== parent.id || pin.parent.exportSha256 !== handoff.parent_export_sha256 ||
            pin.inputSha256 !== handoff.sha256) throw new Error('Deal Memo journal pin differs from the generation receipt');
      } finally {
        db.close();
      }
    }
  }
  const signedFiles = [...record.input.adapter_files, handoff].filter(Boolean);
  for (const { file, sha256 } of signedFiles) {
    if (shared.sha256(await evidence.read(evidenceChild(project, file))) !== sha256) {
      throw new Error('Staged Pi input differs from the generation receipt');
    }
  }
}

async function evaluate() {
  const raw = await evidence.read(recordFile);
  const record = JSON.parse(raw);
  if (record.status !== 'completed' || record.workflow !== fixture.workflow || record.showcase_case !== fixture.showcase_case ||
      (record.fixture_revision ?? record.local_revision) !== fixtureRevision || record.run_id !== options.run) throw new Error('No verified completed parity record');
  const final = record.runs.at(-1);
  if (command === 'prepare') await verifyJournal(record);
  const report = shared.blindReport(deliverableForJudge(finalDraft(final), record.report_projection));
  const prompt = shared.buildPrompt({ fixture, sources, report });
  const documents = sourceReceipt();
  if (JSON.stringify(record.input?.documents) !== JSON.stringify(documents)) {
    throw new Error('Canonical source text differs from the input receipt');
  }
  const proof = { record_sha256: shared.sha256(raw), prompt_sha256: shared.sha256(prompt),
    documents: record.input.documents };
  if (command === 'prepare') {
    await evidence.file(proofFile, true);
    await evidence.file(promptFile, true);
    await writeJson(proofFile, proof);
    await evidence.write(promptFile, prompt);
    console.log(`Review ${promptFile}\nSHA-256 ${proof.prompt_sha256}`);
    return;
  }
  const saved = JSON.parse(await evidence.read(proofFile));
  if (saved.record_sha256 !== proof.record_sha256 || saved.prompt_sha256 !== proof.prompt_sha256 ||
      JSON.stringify(saved.documents) !== JSON.stringify(documents) ||
      shared.sha256(await evidence.read(promptFile)) !== proof.prompt_sha256) {
    throw new Error('Reviewed prompt or generation record changed. Prepare again.');
  }
  const expectedJudge = options['judge-model'];
  const gradeInput = { report, issues: fixture.issues, sources };
  const quotes = command === 'judge' ? reportQuoteIndex(report, sources) : undefined;
  const localRequest = (index) => JSON.stringify(judgeRequest({ schema: shared.schema, issues: fixture.issues,
    sources, model: expectedJudge, prompt, report, quotes: index }));
  if (command === 'judge') {
    if (options['approved-prompt-sha256'] !== proof.prompt_sha256) throw new Error('Judge prompt digest was not approved');
    const lane = await acquireLaneLock();
    try {
      if (await evidence.file(judgeFile, true)) throw new Error('Run already has a saved verdict');
      await evidence.createDirectory(judgeAttempt);
      const digest = options['judge-digest'];
      await requireJudgeModel(expectedJudge, digest, abort.signal);
      const version = await ollamaVersion(abort.signal);
      const body = localRequest(quotes);
      const receipt = { ...proof, proof_revision: localJudgeProofRevision, model: expectedJudge, digest, version,
        request_sha256: shared.sha256(body), schema_sha256: shared.sha256(shared.schema) };
      await writeJson(judgeRequestFile, receipt);
      const response = await requestJudge(body, abort.signal);
      await writeJson(judgeRawFile, response);
      await requireJudgeModel(expectedJudge, digest, abort.signal);
      const { version: judgeVersion, envelope } = judgeEnvelope(response, {
        model: expectedJudge, digest, version, issues: fixture.issues, report, quotes,
      });
      shared.grade(gradeInput, envelope.structured_output);
      await writeJson(judgeFile, { prompt_sha256: proof.prompt_sha256, version: judgeVersion, envelope,
        local_ollama: { request_sha256: shared.sha256(await evidence.read(judgeRequestFile)),
          raw_sha256: shared.sha256(await evidence.read(judgeRawFile)) } });
      console.log(judgeFile);
      return;
    } finally {
      await lane.release();
    }
  }
  const judgeBytes = await evidence.read(judgeFile);
  const judge = JSON.parse(judgeBytes);
  if (judge.prompt_sha256 !== proof.prompt_sha256 || judge.envelope?.is_error ||
      !Object.hasOwn(judge.envelope?.modelUsage ?? {}, expectedJudge) ||
      Object.keys(judge.envelope.modelUsage).some((name) => name !== expectedJudge) ||
      !judge.envelope.structured_output) {
    throw new Error('Saved verdict has a different judge model, prompt, or envelope');
  }
  const localAttempt = await evidence.directory(judgeAttempt).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (Boolean(localAttempt) !== Boolean(judge.local_ollama)) {
    throw new Error('Saved Ollama judge verdict and attempt evidence must be supplied together');
  }
  if (localAttempt) {
    const requestBytes = await evidence.read(judgeRequestFile);
    const responseBytes = await evidence.read(judgeRawFile);
    const receipt = JSON.parse(requestBytes);
    if (receipt.proof_revision !== localJudgeProofRevision) {
      throw new Error('Replay this local proof with the judge adapter revision that produced it');
    }
    const quotes = reportQuoteIndex(report, sources);
    if (judge.local_ollama.request_sha256 !== shared.sha256(requestBytes) ||
        judge.local_ollama.raw_sha256 !== shared.sha256(responseBytes) ||
        receipt.request_sha256 !== shared.sha256(localRequest(quotes)) || receipt.model !== expectedJudge ||
        receipt.record_sha256 !== proof.record_sha256 || receipt.prompt_sha256 !== proof.prompt_sha256 ||
        JSON.stringify(receipt.documents) !== JSON.stringify(documents) ||
        receipt.schema_sha256 !== shared.sha256(shared.schema) || !/^[a-f0-9]{64}$/u.test(receipt.digest ?? '')) {
      throw new Error('Saved Ollama judge evidence differs from its approved request or response');
    }
    const rebuilt = judgeEnvelope(JSON.parse(responseBytes), { ...receipt, issues: fixture.issues, report, quotes });
    if (rebuilt.version !== judge.version || JSON.stringify(rebuilt.envelope) !== JSON.stringify(judge.envelope)) {
      throw new Error('Saved Ollama judge verdict differs from the raw response');
    }
  }
  // Judge excerpts that only drop Markdown emphasis are re-anchored to the report's exact span.
  const anchoring = localAttempt
    ? { verdict: judge.envelope.structured_output, anchored: 0 }
    : anchorVerdictExcerpts(report, judge.envelope.structured_output);
  const modeled = record.runs.flatMap(({ metrics }) => metrics.requests.map(({ model }) => model));
  const peak = Math.max(0, ...record.runs.map(({ metrics }) => metrics.peak_input_tokens ?? 0));
  const first = record.runs[0];
  const wallTime = record.reused_parent
    ? (Math.round(first.wall_time_sec * 1000) + Math.round(final.wall_time_sec * 1000)) / 1000
    : (Date.parse(final.completed_at) - Date.parse(first.started_at)) / 1000;
  const scorecard = {
    date: first.started_at.slice(0, 10), stack: 'pi', commit_sha: record.commit_sha, workflow: fixture.workflow,
    model: [...new Set(modeled)], wall_time_sec: wallTime, peak_input_tokens: peak || null, judge_model: expectedJudge,
    run_id: record.run_id, showcase_case: record.showcase_case, generation_status: record.status,
    provenance: {
      runtime: record.runtime, ...(record.report_projection && { report_projection: record.report_projection }), fixture_revision: fixtureRevision, scorer_revision: scorerRevision,
      pack_version: shared.pack.version,
      pack_sha256: shared.sha256(shared.packBytes), rubric_sha256: shared.sha256(shared.rule),
      judge_schema_sha256: shared.sha256(shared.schema), source_adapter_sha256: shared.sourceAdapterSha,
      scoring_code_sha256: shared.scoringSha,
      judge_cli_version: judge.version, judge_model_usage: judge.envelope.modelUsage,
      judge_response_sha256: shared.sha256(judgeBytes), ...proof,
      ...(judge.local_ollama && { local_ollama: judge.local_ollama }),
      judge_excerpt_anchoring: { revision: localAttempt ? localJudgeProofRevision : excerptAnchoringRevision, reanchored: anchoring.anchored },
      adapter: record.input,
      ...(record.reused_parent && { reused_parent: record.reused_parent, wall_time_basis: 'sum_of_stage_wall_times' }),
      stages: record.runs.map(({ workflow, id, status, started_at, completed_at, wall_time_sec, checkpoints, guards, metrics }) => ({
        workflow, id, status, started_at, completed_at, wall_time_sec, checkpoints,
        quality_guard_decisions: Object.fromEntries(['pass', 'review', 'block'].map((decision) =>
          [decision, guards.filter((item) => item.decision === decision).length])),
        requests_with_usage: metrics.requests.length, sessions_with_usage_files: metrics.availableSessions,
        journaled_sessions: metrics.journaledSessions, peak_input_tokens: metrics.peak_input_tokens,
      })),
    },
    ...shared.grade(gradeInput, anchoring.verdict),
  };
  await writeJson(scoreFile, scorecard);
  console.log(scoreFile);
}

if (command === 'check') {
  for (const [workflow, documents] of Object.entries(shared.sources)) {
    console.log(`${workflow}: verified ${documents.length} synthetic source files`);
  }
} else if (command === 'generate') await generate();
else await evaluate();
