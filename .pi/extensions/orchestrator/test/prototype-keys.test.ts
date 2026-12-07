// Words and parameter names read from documents and saved workflows are looked
// up in plain tables. A name that only an object's prototype carries
// ("constructor", "toString", "__proto__") must read as unknown, never as a
// number word, a scale, a unit or a saved parameter.
// Run: npm test (from .pi/extensions/orchestrator).

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildResumeFlow } from "../journal.ts";
import { readQuantities, spelledNumber, termMismatch, unsupportedNumbers } from "../quantities.ts";
import type { RunRow } from "../store.ts";

test("a prose word that names a prototype property is not a number word", () => {
  assert.ok(Number.isNaN(spelledNumber("constructor")));
  assert.ok(Number.isNaN(spelledNumber("twenty constructor")));
  // "the Constructor (2)" is a defined party with a list number, not a spelled number its digits contradict.
  const quote = "Notice to the Constructor (2) within 30 days.";
  const reading = readQuantities(quote);
  assert.equal(reading.contradictions, 0);
  assert.deepEqual(reading.quantities.map(({ value, unit }) => [value, unit]), [[2, undefined], [30, "day"]]);
  assert.equal(termMismatch("The Constructor has 30 days.", quote), undefined);
  assert.equal(unsupportedNumbers("The constructor is paid $5 million.", "$5 million is paid to the constructor."), false);
  assert.ok(readQuantities("one constructor-years").quantities.every(({ value }) => typeof value === "number"));
  // A prototype name after a number is not a unit: the exact reading, unit included, so a
  // unit table that inherits "constructor" (and so reads "one constructor" as a quantity) fails.
  const pairs = (text: string) => readQuantities(text).quantities.map(({ value, unit }) => [value, unit]);
  assert.deepEqual(pairs("one constructor-years"), []);
  assert.deepEqual(pairs("two constructor"), []);
  assert.deepEqual(pairs("5 constructor"), [[5, undefined]]);
  assert.deepEqual(pairs("3 business constructor"), [[3, undefined]]);
  assert.deepEqual(pairs("5 toString"), [[5, undefined]]);
  assert.deepEqual(pairs("one year-constructor"), [[1, "year"]]);
});

const resumeRun = (task: string, params: Record<string, string> = {}) => ({
  workflow: "contract-review", source_manifest_json: null,
  flow_json: JSON.stringify({
    kind: "workflow",
    body: { kind: "sequence", steps: [
      { kind: "agent", as: "review", task: "Review the document" },
      { kind: "agent", as: "summary", task },
    ] },
    paramDefs: [{ name: "audience", default: "the partner" }],
  }),
  params_json: JSON.stringify(params),
}) as RunRow;

test("resume leaves a placeholder naming a prototype property as written", () => {
  const done = new Map<number, unknown>([[0, "Reviewed."]]);
  for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
    const task = `Summarise {review} for {params.audience} ({params.${name}})`;
    const resume = buildResumeFlow(resumeRun(task), done, new Map());
    assert.equal((resume.flow.steps.at(-1) as { task: string }).task,
      `Summarise {review} for the partner ({params.${name}})`, name);
  }
  // A saved parameter that happens to carry such a name is still substituted.
  const saved = buildResumeFlow(resumeRun("Note {params.constructor}", { constructor: "the builder" }), done, new Map());
  assert.equal((saved.flow.steps.at(-1) as { task: string }).task, "Note the builder");
});
