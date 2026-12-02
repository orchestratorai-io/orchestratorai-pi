import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { attorneyChecklist, markdownLines } from "./attorney-checklist.ts";
import { readPinnedSources } from "./follow-up-sources.ts";
import { loadDocs, locateVerbatimQuote, MIN_QUOTE_WORDS, missingDates, quoteWords, type Doc } from "./guards.ts";
import { termMismatch } from "./quantities.ts";
import type { RunStore } from "./store.ts";
import { RESULT_RECOVERY_PROMPT } from "./submission-recovery.ts";

const RESULT_TOOL = "pi_agents_submit_result";
const MAX_CORRECTION_ATTEMPTS = 2;
const INLINE_QUOTE_MIN_WORDS = 2;

const SKIP_HEADING = /^(?:Limitations|Change log|Reviewer decisions|Quality guards|Source excerpts \(mechanically attached\)|Verified source passages)\b/i;
const PROPOSED_LINE = /\b(?:proposed\s+(?:fallback\s+)?(?:language|redline|clause|wording|revision|text)|fallback\s+(?:language|clause|wording|redline)|suggested\s+(?:redline|language|wording|clause)|draft\s+(?:clause|language|redline)|replace\s+with|revise\s+to|amend\s+to\s+read)/i;
/** Short capitalized party/defined-term labels (1–2 words, no digits) are ordinary legal prose, not source quotations. */
const SHORT_DEFINED_TERM = /^[A-Z][A-Za-z&/-]*(?:\s+[A-Z][A-Za-z&/-]*)?$/;
/** External statutory regimes that must not be asserted as applicable law unless printed in the record or marked [VERIFY]. */
const EXTERNAL_STATUTES = /\b(GDPR|CCPA|CPRA|HIPAA|SOX)\b/g;
/** Internal review meta-commentary or blanket accuracy self-assurances that do not belong in client-ready deliverables. */
const INTERNAL_META = /\*\*Error:\*\*|\bCorrectly\s+(?:identified|flagged|highlighted|isolates|observes)\b/i;
const BLANKET_ASSURANCE = /\b(?:All\s+figures,\s*(?:section\s+references,\s*|quotes,\s*)?(?:and\s+(?:verbatim\s+)?(?:quotes|citations)\s+)?are\s+derived\s+(?:directly|exclusively)\s+from|Quotes\s+are\s+drawn\s+verbatim\s+from\s+the\s+supplied)\b/i;

const foldWhitespace = (text: string) => text.replace(/\s+/gu, " ").trim();

const SEARCH_WORDS = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []));

/** Find the single non-context line in `sourceText` with the highest token overlap to `query`. */
export function closestSourceLine(sourceText: string, query: string): string | undefined {
  const qWords = SEARCH_WORDS(query);
  if (!qWords.size) return;
  let bestLine: string | undefined;
  let bestScore = 0;
  for (const { raw, inContext } of markdownLines(sourceText)) {
    if (inContext) continue;
    const trimmed = raw.trim();
    if (trimmed.length < 15 || trimmed.length > 350 || /^[-|=:\s#]+$/.test(trimmed)) continue;
    const lineWords = SEARCH_WORDS(trimmed);
    let hits = 0;
    for (const w of qWords) if (lineWords.has(w)) hits += /\d/.test(w) ? 2 : 1;
    if (hits > bestScore) {
      bestScore = hits;
      bestLine = trimmed;
    }
  }
  return bestScore >= 2 ? bestLine : undefined;
}

export interface GroundingIssue {
  kind: "checklist" | "quote" | "date";
  message: string;
}

/**
 * Verify a finished report draft against its pinned source documents before
 * accepting `pi_agents_submit_result`:
 * 1. Checklist `Evidence:` lines must quote an exact whole-word line of the named source
 *    (at least MIN_QUOTE_WORDS words) with matching periods/rates, or say `unavailable`.
 * 2. Inline double-quoted passages of 6+ words (outside proposed fallback/redline text
 *    and meta/context sections) must appear verbatim on whole words in a pinned source.
 * 3. Calendar dates in substantive sections must appear in the pinned sources or context.
 */
export function validateReportGrounding(
  draft: string,
  sources: readonly Doc[],
  options: { checkChecklist?: boolean; extraRecordText?: string } = {},
): GroundingIssue[] {
  if (!sources.length || !draft.trim()) return [];
  const issues: GroundingIssue[] = [];
  const lines = markdownLines(draft);
  const foldedSources = sources.map(({ name, text }) => ({ name, folded: foldWhitespace(text) }));

  // 1. Checklist Evidence lines
  const checklist = options.checkChecklist ? attorneyChecklist(lines) : [];
  const evidenceLineIndices = new Set<number>();
  for (const [idx, item] of checklist.entries()) {
    for (const ev of item.evidence) evidenceLineIndices.add(ev.line);
    if (!item.evidence.length) continue;
    if (item.evidence.length > 1) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} has multiple Evidence lines; keep a single \`  Evidence: \\\`path\\\` — "exact quote"\` or \`  Evidence: unavailable\`.`,
      });
      continue;
    }
    const rawValue = item.evidence[0].value.trim();
    if (/^unavailable\.?$/i.test(rawValue)) continue;
    const match = /^`([^`]+)`[ \t]+—[ \t]+(?:"(.*)"|“(.*)”)$/.exec(rawValue);
    if (!match || !(match[2] ?? match[3]).trim()) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} Evidence line must use exact format \`  Evidence: \\\`source-path\\\` — "exact quote"\` or \`  Evidence: unavailable\`.`,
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
      const hint = suggestion
        ? ` Closest exact line in \`${sourceName}\`: "${suggestion.slice(0, 260)}". Copy that exact wording (or a contiguous substring of it) or write \`  Evidence: unavailable\`.`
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
    const mismatch = termMismatch(item.text, quote);
    if (mismatch) {
      issues.push({
        kind: "checklist",
        message: `Checklist item ${idx + 1} states a period or rate that does not match its Evidence quote "${quote.slice(0, 80)}"; quote the exact clause stating that term or align the item's wording.`,
      });
    }
  }

  // 2. Inline double-quoted passages (outside fenced code blocks and meta/context sections).
  //    Never allow double-quoted proposed redlines/fallback clauses either: mechanical quote
  //    inventories treat double-quoted sentences as source quotes; proposed drafting belongs in
  //    plain unquoted prose or ```text code blocks.
  // 3. Calendar dates outside meta sections.
  let skipLevel: number | undefined;
  const substantiveLines: string[] = [];
  const badQuotes: string[] = [];
  const badProposedQuotes: string[] = [];
  const seenBadQuotes = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const { line, level, title, fenced, inContext } = lines[i];
    if (level !== undefined) {
      if (skipLevel !== undefined && level <= skipLevel) skipLevel = undefined;
      const cleanTitle = title.replace(/[*_`]/g, "").trim();
      if (skipLevel === undefined && SKIP_HEADING.test(cleanTitle)) skipLevel = level;
      continue;
    }
    if (inContext || fenced || skipLevel !== undefined || evidenceLineIndices.has(i)) continue;
    substantiveLines.push(line);

    if (!line.trim()) continue;
    const isProposedLine = PROPOSED_LINE.test(line);

    for (const match of line.matchAll(/"([^"\n]{3,})"|“([^”\n]{3,})”/g)) {
      const rawQuote = (match[1] ?? match[2] ?? "").trim();
      if (!rawQuote) continue;
      const words = quoteWords(rawQuote);
      const hasDigit = /\d/.test(rawQuote);
      if (!hasDigit && words.length < INLINE_QUOTE_MIN_WORDS) continue;
      if (!hasDigit && words.length <= 2 && SHORT_DEFINED_TERM.test(rawQuote)) continue;
      const folded = foldWhitespace(rawQuote);
      const found = foldedSources.some(({ folded: hay }) => Boolean(locateVerbatimQuote(hay, folded)));
      if (!found && !seenBadQuotes.has(folded)) {
        seenBadQuotes.add(folded);
        if (isProposedLine || words.length >= 12 && /\bshall\b/i.test(rawQuote)) {
          badProposedQuotes.push(rawQuote);
        } else {
          badQuotes.push(rawQuote);
        }
      }
    }
  }

  if (badProposedQuotes.length) {
    const preview = badProposedQuotes.slice(0, 3).map((q) => `"${q.slice(0, 80)}"`).join("; ");
    issues.push({
      kind: "quote",
      message: `${badProposedQuotes.length} proposed clause/fallback wording(s) are wrapped in double quotation marks ("..."): ${preview}. NEVER wrap proposed fallback language or redlines in double quotes — write proposed drafting in plain unquoted text or a \`\`\`text code block.`,
    });
  }

  if (badQuotes.length) {
    const hints = badQuotes.slice(0, 4).map((q) => {
      const best = sources.map((s) => ({ name: s.name, line: closestSourceLine(s.text, q) })).find((x) => x.line);
      return best ? `"${q.slice(0, 75)}" (closest exact line in \`${best.name}\`: "${best.line!.slice(0, 140)}")` : `"${q.slice(0, 75)}"`;
    }).join("; ");
    issues.push({
      kind: "quote",
      message: `${badQuotes.length} inline double-quoted passage(s) do not appear verbatim in the pinned source(s): ${hints}. Either copy exact contiguous source wording without "..." ellipses, or remove the quotation marks if paraphrasing.`,
    });
  }

  const fullRecord = [
    ...sources.map(({ text }) => text),
    ...(options.extraRecordText ? [options.extraRecordText] : []),
  ].join("\n");
  const badDates = missingDates(substantiveLines.join("\n"), fullRecord);
  if (badDates.length) {
    issues.push({
      kind: "date",
      message: `Report states calendar date(s) absent from the pinned source(s): ${badDates.slice(0, 5).join(", ")}. Remove invented dates or verify them against the source.`,
    });
  }

  // 3b. Closed-record statutory discipline: do not assert external statutory regimes absent from the record without [VERIFY].
  const badStatutes = new Set<string>();
  for (const sLine of substantiveLines) {
    if (/\[VERIFY\]/i.test(sLine)) continue;
    for (const m of sLine.matchAll(EXTERNAL_STATUTES)) {
      const code = m[1];
      if (!new RegExp(`\\b${code}\\b`).test(fullRecord)) badStatutes.add(code);
    }
  }
  if (badStatutes.size) {
    const names = [...badStatutes].join(", ");
    issues.push({
      kind: "quote",
      message: `Report asserts external statutory regime(s) absent from the pinned source(s) without [VERIFY]: ${names}. Replace with general conditional phrasing (e.g., "applicable data-protection law [VERIFY]") and do not assert statutory applicability or statutory damages bars.`,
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
  | { workflow: "due-diligence"; step: "synthesis" | "report"; checkChecklist: boolean; validate: boolean; maxAdapted: number; requiredHeading?: string }
  | { workflow: "deal-memo"; step: "intake" | "synthesis" | "report"; runId: string; checkChecklist: boolean; validate: boolean; maxAdapted: number; requiredHeading?: string }
  | { workflow: "contract-review"; step: "review" | "report"; target: string; checkChecklist: false; validate: boolean; maxAdapted: number; requiredHeading?: string };

function detectStage(prompt: string): StageInfo | undefined {
  const head = prompt.split(/\r?\n/u, 2);
  for (const line of head) {
    if (line === "Diligence boundary: report") {
      return { workflow: "due-diligence", step: "report", checkChecklist: true, validate: true, maxAdapted: 24_000, requiredHeading: "# Due diligence - " };
    }
    if (line === "Diligence boundary: synthesis") {
      return { workflow: "due-diligence", step: "synthesis", checkChecklist: false, validate: false, maxAdapted: 20_000 };
    }
    const memoReport = /^Deal Memo handoff: report ([^\r\n]*)$/.exec(line);
    if (memoReport) {
      return { workflow: "deal-memo", step: "report", runId: memoReport[1], checkChecklist: true, validate: true, maxAdapted: 24_000, requiredHeading: "# Deal memo - " };
    }
    const memoStage = /^Deal Memo handoff: (intake|synthesis) ([^\r\n]*)$/.exec(line);
    if (memoStage) {
      const step = memoStage[1] as "intake" | "synthesis";
      return { workflow: "deal-memo", step, runId: memoStage[2], checkChecklist: false, validate: false, maxAdapted: step === "intake" ? 16_000 : 22_000 };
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

/** Extract a clean Markdown deliverable from an assistant stop-text turn, stripping any outer markdown fence or brief preamble before a required heading. */
export function extractAdaptedMarkdown(raw: string, stage: StageInfo): string | undefined {
  let trimmed = raw.trim();
  const fenced = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) trimmed = fenced[1].trim();
  if (trimmed.length < 200) return;
  let body = trimmed;
  if (stage.requiredHeading) {
    const idx = trimmed.indexOf(stage.requiredHeading);
    if (idx < 0 || idx > 400) return;
    body = trimmed.slice(idx).trim();
  } else if (!/^#{1,2}\s+\S/m.test(body)) {
    return;
  }
  if (body.length > stage.maxAdapted) return;
  return body;
}

type SourceResolution =
  | { ok: true; sources: Doc[]; extraRecordText?: string }
  | { ok: false; error: string };

function resolveSources(stage: StageInfo, ctx: ExtensionContext, openStore: (cwd: string) => RunStore): SourceResolution {
  try {
    const db = openStore(ctx.cwd);
    const session = ctx.sessionManager.getSessionFile();
    const dir = ctx.sessionManager.getSessionDir();
    const owner = (session && db.runForSession(session)) ||
      (path.basename(path.dirname(dir)) === "pi-agents" && db.findRunByPiId(path.basename(dir)));
    const run = stage.workflow === "deal-memo" && stage.runId ? db.getRun(stage.runId) : owner;

    if (stage.workflow === "deal-memo") {
      if (!run || run.workflow !== "deal-memo") {
        return { ok: false, error: "Could not identify the pinned Deal Memo run." };
      }
      const handoff = db.verifyDealMemoHandoff(run);
      const parentSources = handoff.parent
        ? db.diligenceSourceContext(handoff.parent).filter(({ state }) => state === "searched").map(({ document, text }) => ({ name: document, text }))
        : [];
      const sources = parentSources.length ? parentSources : [{ name: handoff.source.document, text: handoff.source.text }];
      return { ok: true, sources, extraRecordText: run.params_json ?? undefined };
    }
    if (stage.workflow === "due-diligence") {
      if (!run || run.workflow !== "due-diligence" || !run.source_manifest_json) {
        return { ok: false, error: "Could not resolve the pinned Due Diligence source manifest." };
      }
      const sources = readPinnedSources(db.projectDir, run.source_manifest_json)
        .filter(({ state }) => state === "searched")
        .map(({ document, text }) => ({ name: document, text }));
      if (!sources.length) {
        return { ok: false, error: "The pinned Due Diligence source manifest has no searched source documents to verify against." };
      }
      return { ok: true, sources, extraRecordText: run.params_json ?? undefined };
    }
    if (stage.workflow === "contract-review") {
      if (run && run.workflow === "contract-review" && run.source_manifest_json) {
        const sources = readPinnedSources(db.projectDir, run.source_manifest_json)
          .filter(({ state }) => state === "searched")
          .map(({ document, text }) => ({ name: document, text }));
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

/**
 * Submission-time deterministic grounding hook for final report stages.
 * Fails closed: validates every submission against the pinned sources and blocks
 * `pi_agents_submit_result` with actionable diagnostics whenever grounding checks
 * fail or pinned sources cannot be verified.
 */
export function registerReportGrounding(pi: ExtensionAPI, openStore: (cwd: string) => RunStore): void {
  let stage: StageInfo | undefined;
  let rejections = 0;

  pi.on("session_shutdown", () => {
    stage = undefined;
    rejections = 0;
  });

  pi.on("before_agent_start", ({ prompt }) => {
    if (prompt === RESULT_RECOVERY_PROMPT) return;
    stage = detectStage(prompt);
    rejections = 0;
  });

  // When a Markdown stage stops with pure deliverable prose instead of wrapping large
  // Markdown inside a JSON tool call, route it through pi_agents_submit_result directly so
  // native schema validation, grounding checks, and excerpt attachment all run cleanly.
  pi.on("message_end", ({ message }) => {
    if (!stage || message.role !== "assistant" || message.stopReason !== "stop") return;
    const parts = Array.isArray(message.content) ? message.content : [];
    if (!parts.length || parts.some((part: { type: string }) => part.type !== "text" && part.type !== "thinking")) return;
    if (stage.workflow !== "contract-review" && pi.getActiveTools().join() !== RESULT_TOOL) return;
    if (stage.workflow === "contract-review" && !pi.getActiveTools().includes(RESULT_TOOL)) return;
    const raw = parts
      .filter((part: { type: string }) => part.type === "text")
      .map((part: { text?: string }) => part.text ?? "")
      .join("");
    const adapted = extractAdaptedMarkdown(raw, stage);
    if (!adapted) return;
    return {
      message: {
        ...message,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: `call_${randomUUID()}`, name: RESULT_TOOL, arguments: { result: adapted } }],
      },
    };
  });

  pi.on("tool_call", (event, ctx) => {
    if (!stage?.validate || event.toolName !== RESULT_TOOL || typeof event.input.result !== "string") return;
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
    const issues = validateReportGrounding(event.input.result, resolved.sources, {
      checkChecklist: stage.checkChecklist,
      extraRecordText: resolved.extraRecordText,
    });
    if (!issues.length) return;
    rejections++;
    const summary = issues.slice(0, 6).map((issue, i) => `${i + 1}. ${issue.message}`).join("\n");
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
