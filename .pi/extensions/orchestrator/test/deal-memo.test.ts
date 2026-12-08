import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parse } from "yaml";
import { registerDealMemoHandoff } from "../deal-memo-handoff.ts";
import { registerReportGrounding } from "../report-grounding.ts";
import { Journal } from "../journal.ts";
import { registerDealMemoResult, sectionResult } from "../deal-memo-result.ts";
import { attachPassages, quotedLines, sourcePassages, registerSourcePassages } from "../source-passages.ts";

import { RunStore } from "../store.ts";
import { RESULT_RECOVERY_PROMPT } from "../submission-recovery.ts";

const workflow = parse(readFileSync(new URL("../../../workflows/deal-memo.yaml", import.meta.url), "utf8"));
const [intake, sections, synthesis, review, finalizer, audit, verifier, guards, exportStep] = workflow.flow.steps;

test("Deal Memo uses a bounded source-backed handoff and requires all five sections", () => {
  assert.match(intake.task, /^Deal Memo handoff: intake \{params.run_id\}\n/);
  assert.equal(intake.json.maxLength, 16000);
  assert.deepEqual(intake.tools, []);
  assert.equal(sections.onError, "fail");
  assert.equal(sections.concurrency, 2);
  assert.equal(Object.keys(sections.branches).length, 5);

  for (const section of Object.values(sections.branches) as typeof intake[]) {
    assert.equal(section.thinking, "off");
    assert.deepEqual(section.tools, []);
    assert.match(section.task, /\{record\}/);
    assert.doesNotMatch(section.task, /\{params.target\}/);
    assert.equal(section.json.maxLength, 7500);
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
  assert.equal(finalizer.label, "draft-report");
  assert.equal(audit.profile, "legal-claim-auditor");
  assert.match(audit.task, /\{pre_draft\}/);
  assert.match(verifier.task, /\{claim_audit\}/);
  assert.equal(verifier.label, "report");
  assert.equal(verifier.profile, "legal-claim-verifier");
  assert.match(verifier.task, /^Deal Memo handoff: report \{params\.run_id\}\n/);
  assert.match(verifier.task, /\{pre_draft\}/);
  const finalPattern = new RegExp(verifier.json.pattern);
  assert.match("# Deal memo - Synthetic acquisition\n\n## Indemnification", finalPattern);
  assert.doesNotMatch("# Deal memo - Synthetic acquisition\n\n", finalPattern);
  assert.match(guards.task, /report_guard/);
  assert.match(workflow.doc, /guard: citations, record: \["\{params.target\}"\]/);
  assert.equal(exportStep.as, "report");
});

test("Deal Memo audits recommendations, not only facts, and the verifier applies those corrections", () => {
  // The audit ends with its own RECOMMENDATIONS section after the factual review.
  const recommendations = audit.task.indexOf("`RECOMMENDATIONS` heading");
  assert.ok(recommendations > audit.task.indexOf("Track the same claim wherever it recurs."), "recommendation audit follows the factual audit");
  assert.ok(recommendations < audit.task.indexOf("{pre_draft}"));
  const checks = audit.task.slice(recommendations);
  // Each recommendation is checked against the documented term it would change, the rest of
  // the memo, express source instructions, and its own factual premise.
  assert.match(checks, /Recommendation:`, `Proposed fallback\s+language:`, must-have, fallback, tradeable concession, and executive-summary action/);
  assert.match(checks, /1\. Direction:[\s\S]+better or worse off than that term[\s\S]+gives up\s+a protection the documented term already provides/);
  assert.match(checks, /2\. Consistency:[\s\S]+another recommendation, the\s+executive summary, or the negotiation strategy/);
  assert.match(checks, /3\. Source instructions:[\s\S]+how, where, or when a term is to be settled/);
  assert.match(checks, /4\. Premise:[\s\S]+which cap,\s+basket, carve-out, escrow, or condition applies and what triggers it/);
  assert.match(checks, /corrected client-protective recommendation or recommend removal/);
  assert.match(checks, /No recommendation corrections/);
  // Room for the extra section without a forced retry; the audit stays an internal aid.
  assert.equal(audit.json.maxLength, 12000);
  assert.deepEqual(audit.tools, []);

  // The verifier applies the flags and does not invent mechanics while correcting.
  const apply = verifier.task.indexOf("Resolve each RECOMMENDATIONS flag");
  assert.ok(apply > verifier.task.indexOf("{claim_audit}") && apply < verifier.task.indexOf("{pre_draft}"));
  const applied = verifier.task.slice(apply);
  assert.match(applied, /worse for\s+the represented party than the documented term it would replace/);
  assert.match(applied, /reconcile a flagged\s+contradiction to the one source-supported position in every section/);
  assert.match(applied, /never add a trigger, condition, sequence, or cap interaction the source does not state/);

  // Workflow-local: the shared auditor used by Due Diligence and summaries is unchanged in scope.
  const auditor = readFileSync(new URL("../../../agents/legal-claim-auditor.md", import.meta.url), "utf8");
  assert.doesNotMatch(auditor, /RECOMMENDATIONS/);
});

test("Deal Memo synthesis checks every market assertion in a sentence", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-memo-market-"));
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const source = "The warranty terms follow industry practice and the insurance terms follow market practice.";
  const unsupported = "the liability cap reflects market expectations";
  const original = "agreement.md";
  const exported = "export.md";
  const parentExport = "# Due diligence - Synthetic transaction\n\nThe warranty and insurance terms were reviewed.";
  writeFileSync(path.join(cwd, original), source);
  writeFileSync(path.join(cwd, exported), parentExport);
  db.createRun({ id: "parent", workflow: "due-diligence", title: "Diligence", params: { target: original } });
  db.finishRun("parent", { status: "completed", resultMarkdown: parentExport }, { checkpointId: "parent-final" });
  db.createRun({ id: "memo", workflow: "deal-memo", title: "Memo", params: { target: exported, parent_run_id: "parent" } });

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (name: string, hook: Function) => handlers.set(name, hook) } as any, () => db);
  const ctx = { cwd, sessionManager: { getSessionFile: () => undefined, getSessionDir: () => cwd } };
  handlers.get("before_agent_start")!({ prompt: synthesis.task.replace("{params.run_id}", "memo") }, ctx);
  const submit = (body: string) => handlers.get("tool_call")!({
    toolName: "pi_agents_submit_result", input: { result: "## Executive summary\n\n" + body },
  }, ctx);

  assert.equal(submit(source), undefined);
  const mixed = submit(`${source.slice(0, -1)}, but ${unsupported}.`);
  assert.equal(mixed?.block, true);
  assert.match(mixed.reason, /semantic abstention attempt 1\/2/);
  assert.match(mixed.reason, /"market expectations"/);
  assert.doesNotMatch(mixed.reason, /"industry practice"|"market practice"/);
  assert.equal(submit(source), undefined);
});

test("Conditions Precedent prose uses the native submission tool only after structural checks", () => {
  const heading = "Conditions Precedent";
  const complete = "## Conditions Precedent\n\n**Material findings:**\n- Consent is outstanding. [R-1]";
  assert.equal(sectionResult(complete, heading), complete);
  for (const invalid of [
    "Here is the requested section.",
    "## Conditions Precedent\n  ",
    complete + "\n## Covenants\nExtra section.",
    complete + "x".repeat(7500),
  ]) assert.equal(sectionResult(invalid, heading), undefined);
});

test("Deal Memo section submissions enforce the same structure on both result paths", () => {
  const handlers = new Map<string, Function>();
  registerDealMemoResult({
    on: (name: string, hook: Function) => handlers.set(name, hook),
    getActiveTools: () => ["pi_agents_submit_result"],
  } as any, () => {});
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const submit = (input: unknown, toolName = "pi_agents_submit_result") =>
    handlers.get("tool_call")?.({ toolName, input });
  const prose = (text: string) => handlers.get("message_end")!({
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
  });
  const valid = "## Conditions Precedent\r\n\r\nConsent remains outstanding.\r\n### Action\r\nRequest written consent.";
  const extraSection = valid + "\r\n## Covenants\r\nRequest the covenant schedule.";
  assert.match(extraSection, new RegExp(sections.branches.conditions.json.pattern));

  start("Section result: Conditions Precedent\nDeal Memo handoff: section memo\n");
  assert.equal(prose(extraSection), undefined);
  assert.equal(submit({ result: extraSection })?.block, true);
  assert.equal(submit({ result: valid }), undefined);
  const withCode = valid + "\r\n```text\r\n## Label in a source excerpt\r\n```";
  assert.equal(submit({ result: withCode }), undefined);
  const adapted = prose(valid).message.content[0];
  assert.equal(adapted.arguments.result, valid);
  assert.equal(submit(adapted.arguments), undefined);

  start(RESULT_RECOVERY_PROMPT);
  assert.equal(submit({ result: extraSection })?.block, true);
  assert.equal(submit({ result: valid }), undefined);
  assert.equal(submit({ error: { reason: "Pinned input changed." } }), undefined);
  assert.equal(submit({ result: extraSection }, "another_tool"), undefined);

  start("Deal Memo handoff: synthesis memo\n");
  assert.equal(submit({ result: extraSection }), undefined);
  start("Section result: Conditions Precedent\nDeal Memo handoff: section memo\n");
  handlers.get("session_shutdown")!();
  assert.equal(submit({ result: extraSection }), undefined);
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

test("pinned source excerpts distinguish undecodable documents from scan limits", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-excerpt-encoding-"));
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  mkdirSync(path.join(cwd, "room"));
  const file = path.join(cwd, "room", "notes.txt");
  const excerpt = "> Résumé of the closing meeting.\n";
  const passages = (id: string, target: string) => {
    db.createRun({ id, workflow: "due-diligence", title: id, params: { target } });
    return sourcePassages(db.diligenceSourceContext(db.getRun(id)!));
  };
  writeFileSync(file, excerpt, "latin1");
  const unreadable = passages("unreadable", "room");
  assert.match(unreadable, /No verbatim excerpts could be established/);
  assert.match(unreadable, /could not be read as UTF-8/);
  assert.doesNotMatch(unreadable, /source scan limits|closing meeting/);

  writeFileSync(path.join(cwd, "room", "agreement.md"), "> The signed agreement requires written consent.\n");
  const mixed = passages("mixed", "room");
  assert.match(mixed, /> The signed agreement requires written consent\./);
  assert.match(mixed, /could not be read as UTF-8/);
  assert.doesNotMatch(mixed, /No verbatim excerpts|source scan limits|closing meeting/);

  writeFileSync(file, excerpt, "utf8");
  const readable = passages("readable", "room");
  assert.match(readable, /> Résumé of the closing meeting\./);
  assert.doesNotMatch(readable, /Source gap/);

  writeFileSync(path.join(cwd, "room", "long.md"), "> " + "a".repeat(301) + "\n");
  const limited = passages("limited", "room");
  assert.match(limited, /omitted by the source scan limits/);
  assert.doesNotMatch(limited, /could not be read as UTF-8/);
});

test("both diligence report headers replace excerpts using the journaled session's pin", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-diligence-excerpts-"));
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const source = "The parties retained the signed correspondence.\n".repeat(1200) + "> Pinned synthetic excerpt.\n";
  assert.ok(Buffer.byteLength(source) > 50 * 1024);
  writeFileSync(path.join(cwd, "pinned.md"), source);
  writeFileSync(path.join(cwd, "other.md"), "> Unrelated synthetic excerpt.\n");
  db.createRun({ id: "diligence", workflow: "due-diligence", title: "Diligence", params: { target: "pinned.md" } });
  db.appendEvent({ runId: "diligence", type: "node_session", summary: "Report session", detail: "report-session" });
  const handlers = new Map<string, Function>();
  registerSourcePassages({ on: (event: string, hook: Function) => handlers.set(event, hook) } as any, () => db);
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const draft = "# Report\n\n## Source excerpts (mechanically attached)\n\n> Draft placeholder.";
  const submit = (session: string, result = draft) => {
    const input = { result };
    const ctx = { cwd, sessionManager: { getSessionFile: () => session } };
    const outcome = handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input }, ctx);
    return { outcome, ...input };
  };
  const declaration = "Diligence evidence: other.md\nPreserve source passages.\n";
  for (const header of ["", "Diligence boundary: report\n"]) {
    start(header + declaration);
    start(RESULT_RECOVERY_PROMPT);
    const { result } = submit("report-session");
    assert.ok(result.endsWith(
      `Source: pinned.md (SHA-256 ${createHash("sha256").update(source).digest("hex")})\n\n> Pinned synthetic excerpt.`));
    assert.doesNotMatch(result, /Draft placeholder|Unrelated synthetic excerpt|Source gap/);
    assert.match(submit("unassociated-session").result, /Source gap/);
    assert.doesNotMatch(submit("unassociated-session").result, /excerpt\.\s*$/);
    assert.equal(submit("report-session", "x".repeat(25950)).outcome.block, true);
  }
  start("Diligence boundary: synthesis\n" + declaration);
  assert.equal(submit("report-session").result, draft);
});

test("Deal Memo binds the selected input to one completed export, including across sessions", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-sealed-diligence-"));
  mkdirSync(path.join(cwd, "room"));
  const one = path.join(cwd, "room", "a.md");
  writeFileSync(path.join(cwd, "room", "z.md"), "> Second excerpt.\n");
  writeFileSync(one, "> First excerpt.\n");
  for (let i = 0; i < 33; i++) writeFileSync(path.join(cwd, "room", `.hidden-${i}.md`), "> Excluded.\n");
  writeFileSync(path.join(cwd, "independent.md"), "> Another parent’s excerpt.\n");
  const db = new RunStore(cwd);
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const parent = (id: string, target: string, draft: string) => {
    db.createRun({ id, workflow: "due-diligence", title: id, params: { target } });
    db.appendEvent({ runId: id, type: "node_completed", label: "report", summary: "Complete", detail: draft });
    db.finishRun(id, { status: "completed", resultMarkdown: draft + "\n\n## Quality guards" }, { checkpointId: `final-${id}` });
  };
  const draft = "# Due diligence - Synthetic\n\nFirst parent.";
  const otherDraft = "# Due diligence - Another synthetic deal\n\nOther parent.";
  parent("parent-a", "room", draft);
  parent("parent-b", "independent.md", otherDraft);
  const block = sourcePassages(db.diligenceSourceContext(db.getRun("parent-a")!).reverse());
  assert.match(block, /Source: room[/]a.md \(SHA-256 [a-f0-9]{64}\)[\s\S]+> First excerpt\.[\s\S]+> Second excerpt\./);
  assert.doesNotMatch(block, /Excluded|Source gap/);
  const session = "memo.session";
  const handlers = new Map<string, Function>();
  registerDealMemoHandoff({ on: (name: string, hook: Function) => handlers.set(name, hook) } as any, () => db);
  const ctx = { cwd, sessionManager: { getSessionFile: () => session, getSessionDir: () => cwd } };
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt }, ctx);
  const submit = (result: string) => {
    const input = { result };
    const outcome = handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input }, ctx);
    return { outcome, ...input };
  };
  const input = "# Completed diligence report\n\n" + draft;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const memo = (id: string, requested: string, selected = input) => {
    const target = `${id}.md`;
    writeFileSync(path.join(cwd, target), selected);
    const row = db.createRun({ id, workflow: "deal-memo", title: id, params: { target, parent_run_id: requested } });
    db.appendEvent({ runId: id, type: "node_session", summary: "Session", detail: session });
    return row;
  };
  const row = memo("memo-a", "parent-a");
  assert.deepEqual(JSON.parse(row.deal_memo_handoff_json!), {
    document: "memo-a.md", inputSha256: sha(input),
    parent: { id: "parent-a", exportSha256: sha(draft + "\n\n## Quality guards"), format: "wrapped-draft" },
  });
  const reopened = new RunStore(cwd);
  try {
    assert.equal(reopened.verifyDealMemoHandoff(reopened.getRun(row.id)!).parent?.id, "parent-a");
  } finally {
    reopened.close();
  }
  assert.ok(start("Deal Memo handoff: intake memo-a").message.content.endsWith(input + "\n\nEnd of pinned source."));
  assert.ok(start("Deal Memo handoff: intake ").message.content.includes("Pinned primary source from memo-a.md"));
  const single = db.getRun("parent-b")!.result_markdown!;
  memo("memo-b", "parent-b", single);
  const audited = start("Deal Memo handoff: intake memo-b").message.content;
  assert.match(audited, /Pinned original from independent\.md \(SHA-256 [a-f0-9]{64}\)\./);
  assert.ok(audited.endsWith("> Another parent’s excerpt.\n\n\nEnd of pinned original."));
  assert.doesNotMatch(audited, /First excerpt/);
  assert.match(start("Deal Memo handoff: synthesis memo-b").message.content, /Pinned original from independent\.md/);
  assert.equal(start("Deal Memo handoff: report memo-b"), undefined);
  assert.equal(start(audit.task.replace("{params.run_id}", "memo-b")), undefined);
  const groundingHandlers = new Map<string, Function>();
  registerReportGrounding({ on: (name: string, hook: Function) => groundingHandlers.set(name, hook) } as any, () => db);
  const startGrounding = groundingHandlers.get("before_agent_start")!;
  for (const prompt of ["Claim audit: deal-memo memo-b", "Deal Memo handoff: report memo-b"]) {
    const content = startGrounding({ prompt }, ctx).message.content;
    assert.match(content, /SOURCE: independent\.md[\s\S]+Another parent’s excerpt/);
    assert.doesNotMatch(content, /First excerpt|secondary evidence/);
  }
  assert.equal(start("Deal Memo handoff: section memo-b"), undefined);

  writeFileSync(path.join(cwd, "long.md"), "x".repeat(32 * 1024 + 1));
  parent("parent-long", "long.md", otherDraft);
  memo("memo-long", "parent-long", single);
  assert.doesNotMatch(start("Deal Memo handoff: intake memo-long").message.content, /Pinned original/);

  db.appendEvent({ runId: row.id, type: "node_session", summary: "Session", detail: session });
  db.markStarted(row.id, "native-run");
  const nativeContext = { cwd, sessionManager: {
    getSessionFile: () => undefined, getSessionDir: () => path.join(cwd, "pi-agents", "native-run"),
  } };
  const direct = handlers.get("before_agent_start")!({ prompt: "Deal Memo handoff: intake " }, nativeContext);
  assert.match(direct.message.content, /Pinned primary source from memo-a.md/);
  start("Deal Memo handoff: synthesis memo-a");
  start(RESULT_RECOVERY_PROMPT);
  assert.match(submit("# Memo").result, /> First excerpt/);
  assert.equal(submit("x".repeat(24000)).outcome.block, true);
  start("Unrelated follow-up");
  assert.equal(submit("# Memo").result, "# Memo");

  // A different valid export reaches neither synthesis nor finalization, even if
  // substituted only after the tool submission turn has started.
  const otherInput = db.getRun("parent-b")!.result_markdown!;
  for (const stage of ["intake", "synthesis", "review", "audit", "report", "guards"]) {
    const id = `swap-${stage}`;
    const prompt = stage === "audit" ? audit.task.replace("{params.run_id}", id) : `Deal Memo handoff: ${stage} ${id}`;
    memo(id, "parent-a");
    start(prompt);
    if (stage === "audit") start(RESULT_RECOVERY_PROMPT);
    writeFileSync(path.join(cwd, `${id}.md`), otherInput);
    const refused = submit("# Memo");
    assert.equal(refused.result, undefined);
    assert.match("error" in refused ? (refused.error as { reason: string }).reason : "", /Deal Memo handoff rejected: The selected input no longer matches/);
    const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Draft" }] };
    const message = handlers.get("message_end")!({ message: assistant }, ctx);
    assert.match(message.message.content[0].arguments.error.reason, /pinned identity and digest/);
    assert.throws(() => start(prompt), /pinned identity and digest/);
  }

  const wrong = memo("wrong", "parent-a", otherInput);
  assert.throws(() => db.verifyDealMemoHandoff(wrong), /does not match the authorized export from the requested parent/);
  parent("duplicate", "room", draft);
  assert.throws(() => db.verifyDealMemoHandoff(memo("ambiguous", "")), /Supply its parent_run_id/);
  assert.equal(db.verifyDealMemoHandoff(row).parent?.id, "parent-a");

  const standalone = memo("manual", "", "# Report\n\n## Verified source passages\n\n> Unverified.");
  assert.doesNotMatch(start("Deal Memo handoff: intake manual").message.content, /Pinned original/);
  start("Deal Memo handoff: report manual");
  assert.match(submit("# Memo").result, /Source gap/);
  assert.equal(db.verifyDealMemoHandoff(standalone).parent, undefined);
  writeFileSync(one, "> Changed since analysis.\n");
  start("Deal Memo handoff: synthesis manual");
  assert.match(submit("# Memo").result, /Source gap/);
  assert.throws(() => db.diligenceSourceContext(db.getRun("parent-a")!), /pinned parent diligence sources changed/);
  const changed = memo("memo-drift", "parent-b", single);
  writeFileSync(path.join(cwd, "independent.md"), "> Changed after the parent completed.\n");
  assert.throws(() => start(`Deal Memo handoff: intake ${changed.id}`), /pinned parent diligence sources changed/);

  // A swap after the last delegated stage cannot publish a final review.
  const terminal = memo("terminal", "parent-b", otherInput);
  db.markStarted(terminal.id, "pi-memo");
  writeFileSync(path.join(cwd, "terminal.md"), input);
  const journal = new Journal(() => db, { start: async () => ({ runId: "unused" }), stop: async () => {} });
  journal.onRunEvent({ type: "run_completed", runId: "pi-memo", status: "completed", value: "Untrusted memo", at: Date.now() });
  assert.equal(db.getRun(terminal.id)?.status, "failed");
  assert.match(db.getRun(terminal.id)?.error ?? "", /pinned identity and digest/);
  assert.equal(db.getRun(terminal.id)?.result_markdown, null);
  db.markFinished("parent-a", { status: "completed", resultMarkdown: draft + "\n\n## Updated export" });
  assert.throws(() => db.verifyDealMemoHandoff(row), /pinned parent or its authorized completed export changed/);
  const reader = new DatabaseSync(db.path, { readOnly: true });
  try {
    assert.equal(reader.prepare("SELECT count(*) AS n FROM checkpoints WHERE run_id = ?").get(terminal.id)?.n, 0);
  } finally {
    reader.close();
  }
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
