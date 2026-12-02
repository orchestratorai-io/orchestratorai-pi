import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { extractAnalystJson } from "../diligence-analyst.ts";
import { resultProblem } from "../diligence-boundary.ts";
import { closestSourceLine, registerReportGrounding, sanitizeUnverifiedQuotes, validateReportGrounding } from "../report-grounding.ts";
import { createSourceManifest } from "../follow-up-sources.ts";
import { RunStore } from "../store.ts";
import { RESULT_RECOVERY_PROMPT } from "../submission-recovery.ts";

const sampleDoc = {
  name: "room/01-agreement.md",
  text: [
    "# Services Agreement",
    "Effective January 15, 2026.",
    "Liability is capped at three months of fees paid under the applicable order.",
    "Service credits are the sole and exclusive remedy for availability failures.",
  ].join("\n"),
};

test("validateReportGrounding accepts verbatim checklist evidence and inline quotes", () => {
  const draft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability is capped at three months of fees.",
    "  Evidence: `room/01-agreement.md` — \"Liability is capped at three months of fees paid under the applicable order.\"",
    "- [ ] MEDIUM — Review open schedule.",
    "  Evidence: unavailable",
    "## Deal-breaker analysis",
    "The agreement states that \"Service credits are the sole and exclusive remedy for availability failures.\" as of January 15, 2026.",
    "Proposed fallback language:",
    "```text",
    "Aggregate liability shall be capped at twelve months of fees paid or payable.",
    "```",
  ].join("\n");
  assert.deepEqual(validateReportGrounding(draft, [sampleDoc], { checkChecklist: true }), []);
});

test("validateReportGrounding rejects double-quoted proposed clauses and short numeric misquotes", () => {
  const draft = [
    "# Due diligence - Synthetic",
    "## Analysis",
    "The balance sheet shows \"ratio of 2.50x\" and \"$500k\".",
    "Proposed fallback language: \"Aggregate liability shall be capped at twelve months of fees paid or payable.\"",
  ].join("\n");
  const issues = validateReportGrounding(draft, [sampleDoc], { checkChecklist: false });
  assert.equal(issues.some((i) => /NEVER wrap proposed fallback language/.test(i.message)), true);
  assert.equal(issues.some((i) => /ratio of 2\.50x/.test(i.message)), true);
});

test("validateReportGrounding flags fabricated checklist evidence, paraphrased inline quotes, and invented dates", () => {
  const draft = [
    "# Deal memo - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap exposes buyer to significant commercial loss.",
    "  Evidence: `room/01-agreement.md` — \"Buyer faces uncapped commercial loss under the three month cap\"",
    "## Analysis",
    "On March 3, 2024 the vendor promised \"completely unlimited liability coverage for every customer claim whatsoever\".",
  ].join("\n");
  const issues = validateReportGrounding(draft, [sampleDoc], { checkChecklist: true });
  assert.equal(issues.some((i) => i.kind === "checklist" && /NOT verbatim/.test(i.message)), true);
  assert.equal(issues.some((i) => i.kind === "quote" && /completely unlimited/.test(i.message)), true);
  assert.equal(issues.some((i) => i.kind === "date" && /2024-03-03/.test(i.message)), true);
});

test("validateReportGrounding flags packet wrapper filename citations in multi-document packets", () => {
  const packet = {
    name: "bundle-wrapper.md",
    text: "# Source document: msa.md\n\nClause one text.\n\n---\n\n# Source document: dpa.md\n\nClause two text.\n",
  };
  const bad = "# Contract review\n\n## Executive summary\nSee bundle-wrapper.md for details.\n";
  const good = "# Contract review\n\n## Executive summary\nSee msa.md and dpa.md for details.\n";
  assert.equal(validateReportGrounding(bad, [packet], { checkChecklist: false }).length, 1);
  assert.equal(validateReportGrounding(good, [packet], { checkChecklist: false }).length, 0);
});

test("registerReportGrounding rejects fabricated quotes, fails closed on repeated violations, and fails closed on store errors", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-grounding-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, "contract.md"), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db);
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const submit = (result: string) => {
    const input = { result };
    const outcome = handlers.get("tool_call")!(
      { toolName: "pi_agents_submit_result", input },
      { cwd, sessionManager: { getSessionFile: () => undefined, getSessionDir: () => cwd } },
    );
    return { outcome, result: input.result };
  };

  start("Required source: contract.md\nContract review grounding: contract.md\nProduce the report.");
  start(RESULT_RECOVERY_PROMPT);

  // P1-a: Fabricated inline quote MUST trigger rejection (never silently stripped into unquoted text).
  const fabricated = "# Contract review\n\n## Synthesis\nThe clause says \"Service credits are the sole and exclusive remedy for availability failures.\" and \"fabricated paraphrase text here\".\n";
  const firstReject = submit(fabricated);
  assert.equal(firstReject.outcome?.block, true);
  assert.match(firstReject.outcome?.reason ?? "", /fabricated paraphrase text here/);
  assert.match(firstReject.result, /"fabricated paraphrase text here"/, "must not silently unquote fabricated quotes");

  // P1-b: Repeated invalid submissions MUST stay blocked (fail-closed) rather than bypassing grounding on retry.
  const badDate = "# Contract review\n\n## Synthesis\nOn March 3, 2024 the parties agreed to GDPR terms.\n";
  assert.equal(submit(badDate).outcome?.block, true, "attempt 2 rejects invented date and unflagged GDPR");
  const thirdReject = submit(badDate);
  assert.equal(thirdReject.outcome?.block, true, "attempt 3 still fails closed");
  assert.match(thirdReject.outcome?.reason ?? "", /fail-closed/i);

  // Clean corrected retry passes validation cleanly.
  const fixed = "# Contract review\n\n## Synthesis\nThe clause says \"Service credits are the sole and exclusive remedy for availability failures.\" as of January 15, 2026.\n";
  assert.equal(submit(fixed).outcome, undefined);

  // P1-c: Store/source lookup errors MUST fail closed rather than silently skipping grounding checks.
  const brokenHandlers = new Map<string, Function>();
  registerReportGrounding(
    { on: (event: string, fn: Function) => brokenHandlers.set(event, fn) } as any,
    () => { throw new Error("SQLITE_CORRUPT: store unreadable"); },
  );
  brokenHandlers.get("before_agent_start")!({ prompt: "Diligence boundary: report\nWrite report." });
  const failClosed = brokenHandlers.get("tool_call")!(
    { toolName: "pi_agents_submit_result", input: { result: "# Due diligence - Synthetic\n\nSummary.\n" } },
    { cwd, sessionManager: { getSessionFile: () => undefined, getSessionDir: () => cwd } },
  );
  assert.equal(failClosed?.block, true);
  assert.match(failClosed?.reason ?? "", /fail-closed[\s\S]*SQLITE_CORRUPT/i);

  // sanitizeUnverifiedQuotes remains available as an explicit pure utility.
  const badChecklist = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap risk.",
    "  Evidence: `room/01-agreement.md` — \"fabricated evidence sentence not in source\"",
  ].join("\n");
  const repaired = sanitizeUnverifiedQuotes(badChecklist, [sampleDoc], { checkChecklist: true, failCloseChecklist: true });
  assert.match(repaired, /  Evidence: unavailable/);

  assert.equal(
    closestSourceLine(sampleDoc.text, "Liability is capped at three months ... applicable order"),
    "Liability is capped at three months of fees paid under the applicable order.",
  );
});

test("registerReportGrounding adapts thinking+text Markdown stop prose without injecting synthetic assistant text on empty drops", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-adapt-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const db = new RunStore(cwd);
  t.after(() => db.close());

  const handlers = new Map<string, Function>();
  registerReportGrounding(
    {
      on: (event: string, fn: Function) => handlers.set(event, fn),
      getActiveTools: () => ["pi_agents_submit_result"],
    } as any,
    () => db,
  );
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const msgEnd = (message: Record<string, unknown>) => handlers.get("message_end")!({ message });

  // Empty assistant stop is never rewritten with synthetic assistant-authored text.
  start("Diligence boundary: synthesis\nSynthesize.");
  assert.equal(msgEnd({ role: "assistant", stopReason: "stop", content: [], usage: { output: 0 } }), undefined);
  assert.equal(msgEnd({ role: "assistant", stopReason: "stop", content: [], usage: { output: 1930 } }), undefined);

  // Pure Markdown deliverable on dd-report-writer wraps into pi_agents_submit_result (stripping short preamble).
  start("Diligence boundary: report\nWrite report.");
  const body = "# Due diligence - Synthetic\n\n## Executive summary\n" + "Verified summary text. ".repeat(15);
  const wrapped = msgEnd({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "thinking", thinking: "Auditing quotes." }, { type: "text", text: "Here is the report:\n\n" + body }],
  });
  assert.equal(wrapped.message.stopReason, "toolUse");
  assert.equal(wrapped.message.content[0].name, "pi_agents_submit_result");
  assert.equal(wrapped.message.content[0].arguments.result, body.trim());
});

test("validateReportGrounding flags unverified external statutes and sanitizeUnverifiedQuotes trims ellipsis checklist quotes", () => {
  const unverified = "# Contract review\n\n## Synthesis\nThis caps statutory GDPR and CCPA damages.\n";
  const verified = "# Contract review\n\n## Synthesis\nCheck GDPR notification timelines [VERIFY].\n";
  assert.equal(validateReportGrounding(unverified, [sampleDoc]).some((i) => /GDPR, CCPA/.test(i.message)), true);
  assert.equal(validateReportGrounding(verified, [sampleDoc]).length, 0);

  const ellipsisDraft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap limits recovery.",
    "  Evidence: `room/01-agreement.md` — \"Liability is capped at three months... under the applicable order.\"",
  ].join("\n");
  const cleaned = sanitizeUnverifiedQuotes(ellipsisDraft, [sampleDoc], { checkChecklist: true, failCloseChecklist: true });
  assert.match(cleaned, /  Evidence: `room\/01-agreement\.md` — "Liability is capped at three months"/);

  const metaDraft = "# Contract review\n\n## Red-team findings\n- Correctly identified all 7 risks.\n## Limitations\nAll figures, quotes, and citations are derived directly from the supplied source documents.\n";
  const metaIssues = validateReportGrounding(metaDraft, [sampleDoc]);
  assert.equal(metaIssues.some((i) => /meta-commentary/.test(i.message)), true);
  assert.equal(metaIssues.some((i) => /blanket self-assurance/.test(i.message)), true);
});

test("diligence resultProblem names the exact mismatched verbatim fields", () => {
  const source = {
    document: "room/01-bs.md",
    state: "searched" as const,
    sha256: "a".repeat(64),
    text: "Consolidated Balance Sheet As of December 31, 2025\nDays Sales Outstanding increased to 116 days.\n",
  };
  const msg = resultProblem(
    {
      source: source.document,
      status: "reviewed",
      title: "Consolidated Balance Sheet As Of December 31, 2025",
      parties: [],
      findings: [{ topic: "DSO", severity: "MEDIUM", quote: "Days Sales Outstanding ... 116 days." }],
      missingMaterials: [],
      unsupported: [],
    },
    source,
    12 * 1024,
    () => true,
  );
  assert.match(msg ?? "", /Copy source fields and quotation text verbatim from the pinned original\./);
  assert.match(msg ?? "", /title/);
  assert.match(msg ?? "", /findings\[0\]\.quote/);

  const fenced = "Here is the analysis:\n```json\n" + JSON.stringify({
    source: "room/01-bs.md",
    status: "reviewed",
    parties: [],
    findings: [],
    missingMaterials: [],
    unsupported: [],
  }) + "\n```\n";
  assert.equal(extractAnalystJson(fenced)?.source, "room/01-bs.md");
  assert.equal(extractAnalystJson("Not JSON prose"), undefined);
});

test("registerReportGrounding fails closed when a due-diligence manifest resolves to zero searched sources", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-grounding-empty-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  const manifest = createSourceManifest(cwd, { workflow: "due-diligence", params: { target: "room" } });
  const store = {
    projectDir: cwd,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, params_json: null }),
    findRunByPiId: () => undefined,
  };

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => store as any);
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: report\nWrite report." });
  const outcome = handlers.get("tool_call")!(
    { toolName: "pi_agents_submit_result", input: { result: "# Due diligence - SyntheticTestCo\n\nSummary.\n" } },
    { cwd, sessionManager: { getSessionFile: () => "session.jsonl", getSessionDir: () => cwd } },
  );
  assert.equal(outcome?.block, true, "an empty pinned source set must never let the report pass unvalidated");
  assert.match(outcome?.reason ?? "", /fail-closed[\s\S]*no searched source documents/i);
});
