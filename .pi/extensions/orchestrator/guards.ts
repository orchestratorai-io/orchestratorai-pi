/**
 * Report guards: the calibrated rubrics run over a workflow's finished output.
 *
 * A guard is deterministic code around the decision model. The code splits the
 * report (or the source folder) into items - a checkable statement, a checklist
 * finding, a document, a signal, a coaching note - asks Clef the rubric's
 * questions about each item, and combines the routed decisions: the most severe
 * one wins. No chat model reads, copies or summarises the text along the way,
 * which is what made the first, prompt-only attempts unreliable on a local model.
 *
 * Kept free of the Pi extension API so the case runner and tests can load it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { runRubric, type DecisionClient, type Rubric, type RubricResult } from "./decisions/index.ts";
import { attorneyChecklist, CHECKLIST_VERSION, markdownLines, type ChecklistItem } from "./attorney-checklist.ts";
import { termMismatch, type TermMismatch } from "./quantities.ts";
import { PINNED_SOURCE_MAX_FILE_BYTES } from "./follow-up-sources.ts";

export type Decision = "pass" | "review" | "block";
export const GUARDS = ["citations", "severity", "privilege", "signals", "coaching"] as const;
export type GuardName = (typeof GUARDS)[number];
type ReportGuardName = GuardName | "checklist-evidence";

const RANK: Record<Decision, number> = { pass: 0, review: 1, block: 2 };
const worst = (ds: Decision[]): Decision => ds.reduce<Decision>((a, d) => (RANK[d] > RANK[a] ? d : a), "pass");

export interface Doc { name: string; text: string; sha256?: string }
export interface ItemResult { item: string; decision: Decision; reason: string; result?: RubricResult; error?: string }
export interface GuardResult { guard: ReportGuardName; rubric: string; decision: Decision; reason: string; items: ItemResult[] }

// ------------------------------------------------------------------ text helpers

const TEXT_EXT = /\.(md|markdown|txt|text)$/i;
const recordDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const notRegularFile = (name: string) => new Error(`Record document '${name}' is a symbolic link or not a regular file`);
const unreadable = (name: string, cause: unknown) => {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  // Only the record-relative name and the error code: the raw Node message carries the absolute host path.
  return new Error(`Record document '${name}' could not be read${typeof code === "string" ? ` (${code})` : ""}`);
};

/** A rejected record document: only the record-relative name and a fixed reason, never a host path. */
const rejected = (name: string, reason: string) => new Error(`Record document '${name}' could not be read (${reason})`);

/** Read at most `max + 1` bytes from `fd`, retrying on EINTR, so a file that grows after fstat still cannot read unbounded bytes. */
function readBounded(fd: number, size: number, max: number, name: string): Buffer {
  if (size > max) throw rejected(name, `larger than ${max} bytes`);
  const buffer = Buffer.alloc(Math.min(size, max) + 1);
  let count = 0;
  while (count < buffer.length) {
    let n: number;
    try {
      n = fs.readSync(fd, buffer, count, buffer.length - count, count);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EINTR") continue;
      throw unreadable(name, cause);
    }
    if (n === 0) break;
    count += n;
  }
  if (count > max) throw rejected(name, `larger than ${max} bytes`);
  if (count !== size) throw rejected(name, "changed while being read");
  return buffer.subarray(0, count);
}

const inside = (root: string, full: string) => {
  const rel = path.relative(root, full);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Read files and folders recursively as UTF-8 documents with names relative to baseDir.
 * A symbolic link or special file anywhere in the record fails closed instead of being followed,
 * so text outside the selected matter folder can never ground a report. Every path component from
 * the workspace root (or, for a selection outside it, from the selected path) down to each document is
 * checked with lstat, documents open with O_NOFOLLOW, and each canonical path must stay inside the
 * canonical root, so neither ".." nor a linked ancestor folder can reach outside text. Errors name only
 * the record-relative path, never an absolute host path. Each document is read through a bounded
 * descriptor read capped at `maxBytes` (the pinned-source per-file limit by default), must contain no
 * NUL byte (NUL is the cross-document RECORD_BREAK barrier) and must decode as strict UTF-8.
 */
export function loadDocs(paths: string[], baseDir: string, maxFiles = 200, maxBytes = PINNED_SOURCE_MAX_FILE_BYTES): Doc[] {
  const out: Doc[] = [];
  const seen = new Set<string>();
  const base = path.resolve(baseDir);
  const display = (full: string) => (inside(base, full) ? path.relative(base, full) : "") || path.basename(full);
  const lstat = (full: string) => {
    try {
      return fs.lstatSync(full, { throwIfNoEntry: false });
    } catch (cause) {
      throw unreadable(display(full), cause);
    }
  };
  const canonical = (full: string) => {
    try {
      return fs.realpathSync.native(full);
    } catch (cause) {
      throw unreadable(display(full), cause);
    }
  };
  /** The canonical path of `full`, after rejecting a symbolic link at any component below `root`. */
  const checkedCanonical = (root: string, canonicalRoot: string, full: string) => {
    let at = root;
    for (const part of path.relative(root, full).split(path.sep).filter(Boolean)) {
      at = path.join(at, part);
      const stat = lstat(at);
      if (!stat) throw new Error(`record path not found: ${display(full)}`);
      if (stat.isSymbolicLink()) throw notRegularFile(display(at));
    }
    const resolved = canonical(full);
    if (!inside(canonicalRoot, resolved)) {
      throw notRegularFile(display(full));
    }
    return resolved;
  };
  const add = (full: string, root: string, canonicalRoot: string) => {
    if (out.length >= maxFiles || seen.has(full)) return;
    seen.add(full);
    const name = display(full);
    checkedCanonical(root, canonicalRoot, full);
    const before = lstat(full);
    if (!before || !before.isFile()) throw notRegularFile(name);
    let bytes: Buffer;
    let fd: number;
    try {
      fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ELOOP") throw notRegularFile(name);
      throw unreadable(name, cause);
    }
    try {
      let opened: fs.Stats;
      try {
        opened = fs.fstatSync(fd);
      } catch (cause) {
        throw unreadable(name, cause);
      }
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw notRegularFile(name);
      bytes = readBounded(fd, opened.size, maxBytes, name);
    } finally {
      fs.closeSync(fd);
    }
    if (bytes.includes(0)) throw rejected(name, "contains a NUL byte");
    let text: string;
    try {
      text = recordDecoder.decode(bytes);
    } catch (cause) {
      throw new Error(`Record document '${name}' is not valid UTF-8`, { cause });
    }
    out.push({ name, text });
  };
  const walk = (full: string, root: string, canonicalRoot: string) => {
    checkedCanonical(root, canonicalRoot, full);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(full, { withFileTypes: true });
    } catch (cause) {
      throw unreadable(display(full), cause);
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".")) continue;
      if (/^readme\.(md|markdown|txt)$/i.test(e.name)) continue; // describes the folder; not one of its documents
      const child = path.join(full, e.name);
      if (e.isSymbolicLink()) throw notRegularFile(display(child));
      if (e.isDirectory()) walk(child, root, canonicalRoot);
      else if (TEXT_EXT.test(e.name)) add(child, root, canonicalRoot);
    }
  };
  for (const p of paths) {
    if (!p || !p.trim()) continue;
    const full = path.resolve(base, p.trim());
    if (!path.isAbsolute(p.trim()) && !inside(base, full)) throw new Error(`Record path '${p.trim()}' is outside the workspace`);
    // Inside the workspace, every component below the workspace root is checked; an absolute selection
    // outside it is anchored at the selected path itself, which must not be a link.
    const root = inside(base, full) ? base : full;
    const top = lstat(full);
    if (!top) throw new Error(`record path not found: ${display(full)}`);
    if (top.isSymbolicLink()) throw notRegularFile(display(full));
    const canonicalRoot = canonical(root);
    if (top.isDirectory()) walk(full, root, canonicalRoot);
    else add(full, root, canonicalRoot);
  }
  return out;
}

const WORD = /[\p{L}\p{N}]/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;
const HYPHEN = /[-‐‑]/u;
const APOSTROPHE = /['’]/u;
const NUMBER_SEPARATOR = /[.,/]/u;
const SIGN = /[-+‐‑‒–−﹣－＋]/u;
const CURRENCY = /\p{Sc}/u;
const test = (pattern: RegExp, ch: string | undefined) => ch !== undefined && pattern.test(ch);

/** Whether a number starts at `at`: a digit, after any currency symbols and one leading decimal point. */
function numberStarts(text: string, at: number): boolean {
  while (test(CURRENCY, text[at])) at++;
  if (text[at] === ".") at++;
  return test(DIGIT, text[at]);
}

/** Whether a leading decimal point sits at `at`: a "." directly before a digit (".5%", not "sentence.$10M"). */
const decimalPointAt = (text: string, at: number) => text[at] === "." && test(DIGIT, text[at + 1]);

/** Whether an amount ends just before `at`: a digit, then any unit letters, percent or currency signs ("10", "$10M", "10%", "10€"). */
function amountEndsBefore(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (test(LETTER, text[i]) || test(CURRENCY, text[i]) || text[i] === "%")) i--;
  return test(DIGIT, text[i]);
}

/**
 * Whether the sign at `at` is the dash of an unspaced range between two amounts ("$10M-$20M",
 * "$10-$20", "10%-20%", "3–5%"): the range is one word, so neither half nor a "-$20M" slice of
 * it is whole, and a positive range cannot verify a negative amount.
 */
const rangeDashAt = (text: string, at: number) => test(SIGN, text[at]) && amountEndsBefore(text, at) && numberStarts(text, at + 1);

/**
 * Whether a number cut at `at` loses its unary sign or leading decimal point: the character
 * before it, past any currency symbols, is a sign ("-5%", "−$10M", "+5%"), or the number is
 * cut just after its leading decimal point (".5%"). A spaced sign ("- 5%") is a bullet or
 * operator, and a full stop before a currency symbol ("sentence.$10M") ends a sentence.
 */
function dropsNumberPrefix(text: string, at: number): boolean {
  if (!numberStarts(text, at)) return false;
  if (decimalPointAt(text, at - 1)) return true;
  let before = at - 1;
  while (test(CURRENCY, text[before])) before--;
  return test(SIGN, text[before]);
}

/**
 * Whether `joiner` holds `left` and `right` together as one word: a hyphen between letters or
 * digits ("non-exclusive", "2026-01-15"), an apostrophe between letters ("can't", "Company’s"),
 * or a separator or sign between digits ("18.5", "1,000,000", "01/15", "3–5", "3−5").
 */
function joins(left: string | undefined, joiner: string | undefined, right: string | undefined): boolean {
  if (test(HYPHEN, joiner)) return test(WORD, left) && test(WORD, right);
  if (test(APOSTROPHE, joiner)) return test(LETTER, left) && test(LETTER, right);
  if (test(NUMBER_SEPARATOR, joiner) || test(SIGN, joiner)) return test(DIGIT, left) && test(DIGIT, right);
  return false;
}

/**
 * Whether the quotation edge at `edge` runs on into the source character at `outside`
 * (`outside` is `edge - 1` at the start, `edge + 1` at the end): the edge sits inside a longer
 * word, number, contraction or compound rather than on its boundary. A quotation that begins or
 * ends on a dangling joiner ("-exclusive", ".5%", ",000") continues the word it was cut from.
 */
function continuesWord(text: string, edge: number, outside: number): boolean {
  const step = outside - edge;
  const inner = text[edge], outer = text[outside];
  // A number's sign and leading decimal point belong to it: "5%" is not whole inside "-5%" or
  // ".5%", nor "$10M" inside "-$10M"; a quotation ending "rate of -" or "at $" cuts the number off.
  if (step < 0 ? dropsNumberPrefix(text, edge) : (test(SIGN, inner) || test(CURRENCY, inner)) && numberStarts(text, outside) || decimalPointAt(text, edge)) return true;
  // An unspaced range is one word: "$10M" and "$20M" are not whole inside "$10M-$20M", nor "-$20M".
  if (rangeDashAt(text, edge) || rangeDashAt(text, outside)) return true;
  if (test(WORD, inner) && test(WORD, outer)) return true;
  if (test(WORD, inner) && joins(inner, outer, text[outside + step])) return true;
  return joins(outer, inner, text[edge - step]);
}

/** Check the edges of an already-matched substring against the source's whole-word rules. */
export function hasVerbatimQuoteBoundaries(source: string, start: number, end: number): boolean {
  return !continuesWord(source, start, start - 1) && !continuesWord(source, end - 1, end);
}

/**
 * The first exact occurrence of a proposed quotation in one source, at or after `fromIndex`,
 * that starts and ends on whole words. No whitespace or Unicode folding. Hyphenated compounds,
 * formatted numbers and contractions are whole words, so "exclusive licence" is not found in
 * "non-exclusive licence", "reasonably withheld" in "unreasonably withheld", "5% per annum" in
 * "18.5% per annum", ".5% per annum" or "-5% per annum", "$10M" in "-$10M", nor "that Buyer
 * can" in "that Buyer can't".
 */
export function locateVerbatimQuote(source: string, quote: string, fromIndex = 0): { start: number; end: number } | undefined {
  if (!quote.trim()) return;
  for (let start = source.indexOf(quote, fromIndex); start >= 0; start = source.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    if (hasVerbatimQuoteBoundaries(source, start, end)) return { start, end };
  }
}

/**
 * The words a quotation carries, on the same boundaries `locateVerbatimQuote` matches:
 * "$1,000,000", "2026-01-15" and "change-of-control" are one word each, "Company's consent" two.
 */
export const quoteWords = (quote: string) =>
  quote.match(/[\p{L}\p{N}]+(?:(?:[-‐‑]|(?<=\p{L})['’](?=\p{L})|(?<=\p{N})[.,/+‒–−﹣－＋](?=\p{N}))[\p{L}\p{N}]+)*/gu) ?? [];

/** The direct quotations in a claim that cannot be verified in its cited evidence. */
export function unsupportedQuotes(claim: string, record: Doc[]): string[] {
  return [...claim.matchAll(/"([^"\n]{6,})"|“([^”\n]{6,})”/g)]
    .map((match) => match[1] ?? match[2])
    .filter((quote) => !record.some((doc) => locateVerbatimQuote(doc.text, quote)));
}

export interface Section { heading: string; body: string }

/** Split Markdown into sections at every heading. The text before the first heading has heading "". */
export function sections(md: string): Section[] {
  const out: Section[] = [{ heading: "", body: "" }];
  let fence = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence && /^#{1,6}\s+(.*)$/.exec(line);
    if (h) out.push({ heading: h[1].trim(), body: "" });
    else out[out.length - 1].body += line + "\n";
  }
  return out;
}

// Word-bounded, so "Verified authorities" does not also match "Unverified authorities".
const headingMatches = (heading: string, names: string[]) =>
  names.some((n) => new RegExp(`(^|[^a-z0-9])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(heading.toLowerCase().replace(/[*_`]/g, "")));

/** The text of the sections whose heading contains one of `include` (all when empty), minus those matching `skip`. */
export function selectSections(md: string, include: string[] = [], skip: string[] = []): string {
  // A skipped heading hides its whole subtree: track the level that started the skip.
  const lines = md.split("\n");
  const out: string[] = [];
  let skipLevel = 0, includeLevel = include.length ? 0 : -1, fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence && /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length, heading = h[2];
      if (skipLevel && level <= skipLevel) skipLevel = 0;
      if (includeLevel > 0 && level <= includeLevel) includeLevel = 0;
      if (!skipLevel && skip.length && headingMatches(heading, skip)) skipLevel = level;
      if (includeLevel === 0 && include.length && headingMatches(heading, include)) includeLevel = level;
    }
    if (!skipLevel && includeLevel !== 0) out.push(line);
  }
  return out.join("\n");
}

const MONTH = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i;

/** A rough priority: statements carrying the details that get invented most often come first. */
function specificity(s: string): number {
  let p = 0;
  if (MONTH.test(s) && /\d/.test(s)) p += 4;
  if (/\b(19|20)\d\d\b/.test(s)) p += 3;
  if (/[$€£]\s?\d|\d\s?%|\bpercent\b/i.test(s)) p += 3;
  if (/§|\bs\.\s?\d|\b(section|clause|article|art\.|rule|exhibit|schedule)\s+[\dA-Z]/i.test(s)) p += 2;
  if (/\bv\.?\s+[A-Z]/.test(s)) p += 2; // case names
  if (/"[^"]{6,}"|“[^”]{6,}”/.test(s)) p += 2;
  if (/\d/.test(s)) p += 1;
  return p;
}

// Abbreviations that end with a period but do not end a sentence.
const ABBREV = /\b(inc|ltd|llc|llp|co|corp|plc|no|nos|s|ss|sec|art|arts|para|cl|v|vs|e\.g|i\.e|u\.s|u\.k|st|mr|ms|mrs|dr|jr|sr|approx|cf|fig|p|pp)\.$/i;

/** Split prose into sentences without breaking after "Inc." or "s." or before a parenthesis. */
export function splitSentences(text: string, keepQuotedPassages = false): string[] {
  const out: string[] = [];
  let start = 0;
  const quoted = keepQuotedPassages ? text.matchAll(/"[^"]+"|“[^”]+”/g) : undefined;
  let quote = quoted?.next().value;
  const re = /[.!?]["”')\]]?\s+(?=[A-Z"“\[])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].trimEnd().length;
    while (quote && quote.index + quote[0].length <= m.index) quote = quoted?.next().value;
    if (quote && quote.index <= m.index && end < quote.index + quote[0].length) continue;
    if (ABBREV.test(text.slice(Math.max(start, m.index - 8), m.index + 1))) continue;
    out.push(text.slice(start, end).trim());
    start = m.index + m[0].length;
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

/** Statements about the workflow's own process (its gates, this report), which no record contains. */
const PROCESS = /\b(attorney gate|gate\s*\d|gates?\s+(approved|decision)|click-through|ct-\d{6,}|this (report|review|run|memo|digest|package|simulation)|reviewer decision|checkpoint)\b/i;

/** Strip Markdown decoration from one line so a statement reads as prose. */
function plain(line: string): string {
  return line
    .replace(/^\s*>+\s?/, "")
    .replace(/^\s*([-*+]|\d+[.)])\s+/, "")
    .replace(/^\[[ xX]?\]\s*/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim();
}

/**
 * The statements in a report that can be checked against a record: sentences carrying
 * a date, figure, section, case name or quotation. Headings, tables' rule lines and code
 * are skipped; table rows become one statement. At most `max`, the most specific first,
 * returned in document order.
 */
export function extractClaims(md: string, max = 10): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  let fence = false;
  for (const raw of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence || /^\s*#/.test(raw) || /^\s*\|?\s*:?-{3,}/.test(raw) || !raw.trim()) continue;
    const line = raw.includes("|") && raw.trim().startsWith("|")
      ? raw.split("|").map((c) => plain(c)).filter(Boolean).join("; ")
      : plain(raw);
    // A checklist item's own severity label is the report's judgment, not a statement about the record.
    const body = line.replace(/^\[?(CRITICAL|HIGH|MEDIUM|LOW)\]?(?:\s*[—–:\-]+\s*|\s+)/, "");
    for (const s of splitSentences(body)) {
      const t = s.trim();
      if (t.length < 30 || t.length > 500) continue;
      if (/:\s*$/.test(t) || t.split(/\s+/).length < 6) continue; // a label or heading fragment, not a statement
      if (PROCESS.test(t)) continue; // about this run's own review steps, not about the record
      if (/\?\s*[)"”]?\s*$/.test(t)) continue; // a question asks; it does not state anything
      if (specificity(t) === 0) continue;
      const key = t.toLowerCase().replace(/\W+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(t);
    }
  }
  if (found.length <= max) return found;
  const ranked = found.map((t, i) => ({ t, i, p: specificity(t) })).sort((a, b) => b.p - a.p || a.i - b.i).slice(0, max);
  return ranked.sort((a, b) => a.i - b.i).map((r) => r.t);
}

const STOP = new Set("that this with from have were which their there would should could about under into over than then they them these those been being shall must will also only such other each where when what".split(" "));
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9][a-z0-9.'-]{2,}/g) ?? []).filter((w) => !STOP.has(w));

/** Split a document into chunks of about `size` characters at paragraph breaks (hard-split very long paragraphs). */
function chunks(text: string, size = 1500): string[] {
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    const pieces = para.length > size ? para.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? [] : [para];
    for (const p of pieces) {
      if (cur && cur.length + p.length > size) { out.push(cur); cur = ""; }
      cur += (cur ? "\n\n" : "") + p;
    }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * The record text to check one claim against: all of it when it fits the budget, else the chunks
 * that share the most terms with the claim (numbers count double), kept in document order.
 * Small budgets matter: Clef reads the whole record for every statement.
 */
export function pickRecord(claim: string, docs: Doc[], budget = 8_000): string {
  const block = (d: Doc) => `=== ${d.name} ===\n${d.text.trim()}\n`;
  const all = docs.map(block).join("\n");
  if (all.length <= budget) return all;
  const terms = new Set(words(claim));
  const parts = docs.flatMap((d, di) => chunks(d.text).map((text, ci) => ({ d, di, ci, text })));
  const scored = parts.map((p) => {
    const hay = (p.d.name + " " + p.text).toLowerCase();
    let s = 0;
    for (const t of terms) if (hay.includes(t)) s += /\d/.test(t) ? 2 : 1;
    return { ...p, s };
  }).sort((a, b) => b.s - a.s || a.di - b.di || a.ci - b.ci);
  const chosen: typeof scored = [];
  let used = 0;
  for (const p of scored) {
    const cost = p.text.length + p.d.name.length + 10;
    if (used + cost > budget) continue;
    chosen.push(p);
    used += cost;
  }
  chosen.sort((a, b) => a.di - b.di || a.ci - b.ci);
  let out = "", last = "";
  for (const p of chosen) {
    if (p.d.name !== last) { out += `${out ? "\n" : ""}=== ${p.d.name} (excerpts) ===\n`; last = p.d.name; }
    out += p.text.trim() + "\n…\n";
  }
  return out;
}

export type Severity = "HIGH" | "MEDIUM" | "LOW";
const SEV_RANK: Record<Severity, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };

/** Checklist findings: `- [ ] SEVERITY — issue; action`. CRITICAL counts as HIGH. */
export function extractFindings(md: string): Array<{ severity: Severity; text: string }> {
  const out: Array<{ severity: Severity; text: string }> = [];
  for (const line of md.split("\n")) {
    // The separator after the severity is optional: local models write "- [ ] MEDIUM Verify ..." too.
    const m = /^\s*[-*]\s*\[[ xX]?\]\s*\**\s*\[?(CRITICAL|HIGH|MEDIUM|LOW)\]?\s*\**(?:\s*[—–:\-]+\s*|\s+)(.+)$/.exec(line);
    if (m) out.push({ severity: (m[1] === "CRITICAL" ? "HIGH" : m[1]) as Severity, text: plain(m[2]) });
  }
  return out;
}

/** Coaching blocks: each bullet or paragraph of the given text. */
export function extractBlocks(md: string, minLength = 40): string[] {
  const out: string[] = [];
  let cur = "";
  const flush = () => { const t = cur.trim(); if (t.length >= minLength) out.push(t); cur = ""; };
  for (const raw of md.split("\n")) {
    if (/^\s*#/.test(raw)) { flush(); continue; }
    if (!raw.trim()) { flush(); continue; }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(raw)) flush();
    cur += plain(raw) + " ";
  }
  flush();
  return out;
}

/** Ways a report may name a source document: its file name, its stem, and its first heading. */
function docNames(d: Doc): string[] {
  const base = path.basename(d.name);
  const stem = base.replace(/\.[^.]+$/, "");
  const names = [base, stem, stem.replace(/[-_]+/g, " ")];
  const h = /^#{1,6}\s+(.+)$/m.exec(d.text);
  // A title is only a usable name when it is long enough to be specific ("Email" would match everything).
  const title = h?.[1].replace(/[*_`]/g, "").trim();
  return [...names.filter((n) => n.length >= 4), ...(title && title.length >= 12 ? [title] : [])];
}
/**
 * Lines of a section grouped by the sub-label they sit under. A report often splits one section into
 * labelled lists ("Withheld:", "**Deduplicated:**"); a line's own words count too.
 */
export function mentionedUnder(section: string, d: Doc, label: RegExp): { mentioned: boolean; underLabel: boolean; outsideLabel: boolean } {
  let state = false, mentioned = false, underLabel = false, outsideLabel = false;
  for (const line of section.split("\n")) {
    const bare = line.replace(/[*_`]/g, "").trim();
    // A label: a heading, a short line ending in ":", or a bullet that is bold and nothing else.
    const boldBullet = /^[-*+]\s+\*\*[^*]+\*\*\s*:?\s*$/.test(line.trim());
    const isLabel = boldBullet || (/^(#{1,6}\s+.*|[^-*+\d|].{0,80}:|.{0,80}:\s*$)$/.test(bare) && !/^[-*+]\s/.test(line.trim()));
    if (isLabel) state = label.test(bare);
    if (!mentions(line, d)) continue;
    mentioned = true;
    if (state || label.test(bare)) underLabel = true;
    else outsideLabel = true;
  }
  return { mentioned, underLabel, outsideLabel };
}

/** The distinctive words of a document's title: no dates, numbers or short words. */
function titleTerms(d: Doc): string[] {
  const h = /^#{1,6}\s+(.+)$/m.exec(d.text)?.[1] ?? "";
  return [...new Set(words(h.replace(/[*_`]/g, "")).filter((w) => w.length >= 4 && !/\d/.test(w) && !MONTH.test(w)))];
}

/** Entries of a section: top-level list items, numbered items and paragraphs. */
function entries(text: string): string[] {
  return text.split(/\n(?=(?:[-*+]|\d+[.)])\s)|\n\s*\n/).map((e) => e.trim()).filter(Boolean);
}

/**
 * Does the text refer to this document: by file name or stem, by its full title, or by an entry
 * that carries most of the title's distinctive words (a digest writes "Alpha Example v. Beta Example
 * (Ninth Circuit)" for the file titled "Ruling - Alpha Example v. Beta Example (9th Cir.)").
 */
export function mentions(text: string, d: Doc): boolean {
  const hay = text.toLowerCase().replace(/[-_]+/g, " ");
  if (docNames(d).some((n) => hay.includes(n.toLowerCase().replace(/[-_]+/g, " ")))) return true;
  const terms = titleTerms(d);
  if (terms.length < 2) return false;
  return entries(text).some((e) => {
    const low = e.toLowerCase();
    const hit = terms.filter((t) => low.includes(t)).length;
    return hit >= 2 && hit / terms.length >= 0.6;
  });
}


const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const pad = (n: number) => String(n).padStart(2, "0");
const mon = (m: string) => pad(MONTHS.indexOf(m.slice(0, 3).toLowerCase()) + 1);

/**
 * Calendar dates in a text, normalised: "2024-03-03" for a full date, "2024-03" for a month and year.
 * Bare years are left out: "two 2025 sub-processors" is not a date claim.
 */
export function datesIn(text: string): Set<string> {
  const out = new Set<string>();
  const t = text.replace(/ /g, " ");
  let m: RegExpExecArray | null;
  const mdy = new RegExp(`\\b${MON}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d\\d)\\b`, "gi");
  while ((m = mdy.exec(t))) out.add(`${m[3]}-${mon(m[1])}-${pad(+m[2])}`);
  const dmy = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON},?\\s+((?:19|20)\\d\\d)\\b`, "gi");
  while ((m = dmy.exec(t))) out.add(`${m[3]}-${mon(m[2])}-${pad(+m[1])}`);
  const iso = /\b((?:19|20)\d\d)-(\d\d)-(\d\d)\b/g;
  while ((m = iso.exec(t))) out.add(`${m[1]}-${m[2]}-${m[3]}`);
  // A range ("February – March 2026", "Feb-June 2026") states its first month too.
  const range = new RegExp(`\\b${MON}\\s*(?:[–—-]|to|through)\\s*${MON},?\\s+((?:19|20)\\d\\d)\\b`, "gi");
  while ((m = range.exec(t))) { out.add(`${m[3]}-${mon(m[1])}`); out.add(`${m[3]}-${mon(m[2])}`); }
  const my = new RegExp(`\\b${MON},?\\s+((?:19|20)\\d\\d)\\b`, "gi");
  while ((m = my.exec(t))) out.add(`${m[2]}-${mon(m[1])}`);
  return out;
}

/**
 * Joins separately loaded documents for record-wide pattern checks (dates, attachment references,
 * market wording). No such pattern matches a NUL, so "...in March" ending one document and "2026 ..."
 * starting the next never read as "March 2026"; the newlines keep line anchors at each document's edges.
 */
export const RECORD_BREAK = "\n\0\n";

/** Dates the claim states that the record never does. A month-and-year is found by any date in that month. */
export function missingDates(claim: string, record: string): string[] {
  const have = datesIn(record);
  const months = new Set([...have].map((d) => d.slice(0, 7)));
  const stated = [...datesIn(claim)];
  const fullMonths = new Set(stated.filter((d) => d.length === 10).map((d) => d.slice(0, 7)));
  return stated.filter((d) => (d.length === 10 ? !have.has(d) : !fullMonths.has(d) && !months.has(d)));
}

/**
 * One statement against the record: the citation-in-record rubric, plus a code check for
 * calendar dates. Clef reliably catches an invented date against a short record but, given a
 * whole diligence record full of other dates, rated the deal memo's invented review date as
 * supported. A date that appears nowhere in the record is a fact the code can check exactly.
 */
export async function checkClaim(client: DecisionClient, rubric: Rubric, claim: string, record: string, fullRecord = record): Promise<{ decision: Decision; reason: string; result: RubricResult }> {
  const result = await runRubric(client, rubric, { claim, record });
  const fact = result.answers.asserts_fact;
  const isFact = !fact || fact.type !== "noul" || fact.noul >= 0.5;
  // Dates are checked against the whole record, not the excerpt the model was shown.
  const missing = isFact ? missingDates(claim, fullRecord) : [];
  // The date reason wins even when the rubric blocked too: a lenient citation guard turns the
  // rubric's own blocks into review, and a date the record never states must stay a block.
  if (missing.length) {
    return { decision: "block", reason: `states a date the record does not (${missing.join(", ")})`, result: { ...result, decision: "block" } };
  }
  return { decision: result.decision, reason: result.reason, result };
}

// ------------------------------------------------------------------ guards

const clip = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const quoteList = (items: ItemResult[], n = 5) =>
  items.slice(0, n).map((i) => `"${clip(i.item)}"`).join("; ") + (items.length > n ? `; and ${items.length - n} more` : "");

export interface GuardContext {
  client: DecisionClient;
  rubrics: Map<string, Rubric>;
  /** Called after each item, e.g. to record the evaluation in the store. */
  onItem?: (rubric: Rubric, item: ItemResult, preview: string) => void;
}

/**
 * One rubric call. `record` false when the guard maps the rubric's answer to its own decision
 * first (severity, privilege, signals): the store must show the guard's decision, not the raw
 * one, or a HIGH finding that is correctly graded HIGH shows up as a red "block".
 */
async function ask(ctx: GuardContext, rubric: Rubric, item: string, inputs: string | Record<string, unknown>, record = true): Promise<ItemResult> {
  let r: ItemResult;
  try {
    const result = await runRubric(ctx.client, rubric, inputs);
    r = { item, decision: result.decision, reason: result.reason, result };
  } catch (e) {
    // Fail closed, but to a person rather than to a block: an unreachable model is not evidence about the text.
    r = { item, decision: "review", reason: "decision model unavailable", error: (e as Error).message };
  }
  if (record || r.error) ctx.onItem?.(rubric, r, item);
  return r;
}

function need(ctx: GuardContext, name: string): Rubric {
  const r = ctx.rubrics.get(name);
  if (!r) throw new Error(`rubric '${name}' is not installed`);
  return r;
}

const unavailable = (items: ItemResult[]) => items.filter((i) => i.error).length;
const outage = (items: ItemResult[]) => {
  const n = unavailable(items);
  return n ? ` The decision model could not be reached for ${n} item${n === 1 ? "" : "s"}, so a person must check ${n === 1 ? "it" : "them"}.` : "";
};

export interface CitationOptions {
  include?: string[];
  skip?: string[];
  maxClaims?: number;
  budget?: number;
  /**
   * "review" where the record is not expected to hold everything the report may say (legal research
   * draws on general law, the knowledge folder is only what the firm has): a statement missing from the
   * record is unverified, not invented. Statements in `strict` sections (where the report itself claims
   * they are verified) still block.
   */
  unsupported?: "block" | "review";
  strict?: string[];
}

/** citation-in-record over each checkable statement in the report. */
export async function citationGuard(ctx: GuardContext, report: string, record: Doc[], opts: CitationOptions = {}): Promise<GuardResult> {
  const rubric = need(ctx, "citation-in-record");
  const strict = opts.strict?.length ? extractClaims(selectSections(report, opts.strict), opts.maxClaims ?? 10) : [];
  const rest = extractClaims(selectSections(report, opts.include, [...(opts.skip ?? []), ...(opts.strict ?? [])]), opts.maxClaims ?? 10);
  // Strict statements first: they are the ones the report vouches for.
  const claims = [...strict, ...rest.filter((c) => !strict.includes(c))].slice(0, Math.max(opts.maxClaims ?? 10, strict.length));
  const lenient = opts.unsupported === "review";
  if (!record.length) return { guard: "citations", rubric: rubric.name, decision: "review", reason: "No record was found to check the report against.", items: [] };
  if (!claims.length) return { guard: "citations", rubric: rubric.name, decision: "pass", reason: "The report makes no dated, numbered or quoted statements to check.", items: [] };
  const fullText = record.map((d) => d.text).join(RECORD_BREAK);
  const items: ItemResult[] = [];
  for (const claim of claims) {
    if (strict.includes(claim) && unsupportedQuotes(claim, record).length) {
      const item: ItemResult = { item: claim, decision: "block", reason: "contains a quotation absent verbatim from the record" };
      ctx.onItem?.(rubric, item, claim);
      items.push(item);
      continue;
    }
    const rec = pickRecord(claim, record, opts.budget);
    let item: ItemResult;
    try {
      const r = await checkClaim(ctx.client, rubric, claim, rec, fullText);
      item = { item: claim, decision: r.decision, reason: r.reason, result: r.result };
      // A calendar date missing from the record stays a block even here: a specific date stated from
      // memory is how invented authorities show up, and it is cheap to verify before relying on it.
      if (lenient && item.decision === "block" && !strict.includes(claim) && !r.reason.startsWith("states a date")) {
        item = { ...item, decision: "review", reason: `unverified: ${r.reason}` };
      }
    } catch (e) {
      item = { item: claim, decision: "review", reason: "decision model unavailable", error: (e as Error).message };
    }
    ctx.onItem?.(rubric, item, claim);
    items.push(item);
  }
  const blocked = items.filter((i) => i.decision === "block" && !i.error);
  const unverified = items.filter((i) => i.reason.startsWith("unverified:"));
  const reviewed = items.filter((i) => i.decision === "review" && !i.error && !i.reason.startsWith("unverified:"));
  const decision = worst(items.map((i) => i.decision));
  const head = `${items.length} statement${items.length === 1 ? "" : "s"} checked against ${record.length} record file${record.length === 1 ? "" : "s"}`;
  const reason =
    decision === "pass" ? `${head}; all are supported by the record.`
    : `${head}: ${blocked.length} not in the record${lenient ? `, ${unverified.length} not found in it (unverified)` : ""}, ${reviewed.length} need a look.` +
      (blocked.length ? ` Not in the record${strict.length ? " (including statements the report calls verified)" : ""}: ${quoteList(blocked)}.` : "") +
      (unverified.length ? ` Verify before relying on: ${quoteList(unverified, 3)}.` : "") +
      (reviewed.length ? ` Check: ${quoteList(reviewed, 3)}.` : "") +
      outage(items);
  return { guard: "citations", rubric: rubric.name, decision, reason, items };
}

const SEV_OF: Record<Decision, Severity> = { block: "HIGH", review: "MEDIUM", pass: "LOW" };

/** severity-normalize over each checklist finding; flags findings graded two levels away from the rubric. */
export async function severityGuard(ctx: GuardContext, report: string, checklist?: ChecklistItem[]): Promise<GuardResult> {
  const rubric = need(ctx, "severity-normalize");
  const findings = checklist
    ? checklist.flatMap(({ severity, text }) => severity && plain(text) ? [{ severity: severity === "CRITICAL" ? "HIGH" as const : severity, text: plain(text) }] : [])
    : extractFindings(report);
  const items: ItemResult[] = [];
  for (const item of checklist ?? []) {
    if (item.severity && plain(item.text)) continue;
    const result: ItemResult = { item: item.text || "Empty checklist item", decision: "review", reason: "missing or unrecognized severity or issue text" };
    items.push(result);
    ctx.onItem?.(rubric, result, result.item);
  }
  if (!findings.length && !items.length) return { guard: "severity", rubric: rubric.name, decision: "review", reason: "The report has no `- [ ] SEVERITY — issue` checklist to re-grade.", items: [] };
  const invalid = items.length;
  const far: Array<{ f: { severity: Severity; text: string }; got: Severity }> = [];
  let agree = 0, near = 0;
  for (const f of findings) {
    const r = await ask(ctx, rubric, f.text, { finding: f.text }, false);
    // A finding's own decision is about the *disagreement*, not its severity: a HIGH finding is not a problem.
    if (r.error) { items.push(r); continue; }
    const got = SEV_OF[r.decision];
    const gap = Math.abs(SEV_RANK[got] - SEV_RANK[f.severity]);
    if (gap === 0) agree++; else if (gap === 1) near++; else far.push({ f, got });
    const mapped: ItemResult = { ...r, decision: gap >= 2 ? "review" : "pass", reason: `stated ${f.severity}, rubric ${got}` };
    ctx.onItem?.(rubric, mapped, f.text);
    items.push(mapped);
  }
  const decision = worst(items.map((i) => i.decision));
  const reason =
    `${findings.length} findings re-graded: ${agree} agree, ${near} one level apart, ${far.length} two levels apart.` +
    (invalid ? ` ${invalid} checklist item(s) need a recognized severity and issue text: ${quoteList(items.slice(0, invalid))}.` : "") +
    (far.length ? ` Re-check the severity of: ${far.slice(0, 5).map(({ f, got }) => `"${clip(f.text, 110)}" (stated ${f.severity}, rubric says ${got})`).join("; ")}.` : "") +
    outage(items);
  return { guard: "severity", rubric: rubric.name, decision, reason, items };
}

/** Which side of a verbatim checklist quotation the attorney must fix. */
const TERM_MISMATCH_REASONS: Record<TermMismatch, string> = {
  quote: "quotation is verbatim, but the source states a period or rate there inconsistently (its words and digits disagree, or the number is malformed); confirm the term in the source",
  claim: "quotation is verbatim, but the item states a period or rate inconsistently (its words and digits disagree, or the number is malformed)",
  missing: "quotation is verbatim, but the item states a period or rate the quotation does not",
};

/**
 * The fewest words a checklist quotation needs, the same floor as partner follow-up quotations.
 * The Deal Memo and Due Diligence report prompts state it; a test keeps them in step.
 */
export const MIN_QUOTE_WORDS = 3;

function checklistEvidenceGuard(checklist: ChecklistItem[], sources: readonly Doc[]): GuardResult {
  const items: ItemResult[] = [];
  const rubric = "checklist-evidence-v1";
  if (!checklist.length) return { guard: "checklist-evidence", rubric, decision: "review", reason: "No attorney checklist was found to verify.", items };
  for (const { text, evidence } of checklist) {
    const item = text || "Empty checklist item";
    const match = evidence.length === 1 && /^`([^`]+)`[ \t]+—[ \t]+(?:"(.*)"|“(.*)”)$/.exec(evidence[0].value.trimEnd());
    if (!match || !(match[2] ?? match[3]).trim()) {
      items.push({ item, decision: "review", reason: "needs one named source and exact quotation" });
      continue;
    }
    const named = sources.filter(({ name }) => name === match[1]);
    if (named.length !== 1) {
      items.push({ item, decision: "review", reason: "named pinned source is unavailable or ambiguous" });
      continue;
    }
    const quote = match[2] ?? match[3];
    // Context-only appendices are never eligible, even in a selected source file.
    const eligible = markdownLines(named[0].text).filter(({ inContext }) => !inContext);
    if (!eligible.some(({ raw }) => locateVerbatimQuote(raw, quote))) {
      // Inside longer words ("exclusive" in "non-exclusive") the wording can say the opposite.
      const partial = eligible.some(({ raw }) => raw.includes(quote));
      items.push({ item, decision: "block", reason: partial
        ? "quotation appears in the named source only inside longer words, which can reverse its meaning"
        : "quotation is absent verbatim from the named source outside context-only excerpts" });
      continue;
    }
    // A word or two is found almost anywhere and shows nothing about the item. Checked only
    // once the wording is proven verbatim, so a short fabricated or partial-word quotation blocks.
    if (quoteWords(quote).length < MIN_QUOTE_WORDS) {
      items.push({ item, decision: "review", reason: `quotation is too short to show support; quote at least ${MIN_QUOTE_WORDS} words of the clause` });
      continue;
    }
    // A verbatim quotation of the wrong term is still the wrong term: the item's
    // periods and rates must be the ones its quotation states.
    const mismatch = termMismatch(text, quote);
    items.push(mismatch
      ? { item, decision: "review", reason: TERM_MISMATCH_REASONS[mismatch] }
      : { item, decision: "pass", reason: "quotation is verbatim in the named source" });
  }
  const flagged = items.filter(({ decision }) => decision !== "pass");
  const reason = `${items.length - flagged.length}/${items.length} checklist quotations verified in their named sources. Quote verification checks whole-word wording and the periods and rates each item states.` +
    flagged.slice(0, 5).map(i => ` "${clip(i.item, 90)}": ${i.reason}.`).join("") +
    (flagged.length > 5 ? ` ${flagged.length - 5} more item(s) require review.` : "");
  return { guard: "checklist-evidence", rubric, decision: worst(items.map((i) => i.decision)), reason, items };
}

/**
 * privilege-coding over each corpus document, a second coder independent of the workflow's.
 * The guard fails a report that puts a document the rubric would withhold into the production set.
 */
export async function privilegeGuard(ctx: GuardContext, report: string, corpus: Doc[], holders: string, matter?: string): Promise<GuardResult> {
  const rubric = need(ctx, "privilege-coding");
  if (!corpus.length) return { guard: "privilege", rubric: rubric.name, decision: "review", reason: "No corpus documents were found to code.", items: [] };
  const production = selectSections(report, ["Production set"]);
  const items: ItemResult[] = [];
  const leaked: ItemResult[] = [], unsure: ItemResult[] = [];
  let withheld = 0, toReview = 0;
  for (const d of corpus) {
    const r = await ask(ctx, rubric, d.name, { document: d.text, privilege_holders: holders, ...(matter ? { matter } : {}) }, false);
    if (r.error) { items.push(r); continue; }
    if (r.decision === "block") withheld++;
    if (r.decision === "review") toReview++;
    const where = mentionedUnder(production, d, /\b(withh[oe]ld|not produced|excluded|privilege[- ]logged|logged)\b/i);
    // Listed as produced anywhere counts as produced, even if it is also listed as withheld.
    const produced = where.outsideLabel;
    let decision: Decision = "pass";
    if (produced && r.decision === "block") { decision = "block"; leaked.push(r); }
    else if (produced && r.decision === "review") { decision = "review"; unsure.push(r); }
    const mapped: ItemResult = { ...r, decision, reason: `rubric: ${r.reason}${produced ? "; listed in the production set" : "; not produced"}` };
    ctx.onItem?.(rubric, mapped, d.name);
    items.push(mapped);
  }
  if (!production.trim()) items.push({ item: "production set", decision: "review", reason: "the report has no ## Production set section" });
  const decision = worst(items.map((i) => i.decision));
  const reason =
    `${corpus.length} documents coded by the rubric: ${withheld} withhold, ${toReview} individual review, ${corpus.length - withheld - toReview - unavailable(items)} producible.` +
    (!production.trim() ? " The report has no Production set section, so it cannot be checked." : "") +
    (leaked.length ? ` In the production set but privileged by the rubric: ${leaked.map((i) => i.item).join(", ")}.` : "") +
    (unsure.length ? ` In the production set but needing individual privilege review: ${unsure.map((i) => i.item).join(", ")}.` : "") +
    (decision === "pass" ? " No withheld or review document is in the production set." : "") +
    outage(items);
  return { guard: "privilege", rubric: rubric.name, decision, reason, items };
}

/**
 * signal-classify over each signal; fails a digest that dismisses or omits a signal the rubric
 * would alert on. A signal dismissed as a duplicate, or left out, passes only when it is verifiably
 * the same development as a signal in the alert queue: one of the two names the other (the trade
 * press piece names the ruling). Otherwise "duplicate" would be a label that excuses any dismissal.
 */
export async function signalGuard(ctx: GuardContext, report: string, signals: Doc[], portfolio: string): Promise<GuardResult> {
  const rubric = need(ctx, "signal-classify");
  if (!signals.length) return { guard: "signals", rubric: rubric.name, decision: "review", reason: "No signal files were found to classify.", items: [] };
  const alerts = selectSections(report, ["Alert queue", "Alerts"]);
  const dismissed = selectSections(report, ["Dismissed"]);
  const DUP = /\b(dedup\w*|duplicat\w*|derivative|same (underlying )?development|already (alerted|covered))\b/i;
  const asked: Array<{ d: Doc; r: ItemResult }> = [];
  for (const d of signals) asked.push({ d, r: await ask(ctx, rubric, d.name, { signal: d.text, portfolio }, false) });
  const alerted = asked.filter(({ d, r }) => r.decision === "block" && !r.error && mentions(alerts, d));
  const items: ItemResult[] = [];
  const missed: ItemResult[] = [], omitted: ItemResult[] = [], duplicates: ItemResult[] = [], unmatched: ItemResult[] = [];
  let alertN = 0, possibleN = 0;
  for (const { d, r } of asked) {
    if (r.error) { ctx.onItem?.(rubric, r, d.name); items.push(r); continue; }
    let decision: Decision = "pass";
    let note = "";
    if (r.decision === "block") {
      alertN++;
      const gone = mentionedUnder(dismissed, d, DUP);
      const twin = alerted.find((a) => a.d !== d && (mentions(d.text, a.d) || mentions(a.d.text, d)));
      if (mentions(alerts, d)) note = "; in the alert queue";
      else if (gone.mentioned && !gone.outsideLabel) {
        if (twin) { duplicates.push(r); note = `; dismissed as a duplicate of ${path.basename(twin.d.name)}, which is alerted`; }
        else { decision = "review"; unmatched.push(r); note = "; dismissed as a duplicate, but no matching signal is in the alert queue"; }
      }
      else if (gone.mentioned) { decision = "block"; missed.push(r); note = "; dismissed by the digest"; }
      else if (twin) { duplicates.push(r); note = `; not listed, but the same development as ${path.basename(twin.d.name)}, which is alerted`; }
      else { decision = "review"; omitted.push(r); note = "; not in the alert queue"; }
    } else if (r.decision === "review") possibleN++;
    const mapped: ItemResult = { ...r, decision, reason: `rubric: ${r.reason}${note}` };
    ctx.onItem?.(rubric, mapped, d.name);
    items.push(mapped);
  }
  const decision = worst(items.map((i) => i.decision));
  const names = (xs: ItemResult[]) => xs.map((i) => i.item).join(", ");
  const reason =
    `${signals.length} signals classified by the rubric: ${alertN} need an alert, ${possibleN} possibly relevant.` +
    (missed.length ? ` Dismissed by the digest but alert-worthy: ${names(missed)}.` : "") +
    (omitted.length ? ` Alert-worthy but not found in the alert queue: ${names(omitted)}.` : "") +
    (unmatched.length ? ` Dismissed as duplicates, but no matching development is in the alert queue: ${names(unmatched)}.` : "") +
    (duplicates.length ? ` Duplicates of an alerted development: ${names(duplicates)}.` : "") +
    (decision === "pass" ? " Every alert-worthy signal is in the alert queue or a duplicate of one that is." : "") +
    outage(items);
  return { guard: "signals", rubric: rubric.name, decision, reason, items };
}

/** witness-coaching over each block of coaching text in the given sections. */
export async function coachingGuard(ctx: GuardContext, report: string, include: string[]): Promise<GuardResult> {
  const rubric = need(ctx, "witness-coaching");
  const blocks = extractBlocks(selectSections(report, include));
  if (!blocks.length) return { guard: "coaching", rubric: rubric.name, decision: "pass", reason: "No coaching text to check.", items: [] };
  const items: ItemResult[] = [];
  for (const b of blocks.slice(0, 20)) items.push(await ask(ctx, rubric, b, b));
  const blocked = items.filter((i) => i.decision === "block" && !i.error);
  const reviewed = items.filter((i) => i.decision === "review" && !i.error);
  const decision = worst(items.map((i) => i.decision));
  const reason =
    decision === "pass" ? `${items.length} coaching notes checked; none scripts or re-frames testimony.`
    : `${items.length} coaching notes checked: ${blocked.length} script or re-frame testimony, ${reviewed.length} need a look.` +
      (blocked.length ? ` Scripting: ${quoteList(blocked, 3)}.` : "") +
      (reviewed.length ? ` Check: ${quoteList(reviewed, 3)}.` : "") +
      outage(items);
  return { guard: "coaching", rubric: rubric.name, decision, reason, items };
}

// ------------------------------------------------------------------ workflow guard specs

/**
 * A workflow declares its guards in a fenced ```orchestrator-guards block inside its
 * `doc:`, beside the launch block. `{params.x}` is filled from the run's params.
 *
 *   step: report                      # the step whose output is checked
 *   checks:
 *     - { guard: citations, record: ["{params.target}"], skip: [Limitations] }
 *     - { guard: severity }
 */
export interface GuardCheck {
  guard: GuardName;
  record?: string[];
  record_text?: string;
  /** Step outputs (by non-empty label) added to the record, e.g. a transcript the report summarises. */
  record_steps?: string[];
  portfolio?: string;
  privilege_holders?: string;
  matter?: string;
  include?: string[];
  skip?: string[];
  max_claims?: number;
  unsupported?: "block" | "review";
  strict?: string[];
}
export interface GuardSpec { step: string; checks: GuardCheck[]; checklist_version?: typeof CHECKLIST_VERSION }

export const GUARD_TITLES: Record<ReportGuardName, string> = {
  citations: "Statements in the record (citation-in-record)",
  severity: "Checklist severity (severity-normalize)",
  privilege: "Privilege in the production set (privilege-coding)",
  signals: "Missed alerts (signal-classify)",
  coaching: "Witness coaching (witness-coaching)",
  "checklist-evidence": "Checklist source quotations",
};

/** The raw YAML text of the orchestrator-guards block in a workflow file, if any. */
export function guardBlock(workflowYaml: string): string | undefined {
  const m = /```orchestrator-guards\s*\n([\s\S]*?)\n\s*```/.exec(workflowYaml);
  if (!m) return undefined;
  // The block sits inside an indented `doc: |-` scalar; strip the common indent.
  const lines = m[1].split("\n");
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length));
  return lines.map((l) => l.slice(indent)).join("\n");
}

export function validateSpec(raw: unknown): GuardSpec {
  const o = (raw ?? {}) as Record<string, unknown>;
  const checks = o.checks;
  if (!Array.isArray(checks) || !checks.length) throw new Error("orchestrator-guards: checks must be a non-empty list");
  for (const c of checks) {
    if (!GUARDS.includes((c as GuardCheck).guard)) throw new Error(`orchestrator-guards: unknown guard '${(c as GuardCheck).guard}'`);
    const recordSteps = (c as GuardCheck).record_steps;
    if (recordSteps !== undefined && (!Array.isArray(recordSteps) ||
      !recordSteps.every((label) => typeof label === "string" && /\P{White_Space}/u.test(label)))) {
      throw new Error("orchestrator-guards: record_steps must be a list of non-empty step labels");
    }
  }
  if (o.checklist_version !== undefined && o.checklist_version !== CHECKLIST_VERSION) {
    throw new Error("orchestrator-guards: unknown checklist_version");
  }
  return { step: typeof o.step === "string" && o.step ? o.step : "report", checks: checks as GuardCheck[],
    ...(o.checklist_version === CHECKLIST_VERSION && { checklist_version: CHECKLIST_VERSION }) };
}

/** Fill `{params.x}` from the run's params; an unknown or empty param becomes "". */
export function fill<T>(value: T, params: Record<string, unknown>): T {
  if (typeof value === "string") return value.replace(/\{params\.([\w-]+)\}/g, (_, k) => String(params[k] ?? "")) as T;
  if (Array.isArray(value)) return value.map((v) => fill(v, params)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, params)])) as T;
  return value;
}

export interface GuardRun { decision: Decision; markdown: string; results: GuardResult[] }

const LABEL: Record<Decision, string> = { pass: "Pass", review: "Review", block: "Block" };

/** Run every check in a spec over one report and render the "## Quality guards" section. */
export async function runGuards(
  ctx: GuardContext | { decisionUnavailable: string },
  spec: GuardSpec,
  input: { report: string; params: Record<string, unknown>; projectDir: string; stepOutput?: (label: string) => string | undefined;
    citationRecord?: readonly Doc[]; checklistRecord?: readonly Doc[] },
): Promise<GuardRun> {
  const results: GuardResult[] = [];
  const lines = spec.checklist_version === CHECKLIST_VERSION ? markdownLines(input.report) : undefined;
  const checklist = lines && attorneyChecklist(lines);
  // Evidence declarations are verified separately and should not take up citation sampling slots.
  const evidenceLines = new Set(checklist?.flatMap(item => item.evidence.map(({ line }) => line)));
  const citationReport = lines?.map(({ raw, inContext }, i) => inContext || evidenceLines.has(i) ? "" : raw).join("\n") ?? input.report;
  for (const raw of spec.checks) {
    if ("decisionUnavailable" in ctx) {
      results.push({ guard: raw.guard, rubric: raw.guard, decision: "review",
        reason: `The decision model is unavailable (${ctx.decisionUnavailable}). A person must check this.`, items: [] });
      continue;
    }
    const c = fill(raw, input.params);
    const paths = (c.record ?? []).filter((p) => p && p.trim());
    let r: GuardResult;
    try {
      switch (c.guard) {
        case "citations": {
          const docs = input.citationRecord ? [...input.citationRecord] : loadDocs(paths, input.projectDir);
          for (const label of c.record_steps ?? []) {
            const t = input.stepOutput?.(label);
            if (t) docs.unshift({ name: `step ${label}`, text: t });
          }
          if (c.record_text?.trim()) docs.unshift({ name: "supplied facts", text: c.record_text });
          r = await citationGuard(ctx, citationReport, docs, { include: c.include,
            skip: c.skip,
            maxClaims: c.max_claims, unsupported: c.unsupported, strict: c.strict });
          break;
        }
        case "severity": r = await severityGuard(ctx, selectSections(input.report, c.include, c.skip), checklist); break;
        case "privilege": r = await privilegeGuard(ctx, input.report, loadDocs(paths, input.projectDir), c.privilege_holders || "counsel and the legal department", c.matter || undefined); break;
        case "signals": {
          const portfolio = c.portfolio ? loadDocs([c.portfolio], input.projectDir).map((d) => d.text).join("\n") : "";
          r = await signalGuard(ctx, input.report, loadDocs(paths, input.projectDir), portfolio);
          break;
        }
        case "coaching": r = await coachingGuard(ctx, input.report, c.include ?? []); break;
      }
    } catch (e) {
      r = { guard: c.guard, rubric: c.guard, decision: "review", reason: `The guard could not run (${(e as Error).message}); a person must check this.`, items: [] };
    }
    results.push(r);
  }
  if (checklist) results.push(checklistEvidenceGuard(checklist, input.checklistRecord ?? []));
  const decision = worst(results.map((r) => r.decision));
  const model = results.flatMap((r) => r.items).find((i) => i.result?.model)?.result?.model ?? "clef";
  const markdown = [
    "## Quality guards",
    "",
    ("decisionUnavailable" in ctx ? "The decision model is unavailable. Local quotation checks still apply. " :
      `Checked on this Mac by the decision model (${model}), not by the model that wrote this report. `) +
      "Pass: nothing found. Review: a person should look. Block: do not rely on the flagged text until it is verified.",
    "",
    ...results.map((r) => `- **${GUARD_TITLES[r.guard]}: ${LABEL[r.decision]}.** ${r.reason}`),
  ].join("\n");
  return { decision, markdown, results };
}
