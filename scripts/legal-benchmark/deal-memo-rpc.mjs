#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openEvidence } from './evidence.mjs';
import { fullRevision } from './interop.mjs';
import { extractTree, model } from './runtime.mjs';
import { sanitizePath } from './safe-path.mjs';

const [revision, output] = process.argv.slice(2);
assert.ok(fullRevision.test(revision ?? '') && output, 'Usage: node deal-memo-rpc.mjs <commit SHA> <private output directory>');
process.umask(0o077);
const root = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
const evidence = await openEvidence(output, root);
const project = path.join(evidence.root, 'project');
const sessionHome = path.join(evidence.root, 'home');
const agent = path.join(sessionHome, '.pi/agent');
for (const directory of [project, path.join(project, 'data'), sessionHome, path.dirname(agent), agent]) {
  await evidence.createDirectory(directory);
}
await extractTree(root, revision, evidence.root, project);
const runtime = path.join(project, '.pi/runtime');
const env = {
  PATH: sanitizePath(process.env.PATH), HOME: sessionHome, PI_CODING_AGENT_DIR: agent,
  PI_OFFLINE: '1', ORCHESTRATORAI_CONSOLE: '1', npm_config_update_notifier: 'false',
  ...(process.env.npm_config_cache && { npm_config_cache: process.env.npm_config_cache }),
};
const launcher = path.join(runtime, 'pi');
execFileSync(path.join(runtime, 'install'), ['--offline'], { cwd: project, env, stdio: 'inherit' });
const versions = execFileSync(launcher, ['--check'], { cwd: project, env, encoding: 'utf8' }).trim();
await evidence.write(path.join(agent, 'trust.json'), JSON.stringify({ [project]: true }));

const target = 'diligence-export.md';
const original = 'agreement.md';
const parentId = randomUUID();
const primary = 'The warranty terms follow industry practice and the insurance terms follow market practice.';
const unsupported = 'the liability cap reflects market expectations';
const quote = 'exclusive licence is granted';
const intact = 'non-' + quote;
const heading = '# Due diligence - Synthetic acquisition\n';
const parentExport = (heading.padEnd(895, ' ') + '\n' + intact + '.\n').padEnd(1450, ' ');
const source = '# Synthetic agreement\n\n' + primary + '\n\n' + intact + '.\n';
const headings = [
  'Representations and Warranties', 'Indemnification', 'Disclosure Schedules', 'Conditions Precedent', 'Covenants',
];
const section = name => '## ' + name + '\n\nRequest supporting documents.';
const memo = '## Executive summary\n\n' + primary + '\n\n' + headings.map(section).join('\n\n');
const report = '# Deal memo - Synthetic acquisition\n\n' + memo +
  '\n\n## Attorney review focus\n\n- [ ] MEDIUM — Review the licence clause.\n  Evidence: `' + original +
  '` — "' + intact + '"\n\n## References\n\n' + original + '\n\n## Change log\n\nApproved without substantive revisions.\n\n## Limitations\n\nSynthetic record.';
const audit = 'Internal audit marker: preserve the exact licence wording from agreement.md.';
const gateTitle = 'Deal memo ready for partner review';
const submit = 'pi_agents_submit_result';
const topics = ['Licence wording at the clipped edge', 'Licence wording in the complete clause'];
const analysis = 'Review the scope of the licence.';
await evidence.write(path.join(project, target), parentExport);
await evidence.write(path.join(project, original), source);
const storeFile = path.join(project, '.pi/extensions/orchestrator/store.ts');
const { RunStore } = await import(pathToFileURL(storeFile));
const store = new RunStore(project);
store.createRun({ id: parentId, workflow: 'due-diligence', title: 'Synthetic parent', params: { target: original } });
store.finishRun(parentId, { status: 'completed', resultMarkdown: parentExport }, { checkpointId: randomUUID() });
store.close();

const reportRuns = [];
const tool = (name, args) => ({
  tool_calls: [{ index: 0, id: 'call_' + randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const result = text => tool(submit, { result: text });
const toText = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text).join('\n');
const json = (res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

let run, failure, followUpCalls = 0, guardCalls = 0;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (req.url === '/v1/systemone') {
      guardCalls++;
      const answers = Object.fromEntries(Object.entries(data.questions).map(([id, question]) => {
        if (question.type === 'noul') return [id, { type: 'noul', noul: Number(id !== 'invented_detail') }];
        assert.equal(question.type, 'score');
        const score = id === 'severity' ? 1 : 2;
        return [id, { type: 'score', score, probabilities: { [score]: 1 }, confidence: 1, legend: question.criteria }];
      }));
      json(res, { model: data.model, answers, usage: { input_tokens: 100, output_tokens: 30 } });
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(data.model, model);
    if (data.stream === false) {
      followUpCalls++;
      const input = JSON.parse(toText(data.messages.at(-1).content));
      assert.deepEqual(input.questions.map(q => q.topic), topics);
      const clipped = input.passages.find(p => p.document === target && p.text.startsWith(quote));
      const complete = input.passages.find(p => p.document === target && p.text.includes(intact));
      assert.ok(clipped && complete && clipped.id !== complete.id);
      const answers = [clipped, complete].map((passage, index) => {
        assert.ok(input.questions[index].candidates.includes(passage.id));
        return {
          number: index + 1, status: 'found',
          quotes: [{ passage_id: passage.id, text: index ? intact : quote }],
          analysis, suggested_action: 'Review the clause.', severity: 'MEDIUM',
        };
      });
      json(res, { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answers }) } }] });
      return;
    }

    const messages = data.messages.map(message => toText(message.content));
    const prompt = messages.find(text => /^(?:Deal Memo handoff:|Section result:|Claim audit: deal-memo)/u.test(text));
    assert.ok(prompt, 'Unrecognized delegated prompt: ' + JSON.stringify(messages.map(text => text.slice(0, 160))));
    assert.ok(prompt.includes(run.id));
    const last = data.messages.at(-1);
    const feedback = last.role === 'tool' ? toText(last.content) : '';
    const name = /^Section result: ([^\r\n]+)/u.exec(prompt)?.[1];
    const stage = name ?? /^Deal Memo handoff: (\w+)/u.exec(prompt)?.[1] ?? 'audit';
    run.turns[stage] = (run.turns[stage] ?? 0) + 1;
    const turn = run.turns[stage];
    let delta;
    if (name) {
      assert.ok(headings.includes(name));
      if (name === 'Conditions Precedent') {
        const schema = data.tools.find(entry => entry.function.name === submit).function.parameters.properties.result;
        const invalid = section(name) + '\n\n' + section('Covenants');
        assert.match(invalid, new RegExp(schema.pattern));
        if (turn === 2) {
          assert.match(feedback, /omit other level-one or level-two headings/u);
          run.sectionRejection = feedback;
        }
        delta = result(turn === 1 ? invalid : section(name));
      } else delta = result(section(name));
    } else {
      switch (stage) {
        case 'intake':
          assert.ok(messages.some(text => text.includes(parentExport) && text.includes(source)));
          delta = result(primary);
          break;
        case 'synthesis': {
          const drafts = JSON.parse(prompt.split('SECTION DRAFTS:\n')[1].split('\n\nFinal action:')[0]);
          assert.deepEqual(Object.values(drafts).sort(), headings.map(section).sort());
          if (turn === 2) {
            assert.match(feedback, /semantic abstention attempt 1\/2/u);
            assert.match(feedback, /"market expectations"/u);
            assert.doesNotMatch(feedback, /"industry practice"|"market practice"/u);
            run.marketRejection = feedback;
          }
          delta = result(turn === 1 ? memo.replace(primary, primary.slice(0, -1) + ', but ' + unsupported + '.') : memo);
          break;
        }
        case 'review':
          delta = turn === 1
            ? tool('attorney_review', { run_id: run.id, title: gateTitle,
                summary: 'Approve to finalize, or request changes with the revisions for one re-draft.\n' + prompt.split('\nMEMO:\n')[1] })
            : result(feedback);
          break;
        case 'draft':
          assert.match(prompt, /DECISION: approved/u);
          delta = result(report);
          break;
        case 'audit':
          assert.ok(prompt.includes(report));
          assert.ok(messages.some(text => text.includes('--- SOURCE: ' + original + ' ---\n' + source.trim())));
          assert.ok(!messages.some(text => text.includes('--- SOURCE: ' + target + ' ---')));
          if (run.drift) await evidence.write(path.join(project, target), parentExport + '\nChanged after audit dispatch.\n');
          delta = result(audit);
          break;
        case 'report':
          assert.ok(!run.drift, 'A stale audit reached verification');
          assert.ok(prompt.includes('INTERNAL CLAIM AUDIT (review aid, not evidence):\n' + audit));
          assert.ok(messages.some(text => text.includes('--- SOURCE: ' + original + ' ---\n' + source.trim())));
          delta = result(report);
          break;
        case 'guards':
          if (turn === 2) assert.match(feedback, /^## Quality guards/u);
          delta = turn === 1 ? tool('report_guard', { run_id: run.id }) : result(feedback);
          break;
        default:
          throw new Error('Unexpected Deal Memo stage: ' + stage);
      }
    }
    const sse = (delta, finish_reason) => 'data: ' + JSON.stringify({
      id: 'completion', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason && { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }),
    }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse({ role: 'assistant', ...delta }, null) + sse({}, 'tool_calls') + 'data: [DONE]\n\n');
  } catch (error) {
    failure ??= error;
    res.writeHead(400);
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
await new Promise((resolve, reject) => server.once('error', reject).listen(61294, '127.0.0.1', resolve));
let child, closed, db, lines;
try {
  const baseUrl = 'http://127.0.0.1:61294';
  await evidence.write(path.join(agent, 'models.json'), JSON.stringify({ providers: { ollama: {
    api: 'openai-completions', baseUrl: baseUrl + '/v1', apiKey: 'stub',
    models: [{ id: model, contextWindow: 262144, input: ['text'], reasoning: true }],
  } } }));
  child = spawn(launcher, ['--mode', 'rpc', '--approve', '--no-session', '--provider', 'ollama', '--model', model], {
    cwd: project, env: { ...env, DECISION_BASE_URL: baseUrl, DECISION_MODEL: 'clef' },
    detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exited = false;
  closed = new Promise(resolve => child.once('close', () => { exited = true; resolve(); }));
  child.on('error', error => { failure ??= error; });
  child.stdin.on('error', error => { failure ??= error; });
  child.stderr.pipe(createWriteStream(path.join(evidence.root, 'rpc.stderr.log'), { flags: 'wx', mode: 0o600 }));
  const replies = new Map();
  lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event.type === 'message_start' && event.message?.customType === 'orchestrator:reply') {
        const reply = JSON.parse(event.message.content);
        replies.set(reply.op, reply);
      }
    } catch (error) {
      failure ??= error;
    }
  });
  const until = async (description, check, timeout = 60_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      assert.ok(!exited, 'Pi exited while waiting for ' + description);
      const value = check();
      if (value) return value;
      await delay(100);
    }
    assert.fail('Timed out waiting for ' + description);
  };
  const rpc = async (op, params, ok = true) => {
    replies.delete(op);
    child.stdin.write(JSON.stringify({ type: 'prompt', id: randomUUID(), message: '/orchestrator ' + op + ' ' + JSON.stringify(params) }) + '\n');
    const reply = await until(op, () => replies.get(op));
    assert.equal(reply.ok, ok, JSON.stringify(reply));
    return reply;
  };

  const dbPath = path.join(project, 'data/orchestrator.sqlite');
  assert.equal((await rpc('ping', {})).store, dbPath);
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  const getRun = db.prepare('SELECT * FROM runs WHERE id = ?');
  const gates = db.prepare("SELECT id, title, summary_markdown FROM checkpoints WHERE run_id = ? AND kind = 'gate' AND status = 'pending'");
  const approve = db.prepare("UPDATE checkpoints SET status = 'approved', decision_comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'");
  const reportRevisions = db.prepare('SELECT version, stage, markdown, pass_json FROM report_revisions WHERE run_id = ? ORDER BY version');
  const storedRequest = db.prepare('SELECT stage, result_version, lease_until FROM follow_up_requests WHERE run_id = ? AND request_id = ?');
  for (const drift of [false, true]) {
    run = { id: randomUUID(), drift, turns: {} };
    await rpc('start', { runId: run.id, workflow: 'deal-memo', model,
      params: { target, parent_run_id: parentId, transaction: 'Synthetic acquisition' }, sourceDocument: target });
    let gateRequest, gateRevisions, interruptedRequest;
    if (!drift) {
      const gate = await until('pending partner review gate', () => gates.get(run.id));
      assert.equal(gate.title, gateTitle);
      gateRequest = { runId: run.id, requestId: randomUUID(), stage: gate.id, topics };
      const firstPass = await rpc('follow-up', gateRequest);
      assert.equal(firstPass.version, 2);
      assert.equal(firstPass.stage, gate.id);
      assert.deepEqual(gates.get(run.id), gate);
      gateRevisions = reportRevisions.all(run.id);
      assert.equal(gateRevisions.length, 2);
      assert.equal(gateRevisions[0].markdown, gate.summary_markdown);

      // Model a reviewer process exiting after reserving another pass. The persisted lease
      // remains unexpired when the attorney approves and the workflow finishes.
      interruptedRequest = randomUUID();
      const reviewer = new RunStore(project);
      try {
        const attempt = reviewer.reserveFollowUp(run.id, interruptedRequest, userInfo().username, topics, gate.id);
        assert.ok(attempt.token);
      } finally {
        reviewer.close();
      }
      const blocked = await rpc('follow-up', { ...gateRequest, requestId: randomUUID() }, false);
      assert.match(blocked.error, /already in progress/u);
      assert.deepEqual(reportRevisions.all(run.id), gateRevisions);
      assert.equal(approve.run('Approved without substantive revisions.', new Date().toISOString(), gate.id).changes, 1);
    }
    const row = await until('terminal Deal Memo run', () => {
      const row = getRun.get(run.id);
      if (row && ['completed', 'failed', 'stopped'].includes(row.status)) return row;
      for (const gate of gates.all(run.id)) {
        assert.equal(gate.title, gateTitle);
        approve.run('Approved without substantive revisions.', new Date().toISOString(), gate.id);
      }
    });
    run.status = row.status;
    assert.ok(run.sectionRejection && run.marketRejection);
    assert.equal(run.turns.audit, 1);
    if (drift) {
      assert.equal(row.status, 'failed');
      assert.match(row.error, /Deal Memo handoff rejected: The selected input no longer matches/u);
      assert.equal(run.turns.report, undefined);
      run.error = row.error;
      await evidence.write(path.join(project, target), parentExport);
    } else {
      assert.equal(row.status, 'completed', row.error);
      assert.ok(row.result_markdown.includes(primary));
      assert.ok(row.result_markdown.includes('## Quality guards'));
      assert.ok(!row.result_markdown.includes(unsupported) && !row.result_markdown.includes(audit));
      assert.equal(run.turns.report, 1);
      const handoff = JSON.parse(row.deal_memo_handoff_json);
      const hash = text => createHash('sha256').update(text).digest('hex');
      assert.equal(handoff.inputSha256, hash(parentExport));
      assert.deepEqual(handoff.parent, { id: parentId, exportSha256: hash(parentExport), format: 'export' });
      assert.ok(guardCalls > 0, 'Expected the installed report guard to reach the scripted decision endpoint');
      const interrupted = storedRequest.get(run.id, interruptedRequest);
      assert.equal(interrupted.stage, gateRequest.stage);
      assert.equal(interrupted.result_version, null);
      assert.ok(interrupted.lease_until > Date.now(), 'The interrupted lease must still be active before final follow-up');
      const response = await rpc('follow-up', { runId: run.id, requestId: randomUUID(), stage: 'completed', topics });
      assert.equal(response.version, 4);
      assert.equal(response.stage, 'completed');
      const historical = await rpc('follow-up', gateRequest);
      assert.equal(historical.version, 2);
      assert.equal(historical.stage, gateRequest.stage);
      assert.equal(historical.historical, true);
      assert.deepEqual(storedRequest.get(run.id, interruptedRequest), interrupted);
      const revisions = reportRevisions.all(run.id);
      assert.equal(revisions.length, 4);
      assert.deepEqual(revisions.slice(0, 2), gateRevisions);
      assert.equal(revisions[2].stage, 'completed');
      assert.equal(revisions[2].pass_json, null);
      const [title, ...body] = row.result_markdown.split('\n');
      assert.ok(revisions[2].markdown.startsWith(title + '\n'));
      assert.ok(revisions[2].markdown.includes(body.join('\n').trim()));
      assert.match(revisions[2].markdown, /Pass #1/u);
      assert.match(revisions[3].markdown, /Pass #2/u);
      assert.equal(getRun.get(run.id).result_markdown, row.result_markdown);
      const [clipped, complete] = JSON.parse(revisions[3].pass_json).findings;
      assert.equal(clipped.status, 'partial');
      assert.equal(clipped.severity, 'INFO');
      assert.deepEqual(clipped.verbatim_quotes, []);
      assert.ok(!clipped.analysis.includes(analysis));
      assert.equal(complete.status, 'found');
      const start = parentExport.indexOf(intact);
      assert.deepEqual(complete.verbatim_quotes.map(({ document, start, end, text }) => ({ document, start, end, text })), [
        { document: target, start, end: start + intact.length, text: intact },
      ]);
      run.followUp = { gateVersion: historical.version, version: response.version, interrupted, clipped, complete };
    }
    reportRuns.push(run);
  }
  assert.equal(followUpCalls, 2);
  await evidence.write(path.join(evidence.root, 'deal-memo-rpc.json'), JSON.stringify({
    revision, versions, model, guardCalls, followUpCalls, runs: reportRuns,
  }, null, 2) + '\n');
  console.log('Installed Deal Memo RPC regression passed.');
} finally {
  db?.close();
  lines?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await Promise.race([closed, delay(3000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await closed;
    }
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
