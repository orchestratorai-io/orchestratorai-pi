import { createRequire } from "node:module";
import { hasVerbatimQuoteBoundaries, MIN_QUOTE_WORDS, missingDates, quoteWords, unsupportedQuotes } from "./guards.ts";
import { unsupportedNumbers } from "./quantities.ts";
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
  /\b(?:earnout|contingent consideration|retention|arr|grr|nrr|logo)\b/,
  /\b(?:consent|closing condition|condition precedent|material adverse|mae|walk away|veto)\b/,
  /\b(?:escrow|holdback|basket|deductible|tipping|survival|rwi|retention)\b/,
  /\b(?:personal data|privacy|dpa|subprocessor|sub processor|security incident|data breach|breach notice)\b/,
  /\b(?:acceptance|deemed accepted|deliverable|change order|sow|statement of work)\b/,
  /\b(?:non compete|noncompete|non solicit|nonsolicit|restrictive covenant|interim covenant)\b/,
  /\b(?:governing law|arbitration|jurisdiction|venue|dispute resolution|jams|aaa)\b/,
  /\b(?:receivable|accounts receivable|cash flow|deferred revenue|dso|projection|organic growth)\b/,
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

/** Joins separately verified quotes so the date and number checks never read across two of them. */
const QUOTE_BREAK = "\n\0\n";

/** The longest follow-up quote `verifyQuote` accepts, in characters. */
export const MAX_QUOTE_LENGTH = 900;

function verifyQuote(passage: Passage, text: string): VerifiedQuote | undefined {
  if (text.length > MAX_QUOTE_LENGTH || quoteWords(text).length < MIN_QUOTE_WORDS) return;
  const original = passage.source.text;
  let start: number | undefined;
  for (let at = passage.text.indexOf(text); at >= 0; at = passage.text.indexOf(text, at + 1)) {
    const offset = passage.start + at;
    // Only count whole-word occurrences in the cited passage. Its edges can cut through a word.
    if (!hasVerbatimQuoteBoundaries(original, offset, offset + text.length)) continue;
    if (start !== undefined) return;
    start = offset;
  }
  if (start === undefined) return;
  const end = start + text.length;
  const before = original.slice(0, start).split(/\r\n|\r|\n/);
  const startLine = before.length;
  const endLine = startLine + text.trimEnd().split(/\r\n|\r|\n/).length - 1;
  before.pop(); // The current line may end in the middle of a heading.
  const heading = precedingHeading(before);
  const lines = startLine === endLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`;
  return { document: passage.source.document, location: heading ? `${heading} · ${lines}` : lines, start, end, text };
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
    // Separate quotes with a NUL break no date or quantity pattern spans. Pinned sources reject
    // NUL, so no verified quote contains one: "in March" + "2026 fees" never reads as "March 2026".
    const evidenceText = evidence.map(({ text }) => text).join(QUOTE_BREAK);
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
