import { markdownLines } from "./attorney-checklist.ts";
import { splitSentences, type Doc } from "./guards.ts";

const STATUS = String.raw`(?:unsecured|uncollaterali[sz]ed|secured|collaterali[sz]ed)`;
const DEBT = String.raw`(?:receivables?|loans?|notes?|(?:credit|revolving|term|overdraft) facilit(?:y|ies)|facility\s+(?:[A-Z][0-9]*|[0-9]+)|debt|financing|borrowings?)`;
const MODIFIER = String.raw`(?!(?:a|an|the|this|with|without|and|or|for|in|by|to|is|are|was|were|remains?|has|have|${STATUS})\b)[\p{L}\p{N}][\p{L}\p{N}'’-]*`;
const AMOUNT = String.raw`(?:\$[0-9,]+(?:\.[0-9]+)?(?:[kmb]|\s+(?:thousand|million|billion))?\s+)?`;
const INSTRUMENT = String.raw`${AMOUNT}(?:${MODIFIER}\s+){0,5}?${DEBT}\b`;
const ARTICLE = String.raw`(?:(?:the|this|a|an)\s+)?`;
const DECLARATION = new RegExp(String.raw`^${ARTICLE}(${INSTRUMENT})\s+(?:(?:is|are|was|were|remains?|remained)\s+(not\s+)?(${STATUS})\b|(?:has|have)\s+(no collateral)\b)`, "iu");
const ATTRIBUTIVE = new RegExp(String.raw`\b(?:(?<owner>[\p{L}\p{N}-]+['’]s)\s+)?(?<status>${STATUS})\s+(?<instrument>${INSTRUMENT})`, "giu");
const NOUN_PHRASE_PREFIX = /(?:^|\b(?:an?|the|this|its|their|our)\s+|\d(?:[.,]\d+)*(?:\s*(?:thousand|million|billion|[kmb]))?\s+)$/i;
const OPERATIVE_SUFFIX = /^\s*(?:[.!]?$|(?:is\s+(?:due|outstanding|payable)|has been (?:issued|funded)|matures?|bears?|remains? outstanding)\b)/i;
const INITIAL_INSTRUMENT = new RegExp(String.raw`^${ARTICLE}(${INSTRUMENT})`, "iu");
const MENTIONED_INSTRUMENT = new RegExp(String.raw`\b(?:the|this)\s+(${INSTRUMENT})`, "iu");
const RISK_HEADING = new RegExp(String.raw`^((${STATUS})\b[^:]{0,70}\b(?:risk|exposure|concentration))\s*(?::\s*(.+))?$`, "iu");
const GENERIC_RISK_HEADING = new RegExp(String.raw`^${STATUS}\s+(?:debt|financing|borrowings?)\s+(?:risk|exposure|concentration)$`, "i");

// Only attached conditions qualify a claim. Advice elsewhere in a sentence
// does not make an asserted premise hypothetical.
const UNVERIFIED = /\[VERIFY\]|\?\s*$/i;
const CONDITION = /\b(?:if|whether|unless|until|provided that|subject to|conditional on|contingent on|upon|once|except|pending|to the extent|at closing|formerly)\b/i;
const PROPOSAL = /\b(?:may|might|could|would|should|propos(?:e|ed|al)|recommend(?:ation|ed|s)?|consider|potential|options?|alternatives?|expected)\b/i;
const NEGATED_PREFIX = /\b(?:no|not|without|neither)\s+(?:(?:any|an?|the|existing|outstanding|senior)\s+)*$/i;
const DENIAL_PREFIX = /\b(?:no evidence|(?:do|does|did|has|have|had|is|are|was|were) not|(?:does|do|did|has|have|is|are|was|were)n['’]t|never|cannot)\b/i;
const NON_SUBJECT = /\b(?:no|not|none|neither|without|because|given|confirm(?:s|ed)?|verif(?:y|ies|ied)|states?|claims?|notes?|shows?|reports?|says?)\b/i;
const STATUS_BEARER = /^(?:part(?:y|ies)|lenders?|creditors?|holders?|agents?|borrowers?|persons?)\b/i;
const FACTUAL_PREMISE = /\b(?:because|given that)\s+/i;
const CLAUSE_BREAK = /;(?!\s*(?:provided|subject|if|unless|except|until)\b)\s*/i;
const DEFINITE_PREFIX = /\b(?:the|this|its|their|our)\s+$/i;
const HISTORICAL = /\b(?:was|were|remained)\s+(?:not\s+)?(?:unsecured|secured|(?:un)?collaterali[sz]ed)\b/i;
const STATUS_ALTERNATIVES = new RegExp(String.raw`\b${STATUS}\s+(?:or|and)\s+${STATUS}\b`, "i");
const LIST_PREFIX = /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+(?:(?<severityBold>\*\*|__)?(?:CRITICAL|HIGH|MEDIUM|LOW)\k<severityBold>\s+[—–:-]\s+)?)?|\d+[.)]\s+)/i;
const SOURCE_LABEL = /^(?:evidence|source|quote|citation)\s*:/i;
const FACTUAL_PROSE_LABEL = /^(?<bold>\*\*|__)(?:collateral status|fact|finding|issue|observation|risk|status)(?::\k<bold>|\k<bold>:)[ \t]+/i;

interface CollateralClaim {
  instrument: string;
  status: "secured" | "unsecured";
  historical: boolean;
  text: string;
}

function claim(instrument: string, wording: string, text: string, historical = false): CollateralClaim {
  return {
    instrument: instrument.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim(),
    status: /^(?:un|not |no )/i.test(wording) ? "unsecured" : "secured",
    historical,
    text,
  };
}

function declaration(sentence: string): CollateralClaim | undefined {
  const match = DECLARATION.exec(sentence);
  if (!match || (match[2] && /^un/i.test(match[3]))) return;
  const identifier = match[1].replace(/\b(?:notes?|loans?|borrowings?|debt|financing|receivables?|facilit(?:y|ies))\b.*$/i, "");
  if (NON_SUBJECT.test(identifier) || CONDITION.test(identifier) || PROPOSAL.test(identifier)) return;
  const tail = sentence.slice(match[0].length);
  if (CONDITION.test(tail)) return;
  // "Not secured by inventory" and "no collateral for this advance" are
  // narrower than a declaration that the entire obligation is unsecured.
  if ((match[2] || match[4]) && !/^(?:\s*$|\s*[,.!()\[—–-]|\s+(?:per|according to|and|but)\b)/i.test(tail)) return;
  return claim(match[1], match[4] ?? (match[2] ? "not " + match[3] : match[3]), match[0], HISTORICAL.test(match[0]));
}

function* phrases(sentence: string, original: boolean): Iterable<CollateralClaim> {
  for (const match of sentence.matchAll(ATTRIBUTIVE)) {
    const { owner, status, instrument } = match.groups!;
    const before = sentence.slice(0, match.index);
    // In "the buyer secured financing", secured is a verb.
    if (status.toLowerCase() === "secured" && !owner && !NOUN_PHRASE_PREFIX.test(before)) continue;
    if (STATUS_BEARER.test(instrument) || NEGATED_PREFIX.test(before) || DENIAL_PREFIX.test(before) || CONDITION.test(before)) continue;
    if (PROPOSAL.test(before) && (original || !owner && !DEFINITE_PREFIX.test(before))) continue;
    if (original) {
      const suffix = sentence.slice(match.index + match[0].length);
      if (!/^(?:(?:the|an?)\s+)?$/i.test(before) || !OPERATIVE_SUFFIX.test(suffix)) continue;
    }
    yield claim(owner ? owner + " " + instrument : instrument, status, match[0]);
  }
}

const stripPresentation = (text: string) => text.replace(/[*_`]/g, "").replace(LIST_PREFIX, "").trimStart();

function* collateralClaims(text: string, original: boolean): Iterable<CollateralClaim> {
  const line = stripPresentation(text).trimEnd();
  if (SOURCE_LABEL.test(line)) return;

  let prose = line;
  if (!original && !UNVERIFIED.test(line)) {
    const heading = RISK_HEADING.exec(line);
    if (heading) {
      const [, title, status, body = ""] = heading;
      const instrument = INITIAL_INSTRUMENT.exec(body)?.[1] ?? MENTIONED_INSTRUMENT.exec(body)?.[1];
      const genericTitle = GENERIC_RISK_HEADING.test(title);
      if (genericTitle) prose = body;
      if (instrument && (genericTitle || ![...phrases(title, false)].length) && !CONDITION.test(body)) {
        yield claim(instrument, status, title);
      }
    }
  }

  // Normalize the matched prefix the same way as the line, including list markers.
  // Only the leading declaration treats a descriptive bold report label as presentation.
  const label = original ? undefined : FACTUAL_PROSE_LABEL.exec(text.trimStart().replace(LIST_PREFIX, ""));
  const labelPrefix = label ? stripPresentation(text.slice(0, text.length - label.input.length + label[0].length)) : undefined;

  for (const sentence of splitSentences(prose, true)) {
    if (UNVERIFIED.test(sentence) || STATUS_ALTERNATIVES.test(sentence)) continue;
    const clauses = original ? [sentence] : sentence.split(CLAUSE_BREAK);
    for (const part of clauses) {
      const clause = part.trim();
      const statement = labelPrefix && prose.startsWith(sentence) && clause.startsWith(labelPrefix)
        ? clause.slice(labelPrefix.length)
        : clause;
      const direct = declaration(statement);
      if (direct) yield direct;
      // Advice can contain an asserted premise, but an embedded question or
      // denial is never a new stand-alone declaration.
      const connective = !original && FACTUAL_PREMISE.exec(clause);
      if (connective && !direct) {
        const lead = clause.slice(0, connective.index);
        if (!CONDITION.test(lead) && !DENIAL_PREFIX.test(lead)) {
          const premise = declaration(clause.slice(connective.index + connective[0].length));
          if (premise) yield premise;
        }
      }
      yield* phrases(clause, original);
    }
  }
}

export function buildCollateralStatusCheck(sources: readonly Doc[]) {
  const indexed = new Map<Doc, CollateralClaim[]>();
  return (line: string, citedSources: readonly Doc[] = []) => {
    const asserted = [...collateralClaims(line, false)];
    if (!asserted.length) return [];
    const readClaims = (source: Doc) => {
      let claims = indexed.get(source);
      if (!claims) {
        claims = markdownLines(source.text)
          .filter(({ level, fenced, inContext }) => level === undefined && !fenced && !inContext)
          .flatMap(({ line }) => [...collateralClaims(line, true)]);
        indexed.set(source, claims);
      }
      return claims;
    };
    const recorded = sources.flatMap(readClaims);
    const cited = citedSources.length ? citedSources.flatMap(readClaims) : recorded;
    return asserted.filter(assertion => {
      const sameObligation = (item: CollateralClaim) =>
        item.instrument === assertion.instrument && item.historical === assertion.historical;
      return !cited.some(item => sameObligation(item) && item.status === assertion.status) ||
        recorded.some(item => sameObligation(item) && item.status !== assertion.status);
    });
  };
}
