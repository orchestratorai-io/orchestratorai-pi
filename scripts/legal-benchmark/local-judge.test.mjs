import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeEnvelope, judgeRequest, reportQuoteIndex } from './local-judge.mjs';

const report = 'Exact **report** text\n\nThe notice period is five days.\nOngoing duty';
const context = { model: 'test-model', digest: 'a'.repeat(64), version: 'test',
  issues: [{ id: 'one' }, { id: 'two' }], report, quotes: { Q1: 'Ongoing duty' } };

test('required issues, claim audit and report ranges use the pinned packet schema', () => {
  const schema = JSON.stringify({ properties: {
    issues: { items: { required: ['id', 'found', 'evidence', 'rationale'],
      properties: Object.fromEntries(['id', 'found', 'evidence', 'rationale'].map((key) => [key, {}])) } },
    claim_review_complete: { type: 'boolean' },
    unsupported_claims: { items: { properties: { document: {}, excerpt: {} } } },
    additional_source_quotes: { items: { properties: { document: {} } } },
  } });
  const prefix = 'Pinned rubric and source packet\n\n<report>\n\n';
  const suffix = '\n\n</report>';
  const request = judgeRequest({ ...context, schema, prompt: prefix + report + suffix, sources: [{ id: 'doc' }] });
  const { issues, claim_line_review, unsupported_claims, additional_source_quotes } = request.format.properties;
  assert.deepEqual(request.format.required.slice(0, 3), ['claim_line_review', 'unsupported_claims', 'claim_review_complete']);
  assert.deepEqual(claim_line_review.required, ['L1', 'L3', 'L4']);
  assert.deepEqual(issues.required, ['one', 'two']);
  assert.deepEqual(issues.properties.one.required, ['found', 'evidence', 'rationale']);
  assert.equal(issues.additionalProperties, false);
  assert.deepEqual(unsupported_claims.items.properties.document.enum, ['doc']);
  const range = unsupported_claims.items.properties.excerpt;
  assert.deepEqual(issues.properties.one.properties.evidence.anyOf, [range, { type: 'null' }]);
  assert.deepEqual(range.properties.last, { type: 'integer', minimum: 1, maximum: 4 });
  const [selection, literal] = additional_source_quotes.items.anyOf;
  assert.deepEqual(selection.properties.report_quote_id.enum, ['Q1']);
  assert.deepEqual(literal.properties.document.enum, ['', 'doc']);
  assert.equal(request.messages[1].content, prefix + '1 | Exact **report** text\n2 | \n3 | The notice period is five days.\n4 | Ongoing duty' + suffix);
  assert.equal(request.options.num_predict, 8192);
  assert.throws(() => judgeRequest({ ...context, schema, prompt: prefix + suffix, sources: [{ id: 'doc' }] }), /exact report/);
});

const one = { found: true, evidence: { first: 1, last: 3 }, rationale: 'Explains the issue' };
const two = { found: false, evidence: null, rationale: 'Absent' };
const claim = { excerpt: { first: 3, last: 3 }, document: 'doc', location: 'Notice', rationale: 'The source says ten days' };
const proof = { claim_line_review: { L1: 'S', L3: 'U', L4: 'N' }, issues: { two, one }, claim_review_complete: true, unsupported_claims: [claim],
  additional_source_quotes: [{ text: 'Exact **report** text', document: 'doc' }, { report_quote_id: 'Q1', document: '' }] };
const raw = { model: context.model, done: true, done_reason: 'stop', prompt_eval_count: 20, eval_count: 15,
  total_duration: 100, message: { role: 'assistant', content: JSON.stringify(proof) } };
const decode = (overrides) => judgeEnvelope({ ...raw, message: { ...raw.message, content: JSON.stringify({ ...proof, ...overrides }) } }, context);

test('issue evidence and claim excerpts are continuous verbatim report selections', () => {
  const result = judgeEnvelope(raw, context);
  assert.deepEqual(result.envelope.structured_output, {
    claim_review_complete: true,
    issues: [{ ...one, evidence: 'Exact **report** text\n\nThe notice period is five days.', id: 'one' },
      { ...two, evidence: '', id: 'two' }],
    unsupported_claims: [{ ...claim, excerpt: 'The notice period is five days.' }],
    additional_source_quotes: [{ text: 'Exact **report** text', document: 'doc' }, { text: 'Ongoing duty', document: '' }],
  });
  assert.equal(result.envelope.modelUsage[context.model].digest, context.digest);
});

test('the local response rejects incomplete, fabricated and foreign proofs', () => {
  for (const issues of [{ one }, { one, foreign: two }, { one, two, foreign: two }, { one, two: { ...two, id: 'one' } }]) {
    assert.throws(() => decode({ issues }), /Invalid judge proof/);
  }
  for (const span of ['Exact ... five days.', 'Exact report text', { first: 3, last: 1 }, { first: 2, last: 3 }, { first: 1, last: 5 }]) {
    assert.throws(() => decode({ issues: { one: { ...one, evidence: span }, two } }), /report line range/);
    assert.throws(() => decode({ unsupported_claims: [{ ...claim, excerpt: span }] }), /report line range/);
  }
  assert.throws(() => decode({ claim_line_review: { L1: 'S', L3: 'U' } }), /incomplete per-line claim review/);
  assert.throws(() => decode({ claim_line_review: { L1: 'S', L3: 'S', L4: 'N' } }), /disagree with the line review/);
  assert.throws(() => decode({ unsupported_claims: [] }), /disagree with the line review/);
  assert.throws(() => decode({ unsupported_claims: [{ ...claim, excerpt: { first: 1, last: 1 } }] }), /marked unsupported/);
  for (const quote of [{ report_quote_id: 'Q2', document: 'doc' },
    { report_quote_id: 'Q1', text: 'Different text', document: '' }, { report_quote_id: 'Q1' },
    { text: 'Exact report text', document: '' }]) {
    assert.throws(() => decode({ additional_source_quotes: [quote] }), /Invalid judge proof/);
  }
  assert.throws(() => judgeEnvelope({ ...raw, done_reason: 'length' }, context), /incomplete/);
  assert.throws(() => judgeEnvelope({ ...raw, model: 'foreign' }, context), /incomplete/);
});

test('quotation navigation skips backticked file references and retains actual quotations', () => {
  const sample = [
    'See `room/terms.pdf.md` and `room/Closing Terms.pdf`.',
    'The memo says “Ongoing duty” and `scope`.',
    '> `conditions.md`',
    '> A **quoted** clause.',
    '`Deliver a copy of terms.pdf` and “terms.pdf”.',
  ].join('\n');
  assert.deepEqual(reportQuoteIndex(sample, [{ name: 'Closing Terms.pdf' }]), {
    Q1: 'Ongoing duty', Q2: 'scope', Q3: 'A **quoted** clause.', Q4: 'Deliver a copy of terms.pdf', Q5: 'terms.pdf',
  });
});
