import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RunStore } from "../store.ts";
import { parseTopics, runFollowUp } from "../follow-up.ts";

const QUOTE = "Either party may terminate upon a change of control.";
const SOURCE = `# Synthetic MSA\r\n\r\n## Section 8 · Assignment\r\n${QUOTE}\r\n`;
const TOPICS = ["Change-of-control termination", "IP indemnity"];
const MODEL = { provider: "ollama", id: "synthetic-chat", api: "openai-completions" };
const BASE = "# Final report\n\nOriginal report.\n";
const GATE_BASE = "# Draft\n\nAttorney gate draft.\n";

type ReviewContext = Parameters<typeof runFollowUp>[3];

function fixture(t: TestContext, { gate = false, workflow = "contract-review", params = { target: "matter" } }: {
  gate?: boolean; workflow?: string; params?: Record<string, string>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-follow-up-"));
  fs.mkdirSync(path.join(root, "matter"));
  fs.writeFileSync(path.join(root, "matter", "agreement.md"), SOURCE);
  fs.writeFileSync(path.join(root, "unrelated.txt"), "Unrelated matter. IP indemnification is excluded from the cap.");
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

function fake(review?: (input: any, answers: any[]) => unknown | Promise<unknown>): ReviewContext {
  return {
    model: MODEL,
    modelRegistry: {
      async complete(model, context, options) {
        assert.deepEqual(model, MODEL);
        assert.equal(context.messages.length, 1);
        assert.ok(!("tools" in context));
        assert.ok(options.signal);
        const input = JSON.parse(context.messages[0].content);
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
        return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(data) }] };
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

test("completed run saves verified quotes, scoped no-match, audit and immutable cumulative revisions", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t);
  let calls = 0;
  const ctx = fake((input, answers) => {
    calls++;
    assert.deepEqual(input.passages.map(({ document }: { document: string }) => document), ["matter/agreement.md"]);
    return { answers };
  });
  const original = db.getRun("run");
  assert.deepEqual(await runFollowUp(db, root, request, ctx), { version: 2 });
  assert.deepEqual(await runFollowUp(db, root, request, { ...ctx, model: undefined }), { version: 2 });
  assert.equal(calls, 1);
  assert.deepEqual(db.getRun("run"), original);
  const [v1, v2] = revisions();
  assert.equal(v1.markdown, BASE);
  assert.equal(v1.pass_json, null);
  const audit = JSON.parse(v2.pass_json!);
  assert.equal(audit.requestedBy, os.userInfo().username);
  assert.equal(audit.model, "ollama/synthetic-chat");
  assert.ok(Number.isFinite(Date.parse(audit.requestedAt)));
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
  await assert.rejects(runFollowUp(db, root, { ...request, topics: "Changed topics" }, ctx), /already bound/);
  assert.deepEqual(await runFollowUp(db, root, { ...request, requestId: randomUUID() }, ctx), { version: 3 });
  assert.deepEqual(revisions().slice(0, 2), [v1, v2]);
  assert.match(revisions()[2].markdown, /Pass #2/);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM run_events WHERE type = 'partner_follow_up'").get()?.n, 2);
});

test("a gate pass neither decides nor advances the workflow and carries forward when it completes", async (t) => {
  const { db, root, request, revisions } = fixture(t, { gate: true });
  const original = db.getRun("run");
  await runFollowUp(db, root, request, fake());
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
  assert.deepEqual(await runFollowUp(db, root, request, fake()), { version: 2 });
  await runFollowUp(db, root, { ...request, stage: "completed", requestId: randomUUID() }, fake());
  assert.match(revisions()[3].markdown, /Pass #2/);
  assert.deepEqual(revisions().slice(0, 3), [v1, v2, v3]);
});

test("concurrent requests are fenced across connections and a closed gate does not acquire a revision", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t, { gate: true });
  let proceed!: () => void;
  const pending = new Promise<void>((resolve) => { proceed = resolve; });
  const first = runFollowUp(db, root, request, fake(async (_input, answers) => {
    await pending;
    return { answers };
  }));
  const other = new RunStore(root);
  t.after(() => other.close());
  await assert.rejects(runFollowUp(other, root, request, fake()), /already in progress/);
  await assert.rejects(runFollowUp(other, root, { ...request, requestId: randomUUID() }, fake()), /already in progress/);
  sql.exec("UPDATE checkpoints SET status = 'approved' WHERE id = 'gate'");
  proceed();
  await assert.rejects(first, /run changed/);
  assert.deepEqual(revisions(), []);
  assert.equal(sql.prepare("SELECT lease_until FROM follow_up_requests").get()?.lease_until, 0);
  await assert.rejects(runFollowUp(other, root, request, fake()), /requires the current attorney review gate/);
});

test("an expired attempt cannot consume or release a subsequent reservation", async (t) => {
  const { db, root, sql, request, revisions } = fixture(t);
  let proceed!: () => void;
  const pending = new Promise<void>((resolve) => { proceed = resolve; });
  const first = runFollowUp(db, root, request, fake(async (_input, answers) => {
    await pending;
    return { answers };
  }));
  sql.exec("UPDATE follow_up_requests SET lease_until = 0");
  await runFollowUp(db, root, request, fake());
  proceed();
  await assert.rejects(first, /attempt expired/);
  assert.equal(revisions().length, 2);
  assert.deepEqual(await runFollowUp(db, root, request, fake()), { version: 2 });
});

test("an unsupported provider or malformed answer fails atomically and can be retried", async (t) => {
  const { db, root, request, revisions } = fixture(t);
  await assert.rejects(runFollowUp(db, root, request, { ...fake(), model: { ...MODEL, provider: "cloud" } }), /Select a local/);
  await assert.rejects(runFollowUp(db, root, request, fake((_i, answers) => ({ answers: [answers[0], answers[0]] }))), /exactly once/);
  assert.equal(revisions().length, 0);
  assert.deepEqual(await runFollowUp(db, root, request, fake()), { version: 2 });
});

test("legacy KB scope skips links to other matters and records unreadable documents", async (t) => {
  const { db, root, request, revisions } = fixture(t, { workflow: "kb-query", params: { knowledge_dir: "matter" } });
  fs.symlinkSync(path.join(root, "unrelated.txt"), path.join(root, "matter", "link.txt"));
  fs.writeFileSync(path.join(root, "matter", "unsupported.pdf"), "%PDF synthetic");
  fs.writeFileSync(path.join(root, "matter", "not-utf8.txt"), Buffer.from([0xff]));
  await runFollowUp(db, root, request, fake((input, answers) => {
    assert.deepEqual(input.passages.map(({ document }: { document: string }) => document), ["matter/agreement.md"]);
    return { answers };
  }));
  const audit = JSON.parse(revisions()[1].pass_json!);
  assert.deepEqual(audit.findings.map(({ status }: { status: string }) => status), ["partial", "partial"]);
  assert.deepEqual(audit.sources.filter(({ state }: { state: string }) => state === "unreadable").map(({ document }: { document: string }) => document),
    ["matter/link.txt", "matter/not-utf8.txt", "matter/unsupported.pdf"]);
});

test("wrong passage, non-verbatim wording and unsupported factual analysis stay out of the report", async (t) => {
  const { db, root, request, revisions } = fixture(t);
  await runFollowUp(db, root, { ...request, topics: [...TOPICS, "Fees"] }, fake((_input, answers) => ({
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
