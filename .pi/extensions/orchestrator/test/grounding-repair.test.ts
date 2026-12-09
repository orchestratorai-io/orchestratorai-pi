import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { registerDiligenceAnalyst } from "../diligence-analyst.ts";
import { resultProblem, type AnalystResult } from "../diligence-boundary.ts";
import { createSourceManifest } from "../follow-up-sources.ts";
import { validateReportGrounding } from "../report-grounding.ts";

// Generic synthetic record: no benchmark or fixture wording.
const LEDGER = {
  name: "room/ledger.md",
  text: [
    "# Notes to the statements",
    "",
    "Licence revenue was recognized at a point in time upon delivery of the licence key under the applicable standard (performance obligation satisfied at delivery).",
    "",
    "Days outstanding increased from approximately 40 days (based on prior-year revenue) to approximately 95 days (based on current-year revenue).",
    "",
    "Closing shall not occur unless both consents are obtained. There is no materiality threshold for this condition and no fee payable to either party.",
    "",
  ].join("\n"),
};

const quoteIssue = (draft: string) => {
  const issues = validateReportGrounding(draft, [LEDGER]);
  const issue = issues.find(({ kind }) => kind === "quote");
  assert.ok(issue, `expected a quote rejection for: ${draft}`);
  return issue.message;
};

/** Every double-quoted span in a rejection message must end on a whole word of the source or quote it echoes. */
function assertNoMidWordEcho(message: string, words: string) {
  const vocabulary = new Set(words.match(/[\p{L}\p{N}]+/gu) ?? []);
  const spans = message.split("\"").filter((_, i) => i % 2 === 1);
  for (const span of spans.filter((text) => text.length >= 12)) {
    const last = span.match(/[\p{L}\p{N}]+(?=[^\p{L}\p{N}]*$)/u)?.[0];
    if (last) assert.ok(vocabulary.has(last), `rejection echoes a mid-word fragment ending in "${last}": "${span}"`);
  }
}

test("synthesis rejection shows the whole rejected quote and names the trailing ellipsis instead of cutting it at 75 characters", () => {
  const verbatim = "Licence revenue was recognized at a point in time upon delivery of the licence key under the applicable standard";
  const draft = `The statements book the licence at delivery ("${verbatim}..."), but most of it is uncollected.`;
  const message = quoteIssue(draft);
  // The rejection used to echo only the first 75 characters, ending mid-word ("...at a point in ti"),
  // which hid the actual defect (the appended ellipsis) from the model.
  assert.doesNotMatch(message, /"Licence revenue was recognized at a point in time upon delivery of the lic"/u);
  assert.match(message, /ellipsis/iu);
  assert.ok(message.includes(`"${verbatim}"`), message);
  assertNoMidWordEcho(message, LEDGER.text + " " + draft);
});

test("synthesis rejection says when an ellipsis joins two separate source passages", () => {
  const draft = 'Collections slowed ("Days outstanding increased from approximately 40 days ... to approximately 95 days").';
  const message = quoteIssue(draft);
  assert.match(message, /joins 2 separate source passages/u);
  assert.ok(message.includes('"Days outstanding increased from approximately 40 days"'), message);
  assert.ok(message.includes('"to approximately 95 days"'), message);
  assertNoMidWordEcho(message, LEDGER.text + " " + draft);
});

test("synthesis rejection says a quoted diligence question is not source text", () => {
  const draft = 'Open request: "What security, guarantees or late-payment remedies support the receivable balance?" [VERIFY]';
  const message = quoteIssue(draft);
  assert.match(message, /is a question, not source text/u);
  assert.match(message, /remove the quotation marks/u);
});

test("synthesis rejection pinpoints where a quote departs from the source and what the source says there", () => {
  const draft = 'The condition is absolute ("Closing shall not occur unless both consents are obtained. There is no materiality threshold for this condition.").';
  const message = quoteIssue(draft);
  assert.match(message, /source continues "and no fee payable to either party\."/u);
  assert.ok(message.includes('"Closing shall not occur unless both consents are obtained. There is no materiality threshold for this condition"'), message);
});

test("diagnosed quotes are still rejected: verbatim verification is never relaxed", () => {
  for (const draft of [
    'Revenue ("Licence revenue was recognized at a point in time upon delivery of the licence key under the applicable standard...").',
    'Collections ("Days outstanding increased from approximately 40 days ... to approximately 95 days").',
    'Condition ("Closing shall not occur unless both consents are obtained. There is no materiality threshold for this condition.").',
  ]) {
    assert.ok(validateReportGrounding(draft, [LEDGER]).some(({ kind }) => kind === "quote"), draft);
  }
  assert.equal(validateReportGrounding('Revenue ("Licence revenue was recognized at a point in time upon delivery of the licence key").', [LEDGER]).length, 0);
});

const pinOf = (text: string) => ({ document: "room/terms.md", state: "searched" as const, text, sha256: "b".repeat(64) });
const analystResult = (pin: ReturnType<typeof pinOf>, quote: string): AnalystResult => ({
  source: pin.document, sourceSha256: pin.sha256, status: "reviewed", parties: [],
  findings: [{ topic: "Services", severity: "MEDIUM", quote }], missingMaterials: [], unsupported: [],
});

test("analyst quote rejection shows the dropped parenthetical where the quote departs from the source", () => {
  const text = 'The sellers will provide transition support at rates agreed in a Services Agreement ("SA") to be negotiated prior to Closing.\n';
  const pin = pinOf(text);
  const message = resultProblem(analystResult(pin, "in a Services Agreement to be negotiated prior to Closing"), pin, 4000, () => true) ?? "";
  assert.match(message, /findings\[0\]\.quote/u);
  assert.match(message, /source continues "\(\\?"SA\\?"\) to be negotiated/u);
  assert.match(message, /quotation continues "to be negotiated/u);
});

test("analyst divergence hints never reveal undelivered source text", () => {
  const text = 'The sellers will provide transition support at rates agreed in a Services Agreement ("SA") to be negotiated prior to Closing.\n';
  const pin = pinOf(text);
  const message = resultProblem(analystResult(pin, "in a Services Agreement to be negotiated prior to Closing"), pin, 4000, () => false) ?? "";
  assert.match(message, /verbatim from the pinned original/u);
  assert.doesNotMatch(message, /SA/u);
});

function analystHarness(t: { after: (fn: () => void) => void }, text: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-analyst-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "room"));
  fs.writeFileSync(path.join(root, "room/terms.md"), text);
  const manifest = createSourceManifest(root, { workflow: "due-diligence", params: { target: "room" } });
  const handlers = new Map<string, (event: any, ctx?: any) => any>();
  registerDiligenceAnalyst({
    on: (event: string, cb: any) => handlers.set(event, cb),
    getActiveTools: () => ["read", "pi_agents_submit_result"],
  } as any, () => ({
    projectDir: root,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, flow_json: null }),
    latestStepOutput: () => JSON.stringify({ documents: [{ path: "room/terms.md", name: "terms.md" }] }),
  }) as any);
  const ctx = { cwd: root, sessionManager: { getSessionFile: () => "child", getSessionDir: () => "run" } };
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: analyst 0\nReview the source" }, ctx);
  return { handlers, ctx };
}

const TERMS = "Section 2.3 Earn-out. The retention metric shall be agreed before signing.\nThe escrow agent has not been identified.\n";
const finding = (extra: Record<string, unknown> = {}) => ({
  source: "room/terms.md", status: "reviewed", parties: [], missingMaterials: [], unsupported: [],
  findings: [{ topic: "Metric", severity: "HIGH", quote: "The retention metric shall be agreed before signing.", ...extra }],
});
const call = (args: unknown) => ({ message: {
  role: "assistant", stopReason: "toolUse",
  content: [{ type: "toolCall", id: "call_1", name: "pi_agents_submit_result", arguments: args }],
} });

test("an analyst result submitted as a JSON string is unwrapped into the structured object before native validation", t => {
  const { handlers } = analystHarness(t, TERMS);
  const object = finding();
  const rewritten = handlers.get("message_end")!(call({ result: JSON.stringify(object) }));
  assert.ok(rewritten, "a stringified result must be repaired, not left for native validation to reject");
  assert.deepEqual(rewritten.message.content[0].arguments, { result: object });
  // Text that is not a complete analyst object is left alone for native validation to reject.
  assert.equal(handlers.get("message_end")!(call({ result: "{\"findings\": [" })), undefined);
});

test("a native rejection of an unparseable string result tells the analyst exactly what to change", t => {
  const { handlers } = analystHarness(t, TERMS);
  const broken = '{"source": "room/terms.md", "findings": [{"topic": "Metric"}, "locator": "Section 2.3"}]}';
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "call_9", name: "pi_agents_submit_result", arguments: { result: broken } }] },
    { role: "toolResult", toolCallId: "call_9", toolName: "pi_agents_submit_result", isError: true,
      content: [{ type: "text", text: 'Validation failed for tool "pi_agents_submit_result":\n  - result: expected object, got string' }] },
  ];
  const out = handlers.get("context_with_system")!({ messages });
  assert.ok(out, "the native validation message must be augmented");
  const text = out.messages[1].content.map((part: { text?: string }) => part.text ?? "").join("");
  assert.match(text, /expected object, got string/u);
  assert.match(text, /not a quoted string/u);
  assert.match(text, /not valid JSON/u);
  assert.match(text, /position \d+/u);
});

test("an analyst finding with an unverifiable optional locator is accepted without that locator; its quote is still verified", t => {
  const { handlers, ctx } = analystHarness(t, TERMS);
  const submit = (extra: Record<string, unknown>) => {
    const event = { toolName: "pi_agents_submit_result", input: { result: finding(extra) } };
    return { decision: handlers.get("tool_call")!(event, ctx), result: event.input.result as any };
  };
  const combined = submit({ locator: "Section 2.3; Earn-out note" });
  assert.equal(combined.decision, undefined, combined.decision?.reason);
  assert.equal(Object.hasOwn(combined.result.findings[0], "locator"), false);
  const verbatim = submit({ locator: "Section 2.3 Earn-out." });
  assert.equal(verbatim.decision, undefined, verbatim.decision?.reason);
  assert.equal(verbatim.result.findings[0].locator, "Section 2.3 Earn-out.");
  const fabricated = submit({ quote: "The retention metric is agreed.", locator: "Section 2.3; Earn-out note" });
  assert.match(fabricated.decision?.reason ?? "", /findings\[0\]\.quote/u);
});

test("a diagnosed quote is not followed by a closest-line hint from a different document", () => {
  // The first source shares many words with the quote, so a token-overlap "closest line" picks it,
  // while the quote's verbatim passage is in the second source. Pointing at the first source
  // contradicts the diagnosis and sends the model to the wrong document.
  const notes = { name: "room/notes.md", text: "Licensing revenue notes: platform licensing revenue and recurring annual licensing revenue recognition policy for each annual period.\n" };
  const plan = { name: "room/plan.md", text: "Platform licensing: Recurring annual revenue of $10 million modeled on a pipeline of new transactions.\n" };
  const message = validateReportGrounding('The plan assumes ("Platform licensing: Recurring annual revenue...").', [notes, plan])
    .find(({ kind }) => kind === "quote")?.message ?? "";
  assert.match(message, /"Platform licensing: Recurring annual revenue" is verbatim in `room\/plan\.md`/u);
  assert.doesNotMatch(message, /closest exact line in `room\/notes\.md`/u);
});
