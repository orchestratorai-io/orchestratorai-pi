import { createRequire } from "node:module";
import { locateVerbatimQuote, missingDates, unsupportedQuotes } from "./guards.ts";
import type { Source, SourceAudit } from "./follow-up-sources.ts";

// Use the Markdown parser installed with the pinned workspace runtime.
const requireRuntime = createRequire(new URL("../../runtime/package.json", import.meta.url));
const { Marked } = requireRuntime("marked");
interface MarkdownToken {
  type: string;
  raw: string;
  text?: string;
  tokens?: MarkdownToken[];
}
const sourceMarkdown: { lexer(text: string): MarkdownToken[] } = new Marked();

const PASSAGE_SIZE = 1_400;
const OVERLAP = 500;
const PASSAGES_PER_TOPIC = 5;
const STOP = new Set("about all any are can check could did does find for from has have how into look please search should show that the their them there these this verify what when where whether which who will with would".split(" "));
const CONCEPTS = [
  /\b(?:change of control|acquisition|assignment|merger|transfer)\b/,
  /\b(?:terminate|termination|cancel|end this agreement)\b/,
  /\b(?:indemnity|indemnify|indemnification|hold harmless|defend)\b/,
  /\b(?:intellectual property|ip|infringement)\b/,
  /\b(?:cap|liability limit|limitation of liability|aggregate liability)\b/,
  /\b(?:carve out|carveout|exception|exclude|shall not apply)\b/,
  /\b(?:pricing|prices|fees|rates|charges|costs)\b/,
  /\b(?:escalation|increase|indexation|adjustment|cpi)\b/,
];

type Severity = "HIGH" | "MEDIUM" | "LOW" | "INFO";
type Status = "found" | "partial" | "not_found_in_record";
interface Passage {
  id: number;
  source: Source;
  start: number;
  text: string;
}
interface Question {
  number: number;
  topic: string;
  passages: Passage[];
}
interface VerifiedQuote {
  document: string;
  location: string;
  start: number;
  end: number;
  text: string;
}
interface Finding {
  topic: string;
  status: Status;
  severity: Severity;
  verbatim_quotes: VerifiedQuote[];
  analysis: string;
  suggested_action: string;
}
export interface FollowUpPass {
  requestedBy: string;
  requestedAt: string;
  model: string;
  endpoint?: string;
  modelPassages?: Array<{ topic: string; documents: string[]; count: number }>;
  sources: SourceAudit[];
  findings: Finding[];
}

const normalize = (value: string) => value.toLowerCase().replace(/[\p{Pd}]/gu, " ");
const terms = (value: string) => normalize(value).match(/[\p{L}\p{N}]+/gu) ?? [];
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function prepareSearch(topics: string[], sources: Source[]) {
  const passages: Passage[] = [];
  for (const source of sources) {
    for (let start = 0; start < source.text.length; start += PASSAGE_SIZE - OVERLAP) {
      const text = source.text.slice(start, start + PASSAGE_SIZE);
      passages.push({ id: passages.length + 1, source, start, text });
      if (start + PASSAGE_SIZE >= source.text.length) break;
    }
  }
  const indexed = passages.map((passage) => ({
    passage, words: new Set(terms(passage.text)), text: normalize(passage.text),
    name: new Set(terms(passage.source.document)),
  }));
  const frequency = new Map<string, number>();
  for (const { words } of indexed) {
    for (const word of words) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const questions: Question[] = topics.map((topic, index) => {
    const keywords = [...new Set(terms(topic).filter((term) => !STOP.has(term)))];
    const concepts = CONCEPTS.filter((pattern) => pattern.test(normalize(topic)));
    const ranked = indexed.map(({ passage, words, text, name }) => {
      const score = keywords.reduce((sum, term) => {
        const weight = 1 + Math.log((1 + indexed.length) / (1 + (frequency.get(term) ?? 0)));
        return sum + weight * (Number(words.has(term)) + 0.25 * Number(name.has(term)));
      }, 0) + concepts.filter((pattern) => pattern.test(text)).length;
      return { passage, score };
    }).sort((a, b) => b.score - a.score);
    return { number: index + 1, topic, passages: ranked.slice(0, PASSAGES_PER_TOPIC).map(({ passage }) => passage) };
  });

  // Shared passages are sent once, with stable IDs for each topic's evidence.
  const chosen = new Set(questions.flatMap((q) => q.passages));
  return {
    questions,
    input: {
      questions: questions.map(({ number, topic, passages }) => ({ number, topic, candidates: passages.map(({ id }) => id) })),
      passages: [...chosen].map(({ id, source, text }) => ({ id, document: source.document, text })),
    },
  };
}

interface CommentSpan {
  start: number;
  end: number;
}

function linkLabelOffsets(raw: string, text: string, start: number): number[] | undefined {
  // Marked removes escapes before brackets when tokenizing link and image labels.
  // Map child token offsets back to the author’s spelling before cutting spans.
  const offsets = [start];
  let cursor = start;
  for (let i = 0; i < text.length; i++) {
    if (raw[cursor] === "\\" && (raw[cursor + 1] === "[" || raw[cursor + 1] === "]")) cursor++;
    if (raw[cursor] !== text[i]) return;
    offsets.push(++cursor);
  }
  if (raw[cursor] === "]") return offsets;
}

function commentSpans(source: string, tokens: MarkdownToken[]): CommentSpan[] {
  const spans: CommentSpan[] = [];
  let offset = 0;
  for (const { type, raw, text, tokens: children } of tokens) {
    if (!source.startsWith(raw, offset)) return [];
    const end = offset + raw.length;
    if (type === "html" && raw.startsWith("<!--")) {
      spans.push({ start: offset, end });
    } else if (children && text?.includes("<!--")) {
      const nested = commentSpans(text, children);
      if (type === "link" || type === "image") {
        const opener = type === "image" ? "![" : "[";
        const offsets = raw.startsWith(opener) && linkLabelOffsets(raw, text, opener.length);
        if (offsets) {
          for (const span of nested) spans.push({
            start: offset + offsets[span.start], end: offset + offsets[span.end],
          });
        }
      } else {
        // Inline emphasis and strikethrough have matched delimiters around the child text.
        const start = (raw.length - text.length) / 2;
        if (Number.isInteger(start) && raw.slice(start, start + text.length) === text) {
          for (const span of nested) spans.push({
            start: offset + start + span.start, end: offset + start + span.end,
          });
        }
      }
    }
    offset = end;
  }
  return offset === source.length ? spans : [];
}

function precedingHeading(lines: string[]): string | undefined {
  // Only a top-level ATX heading can label the quoted lines. Lexing complete
  // preceding lines keeps container boundaries and fence rules in the parser.
  // The pinned lexer accepts a bare delimiter where a trailing tab would
  // keep the fence open. Strip only ASCII spacing after delimiter-only lines.
  const prefix = (lines.join("\n") + "\n").replace(/(^[ \t]*(?:`{3,}|~{3,}))[ \t]+$/gm, "$1");
  const heading = sourceMarkdown.lexer(prefix).findLast((token) =>
    token.type === "heading" && /^#{1,6}[ \t]+/.test(token.raw));
  const label = heading?.raw.match(/^#{1,6}[ \t]+([^\n]*)/)?.[1].trimStart();
  if (!heading?.tokens || !heading.text?.includes("<!--") || !label?.startsWith(heading.text)) return label;

  const spans = commentSpans(heading.text, heading.tokens);
  if (!spans.length) return label;
  let visible = "";
  let offset = 0;
  for (const { start, end } of spans) {
    visible += heading.text.slice(offset, start);
    offset = end;
  }
  visible = (visible + heading.text.slice(offset)).trim();
  return visible ? visible + label.slice(heading.text.length) : undefined;
}

function verifyQuote(passage: Passage, text: string): VerifiedQuote | undefined {
  if (text.length > 900 || terms(text).length < 3) return;
  const match = locateVerbatimQuote(passage.text, text);
  if (!match || passage.text.indexOf(text, match.start + 1) !== -1) return;
  const start = passage.start + match.start;
  const end = passage.start + match.end;
  const before = passage.source.text.slice(0, start).split(/\r\n|\r|\n/);
  const startLine = before.length;
  const endLine = startLine + text.trimEnd().split(/\r\n|\r|\n/).length - 1;
  before.pop(); // The current line may end in the middle of a heading.
  const heading = precedingHeading(before);
  const lines = startLine === endLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`;
  return { document: passage.source.document, location: heading ? `${heading} · ${lines}` : lines, start, end, text };
}

const NUMBER_WORDS: Record<string, number> = Object.fromEntries([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ").map((word, value) => [word, value]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, i) => [word, 20 + 10 * i]),
  ["hundred", 100], ["thousand", 1000],
]);
const UNITS: Record<string, string> = Object.fromEntries(
  ["day", "week", "month", "year", "quarter", "hour"].flatMap((unit) => [[unit, unit], [unit + "s", unit]]),
);
const RANGE_WORDS = new Set(["to", "through", "or", "and"]);
/** Units that measure the same thing; a restatement may only compare like with like. */
const dimension = (unit: string) => unit === "percent" ? "rate" : "time";

/** The value of a spelled cardinal such as "one hundred and eighty"; NaN when the words do not form one number. */
export function spelledNumber(words: string): number {
  const parts = words.toLowerCase().split(/[\s\-\u2010-\u2013\u2212]+/).filter(Boolean);
  if (parts.length === 1 && parts[0] === "zero") return 0;
  let total = 0, group = 0, last: "unit" | "teen" | "tens" | "hundred" | "thousand" | "and" | undefined;
  // Each word may follow only the words that can precede it in a cardinal.
  const after = (...allowed: Array<typeof last>) => allowed.includes(last);
  for (const word of parts) {
    const value = NUMBER_WORDS[word];
    if (word === "and") {
      if (!after("hundred", "thousand")) return NaN;
      last = "and";
    } else if (value === undefined || value === 0) {
      return NaN;
    } else if (word === "thousand") {
      if (!after(undefined, "unit", "teen", "tens", "hundred") || total) return NaN;
      total = (group || 1) * 1000;
      group = 0;
      last = "thousand";
    } else if (word === "hundred") {
      // "one thousand one hundred", never "one thousand hundred".
      if (!after(undefined, "unit") || group > 9) return NaN;
      group = (group || 1) * 100;
      last = "hundred";
    } else if (value >= 20) {
      if (!after(undefined, "hundred", "thousand", "and")) return NaN;
      group += value;
      last = "tens";
    } else {
      if (!after(undefined, "hundred", "thousand", "and", ...(value < 10 ? ["tens" as const] : []))) return NaN;
      group += value;
      last = value >= 10 ? "teen" : "unit";
    }
  }
  return last && last !== "and" ? total + group : NaN;
}

type NumberToken = { num: number; percent: boolean } | { word: string } | { mark: string };
type Value = {
  values: number[]; spelled: boolean; unit?: string; malformed: boolean; contradiction: boolean; end: number;
  /** The digits restating a unitless spelled number, as in "five (5) million dollars". */
  numeral?: number;
};
/** A quantity read from text; `unit` is normalized ("month", "business day", "percent") when one is attached. */
export type Quantity = { value: number; unit?: string; spelled: boolean; malformed?: boolean };
export type NumberReading = { quantities: Quantity[]; contradictions: number };

function numberTokens(text: string): NumberToken[] {
  // Line wraps, NBSP and Unicode hyphens are spacing; Markdown emphasis is
  // dropped, so "**twenty‐four**\nmonths" reads as "twenty-four months".
  // A blank line ends a phrase. Hyphens, the figure dash, the en dash and the
  // minus sign join compounds and ranges; an em dash or horizontal bar is a
  // clause break ("Phase one — six months"), so it stays a separate mark.
  const normalized = text.replace(/[\u2010-\u2013\u2212]/g, "-");
  const tokens: NumberToken[] = [];
  const pattern = /(\n[^\S\n]*\n)|((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(%)?|(\p{L}+)|[*_]|(\S)/gu;
  for (const [, paragraph, digits, percent, word, mark] of normalized.matchAll(pattern)) {
    if (paragraph) tokens.push({ mark: "\n" });
    else if (digits) tokens.push({ num: Number(digits.replace(/,/g, "")), percent: Boolean(percent) });
    else if (word) tokens.push({ word: word.toLowerCase() });
    else if (mark) tokens.push({ mark });
  }
  return tokens;
}

/**
 * Every period and rate in the text, bound to its unit. Spelled words count
 * only with a unit attached ("eighteen months", "thirty days’ notice", "ten
 * percent"), so "one of the parties" is not a number. A spelled range
 * ("twelve to eighteen months") yields both bounds. Words and digits that
 * restate each other ("eighteen (18) months", "18 (eighteen) months",
 * "ten percent (10%)") must agree; a mismatch counts as a contradiction.
 */
export function readQuantities(text: string): NumberReading {
  const tokens = numberTokens(text);
  const word = (i: number) => { const t = tokens[i]; return t && "word" in t ? t.word : undefined; };
  const mark = (i: number) => { const t = tokens[i]; return t && "mark" in t ? t.mark : undefined; };
  const numberWord = (i: number) => { const w = word(i); return w !== undefined && w in NUMBER_WORDS; };

  const unitAt = (i: number): { unit: string; end: number } | undefined => {
    let j = mark(i) === "-" ? i + 1 : i;
    let qualifier = "";
    if (word(j) === "business" || word(j) === "calendar") {
      qualifier = word(j) === "business" ? "business " : "";
      j += mark(j + 1) === "-" ? 2 : 1;
    }
    const w = word(j);
    if (w && UNITS[w]) return { unit: qualifier + UNITS[w], end: j + 1 };
    if (qualifier) return;
    if (w === "percent") return { unit: "percent", end: j + 1 };
    if (w === "per" && word(j + 1) === "cent") return { unit: "percent", end: j + 2 };
    if (mark(j) === "%") return { unit: "percent", end: j + 1 };
  };

  // A spelled cardinal: number words joined by spaces or hyphens.
  // `hyphens` lists the word positions that follow a hyphen or dash.
  const run = (i: number): { words: string[]; hyphens: number[]; end: number } | undefined => {
    if (!numberWord(i)) return;
    const words = [word(i)!];
    const hyphens: number[] = [];
    let j = i + 1;
    while (numberWord(j) || numberWord(j + 1) && (mark(j) === "-" || word(j) === "and")) {
      if (word(j) === "and") words.push("and");
      else if (numberWord(j)) words.push(word(j)!);
      else hyphens.push(words.length);
      j++;
    }
    return { words, hyphens, end: j };
  };

  // One number as written, with the restatement that may follow in parentheses.
  const value = (i: number, nested = false): Value | undefined => {
    const t = tokens[i];
    if (t && "num" in t) {
      const result: Value = {
        values: [t.num], spelled: false, unit: t.percent ? "percent" : undefined,
        malformed: false, contradiction: false, end: i + 1,
      };
      if (!nested && mark(i + 1) === "(" && run(i + 2)) {
        const inner = value(i + 2, true)!;
        const innerUnit = unitAt(inner.end);
        const close = innerUnit?.end ?? inner.end;
        // "Phase 1 (six months)" is a label and a period, not a restatement:
        // words restate digits only when the unit sits outside the
        // parentheses or both sides measure the same thing.
        const restates = !innerUnit || Boolean(result.unit && dimension(result.unit) === dimension(innerUnit.unit));
        if (restates && mark(close) === ")") {
          result.contradiction = inner.malformed || inner.values.length !== 1 || inner.values[0] !== t.num ||
            Boolean(result.unit && innerUnit && innerUnit.unit !== result.unit);
          result.unit ??= innerUnit?.unit;
          result.end = close + 1;
        }
      }
      return result;
    }
    const words = run(i);
    if (!words) return;
    const whole = spelledNumber(words.words.join(" "));
    let values = [whole];
    if (Number.isNaN(whole)) {
      // "between two and three years": a range, when each side is a cardinal.
      for (let k = 1; k < words.words.length - 1 && values.length === 1; k++) {
        if (words.words[k] !== "and") continue;
        const low = spelledNumber(words.words.slice(0, k).join(" "));
        const high = spelledNumber(words.words.slice(k + 1).join(" "));
        if (!Number.isNaN(low) && !Number.isNaN(high)) values = [low, high];
      }
      // "twelve–eighteen months", "two-three years": a dashed range, when each
      // side is a cardinal and the bounds ascend.
      for (const k of words.hyphens) {
        if (values.length === 2) break;
        const low = spelledNumber(words.words.slice(0, k).join(" "));
        const high = spelledNumber(words.words.slice(k).join(" "));
        if (!Number.isNaN(low) && !Number.isNaN(high) && low < high) values = [low, high];
      }
    }
    const result: Value = {
      values: values.length === 2 ? values : [whole], spelled: true,
      malformed: values.length === 1 && Number.isNaN(whole), contradiction: false, end: words.end,
    };
    const inner = tokens[words.end + 1];
    if (!nested && mark(words.end) === "(" && inner && "num" in inner) {
      const innerUnit = inner.percent ? { unit: "percent", end: words.end + 2 } : unitAt(words.end + 2);
      const close = innerUnit?.end ?? words.end + 2;
      // "Phase one (6 months)" is a label and a period, not a restatement.
      if (!innerUnit && mark(close) === ")") {
        result.contradiction = result.values.length !== 1 || result.values[0] !== inner.num;
        result.numeral = inner.num;
        result.end = close + 1;
      }
    }
    return result;
  };

  const quantities: Quantity[] = [];
  let contradictions = 0;
  for (let i = 0; i < tokens.length;) {
    const first = value(i);
    if (!first) { i++; continue; }
    const parts = [first];
    let end = first.end;
    const connector = word(end) ?? mark(end);
    const second = connector && (RANGE_WORDS.has(connector) || connector === "-") ? value(end + 1) : undefined;
    if (second) parts.push(second), end = second.end;

    const after = parts.at(-1)!.unit ? undefined : unitAt(end);
    const unit = after?.unit ?? parts.at(-1)!.unit;
    if (after) end = after.end;
    // "ten percent (10%)", "thirty days (30 days)": a restatement after the
    // unit. A parenthetical in another dimension ("ten percent (six months)")
    // is a separate quantity and is read on its own.
    const restated = unit && mark(end) === "(" && parts.length === 1 && first.values.length === 1
      ? value(end + 1, true) : undefined;
    if (restated && restated.spelled !== first.spelled) {
      const restatedUnit = restated.unit ? undefined : unitAt(restated.end);
      const close = restatedUnit?.end ?? restated.end;
      const other = restated.unit ?? restatedUnit?.unit;
      if (mark(close) === ")" && (!other || dimension(other) === dimension(unit))) {
        if (restated.malformed || restated.values.length !== 1 || restated.values[0] !== first.values[0] ||
            (other && other !== unit)) contradictions++;
        end = close + 1;
      }
    }

    for (const part of parts) {
      if (part.contradiction) contradictions++;
      const partUnit = part.unit ?? unit;
      // Spelled words without a unit are ordinary prose, not a number, but
      // the digits restating them still count: "five (5) million dollars" is 5.
      if (part.spelled && !partUnit) {
        if (part.numeral !== undefined) quantities.push({ value: part.numeral, spelled: false });
        continue;
      }
      for (const number of part.values) {
        quantities.push({ value: number, unit: partUnit, spelled: part.spelled, ...(part.malformed && { malformed: true }) });
      }
    }
    i = Math.max(end, i + 1);
  }
  return { quantities, contradictions };
}

/** Spelled quantities ("eighteen months", "thirty (30) days") as numbers; NaN for a malformed cardinal. */
export function spelledQuantities(text: string): number[] {
  return readQuantities(text).quantities.filter(({ spelled }) => spelled).map(({ value }) => value);
}

/**
 * Every number in the claim must appear in the verified quotes. A number
 * with a unit must appear with the same unit, so an analysis that says
 * "eighteen months" cannot pass against "18 days" or "twelve (12) months",
 * and "ten years" cannot pass against "10%". "10%", "10 percent" and "ten
 * per cent" are the same rate. A bare number need only appear somewhere.
 * Malformed spelled cardinals and words that contradict their digits, on
 * either side, hold the finding for attorney review.
 */
export function unsupportedNumbers(claim: string, evidence: string): boolean {
  const stated = readQuantities(claim);
  const quoted = readQuantities(evidence);
  if (stated.contradictions || quoted.contradictions ||
      [...stated.quantities, ...quoted.quantities].some(({ malformed }) => malformed)) return true;
  const withUnit = new Set(quoted.quantities.filter(({ unit }) => unit).map(({ value, unit }) => `${value} ${unit}`));
  const anywhere = new Set(quoted.quantities.map(({ value }) => value));
  return stated.quantities.some(({ value, unit }) => unit ? !withUnit.has(`${value} ${unit}`) : !anywhere.has(value));
}


export function groundFindings(questions: Question[], output: unknown, sources: Source[]): Finding[] {
  const { answers } = asObject(output);
  const byNumber = new Map(Array.isArray(answers) ? answers.map((answer) => {
    const item = asObject(answer);
    return [item.number, item] as const;
  }) : []);
  if (!Array.isArray(answers) || answers.length !== questions.length || byNumber.size !== questions.length ||
      questions.some(({ number }) => !byNumber.has(number))) {
    throw new Error("The model must answer each follow-up topic exactly once. Retry this request.");
  }

  const incomplete = sources.some(({ state, reason }) => state !== "searched" && reason !== "hidden entry or folder README");
  return questions.map(({ number, topic, passages }) => {
    const { status, quotes, analysis, suggested_action, severity } = byNumber.get(number)!;
    if ((status !== "found" && status !== "partial" && status !== "not_found_in_record") ||
        !Array.isArray(quotes) || quotes.length > 3 ||
        typeof analysis !== "string" || typeof suggested_action !== "string" ||
        (severity !== "HIGH" && severity !== "MEDIUM" && severity !== "LOW" && severity !== "INFO")) {
      throw new Error("The model returned an invalid follow-up finding. Retry this request.");
    }
    const finding: Finding = {
      topic, status: "partial", severity: "INFO", verbatim_quotes: [], analysis: "",
      suggested_action: "Review the source record.",
    };
    if (status === "not_found_in_record" && !quotes.length) {
      return {
        ...finding, status: incomplete ? "partial" : status,
        analysis: incomplete
          ? "No match surfaced in the readable record. Some documents could not be searched."
          : "No matching evidence surfaced in the ranked passages from the documents searched.",
      };
    }
    if (status === "not_found_in_record") {
      return { ...finding, analysis: "The proposed no-match result conflicted with its proposed evidence." };
    }

    const verified = new Map<string, VerifiedQuote>();
    let rejected = false;
    for (const item of quotes) {
      const { passage_id, text } = asObject(item);
      const passage = passages.find(({ id }) => id === passage_id);
      const quote = passage && typeof text === "string" ? verifyQuote(passage, text) : undefined;
      if (!quote) rejected = true;
      else verified.set(JSON.stringify([quote.document, quote.start, quote.end]), quote);
    }
    const verbatim_quotes = [...verified.values()];
    if (!verbatim_quotes.length) {
      return { ...finding, analysis: "No mechanically verified supporting quote was returned." };
    }

    const claim = `${analysis}\n${suggested_action}`;
    const evidence = verbatim_quotes.map(({ document, text }) => ({ name: document, text }));
    const evidenceText = evidence.map(({ text }) => text).join("\n");
    const hold = rejected || !analysis.trim() || !suggested_action.trim() ||
      analysis.length > 1_200 || suggested_action.length > 800 ||
      unsupportedQuotes(claim, evidence).length > 0 ||
      missingDates(claim, evidenceText).length > 0 || unsupportedNumbers(claim, evidenceText);
    return {
      ...finding,
      status: hold || incomplete ? "partial" : status,
      verbatim_quotes,
      severity: hold ? "INFO" : severity,
      analysis: hold ? "Some proposed evidence or analysis could not be verified. Review the verified excerpts." : analysis.trim(),
      suggested_action: hold ? finding.suggested_action : suggested_action.trim(),
    };
  });
}

function plain(value: string): string {
  return value.replace(/\s+/g, " ").replace(/[\\`*_{}\[\]()#+.!|<>~&]/g, "\\$&");
}

function quoteBlock(text: string): string {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([ticks]) => ticks.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

export function renderRevision(base: string, passes: FollowUpPass[]): string {
  const risks = new Map<string, Finding>();
  const sections = passes.map((pass, index) => {
    const searched = pass.sources.filter(({ state }) => state === "searched");
    const unavailable = pass.sources.filter(({ state }) => state !== "searched");
    const findings = pass.findings.map((finding) => {
      risks.set(finding.topic.toLowerCase(), finding);
      const quotes = finding.verbatim_quotes.map(({ document, location, text }) =>
        `**${plain(document)} · ${plain(location)}**\n\n${quoteBlock(text)}`).join("\n\n");
      return [
        `### ${plain(finding.topic)}`,
        `**${finding.status}** · ${finding.severity}`,
        quotes,
        `**Analysis**  ${plain(finding.analysis)}`,
        `**Suggested action**  ${plain(finding.suggested_action)}`,
      ].filter(Boolean).join("\n\n");
    });
    return [
      `## Partner Follow-Up Findings (Pass #${index + 1})`,
      `Requested by ${plain(pass.requestedBy)} · ${plain(pass.requestedAt)} · ${plain(pass.model)}`,
      `**Documents searched**  ${searched.map(({ document }) => plain(document)).join(", ")}`,
      unavailable.length ? `**Could not search**  ${unavailable.map(({ document, state, reason }) => `${plain(document)} (${plain(reason ?? (state === "limit_exceeded" ? "search limit" : "unreadable or unsupported"))})`).join(", ")}` : "",
      ...findings,
    ].filter(Boolean).join("\n\n");
  });

  const table = [
    "## Executive summary — partner follow-up risks",
    "| Topic | Status | Severity | Suggested action |",
    "| --- | --- | --- | --- |",
    ...[...risks.values()].map(({ topic, status, severity, suggested_action }) =>
      `| ${plain(topic)} | ${status} | ${severity} | ${plain(suggested_action)} |`),
  ].join("\n");
  const title = /^# [^\r\n]*(?:\r?\n|$)/.exec(base)?.[0] ?? "";
  return [title.trimEnd(), table, base.slice(title.length).trim(), ...sections].filter(Boolean).join("\n\n") + "\n";
}
