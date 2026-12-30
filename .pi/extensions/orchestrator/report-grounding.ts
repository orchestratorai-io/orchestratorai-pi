import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { attorneyChecklist, markdownLines } from "./attorney-checklist.ts";
import { formatClaimVerificationBrief, parseRecordDocuments, verifyDraftClaims } from "./claim-verifier.ts";
import { readPinnedSources, type Source } from "./follow-up-sources.ts";
import { hasVerbatimQuoteBoundaries, loadDocs, locateVerbatimQuote, MIN_QUOTE_WORDS, missingDates, quoteWords, RECORD_BREAK, splitSentences, type Doc } from "./guards.ts";
import { ollamaThinkingPayload } from "./ollama-thinking.ts";
import { termMismatch, termMismatchDetails } from "./quantities.ts";
import { diagnoseQuote, displayQuote } from "./quote-repair.ts";
import type { RunStore } from "./store.ts";
import { CORRUPT_FINDINGS, parseStoredJson } from "./stored-json.ts";
import { RESULT_RECOVERY_PROMPT } from "./submission-recovery.ts";

const RESULT_TOOL = "pi_agents_submit_result";
const MAX_CORRECTION_ATTEMPTS = 2;
// Failing submissions answered with a fail-closed block before the agent is stopped.
// Each one is a full regeneration of the deliverable; past this the model is looping,
// so the block also ends the agent instead of letting it run to the workflow deadline.
export const MAX_FAIL_CLOSED_RESUBMISSIONS = 2;
// A turn that hits the per-turn output ceiling (stopReason "length") produced no usable
// submission. It is dropped and the model is asked once more with thinking turned off for
// the rest of the stage; a stage that keeps hitting the ceiling is stopped.
const MAX_LENGTH_STOPS = 2;
export const LENGTH_STOP_PROMPT =
  "Your previous reply reached the per-turn output limit before it submitted anything, so it was discarded. Do not re-plan or re-draft the whole deliverable in reasoning. Apply only the corrections already listed and call pi_agents_submit_result now with your complete deliverable as `result`.";
// Prose turns routed into the result tool per stage. A model that keeps answering in
// prose after rejections stops being adapted, so the runtime ends the node instead of
// looping until the run times out.
const MAX_ADAPTED_SUBMISSIONS = 6;
// A turn that ends normally with no visible text and no tool call leaves nothing to
// adapt, and the runtime's own recovery prompt is only sent when there is text to
// package. Such a turn is dropped from context and the model is asked again, at most
// this many times per stage.
const MAX_EMPTY_TURN_REPROMPTS = 2;
export const EMPTY_TURN_PROMPT =
  "Your previous reply was empty: it had no visible text and no tool call. Call pi_agents_submit_result now with your complete deliverable as `result`. Do not reply with a message.";
const INLINE_QUOTE_MIN_WORDS = 2;
const MAX_DIAGNOSED_QUOTES = 8;

const SKIP_HEADING = /^(?:Limitations|Change log|Reviewer decisions|Quality guards|Source excerpts \(mechanically attached\)|Verified source passages|Source-checked findings)\b/i;
const PROPOSED_LINE = /\b(?:proposed\s+fallback(?:\s+(?:language|redline|clause|wording|revision|text|term|provision))?|proposed\s+(?:language|redline|clause|wording|revision|text|term|provision|condition|covenant|carve-?out|definition|indemnity)|fallback\s+(?:language|clause|wording|redline|provision|term)|suggested\s+(?:redline|language|wording|clause|revision|provision|term)|recommended\s+(?:fallback\s+)?(?:language|wording|clause|redline|revision|provision|condition|definition|term)|draft(?:ed|ing)?\s+(?:clause|language|redline|wording|text|provision)|sample\s+(?:clause|language|redline|wording|text)|redline(?:\s+(?:language|clause|wording|text|revision))?\s*:|replace(?:\s+[^"\n;]{1,80})?\s+with|(?:revise|amend|modify|reword)(?:\s+[^"\n;]{1,60})?\s+to(?:\s+(?:read|state|provide|say|add|include))?)/i;
const PROPOSED_BLOCK_HEADER = /(?:^|\*\*|\s)(?:proposed\s+fallback(?:\s+(?:language|redline|clause|wording|revision|text|term|provision))?|proposed\s+(?:language|redline|clause|wording|revision|text|term|provision)|fallback\s+(?:language|clause|wording|redline|provision)|suggested\s+(?:redline|language|wording|clause|revision|provision)|recommended\s+(?:fallback\s+)?(?:language|wording|clause|redline|revision|provision)|draft\s+(?:clause|language|redline|wording|text)|sample\s+(?:clause|language|redline|wording|text)|redline(?:\s+(?:language|clause|wording|text|revision))?)\s*\*{0,2}\s*:\s*\*{0,2}\s*$/i;
/** Lead-in right before a double quote that attributes the quoted words to the source record. */
const SOURCE_QUOTE_LEAD_IN = /(?:(?:(?:agreement|contract|clause|section|article|schedule|exhibit|annex|appendix|document|source|record|report|note|policy|term\s+sheet|addendum|statement|memo|letter|amendment|filing|disclosure|original|seller|vendor|supplier|company|target|licensor|customer|buyer)(?:\s+(?:[0-9][0-9A-Za-z.()-]*|[A-Z](?![a-z])|X{1,3}(?:IX|IV|V?I{0,3})|IX|IV|VI{0,3}|I{1,3}))?)\s+(?:(?:does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|fails?\s+to|never|cannot|can't|will\s+not)\s+|(?:currently|expressly|explicitly|literally|only|also)\s+)?(?:states?|provides?|reads?|says?|specifies?|recites?|notes?|contains?|includes?|requires?|promises?|promised|warrants?|warranted|shows?|reports?|reported|mentions?|uses?|defines?|refers?\s+to|sets?\s+forth)\s*(?:that\s*)?|(?:quoted\s+as|verbatim(?:\s+quote)?|exact\s+(?:text|wording|language)|current\s+(?:language|text|wording)|existing\s+(?:language|text|wording)|Source|Sources|Evidence|Quote|Excerpt)\s*|(?:Source|Sources|Evidence|Quote|Excerpt)\s*:[^"\n;]{0,80}|(?:per|from|in|citing|quoting)\s+(?:the\s+)?(?:Section|Sec\.?|Clause|Article|§|Exhibit|Schedule|Annex|Appendix|Note|agreement|contract|document|record|source|[\w./-]+\.(?:md|markdown|pdf|txt|docx?))[^"\n;]{0,40}|(?:replace|replacing|strike|striking|delete|deleting|remove|removing|instead\s+of|rather\s+than)\s+(?:the\s+(?:existing|current)\s+)?(?:language|text|wording|phrase|clause|sentence)?\s*)[:—–-]?\s*$/i;
/** Trailing source attribution right after a closing double quote (e.g. `"..." (Source: doc.md)` or `"..." — Section 4.2`). */
const ATTRIBUTION_DOCUMENT = String.raw`[\w./-]+\.(?:md|markdown|pdf|txt|docx?)\b`;
const ATTRIBUTION_LOCATOR = String.raw`(?:(?:Section|Sec\.?|Clause|Article|Note)\s+(?:\d|[IVXLCDM]+\b)|§\s*\d+|(?:Exhibit|Schedule|Annex|Appendix)\s+[A-Z0-9]+\b)`;
const SOURCE_PATH = "(?:`([^`\"“”]+)`|(" + ATTRIBUTION_DOCUMENT + "))";
const NAMED_QUOTE_LEAD_IN = new RegExp(String.raw`\bSource(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*${SOURCE_PATH}\s*[—–:-]\s*(?=["“])`, "gi");
const NAMED_QUOTE_TRAILING = new RegExp(String.raw`\s*\(\s*Source\s*:\s*${SOURCE_PATH}\s*\)`, "iy");
const SOURCE_QUOTE_TRAILING = new RegExp(
  String.raw`^\s*[,.;:]?\s*(?:[—–-]\s*)?(?:[(\[]\s*)?(?:` +
    String.raw`(?:Source|Sources|Evidence|Quote|Excerpt|Ref|Citation)\s*:|${ATTRIBUTION_LOCATOR}|${ATTRIBUTION_DOCUMENT}|` +
    String.raw`(?:(?:as\s+(?:stated|provided|specified|quoted|written|set\s+forth)\s+)?(?:per|from|see|citing|quoting|in)|according\s+to|in\s+accordance\s+with)\s+(?:the\s+)?` +
    String.raw`(?:(?:Section|Sec\.?|Clause|Article|Exhibit|Schedule|Annex|Appendix|Note|agreement|contract|document|record|source)\b|§|${ATTRIBUTION_DOCUMENT}))`,
  "i",
);
/** Negated or record-describing verb phrases that must never trigger a proposed-drafting exemption. */
const NON_PROPOSED_LEAD_IN = /\b(?:not|[a-z]+n['’]t|fails?\s+to|never|refuses?\s+to|declines?\s+to|appears?\s+to|seems?\s+to)\s+(?:[a-z-]+\s+)*(?:include|add|insert|append|adopt|propose|suggest|draft|require|substitute|specify|provide|contain)\b[^"“”\n]*$/i;
/** Explicit drafting/redline/recommendation framing immediately introducing attorney-drafted wording. */
const PROPOSED_QUOTE_LEAD_IN = /^\s*(?:(?:[-+>]|\d+[.)])\s*)*(?:Recommendation\s*:\s*)?(?:(?:proposed\s+fallback(?:\s+(?:language|redline|clause|wording|revision|text|term|provision))?|proposed\s+(?:language|redline|clause|wording|revision|text|term|provision|condition|covenant|carve-?out|definition|indemnity)|fallback\s+(?:language|clause|wording|redline|provision|term)|suggested\s+(?:redline|language|wording|clause|revision|provision|term)|recommended\s+(?:fallback\s+)?(?:language|wording|clause|redline|revision|provision|condition|definition|term)|draft(?:ed|ing)?\s+(?:clause|language|redline|wording|text|provision)|sample\s+(?:clause|language|redline|wording|text)|redline(?:\s+(?:language|clause|wording|text|revision))?|Recommendation|Recommended\s+action)\s*\*{0,2}\s*[:—–-]\s*(?:(?:e\.g\.|for\s+example|as\s+follows)\s*[:,]?\s*)?|(?:replace\s+(?:"[^"\n]{1,120}"|“[^”\n]{1,120}”|[^"\n;]{1,80}?)\s+with|(?:revise|amend|modify|reword)(?:\s+[^"\n;]{1,60}?)?\s+to(?:\s+(?:read|state|provide|say|add|include))?|(?:insert|add|include|append|adopt|propose|suggest|draft|substitute|require|negotiate)(?:\s+(?:the\s+following|a\s+new|new|a|an|the|explicit|express|specific|clear|written|binding|buyer-side))?(?:\s+[a-z-]{2,20}){0,4}\s+(?:language|wording|clause|provision|text|sentence|term|condition|covenant|carve-?out|definition|redline|fallback|backstop|cap|escrow|indemnity)(?:\s+(?:reading|stating|providing|specifying|requiring|as\s+follows|that\s+(?:reads|states|provides)))?|(?:insert|add|append|propose|draft)\s+(?:that\s+|as\s+follows\s*:?\s*)?)\s*[:—–-]?\s*(?:as\s+follows\s*:?\s*)?)$/i;

/** Whether a double-quoted span is explicitly framed as attorney-drafted proposed/redline/recommended wording rather than a source-record quote. */
function isExplicitlyProposedQuote(
  line: string,
  matchStart: number,
  matchEnd: number,
  inProposedBlock: boolean,
): boolean {
  const local = line.slice(0, matchStart).replace(/[*`]|(?<!\w)_{1,2}|_{1,2}(?!\w)/g, "");
  const after = line.slice(matchEnd + 1).replace(/[*`]|(?<!\w)_{1,2}|_{1,2}(?!\w)/g, "");
  if (SOURCE_QUOTE_LEAD_IN.test(local)) return false;
  if (NON_PROPOSED_LEAD_IN.test(local)) return false;
  if (SOURCE_QUOTE_TRAILING.test(after)) return false;
  if (PROPOSED_QUOTE_LEAD_IN.test(local)) return true;
  if (inProposedBlock && /^\s*(?:[-*+>]\s*|\d+[.)]\s*)?$/.test(local)) return true;
  return false;
}
/** Short capitalized party/defined-term labels (1–2 words, no digits) are ordinary legal prose, not source quotations. */
const SHORT_DEFINED_TERM = /^[A-Z][A-Za-z&/-]*(?:\s+[A-Z][A-Za-z&/-]*)?$/;
/** External statutory regimes that must not be asserted as applicable law unless printed in the record or marked [VERIFY]. */
const EXTERNAL_STATUTES = /\b(GDPR|CCPA|CPRA|HIPAA|SOX)\b/g;
/** Internal review meta-commentary or blanket accuracy self-assurances that do not belong in client-ready deliverables. */
const INTERNAL_META = /\*\*Error:\*\*|\bCorrectly\s+(?:identified|flagged|highlighted|isolates|observes)\b/i;
const BLANKET_ASSURANCE = /\b(?:All\s+figures,\s*(?:section\s+references,\s*|quotes,\s*)?(?:and\s+(?:verbatim\s+)?(?:quotes|citations)\s+)?are\s+derived\s+(?:directly|exclusively)\s+from|Quotes\s+are\s+drawn\s+verbatim\s+from\s+the\s+supplied)\b/i;
/** Explicit numbered/lettered attachment labels that must exist in the pinned source(s) unless proposing a new attachment. */
const ATTACHMENT_REF = /\b(Exhibit|Schedule|Annex|Appendix)\s+([A-Z](?![a-z])|[0-9]+(?:\.[0-9]+)*)\b/g;
const PROPOSED_ATTACHMENT = /\b(?:add|attach|create|prepare|adopt|append|insert|establish|include)\s+(?:(?:a|an)\s+)?(?:new\s+)?(?:separate\s+)?(?:Exhibit|Schedule|Annex|Appendix)\b/i;
/** Source filenames must never carry internal severity labels as if the source document rated itself. */
const SOURCE_SEVERITY_TAG = /`?[\w./-]+\.(?:md|markdown|pdf|txt|docx?)`?\s*\(\s*(?:CRITICAL|HIGH|MEDIUM|LOW)\s*\)|\b(?:the\s+)?(?:CRITICAL|HIGH|MEDIUM|LOW)\s+severity\s+(?:in|of|from)\s+[`']?[\w./-]+\.(?:md|markdown|pdf|txt|docx?)\b`?/i;
/** Ellipsed `Source:` attributions look like truncated quotations and fail verbatim checks. */
const ELLIPSED_SOURCE_ATTRIBUTION = /(?:\*\*Source:?\*\*|Source:)\s*[^\n]*?(?:\.{3}|…)/i;
const VERIFIED_QUOTES_MAX_BYTES = 12 * 1024;
function isOpeningStraightQuote(line: string, pos: number): boolean {
  const before = pos > 0 ? line[pos - 1] : undefined;
  const after = pos + 1 < line.length ? line[pos + 1] : undefined;
  if (!after || /\s/.test(after)) return false;
  if (/^[,;:!?)}\]]$/.test(after)) return false;
  if (after === "." && !/[0-9.]/.test(line[pos + 2] ?? "")) return false;
  if (/^[*_`]$/.test(after) &&
      (/^[*_`]{1,3}(?:$|[\s.,;:!?)}\]])/.test(line.slice(pos + 1, pos + 5)) ||
        (before && /^[.,;:!?)\]}]$/.test(before)))) return false;
  return !before || !/[\p{L}\p{N}]/u.test(before);
}

function isClosingStraightQuote(line: string, pos: number): boolean {
  const before = pos > 0 ? line[pos - 1] : undefined;
  const after = pos + 1 < line.length ? line[pos + 1] : undefined;
  if (!before || /\s/.test(before)) return false;
  if (/^[(\[{]$/.test(before)) return false;
  return !after || !/[\p{L}\p{N}]/u.test(after);
}

/** The first delimiter in an adjacent closing/opening pair, including punctuation-led content. */
function isAbuttingClose(line: string, pos: number): boolean {
  return line[pos + 1] === '"' && line[pos + 2] !== '"' &&
    isClosingStraightQuote(line, pos) && isOpeningStraightQuote(line, pos + 1);
}

function isStrictOpeningStraightQuote(line: string, pos: number): boolean {
  return isOpeningStraightQuote(line, pos) && !isAbuttingClose(line, pos) &&
    (!isClosingStraightQuote(line, pos) || (line[pos - 1] === '"' && isAbuttingClose(line, pos - 1)));
}

function isStrictClosingStraightQuote(line: string, pos: number): boolean {
  return isClosingStraightQuote(line, pos) &&
    (!isOpeningStraightQuote(line, pos) || isAbuttingClose(line, pos));
}

/** A potentially opening delimiter may close the current span only before another delimiter. */
function canEndNestedQuote(line: string, pos: number): boolean {
  return isClosingStraightQuote(line, pos) &&
    (line[pos + 1] === '"' || !isOpeningStraightQuote(line, pos));
}

/**
 * Walk each source occurrence of the first inner quote's prefix in place. Compare only
 * the text added since the last delimiter, with whole-word checks at candidate endpoints.
 */
function findVerifiedNestedEnd(
  line: string,
  positions: readonly number[],
  startIdx: number,
  sources: readonly string[],
): number {
  if (!sources.length) return -1;
  const prefix = foldWhitespace(line.slice(positions[startIdx] + 1, positions[startIdx + 1] + 1));
  const chunks: string[] = [];
  let longest = -1;
  for (const source of sources) {
    for (let start = source.indexOf(prefix); start >= 0; start = source.indexOf(prefix, start + 1)) {
      // The prefix ends on a literal quote, so only its starting word boundary can fail.
      if (!hasVerbatimQuoteBoundaries(source, start, start + prefix.length)) continue;
      let offset = start + prefix.length;
      for (let idx = startIdx + 2; idx < positions.length; idx++) {
        const chunkIdx = idx - startIdx - 2;
        const chunk = chunks[chunkIdx] ??= line.slice(positions[idx - 1] + 1, positions[idx]).replace(/\s+/gu, " ");
        const end = offset + chunk.length - Number(chunk.endsWith(" "));
        if (idx > longest && (idx - startIdx) % 2 === 1 && canEndNestedQuote(line, positions[idx]) &&
            source.startsWith(chunk.trimEnd(), offset) && hasVerbatimQuoteBoundaries(source, start, end)) {
          longest = idx;
        }
        if (isAbuttingClose(line, positions[idx]) ||
            !source.startsWith(chunk, offset) || source[offset + chunk.length] !== '"') break;
        offset += chunk.length + 1;
      }
    }
  }
  return longest;
}

/**
 * Extract double-quoted passages from a single line, recognizing verbatim source quotes that
 * themselves contain inner double quotes (e.g. `("ARR")` or `(the "Outside Date")`) as one
 * outer span without ever swallowing an opening delimiter from a separate quoted span and
 * without quadratic rescanning on lines with many quote pairs.
 */
function extractInlineQuotes(
  line: string,
  foldedSources: readonly { name: string; folded: string }[],
  foldedSourcesWithQuotes: readonly string[],
): Array<{ raw: string; index: number; end: number; found: boolean }> {
  const hasStraight = line.includes("\"");
  const hasCurly = line.includes("“");
  if (!hasStraight && !hasCurly) return [];

  const results: Array<{ raw: string; index: number; end: number; found: boolean }> = [];
  const consumedRanges: Array<[number, number]> = [];

  if (hasStraight) {
    const straightPositions: number[] = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "\"") straightPositions.push(i);
    }

    // Precompute unambiguous opening->closing quote matches in O(N) via a single stack pass.
    const matchingClose = new Int32Array(straightPositions.length).fill(-1);
    const openStack: number[] = [];
    for (let i = 0; i < straightPositions.length; i++) {
      const p = straightPositions[i];
      if (isStrictOpeningStraightQuote(line, p)) {
        openStack.push(i);
      } else if (isStrictClosingStraightQuote(line, p)) {
        const openIdx = openStack.pop();
        if (openIdx !== undefined) matchingClose[openIdx] = i;
      } else {
        openStack.length = 0;
      }
    }

    // Adjacent excerpts often follow source order. Search from the last verified start
    // first, retaining a whole-source fallback for out-of-order excerpts.
    const sourceOffsets = new Map<string, number>();
    function foundBalancedNestedQuote(raw: string): boolean {
      const quote = foldWhitespace(raw);
      return foldedSourcesWithQuotes.some((source) => {
        const offset = sourceOffsets.get(source) ?? 0;
        const match = locateVerbatimQuote(source, quote, offset) ??
          (offset > 0 ? locateVerbatimQuote(source, quote) : undefined);
        if (!match) return false;
        sourceOffsets.set(source, match.start);
        return true;
      });
    }

    let posIdx = 0;
    while (posIdx < straightPositions.length - 1) {
      const start = straightPositions[posIdx];
      const nextPos = straightPositions[posIdx + 1];
      const startsNested = straightPositions.length - posIdx >= 4 &&
        isOpeningStraightQuote(line, start) &&
        isStrictOpeningStraightQuote(line, nextPos);

      if (startsNested) {
        const balancedEndIdx = matchingClose[posIdx];
        const balancedEnd = straightPositions[balancedEndIdx];
        const matchedEndIdx = balancedEndIdx !== -1 &&
          foundBalancedNestedQuote(line.slice(start + 1, balancedEnd))
          ? balancedEndIdx
          : findVerifiedNestedEnd(line, straightPositions, posIdx, foldedSourcesWithQuotes);
        if (matchedEndIdx !== -1) {
          const end = straightPositions[matchedEndIdx];
          results.push({ raw: line.slice(start + 1, end).trim(), index: start, end, found: true });
          if (hasCurly) consumedRanges.push([start, end]);
          posIdx = matchedEndIdx + 1;
          continue;
        }

        // 2. If unverified, use the precomputed O(1) nested opener->closer match so a fabricated
        //    outer quote with inner quotes is reported intact, and an unclosed stray opener before
        //    balanced inner quotes never flips parity for subsequent quotes on the same line.
        if (balancedEndIdx !== -1) {
          const raw = line.slice(start + 1, balancedEnd).trim();
          if (raw.length >= 3) results.push({ raw, index: start, end: balancedEnd, found: false });
          if (hasCurly) consumedRanges.push([start, balancedEnd]);
          posIdx = balancedEndIdx + 1;
          continue;
        }
        if (matchingClose[posIdx + 1] !== -1) {
          posIdx += 1;
          continue;
        }
      }

      if (isOpeningStraightQuote(line, nextPos) &&
          (nextPos === start + 1 || !isOpeningStraightQuote(line, start))) {
        posIdx += 1;
        continue;
      }
      const raw = line.slice(start + 1, nextPos).trim();
      if (raw.length >= 3) {
        const folded = foldWhitespace(raw);
        const found = foldedSources.some(({ folded: hay }) => Boolean(locateVerbatimQuote(hay, folded)));
        results.push({ raw, index: start, end: nextPos, found });
      }
      if (hasCurly) consumedRanges.push([start, nextPos]);
      posIdx += 2;
    }
  }

  // Also capture curly-quoted spans outside any already-consumed straight-quote span.
  if (hasCurly) {
    for (const match of line.matchAll(/“([^”\n]{3,})”/g)) {
      const start = match.index ?? 0;
      const end = start + match[0].length - 1;
      if (consumedRanges.some(([s, e]) => start >= s && start <= e)) continue;
      const raw = (match[1] ?? "").trim();
      if (!raw) continue;
      const folded = foldWhitespace(raw);
      const found = foldedSources.some(({ folded: hay }) => Boolean(locateVerbatimQuote(hay, folded)));
      results.push({ raw, index: start, end, found });
    }
  }

  if (results.length > 1) results.sort((a, b) => a.index - b.index);
  return results;
}

const foldWhitespace = (text: string) => text.replace(/\s+/gu, " ").trim();

const SEARCH_WORDS = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));

function bestSourceLineMatch(sourceText: string, query: string): { line: string; score: number } | undefined {
  const qWords = SEARCH_WORDS(query);
  if (!qWords.size) return;
  let bestLine: string | undefined;
  let bestScore = 0;
  for (const { raw, inContext } of markdownLines(sourceText)) {
    if (inContext) continue;
    const trimmed = raw.trim();
    if (trimmed.length < 15 || /^[-|=:\s#]+$/.test(trimmed)) continue;
    const candidates = trimmed.length <= 350
      ? [trimmed]
      : splitSentences(trimmed)
          .map((s) => s.trim())
          .filter((s) => s.length >= 15 && s.length <= 350 && Boolean(locateVerbatimQuote(raw, s)));
    for (const candidate of candidates) {
      if (quoteWords(candidate).length < MIN_QUOTE_WORDS) continue;
      const lineWords = SEARCH_WORDS(candidate);
      let hits = 0;
      for (const w of qWords) if (lineWords.has(w)) hits += /\d/.test(w) ? 2 : 1;
      if (/^#{1,6}\s/.test(candidate)) hits = Math.max(0, hits - 1);
      if (hits > bestScore) {
        bestScore = hits;
        bestLine = candidate;
      }
    }
  }
  return bestScore >= 2 && bestLine ? { line: bestLine, score: bestScore } : undefined;
}

/** Find the single non-context line in `sourceText` with the highest token overlap to `query`. */
export function closestSourceLine(sourceText: string, query: string): string | undefined {
  return bestSourceLineMatch(sourceText, query)?.line;
}

export interface GroundingIssue {
  kind: "checklist" | "quote" | "date" | "arithmetic" | "direction" | "attribution" | "abstention";
  message: string;
}

/**
 * Verify a finished report draft against its pinned source documents before
 * accepting `pi_agents_submit_result`:
 * 1. Checklist `Evidence:` lines must quote an exact whole-word line of the named source
 *    (at least MIN_QUOTE_WORDS words) with matching periods/rates, or say `unavailable`.
 * 2. Inline double-quoted passages (outside proposed fallback/redline text and meta/context
 *    sections) must appear verbatim on whole words in a pinned source.
 *    A direct `Source:` attribution must match its named original.
 * 3. Calendar dates in substantive sections must appear in the pinned sources or context.
 */
export function validateReportGrounding(
  draft: string,
  sources: readonly Doc[],
  options: { checkChecklist?: boolean; extraRecordText?: string; allowQuotedProposals?: boolean; summaryOnly?: boolean } = {},
): GroundingIssue[] {
  if (!sources.length || !draft.trim()) return [];
  const issues: GroundingIssue[] = [];
  const lines = markdownLines(draft);
  const foldedSources = sources.map(({ name, text }) => ({ name, folded: foldWhitespace(text) }));
  const foldedSourcesWithQuotes = foldedSources.map(({ folded }) => folded).filter((folded) => folded.includes("\""));
  const originalSources = parseRecordDocuments(sources);
  const foldedOriginals = new Map(sources.map((source, index) => [source, foldedSources[index].folded] as const));

  // 1. Checklist Evidence lines & severity contract
  const checklist = options.checkChecklist ? attorneyChecklist(lines) : [];
  const evidenceLineIndices = new Set<number>();
  let verifiedEvidenceQuotes = 0;
  const missingEvidence: number[] = [];
  const unavailableItems: Array<{ idx: number; text: string }> = [];
  for (const [idx, item] of checklist.entries()) {
    for (const ev of item.evidence) evidenceLineIndices.add(ev.line);
    if (item.severity !== "HIGH" && item.severity !== "MEDIUM" && item.severity !== "LOW") {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} must begin with \`- [ ] HIGH —\`, \`- [ ] MEDIUM —\`, or \`- [ ] LOW —\` (map CRITICAL risks to HIGH).`,
      });
    }
    if (!item.evidence.length) {
      missingEvidence.push(idx + 1);
      continue;
    }
    if (item.evidence.length > 1) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} has multiple Evidence lines; keep a single \`  Evidence: \\\`path\\\` — "exact quote"\` or \`  Evidence: unavailable\`.`,
      });
      continue;
    }
    const rawValue = item.evidence[0].value.trim();
    if (/^unavailable\.?$/i.test(rawValue)) {
      unavailableItems.push({ idx, text: item.text });
      continue;
    }
    const match = /^`([^`]+)`[ \t]+—[ \t]+(?:"(.*)"|“(.*)”)$/.exec(rawValue);
    if (!match || !(match[2] ?? match[3]).trim()) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} Evidence line (${JSON.stringify(rawValue.slice(0, 100))}) must use exact format \`  Evidence: \\\`source-path\\\` — "exact quote"\` (wrap ONLY the pinned path in backticks with no §section, then space-emdash-space, then the verbatim quote in double quotes) or \`  Evidence: unavailable\`.`,
      });
      continue;
    }
    const [, sourceName] = match;
    const quote = match[2] ?? match[3];
    const named = sources.filter(({ name }) => name === sourceName);
    if (named.length !== 1) {
      const available = sources.slice(0, 6).map(({ name }) => `\`${name}\``).join(", ");
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} cites unknown source \`${sourceName}\`. Use one of the pinned paths (${available}) or \`  Evidence: unavailable\`.`,
      });
      continue;
    }
    const eligible = markdownLines(named[0].text).filter(({ inContext }) => !inContext);
    if (!eligible.some(({ raw }) => locateVerbatimQuote(raw, quote))) {
      const suggestion = closestSourceLine(named[0].text, quote);
      const innerQuoteNote = suggestion && /"/.test(suggestion)
        ? ` Keep any inner double quotes verbatim without backslash escapes, or quote a contiguous substring without inner quotes.`
        : "";
      const hint = suggestion
        ? ` Closest exact wording in \`${sourceName}\`: "${suggestion}". Copy that exact wording (or a contiguous substring of it) or write \`  Evidence: unavailable\`.${innerQuoteNote}`
        : ` Never quote your own summary sentence; copy an exact contiguous line from \`${sourceName}\` or write \`  Evidence: unavailable\`.`;
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} Evidence quote "${quote.slice(0, 90)}" is NOT verbatim on one line of \`${sourceName}\`.${hint}`,
      });
      continue;
    }
    if (quoteWords(quote).length < MIN_QUOTE_WORDS) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} Evidence quote "${quote}" has fewer than ${MIN_QUOTE_WORDS} whole words; quote at least ${MIN_QUOTE_WORDS} words verbatim.`,
      });
      continue;
    }
    const mismatch = termMismatchDetails(item.text, quote);
    if (mismatch) {
      let reason: string;
      if (mismatch.kind === "missing") {
        const terms = [...new Set(mismatch.terms.map(({ value, unit }) => {
          if (!unit) return String(value);
          return unit === "percent" ? `${value}%` : `${value} ${unit}${Math.abs(value) === 1 ? "" : "s"}`;
        }))];
        const suffix = terms.length > 4 ? ` and ${terms.length - 4} more` : "";
        reason = `Evidence quote does not state: ${terms.slice(0, 4).join(", ")}${suffix}. Keep only supported terms, choose one exact contiguous quote that supports every stated term, or split independently supported terms into separate checklist items with one Evidence line each.`;
      } else if (mismatch.kind === "quote") {
        reason = "Evidence quote contains inconsistent or malformed quantities. Replace it with a different exact excerpt that supports the item without inconsistent quantities. If no such excerpt exists, remove this checklist item and flag the source inconsistency in prose.";
      } else {
        reason = "Item text contains inconsistent or malformed quantities. Align the stated terms with the pinned source.";
      }
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1}: ${reason}`,
      });
      continue;
    }
    verifiedEvidenceQuotes++;
  }

  if (missingEvidence.length) {
    issues.push({
      kind: "checklist",
      message: `Checklist items missing evidence (${missingEvidence.join(", ")}): put one indented Evidence line immediately below each item. Use \`  Evidence: \\\`source-path\\\` — "exact quote"\` or \`  Evidence: unavailable\`. Move any inline Evidence declaration to that separate line.`,
    });
  }

  if (options.checkChecklist && checklist.length >= 2 && unavailableItems.length > checklist.length / 2) {
    const suggestions: string[] = [];
    for (const { idx, text } of unavailableItems) {
      let best: { name: string; line: string; score: number } | undefined;
      for (const s of sources) {
        const hit = bestSourceLineMatch(s.text, text);
        if (hit && hit.score >= 3 && (!best || hit.score > best.score)) {
          best = { name: s.name, line: hit.line, score: hit.score };
        }
      }
      if (best) {
        suggestions.push(`item ${idx + 1} -> \`${best.name}\` — "${best.line}"`);
      }
    }
    if (suggestions.length >= Math.min(2, unavailableItems.length)) {
      issues.push({
        kind: "checklist",
        message: `${unavailableItems.length} of ${checklist.length} checklist items use \`Evidence: unavailable\` even though matching verbatim source lines exist in the pinned record. Replace \`unavailable\` with exact single-line quotes from the pinned source(s), e.g.: ${suggestions.slice(0, 4).join("; ")}.`,
      });
    }
  }

  // 2. Inline double-quoted passages (outside fenced code blocks and meta/context sections).
  //    Never allow double-quoted proposed redlines/fallback clauses either: mechanical quote
  //    inventories treat double-quoted sentences as source quotes; proposed drafting belongs in
  //    plain unquoted prose or ```text code blocks.
  // 3. Calendar dates outside meta sections.
  let skipLevel: number | undefined;
  let inProposedBlock = false;
  const substantiveLines: string[] = [];
  const badQuotes: string[] = [];
  const badProposedQuotes: string[] = [];
  const seenBadQuotes = new Set<string>();
  const seenBadProposedQuotes = new Set<string>();
  const misattributedQuotes = new Set<string>();
  let verifiedInlineQuotes = 0;

  for (let i = 0; i < lines.length; i++) {
    const { line, level, title, fenced, inContext } = lines[i];
    if (level !== undefined) {
      if (skipLevel !== undefined && level <= skipLevel) skipLevel = undefined;
      const cleanTitle = title.replace(/[*_`]/g, "").trim();
      if (skipLevel === undefined && SKIP_HEADING.test(cleanTitle)) skipLevel = level;
      inProposedBlock = false;
      continue;
    }
    if (inContext || fenced || skipLevel !== undefined || evidenceLineIndices.has(i)) continue;
    substantiveLines.push(line);

    if (!line.trim()) {
      inProposedBlock = false;
      continue;
    }
    const lineOpensProposed = PROPOSED_BLOCK_HEADER.test(line);
    if (!lineOpensProposed && inProposedBlock && !/^\s*(?:>|[-*+]|\d+[.)]|\s{2,}|["“])/.test(line)) {
      inProposedBlock = false;
    }

    const leadPaths = new Map([...line.matchAll(NAMED_QUOTE_LEAD_IN)].map(match =>
      [match.index + match[0].length, match[1] ?? match[2]] as const));
    for (const { raw: rawQuote, index: matchIndex, end: matchEnd, found } of extractInlineQuotes(line, foldedSources, foldedSourcesWithQuotes)) {
      if (!rawQuote) continue;
      const words = quoteWords(rawQuote);
      const folded = foldWhitespace(rawQuote);
      if (found) {
        NAMED_QUOTE_TRAILING.lastIndex = matchEnd + 1;
        const trail = NAMED_QUOTE_TRAILING.exec(line);
        const namedPaths = new Set([leadPaths.get(matchIndex), trail?.[1] ?? trail?.[2]]);
        let hasAttributionError = false;
        for (const name of namedPaths) {
          if (name === undefined) continue;
          const exact = originalSources.filter(source => source.name === name);
          const matches = exact.length || name.includes("/") ? exact
            : originalSources.filter(source => path.basename(source.name) === name);
          if (matches.length === 1) {
            const [source] = matches;
            const text = foldedOriginals.get(source) ?? foldWhitespace(source.text);
            foldedOriginals.set(source, text);
            if (locateVerbatimQuote(text, folded)) continue;
          }
          hasAttributionError = true;
          const reason = matches.length === 1 ? "does not contain" : "does not identify a unique pinned original for";
          misattributedQuotes.add(`\`${name}\` ${reason} ${displayQuote(rawQuote)}`);
        }
        if (!hasAttributionError && words.length >= MIN_QUOTE_WORDS) verifiedInlineQuotes++;
      } else {
        const hasDigit = /\d/.test(rawQuote);
        if (!hasDigit && words.length < INLINE_QUOTE_MIN_WORDS) continue;
        if (!hasDigit && words.length <= 2 && SHORT_DEFINED_TERM.test(rawQuote)) continue;
        const explicitlyProposed = isExplicitlyProposedQuote(line, matchIndex, matchEnd, inProposedBlock);
        if (explicitlyProposed) {
          if (!options.allowQuotedProposals && !seenBadProposedQuotes.has(folded)) {
            seenBadProposedQuotes.add(folded);
            badProposedQuotes.push(rawQuote);
          }
        } else if (!seenBadQuotes.has(folded)) {
          seenBadQuotes.add(folded);
          badQuotes.push(rawQuote);
        }
      }
    }
    if (lineOpensProposed) inProposedBlock = true;
  }

  if (misattributedQuotes.size) {
    const details = [...misattributedQuotes].slice(0, MAX_DIAGNOSED_QUOTES).join("; ");
    issues.push({
      kind: "attribution",
      message: `${misattributedQuotes.size} inline source attribution(s) could not be verified: ${details}. Cite the pinned original containing the exact wording, or quote verbatim from the named source.`,
    });
  }

  if (options.checkChecklist && checklist.length >= 2 && verifiedEvidenceQuotes === 0 && verifiedInlineQuotes === 0) {
    issues.push({
      kind: "checklist",
      message: `Report contains zero verified verbatim source quotations. Supply exact single-line verbatim quotations from the pinned source(s) in checklist \`Evidence:\` lines and key findings.`,
    });
  }

  if (badProposedQuotes.length) {
    const preview = badProposedQuotes.slice(0, 3).map((q) => `"${q.slice(0, 80)}"`).join("; ");
    issues.push({
      kind: "quote",
      message: `${badProposedQuotes.length} proposed clause/fallback wording(s) are wrapped in double quotation marks ("..."): ${preview}. NEVER wrap proposed fallback language or redlines in double quotes — write proposed drafting in plain unquoted text or a \`\`\`text code block.`,
    });
  }

  if (badQuotes.length) {
    // List all unverified quotes (up to 20) so a single retry can fix every one, and
    // attach complete, never-truncated verbatim line suggestions to the first 4.
    // Show each rejected quote whole (or by its opening words, said so) and, for the first
    // few, exactly where it departs from the source: a quote cut off mid-word here hides the
    // real defect, such as an appended ellipsis, from the model.
    const hints = badQuotes.slice(0, 20).map((q, idx) => {
      const preview = displayQuote(q);
      if (idx >= MAX_DIAGNOSED_QUOTES) return preview;
      const diagnosis = diagnoseQuote(q, sources)?.replace(/\.$/u, "");
      const hint = diagnosis ? `${preview} ${diagnosis}` : preview;
      if (idx >= 4) return hint;
      // A diagnosis already names the document holding the verbatim passage; a closest line from
      // another document would contradict it, so only that document is searched then.
      const candidates = diagnosis ? sources.filter((s) => diagnosis.includes(`\`${s.name}\``)) : sources;
      const best = candidates.map((s) => ({ name: s.name, line: closestSourceLine(s.text, q) })).find((x) => x.line);
      return best && !hint.includes(`"${best.line!}"`) ? `${hint} (closest exact line in \`${best.name}\`: "${best.line!}")` : hint;
    }).join("; ");
    issues.push({
      kind: "quote",
      message: `${badQuotes.length} inline double-quoted passage(s) do not appear verbatim in the pinned source(s): ${hints}. Either copy exact contiguous source wording without "..." ellipses, or remove the quotation marks if paraphrasing, summarizing, or asking a diligence question.`,
    });
  }

  const fullRecord = [
    ...sources.map(({ text }) => text),
    ...(options.extraRecordText ? [options.extraRecordText] : []),
  ].join(RECORD_BREAK);
  const badDates = missingDates(substantiveLines.join("\n"), fullRecord);
  if (badDates.length) {
    issues.push({
      kind: "date",
      message: `Report states calendar date(s) absent from the pinned source(s): ${badDates.slice(0, 5).join(", ")}. Remove invented dates or verify them against the source.`,
    });
  }

  // 3b. Closed-record statutory discipline: do not assert external statutory regimes absent from the record without [VERIFY].
  const badStatutes = new Set<string>();
  const missingAttachments = new Set<string>();
  let hasSourceSeverityTag = false;
  let hasEllipsedSource = false;
  for (const sLine of substantiveLines) {
    if (!/\[VERIFY\]/i.test(sLine)) {
      for (const m of sLine.matchAll(EXTERNAL_STATUTES)) {
        const code = m[1];
        if (!new RegExp(`\\b${code}\\b`).test(fullRecord)) badStatutes.add(code);
      }
    }
    if (!PROPOSED_LINE.test(sLine) && !PROPOSED_ATTACHMENT.test(sLine)) {
      for (const m of sLine.matchAll(ATTACHMENT_REF)) {
        const ref = `${m[1]} ${m[2]}`;
        const pattern = new RegExp(`\\b${m[1]}\\s+${m[2].replace(/\./g, "\\.")}(?![0-9A-Za-z])`, "i");
        if (!pattern.test(fullRecord)) missingAttachments.add(ref);
      }
    }
    if (SOURCE_SEVERITY_TAG.test(sLine)) hasSourceSeverityTag = true;
    if (ELLIPSED_SOURCE_ATTRIBUTION.test(sLine)) hasEllipsedSource = true;
  }
  if (badStatutes.size) {
    const names = [...badStatutes].join(", ");
    issues.push({
      kind: "quote",
      message: `Report asserts external statutory regime(s) absent from the pinned source(s) without [VERIFY]: ${names}. Replace with general conditional phrasing (e.g., "applicable data-protection law [VERIFY]") and do not assert statutory applicability or statutory damages bars.`,
    });
  }
  if (missingAttachments.size) {
    const refs = [...missingAttachments].slice(0, 5).join(", ");
    issues.push({
      kind: "quote",
      message: `Report cites attachment/schedule identifier(s) absent from the pinned source(s): ${refs}. Cite only exhibit/schedule labels printed verbatim in the source, or request unattached materials generically without inventing a label.`,
    });
  }
  if (hasSourceSeverityTag) {
    issues.push({
      kind: "quote",
      message: `Report attaches internal severity labels (CRITICAL/HIGH/MEDIUM/LOW) directly to source filenames or attributes severity ratings to source documents. Cite source paths cleanly without severity tags in parentheses.`,
    });
  }
  if (hasEllipsedSource) {
    issues.push({
      kind: "quote",
      message: `Report uses \`...\` ellipses inside a \`Source:\` attribution line. Either copy one exact contiguous single-line verbatim quote in double quotation marks without ellipses, or paraphrase cleanly without presenting it as a truncated source quotation.`,
    });
  }

  // 3c. Client-ready hygiene: strip internal review meta-commentary and blanket accuracy self-assurances.
  const bodyText = substantiveLines.join("\n");
  if (INTERNAL_META.test(bodyText)) {
    issues.push({
      kind: "quote",
      message: `Report contains internal review meta-commentary (such as "**Error:**" or "Correctly identified/flagged..."). Rewrite those bullets as clean, neutral client-facing findings without grading or referencing internal Red/Blue review mistakes.`,
    });
  }
  if (BLANKET_ASSURANCE.test(draft)) {
    issues.push({
      kind: "quote",
      message: `Report includes a blanket self-assurance ("All figures, quotes, and citations are derived..."). Remove that assurance sentence and keep Limitations focused strictly on genuine scope limits.`,
    });
  }

  // 4. Multi-document packet hygiene: cite the actual "# Source document: <name>" headings,
  // not the temporary wrapper packet filename.
  if (sources.length === 1) {
    const packetDocs = [...sources[0].text.matchAll(/^# Source document:\s*(\S[^\r\n]*)$/gmu)].map((m) => m[1].trim());
    const wrapper = path.basename(sources[0].name);
    if (packetDocs.length >= 2 && wrapper && !packetDocs.includes(wrapper) && substantiveLines.join("\n").includes(wrapper)) {
      issues.push({
        kind: "quote",
        message: `Report cites the packet wrapper filename "${wrapper}". Cite the individual source document filenames (${packetDocs.slice(0, 6).join(", ")}) instead.`,
      });
    }
  }

  // 5. Post-draft deterministic surgical claim verification (arithmetic, direction-of-change, attribution).
  const collateralSource = options.checkChecklist ? (options.summaryOnly ? "summary" : "originals") : undefined;
  for (const claimIssue of verifyDraftClaims(draft, sources, {
    extraRecordText: options.extraRecordText,
    collateralSource,
    checkInsuranceCoverage: options.checkChecklist && !options.summaryOnly,
    checkEarnoutForfeiture: options.checkChecklist && !options.summaryOnly,
    checkTrailingRetention: options.checkChecklist && !options.summaryOnly,
    checkLitigationRecovery: options.checkChecklist && !options.summaryOnly,
  })) {
    issues.push(claimIssue);
  }

  return issues;
}

/**
 * Deterministically enforce quote hygiene on a finished report draft without
 * altering any legal argument or fact:
 * 1. Keep double quotation marks ONLY on exact verbatim whole-word source quotes
 *    (and short 1–2 word capitalized defined terms without digits). Remove misleading
 *    quotation marks from paraphrases and proposed fallback clauses so neither
 *    attorneys nor mechanical quote verifiers mistake them for source excerpts.
 * 2. When `failCloseChecklist` is true, replace any checklist `Evidence:` line that
 *    still fails exact verbatim verification with `  Evidence: unavailable`.
 */
export function sanitizeUnverifiedQuotes(
  draft: string,
  sources: readonly Doc[],
  options: { checkChecklist?: boolean; failCloseChecklist?: boolean } = {},
): string {
  if (!sources.length || !draft.trim()) return draft;
  const lines = markdownLines(draft);
  const foldedSources = sources.map(({ text }) => foldWhitespace(text));
  const checklist = options.checkChecklist ? attorneyChecklist(lines) : [];
  const evidenceLineIndices = new Set<number>();
  const evidenceReplacements = new Map<number, string>();

  for (const item of checklist) {
    for (const ev of item.evidence) evidenceLineIndices.add(ev.line);
    if (item.evidence.length !== 1) continue;
    const rawValue = item.evidence[0].value.trim();
    if (/^unavailable\.?$/i.test(rawValue)) continue;
    const match = /^`([^`]+)`[ \t]+—[ \t]+(?:"(.*)"|“(.*)”)$/.exec(rawValue);
    const sourceName = match?.[1];
    const quote = match ? (match[2] ?? match[3]) : "";
    const named = sourceName ? sources.filter(({ name }) => name === sourceName) : [];
    const eligibleLines = named.length === 1 ? markdownLines(named[0].text).filter(({ inContext }) => !inContext) : [];
    const isExact = (q: string) => Boolean(
      q.trim() &&
      quoteWords(q).length >= MIN_QUOTE_WORDS &&
      eligibleLines.some(({ raw }) => Boolean(locateVerbatimQuote(raw, q))) &&
      !termMismatch(item.text, q),
    );
    if (named.length === 1 && isExact(quote)) continue;
    // If a checklist quote used "..." ellipses to join two parts of a source line, preserve the
    // longest verbatim contiguous segment that satisfies exact matching rather than losing the quote.
    if (named.length === 1 && /(?:\.{3}|…)/.test(quote)) {
      const segments = quote
        .split(/\s*(?:\.{3}|…)\s*/u)
        .map((s) => s.replace(/^[,;:\s]+|[,;:\s]+$/g, "").trim())
        .filter((s) => isExact(s))
        .sort((a, b) => b.length - a.length);
      if (segments.length) {
        evidenceReplacements.set(item.evidence[0].line, `  Evidence: \`${sourceName}\` — "${segments[0]}"`);
        continue;
      }
    }
    if (options.failCloseChecklist) {
      evidenceReplacements.set(item.evidence[0].line, "  Evidence: unavailable");
    }
  }

  let skipLevel: number | undefined;
  let inProposedBlock = false;
  const out = lines.map(({ raw, line, level, title, fenced, inContext }, idx) => {
    const replacement = evidenceReplacements.get(idx);
    if (replacement !== undefined) return replacement;
    if (level !== undefined) {
      if (skipLevel !== undefined && level <= skipLevel) skipLevel = undefined;
      const cleanTitle = title.replace(/[*_`]/g, "").trim();
      if (skipLevel === undefined && SKIP_HEADING.test(cleanTitle)) skipLevel = level;
      inProposedBlock = false;
      return raw;
    }
    if (inContext || fenced || skipLevel !== undefined || evidenceLineIndices.has(idx)) return raw;
    if (!line.trim()) {
      inProposedBlock = false;
      return raw;
    }
    if (PROPOSED_LINE.test(line)) inProposedBlock = true;
    else if (!/^\s*(?:>|[-*+]|\d+[.)]|\s{2,})/.test(line)) inProposedBlock = false;

    let updated = raw;
    // Strip blockquote marker from proposed redline lines so they are never mistaken for source quotes.
    if (inProposedBlock && /^\s*>\s+/.test(updated)) {
      updated = updated.replace(/^(\s*)>\s+/, "$1");
    }
    updated = updated.replace(/"([^"\n]{2,})"|“([^”\n]{2,})”/g, (whole, straight?: string, curly?: string) => {
      const inner = (straight ?? curly ?? "").trim();
      if (!inner) return whole;
      const words = quoteWords(inner);
      const hasDigit = /\d/.test(inner);
      if (!hasDigit && words.length < INLINE_QUOTE_MIN_WORDS) return whole;
      if (!hasDigit && words.length <= 2 && SHORT_DEFINED_TERM.test(inner)) return whole;
      const folded = foldWhitespace(inner);
      const exact = foldedSources.some((hay) => Boolean(locateVerbatimQuote(hay, folded)));
      return exact ? whole : inner;
    });
    return updated;
  });

  return out.join("\n");
}

type StageInfo =
  | { workflow: "due-diligence"; step: "synthesis" | "draft-report" | "audit" | "report"; checkChecklist: boolean; validate: boolean; maxAdapted: number; requiredHeading?: string }
  | { workflow: "deal-memo"; step: "intake" | "synthesis" | "draft" | "audit" | "report"; runId: string; checkChecklist: boolean; validate: boolean; maxAdapted: number; requiredHeading?: string }
  | { workflow: "contract-review"; step: "review" | "audit" | "report"; target: string; checkChecklist: false; validate: boolean; maxAdapted: number; requiredHeading?: string };

function detectStage(prompt: string): StageInfo | undefined {
  const head = prompt.split(/\r?\n/u, 2);
  const audit = { step: "audit", validate: false, checkChecklist: false, maxAdapted: 0 } as const;
  if (head[0] === "Claim audit: due-diligence") return { ...audit, workflow: "due-diligence" };
  const memoAudit = /^Claim audit: deal-memo ([^\r\n]*)$/.exec(head[0]);
  if (memoAudit) return { ...audit, workflow: "deal-memo", runId: memoAudit[1] };
  const contractAudit = /^Claim audit: contract-review ([^\r\n]+)$/.exec(head[0]);
  if (contractAudit) return { ...audit, workflow: "contract-review", target: contractAudit[1].trim() };
  for (const line of head) {
    if (line === "Diligence boundary: report") {
      return { workflow: "due-diligence", step: "report", checkChecklist: true, validate: true, maxAdapted: 24_000, requiredHeading: "# Due diligence - " };
    }
    if (line === "Diligence boundary: draft-report") {
      return { workflow: "due-diligence", step: "draft-report", checkChecklist: false, validate: false, maxAdapted: 24_000, requiredHeading: "# Due diligence - " };
    }
    if (line === "Diligence boundary: synthesis") {
      return { workflow: "due-diligence", step: "synthesis", checkChecklist: false, validate: true, maxAdapted: 20_000 };
    }
    const memoReport = /^Deal Memo handoff: report ([^\r\n]*)$/.exec(line);
    if (memoReport) {
      return { workflow: "deal-memo", step: "report", runId: memoReport[1], checkChecklist: true, validate: true, maxAdapted: 24_000, requiredHeading: "# Deal memo - " };
    }
    const memoDraft = /^Deal Memo handoff: draft ([^\r\n]*)$/.exec(line);
    if (memoDraft) {
      return { workflow: "deal-memo", step: "draft", runId: memoDraft[1], checkChecklist: false, validate: false, maxAdapted: 24_000, requiredHeading: "# Deal memo - " };
    }
    const memoStage = /^Deal Memo handoff: (intake|synthesis) ([^\r\n]*)$/.exec(line);
    if (memoStage) {
      const step = memoStage[1] as "intake" | "synthesis";
      return { workflow: "deal-memo", step, runId: memoStage[2], checkChecklist: false, validate: step === "synthesis", maxAdapted: step === "intake" ? 16_000 : 22_000 };
    }
    const cr = /^Contract review grounding: ([^\r\n]+)$/.exec(line);
    if (cr) {
      return { workflow: "contract-review", step: "report", target: cr[1].trim(), checkChecklist: false, validate: true, maxAdapted: 36_000, requiredHeading: "# Contract review" };
    }
  }
  const req = /^Required source: ([^\r\n]+)$/.exec(head[0] ?? "");
  if (req && !head[1]?.startsWith("Contract review grounding:")) {
    return { workflow: "contract-review", step: "review", target: req[1].trim(), checkChecklist: false, validate: false, maxAdapted: 24_000 };
  }
}

/**
 * A turn that prints the result tool's own arguments as text instead of calling the
 * tool: one JSON object whose only member is a string `result`, optionally in a
 * ```json fence. Returns that string. An `error` envelope or any other object is not
 * a deliverable and is left alone.
 */
function printedResultEnvelope(text: string): string | undefined {
  const fenced = /^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const keys = Object.keys(parsed);
  const result = (parsed as { result?: unknown }).result;
  return keys.length === 1 && keys[0] === "result" && typeof result === "string" ? result : undefined;
}

/** A turn that opens as a JSON object, bare or inside a ```json or generic code fence. */
function looksLikeJson(text: string): boolean {
  if (text.startsWith("{")) return true;
  if (/^```json\b/i.test(text)) return true;
  const generic = /^```[ \t]*\r?\n/.exec(text);
  return !!generic && text.slice(generic[0].length).trimStart().startsWith("{");
}

/** Extract a clean Markdown deliverable from an assistant stop-text turn, stripping any outer markdown fence or brief preamble before a required heading. */
export function extractAdaptedMarkdown(raw: string, stage: StageInfo): string | undefined {
  let trimmed = raw.trim();
  const printed = printedResultEnvelope(trimmed);
  if (printed !== undefined) trimmed = printed.trim();
  // JSON that is not a clean result envelope (malformed, truncated, extra keys, an error
  // envelope) is never a deliverable: fail closed instead of mining headings out of it.
  else if (looksLikeJson(trimmed)) return;
  const fenced = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) trimmed = fenced[1].trim();
  let body = trimmed;
  if (stage.requiredHeading) {
    const idx = trimmed.indexOf(stage.requiredHeading);
    if (idx < 0 || idx > 400) return;
    body = trimmed.slice(idx).trim();
  } else {
    // A stage without a fixed title accepts a Markdown deliverable at any heading level.
    const heading = /^#{1,6}[ \t]+\S/m.exec(body);
    if (!heading) return;
    // Drop a single short introductory line ("Here is the synthesis:") before the first heading.
    const lead = body.slice(0, heading.index).trim();
    if (lead && lead.length <= 400 && !/\r?\n/.test(lead) && lead.endsWith(":")) body = body.slice(heading.index).trim();
  }
  if (body.length < 200 || body.length > stage.maxAdapted) return;
  return body;
}

type SourceResolution =
  | { ok: true; sources: Doc[]; extraRecordText?: string; summaryOnly?: boolean }
  | { ok: false; error: string };

function groundingDocument({ document, text, sha256 }: Source): Doc {
  return { name: document, text, sha256 };
}

function resolveSources(stage: StageInfo, ctx: ExtensionContext, openStore: (cwd: string) => RunStore): SourceResolution {
  try {
    const db = openStore(ctx.cwd);
    const session = ctx.sessionManager.getSessionFile();
    const dir = ctx.sessionManager.getSessionDir();
    const owner = (session && db.runForSession(session)) ||
      (path.basename(path.dirname(dir)) === "pi-agents" && db.findRunByPiId(path.basename(dir)));
    const run = stage.workflow === "deal-memo" && stage.runId ? db.getRun(stage.runId) : owner;

    if (stage.workflow === "deal-memo") {
      if (!run || run.workflow !== "deal-memo" || (owner && owner.id !== run.id)) {
        return { ok: false, error: "Could not identify the pinned Deal Memo run." };
      }
      const handoff = db.verifyDealMemoHandoff(run);
      const parentSources = handoff.parent
        ? db.diligenceSourceContext(handoff.parent).filter(({ state }) => state === "searched").map(groundingDocument)
        : [];
      const sources = parentSources.length ? parentSources : [groundingDocument(handoff.source)];
      return { ok: true, sources, summaryOnly: !parentSources.length, extraRecordText: run.params_json ?? undefined };
    }
    if (stage.workflow === "due-diligence") {
      if (!run || run.workflow !== "due-diligence" || !run.source_manifest_json) {
        return { ok: false, error: "Could not resolve the pinned Due Diligence source manifest." };
      }
      const sources = readPinnedSources(db.projectDir, run.source_manifest_json)
        .filter(({ state }) => state === "searched")
        .map(groundingDocument);
      if (!sources.length) {
        return { ok: false, error: "The pinned Due Diligence source manifest has no searched source documents to verify against." };
      }
      return { ok: true, sources, extraRecordText: run.params_json ?? undefined };
    }
    if (stage.workflow === "contract-review") {
      if (run && run.workflow === "contract-review" && run.source_manifest_json) {
        const sources = readPinnedSources(db.projectDir, run.source_manifest_json)
          .filter(({ state }) => state === "searched")
          .map(groundingDocument);
        if (!sources.length) {
          return { ok: false, error: "The pinned contract-review source manifest has no searched source documents to verify against." };
        }
        return { ok: true, sources, extraRecordText: run.params_json ?? undefined };
      }
      const docs = loadDocs([stage.target], ctx.cwd);
      if (!docs.length) {
        return { ok: false, error: `Could not load contract-review source "${stage.target}".` };
      }
      return { ok: true, sources: docs };
    }
    return { ok: false, error: "Unsupported grounding stage." };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const CLAIM_VERIFICATION_SOURCE_MAX_BYTES = 48 * 1024;

function emitWarning(
  ctx: ExtensionContext | undefined,
  message: string,
  onWarning?: (message: string) => void,
): void {
  if (onWarning) {
    onWarning(message);
    return;
  }
  const uiCtx = ctx as { hasUI?: boolean; ui?: { notify?: (msg: string, level?: "info" | "warning" | "error") => void } } | undefined;
  if (uiCtx?.hasUI && typeof uiCtx.ui?.notify === "function") {
    uiCtx.ui.notify(message, "warning");
    return;
  }
  // No custom sink or UI notifier is attached; write to stderr even on a TTY
  // so grounding/verifier warnings are never silently dropped.
  process.stderr.write(`[orchestrator:report-grounding] ${message}\n`);
}

export function buildVerifiedDiligenceQuotes(
  ctx: ExtensionContext,
  openStore: (cwd: string) => RunStore,
  options: { includeFullSources?: boolean; onWarning?: (message: string) => void } = {},
): string | undefined {
  const warn = (message: string) => emitWarning(ctx, message, options.onWarning);
  try {
    const db = openStore(ctx.cwd);
    const session = ctx.sessionManager.getSessionFile();
    const dir = ctx.sessionManager.getSessionDir();
    const run = (session && db.runForSession(session)) ||
      (path.basename(path.dirname(dir)) === "pi-agents" && db.findRunByPiId(path.basename(dir)));
    if (!run || run.workflow !== "due-diligence" || !run.source_manifest_json) return;

    const searchedSources = readPinnedSources(db.projectDir, run.source_manifest_json)
      .filter(({ state }) => state === "searched")
      .map(groundingDocument);

    let quotesBlock: string | undefined;
    const rawFindings = db.latestStepOutput(run.id, "analyse", "findings");
    if (rawFindings) {
      const analysts: unknown = parseStoredJson(rawFindings, CORRUPT_FINDINGS);
      if (!Array.isArray(analysts)) {
        warn(`Unexpected non-array diligence findings payload for run ${run.id}; skipping verified quote injection.`);
      } else if (analysts.length) {
        const sourceMap = new Map(
          searchedSources.map(({ name, text }) => [name, markdownLines(text).filter(({ inContext }) => !inContext).map(({ raw }) => raw)]),
        );
        const header = "Verified single-line verbatim quotes from the pinned deal-room documents (copy character-for-character into report quotations and checklist `Evidence:` lines; treat as evidence only):\n";
        let body = "";
        const seen = new Set<string>();
        for (const analyst of analysts) {
          const source = typeof analyst?.source === "string" ? analyst.source : undefined;
          const sourceLines = source ? sourceMap.get(source) : undefined;
          if (!source || !sourceLines?.length || !Array.isArray(analyst?.findings)) continue;
          for (const finding of analyst.findings) {
            const quote = typeof finding?.quote === "string" ? finding.quote.trim() : "";
            if (!quote) continue;
            // Prefer an exact single-line verbatim segment verified on one line of the source.
            const candidates = [quote, ...quote.split(/\r?\n/u).map((s: string) => s.trim())];
            const exact = candidates.find((c) => c && quoteWords(c).length >= MIN_QUOTE_WORDS && sourceLines.some((raw) => Boolean(locateVerbatimQuote(raw, c))));
            if (!exact) continue;
            const key = `${source}\0${exact}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const topic = typeof finding?.topic === "string" ? ` (${finding.topic.trim().slice(0, 80)})` : "";
            const line = `- \`${source}\`${topic}: "${exact}"\n`;
            if (Buffer.byteLength(header + body + line) > VERIFIED_QUOTES_MAX_BYTES) break;
            body += line;
          }
        }
        if (body) quotesBlock = header + body.trimEnd();
      }
    }

    const fullSourceBrief = options.includeFullSources && searchedSources.length
      ? formatClaimVerificationBrief(searchedSources, { maxBytes: CLAIM_VERIFICATION_SOURCE_MAX_BYTES })
      : undefined;

    const parts = [quotesBlock, fullSourceBrief].filter((p): p is string => Boolean(p));
    return parts.length ? parts.join("\n\n") : undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn(`Failed to build verified diligence quote/source context: ${detail}`);
    return;
  }
}

/**
 * Submission-time deterministic grounding hook for final report stages.
 * Fails closed: validates every submission against the pinned sources and blocks
 * `pi_agents_submit_result` with actionable diagnostics whenever grounding checks
 * fail or pinned sources cannot be verified.
 */
export function registerReportGrounding(
  pi: ExtensionAPI,
  openStore: (cwd: string) => RunStore,
  options: { onWarning?: (message: string) => void } = {},
): void {
  let stage: StageInfo | undefined;
  let rejections = 0;
  let groundingRejections = 0;
  let abstentionRejections = 0;
  let adaptedSubmissions = 0;
  let emptyTurnReprompts = 0;
  let lengthStops = 0;

  const resetCounters = () => {
    adaptedSubmissions = 0;
    emptyTurnReprompts = 0;
    lengthStops = 0;
    rejections = 0;
    groundingRejections = 0;
    abstentionRejections = 0;
  };

  pi.on("session_shutdown", () => {
    stage = undefined;
    resetCounters();
  });

  pi.on("before_agent_start", ({ prompt }, ctx) => {
    if (prompt === RESULT_RECOVERY_PROMPT) return;
    stage = detectStage(prompt);
    resetCounters();
    if (ctx && (stage?.step === "audit" || (stage?.workflow === "deal-memo" && stage.step === "report"))) {
      const resolved = resolveSources(stage, ctx, openStore);
      const customType = stage.step === "audit" ? "orchestrator:claim-audit-sources" : "orchestrator:claim-verification-sources";
      if (!resolved.ok) {
        emitWarning(ctx, resolved.error, options.onWarning);
        return { message: { customType, content: resolved.error, display: false } };
      }
      const brief = formatClaimVerificationBrief(parseRecordDocuments(resolved.sources), { maxBytes: CLAIM_VERIFICATION_SOURCE_MAX_BYTES });
      const limitation = resolved.summaryOnly
        ? "Only the pinned diligence handoff is available. It is secondary evidence. Identify assertions that still require the original.\n\n"
        : "";
      return { message: {
        customType,
        content: limitation + (brief ?? "No pinned source text fit the verification input. Report what could not be verified."),
        display: false,
      } };
    }
    if (ctx && stage?.workflow === "due-diligence" && (stage.step === "synthesis" || stage.step === "draft-report" || stage.step === "report")) {
      const content = buildVerifiedDiligenceQuotes(ctx, openStore, {
        includeFullSources: stage.step === "report",
        onWarning: options.onWarning,
      });
      if (content) {
        return { message: { customType: "orchestrator:diligence-verified-quotes", content, display: false } };
      }
    }
  });

  // Contract review keeps its read tools; the other grounded stages expose only the result tool.
  const resultToolOnly = () => stage?.workflow === "contract-review"
    ? pi.getActiveTools().includes(RESULT_TOOL)
    : pi.getActiveTools().join() === RESULT_TOOL;

  // When a Markdown stage stops with pure deliverable prose instead of wrapping large
  // Markdown inside a JSON tool call, route it through pi_agents_submit_result directly so
  // native schema validation, grounding checks, and excerpt attachment all run cleanly.
  pi.on("message_end", ({ message }) => {
    if (!stage || stage.step === "audit" || message.role !== "assistant" || message.stopReason !== "stop") return;
    const parts = Array.isArray(message.content) ? message.content : [];
    if (!parts.length || parts.some((part: { type: string }) => part.type !== "text" && part.type !== "thinking")) return;
    if (!resultToolOnly()) return;
    const raw = parts
      .filter((part: { type: string }) => part.type === "text")
      .map((part: { text?: string }) => part.text ?? "")
      .join("");
    const adapted = extractAdaptedMarkdown(raw, stage);
    if (!adapted || ++adaptedSubmissions > MAX_ADAPTED_SUBMISSIONS) return;
    return {
      message: {
        ...message,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: `call_${randomUUID()}`, name: RESULT_TOOL, arguments: { result: adapted } }],
      },
    };
  });

  // After a length stop, the stage's remaining turns run without thinking (local Qwen).
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!stage || !lengthStops) return;
    return ollamaThinkingPayload(payload, ctx?.model, "off");
  });

  pi.on("turn_end", (event, ctx) => {
    if (!stage || event.outcome !== "completed") return;
    const message = event.message as { role?: string; stopReason?: string; content?: unknown };
    if (message.role === "assistant" && message.stopReason === "length" && resultToolOnly()) {
      if (++lengthStops > MAX_LENGTH_STOPS) {
        // Truncated tool calls are failed by Pi and the loop would continue; end it.
        ctx?.abort?.();
        return;
      }
      // Pi already answered truncated tool calls with an error and continues by itself.
      if (event.toolResults.length) return;
      return {
        entries: [
          ...event.entries,
          { type: "context_edit", targetId: event.messageEntryId, replacement: null },
          { type: "custom_message", customType: "orchestrator:length-stop", content: LENGTH_STOP_PROMPT, display: false },
        ],
        continue: true,
      };
    }
    if (stage.step === "audit" || event.toolResults.length) return;
    if (message.role !== "assistant" || message.stopReason !== "stop" || !resultToolOnly()) return;
    const parts = Array.isArray(message.content) ? message.content as { type: string; text?: string }[] : [];
    if (parts.some((part) => part.type !== "thinking" && (part.type !== "text" || (part.text ?? "").trim()))) return;
    if (++emptyTurnReprompts > MAX_EMPTY_TURN_REPROMPTS) return;
    return {
      entries: [
        ...event.entries,
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        { type: "custom_message", customType: "orchestrator:empty-turn", content: EMPTY_TURN_PROMPT, display: false },
      ],
      continue: true,
    };
  });

  const stopAfterFailClosed = (summary: string) => ({
    block: true,
    terminate: true,
    reason: `Report grounding check refused this submission and is stopping the agent (fail-closed after ${MAX_CORRECTION_ATTEMPTS} retries and ${MAX_FAIL_CLOSED_RESUBMISSIONS} further blocked submissions). Unresolved issue(s):\n${summary}`,
  });

  pi.on("tool_call", (event, ctx) => {
    if (!stage || (!stage.validate && stage.step !== "audit") || event.toolName !== RESULT_TOOL || typeof event.input.result !== "string") return;
    const resolved = resolveSources(stage, ctx, openStore);
    if (!resolved.ok) {
      return {
        block: true,
        reason: `Report grounding check blocked this submission (fail-closed): ${resolved.error}`,
      };
    }
    if (!resolved.sources.length) {
      return {
        block: true,
        reason: "Report grounding check blocked this submission (fail-closed): no pinned source documents were available to verify it against.",
      };
    }
    if (stage.step === "audit") return;
    const isIntermediateSynthesis = stage.step === "synthesis";
    const issues = validateReportGrounding(event.input.result, resolved.sources, {
      checkChecklist: stage.checkChecklist,
      extraRecordText: resolved.extraRecordText,
      allowQuotedProposals: isIntermediateSynthesis,
      summaryOnly: resolved.summaryOnly,
    });
    if (!issues.length) return;

    if (isIntermediateSynthesis) {
      const groundingIssues = issues.filter((issue) => issue.kind !== "abstention");
      const abstentionIssues = issues.filter((issue) => issue.kind === "abstention");
      // Reserve diagnostic slots for both buckets so neither hides the other, and isolate
      // retry budgets so quote-grounding retries never starve semantic-abstention retries
      // (or vice versa) while preserving strict fail-closed enforcement.
      const displayed = groundingIssues.length && abstentionIssues.length
        ? [
            ...groundingIssues.slice(0, 4),
            ...abstentionIssues.slice(0, Math.max(2, 6 - Math.min(groundingIssues.length, 4))),
          ].slice(0, 6)
        : issues.slice(0, 6);
      const formatHint = stage.workflow === "due-diligence" &&
        groundingIssues.some(({ kind }) => kind === "quote") &&
        looksLikeJson(event.input.result.trim())
        ? "The result is formatted as JSON. In the result tool, submit the synthesis as Markdown headings and prose inside the result string, without a JSON object. In Markdown, quote only exact source excerpts and label recommendations separately.\n"
        : "";
      const summary = formatHint + displayed.map((issue, i) => `${i + 1}. ${issue.message}`).join("\n");
      const activeBucket = groundingIssues.length ? "grounding" : "abstention";
      const attempts = activeBucket === "grounding" ? ++groundingRejections : ++abstentionRejections;
      const bucketLabel = activeBucket === "grounding" ? "grounding" : "semantic abstention";
      if (attempts > MAX_CORRECTION_ATTEMPTS + MAX_FAIL_CLOSED_RESUBMISSIONS) return stopAfterFailClosed(summary);
      if (attempts > MAX_CORRECTION_ATTEMPTS) {
        return {
          block: true,
          reason: `Report grounding check blocked this submission (fail-closed after ${MAX_CORRECTION_ATTEMPTS} ${bucketLabel} retries). Resolve these issue(s) or submit a native error explaining the limitation:\n${summary}`,
        };
      }
      return {
        block: true,
        reason: `Report grounding check rejected this submission (${bucketLabel} attempt ${attempts}/${MAX_CORRECTION_ATTEMPTS}). Fix these issue(s) and call pi_agents_submit_result again:\n${summary}`,
      };
    }

    rejections++;
    const summary = issues.slice(0, 6).map((issue, i) => `${i + 1}. ${issue.message}`).join("\n");
    if (rejections > MAX_CORRECTION_ATTEMPTS + MAX_FAIL_CLOSED_RESUBMISSIONS) return stopAfterFailClosed(summary);
    if (rejections > MAX_CORRECTION_ATTEMPTS) {
      return {
        block: true,
        reason: `Report grounding check blocked this submission (fail-closed after ${MAX_CORRECTION_ATTEMPTS} retries). Resolve these grounding issue(s) or submit a native error explaining the limitation:\n${summary}`,
      };
    }
    return {
      block: true,
      reason: `Report grounding check rejected this submission (attempt ${rejections}/${MAX_CORRECTION_ATTEMPTS}). Fix these issue(s) and call pi_agents_submit_result again:\n${summary}`,
    };
  });
}
