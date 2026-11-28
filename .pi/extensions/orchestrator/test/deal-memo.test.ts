import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parse } from "yaml";
import { sectionResult } from "../deal-memo-result.ts";
import { attachPassages, quotedLines, sourcePassages, registerSourcePassages } from "../source-passages.ts";

import { RunStore } from "../store.ts";
import { RESULT_RECOVERY_PROMPT } from "../submission-recovery.ts";

const workflow = parse(readFileSync(new URL("../../../workflows/deal-memo.yaml", import.meta.url), "utf8"));
const [intake, sections, synthesis, review, finalizer, guards, exportStep] = workflow.flow.steps;

test("Deal Memo uses a bounded source-backed handoff and requires all five sections", () => {
  assert.match(intake.task, /^Required source: \{params.target\}\n/);
  assert.equal(intake.json.maxLength, 7200);
  assert.deepEqual(intake.tools, ["read"]);
  assert.equal(sections.onError, "fail");
  assert.equal(sections.concurrency, 2);
  assert.equal(Object.keys(sections.branches).length, 5);

  for (const section of Object.values(sections.branches) as typeof intake[]) {
    assert.equal(section.thinking, "off");
    assert.deepEqual(section.tools, []);
    assert.match(section.task, /\{record\}/);
    assert.doesNotMatch(section.task, /\{params.target\}/);
    assert.equal(section.json.maxLength, 4200);
    const heading = /Start with `(## [^\x60]+)`/.exec(section.task)?.[1];
    assert.ok(heading, section.label);
    const pattern = new RegExp(section.json.pattern);
    assert.match(heading + "\n\nConsent is required. [R-1]", pattern);
    assert.doesNotMatch(heading + "\n  ", pattern);
    assert.doesNotMatch("Unsubmitted prose", pattern);
  }
});

test("Deal Memo reviews the synthesis before finalization and guards the original record", () => {
  assert.deepEqual(synthesis.tools, []);
  assert.match(synthesis.task, /\{record\}[\s\S]+\{drafts\}/);
  assert.equal(review.else.profile, "attorney-gate");
  assert.match(review.else.task, /attorney_review[\s\S]+\{memo\}/);
  assert.match(finalizer.task, /\{gate\}[\s\S]+\{memo\}/);
  const finalPattern = new RegExp(finalizer.json.pattern);
  assert.match("# Deal memo - Synthetic acquisition\n\n## Indemnification", finalPattern);
  assert.doesNotMatch("# Deal memo - Synthetic acquisition\n\n", finalPattern);
  assert.match(guards.task, /report_guard/);
  assert.match(workflow.doc, /guard: citations, record: \["\{params.target\}"\]/);
  assert.equal(exportStep.as, "report");
});

test("Conditions Precedent prose uses the native submission tool only after structural checks", () => {
  const heading = "Conditions Precedent";
  const complete = "## Conditions Precedent\n\n**Material findings:**\n- Consent is outstanding. [R-1]";
  assert.equal(sectionResult(complete, heading), complete);
  for (const invalid of [
    "Here is the requested section.",
    "## Conditions Precedent\n  ",
    complete + "\n## Covenants\nExtra section.",
    complete + "x".repeat(4200),
  ]) assert.equal(sectionResult(invalid, heading), undefined);
});

test("source passages preserve verbatim wording, replace model copies, and surface gaps", () => {
  const clause = "Written consent of the customer is a condition to closing.";
  const source = `"${clause}" Consent remains outstanding.\n\n~~~md\n> example only\n~~~\n`;
  assert.deepEqual(quotedLines(source), [clause]);
  const evidence = `Source: alder.md\n\n> ${clause}`;
  const draft = "# Report\n\n## Verified source passages\n\n> A model paraphrase.\n\n## Limitations\n\nSynthetic record.";
  const parent = attachPassages(draft, evidence);
  assert.doesNotMatch(parent, /model paraphrase/);
  assert.match(parent, /Synthetic record/);
  assert.match(parent, /Source excerpts \(mechanically attached\)/);
  assert.match(parent, /context only/);
  assert.ok(parent.endsWith(evidence));
});

test("report excerpts use the sealed room and exact completed handoff, with a gap on drift or tampering", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-sealed-diligence-"));
  mkdirSync(path.join(cwd, "room"));
  const one = path.join(cwd, "room", "a.md");
  const two = path.join(cwd, "room", "z.md");
  writeFileSync(two, "> Second excerpt.\n");
  writeFileSync(one, "> First excerpt.\n");
  for (let i = 0; i < 33; i++) writeFileSync(path.join(cwd, "room", `.hidden-${i}.md`), "> Excluded.\n");
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  db.createRun({ id: "parent", workflow: "due-diligence", title: "Parent", params: { target: "room" } });
  const session = "parent.session";
  db.appendEvent({ runId: "parent", type: "node_session", summary: "Session", detail: session });
  const block = sourcePassages(db.diligenceSourcesForSession(session).reverse());
  assert.match(block, /Source: room[/]a.md \(SHA-256 [a-f0-9]{64}\)[\s\S]+> First excerpt\.[\s\S]+> Second excerpt\./);
  assert.doesNotMatch(block, /Excluded|Source gap/);
  const draft = attachPassages("# Due diligence - Synthetic\n\nMemo context.", block);
  db.appendEvent({ runId: "parent", type: "node_completed", label: "report", summary: "Complete", detail: draft });
  assert.throws(() => db.diligenceSourcesForReport(draft), /no pinned source manifest/);
  db.finishRun("parent", { status: "completed", resultMarkdown: draft + "\n\n## Quality guards" }, { checkpointId: "final" });
  assert.equal(sourcePassages(db.diligenceSourcesForReport("# Completed diligence report\n\n" + draft)), block);
  assert.throws(() => db.diligenceSourcesForReport(draft.replace("First excerpt", "Altered excerpt")));

  const handlers = new Map<string, Function>();
  registerSourcePassages({ on: (name: string, hook: Function) => handlers.set(name, hook) } as any, () => db);
  const file = path.join(cwd, "parent.md");
  const ctx = { cwd, sessionManager: { getSessionFile: () => session } };
  const start = async (prompt: string) => handlers.get("before_agent_start")!({ prompt }, ctx);
  const submit = async (result: string) => {
    const input = { result };
    const outcome = await handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input }, ctx);
    return { outcome, result: input.result };
  };
  const prompt = "Carry source passages: parent.md\nAssemble the deal memo.";
  writeFileSync(file, draft);
  await start(prompt);
  await start(RESULT_RECOVERY_PROMPT);
  assert.match((await submit("# Memo")).result, /> First excerpt/);
  assert.equal((await submit("x".repeat(13000))).outcome.block, true);
  await start("Unrelated follow-up");
  assert.equal((await submit("# Memo")).result, "# Memo");
  writeFileSync(file, draft.replace("First excerpt", "Altered excerpt"));
  await start(prompt);
  assert.match((await submit("# Memo")).result, /Source gap/);
  writeFileSync(file, draft);
  writeFileSync(one, "> Changed since analysis.\n");
  await start(prompt);
  assert.match((await submit("# Memo")).result, /Source gap/);
  await start("Diligence evidence: room\nPreserve source passages.\nWrite the final diligence report.");
  assert.match((await submit("# Due diligence - Synthetic")).result, /Source gap/);
});

test("journal identifies only the delegated session that submitted through the adapter", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-adapter-audit-"));
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  db.createRun({ id: "memo", title: "Memo", workflow: "deal-memo", params: {} });
  db.appendEvent({ runId: "memo", type: "node_session", summary: "Session", detail: "owned", label: "conditions-precedent", nodePath: "$.section", nodeInstance: "section" });
  db.recordAdaptedSubmission("missing");
  db.recordAdaptedSubmission("owned");
  const reader = new DatabaseSync(db.path, { readOnly: true });
  try {
    const rows = reader.prepare("SELECT label, node_path FROM run_events WHERE type = 'submitted_via_prose_adapter'").all();
    assert.deepEqual(rows.map(({ label, node_path }) => [label, node_path]), [["conditions-precedent", "$.section"]]);
  } finally {
    reader.close();
  }
});
