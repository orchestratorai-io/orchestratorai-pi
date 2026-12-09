import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseQuote, displayQuote } from "../quote-repair.ts";

const SOURCE = [{
  name: "room/terms.md",
  text: [
    "7.3 Transition Services Agreement For a period of up to 12 months after Closing, the sellers will assist the buyer.",
    'Support is priced at rates agreed in a Transition Services Agreement ("SA") to be negotiated prior to Closing.',
    "Insurer: currently in market; binders expected within 14 days of signing.",
    "The founders (two named officers) will each retain a minority interest, subject to a vesting schedule with a cliff, accelerating on a sale.",
  ].join("\n"),
}];

test("a verbatim quote needs no repair", () => {
  assert.equal(diagnoseQuote("binders expected within 14 days of signing", SOURCE), undefined);
});

test("a capitalization-only difference names the source's own casing", () => {
  assert.match(diagnoseQuote("Binders expected within 14 days of signing", SOURCE) ?? "",
    /in capitalization; copy "binders expected within 14 days of signing" exactly/u);
});

test("a curly-quote difference offers the source's own marks", () => {
  assert.match(diagnoseQuote("Services Agreement (“SA”) to be negotiated", SOURCE) ?? "",
    /only in its quotation marks.*"Services Agreement \("SA"\) to be negotiated"/u);
});

test("a repeated passage is explained at the occurrence that matches the rest of the quote", () => {
  const message = diagnoseQuote("Transition Services Agreement to be negotiated prior to Closing", SOURCE) ?? "";
  assert.match(message, /source continues "\("SA"\) to be negotiated prior to Closing\."/u);
  assert.doesNotMatch(message, /For a period/u);
});

test("added opening words are named and the verbatim remainder offered, ignoring a changed final mark", () => {
  const message = diagnoseQuote("The officers will each retain a minority interest, subject to a vesting schedule with a cliff.", SOURCE) ?? "";
  assert.match(message, /opens with words that are not in the source \("The officers"\)/u);
  assert.match(message, /"will each retain a minority interest, subject to a vesting schedule with a cliff"/u);
});

test("text that cannot be traced to the source gets no hint", () => {
  assert.equal(diagnoseQuote("An entirely invented covenant about something else.", SOURCE), undefined);
});

test("hints never offer source text the agent was not shown", () => {
  assert.equal(diagnoseQuote("Binders expected within 14 days of signing", SOURCE, () => false), undefined);
  const shown = (value: string) => !value.includes("negotiated");
  const message = diagnoseQuote("Transition Services Agreement to be negotiated prior to Closing", SOURCE, shown) ?? "";
  assert.doesNotMatch(message, /negotiated prior to Closing\./u);
});

test("long quotes are displayed by whole opening words, never cut mid-word", () => {
  const long = "word ".repeat(30) + "supercalifragilistic " + "tail ".repeat(20);
  const shown = displayQuote(long);
  assert.match(shown, /^the quote beginning "/u);
  const inner = shown.slice(shown.indexOf("\"") + 1, -1);
  assert.ok(long.startsWith(inner + " "), shown);
  assert.equal(displayQuote("short quote"), '"short quote"');
});
