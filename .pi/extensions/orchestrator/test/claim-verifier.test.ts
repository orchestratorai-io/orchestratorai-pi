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
