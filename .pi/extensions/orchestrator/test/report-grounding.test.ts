import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { extractAnalystJson } from "../diligence-analyst.ts";
import { resultProblem } from "../diligence-boundary.ts";
import { buildVerifiedDiligenceQuotes, closestSourceLine, EMPTY_TURN_PROMPT, extractAdaptedMarkdown, registerReportGrounding, sanitizeUnverifiedQuotes, validateReportGrounding } from "../report-grounding.ts";
import { createSourceManifest } from "../follow-up-sources.ts";
import { RunStore } from "../store.ts";
import { RESULT_RECOVERY_PROMPT } from "../submission-recovery.ts";

const sampleDoc = {
  name: "room/01-agreement.md",
  text: [
    "# Services Agreement",
    "Effective January 15, 2026.",
    "Liability is capped at three months of fees paid under the applicable order.",
    "Service credits are the sole and exclusive remedy for availability failures.",
  ].join("\n"),
};

const financeRecord = {
  name: "room/financing.md",
  text: [
    "The seller note is payable in installments.",
    "The bridge loan is unsecured.",
    "The inventory loan is secured by warehouse stock.",
    "The equipment loan is secured if the pledge takes effect.",
    "The working capital loan has no collateral.",
    "The parties may issue an unsecured seller note instead.",
    "Facility A is secured by equipment.",
    "Facility B is unsecured.",
    "The asset loan is not secured by inventory.",
    "The unsecured refinancing loan matures upon closing.",
  ].join("\n"),
};

test("DD checklist headings and prose require express collateral status for the same instrument", () => {
  const draft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — **Unsecured Counterparty Exposure**: The seller note is payable in installments.",
    '  Evidence: `room/financing.md` — "The seller note is payable in installments."',
    "## Negotiation strategy",
    "The primary liability is an unsecured seller note.",
    "The equipment loan is secured.",
    "The inventory loan remains unsecured.",
    "The asset loan is unsecured.",
    "Because the deferred note is unsecured, Buyer should require a lien.",
    "The seller note has no collateral, per the agreement.",
  ].join("\n");
  const issues = validateReportGrounding(draft, [financeRecord], {
    checkChecklist: true,
    extraRecordText: "The seller note is unsecured.",
  });
  assert.deepEqual(issues.map(({ kind }) => kind), Array(7).fill("abstention"));
  assert.match(issues[0].message, /Unsecured Counterparty Exposure/);
  assert.match(issues[1].message, /unsecured seller note/);
  assert.match(issues[2].message, /equipment loan is secured/);
  assert.match(issues[3].message, /inventory loan remains unsecured/);
  assert.match(issues[4].message, /asset loan is unsecured/);
  assert.match(issues[5].message, /deferred note is unsecured/);
  assert.match(issues[6].message, /seller note has no collateral/);
});

test("Deal Memo preserves documented collateral status and non-assertive discussion", () => {
  const draft = [
    "# Deal memo - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — **Unsecured exposure**: The bridge loan is payable before closing.",
    '  Evidence: `room/financing.md` — "The bridge loan is unsecured."',
    "## Indemnification",
    "The unsecured bridge loan must be repaid.",
    "The inventory loan is secured.",
    "Facility A is secured.",
    "Facility B is unsecured.",
    "The refinancing loan is unsecured.",
    "The asset loan is not secured by inventory.",
    "There is no unsecured term loan.",
    "The company does not have an unsecured loan.",
    "No evidence of an unsecured note was supplied.",
    "No document confirms that the seller note is unsecured.",
    "Confirm whether any document states that the seller note is unsecured.",
    "No debt is secured.",
    "If Facility A is secured, confirm the effective filing date.",
    "Confirm whether Facility A is secured.",
    "Because Facility B is unsecured, review cash needs.",
    "The secured party filed financing statements.",
    "The seller note is secured; provided that the pledge takes effect.",
    "## Unsecured credit exposure",
    "## Unsecured data exposure",
    "## Unsecured debt risk",
    "The working capital loan is uncollateralised.",
    "The seller note's collateral status is not stated in the record.",
    "Confirm whether the seller note is unsecured.",
    "The seller note is unsecured if the pledge lapses.",
    "Recommendation: Consider an unsecured seller note as a fallback.",
    "The buyer secured financing before signing.",
    "Is the seller note unsecured?",
    "The seller note is unsecured [VERIFY].",
    'The draft cites "The bridge loan is unsecured."',
    "```text",
    "The seller note is unsecured.",
    "```",
  ].join("\n");
  assert.deepEqual(validateReportGrounding(draft, [financeRecord], { checkChecklist: true }), []);
});

test("collateral proof cannot come from another instrument or a secondary Deal Memo summary", () => {
  const contrary = { name: "room/amendment.md", text: "The bridge loan is secured by inventory." };
  const draft = "# Deal memo - Synthetic\n\nThe bridge loan is unsecured.";
  const findCollateral = (docs: typeof financeRecord[], summaryOnly = false) =>
    validateReportGrounding(draft, docs, { checkChecklist: true, summaryOnly })
      .filter(({ kind }) => kind === "abstention");
  assert.equal(findCollateral([financeRecord, contrary]).length, 1);
  const cited = draft.slice(0, -1) + ", per `room/financing.md`.";
  assert.equal(validateReportGrounding(cited, [financeRecord, contrary], { checkChecklist: true })
    .filter(({ kind }) => kind === "abstention").length, 1);
  assert.equal(findCollateral([financeRecord], true).length, 1);
  assert.deepEqual(findCollateral([financeRecord]), []);
  assert.deepEqual(validateReportGrounding(draft, [contrary]), []);
});

test("DD and Deal Memo ground factual collateral prose after bold labels", () => {
  const cases = [
    ["The seller note is unsecured and unverified.", /seller note is unsecured/],
    ["- **Issue:** The seller note is unsecured and unverified.", /seller note is unsecured/],
    ["* [x] **Issue:** The seller note is unsecured.", /seller note is unsecured/],
    ["* [ ] HIGH — **Issue:** The seller note is unsecured.", /seller note is unsecured/],
    ["- [ ] **HIGH** — **Issue:** The seller note is unsecured.", /seller note is unsecured/],
    ["1. __Finding__: The equipment loan is secured.", /equipment loan is secured/],
    ["**Collateral status:** The bridge loan is unsecured."],
    ["**Observation:** The inventory loan is secured."],
    ["**Issue:** Confirm whether the seller note is unsecured."],
    ["**Issue:** Is the seller note unsecured?"],
    ["**Issue:** The seller note is secured if the pledge takes effect."],
    ["**Issue:** No document confirms that the seller note is unsecured."],
    ["**Issue:** The status of the seller note is unverified."],
    ["**Issue:**"],
    ["**Issue:** Secured financing may be a fallback."],
    ["**Proposal:** The seller note is unsecured."],
    ["**Assumption:** The seller note is unsecured."],
    ["**Recommendation:** Consider an unsecured seller note as a fallback."],
    ["**Quote:** \"The bridge loan is unsecured.\""],
    ["**Issue:** The buyer secured financing before signing."],
  ] as const;

  for (const workflow of ["Due diligence", "Deal memo"]) {
    for (const [line, expected] of cases) {
      const draft = `# ${workflow} - Synthetic\n\n## Financial analysis\n\n${line}`;
      const issues = validateReportGrounding(draft, [financeRecord], { checkChecklist: true });
      if (expected) {
        assert.deepEqual(issues.map(({ kind }) => kind), ["abstention"], line);
        assert.match(issues[0].message, expected, line);
      } else {
        assert.deepEqual(issues, [], line);
      }
    }
  }

  const fromSummary = "# Deal memo - Synthetic\n\n**Issue:** The bridge loan is unsecured.";
  assert.match(validateReportGrounding(fromSummary, [financeRecord], { checkChecklist: true, summaryOnly: true })[0]?.message ?? "", /Unsupported collateral status/);
});

test("Deal Memo keeps a Seller retention cap conditional on insurance coverage", () => {
  const policy = {
    name: "room/coverage.md",
    text: [
      "The Buyer bears the retention under the policy.",
      "Seller-side indemnification exposure for general warranty breaches is capped at the insurance retention ($72,000) to the extent covered by the policy.",
      "Seller's indemnity for general warranties is capped at $4 million under the general indemnity limit.",
    ].join("\n"),
  };
  const heading = "# Deal memo - Synthetic\n\n## Indemnification\n\n";
  const overreach = "If the insurer denies a claim or excludes it entirely, Buyer bears the entire risk because Seller's contractual indemnity for general warranties is capped at $72K.";
  const check = (body: string, sources = [policy], summaryOnly = false) =>
    validateReportGrounding(heading + body, sources, { checkChecklist: true, summaryOnly });

  const issues = check(overreach);
  assert.deepEqual(issues.map(({ kind }) => kind), ["abstention"]);
  assert.match(issues[0].message, /retention cap.*only.*covered/i);

  for (const supported of [
    "The Seller's indemnity for general warranties is capped at $72K to the extent covered by the policy.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is capped at $4 million.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is still capped at $72K only when covered by the policy.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is capped at $72K only for covered claims.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is capped at $72K or $4 million depending on coverage.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is capped at $72K to $4 million depending on claim type.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is unresolved, but its tax exposure is capped at $72K.",
    "If the insurer excludes the claim, Seller's exposure is uncapped; if covered by the policy, Seller's indemnity for general warranties is capped at $72K.",
    "If the insurer excludes the claim, Buyer bears uncovered loss, while Seller's indemnity for general warranties (for covered claims) is capped at $72K.",
    "If the insurer denies a claim, Seller's indemnity for general warranties is capped at $72K if coverage is established.",
    "If the insurer denies a claim and the escrow agreement limits or excludes it, Seller's indemnity for general warranties is capped at $72K.",
    "Except when the insurer excludes the claim, Seller's indemnity for general warranties is capped at $72K.",
    "If the policy never excludes the claim, Seller's indemnity for general warranties is capped at $72K.",
    "If the claim is not excluded from the policy, Seller's indemnity for general warranties is capped at $72K.",
    "If no claim is excluded from the policy, Seller's indemnity for general warranties is capped at $72K.",
    "If neither the insurer nor any other policy excludes the claim, Seller's indemnity for general warranties is capped at $72K.",
    "If a claim is covered unless the insurer excludes it, Seller's indemnity for general warranties is capped at $72K.",
    "If the escrow agreement excludes the claim and insurance covers it, Seller's indemnity for general warranties is capped at $72K.",
    "If the insurer excludes the claim, verify whether Seller's indemnity for general warranties is capped at $72K.",
    "If the insurer excludes the claim, do not assume Seller's indemnity for general warranties is capped at $72K.",
    "If the insurer excludes the claim, we should not assume Seller's indemnity for general warranties is capped at $72K.",
    "If the insurer excludes the claim, neither Buyer's nor Seller's liability for general warranties is capped at $72K.",
    "If the insurer excludes the claim, Seller's indemnity for general warranties is not capped at $72K.",
    "If the insurer excludes the claim, Buyer's own contractual liability is capped at $72K.",
  ]) {
    assert.deepEqual(check(supported), [], supported);
  }

  const independentCap = {
    name: "room/indemnity.md",
    text: "Seller's indemnity for general warranties is capped at $72K even for claims excluded from the policy.",
  };
  assert.deepEqual(check(overreach, [policy, independentCap]), []);
  const alternativeLimit = "Seller's aggregate liability under the indemnity provision shall not exceed $72,000 even for excluded claims.";
  assert.deepEqual(check(overreach, [policy, { ...independentCap, text: alternativeLimit }]), []);
  const conditional = policy.text.split("\n")[1];
  assert.deepEqual(check(overreach, [{ ...policy, text: `${conditional.slice(0, -1)}; ${alternativeLimit}` }]), []);
  assert.deepEqual(check(overreach, [policy, { ...independentCap, text: `Seller's proposal: ${alternativeLimit}` }]).map(({ kind }) => kind), ["abstention"]);
  const alternateCoverage = policy.text.replace("to the extent covered by", "only to the extent covered under");
  assert.deepEqual(check(overreach, [{ ...policy, text: alternateCoverage }]).map(({ kind }) => kind), ["abstention"]);
  const restatedCoverage = "Seller's indemnity for general warranties is capped at $72K only for covered claims.";
  assert.deepEqual(check(overreach, [{ ...policy, text: `${policy.text}\n${restatedCoverage}` }]).map(({ kind }) => kind), ["abstention"]);
  assert.deepEqual(check(overreach, [{ ...policy, text: "The Buyer bears the $72,000 insurance retention." }]), []);
  const unrelatedRetention = "Seller-side indemnification exposure for general warranty breaches is capped at the retention ($72,000) only for covered claims.";
  assert.deepEqual(check(overreach, [{ ...policy, text: unrelatedRetention }]), []);
  assert.deepEqual(check(overreach, [policy], true), []);
});

test("Deal Memo grounds automatic earnout forfeiture in an express pinned provision", () => {
  const threshold = "The earn-out is payable only if customer retention reaches 84% at the measurement date nine months after closing.";
  const formula = "Customer retention is calculated using the earn-out formula in Schedule 7, which the parties must agree and attach before signing.";
  const doc = { name: "room/purchase-terms.md", text: threshold + "\n" + formula };
  const assertion = "Failure to complete Schedule 7 will cause automatic forfeiture of the earn-out.";
  const heading = "# Deal memo - Synthetic\n\n";
  const checklist = "## Attorney review focus\n\n" +
    "- [ ] HIGH — The earn-out requires 84% customer retention; " +
    assertion[0].toLowerCase() + assertion.slice(1) + "\n" +
    `  Evidence: \`${doc.name}\` — "${threshold}"`;
  const check = (body: string, sources = [doc], summaryOnly = false) =>
    validateReportGrounding(heading + body, sources, { checkChecklist: true, summaryOnly });

  for (const draft of [assertion, checklist]) {
    const issues = check(draft);
    assert.deepEqual(issues.map(({ kind }) => kind), ["abstention"], draft);
    assert.match(issues[0].message, /Schedule 7.*forfeiture.*purchase-terms\.md/);
  }

  for (const body of [
    "The parties must agree the earn-out formula in Schedule 7 before signing.",
    "If customer retention is below 84% at the measurement date, the earn-out is not payable.",
    "Failure to complete Schedule 7 may cause loss of the earn-out.",
    "Failure to complete Schedule 7 will cause automatic forfeiture of the earn-out only if separately agreed.",
    "Failure to complete Schedule 7 will cause automatic forfeiture of the earn-out [VERIFY].",
    "Confirm whether failure to complete Schedule 7 will cause automatic forfeiture of the earn-out.",
    "Recommendation: Failure to complete Schedule 7 will cause automatic forfeiture of the earn-out.",
    "The buyer disputes the seller's assertion that failure to complete Schedule 7 will cause automatic forfeiture of the earn-out.",
    "If the parties adopt the buyer's proposal, the earn-out terms will change; failure to complete Schedule 7 will cause automatic forfeiture of the earn-out.",
    "Failure to complete Schedule 7 will cause automatic forfeiture of the earn-out; subject to separate agreement.",
  ]) {
    assert.deepEqual(check(body), [], body);
  }

  const amendment = `This amendment supplements \`${doc.name}\`.`;
  const additionalTerm = {
    name: "room/earnout-amendment.md",
    text: amendment + "\nThe seller waives its right to the earn-out if the parties fail to complete Schedule 7 before signing.",
  };
  assert.deepEqual(check(assertion, [doc, additionalTerm]), []);
  assert.deepEqual(check(assertion, [doc, { ...additionalTerm, text: amendment + "\nThe earn-out will terminate if Schedule 7 is incomplete at signing." }]), []);
  assert.deepEqual(check(assertion, [{ ...doc, text: "Schedule 7 concerns unrelated equipment." }]), []);
  assert.deepEqual(check(assertion, [{ ...doc, text: "The parties are discussing the earn-out formula, and the equipment list in Schedule 7 must be attached before signing." }]), []);
  assert.deepEqual(check(assertion, [{ ...doc, text: "The earn-out formula is in Schedule 7, and the buyer must complete its diligence before signing." }]), []);
  assert.deepEqual(check(assertion, [doc, { ...doc, name: "room/separate-agreement.md" }]), []);
  assert.deepEqual(check(assertion, [doc], true), []);
});

const earnoutTerms = {
  name: "room/acquisition.md",
  text: "The earn-out formula is specified in Appendix 4, which the parties must finalise before execution.",
};
const earnoutForfeiture = "Failure to finalise Appendix 4 will trigger automatic forfeiture of the earn-out";
const afterSemicolon = earnoutForfeiture[0].toLowerCase() + earnoutForfeiture.slice(1) + ".";
const linkedEarnoutRider = `This rider supplements \`${earnoutTerms.name}\`.\n\n`;
const checkEarnoutForfeiture = (body: string, sources = [earnoutTerms]) =>
  validateReportGrounding("# Deal memo - Synthetic\n\n" + body, sources, { checkChecklist: true });

test("earnout forfeiture may be documented by the same attachment without repeating the payment label", () => {
  const clear = "Failure to finalise Appendix 4 before execution causes automatic forfeiture of the seller's payment rights.";
  for (const clause of [
    clear,
    "Completion of Appendix 4 is a condition precedent to payment.",
    "Unless Appendix 4 is finalised before execution, the seller's right to payment lapses.",
  ]) {
    assert.deepEqual(checkEarnoutForfeiture(earnoutForfeiture + ".", [
      { ...earnoutTerms, text: earnoutTerms.text + "\n" + clause },
    ]), [], clause);
  }
  assert.deepEqual(checkEarnoutForfeiture(earnoutForfeiture + ".", [
    earnoutTerms,
    { name: "room/rider.md", text: linkedEarnoutRider + "## Earnout rider\n\n" + clear },
  ]), []);
});

test("unrelated forfeiture clauses do not ground an earnout claim", () => {
  const proposed = earnoutForfeiture + ".";
  const linkedCases = [
    "Failure to complete Schedule 3 will cause forfeiture of the earn-out.",
    "Failure to finalise Appendix 4 before execution causes automatic forfeiture of the equipment deposit.",
    "The earn-out is forfeited if the seller breaches the non-compete. Appendix 4 lists the metric.",
    "The earn-out will be forfeited if the seller breaches the non-compete; the parties must also finalise Appendix 4.",
    "## Earnout rider\n\nFailure to finalise Appendix 4 does not cause forfeiture of the seller's payment rights.",
    "## Earnout rider\n\n### Retention formula\n\nPayment terms are open.\n\n## Equipment rider\n\nFailure to finalise Appendix 4 causes forfeiture of the equipment deposit.",
  ];
  const unlinked = "## Earnout terms for separate acquisition\n\n" +
    "Failure to finalise Appendix 4 before execution causes automatic forfeiture of the earn-out.";
  for (const text of [...linkedCases.map(clause => linkedEarnoutRider + clause), unlinked]) {
    assert.deepEqual(checkEarnoutForfeiture(proposed, [
      earnoutTerms, { name: "room/other-terms.md", text },
    ]).map(({ kind }) => kind), ["abstention"], text);
  }
});

test("earnout forfeiture checks preserve semicolon retractions and conditions", () => {
  const qualified = [
    earnoutForfeiture + "; however, the agreement does not state that consequence.",
    earnoutForfeiture + "; only if the rider is executed.",
    earnoutForfeiture + "; absent a joint election to defer.",
    earnoutForfeiture + "; provided the parties execute the separate rider.",
    "Provided the earn-out rider is adopted; " + afterSemicolon,
    "Absent an agreement on the earn-out rider; " + afterSemicolon,
  ];
  for (const body of qualified) assert.deepEqual(checkEarnoutForfeiture(body), [], body);
  for (const body of [
    earnoutForfeiture + ".",
    "The earn-out is assessed following closing; " + afterSemicolon,
  ]) {
    assert.deepEqual(checkEarnoutForfeiture(body).map(({ kind }) => kind), ["abstention"], body);
  }
});

test("scheduled litigation cannot inherit an escrow waterfall stated for fundamental representations", () => {
  const grant = "Sellers shall indemnify the buyer for losses on matters disclosed in Schedule 8 (Litigation) after an adverse judgment or settlement.";
  const fundamental = "Claims for breach of fundamental representations are recoverable first from escrow and then directly from the sellers.";
  const original = { name: "room/acquisition-terms.md", text: grant + "\n" + fundamental };
  const claim = "Matters disclosed in Schedule 8 resulting in a judgment or settlement are recoverable first from escrow, then directly against sellers.";
  const check = (body: string, sources = [original], summaryOnly = false) =>
    validateReportGrounding("# Deal memo - Synthetic\n\n" + body, sources, { checkChecklist: true, summaryOnly });
  const checklist = "## Attorney review focus\n\n- [ ] HIGH — " + claim +
    `\n  Evidence: \`${original.name}\` — "${grant}"`;

  for (const body of [claim, checklist]) {
    const issues = check(body);
    assert.deepEqual(issues.map(({ kind }) => kind), ["abstention"], body);
    assert.match(issues[0].message, /Schedule 8.*fundamental representations.*acquisition-terms\.md/i);
  }
  for (const body of [
    fundamental,
    "Matters disclosed in Schedule 8 may trigger several indemnity after an adverse judgment or settlement.",
    "Confirm whether matters disclosed in Schedule 8 are recoverable first from escrow, then directly against sellers.",
    "Unlike matters disclosed in Schedule 8, claims for breach of fundamental representations are recoverable first from escrow and then directly from the sellers.",
    "Matters disclosed in Schedule 8 are excluded, while fundamental representations are recoverable first from escrow and then directly from the sellers.",
    "Under a proposed fallback, matters disclosed in Schedule 8 would be recoverable first from escrow, then directly against sellers.",
    claim.replace(".", " only if the parties add a separate recovery clause."),
    claim.replace(".", "; however, the agreement does not establish that recovery sequence."),
    claim.replace(".", " [VERIFY]."),
  ]) {
    assert.deepEqual(check(body), [], body);
  }

  const expresslyApplies = "For matters disclosed in Schedule 8, indemnity payments come first from the escrow account; the seller pays any unpaid balance directly.";
  const generalOrder = "All indemnified claims are recoverable first from escrow and then directly from the sellers.";
  const sharedOrder = "Claims for breach of fundamental representations and scheduled litigation claims are recoverable first from escrow and then directly from the sellers.";
  const generalEscrow = "The escrow account is a primary source of recourse for indemnification claims.";
  assert.deepEqual(check(claim, [{ ...original, text: original.text + "\n" + expresslyApplies }]), []);
  assert.deepEqual(check(claim, [{ ...original, text: original.text + "\n" + generalOrder }]), []);
  assert.deepEqual(check(claim, [{ ...original, text: grant + "\n" + sharedOrder }]), []);
  assert.deepEqual(check(claim, [{ ...original, text: original.text + "\n" + generalEscrow }])
    .map(({ kind }) => kind), ["abstention"]);
  assert.deepEqual(check(claim, [{ ...original, text: grant }]), []);
  assert.deepEqual(check(claim, [original, { name: "room/amendment.md", text: expresslyApplies }]), []);
  assert.deepEqual(check(claim, [original], true), []);
});

const litigationTrigger = "The sellers shall indemnify buyer for matters disclosed in Schedule 12 (Litigation) after an adverse judgment or settlement.";
const fundamentalOrder = "Indemnification claims for breach of fundamental representations shall be recoverable first from escrow, then directly against sellers.";
const litigationClaim = "Matters disclosed in Schedule 12 are recoverable first from escrow, then directly against sellers.";
const litigationClaimLower = litigationClaim[0].toLowerCase() + litigationClaim.slice(1);
const litigationSource = { name: "room/transfer-agreement.md", text: litigationTrigger + "\n" + fundamentalOrder };
const checkLitigation = (body: string, sources = [litigationSource]) =>
  validateReportGrounding("# Deal memo - Synthetic\n\n" + body, sources, { checkChecklist: true });
const litigationAbstentions = (body: string, sources = [litigationSource]) =>
  checkLitigation(body, sources).filter(({ kind }) => kind === "abstention");

test("scheduled litigation recovery distinguishes disclaimers and actual assertions", () => {
  for (const draft of [
    "The agreement does not establish that " + litigationClaimLower,
    "Do not assume, however, that " + litigationClaimLower,
    "No " + litigationClaimLower,
    "Neither tax claims nor " + litigationClaimLower,
    "There is no basis to conclude that " + litigationClaimLower,
  ]) {
    assert.deepEqual(litigationAbstentions(draft), [], draft);
  }
  for (const draft of [
    litigationClaim,
    "Matters disclosed in Schedule 12 are not subject to the general cap and are recoverable first from escrow, then directly against sellers.",
    "The agreement does not specify fraud recovery, but " + litigationClaimLower,
  ]) {
    assert.equal(litigationAbstentions(draft).length, 1, draft);
  }
});

test("scheduled litigation recognizes a shared recovery order when litigation is the first subject", () => {
  const order = "Matters disclosed in Schedule 12 and claims for breach of fundamental representations are recoverable first from escrow, then directly against sellers.";
  assert.deepEqual(litigationAbstentions(litigationClaim, [
    { ...litigationSource, text: litigationTrigger + "\n" + order },
  ]), []);
});

test("scheduled litigation recognizes alternative recovery terms in the same original", () => {
  for (const term of [
    "Amounts on matters disclosed in Schedule 12 are paid first from the escrow account and thereafter by the sellers directly.",
    "For matters disclosed in Schedule 12 the buyer shall draw first on the escrow account and may pursue the sellers directly for any excess.",
    "Payment is first from escrow; the sellers remain personally liable for any shortfall.",
    "Payment shall first be made from the escrow account. The sellers shall then pay any unpaid balance.",
    "Payment is first from escrow.\nThe sellers remain personally liable for the shortfall.",
  ]) {
    assert.deepEqual(litigationAbstentions(litigationClaim, [
      { ...litigationSource, text: litigationSource.text + "\n" + term },
    ]), [], term);
  }
  for (const term of [
    "Litigation indemnity is payable first from escrow. By contrast, the sellers remain personally liable for the shortfall on fraud claims.",
    "Litigation indemnity is payable first from escrow. The sellers do not pay any shortfall.",
    "Matters disclosed in Schedule 12 are not recoverable first from escrow, then directly against sellers.",
    "Neither the scheduled matters nor fraud claims are recoverable first from escrow, then directly against sellers.",
    "Payment shall not be paid first from escrow. The sellers remain personally liable for any shortfall.",
    "Litigation indemnity is payable first from escrow.\n## Fraud\nThe sellers remain personally liable for any shortfall.",
  ]) {
    assert.equal(litigationAbstentions(litigationClaim, [
      { ...litigationSource, text: litigationSource.text + "\n" + term },
    ]).length, 1, term);
  }
  const separate = { name: "room/separate-terms.md", text: "Sellers remain personally liable for any shortfall." };
  assert.deepEqual(litigationAbstentions(litigationClaim, [
    { ...litigationSource, text: litigationSource.text + "\nPayments are first from escrow." }, separate,
  ]), []);
});

test("scheduled litigation does not borrow the subject of a contrastive clause", () => {
  for (const draft of [
    "Matters disclosed in Schedule 12 have an adverse-judgment trigger; by contrast, fraud claims are recoverable first from escrow and then directly from the sellers.",
    "Matters disclosed in Schedule 12 are indemnified after settlement, but fraud claims are recoverable first from escrow and then directly from sellers.",
    "Matters disclosed in Schedule 12 are indemnified after settlement; fraud claims are recoverable first from escrow and then directly from sellers.",
  ]) {
    assert.deepEqual(litigationAbstentions(draft), [], draft);
  }
  assert.equal(litigationAbstentions("Fraud has separate terms; " + litigationClaimLower).length, 1);
});

test("trailing retention does not determine a post-closing earnout", () => {
  const future = "The earn-out is payable only if the customer retention rate reaches 92% on the date that is fifteen months after closing.";
  const gross = "Trailing gross revenue retention (GRR) was approximately 86.5%.";
  const net = "Historical net revenue retention (NRR) was 106%.";
  const doc = { name: "room/payment-terms.md", text: [future, gross, net].join("\n") };
  const heading = "# Deal memo - Synthetic\n\n";
  const loss = "Historical GRR was 86.5%, so the earn-out will be forfeited if gross revenue retention is selected.";
  const gain = "Trailing NRR is 106%, meaning the earn-out will be paid if NRR governs.";
  const checklist = "## Attorney review focus\n\n- [ ] HIGH — " + loss + `\n  Evidence: \`${doc.name}\` — "${gross}"`;
  const check = (body: string, sources = [doc], summaryOnly = false) =>
    validateReportGrounding(heading + body, sources, { checkChecklist: true, summaryOnly });
  const findings = (body: string, sources = [doc], summaryOnly = false) =>
    check(body, sources, summaryOnly).filter(issue => issue.kind === "abstention");

  for (const body of [loss, gain, checklist]) {
    const issues = findings(body);
    assert.equal(issues.length, 1, body);
    assert.match(issues[0].message, /historical.*post-closing.*payment-terms\.md/i);
  }
  for (const body of [
    "Trailing gross revenue retention (GRR) was approximately 86.5%.",
    "Historical NRR was 106%, above the stated 92% threshold.",
    "Historical GRR was 86.5%, so the earn-out may be forfeited if GRR governs.",
    "Historical GRR was 86.5%, so the earn-out will be forfeited if the same rate is measured after closing.",
    "Historical GRR was 86.5%, so the earn-out will be forfeited if GRR governs and retention stays at that level.",
    "Historical GRR was 86.5%, so the earn-out would be forfeited if gross revenue retention is selected.",
    "Historical GRR was 86.5%, so the earn-out will be forfeited if NRR governs.",
    "Historical GRR was 86%, so the earn-out will be forfeited if GRR governs.",
    loss.slice(0, -1) + " [VERIFY].",
    "Do not assume that historical GRR was 86.5%, so the earn-out will be forfeited if GRR governs.",
    "If the actual retention is below 92% on the measurement date, the earn-out will be forfeited.",
    "Historical GRR was 86.5%; actual post-closing retention determines payment.",
  ]) {
    assert.deepEqual(findings(body), [], body);
  }

  const usesPastRate = "The earn-out is payable only if historical customer retention exceeds 92%. Closing payment is made fifteen months after the signing date.";
  const separateReporting = "The earn-out is payable only if customer retention reaches 92% before signing, and management reports customer retention on the date that is fifteen months after closing.";
  const stipulation = "For the earn-out, the historical GRR is deemed the measurement-date retention rate.";
  assert.deepEqual(findings(loss, [{ ...doc, text: [usesPastRate, gross].join("\n") }]), []);
  assert.deepEqual(findings(loss, [{ ...doc, text: [usesPastRate, future, gross].join("\n") }]), []);
  assert.deepEqual(findings(loss, [{ ...doc, text: [separateReporting, gross].join("\n") }]), []);
  assert.deepEqual(findings(loss, [{ ...doc, text: doc.text + "\n" + stipulation }]), []);
  assert.deepEqual(findings(loss, [{ ...doc, text: gross }, { name: "room/later-terms.md", text: future }]), []);
  assert.deepEqual(findings(loss, [doc], true), []);
});

test("a checklist term rejection identifies the rates missing from its selected quote", () => {
  const threshold = "The retention payment requires at least 94% eligible volume.";
  const observation = "Historical eligible volume was 87% for renewals and 103% for expansions.";
  const sources = [{ name: "room/payment.md", text: `${threshold}\n${observation}` }];
  const heading = "# Deal memo - Synthetic\n\n## Attorney review focus\n\n";
  const item = "- [ ] HIGH — The threshold is 94%, compared with 87% for renewals and 103% for expansions.";
  const evidence = (quote: string) => `  Evidence: \`room/payment.md\` — "${quote}"`;
  const check = (body: string) => validateReportGrounding(heading + body, sources, { checkChecklist: true });

  const historical = check(`${item}\n${evidence(observation)}`);
  assert.deepEqual(historical.map(({ kind }) => kind), ["checklist"]);
  assert.match(historical[0].message, /quote does not state: 94%\./);
  assert.match(historical[0].message, /split independently supported terms into separate checklist items/);

  const contractual = check(`${item}\n${evidence(threshold)}`);
  assert.deepEqual(contractual.map(({ kind }) => kind), ["checklist"]);
  assert.match(contractual[0].message, /quote does not state: 87%, 103%\./);

  const split = [
    "- [ ] HIGH — The retention payment requires 94% eligible volume.",
    evidence(threshold),
    "- [ ] MEDIUM — Historical eligible volume was 87% for renewals and 103% for expansions.",
    evidence(observation),
  ].join("\n");
  assert.deepEqual(check(split), []);
});

test("a checklist term rejection distinguishes conflicting claim and quote wording", () => {
  const consistent = "The service guarantee lasts two (2) years after delivery.";
  const inconsistent = "The warranty lasts two (3) years after delivery.";
  const replacement = "The warranty remains in force for twenty-four months after delivery.";
  const sources = [{ name: "room/service.md", text: [consistent, inconsistent, replacement].join("\n") }];
  const check = (claim: string, quote: string) => validateReportGrounding([
    "# Due diligence - Synthetic", "", "## Attorney review focus", "",
    `- [ ] HIGH — ${claim}`, `  Evidence: \`room/service.md\` — "${quote}"`,
  ].join("\n"), sources, { checkChecklist: true }).find(({ kind }) => kind === "checklist")?.message ?? "";

  assert.match(check("The guarantee lasts twenty (22) months.", consistent), /item text contains inconsistent or malformed/i);
  const quoteProblem = check("The warranty lasts two years.", inconsistent);
  assert.match(quoteProblem, /Evidence quote contains inconsistent or malformed/i);
  assert.match(quoteProblem, /Replace it with a different exact excerpt/);
  assert.equal(check("The warranty lasts two years.", replacement), "");
  assert.match(check("The warranty lasts two (4) years.", inconsistent), /Evidence quote contains inconsistent or malformed/i);
  assert.match(check("The guarantee lasts one business day.", consistent), /quote does not state: 1 business day\./);
  const repeated = "Notice takes two business days. The grace period is three months. Cure takes five days. Escalation takes seven hours. Review takes nine weeks. Notice takes two business days.";
  assert.match(check(repeated, consistent), /quote does not state: 2 business days, 3 months, 5 days, 7 hours and 1 more\./);
  assert.equal(check("The guarantee lasts twenty-four months.", consistent), "");
});

test("validateReportGrounding accepts verbatim checklist evidence and inline quotes", () => {
  const draft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability is capped at three months of fees.",
    "  Evidence: `room/01-agreement.md` — \"Liability is capped at three months of fees paid under the applicable order.\"",
    "- [ ] MEDIUM — Review open schedule.",
    "  Evidence: unavailable",
    "## Deal-breaker analysis",
    "The agreement states that \"Service credits are the sole and exclusive remedy for availability failures.\" as of January 15, 2026.",
    "Proposed fallback language:",
    "```text",
    "Aggregate liability shall be capped at twelve months of fees paid or payable.",
    "```",
  ].join("\n");
  assert.deepEqual(validateReportGrounding(draft, [sampleDoc], { checkChecklist: true }), []);
});

test("checklist items need their own indented Evidence line even when the report quotes the source", () => {
  const evidence = 'Evidence: `room/01-agreement.md` — "Service credits are the sole and exclusive remedy for availability failures."';
  const draft = [
    "# Deal memo - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Review the limits on remedies.",
    `  ${evidence}`,
    `- [ ] MEDIUM — Confirm the availability remedy. ${evidence}`,
    "- [ ] LOW — Verify the availability schedule.",
    evidence,
  ].join("\n");
  const check = (report: string) => validateReportGrounding(report, [sampleDoc], { checkChecklist: true });
  const issues = check(draft);
  assert.deepEqual(issues.map(({ kind }) => kind), ["checklist"]);
  assert.match(issues[0].message, /2, 3.*indented Evidence line/);

  const corrected = draft.replace(`remedy. ${evidence}`, `remedy.\n  ${evidence}`)
    .replace(`schedule.\n${evidence}`, "schedule.\n  Evidence: unavailable");
  assert.deepEqual(check(corrected), []);
});

test("explicit inline quote attribution binds to the named original", () => {
  const originals = [
    { name: "room/delivery notes.md", text: "The carrier keeps all signed handover receipts." },
    { name: "room/storage.md", text: "The warehouse logs every incoming pallet." },
  ];
  const quote = `"${originals[0].text}"`;
  const packet = { name: "packet.md", text: originals.map(({ name, text }) => `# Source document: ${name}\n\n${text}`).join("\n\n") };
  for (const [title, sources] of [["Due diligence", originals], ["Deal memo", [packet]]] as const) {
    const check = (line: string) => validateReportGrounding(`# ${title}\n## Findings\n${line}`, sources);
    assert.deepEqual(check(`**Source:** \`room/delivery notes.md\` — ${quote}`), []);
    assert.deepEqual(check(`${quote} (Source: \`room/delivery notes.md\`)`), []);
    assert.deepEqual(check(`The record states ${quote}`), []);
    assert.deepEqual(check(`Source: room/storage.md — "Invented wording about the loading dock."`).map(({ kind }) => kind), ["quote"]);
    assert.deepEqual(check(`Source: \`room/delivery notes.md\` — ${quote}; Source: room/storage.md - “${originals[1].text}”`), []);
    const mistakes = [
      `**Source:** \`room/storage.md\` — ${quote}`,
      `${quote} (Source: room/storage.md)`,
    ];
    for (const mistake of mistakes) {
      const issues = check(mistake);
      assert.deepEqual(issues.map(({ kind }) => kind), ["attribution"]);
      assert.match(issues[0].message, /`room\/storage\.md`/);
      assert.match(issues[0].message, /signed handover receipts/);
    }
  }
});

test("validateReportGrounding rejects double-quoted proposed clauses and short numeric misquotes", () => {
  const draft = [
    "# Due diligence - Synthetic",
    "## Analysis",
    "The balance sheet shows \"ratio of 2.50x\" and \"$500k\".",
    "Proposed fallback language: \"Aggregate liability shall be capped at twelve months of fees paid or payable.\"",
  ].join("\n");
  const issues = validateReportGrounding(draft, [sampleDoc], { checkChecklist: false });
  assert.equal(issues.some((i) => /NEVER wrap proposed fallback language/.test(i.message)), true);
  assert.equal(issues.some((i) => /ratio of 2\.50x/.test(i.message)), true);
});

test("validateReportGrounding flags fabricated checklist evidence, paraphrased inline quotes, and invented dates", () => {
  const draft = [
    "# Deal memo - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap exposes buyer to significant commercial loss.",
    "  Evidence: `room/01-agreement.md` — \"Buyer faces uncapped commercial loss under the three month cap\"",
    "## Analysis",
    "On March 3, 2024 the vendor promised \"completely unlimited liability coverage for every customer claim whatsoever\".",
  ].join("\n");
  const issues = validateReportGrounding(draft, [sampleDoc], { checkChecklist: true });
  assert.equal(issues.some((i) => i.kind === "checklist" && /NOT verbatim/.test(i.message)), true);
  assert.equal(issues.some((i) => i.kind === "quote" && /completely unlimited/.test(i.message)), true);
  assert.equal(issues.some((i) => i.kind === "date" && /2024-03-03/.test(i.message)), true);
});

test("validateReportGrounding flags packet wrapper filename citations in multi-document packets", () => {
  const packet = {
    name: "bundle-wrapper.md",
    text: "# Source document: msa.md\n\nClause one text.\n\n---\n\n# Source document: dpa.md\n\nClause two text.\n",
  };
  const bad = "# Contract review\n\n## Executive summary\nSee bundle-wrapper.md for details.\n";
  const good = "# Contract review\n\n## Executive summary\nSee msa.md and dpa.md for details.\n";
  assert.equal(validateReportGrounding(bad, [packet], { checkChecklist: false }).length, 1);
  assert.equal(validateReportGrounding(good, [packet], { checkChecklist: false }).length, 0);
});

test("registerReportGrounding rejects fabricated quotes, fails closed on repeated violations, and fails closed on store errors", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-grounding-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, "contract.md"), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db);
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const submit = (result: string) => {
    const input = { result };
    const outcome = handlers.get("tool_call")!(
      { toolName: "pi_agents_submit_result", input },
      { cwd, sessionManager: { getSessionFile: () => undefined, getSessionDir: () => cwd } },
    );
    return { outcome, result: input.result };
  };

  start("Required source: contract.md\nContract review grounding: contract.md\nProduce the report.");
  start(RESULT_RECOVERY_PROMPT);

  // P1-a: Fabricated inline quote MUST trigger rejection (never silently stripped into unquoted text).
  const fabricated = "# Contract review\n\n## Synthesis\nThe clause says \"Service credits are the sole and exclusive remedy for availability failures.\" and \"fabricated paraphrase text here\".\n";
  const firstReject = submit(fabricated);
  assert.equal(firstReject.outcome?.block, true);
  assert.match(firstReject.outcome?.reason ?? "", /fabricated paraphrase text here/);
  assert.match(firstReject.result, /"fabricated paraphrase text here"/, "must not silently unquote fabricated quotes");

  // P1-b: Repeated invalid submissions MUST stay blocked (fail-closed) rather than bypassing grounding on retry.
  const badDate = "# Contract review\n\n## Synthesis\nOn March 3, 2024 the parties agreed to GDPR terms.\n";
  assert.equal(submit(badDate).outcome?.block, true, "attempt 2 rejects invented date and unflagged GDPR");
  const thirdReject = submit(badDate);
  assert.equal(thirdReject.outcome?.block, true, "attempt 3 still fails closed");
  assert.match(thirdReject.outcome?.reason ?? "", /fail-closed/i);

  // Clean corrected retry passes validation cleanly.
  const fixed = "# Contract review\n\n## Synthesis\nThe clause says \"Service credits are the sole and exclusive remedy for availability failures.\" as of January 15, 2026.\n";
  assert.equal(submit(fixed).outcome, undefined);

  // P1-c: Store/source lookup errors MUST fail closed rather than silently skipping grounding checks.
  const brokenHandlers = new Map<string, Function>();
  registerReportGrounding(
    { on: (event: string, fn: Function) => brokenHandlers.set(event, fn) } as any,
    () => { throw new Error("SQLITE_CORRUPT: store unreadable"); },
  );
  brokenHandlers.get("before_agent_start")!({ prompt: "Diligence boundary: report\nWrite report." });
  const failClosed = brokenHandlers.get("tool_call")!(
    { toolName: "pi_agents_submit_result", input: { result: "# Due diligence - Synthetic\n\nSummary.\n" } },
    { cwd, sessionManager: { getSessionFile: () => undefined, getSessionDir: () => cwd } },
  );
  assert.equal(failClosed?.block, true);
  assert.match(failClosed?.reason ?? "", /fail-closed[\s\S]*SQLITE_CORRUPT/i);

  // sanitizeUnverifiedQuotes remains available as an explicit pure utility.
  const badChecklist = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap risk.",
    "  Evidence: `room/01-agreement.md` — \"fabricated evidence sentence not in source\"",
  ].join("\n");
  const repaired = sanitizeUnverifiedQuotes(badChecklist, [sampleDoc], { checkChecklist: true, failCloseChecklist: true });
  assert.match(repaired, /  Evidence: unavailable/);

  assert.equal(
    closestSourceLine(sampleDoc.text, "Liability is capped at three months ... applicable order"),
    "Liability is capped at three months of fees paid under the applicable order.",
  );
});

test("registerReportGrounding adapts thinking+text Markdown stop prose without injecting synthetic assistant text on empty drops", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-adapt-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const db = new RunStore(cwd);
  t.after(() => db.close());

  const handlers = new Map<string, Function>();
  registerReportGrounding(
    {
      on: (event: string, fn: Function) => handlers.set(event, fn),
      getActiveTools: () => ["pi_agents_submit_result"],
    } as any,
    () => db,
  );
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const msgEnd = (message: Record<string, unknown>) => handlers.get("message_end")!({ message });

  // Empty assistant stop is never rewritten with synthetic assistant-authored text.
  start("Diligence boundary: synthesis\nSynthesize.");
  assert.equal(msgEnd({ role: "assistant", stopReason: "stop", content: [], usage: { output: 0 } }), undefined);
  assert.equal(msgEnd({ role: "assistant", stopReason: "stop", content: [], usage: { output: 1930 } }), undefined);

  // Pure Markdown deliverable on dd-report-writer wraps into pi_agents_submit_result (stripping short preamble).
  start("Diligence boundary: report\nWrite report.");
  const body = "# Due diligence - Synthetic\n\n## Executive summary\n" + "Verified summary text. ".repeat(15);
  const wrapped = msgEnd({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "thinking", thinking: "Auditing quotes." }, { type: "text", text: "Here is the report:\n\n" + body }],
  });
  assert.equal(wrapped.message.stopReason, "toolUse");
  assert.equal(wrapped.message.content[0].name, "pi_agents_submit_result");
  assert.equal(wrapped.message.content[0].arguments.result, body.trim());
});

test("registerReportGrounding routes a synthesis written as prose after a rejection through the result tool", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-adapt-synthesis-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const db = new RunStore(cwd);
  t.after(() => db.close());

  const handlers = new Map<string, Function>();
  registerReportGrounding(
    {
      on: (event: string, fn: Function) => handlers.set(event, fn),
      getActiveTools: () => ["pi_agents_submit_result"],
    } as any,
    () => db,
  );
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const stopText = (text: string) => handlers.get("message_end")!({
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
  });
  const submitted = (outcome: any) => {
    assert.equal(outcome?.message.stopReason, "toolUse");
    assert.equal(outcome.message.content.length, 1);
    assert.equal(outcome.message.content[0].type, "toolCall");
    assert.equal(outcome.message.content[0].name, "pi_agents_submit_result");
    return outcome.message.content[0].arguments.result;
  };

  // A headless synthesis that uses level-three section headings under a bold title.
  const synthesis = [
    "**Room synthesis: Synthetic acquisition**",
    "**Transaction:** Proposed acquisition, buyer-side review.",
    "",
    "### Risk matrix",
    "| ID | Severity | Category | Documents | Consequence |",
    "| --- | --- | --- | --- | --- |",
    "| R-1 | HIGH | legal | room/01-agreement.md | Liability is capped at three months of fees paid under the applicable order. |",
    "",
    "### Cross-document findings",
    "Assessment: the cap interacts with the service-credit remedy in the same agreement.",
    "",
    "### Deal-breaker flags",
    "Recommendation: request the full order schedule before signing.",
  ].join("\n");
  start("Diligence boundary: synthesis\nDiligence evidence: room\nSynthesize.");
  assert.equal(submitted(stopText(synthesis)), synthesis);

  // After the runtime's single recovery prompt the stage is unchanged, so later prose still routes.
  start(RESULT_RECOVERY_PROMPT);
  assert.equal(submitted(stopText(synthesis)), synthesis);

  // The result tool's own arguments printed as text, bare or in a json fence.
  const envelope = JSON.stringify({ result: "# Room synthesis\n" + synthesis }, null, 2);
  assert.equal(submitted(stopText(envelope)), "# Room synthesis\n" + synthesis);
  assert.equal(submitted(stopText("```json\n" + envelope + "\n```")), "# Room synthesis\n" + synthesis);

  // A single short introductory line before the first heading is dropped; a multi-line lead is kept.
  assert.equal(submitted(stopText("Here is the synthesis of the room:\n\n" + synthesis.slice(synthesis.indexOf("### ")))),
    synthesis.slice(synthesis.indexOf("### ")));
  assert.equal(submitted(stopText(synthesis)), synthesis);

  // Not deliverables: an error envelope, an object with other members, invalid JSON, heading-free or short prose.
  assert.equal(stopText(JSON.stringify({ error: { reason: "The room could not be read in full. ".repeat(10) } })), undefined);
  assert.equal(stopText(JSON.stringify({ result: synthesis, note: "draft" })), undefined);
  assert.equal(stopText("{\"result\": \"# Room synthesis\\n" + "unterminated ".repeat(30)), undefined);
  assert.equal(stopText("I will now review the findings and prepare the synthesis. ".repeat(6)), undefined);
  assert.equal(stopText("### Risk matrix\nShort."), undefined);
  assert.equal(stopText("#hashtag-not-a-heading\n" + "Plain text. ".repeat(30)), undefined);

  // The synthesis stage keeps its size bound.
  assert.equal(stopText("### Risk matrix\n" + "x".repeat(20_001)), undefined);

  // A stage with a required title still needs it, including inside a printed envelope.
  start("Diligence boundary: report\nWrite report.");
  assert.equal(stopText(JSON.stringify({ result: synthesis })), undefined);
  const report = "# Due diligence - Synthetic\n\n## Executive summary\n" + "Verified summary text. ".repeat(15);
  assert.equal(submitted(stopText(JSON.stringify({ result: report }))), report.trim());

  // Prose adaptation is bounded per stage and resets when a new stage starts.
  start("Diligence boundary: synthesis\nDiligence evidence: room\nSynthesize.");
  for (let i = 0; i < 6; i++) assert.equal(submitted(stopText(synthesis)), synthesis);
  start(RESULT_RECOVERY_PROMPT);
  assert.equal(stopText(synthesis), undefined);
  start("Diligence boundary: synthesis\nDiligence evidence: room\nSynthesize.");
  assert.equal(submitted(stopText(synthesis)), synthesis);
});

test("registerReportGrounding asks again, a bounded number of times, after an empty result-stage turn", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-empty-turn-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const db = new RunStore(cwd);
  t.after(() => db.close());

  let activeTools = ["pi_agents_submit_result"];
  const handlers = new Map<string, Function>();
  registerReportGrounding(
    { on: (event: string, fn: Function) => handlers.set(event, fn), getActiveTools: () => activeTools } as any,
    () => db,
  );
  const start = (prompt: string) => handlers.get("before_agent_start")!({ prompt });
  const prior = { type: "custom", customType: "earlier-proposal", data: {} };
  const turnEnd = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => handlers.get("turn_end")!({
    type: "turn_end", turnIndex: 0, message, toolResults: [], messageEntryId: "entry-1", toolResultEntryIds: [],
    entries: [prior], continue: false, outcome: "completed", ...extra,
  });
  const empty = { role: "assistant", stopReason: "stop", content: [] as unknown[] };
  const reprompted = (outcome: any) => {
    assert.equal(outcome?.continue, true);
    assert.deepEqual(outcome.entries, [
      prior,
      { type: "context_edit", targetId: "entry-1", replacement: null },
      { type: "custom_message", customType: "orchestrator:empty-turn", content: EMPTY_TURN_PROMPT, display: false },
    ]);
  };

  // No grounded stage: nothing to do.
  assert.equal(turnEnd(empty), undefined);

  start("Diligence boundary: synthesis\nDiligence evidence: room\nSynthesize.");
  // An empty stop, a whitespace-only stop and a thinking-only stop each count as empty.
  reprompted(turnEnd(empty));
  // The runtime's own recovery prompt does not reset the bound.
  start(RESULT_RECOVERY_PROMPT);
  reprompted(turnEnd({ ...empty, content: [{ type: "thinking", thinking: "Drafting." }, { type: "text", text: "  \n" }] }));
  assert.equal(turnEnd(empty), undefined, "bounded per stage");

  // A new stage gets a fresh bound.
  start("Diligence boundary: synthesis\nDiligence evidence: room\nSynthesize.");
  reprompted(turnEnd(empty));

  // Turns with something to package, a tool call, tool results, a failed outcome or other tools are left alone.
  assert.equal(turnEnd({ ...empty, content: [{ type: "text", text: "### Risk matrix" }] }), undefined);
  assert.equal(turnEnd({ ...empty, stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "pi_agents_submit_result", arguments: {} }] }), undefined);
  assert.equal(turnEnd(empty, { toolResults: [{ role: "toolResult" }] }), undefined);
  assert.equal(turnEnd({ ...empty, stopReason: "error" }, { outcome: "error" }), undefined);
  // A length stop is not an empty turn (see runaway-bounds.test.ts).
  assert.notEqual(turnEnd({ ...empty, stopReason: "length" })?.entries?.at(-1)?.customType, "orchestrator:empty-turn");
  activeTools = ["read", "pi_agents_submit_result"];
  assert.equal(turnEnd(empty), undefined);

  // Audit stages are not re-prompted.
  activeTools = ["pi_agents_submit_result"];
  start("Claim audit: due-diligence\nAudit.");
  assert.equal(turnEnd(empty), undefined);
});

test("validateReportGrounding flags unverified external statutes and sanitizeUnverifiedQuotes trims ellipsis checklist quotes", () => {
  const unverified = "# Contract review\n\n## Synthesis\nThis caps statutory GDPR and CCPA damages.\n";
  const verified = "# Contract review\n\n## Synthesis\nCheck GDPR notification timelines [VERIFY].\n";
  assert.equal(validateReportGrounding(unverified, [sampleDoc]).some((i) => /GDPR, CCPA/.test(i.message)), true);
  assert.equal(validateReportGrounding(verified, [sampleDoc]).length, 0);

  const ellipsisDraft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] HIGH — Liability cap limits recovery.",
    "  Evidence: `room/01-agreement.md` — \"Liability is capped at three months... under the applicable order.\"",
  ].join("\n");
  const cleaned = sanitizeUnverifiedQuotes(ellipsisDraft, [sampleDoc], { checkChecklist: true, failCloseChecklist: true });
  assert.match(cleaned, /  Evidence: `room\/01-agreement\.md` — "Liability is capped at three months"/);

  const metaDraft = "# Contract review\n\n## Red-team findings\n- Correctly identified all 7 risks.\n## Limitations\nAll figures, quotes, and citations are derived directly from the supplied source documents.\n";
  const metaIssues = validateReportGrounding(metaDraft, [sampleDoc]);
  assert.equal(metaIssues.some((i) => /meta-commentary/.test(i.message)), true);
  assert.equal(metaIssues.some((i) => /blanket self-assurance/.test(i.message)), true);
});

test("validateReportGrounding does not treat ordinary severity prose as a source severity tag", () => {
  const severityIssue = (line: string) =>
    validateReportGrounding(`# Contract review\n\n## Synthesis\n${line}\n`, [sampleDoc]).some((i) => /internal severity labels/.test(i.message));
  assert.equal(severityIssue("Counsel should weigh the high severity of this exposure before signing."), false);
  assert.equal(severityIssue("The low severity of the breach does not excuse late notice."), false);
  assert.equal(severityIssue("The HIGH severity in room/01-agreement.md drives the cap analysis."), true);
  assert.equal(severityIssue("See the critical severity from `room/01-agreement.md` for details."), true);
  assert.equal(severityIssue("See `room/01-agreement.md` (HIGH) for the cap."), true);
});

test("diligence resultProblem names the exact mismatched verbatim fields", () => {
  const source = {
    document: "room/01-bs.md",
    state: "searched" as const,
    sha256: "a".repeat(64),
    text: "Consolidated Balance Sheet As of December 31, 2025\nDays Sales Outstanding increased to 116 days.\n",
  };
  const msg = resultProblem(
    {
      source: source.document,
      status: "reviewed",
      title: "Consolidated Balance Sheet As Of December 31, 2025",
      parties: [],
      findings: [{ topic: "DSO", severity: "MEDIUM", quote: "Days Sales Outstanding ... 116 days." }],
      missingMaterials: [],
      unsupported: [],
    },
    source,
    12 * 1024,
    () => true,
  );
  assert.match(msg ?? "", /Copy source fields and quotation text verbatim from the pinned original\./);
  assert.match(msg ?? "", /title/);
  assert.match(msg ?? "", /findings\[0\]\.quote/);

  const fenced = "Here is the analysis:\n```json\n" + JSON.stringify({
    source: "room/01-bs.md",
    status: "reviewed",
    parties: [],
    findings: [],
    missingMaterials: [],
    unsupported: [],
  }) + "\n```\n";
  assert.equal(extractAnalystJson(fenced)?.source, "room/01-bs.md");
  assert.equal(extractAnalystJson("Not JSON prose"), undefined);
});

test("registerReportGrounding fails closed when a due-diligence manifest resolves to zero searched sources", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-grounding-empty-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  const manifest = createSourceManifest(cwd, { workflow: "due-diligence", params: { target: "room" } });
  const store = {
    projectDir: cwd,
    runForSession: () => ({ id: "run", workflow: "due-diligence", source_manifest_json: manifest, params_json: null }),
    findRunByPiId: () => undefined,
  };

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => store as any);
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: report\nWrite report." });
  const outcome = handlers.get("tool_call")!(
    { toolName: "pi_agents_submit_result", input: { result: "# Due diligence - SyntheticTestCo\n\nSummary.\n" } },
    { cwd, sessionManager: { getSessionFile: () => "session.jsonl", getSessionDir: () => cwd } },
  );
  assert.equal(outcome?.block, true, "an empty pinned source set must never let the report pass unvalidated");
  assert.match(outcome?.reason ?? "", /fail-closed[\s\S]*no searched source documents/i);
});

test("validateReportGrounding enforces checklist severity, rejects lazy unavailable evidence, invented attachments, source severity tags, and ellipsed Source lines", () => {
  const lazyDraft = [
    "# Due diligence - Synthetic",
    "## Attorney review focus",
    "- [ ] CRITICAL — Liability is capped at three months of fees paid under the applicable order.",
    "  Evidence: unavailable",
    "- [ ] HIGH — Service credits are the sole and exclusive remedy for availability failures.",
    "  Evidence: unavailable",
    "## Risk matrix",
    "**Source:** room/01-agreement.md (CRITICAL): Liability is capped at three months...",
    "Request unattached Exhibit A rate schedule referenced by name in the agreement.",
  ].join("\n");
  const issues = validateReportGrounding(lazyDraft, [sampleDoc], { checkChecklist: true });
  assert.equal(issues.some((i) => /HIGH —.*MEDIUM —.*LOW —/.test(i.message)), true, "rejects CRITICAL checklist severity");
  assert.equal(issues.some((i) => /Evidence: unavailable/.test(i.message) && /room\/01-agreement\.md/.test(i.message)), true, "rejects lazy unavailable evidence with suggestions");
  assert.equal(issues.some((i) => /zero verified verbatim/.test(i.message)), true, "rejects checklist report with zero verbatim quotes");
  assert.equal(issues.some((i) => /Exhibit A/.test(i.message)), true, "rejects invented Exhibit A reference");
  assert.equal(issues.some((i) => /internal severity labels/.test(i.message)), true, "rejects source-attributed severity tag");
  assert.equal(issues.some((i) => /ellipses inside a `Source:`/.test(i.message)), true, "rejects ellipsed Source attribution");

  // Proposing a NEW attachment is allowed without triggering the invented-attachment check.
  const proposedNew = [
    "# Contract review — Synthetic",
    "## Recommended actions",
    "Recommendation: attach a new Exhibit A rate schedule before signing.",
    "Proposed fallback language:",
    "```text",
    "Vendor shall provide rates in Exhibit A.",
    "```",
  ].join("\n");
  assert.deepEqual(validateReportGrounding(proposedNew, [sampleDoc], { checkChecklist: false }), []);
});

test("registerReportGrounding injects verified single-line analyst quotes on due-diligence report start", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-quotes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, "room", "01-agreement.md"), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "dd-run", workflow: "due-diligence", title: "DD", params: { target: "room" } });
  db.appendEvent({ runId: "dd-run", type: "node_session", summary: "Report", detail: "report-session" });
  db.appendEvent({
    runId: "dd-run",
    type: "node_completed",
    label: "analyse",
    outputName: "findings",
    summary: "Findings",
    detail: JSON.stringify([{
      source: "room/01-agreement.md",
      status: "reviewed",
      parties: [],
      findings: [{
        topic: "Liability cap",
        severity: "HIGH",
        quote: "Liability is capped at three months of fees paid under the applicable order.",
      }],
      missingMaterials: [],
      unsupported: [],
    }]),
  });

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db);
  const injected = handlers.get("before_agent_start")!(
    { prompt: "Diligence boundary: report\nWrite report." },
    { cwd, sessionManager: { getSessionFile: () => "report-session", getSessionDir: () => cwd } },
  );
  assert.equal(injected?.message?.customType, "orchestrator:diligence-verified-quotes");
  assert.match(injected?.message?.content ?? "", /`room\/01-agreement\.md` \(Liability cap\): "Liability is capped at three months of fees paid under the applicable order\."/);
});

test("closestSourceLine extracts verbatim sentences from long paragraphs (>350 chars)", () => {
  const longPara = [
    "Section 8.1 sets out general procedural mechanics for closing deliveries across multiple jurisdictions and counterparties without altering purchase price adjustments.",
    "Section 8.2 states that closing must occur before the date that is six months following execution of the definitive agreement (the \"Outside Date\").",
    "Section 8.3 adds customary notice requirements, electronic counterpart execution rules, and administrative wire transfer coordination steps for closing.",
  ].join(" ");
  assert.ok(longPara.length > 350);
  const longDoc = { name: "room/01-long.md", text: longPara };
  const matched = closestSourceLine(longDoc.text, "six months following execution Outside Date");
  assert.equal(
    matched,
    "Section 8.2 states that closing must occur before the date that is six months following execution of the definitive agreement (the \"Outside Date\").",
  );
});

test("buildVerifiedDiligenceQuotes surfaces unexpected errors cleanly instead of swallowing them silently, and injects pinned source text on report stage", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-report-quotes-err-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, "room", "01-agreement.md"), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "dd-corrupt", workflow: "due-diligence", title: "DD", params: { target: "room" } });
  db.appendEvent({ runId: "dd-corrupt", type: "node_session", summary: "Report", detail: "corrupt-session" });
  db.appendEvent({
    runId: "dd-corrupt",
    type: "node_completed",
    label: "analyse",
    outputName: "findings",
    summary: "Corrupt findings",
    detail: "{not valid json",
  });

  const warnings: string[] = [];
  const corruptOut = buildVerifiedDiligenceQuotes(
    { cwd, sessionManager: { getSessionFile: () => "corrupt-session", getSessionDir: () => cwd } } as any,
    () => db,
    { onWarning: (msg) => warnings.push(msg) },
  );
  assert.equal(corruptOut, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Failed to build verified diligence quote\/source context:/);

  const storeWarnings: string[] = [];
  const storeErrOut = buildVerifiedDiligenceQuotes(
    { cwd, sessionManager: { getSessionFile: () => "corrupt-session", getSessionDir: () => cwd } } as any,
    () => { throw new Error("SQLITE_IOERR"); },
    { onWarning: (msg) => storeWarnings.push(msg) },
  );
  assert.equal(storeErrOut, undefined);
  assert.equal(storeWarnings.length, 1);
  assert.match(storeWarnings[0], /SQLITE_IOERR/);

  // On due-diligence `report` (surgical claim-verification stage), full pinned source text is included alongside verified quotes.
  db.createRun({ id: "dd-ok", workflow: "due-diligence", title: "DD OK", params: { target: "room" } });
  db.appendEvent({ runId: "dd-ok", type: "node_session", summary: "Report", detail: "ok-session" });
  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db, {
    onWarning: (msg) => warnings.push(msg),
  });
  const injected = handlers.get("before_agent_start")!(
    { prompt: "Diligence boundary: report\nVerify draft." },
    { cwd, sessionManager: { getSessionFile: () => "ok-session", getSessionDir: () => cwd } },
  );
  assert.equal(injected?.message?.customType, "orchestrator:diligence-verified-quotes");
  assert.match(injected?.message?.content ?? "", /Pinned source document text for surgical claim verification/);
  assert.match(injected?.message?.content ?? "", /Liability is capped at three months of fees paid under the applicable order\./);

  // P2 #6: When ctx.hasUI is true and no custom onWarning sink is supplied, route warnings through ctx.ui.notify without raw stderr writes.
  const uiNotices: Array<{ msg: string; level?: string }> = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stderrCalls = 0;
  process.stderr.write = ((() => { stderrCalls++; return true; }) as unknown as typeof process.stderr.write);
  try {
    buildVerifiedDiligenceQuotes(
      {
        cwd,
        hasUI: true,
        ui: { notify: (msg: string, level?: string) => uiNotices.push({ msg, level }) },
        sessionManager: { getSessionFile: () => "corrupt-session", getSessionDir: () => cwd },
      } as any,
      () => { throw new Error("UI_NOTIFY_TEST_ERR"); },
    );
  } finally {
    process.stderr.write = origStderrWrite;
  }
  assert.equal(stderrCalls, 0, "must not write raw stderr when ctx.ui.notify is available");
  assert.equal(uiNotices.length, 1);
  assert.equal(uiNotices[0].level, "warning");
  assert.match(uiNotices[0].msg, /UI_NOTIFY_TEST_ERR/);

  // Non-silent warnings on TTY stderr when NO custom sink and NO UI notifier are attached.
  const stderrOut: string[] = [];
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
  process.stderr.write = (((chunk: string | Uint8Array) => {
    stderrOut.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as unknown as typeof process.stderr.write);
  try {
    buildVerifiedDiligenceQuotes(
      {
        cwd,
        hasUI: false,
        sessionManager: { getSessionFile: () => "corrupt-session", getSessionDir: () => cwd },
      } as any,
      () => { throw new Error("TTY_NO_UI_TEST_ERR"); },
    );
  } finally {
    process.stderr.write = origStderrWrite;
    if (origIsTTY) Object.defineProperty(process.stderr, "isTTY", origIsTTY);
    else delete (process.stderr as { isTTY?: boolean }).isTTY;
  }
  assert.equal(stderrOut.length, 1, "must write warning to TTY stderr when no UI sink is attached");
  assert.match(stderrOut[0], /\[orchestrator:report-grounding\][\s\S]*TTY_NO_UI_TEST_ERR/);
});

test("validateReportGrounding distinguishes explicitly framed proposed/redline quotes from fabricated source quotes", () => {
  const synthesisDraft = [
    "## Risk matrix",
    "Liability is capped: \"Liability is capped at three months of fees paid under the applicable order.\"",
    "Recommendation: Revise the liability clause to read \"Aggregate liability shall be capped at twelve months of fees paid or payable.\"",
    "Recommendation: Replace \"three months of fees\" with \"twelve months of fees\".",
    "Proposed fallback language:",
    "- \"Service credits shall be non-exclusive and without prejudice to termination rights.\"",
  ].join("\n");

  // Allowed in intermediate synthesis (`allowQuotedProposals: true`), while still flagged in final reports.
  assert.deepEqual(validateReportGrounding(synthesisDraft, [sampleDoc], { allowQuotedProposals: true }), []);
  const finalIssues = validateReportGrounding(synthesisDraft, [sampleDoc], { allowQuotedProposals: false });
  assert.ok(finalIssues.some((i) => /NEVER wrap proposed fallback language/.test(i.message)));

  // Fabricated source-record quotes MUST stay strictly rejected even in intermediate synthesis,
  // including on Recommendation lines, Replace-target positions, and unframed quotes containing "shall".
  const fabricatedInSynthesis = [
    "## Risk matrix",
    "Recommendation: Because the agreement states \"completely unlimited liability coverage for every customer claim\", add a cap.",
    "Recommendation: Replace \"two months of fees paid\" with \"twelve months of fees\".",
    "The contract states \"Seller shall pay Buyer ten million dollars upon any delay in delivery whatsoever.\"",
  ].join("\n");
  const fabIssues = validateReportGrounding(fabricatedInSynthesis, [sampleDoc], { allowQuotedProposals: true });
  assert.equal(fabIssues.length, 1);
  assert.match(fabIssues[0].message, /completely unlimited liability/);
  assert.match(fabIssues[0].message, /two months of fees paid/);
  assert.match(fabIssues[0].message, /Seller shall pay Buyer ten million dollars/);
});

test("diligence synthesis gives format-specific feedback for a rejected JSON result", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-synthesis-format-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, sampleDoc.name), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "synthesis", workflow: "due-diligence", title: "Synthesis", params: { target: "room" } });
  db.appendEvent({ runId: "synthesis", type: "node_session", summary: "Synthesis", detail: "session" });

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db);
  const ctx = { cwd, sessionManager: { getSessionFile: () => "session", getSessionDir: () => cwd } };
  const submit = (result: string) => handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input: { result } }, ctx);
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: synthesis\nSynthesize." }, ctx);

  const unsupported = "Unlimited service credits are payable starting July 9, 2031.";
  const wrongFormat = JSON.stringify({ "risk summary": unsupported }, null, 2);
  const first = submit(wrongFormat);
  assert.equal(first.block, true);
  assert.match(first.reason, /grounding attempt 1\/2/);
  assert.match(first.reason, /do not appear verbatim in the pinned source\(s\)/);
  assert.match(first.reason, /Unlimited service credits/);
  assert.match(first.reason, /2031-07-09/);
  assert.match(first.reason, /submit the synthesis as Markdown headings and prose inside the result string/);

  const wrongQuote = submit(`## Risk matrix\nThe agreement states "${unsupported}"`);
  assert.equal(wrongQuote.block, true);
  assert.match(wrongQuote.reason, /grounding attempt 2\/2/);
  assert.match(wrongQuote.reason, /Unlimited service credits/);
  assert.doesNotMatch(wrongQuote.reason, /formatted as JSON/);

  const accepted = "## Risk matrix\nThe agreement states \"Service credits are the sole and exclusive remedy for availability failures.\"";
  assert.equal(submit(accepted), undefined);
});

test("registerReportGrounding isolates grounding and abstention retry budgets at intermediate synthesis stages while staying fail-closed", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-synthesis-isolation-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "room"));
  writeFileSync(path.join(cwd, "room", "01-agreement.md"), sampleDoc.text);
  const db = new RunStore(cwd);
  t.after(() => db.close());
  db.createRun({ id: "dd-synth", workflow: "due-diligence", title: "DD Synth", params: { target: "room" } });
  db.appendEvent({ runId: "dd-synth", type: "node_session", summary: "Synth", detail: "synth-session" });

  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any, () => db);
  const ctx = { cwd, sessionManager: { getSessionFile: () => "synth-session", getSessionDir: () => cwd } };
  const submit = (result: string) => handlers.get("tool_call")!({ toolName: "pi_agents_submit_result", input: { result } }, ctx);

  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: synthesis\nSynthesize." }, ctx);

  // Legitimate double-quoted proposed fallback language passes intermediate synthesis cleanly.
  const validWithProposal = [
    "## Risk matrix",
    "The agreement states \"Service credits are the sole and exclusive remedy for availability failures.\"",
    "Proposed fallback language: \"Aggregate liability shall be capped at twelve months of fees paid or payable.\"",
  ].join("\n");
  assert.equal(submit(validWithProposal), undefined);

  // Reset stage to test retry-budget isolation between quote grounding and semantic abstention.
  handlers.get("before_agent_start")!({ prompt: "Diligence boundary: synthesis\nSynthesize." }, ctx);

  // Attempt 1 & 2: grounding failures (attempt 1 also includes an abstention issue, both surfaced in feedback).
  const bothIssues = "## Risk matrix\nThe agreement states \"fabricated clause text here\".\nThis cap is below market standard.\n";
  const r1 = submit(bothIssues);
  assert.equal(r1?.block, true);
  assert.match(r1?.reason ?? "", /grounding attempt 1\/2/);
  assert.match(r1?.reason ?? "", /fabricated clause text here/);
  assert.match(r1?.reason ?? "", /below market standard/);

  const onlyQuote = "## Risk matrix\nThe agreement states \"another fabricated quote here\".\n";
  const r2 = submit(onlyQuote);
  assert.equal(r2?.block, true);
  assert.match(r2?.reason ?? "", /grounding attempt 2\/2/);

  // Attempt 3: quote grounding is now clean, only semantic abstention remains -> gets its OWN isolated 1/2 budget (not starved!).
  const onlyAbstention = "## Risk matrix\nThis cap is below market standard.\n";
  const r3 = submit(onlyAbstention);
  assert.equal(r3?.block, true);
  assert.match(r3?.reason ?? "", /semantic abstention attempt 1\/2/);
  assert.doesNotMatch(r3?.reason ?? "", /fail-closed/i);

  // Attempt 4 & 5: abstention retries 2/2, then fails closed on 3rd abstention violation.
  const r4 = submit(onlyAbstention);
  assert.equal(r4?.block, true);
  assert.match(r4?.reason ?? "", /semantic abstention attempt 2\/2/);

  const r5 = submit(onlyAbstention);
  assert.equal(r5?.block, true);
  assert.match(r5?.reason ?? "", /fail-closed after 2 semantic abstention retries/i);
});

test("validateReportGrounding verifies verbatim quotes containing inner double quotes, avoids mid-word hint truncation, and lists all bad quotes up to 20", () => {
  const longLine = "Section 8.2 states that closing must occur before the date that is six months following execution of the definitive agreement (the \"Outside Date\") subject to customary closing conditions.";
  assert.ok(longLine.length > 140);
  const docWithInnerQuotes = { name: "room/01-long.md", text: `# Agreement\n${longLine}\n` };

  // Verbatim quote with inner double quotes `(the "Outside Date")` passes as one verified quote.
  const validOuter = `# Deal memo - Synthetic\n## Analysis\nThe clause provides "${longLine}".\n`;
  assert.deepEqual(validateReportGrounding(validOuter, [docWithInnerQuotes]), []);

  // Hint for a bad quote against a >140-char source line must NEVER truncate the suggested quote mid-word,
  // and all 6 bad quotes must be surfaced on the first diagnostic instead of hiding #5 and #6.
  const sixBad = [
    "# Deal memo - Synthetic",
    "## Analysis",
    'Paraphrase one: "closing must occur within six months of definitive agreement execution".',
    'Paraphrase two: "second fabricated inline quote here".',
    'Paraphrase three: "third fabricated inline quote here".',
    'Paraphrase four: "fourth fabricated inline quote here".',
    'Paraphrase five: "fifth fabricated inline quote here".',
    'Paraphrase six: "sixth fabricated inline quote here".',
  ].join("\n");
  const issues = validateReportGrounding(sixBad, [docWithInnerQuotes]);
  assert.equal(issues.length, 1);
  assert.ok(issues[0].message.includes(longLine), "suggested closest source line must be complete and untruncated");
  assert.match(issues[0].message, /fifth fabricated inline quote here/);
  assert.match(issues[0].message, /sixth fabricated inline quote here/);
});

test("validateReportGrounding nested quote matcher never swallows an opening delimiter across adjacent quotes", () => {
  const doc = {
    name: "room/01-terms.md",
    text: [
      "# Master Agreement",
      'Section 1 defines "Term" as the initial twelve-month period.',
      'Section 2 defines "Term" and "Fees" under the Master Agreement.',
      '"Outside Date" means six months after execution.',
      'Closing must occur before the "Outside Date"',
      'Section 8.2 states that closing must occur before the date that is six months following execution (the "Outside Date") subject to conditions.',
    ].join("\n"),
  };

  // Valid adjacent + nested outer quotes on the same line pass cleanly.
  const valid = [
    "# Deal memo - Synthetic",
    "## Analysis",
    'The memo notes "Term" and cites "Section 8.2 states that closing must occur before the date that is six months following execution (the "Outside Date") subject to conditions.".',
    'The contract reads "Section 2 defines "Term" and "Fees" under the Master Agreement."',
    'The definition states ""Outside Date" means six months after execution."',
    'The deadline reads "Closing must occur before the "Outside Date"".',
    'The deadline reads **"Closing must occur before the "Outside Date""**.',
  ].join("\n");
  assert.deepEqual(validateReportGrounding(valid, [doc]), []);

  // Even-offset swallowing attack: `Term" as` appears in the source, so an outer match must NEVER
  // swallow the opening quote of `"completely fabricated obligation here"`.
  const evenSwallow = [
    "# Deal memo - Synthetic",
    "## Analysis",
    'The memo notes "Term" as "completely fabricated obligation here".',
  ].join("\n");
  const evenIssues = validateReportGrounding(evenSwallow, [doc]);
  assert.equal(evenIssues.length, 1);
  assert.match(evenIssues[0].message, /completely fabricated obligation here/);

  // Odd-offset swallowing attack on a 6-quote line: `Section 2 defines "Term" and ` appears in source,
  // but the quote before `fabricated` is an opening delimiter and must NEVER be swallowed.
  const oddSwallow = [
    "# Deal memo - Synthetic",
    "## Analysis",
    'It says "Section 2 defines "Term" and "fabricated claim here" under the Master Agreement".',
  ].join("\n");
  const oddIssues = validateReportGrounding(oddSwallow, [doc]);
  assert.equal(oddIssues.length, 1);
  assert.match(oddIssues[0].message, /fabricated claim here/);

  // Adjacent fabricated quote either before or after a valid nested outer quote MUST still be rejected.
  const adjacentFab = [
    "# Deal memo - Synthetic",
    "## Analysis",
    'The memo claims "fabricated opening statement" and notes "Section 8.2 states that closing must occur before the date that is six months following execution (the "Outside Date") subject to conditions." and adds "fabricated trailing statement".',
    'The deadline reads **"Closing must occur before the "Outside Date""**. "$5 million is due".',
  ].join("\n");
  const adjIssues = validateReportGrounding(adjacentFab, [doc]);
  assert.equal(adjIssues.length, 1);
  assert.match(adjIssues[0].message, /fabricated opening statement/);
  assert.match(adjIssues[0].message, /fabricated trailing statement/);
  assert.match(adjIssues[0].message, /"\$5 million is due"/);
});

test("validateReportGrounding proposal exemptions never hide repeated, companion, or attributed fabricated quotes", () => {
  const repeatedAndAttributed = [
    "## Risk matrix",
    'Proposed fallback language: "Aggregate liability shall be capped at twelve months of fees."',
    'The agreement currently states "Aggregate liability shall be capped at twelve months of fees."',
    'Proposed fallback language: "fabricated trailing source quote" (Source: room/01-agreement.md).',
    'Proposed fallback language:',
    '- "fabricated block trailing quote" (Source: room/01-agreement.md)',
    'Recommendation: "fabricated dash attributed quote" — room/01-agreement.md',
    'Proposed fallback language: Source: room/01-agreement.md — "fabricated leading source quote".',
    'The agreement does not include "fabricated negated include quote".',
    'Proposed fallback language: "Buyer may terminate upon thirty days notice." Also see "fabricated companion quote here".',
  ].join("\n");

  // Even in intermediate synthesis (`allowQuotedProposals: true`), every repeated, attributed, or companion fabricated quote MUST be rejected.
  const synthIssues = validateReportGrounding(repeatedAndAttributed, [sampleDoc], { allowQuotedProposals: true });
  assert.equal(synthIssues.length, 1);
  assert.match(synthIssues[0].message, /Aggregate liability shall be capped at twelve months of fees/);
  assert.match(synthIssues[0].message, /fabricated trailing source quote/);
  assert.match(synthIssues[0].message, /fabricated block trailing quote/);
  assert.match(synthIssues[0].message, /fabricated dash attributed quote/);
  assert.match(synthIssues[0].message, /fabricated leading source quote/);
  assert.match(synthIssues[0].message, /fabricated negated include quote/);
  assert.match(synthIssues[0].message, /fabricated companion quote here/);
  assert.doesNotMatch(synthIssues[0].message, /Buyer may terminate upon thirty days notice/);

  // In final reports (`allowQuotedProposals: false`), repeated quote must STILL surface as a fabricated source quote too.
  const finalIssues = validateReportGrounding(repeatedAndAttributed, [sampleDoc], { allowQuotedProposals: false });
  assert.ok(finalIssues.some((i) => /do not appear verbatim[\s\S]*Aggregate liability shall be capped at twelve months of fees/.test(i.message)));
  assert.ok(finalIssues.some((i) => /NEVER wrap proposed fallback language/.test(i.message)));
});

test("validateReportGrounding scans 400 inline quote pairs on one line without quadratic slowdown", () => {
  const sourceBody = Array.from({ length: 200 }, (_, i) =>
    `Section ${i + 1} defines ("Term${i + 1}") and states that fee tier ${i + 1} applies to scheduled deliverables.`,
  ).join("\n");
  const bigDoc = { name: "room/01-large.md", text: `# Agreement\n${sourceBody}\n` };
  const manyQuotesLine = Array.from({ length: 400 }, (_, i) =>
    `"fee tier ${(i % 200) + 1} applies to scheduled deliverables"`,
  ).join(" ");
  const draft = `# Deal memo - Synthetic\n## Analysis\n${manyQuotesLine}\n`;

  const startMs = performance.now();
  const issues = validateReportGrounding(draft, [bigDoc]);
  const elapsedMs = performance.now() - startMs;

  assert.deepEqual(issues, []);
  assert.ok(elapsedMs < 250, `expected 400 quote pairs to scan cleanly in <250ms, took ${elapsedMs.toFixed(1)}ms`);
});

test("validateReportGrounding checks a currency-led quote after a verified nested prefix", () => {
  const doc = {
    name: "room/terms.md",
    text: 'The term is "Effective Date" and separately alleges: it was supplied on request.',
  };
  for (const draft of [
    'The agreement states "The term is "Effective Date" and separately alleges:""$5 million is due".',
    'The agreement states "The term is "Effective Date" and separately alleges:"$5 million is due".',
  ]) {
    const issues = validateReportGrounding(draft, [doc], { allowQuotedProposals: true });
    assert.deepEqual(issues.map(({ kind }) => kind), ["quote"], draft);
    assert.match(issues[0].message, /"\$5 million is due"/, draft);
  }
});

test("validateReportGrounding rejects proposal-looking quotes introduced by negated record statements", () => {
  for (const draft of [
    'The agreement does not currently include a clause "fabricated quote"',
    'The agreement does not yet expressly contain a clause "fabricated quote"',
    'The agreement doesn’t currently include a clause "fabricated quote"',
  ]) {
    const issues = validateReportGrounding(draft, [sampleDoc], { allowQuotedProposals: true });
    assert.deepEqual(issues.map(({ kind }) => kind), ["quote"], draft);
    assert.match(issues[0].message, /do not appear verbatim.*"fabricated quote"/, draft);
  }
});

test("validateReportGrounding does not exempt proposed wording with ordinary trailing source attribution", () => {
  for (const draft of [
    'Proposed fallback language: "fabricated quote" (Section 4.1)',
    'Proposed fallback language: "fabricated quote" (per agreement)',
    'Proposed fallback language: "fabricated quote" Section 4.1',
    'Proposed fallback language: "fabricated quote" as stated in the agreement',
    'Proposed fallback language: "fabricated quote" in `room/material_terms.md`',
  ]) {
    const issue = validateReportGrounding(draft, [sampleDoc], { allowQuotedProposals: true })
      .find(({ kind }) => kind === "quote");
    assert.ok(issue, draft);
    assert.match(issue.message, /do not appear verbatim.*"fabricated quote"/, draft);
  }
});

test("validateReportGrounding scales across 400 and 800 verified nested quote pairs", () => {
  const clauses = Array.from({ length: 800 }, (_, i) =>
    `The agreement defines "Term ${i + 1}" and sets out the applicable obligations.`,
  );
  for (const form of ["outer span", "abutting spans"]) {
    function fixture(count: number) {
      const selected = clauses.slice(0, count);
      const text = selected.join(" ");
      const draft = form === "outer span"
        ? `The agreement reads "${text}".`
        : selected.map((clause) => `"${clause}"`).join("");
      return { draft, source: { name: "room/terms.md", text } };
    }
    const smaller = fixture(400);
    const larger = fixture(800);
    function time({ draft, source }: ReturnType<typeof fixture>) {
      const start = performance.now();
      const issues = validateReportGrounding(draft, [source]);
      const elapsed = performance.now() - start;
      assert.deepEqual(issues, []);
      return elapsed;
    }
    time(smaller);
    time(larger);
    const samples = Array.from({ length: 7 }, () => [time(smaller), time(larger)]);
    const smallMedian = samples.map(([small]) => small).sort((a, b) => a - b)[3];
    const largeMedian = samples.map(([, large]) => large).sort((a, b) => a - b)[3];
    assert.ok(largeMedian < 3 * smallMedian + 5,
      `${form} took ${smallMedian.toFixed(2)}ms at 400 pairs and ${largeMedian.toFixed(2)}ms at 800 pairs`);
  }
});

test("claim audits receive pinned originals and block if the pin changes", t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-claim-audit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const packet = path.join(cwd, "packet.md");
  writeFileSync(packet, "# Source document: lease.md\nWritten consent is required.\n# Source document: rider.md\nNotice must be prompt.\n");
  const manifest = createSourceManifest(cwd, { workflow: "contract-review", params: { target: "packet.md" } });
  const run = { workflow: "contract-review", source_manifest_json: manifest };
  const handlers = new Map<string, Function>();
  registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any,
    () => ({ projectDir: cwd, runForSession: () => run }) as any);
  const ctx = { cwd, sessionManager: { getSessionFile: () => "audit-session", getSessionDir: () => cwd } };
  const start = handlers.get("before_agent_start")!;
  const submit = handlers.get("tool_call")!;
  const input = { toolName: "pi_agents_submit_result", input: { result: "Check whether the approval must be written." } };
  const message = start({ prompt: "Claim audit: contract-review packet.md\nReview the draft." }, ctx).message;
  assert.equal(message.customType, "orchestrator:claim-audit-sources");
  assert.match(message.content, /SOURCE: lease\.md[\s\S]+Written consent is required/);
  assert.match(message.content, /SOURCE: rider\.md[\s\S]+Notice must be prompt/);
  assert.doesNotMatch(message.content, /SOURCE: packet\.md/);
  assert.equal(submit(input, ctx), undefined);
  writeFileSync(packet, "A changed original.");
  assert.match(submit(input, ctx)?.reason ?? "", /fail-closed/);
});

for (const [label, separator] of [["CR-only", "\r"], ["unbroken OCR", " "]]) {
  test(`claim audits preserve bounded evidence from ${label} records with the original digest`, t => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pi-claim-audit-long-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const name = "lease.txt";
    const early = "The lessor received the dépôt.";
    const middle = "The original ledger remains in storage.";
    const late = "The parties signed the résumé of amendments.";
    const page = ("Scanned lease annex for the café. 📄" + separator).repeat(1024);
    const original = "\uFEFF" + [early, page + middle + separator + page, late].join(separator) + separator;
    const digest = createHash("sha256").update(original).digest("hex");
    writeFileSync(path.join(cwd, name), original);
    const manifest = createSourceManifest(cwd, { workflow: "contract-review", params: { target: name } });
    const run = { workflow: "contract-review", source_manifest_json: manifest };
    const handlers = new Map<string, Function>();
    registerReportGrounding({ on: (event: string, fn: Function) => handlers.set(event, fn) } as any,
      () => ({ projectDir: cwd, runForSession: () => run }) as any);
    const ctx = { cwd, sessionManager: { getSessionFile: () => "audit-session", getSessionDir: () => cwd } };
    const { message } = handlers.get("before_agent_start")!({ prompt: `Claim audit: contract-review ${name}\nReview the draft.` }, ctx);
    const brief: string = message.content;
    assert.equal(message.customType, "orchestrator:claim-audit-sources");
    assert.ok(Buffer.byteLength(original) > 48 * 1024);
    assert.ok(Buffer.byteLength(brief) <= 48 * 1024);
    const start = `--- SOURCE: ${name} ---\nOriginal SHA-256: ${digest}\n`;
    const end = `\n--- END SOURCE: ${name} ---`;
    assert.ok(brief.includes(early) && brief.includes(late), "the excerpt must include evidence from both ends");
    assert.ok(brief.includes(start), "the excerpt must identify its original bytes");
    const excerpt = brief.split(start)[1].split(end)[0];
    const [head, tail] = excerpt.split("\n[Source text omitted by byte budget.]\n");
    assert.ok(head.startsWith(early));
    assert.ok(tail.endsWith(late));
    assert.ok(original.trim().startsWith(head));
    assert.ok(original.trim().endsWith(tail));
    assert.ok(!excerpt.includes(middle));
    if (separator === "\r") {
      assert.ok(head.endsWith(page.split(separator)[0]));
      assert.ok(tail.startsWith(page.split(separator)[0]));
    }
    assert.match(brief, /1 source\(s\) excerpted, 0 omitted/);
  });
}

test("validateReportGrounding never reads a date across two separate sources", () => {
  const notice = { name: "room/01-notice.md", text: "# Notice\nRenewal fees were last reset in March" };
  const schedule = { name: "room/02-schedule.md", text: "2026 fees are listed in the attached schedule." };
  const draft = "# Review\n## Analysis\nRenewal fees were last reset in March 2026.";
  const dates = (docs: { name: string; text: string }[]) =>
    validateReportGrounding(draft, docs, { checkChecklist: false }).filter((issue) => issue.kind === "date");
  assert.equal(dates([notice, schedule]).length, 1, "\"in March\" + \"2026 fees\" is not March 2026");
  // One source that states the month and year, even at its very end or start, still grounds it.
  assert.equal(dates([{ ...notice, text: notice.text + " 2026" }, schedule]).length, 0);
  assert.equal(dates([notice, { ...schedule, text: "March 2026 fees are listed in the attached schedule." }]).length, 0);
});

test("validateReportGrounding never reads an attachment reference across two separate sources", () => {
  const terms = { name: "room/01-terms.md", text: "# Terms\nPricing is set out in Exhibit" };
  const annex = { name: "room/02-annex.md", text: "B volumes are reviewed quarterly." };
  const draft = "# Review\n## Analysis\nPricing is set out in Exhibit B.";
  const missing = (docs: { name: string; text: string }[]) =>
    validateReportGrounding(draft, docs, { checkChecklist: false }).filter((issue) => /Exhibit B/.test(issue.message));
  assert.equal(missing([terms, annex]).length, 1);
  assert.equal(missing([{ ...terms, text: terms.text + " B." }, annex]).length, 0);
});

test("extractAdaptedMarkdown fails closed on JSON that is not a clean result envelope and checks length after the lead is dropped", () => {
  const report = { workflow: "due-diligence", step: "report", checkChecklist: true, validate: true, maxAdapted: 24_000, requiredHeading: "# Due diligence - " } as const;
  const synthesis = { workflow: "due-diligence", step: "synthesis", checkChecklist: false, validate: true, maxAdapted: 20_000 } as const;
  const filler = "The target holds the contracts listed in the record and no further obligations were found. ".repeat(4).trim();
  const reportMd = `# Due diligence - Acme\n\n## Findings\n\n${filler}`;
  const synthMd = `### Heading\n\n${filler}`;

  const bad = (md: string) => [
    `{"result": ${JSON.stringify(md).slice(0, -20)}`,
    `{"result": ${JSON.stringify(md)}, "note": "done"}`,
    `{"error": "could not finish", "detail": ${JSON.stringify(md)}}`,
    "```json\n" + `{"result": ${JSON.stringify(md).slice(0, -5)}\n` + "```",
    "```json\n" + `{"result": ${JSON.stringify(md)}`,
    "```\n" + `{"result": ${JSON.stringify(md)}, "extra": 1}\n` + "```",
    `{"result": "intro\n${md}`,
  ];
  for (const [stage, md] of [[report, reportMd], [synthesis, synthMd]] as const) {
    for (const text of bad(md)) assert.equal(extractAdaptedMarkdown(text, stage), undefined, text.slice(0, 60));
    assert.equal(extractAdaptedMarkdown(JSON.stringify({ result: md }), stage), md);
    assert.equal(extractAdaptedMarkdown("```json\n" + JSON.stringify({ result: md }) + "\n```", stage), md);
    assert.equal(extractAdaptedMarkdown(md, stage), md);
    assert.equal(extractAdaptedMarkdown("```markdown\n" + md + "\n```", stage), md);
  }
  assert.equal(extractAdaptedMarkdown(`Here is the report:\n${reportMd}`, report), reportMd);
  assert.equal(extractAdaptedMarkdown(`Here is the synthesis:\n\n${synthMd}`, synthesis), synthMd);

  const lead = "Preamble ".repeat(40).trim();
  assert.equal(extractAdaptedMarkdown(`${lead}\n# Due diligence - Acme\n\nShort.`, report), undefined);
  assert.equal(extractAdaptedMarkdown(`${lead.slice(0, 300)}:\n\n### Heading\n\nShort.`, synthesis), undefined);
});
