import { locateVerbatimQuote } from "./guards.ts";

/**
 * Concrete repair hints for a quotation that failed verbatim verification.
 *
 * A local model told only that a quote "does not appear verbatim" tends to resubmit the same
 * text, because it cannot see which part is wrong. These hints say exactly where the quote
 * departs from the source and what the source says at that point. They never accept a quote:
 * callers still reject the submission, and every passage a hint offers is sliced from the
 * source itself, so following a hint can only produce verbatim text.
 */

export interface RepairSource {
  name: string;
  text: string;
}

/**
 * Quotation marks folded to one character, one UTF-16 unit for one, so an index in the folded
 * text is the same index in the original and an offered passage is always the source's own text.
 */
export const foldQuoteMarks = (text: string) => text.replace(/['"‘’‚‛“”„‟′″]/gu, "\"");

const ELLIPSIS = /\s*(?:\.\s?\.\s?\.|…)\s*/u;
const TRAILING_PUNCTUATION = /[\s.,;:!?]+$/u;
const MIN_PREFIX_WORDS = 3;
const CONTINUATION_WORDS = 8;
const DISPLAY_CHARS = 200;
const OPENING_CHARS = 120;

/** Whole words only: a long passage is named by its opening words, never cut mid-word. */
function wholeWordsWithin(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.search(/\s\S*$/u);
  return (space > 0 ? cut.slice(0, space) : cut.slice(0, max)).trimEnd();
}

/** A quotation for display in a rejection: in full, or by its opening words with that stated. */
export function displayQuote(text: string): string {
  const folded = text.replace(/\s+/gu, " ").trim();
  return folded.length <= DISPLAY_CHARS ? `"${folded}"` : `the quote beginning "${wholeWordsWithin(folded, OPENING_CHARS)}"`;
}

const lastWords = (text: string, count: number) => {
  const words = text.match(/\S+/gu) ?? [];
  return words.length <= count ? text : words.slice(-count).join(" ");
};

interface Hit {
  name: string;
  text: string;
  start: number;
  end: number;
  exact: string;
}

function finder(sources: readonly RepairSource[], witnessed: (value: string) => boolean) {
  const folded = sources.map((source) => foldQuoteMarks(source.text));
  // Lower-casing keeps indexes only when it keeps the length, so caseless search is skipped otherwise.
  const lowered = folded.map((text) => {
    const lower = text.toLowerCase();
    return lower.length === text.length ? lower : undefined;
  });
  /** Every delivered whole-word occurrence of `candidate`, as the source's own text. */
  return (candidate: string, caseless = false): Hit[] => {
    const plain = foldQuoteMarks(candidate.trim());
    const target = caseless ? plain.toLowerCase() : plain;
    if (!target || target.length !== plain.length) return [];
    const hits: Hit[] = [];
    for (const [i, source] of sources.entries()) {
      const hay = caseless ? lowered[i] : folded[i];
      if (hay === undefined) continue;
      for (let match = locateVerbatimQuote(hay, target); match; match = locateVerbatimQuote(hay, target, match.start + 1)) {
        const exact = source.text.slice(match.start, match.end);
        if (witnessed(exact)) hits.push({ name: source.name, text: source.text, start: match.start, end: match.end, exact });
      }
    }
    return hits;
  };
}

const wordSet = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** The source's own next words after a match, on the same line and only if delivered. */
function continuation(hit: Hit, witnessed: (value: string) => boolean): string | undefined {
  const lineEnd = hit.text.indexOf("\n", hit.end);
  const rest = hit.text.slice(hit.end, lineEnd < 0 ? hit.text.length : lineEnd);
  const words = [...rest.matchAll(/\S+/gu)].slice(0, CONTINUATION_WORDS);
  if (!words.length) return "";
  const last = words[words.length - 1];
  const end = hit.end + last.index + last[0].length;
  if (!witnessed(hit.text.slice(hit.start, end))) return undefined;
  return hit.text.slice(hit.end, end).trim();
}

/**
 * Explain why `quote` is not verbatim in any source and how to fix it, or `undefined` when no
 * part of it can be traced to the source. `witnessed` limits offered text to what the agent
 * was actually shown.
 */
export function diagnoseQuote(
  quote: string,
  sources: readonly RepairSource[],
  witnessed: (value: string) => boolean = () => true,
): string | undefined {
  const q = quote.replace(/\s+/gu, " ").trim();
  if (!q || !sources.length) return;
  const findAll = finder(sources, witnessed);
  const find = (text: string): Hit | undefined => findAll(text)[0];
  const stripped = (text: string) => text.replace(TRAILING_PUNCTUATION, "");
  const findLoose = (text: string) => find(text) ?? (TRAILING_PUNCTUATION.test(text) ? find(stripped(text)) : undefined);

  const whole = find(q);
  if (whole) {
    return whole.exact === q
      ? undefined
      : `differs from \`${whole.name}\` only in its quotation marks or apostrophes; copy ${displayQuote(whole.exact)} exactly.`;
  }

  if (ELLIPSIS.test(q)) {
    const parts = q.split(ELLIPSIS).map((part) => part.trim()).filter((part) => /[\p{L}\p{N}]/u.test(part));
    const hits = parts.map(findLoose);
    const verified = hits.filter((hit): hit is Hit => hit !== undefined);
    if (verified.length && verified.length === parts.length) {
      return verified.length === 1
        ? `adds a "..." ellipsis that is not in the source. Delete the ellipsis and close the quotation: ${displayQuote(verified[0].exact)} is verbatim in \`${verified[0].name}\`.`
        : `joins ${verified.length} separate source passages with "...", but a quotation must be one contiguous span. Quote each passage separately (${verified.map((hit) => displayQuote(hit.exact)).join("; ")}) or keep only one.`;
    }
    if (verified.length) {
      return `contains a "..." ellipsis and only ${verified.map((hit) => displayQuote(hit.exact)).join("; ")} is verbatim in the source. Quote only verbatim passages, each as its own quotation, without "...".`;
    }
    const first = parts[0] ? diagnoseQuote(parts[0], sources, witnessed) : undefined;
    return first ? `contains a "..." ellipsis that is not in the source; before it, the quotation ${first}` : undefined;
  }

  const caseless = findAll(q, true)[0];
  if (caseless) {
    return `differs from \`${caseless.name}\` in capitalization; copy ${displayQuote(caseless.exact)} exactly as the source writes it.`;
  }

  if (/\?["'”’)\]]*$/u.test(q)) {
    return "is a question, not source text: remove the quotation marks and state it as an unquoted open question or request.";
  }

  const words = [...q.matchAll(/\S+/gu)];
  for (let count = words.length; count >= MIN_PREFIX_WORDS; count--) {
    const last = words[count - 1];
    const candidate = q.slice(0, last.index + last[0].length);
    let hits = findAll(candidate);
    if (!hits.length && TRAILING_PUNCTUATION.test(candidate)) hits = findAll(stripped(candidate));
    if (!hits.length) continue;
    const wrote = q.slice(hits[0].exact.length).trim();
    // Where the passage recurs, explain the occurrence whose next words best match the rest of the quote.
    const remaining = wordSet(wrote);
    const overlap = (hit: Hit) => [...wordSet(continuation(hit, witnessed) ?? "")].filter((word) => remaining.has(word)).length;
    const hit = hits.reduce((best, current) => overlap(current) > overlap(best) ? current : best);
    const next = continuation(hit, witnessed);
    const source = next === undefined ? "" : next ? ` the source continues "${next}"` : " the source line ends there";
    if (!/[\p{L}\p{N}]/u.test(wrote)) {
      return `matches \`${hit.name}\` through ${displayQuote(hit.exact)}, but the source has no "${wrote}" at that point${source ? ";" + source : ""}. End the quotation at that word or continue with the source's own words.`;
    }
    const wroteNext = (wrote.match(/\S+/gu) ?? []).slice(0, CONTINUATION_WORDS).join(" ");
    const tail = source ? `${source}, but the quotation continues` : " the quotation continues";
    return `departs from \`${hit.name}\` after "${lastWords(hit.exact, 10)}":${tail} "${wroteNext}". Quote only the verbatim part (${displayQuote(hit.exact)}) or copy the source's own words.`;
  }

  for (let count = words.length - 1; count >= MIN_PREFIX_WORDS; count--) {
    const first = words[words.length - count];
    const hit = findLoose(q.slice(first.index));
    if (!hit) continue;
    const opening = q.slice(0, first.index).trim();
    return `opens with words that are not in the source ("${lastWords(opening, CONTINUATION_WORDS)}"); the verbatim part is ${displayQuote(hit.exact)} in \`${hit.name}\`.`;
  }
}
