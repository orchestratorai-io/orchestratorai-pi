import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { OLLAMA_TURN_OUTPUT_TOKENS, ollamaOutputBudgetPayload, ollamaRequestPayload } from "../ollama-thinking.ts";
import { LENGTH_STOP_PROMPT, MAX_FAIL_CLOSED_RESUBMISSIONS, registerReportGrounding } from "../report-grounding.ts";
import { RunStore } from "../store.ts";
import { RESULT_RECOVERY_PROMPT } from "../submission-recovery.ts";
import { MAX_SHAPE_CORRECTIONS, registerSubmissionShape, submissionShape } from "../submission-shape.ts";

const extensionDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workflowsDir = path.resolve(extensionDir, "../../workflows");
const qwen = { provider: "ollama", api: "openai-completions", id: "qwen3.6:35b-mlx" };
const RESULT_TOOL = "pi_agents_submit_result";

/** A fake ExtensionAPI that keeps every handler, like Pi's runner, in registration order. */
function fakePi(activeTools: () => string[] = () => [RESULT_TOOL]) {
  const handlers = new Map<string, Function[]>();
  const pi = {
    on: (event: string, fn: Function) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    getActiveTools: activeTools,
  } as any;
  const all = (event: string) => handlers.get(event) ?? [];
  return {
    pi,
    start: (prompt: string, ctx?: unknown) => all("before_agent_start").map((fn) => fn({ prompt }, ctx)),
    // Pi's emitToolCall: handlers run in order and the first block wins.
    toolCall: (input: Record<string, unknown>, ctx?: unknown, toolName = RESULT_TOOL) => {
      let result: any;
      for (const fn of all("tool_call")) {
        const outcome = fn({ toolName, input }, ctx);
        if (outcome) {
          result = outcome;
          if (outcome.block) return outcome;
        }
      }
      return result;
    },
    one: (event: string) => all(event)[0],
  };
}

test("submissionShape mirrors the pi-agents envelope check", () => {
  assert.equal(submissionShape({ result: "x" }), "result");
  assert.equal(submissionShape({ error: { reason: "x" } }), "error");
  assert.equal(submissionShape({ result: "x", error: { reason: "y" } }), "both");
  assert.equal(submissionShape({ result: undefined, error: undefined }), "both");
  assert.equal(submissionShape({}), "neither");
  assert.equal(submissionShape(null), "neither");
  assert.equal(submissionShape(Object.create({ result: "inherited" })), "neither");
});

test("a result call carrying both result and error gets bounded corrective guidance, then stops the agent", () => {
  const { pi, start, toolCall } = fakePi();
  registerSubmissionShape(pi);
  start("Diligence boundary: synthesis\nSynthesize.");
  const both = { result: "Error: cannot resolve the grounding conflict.", error: { reason: "Grounding conflict." } };

  for (let attempt = 1; attempt <= MAX_SHAPE_CORRECTIONS; attempt++) {
    const outcome = toolCall(both);
    assert.equal(outcome?.block, true);
    assert.equal(outcome?.terminate, undefined, "corrections keep the agent running");
    assert.match(outcome.reason, new RegExp(`shape correction ${attempt}/${MAX_SHAPE_CORRECTIONS}`));
    assert.match(outcome.reason, /both `result` and `error`/);
    assert.match(outcome.reason, /only\s+`result`/);
    assert.match(outcome.reason, /only `error`, shaped \{"error": \{"reason"/);
  }
  // The runtime's single recovery nudge continues the same assignment and does not reset the bound.
  start(RESULT_RECOVERY_PROMPT);
  const stop = toolCall(both);
  assert.equal(stop?.block, true);
  assert.equal(stop?.terminate, true);
  assert.match(stop.reason, /fail-closed after 2 corrections/);

  // The live failure repeated the same call 178 times. Every later repeat stops the agent too.
  for (let i = 0; i < 178; i++) assert.equal(toolCall(both)?.terminate, true);

  // Well-formed calls and other tools are never touched, even after the bound is spent.
  assert.equal(toolCall({ result: "## Matrix" }), undefined);
  assert.equal(toolCall({ error: { reason: "The room has no readable documents." } }), undefined);
  assert.equal(toolCall(both, undefined, "read"), undefined);

  // A new assignment starts with a fresh bound; a call with neither key counts the same way.
  start("Diligence boundary: report\nWrite.");
  const neither = toolCall({});
  assert.equal(neither?.block, true);
  assert.equal(neither?.terminate, undefined);
  assert.match(neither.reason, /shape correction 1\/2\): This call supplied neither `result` nor `error`/);
});

test("the shape guard answers before report grounding, so a short `result` beside an `error` cannot slip past it", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-shape-order-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, "room", "01-agreement.md"), "# Agreement\nLiability is capped at three months of fees paid under the applicable order.\n");
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "dd-shape", workflow: "due-diligence", title: "DD", params: { target: "room" } });
  db.appendEvent({ runId: "dd-shape", type: "node_session", summary: "Synth", detail: "shape-session" });
  const ctx = { cwd, sessionManager: { getSessionFile: () => "shape-session", getSessionDir: () => cwd } };

  // Registration order as in index.ts.
  const { pi, start, toolCall } = fakePi();
  registerSubmissionShape(pi);
  registerReportGrounding(pi, () => db);
  start("Diligence boundary: synthesis\nSynthesize.", ctx);
  const outcome = toolCall({ result: "Error: blocked.", error: { reason: "Blocked." } }, ctx);
  assert.equal(outcome?.block, true);
  assert.match(outcome.reason, /shape correction 1\/2/);

  const index = readFileSync(path.join(extensionDir, "index.ts"), "utf8");
  const shape = index.indexOf("registerSubmissionShape(pi);");
  assert.ok(shape > 0, "index.ts registers the shape guard");
  for (const later of ["registerRequiredSource(pi);", "registerDiligenceEvidence(", "registerDealMemoResult(", "registerReportGrounding(pi", "registerSourcePassages(pi", "registerDealMemoHandoff(pi"]) {
    assert.ok(index.indexOf(later) > shape, `${later} runs after the shape guard`);
  }
});

test("report grounding stops the agent after a bounded number of fail-closed blocks", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-fail-closed-cap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, "room", "01-agreement.md"), "# Agreement\nLiability is capped at three months of fees paid under the applicable order.\n");
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "dd-cap", workflow: "due-diligence", title: "DD", params: { target: "room" } });
  db.appendEvent({ runId: "dd-cap", type: "node_session", summary: "Stage", detail: "cap-session" });
  const ctx = { cwd, sessionManager: { getSessionFile: () => "cap-session", getSessionDir: () => cwd } };

  const unsupported = "## Risk matrix\nThe agreement states \"a fabricated clause that is not in the room\".\n";
  const report = "# Due diligence - Synthetic\n\n## Risk matrix\nThe agreement states \"a fabricated clause that is not in the room\".\n";
  for (const [prompt, result] of [
    ["Diligence boundary: synthesis\nSynthesize.", unsupported],
    ["Diligence boundary: report\nWrite.", report],
  ]) {
    const { pi, start, toolCall } = fakePi();
    registerReportGrounding(pi, () => db);
    start(prompt, ctx);
    const outcomes = Array.from({ length: 2 + MAX_FAIL_CLOSED_RESUBMISSIONS + 3 }, () => toolCall({ result }, ctx));
    assert.ok(outcomes.every((outcome) => outcome?.block === true), prompt);
    assert.match(outcomes[0].reason, /attempt 1\/2/);
    assert.match(outcomes[1].reason, /attempt 2\/2/);
    for (const blocked of outcomes.slice(2, 2 + MAX_FAIL_CLOSED_RESUBMISSIONS)) {
      assert.match(blocked.reason, /fail-closed after 2/);
      assert.equal(blocked.terminate, undefined, "the model may still correct or submit a native error");
    }
    for (const stopped of outcomes.slice(2 + MAX_FAIL_CLOSED_RESUBMISSIONS)) {
      assert.equal(stopped.terminate, true, prompt);
      assert.match(stopped.reason, /stopping the agent[\s\S]*a fabricated clause/);
    }
    // A clean submission is still accepted once the bound is spent.
    if (prompt.startsWith("Diligence boundary: synthesis")) {
      assert.equal(toolCall({ result: "## Risk matrix\nLiability is capped at three months of fees paid under the applicable order.\n" }, ctx), undefined);
    }
  }
});

test("a turn that hits the output ceiling is dropped, re-asked with thinking off, and bounded", () => {
  let activeTools = [RESULT_TOOL];
  const { pi, start, one } = fakePi(() => activeTools);
  registerReportGrounding(pi, () => { throw new Error("no store needed"); });
  const prior = { type: "custom", customType: "earlier", data: {} };
  let aborted = 0;
  const ctx = { model: qwen, abort: () => aborted++ };
  const turnEnd = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => one("turn_end")({
    type: "turn_end", turnIndex: 0, message, toolResults: [], messageEntryId: "entry-9", toolResultEntryIds: [],
    entries: [prior], continue: false, outcome: "completed", ...extra,
  }, ctx);
  const request = (payload: Record<string, unknown>) => one("before_provider_request")({ type: "before_provider_request", payload }, ctx);
  const runaway = { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "Re-drafting the report again." }] };
  const payload = { model: qwen.id, reasoning_effort: "medium", max_tokens: OLLAMA_TURN_OUTPUT_TOKENS };

  // Outside a grounded stage nothing changes.
  assert.equal(turnEnd(runaway), undefined);
  assert.equal(request(payload), undefined);

  start("Diligence boundary: report\nDiligence evidence: room\nWrite.");
  assert.equal(request(payload), undefined, "thinking is untouched until a length stop");
  const outcome = turnEnd(runaway);
  assert.equal(outcome?.continue, true);
  assert.deepEqual(outcome.entries, [
    prior,
    { type: "context_edit", targetId: "entry-9", replacement: null },
    { type: "custom_message", customType: "orchestrator:length-stop", content: LENGTH_STOP_PROMPT, display: false },
  ]);
  assert.match(LENGTH_STOP_PROMPT, /pi_agents_submit_result/);
  assert.deepEqual(request(payload), { ...payload, reasoning_effort: "none" }, "the rest of the stage runs without thinking");
  assert.equal(request(payload).max_tokens, OLLAMA_TURN_OUTPUT_TOKENS, "the ceiling stays in place");

  // Pi fails truncated tool calls itself and continues; the stop still counts toward the bound.
  const truncatedCall = { ...runaway, content: [{ type: "toolCall", id: "c1", name: RESULT_TOOL, arguments: { result: "# Due dil" } }] };
  assert.equal(turnEnd(truncatedCall, { toolResults: [{ role: "toolResult", isError: true }] }), undefined);
  assert.equal(aborted, 0);
  assert.equal(turnEnd(runaway), undefined, "past the bound the stage is stopped instead of re-asked");
  assert.equal(aborted, 1);

  // The runtime's recovery prompt keeps the stage; a new stage starts fresh.
  start(RESULT_RECOVERY_PROMPT);
  assert.deepEqual(request(payload), { ...payload, reasoning_effort: "none" });
  start("Deal Memo handoff: report run-1\nWrite.");
  assert.equal(request(payload), undefined);
  assert.equal(turnEnd(runaway)?.continue, true);

  // Normal stops, tool-using turns and stages with other tools keep their existing handling.
  start("Diligence boundary: report\nWrite.");
  assert.equal(turnEnd({ ...runaway, stopReason: "toolUse" }), undefined);
  assert.equal(turnEnd({ ...runaway, stopReason: "error" }, { outcome: "error" }), undefined);
  activeTools = ["read", RESULT_TOOL];
  assert.equal(turnEnd(runaway), undefined);
});

test("every Ollama request carries a per-turn max_tokens ceiling that Ollama honours", () => {
  const base = { model: qwen.id, messages: [], max_completion_tokens: 16384 };
  // Ollama ignores max_completion_tokens; max_tokens is the field it applies to thinking and answer.
  assert.deepEqual(ollamaOutputBudgetPayload(base, qwen), { ...base, max_tokens: OLLAMA_TURN_OUTPUT_TOKENS });
  assert.deepEqual(ollamaOutputBudgetPayload({ ...base, max_tokens: 200_000 }, qwen), { ...base, max_tokens: OLLAMA_TURN_OUTPUT_TOKENS });
  assert.equal(ollamaOutputBudgetPayload({ ...base, max_tokens: 4096 }, qwen), undefined, "a smaller explicit limit is kept");
  assert.deepEqual(ollamaOutputBudgetPayload(base, { ...qwen, id: "gemma4:e4b" }), { ...base, max_tokens: OLLAMA_TURN_OUTPUT_TOKENS });
  assert.equal(ollamaOutputBudgetPayload(base, { ...qwen, provider: "anthropic" }), undefined);
  assert.equal(ollamaOutputBudgetPayload(base, { ...qwen, api: "openai-responses" }), undefined);
  assert.equal(ollamaOutputBudgetPayload([base], qwen), undefined);
  assert.equal(ollamaOutputBudgetPayload(undefined, qwen), undefined);

  // Composed with the existing thinking override.
  assert.deepEqual(ollamaRequestPayload(base, qwen, "off"), { ...base, reasoning_effort: "none", max_tokens: OLLAMA_TURN_OUTPUT_TOKENS });
  assert.deepEqual(ollamaRequestPayload(base, qwen, "medium"), { ...base, max_tokens: OLLAMA_TURN_OUTPUT_TOKENS });
  assert.equal(ollamaRequestPayload(base, { ...qwen, provider: "openai" }, "off"), undefined);
  const index = readFileSync(path.join(extensionDir, "index.ts"), "utf8");
  assert.match(index, /pi\.on\("before_provider_request"[\s\S]{0,200}ollamaRequestPayload\(payload, ctx\.model, pi\.getThinkingLevel\(\)\)/);
});

test("the turn ceiling fits the largest deliverable any workflow allows, even at one token per character", () => {
  let largest = 0;
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "maxLength" && typeof value === "number") largest = Math.max(largest, value);
      else visit(value);
    }
  };
  for (const file of readdirSync(workflowsDir).filter((name) => name.endsWith(".yaml"))) {
    visit(parse(readFileSync(path.join(workflowsDir, file), "utf8")));
  }
  assert.ok(largest >= 20_000, "found the report schemas");
  assert.ok(OLLAMA_TURN_OUTPUT_TOKENS > largest, `${OLLAMA_TURN_OUTPUT_TOKENS} tokens leave room for a ${largest}-character deliverable`);
});
