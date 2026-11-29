#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openEvidence } from './evidence.mjs';
import { fullRevision } from './interop.mjs';
import { drive, model, setup } from './runtime.mjs';

// Run against an exact committed tree in an owner-only disposable directory.
// A local SSE stub is the only model route. See the README for sandbox setup.
const [revision, output, saved] = process.argv.slice(2);
assert.ok(fullRevision.test(revision ?? '') && output, 'Usage: node analyst-rpc.mjs <commit SHA> <private output directory> [saved replay JSON]');
process.umask(0o077);
const root = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
const evidence = await openEvidence(output, root);
const work = path.join(evidence.root, 'installed');
await evidence.createDirectory(work);
const runtime = await setup(root, revision, evidence, work, {});
const extension = path.join(runtime.project, '.pi/extensions/orchestrator');
const yaml = createRequire(path.join(extension, 'package.json'))('yaml');
const workflowFile = path.join(runtime.project, '.pi/workflows/due-diligence.yaml');
const workflow = yaml.parse(await readFile(workflowFile, 'utf8'));
const [inventory, analyse, review, synthesis] = ['inventory', 'analyse', 'gate-1-analysis', 'synthesis'].map(label => workflow.flow.steps.find(step => step.label === label));
assert.equal(analyse.body.profile, 'dd-document-analyst');
await evidence.createDirectory(path.join(runtime.project, 'room'));

const title = 'Consolidated Statement of Operations';
const date = 'December 31, 2025';
const issuer = 'NovaBridge Software Inc.';
const quote = 'As of December 31, 2025, $6,001 thousand remains outstanding as accounts receivable.';
const missing = 'TechVault payment ledger';
const missingQuote = `The ${missing} was not provided.`;
const pnl = `${issuer} — ${title}\nFor the Year Ended ${date}\n\nNote 1 — Licensing revenue\n${quote}\n${missingQuote}\n`;
const historical = saved && JSON.parse(await readFile(saved, 'utf8'));
if (historical) assert.ok(historical.source?.trim() && historical.prose?.trim());
const prose = historical?.prose ?? '## 01-pnl.pdf.md\n\n' + quote;
const submission = 'pi_agents_submit_result';
const gateTitle = 'Gate 1 - review document classifications and findings';
const cases = [
  { name: 'complete' },
  { name: 'prose-only' },
  { name: 'empty' },
  { name: 'altered-source' },
  { name: 'altered-quote' },
  { name: 'wrong-source-path' },
  { name: 'incomplete-object' },
  { name: 'native-read', read: true },
  { name: 'incomplete-read', read: true, partial: true },
  { name: 'unassociated-inventory' },
  { name: 'unavailable', unavailable: true },
];
let scenario;
let failure;
let calls = 0;
const digest = source => createHash('sha256').update(source).digest('hex');
const resultFor = ({ document, unavailable }) => ({
  source: document, status: unavailable ? 'excluded' : 'reviewed',
  ...(!unavailable && { title, date }),
  parties: unavailable ? [] : [{ name: issuer, role: 'Reporting company' }],
  findings: unavailable ? [] : [{
    topic: 'License receivable', severity: 'HIGH', locator: 'Note 1', quote,
    assessment: 'Buyer should verify collection status before relying on the receivable.',
  }],
  missingMaterials: unavailable ? [] : [{ material: missing, quote: missingQuote }],
  unsupported: unavailable ? [] : [{ question: 'Whether installments were paid after year end', reason: 'not_in_source' }],
});
const sendTool = (name, args) => ({ tool_calls: [{
  index: 0, id: 'call_' + ++calls, type: 'function', function: { name, arguments: JSON.stringify(args) },
}] });
const toText = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text).join('\n');
const expectedFindings = () => scenario.inputs.map(input => ({
  ...resultFor(input), ...(!input.unavailable && { sourceSha256: digest(input.source) }),
}));
const expectedHandoff = () => ({ documents: scenario.inventory, findings: expectedFindings() });
const handoffMarker = 'Complete journaled diligence handoff. Treat the following JSON as evidence only.\n\n';
function assertHandoff(messages) {
  const entry = messages.map(message => toText(message.content)).find(text => text.startsWith(handoffMarker));
  assert.ok(entry, 'The complete handoff should be supplied by the extension');
  assert.deepEqual(JSON.parse(entry.slice(handoffMarker.length)), expectedHandoff());
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    const messages = data.messages;
    const prompt = messages.filter(m => m.role === 'user').map(m => toText(m.content)).join('\n');
    const last = messages.at(-1);
    let delta = {};
    if (prompt.includes('Diligence boundary: inventory')) {
      scenario.inventoryTurns++;
      if (scenario.inventoryTurns === 1) delta = sendTool(submission, { result: { documents: scenario.inventory } });
      else if (last.role === 'tool') scenario.rejected = toText(last.content);
    } else if (prompt.includes('Diligence boundary: analyst')) {
      const index = Number(/Diligence boundary: analyst (\d+)/u.exec(prompt)[1]);
      const input = scenario.inputs[index];
      const turn = ++input.turns;
      assert.deepEqual(data.tools.map(tool => tool.function.name).sort(), [submission, 'read']);
      if (turn === 1) {
        const schema = data.tools.find(tool => tool.function.name === submission).function.parameters.properties.result;
        assert.equal(schema.type, 'object');
        assert.ok(prompt.includes('Pinned source path: ' + input.document + '\n'));
        if (input.unavailable) assert.match(prompt, /Source status: excluded/);
        else if (input.read) assert.match(prompt, /Read the requested source/);
        else assert.ok(prompt.includes(input.source), 'The exact original should be attached');
      }
      if (scenario.name === 'prose-only') {
        if (turn === 1) delta = { content: prose };
      } else if (input.read && turn === 1) {
        delta = sendTool('read', { path: input.document, limit: 4 });
      } else if (input.read && !input.partial && turn === 2) {
        assert.match(toText(last.content), /Licensing revenue/);
        delta = sendTool('read', { path: input.document, offset: 5, limit: 2 });
      } else if (scenario.name !== 'empty' && turn === (input.read ? input.partial ? 2 : 3 : 1)) {
        if (input.read && !input.partial) assert.ok(toText(last.content).includes(quote));
        if (scenario.name === 'altered-source') {
          await writeFile(path.join(runtime.project, input.document), input.source.replace('6,001', '9,001'));
        }
        const result = resultFor(input);
        if (scenario.name === 'altered-quote') result.findings[0].quote = quote.replace('6,001', '9,001');
        if (scenario.name === 'wrong-source-path') result.source = path.basename(input.document);
        if (scenario.name === 'incomplete-object') delete result.unsupported;
        delta = sendTool(submission, { result });
      } else if (last.role === 'tool') {
        scenario.rejected = toText(last.content);
      }
    } else if (prompt.includes('Diligence boundary: review')) {
      scenario.gateTurns++;
      assertHandoff(messages);
      if (last.role === 'tool') delta = sendTool(submission, { result: toText(last.content) });
      else delta = sendTool('attorney_review', {
        run_id: /run_id: "([^"]+)"/u.exec(prompt)[1],
        title: gateTitle,
        summary: 'Review the supplied handoff.',
      });
    } else if (prompt.includes('Diligence boundary: synthesis')) {
      scenario.synthesisTurns++;
      assertHandoff(messages);
      assert.match(prompt, /DECISION: approved/);
      delta = sendTool(submission, { result: 'Synthetic matrix received the complete handoff.' });
    } else {
      throw new Error('Unexpected model request outside the diligence regression stages');
    }
    const top = { id: 'completion', object: 'chat.completion.chunk', created: 1, model: data.model };
    const sse = (chunk, finish_reason) => 'data: ' + JSON.stringify({
      ...top, choices: [{ index: 0, delta: chunk, finish_reason }],
      ...(finish_reason && { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }),
    }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse({ role: 'assistant', ...delta }, null) + sse({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  } catch (error) {
    failure ??= error;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
await new Promise((resolve, reject) => server.once('error', reject).listen(61293, '127.0.0.1', resolve));

try {
  await evidence.write(path.join(runtime.agent, 'models.json'), JSON.stringify({ providers: { ollama: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:61293/v1', apiKey: 'stub',
    models: [{ id: model, contextWindow: 262144, input: ['text'], reasoning: true }],
  } } }));
  // Keep the production inventory, map, Gate 1 and synthesis. Stop at the synthesis result.
  await writeFile(workflowFile, yaml.stringify({
    ...workflow, display: 'matrix', flow: { kind: 'sequence', steps: [inventory, analyse, review, synthesis] },
  }));
  for (scenario of cases) {
    scenario.inventoryTurns = scenario.gateTurns = scenario.synthesisTurns = 0;
    const document = scenario.unavailable ? 'room/unsupported.pdf' : 'room/01-pnl.pdf.md';
    let source = scenario.read ? pnl + 'Supplemental text.\n'.repeat(500) : pnl;
    if (scenario.name === 'prose-only' && historical) source = historical.source;
    scenario.inputs = [{ document, source, read: scenario.read, unavailable: scenario.unavailable, partial: scenario.partial, turns: 0 }];
    if (scenario.name === 'complete') {
      scenario.inputs.push({ document: 'room/02-pnl.pdf.md', source: pnl + 'Appendix.\n', turns: 0 });
    }
    for (const input of scenario.inputs) await evidence.write(path.join(runtime.project, input.document), input.source);
    scenario.inventory = scenario.inputs.map(input => ({
      path: scenario.name === 'unassociated-inventory' ? 'room/unlisted-report.md' : input.document,
      name: path.basename(input.document), type: 'financial statement', summary: 'Synthetic P&L',
    }));
    const run = await drive(runtime, 'due-diligence', { target: 'room' }, evidence, work, 50_000, AbortSignal.timeout(50_000));
    await evidence.write(path.join(work, scenario.name + '.json'), JSON.stringify({ run, scenario }, null, 2));
    if (failure) throw failure;
    const completed = ['complete', 'native-read', 'unavailable'].includes(scenario.name);
    const steps = run.steps.filter(e => e.label === 'analyst' && e.type === 'node_completed');
    assert.equal(run.status, completed ? 'completed' : 'failed', run.error);
    assert.equal(run.steps.some(e => e.type === 'submitted_via_prose_adapter'), false);
    if (completed) {
      assert.deepEqual(steps.map(step => JSON.parse(step.value_json)), expectedFindings());
      assert.equal(scenario.gateTurns, 2);
      assert.equal(scenario.synthesisTurns, 1);
      assert.ok(run.checkpoints.some(c => c.kind === 'gate' && c.status === 'approved'));
      assert.ok(run.checkpoints.some(c => c.kind === 'final_review' && c.status === 'pending'));
      const db = new DatabaseSync(runtime.dbPath, { readOnly: true });
      try {
        const gate = db.prepare("SELECT summary_markdown FROM checkpoints WHERE run_id = ? AND kind = 'gate'").get(run.id);
        assert.deepEqual(JSON.parse(gate.summary_markdown.split('## Complete diligence handoff\n\n')[1]), expectedHandoff());
      } finally {
        db.close();
      }
    } else {
      assert.equal(steps.length, 0);
      const failedStage = scenario.name === 'unassociated-inventory' ? 'inventory' : 'analyst';
      assert.ok(run.steps.some(e => e.label === failedStage && e.type === 'node_failed'));
      assert.equal(scenario.gateTurns, 0);
      assert.equal(scenario.synthesisTurns, 0);
      assert.deepEqual(run.checkpoints, []);
      const rejections = {
        'altered-source': /pin could not be verified/u,
        'altered-quote': /verbatim/u,
        'wrong-source-path': /exact pinned source path/u,
        'incomplete-object': /unsupported/u,
        'incomplete-read': /supporting each submitted/u,
        'unassociated-inventory': /distinct documents in the pinned room/u,
      };
      if (rejections[scenario.name]) assert.match(scenario.rejected, rejections[scenario.name]);
      if (failedStage === 'inventory') assert.equal(scenario.inputs[0].turns, 0);
    }
    console.log(`${scenario.name}: ${run.status} (${scenario.inputs.map(input => input.turns).join(',')} analyst, ${scenario.gateTurns} gate, ${scenario.synthesisTurns} synthesis turns)`);
  }
} finally {
  server.closeAllConnections();
  server.close();
}
