import { markdownLines } from "./attorney-checklist.ts";
import { locateVerbatimQuote, quoteWords, splitSentences, type Doc } from "./guards.ts";
import { termMismatch } from "./quantities.ts";

const LABEL = /(?<![\p{L}\p{N}-])(?:(?<modifier>disclosure|amended(?:\s+and\s+restated)?|restated|supplemental|revised)\s+)?(?<kind>sections?|sec\.?|articles?|clauses?|schedules?|exhibits?|annex(?:es)?|appendix|appendices|§)(?:(?<=§)\s*|\s+)(?<id>\d+(?:\.\d+)*(?:[A-Z](?![a-z]))?(?:\([a-z0-9]+\))*|[A-Z]{1,8}(?:[-.]\d+(?:\.\d+)*)?)(?![\p{L}\p{N}]|\.\d|\([a-z0-9]+\))/giu;
const BARE_HEADING = /^(\d+(?:\.\d+)+(?:\([a-z0-9]+\))*)\.?\s+(?=[\p{Lu}])/u;
const QUALIFIER = /\b(?:except(?:ing)?(?:\s+(?:that|for))?|unless|(?:but\s+)?only\s+(?:if|when|while)|other\s+than|subject\s+to|exclud(?:ing|es?|ed)|save\s+for|provided(?:,\s*however,|\s+always)?\s+that)\b/i;
const DRAFT_QUALIFIER = new RegExp(
  String.raw`(?:^|[,;(]\s*)(?<carved>with\s+[^,;().]+?\bcarved\s+out|[^,;().]+?\b(?:is|are)\s+carved\s+out)\b|` +
  QUALIFIER.source +
  String.raw`|\b(?:outside(?:\s+of)?|conditional\s+on|apart\s+from|aside\s+from|this\s+does\s+not\s+apply\s+to|exceptions?|carve-?outs?|carv(?:e|ed|ing)\s+out|subject\s+only\s+to)\b`,
  "i",
);
const CONTINUED_QUALIFIER = /^(?:[\s*_'"`“>]+|(?:[-+]\s+|\(?[a-z0-9]+[.)]\s+))*(?:(?:however|nevertheless)[,\s]+)?/i;
const OPERATIVE_SUBJECT = /,\s+(?!(?:and|or|which|where|unless|except)\b)(?:[\p{L}\p{N}'’()-]+\s+)+(?:shall|must|may|will|is|are|has|have|remains?)\b/iu;
const TITLE_SENTENCE = /[.!?]["”')\]]?$|^(?:appl(?:y|ies)|requires?|provides?|states?|governs?|refers?)\b/i;
const OPERATIVE_MODAL = /\b(?:shall|must|may|will)\s+\p{Ll}/u;
const COORDINATED_ID = /^(?:(?:\s*,\s*|\s+)(?:(?:and|or|through|to)\s+)?|\s*[–—-]\s*)(?:\d+(?:[.(]|\b)|[A-Z]\b)/;
const COORDINATED_SUBCLAUSE = /^(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|through|to)\s+|\s*[–—-]\s*)\([a-z0-9]+\)/i;
const CATEGORICAL = /(?<![\p{L}\p{N}-])(?:sole(?:ly)?|exclusiv(?:e|ely|ity)|unlimit(?:ed|edly)|uncondition(?:al|ally)|uncapped|absolute(?:ly)?|entirely|without\s+(?:any\s+)?limit(?:ation)?|in\s+all\s+circumstances)(?![\p{L}\p{N}-])/iu;
const ABSENCE = /\b(?:no|not|none|never|neither|nor|without|absen(?:t|ce)|missing|silent|omits?|omitted|omission|unavailable|unattached|unspecified|fails?\s+to|lacks?|doesn['’]t|don['’]t|isn['’]t|aren['’]t|wasn['’]t)\b/i;
const NON_FACTUAL = /\b(?:recommend(?:s|ed|ation)?|propos(?:e|es|ed|al)|suggest(?:s|ed|ion)?|should|consider\s+(?:adding|amending|requiring))\b/i;
const REFERENCE_ONLY = /^\s*(?:[-*+]\s*)?(?:source|evidence|citation|references?)\s*:/i;

type Kind = "attachment" | "article" | "section" | "clause";

interface Reference {
  kind: Kind;
  key: string;
  id: string;
  modifier: string;
  label: string;
  start: number;
  end: number;
}

interface Heading extends Reference {
  level?: number;
  parent?: Heading;
  passages: Passage[];
}

interface Passage {
  text: string;
  words: string[];
  ruleWords: string[];
  qualifierWords: string[];
  negativeRule: boolean;
}

const RANK: Record<Kind, number> = { attachment: 0, article: 1, section: 2, clause: 3 };
const STOP = new Set(
  "a an and as at be been being by can could does for from had has have in into is it its may must of on or per shall that the their them these they this those to under was were which will with would according states provides says specifies require requires pursuant via".split(" "),
);

function references(text: string): Reference[] {
  return [...text.matchAll(LABEL)].flatMap(match => {
    const { modifier = "", kind: rawKind, id } = match.groups!;
    const keyword = rawKind.toLowerCase();
    const kind: Kind = /^art/.test(keyword) ? "article"
      : /^clause/.test(keyword) ? "clause"
        : /^(?:sec|§)/.test(keyword) ? "section" : "attachment";
    // Uppercase letter IDs and Roman numerals distinguish citations from ordinary prose.
    if (/^[a-z]/i.test(id) && (kind === "attachment" ? id !== id.toUpperCase() : !/^[IVXLCDM]+$/.test(id))) {
      return [];
    }
    const type = kind === "attachment" ? keyword.replace(/^(annex)(?:es)$|^(exhibit|schedule)s$/, "$1$2")
      .replace(/^appendices$/, "appendix") : kind;
    return [{
      kind,
      key: `${type}:${id.toLowerCase()}`,
      id: id.toLowerCase(),
      modifier: modifier.toLowerCase().replace(/\s+/g, " "),
      label: match[0].trim(),
      start: match.index,
      end: match.index + match[0].length,
    }];
  });
}

function headingAt(line: string, level: number | undefined, allowBare = true): { ref: Reference; title: string } | undefined {
  if (level === undefined && /^\s*(?:[-+*]\s|\d+[.)]\s|>)/.test(line)) return;
  const bold = /^(\*\*|__)(?:(?!\1).)+\1$/.test(line.trim());
  const clean = line.trim().replace(/\*\*|__|`/g, "").replace(/\s+#+$/, "");
  const explicit = references(clean)[0];
  const bare = allowBare ? BARE_HEADING.exec(clean) : null;
  const ref = explicit?.start === 0 ? explicit
    : bare && (level !== undefined || bold || !/^\s/.test(line)) ? {
      kind: "section" as const, key: `section:${bare[1].toLowerCase()}`, id: bare[1].toLowerCase(),
      modifier: "", label: `Section ${bare[1]}`, start: 0, end: bare[1].length,
    } : undefined;
  if (!ref) return;
  const tail = clean.slice(ref.end);
  const title = tail.replace(/^[\s.:—–-]+/, "");
  // Plain text needs the shape of a standalone heading. Bold around just the reference is insufficient.
  if (level === undefined && title && (title.startsWith("(") || TITLE_SENTENCE.test(title) || OPERATIVE_MODAL.test(title) ||
    (!bold && (!/^(?:[.-]\s|\s*[—–:]\s*|\s+\p{Lu})/u.test(tail) || title.split(/\s+/).length > 16)))) return;
  return { ref, title };
}

function containsSubsection(parent: Reference, child: Reference): boolean {
  return (parent.kind === "section" || parent.kind === "clause") &&
    (child.id.startsWith(parent.id + ".") || child.id.startsWith(parent.id + "("));
}

function words(text: string): string[] {
  return quoteWords(text.toLowerCase())
    .filter(word => word.length > 1 && !STOP.has(word))
    .map(word => word.length > 4
      ? word.replace(/(?:ies|s)$/, suffix => suffix === "ies" ? "y" : "")
        .replace(/(?<=^[a-z]{4,})(?:ing|ed|(?<!e)e)$/, "")
      : word);
}

function leadingQualifierSeparator(text: string): number {
  // List commas precede more exception terms. Prefer the boundary before the operative subject and verb.
  const operative = text.search(OPERATIVE_SUBJECT);
  return operative >= 0 ? operative : text.indexOf(",");
}

function passage(text: string, qualifierPattern = QUALIFIER): Passage {
  const exception = qualifierPattern.exec(text);
  // A leading exception qualifies the rule that follows it. A trailing exception qualifies the preceding rule.
  const before = exception ? text.slice(0, exception.index).trim() : "";
  const after = exception ? text.slice(exception.index + exception[0].length).trim() : "";
  const separator = exception && /^\W*$/u.test(before) ? leadingQualifierSeparator(after) : -1;
  const leading = separator >= 0;
  const rule = !exception ? text : leading ? after.slice(separator + 1) : before;
  const qualifier = !exception ? undefined : leading ? after.slice(0, separator) : after;
  const ruleWords = words(rule.replace(CATEGORICAL, ""));
  const qualifierWords = words(`${exception?.groups?.carved ?? ""} ${qualifier ?? ""}`)
    .filter(word => !ruleWords.includes(word));
  return { text, words: words(text), ruleWords, qualifierWords, negativeRule: ABSENCE.test(rule.replace(CATEGORICAL, "")) };
}

function sourceClauses(text: string): string[] {
  return splitSentences(text, true).flatMap(sentence => {
    // Keep a semicolon introducing an exception with its operative rule. A semicolon
    // followed by an independent rule, or a comma joining two explicit subjects, ends it.
    const unquoted = sentence.replace(/"[^"]+"|“[^”]+”/g, quote => " ".repeat(quote.length));
    const breaks = unquoted.matchAll(/;|,\s+(?:and|but)\s+(?=(?:the\s+)?[\p{L}-]+(?:\s+[\p{L}-]+){0,3}\s+(?:shall|must|may|will|(?:is|are)\b))/giu);
    let start = 0;
    const clauses: string[] = [];
    for (const boundary of breaks) {
      const next = boundary.index + boundary[0].length;
      if (QUALIFIER.exec(sentence.slice(next).replace(CONTINUED_QUALIFIER, ""))?.index === 0) continue;
      clauses.push(sentence.slice(start, boundary.index).trim());
      start = next;
    }
    clauses.push(sentence.slice(start).trim());
    return clauses.filter(Boolean);
  });
}

function indexDocument(doc: Doc) {
  const headings: Heading[] = [];
  const stack: Heading[] = [];
  const passages: Passage[] = [];
  let paragraph: string[] = [];

  const flush = () => {
    let previous: string | undefined;
    const clauses: string[] = [];
    for (const sentence of sourceClauses(paragraph.join(" "))) {
      const start = sentence.replace(CONTINUED_QUALIFIER, "");
      if (previous && QUALIFIER.exec(start)?.index === 0 && !QUALIFIER.test(previous)) {
        previous = `${previous} ${start}`;
        clauses[clauses.length - 1] = previous;
      } else {
        previous = sentence;
        clauses.push(sentence);
      }
    }
    for (const clause of clauses) {
      const entry = passage(clause);
      passages.push(entry);
      for (const heading of stack) heading.passages.push(entry);
    }
    paragraph = [];
  };

  for (const { line, level, title, fenced } of markdownLines(doc.text)) {
    if (fenced || !line.trim()) {
      flush();
      continue;
    }
    const parsed = headingAt(level === undefined ? line : title, level);
    if (parsed || level !== undefined) {
      flush();
      while (stack.length) {
        const current = stack.at(-1)!;
        const child = parsed && containsSubsection(current, parsed.ref);
        const closesMarkdown = level !== undefined &&
          (current.level === undefined || (level <= current.level && !child));
        const closesStructure = parsed && !child && RANK[current.kind] >= RANK[parsed.ref.kind];
        if (!closesMarkdown && !closesStructure) break;
        stack.pop();
      }
      if (parsed) {
        const heading: Heading = { ...parsed.ref, level, parent: stack.at(-1), passages: [] };
        headings.push(heading);
        stack.push(heading);
        if (parsed.title) {
          paragraph.push(parsed.title);
          flush();
        }
      }
      continue;
    }

    const item = /^\s*(?:[-+*]\s|(?:\(?[\da-z]+[.)])\s|\*\*|__)/.test(line);
    const plain = line.trim().replace(/^(?:[-+*]\s+|\(?[\da-z]+[.)]\s+)/, "").replace(/\*\*|__/g, "");
    if (item && QUALIFIER.exec(plain)?.index !== 0) flush();
    paragraph.push(plain);
  }
  flush();
  return { doc, headings, passages };
}

function matchingHeadings(ref: Reference, headings: readonly Heading[]): Heading[] {
  const matches = headings.filter(heading => heading.key === ref.key ||
    (ref.kind === "clause" && heading.kind === "section" && heading.id === ref.id));
  const exact = matches.filter(heading => heading.modifier === ref.modifier);
  if (exact.length || !ref.modifier) return exact.length ? exact : matches;
  return [];
}

function overlap(needles: readonly string[], haystack: readonly string[]): number {
  const available = new Set(haystack);
  return new Set(needles.filter(word => available.has(word))).size;
}

function hasPhrase(needles: readonly string[], haystack: readonly string[]): boolean {
  return needles.some((word, index) => index + 3 < needles.length && haystack.some((other, start) =>
    other === word && needles[index + 1] === haystack[start + 1] &&
    needles[index + 2] === haystack[start + 2] && needles[index + 3] === haystack[start + 3]));
}

function strongMatch(claim: readonly string[], source: readonly string[]): boolean {
  const common = overlap(claim, source);
  return common >= 3 && (
    common >= 0.8 * new Set(claim).size || (common >= 4 && hasPhrase(claim, source))
  );
}

function hasAncestor(heading: Heading, ancestor: Heading): boolean {
  for (let parent = heading.parent; parent; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
}

function displayHeading(heading: Heading, headings: readonly Heading[]): string {
  if (!heading.parent || headings.filter(candidate => candidate.key === heading.key).length < 2) return heading.label;
  return `${heading.label} in ${displayHeading(heading.parent, headings)}`;
}

function siblingBranches(a: Heading, b: Heading): boolean {
  const ancestors = (heading: Heading): Heading[] => {
    const chain = [heading];
    for (let parent = heading.parent; parent; parent = parent.parent) chain.push(parent);
    return chain.reverse();
  };
  const left = ancestors(a);
  const right = ancestors(b);
  const index = left.findIndex((heading, i) => heading !== right[i]);
  return index >= 0 && index < right.length && left[index].kind === right[index].kind;
}

export function buildClausePrecisionIndex(docs: readonly Doc[]) {
  const indexed = docs.map(indexDocument);
  const seen = new Set<string>();
  const inScope = (docs: readonly Doc[]) => docs.length ? indexed.filter(entry => docs.includes(entry.doc)) : indexed;
  const resolve = (ref: Reference, docs: readonly Doc[]) => inScope(docs).flatMap(entry =>
    matchingHeadings(ref, entry.headings).map(heading => ({ entry, heading })));
  return {
    headingReference(title: string, level: number) {
      return headingAt(title, level, false)?.ref;
    },

    silenceScope(plain: string, citedDocs: readonly Doc[], inherited?: Reference): Doc[] | undefined {
      const silence = /^(?:\s+(?:in|of)\s+(?:(?![.!?](?:\s|$)|[;:]).){1,100}?)?\s+(?:(?:is|are|remains?)\s+silent|(?:does|do)\s+not|fails?\s+to)\b/i;
      const ref = references(plain).find(reference => silence.test(plain.slice(reference.end))) ??
        (/\bthis\s+(?:section|article|clause|exhibit|schedule)\b/i.test(plain) ? inherited : undefined);
      if (!ref) return;
      const candidates = resolve(ref, citedDocs);
      if (!candidates.length) return;
      // Multiple indexed provisions with the same identifier leave the scope ambiguous.
      if (candidates.length > 1) return [];
      const [{ entry, heading }] = candidates;
      return [{ name: `${entry.doc.name} (${heading.label})`, text: heading.passages.map(candidate => candidate.text).join("\n") }];
    },

    check(unit: string, findCitedDocs: (sentence: string) => readonly Doc[], inherited?: Reference) {
      const clean = unit.replace(/\*\*|__|`/g, "");
      if (REFERENCE_ONLY.test(clean)) return [];
      const issues: { kind: "attribution" | "abstention"; message: string }[] = [];

      const sentences = splitSentences(clean, true);
      for (const [index, sentence] of sentences.entries()) {
        if (NON_FACTUAL.test(sentence) || REFERENCE_ONLY.test(sentence)) continue;
        const citedDocs = findCitedDocs(sentence);
        if (citedDocs.length > 1) continue;
        const docsInScope = inScope(citedDocs);
        const absolute = CATEGORICAL.exec(sentence);
        if (ABSENCE.test(absolute ? sentence.replace(absolute[0], "") : sentence)) continue;

        // Quoted wording is evidence to compare, not a second citation.
        const outsideQuotes = sentence.replace(/"[^"]+"|“[^”]+”/g, quote => " ".repeat(quote.length));
        const refs = references(outsideQuotes);
        const distinct = refs.filter((ref, i) => refs.findIndex(r => r.key === ref.key && r.modifier === ref.modifier) === i);
        const coordinated = refs.some(ref => {
          const tail = outsideQuotes.slice(ref.end);
          return COORDINATED_ID.test(tail) || COORDINATED_SUBCLAUSE.test(tail);
        });
        if (distinct.length > 2 || coordinated) continue;
        const linked = distinct.length === 2 &&
          /^(?:\s+(?:of|in)\s+|\s*,\s*)$/i.test(outsideQuotes.slice(distinct[0].end, distinct[1].start));
        if (distinct.length === 2 && !linked) continue;
        const ref = distinct[0] ?? inherited;
        let matches = ref ? resolve(ref, citedDocs) : [];
        if (linked) {
          const prescribed = resolve(distinct[1], citedDocs);
          matches = matches.flatMap(left => prescribed.flatMap(right => {
            if (left.entry !== right.entry) return [];
            if (hasAncestor(left.heading, right.heading)) return [left];
            return hasAncestor(right.heading, left.heading) ? [right] : [];
          }));
        }
        const match = matches.length === 1 ? matches[0] : undefined;
        if (ref && !match) continue;

        const prose = refs.reduceRight((text, citation) =>
          text.slice(0, citation.start) + " " + text.slice(citation.end), sentence);
        const claimText = prose.replace(/\b[\w./-]+\.(?:md|markdown|pdf|txt|docx?)\b/gi, "");
        const claim = words(claimText);
        const quotes = [...sentence.matchAll(/"([^"]+)"|“([^”]+)”/g)]
          .map(result => result[1] ?? result[2]).filter(quote => words(quote).length >= 3);

        if (match) {
          const { entry, heading } = match;
          const overlapsQuote = (candidate: Passage) => quotes.some(quote => locateVerbatimQuote(candidate.text, quote));
          // A blank line is a hard break to the quantity reader, so no period or rate reads across two
          // cited passages ("by day twelve" + "months of storage" is not "twelve months"). Keep it blank.
          const citedText = heading.passages.map(candidate => candidate.text).join("\n\n");
          const citedMismatch = termMismatch(claimText, citedText);
          const claimSize = new Set(claim).size;
          const citedOverlap = citedMismatch === "missing" ? 0 : heading.passages.reduce((best, candidate) =>
            Math.max(best, overlap(claim, candidate.words)), 0);
          const supportedHere = citedMismatch !== "missing" && (citedOverlap >= Math.max(2, 0.6 * claimSize) ||
            heading.passages.some(candidate => overlapsQuote(candidate) || strongMatch(claim, candidate.words)));
          if (!supportedHere) {
            const supportsClaim = (source: Passage) => {
              if (source.negativeRule) return false;
              const common = overlap(claim, source.words);
              const quoted = overlapsQuote(source);
              const matchesWording = quoted || strongMatch(claim, source.words) ||
                (citedMismatch === "missing" && common >= Math.max(2, 0.5 * claimSize));
              const score = quoted ? claimSize + 1 : common;
              return matchesWording && score > citedOverlap && !termMismatch(claimText, source.text);
            };
            const other = entry.headings.find(candidate => candidate.kind === heading.kind &&
              siblingBranches(heading, candidate) && candidate.passages.some(supportsClaim));
            if (other) {
              const citedLabel = displayHeading(heading, entry.headings);
              const sourceLabel = displayHeading(other, entry.headings);
              const message = `Structural attribution mismatch: ${citedLabel} in \`${entry.doc.name}\` does not support the wording attributed to it. Closely matching text appears under ${sourceLabel}. Check the original provision and cite the correct heading.`;
              if (!seen.has(message)) issues.push({ kind: "attribution", message });
              seen.add(message);
              continue;
            }
          }
        }

        if (!absolute) continue;
        const draftPassage = passage(claimText, DRAFT_QUALIFIER);
        const relevant = (match?.heading.passages ?? docsInScope.flatMap(entry => entry.passages))
          .filter(candidate => !candidate.negativeRule && strongMatch(draftPassage.ruleWords, candidate.ruleWords));
        if (!relevant.length || relevant.some(candidate => !candidate.qualifierWords.length)) continue;
        const restatement = draftPassage.qualifierWords;
        for (const adjacent of [sentences[index + 1], sentences[index - 1]]) {
          const fragment = adjacent?.replace(CONTINUED_QUALIFIER, "") ?? "";
          const qualifier = DRAFT_QUALIFIER.exec(fragment);
          if (qualifier?.index !== 0) continue;
          const qualified = `${qualifier.groups?.carved ?? ""} ${fragment.slice(qualifier[0].length)}`;
          if (!OPERATIVE_SUBJECT.test(qualified)) restatement.push(...words(qualified));
        }
        const preservesException = relevant.some(candidate => overlap(candidate.qualifierWords, restatement) > 0);
        if (preservesException) continue;
        const source = match?.entry ?? docsInScope.find(entry => entry.passages.includes(relevant[0]))!;
        const heading = match?.heading ?? source.headings.findLast(candidate => candidate.passages.includes(relevant[0]));
        const location = `${heading?.label ?? "the matching clause"} in \`${source.doc.name}\``;
        const message = `Omitted qualification: the draft uses “${absolute[0]}” without the express exception or condition in ${location}. Preserve its scope when stating the rule.`;
        if (!seen.has(message)) issues.push({ kind: "abstention", message });
        seen.add(message);
      }
      return issues;
    },
  };
}
