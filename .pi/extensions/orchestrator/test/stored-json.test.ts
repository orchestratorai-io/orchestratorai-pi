// A corrupt or wrong-shaped JSON column read back from the run store must fail
// as a CorruptRecordError (a SyntaxError) that never quotes the stored text, and
// must never be read as verified provenance or silently replace stored state.
// Run: npm test (from .pi/extensions/orchestrator).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RunStore } from "../store.ts";
import { createSourceManifest, pinnedSourceRoots, readPinnedSources } from "../follow-up-sources.ts";
import { CorruptRecordError } from "../stored-json.ts";

// A stored payload that carries a matter path. V8's own SyntaxError quotes the
// input, so this path must never reach an error message.
const STORED_PATH = "/srv/matter-x/closing-memo.md";
const TRUNCATED = `{"version":1,"roots":["${STORED_PATH}"`;
const MALFORMED = [TRUNCATED, "{bad", "", "{\"a\":", "nul"];

function tempDir(tag: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pi-${tag}-`));
}

function withStore(tag: string, fn: (db: RunStore, raw: DatabaseSync, dir: string) => void | Promise<void>) {
  return async () => {
    const dir = tempDir(tag);
    const db = new RunStore(dir);
    const raw = new DatabaseSync(db.path);
    try {
      await fn(db, raw, dir);
    } finally {
      raw.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** The thrown error is a sanitized CorruptRecordError that names the record but not its text. */
function corrupt(pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof CorruptRecordError, `expected CorruptRecordError, got ${String(error)}`);
    assert.ok(error instanceof SyntaxError);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /matter-x|closing-memo|\{bad|"version"|"a"/);
    assert.doesNotMatch(error.message, /\/Users\/|\/home\//);
    return true;
  };
}

// ------------------------------------------------------- follow-up-sources

test("pinnedSourceRoots treats a malformed or wrong-type manifest as having no pinned roots", () => {
  for (const saved of [...MALFORMED, "null", "123", "[]", "\"roots\"", "true",
    "{\"version\":1,\"roots\":{}}", "{\"version\":1,\"roots\":\"/srv\"}", "{\"version\":2,\"roots\":[\"a\"]}"]) {
    assert.deepEqual(pinnedSourceRoots(saved), [], `manifest ${JSON.stringify(saved)}`);
  }
  assert.deepEqual(pinnedSourceRoots("{\"version\":1,\"roots\":[\"a\",\"\",7,\"b\"],\"entries\":[]}"), ["a", "b"]);
  assert.deepEqual(pinnedSourceRoots(null), []);
});

test("readPinnedSources fails closed on a malformed or wrong-shape manifest and never returns sources", () => {
  const dir = tempDir("manifest");
  try {
    fs.writeFileSync(path.join(dir, "memo.md"), "The closing date is in the record.\n");
    const valid = createSourceManifest(dir, { workflow: "contract-review", params: { target: "memo.md" } });
    assert.equal(readPinnedSources(dir, valid)[0].state, "searched");

    const manifestCorrupt = corrupt(/pinned source manifest .*unreadable/);
    for (const saved of [TRUNCATED, "{bad", "{\"a\":", "nul"]) {
      assert.throws(() => readPinnedSources(dir, saved), manifestCorrupt, `manifest ${JSON.stringify(saved)}`);
    }
    for (const saved of ["null", "123", "[]", "\"x\"", "true", "[{\"version\":1}]"]) {
      assert.throws(() => readPinnedSources(dir, saved), manifestCorrupt, `manifest ${saved}`);
    }
    const shaped = JSON.parse(valid) as { version: number; roots: unknown; entries: unknown };
    for (const damage of [
      { roots: undefined }, { roots: "memo.md" }, { roots: { 0: "memo.md" } }, { roots: [7] }, { roots: [""] },
      { entries: undefined }, { entries: {} }, { entries: [null] }, { entries: [["memo.md"]] }, { entries: [{ document: 7 }] },
    ]) {
      const saved = JSON.stringify({ ...shaped, ...damage });
      assert.throws(() => readPinnedSources(dir, saved), manifestCorrupt, `manifest ${saved}`);
    }
    // Existing, more specific answers are unchanged.
    assert.throws(() => readPinnedSources(dir, ""), /has no pinned source manifest/);
    assert.throws(() => readPinnedSources(dir, null), /has no pinned source manifest/);
    assert.throws(() => readPinnedSources(dir, "{\"version\":2,\"roots\":[],\"entries\":[]}"), /unsupported source manifest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- store

test("a malformed latest step result fails resume as a sanitized SyntaxError; JSON null is a value", withStore("steps", (db, raw) => {
  db.createRun({ id: "r", workflow: "review", title: "Review", params: {} });
  db.appendEvent({ runId: "r", type: "node_completed", summary: "s", stepIndex: 0, value: "v" });
  const set = raw.prepare("UPDATE run_events SET value_json = ? WHERE run_id = 'r' AND step_index = 0");
  for (const damaged of MALFORMED) {
    set.run(damaged);
    assert.throws(() => db.completedStepValues("r"), corrupt(/result of step 1 .*corrupt/), JSON.stringify(damaged));
  }
  set.run("null");
  assert.deepEqual([...db.completedStepValues("r")], [[0, null]]);
  set.run("123");
  assert.deepEqual([...db.completedStepValues("r")], [[0, 123]]);
}));

test("a malformed step override fails as a sanitized SyntaxError instead of being dropped", withStore("overrides", (db, raw) => {
  db.createRun({ id: "r", workflow: "review", title: "Review", params: {} });
  const put = raw.prepare("INSERT OR REPLACE INTO step_overrides (run_id, step_index, value_json, note, at) VALUES ('r', 2, ?, NULL, '2026-01-01')");
  for (const damaged of MALFORMED) {
    put.run(damaged);
    assert.throws(() => db.stepOverrides("r"), corrupt(/override for step 3 .*corrupt/), JSON.stringify(damaged));
  }
  put.run("[\"edited\"]");
  assert.deepEqual([...db.stepOverrides("r")], [[2, ["edited"]]]);
}));

test("append and merge never replace a malformed or wrong-type stored value; set repairs it", withStore("state", (db, raw) => {
  db.createRun({ id: "r", workflow: "review", title: "Review", params: {} });
  const stored = () => raw.prepare("SELECT value_json, version FROM run_state WHERE run_id = 'r' AND key = ?");
  const damage = (key: string, value: string) =>
    raw.prepare("UPDATE run_state SET value_json = ? WHERE run_id = 'r' AND key = ?").run(value, key);

  db.updateState("r", "list", "append", "first");
  for (const damaged of [...MALFORMED, "null", "123", "\"text\"", "{\"0\":\"first\"}"]) {
    damage("list", damaged);
    const before = stored().get("list");
    assert.throws(() => db.updateState("r", "list", "append", "second"), corrupt(/run state .*corrupt/), damaged);
    assert.deepEqual(stored().get("list"), before, "a failed append must leave the stored row untouched");
  }
  damage("list", "[\"first\"]");
  assert.deepEqual(db.updateState("r", "list", "append", "second").value, ["first", "second"]);

  db.updateState("r", "facts", "merge", { a: 1 });
  for (const damaged of [...MALFORMED, "null", "123", "\"text\"", "[{\"a\":1}]"]) {
    damage("facts", damaged);
    const before = stored().get("facts");
    assert.throws(() => db.updateState("r", "facts", "merge", { b: 2 }), corrupt(/run state .*corrupt/), damaged);
    assert.deepEqual(stored().get("facts"), before, "a failed merge must leave the stored row untouched");
  }
  damage("facts", "{\"a\":1}");
  assert.deepEqual(db.updateState("r", "facts", "merge", { b: 2 }).value, { a: 1, b: 2 });

  db.updateState("r", "note", "set", "old");
  damage("note", TRUNCATED);
  assert.deepEqual(db.updateState("r", "note", "set", "new"), { value: "new", version: 2 });
}));

test("getState reports a malformed stored value as a sanitized SyntaxError", withStore("get-state", (db, raw) => {
  db.createRun({ id: "r", workflow: "review", title: "Review", params: {} });
  db.updateState("r", "list", "append", "first");
  db.updateState("r", "note", "set", "kept");
  for (const damaged of MALFORMED) {
    raw.prepare("UPDATE run_state SET value_json = ? WHERE run_id = 'r' AND key = 'list'").run(damaged);
    assert.throws(() => db.getState("r"), corrupt(/run state .*corrupt/), JSON.stringify(damaged));
    assert.throws(() => db.getState("r", "list"), corrupt(/run state .*corrupt/), JSON.stringify(damaged));
    assert.deepEqual(db.getState("r", "note"), { note: "kept" });
  }
}));

test("a malformed or wrong-shape saved follow-up pass fails closed instead of being dropped from the report", withStore("passes", (db, raw) => {
  const pass = {
    requestedBy: "Partner", requestedAt: "2026-01-01T00:00:00.000Z", model: "local",
    sources: [{ document: "memo.md", state: "searched", sha256: "a".repeat(64) }],
    findings: [{
      topic: "Closing date", status: "found", severity: "LOW",
      verbatim_quotes: [{ document: "memo.md", location: "line 1", start: 0, end: 10, text: "The closing" }],
      analysis: "Stated.", suggested_action: "None.",
    }],
  };
  const finding = pass.findings[0];
  const quote = finding.verbatim_quotes[0];
  const shapes: unknown[] = [
    null, 123, "pass", [pass], {},
    { ...pass, requestedBy: 7 }, { ...pass, model: null },
    { ...pass, sources: {} }, { ...pass, sources: [null] }, { ...pass, sources: [{ document: "memo.md", state: "verified" }] },
    { ...pass, sources: [{ document: 7, state: "searched" }] }, { ...pass, sources: [{ ...pass.sources[0], reason: 7 }] },
    { ...pass, findings: {} }, { ...pass, findings: [null] }, { ...pass, findings: [[finding]] },
    { ...pass, findings: [{ ...finding, status: "verified" }] }, { ...pass, findings: [{ ...finding, severity: "CRITICAL" }] },
    { ...pass, findings: [{ ...finding, topic: 7 }] }, { ...pass, findings: [{ ...finding, analysis: null }] },
    { ...pass, findings: [{ ...finding, verbatim_quotes: {} }] }, { ...pass, findings: [{ ...finding, verbatim_quotes: [null] }] },
    { ...pass, findings: [{ ...finding, verbatim_quotes: [{ ...quote, text: 7 }] }] },
  ];
  const damaged = [...MALFORMED.map((text) => ({ text })), ...shapes.map((value) => ({ text: JSON.stringify(value) }))];
  for (const [index, { text }] of damaged.entries()) {
    const id = `run-${index}`;
    db.createRun({ id, workflow: "contract-review", title: id, params: {} });
    const insert = raw.prepare("INSERT INTO report_revisions (run_id, version, stage, created_at, markdown, pass_json) VALUES (?, ?, 'draft', '2026-01-01', 'base', ?)");
    insert.run(id, 1, null);
    insert.run(id, 2, text);
    assert.throws(() => db.finishRun(id, { status: "completed", resultMarkdown: "# Report\n" }, { checkpointId: `cp-${index}` }),
      corrupt(/partner follow-up .*corrupt/), text);
    assert.equal(db.getRun(id)?.status, "queued", "the run must not be marked completed with a pass silently dropped");
    assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM report_revisions WHERE run_id = ?").get(id) as { n: number }).n, 2);
  }

  db.createRun({ id: "good", workflow: "contract-review", title: "good", params: {} });
  const insert = raw.prepare("INSERT INTO report_revisions (run_id, version, stage, created_at, markdown, pass_json) VALUES ('good', ?, 'draft', '2026-01-01', 'base', ?)");
  insert.run(1, null);
  insert.run(2, JSON.stringify(pass));
  db.finishRun("good", { status: "completed", resultMarkdown: "# Report\n" }, { checkpointId: "cp-good" });
  const rendered = raw.prepare("SELECT markdown FROM report_revisions WHERE run_id = 'good' AND version = 3").get() as { markdown: string };
  assert.match(rendered.markdown, /Partner Follow-Up Findings \(Pass #1\)/);
  assert.match(rendered.markdown, /### Closing date/);
}));

test("a malformed or wrong-shape pinned Deal Memo handoff is rejected without reading it as verified", withStore("handoff", (db) => {
  const row = db.createRun({ id: "memo", title: "Memo", workflow: "deal-memo", params: {} });
  const unreadable = /^Deal Memo handoff rejected: The pinned Deal Memo input record is unreadable\./;
  const handoff = { document: "memo.md", inputSha256: "a".repeat(64) };
  const parent = { id: "parent", exportSha256: "b".repeat(64), format: "export" };
  for (const saved of [TRUNCATED, "{bad", "", "nul",
    "123", "true", "\"memo.md\"", "[]", JSON.stringify([handoff]), "{}",
    JSON.stringify({ error: 7 }), JSON.stringify({ error: null }),
    JSON.stringify({ ...handoff, document: 7 }), JSON.stringify({ ...handoff, inputSha256: null }),
    JSON.stringify({ ...handoff, parent: [] }), JSON.stringify({ ...handoff, parent: "parent" }),
    JSON.stringify({ ...handoff, parent: { ...parent, id: 7 } }), JSON.stringify({ ...handoff, parent: { ...parent, format: "verified" } }),
  ]) {
    assert.throws(() => db.verifyDealMemoHandoff({ ...row, deal_memo_handoff_json: saved }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, unreadable, saved);
      assert.doesNotMatch(error.message, /matter-x|closing-memo|\{bad|memo\.md/);
      return true;
    }, saved);
  }
  // The existing answers for a legacy row and a recorded rejection are unchanged.
  assert.throws(() => db.verifyDealMemoHandoff({ ...row, deal_memo_handoff_json: null }), /predates pinned Deal Memo inputs/);
  assert.throws(() => db.verifyDealMemoHandoff({ ...row, deal_memo_handoff_json: "null" }), /predates pinned Deal Memo inputs/);
  assert.throws(() => db.verifyDealMemoHandoff({ ...row, deal_memo_handoff_json: JSON.stringify({ error: "Recorded reason." }) }), /^Error: Recorded reason\.$|Recorded reason\./);
}));
