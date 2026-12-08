import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorExcerpt, anchorVerdictExcerpts, projectEmphasis } from './judge-excerpts.mjs';

// Stand-in for the pinned scorer's exact check: whitespace-folded substring.
const fold = (text) => text.replace(/\s+/gu, ' ').trim();
const exact = (report, excerpt) => fold(report).includes(fold(excerpt));

const report = [
  '# Synthetic memo',
  '',
  '## **Risk 3 — Assignment**',
  '**Section 4.2 (Assignment):** Requires prior written consent for any transfer.',
  '*Note:* The cap excludes fraud and willful misconduct.',
  'The aggregate cap is **$2,000,000** and survives for ***eighteen months***.',
  'The consent may not be __unreasonably__ withheld.',
  'Multiply 2 * 3 units per order; the ratio is 2*3 at most.',
  'The **Unreasonably** delayed notice is a breach.',
].join('\n');

test('bold and italic emphasis is ignored when the words match exactly', () => {
  const cases = [
    ['Section 4.2 (Assignment): Requires prior written consent for any transfer.',
      'Section 4.2 (Assignment):** Requires prior written consent for any transfer.'],
    ['Note: The cap excludes fraud and willful misconduct.', 'Note:* The cap excludes fraud and willful misconduct.'],
    ['The aggregate cap is $2,000,000 and survives for eighteen months.',
      'The aggregate cap is **$2,000,000** and survives for ***eighteen months***.'],
    ['Risk 3 — Assignment Section 4.2 (Assignment): Requires',
      'Risk 3 — Assignment**\n**Section 4.2 (Assignment):** Requires'],
    // A judge that kept some markers and dropped others.
    ['**Section 4.2 (Assignment): Requires prior', 'Section 4.2 (Assignment):** Requires prior'],
  ];
  for (const [excerpt, span] of cases) {
    assert.equal(exact(report, excerpt), false, `the raw excerpt fails the exact check: ${excerpt}`);
    const anchored = anchorExcerpt(report, excerpt);
    assert.equal(anchored, span);
    assert.equal(exact(report, anchored), true);
    assert.equal(projectEmphasis(anchored).text, projectEmphasis(excerpt).text, 'same words, numbers and order');
  }
});

test('altered, inserted, dropped or reordered words never anchor', () => {
  for (const excerpt of [
    'Section 4.2 (Assignment): Requires prior oral consent for any transfer.',
    'Section 4.2 (Assignment): Requires prior written consent for every transfer.',
    'Section 4.2 (Assignment): Requires the prior written consent for any transfer.',
    'Section 4.2 (Assignment): Requires written consent for any transfer.',
    'Section 4.2 (Assignment): Requires written prior consent for any transfer.',
    'Section 4.3 (Assignment): Requires prior written consent for any transfer.',
    'The aggregate cap is $2,000,001 and survives for eighteen months.',
    'The aggregate cap is $2,000,000 and survived for eighteen months.',
    'Note: The cap excludes fraud, and willful misconduct.',
    'Section 4.2 (Assignment): Requires prior written consent...',
  ]) {
    assert.equal(anchorExcerpt(report, excerpt), excerpt, excerpt);
    assert.equal(exact(report, excerpt), false);
  }
});

test('a spaced or in-word asterisk stays literal, and only whole tokens anchor', () => {
  // `2 * 3` and `2*3` are text, not emphasis.
  assert.equal(anchorExcerpt(report, 'Multiply 2 3 units per order'), 'Multiply 2 3 units per order');
  assert.equal(anchorExcerpt(report, 'the ratio is 23 at most.'), 'the ratio is 23 at most.');
  assert.equal(anchorExcerpt(report, 'Multiply 2 * 3 units per order;'), 'Multiply 2 * 3 units per order;');
  assert.equal(anchorExcerpt(report, 'the ratio is 2*3 at most.'), 'the ratio is 2*3 at most.');
  assert.equal(projectEmphasis('2 * 3 and 2*3 and ****').text, '2 * 3 and 2*3 and ****');
  // Part of a word or number is not a match.
  assert.equal(anchorExcerpt(report, 'Unreasonably delayed notice'), 'Unreasonably** delayed notice');
  assert.equal(anchorExcerpt(report, 'nreasonably delayed notice'), 'nreasonably delayed notice');
  assert.equal(anchorExcerpt(report, 'cap is $2,000'), 'cap is $2,000');
  assert.equal(anchorExcerpt(report, 'is $2,000,000 and'), 'is **$2,000,000** and');
  // Underscore emphasis is not stripped: only `*` markers are.
  assert.equal(anchorExcerpt(report, 'may not be unreasonably withheld.'), 'may not be unreasonably withheld.');
});

test('excerpts already in the report and non-string values are returned unchanged', () => {
  for (const excerpt of ['**Section 4.2 (Assignment):** Requires prior', 'Multiply 2 * 3 units', '', '   ']) {
    assert.equal(anchorExcerpt(report, excerpt), excerpt);
  }
  assert.equal(anchorExcerpt(report, undefined), undefined);
  assert.equal(anchorExcerpt(undefined, 'x'), 'x');
});

test('a verdict is anchored field by field without changing the saved verdict', () => {
  const verdict = Object.freeze({
    score: 5,
    issues: [
      { id: 'I1', found: true, evidence: 'Note: The cap excludes fraud and willful misconduct.' },
      { id: 'I2', found: false, evidence: '' },
    ],
    unsupported_claims: [
      { excerpt: 'Section 4.2 (Assignment): Requires prior written consent for any transfer.', document: 'D1' },
      { excerpt: 'Section 4.2 (Assignment): Requires prior oral consent for any transfer.', document: 'D1' },
    ],
    additional_source_quotes: [{ text: 'is $2,000,000 and', document: '' }],
  });
  const copy = structuredClone(verdict);
  const { verdict: anchored, anchored: count } = anchorVerdictExcerpts(report, verdict);
  assert.equal(count, 3);
  assert.deepEqual(verdict, copy);
  assert.equal(anchored.score, 5);
  assert.equal(anchored.issues[0].evidence, 'Note:* The cap excludes fraud and willful misconduct.');
  assert.equal(anchored.issues[1].evidence, '');
  assert.equal(anchored.unsupported_claims[0].excerpt, 'Section 4.2 (Assignment):** Requires prior written consent for any transfer.');
  assert.equal(anchored.unsupported_claims[1].excerpt, verdict.unsupported_claims[1].excerpt);
  assert.equal(anchored.unsupported_claims[0].document, 'D1');
  assert.equal(anchored.additional_source_quotes[0].text, 'is **$2,000,000** and');
  // Missing lists stay missing.
  assert.deepEqual(anchorVerdictExcerpts(report, { score: 1 }), { verdict: { score: 1 }, anchored: 0 });
});
