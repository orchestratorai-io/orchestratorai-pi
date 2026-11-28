import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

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
