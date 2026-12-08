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
  assert.ok(bounded.includes(docAlpha.text));
  assert.match(bounded, /1 source\(s\) excerpted, 0 omitted/);
  assert.ok(Buffer.byteLength(bounded) <= 900);
  const deepPath = "room/" + "archive/".repeat(40) + "agreement.md";
  const allOmitted = formatClaimVerificationBrief([{ name: deepPath, text: "X".repeat(2000) }], { maxBytes: 900 });
  assert.match(allOmitted ?? "", /0 source\(s\) excerpted, 1 omitted/);
  assert.doesNotMatch(allOmitted ?? "", /--- SOURCE:/);
});

test("OCR excerpt edges preserve UTF-8 when the byte window crosses a character", () => {
  const name = "ocr.txt";
  const text = "📄".repeat(1024);
  for (let maxBytes = 512; maxBytes < 520; maxBytes++) {
    const brief = formatClaimVerificationBrief([{ name, text }], { maxBytes });
    assert.ok(brief && Buffer.byteLength(brief) <= maxBytes);
    assert.match(brief, /--- SOURCE: ocr\.txt ---\n(?:📄)+\n\[Source text omitted by byte budget\.\]\n(?:📄)+\n--- END SOURCE: ocr\.txt ---/u);
  }
});

test("oversized verification sources contribute complete early and late UTF-8 lines", () => {
  const early = "The seller retained a café lease.";
  const late = "The revised notice was sent by courier. 📬";
  const text = [early, "The payment record is available.\r\n".repeat(2100), late].join("\r\n");
  const large = { name: "room/00-agreement.md", text };
  const maxBytes = 48 * 1024;
  const brief = formatClaimVerificationBrief([large, docAlpha], { maxBytes });
  assert.ok(brief);
  assert.ok(Buffer.byteLength(text) > 50 * 1024);
  assert.ok(Buffer.byteLength(brief) <= maxBytes);
  assert.ok(brief.includes(`${early}\r\n`));
  assert.ok(brief.includes(`\n${late}\n--- END SOURCE: ${large.name} ---`));
  assert.ok(brief.includes(docAlpha.text.trim()));
  assert.match(brief, /\[Source text omitted by byte budget\.\]/);
  assert.match(brief, /1 source\(s\) excerpted, 0 omitted/);
  assert.doesNotMatch(brief, /\uFFFD/);
  assert.equal(brief, formatClaimVerificationBrief([docAlpha, large], { maxBytes }));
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

test("verifyDraftClaims restores direction-check coverage for gerund objects and verified quoted endpoints without false positives", () => {
  const docMetrics = {
    name: "room/04-metrics.md",
    text: [
      "# Commercial Metrics",
      "Annual billing was $10M in 2024 and $8M in 2025.",
      "Operating cash flow was -$2.4M and gross margin was 60% and 65%.",
      "Historical table note: fees grew from $10M to $8M due to a clerical reversal.",
    ].join("\n"),
  };

  // False negatives restored: direct-object gerunds (`billing`, `pricing`, `billing/pricing`, `spending`)
  // and verified quoted numeric endpoints (`"$10M"`, `"$8M"`, `"60%"`, `"-2.4M"`).
  const bad = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "The company increased its billing from $12M to $9M.",
    "The vendor increased its pricing from $12M to $9M.",
    "The vendor increased its billing/pricing from $12M to $9M.",
    "The company increased annual spending from $12M to $9M.",
    "Revenue grew from \"$10M\" to $8M over the year.",
    "Revenue grew from \"$10M\" to \"$8M\" over the year.",
    "Gross margin fell from \"60%\" to \"65%\".",
    "The company reported positive operating cash flow of \"-$2.4M\".",
  ].join("\n");
  const dirIssues = verifyDraftClaims(bad, [docMetrics]).filter((i) => i.kind === "direction");
  assert.equal(dirIssues.length, 8);
  assert.ok(dirIssues.some((i) => /increased from \$12M to \$9M/.test(i.message)));
  assert.ok(dirIssues.some((i) => /grew from \$10M to \$8M/.test(i.message)));
  assert.ok(dirIssues.some((i) => /fell from 60% to 65%/.test(i.message)));
  assert.ok(dirIssues.some((i) => /positive.*-\$2\.4M/.test(i.message)));

  // Zero false positives on legitimate ranges, calendar years, comma-separated participial clauses, and verbatim source quotes.
  const valid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "The fee schedule ranges from \"$10M\" to \"$8M\" across tiers.",
    "Revenue declined from \"2024\" to \"2025\".",
    "Revenue increased in Q1, gradually retreating from $10M to $8M.",
    "The source literally states \"fees grew from $10M to $8M\".",
    "Proposed fallback language:",
    "- \"Vendor shall maintain industry-standard security controls under Section 12.9.\"",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docMetrics]), []);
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

test("verifyDraftClaims does not suppress attribution or abstention on factual bullets under a proposal header", () => {
  // Exact regression pattern: factual bullet under `Proposed fallback language:` must still flag both attribution and abstention.
  const factualUnderProposal = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "Proposed fallback language:",
    "- Existing Section 91 provides for retention of records. The cap is below market standard.",
  ].join("\n");
  const issues = verifyDraftClaims(factualUnderProposal, [docAlpha]);
  assert.deepEqual(issues.map((i) => i.kind).sort(), ["abstention", "attribution"]);
  assert.ok(issues.some((i) => i.kind === "attribution" && /Section 91/.test(i.message)));
  assert.ok(issues.some((i) => i.kind === "abstention" && /below market standard/i.test(i.message)));

  // Variant without "Existing" and mixed with a genuine proposed drafting bullet.
  const mixedBlock = [
    "# Contract review — Synthetic",
    "## Arbitrator's synthesis",
    "Proposed fallback language:",
    '- "Vendor shall maintain industry-standard security controls under Section 12.9."',
    "- Section 91 provides for retention of records. The cap is below market standard.",
    'Recommendation: Revise Section 92 to read "Buyer may terminate for convenience."',
  ].join("\n");
  const mixedIssues = verifyDraftClaims(mixedBlock, [docAlpha]);
  assert.ok(mixedIssues.some((i) => i.kind === "attribution" && /Section 91/.test(i.message) && /Section 92/.test(i.message)));
  assert.ok(!mixedIssues.some((i) => /Section 12\.9/.test(i.message)));
  assert.ok(mixedIssues.some((i) => i.kind === "abstention" && /below market standard/i.test(i.message)));
  assert.ok(!mixedIssues.some((i) => /industry-standard/i.test(i.message)));
});

test("verifyDraftClaims direction checks flag average-modified metrics and avoid retreating/retracing false positives", () => {
  const docRev = {
    name: "room/05-revenue.md",
    text: [
      "# Operating Summary",
      "Average revenue and billing figures are reported in millions.",
      "Payment volume fluctuated across quarters.",
    ].join("\n"),
  };

  // False negatives restored: adjective "average" and coordinated gerunds must NOT unbind directional verbs.
  const bad = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "The company increased average revenue from $10M to $8M.",
    "The company increased average billing from $10M to $8M.",
    "The company increased billing and marketing from $12M to $9M.",
  ].join("\n");
  const dirIssues = verifyDraftClaims(bad, [docRev]).filter((i) => i.kind === "direction");
  assert.equal(dirIssues.length, 3);
  assert.ok(dirIssues.some((i) => /increased from \$10M to \$8M/.test(i.message)));
  assert.ok(dirIssues.some((i) => /increased from \$12M to \$9M/.test(i.message)));

  // False positives eliminated: retreating/retracing/ranging predicates after an earlier upward verb.
  const valid = [
    "# Due diligence — Synthetic",
    "## Cross-document findings",
    "Payment volume increased and later began retreating from $10M to $8M.",
    "Payment volume increased then retreating from $10M to $8M.",
    "Payment volume increased and later began retracing from $10M to $8M.",
    "Payment volume increased then retracing from $10M to $8M.",
    "Revenue increased and now ranges from $10M to $8M.",
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(valid, [docRev]), []);
});

test("verifyDraftClaims grounds factual sentences after an operative sentence in the same proposal bullet", () => {
  const draft = [
    "Proposed fallback language:",
    "- Vendor shall maintain records. Section 91 provides for retention of records. The cap is regularly set to industry standard.",
  ].join("\n");
  const issues = verifyDraftClaims(draft, [docAlpha]);
  assert.deepEqual(issues.map(({ kind }) => kind).sort(), ["abstention", "attribution"]);
  assert.ok(issues.some(({ message }) => /Section 91/.test(message)));
  assert.ok(issues.some(({ message }) => /industry standard/.test(message)));

  const quotedDraft = [
    "Proposed fallback language:",
    '- "Vendor shall maintain records. Section 91 shall govern retention." The cap is regularly set to industry standard.',
  ].join("\n");
  assert.deepEqual(verifyDraftClaims(quotedDraft, [docAlpha]).map(({ kind }) => kind), ["abstention"]);
});

test("verifyDraftClaims does not bind a change range across an auxiliary and adverb chain", () => {
  const draft = "Payment volume increased and is now retracing from $10M to $8M.";
  assert.deepEqual(verifyDraftClaims(draft, [docAlpha]), []);
});

test("verifyDraftClaims never finds market wording across two separate sources", () => {
  const terms = { name: "room/01-terms.md", text: "# Terms\nPricing follows the market" };
  const annex = { name: "room/02-annex.md", text: "standard set out in the annex." };
  const draft = "# Review\n## Analysis\nThe pricing is market-standard.";
  const market = (docs: { name: string; text: string }[]) =>
    verifyDraftClaims(draft, docs).filter((issue) => issue.message.startsWith("Unsupported market-standard assertion"));
  assert.equal(market([terms, annex]).length, 1, "\"the market\" + \"standard set out\" is not market-standard wording");
  assert.equal(market([{ ...terms, text: terms.text + " standard." }, annex]).length, 0);
  assert.equal(market([terms, { ...annex, text: "Market standard terms are set out in the annex." }]).length, 0);
});
