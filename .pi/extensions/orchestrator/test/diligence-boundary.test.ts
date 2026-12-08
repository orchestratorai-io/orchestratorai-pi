import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { registerDiligenceAnalyst } from "../diligence-analyst.ts";
import {
  bindInventory, completeHandoff, deliveredQuoteSpans, deliveredRead, deliveredWholeWords, INVENTORY_HEADER, InventoryCoverageError, projectDiligenceReferenceChoices, rememberDelivery, resolvePinnedSourcePath, resultProblem, selectExactText, validReadRange,
  type AnalystResult,
} from "../diligence-boundary.ts";
import { createSourceManifest, pinnedSourceRoots, readPinnedSources, type Source } from "../follow-up-sources.ts";
import { buildResumeFlow } from "../journal.ts";
import type { RunRow } from "../store.ts";

const doc = "room/report.md";
const second = "room/appendix.md";
const inventory = (...files: string[]) => ({ documents: files.map(file => ({ path: file, name: path.basename(file) })) });
const source = (document: string, text = "Financial results.\n", sha256 = "a".repeat(64)): Source =>
  ({ document, state: "searched", text, sha256 });
const reviewed = (pin: Source): AnalystResult => ({
  source: pin.document, sourceSha256: pin.sha256, status: "reviewed", parties: [],
  findings: [{ topic: "Financial results", severity: "MEDIUM", quote: "Financial results." }],
  missingMaterials: [], unsupported: [],
});

test("inventory resolves canonical aliases once and refuses paths without one pinned association", () => {
  const root = "/fixture";
  const pins = [source(doc), source(second), { ...source("room/README.md"), reason: "hidden entry or folder README" }];
  assert.deepEqual(bindInventory(inventory(`./${doc}`, root + "/" + second), root, root, pins).sources, pins.slice(0, 2));
  for (const invalid of ["", " ", "room\t/report.md", "room/a/../report.md", "room/report.md\u2028", "room/unknown.md", "room/README.md"]) {
    assert.throws(() => bindInventory(inventory(invalid), root, root, pins), /unambiguous paths/);
  }
  assert.throws(() => bindInventory(inventory(doc, root + "/" + doc), root, root, pins), /distinct documents/);
});

test("coverage accounts for the exact pinned room and rejects omitted readable entries", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inventory-coverage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  const excluded = "room/README.md";
  const unsupported = "room/image.pdf";
  const ambiguous = "room/room\u00a0notes.md";
  const unreadable = "room/empty.md";
  for (const file of [doc, second, excluded, unsupported, ambiguous, "other-matter.md"]) {
    fs.writeFileSync(path.join(root, file), "Financial results.\n");
  }
  fs.writeFileSync(path.join(root, unreadable), "");
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  const pins = readPinnedSources(root, manifest);
  const bind = (...files: string[]) => bindInventory(inventory(...files), root, root, pins, true);
  const checked = bind(doc, `./${second}`);
  assert.deepEqual(checked.sources.map(pin => pin.document), [doc, second]);
  assert.deepEqual(checked.coverage, [
    { document: excluded, status: "excluded", reason: "hidden entry or folder README" },
    { document: second, status: "accepted", reason: "classified pinned readable document" },
    { document: unreadable, status: "missing", reason: "missing, unstable or unreadable UTF-8" },
    { document: unsupported, status: "unsupported", reason: "unsupported file type" },
    { document: doc, status: "accepted", reason: "classified pinned readable document" },
    { document: ambiguous, status: "unsupported", reason: "filename is ambiguous for the native read tool" },
  ]);
  assert.deepEqual(JSON.parse(completeHandoff(checked, checked.sources.map(reviewed))).coverage, checked.coverage);
  for (const file of [excluded, unsupported, ambiguous, unreadable, "other-matter.md"]) {
    assert.throws(() => bind(doc, second, file), /unambiguous paths/);
  }
  assert.throws(() => bind(doc), error =>
    error instanceof InventoryCoverageError && error.message.includes(second) &&
    error.coverage.find(row => row.document === second)?.status === "missing");
  assert.throws(() => bind(), /omitted readable pinned documents/);
  assert.throws(() => bindInventory(inventory(), root, root, [{ document: second, text: "", state: "limit_exceeded", reason: "entry limit" }], true),
    /entry limit/);
});

test("complete handoff preserves ordered records and rejects missing, mismatched and oversized entries", () => {
  const pins = [source(doc), source(second, "Financial results.\n", "b".repeat(64))];
  const bound = bindInventory(inventory(doc, second), "/fixture", "/fixture", pins);
  const results = pins.map(reviewed);
  assert.deepEqual(JSON.parse(completeHandoff(bound, results)), { documents: bound.documents, findings: results });
  for (const invalid of [results.slice(0, 1), results.toReversed(), [results[0], { ...results[1], sourceSha256: "other" }]]) {
    assert.throws(() => completeHandoff(bound, invalid), /complete result/);
  }
  const manyPins = Array.from({ length: 24 }, (_, i) => source(`room/document-${i}.md`));
  const room = bindInventory(inventory(...manyPins.map(pin => pin.document)), "/fixture", "/fixture", manyPins);
  const oversized = manyPins.map(pin => {
    const result = reviewed(pin);
    result.findings = Array.from({ length: 24 }, (_, index) => ({
      ...result.findings[0], topic: `Item ${index + 1} ` + "Financial results. ".repeat(5),
      assessment: "Confirm the supporting ledger in counsel review. ".repeat(4),
    }));
    assert.equal(resultProblem(result, pin, 12 * 1024, () => true), undefined);
    return result;
  });
  assert.ok(room.perDocumentBytes < 12 * 1024);
  assert.throws(() => completeHandoff(room, oversized), /room budget/);
});

test("delivery requires pinned read bytes and supports legitimate continuation and truncation", () => {
  const text = "Introduction.\nFinancial results.\nAppendix.\n";
  assert.equal(validReadRange({ offset: 1, limit: 0 }), false);
  assert.equal(deliveredRead(text, {}, "", undefined), undefined);
  assert.equal(deliveredRead(text, {}, "[No source text.]", { truncation: { content: "", firstLineExceedsLimit: true } }), undefined);
  assert.equal(deliveredRead(text, { offset: 4 }, "", undefined), undefined);
  assert.equal(deliveredRead(text, { offset: 2 }, "Appendix.\n", undefined), undefined);
  const page1 = deliveredRead(text, { limit: 1 }, "Introduction.\n\n[3 more lines in file. Use offset=2 to continue.]", undefined);
  const page2 = deliveredRead(text, { offset: 2 }, "Financial results.\n\n[Showing lines 2-2 of 4. Use offset=3 to continue.]", {
    truncation: { content: "Financial results.", truncatedBy: "lines" },
  });
  assert.ok(page1 && page2);
  const ranges = rememberDelivery([page1], page2, text);
  assert.equal(text.slice(ranges[0].start, ranges[0].end), "Introduction.\nFinancial results.");
  const pin = source(doc, text);
  assert.match(resultProblem(reviewed(pin), pin, 1024, () => false)!, /supporting each submitted/);
  assert.equal(resultProblem(reviewed(pin), pin, 1024, value => ranges.some(r => text.slice(r.start, r.end).includes(value))), undefined);
});

test("delivery accepts a native read truncated at the byte limit", () => {
  const page = "Supporting records. ".repeat(1600);
  const source = page + "\n" + "Additional records. ".repeat(1600);
  const details = { truncation: { content: page, truncatedBy: "bytes" } };
  const output = page + "\n\n[Showing lines 1-1 of 2 (50.0KB limit). Use offset=2 to continue.]";
  assert.deepEqual(deliveredRead(source, {}, output, details), { start: 0, end: page.length });
});

test("exact selection copies a bounded literal or the entire unambiguous span between exact anchors", () => {
  const text = "NOVABRIDGE SOFTWARE INC.\n$6,001 thousand remains outstanding.\nNext section.";
  const whole = [{ start: 0, end: text.length }];
  assert.equal(selectExactText(text, whole, { kind: "party", start: "NOVABRIDGE", end: "INC." }), "NOVABRIDGE SOFTWARE INC.");
  assert.equal(selectExactText(text, whole, { kind: "party", start: "Novabridge Software Inc." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "$6,001 ... outstanding." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "$6,001", end: "outstanding." }), "$6,001 thousand remains outstanding.");
  const partial = [{ start: 0, end: text.indexOf("thousand") }, { start: text.indexOf("outstanding"), end: text.length }];
  assert.equal(selectExactText(text, partial, { kind: "quote", start: "$6,001", end: "outstanding." }), undefined);
  const ambiguous = "START One END START Two END";
  assert.equal(selectExactText(ambiguous, [{ start: 0, end: ambiguous.length }], { kind: "quote", start: "START", end: "END" }), undefined);
  const long = "A" + "x".repeat(159) + "B";
  assert.equal(selectExactText(long, [{ start: 0, end: long.length }], { kind: "party", start: "A", end: "B" }), undefined);
});

test("analyst results verify quotations, parties and locators on whole words only", () => {
  const text = "Section 4.2(a) grants Northwind Ltd a non-exclusive licence.\n" +
    "Consent shall not be unreasonably withheld.\nThe audited statements for fiscal 2024 were not provided.\n";
  const pin = source(doc, text);
  const withFinding = (finding: Partial<AnalystResult["findings"][number]>, extra: Partial<AnalystResult> = {}): AnalystResult => ({
    ...reviewed(pin), findings: [{ topic: "Licence", severity: "HIGH", quote: "a non-exclusive licence.", ...finding }], ...extra,
  });
  const problem = (result: AnalystResult) => resultProblem(result, pin, 12 * 1024, () => true);
  assert.equal(problem(withFinding({})), undefined);
  assert.equal(problem(withFinding({ quote: "Consent shall not be unreasonably withheld.", locator: "Section 4.2(a)" })), undefined);
  assert.equal(problem(withFinding({}, { parties: [{ name: "Northwind Ltd", role: "Licensor" }] })), undefined);
  for (const fabricated of [
    withFinding({ quote: "exclusive licence." }),
    withFinding({ quote: "reasonably withheld." }),
    withFinding({ quote: "-exclusive licence." }),
    withFinding({ quote: "a non-exclusive licence.", locator: "Section 4" }),
    withFinding({}, { parties: [{ name: "Northwind L", role: "Licensor" }] }),
    withFinding({}, { title: "rants Northwind" }),
  ]) assert.match(problem(fabricated)!, /only inside longer words/);
  assert.match(problem(withFinding({ quote: "an exclusive licence." }))!, /verbatim from the pinned original/);
  assert.match(problem(withFinding({ quote: " " }))!, /verbatim from the pinned original/);
  const missing = (material: string): AnalystResult => ({
    ...withFinding({}), missingMaterials: [{ material, quote: "The audited statements for fiscal 2024 were not provided." }],
  });
  assert.equal(problem(missing("audited statements")), undefined);
  for (const material of ["audit", "statement", "fiscal 202", " "]) assert.match(problem(missing(material))!, /named verbatim, on whole words/);
});

test("analyst results and selections keep a number's sign and leading decimal point", () => {
  const text = "The purchase price adjustment is -$10M at closing.\nInterest accrues at .5% per annum.\n";
  const pin = source(doc, text);
  const withQuote = (quote: string): AnalystResult => ({
    ...reviewed(pin), findings: [{ topic: "Price", severity: "HIGH", quote }],
  });
  const problem = (result: AnalystResult) => resultProblem(result, pin, 12 * 1024, () => true);
  assert.equal(problem(withQuote("-$10M at closing.")), undefined);
  assert.equal(problem(withQuote(".5% per annum.")), undefined);
  for (const quote of ["$10M at closing.", "10M at closing.", "5% per annum.", "adjustment is -"]) {
    assert.match(problem(withQuote(quote))!, /only inside longer words/, quote);
  }
  const whole = [{ start: 0, end: text.length }];
  assert.equal(deliveredWholeWords(text, whole, "$10M at closing."), false);
  assert.equal(deliveredWholeWords(text, whole, "-$10M at closing."), true);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "5%", end: "annum." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: ".5%", end: "annum." }), ".5% per annum.");
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "$10M", end: "closing." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "-$10M", end: "closing." }), "-$10M at closing.");
});

test("delivery and exact selection witness a value only where it is delivered on whole words", () => {
  const text = "The licence is non-exclusive licence terms.\nGrant: exclusive licence terms.\n";
  const firstLine = [{ start: 0, end: text.indexOf("\n") }];
  const whole = [{ start: 0, end: text.length }];
  // The only delivered copy sits inside "non-exclusive"; the whole-word copy on line 2 was never read.
  assert.equal(deliveredWholeWords(text, firstLine, "exclusive licence terms."), false);
  assert.equal(deliveredWholeWords(text, whole, "exclusive licence terms."), true);
  assert.equal(deliveredWholeWords(text, firstLine, "non-exclusive licence terms."), true);
  assert.equal(selectExactText(text, firstLine, { kind: "quote", start: "exclusive licence" }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "exclusive licence" }), "exclusive licence");
  assert.equal(selectExactText(text, firstLine, { kind: "quote", start: "exclusive", end: "terms." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "exclusive", end: "terms." }), "exclusive licence terms.");
  // Anchors are prefixes and suffixes of the span; only the span itself must start and end on whole words.
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "Grant: ex", end: "terms." }), "Grant: exclusive licence terms.");
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "rant:", end: "terms." }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "quote", start: "Grant:", end: "term" }), undefined);
  assert.equal(selectExactText(text, whole, { kind: "party", start: "licen" }), undefined);
  // A second end anchor counts toward ambiguity only when it is itself a whole word.
  const clause = "Buyer may terminate. Buyer may not be terminated.";
  const all = [{ start: 0, end: clause.length }];
  assert.equal(selectExactText(clause, all, { kind: "quote", start: "Buyer may", end: "terminate" }), "Buyer may terminate");
  const twice = "Buyer may terminate. Buyer may terminate.";
  assert.equal(selectExactText(twice, [{ start: 0, end: twice.length }], { kind: "quote", start: "Buyer", end: "terminate." }), undefined);
});

test("the analyst hook blocks a partial-word literal and never issues a partial-word selection", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-analyst-whole-words-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  fs.writeFileSync(path.join(root, doc), "Licensor grants a non-exclusive licence.\n");
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const select = registerDiligenceAnalyst({ on: (event: string, cb: any) => handlers.set(event, cb) } as any, () => ({
    projectDir: root,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: () => JSON.stringify(inventory(doc)),
  }) as any);
  const ctx = { cwd: root, sessionManager: { getSessionFile: () => "child", getSessionDir: () => "run" } };
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: analyst 0\nReview the source" }, ctx);
  assert.deepEqual(select({ kind: "quote", start: "exclusive licence." }, ctx), { status: "unsupported", reason: "requires_review" });
  assert.equal(select({ kind: "quote", start: "a non-exclusive licence." }, ctx).status, "exact");
  const pin = readPinnedSources(root, manifest)[0];
  const submit = (quote: string) => {
    const { sourceSha256, ...result } = reviewed(pin);
    result.findings = [{ topic: "Licence scope", severity: "HIGH", quote }];
    return handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input: { result } }, ctx);
  };
  assert.match(submit("exclusive licence.").reason, /only inside longer words/);
  assert.equal(submit("a non-exclusive licence."), undefined);
});

test("quote excerpts are stable for a delivered line and scoped to its run and source", () => {
  const first = "Statement with a figure of $6,001. ";
  const second = "Only the next line mentions a later payment.";
  const text = first + "\n" + second + "\n" + "x".repeat(401);
  const scope = ["run", doc, "digest"];
  const firstPage = [...deliveredQuoteSpans(text, { start: 0, end: first.length }, scope)];
  const all = [...deliveredQuoteSpans(text, { start: 0, end: text.length }, scope)];
  assert.equal(firstPage.length, 1);
  assert.deepEqual(firstPage, all.slice(0, 1));
  assert.deepEqual(all.map(span => span.text), [first.trim(), second]);
  assert.notEqual(all[0].selectionId, [...deliveredQuoteSpans(text, { start: 0, end: text.length }, ["other", doc, "digest"])][0].selectionId);
  assert.notEqual(all[0].selectionId, [...deliveredQuoteSpans(text, { start: 0, end: text.length }, ["run", "other.md", "digest"])][0].selectionId);
});

test("model reference choices preserve literal input and do not mutate the saved schema", () => {
  const selection = { type: "object", properties: { selectionId: { type: "string", pattern: "^id-[0-9]+$" } } };
  const evidence = () => ({ anyOf: [{ type: "string", maxLength: 160 }, selection] });
  const baseline = { properties: { result: { properties: {
    parties: { items: { properties: { name: evidence() } } },
    findings: { items: { properties: { quote: evidence() } } },
    missingMaterials: { items: { properties: { quote: { type: "string" } } } },
  } } } };
  const projected = projectDiligenceReferenceChoices(baseline, { party: [], quote: ["id-7", "wrong-format"] }) as any;
  const fields = projected.properties.result.properties;
  assert.deepEqual(fields.parties.items.properties.name.anyOf, [{ type: "string", maxLength: 160 }]);
  assert.deepEqual(fields.findings.items.properties.quote.anyOf[1].properties.selectionId.enum, ["id-7"]);
  assert.deepEqual(fields.missingMaterials.items.properties.quote, { type: "string" });
  assert.deepEqual(selection.properties.selectionId, { type: "string", pattern: "^id-[0-9]+$" });
});

test("analyst association is resolved through inventory and a changed snapshot blocks submission", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-analyst-boundary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  const file = path.join(root, doc);
  fs.writeFileSync(file, "Financial results.\n");
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  let runId = "run";
  let flowJson: string | null = null;
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const select = registerDiligenceAnalyst({ on: (event: string, cb: any) => handlers.set(event, cb) } as any, () => ({
    projectDir: root,
    runForSession: () => ({ id: runId, workflow: "due-diligence", source_manifest_json: manifest, flow_json: flowJson }),
    latestStepOutput: () => JSON.stringify(inventory(doc)),
  }) as any);
  const ctx = { cwd: root, sessionManager: { getSessionFile: () => "child", getSessionDir: () => "run" } };
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt }, ctx);
  const submit = () => {
    const { sourceSha256, ...result } = reviewed(source(doc));
    return handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input: { result } }, ctx);
  };
  const search = () => select({ kind: "quote", start: "Financial results." }, ctx);
  assert.throws(search, /only available during pinned document analysis/);
  assert.throws(() => start("Diligence boundary: analyst unknown"), /Invalid diligence stage/);
  assert.match(submit().reason, /Invalid diligence stage/);
  handlers.get("session_shutdown")!({}, ctx);
  assert.match(start("Diligence boundary: analyst 0\nReview the source").message.content, /Financial results\./);
  const selected = search();
  assert.equal(selected.status, "exact");
  assert.equal(selected.text, "Financial results.");
  assert.ok(selected.selectionId);
  assert.deepEqual(select({ kind: "quote", start: "Unverified." }, ctx), { status: "unsupported", reason: "requires_review" });
  const direct = reviewed(readPinnedSources(root, manifest)[0]);
  const submitReference = (selectionId: string, kind: "name" | "quote") => {
    const result = kind === "name"
      ? { ...direct, parties: [{ name: { selectionId }, role: "Issuer" }] }
      : { ...direct, findings: [{ ...direct.findings[0], quote: { selectionId } }] };
    const event = { toolName: "pi_agents_submit_result", input: { result } };
    return { decision: handlers.get("tool_call")!(event, ctx), result: event.input.result };
  };
  assert.deepEqual(submitReference(selected.selectionId, "quote"), { decision: undefined, result: direct });
  assert.match(submitReference(selected.selectionId, "name").decision.reason, /right kind/);
  runId = "different-run";
  assert.throws(search, /pin could not be verified/);
  assert.match(submitReference(selected.selectionId, "quote").decision.reason, /pin could not be verified/);
  runId = "run";
  handlers.get("session_shutdown")!({}, ctx);
  start("Diligence boundary: analyst 0\nReview the source");
  assert.match(submitReference(selected.selectionId, "quote").decision.reason, /from this analyst/);
  assert.equal(submit(), undefined);
  const distributedQuoteId = () => JSON.parse(start("Diligence boundary: analyst 0\nReview the source")
    .message.content.split("\n").at(-1)).selectionId as string;
  handlers.get("session_shutdown")!({}, ctx);
  assert.match(distributedQuoteId(), /^[0-9a-f-]{36}$/u);
  flowJson = JSON.stringify({ kind: "sequence", steps: [{ label: "analyse", body: { json: { properties: {
    findings: { items: { properties: { quote: { anyOf: [{ properties: { selectionId: {
      pattern: "^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|q[0-9a-f]{16})$",
    } } }] } } } },
  } } } }] });
  handlers.get("session_shutdown")!({}, ctx);
  const firstAlias = distributedQuoteId();
  assert.match(firstAlias, /^q[0-9a-f]{16}$/u);
  assert.deepEqual(submitReference(firstAlias, "quote"), { decision: undefined, result: direct });
  handlers.get("session_shutdown")!({}, ctx);
  const nextAlias = distributedQuoteId();
  assert.notEqual(nextAlias, firstAlias);
  assert.match(submitReference(firstAlias, "quote").decision.reason, /from this analyst/);
  assert.deepEqual(submitReference(nextAlias, "quote"), { decision: undefined, result: direct });
  fs.writeFileSync(file, "Updated results.\n");
  assert.throws(search, /pin could not be verified/);
  assert.match(submit().reason, /pin could not be verified/);
});

test("rejected quotes suggest only contiguous delivered source text", () => {
  const original = "The tenant may renew the lease if written notice is timely.";
  const pin = { ...source(doc), text: original };
  const result = reviewed(pin);
  result.findings[0].quote = "The tenant may renew the lease if approval is timely.";
  const full = resultProblem(result, pin, 2000, value => original.includes(value));
  assert.match(full ?? "", /findings\[0\]\.quote: "The tenant may renew the lease if"/);
  assert.doesNotMatch(resultProblem(result, pin, 2000, () => false) ?? "", /Exact delivered fragments/);
  assert.equal(result.findings[0].quote, "The tenant may renew the lease if approval is timely.");
  assert.match(resultProblem(result, pin, 1, () => true) ?? "", /by \d+ bytes after quote selections are expanded/);
});

test("a rejected missing-material quote is offered as exact source text that still names the material", () => {
  const original = 'Schedule B defining "permitted liens" has not been finalized. The parties must agree whether "permitted liens" covers (i) tax liens, (ii) purchase-money liens, or (iii) statutory liens.\n';
  const pin = { ...source(doc), text: original };
  const result: AnalystResult = {
    ...reviewed(pin),
    findings: [],
    missingMaterials: [{
      material: "Schedule B",
      // Straight single quotes for the source's double quotes, and "..." joining two passages.
      quote: "Schedule B defining 'permitted liens' has not been finalized. The parties must agree whether 'permitted liens' covers (i) tax liens... or (iii) statutory liens.",
    }],
  };
  const message = resultProblem(result, pin, 4000, value => original.includes(value)) ?? "";
  const offered = /missingMaterials\[0\]\.quote: ("(?:[^"\\]|\\.)*")/u.exec(message);
  assert.ok(offered, message);
  const fragment = JSON.parse(offered[1]) as string;
  assert.ok(original.includes(fragment), "the offered fragment is not exact source text");
  assert.match(fragment, /^Schedule B defining "permitted liens" has not been finalized\./u);
  result.missingMaterials[0].material = "Schedule B (Lien Register)";
  assert.match(resultProblem(result, pin, 4000, value => original.includes(value)) ?? "",
    /\(does not name the material "Schedule B \(Lien Register\)" verbatim; it names "Schedule B", so use that as the material/u);
  result.missingMaterials[0].material = "Schedule B";
  // Following the offer clears both the verbatim rule and the material-name rule.
  result.missingMaterials[0].quote = fragment;
  assert.equal(resultProblem(result, pin, 4000, value => original.includes(value)), undefined);
  // Quote-mark folding only locates text: an unfixed quote is still rejected.
  result.missingMaterials[0].quote = "Schedule B defining 'permitted liens' has not been finalized.";
  assert.match(resultProblem(result, pin, 4000, () => true) ?? "", /verbatim from the pinned original/);
});

test("a fragment that drops the missing material's name says so", () => {
  const original = "The parties must agree prior to execution whether the lien register is complete. Schedule B is attached.\n";
  const pin = { ...source(doc), text: original };
  const result: AnalystResult = {
    ...reviewed(pin),
    findings: [],
    missingMaterials: [{ material: "Schedule B", quote: "Schedule B was never delivered. The parties must agree prior to execution whether" }],
  };
  const message = resultProblem(result, pin, 4000, () => true) ?? "";
  assert.match(message, /missingMaterials\[0\]\.quote: "The parties must agree prior to execution whether" \(does not name the material "Schedule B" verbatim/u);
});

test("a missing material not named in its quotation is told which of its words the quotation names", () => {
  const text = 'Schedule B defining "permitted liens" has not been finalized.\n';
  const pin = source(doc, text);
  const missing = (material: string): AnalystResult => ({
    ...reviewed(pin), findings: [], missingMaterials: [{ material, quote: 'Schedule B defining "permitted liens" has not been finalized.' }],
  });
  const problem = (result: AnalystResult) => resultProblem(result, pin, 4000, () => true) ?? "";
  assert.equal(resultProblem(missing("Schedule B"), pin, 4000, () => true), undefined);
  assert.match(problem(missing("Schedule B (Lien Register)")),
    /missingMaterials\[0\]\.material \("Schedule B \(Lien Register\)": its quotation names only "Schedule B"\)/u);
  assert.match(problem(missing("Schedule B — Lien Register")), /its quotation names only "Schedule B"/u);
  assert.match(problem(missing("Escrow agreement")), /its quotation names none of these words/u);
  assert.match(problem(missing("Schedule B (Lien Register)")), /Keep the same quotation and copy the material name from its words/u);
  // The hint never relaxes the rule: a partial name is still rejected.
  assert.match(problem(missing("Schedule B (Lien Register)")), /named verbatim, on whole words/u);
});

test("analyst retries include schema-invalid submissions and stop with a native error", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-analyst-retries-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  fs.writeFileSync(path.join(root, doc), "The provider delivers the goods.\n");
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  const handlers = new Map<string, Function>();
  const api = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
    getActiveTools: () => ["read", "pi_agents_submit_result"],
  };
  registerDiligenceAnalyst(api as any, () => ({
    projectDir: root,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: () => JSON.stringify(inventory(doc)),
  }) as any);
  const start = () => handlers.get("before_agent_start")!(
    { prompt: "Diligence boundary: analyst 0" },
    { cwd: root, sessionManager: { getSessionFile: () => "child", getSessionDir: () => root } },
  );
  const submit = (arguments_: object) => handlers.get("message_end")!({ message: {
    role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", name: "pi_agents_submit_result", id: "call", arguments: arguments_ },
    ],
  } });
  start();
  for (let i = 0; i < 6; i++) assert.equal(submit({ result: { source: doc } }), undefined);
  const stopped = submit({ result: {} }).message;
  assert.equal(stopped.stopReason, "toolUse");
  assert.equal(stopped.content[0].name, "pi_agents_submit_result");
  assert.deepEqual(Object.keys(stopped.content[0].arguments), ["error"]);
  assert.match(stopped.content[0].arguments.error.reason, /after 6 attempts/);
  assert.equal(submit({ error: { reason: "Unable to verify" } }), undefined);
  handlers.get("session_shutdown")!();
  start();
  assert.equal(submit({ result: {} }), undefined);
});

test("resume checks inventory edits before relaunching the analyst map", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-analyst-resume-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  fs.writeFileSync(path.join(root, doc), "Financial results.\n");
  const run = {
    workflow: "due-diligence", params_json: "{}",
    source_manifest_json: createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } }),
    flow_json: JSON.stringify({ kind: "sequence", steps: [
      { kind: "agent", as: "inventory" },
      { kind: "map", as: "findings", body: { task: "Diligence boundary: analyst {index}" } },
      { kind: "agent", as: "gate1" },
    ] }),
  } as RunRow;
  const completed = new Map<number, unknown>([[0, inventory(doc)]]);
  assert.equal(buildResumeFlow(run, completed, new Map(), root).resumeAt, 1);
  assert.throws(() => buildResumeFlow(run, completed, new Map([[0, inventory(second)]]), root), /unambiguous paths/);
  assert.throws(() => buildResumeFlow(run, completed, new Map([[1, []]]), root), /complete result/);
});

test("v2 resume requires completed coverage and preserves legacy partial inventories", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inventory-resume-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  for (const file of [doc, second]) fs.writeFileSync(path.join(root, file), "Financial results.\n");
  const flow = { kind: "sequence", steps: [
    { kind: "agent", as: "inventory", task: INVENTORY_HEADER },
    { kind: "map", as: "findings", body: { task: "Diligence boundary: analyst {index}" } },
    { kind: "switch", as: "gate1", on: "{params.run_id}", else: { kind: "agent", task: "Review {params.context}" } },
  ] };
  const saved = () => JSON.stringify({ kind: "workflow", body: flow,
    paramDefs: [{ name: "run_id", default: "" }, { name: "context", default: "Default context" }] });
  const run = {
    workflow: "due-diligence", params_json: '{"run_id":"app-run"}', flow_json: saved(),
    source_manifest_json: createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } }),
  } as RunRow;
  const partial = new Map<number, unknown>([[0, inventory(doc)]]);
  const complete = new Map<number, unknown>([[0, inventory(doc, second)]]);
  const resume = buildResumeFlow(run, complete, new Map(), root);
  assert.equal(resume.resumeAt, 1);
  assert.equal(resume.resumeOffset, -1);
  assert.deepEqual(resume.flow.steps[0], { kind: "value", as: "resumeParams", label: "resume:params",
    value: { run_id: "app-run", context: "Default context" } });
  assert.deepEqual(resume.flow.steps[3], { kind: "switch", as: "gate1", on: "{resumeParams.run_id}",
    else: { kind: "agent", task: "Review Default context" } });
  assert.throws(() => buildResumeFlow(run, partial, new Map(), root), /omitted readable pinned documents/);
  for (const index of [0, 1]) {
    assert.throws(() => buildResumeFlow(run, complete, new Map([[index, complete.get(0)]]), root), /Remove the Due Diligence.*override/);
  }
  flow.steps[0].task = "Diligence boundary: inventory";
  assert.equal(buildResumeFlow({ ...run, flow_json: saved() }, partial, new Map(), root).resumeAt, 1);
});

test("pinned reads require successful canonical containment checks", t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-pin-containment-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const room = path.join(root, "room");
  const file = path.join(root, doc);
  fs.mkdirSync(room);
  fs.writeFileSync(file, "Financial results.\n");
  const pins = [source(doc)];
  const resolve = () => resolvePinnedSourcePath(doc, root, root, pins, [room]);

  assert.equal(resolve(), file);
  const realpath = fs.realpathSync.native;
  let failedPath: string;
  let canonicalFile = file;
  t.mock.method(fs.realpathSync, "native", (input: string) => {
    if (input === failedPath) throw Object.assign(new Error("Filesystem lookup failed"), { code: "ENOENT" });
    if (input === file) return canonicalFile;
    return realpath(input);
  });
  for (failedPath of [file, room]) {
    assert.equal(resolve(), undefined);
  }
  failedPath = "";
  canonicalFile = path.join(root, "other-room", "report.md");
  assert.equal(resolve(), undefined);
});

test("resolvePinnedSourcePath safely resolves unprefixed matter-relative paths without escaping matter root", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-resolve-pinned-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realRoot = fs.realpathSync.native(root);
  fs.mkdirSync(path.join(realRoot, "room/sub-a"), { recursive: true });
  fs.mkdirSync(path.join(realRoot, "room/sub-b"), { recursive: true });
  const bigBody = "Section 1. Summary.\n" + "Detail line.\n".repeat(700);
  fs.writeFileSync(path.join(realRoot, "room/01-term-sheet.md"), bigBody);
  fs.writeFileSync(path.join(realRoot, "room/sub-a/notes.md"), "Sub A notes.\n");
  fs.writeFileSync(path.join(realRoot, "room/sub-b/notes.md"), "Sub B notes.\n");
  fs.writeFileSync(path.join(realRoot, "secret.md"), "Outside matter root.\n");

  const manifest = createSourceManifest(realRoot, { workflow: "due-diligence", params: { target: "room" } });
  const pins = readPinnedSources(realRoot, manifest);
  const termPin = pins.find(p => p.document === "room/01-term-sheet.md")!;
  const subAPin = pins.find(p => p.document === "room/sub-a/notes.md")!;

  // Exact canonical and safe unprefixed paths inside the pinned matter directory resolve cleanly.
  assert.equal(resolvePinnedSourcePath("room/01-term-sheet.md", realRoot, realRoot, [termPin]), path.join(realRoot, "room/01-term-sheet.md"));
  assert.equal(resolvePinnedSourcePath("./room/01-term-sheet.md", realRoot, realRoot, [termPin]), path.join(realRoot, "room/01-term-sheet.md"));
  assert.equal(resolvePinnedSourcePath("01-term-sheet.md", realRoot, realRoot, [termPin]), path.join(realRoot, "room/01-term-sheet.md"));
  assert.equal(resolvePinnedSourcePath("./01-term-sheet.md", realRoot, realRoot, [termPin]), path.join(realRoot, "room/01-term-sheet.md"));
  assert.equal(resolvePinnedSourcePath("sub-a/notes.md", realRoot, realRoot, pins), path.join(realRoot, "room/sub-a/notes.md"));

  // Ambiguous bare basename across two subdirectories fails closed.
  assert.equal(resolvePinnedSourcePath("notes.md", realRoot, realRoot, pins), undefined);
  // Single-source analyst pin for sub-a/notes.md is unambiguous.
  assert.equal(resolvePinnedSourcePath("notes.md", realRoot, realRoot, [subAPin]), path.join(realRoot, "room/sub-a/notes.md"));

  // Traversal, escaping matter root, backslashes, and unpinned files are always rejected.
  for (const bad of ["../secret.md", "room/../secret.md", "room/../room/01-term-sheet.md", "sub-a\\notes.md", "secret.md", "/etc/passwd", "", " "]) {
    assert.equal(resolvePinnedSourcePath(bad, realRoot, realRoot, pins), undefined, `must reject ${JSON.stringify(bad)}`);
  }

  // Analyst read hook rewrites safe unprefixed filename to canonical pinned file and blocks escapes.
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  registerDiligenceAnalyst({ on: (event: string, cb: any) => handlers.set(event, cb) } as any, () => ({
    projectDir: realRoot,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: () => JSON.stringify(inventory("room/01-term-sheet.md")),
  }) as any);
  const ctx = { cwd: realRoot, sessionManager: { getSessionFile: () => "child", getSessionDir: () => "run" } };
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: analyst 0\nReview the source" }, ctx);

  const okRead = { toolName: "read", toolCallId: "read-1", input: { path: "01-term-sheet.md", offset: 1, limit: 10 } };
  assert.equal(handlers.get("tool_call")!(okRead, ctx), undefined);
  assert.equal(okRead.input.path, path.join(realRoot, "room/01-term-sheet.md"));

  const otherRead = { toolName: "read", toolCallId: "other-read", input: { path: "other.md", offset: 1, limit: 10 } };
  assert.deepEqual(handlers.get("tool_call")!(otherRead, ctx), {
    block: true, reason: 'Read only the requested pinned source "room/01-term-sheet.md".',
  });

  const escapeRead = { toolName: "read", toolCallId: "read-2", input: { path: "../secret.md", offset: 1, limit: 10 } };
  const blocked = handlers.get("tool_call")!(escapeRead, ctx);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /room\/01-term-sheet\.md/);

  // Wrong result.source still blocks, while naming the exact expected pinned path.
  const wrongPath = resultProblem({ ...reviewed(termPin), source: "01-term-sheet.md" }, termPin, 12 * 1024, () => true);
  assert.match(wrongPath ?? "", /exact pinned source path "room\/01-term-sheet\.md"/);
});

test("resolvePinnedSourcePath accepts external pinned rooms outside projectDir while strictly blocking escapes", t => {
  const projectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-project-root-")));
  const externalRoom = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-room-")));
  const siblingRoom = `${externalRoom}-other`;
  fs.mkdirSync(siblingRoom, { recursive: true });
  const outsideSecret = path.join(os.tmpdir(), `pi-outside-secret-${process.pid}-${Date.now()}.md`);
  t.after(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(externalRoom, { recursive: true, force: true });
    fs.rmSync(siblingRoom, { recursive: true, force: true });
    fs.rmSync(outsideSecret, { force: true });
  });

  fs.mkdirSync(path.join(externalRoom, "sub-a"), { recursive: true });
  fs.mkdirSync(path.join(externalRoom, "sub-b"), { recursive: true });
  const bigBody = "Section 1. Summary.\n" + "Detail line.\n".repeat(700);
  const extTermPath = path.join(externalRoom, "01-term-sheet.md");
  const extSubAPath = path.join(externalRoom, "sub-a/notes.md");
  const extSubBPath = path.join(externalRoom, "sub-b/notes.md");
  const siblingDocPath = path.join(siblingRoom, "01-term-sheet.md");
  const projectSecretPath = path.join(projectDir, "project-secret.md");

  fs.writeFileSync(extTermPath, bigBody);
  fs.writeFileSync(extSubAPath, "Sub A external notes.\n");
  fs.writeFileSync(extSubBPath, "Sub B external notes.\n");
  fs.writeFileSync(siblingDocPath, "Sibling room document.\n");
  fs.writeFileSync(outsideSecret, "Outside secret.\n");
  fs.writeFileSync(projectSecretPath, "Project secret.\n");
  fs.symlinkSync(outsideSecret, path.join(externalRoom, "escape-link.md"));
  fs.symlinkSync(siblingRoom, path.join(externalRoom, "link-dir"));

  const manifest = createSourceManifest(projectDir, { workflow: "due-diligence", params: { target: externalRoom } });
  const pins = readPinnedSources(projectDir, manifest);
  const roots = pinnedSourceRoots(manifest);
  const termPin = pins.find(p => p.state === "searched" && path.resolve(projectDir, p.document) === extTermPath)!;
  const subAPin = pins.find(p => p.state === "searched" && path.resolve(projectDir, p.document) === extSubAPath)!;
  assert.ok(termPin && subAPin);
  assert.ok(termPin.document.startsWith(".."), "external room source path should be outside projectDir");

  // Accepts canonical relative, absolute, and safe unprefixed matter-relative paths (with or without explicit roots).
  for (const r of [roots, undefined]) {
    assert.equal(resolvePinnedSourcePath(termPin.document, projectDir, projectDir, pins, r), extTermPath);
    assert.equal(resolvePinnedSourcePath(extTermPath, projectDir, projectDir, pins, r), extTermPath);
    assert.equal(resolvePinnedSourcePath("01-term-sheet.md", projectDir, projectDir, [termPin], r), extTermPath);
    assert.equal(resolvePinnedSourcePath("./01-term-sheet.md", projectDir, projectDir, [termPin], r), extTermPath);
    assert.equal(resolvePinnedSourcePath("sub-a/notes.md", projectDir, projectDir, pins, r), extSubAPath);
    assert.equal(resolvePinnedSourcePath("notes.md", projectDir, projectDir, [subAPin], r), extSubAPath);
    assert.equal(resolvePinnedSourcePath("notes.md", projectDir, projectDir, pins, r), undefined);
  }
  // With explicit pinned roots, single-source analyst pin also resolves subdir-relative paths cleanly.
  assert.equal(resolvePinnedSourcePath("sub-a/notes.md", projectDir, projectDir, [subAPin], roots), extSubAPath);

  // Strictly blocks traversal, sibling prefix collisions, symlink escapes, and unrelated absolute paths.
  for (const bad of [
    "../secret.md",
    `../${path.basename(siblingRoom)}/01-term-sheet.md`,
    "sub-a/../01-term-sheet.md",
    "escape-link.md",
    "link-dir/01-term-sheet.md",
    siblingDocPath,
    outsideSecret,
    projectSecretPath,
    "/etc/passwd",
  ]) {
    assert.equal(resolvePinnedSourcePath(bad, projectDir, projectDir, pins, roots), undefined, `must reject ${JSON.stringify(bad)}`);
  }

  // Even if forged searched sources point at a sibling prefix collision or symlink escape, containment rejects them.
  const forgedSibling: Source = { document: path.relative(projectDir, siblingDocPath), state: "searched", text: "Sibling", sha256: "b".repeat(64) };
  const forgedSymlinkFile: Source = { document: path.relative(projectDir, path.join(externalRoom, "escape-link.md")), state: "searched", text: "Secret", sha256: "c".repeat(64) };
  const forgedSymlinkDir: Source = { document: path.relative(projectDir, path.join(externalRoom, "link-dir/01-term-sheet.md")), state: "searched", text: "Sibling", sha256: "d".repeat(64) };
  assert.equal(resolvePinnedSourcePath(siblingDocPath, projectDir, projectDir, [forgedSibling], roots), undefined);
  assert.equal(resolvePinnedSourcePath("01-term-sheet.md", projectDir, projectDir, [forgedSibling], roots), undefined);
  assert.equal(resolvePinnedSourcePath("escape-link.md", projectDir, projectDir, [forgedSymlinkFile], roots), undefined);
  assert.equal(resolvePinnedSourcePath("link-dir/01-term-sheet.md", projectDir, projectDir, [forgedSymlinkDir], roots), undefined);

  // End-to-end analyst hook works cleanly for an external pinned room and blocks escapes.
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  registerDiligenceAnalyst({ on: (event: string, cb: any) => handlers.set(event, cb) } as any, () => ({
    projectDir,
    runForSession: () => ({ id: "ext-run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: () => JSON.stringify(inventory(termPin.document)),
  }) as any);
  const ctx = { cwd: projectDir, sessionManager: { getSessionFile: () => "ext-child", getSessionDir: () => "ext-run" } };
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: analyst 0\nReview the source" }, ctx);

  const okExternalRead = { toolName: "read", toolCallId: "ext-read-1", input: { path: "01-term-sheet.md", offset: 1, limit: 10 } };
  assert.equal(handlers.get("tool_call")!(okExternalRead, ctx), undefined);
  assert.equal(okExternalRead.input.path, extTermPath);

  const blockedSiblingRead = { toolName: "read", toolCallId: "ext-read-2", input: { path: siblingDocPath, offset: 1, limit: 10 } };
  assert.equal(handlers.get("tool_call")!(blockedSiblingRead, ctx)?.block, true);
});
