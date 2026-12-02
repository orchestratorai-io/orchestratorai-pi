import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatClaimVerificationBrief,
  parseRecordDocuments,
  parseScaledAmount,
  verifyDraftClaims,
} from "../claim-verifier.ts";

const docAlpha = {
  name: "room/01-msa.md",
  text: [
    "# Master Services Agreement",
    "Section 4.1 Fees: Annual subscription fee is $240,000 ($20,000 per month).",
    "Section 4.2 Liability Cap: Aggregate liability is capped at three months of fees paid.",
    "Article IV Confidentiality survives termination for thirty-six months.",
    "Exhibit A describes the service tiers.",
  ].join("\n"),
};

const docBeta = {
  name: "room/02-dpa.md",
  text: [
    "# Data Processing Addendum",
    "Section 6.3 Security Notice: Processor notifies Customer within 72 hours of a confirmed breach.",
    "Section 8.1 Subprocessors: Customer has 10 days to object.",
    "Note 2: Annual processing volume is $1,500,000 in covered transactions.",
  ].join("\n"),
};

test("parseScaledAmount parses currency, percentages, durations, and rejects ambiguous lowercase units", () => {
  assert.equal(parseScaledAmount("$5,000,000")?.value, 5_000_000);
  assert.equal(parseScaledAmount("$4.5M")?.value, 4_500_000);
  assert.equal(parseScaledAmount("-$2.4M")?.value, -2_400_000);
  assert.equal(parseScaledAmount("12.5%")?.unit, "percent");
  assert.equal(parseScaledAmount("60 days")?.unit, "day");
  assert.equal(parseScaledAmount("2025")?.isInteger4DigitYear, true);
  assert.equal(parseScaledAmount("6m"), undefined, "bare lowercase '6m' without '$' must not be parsed as 6 million");
});

test("verifyDraftClaims checks explicit arithmetic equations, percentage-of-base, and numeric restatements", () => {
  const valid = [
    "# Contract review — Synthetic",
    "## Executive summary",
    "At 3 months × $20,000/month = $60,000, the cap equals 25% of $240,000 ($60,000).",
    "Twelve (12) months of fees equals $240,000.",
    "Total adjustment: $10M - $2M = $8M.",
    "Ratio check: $12M / $4M = 3.0x.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docAlpha]), []);

  const invalid = [
    "# Contract review — Synthetic",
    "## Analysis",
    "Recommended escrow of 10% of $50,000,000 ($8,000,000) covers claims.",
    "Three months of fees: 3 months × $20,000/month = $90,000.",
    "The survival period is eighteen (12) months from closing.",
  ].join("\n");
  const issues = verifyDraftClaims(invalid, [docAlpha]);
  assert.equal(issues.filter((i) => i.kind === "arithmetic").length, 3);
  assert.ok(issues.some((i) => /10% of \$50,000,000.*\$5M/.test(i.message)));
  assert.ok(issues.some((i) => /\$60,000/.test(i.message)));
  assert.ok(issues.some((i) => /Contradictory numeric restatement/.test(i.message)));
});

test("verifyDraftClaims flags direction-of-change contradictions, sign flips, and wrong percentage changes without flagging calendar years", () => {
  const valid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "Revenue declined from 2024 to 2025 while accounts receivable increased from 60 to 116 days (93.3%).",
    "Gross margin declined from 65% to 60% (a 5% decrease) while operating cash flow fell from $4M to -$1M.",
    "Operating loss resulted in negative cash flow of -$1.5M.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docAlpha, docBeta]), []);

  const invalid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "Operating revenue increased from $12M to $9M over the period.",
    "Collection cycle decreased from 60 days to 116 days.",
    "Unit shipments grew from 100 to 120 (by 45%).",
    "The company generated positive operating cash flow of -$2.4M.",
  ].join("\n");
  const issues = verifyDraftClaims(invalid, [docAlpha, docBeta]);
  assert.ok(issues.some((i) => i.kind === "direction" && /increased from \$12M to \$9M/.test(i.message)));
  assert.ok(issues.some((i) => i.kind === "direction" && /decreased from 60 days to 116 days/.test(i.message)));
  assert.ok(issues.some((i) => i.kind === "arithmetic" && /45%.*20\.0%/.test(i.message)));
  assert.ok(issues.some((i) => i.kind === "direction" && /positive.*-\$2\.4M/.test(i.message)));
});

test("verifyDraftClaims catches hallucinated section/note citations while allowing [VERIFY] external references and proposed clauses", () => {
  const valid = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "Under Section 4.2 and Article IV of `room/01-msa.md`, the liability cap applies.",
    "Check Section 280G tax consequences [VERIFY].",
    "Proposed fallback language: add a new Section 12.9 requiring written consent.",
    "```text",
    "Section 99.9 shall govern proposed disputes.",
    "```",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docAlpha]), []);

  const invalid = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "Under Section 9.7 and Note 5, the vendor warrants uninterrupted uptime.",
    "See `room/99-invented.md` for full indemnity terms.",
  ].join("\n");
  const issues = verifyDraftClaims(invalid, [docAlpha, docBeta]);
  assert.ok(issues.some((i) => i.kind === "attribution" && /Section 9\.7/.test(i.message) && /Note 5/.test(i.message)));
  assert.ok(issues.some((i) => i.kind === "attribution" && /room\/99-invented\.md/.test(i.message)));
});

test("verifyDraftClaims catches cross-document attribution mismatches in both multi-file rooms and concatenated packets", () => {
  // Multi-file room: attributing Section 6.3 or $1,500,000 (from 02-dpa.md) to 01-msa.md
  const badRoom = [
    "# Due diligence — Synthetic",
    "## Risk matrix",
    "- `room/01-msa.md` Section 6.3 requires breach notification within 72 hours.",
    "- `room/01-msa.md` reports annual covered volume of $1,500,000.",
  ].join("\n");
  const roomIssues = verifyDraftClaims(badRoom, [docAlpha, docBeta]);
  assert.ok(roomIssues.some((i) => i.kind === "attribution" && /room\/01-msa\.md.*Section 6\.3.*room\/02-dpa\.md/.test(i.message)));
  assert.ok(roomIssues.some((i) => i.kind === "attribution" && /room\/01-msa\.md.*\$1,500,000.*room\/02-dpa\.md/.test(i.message)));

  // Valid cross-document reconciliation citing BOTH documents must NOT trigger a mismatch.
  const goodCrossDoc = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "- Reconciling `room/01-msa.md` Section 4.2 ($240,000) with `room/02-dpa.md` Section 6.3 ($1,500,000) shows exposure mismatch.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(goodCrossDoc, [docAlpha, docBeta]), []);

  // Multi-document concatenated packet with `# Source document:` headings
  const packet = {
    name: "contract-packet.md",
    text: `# Source document: msa.md\n\n${docAlpha.text}\n\n---\n\n# Source document: dpa.md\n\n${docBeta.text}\n`,
  };
  assert.equal(parseRecordDocuments([packet]).length, 2);
  const badPacket = "# Contract review — Synthetic\n\n## Arbitrator's synthesis\nUnder `msa.md` Section 8.1, Customer has 10 days to object.\n";
  const packetIssues = verifyDraftClaims(badPacket, [packet]);
  assert.ok(packetIssues.some((i) => i.kind === "attribution" && /msa\.md.*Section 8\.1.*dpa\.md/.test(i.message)));
});

test("formatClaimVerificationBrief orders sources deterministically and respects byte budgets", () => {
  const full = formatClaimVerificationBrief([docBeta, docAlpha], { maxBytes: 4096 });
  assert.ok(full);
  assert.ok(full.indexOf("room/01-msa.md") < full.indexOf("room/02-dpa.md"));
  assert.match(full, /--- SOURCE: room\/01-msa\.md ---/);

  const bounded = formatClaimVerificationBrief([docAlpha, { name: "room/03-huge.md", text: "X".repeat(2000) }], { maxBytes: 900 });
  assert.ok(bounded);
  assert.match(bounded, /room\/01-msa\.md/);
  assert.match(bounded, /omitted by byte budget: room\/03-huge\.md/);
});

test("verifyDraftClaims P2 fixes: cross-doc prose reference, verified verbatim quotes, Source-checked findings skip, Article V, and direction verb edge cases", () => {
  const docEscrow = {
    name: "room/03-spa.md",
    text: [
      "# Stock Purchase Agreement",
      "Article V Indemnification governs post-closing claims.",
      "Section 9.1 Escrow: Buyer holds $2,000,000 in escrow for twelve months.",
      "Historical note: fees grew from $10M to $8M due to a stated clerical table inversion.",
      "Formula note: 10% of $50,000,000 ($8,000,000) appears in the unadjusted appendix.",
    ].join("\n"),
  };

  // P2 #1: referencing a second document by acronym/title or separate structural ref must NOT false-flag,
  // and prose-only acronym mentions or separate sentences in a multi-sentence paragraph must NOT false-flag.
  const proseCrossDoc = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "- `room/01-msa.md` Section 4.2 caps fees while the SPA Section 9.1 holds $2,000,000 in escrow.",
    "- `room/01-msa.md` Section 4.2 interacts with Section 9.1 escrow holdback.",
    "- `room/01-msa.md` Section 4.2 caps liability while the Data Processing Addendum sets a $1,500,000 threshold.",
    "Annual covered volume is $1,500,000 across transactions. The MSA adds no separate processing protections.",
    "Annual covered volume is $1,500,000 across transactions. See `room/01-msa.md` for general service terms.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(proseCrossDoc, [docAlpha, docBeta, docEscrow]), []);

  // Still catches direct conjoined misattribution ("`01-msa.md` Section 4.2 and Section 6.3").
  const conjoinedBad = "# Due diligence — Synthetic\n## Risk matrix\n- `room/01-msa.md` Section 4.2 and Section 6.3 govern breach notice.\n";
  assert.ok(verifyDraftClaims(conjoinedBad, [docAlpha, docBeta]).some((i) => i.kind === "attribution" && /Section 6\.3/.test(i.message)));

  // P2 #2: verbatim source quotes containing contradictory arithmetic or direction must NOT be flagged.
  const quotedSourceError = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "The record literally states \"fees grew from $10M to $8M\" and \"10% of $50,000,000 ($8,000,000)\".",
    "> fees grew from $10M to $8M due to a stated clerical table inversion.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(quotedSourceError, [docEscrow]), []);

  // Unverified prose with the same error IS still flagged.
  const unquotedError = "# Due diligence — Synthetic\n## Findings\nOur analysis shows fees grew from $10M to $8M.\n";
  assert.ok(verifyDraftClaims(unquotedError, [docEscrow]).some((i) => i.kind === "direction"));

  // P2 #3: mechanically appended `## Source-checked findings` section is skipped cleanly.
  const sourceChecked = [
    "# Due diligence — Synthetic",
    "## Source-checked findings",
    "### Service level condition",
    "Source: `room/01-msa.md`",
    "Unverified note: 10% of $50,000,000 ($8,000,000) and fees grew from $10M to $8M.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(sourceChecked, [docAlpha]), []);

  // P2 #4: Article V (and Article X/XX) are matched and verified against the pinned record.
  const validArticleV = "# Contract review — Synthetic\n## Synthesis\nUnder Article V of `room/03-spa.md`, post-closing claims apply.\n";
  assert.deepEqual(verifyDraftClaims(validArticleV, [docEscrow]), []);
  const missingArticleV = "# Contract review — Synthetic\n## Synthesis\nUnder Article V of `room/01-msa.md`, indemnity applies.\n";
  assert.ok(verifyDraftClaims(missingArticleV, [docAlpha]).some((i) => i.kind === "attribution" && /Article V/.test(i.message)));

  // P2 #5: direction verb picker handles participles ("falling"), neutral transitions ("moving"),
  // unlisted participles ("drifting"), and multiple from/to spans in the same clause.
  const directionEdgeValid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "Revenue increased sharply, falling from $10M to $8M in Q4.",
    "Revenue increased in Q1, moving from $10M to $8M after reclassifying rebates.",
    "Revenue increased in Q1, drifting from $10M to $8M on seasonal timing.",
    "Revenue increased from $8M to $10M, and expenses shifted from $5M to $3M.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(directionEdgeValid, [docAlpha]), []);

  const directionEdgeInvalid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "Revenue increased sharply, falling from $8M to $10M in Q4.",
    "Revenue increased for hosting from $12M to $9M.",
  ].join("\n");
  const dirIssues = verifyDraftClaims(directionEdgeInvalid, [docAlpha]).filter((i) => i.kind === "direction");
  assert.equal(dirIssues.length, 2);
  assert.ok(dirIssues.some((i) => /falling from \$8M to \$10M/.test(i.message)));
  assert.ok(dirIssues.some((i) => /increased from \$12M to \$9M/.test(i.message)));
});

test("verifyDraftClaims enforces general semantic abstention: market-standard, unstated intent/motive, and cross-record silence claims", () => {
  const docTerms = {
    name: "room/01-terms.md",
    text: [
      "# Commercial Agreement",
      "## Governing Law",
      "This Agreement is governed by the laws of the State of New York.",
      "## Escrow",
      "Escrow: TBD (to be agreed prior to closing).",
      "## Confidentiality",
      "Confidential information shall be protected for thirty-six months.",
    ].join("\n"),
  };

  // Rejects unstated market-standard, counterparty motive, and false silence claims across read docs.
  const bad = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "- The liability cap is below market standard and deviates from industry practice.",
    "- Seller deliberately structured the schedule to evade liability and appears desperate to close.",
    "- The agreement is silent on governing law.",
    "- The deal room does not address breach notification.",
  ].join("\n");
  const issues = verifyDraftClaims(bad, [docTerms, docBeta]);
  const abstentions = issues.filter((i) => i.kind === "abstention");
  assert.ok(abstentions.some((i) => /below market standard/i.test(i.message)));
  assert.ok(abstentions.some((i) => /deliberately structured/i.test(i.message)));
  assert.ok(abstentions.some((i) => /governing law/i.test(i.message) && /room\/01-terms\.md/.test(i.message)));
  assert.ok(abstentions.some((i) => /breach notification/i.test(i.message) && /room\/02-dpa\.md/.test(i.message)));

  // Allows valid legal terms, [VERIFY]-marked external context, proposed clauses, TBD silence, single-doc scoped silence, and sub-detail silence.
  const valid = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "- Carve out fraud, willful misconduct, and intentional breach from the liability cap.",
    "- Assess whether this cap aligns with market standard [VERIFY].",
    "- The agreement is silent on escrow.",
    "- `room/01-terms.md` is silent on breach notification.",
    "- The agreement is silent on whether governing law overrides local privacy rules.",
    "- The agreement is silent on force majeure.",
    "- Proposed fallback language: Vendor shall maintain industry-standard security controls.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docTerms, docBeta]), []);
});
