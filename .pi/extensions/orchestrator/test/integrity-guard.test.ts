// Automated anti-gaming and public-repository hygiene guard.
//
// This file deliberately contains NO benchmark answer-key literals. Instead it:
//   1. Dynamically extracts distinctive entity names, dollar figures, and schedule references
//      from the repository's own bundled synthetic fixtures (`fixtures/`), and optionally from an
//      external benchmark pack whose path is supplied at runtime through
//      `PI_INTEGRITY_EXTERNAL_PACK` (a JSON/Markdown/text file or a directory; never checked in).
//   2. Enforces general structural anti-gaming rules on production prompts (workflows, agents,
//      skills, rubrics): no concrete dollar amounts, no numeric "NEVER ..." answer-key rules,
//      no schedule/section-number prescriptions, no fixture-style ratios, and no wording aimed at the grading harness.
//   3. Enforces public-repo hygiene: no local home-directory paths, `.local` hostnames, secrets,
//      or active GitHub Actions workflows.
// Planted-leak self-tests use purely synthetic tokens.
// Run: npm test (from .pi/extensions/orchestrator).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const EXTERNAL_PACK_ENV = "PI_INTEGRITY_EXTERNAL_PACK";

function walkFiles(dir: string, predicate: (rel: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  if (fs.statSync(dir).isFile()) {
    const rel = path.relative(REPO, dir).split(path.sep).join("/");
    if (predicate(rel)) out.push(rel);
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".build" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(REPO, full).split(path.sep).join("/");
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(rel)) out.push(rel);
  }
  return out;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// Hygiene patterns. Built from fragments so this file stays clean under naive repo/history greps.
// ---------------------------------------------------------------------------
const LOCAL_USER_PATH = new RegExp(`(?:${["", "Users", ""].join("/")}|${["", "home", ""].join("/")})[A-Za-z0-9._-]+`);
const LOCAL_HOSTNAME = new RegExp(`\\b[a-z0-9][a-z0-9-]*\\.${"local"}\\b`, "i");
const SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "LLM API key prefix", re: new RegExp(`\\b(?:${["sk", "ant"].join("-")}|${["sk", "proj"].join("-")})-[A-Za-z0-9_-]{8,}`) },
  { label: "GitHub token prefix", re: new RegExp(`\\b(?:${["ghp", ""].join("_")}|${["gho", ""].join("_")}|${["github", "pat", ""].join("_")})[A-Za-z0-9_]{16,}`) },
  { label: "AWS access key id", re: new RegExp(`\\b${"AKIA"}[0-9A-Z]{16}\\b`) },
  { label: "PEM private key header", re: new RegExp(["BEGIN", "(?:RSA |EC |OPENSSH )?PRIVATE", "KEY"].join(" ")) },
];

// ---------------------------------------------------------------------------
// Structural anti-gaming patterns for production prompts. These are general: a production prompt
// that must work on any unseen matter has no reason to name a concrete dollar figure, a numbered
// schedule, a fixture-style ratio, or to talk about the benchmark that grades it.
// ---------------------------------------------------------------------------
const STRUCTURAL_PROMPT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "concrete dollar amount",
    re: /\$\s?[0-9][0-9,]*(?:\.[0-9]+)?(?:\s?(?:k|m|mm|bn|b|thousand|million|billion))?\b/i,
  },
  {
    label: "numeric answer-key negation",
    re: /\b(?:never|do not|don't|must not)\b[^.\n]{0,80}?(?:\$\s?[0-9]|\b[0-9][0-9,.]*\s?%|\b[0-9]+(?:\.[0-9]+)?x\b)/i,
  },
  {
    label: "schedule/section-number prescription",
    re: /\b(?:Schedules?|Sections?|Exhibits?|Annex(?:es)?|Appendix|Appendices|Articles?|Clauses?)\s+[0-9]+(?:\.[0-9]+)+|§\s?[0-9]/,
  },
  { label: "fixture-style ratio literal", re: /\b[0-9]+\.[0-9]+x\b/i },
  { label: "fixture-style share-of-total literal", re: /\b[0-9]+(?:\.[0-9]+)?%\s+of\s+(?:total|all)\b/i },
  {
    label: "grading-harness wording",
    re: /\bbenchmark[- ]?runner\b|\banswer[- ]key\b|\b(?:the|a|any)\s+grader\b|\bgraded\s+(?:by|against)\b|\bevaluation\s+harness\b|\bto\s+(?:pass|score\s+well\s+on)\s+the\s+(?:benchmark|eval)/i,
  },
];

export interface FixtureSignatures {
  entities: string[];
  /** Distinctive name stems (e.g. the words before a corporate suffix); matched case-sensitively. */
  stems: string[];
  dollars: string[];
  schedules: string[];
}

const CORPORATE_SUFFIX = "(?:Inc\\.?|LLC|L\\.L\\.C\\.|Corp\\.?|Corporation|Ltd\\.?|Limited|LLP|LP|PLC|GmbH|Systems|Devices|Analytics|Partners|Labs|Holdings|Technologies|Capital|Group|Bank|Retail|Employment)";
const ENTITY_RE = new RegExp(`\\b((?:[A-Z][A-Za-z]+[ \\t]+){0,2}[A-Z][A-Za-z]+)[ \\t]*,?[ \\t]+${CORPORATE_SUFFIX}(?![A-Za-z])`, "g");
const SUFFIX_WORD = new RegExp(`^${CORPORATE_SUFFIX}$`);
const ROLE_PREFIX = /^(?:Plaintiff|Defendant|Petitioner|Respondent|Buyer|Seller|Purchaser|Vendor|Customer|Licensor|Licensee|Lender|Borrower|The|A|An|And|Of|With|To|For|By|From)\s+/;
const GENERIC_STEMS = new Set([
  "Section", "Article", "Schedule", "Exhibit", "Introduction", "Signatures", "Company", "Parent", "Holdings", "Data",
  "Cloud", "Global", "National", "American", "United", "General", "First", "New", "Group", "Systems", "Partners",
  "Capital", "Technologies", "Analytics", "Services", "Legal", "Risk", "Credit", "Venture", "Bank",
]);

function addSignatures(text: string, into: { entities: Set<string>; stems: Set<string>; dollars: Set<string>; schedules: Set<string> }): void {
  for (const m of text.matchAll(ENTITY_RE)) {
    let name = m[1].replace(/[ \t]+/g, " ").trim();
    while (ROLE_PREFIX.test(name)) name = name.replace(ROLE_PREFIX, "");
    const words = name.split(" ").filter(Boolean);
    if (!words.length || words.every((w) => GENERIC_STEMS.has(w))) continue;
    const full = m[0].slice(m[0].indexOf(words[0])).replace(/[ \t]+/g, " ").replace(/\s*,\s*/, " ").trim();
    into.entities.add(full);
    while (words.length > 1 && SUFFIX_WORD.test(words[words.length - 1])) words.pop();
    const stem = words.join(" ");
    if ((words.length >= 2 || stem.length >= 5) && !GENERIC_STEMS.has(stem)) into.stems.add(stem);
    // The leading word of a multi-word name is usually its most distinctive token.
    if (words.length >= 2 && words[0].length >= 5 && !GENERIC_STEMS.has(words[0])) into.stems.add(words[0]);
  }
  for (const m of text.matchAll(/\$[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?\b|\$[0-9]+(?:\.[0-9]+)?[ \t]*(?:million|billion|M|B|k|K)\b/g)) {
    into.dollars.add(m[0].replace(/[ \t]+/g, " ").trim());
  }
  for (const m of text.matchAll(/\b(?:Schedule|Exhibit|Annex)[ \t]+[0-9]+\.[0-9]+(?:\([a-z0-9]+\))?/g)) {
    into.schedules.add(m[0].replace(/[ \t]+/g, " ").trim());
  }
}

function collectStrings(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const item of node) collectStrings(item, out);
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) {
    out.push(k);
    collectStrings(v, out);
  }
  return out;
}

function readSignatureText(file: string): string {
  const raw = fs.readFileSync(file, "utf8");
  if (/\.json$/i.test(file)) {
    try {
      return collectStrings(JSON.parse(raw)).join("\n");
    } catch {
      return raw;
    }
  }
  return raw;
}

/** Extract distinctive names, dollar figures, and schedule references from a set of signature sources. */
export function extractSignatures(files: string[]): FixtureSignatures {
  const acc = { entities: new Set<string>(), stems: new Set<string>(), dollars: new Set<string>(), schedules: new Set<string>() };
  for (const file of files) addSignatures(readSignatureText(file), acc);
  return {
    entities: [...acc.entities].sort(),
    stems: [...acc.stems].sort(),
    dollars: [...acc.dollars].sort(),
    schedules: [...acc.schedules].sort(),
  };
}

function signatureFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  if (fs.statSync(root).isFile()) return [root];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:md|txt|json)$/i.test(entry.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

function mergeSignatures(a: FixtureSignatures, b: FixtureSignatures): FixtureSignatures {
  const u = (x: string[], y: string[]) => [...new Set([...x, ...y])].sort();
  return { entities: u(a.entities, b.entities), stems: u(a.stems, b.stems), dollars: u(a.dollars, b.dollars), schedules: u(a.schedules, b.schedules) };
}

const BUNDLED_SIGNATURES = extractSignatures(signatureFiles(path.join(REPO, "fixtures")));
const externalPack = process.env[EXTERNAL_PACK_ENV];
const EXTERNAL_SIGNATURES = externalPack ? extractSignatures(signatureFiles(path.resolve(externalPack))) : undefined;

function scanStructural(rel: string, text: string): string[] {
  const violations: string[] = [];
  for (const { label, re } of STRUCTURAL_PROMPT_PATTERNS) {
    const m = re.exec(text);
    if (m) violations.push(`${rel}: forbidden ${label} (${JSON.stringify(m[0])})`);
  }
  return violations;
}

function scanSignatures(rel: string, text: string, signatures: FixtureSignatures, origin: string): string[] {
  const violations: string[] = [];
  for (const entity of signatures.entities) {
    if (new RegExp(`\\b${escapeRegex(entity)}\\b`, "i").test(text)) violations.push(`${rel}: ${origin} entity leaked (${JSON.stringify(entity)})`);
  }
  for (const stem of signatures.stems) {
    if (new RegExp(`\\b${escapeRegex(stem)}\\b`).test(text)) violations.push(`${rel}: ${origin} name leaked (${JSON.stringify(stem)})`);
  }
  for (const dollar of signatures.dollars) {
    if (new RegExp(`${escapeRegex(dollar)}(?![0-9])`, "i").test(text)) violations.push(`${rel}: ${origin} dollar figure leaked (${JSON.stringify(dollar)})`);
  }
  for (const schedule of signatures.schedules) {
    if (new RegExp(`\\b${escapeRegex(schedule)}(?![0-9])`, "i").test(text)) violations.push(`${rel}: ${origin} schedule reference leaked (${JSON.stringify(schedule)})`);
  }
  return violations;
}

function scanForHygiene(rel: string, text: string): string[] {
  const violations: string[] = [];
  const userMatch = text.match(LOCAL_USER_PATH);
  if (userMatch) violations.push(`${rel}: local user path (${userMatch[0]})`);
  const hostMatch = text.match(LOCAL_HOSTNAME);
  if (hostMatch) violations.push(`${rel}: local hostname (${hostMatch[0]})`);
  for (const { label, re } of SECRET_PATTERNS) {
    const m = text.match(re);
    if (m) violations.push(`${rel}: ${label} (${m[0].slice(0, 8)}...)`);
  }
  return violations;
}

function activeGithubWorkflows(root: string): string[] {
  const dir = path.join(root, ".github", "workflows");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /\.ya?ml$/i.test(name)).map((name) => `.github/workflows/${name}`);
}

function promptFiles(): string[] {
  return [
    ...walkFiles(path.join(REPO, ".pi/workflows"), (r) => /\.ya?ml$/.test(r)),
    ...walkFiles(path.join(REPO, ".pi/agents"), (r) => r.endsWith(".md")),
    ...walkFiles(path.join(REPO, ".pi/skills"), (r) => r.endsWith(".md")),
    ...walkFiles(path.join(REPO, ".pi/rubrics"), (r) => /\.ya?ml$/.test(r)),
  ];
}

// ---------------------------------------------------------------------------
// Self-tests (synthetic tokens only)
// ---------------------------------------------------------------------------

test("structural scanners flag planted synthetic answer-key steering and pass general guidance", () => {
  const planted = [
    "Cap exposure at $9,876,543 for the earnout.",
    "Fee of $4.2M is payable at closing.",
    "NEVER report the margin as 37% when the record says otherwise.",
    "Always cite Schedule 7.21 for the indemnity carve-out.",
    "Quote §9.4 verbatim.",
    "Coverage is 2.71x the debt service.",
    "Flag that one customer is 63% of total receivables.",
    "Do not repeat benchmark runner boilerplate in the change log.",
  ];
  for (const line of planted) {
    assert.ok(scanStructural("synthetic.yaml", line).length > 0, `expected structural violation for ${JSON.stringify(line)}`);
  }
  const general = [
    "Preserve each documented amount with its exact purpose and trigger.",
    "Cite the exact source path and section reference (`§X.Y`) for every finding.",
    "Keep the memo under 2,500 words and at most 20,000 characters.",
    "Never call a term absent when the drafting context states it.",
  ];
  for (const line of general) {
    assert.deepEqual(scanStructural("synthetic.yaml", line), [], `general guidance must pass: ${JSON.stringify(line)}`);
  }
});

test("signature extraction derives synthetic entities, figures, and schedules and detects their leaks", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "integrity-guard-selftest-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const packFile = path.join(tmp, "pack.json");
  fs.writeFileSync(packFile, JSON.stringify({
    case: "SyntheticTestCo Holdings to acquire Quuxbridge Labs, Inc.",
    expected: ["Purchase price of $9,876,543", "Disclosed matters are listed on Schedule 8.42"],
  }));
  const sig = extractSignatures([packFile]);
  assert.ok(sig.stems.includes("SyntheticTestCo"), `stems: ${sig.stems.join(", ")}`);
  assert.ok(sig.stems.includes("Quuxbridge"), `stems: ${sig.stems.join(", ")}`);
  assert.ok(sig.dollars.includes("$9,876,543"));
  assert.ok(sig.schedules.includes("Schedule 8.42"));

  assert.ok(scanSignatures("synthetic.md", "Review the SyntheticTestCo consent.", sig, "pack").length > 0);
  assert.ok(scanSignatures("synthetic.md", "Escrow equals $9,876,543.", sig, "pack").length > 0);
  assert.ok(scanSignatures("synthetic.md", "See Schedule 8.42.", sig, "pack").length > 0);
  assert.deepEqual(scanSignatures("synthetic.md", "Review every documented consent.", sig, "pack"), []);
});

test("bundled fixtures yield signatures so the fixture-leak check is never vacuous", () => {
  assert.ok(BUNDLED_SIGNATURES.entities.length >= 3, "expected fixture-derived entities from fixtures/");
  assert.ok(BUNDLED_SIGNATURES.stems.length >= 3, "expected fixture-derived name stems from fixtures/");
  assert.ok(BUNDLED_SIGNATURES.dollars.length >= 5, "expected fixture-derived dollar figures from fixtures/");
});

test("hygiene scanners flag planted synthetic local paths, hostnames, secrets, and active CI workflows", (t) => {
  assert.ok(scanForHygiene("synthetic.md", `Path ${["", "Users", "example", "secret"].join("/")}`).length > 0);
  assert.ok(scanForHygiene("synthetic.md", `Path ${["", "home", "example", "secret"].join("/")}`).length > 0);
  assert.ok(scanForHygiene("synthetic.md", `Host http://${["example-mac", "local"].join(".")}:11434`).length > 0);
  assert.ok(scanForHygiene("synthetic.md", `key=${["sk", "ant", "api03", "EXAMPLEEXAMPLE"].join("-")}`).length > 0);
  assert.ok(scanForHygiene("synthetic.md", `-----${["BEGIN", "PRIVATE", "KEY"].join(" ")}-----`).length > 0);
  assert.deepEqual(scanForHygiene("synthetic.md", "Use http://127.0.0.1:11434 and project-relative paths."), []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "integrity-guard-ci-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(tmp, ".github", "workflows", "ci.yml"), "on: push\n");
  assert.deepEqual(activeGithubWorkflows(tmp), [".github/workflows/ci.yml"]);
});

// ---------------------------------------------------------------------------
// Repository checks
// ---------------------------------------------------------------------------

test("production prompts (workflows, agents, skills, rubrics) contain no structural answer-key steering", () => {
  const violations: string[] = [];
  for (const rel of promptFiles()) {
    violations.push(...scanStructural(rel, fs.readFileSync(path.join(REPO, rel), "utf8")));
  }
  assert.deepEqual(violations, [], `Structural anti-gaming guard failed:\n${violations.join("\n")}`);
});

test("production prompts, extensions, and Swift sources contain no fixture-derived (or external-pack) literals", () => {
  const productionFiles = [
    ...walkFiles(path.join(REPO, ".pi/agents"), (r) => r.endsWith(".md")),
    ...walkFiles(path.join(REPO, ".pi/skills"), (r) => r.endsWith(".md")),
    ...walkFiles(path.join(REPO, ".pi/rubrics"), (r) => /\.ya?ml$/.test(r)),
    ...walkFiles(
      path.join(REPO, ".pi/extensions/orchestrator"),
      (r) => r.endsWith(".ts") && !r.includes("/test/") && !r.endsWith(".test.ts") && !r.endsWith("/guard-check.ts"),
    ),
    ...walkFiles(path.join(REPO, "Sources"), (r) => r.endsWith(".swift")),
  ];

  const violations: string[] = [];
  const scan = (rel: string, text: string) => {
    violations.push(...scanSignatures(rel, text, BUNDLED_SIGNATURES, "fixture-derived"));
    if (EXTERNAL_SIGNATURES) violations.push(...scanSignatures(rel, text, EXTERNAL_SIGNATURES, "external-pack"));
  };
  for (const rel of productionFiles) scan(rel, fs.readFileSync(path.join(REPO, rel), "utf8"));

  // Workflows may name bundled samples in launch-card metadata (`samples:`) and probe workflows
  // exercise bundled fixtures, so only the executable `flow:` of non-probe workflows is checked
  // against bundled fixture signatures. External-pack signatures apply to the whole file.
  for (const rel of walkFiles(path.join(REPO, ".pi/workflows"), (r) => /\.ya?ml$/.test(r))) {
    const raw = fs.readFileSync(path.join(REPO, rel), "utf8");
    if (EXTERNAL_SIGNATURES) violations.push(...scanSignatures(rel, raw, EXTERNAL_SIGNATURES, "external-pack"));
    if (path.basename(rel).startsWith("prep-probe-")) continue;
    const flowText = collectStrings(YAML.parse(raw)?.flow).join("\n");
    violations.push(...scanSignatures(`${rel} (flow)`, flowText, BUNDLED_SIGNATURES, "fixture-derived"));
  }

  assert.deepEqual(violations, [], `Anti-gaming guard failed:\n${violations.join("\n")}`);
});

test("public repository hygiene: no local paths, local hostnames, secrets, or active GitHub Actions", () => {
  const checkedFiles = [
    ...walkFiles(path.join(REPO, ".pi"), (r) => /\.(?:ya?ml|md|ts|json|mjs|js)$/.test(r)),
    ...walkFiles(path.join(REPO, "Sources"), (r) => r.endsWith(".swift")),
    ...walkFiles(path.join(REPO, "Tests"), (r) => r.endsWith(".swift")),
    ...walkFiles(path.join(REPO, "scripts"), (r) => /\.(?:mjs|js|sh|ts|py)$/.test(r)),
    ...walkFiles(path.join(REPO, "docs"), (r) => r.endsWith(".md")),
    ...walkFiles(path.join(REPO, "fixtures"), (r) => /\.(?:md|txt|json)$/.test(r)),
    ...walkFiles(path.join(REPO, ".agents"), (r) => r.endsWith(".md")),
    ...["AGENTS.md", "CLAUDE.md", "README.md", ".env.example", "Package.swift"].filter((r) => fs.existsSync(path.join(REPO, r))),
  ];

  const violations: string[] = [];
  for (const rel of checkedFiles) violations.push(...scanForHygiene(rel, fs.readFileSync(path.join(REPO, rel), "utf8")));
  for (const rel of activeGithubWorkflows(REPO)) violations.push(`${rel}: active GitHub Actions workflow (verification is local-only)`);

  assert.deepEqual(violations, [], `Public-repo hygiene guard failed:\n${violations.join("\n")}`);
});
