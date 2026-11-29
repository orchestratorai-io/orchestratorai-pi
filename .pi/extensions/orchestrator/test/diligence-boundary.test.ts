import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { registerDiligenceAnalyst } from "../diligence-analyst.ts";
import {
  bindInventory, completeHandoff, deliveredQuoteSpans, deliveredRead, INVENTORY_HEADER, InventoryCoverageError, projectDiligenceReferenceChoices, rememberDelivery, resultProblem, selectExactText, validReadRange,
  type AnalystResult,
} from "../diligence-boundary.ts";
import { createSourceManifest, readPinnedSources, type Source } from "../follow-up-sources.ts";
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
