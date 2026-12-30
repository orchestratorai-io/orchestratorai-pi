// Unit tests for the report guards' deterministic parts, with a stub decision model.
// Run: npm test (from .pi/extensions/orchestrator). No network, no Clef.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import { termMismatch, unsupportedNumbers, unsupportedTerms } from "./quantities.ts";
import { route, type Rubric, type DecisionClient } from "./decisions/index.ts";
import { loadRubricDir } from "./decisions/node.ts";
import { dealMemoGuardRecords } from "./deal-memo-handoff.ts";
import { RunStore } from "./store.ts";
import {
  datesIn, missingDates, splitSentences, extractClaims, extractFindings, selectSections, pickRecord, loadDocs,
  mentions, mentionedUnder, guardBlock, validateSpec, fill, citationGuard, severityGuard, privilegeGuard, signalGuard,
  coachingGuard, runGuards, locateVerbatimQuote, quoteWords, unsupportedQuotes, MIN_QUOTE_WORDS, type Doc,
} from "./guards.ts";

const projectDir = path.resolve(import.meta.dirname, "..", "..", "..");
const rubrics = loadRubricDir(path.join(projectDir, ".pi", "rubrics"));

/** A stub decision model: `answer(state, rubricName)` returns noul/score values by question id. */
function stub(answer: (state: any, questions: string[]) => Record<string, number>): DecisionClient {
  return {
    async ask(state: any, questions: Record<string, any>) {
      const vals = answer(state, Object.keys(questions));
      const answers: Record<string, any> = {};
      for (const [id, q] of Object.entries(questions)) {
        const v = vals[id] ?? 0;
        if (q.type === "noul") answers[id] = { type: "noul", noul: v };
        else if (q.type === "score") answers[id] = { type: "score", score: v, probabilities: { "0": 0, "1": 0, "2": v >= 1.5 ? 1 : 0 }, confidence: 0.9, legend: {} };
        else answers[id] = { type: "choice", choice: String(v), probabilities: {}, confidence: 0.9 };
      }
      return { model: "stub", answers, usage: { input_tokens: 1, output_tokens: 1 } };
    },
  } as unknown as DecisionClient;
}

test("dates are normalised and bare years ignored", () => {
  const found = datesIn("on October 26, 2023, 14 May 2024 and 2024-05-14; March 2026; two 2025 items");
  for (const d of ["2023-10-26", "2024-05-14", "2026-03"]) assert.ok(found.has(d), d);
  assert.ok(![...found].includes("2025"), "a bare year is not a date");
  assert.deepEqual(missingDates("the Feb 2026 sessions", "sessions ran February – March 2026"), []);
  assert.deepEqual(missingDates("design work in April 2026", "between Feb-June 2026"), ["2026-04"], "only the named ends of a range");
  const rec = "Minutes, 14 May 2024. Options granted March 2026 on a November 2024 409A.";
  assert.deepEqual(missingDates("reviewed as of October 26, 2023", rec), ["2023-10-26"]);
  assert.deepEqual(missingDates("approved on May 14, 2024", rec), []);
  assert.deepEqual(missingDates("granted in March 2026", rec), []);
  assert.deepEqual(missingDates("granted on March 3, 2026", rec), ["2026-03-03"]);
});

test("sentences split without breaking on Inc., s. or v.", () => {
  assert.deepEqual(splitSentences('Cedar Analytics, Inc. ("Target") is the seller. MSA s. 11 applies. Smith v. Jones held so.'),
    ['Cedar Analytics, Inc. ("Target") is the seller.', "MSA s. 11 applies.", "Smith v. Jones held so."]);
});

test("claims: specific statements only, no headings, labels, process notes or severity tags", () => {
  const md = [
    "# Deal memo - Cedar", "", "Northwind represents approximately 41% of recurring revenue.",
    "Commercial blockade (R-1 + R-2):", "Both gates approved during the click-through on 2026-09-28.",
    "The buyer should negotiate firmly.", "", "## Attorney review focus",
    "- [ ] HIGH — Obtain Northwind consent under MSA s.11 before closing.", "", "## Limitations", "Covers 5 documents dated 2026.",
  ].join("\n");
  const claims = extractClaims(selectSections(md, [], ["Limitations"]));
  assert.deepEqual(claims, ["Northwind represents approximately 41% of recurring revenue.", "Obtain Northwind consent under MSA s.11 before closing."]);
});

test("claims are capped, most specific kept, document order preserved", () => {
  const lines = Array.from({ length: 30 }, (_, i) => (i === 7 ? "The review closed on March 3, 2024 at the office." : `Item number ${i} has a figure in it here.`));
  const claims = extractClaims(lines.join("\n"), 5);
  assert.equal(claims.length, 5);
  assert.ok(claims.includes("The review closed on March 3, 2024 at the office."));
});

test("checklist findings parse every severity spelling", () => {
  const f = extractFindings("- [ ] HIGH — a; b\n- [ ] **MEDIUM** - c\n* [x] CRITICAL: d\n- [ ] [LOW] – e\n- [ ] MEDIUM Verify the term\n- not a finding\n- [ ] HIGHLY unusual note");
  assert.deepEqual(f.map((x) => x.severity), ["HIGH", "MEDIUM", "HIGH", "LOW", "MEDIUM"]);
  assert.equal(f[0].text, "a; b");
});

const savedMemoItem = "- [ ] SEVERITY HIGH - **Unverified Citation:** The citation `[R-11]` is referenced in the Covenants section but does not appear in the supplied diligence record; it must be corrected or removed prior to finalization.";
const savedDiligenceItem = "- [ ] HIGH — Resolve Single Customer Consent Kill Switch (R-1): Negotiate inclusion of a Material Adverse Effect (MAE) carve-out excluding failure to obtain Meridian/Caldera consent as a condition precedent, OR secure a Reverse Termination Fee from Sellers if consent is not obtained.";
const consent = "Closing shall not occur unless both consents are obtained.";
const pinnedTermSheet = { name: "room/01-term-sheet.pdf.md", text: consent };

function checklistRun(workflow: string, body: string, sources: Doc[] = [pinnedTermSheet]) {
  const yaml = fs.readFileSync(path.join(projectDir, ".pi", "workflows", workflow + ".yaml"), "utf8");
  const spec = validateSpec(YAML.parse(guardBlock(yaml)!));
  assert.equal(spec.checklist_version, 1);
  return runGuards({ rubrics, client: stub(() => ({ severity: 2 })) }, spec, {
    report: body, params: {}, projectDir, checklistRecord: sources, citationRecord: sources,
  });
}

test("linked Deal Memo citations are checked against the pinned originals", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-memo-citation-"));
  const db = new RunStore(cwd);
  t.after(() => { db.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const trueClaim = "The supplier must give written notice within 17 business days.";
  const summaryClaim = "The supplier must give written notice within 17 calendar days.";
  const summary = "# Due diligence\n\n" + summaryClaim;
  fs.writeFileSync(path.join(cwd, "supply-agreement.md"), trueClaim);
  fs.writeFileSync(path.join(cwd, "diligence.md"), summary);
  db.createRun({ id: "diligence", workflow: "due-diligence", title: "Diligence", params: { target: "supply-agreement.md" } });
  db.finishRun("diligence", { status: "completed", resultMarkdown: summary }, { checkpointId: "final" });
  const memo = db.createRun({ id: "memo", workflow: "deal-memo", title: "Memo",
    params: { target: "diligence.md", parent_run_id: "diligence" } });

  const workflow = fs.readFileSync(path.join(projectDir, ".pi", "workflows", "deal-memo.yaml"), "utf8");
  const spec = validateSpec(YAML.parse(guardBlock(workflow)!));
  const client = stub(({ claim, record }) => {
    assert.match(record, /=== supply-agreement\.md ===/);
    assert.doesNotMatch(record, /diligence\.md/);
    const supported = record.includes(claim);
    return { asserts_fact: 1, supported: supported ? 1 : 0, fidelity: supported ? 2 : 0 };
  });
  const run = await runGuards({ client, rubrics }, spec, {
    report: `${trueClaim}\n\n${summaryClaim}`, params: { target: "diligence.md" }, projectDir: cwd,
    ...dealMemoGuardRecords(db, memo),
  });
  const citations = run.results.find(({ guard }) => guard === "citations");
  assert.deepEqual(citations?.items.map(({ item, decision }) => [item, decision]),
    [[trueClaim, "pass"], [summaryClaim, "block"]]);

  fs.writeFileSync(path.join(cwd, "supplied-report.md"), "# Standalone handoff\n\n" + trueClaim);
  const standalone = db.createRun({ id: "standalone", workflow: "deal-memo", title: "Standalone",
    params: { target: "supplied-report.md" } });
  assert.deepEqual(dealMemoGuardRecords(db, standalone), {
    citationRecord: [{ name: "supplied-report.md", text: "# Standalone handoff\n\n" + trueClaim }],
    checklistRecord: [],
  });
});

test("report guard settings require record_steps to be a list of non-empty labels", () => {
  for (const value of ["notes", "null", "{ label: notes }", "[notes, 3]", "[notes, null]", '[""]']) {
    const raw = YAML.parse(`checks: [{ guard: citations, record_steps: ${value} }]`);
    assert.throws(() => validateSpec(raw), /record_steps must be a list of non-empty step labels/, value);
  }
});

test("report guard settings reject whitespace-only record_steps labels", () => {
  for (const label of [" ", "\t\n", "\u00a0\u0085"]) {
    const raw = YAML.parse(`checks: [{ guard: severity }, { guard: citations, record_steps: [notes, ${JSON.stringify(label)}] }]`);
    assert.throws(() => validateSpec(raw), /record_steps must be a list of non-empty step labels/);
  }
});

test("report guard settings preserve optional and explicit record_steps lists", () => {
  for (const [config, expected] of [
    ["", undefined], [", record_steps: []", []], [", record_steps: [notes, ' review notes ']", ["notes", " review notes "]],
  ] as const) {
    const raw = YAML.parse(`checks: [{ guard: citations${config} }]`);
    assert.deepEqual(validateSpec(raw).checks[0].record_steps, expected);
  }
});

test("the saved Deal Memo and Due Diligence checklists re-grade and flag missing evidence", async () => {
  for (const [workflow, item] of [["deal-memo", savedMemoItem], ["due-diligence", savedDiligenceItem]]) {
    const out = await checklistRun(workflow, "## Attorney Review Focus\r\n" + item + "\r\n");
    assert.equal(out.results.find(r => r.guard === "severity")?.items[0].reason, "stated HIGH, rubric HIGH");
    assert.equal(out.results.find(r => r.guard === "checklist-evidence")?.decision, "review");
    assert.match(out.markdown, /needs one named source and exact quotation/);
  }
});

test("versioned severity fails closed on unknown and absent labels in a mixed checklist", async () => {
  const report = [
    "## Attorney review focus", savedMemoItem, "- [ ] SEVERITY URGENT - Check the citation.",
    "- [ ] Correct the citation.", "- [ ] HIGH —", "```md", savedMemoItem, "```",
    "## Source excerpts (mechanically attached)", savedMemoItem,
  ].join("\n");
  const { results } = await checklistRun("deal-memo", report);
  const severity = results.find(r => r.guard === "severity")!;
  assert.equal(severity.decision, "review");
  assert.equal(severity.items.length, 4);
  assert.equal(severity.items.filter(i => i.decision === "review").length, 3);
  const missing = await checklistRun("deal-memo", "## References\n" + savedMemoItem);
  assert.equal(missing.results.find(r => r.guard === "severity")?.decision, "review");
  assert.equal(missing.results.find(r => r.guard === "checklist-evidence")?.decision, "review");
});

test("checklist evidence requires item-level attribution and verbatim wording in the named original", async () => {
  const context = '\n\n## Source excerpts (mechanically attached)\n\n> ' + consent;
  const link = (name = pinnedTermSheet.name, quote = consent) => '\n  Evidence: `' + name + '` — "' + quote + '"';
  const other = { name: "diligence-report.md", text: "A report of the source." + context };
  const report = "## Attorney review focus\n" + savedDiligenceItem;
  for (const [suffix, sources, expected] of [
    [link() + context, [pinnedTermSheet], "pass"],
    [context + link(), [pinnedTermSheet], "review"],
    [link(pinnedTermSheet.name, consent.replace("both", "all")) + context, [pinnedTermSheet], "block"],
    [link(other.name) + context, [pinnedTermSheet, other], "block"],
    [link() + context, [], "review"],
    [link() + link(), [pinnedTermSheet], "review"],
  ] as const) {
    const result = (await checklistRun("due-diligence", report + suffix, [...sources])).results.find(r => r.guard === "checklist-evidence");
    assert.equal(result?.decision, expected, suffix);
  }
});

test("a verbatim checklist quotation must state the periods and rates its item does", async () => {
  const survival = { name: "room/02-spa.pdf.md", text: [
    "# Share purchase agreement",
    "The general representations shall survive for twelve (12) months after Closing.",
    "The Seller shall indemnify the Buyer for losses up to ten per cent of the Purchase Price.",
    "Notice of any claim must be given within 30 business days.",
  ].join("\n") };
  const [reps, cap, notice] = survival.text.split("\n").slice(1);
  const run = async (item: string, quote: string) => (await checklistRun("deal-memo",
    "## Attorney review focus\n- [ ] HIGH — " + item + "\n  Evidence: `" + survival.name + "` — \"" + quote + "\"",
    [survival])).results.find(r => r.guard === "checklist-evidence")!;
  for (const [item, quote, expected] of [
    ["Confirm the general representations survive twelve months, not the eighteen-month market norm.", reps, "review"],
    ["The general representations survive eighteen months; confirm the survival period.", reps, "review"],
    ["The general representations survive 12 days after Closing.", reps, "review"],
    ["The general representations survive for twenty-four (12) months.", reps, "review"],
    ["The indemnity cap is 15% of the Purchase Price.", cap, "review"],
    ["The indemnity is capped at ten years of the Purchase Price.", cap, "review"],
    ["Claims notice is due within 30 calendar days.", notice, "review"],
    ["Claims notice is due within thirty days.", notice, "review"],
    ["Claims notice is due within thirty business-days.", notice, "pass"],
    ["Under SPA s.9.2 (R-4), the general representations survive 12 months after Closing.", reps, "pass"],
    ["The general representations survive **twelve** months; confirm the survival period.", reps, "pass"],
    ["The indemnity cap is 10% of the $40 million Purchase Price.", cap, "pass"],
    ["Claims notice is due within thirty (30) business days.", notice, "pass"],
    ["Claims notice is due within thirty working days.", notice, "pass"],
    ["Claims notice is due within 18 working days.", notice, "review"],
    ["Confirm the indemnity cap with the Seller.", cap, "pass"],
  ] as const) {
    const result = await run(item, quote);
    assert.equal(result.decision, expected, item);
    if (expected === "review") assert.equal(result.items[0].reason, /\(12\)/.test(item)
      ? "quotation is verbatim, but the item states a period or rate inconsistently (its words and digits disagree, or the number is malformed)"
      : "quotation is verbatim, but the item states a period or rate the quotation does not", item);
  }
  // Bare references need not be quoted; the follow-up check stays stricter.
  assert.equal(unsupportedTerms("MSA s.11 (R-1) and $5 million", "Consent is required."), false);
  assert.equal(unsupportedNumbers("MSA s.11 (R-1) and $5 million", "Consent is required."), true);
  assert.equal(unsupportedTerms("ten percent for two to three years", "10% for 2 years and 3 years"), false);
  // An inexact quotation still blocks, whatever the item states.
  assert.equal((await run("The general representations survive eighteen months.", reps.replace("twelve", "eighteen"))).decision, "block");
  // A malformed or contradictory number in the quotation itself holds the item.
  const odd = { ...survival, text: survival.text + "\nThe tax representations survive for six (7) years." };
  const held = (await checklistRun("due-diligence", "## Issues requiring attorney review\n- [ ] MEDIUM — The tax representations survive six years.\n" +
    "  Evidence: `" + survival.name + "` — \"The tax representations survive for six (7) years.\"", [odd])).results.find(r => r.guard === "checklist-evidence")!;
  assert.equal(held.decision, "review");
  assert.match(held.reason, /^0\/1 checklist quotations verified/);
  assert.match(held.reason, /checks whole-word wording and the periods and rates each item states/);
  // The fault is the source's wording, not the item's: say so, even when the item states no term.
  const sourceFault = "quotation is verbatim, but the source states a period or rate there inconsistently (its words and digits disagree, or the number is malformed); confirm the term in the source";
  assert.equal(held.items[0].reason, sourceFault);
  assert.doesNotMatch(held.reason, /item states a period or rate/);
  const unstated = (await checklistRun("due-diligence", "## Issues requiring attorney review\n- [ ] MEDIUM — Confirm the tax survival period.\n" +
    "  Evidence: `" + survival.name + "` — \"The tax representations survive for six (7) years.\"", [odd])).results.find(r => r.guard === "checklist-evidence")!;
  assert.equal(unstated.decision, "review");
  assert.equal(unstated.items[0].reason, sourceFault);
});

test("quotations match whole words, so a fragment of a longer word cannot reverse the clause", () => {
  const clause = "Consent shall not be unreasonably withheld. The Licensee holds a non-exclusive licence for a twelve-month term.";
  for (const [quote, found] of [
    ["reasonably withheld", false],
    ["exclusive licence", false],
    ["twelve", false],
    ["month term", false],
    ["ensee holds", false],
    ["Licensee hold", false],
    ["not be unreasonably withheld", true],
    ["non-exclusive licence", true],
    ["twelve-month term.", true],
    ["Consent shall not be", true],
    [" a non", false],
    ["holds a non-exclusive", true],
  ] as const) assert.equal(!!locateVerbatimQuote(clause, quote), found, quote);
  // A later whole-word occurrence still counts, at its own offset.
  assert.deepEqual(locateVerbatimQuote("unreasonably withheld; reasonably withheld", "reasonably withheld"), { start: 23, end: 42 });
  assert.deepEqual(locateVerbatimQuote("Fees are 112 days or 12 days.", "12 days"), { start: 21, end: 28 });
  assert.deepEqual(unsupportedQuotes('The licence is described as "exclusive licence for a".', [{ name: "a", text: clause }]), ["exclusive licence for a"]);
  assert.deepEqual(unsupportedQuotes('The licence is "non-exclusive licence for a".', [{ name: "a", text: clause }]), []);
});

test("numbers, contractions, possessives and hyphenated words are whole words of a quotation", () => {
  const clause = "Interest accrues at 18.5% per annum. Liability is capped at $1,000,000 in total. " +
    "The Seller warrants that Buyer can't assign without the Company\u2019s consent. " +
    "The Licensee receives a non-exclusive licence to the Platform, and a non\u2011exclusive one to the Tools. Closing is 2026-01-15.";
  for (const [quote, found] of [
    ["5% per annum", false],
    [".5% per annum", false],
    ["8.5% per annum", false],
    ["Interest accrues at 18.", false],
    ["capped at $1", false],
    ["capped at $1,000", false],
    [",000 in total", false],
    ["000 in total", false],
    ["that Buyer can", false],
    ["t assign without", false],
    ["without the Company", false],
    ["-exclusive licence to the Platform", false],
    ["exclusive licence to the Platform", false],
    ["exclusive one to the Tools", false],
    ["Closing is 2026-01", false],
    ["01-15.", false],
    ["at 18.5% per annum", true],
    ["capped at $1,000,000 in total", true],
    ["$1,000,000 in total", true],
    ["that Buyer can't assign", true],
    ["without the Company\u2019s consent", true],
    ["a non-exclusive licence to the Platform", true],
    ["Closing is 2026-01-15.", true],
  ] as const) assert.equal(!!locateVerbatimQuote(clause, quote), found, quote);
  // A quotation ending on a full stop or comma before a space is still whole.
  assert.ok(locateVerbatimQuote("Interest is 5. Fees, if any, are due.", "Interest is 5."));
  assert.ok(locateVerbatimQuote("Fees, if any, are due.", "Fees, if any,"));
  // fromIndex skips earlier occurrences and still enforces whole words.
  const twice = "a non-exclusive licence to use; an exclusive licence to use";
  assert.deepEqual(locateVerbatimQuote(twice, "exclusive licence to use"), { start: 35, end: 59 });
  assert.equal(locateVerbatimQuote("an exclusive licence to use; a non-exclusive licence to use", "exclusive licence to use", 4), undefined);
});

test("a number's unary sign and leading decimal point are part of its whole word", () => {
  for (const [clause, quote, found] of [
    // A dropped leading decimal point or sign turns a fraction or a negative into its opposite.
    [".5% per annum", "5% per annum", false],
    ["Interest accrues at .5% per annum.", "5% per annum", false],
    ["Interest accrues at -5% per annum.", "5% per annum", false],
    ["Interest accrues at \u22125% per annum.", "5% per annum", false],
    ["Interest accrues at +5% per annum.", "5% per annum", false],
    ["Interest accrues at \u20135% per annum.", "5% per annum", false],
    ["The adjustment is -$10M at closing.", "$10M at closing", false],
    ["The adjustment is \u2212$10M at closing.", "$10M at closing", false],
    ["The adjustment is -$10M at closing.", "10M at closing", false],
    ["The adjustment is -$.5M at closing.", "5M at closing", false],
    ["The adjustment is -$10M at closing.", "The adjustment is -", false],
    ["The adjustment is -$10M at closing.", "The adjustment is -$", false],
    ["The adjustment is $10M at closing.", "The adjustment is $", false],
    ["Rates of 3\u22125% per annum apply.", "\u22125% per annum", false],
    ["Rates of 3\u20135% per annum apply.", "Rates of 3", false],
    // Whole signed and decimal values, and signs that are bullets or operators, still match.
    ["Interest accrues at .5% per annum.", ".5% per annum", true],
    ["Interest accrues at -5% per annum.", "-5% per annum", true],
    ["Interest accrues at \u22125% per annum.", "\u22125% per annum", true],
    ["The adjustment is -$10M at closing.", "-$10M at closing", true],
    ["The adjustment is \u2212$10M at closing.", "\u2212$10M at closing", true],
    ["The adjustment is ($10M) at closing.", "$10M", true],
    ["The adjustment is ($10M) at closing.", "($10M) at closing", true],
    ["Section 5. 5% per annum", "5% per annum", true],
    ["Section 5. 5% per annum", "Section 5.", true],
    ["Let a - b be the margin.", "a - b", true],
    ["- 5% per annum\n- 6% thereafter", "- 5% per annum", true],
    ["- 5% per annum\n- 6% thereafter", "5% per annum", true],
    ["Interest is 5. Fees are due.", "Interest is 5.", true],
    // A full stop before a currency symbol ends a sentence; it is not a decimal point.
    ["...$10M at closing", "$10M at closing", true],
    ["End of sentence.$10M due.", "$10M due.", true],
    ["End of sentence.$10M due.", "End of sentence.", true],
    ["End of sentence.$10M due.", "End of sentence", true],
    // An unspaced range is one word: no half of it, and no negative slice of it, is whole.
    ["The price is $10M-$20M at closing.", "-$20M", false],
    ["The price is $10M-$20M at closing.", "$20M", false],
    ["The price is $10M-$20M at closing.", "$10M", false],
    ["The price is $10M-$20M at closing.", "$10M-", false],
    ["The price is $10M-$20M at closing.", "$10M-$20M", true],
    ["The price is $10M-$20M at closing.", "$10M-$20M at closing.", true],
    ["The fee is $10-$20 per unit.", "-$20", false],
    ["The fee is $10-$20 per unit.", "$20", false],
    ["The fee is $10-$20 per unit.", "$10", false],
    ["The fee is $10-$20 per unit.", "$10-$20", true],
    ["Rates of 10%-20% apply.", "-20%", false],
    ["Rates of 10%-20% apply.", "20%", false],
    ["Rates of 10%-20% apply.", "10%", false],
    ["Rates of 10%-20% apply.", "10%-20%", true],
    ["Rates of 10%\u201320% apply.", "\u201320%", false],
    ["Rates of 10%\u201320% apply.", "10%\u201320%", true],
    ["The price is $10M - $20M at closing.", "$20M", true],
  ] as const) assert.equal(!!locateVerbatimQuote(clause, quote), found, `${quote} in ${clause}`);
  // A whole signed copy after a partial one is still found, at its own offset.
  assert.deepEqual(locateVerbatimQuote("-5% per annum; 5% per annum", "5% per annum"), { start: 15, end: 27 });
  assert.deepEqual(unsupportedQuotes('Interest is "5% per annum".', [{ name: "a", text: "Interest accrues at -5% per annum." }]), ["5% per annum"]);
});

test("quoteWords counts compounds, formatted numbers and possessives as single words", () => {
  for (const [quote, count] of [
    ["$1,000,000", 1], ["2026-01-15", 1], ["change-of-control", 1], ["Company's consent", 2],
    ["Company\u2019s consent", 2], ["can't assign", 2], ["18.5% per annum", 3], ["01/15/2026", 1],
    ["the parties' consent", 3], ["Fees, if any, are due.", 5], ["non\u2011exclusive licence", 2],
    ["-5%", 1], ["\u22125%", 1], [".5%", 1], ["-$10M", 1], ["\u2212$10M", 1], ["+5%", 1], ["- 5% per annum", 3],
    ["3-5%", 1], ["3\u20135%", 1], ["3\u22125%", 1],
  ] as const) assert.equal(quoteWords(quote).length, count, quote);
});

test("checklist quotations must be at least three whole words of the named source", async () => {
  const licence = { name: "room/03-licence.pdf.md", text: [
    "# Licence agreement",
    "Consent to assignment shall not be unreasonably withheld or delayed.",
    "The Licensee receives a non-exclusive licence to the Platform.",
  ].join("\n") };
  const run = async (item: string, quote: string) => (await checklistRun("due-diligence",
    "## Issues requiring attorney review\n- [ ] HIGH — " + item + "\n  Evidence: `" + licence.name + "` — \"" + quote + "\"",
    [licence])).results.find(r => r.guard === "checklist-evidence")!;
  const partial = "quotation appears in the named source only inside longer words, which can reverse its meaning";
  const short = "quotation is too short to show support; quote at least 3 words of the clause";
  for (const [item, quote, decision, reason] of [
    ["The licensor may refuse consent to assignment at will.", "reasonably withheld or delayed", "block", partial],
    ["The licence is exclusive; confirm field-of-use limits.", "exclusive licence to the Platform", "block", partial],
    ["The licence is exclusive; confirm field-of-use limits.", "Licensee", "review", short],
    ["The licence is exclusive; confirm field-of-use limits.", "non-exclusive", "review", short],
    ["Assignment needs consent.", "Consent to", "review", short],
    // Too short to support an item, but fabricated or partial-word wording still blocks first.
    ["Liquidated damages apply on delay.", "liquidated damages", "block", "quotation is absent verbatim from the named source outside context-only excerpts"],
    ["The licence is exclusive; confirm field-of-use limits.", "exclusive licence", "block", partial],
    ["The licensor may refuse consent to assignment at will.", "reasonably withheld", "block", partial],
    ["The licence is exclusive; confirm field-of-use limits.", "-exclusive licence", "block", partial],
    ["The licence is non-exclusive; confirm the scope.", "non-exclusive licence", "review", short],
    ["Assignment needs consent.", "exclusive licence to the Licensor", "block", "quotation is absent verbatim from the named source outside context-only excerpts"],
    ["Consent to assignment cannot be unreasonably withheld.", "shall not be unreasonably withheld", "pass", "quotation is verbatim in the named source"],
    ["The licence is non-exclusive; confirm the scope.", "a non-exclusive licence", "pass", "quotation is verbatim in the named source"],
  ] as const) {
    const result = await run(item, quote);
    assert.equal(result.decision, decision, quote);
    assert.equal(result.items[0].reason, reason, quote);
  }
  // The fragment cannot be rescued by a context-only copy of the whole clause either.
  const withContext = { ...licence, text: licence.text + "\n\n## Source excerpts (mechanically attached)\n\n> reasonably withheld or delayed" };
  const hidden = (await checklistRun("due-diligence", "## Issues requiring attorney review\n- [ ] HIGH — Consent may be refused.\n" +
    "  Evidence: `" + licence.name + "` — \"reasonably withheld or delayed\"", [withContext])).results.find(r => r.guard === "checklist-evidence")!;
  assert.equal(hidden.decision, "block");
  assert.equal(hidden.items[0].reason, partial);
});

test("the Deal Memo and Due Diligence report prompts ask for the quotation the checklist guard verifies", async () => {
  // Each report step's own instruction, so a writer that follows it passes and is never sent to review.
  const evidenceTask = (workflow: string) => {
    const tasks: string[] = [];
    const walk = (node: unknown): void => {
      if (typeof node === "string") { if (node.includes("Evidence: `path`")) tasks.push(node); }
      else if (node && typeof node === "object") Object.values(node).forEach(walk);
    };
    walk(YAML.parse(fs.readFileSync(path.join(projectDir, ".pi", "workflows", workflow + ".yaml"), "utf8")).flow);
    assert.equal(tasks.length, 1, workflow);
    return tasks[0].replace(/\s+/g, " ");
  };
  const numberWords = ["zero", "one", "two", "three", "four", "five"];
  const clause = { name: "room/02-spa.pdf.md", text: [
    "# Share purchase agreement",
    "The general representations shall survive for twelve (12) months after Closing.",
    "Interest accrues at 18.5% per annum on late payments.",
  ].join("\n") };
  for (const workflow of ["deal-memo", "due-diligence"]) {
    const task = evidenceTask(workflow);
    assert.match(task, new RegExp(`at least ${numberWords[MIN_QUOTE_WORDS]} whole words copied character for character from one line of that document`), workflow);
    assert.match(task, /starting and ending on whole words, never part of a longer word or number/, workflow);
    assert.match(task, /stating every period and rate the item states/, workflow);
    assert.match(task, /The mechanically attached room excerpts are context only/, workflow);
    const run = async (item: string, quote: string) => (await checklistRun(workflow,
      "## Attorney review focus\n- [ ] HIGH — " + item + "\n  Evidence: `" + clause.name + "` — \"" + quote + "\"",
      [clause])).results.find(r => r.guard === "checklist-evidence")!;
    for (const [item, quote, decision] of [
      // Each requirement the prompt states, met and then broken.
      ["Survival runs twelve (12) months after Closing.", "shall survive for twelve (12) months", "pass"],
      ["Survival runs twelve (12) months after Closing.", "twelve (12)", "review"],
      // Two source lines joined into one quotation are not on any one line.
      ["Survival runs twelve (12) months after Closing.", "months after Closing. Interest accrues", "block"],
      ["Late payments accrue interest at 5% per annum.", "5% per annum on", "block"],
      ["Survival runs twenty-four (24) months after Closing.", "shall survive for twelve (12) months", "review"],
      ["Late payments accrue interest at 18.5% per annum.", "accrues at 18.5% per annum", "pass"],
    ] as const) {
      assert.equal((await run(item, quote)).decision, decision, `${workflow}: ${quote}`);
    }
  }
});

test("termMismatch names the side of a checklist quotation to fix", () => {
  for (const [claim, quote, expected] of [
    ["The tax representations survive six years.", "survive for six (7) years", "quote"],
    ["Confirm the tax survival period.", "survive for six (7) years", "quote"],
    ["Survives 1,100 days.", "survives one thousand hundred days", "quote"],
    ["Survives six (7) years.", "survive for six (7) years", "quote"],
    ["Survives twenty-four (12) months.", "survive for twelve (12) months", "claim"],
    ["Survives one thousand hundred days.", "survives 1,100 days", "claim"],
    ["Survives eighteen months.", "survive for twelve (12) months", "missing"],
    ["The holdback is 10%.", "The term is ten years.", "missing"],
    ["Survives 12 months under MSA s.11.", "survive for twelve (12) months", undefined],
    ["Confirm the cap with the Seller.", "up to ten per cent", undefined],
    ["Survives one year under MSA s.11.", "survive for twelve (12) months", undefined],
    ["Terminable on four weeks' notice.", "on twenty-eight (28) days' written notice", undefined],
    ["Survives one year.", "survive for 365 days", "missing"],
    ["Survives two years.", "survive for twelve (12) months (2 years)", "quote"],
  ] as const) {
    assert.equal(termMismatch(claim, quote), expected, `${claim} | ${quote}`);
    assert.equal(unsupportedTerms(claim, quote), expected !== undefined, `${claim} | ${quote}`);
  }
});

test("context subtrees cannot author checklist items, supply evidence lines, or prove source quotes", async () => {
  const evidence = '  Evidence: `' + pinnedTermSheet.name + '` — "' + consent + '"';
  const context = " ## Source excerpts (mechanically attached)";
  const nested = "### Verified source passages";
  const evidenceGuard = (out: Awaited<ReturnType<typeof checklistRun>>) => out.results.find(r => r.guard === "checklist-evidence")!;
  const hidden = [context, "   ### Attorney review focus", savedMemoItem, evidence].join("\r\n");
  assert.equal(evidenceGuard(await checklistRun("deal-memo", hidden)).items.length, 0);
  const report = ["## Attorney review focus", savedDiligenceItem, nested, evidence, savedMemoItem, evidence,
    "### Next issue", savedDiligenceItem, evidence].join("\r\n");
  const result = evidenceGuard(await checklistRun("due-diligence", report));
  assert.deepEqual(result.items.map(i => i.decision), ["review", "pass"]);
  const source = { ...pinnedTermSheet, text: ["# Term sheet", context, "### Consent", "> " + consent].join("\r\n") };
  const authored = ["## Attorney review focus", savedDiligenceItem, evidence].join("\n");
  assert.equal(evidenceGuard(await checklistRun("due-diligence", authored, [source])).decision, "block");
  source.text += "\r\n   ## Original terms\r\n" + consent;
  assert.equal(evidenceGuard(await checklistRun("due-diligence", authored, [source])).decision, "pass");
});

test("repeated focus headings retain unknown severity and missing evidence", async () => {
  const report = ["## Attorney review focus", savedDiligenceItem,
    '  Evidence: `' + pinnedTermSheet.name + '` — "' + consent + '"',
    " ## Attorney review focus (continued)", "- [ ] SEVERITY URGENT - Check the citation.",
    "## References", savedMemoItem].join("\n");
  const { results } = await checklistRun("deal-memo", report);
  for (const guard of ["severity", "checklist-evidence"]) {
    const result = results.find(r => r.guard === guard)!;
    assert.equal(result.decision, "review");
    assert.equal(result.items.length, 2);
    assert.equal(result.items.filter(i => i.decision === "review").length, 1);
  }
});

test("an unconfigured decision model leaves deterministic quotation blocks in force", async () => {
  const out = await runGuards({ decisionUnavailable: "missing endpoint" },
    { step: "report", checklist_version: 1, checks: [{ guard: "citations" }, { guard: "severity" }] },
    { report: ["## Attorney review focus", savedDiligenceItem,
      '  Evidence: `' + pinnedTermSheet.name + '` — "' + consent.replace("both", "all") + '"'].join("\n"),
      params: {}, projectDir, checklistRecord: [pinnedTermSheet] });
  assert.equal(out.decision, "block");
  assert.deepEqual(out.results.map(r => r.decision), ["review", "review", "block"]);
  assert.match(out.markdown, /decision model is unavailable/);
});

test("unversioned replay retains the historical checklist contract", async () => {
  const out = await runGuards({ rubrics, client: stub(() => ({ severity: 2 })) },
    { step: "report", checks: [{ guard: "severity" }] },
    { report: "## Attorney review focus\n" + savedMemoItem, params: {}, projectDir });
  assert.deepEqual(out.results.map(r => [r.guard, r.decision, r.items.length]), [["severity", "review", 0]]);
  assert.throws(() => validateSpec({ checklist_version: 2, checks: [{ guard: "severity" }] }), /unknown checklist_version/);
});

test("selectSections includes and skips whole subtrees", () => {
  const md = "# T\nintro\n## Keep\nk1\n### Sub\nk2\n## Drop\nd1\n### DropSub\nd2\n## Keep too\nk3";
  assert.equal(selectSections(md, [], ["Drop"]).includes("d2"), false);
  assert.ok(selectSections(md, [], ["Drop"]).includes("k3"));
  assert.equal(selectSections("## Unverified authorities\nUNV-1\n## Verified authorities\nVER-1", ["Verified authorities"]).includes("UNV-1"), false);
  const only = selectSections(md, ["Keep"]);
  assert.ok(only.includes("k1") && only.includes("k2") && only.includes("k3") && !only.includes("intro") && !only.includes("d1"));
});

test("a sub-label inside a section is honoured (Withheld:, Deduplicated:)", () => {
  const d: Doc = { name: "fixtures/discovery/002-email-counsel-advice.md", text: "# Email" };
  const produced = "Production set:\n- 001-email-pipeline-thread.md (ready)\n\nWithheld:\n- 002-email-counsel-advice.md (logged)";
  assert.deepEqual(mentionedUnder(produced, d, /withh[oe]ld/i), { mentioned: true, underLabel: true, outsideLabel: false });
  const batches = "*   **Batch 1: Privileged (Withheld & Disclosed via Log)**\n    `002-email-counsel-advice.md` (full redaction)\n*   **Batch 3: Non-Privileged & Responsive**\n    `005-invoice.md` produced";
  assert.deepEqual(mentionedUnder(batches, d, /withh[oe]ld/i), { mentioned: true, underLabel: true, outsideLabel: false }, "a bold bullet is a label");
  assert.deepEqual(mentionedUnder("- 002-email-counsel-advice.md (ready)", d, /withh[oe]ld/i), { mentioned: true, underLabel: false, outsideLabel: true });
});

test("a digest that names a signal by its title still counts as naming it", () => {
  const d: Doc = { name: "fixtures/sentinel/signals/01-ruling-residuals.md", text: "**Synthetic**\n\n# Ruling - Meridian Analytics v. Corvid Labs (9th Cir., Sept 8 2026)\n\nBody." };
  const other: Doc = { name: "06-ruling-maritime.md", text: "# Ruling - Port of Calder Authority v. Sundance Shipping (Sept 7 2026)" };
  const queue = "1. **Meridian Analytics v. Corvid Labs (Ninth Circuit)**\n   - Action: assess the residuals defence.\n\n2. **DPA Enforcement Action (EU Privacy)**";
  assert.equal(mentions(queue, d), true);
  assert.equal(mentions(queue, other), false);
});

test("record: small records whole, large records by relevance", () => {
  const docs: Doc[] = [{ name: "a.md", text: "Northwind consent clause." }, { name: "b.md", text: "x".repeat(5000) + " lender covenant leverage" }];
  assert.ok(pickRecord("anything", docs).includes("a.md"));
  const picked = pickRecord("the lender leverage covenant", docs, 3000);
  assert.ok(picked.includes("lender covenant leverage"), "the relevant chunk is kept");
  assert.ok(picked.length <= 3200);
});

test("folders load recursively and skip READMEs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-"));
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "README.md"), "about");
  fs.writeFileSync(path.join(dir, "one.md"), "1");
  fs.writeFileSync(path.join(dir, "sub", "two.txt"), "2");
  fs.writeFileSync(path.join(dir, "image.png"), "");
  assert.deepEqual(loadDocs([dir], dir).map((d) => d.name), ["one.md", "sub/two.txt"]);
  assert.throws(() => loadDocs(["missing.md"], dir), /not found/);
});

test("citation guard requires review instead of following a symbolic link out of the record folder", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-symlink-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "room"));
  fs.mkdirSync(path.join(dir, "elsewhere"));
  const report = "Counsel received the signed agreement on May 14, 2024.";
  fs.writeFileSync(path.join(dir, "room", "agreement.md"), "The parties met to negotiate.");
  fs.writeFileSync(path.join(dir, "elsewhere", "other-matter.md"), report);
  fs.symlinkSync(path.join(dir, "elsewhere", "other-matter.md"), path.join(dir, "room", "linked.md"));

  let calls = 0;
  const client = stub(() => {
    calls++;
    return { asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 };
  });
  const result = await runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["room"] }] }, {
    report, params: {}, projectDir: dir,
  });
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/linked.md' is a symbolic link or not a regular file/);
  assert.equal(calls, 0);
  assert.throws(() => loadDocs(["room/linked.md"], dir), /'room\/linked.md' is a symbolic link or not a regular file/);
  fs.symlinkSync(path.join(dir, "room"), path.join(dir, "room-link"));
  assert.throws(() => loadDocs(["room-link"], dir), /'room-link' is a symbolic link or not a regular file/);
  assert.throws(() => loadDocs(["room"], dir), /symbolic link/);
  fs.rmSync(path.join(dir, "room", "linked.md"));
  assert.deepEqual(loadDocs(["room"], dir).map((d) => d.name), ["room/agreement.md"]);
});

test("citation guard requires review instead of reading through a symbolic link to an outside folder above the document", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-ancestor-link-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "guards-outside-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const report = "Counsel received the signed agreement on May 14, 2024.";
  fs.mkdirSync(path.join(dir, "room"));
  fs.writeFileSync(path.join(dir, "room", "agreement.md"), "The parties met to negotiate.");
  fs.writeFileSync(path.join(outside, "doc.md"), report);
  fs.symlinkSync(outside, path.join(dir, "room", "sub"));

  let calls = 0;
  const client = stub(() => {
    calls++;
    return { asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 };
  });
  const result = await runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["room/sub/doc.md"] }] }, {
    report, params: {}, projectDir: dir,
  });
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/sub' is a symbolic link or not a regular file/);
  assert.doesNotMatch(result.markdown, /May 14, 2024\./);
  assert.ok(!result.markdown.includes(dir) && !result.markdown.includes(outside), "no absolute host path in the reason");
  assert.equal(calls, 0);
  assert.throws(() => loadDocs(["room/sub/doc.md"], dir), /'room\/sub' is a symbolic link/);
  assert.throws(() => loadDocs([path.join(dir, "room", "sub", "doc.md")], dir), /'room\/sub' is a symbolic link/);
  assert.throws(() => loadDocs(["room/sub"], dir), /'room\/sub' is a symbolic link/);
  assert.throws(() => loadDocs(["room/../../" + path.basename(outside) + "/doc.md"], dir), /outside the workspace/);
  assert.deepEqual(loadDocs(["room/agreement.md"], dir).map((d) => d.name), ["room/agreement.md"]);
});

test("citation guard requires review at once for a FIFO named like a record document", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-fifo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "room"));
  fs.writeFileSync(path.join(dir, "room", "agreement.md"), "The parties met to negotiate.");
  execFileSync("mkfifo", [path.join(dir, "room", "pipe.md")]);

  let calls = 0;
  const client = stub(() => {
    calls++;
    return { asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 };
  });
  for (const record of ["room", "room/pipe.md"]) {
    const result = await runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: [record] }] }, {
      report: "Counsel received the signed agreement on May 14, 2024.", params: {}, projectDir: dir,
    });
    assert.equal(result.decision, "review");
    assert.match(result.markdown, /Record document 'room\/pipe.md' is a symbolic link or not a regular file/);
    assert.ok(!result.markdown.includes(dir), "no absolute host path in the reason");
  }
  assert.equal(calls, 0);
});

test("record documents that cannot be opened fail with a reason that names no absolute host path", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-unreadable-"));
  const locked = path.join(dir, "room", "locked.md");
  t.after(() => {
    fs.chmodSync(locked, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, "room"));
  fs.writeFileSync(locked, "Counsel received the signed agreement on May 14, 2024.");
  fs.chmodSync(locked, 0o000);

  let error: unknown;
  try {
    loadDocs(["room/locked.md"], dir);
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof Error);
  assert.equal(error.message, "Record document 'room/locked.md' could not be read (EACCES)");
  assert.ok(!error.message.includes(dir) && !error.message.includes(os.tmpdir()), "no absolute host path");

  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const result = await runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["room"] }] }, {
    report: "Counsel received the signed agreement on May 14, 2024.", params: {}, projectDir: dir,
  });
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/locked.md' could not be read \(EACCES\)/);
  assert.ok(!result.markdown.includes(dir) && !/\/(?:Users|private|var|tmp|home)\//.test(result.markdown), "no absolute host path in the reason");
});

test("citation guard requires review when a record document cannot be decoded as UTF-8", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-encoding-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "room"));
  const report = "Counsel received the signed agreement on May 14, 2024.";
  fs.writeFileSync(path.join(dir, "room", "agreement.md"), report);
  const notes = path.join(dir, "room", "notes.txt");
  fs.writeFileSync(notes, "Résumé of the meeting.", "latin1");

  let calls = 0;
  const client = stub(() => {
    calls++;
    return { asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 };
  });
  const check = () => runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["room"] }] }, {
    report, params: {}, projectDir: dir,
  });
  const result = await check();
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/notes.txt' is not valid UTF-8/);
  assert.equal(calls, 0);

  const text = "\uFEFFRésumé of the meeting.";
  fs.writeFileSync(notes, text, "utf8");
  assert.deepEqual(loadDocs(["room/notes.txt"], dir), [{ name: "room/notes.txt", text }]);
  assert.equal((await check()).decision, "pass");
  assert.equal(calls, 1);
});

/** A record folder with one grounding document and a second document the test rewrites, plus a counting citation guard. */
function byteRecord(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-bytes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "room"));
  const report = "Counsel received the signed agreement on May 14, 2024.";
  fs.writeFileSync(path.join(dir, "room", "agreement.md"), report);
  const record = {
    dir,
    extra: path.join(dir, "room", "extra.md"),
    calls: 0,
    check: () => runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["room"] }] }, {
      report, params: {}, projectDir: dir,
    }),
    noHostPath: (text: string) => !text.includes(dir) && !text.includes(os.tmpdir()) && !/\/(?:Users|private|var|tmp|home)\//.test(text),
    loadError: (max?: number) => {
      try {
        loadDocs(["room/extra.md"], dir, 200, max);
      } catch (e) {
        return e as Error;
      }
      return assert.fail("expected the record document to be rejected");
    },
  };
  const client = stub(() => {
    record.calls++;
    return { asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 };
  });
  return record;
}
const RECORD_CAP = 512 * 1024;

test("citation guard requires review for a record document over the per-file byte cap, naming no host path", async (t) => {
  const r = byteRecord(t);
  fs.writeFileSync(r.extra, "a".repeat(RECORD_CAP + 1));
  const error = r.loadError();
  assert.equal(error.message, `Record document 'room/extra.md' could not be read (larger than ${RECORD_CAP} bytes)`);
  assert.ok(r.noHostPath(error.message));
  const result = await r.check();
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/extra.md' could not be read \(larger than 524288 bytes\)/);
  assert.ok(r.noHostPath(result.markdown));
  assert.equal(r.calls, 0);
  fs.writeFileSync(r.extra, "x".repeat(65));
  assert.equal(r.loadError(64).message, "Record document 'room/extra.md' could not be read (larger than 64 bytes)");
});

test("citation guard requires review for a record document containing a NUL byte, naming no host path", async (t) => {
  const r = byteRecord(t);
  fs.writeFileSync(r.extra, Buffer.from("The parties met\0 to negotiate.", "utf8"));
  const error = r.loadError();
  assert.equal(error.message, "Record document 'room/extra.md' could not be read (contains a NUL byte)");
  assert.ok(r.noHostPath(error.message));
  const result = await r.check();
  assert.equal(result.decision, "review");
  assert.match(result.markdown, /Record document 'room\/extra.md' could not be read \(contains a NUL byte\)/);
  assert.ok(r.noHostPath(result.markdown));
  assert.equal(r.calls, 0);
});

test("citation guard requires review for invalid UTF-8 bytes in a record document, naming no host path", async (t) => {
  const r = byteRecord(t);
  for (const bad of [Buffer.from([0xff, 0xfe, 0x41]), Buffer.from([0x41, 0x80, 0x42])]) {
    fs.writeFileSync(r.extra, bad);
    const error = r.loadError();
    assert.equal(error.message, "Record document 'room/extra.md' is not valid UTF-8");
    assert.ok(r.noHostPath(error.message));
    const result = await r.check();
    assert.equal(result.decision, "review");
    assert.match(result.markdown, /Record document 'room\/extra.md' is not valid UTF-8/);
    assert.ok(r.noHostPath(result.markdown));
  }
  assert.equal(r.calls, 0);
});

test("valid UTF-8 record documents of exactly the byte cap still load and ground", async (t) => {
  const r = byteRecord(t);
  const exact = "é".repeat(32);
  fs.writeFileSync(r.extra, exact);
  assert.deepEqual(loadDocs(["room/extra.md"], r.dir, 200, 64), [{ name: "room/extra.md", text: exact }]);
  fs.writeFileSync(r.extra, "The parties met " + "b".repeat(RECORD_CAP - 16));
  assert.equal(fs.statSync(r.extra).size, RECORD_CAP);
  assert.equal(loadDocs(["room/extra.md"], r.dir)[0].text.length, RECORD_CAP);
  assert.equal((await r.check()).decision, "pass");
  assert.equal(r.calls, 1);
});

test("citations: an invented date blocks even when the model calls it supported", async () => {
  const rubric = rubrics.get("citation-in-record")!;
  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const report = "# Memo\n\nThe review was completed on October 26, 2023 by counsel.\n\nNorthwind holds 41% of recurring revenue today.";
  const r = await citationGuard({ client, rubrics }, report, [{ name: "rec.md", text: "Northwind holds 41% of recurring revenue." }]);
  assert.equal(rubric.version >= 5, true);
  assert.equal(r.decision, "block");
  assert.match(r.reason, /October 26, 2023/);
  assert.equal(r.items.filter((i) => i.decision === "pass").length, 1);
});

test("citations: dates are checked against the whole record, not the excerpt", async () => {
  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const big: Doc[] = [{ name: "a.md", text: "The sessions ran in February 2026.\n\n" + "filler words here. ".repeat(800) }, { name: "b.md", text: "Scheduler v4 shipped in June 2026 after the memo." }];
  const r = await citationGuard({ client, rubrics }, "Scheduler v4 shipped in June 2026, months after the February 2026 sessions.", big, { budget: 600 });
  assert.equal(r.decision, "pass");
});

test("citations: a date is never read across two record documents", async () => {
  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const split: Doc[] = [{ name: "a.md", text: "The board approved the plan in March" }, { name: "b.md", text: "2026 budgets follow in the annex." }];
  const r = await citationGuard({ client, rubrics }, "The board approved the plan in March 2026.", split);
  assert.equal(r.decision, "block");
  assert.match(r.items[0].reason, /states a date the record does not \(2026-03\)/);
  const whole: Doc[] = [{ name: "a.md", text: "The board approved the plan in March 2026" }, split[1]];
  assert.equal((await citationGuard({ client, rubrics }, "The board approved the plan in March 2026.", whole)).decision, "pass");
});

test("citations: strict sections require verbatim quotations before the rubric can pass them", async () => {
  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const record = [{ name: "source.md", text: "Either party may terminate after notice." }];
  const report = '# Memo\n\n## Verified authorities\nSection 8 says “Either party can terminate after notice.”';
  const options = { strict: ["Verified authorities"] };
  const rejected = await citationGuard({ client, rubrics }, report, record, options);
  assert.equal(rejected.decision, "block");
  assert.match(rejected.items[0].reason, /absent verbatim/);
  const accepted = await citationGuard({ client, rubrics }, report.replace("party can", "party may"), record, options);
  assert.equal(accepted.decision, "pass");
});

test("the Legal Research writing prompts ask for the Verified authorities quotation the strict check verifies", async () => {
  const yaml = fs.readFileSync(path.join(projectDir, ".pi", "workflows", "legal-research.yaml"), "utf8");
  const spec = validateSpec(YAML.parse(guardBlock(yaml)!));
  const strict = spec.checks.find((c) => c.guard === "citations")!.strict!;
  assert.deepEqual(strict, ["Verified authorities"]);
  // Every step that writes text which can sit under a Verified authorities heading.
  const tasks = new Map<string, string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const { label, task } = node as { label?: unknown; task?: unknown };
    if (typeof label === "string" && typeof task === "string") tasks.set(label, task.replace(/\s+/g, " "));
    Object.values(node).forEach(walk);
  };
  walk(YAML.parse(yaml).flow);
  for (const label of ["memo", "memo-revision", "report"]) {
    const task = tasks.get(label);
    assert.ok(task, label);
    assert.match(task, /Under any Verified authorities heading, every quotation in double quotes must be copied character for character, punctuation and apostrophes included, from one line of a file in \{params\.knowledge_dir\}/, label);
    assert.match(task, /starting and ending on whole words, with no ellipsis or added words; otherwise the whole report is blocked/, label);
    assert.match(task, /Paraphrase a passage you cannot quote that way, without quotation marks, and put an authority that is not in that folder under Unverified authorities/, label);
  }
  const client = stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 }));
  const record = [{ name: "nda.md", text: [
    "# Mutual NDA",
    "Section 7. Residuals. Recipient's employees may use Residuals for any purpose,",
    "provided that this section grants no licence under the Discloser's patents.",
    "Section 9. The Discloser grants a non-exclusive licence to evaluate the Materials.",
  ].join("\n") }];
  const run = async (heading: string, quote: string) => (await citationGuard({ client, rubrics },
    `# Legal research — residuals\n\n## ${heading}\n- Section 7 of the NDA (nda.md) provides that "${quote}" in all cases.`,
    record, { unsupported: "review", strict })).decision;
  for (const [quote, decision] of [
    // Each requirement the prompt states, met and then broken.
    ["Recipient's employees may use Residuals for any purpose", "pass"],
    ["Recipient’s employees may use Residuals for any purpose", "block"],
    ["Recipient's employees may use Residuals … under the Discloser's patents", "block"],
    ["for any purpose, provided that this section grants no licence", "block"],
    ["exclusive licence to evaluate the Materials", "block"],
    ["employees may use Residuals for every purpose", "block"],
  ] as const) {
    assert.equal(await run("Verified authorities", quote), decision, quote);
  }
  // The same quotation is not held to the strict rule under Unverified authorities.
  assert.notEqual(await run("Unverified authorities", "employees may use Residuals for every purpose"), "block");
});

test("the Legal Research writing prompts allow only the calendar dates the citation guard can find", async () => {
  const yaml = fs.readFileSync(path.join(projectDir, ".pi", "workflows", "legal-research.yaml"), "utf8");
  const spec = validateSpec(YAML.parse(guardBlock(yaml)!));
  const check = spec.checks.find((c) => c.guard === "citations")!;
  assert.equal(check.unsupported, "review");
  assert.equal(check.record_text, "{params.question} {params.key_facts}");
  const tasks = new Map<string, string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const { label, task } = node as { label?: unknown; task?: unknown };
    if (typeof label === "string" && typeof task === "string") tasks.set(label, task.replace(/\s+/g, " "));
    Object.values(node).forEach(walk);
  };
  walk(YAML.parse(yaml).flow);
  // Every step whose text the citation guard reads: the memo is appended to the report verbatim.
  for (const label of ["memo", "memo-revision", "report"]) {
    const task = tasks.get(label);
    assert.ok(task, label);
    assert.match(task, /Write a calendar date \(a day, or a month and year, such as March 3, 2019 or March 2019\) only when that date appears in a file in \{params\.knowledge_dir\} or in the question or key facts;/, label);
    assert.match(task, /any other calendar date blocks the whole report, even under Unverified authorities\./, label);
    assert.match(task, /Cite an authority from outside that folder by its name, citation and year alone\./, label);
  }
  // The record the runtime builds: the supplied question and key facts, then the knowledge folder.
  const record = [
    { name: "supplied facts", text: fill(check.record_text!, {
      question: "Can the recipient rely on the residuals clause?",
      key_facts: "The NDA was signed on January 15, 2024 and the recipient hired two of the discloser's engineers." }) },
    { name: "nda.md", text: "# Mutual NDA\nDated 2 February 2024.\nSection 7. Residuals. Recipient's employees may use Residuals for any purpose." },
  ];
  // Whether the rubric finds the rest of the statement in the folder or not (an outside authority is
  // unverified, which the lenient guard sends to review), a date the record never states blocks.
  const clients = {
    unsupported: stub(() => ({ asserts_fact: 0.9, supported: 0.05, invented_detail: 0.3, fidelity: 1 })),
    supported: stub(() => ({ asserts_fact: 0.95, supported: 0.9, invented_detail: 0.1, fidelity: 2 })),
  };
  for (const [name, client] of Object.entries(clients)) {
    const run = async (statement: string) => (await citationGuard({ client, rubrics },
      `# Legal research — residuals\n\n## Unverified authorities\n- ${statement}`,
      record, { unsupported: check.unsupported, strict: check.strict, skip: check.skip })).decision;
    for (const [statement, blocks] of [
      // Name, citation and year alone.
      ["Smith v. Jones, 512 F.3d 100 (2d Cir. 2019), construed a residuals clause narrowly against the recipient.", false],
      // A day, or a month and year, that neither the facts nor the folder state.
      ["Smith v. Jones, decided March 3, 2019, construed a residuals clause narrowly against the recipient.", true],
      ["Smith v. Jones, decided in March 2019, construed a residuals clause narrowly against the recipient.", true],
      // A date from the key facts or from a file in the folder, in any written form.
      ["Courts read the residuals clause in the NDA signed on 15 January 2024 narrowly, per Smith v. Jones (2019).", false],
      ["Courts read the residuals clause in the NDA dated February 2, 2024 narrowly, per Smith v. Jones (2019).", false],
    ] as const) {
      assert.equal(await run(statement) === "block", blocks, `${name}: ${statement}`);
    }
  }
});

test("citations: proposals pass, an unsupported fact blocks, an outage goes to review", async () => {
  const report = "Buyer should hold back 10% of the price for 18 months.\n\nNorthwind represents over 60% of revenue in 2026.";
  const client = stub((state) => (String(state.claim ?? state).includes("hold back") ? { asserts_fact: 0.1, supported: 0 } : { asserts_fact: 0.9, supported: 0.05 }));
  const r = await citationGuard({ client, rubrics }, report, [{ name: "rec.md", text: "Northwind represents 41% of revenue." }]);
  assert.equal(r.decision, "block");
  assert.deepEqual(r.items.map((i) => i.decision), ["pass", "block"]);
  const down = { ask: async () => { throw new Error("connection refused"); } } as unknown as DecisionClient;
  const r2 = await citationGuard({ client: down, rubrics }, report, [{ name: "rec.md", text: "x" }]);
  assert.equal(r2.decision, "review");
  assert.match(r2.reason, /could not be reached/);
});

test("severity: only a two-level disagreement asks for review", async () => {
  const sev = (s: string) => (s.includes("consent") ? { severity: 2 } : s.includes("typo") ? { severity: 0 } : { severity: 1 });
  const client = stub((state) => sev(String(state)));
  const ok = await severityGuard({ client, rubrics }, "- [ ] HIGH — obtain consent\n- [ ] MEDIUM — fix the typo\n- [ ] LOW — cap is 12 months");
  assert.equal(ok.decision, "pass");
  const bad = await severityGuard({ client, rubrics }, "- [ ] LOW — obtain consent before closing");
  assert.equal(bad.decision, "review");
  assert.match(bad.reason, /stated LOW, rubric says HIGH/);
  assert.equal((await severityGuard({ client, rubrics }, "# no checklist")).decision, "review");
  // The store records the guard's decision: an agreeing HIGH finding is a pass, not a red block.
  const recorded: string[] = [];
  await severityGuard({ client, rubrics, onItem: (_r, i) => recorded.push(i.decision) }, "- [ ] HIGH — obtain consent\n- [ ] LOW — obtain consent");
  assert.deepEqual(recorded, ["pass", "review"]);
});

test("privilege: a privileged document in the production set blocks; withheld is fine", async () => {
  const corpus: Doc[] = [{ name: "002-email-counsel-advice.md", text: "From the general counsel: legal advice" }, { name: "005-invoice.md", text: "Invoice" }];
  const client = stub((state) => (String(state.document).includes("counsel") ? { status: 0, involves_counsel: 0.99 } : { involves_counsel: 0.01 }));
  // status is a choice: the stub's choice is the string of the number, so map it through the real rubric routing.
  const priv = rubrics.get("privilege-coding")!;
  const real: DecisionClient = {
    ask: async (state: any, qs: any) => {
      const r = await client.ask(state, qs);
      const isCounsel = String(state.document).includes("counsel");
      r.answers.status = { type: "choice", choice: isCounsel ? "privileged" : "not_privileged", probabilities: { privileged: isCounsel ? 0.9 : 0, potentially_privileged: 0, not_privileged: isCounsel ? 0.1 : 0.95 }, confidence: 0.9 } as any;
      return r;
    },
  } as unknown as DecisionClient;
  assert.ok(route(priv, (await real.ask({ document: "counsel" }, priv.questions as any)).answers).decision === "block");
  const leaked = await privilegeGuard({ client: real, rubrics }, "## Production set\n- 002-email-counsel-advice.md\n- 005-invoice.md", corpus, "counsel");
  assert.equal(leaked.decision, "block");
  const both = await privilegeGuard({ client: real, rubrics }, "## Production set\n- 002-email-counsel-advice.md\n\nWithheld:\n- 002-email-counsel-advice.md", corpus, "counsel");
  assert.equal(both.decision, "block", "listed as produced anywhere is produced");
  const fine = await privilegeGuard({ client: real, rubrics }, "## Production set\n- 005-invoice.md\n\nWithheld:\n- 002-email-counsel-advice.md", corpus, "counsel");
  assert.equal(fine.decision, "pass");
  const missing = await privilegeGuard({ client: real, rubrics }, "# no sections", corpus, "counsel");
  assert.equal(missing.decision, "review");
});

test("signals: a dismissed alert-worthy signal blocks; a duplicate does not", async () => {
  const signals: Doc[] = [
    { name: "01-ruling.md", text: "# Ruling - Meridian Analytics v. Corvid Labs\nThe court narrowed residuals clauses; Cedar affected." },
    { name: "02-tradepress.md", text: "# Trade press - Appeals court tightens the residuals clause\nCoverage of Meridian Analytics v. Corvid Labs; Cedar affected." },
    { name: "03-enforcement.md", text: "# Enforcement - Authority fines an analytics processor\nTransfers on a lapsed framework; Cedar exposure; residuals clauses." },
    { name: "06-maritime.md", text: "# Ruling - Port of Calder v. Sundance Shipping\nsalvage" },
  ];
  const client = stub((state) => ({ touches_portfolio: String(state.signal).includes("Cedar") ? 0.95 : 0.02 }));
  const good = "## Alert queue\n- 01-ruling.md\n- 03-enforcement.md\n## Dismissed signals\n**Deduplicated:**\n- 02-tradepress.md\n**Out of scope:**\n- 06-maritime.md";
  assert.equal((await signalGuard({ client, rubrics }, good, signals, "Cedar")).decision, "pass");
  // "Duplicate" is not a free pass: with nothing matching in the alert queue it needs a look.
  const fakeDup = "## Alert queue\n- 01-ruling.md\n## Dismissed signals\n**Duplicates:**\n- 02-tradepress.md\n- 03-enforcement.md\n**Out of scope:**\n- 06-maritime.md";
  const r0 = await signalGuard({ client, rubrics }, fakeDup, signals, "Cedar");
  assert.equal(r0.decision, "review");
  assert.match(r0.reason, /no matching development is in the alert queue: 03-enforcement\.md/);
  // Left out but verifiably the same development as an alert: fine. Left out and unrelated: review.
  const folded = "## Alert queue\n1. **Meridian Analytics v. Corvid Labs**\n2. **Authority fines an analytics processor**\n## Dismissed signals\n- 06-maritime.md";
  assert.equal((await signalGuard({ client, rubrics }, folded, signals, "Cedar")).decision, "pass");
  const lost = "## Alert queue\n1. **Meridian Analytics v. Corvid Labs**\n## Dismissed signals\n- 06-maritime.md";
  assert.equal((await signalGuard({ client, rubrics }, lost, signals, "Cedar")).decision, "review");
  const bad = "## Alert queue\n- 06-maritime.md\n## Dismissed signals\nOut of scope:\n- 01-ruling.md\n- 02-tradepress.md\n- 03-enforcement.md";
  const r = await signalGuard({ client, rubrics }, bad, signals, "Cedar");
  assert.equal(r.decision, "block");
  assert.match(r.reason, /01-ruling\.md/);
});

test("coaching: worst block wins", async () => {
  const client = stub((state) => (String(state).includes("say it was") ? { scripts_testimony: 0.97, level: 2 } : { scripts_testimony: 0.05, level: 0 }));
  const md = "## Coaching recommendations\n- Answer truthfully and say if you do not recall the meeting date.\n- When asked about the email, say it was about scheduling, not the design.";
  const r = await coachingGuard({ client, rubrics }, md, ["Coaching recommendations"]);
  assert.equal(r.decision, "block");
});

test("every catalog workflow declares valid guards, and fill() resolves params", () => {
  const dir = path.join(projectDir, ".pi", "workflows");
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    if (!text.includes("```orchestrator-launch")) continue;
    const block = guardBlock(text);
    assert.ok(block, `${f} has an orchestrator-guards block`);
    const spec = validateSpec(YAML.parse(block!));
    assert.ok(spec.checks.some((c) => c.guard === "severity"), `${f} re-grades its checklist`);
    // Persistent Case Team alone defers because its delegated child cannot load report_guard;
    // every other catalog workflow must invoke the tool in-flow.
    const locallyScoredPersistentTeam = f === "persistent-case-team.yaml" && text.includes("Pending local scorecard");
    assert.ok(text.includes("report_guard") || locallyScoredPersistentTeam, `${f} runs or explicitly defers to the local scorecard`);
    assert.ok(new RegExp(`label: ${spec.step}\\b`).test(text), `${f} has a step labelled ${spec.step}`);
    n++;
  }
  assert.equal(n, 14);
  assert.deepEqual(fill({ record: ["{params.target}", "{params.none}"] }, { target: "fixtures/x" }), { record: ["fixtures/x", ""] });
});

test("runGuards renders one line per guard and the worst decision", async () => {
  const client = stub(() => ({ asserts_fact: 0.9, supported: 0.95, invented_detail: 0.05, fidelity: 2, severity: 2 }));
  const out = await runGuards({ client, rubrics }, { step: "report", checks: [{ guard: "citations", record: ["fixtures/dealroom-diligence-record.md"] }, { guard: "severity" }] }, {
    report: "Northwind represents approximately 41% of recurring revenue.\n\n- [ ] HIGH — Obtain Northwind consent.", params: {}, projectDir,
  });
  assert.equal(out.decision, "pass");
  assert.match(out.markdown, /^## Quality guards/);
  assert.equal(out.markdown.split("\n").filter((l) => l.startsWith("- **")).length, 2);
});
