// Every production read of a stored JSON column outside the run store (saved
// workflow, saved parameters, journaled diligence step results) must fail closed
// on a malformed or wrong-type payload with a CorruptRecordError that never
// quotes the stored text, and must still accept every valid record.
// Run: npm test (from .pi/extensions/orchestrator).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerDiligenceAnalyst } from "../diligence-analyst.ts";
import { allowsShortQuoteIds, hasPinnedInventory, INVENTORY_HEADER } from "../diligence-boundary.ts";
import { createSourceManifest } from "../follow-up-sources.ts";
import { buildResumeFlow } from "../journal.ts";
import { DEFAULT_MATTER_RECORD, matterRecordLaunch } from "../matter-record-write.ts";
import { buildVerifiedDiligenceQuotes } from "../report-grounding.ts";
import { RunStore, type RunRow } from "../store.ts";
import { CorruptRecordError, parseStoredObject } from "../stored-json.ts";

// Stored payloads that carry a matter path. V8's own SyntaxError quotes its
// input, so none of this text may reach an error or warning.
const STORED_PATH = "/srv/matter-x/closing-memo.md";
const MALFORMED = [`{"target":"${STORED_PATH}"`, `{"kind":"sequence","steps":["${STORED_PATH}"`, "{bad", "", "nul", `[{"source":"${STORED_PATH}"`];
const NOT_OBJECTS = ["null", "0", "42", "true", "\"matter-x\"", "[]", `["${STORED_PATH}"]`];
const LEAK = /matter-x|closing-memo|\{bad|"target"|"kind"|"source"|Unexpected (token|end|non-whitespace)|not valid JSON|\/Users\/|\/home\//;

function corrupt(pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof CorruptRecordError, `expected CorruptRecordError, got ${String(error)}`);
    assert.ok(error instanceof SyntaxError);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, LEAK);
    return true;
  };
}

function tempDir(t: { after: (fn: () => void) => void }, tag: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ------------------------------------------------------------- stored-json

test("parseStoredObject returns a stored object and rejects malformed text or any non-object value", () => {
  assert.deepEqual(parseStoredObject("{\"a\":\"b\"}", "The record is unreadable."), { a: "b" });
  assert.deepEqual(parseStoredObject("{}", "The record is unreadable."), {});
  for (const raw of [...MALFORMED, ...NOT_OBJECTS]) {
    assert.throws(() => parseStoredObject(raw, "The record is unreadable."), corrupt(/^The record is unreadable\.$/), `raw ${JSON.stringify(raw)}`);
  }
});

// ---------------------------------------------------------------- journal

const FLOW = {
  kind: "workflow",
  body: { kind: "sequence", steps: [
    { kind: "agent", as: "review", task: "Review {params.document}" },
    { kind: "agent", as: "summary", task: "Summarise {review} for {params.audience}" },
  ] },
  paramDefs: [{ name: "document" }, { name: "audience", default: "the partner" }],
};
const resumeRun = (overrides: Partial<RunRow> = {}) => ({
  workflow: "contract-review", source_manifest_json: null,
  flow_json: JSON.stringify(FLOW), params_json: JSON.stringify({ document: "a.md" }), ...overrides,
}) as RunRow;
const done = () => new Map<number, unknown>([[0, "Reviewed."]]);

test("resume accepts valid saved parameters, including an empty object and parameters with no defaults", () => {
  const resume = buildResumeFlow(resumeRun(), done(), new Map());
  assert.equal(resume.resumeAt, 1);
  assert.equal((resume.flow.steps.at(-1) as { task: string }).task, "Summarise {review} for the partner");
  const empty = buildResumeFlow(resumeRun({ params_json: "{}" }), done(), new Map());
  assert.equal(empty.resumeAt, 1);
  assert.equal(buildResumeFlow(resumeRun({ flow_json: JSON.stringify({ ...FLOW, paramDefs: null }) }), done(), new Map()).resumeAt, 1);
  const bare = buildResumeFlow(resumeRun({ flow_json: JSON.stringify({ kind: "sequence", steps: FLOW.body.steps }) }), done(), new Map());
  assert.equal(bare.resumeAt, 1);
});

test("resume fails closed on malformed or non-object saved parameters without quoting them", () => {
  for (const params_json of [...MALFORMED, ...NOT_OBJECTS]) {
    assert.throws(() => buildResumeFlow(resumeRun({ params_json }), done(), new Map()),
      corrupt(/saved parameters are unreadable/), `params_json ${JSON.stringify(params_json)}`);
  }
});

test("resume fails closed on a malformed or wrong-shape saved workflow without quoting it", () => {
  const wrongShape = [
    ...NOT_OBJECTS,
    JSON.stringify({ ...FLOW, paramDefs: 5 }),
    JSON.stringify({ ...FLOW, paramDefs: { name: "document" } }),
    JSON.stringify({ ...FLOW, paramDefs: [null] }),
    JSON.stringify({ ...FLOW, paramDefs: [{ name: 7 }] }),
    JSON.stringify({ ...FLOW, body: { kind: "sequence", steps: [null, FLOW.body.steps[1]] } }),
    JSON.stringify({ ...FLOW, body: { kind: "sequence", steps: [STORED_PATH, FLOW.body.steps[1]] } }),
  ];
  for (const flow_json of [...MALFORMED.filter(Boolean), ...wrongShape]) {
    assert.throws(() => buildResumeFlow(resumeRun({ flow_json }), done(), new Map()),
      corrupt(/saved workflow is unreadable/), `flow_json ${JSON.stringify(flow_json)}`);
  }
  // A due-diligence run reads the same flow again to look for a pinned inventory.
  for (const flow_json of [MALFORMED[1], "null", "[]"]) {
    assert.throws(() => buildResumeFlow(resumeRun({ workflow: "due-diligence", flow_json }), done(), new Map()),
      corrupt(/saved workflow is unreadable/));
  }
  // An object that parses but holds no resumable steps keeps its existing message.
  assert.throws(() => buildResumeFlow(resumeRun({ flow_json: "{}" }), done(), new Map()), /no resumable flow/);
});

// ------------------------------------------------------- diligence-boundary

test("saved-flow checks fail closed on a malformed or non-object flow and still read valid flows", () => {
  const pinned = JSON.stringify({ kind: "workflow", body: { kind: "sequence", steps: [{ as: "inventory", task: INVENTORY_HEADER }] } });
  assert.equal(hasPinnedInventory(pinned), true);
  assert.equal(hasPinnedInventory(JSON.stringify({ kind: "sequence", steps: [{ as: "inventory", task: "Other" }] })), false);
  assert.equal(hasPinnedInventory(JSON.stringify({ kind: "agent" })), false);
  assert.equal(hasPinnedInventory(null), false);
  assert.equal(hasPinnedInventory(""), false);
  assert.equal(allowsShortQuoteIds(pinned), false);
  assert.equal(allowsShortQuoteIds(null), false);
  for (const flow of [...MALFORMED.filter(Boolean), ...NOT_OBJECTS]) {
    assert.throws(() => hasPinnedInventory(flow), corrupt(/saved workflow is unreadable/), `flow ${JSON.stringify(flow)}`);
    assert.throws(() => allowsShortQuoteIds(flow), corrupt(/saved workflow is unreadable/), `flow ${JSON.stringify(flow)}`);
  }
});

// ------------------------------------------------------- diligence-analyst

const doc = "room/report.md";
const inventory = { documents: [{ path: doc, name: "report.md" }] };

function analystHarness(t: { after: (fn: () => void) => void }, outputs: { inventory?: string; findings?: string }) {
  const root = tempDir(t, "analyst-stored");
  fs.mkdirSync(path.join(root, "room"));
  fs.writeFileSync(path.join(root, doc), "Financial results.\n");
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  registerDiligenceAnalyst({ on: (event: string, cb: any) => handlers.set(event, cb) } as any, () => ({
    projectDir: root,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: (_id: string, label: string) => label === "inventory" ? outputs.inventory : outputs.findings,
  }) as any);
  const ctx = { cwd: root, sessionManager: { getSessionFile: () => "child", getSessionDir: () => "run" } };
  return (prompt: string) => {
    handlers.get("session_shutdown")!({}, ctx);
    return handlers.get("before_agent_start")!({ prompt }, ctx);
  };
}

test("an analyst stage reads a valid journaled inventory and fails closed on a malformed one", t => {
  const start = analystHarness(t, { inventory: JSON.stringify(inventory) });
  assert.match(start("Diligence boundary: analyst 0").message.content, /Financial results\./);
  for (const raw of MALFORMED.filter(Boolean)) {
    const bad = analystHarness(t, { inventory: raw });
    assert.throws(() => bad("Diligence boundary: analyst 0"), corrupt(/saved diligence inventory is unreadable/), `inventory ${JSON.stringify(raw)}`);
  }
  // Wrong-type inventories and a missing one still fail the inventory check.
  for (const raw of [...NOT_OBJECTS, "{}", undefined]) {
    const bad = analystHarness(t, { inventory: raw });
    assert.throws(() => bad("Diligence boundary: analyst 0"), /Diligence inventory must identify distinct documents/);
  }
});

test("a review stage fails closed on malformed or wrong-type journaled findings", t => {
  const findings = [{
    source: doc, status: "reviewed", parties: [], findings: [], missingMaterials: [], unsupported: [],
  }];
  const good = analystHarness(t, { inventory: JSON.stringify(inventory), findings: JSON.stringify(findings) });
  // A valid-shape handoff reaches per-result verification (this one lacks the source hash).
  assert.throws(() => good("Diligence boundary: review"), /one complete result for each pinned inventory entry/);
  for (const raw of MALFORMED.filter(Boolean)) {
    const bad = analystHarness(t, { inventory: JSON.stringify(inventory), findings: raw });
    assert.throws(() => bad("Diligence boundary: review"), corrupt(/saved diligence findings are unreadable/), `findings ${JSON.stringify(raw)}`);
  }
  for (const raw of [...NOT_OBJECTS, "{}", JSON.stringify({ findings }), undefined]) {
    const bad = analystHarness(t, { inventory: JSON.stringify(inventory), findings: raw });
    assert.throws(() => bad("Diligence boundary: review"), /one complete result for each pinned inventory entry/, `findings ${JSON.stringify(raw)}`);
  }
});

// -------------------------------------------------------- report-grounding

test("verified-quote context never echoes malformed journaled findings and never drops a wrong-type payload silently", t => {
  const cwd = tempDir(t, "grounding-stored");
  fs.mkdirSync(path.join(cwd, "room"));
  fs.writeFileSync(path.join(cwd, "room", "agreement.md"), "Liability is capped at three months of fees paid under the applicable order.\n");
  const db = new RunStore(cwd);
  t.after(() => db.close());
  let n = 0;
  const build = (detail: string) => {
    const id = `dd-${n++}`;
    db.createRun({ id, workflow: "due-diligence", title: "DD", params: { target: "room" } });
    db.appendEvent({ runId: id, type: "node_session", summary: "Report", detail: `${id}-session` });
    db.appendEvent({ runId: id, type: "node_completed", label: "analyse", outputName: "findings", summary: "Findings", detail });
    const warnings: string[] = [];
    const out = buildVerifiedDiligenceQuotes(
      { cwd, sessionManager: { getSessionFile: () => `${id}-session`, getSessionDir: () => cwd } } as any,
      () => db,
      { includeFullSources: true, onWarning: (message) => warnings.push(message) },
    );
    return { out, warnings };
  };
  for (const raw of MALFORMED.filter(Boolean)) {
    const { out, warnings } = build(raw);
    assert.equal(out, undefined);
    assert.equal(warnings.length, 1, `findings ${JSON.stringify(raw)}`);
    assert.match(warnings[0], /Failed to build verified diligence quote\/source context: The saved diligence findings are unreadable/);
    assert.doesNotMatch(warnings[0], LEAK);
  }
  for (const raw of NOT_OBJECTS.filter(raw => !raw.startsWith("[")).concat("{}")) {
    const { out, warnings } = build(raw);
    assert.equal(warnings.length, 1, `findings ${JSON.stringify(raw)}`);
    assert.match(warnings[0], /Unexpected non-array diligence findings payload/);
    assert.doesNotMatch(warnings[0], LEAK);
    // The pinned source text for claim verification is still supplied.
    assert.match(out ?? "", /Liability is capped at three months of fees/);
  }
});

// ----------------------------------------------------- matter-record-write

test("matter-record authorization fails closed on malformed or non-object saved parameters without quoting them", () => {
  const run = {
    workflow: "persistent-case-team", status: "running" as const, pi_run_id: "current",
    params_json: JSON.stringify({ target: "incoming" }),
  };
  assert.deepEqual(matterRecordLaunch("/workspace", "current", run), { project: "/workspace", batch: "incoming", record: DEFAULT_MATTER_RECORD });
  for (const params_json of [...MALFORMED, ...NOT_OBJECTS]) {
    assert.throws(() => matterRecordLaunch("/workspace", "current", { ...run, params_json }),
      corrupt(/saved parameters are unreadable/), `params_json ${JSON.stringify(params_json)}`);
  }
});
