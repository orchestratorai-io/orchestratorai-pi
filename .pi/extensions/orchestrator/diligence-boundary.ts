import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { Source } from "./follow-up-sources.ts";
import { locateVerbatimQuote } from "./guards.ts";
import { diagnoseQuote, foldQuoteMarks } from "./quote-repair.ts";
import { CORRUPT_FLOW, parseStoredObject } from "./stored-json.ts";

const HANDOFF_BYTES = 160 * 1024;
const INVENTORY_BYTES = 32 * 1024;
const RESULT_BYTES = 12 * 1024;
export const PIN_ERROR = "The diligence source is outside the pinned room or its pin could not be verified.";
const INVENTORY_ERROR = "Diligence inventory must identify distinct documents in the pinned room using unambiguous paths.";
const HANDOFF_ERROR = "The diligence handoff must contain one complete result for each pinned inventory entry.";
const UNSUPPORTED_PATH = "filename is ambiguous for the native read tool";
export const ROOM_BUDGET_ERROR = "The complete diligence handoff exceeds its room budget. Split the room into smaller reviews.";
export const INVENTORY_HEADER = "Diligence boundary: inventory v2";

export function hasPinnedInventory(flowJson: string | null): boolean {
  if (!flowJson) return false;
  const flow: any = parseStoredObject(flowJson, CORRUPT_FLOW);
  const root = flow.kind === "workflow" ? flow.body : flow;
  return root?.kind === "sequence" && root.steps?.some((step: { as?: string; task?: string }) =>
    step.as === "inventory" && step.task?.split(/\r?\n/u, 1)[0] === INVENTORY_HEADER);
}

type CoverageRow = { document: string; status: "accepted" | "missing" | "unsupported" | "excluded"; reason: string };

export class InventoryCoverageError extends Error {
  readonly coverage: CoverageRow[];

  constructor(message: string, coverage: CoverageRow[]) {
    super(message);
    this.coverage = coverage;
  }
}

function inventoryCoverage(pins: Source[], accepted: ReadonlySet<Source>, project: string): CoverageRow[] {
  return pins.map(pin => {
    const { document, state, reason } = pin;
    if (state === "searched") {
      if (!inventorySourcePath(pin, project)) return { document, status: "unsupported", reason: UNSUPPORTED_PATH };
      return accepted.has(pin)
        ? { document, status: "accepted", reason: "classified pinned readable document" }
        : { document, status: "missing", reason: "readable pinned document omitted from inventory" };
    }
    return {
      document,
      status: reason === "unsupported file type" ? "unsupported" : state === "excluded" ? "excluded" : "missing",
      reason: reason ?? state,
    };
  });
}

export type AnalystResult<Evidence = string> = {
  source: string;
  sourceSha256?: string;
  status: "reviewed" | Exclude<Source["state"], "searched">;
  title?: string;
  date?: string;
  parties: { name: Evidence; role: string }[];
  findings: { topic: string; severity: string; quote: Evidence; locator?: string; assessment?: string }[];
  missingMaterials: { material: string; quote: Evidence }[];
  unsupported: { question: string; reason: string }[];
};

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function unambiguousPath(value: unknown): value is string {
  // Reject control characters, line separators and spaces transformed by Pi's read tool.
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(value);
}

export function canonicalInventoryPath(input: unknown, cwd: string): string | undefined {
  if (!unambiguousPath(input)) return;
  const file = path.resolve(cwd, input);
  const relative = path.relative(cwd, file);
  if (unambiguousPath(file) && (input === file || input === relative || input === "./" + relative)) return file;
}

export function inventorySourcePath(source: Source, project: string): string | undefined {
  if (source.state === "searched" && unambiguousPath(source.document)) {
    return canonicalInventoryPath(source.document, project);
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function commonParentDir(dirs: readonly string[]): string | undefined {
  if (!dirs.length) return;
  let common = dirs[0];
  for (let i = 1; i < dirs.length; i++) {
    while (!isWithinRoot(dirs[i], common)) {
      const parent = path.dirname(common);
      if (parent === common) return;
      common = parent;
    }
  }
  return common === path.parse(common).root ? undefined : common;
}

function verifyOnDiskContainment(file: string, matterRoot: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const realFile = fs.realpathSync.native(file);
    const realRoot = fs.realpathSync.native(matterRoot);
    return isWithinRoot(realFile, realRoot);
  } catch {
    return false;
  }
}

/**
 * Resolve a read path strictly to one of the pinned readable sources (whether the pinned matter
 * room sits inside `projectDir` or in an external folder outside the project):
 * 1. Exact canonical absolute or cwd/project-relative paths (e.g. `room/01-doc.md`,
 *    `./room/01-doc.md`, `../external-room/01-doc.md`, or `/path/to/external-room/01-doc.md`).
 * 2. Safe unprefixed relative paths inside the pinned matter root (e.g. `01-doc.md` or
 *    `sub/01-doc.md`), only when strictly relative without traversal segments, staying within
 *    the pinned matter root (verified on disk), and
 *    uniquely matching exactly one pinned readable source (ambiguous names fail closed).
 */
export function resolvePinnedSourcePath(
  input: unknown,
  cwd: string,
  projectDir: string,
  allowedSources: readonly Source[],
  pinnedRoots?: readonly string[],
): string | undefined {
  if (!unambiguousPath(input)) return;
  const projectRoot = path.resolve(projectDir);
  const explicitRoots = (pinnedRoots ?? [])
    .filter((root): root is string => unambiguousPath(root))
    .map((root) => path.resolve(projectRoot, root));

  const resolvedCandidates: string[] = [];
  for (const source of allowedSources) {
    const file = inventorySourcePath(source, projectRoot);
    if (file) resolvedCandidates.push(file);
  }
  if (!resolvedCandidates.length) return;

  const inferredRoot = explicitRoots.length
    ? undefined
    : commonParentDir(resolvedCandidates.map((file) => path.dirname(file)));

  const pinnedEntries = new Map<string, string>();
  for (const file of resolvedCandidates) {
    let containmentRoot: string;
    let walkRoot: string;
    if (explicitRoots.length) {
      const matchedRoot = explicitRoots.find((root) => isWithinRoot(file, root));
      if (!matchedRoot) continue;
      containmentRoot = matchedRoot;
      walkRoot = file === matchedRoot ? path.dirname(matchedRoot) : matchedRoot;
    } else {
      walkRoot = inferredRoot && isWithinRoot(file, inferredRoot) ? inferredRoot : path.dirname(file);
      containmentRoot = walkRoot;
    }
    if (!verifyOnDiskContainment(file, containmentRoot)) continue;
    pinnedEntries.set(file, walkRoot);
  }
  if (!pinnedEntries.size) return;

  // 1. Exact canonical match relative to cwd or projectDir (or exact absolute path).
  for (const base of cwd === projectRoot ? [cwd] : [cwd, projectRoot]) {
    const direct = canonicalInventoryPath(input, base);
    if (direct && pinnedEntries.has(direct)) return direct;
  }

  // 2. Safe unprefixed relative match inside a pinned matter root (never escaping matter root).
  if (path.isAbsolute(input) || input.includes("\\")) return;
  const stripped = input.startsWith("./") ? input.slice(2) : input;
  if (!stripped) return;
  const segments = stripped.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return;

  const matches = new Set<string>();
  for (const [file, matterRoot] of pinnedEntries) {
    let dir = path.dirname(file);
    while (isWithinRoot(dir, matterRoot)) {
      const candidate = path.resolve(dir, stripped);
      const rel = path.relative(dir, candidate);
      if (candidate === file && rel === stripped && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        matches.add(file);
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

export function bindInventory(value: unknown, cwd: string, project: string, pins: Source[], verifyCoverage = false) {
  const documents = record(value)?.documents;
  if (!Array.isArray(documents) || (!verifyCoverage && !documents.length) || documents.length > 200) throw new Error(INVENTORY_ERROR);
  const bytes = jsonBytes(documents);
  if (bytes > INVENTORY_BYTES) throw new Error(ROOM_BUDGET_ERROR);
  const pinned = new Map<string, Source>();
  for (const source of pins) {
    const file = verifyCoverage ? inventorySourcePath(source, project) : path.resolve(project, source.document);
    if (file) pinned.set(file, source);
  }
  const seen = new Set<string>();
  const sources = documents.map(document => {
    const file = canonicalInventoryPath(record(document)?.path, cwd);
    if (!file) throw new Error(INVENTORY_ERROR);
    const source = pinned.get(file);
    if (!source || !unambiguousPath(source.document) || seen.has(file) ||
        source.reason === "hidden entry or folder README" || source.reason === "symbolic link") {
      throw new Error(INVENTORY_ERROR);
    }
    seen.add(file);
    return source;
  });
  const accepted = new Set(sources);
  const coverage = verifyCoverage ? inventoryCoverage(pins, accepted, project) : undefined;
  if (coverage) {
    if (pins.some(pin => pin.reason === "entry limit")) {
      throw new InventoryCoverageError("The pinned room exceeded the entry limit. Split the room into smaller reviews.", coverage);
    }
    const omitted = [...pinned.values()].filter(pin => !accepted.has(pin));
    if (omitted.length) {
      throw new InventoryCoverageError(
        "Diligence inventory omitted readable pinned documents: " + JSON.stringify(omitted.map(pin => pin.document)), coverage);
    }
    if (!sources.length) throw new InventoryCoverageError("The pinned room contains no readable documents.", coverage);
  }
  // Compact JSON below serializes the same inventory and findings arrays supplied to both stages.
  const coverageBytes = coverage ? jsonBytes(coverage) : 0;
  const perDocumentBytes = Math.min(RESULT_BYTES, Math.floor((HANDOFF_BYTES - bytes - coverageBytes - 128) / sources.length) - 1);
  if (perDocumentBytes <= 0) throw new Error(ROOM_BUDGET_ERROR);
  return { documents, sources, coverage, perDocumentBytes };
}

/**
 * Find a contiguous, delivered fragment of a rejected quote to offer for reconsideration. The
 * fragment is always exact source text. With `names`, only a fragment naming it verbatim counts.
 */
function exactQuoteExcerpt(source: string, rejected: string, witnessed: (value: string) => boolean, names?: string): string | undefined {
  const folded = foldQuoteMarks(source);
  const words = [...rejected.matchAll(/\S+/gu)];
  for (let count = words.length; count >= 4; count--) {
    for (let i = 0; i + count <= words.length; i++) {
      const last = words[i + count - 1];
      const excerpt = rejected.slice(words[i].index, last.index + last[0].length);
      if (/\r|\n/u.test(excerpt)) continue;
      const target = foldQuoteMarks(excerpt);
      for (let at = folded.indexOf(target); at >= 0; at = folded.indexOf(target, at + 1)) {
        const exact = source.slice(at, at + excerpt.length);
        if (names !== undefined && !locateVerbatimQuote(exact, names)) continue;
        if (witnessed(exact)) return exact;
      }
    }
  }
}

/** The longest run of a missing material's own words that its quotation names verbatim, if any. */
function namedMaterialFragment(material: string, quote: string): string | undefined {
  const words = [...material.matchAll(/\S+/gu)];
  for (let count = words.length; count >= 1; count--) {
    for (let i = 0; i + count <= words.length; i++) {
      const last = words[i + count - 1];
      const run = material.slice(words[i].index, last.index + last[0].length)
        .replace(/^[^\p{L}\p{N}$]+|[^\p{L}\p{N}%)]+$/gu, "")
        .replace(/^\((?=[^)]*$)|(?<=^[^(]*)\)$/gu, "");
      if (/[\p{L}\p{N}]{3}/u.test(run) && locateVerbatimQuote(quote, run)) return run;
    }
  }
}

/**
 * The result without optional title, date and locator values that are not verbatim, delivered
 * source text. The analyst is told to omit such metadata; dropping it here removes unverified
 * text instead of spending a whole resubmission on an optional field. Required fields and every
 * quotation are left for `resultProblem` to verify as before.
 */
export function withoutUnverifiedMetadata(result: AnalystResult, source: Source, witnessed: (value: string) => boolean): AnalystResult {
  if (source.state !== "searched") return result;
  const verified = (value: string) => locateVerbatimQuote(source.text, value) !== undefined && witnessed(value);
  const { title, date, ...rest } = result;
  return {
    ...rest,
    ...(title !== undefined && verified(title) ? { title } : {}),
    ...(date !== undefined && verified(date) ? { date } : {}),
    findings: result.findings.map(({ locator, ...finding }) =>
      locator !== undefined && verified(locator) ? { ...finding, locator } : finding),
  };
}

export function resultProblem(result: AnalystResult, source: Source, budget: number, witnessed: (value: string) => boolean): string | undefined {
  if (result.source !== source.document) {
    return `Use the exact pinned source path "${source.document}" (received "${result.source}"). Call pi_agents_submit_result again immediately with source set to "${source.document}".`;
  }
  if (result.sourceSha256 !== undefined && result.sourceSha256 !== source.sha256) return "Use the supplied source digest.";
  const bytes = jsonBytes({ ...result, sourceSha256: source.sha256 });
  if (bytes > budget) {
    return `The result exceeds this document's ${budget}-byte budget by ${bytes - budget} bytes after quote selections are expanded. Remove optional metadata and assessments first. Use shorter exact excerpts and combine terms supported by the same passage. Submit a native error if material findings cannot fit.`;
  }
  if (source.state !== "searched") {
    if (result.status !== source.state || result.title || result.date || result.parties.length ||
        result.findings.length || result.missingMaterials.length || result.unsupported.length) {
      return "Report only the supplied source path and unavailable status, with empty record lists.";
    }
    return;
  }
  if (result.status !== "reviewed") return "Use reviewed for a source supplied as readable.";
  if (!result.findings.length && !result.unsupported.length && !result.missingMaterials.length) {
    return "Submit the findings or record what the source could not establish in unsupported.";
  }
  const literals: [string, string][] = [
    ...(result.title !== undefined ? [["title", result.title] as [string, string]] : []),
    ...(result.date !== undefined ? [["date", result.date] as [string, string]] : []),
    ...result.parties.map(({ name }, i) => [`parties[${i}].name`, name] as [string, string]),
    ...result.findings.flatMap(({ quote, locator }, i) =>
      locator === undefined
        ? [[`findings[${i}].quote`, quote] as [string, string]]
        : [[`findings[${i}].quote`, quote] as [string, string], [`findings[${i}].locator`, locator] as [string, string]]),
    ...result.missingMaterials.map(({ quote }, i) => [`missingMaterials[${i}].quote`, quote] as [string, string]),
  ];
  const badLiterals = literals.filter(([, value]) => !locateVerbatimQuote(source.text, value));
  if (badLiterals.length) {
    const fields = badLiterals.slice(0, 6);
    const fieldNames = fields.map(([field]) => field).join(", ");
    const excerpts = fields.flatMap(([field, value]) => {
      if (!field.endsWith(".quote")) return [];
      // A missing material's quote must also name the material: prefer a fragment that does, and
      // never offer one that drops the name without saying so.
      const material = /^missingMaterials\[(\d+)\]/u.exec(field);
      const name = material ? result.missingMaterials[Number(material[1])]?.material : undefined;
      const naming = name?.trim() ? exactQuoteExcerpt(source.text, value, witnessed, name) : undefined;
      const excerpt = naming ?? exactQuoteExcerpt(source.text, value, witnessed);
      if (excerpt === undefined) return [];
      const named = name !== undefined && naming === undefined ? namedMaterialFragment(name, excerpt) : undefined;
      const note = name !== undefined && naming === undefined
        ? ` (does not name the material ${JSON.stringify(name.slice(0, 60))} verbatim; ${named === undefined ? "name the material only with words the final quotation contains" : `it names ${JSON.stringify(named)}, so use that as the material if this passage supports it`})`
        : "";
      return [`${field}: ${JSON.stringify(excerpt)}${note}`];
    });
    // Say where each rejected value departs from the delivered source and what the source says
    // there, so the next attempt fixes that spot instead of resubmitting the same text.
    const repairSources = [{ name: source.document, text: source.text }];
    const departures = fields.flatMap(([field, value]) => {
      const diagnosis = diagnoseQuote(value, repairSources, witnessed);
      return diagnosis ? [`${field} ${diagnosis}`] : [];
    });
    const guidance = (departures.length ? `\nWhere each rejected value departs from the pinned source:\n${departures.join("\n")}` : "") +
      (excerpts.length
        ? `\nExact delivered fragments. Use a fragment only if it supports the finding after any needed narrowing:\n${excerpts.join("\n")}`
        : "");
    const suffix = ` Fix field(s): ${fieldNames}. Omit invalid optional title/date/locator fields. Replace rejected quotes with exact contiguous text or an offered selectionId. If no exact evidence supports a finding, record the unresolved question in unsupported. Call pi_agents_submit_result with the corrected object.${guidance}`;
    return badLiterals.some(([, value]) => value.trim() && source.text.includes(value))
      ? "Copy source fields and quotation text verbatim on whole words; a submitted value appears only inside longer words of the pinned original." + suffix
      : "Copy source fields and quotation text verbatim from the pinned original." + suffix;
  }
  const unwitnessed = literals.filter(([, value]) => !witnessed(value));
  if (unwitnessed.length) {
    const fields = unwitnessed.slice(0, 6).map(([field]) => field).join(", ");
    return `Read the pinned source lines supporting each submitted source field and quotation. Unread field(s): ${fields}.`;
  }
  const badMissing = result.missingMaterials
    .map(({ material, quote }, i) => {
      if (locateVerbatimQuote(quote, material)) return undefined;
      const named = namedMaterialFragment(material, quote);
      const hint = named === undefined
        ? "its quotation names none of these words"
        : `its quotation names only ${JSON.stringify(named)}`;
      return `missingMaterials[${i}].material (${JSON.stringify(material.slice(0, 60))}: ${hint})`;
    })
    .filter((entry): entry is string => entry !== undefined);
  if (badMissing.length) {
    return `Each missing material must be named verbatim, on whole words, in its supporting quotation. Fix: ${badMissing.slice(0, 4).join(", ")}. Keep the same quotation and copy the material name from its words, or quote one exact passage that both names the material and states it is missing, or move unresolved questions to unsupported, then call pi_agents_submit_result again.`;
  }
}

export function completeHandoff(inventory: ReturnType<typeof bindInventory>, findings: unknown): string {
  if (!Array.isArray(findings) || findings.length !== inventory.sources.length) throw new Error(HANDOFF_ERROR);
  const bundle = { documents: inventory.documents, findings, coverage: inventory.coverage };
  if (jsonBytes(bundle) > HANDOFF_BYTES) throw new Error(ROOM_BUDGET_ERROR);
  for (const [index, source] of inventory.sources.entries()) {
    const result = record(findings[index]);
    if (!result || result.sourceSha256 !== source.sha256) throw new Error(HANDOFF_ERROR);
    for (const field of ["parties", "findings", "missingMaterials", "unsupported"]) {
      if (!Array.isArray(result[field]) || result[field].some(value => !record(value))) throw new Error(HANDOFF_ERROR);
    }
    const problem = resultProblem(result as AnalystResult, source, inventory.perDocumentBytes, () => true);
    if (problem) throw new Error(`${HANDOFF_ERROR} ${problem}`);
  }
  return JSON.stringify(bundle);
}

// Check the saved task schema so a resumed UUID-only flow still receives UUIDs.
const SHORT_QUOTE_SCHEMA = "^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|q[0-9a-f]{16})$";

export function allowsShortQuoteIds(flowJson: string | null): boolean {
  if (!flowJson) return false;
  const flow: any = parseStoredObject(flowJson, CORRUPT_FLOW);
  const root = flow.kind === "workflow" ? flow.body : flow;
  const analyst = root?.kind === "sequence"
    ? root.steps?.find((step: { label?: string }) => step.label === "analyse")?.body
    : undefined;
  const quote = analyst?.json?.properties?.findings?.items?.properties?.quote;
  return quote?.anyOf?.some((option: { properties?: { selectionId?: { pattern?: string } } }) =>
    option.properties?.selectionId?.pattern === SHORT_QUOTE_SCHEMA) ?? false;
}

type SelectionSchema = {
  type?: string;
  pattern?: string;
  properties?: Record<string, SelectionSchema>;
  items?: SelectionSchema;
  anyOf?: SelectionSchema[];
  enum?: string[];
};

/** Narrow the model's choices for this request, keeping the native result schema intact. */
export function projectDiligenceReferenceChoices(parameters: object, issued: Record<ExactSelection["kind"], string[]>): object {
  const projected = structuredClone(parameters) as SelectionSchema;
  const result = projected.properties?.result?.properties;
  function narrow(field: SelectionSchema | undefined, ids: string[]) {
    if (!Array.isArray(field?.anyOf) || !field.anyOf.some(option => option.type === "string")) return;
    field.anyOf = field.anyOf.flatMap(option => {
      const id = option.properties?.selectionId;
      if (id?.type !== "string") return [option];
      const pattern = id.pattern === undefined ? undefined : new RegExp(id.pattern, "u");
      const eligible = ids.filter(value => (!pattern || pattern.test(value)) && (!id.enum || id.enum.includes(value)));
      return eligible.length
        ? [{ ...option, properties: { ...option.properties, selectionId: { ...id, enum: eligible } } }]
        : [];
    });
  }
  narrow(result?.parties?.items?.properties?.name, issued.party);
  narrow(result?.findings?.items?.properties?.quote, issued.quote);
  narrow(result?.missingMaterials?.items?.properties?.quote, issued.quote);
  return projected;
}

export function shortQuoteId(scope: string, selectionId: string): string {
  return "q" + createHash("sha256").update(JSON.stringify([scope, selectionId])).digest("hex").slice(0, 16);
}

type Range = { start: number; end: number };

export type ExactSelection = { kind: "party" | "quote"; start: string; end?: string };

const QUOTE_SPAN_MAX = 400;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Partition verified lines into exact excerpts without splitting tokens at the size boundary. */
export function* deliveredQuoteSpans(source: string, page: Range, scope: string[]) {
  let lineStart = page.start;
  for (const line of source.slice(page.start, page.end).split("\n")) {
    for (const { segment, index } of sentences.segment(line)) {
      const offset = lineStart + index;
      let first = -1;
      let last = -1;
      for (const word of segment.matchAll(/\S+/gu)) {
        const end = word.index + word[0].length;
        if (first >= 0 && end - first > QUOTE_SPAN_MAX) {
          yield quoteSpan(source, offset + first, offset + last, scope);
          first = -1;
        }
        if (word[0].length > QUOTE_SPAN_MAX) continue;
        if (first < 0) first = word.index;
        last = end;
      }
      if (first >= 0) yield quoteSpan(source, offset + first, offset + last, scope);
    }
    lineStart += line.length + 1;
  }
}

function quoteSpan(source: string, start: number, end: number, scope: string[]) {
  const hex = createHash("sha256").update(JSON.stringify([...scope, start, end])).digest("hex");
  const selectionId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { selectionId, text: source.slice(start, end) };
}


/** Whether `value` occurs in `source` on whole words, entirely inside one of `ranges`. */
export function deliveredWholeWords(source: string, ranges: Range[], value: string): boolean {
  for (let at = locateVerbatimQuote(source, value); at; at = locateVerbatimQuote(source, value, at.start + 1)) {
    const { start, end } = at;
    if (ranges.some(range => range.start <= start && end <= range.end)) return true;
  }
  return false;
}

/**
 * Copy one value from a verified delivered range, starting and ending on whole words. An anchor
 * pair includes all intervening text; a pair with more than one whole-word end in reach is ambiguous.
 */
export function selectExactText(source: string, pages: Range[], { kind, start, end }: ExactSelection): string | undefined {
  const limit = kind === "party" ? 160 : 450;
  if (!start.trim() || start.length > limit || (end !== undefined && (!end.trim() || end.length > limit))) return;
  if (end === undefined) return deliveredWholeWords(source, pages, start) ? start : undefined;
  let selected: string | undefined;
  for (const page of pages) {
    for (let first = source.indexOf(start, page.start); first !== -1; first = source.indexOf(start, first + 1)) {
      const reach = Math.min(first + limit, page.end);
      if (first + start.length > reach) break;
      const ends: number[] = [];
      for (let last = source.indexOf(end, first + start.length); last !== -1 && last + end.length <= reach; last = source.indexOf(end, last + 1)) {
        const span = source.slice(first, last + end.length);
        if (locateVerbatimQuote(source, span, first)?.start === first) ends.push(last);
      }
      if (!ends.length) continue;
      const candidate = source.slice(first, ends[0] + end.length);
      if (ends.length > 1 || (selected !== undefined && candidate !== selected)) return;
      selected = candidate;
    }
  }
  return selected;
}
type ReadInput = { offset?: unknown; limit?: unknown };

export function validReadRange({ offset = 1, limit = 1 }: ReadInput): boolean {
  return typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0 &&
    typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0;
}

/** Confirm that the read output contains exact pinned lines at the requested offset. */
export function deliveredRead(
  source: string, input: ReadInput, content: string, details: unknown,
): Range | undefined {
  if (!validReadRange(input)) return;
  const lines = source.split("\n");
  const first = Number(input.offset ?? 1) - 1;
  const end = Math.min(first + Number(input.limit ?? lines.length), lines.length);
  if (first >= end) return;
  const truncation = record(record(details)?.truncation);
  let delivered: string;
  if (truncation) {
    const page = truncation.content;
    if (truncation.firstLineExceedsLimit || typeof page !== "string" || !page.trim()) return;
    const pageEnd = first + page.split("\n").length;
    if (pageEnd > end || page !== lines.slice(first, pageEnd).join("\n")) return;
    // These are the two continuation notices emitted by the pinned Pi read tool.
    const limit = truncation.truncatedBy === "lines" ? "" : truncation.truncatedBy === "bytes" ? " (50.0KB limit)" : undefined;
    if (limit === undefined ||
        content !== `${page}\n\n[Showing lines ${first + 1}-${pageEnd} of ${lines.length}${limit}. Use offset=${pageEnd + 1} to continue.]`) return;
    delivered = page;
  } else {
    const page = lines.slice(first, end).join("\n");
    const notice = end < lines.length ? `\n\n[${lines.length - end} more lines in file. Use offset=${end + 1} to continue.]` : "";
    if (content !== page + notice) return;
    delivered = page;
  }
  if (!delivered.trim()) return;
  const start = first + lines.slice(0, first).reduce((length, line) => length + line.length, 0);
  // The pinned line separator is also known when a native page ends at a line boundary.
  return { start, end: start + delivered.length };
}

export function rememberDelivery(ranges: Range[], page: Range, source: string): Range[] {
  const merged: Range[] = [];
  for (const range of [...ranges, page].sort((a, b) => a.start - b.start)) {
    const prior = merged.at(-1);
    if (prior && (range.start <= prior.end || (range.start === prior.end + 1 && source[prior.end] === "\n"))) {
      prior.end = Math.max(prior.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}
