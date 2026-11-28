import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { sectionResult } from "../deal-memo-result.ts";
import { attachPassages, carriedPassages, quotedLines } from "../source-passages.ts";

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
  assert.equal(carriedPassages(parent), evidence);
  assert.equal(carriedPassages(attachPassages("# Memo", carriedPassages(parent))), evidence);
  assert.match(carriedPassages(draft), /^Source gap:/);
});
