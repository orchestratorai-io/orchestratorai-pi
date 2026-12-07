import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { approvedEndpoint } from "../follow-up-endpoint.ts";
import { DatabaseSync } from "node:sqlite";
import { RunStore } from "../store.ts";
import { INSTRUCTIONS, parseTopics, runFollowUp } from "../follow-up.ts";
import { groundFindings, MAX_QUOTE_LENGTH, prepareSearch } from "../follow-up-report.ts";
import { MIN_QUOTE_WORDS } from "../guards.ts";
import {
  readQuantities, spelledNumber, spelledQuantities, termMismatch, unsupportedNumbers, unsupportedTerms,
} from "../quantities.ts";

const QUOTE = "Either party may terminate upon a change of control.";
const SOURCE = `# Synthetic MSA\r\n\r\n## Section 8 · Assignment\r\n${QUOTE}\r\n`;
const TOPICS = ["Change-of-control termination", "IP indemnity"];
const MODEL = { provider: "ollama", id: "synthetic-chat", api: "openai-completions", baseUrl: "http://127.0.0.1/v1" };
const BASE = "# Final report\n\nOriginal report.\n";
const GATE_BASE = "# Draft\n\nAttorney gate draft.\n";

type ReviewContext = Parameters<typeof runFollowUp>[2];

function fixture(t: TestContext, { gate = false, workflow = "contract-review", params = { target: "matter" }, seed }: {
  gate?: boolean; workflow?: string; params?: Record<string, string>; seed?: (root: string) => void;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-follow-up-"));
  fs.mkdirSync(path.join(root, "matter"));
  fs.writeFileSync(path.join(root, "matter", "agreement.md"), SOURCE);
  fs.writeFileSync(path.join(root, "unrelated.txt"), "Unrelated matter. IP indemnification is excluded from the cap.");
  seed?.(root);
  const db = new RunStore(root);
  const sql = new DatabaseSync(db.path);
  t.after(() => {
    sql.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  db.createRun({ id: "run", workflow, title: "Synthetic contract", params, ownerPid: process.pid });
  db.markStarted("run", "workflow-run", process.pid);
  if (gate) {
    db.createCheckpoint({ id: "gate", runId: "run", kind: "gate", title: "Review draft", summaryMarkdown: GATE_BASE });
  } else {
    db.finishRun("run", { status: "completed", resultMarkdown: BASE }, { checkpointId: "final" });
  }
  return {
    root, db, sql,
    request: { runId: "run", requestId: randomUUID(), topics: TOPICS, stage: gate ? "gate" : "completed" },
    revisions: () => sql.prepare("SELECT * FROM report_revisions ORDER BY version").all() as {
      version: number; stage: string; markdown: string; pass_json: string | null;
    }[],
  };
}

function fake(t: TestContext, review?: (input: any, answers: any[]) => unknown | Promise<unknown>): ReviewContext {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(payload.model, MODEL.id);
    assert.equal(payload.stream, false);
    assert.equal(payload.messages.length, 2);
    assert.ok(!("tools" in payload));
    const input = JSON.parse(payload.messages[1].content);
    const passageId = input.passages.find(({ text }: { text: string }) => text.includes(QUOTE))?.id;
    const answers = input.questions.map(({ number }: { number: number }) => number === 1 && passageId ? {
      number, status: "found", quotes: [{ passage_id: passageId, text: QUOTE }],
      analysis: "A control transaction may trigger a termination right.",
      suggested_action: "Consider requiring notice before exercise.", severity: "HIGH",
    } : {
      number, status: "not_found_in_record", quotes: [],
      analysis: "Discard unsupported model commentary.", suggested_action: "", severity: "INFO",
    });
    const data = review ? await review(input, answers) : { answers };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }] }));
  });
  let listening: Promise<unknown> | undefined;
  t.after(() => { server.close(); server.closeAllConnections(); });
  return {
    model: MODEL,
    modelRegistry: {
      async getApiKeyAndHeaders(model) {
        assert.deepEqual(model, MODEL);
        if (!listening) {
          listening = once(server, "listening");
          server.listen(0, "127.0.0.1");
        }
        await listening;
        const address = server.address();
        assert.ok(address && typeof address === "object");
        return { ok: true, baseUrl: `http://127.0.0.1:${address.port}/v1` };
      },
    },
  };
}

test("parses one to five free-text or bulleted topics and preserves internal spaces", () => {
  assert.deepEqual(parseTopics("1. First  topic\r\n\r\n• Second topic\n- Third topic"), ["First  topic", "Second topic", "Third topic"]);
  assert.deepEqual(parseTopics("one\ntwo\nthree\nfour\nfive"), ["one", "two", "three", "four", "five"]);
  for (const invalid of [" ", "a\nb\nc\nd\ne\nf", ["x".repeat(601)], ["a\nb"], "a\0b", [1]]) {
    assert.throws(() => parseTopics(invalid), /one to five topics/);
  }
});

test("follow-up quotes use the source heading outside fenced exhibits", () => {
  const source = {
    document: "agreement.md", state: "searched" as const,
    text: [
      "# Synthetic agreement", "", "## Section 8 · Assignment", "",
      "~~~~text", "### Embedded exhibit label", "~~~", "## Another exhibit line", "~~~~", "", QUOTE,
    ].join("\r\n"),
  };
  const { questions } = prepareSearch(TOPICS.slice(0, 1), [source]);
  const [finding] = groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: [{ passage_id: 1, text: QUOTE }],
    analysis: "A control transaction may trigger a termination right.",
    suggested_action: "Consider requiring notice before exercise.", severity: "HIGH",
  }] }, [source]);
  const start = source.text.indexOf(QUOTE);
  assert.equal(finding.status, "found");
  assert.deepEqual(finding.verbatim_quotes, [{
    document: source.document, location: "Section 8 · Assignment · line 11",
    start, end: start + QUOTE.length, text: QUOTE,
  }]);
});

test("follow-up requires the quote to identify one occurrence in the cited passage", () => {
  const draftQuote = QUOTE + " Draft only.";
  const source = {
    document: "agreement.md", state: "searched" as const,
    text: [
      "## Negotiation notes", QUOTE, "## Draft clause", draftQuote, "",
      "Filler paragraph. ".repeat(100), "", "## Executed assignment clause", QUOTE,
    ].join("\n"),
  };
  const { questions, input } = prepareSearch(TOPICS.slice(0, 1), [source]);
  const executed = input.passages.find(({ text }) => text.includes("## Executed assignment clause"));
  assert.ok(executed);
  const answer = {
    number: 1, status: "found", quotes: [{ passage_id: 1, text: QUOTE }],
    analysis: "A control transaction may trigger a termination right.",
    suggested_action: "Consider requiring notice before exercise.", severity: "HIGH",
  };
  const [ambiguous] = groundFindings(questions, { answers: [answer] }, [source]);
  assert.equal(ambiguous.status, "partial");
  assert.deepEqual(ambiguous.verbatim_quotes, []);

  const [withContext] = groundFindings(questions, { answers: [{
    ...answer, quotes: [{ passage_id: 1, text: draftQuote }],
  }] }, [source]);
  const draftStart = source.text.indexOf(draftQuote);
  assert.equal(withContext.status, "found");
  assert.deepEqual(withContext.verbatim_quotes, [{
    document: source.document, location: "Draft clause · line 4",
    start: draftStart, end: draftStart + draftQuote.length, text: draftQuote,
  }]);

  const [resolved] = groundFindings(questions, { answers: [{
    ...answer, quotes: [{ passage_id: executed.id, text: QUOTE }],
  }] }, [source]);
  const start = source.text.lastIndexOf(QUOTE);
  assert.equal(resolved.status, "found");
  assert.deepEqual(resolved.verbatim_quotes, [{
    document: source.document, location: "Executed assignment clause · line 9",
    start, end: start + QUOTE.length, text: QUOTE,
  }]);
});

test("follow-up quotes must start and end on whole words of the passage", () => {
  const clause = "Neither party may terminate upon a change of control without consent, which shall not be unreasonably withheld.";
  const source = { document: "agreement.md", state: "searched" as const, text: `## Section 8 · Assignment\n${clause}\n` };
  const { questions } = prepareSearch(TOPICS.slice(0, 1), [source]);
  const answer = (text: string) => groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: [{ passage_id: 1, text }],
    analysis: "A control transaction may trigger a termination right.",
    suggested_action: "Consider requiring notice before exercise.", severity: "HIGH",
  }] }, [source])[0];
  // "either party may terminate" is inside "Neither party may terminate": the opposite term.
  // "e unreasonably withheld" starts inside "be": a fragment of the consent standard.
  for (const fragment of ["ither party may terminate upon a change of control", "e unreasonably withheld."]) {
    assert.ok(clause.includes(fragment), fragment);
    const finding = answer(fragment);
    assert.equal(finding.status, "partial", fragment);
    assert.deepEqual(finding.verbatim_quotes, [], fragment);
  }
  const whole = answer("Neither party may terminate upon a change of control");
  assert.equal(whole.status, "found");
  assert.equal(whole.verbatim_quotes[0].start, source.text.indexOf("Neither"));
});

test("follow-up quotes keep a number's sign and leading decimal point", () => {
  const clause = "On a change of control the price is reduced by -$10M and interest accrues at \u22125% per annum.";
  const source = { document: "agreement.md", state: "searched" as const, text: `## Section 8 · Assignment\n${clause}\n` };
  const { questions } = prepareSearch(TOPICS.slice(0, 1), [source]);
  const answer = (text: string) => groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: [{ passage_id: 1, text }],
    analysis: "A control transaction changes the price.",
    suggested_action: "Confirm the adjustment.", severity: "HIGH",
  }] }, [source])[0];
  for (const fragment of ["$10M and interest accrues", "5% per annum."]) {
    assert.ok(clause.includes(fragment), fragment);
    const finding = answer(fragment);
    assert.equal(finding.status, "partial", fragment);
    assert.deepEqual(finding.verbatim_quotes, [], fragment);
  }
  for (const whole of ["-$10M and interest accrues", "\u22125% per annum."]) {
    const finding = answer(whole);
    assert.equal(finding.status, "found", whole);
    assert.equal(finding.verbatim_quotes[0].start, source.text.indexOf(whole), whole);
  }
});

test("the follow-up instructions state each rule a quote and its analysis are held to", () => {
  const numberWords = ["zero", "one", "two", "three", "four", "five"];
  const rules = INSTRUCTIONS.replace(/\s+/g, " ");
  assert.doesNotMatch(rules, /short exact/, "a quote short enough to follow the old prompt can hold the topic");
  assert.match(rules, new RegExp(`at least ${numberWords[MIN_QUOTE_WORDS]} whole words and at most ${MAX_QUOTE_LENGTH} characters`));
  assert.match(rules, /starting and ending on whole words, never part of a longer word or number/);
  assert.match(rules, /appear only once in that passage/);
  assert.match(rules, /A quote that breaks any of these holds the whole topic for attorney review/);
  assert.match(rules, /state a date, number, period or rate only when one of your quotes states it/);
  assert.match(rules, /double quotation marks only when they are copied from one of your quotes/);

  const clause = "On a change of control the Buyer shall pay $2,500,000 within thirty (30) days.";
  const later = "Notice was given on 14 May 2024 under the separate side letter.";
  const keep = "the Buyer shall pay $2,500,000 within thirty (30) days";
  const longLine = Array.from({ length: 24 }, (_, i) => `Instalment ${i + 1} is paid in cleared funds.`).join(" ");
  assert.ok(longLine.length > MAX_QUOTE_LENGTH);
  const source = { document: "agreement.md", state: "searched" as const, text: `## Section 8 · Assignment\n${clause}\n${later}\n${longLine}\n` };
  const { questions, input } = prepareSearch(["Change-of-control payment"], [source]);
  assert.equal(input.passages.length, 1, "one passage holds every line quoted below");
  const run = (quotes: string[], analysis = "The Buyer pays on a change of control.") => groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: quotes.map((text) => ({ passage_id: 1, text })),
    analysis, suggested_action: "Confirm the payment mechanics.", severity: "HIGH",
  }] }, [source])[0].status;
  // Each requirement the instructions state, met and then broken alongside a quote that meets them all.
  for (const [quotes, analysis, status] of [
    [[keep], undefined, "found"],
    [[keep, "$2,500,000"], undefined, "partial"],
    [[keep, "Buyer shall"], undefined, "partial"],
    [[keep, "uyer shall pay"], undefined, "partial"],
    // Line breaks are kept as written, so a quote may run onto the next line.
    [[keep, "within thirty (30) days.\nNotice was given"], undefined, "found"],
    [[keep, "within thirty (30) days. Notice was given"], undefined, "partial"],
    [[keep, longLine], undefined, "partial"],
    [[keep, longLine.slice(0, MAX_QUOTE_LENGTH).replace(/\s+\S*$/, "")], undefined, "found"],
    [[keep], "The Buyer pays $2,500,000 within thirty days.", "found"],
    [[keep], "The Buyer pays $2,500,000 within thirty days after notice on 14 May 2024.", "partial"],
    [[keep], "The Buyer pays $3,000,000 within thirty days.", "partial"],
    [[keep], 'The Buyer "shall pay $2,500,000" on a change.', "found"],
    [[keep], 'The Buyer pays "under the separate side letter".', "partial"],
  ] as const) {
    assert.equal(run(quotes, analysis), status, `${quotes.join(" | ")} / ${analysis ?? "default analysis"}`);
  }
});

test("a follow-up date or period must be stated within one verified quote, not across two", () => {
  // Two separate passages of one synthetic record: each quote ends or starts where the
  // other picks up, so only joining the quotes would read "March 2026" or "12 months".
  const text = "## Notices\nRenewal notice is due each year in March.\nThe fee table is reset in 2026 under the pricing schedule.\n" +
    "## Survival\nClaims may be brought for a period of 12.\nMonths after closing the escrow is released to the Seller.\n";
  const source = { document: "synthetic-terms.md", state: "searched" as const, text };
  const { questions, input } = prepareSearch(["Renewal notice and claim survival"], [source]);
  assert.equal(input.passages.length, 1);
  const run = (quotes: string[], analysis: string) => groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: quotes.map((quote) => ({ passage_id: 1, text: quote })),
    analysis, suggested_action: "Confirm the notice and survival terms.", severity: "MEDIUM",
  }] }, [source])[0];
  const dateQuotes = ["notice is due each year in March", "2026 under the pricing schedule"];
  const periodQuotes = ["brought for a period of 12", "Months after closing the escrow"];
  for (const quote of [...dateQuotes, ...periodQuotes]) {
    assert.equal(run([quote], "The record addresses notice and survival.").verbatim_quotes.length, 1, quote);
  }
  // Each quote alone supports its own words, so these stay found.
  assert.equal(run(dateQuotes, "Notice is due each year in March.").status, "found");
  assert.equal(run(periodQuotes, "Claims may be brought for a period of 12.").status, "found");
  // A date or period no single quote states is held, even though the joined quotes would read it.
  const date = run(dateQuotes, "Renewal notice is due in March 2026.");
  assert.equal(date.status, "partial");
  assert.equal(date.severity, "INFO");
  const period = run(periodQuotes, "Claims survive for 12 months after closing.");
  assert.equal(period.status, "partial");
  assert.equal(period.severity, "INFO");
});

test("a partial-word repeat does not make a whole-word follow-up quote ambiguous", () => {
  const text = "## Section 4 · Licence\nThe Licensee receives an exclusive licence to use the Platform. " +
    "The Licensor keeps a non-exclusive licence to use the Platform.\n";
  const source = { document: "licence.md", state: "searched" as const, text };
  const { questions } = prepareSearch(TOPICS.slice(0, 1), [source]);
  const answer = (quote: string) => groundFindings(questions, { answers: [{
    number: 1, status: "found", quotes: [{ passage_id: 1, text: quote }],
    analysis: "The licence grant is exclusive.",
    suggested_action: "Confirm the field of use.", severity: "MEDIUM",
  }] }, [source])[0];
  const unique = answer("exclusive licence to use");
  assert.equal(unique.status, "found");
  assert.equal(unique.verbatim_quotes[0].start, text.indexOf("exclusive licence to use"));
  // Two whole-word occurrences are still ambiguous and held.
  const repeated = answer("licence to use the Platform");
  assert.equal(repeated.status, "partial");
  assert.deepEqual(repeated.verbatim_quotes, []);
});

test("spelled cardinals parse only as one well-formed number", () => {
  for (const [words, value] of [
    ["eighteen", 18], ["twenty-four", 24], ["Ninety Nine", 99], ["one hundred and eighty", 180],
    ["one hundred eighty", 180], ["hundred", 100], ["two thousand five hundred", 2500], ["zero", 0],
  ] as const) assert.equal(spelledNumber(words), value, words);
  for (const words of [
    "twenty twenty", "eighteen twelve", "twenty nineteen", "two and three", "one hundred and",
    "five hundred two hundred", "thousand thousand", "zero five", "twelve hundred", "one thousand hundred",
  ]) assert.ok(Number.isNaN(spelledNumber(words)), words);
});

test("spelled quantities count only when attached to a period or rate", () => {
  assert.deepEqual(spelledQuantities([
    "Representations survive for eighteen (18) months after Closing.",
    "Either party may terminate on thirty days’ written notice; one of the parties must cure.",
    "A Ten percent holdback and a twenty-four-month tail, paid within one hundred and eighty calendar days.",
    "Between two and three years; five% interest; seventy daysx; ten business days.",
  ].join(" ")), [18, 30, 10, 24, 180, 2, 3, 5, 10]);
});

test("words and digits that restate a quantity must agree in either order", () => {
  for (const text of [
    "Claims survive twenty-four (18) months.", "Claims survive 18 (twenty-four) months.",
    "The holdback is ten percent (15%).", "The holdback is 10% (fifteen percent).",
    "Claims survive eighteen months (24 months).", "Claims survive eighteen (18) days (18 months).",
  ]) {
    assert.ok(readQuantities(text).contradictions > 0, text);
    assert.equal(unsupportedNumbers("Claims survive 18 months; the holdback is 10%.", text), true, `evidence: ${text}`);
    assert.equal(unsupportedNumbers(text, "Claims survive 18 months; the holdback is 10%."), true, `claim: ${text}`);
  }
  for (const text of [
    "Claims survive eighteen (18) months.", "Claims survive 18 (eighteen) months.",
    "The holdback is ten percent (10%).", "The holdback is 10% (ten percent).", "thirty (30) days (the Cure Period)",
  ]) assert.equal(readQuantities(text).contradictions, 0, text);
});

test("follow-up numbers must match the quoted unit, and percent forms match each other", () => {
  assert.equal(unsupportedNumbers("Claims survive eighteen months.", "Claims survive 18 days."), true);
  assert.equal(unsupportedNumbers("Claims survive 18 months.", "Claims survive eighteen days."), true);
  assert.equal(unsupportedNumbers("The term is ten years.", "The holdback is 10%."), true);
  assert.equal(unsupportedNumbers("The holdback is 10%.", "The term is ten years."), true);
  assert.equal(unsupportedNumbers("Cure within 10 days.", "Cure within ten business days."), true);
  for (const [claim, quote] of [
    ["The holdback is 10%.", "The holdback is ten percent."],
    ["The holdback is ten percent.", "The holdback is 10%."],
    ["The holdback is ten per cent.", "The holdback is 10 percent."],
    ["The holdback is 10 %.", "The holdback is ten (10%)."],
    ["Claims survive 18 months.", "Claims survive an eighteen-month period."],
  ]) assert.equal(unsupportedNumbers(claim, quote), false, `${claim} | ${quote}`);
});

test("spelled quantities survive wrapping, NBSP, Unicode hyphens and Markdown emphasis", () => {
  for (const [text, value, unit] of [
    ["paid within one hundred\neighty days", 180, "day"],
    ["paid within one hundred\n  and eighty days", 180, "day"],
    ["survive twenty\u2010four months", 24, "month"],
    ["survive twenty\u2011four\u00a0months", 24, "month"],
    ["survive twenty\u2013four months", 24, "month"],
    ["survive **eighteen** months", 18, "month"],
    ["survive _eighteen_ months", 18, "month"],
    ["survive **eighteen (18)** months", 18, "month"],
    ["a ten-business-day cure period", 10, "business day"],
    ["a ten\u2011business\u2011day cure period", 10, "business day"],
    ["within ten business days", 10, "business day"],
    ["within ten calendar days", 10, "day"],
  ] as const) {
    assert.deepEqual(readQuantities(text).quantities.map(({ value, unit }) => ({ value, unit })), [{ value, unit }], text);
  }
  assert.equal(unsupportedNumbers("Pay within 180 days.", "Pay within one hundred\neighty days."), false);
  assert.equal(unsupportedNumbers("Pay within 80 days.", "Pay within one hundred\neighty days."), true);
  assert.equal(unsupportedNumbers("Survive 4 months.", "survive twenty\u2010four months"), true);
  assert.equal(unsupportedNumbers("Cure in 10 business days.", "a ten-business-day cure period"), false);
  assert.deepEqual(spelledQuantities("survive for one\n\neighty days"), [80], "a blank line ends the phrase");
});

test("a malformed spelled cardinal holds the finding instead of reading as a number", () => {
  assert.deepEqual(spelledQuantities("survive one thousand hundred days"), [NaN]);
  assert.equal(unsupportedNumbers("Claims survive 1,100 days.", "Claims survive one thousand hundred days."), true);
  assert.equal(unsupportedNumbers("Claims survive one thousand hundred days.", "Claims survive 1,100 days."), true);
  assert.equal(unsupportedNumbers("Claims survive 1,100 days.", "Claims survive one thousand one hundred days."), false);
});

test("spelled ranges check both bounds", () => {
  const quote = "Claims survive for twelve to eighteen months.";
  assert.deepEqual(spelledQuantities(quote), [12, 18]);
  assert.deepEqual(spelledQuantities("between two and three years; thirty or sixty days; 12\u201318 months"), [2, 3, 30, 60]);
  assert.equal(unsupportedNumbers("Claims survive at least 12 months.", quote), false);
  assert.equal(unsupportedNumbers("Claims survive up to 18 months.", quote), false);
  assert.equal(unsupportedNumbers("Claims survive 6 to 18 months.", quote), true);
  assert.equal(unsupportedNumbers("Claims survive twelve to twenty-four months.", quote), true);
  assert.equal(unsupportedNumbers("Claims survive twelve days to eighteen months.", quote), true);
  assert.equal(unsupportedNumbers("Claims survive 12-18 months.", quote), false);
});

test("digits restating unitless spelled words still count as numbers", () => {
  assert.equal(unsupportedNumbers("The cap is five (5) million dollars.", "The cap is $1 million."), true);
  assert.equal(unsupportedNumbers("The cap is $5 million.", "The cap is five (5) million dollars."), false);
  assert.equal(unsupportedNumbers("The cap is $1 million.", "The cap is five (5) million dollars."), true);
  assert.equal(unsupportedNumbers("The basket is $10,000.", "a basket of ten thousand (10,000) dollars"), false);
  assert.equal(unsupportedNumbers("A panel of 3 arbitrators.", "one (1) arbitrator"), true);
  assert.equal(unsupportedNumbers("A single (1) arbitrator.", "one (1) arbitrator"), false);
  assert.deepEqual(readQuantities("five (5) million dollars").quantities.map(({ value }) => value), [5]);
  assert.equal(readQuantities("five (5) million dollars").contradictions, 0);
  assert.ok(readQuantities("five (10) million dollars").contradictions > 0);
});

test("an em dash or horizontal bar is a clause break, not a hyphen or range", () => {
  for (const dash of ["\u2014", "\u2015"]) {
    const phase = readQuantities(`Phase one ${dash} six months`);
    assert.equal(phase.contradictions, 0);
    assert.deepEqual(phase.quantities, [{ value: 6, unit: "month", spelled: true }], dash);
    assert.deepEqual(readQuantities(`Section 1 ${dash} ten days`).quantities.map(({ value, unit }) => ({ value, unit })),
      [{ value: 1, unit: undefined }, { value: 10, unit: "day" }], dash);
    assert.deepEqual(readQuantities(`Year one ${dash} 10%`).quantities.map(({ value, unit }) => ({ value, unit })),
      [{ value: 10, unit: "percent" }], dash);
    assert.equal(unsupportedNumbers("Phase one lasts 6 months.", `Phase one ${dash} six months`), false, dash);
    assert.equal(unsupportedNumbers("Cure within 1 day.", `Section 1 ${dash} ten days`), true, dash);
    assert.equal(unsupportedNumbers("Cure within 10 days under Section 1.", `Section 1 ${dash} ten days`), false, dash);
    assert.equal(unsupportedNumbers("The rate is 10%.", `Year one ${dash} 10%`), false, dash);
  }
  assert.deepEqual(readQuantities("survive twenty\u2014four months").quantities.map(({ value, unit }) => ({ value, unit })),
    [{ value: 4, unit: "month" }], "an em dash does not join a compound");
});

test("a label followed by a parenthetical quantity is not a restatement", () => {
  for (const [text, value, unit] of [
    ["Phase 1 (six months)", 6, "month"], ["Tier 1 (ten percent)", 10, "percent"],
    ["Phase one (6 months)", 6, "month"], ["Tier one (10%)", 10, "percent"],
  ] as const) {
    const reading = readQuantities(text);
    assert.equal(reading.contradictions, 0, text);
    assert.ok(reading.quantities.some((q) => q.value === value && q.unit === unit), text);
    assert.equal(unsupportedNumbers(`The period is ${value}${unit === "percent" ? "%" : " months"}.`, text), false, text);
  }
  for (const text of ["Claims survive twenty-four (18) months.", "Claims survive 18 (twenty-four) months.",
    "The holdback is ten percent (15%)."]) assert.ok(readQuantities(text).contradictions > 0, text);
});

test("a leading-dot decimal is a fraction, not the digits after the dot", () => {
  for (const text of [".5%", "a rate of .5% per annum", "(.5%)", "$.50"]) {
    assert.deepEqual(readQuantities(text).quantities.map(({ value }) => value), [0.5], text);
  }
  assert.equal(unsupportedNumbers("Interest accrues at .5% per month.", "Interest accrues at 5% per month."), true);
  assert.equal(unsupportedNumbers("Interest accrues at 5% per month.", "Interest accrues at .5% per month."), true);
  assert.equal(unsupportedNumbers("Interest accrues at 0.5% per month.", "Interest accrues at .5% per month."), false);
  // A dot after a letter or digit is a reference, not a decimal point.
  assert.deepEqual(readQuantities("MSA s.11").quantities.map(({ value }) => value), [11]);
  assert.deepEqual(readQuantities("clause 11.5.3").quantities.map(({ value }) => value), [11.5, 3]);
});

test("a working day is a business day", () => {
  for (const text of ["5 working days", "five working days", "5 working-days", "a five-working-day cure period"]) {
    assert.deepEqual(readQuantities(text).quantities.map(({ value, unit }) => ({ value, unit })),
      [{ value: 5, unit: "business day" }], text);
  }
  assert.equal(unsupportedNumbers("Cure within 5 business days.", "Cure within five working days."), false);
  assert.equal(unsupportedNumbers("Cure within 18 working days.", "Cure within 5 working days."), true);
  assert.equal(unsupportedNumbers("Cure within 5 days.", "Cure within five working days."), true);
  assert.equal(unsupportedNumbers("Cure within 5 working days.", "Cure within five calendar days."), true);
});

test("digits restating digits must agree when the unit is named", () => {
  for (const text of ["The holdback is 15% (10%).", "Claims survive 30 days (45 days).", "Claims survive 30 (45) days.",
    "The holdback is 15 percent (10 percent)."]) {
    assert.equal(readQuantities(text).contradictions, 1, text);
    assert.equal(unsupportedNumbers("The figure is 10%; claims survive 45 days.", text), true, text);
  }
  for (const text of ["The holdback is 10% (10%).", "Claims survive 30 days (30 days).", "Claims survive 30 (30) days."]) {
    const reading = readQuantities(text);
    assert.equal(reading.contradictions, 0, text);
    assert.equal(reading.quantities.length, 1, text);
  }
  // Subsection references and list numbers are not restatements.
  for (const text of ["Section 5(3) of the MSA", "Section 5 (3) applies", "a rate of 10% (3) the term", "Tier 1 (10%)",
    "Phase 1 (6 months)"]) assert.equal(readQuantities(text).contradictions, 0, text);
  assert.equal(unsupportedNumbers("The rate is 10% under Section 5(3).", "Section 5(3): the rate is 10%."), false);
});

test("subsection citations and line breaks are not digit restatements", () => {
  for (const text of ["Clause 4(1) days", "Section 4(1)\nDay-to-day operations", "Clause 4(1) - Day-to-day operations",
    "Clause 4(1) \u2014 Day-to-day operations", "Clause 4(1) \u2013 Day-to-day operations", "Section 4 (1) days",
    "Article 4 (1) days", "s. 4 (1) days", "\u00a7 4 (1) days", "Claims survive 30 (45)\ndays",
    ["The term is set out in Clause 4(1)", "Day-to-day operations continue."].join("\n"),
    ["Claims survive 30 days", "(45 days) after notice is given."].join("\n"),
    "Section 5. 5%", "...5%", "Article 2(a)", "5% (2026)", "10 days (plus 5 days)"]) {
    assert.equal(readQuantities(text).contradictions, 0, text);
  }
  assert.equal(unsupportedNumbers("Day-to-day operations continue under Clause 4(1).",
    ["Clause 4(1)", "Day-to-day operations continue."].join("\n")), false);
});

test("a conversion gloss between units is not a contradiction", () => {
  for (const text of ["12 months (1 year)", "24 months (2 years)", "18 months (1.5 years)", "30 days (1 month)",
    "90 days (3 months)", "14 days (2 weeks)", "48 hours (2 days)", "365 days (1 year)",
    "5 business days (7 days)"]) assert.equal(readQuantities(text).contradictions, 0, text);
  for (const text of ["15% (10%)", "30 days (45 days)", "30 (45) days", "12 months (18 months)",
    "5 business days (6 business days)"]) assert.equal(readQuantities(text).contradictions, 1, text);
});

test("periods that convert exactly support each other", () => {
  for (const [claim, quote] of [
    ["Representations survive one year.", "Representations survive for twelve (12) months after Closing."],
    ["Representations survive 12 months.", "Representations survive for one (1) year after Closing."],
    ["Either party may terminate on four weeks' notice.", "Either party may terminate on 28 days' notice."],
    ["Fundamental representations survive two years.", "Fundamental representations survive 24 months."],
    ["The earn-out runs one quarter.", "The earn-out runs three (3) months."],
    ["The tail is eighteen months.", "The tail is 1.5 years."],
    ["Claims survive two to three years.", "Claims survive 24 to 36 months."],
    ["Notice is due within 14 days.", "Notice is due within two weeks."],
    ["The holdback is 10% for one year.", "The holdback is ten percent (10%) for twelve months."],
  ]) {
    assert.equal(unsupportedNumbers(claim, quote), false, `${claim} | ${quote}`);
    assert.equal(unsupportedTerms(claim, quote), false, `${claim} | ${quote}`);
  }
  // Periods that do not convert exactly must be quoted as written.
  for (const [claim, quote] of [
    ["Representations survive one year.", "Representations survive 365 days."],
    ["Notice is due within one month.", "Notice is due within 30 days."],
    ["Notice is due within one day.", "Notice is due within 24 hours."],
    ["Cure within one week.", "Cure within five business days."],
    ["Cure within 7 business days.", "Cure within one week."],
    ["Representations survive two years.", "Representations survive 18 months."],
    ["Claims survive one quarter.", "Claims survive four months."],
    ["The holdback is 12%.", "The holdback runs one year."],
  ]) {
    assert.equal(unsupportedNumbers(claim, quote), true, `${claim} | ${quote}`);
    assert.equal(unsupportedTerms(claim, quote), true, `${claim} | ${quote}`);
  }
});

test("a gloss in a unit that converts exactly must agree once converted", () => {
  for (const [text, claim] of [
    ["one year (12 months)", "12 months"], ["twelve months (1 year)", "one year"], ["two weeks (14 days)", "14 days"],
    ["one year (twelve months)", "1 year"], ["eighteen months (1.5 years)", "18 months"],
    ["one quarter (3 months)", "three months"], ["12 months (one year)", "twelve months"],
  ]) {
    assert.equal(readQuantities(text).contradictions, 0, text);
    assert.equal(termMismatch(`Claims survive ${claim}.`, `Claims survive ${text}.`), undefined, text);
  }
  for (const text of ["12 months (2 years)", "one year (18 months)", "two weeks (10 days)", "1 year (6 months)",
    "one quarter (4 months)", "eighteen days (18 months)"]) {
    assert.equal(readQuantities(text).contradictions, 1, text);
    assert.equal(termMismatch("Claims survive 24 months.", `Claims survive ${text}.`), "quote", text);
  }
});

test("grouped thousands and words disagreeing with digits keep reading correctly", () => {
  assert.deepEqual(readQuantities("1,000 days").quantities, [{ value: 1000, unit: "day", spelled: false }]);
  assert.deepEqual(readQuantities("1,000%").quantities, [{ value: 1000, unit: "percent", spelled: false }]);
  assert.equal(unsupportedNumbers("Claims survive 1000 days.", "Claims survive 1,000 days."), false);
  for (const text of ["15 (ten) percent", "ten percent (15 percent)", "ten (15) percent"]) {
    assert.ok(readQuantities(text).contradictions > 0, text);
  }
});

test("spelled dash and en-dash ranges yield both bounds", () => {
  for (const [text, low, high, unit] of [
    ["twelve\u2013eighteen months", 12, 18, "month"], ["twelve-eighteen months", 12, 18, "month"],
    ["two-three years", 2, 3, "year"], ["two\u2013three years", 2, 3, "year"],
  ] as const) {
    assert.deepEqual(readQuantities(text).quantities, [
      { value: low, unit, spelled: true }, { value: high, unit, spelled: true },
    ], text);
  }
  assert.equal(unsupportedNumbers("Claims survive 12 to 18 months.", "twelve\u2013eighteen months"), false);
  assert.equal(unsupportedNumbers("Claims survive 6 to 18 months.", "twelve\u2013eighteen months"), true);
  assert.deepEqual(spelledQuantities("survive twenty-four months"), [24], "a compound is not a range");
});

test("follow-up numbers compare spelled survival periods and rates by value", () => {
  const evidence = "General representations survive for twelve (12) months after Closing. The holdback is 10% of the price.";
  assert.equal(unsupportedNumbers("Representations survive eighteen months.", evidence), true);
  assert.equal(unsupportedNumbers("Representations survive for two years.", evidence), true);
  assert.equal(unsupportedNumbers("The holdback is fifteen percent.", evidence), true);
  assert.equal(unsupportedNumbers("Representations survive twelve months.", evidence), false);
  assert.equal(unsupportedNumbers("Representations survive 12 months; the holdback is ten percent.", evidence), false);
  assert.equal(unsupportedNumbers("One party may seek indemnity after Closing.", evidence), false);
  assert.equal(unsupportedNumbers("Claims survive 18 months.", "Claims survive eighteen months."), false);
  assert.equal(unsupportedNumbers("Claims survive 1,000 days.", "Claims survive one thousand days."), false);
  assert.equal(unsupportedNumbers("Claims survive 24 months.", "Claims survive eighteen months."), true);
});

test("an analysis that misstates a spelled survival period is held to the verified quote", () => {
  const quote = "The general representations survive for twelve (12) months after the Closing Date.";
  const source = { document: "spa.md", state: "searched" as const, text: `# Purchase agreement\n\n## Section 9.1 · Survival\n${quote}\n` };
  const { questions } = prepareSearch(["Survival period for general representations"], [source]);
  const answer = {
    number: 1, status: "found", quotes: [{ passage_id: 1, text: quote }],
    analysis: "General representations survive for eighteen months after Closing.",
    suggested_action: "Negotiate a longer survival period.", severity: "HIGH",
  };
  const [held] = groundFindings(questions, { answers: [answer] }, [source]);
  assert.equal(held.status, "partial");
  assert.equal(held.severity, "INFO");
  assert.doesNotMatch(held.analysis, /eighteen/);
  assert.equal(held.verbatim_quotes.length, 1, "the verified quote stays for attorney review");

  const [kept] = groundFindings(questions, { answers: [{
    ...answer, analysis: "General representations survive for twelve months after Closing.",
  }] }, [source]);
  assert.equal(kept.status, "found");
  assert.equal(kept.severity, "HIGH");
  assert.equal(kept.analysis, "General representations survive for twelve months after Closing.");
});

test("a scale word after digits is part of the amount", () => {
  assert.equal(unsupportedNumbers("The cap is $5 billion.", "The cap is $5 million."), true);
  assert.equal(unsupportedNumbers("The cap is $5 million.", "The cap is $5 billion."), true);
  assert.equal(unsupportedNumbers("Fees of $250 thousand are due.", "Fees of $250 are due."), true);
  assert.equal(unsupportedNumbers("The cap is $3 million.", "The cap is $3 bn."), true);
  assert.equal(unsupportedNumbers("The cap is $1.5 million.", "The cap is $1,500,000."), false);
  assert.equal(unsupportedNumbers("The cap is $2.3 billion.", "A cap of $2,300,000,000 applies."), false);
  assert.equal(unsupportedNumbers("The cap is $5 million.", "The cap is $5 million."), false);
  assert.equal(unsupportedNumbers("The cap is $5 million.", "The cap is five (5) million dollars."), false);
  assert.equal(unsupportedNumbers("The cap is $5 billion.", "The cap is five (5) million dollars."), true);
  // A scale word on the next line is not part of the amount, and a scaled amount keeps no later unit.
  assert.deepEqual(readQuantities("Item 5\nMillion-dollar caps").quantities.map(({ scale }) => scale), [undefined]);
  assert.deepEqual(readQuantities("$5 million and 5 thousand days").quantities.map(({ unit }) => unit), [undefined, "day"]);
});

test("a scale word after a range applies to both bounds", () => {
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  // An unscaled left bound shares the scale and the unit after the range.
  assert.deepEqual(read("5 to 10 thousand days"), [[5, 3, "day"], [10, 3, "day"]]);
  assert.equal(unsupportedNumbers("Notice within 5 days.", "Notice within 5 to 10 thousand days."), true);
  assert.equal(termMismatch("Notice within 5 days.", "Notice within 5 to 10 thousand days."), "missing");
  assert.equal(unsupportedNumbers("Notice within 5,000 days.", "Notice within 5 to 10 thousand days."), false);
  assert.equal(termMismatch("Notice within 5,000 days.", "Notice within 5 to 10 thousand days."), undefined);
  assert.equal(unsupportedNumbers("Cure within 5 business days.", "Cure within 5 or 10 thousand business days."), true);
  assert.equal(termMismatch("Cure within 5 business days.", "Cure within 5 or 10 thousand business days."), "missing");
  assert.equal(unsupportedNumbers("Cure within 5,000 business days.", "Cure within 5 or 10 thousand business days."), false);
  assert.deepEqual(read("$5 to $10 million"), [[5, 6, undefined], [10, 6, undefined]]);
  assert.equal(unsupportedNumbers("The cap is $5.", "The cap is $5 to $10 million."), true);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5 to $10 million."), false);
  // Two scaled bounds share the unit after them, unless the left bound is an amount of money.
  assert.deepEqual(read("5 thousand to 10 thousand days"), [[5, 3, "day"], [10, 3, "day"]]);
  assert.equal(termMismatch("Notice within 5,000 days.", "Notice within 5 thousand to 10 thousand days."), undefined);
  assert.deepEqual(read("$5 million to 10 thousand days"), [[5, 6, undefined], [10, 3, "day"]]);
  assert.equal(termMismatch("Within 5,000,000 days.", "$5 million to 10 thousand days."), "missing");
  // A range of a reference and an amount is not a scaled range.
  assert.deepEqual(read("Section 5 and 10 million"), [[5, undefined, undefined], [10, 6, undefined]]);
});

test("a reference before a range takes neither the scale nor the unit after it", () => {
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  assert.deepEqual(read("Section 5 to 10 thousand days"), [[5, undefined, undefined], [10, 3, "day"]]);
  for (const [quote, short, long] of [
    ["Section 5 to 10 thousand days", "5 days", "10,000 days"],
    ["Clause 4 or 10 thousand business days", "4 business days", "10,000 business days"],
    ["s. 5 to 10 thousand days", "5 days", "10,000 days"],
    ["§ 5 to 10 thousand days", "5 days", "10,000 days"],
  ]) {
    assert.equal(unsupportedNumbers(`Notice within ${short}.`, `${quote}.`), true, quote);
    assert.equal(termMismatch(`Notice within ${short}.`, `${quote}.`), "missing", quote);
    assert.equal(unsupportedNumbers(`Notice within ${long}.`, `${quote}.`), false, quote);
    assert.equal(termMismatch(`Notice within ${long}.`, `${quote}.`), undefined, quote);
  }
});

test("a parenthetical gloss restates a scaled amount once both sides are scaled", () => {
  assert.equal(readQuantities("5 thousand days (5,000 days)").contradictions, 0);
  assert.equal(unsupportedNumbers("Notice within 5,000 days.", "Notice within 5 thousand days (5,000 days)."), false);
  assert.equal(termMismatch("Notice within 5,000 days.", "Notice within 5 thousand days (5,000 days)."), undefined);
  assert.equal(readQuantities("5 thousand days (50 days)").contradictions, 1);
  assert.equal(termMismatch("Notice within 5,000 days.", "Notice within 5 thousand days (50 days)."), "quote");
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5 million ($5,000,000)."), false);
  assert.equal(termMismatch("The cap is $5,000,000.", "The cap is $5 million ($5,000,000)."), undefined);
});

test("plural scale words scale the digits before them", () => {
  assert.deepEqual(readQuantities("$5 millions").quantities.map(({ scale }) => scale), [6]);
  assert.equal(unsupportedNumbers("The cap is $5.", "The cap is $5 millions."), true);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5 millions."), false);
  assert.equal(unsupportedNumbers("Fees of $2,000.", "Fees of 2 thousands."), false);
  assert.equal(unsupportedNumbers("$3,000,000,000 and $4,000,000,000,000.", "3 billions and 4 trillions."), false);
  // Words that only begin with a scale word are not scale words.
  assert.deepEqual(readQuantities("5 millionth 5 bnb 5 thousandths").quantities.map(({ scale }) => scale),
    [undefined, undefined, undefined]);
});

test("an abbreviated scale on an amount of money is part of the amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ value, scale }) => [value, scale]);
  assert.deepEqual(scales("$5K $5k $5M $5m $5MM $5mm $5B $5b $5BN $5bn $5T $5t"), [
    [5, 3], [5, 3], [5, 6], [5, 6], [5, 6], [5, 6], [5, 9], [5, 9], [5, 9], [5, 9], [5, 12], [5, 12],
  ]);
  assert.deepEqual(scales("€2M, £3B and ¥4K"), [[2, 6], [3, 9], [4, 3]]);
  // A misstated scale is held to the quote.
  assert.equal(unsupportedNumbers("The cap is $5B.", "The cap is $5M."), true);
  assert.equal(unsupportedNumbers("The cap is $5B.", "The cap is $5 million."), true);
  assert.equal(unsupportedNumbers("The cap is $5 billion.", "The cap is $5M."), true);
  assert.equal(unsupportedNumbers("Fees of $500K are due.", "Fees of $500 are due."), true);
  // A correct abbreviation is supported by the amount written out.
  for (const claim of ["$5M", "$5MM", "$5m", "$5mm"]) {
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, "The cap is $5,000,000."), false, claim);
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, "The cap is $5 million."), false, claim);
  }
  assert.equal(unsupportedNumbers("The cap is $1.5MM.", "The cap is $1,500,000."), false);
  assert.equal(unsupportedNumbers("Fees of $500K are due.", "Fees of $500,000 are due."), false);
  assert.equal(unsupportedNumbers("The cap is $2.3B.", "A cap of $2,300,000,000 applies."), false);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5M."), false);
  assert.equal(unsupportedNumbers("The cap is $5.", "The cap is $5M."), true);
});

test("an abbreviated scale after a range of money applies to both bounds", () => {
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  assert.deepEqual(read("$5 to $10M"), [[5, 6, undefined], [10, 6, undefined]]);
  assert.equal(unsupportedNumbers("The cap is $5.", "The cap is $5 to $10M."), true);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5 to $10M."), false);
  assert.equal(unsupportedNumbers("The cap is $10,000,000.", "The cap is $5 to $10M."), false);
  // An abbreviated amount takes no period after the range.
  assert.deepEqual(read("$5M to 10 thousand days"), [[5, 6, undefined], [10, 3, "day"]]);
});

test("an amount glossed by the same amount abbreviated stays clean", () => {
  assert.equal(readQuantities("$5M ($5,000,000)").contradictions, 0);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5M ($5,000,000)."), false);
  assert.equal(termMismatch("The cap is $5,000,000.", "The cap is $5M ($5,000,000)."), undefined);
  assert.equal(unsupportedNumbers("The cap is $5B.", "The cap is $5M ($5,000,000)."), true);
  assert.equal(unsupportedNumbers("The cap is $5,000,000.", "The cap is $5,000,000 ($5M)."), false);
});

test("an abbreviation without a currency mark is not a scale", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ scale }) => scale);
  assert.deepEqual(scales("5m 5k 5b 5t 5MM Section 5b Rule 5k"), Array(7).fill(undefined));
  // The abbreviation must touch the digits and end there, on an amount of money.
  assert.deepEqual(scales("$5max $5 m $5 K $5M2 $5kg $5\nM"), Array(7).fill(undefined));
  assert.equal(unsupportedNumbers("Response within 5,000,000 units.", "Response within 5m."), true);
  assert.equal(unsupportedNumbers("See Section 5,000,000,000.", "See Section 5b."), true);
  assert.equal(unsupportedNumbers("Response within 5.", "Response within 5m."), false);
  assert.equal(unsupportedNumbers("See Section 5.", "See Section 5b."), false);
  assert.equal(unsupportedNumbers("A 5 load.", "A 5k load."), false);
});

test("an analysis that misstates an abbreviated scale of a quoted amount is held to the verified quote", () => {
  const quote = "The aggregate liability of Seller shall not exceed $5M.";
  const source = { document: "spa.md", state: "searched" as const, text: `# Purchase agreement\n\n## Section 9.4 · Cap\n${quote}\n` };
  const { questions } = prepareSearch(["Liability cap"], [source]);
  const answer = {
    number: 1, status: "found", quotes: [{ passage_id: 1, text: quote }],
    analysis: "Seller liability is capped at $5B.",
    suggested_action: "Confirm the cap is adequate.", severity: "HIGH",
  };
  const [held] = groundFindings(questions, { answers: [answer] }, [source]);
  assert.equal(held.status, "partial");
  assert.equal(held.severity, "INFO");
  assert.doesNotMatch(held.analysis, /\$5B/);

  const [kept] = groundFindings(questions, { answers: [{ ...answer, analysis: "Seller liability is capped at $5,000,000." }] }, [source]);
  assert.equal(kept.status, "found");
  assert.equal(kept.severity, "HIGH");
});

test("an analysis that misstates the scale of a quoted amount is held to the verified quote", () => {
  const quote = "The aggregate liability of Seller shall not exceed $5 million.";
  const source = { document: "spa.md", state: "searched" as const, text: `# Purchase agreement\n\n## Section 9.4 · Cap\n${quote}\n` };
  const { questions } = prepareSearch(["Liability cap"], [source]);
  const answer = {
    number: 1, status: "found", quotes: [{ passage_id: 1, text: quote }],
    analysis: "Seller liability is capped at $5 billion.",
    suggested_action: "Confirm the cap is adequate.", severity: "HIGH",
  };
  const [held] = groundFindings(questions, { answers: [answer] }, [source]);
  assert.equal(held.status, "partial");
  assert.equal(held.severity, "INFO");
  assert.doesNotMatch(held.analysis, /billion/);

  const [kept] = groundFindings(questions, { answers: [{ ...answer, analysis: "Seller liability is capped at $5 million." }] }, [source]);
  assert.equal(kept.status, "found");
  assert.equal(kept.severity, "HIGH");
});

test("gate follow-up source headings keep hidden comments out of citation locations", async (t) => {
  const hidden = "<!-- hidden citation note -->";
  const escapedAndCode = "\\*Assignment\\* `API_SCOPE`";
  const escapedMarker = "Assignment \\<!-- authored marker -->";
  const cases = [
    { name: "inline comment", heading: "Assignment " + hidden, label: "Assignment" },
    {
      name: "escaped emphasis and a code span beside a hidden comment",
      heading: escapedAndCode + " " + hidden, label: escapedAndCode,
    },
    {
      name: "escaped marker beside an identical hidden comment",
      heading: escapedMarker + " <!-- authored marker -->", label: escapedMarker,
    },
    {
      name: "literal marker in code beside the same hidden comment inside emphasis",
      heading: "`<!-- authored marker -->` **Assignment<!-- authored marker -->**",
      label: "`<!-- authored marker -->` **Assignment**",
    },
    {
      name: "comments inside nested emphasis with surrounding authored spaces",
      heading: "***Assignment " + hidden + "*** " + hidden + " scope",
      label: "***Assignment ***  scope",
    },
    {
      name: "comment in a link label beside an identical marker in its title",
      heading: '[\\[Assignment\\]' + hidden + '](agreement.md "title ' + hidden + '")',
      label: '[\\[Assignment\\]](agreement.md "title ' + hidden + '")',
    },
    {
      name: "closing heading hashes retained",
      heading: "Assignment " + hidden + " ###  ", label: "Assignment ###  ",
    },
    { name: "comment-only heading", heading: hidden, label: "" },
    { name: "escaped marker is visible text", heading: escapedMarker, label: escapedMarker },
  ];
  for (const { name, heading, label } of cases) {
    await t.test(name, async (child) => {
      const setup = (title: string) => {
        const source = ["# Contrat – 合意 😀", title, QUOTE].join("\r\n");
        const state = fixture(child, {
          gate: true,
          seed: (root) => fs.writeFileSync(path.join(root, "matter", "agreement.md"), source),
        });
        return { ...state, source };
      };
      const { db, request, revisions, source } = setup("## " + heading);
      const run = db.getRun("run");
      const checkpoint = db.getCheckpoint("gate");
      const ctx = fake(child);
      await runFollowUp(db, request, ctx);
      const prior = revisions();
      assert.equal(prior[0].markdown, GATE_BASE);
      await runFollowUp(db, { ...request, requestId: randomUUID() }, ctx);

      const after = revisions();
      assert.equal(after.length, prior.length + 1);
      assert.deepEqual(after.slice(0, -1), prior);
      assert.deepEqual(db.getRun("run"), run);
      assert.deepEqual(db.getCheckpoint("gate"), checkpoint);
      assert.equal(checkpoint?.status, "pending");
      const last = after.at(-1)!;
      const finding = JSON.parse(last.pass_json!).findings[0];
      const start = source.indexOf(QUOTE);
      const location = label ? label + " · line 3" : "line 3";
      assert.equal(finding.status, "found");
      assert.deepEqual(finding.verbatim_quotes, [{
        document: "matter/agreement.md", location,
        start, end: start + QUOTE.length, text: QUOTE,
      }]);
      assert.equal(source.slice(finding.verbatim_quotes[0].start, finding.verbatim_quotes[0].end), QUOTE);

      const citations = (markdown: string) => markdown.split("\n").filter((line) => line.startsWith("**matter/"));
      if (label) {
        const control = setup("## " + label);
        await runFollowUp(control.db, control.request, ctx);
        const [expected] = citations(control.revisions().at(-1)!.markdown);
        assert.ok(expected);
        assert.deepEqual(citations(last.markdown), [expected, expected]);
      } else {
        const expected = "**matter/agreement\\.md · line 3**";
        assert.deepEqual(citations(last.markdown), [expected, expected]);
      }
    });
  }
});

test("gate follow-up anchors quotes after list fences and nonbreaking-space false closers", async (t) => {
  const cases = [
    {
      name: "list-item fence ends before the next section",
      lines: ["# Agreement", "", "- Exhibit", "  ~~~text", "  Exhibit content.", "", "## Assignment", QUOTE],
    },
    {
      name: "a trailing ASCII tab still permits a fence to close",
      lines: ["# Agreement", "", "~~~text", "### Exhibit label", "~~~~\t", "", "## Assignment", QUOTE],
    },
    {
      name: "nonbreaking space prevents a fence from closing",
      lines: ["## Assignment", "", "~~~~text", "~~~~\u00a0", "### Exhibit label", "~~~~", "", QUOTE],
    },
  ];
  for (const { name, lines } of cases) {
    await t.test(name, async (child) => {
      const source = lines.join("\r\n");
      const { db, request, revisions } = fixture(child, {
        gate: true,
        seed: (root) => fs.writeFileSync(path.join(root, "matter", "agreement.md"), source),
      });
      const run = db.getRun("run");
      const checkpoint = db.getCheckpoint("gate");
      const ctx = fake(child);
      await runFollowUp(db, request, ctx);
      const before = revisions();
      assert.equal(before[0]?.markdown, GATE_BASE);
      await runFollowUp(db, { ...request, requestId: randomUUID() }, ctx);
      assert.deepEqual(db.getRun("run"), run);
      assert.deepEqual(db.getCheckpoint("gate"), checkpoint);
      assert.equal(checkpoint?.status, "pending");
      const after = revisions();
      assert.equal(after.length, before.length + 1);
      assert.deepEqual(after.slice(0, before.length), before);
      const pass = JSON.parse(after.at(-1)!.pass_json!);
      const [quote] = pass.findings[0].verbatim_quotes;
      const start = source.indexOf(QUOTE);
      assert.deepEqual(quote, {
        document: "matter/agreement.md", location: "Assignment · line 8",
        start, end: start + QUOTE.length, text: QUOTE,
      });
      assert.equal(source.slice(quote.start, quote.end), QUOTE);
      assert.match(after.at(-1)!.markdown, /matter\/agreement\\\.md · Assignment · line 8/);
    });
  }
});

test("completed run saves verified quotes, scoped no-match, audit and immutable cumulative revisions", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t);
  let calls = 0;
  const ctx = fake(t, (input, answers) => {
    calls++;
    assert.deepEqual(input.passages.map(({ document }: { document: string }) => document), ["matter/agreement.md"]);
    return { answers };
  });
  const original = db.getRun("run");
  assert.deepEqual(await runFollowUp(db, request, ctx), { version: 2, stage: "completed", historical: false });
  assert.deepEqual(await runFollowUp(db, request, { ...ctx, model: undefined }), { version: 2, stage: "completed", historical: false });
  assert.equal(calls, 1);
  assert.deepEqual(db.getRun("run"), original);
  const [v1, v2] = revisions();
  assert.equal(v1.markdown, BASE);
  assert.equal(v1.pass_json, null);
  const audit = JSON.parse(v2.pass_json!);
  assert.equal(audit.requestedBy, os.userInfo().username);
  assert.equal(audit.model, "ollama/synthetic-chat");
  assert.ok(Number.isFinite(Date.parse(audit.requestedAt)));
  assert.match(audit.endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
  assert.deepEqual(audit.modelPassages, TOPICS.map((topic) => ({ topic, documents: ["matter/agreement.md"], count: 1 })));
  assert.deepEqual(audit.sources, [{
    document: "matter/agreement.md", state: "searched",
    sha256: createHash("sha256").update(SOURCE).digest("hex"),
  }]);
  assert.equal(audit.findings[0].status, "found");
  assert.deepEqual(audit.findings[0].verbatim_quotes, [{
    document: "matter/agreement.md", location: "Section 8 · Assignment · line 4",
    start: SOURCE.indexOf(QUOTE), end: SOURCE.indexOf(QUOTE) + QUOTE.length, text: QUOTE,
  }]);
  assert.equal(audit.findings[1].status, "not_found_in_record");
  assert.deepEqual(audit.findings[1].verbatim_quotes, []);
  assert.match(v2.markdown, /Executive summary — partner follow-up risks/);
  assert.match(v2.markdown, /Partner Follow-Up Findings \(Pass #1\)/);
  assert.match(v2.markdown, /Documents searched.*matter\/agreement/);
  assert.doesNotMatch(v2.markdown, /Discard unsupported|unrelated.txt/);
  assert.throws(() => sql.exec("UPDATE report_revisions SET markdown = 'rewritten' WHERE version = 1"), /immutable/);
  await assert.rejects(runFollowUp(db, { ...request, topics: "Changed topics" }, ctx), /already bound/);
  assert.deepEqual(await runFollowUp(db, { ...request, requestId: randomUUID() }, ctx), { version: 3, stage: "completed", historical: false });
  assert.deepEqual(revisions().slice(0, 2), [v1, v2]);
  assert.match(revisions()[2].markdown, /Pass #2/);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM run_events WHERE type = 'partner_follow_up'").get()?.n, 2);
});

test("Deal Memo follow-up verifies quote edges against the pinned document", async (t) => {
  const target = "diligence-export.md";
  const heading = "# Synthetic diligence export\n\n";
  const licence = "exclusive licence is granted";
  const reimbursement = "The seller will reimburse overpayment";
  // The first window ends at offset 1400 and the second starts at offset 900.
  const start = heading.padEnd(895, " ") + "\n";
  const clippedStart = start + "non-" + licence + ".\n";
  const clippedEnd = heading.padEnd(1399 - reimbursement.length, " ") + "\n" + reimbursement + "s.\n";
  const cases = [
    { name: "discard a missing compound prefix", source: clippedStart, passageId: 2, quote: licence, verified: false },
    { name: "discard a truncated word at the end", source: clippedEnd, passageId: 1, quote: reimbursement, verified: false },
    { name: "keep the intact compound from the overlapping window", source: clippedStart, passageId: 1, quote: "non-" + licence, verified: true },
    { name: "keep a whole word at a window edge", source: start + "    " + licence + ".\n", passageId: 2, quote: licence, verified: true },
  ];

  for (const { name, source: document, passageId, quote, verified } of cases) {
    await t.test(name, async (t) => {
      const source = document.padEnd(1450, " ");
      const { db, request, revisions } = fixture(t, {
        workflow: "deal-memo", params: { target },
        seed: (root) => fs.writeFileSync(path.join(root, target), source),
      });
      assert.equal(db.verifyDealMemoHandoff(db.getRun("run")!).source.text, source);
      const analysis = "Confirm this term before signing";
      let passage: string | undefined;
      const ctx = fake(t, (input) => {
        passage = input.passages.find(({ id }: { id: number }) => id === passageId)?.text;
        return { answers: [{
          number: 1, status: "found", quotes: [{ passage_id: passageId, text: quote }],
          analysis, suggested_action: "Review the clause.", severity: "HIGH",
        }] };
      });
      assert.deepEqual(await runFollowUp(db, { ...request, topics: ["Licence and reimbursement"] }, ctx),
        { version: 2, stage: "completed", historical: false });
      assert.ok(passage?.includes(quote));
      const [base, revision] = revisions();
      assert.equal(base.markdown, BASE);
      const [finding] = JSON.parse(revision.pass_json!).findings;
      assert.equal(finding.status, verified ? "found" : "partial");
      assert.equal(finding.severity, verified ? "HIGH" : "INFO");
      if (verified) {
        const start = source.indexOf(quote);
        assert.deepEqual(finding.verbatim_quotes, [{
          document: target, location: "Synthetic diligence export · line 4",
          start, end: start + quote.length, text: quote,
        }]);
        assert.ok(revision.markdown.includes(analysis));
      } else {
        assert.deepEqual(finding.verbatim_quotes, []);
        assert.ok(!revision.markdown.includes(quote));
        assert.ok(!revision.markdown.includes(analysis));
      }
    });
  }
});

test("a gate pass neither decides nor advances the workflow and carries forward when it completes", async (t) => {
  const { db, sql, request, revisions } = fixture(t, { gate: true });
  const original = db.getRun("run");
  await runFollowUp(db, request, fake(t));
  assert.deepEqual(db.getRun("run"), original);
  assert.equal(db.getCheckpoint("gate")?.status, "pending");
  const [v1, v2] = revisions();
  assert.equal(v1.markdown, GATE_BASE);
  assert.equal(v2.stage, "gate");
  assert.match(v2.markdown, /Attorney gate draft/);
  db.finishRun("run", { status: "completed", resultMarkdown: BASE }, { checkpointId: "final" });
  const v3 = revisions()[2];
  assert.equal(v3.stage, "completed");
  assert.match(v3.markdown, /Original report/);
  assert.doesNotMatch(v3.markdown, /Attorney gate draft/);
  assert.match(v3.markdown, /Pass #1/);
  assert.deepEqual(await runFollowUp(db, request, fake(t)), { version: 2, stage: "gate", historical: true });
  await assert.rejects(runFollowUp(db, { ...request, stage: "completed" }, fake(t)), /another review stage/);
  await assert.rejects(runFollowUp(db, { ...request, stage: undefined }, fake(t)), /another review stage/);
  // Existing completed requests recover their stage from the immutable revision.
  sql.exec("UPDATE follow_up_requests SET stage = NULL WHERE result_version = 2");
  assert.deepEqual(await runFollowUp(db, request, fake(t)), { version: 2, stage: "gate", historical: true });
  await runFollowUp(db, { ...request, stage: "completed", requestId: randomUUID() }, fake(t));
  assert.match(revisions()[3].markdown, /Pass #2/);
  assert.deepEqual(revisions().slice(0, 3), [v1, v2, v3]);
});

test("concurrent requests are fenced across connections and a closed gate does not acquire a revision", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t, { gate: true });
  let proceed!: () => void;
  const pending = new Promise<void>((resolve) => { proceed = resolve; });
  const first = runFollowUp(db, request, fake(t, async (_input, answers) => {
    await pending;
    return { answers };
  }));
  const other = new RunStore(root);
  t.after(() => other.close());
  await assert.rejects(runFollowUp(other, request, fake(t)), /already in progress/);
  await assert.rejects(runFollowUp(other, { ...request, requestId: randomUUID() }, fake(t)), /already in progress/);
  sql.exec("UPDATE checkpoints SET status = 'approved' WHERE id = 'gate'");
  proceed();
  await assert.rejects(first, /run changed/);
  assert.deepEqual(revisions(), []);
  assert.equal(sql.prepare("SELECT lease_until FROM follow_up_requests").get()?.lease_until, 0);
  await assert.rejects(runFollowUp(other, request, fake(t)), /requires the current attorney review gate/);
});

test("an interrupted follow-up at a closed gate does not block the next review round", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t, { gate: true });
  const ctx = fake(t);
  await runFollowUp(db, request, ctx);
  const firstRound = revisions();
  const interrupted = { ...request, requestId: randomUUID() };
  const sent = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const lateReply = assert.rejects(runFollowUp(db, interrupted, fake(t, async (_input, answers) => {
    sent.resolve();
    await proceed.promise;
    return { answers };
  })), /The run changed during follow-up/);
  await sent.promise;

  const other = new RunStore(root);
  t.after(() => other.close());
  try {
    await assert.rejects(runFollowUp(other, { ...request, requestId: randomUUID() }, ctx), /already in progress/);
    sql.exec("UPDATE checkpoints SET status = 'approved' WHERE id = 'gate'");
    const nextGate = other.createCheckpoint({
      id: "next-gate", runId: "run", kind: "gate", title: "Review revised draft", summaryMarkdown: "Revised draft for review.",
    });
    assert.deepEqual(await runFollowUp(other, { ...request, requestId: randomUUID(), stage: nextGate.id }, ctx),
      { version: 3, stage: nextGate.id, historical: false });
    assert.deepEqual(other.getCheckpoint(nextGate.id), nextGate);
  } finally {
    proceed.resolve();
    await lateReply;
  }

  assert.equal(revisions().length, 3);
  assert.deepEqual(revisions().slice(0, 2), firstRound);
  assert.match(revisions()[2].markdown, /Revised draft for review/);
  assert.match(revisions()[2].markdown, /Pass #2/);
  assert.deepEqual(await runFollowUp(other, request, ctx), { version: 2, stage: "gate", historical: true });
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM run_events WHERE type = 'partner_follow_up'").get()?.n, 2);
  const abandoned = sql.prepare("SELECT stage, result_version, lease_until FROM follow_up_requests WHERE request_id = ?")
    .get(interrupted.requestId);
  assert.equal(abandoned?.stage, "gate");
  assert.equal(abandoned?.result_version, null);
  assert.equal(abandoned?.lease_until, 0);
});

test("an expired attempt cannot consume or release a subsequent reservation", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t);
  let proceed!: () => void;
  const pending = new Promise<void>((resolve) => { proceed = resolve; });
  let started!: () => void;
  const sent = new Promise<void>((resolve) => { started = resolve; });
  const first = runFollowUp(db, request, fake(t, async (_input, answers) => {
    started();
    await pending;
    return { answers };
  }));
  await sent;
  sql.exec("UPDATE follow_up_requests SET lease_until = 0");
  await runFollowUp(db, request, fake(t));
  proceed();
  await assert.rejects(first, /attempt expired/);
  assert.equal(revisions().length, 2);
  assert.deepEqual(await runFollowUp(db, request, fake(t)), { version: 2, stage: "completed", historical: false });
});

test("an unsupported provider or malformed answer fails atomically and can be retried", async (t) => {
  const { db, root, request, revisions } = fixture(t);
  await assert.rejects(runFollowUp(db, request, { ...fake(t), model: { ...MODEL, provider: "cloud" } }), /Select an approved/);
  await assert.rejects(runFollowUp(db, request, fake(t, (_i, answers) => ({ answers: [answers[0], answers[0]] }))), /exactly once/);
  assert.equal(revisions().length, 0);
  assert.deepEqual(await runFollowUp(db, request, fake(t)), { version: 2, stage: "completed", historical: false });
});

test("the pinned KB manifest excludes links and records unreadable documents", async (t) => {
  const { db, request, revisions } = fixture(t, {
    workflow: "kb-query", params: { knowledge_dir: "matter" },
    seed(root) {
      fs.symlinkSync(path.join(root, "unrelated.txt"), path.join(root, "matter", "link.txt"));
      fs.writeFileSync(path.join(root, "matter", "unsupported.pdf"), "%PDF synthetic");
      fs.writeFileSync(path.join(root, "matter", "not-utf8.txt"), Buffer.from([0xff]));
      fs.writeFileSync(path.join(root, "matter", "README.md"), "Folder documentation.");
    },
  });
  await runFollowUp(db, request, fake(t, (input, answers) => {
    assert.deepEqual(input.passages.map(({ document }: { document: string }) => document), ["matter/agreement.md"]);
    return { answers };
  }));
  const audit = JSON.parse(revisions()[1].pass_json!);
  assert.deepEqual(audit.findings.map(({ status }: { status: string }) => status), ["partial", "partial"]);
  assert.deepEqual(audit.sources.filter(({ state }: { state: string }) => state !== "searched").map(({ document, reason }: any) => [document, reason]), [
    ["matter/README.md", "hidden entry or folder README"], ["matter/link.txt", "symbolic link"],
    ["matter/not-utf8.txt", "missing, unstable or unreadable UTF-8"], ["matter/unsupported.pdf", "unsupported file type"],
  ]);
});

test("wrong passage, non-verbatim wording and unsupported factual analysis stay out of the report", async (t) => {
  const { db, root, request, revisions } = fixture(t);
  await runFollowUp(db, { ...request, topics: [...TOPICS, "Fees"] }, fake(t, (_input, answers) => ({
    answers: [
      { ...answers[0], quotes: [{ ...answers[0].quotes[0], text: QUOTE.toLowerCase() }] },
      { ...answers[0], number: 2, quotes: [{ passage_id: 999, text: QUOTE }] },
      { ...answers[0], number: 3, analysis: "The penalty is $80,000 due March 4, 2026." },
    ],
  })));
  const revision = revisions()[1];
  const findings = JSON.parse(revision.pass_json!).findings;
  assert.deepEqual(findings.map(({ status, severity, verbatim_quotes }: any) => [status, severity, verbatim_quotes.length]),
    [["partial", "INFO", 0], ["partial", "INFO", 0], ["partial", "INFO", 1]]);
  assert.doesNotMatch(revision.markdown, /either party|80,000|March 4/);
});

test("numeric loopback and an exact explicitly approved private endpoint are permitted", () => {
  const exact = "http://100.64.0.1:11434/v1";
  assert.equal(approvedEndpoint(exact, exact + "/").href, exact);
  assert.equal(approvedEndpoint("http://127.0.0.1:3000/v1").hostname, "127.0.0.1");
  assert.equal(approvedEndpoint("http://[::1]:3000/v1").hostname, "[::1]");
  for (const forbidden of [
    "http://localhost/v1", "http://127.0.example.net/v1", "http://192.168.example.net/v1",
    "http://192.168.1.2/v1", "https://127.0.0.1@public.example/v1", "http://127.0.0.1/v1?route=public",
    "https://203.0.113.7/v1", exact + "/different-path",
  ]) {
    assert.throws(() => approvedEndpoint(forbidden, exact + ",https://203.0.113.7/v1"), /approved private/);
  }
});

test("a resolved endpoint override and a redirect cannot route passages to another server", async (t) => {
  const { db, request, revisions } = fixture(t);
  const ctx = fake(t);
  await assert.rejects(runFollowUp(db, request, {
    ...ctx, modelRegistry: { async getApiKeyAndHeaders() { return { ok: true, baseUrl: "https://public.example/v1" }; } },
  }), /approved private/);
  let received = 0;
  const destination = createServer((_req, res) => { received++; res.end(); });
  const redirector = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const address = destination.address();
      assert.ok(address && typeof address === "object");
      res.writeHead(307, { Location: `http://127.0.0.1:${address.port}/v1/chat/completions` }).end();
    });
  });
  t.after(() => { destination.close(); redirector.close(); });
  destination.listen(0, "127.0.0.1");
  redirector.listen(0, "127.0.0.1");
  await Promise.all([once(destination, "listening"), once(redirector, "listening")]);
  const address = redirector.address();
  assert.ok(address && typeof address === "object");
  await assert.rejects(runFollowUp(db, request, {
    ...ctx, modelRegistry: { async getApiKeyAndHeaders() { return { ok: true, baseUrl: `http://127.0.0.1:${address.port}/v1` }; } },
  }), /does not follow redirects/);
  assert.equal(received, 0);
  assert.deepEqual(revisions(), []);
});

test("legacy runs and a project-wide KB do not acquire any model passages", async (t) => {
  const { db, sql, request, revisions } = fixture(t, {
    workflow: "legal-research", params: {}, seed(root) {
      fs.renameSync(path.join(root, "matter"), path.join(root, "matters"));
    },
  });
  let delivered = 0;
  const ctx = fake(t, (_input, answers) => { delivered++; return { answers }; });
  await assert.rejects(runFollowUp(db, request, ctx), /specific matter folder/);
  const saved = db.getRun("run")!.source_manifest_json!;
  assert.match(saved, /select an individual matter/);
  assert.doesNotMatch(saved, /agreement\.md/);
  assert.throws(() => sql.exec("UPDATE runs SET source_manifest_json = NULL"), /immutable/);
  sql.exec(`INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
    SELECT 'legacy', workflow, title, params_json, status, created_at, updated_at FROM runs WHERE id = 'run'`);
  await assert.rejects(runFollowUp(db, { ...request, runId: "legacy" }, ctx), /no pinned source manifest/);
  assert.equal(delivered, 0);
  assert.deepEqual(revisions(), []);
});

test("changed files, a new document and a substituted directory all fail before model delivery", async (t) => {
  for (const scenario of ["replace file", "add file", "substitute directory", "remove file"]) {
    await t.test(scenario, async (child) => {
      const { db, root, request, revisions } = fixture(child);
      const room = path.join(root, "matter");
      const agreement = path.join(room, "agreement.md");
      if (scenario === "replace file") {
        fs.renameSync(agreement, path.join(root, "previous.md"));
        fs.writeFileSync(agreement, SOURCE);
      } else if (scenario === "add file") {
        fs.writeFileSync(path.join(room, "late.md"), "Late unrelated matter file.");
      } else if (scenario === "substitute directory") {
        fs.renameSync(room, path.join(root, "previous"));
        fs.mkdirSync(room);
        fs.writeFileSync(agreement, SOURCE);
      } else {
        fs.unlinkSync(agreement);
      }
      let delivered = 0;
      await assert.rejects(runFollowUp(db, request, fake(child, (_input, answers) => {
        delivered++;
        return { answers };
      })), /pinned matter sources changed/);
      assert.equal(delivered, 0);
      assert.deepEqual(revisions(), []);
    });
  }
});

test("a source changing while the model answers cannot reach a report revision", async (t) => {
  const { db, root, request, revisions } = fixture(t);
  await assert.rejects(runFollowUp(db, request, fake(t, (_input, answers) => {
    fs.writeFileSync(path.join(root, "matter", "agreement.md"), "Superseded contract.");
    return { answers };
  })), /pinned matter sources changed/);
  assert.deepEqual(revisions(), []);
});

test("a gate transition during asynchronous model authorization cannot start inference or rebind the request", async (t) => {
  const { db, request, revisions } = fixture(t, { gate: true });
  const ctx = fake(t, () => { assert.fail("a closed gate cannot dispatch a model request"); });
  const authorize = ctx.modelRegistry.getApiKeyAndHeaders;
  ctx.modelRegistry.getApiKeyAndHeaders = async (model) => {
    const auth = await authorize(model);
    db.finishRun("run", { status: "completed", resultMarkdown: BASE }, { checkpointId: "final" });
    return auth;
  };
  await assert.rejects(runFollowUp(db, request, ctx), /run changed/);
  await assert.rejects(runFollowUp(db, { ...request, stage: "completed" }, fake(t)), /another review stage/);
  assert.deepEqual(revisions(), []);
});

test("an abbreviated scale after an ISO currency code or any currency symbol is part of the amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ value, scale }) => [value, scale]);
  assert.deepEqual(scales("USD 5M, EUR 2B, GBP3K, CHF 1.5MM and JPY 4bn"), [[5, 6], [2, 9], [3, 3], [1.5, 6], [4, 9]]);
  assert.deepEqual(scales("₹5M ₩2B ₽3K ₣4T"), [[5, 6], [2, 9], [3, 3], [4, 12]]);
  // A misstated scale is held to the quote.
  for (const [claim, quote] of [
    ["USD 5B", "USD 5M"], ["EUR 5M", "EUR 5K"], ["CAD 5bn", "CAD 5 million"], ["₹5B", "₹5M"], ["USD 5", "USD 5M"],
  ]) {
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${quote}.`), true, `${claim} / ${quote}`);
  }
  // A correct abbreviation is supported by the amount written out, in either direction.
  for (const [claim, quote] of [
    ["USD 5M", "USD 5,000,000"], ["EUR 5M", "EUR 5 million"], ["USD 5,000,000", "USD 5M"], ["₹2.5B", "₹2,500,000,000"],
  ]) {
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${quote}.`), false, `${claim} / ${quote}`);
  }
  // A range of money after a code: the scale applies to both bounds, which take no period after it.
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  assert.deepEqual(read("USD 5 to USD 10M"), [[5, 6, undefined], [10, 6, undefined]]);
  assert.deepEqual(read("USD 5 to 10 thousand days"), [[5, 3, undefined], [10, 3, "day"]]);
  assert.deepEqual(read("₹5 to ₹10M"), [[5, 6, undefined], [10, 6, undefined]]);
});

test("a code that is not an upper-case ISO currency code, or a code on another line, does not make an amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ scale }) => scale);
  assert.deepEqual(scales("usd 5M Usd 5M ABC 5M SEC 5M Item 5m Rule 5k USD\n5M USDX 5M"), Array(8).fill(undefined));
  assert.equal(unsupportedNumbers("Response within 5.", "Response within ABC 5m."), false);
  assert.equal(unsupportedNumbers("Response within 5,000,000.", "Response within ABC 5m."), true);
});

test("a range of money carries its currency to the right bound, so an abbreviated scale binds both bounds", () => {
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  for (const range of ["USD 5-10M", "USD 5M-10M", "₹5-10M", "$5-10M", "USD 5 to 10M", "USD 5–10M", "USD 5—10M",
    "USD 5 through 10M", "(USD 5-10M)", "[USD 5-10M]", "\"USD 5-10M\""]) {
    assert.deepEqual(read(range), [[5, 6, undefined], [10, 6, undefined]], range);
    // Both bounds are supported by the amounts written out, and by nothing else.
    assert.equal(unsupportedNumbers("The cap is $5,000,000 to $10,000,000.", `The cap is ${range}.`), false, range);
    for (const claim of ["10", "5", "USD 10B", "USD 10K", "USD 5B"]) {
      assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${range}.`), true, `${claim} / ${range}`);
    }
  }
  assert.equal(unsupportedNumbers("The cap is USD 5-10M.", "The cap is $5,000,000 to $10,000,000."), false);
  assert.equal(unsupportedNumbers("The cap is USD 5-10M.", "The cap is $5 to $10."), true);
  // A range that is not money, or whose right bound is on another line, stays as written.
  for (const text of ["5-10m", "Section 5-10b", "clauses 5-10k", "USD 5 -\n10M", "Item 5 to 10M"]) {
    assert.deepEqual(readQuantities(text).quantities.map(({ scale }) => scale), [undefined, undefined], text);
  }
  assert.equal(unsupportedNumbers("Within 10.", "Within 5-10m."), false);
  assert.equal(unsupportedNumbers("Within 10,000,000.", "Within 5-10m."), true);
  // An em dash outside a scaled range of money is still a clause break.
  assert.deepEqual(read("USD 5 — 10 days"), [[5, undefined, undefined], [10, undefined, "day"]]);
});

test("a currency code joined to an identifier, or one that is also an English or legal word, does not make an amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ scale }) => scale);
  for (const text of ["X_USD 5M", "FOO_USD 5M", "TRY 5M", "SAR 5M", "TRY 5k", "SAR 5m", "x_USD 5-10M"]) {
    assert.ok(scales(text).every((scale) => scale === undefined), text);
    assert.equal(unsupportedNumbers("The figure is 5.", `The figure is ${text}.`), false, text);
    assert.equal(unsupportedNumbers("The figure is 5,000,000.", `The figure is ${text}.`), true, text);
  }
  assert.deepEqual(scales("(USD 5M) [EUR 2B] \"GBP 3K\""), [6, 9, 3]);
});

test("an abbreviated scale before a trailing ISO currency code or currency symbol is part of the amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ value, scale }) => [value, scale]);
  assert.deepEqual(scales("5M USD, 10B EUR, 2.5M GBP, 3K CHF, 1.5MM JPY, 4bn CAD, 2T AUD, 5M€ and 7M €"),
    [[5, 6], [10, 9], [2.5, 6], [3, 3], [1.5, 6], [4, 9], [2, 12], [5, 6], [7, 6]]);
  assert.deepEqual(scales("(5M USD) [10B EUR] \"3K GBP\""), [[5, 6], [10, 9], [3, 3]]);
  // A misstated scale, or a bare number, is held to the quote.
  for (const [claim, quote] of [["5B USD", "5M USD"], ["5", "5M USD"], ["5M USD", "5B USD"], ["5", "5M€"]]) {
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${quote}.`), true, `${claim} / ${quote}`);
  }
  // A correct abbreviation is supported by the amount written out, in either direction.
  for (const [claim, quote] of [
    ["5M USD", "USD 5,000,000"], ["5M USD", "$5,000,000"], ["USD 5,000,000", "5M USD"], ["2.5B EUR", "€2,500,000,000"],
  ]) {
    assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${quote}.`), false, `${claim} / ${quote}`);
  }
});

test("a range of money with a trailing currency code carries the scale to both bounds", () => {
  const read = (text: string) => readQuantities(text).quantities.map((q) => [q.value, q.scale, q.unit]);
  for (const range of ["5-10M USD", "5M-10M USD", "5 to 10M EUR", "5–10M EUR", "5 through 10M GBP", "(5-10M GBP)",
    "5-10M€"]) {
    assert.deepEqual(read(range), [[5, 6, undefined], [10, 6, undefined]], range);
    assert.equal(unsupportedNumbers("The cap is 5,000,000 to 10,000,000.", `The cap is ${range}.`), false, range);
    for (const claim of ["10", "5", "10B USD", "USD 10B", "5B USD"]) {
      assert.equal(unsupportedNumbers(`The cap is ${claim}.`, `The cap is ${range}.`), true, `${claim} / ${range}`);
    }
  }
  assert.deepEqual(read("(5M GBP)"), [[5, 6, undefined]]);
  assert.equal(unsupportedNumbers("The cap is 5,000,000.", "The cap is (5M GBP)."), false);
  assert.equal(unsupportedNumbers("The cap is 5.", "The cap is (5M GBP)."), true);
  // A trailing-currency range of money takes no period after it.
  assert.deepEqual(read("5 to 10M USD days"), [[5, 6, undefined], [10, 6, undefined]]);
});

test("a trailing code that is not an upper-case ISO currency code on the same line does not make an amount", () => {
  const scales = (text: string) => readQuantities(text).quantities.map(({ scale }) => scale);
  for (const text of ["5M usd", "5M Usd", "5M USD_X", "5M USDX", "5M TRY", "5M SAR", "5M\nUSD", "5M ABC", "5M widgets",
    "5m", "5-10m", "Section 5b USD", "5m USD 10", "5m €10", "5M_USD"]) {
    assert.ok(scales(text).every((scale) => scale === undefined), text);
    assert.equal(unsupportedNumbers("The figure is 5,000,000.", `The figure is ${text}.`), true, text);
  }
  assert.equal(unsupportedNumbers("The figure is 5.", "The figure is 5M USDX."), false);
  // A cited section is not part of the amount after it.
  assert.deepEqual(readQuantities("Section 5M-10M USD").quantities.map(({ value, scale }) => [value, scale]),
    [[5, undefined], [10, 6]]);
  // A wrapped range shares its right bound's scale as "5 -\n10 million" does; the code binds only "10M" on its line.
  const pairs = (text: string) => readQuantities(text).quantities.map(({ value, scale }) => [value, scale]);
  assert.deepEqual(pairs("5 -\n10M USD"), pairs("5 -\n10 million"));
  // An em dash is a clause break, so the number before it is not part of the amount after it.
  for (const text of ["10 items — 5M USD", "10 — 5M USD", "Tranche 10 — 5M EUR"]) {
    assert.deepEqual(readQuantities(text).quantities.map(({ value, scale }) => [value, scale]),
      [[10, undefined], [5, 6]], text);
    assert.equal(unsupportedNumbers("The figure is 10.", `The figure is ${text}.`), false, text);
    assert.equal(unsupportedNumbers("The figure is 10,000,000.", `The figure is ${text}.`), true, text);
  }
});
