import assert from "node:assert/strict";
import test from "node:test";
import { verifyDraftClaims } from "../claim-verifier.ts";
import { validateReportGrounding } from "../report-grounding.ts";

const source = {
  name: "garden-maintenance.md",
  text: `# Garden maintenance terms
## Article XII — Greenhouse services
### Section 71.1 — Glass maintenance
1. Wash exterior roof glazing.
2. Replace cracked skylight panels.
   **Inspection protocol:** Photograph each seal before dismantling.
   (a) Tag removed window fittings immediately.
#### Clause 71.1(b) — Treatment
Apply a protective ceramic coating to exterior panes.
### Section 71.2 — Grounds maintenance
1. Rake debris from the gravel paths.
2. Clear standing water from the drainage channels.
   **Inspection protocol:** Record drainage levels after each service.
#### Clause 71.2(b) — Treatment
Apply a plant-safe treatment to moss-covered paving.
## Article XIII — Seasonal shutdown
Inspect hydraulic ventilation cylinders before winter shutdown.
## Disclosure Schedule W — Materials
Use reclaimed terracotta tiles for planter restoration.
## Amended Exhibit MM — Equipment
Store calibrated moisture meters in the irrigation cabinet.
## Amended Exhibit NN — Supplies
Replenish natural-fiber bollard wraps each spring.
## Disclosure Schedule J — Staffing
Maintain a register of specialist arborists.
`,
};
const issuesFor = (draft: string, documents = [source]) => verifyDraftClaims(draft, documents);
const structural = (draft: string, documents = [source]) => issuesFor(draft, documents)
  .filter(issue => issue.message.startsWith("Structural attribution mismatch"));
const exceptions = (draft: string, documents = [source]) => issuesFor(draft, documents)
  .filter(issue => issue.message.startsWith("Omitted qualification"));

test("reports sibling-attribution evidence and includes the diagnostic in the report guard", () => {
  const draft = "Section 71.2 requires replacing cracked skylight panels.";
  const [issue] = structural(draft);
  assert.match(issue.message, /Section 71\.2 .*Section 71\.1/);
  assert.ok(validateReportGrounding(draft, [source]).some(({ message }) => message === issue.message));

  assert.match(structural("Article XII requires inspection of hydraulic ventilation cylinders before winter shutdown.")[0].message,
    /Article XII .*Article XIII/);
  assert.match(structural("Clause 71.2(b) requires applying a protective ceramic coating to exterior panes.")[0].message,
    /Clause 71\.2\(b\) .*Clause 71\.1\(b\)/);
  assert.match(structural("Amended Exhibit NN requires calibrated moisture meters to be stored in the irrigation cabinet.")[0].message,
    /Amended Exhibit NN .*Amended Exhibit MM/);
  assert.match(structural("Schedule J requires reclaimed terracotta tiles for planter restoration.")[0].message,
    /Disclosure Schedule J .*Disclosure Schedule W/);
});

test("the heading stack retains numbered lists, bold labels and numbered descendants", () => {
  for (const claim of [
    "Section 71.1 requires replacing cracked skylight panels.",
    "Section 71.1 requires that each seal be photographed before dismantling.",
    "Section 71.1 requires removed window fittings to be tagged immediately.",
    "Section 71.1 requires a protective ceramic coating on exterior panes.",
    "Article XII requires a plant-safe treatment to moss-covered paving.",
    "Disclosure Schedule W requires reclaimed terracotta tiles for planter restoration.",
    "Amended Exhibit NN requires natural-fiber bollard wraps to be replenished each spring.",
  ]) {
    assert.deepEqual(issuesFor(claim), [], claim);
  }
  assert.equal(structural("Section 71.2 states “Photograph each seal before dismantling.”").length, 1);
  assert.equal(structural("### Section 71.2 — Grounds maintenance\n#### Inspection\nPhotograph each seal before dismantling.").length, 1);
  assert.equal(structural("### Section 71.2 — Grounds maintenance\n### Unassigned recommendation\nPhotograph each seal before dismantling.").length, 0);
});

test("plain and numeric headings do not absorb a sibling clause or promote numbered items", () => {
  const plain = { name: "operating-rules.txt", text: `Article XXI. Site rules
46.31 Delivery
1. Wash reusable transport containers after delivery.
**Storage note:** Stack insulated crates horizontally.
1) Keep sealant cartridges inside weatherproof bins.
46.32 Collection
Remove empty storage boxes before collection.
` };
  assert.equal(structural("Section 46.32 requires stacking insulated crates horizontally.", [plain]).length, 1);
  assert.deepEqual(issuesFor("Section 46.31 requires keeping sealant cartridges inside weatherproof bins.", [plain]), []);
  assert.equal(structural("Section 46.32 requires washing reusable transport containers after delivery.", [plain]).length, 1);
});

test("sibling-attribution abstains on negation, absence, ambiguous scopes, and unverifiable wording", () => {
  const duplicate = { name: "other-rules.md", text: "## Section 71.2\nAdditional terms are pending." };
  for (const claim of [
    "Section 71.2 does not require replacing cracked skylight panels.",
    "Section 71.2 is silent on replacing cracked skylight panels.",
    "An obligation to replace cracked skylight panels is absent from Section 71.2.",
    "Section 71.2 lacks an obligation to replace cracked skylight panels.",
    "Section 71.2 doesn't require replacing cracked skylight panels.",
    "Section 71.2 sets a procedure for repairing torn mosquito mesh.",
    "Sections 71.2 and 71.1 both address replacing cracked skylight panels.",
    "Section 71.2 requires replacing cracked skylight panels. [VERIFY]",
    "Recommendation: Section 71.2 should require replacing cracked skylight panels.",
    "We recommend amending Section 71.2 to require replacing cracked skylight panels.",
  ]) {
    assert.equal(structural(claim).length, 0, claim);
  }
  assert.equal(structural("Section 71.2 requires replacing cracked skylight panels.", [source, duplicate]).length, 0);
  assert.equal(structural("Section 71.2 of `garden-maintenance.md` requires replacing cracked skylight panels.", [source, duplicate]).length, 1);
  assert.equal(structural("Section 71.2 of `other-rules.md` requires replacing cracked skylight panels.", [source, duplicate]).length, 0);
});

test("a sibling term can be misattributed even when the surrounding wording repeats", () => {
  const deadlines = { name: "repair-terms.md", text: `## Clause 61.31
The operator will submit a written maintenance report within thirteen days after inspection.
## Clause 61.32
The operator will submit a written maintenance report within nineteen days after inspection.` };
  assert.equal(structural("Clause 61.31 requires the operator to submit a written maintenance report within 19 days after inspection.", [deadlines]).length, 1);
  assert.equal(structural("Clause 61.31 requires the operator to submit a written maintenance report within 13 days after inspection.", [deadlines]).length, 0);
  assert.equal(structural("Clause 61.31 requires the operator to submit a written maintenance report within 23 days after inspection.", [deadlines]).length, 0);
});

test("flags every supported category of express carve-out without requiring the source to use an absolute", () => {
  for (const qualifier of [
    "except for willful obstruction",
    "other than for willful obstruction",
    "subject to liability for willful obstruction",
    "excluding liability for willful obstruction",
    "save for willful obstruction",
    "provided that willful obstruction does not occur",
    "provided, however, that willful obstruction does not occur",
  ]) {
    const doc = { name: "maintenance-credits.md", text: `Section 61.31 — Credits
A replacement maintenance credit is the remedy for missed inspections, ${qualifier}.` };
    assert.equal(exceptions("Under Section 61.31 a replacement maintenance credit is the sole remedy for missed inspections.", [doc]).length, 1, qualifier);
    assert.equal(exceptions(`Under Section 61.31 a replacement maintenance credit is the sole remedy for missed inspections, ${qualifier}.`, [doc]).length, 0, qualifier);
  }
});

test("checks leading, following and enumerated exceptions at the rule level", () => {
  for (const text of [
    "Subject to interruption by a hazardous spill, access to the service tunnel is unconditional.",
    "Access to the service tunnel is unconditional. Except during hazardous spills.",
    "Access to the service tunnel is unconditional.\n(a) Except during hazardous spills.",
  ]) {
    const doc = { name: "tunnel-rules.md", text: `## Section 55.31 — Tunnel\n${text}` };
    assert.equal(exceptions("Access to the service tunnel is unconditional.", [doc]).length, 1, text);
    assert.equal(exceptions("Access to the service tunnel is unconditional. Except during hazardous spills.", [doc]).length, 0, text);
  }
});

test("an express unless condition qualifies the source rule it belongs to", () => {
  const rule = "The tenant has exclusive use of the freight elevator";
  const condition = "unless the fire alarm sounds";
  const claim = "Section 73.4 states that the tenant has exclusive use of the freight elevator";
  const sourceWithClause = (text: string) => [{
    name: "freight-access.md", text: `## Section 73.4 — Freight access\n${text}`,
  }];
  for (const text of [
    `${rule} ${condition}.`,
    `Unless the fire alarm sounds, the tenant has exclusive use of the freight elevator.`,
    `${rule}; ${condition}.`,
    `${rule}.\n(a) Unless the fire alarm sounds.`,
  ]) {
    const docs = sourceWithClause(text);
    const problems = exceptions(`${claim}.`, docs);
    assert.equal(problems.length, 1, text);
    assert.match(problems[0].message, /Section 73\.4 in `freight-access\.md`/);
    assert.ok(validateReportGrounding(`${claim}.`, docs).some(({ message }) => message === problems[0].message));
    assert.deepEqual(issuesFor(`${claim} ${condition}.`, docs), [], text);
  }

  const separateRule = `${rule}; the custodian may open the loading bay unless the fire alarm sounds.`;
  assert.deepEqual(issuesFor(`${claim}.`, sourceWithClause(separateRule)), []);
});

test("a condition introduced by only if, when, or while limits the categorical rule", () => {
  const rule = "the operator has exclusive access to the instrument cabinet";
  const claim = `Section 46.8 states that ${rule}`;
  const docsFor = (text: string) => [{
    name: "instrument-access.md", text: `## Section 46.8 — Access\n${text}`,
  }];
  for (const [source, qualification] of [
    [`${rule} only if the supervisor issues written clearance.`, "only if the supervisor issues written clearance"],
    [`Only when the supervisory console displays a green indicator, ${rule}.`,
      "only when the supervisory console displays a green indicator"],
    [`${rule}; but only while the ventilation system is running.`, "only while the ventilation system is running"],
    [`${rule}.\n(a) Only while the ventilation system is running.`, "only while the ventilation system is running"],
  ]) {
    const docs = docsFor(source);
    const problems = exceptions(`${claim}.`, docs);
    assert.equal(problems.length, 1, source);
    assert.match(problems[0].message, /Section 46\.8 in `instrument-access\.md`/);
    assert.ok(validateReportGrounding(`${claim}.`, docs).some(({ message }) => message === problems[0].message));
    assert.deepEqual(issuesFor(`${claim} ${qualification}.`, docs), [], source);
    assert.deepEqual(validateReportGrounding(`${claim} ${qualification}.`, docs), [], source);
  }

  const independent = `${rule}; the custodian may close the enclosure only if the supervisor issues written clearance.`;
  assert.deepEqual(issuesFor(`${claim}.`, docsFor(independent)), []);
  assert.deepEqual(validateReportGrounding(`${claim}.`, docsFor(independent)), []);
});

test("provided always that limits the categorical rule it qualifies", () => {
  const rule = "the licensee has exclusive access to the calibration chamber";
  const claim = `Section 24.6 states that ${rule}`;
  const condition = "the ventilation system remains operational";
  const docsFor = (text: string) => [{
    name: "facility-licence.md", text: `## Section 24.6 — Chamber access\n${text}`,
  }];
  for (const source of [
    `${rule}, provided always that ${condition}.`,
    `Provided always that ${condition}, ${rule}.`,
    `${rule}; provided always that ${condition}.`,
    `${rule}.\n(a) Provided always that ${condition}.`,
  ]) {
    const docs = docsFor(source);
    const problems = exceptions(`${claim}.`, docs);
    assert.equal(problems.length, 1, source);
    assert.match(problems[0].message, /Section 24\.6 in `facility-licence\.md`/);
    assert.ok(validateReportGrounding(`${claim}.`, docs).some(({ message }) => message === problems[0].message));
    for (const qualified of [
      `${claim}, provided always that ${condition}.`,
      `${claim} only while ${condition}.`,
      `${claim}. Provided always that ${condition}.`,
    ]) {
      assert.deepEqual(issuesFor(qualified, docs), [], qualified);
      assert.deepEqual(validateReportGrounding(qualified, docs), [], qualified);
    }
  }

  const independent = docsFor(`${rule}; the custodian may run a pressure test, provided always that ${condition}.`);
  assert.deepEqual(issuesFor(`${claim}.`, independent), []);
  assert.deepEqual(validateReportGrounding(`${claim}.`, independent), []);
});

test("retains scoped exceptions and avoids borrowing qualifications from adjacent rules", () => {
  const doc = { name: "access-protocols.md", text: `## Section 55.31 — Access
Access to the service tunnel is unconditional.
**Storage:** Temporary storage in the vessel bay is permitted, subject to prior safety clearance.
## Section 55.32 — Sampling
The monitoring platform is available for unlimited sampling, except during emergency shutdown.
## Section 55.33 — Other sites
The monitoring platform is available for unlimited sampling at the west entrance.` };
  for (const claim of [
    "Section 55.31 states that access to the service tunnel is unconditional.",
    "Section 55.32 states that the monitoring platform is not available for unlimited sampling.",
    "Section 55.32 states that the monitoring platform is available for unlimited sampling, except during emergency shutdown.",
    "Section 55.32 provides unlimited sampling via the monitoring platform outside emergency shutdown.",
    "Section 55.33 states that the monitoring platform is available for unlimited sampling.",
    "The monitoring platform is available for non-exclusive sampling.",
    "The monitoring platform is available for unlimited sampling.",
    "Recommendation: make the monitoring platform available for unlimited sampling.",
  ]) {
    assert.equal(exceptions(claim, [doc]).length, 0, claim);
  }
  assert.equal(exceptions("Section 55.32 provides unlimited sampling via the monitoring platform.", [doc]).length, 1);
  assert.equal(exceptions("Section 55.32 provides unlimited sampling via the monitoring platform, subject to the terms.", [doc]).length, 1);
  assert.equal(exceptions("Section 55.32 states that the monitoring platform is available for unlimited sampling during emergency shutdown.", [doc]).length, 1);
});

test("scoped silence is checked in the cited provision, while record-wide silence uses the full record", () => {
  const doc = { name: "soil-testing.md", text: `## Section 68.31
This agreement is governed by the laws of the jurisdiction where samples are processed.
## Section 68.32
Samples must be retained until laboratory testing is completed.` };
  assert.deepEqual(issuesFor("Section 68.32 is silent on governing law.", [doc]), []);
  assert.deepEqual(issuesFor("Section 68.32 of `soil-testing.md` is silent on governing law.", [doc]), []);
  assert.deepEqual(issuesFor("### Section 68.32\nThis section is silent on governing law.", [doc]), []);
  assert.match(issuesFor("Section 68.31 is silent on governing law.", [doc])[0].message, /Unverified silence claim/);
  assert.match(issuesFor("The agreement is silent on governing law.", [doc])[0].message, /Unverified silence claim/);
});

test("links a repeated section number to its explicitly named attachment", () => {
  const doc = { name: "inspection-manual.md", text: `## Amended Exhibit PH
### Section 83.24 — Sprinklers
Drain rainwater collection tanks before freezing weather.
## Amended Exhibit TK
### Section 83.24 — Ventilation
Lubricate external fan bearings before summer operation.` };
  assert.equal(structural("Section 83.24 requires draining rainwater collection tanks before freezing weather.", [doc]).length, 0);
  assert.equal(structural("Section 83.24 of Amended Exhibit PH requires draining rainwater collection tanks before freezing weather.", [doc]).length, 0);
  const [issue] = structural("Amended Exhibit TK, Section 83.24 requires draining rainwater collection tanks before freezing weather.", [doc]);
  assert.match(issue.message, /Section 83\.24 in Amended Exhibit TK .*Section 83\.24 in Amended Exhibit PH/);
});

test("an exception to a separate rule in the same sentence does not qualify the categorical rule", () => {
  for (const join of ["; ", ", and "]) {
    const doc = { name: "access-agreement.md", text: `The vessel owner has exclusive access to the service tunnel${join}the installer may enter the control room subject to safety clearance.` };
    assert.equal(exceptions("The vessel owner has exclusive access to the service tunnel.", [doc]).length, 0, join);
  }
  const doc = { name: "access-agreement.md", text: "The vessel owner has exclusive access to the service tunnel; except during hazardous spills." };
  assert.equal(exceptions("The vessel owner has exclusive access to the service tunnel.", [doc]).length, 1);
});

test("accurate citations with commentary retain phrase support and sibling terms must agree", () => {
  const doc = { name: "equipment-service.md", text: `## Clause 51.7
Send the signed calibration certificate within sixteen days.
Submit the incident log within six days.
## Clause 51.8
Send the signed calibration certificate within twenty days.
## Clause 51.9
File the signed calibration certificate within sixteen days after dismantling the drive assembly.` };
  const commentary = "the short turnaround leaves little time for coordination across the remote workshop crews";
  assert.equal(structural(`Clause 51.7 requires sending the signed calibration certificate within 16 days, so ${commentary}.`, [doc]).length, 0);
  assert.equal(structural("Clause 51.7 requires filing the signed calibration certificate within 6 days after dismantling the drive assembly.", [doc]).length, 0);
  assert.match(structural("Clause 51.7 requires sending the signed calibration certificate within 20 days.", [doc])[0]?.message,
    /Clause 51\.7 .*Clause 51\.8/);
});

test("a period split across two cited clauses is not the period the clause states", () => {
  // Cited passages are joined with a blank line, which the quantity reader treats as a hard break:
  // a clause ending "by day twelve" and one starting "months of storage" never read as "twelve months",
  // whether a semicolon or a paragraph break with no closing punctuation separates them.
  const doc = { name: "pump-servicing.md", text: `## Clause 61.1
Return the spare impeller assembly to the depot by day twelve; months of storage after that are charged to the operator.
## Clause 61.2
Return the spare impeller assembly to the depot within twelve months.` };
  assert.match(structural("Clause 61.1 requires returning the spare impeller assembly to the depot within twelve months.", [doc])[0]?.message,
    /Clause 61\.1 .*Clause 61\.2/);
  const paragraphs = { ...doc, text: doc.text.replace("day twelve; months", "day twelve\n\nMonths") };
  assert.match(structural("Clause 61.1 requires returning the spare impeller assembly to the depot within twelve months.", [paragraphs])[0]?.message,
    /Clause 61\.1 .*Clause 61\.2/);
  // A period stated whole at the very end, or the very start, of one cited sentence still grounds.
  const atEnd = { name: "pump-servicing.md", text: `## Clause 61.1
Return the spare impeller assembly to the depot within twelve months.
Storage after that is charged to the operator.
## Clause 61.2
Return the spare impeller assembly to the depot within eighteen months.` };
  assert.equal(structural("Clause 61.1 requires returning the spare impeller assembly to the depot within twelve months.", [atEnd]).length, 0);
  const atStart = { name: "pump-servicing.md", text: `## Clause 61.1
Storage is charged to the operator after the return.
Twelve months is the deadline to return the spare impeller assembly to the depot.
## Clause 61.2
Eighteen months is the deadline to return the spare impeller assembly to the depot.` };
  assert.equal(structural("Clause 61.1 sets twelve months as the deadline to return the spare impeller assembly to the depot.", [atStart]).length, 0);
});

test("a sibling with equal lexical overlap cannot displace the cited clause", () => {
  const doc = { name: "pressure-testing.md", text: `## Section 57.21
Use a digital gauge to record the level of vibration measured for the hydraulic rig while issuing a permit.
## Section 57.22
Log the measured vibration level, use rubber pads for the hydraulic rig.` };
  const claim = "Section 57.21 requires a digital gauge and rubber pads for the hydraulic rig, and to log the measured vibration level before issuing an authorization from the remote facility.";
  assert.equal(structural(claim, [doc]).length, 0);
});

test("numbered report headings do not imply citations but explicitly labeled headings do", () => {
  const draft = "Replace cracked skylight panels.";
  assert.equal(structural(`## 71. Services\n### 71.2 Roof repairs\n${draft}`).length, 0);
  assert.equal(structural(`## 71. Services\n### Section 71.2 — Roof repairs\n${draft}`).length, 1);
});

test("abstains on coordinated parenthesized subclauses in lists and ranges", () => {
  const doc = { name: "structural-inspection.md", text: `## Section 34.7(a)
Inspect the timber walkway.
## Section 34.7(b)
Reinforce the load-bearing brackets.
## Section 34.7(c)
Replace corroded anchor bolts along the access ramp.` };
  const rule = "require replacing corroded anchor bolts along the access ramp.";
  for (const cite of ["Section 34.7(a) and (c)", "Section 34.7(a), (b), and (c)", "Section 34.7(a)–(c)"]) {
    assert.equal(structural(`${cite} ${rule}`, [doc]).length, 0, cite);
  }
  assert.equal(structural(`Section 34.7(a) ${rule}`, [doc]).length, 1);
});

test("source prose cross-references cannot steal the passages that follow them", () => {
  for (const prose of [
    "Section 37.25 (Repair) applies only after standard inspection.",
    "**Section 37.25** applies only after standard inspection.",
    "Section 37.25 Repair obligations commence after standard inspection.",
    "Section 37.25 Applies only after standard inspection",
  ]) {
    const doc = { name: "damage-notice.md", text: `## Section 37.25 — Repair
The mechanic must secure the loose ceiling panels.
## Section 37.26 — Notice
${prose}
The tenant must deliver written notice to the custodian before removing furniture.` };
    const claim = "Section 37.26 requires the tenant to deliver written notice to the custodian before removing furniture.";
    assert.deepEqual(issuesFor(claim, [doc]), [], prose);
    assert.match(structural(claim.replace("37.26", "37.25"), [doc])[0]?.message,
      /Section 37\.25 .*Section 37\.26/, prose);
  }
});

test("a Markdown heading ends un-leveled source subheadings and respects its enclosing Markdown scope", () => {
  const doc = { name: "coating-specifications.md", text: `## Section 49
**Section 49.1 — Scope**
Apply the protective coating across the rail assembly.
### Insurance
The manufacturer must maintain liability insurance coverage.
## Governing Law
This agreement is governed by the laws of the jurisdiction of manufacture.` };
  assert.deepEqual(issuesFor("Section 49.1 is silent on insurance.", [doc]), []);
  assert.match(issuesFor("Section 49 is silent on insurance.", [doc])[0]?.message, /Unverified silence claim/);
  assert.deepEqual(issuesFor("Section 49 is silent on governing law.", [doc]), []);
});

test("recognizes legal carve-out formulations and standalone preceding exceptions", () => {
  const doc = { name: "workshop-access.md", text: `## Section 35.4
The contractor has exclusive access to the workshop, except during scheduled electrical testing.` };
  const rule = "Under Section 35.4 the contractor has exclusive access to the workshop";
  for (const qualification of [
    ", with an exception for scheduled electrical testing.",
    " (carve-out for scheduled electrical testing).",
    ", subject only to scheduled electrical testing.",
    ", carving out scheduled electrical testing.",
    ", with scheduled downtime carved out for electrical testing.",
    ", with scheduled electrical testing carved out.",
    " (scheduled electrical testing is carved out).",
  ]) {
    assert.equal(exceptions(rule + qualification, [doc]).length, 0, qualification);
  }
  assert.equal(exceptions(`Except during scheduled electrical testing. ${rule}.`, [doc]).length, 0);
  assert.equal(exceptions(`Scheduled electrical testing is carved out. ${rule}.`, [doc]).length, 0);
  assert.equal(exceptions(`Except during electrical testing, the foreman must inspect the wiring. ${rule}.`, [doc]).length, 1);
  assert.equal(exceptions(`${rule} (carve-out for emergency deliveries).`, [doc]).length, 1);
});

test("all items in a leading list remain qualification terms", () => {
  for (const list of [
    "contamination, bearing failure, or overheating",
    "contamination, bearing failure or overheating",
  ]) {
    const doc = { name: "coolant-credit.md", text: `## Section 42.3
Except for ${list}, replacement coolant is the exclusive remedy for pump defects, regardless of fault.` };
    assert.equal(exceptions("Replacement coolant is the exclusive remedy for pump defects, regardless of fault.", [doc]).length, 1, list);
    assert.equal(exceptions("Replacement coolant is the exclusive remedy for pump defects, regardless of fault, with an exception for overheating.", [doc]).length, 0, list);
  }
});

test("lowercase Roman-letter words do not shadow an inherited structural citation", () => {
  assert.equal(structural("### Section 71.2\nThe section did require replacing cracked skylight panels.").length, 1);
  assert.equal(structural("### Section 71.2\nThe clause civil engineers use requires replacing cracked skylight panels.").length, 1);
});

test("silence on an unindexed citation falls back to the named document or full record", () => {
  const doc = { name: "assembly-terms.md", text: `## 9. Dispute resolution
Disputes shall be resolved by binding arbitration.` };
  const other = { name: "assembly-appendix.md", text: "## Section 9\nAssembly instructions appear below." };
  assert.match(issuesFor("Section 9 is silent on arbitration.", [doc])[0]?.message, /Unverified silence claim/);
  assert.match(issuesFor("Section 9 of \`assembly-terms.md\` is silent on arbitration.", [doc, other])[0]?.message,
    /Unverified silence claim.*assembly-terms\.md/);
});
