import XCTest
import Yams
@testable import Pi

final class WorkflowCustomizationTests: XCTestCase {
    private func workspace(copyRecipes: Bool = false) throws -> URL {
        let manager = FileManager.default
        let project = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let workflows = project.appendingPathComponent(".pi/workflows")
        try manager.createDirectory(at: project.appendingPathComponent(".pi"), withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: project) }
        if copyRecipes {
            let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
            try manager.copyItem(at: repo.appendingPathComponent(".pi/workflows"), to: workflows)
        }
        return project
    }

    private func yaml(_ id: String, in project: URL) -> URL {
        project.appendingPathComponent(".pi/workflows/\(id).yaml")
    }

    @MainActor
    func testPrepareDraftReflectsSavedWorkflowsAndRecoversAfterMissingRecipe() async throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let draft = try await customizer.prepareDraft(editing: nil)
        let saved = try customizer.save(draft)

        let next = try await customizer.prepareDraft(editing: nil)
        XCTAssertEqual(next.values.slug, "\(draft.values.slug)-2")
        let revision = try await customizer.prepareDraft(editing: saved.id)
        XCTAssertEqual(revision.previous, saved)

        let recipeID = "contract-review"
        let recipeURL = yaml(recipeID, in: project)
        let recipe = try Data(contentsOf: recipeURL)
        try FileManager.default.removeItem(at: recipeURL)
        do {
            _ = try await customizer.prepareDraft(editing: recipeID)
            XCTFail("Preparing a copy requires the reviewed recipe")
        } catch {
            XCTAssertTrue(error is WorkflowCustomization.Problem)
        }
        try recipe.write(to: recipeURL)
        let copy = try await customizer.prepareDraft(editing: recipeID)
        XCTAssertEqual(copy.recipe.id, recipeID)
        XCTAssertEqual(copy.values.slug, "contract-review-copy")
    }

    func testOnlyReviewedTargetScopedWorkflowsCanBeDuplicated() throws {
        let eligible: Set<String> = [
            "adversarial-brief", "compliance-audit", "contract-review", "discovery-review",
            "document-onboarding", "monte-carlo-trial-simulator",
        ]
        let builtInOnly: Set<String> = [
            "cross-exam-simulation", "deal-memo", "deposition-prep", "due-diligence",
            "kb-query", "legal-research", "persistent-case-team", "sentinel",
        ]
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let ready = LegalWorkflowCatalog.workflows(projectDirectory: project).filter(\.isReady)
        XCTAssertEqual(Set(ready.map(\.id)), eligible.union(builtInOnly))
        XCTAssertEqual(Set(ready.filter { $0.customization == .available }.map(\.id)), eligible)
        XCTAssertEqual(Set(WorkflowCustomization.reviewedRecipes.keys), eligible)
        for id in eligible {
            XCTAssertNil(WorkflowCustomization.customizationRestriction(for: id), id)
            let launch = try customizer.edit(id: id).recipe.launch
            XCTAssertNotEqual(launch.inputKind, .none, id)
            XCTAssertEqual(launch.fileParam, "target", id)
        }
        for id in builtInOnly {
            let restriction = try XCTUnwrap(WorkflowCustomization.customizationRestriction(for: id))
            XCTAssertEqual(ready.first { $0.id == id }?.customization, .restricted(restriction))
            XCTAssertThrowsError(try customizer.edit(id: id)) { error in
                XCTAssertEqual(error.localizedDescription, restriction, id)
            }
        }
    }

    func testReviewedRecipesRoundTripWithoutChangingRunGraphOrGuards() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        for id in WorkflowCustomization.reviewedRecipes.keys.sorted() {
            let original = try String(contentsOf: yaml(id, in: project), encoding: .utf8)
            let draft = try customizer.edit(id: id)
            let saved = try customizer.save(draft)
            let generated = try String(contentsOf: yaml(saved.id, in: project), encoding: .utf8)
            let originalRoot = try XCTUnwrap(Yams.load(yaml: original) as? [String: Any])
            let savedRoot = try XCTUnwrap(Yams.load(yaml: generated) as? [String: Any])
            XCTAssertEqual(originalRoot["flow"] as? NSDictionary, savedRoot["flow"] as? NSDictionary, id)
            XCTAssertEqual(originalRoot["display"] as? String, savedRoot["display"] as? String, id)
            XCTAssertEqual(originalRoot["params"] as? NSArray, savedRoot["params"] as? NSArray, id)
            XCTAssertNil(savedRoot["trigger"], id)
            XCTAssertEqual(
                WorkflowLaunchSpec.fencedBlock(named: "orchestrator-guards", in: originalRoot["doc"] as? String ?? ""),
                WorkflowLaunchSpec.fencedBlock(named: "orchestrator-guards", in: savedRoot["doc"] as? String ?? ""), id
            )
            guard case .body = WorkflowLaunchSpec.fencedBlock(named: "orchestrator-guards", in: generated) else {
                XCTFail("The runtime guard reader needs a literal fence in the saved YAML for \(id).")
                continue
            }
            let launch = try XCTUnwrap(customizer.savedLaunch(id: saved.id)?.spec)
            XCTAssertTrue(customizer.canLaunch(launch), id)
            XCTAssertEqual(launch.fields, draft.recipe.launch.fields, id)
            XCTAssertEqual(launch.review, draft.recipe.launch.review, id)
            XCTAssertEqual(try String(contentsOf: yaml(id, in: project), encoding: .utf8), original, id)
        }
        let contract = try customizer.edit(id: "contract-review")
        XCTAssertTrue(contract.recipe.steps.contains(where: \.isAttorneyGate))
        XCTAssertTrue(contract.recipe.steps.contains { $0.title == "arbitrator" })
    }

    func testTemplateSavesOnlyOnRequestAndKeepsEarlierVersions() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        var draft = try customizer.newDraft()
        draft.values.title = "Synthetic intake"
        draft.values.defaults["context"] = "Report gaps:\n```\nflow: {kind: command}\n\"\""
        XCTAssertFalse(FileManager.default.fileExists(atPath: project.appendingPathComponent(".pi/workflows").path))

        let first = try customizer.save(draft)
        let initial = try Data(contentsOf: yaml(first.id, in: project))
        XCTAssertThrowsError(try customizer.save(draft))
        var revision = try customizer.edit(id: first.id)
        revision.values.title = "Synthetic revised intake"
        let second = try customizer.save(revision)
        XCTAssertEqual(second.number, 2)
        XCTAssertEqual(try Data(contentsOf: yaml(first.id, in: project)), initial)
        XCTAssertEqual(try customizer.save(revision).number, 3)

        let launch = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project)?.launch)
        XCTAssertEqual(launch.initialValues()["context"], draft.values.defaults["context"])
        XCTAssertEqual(launch.title, "Synthetic intake · v1")
        XCTAssertFalse(launch.canStart(hasInput: false, values: launch.initialValues()))
        XCTAssertTrue(customizer.canLaunch(launch))
    }

    func testNewDraftSuggestsAnUnusedWorkflowIDWithoutChangingSavedVersions() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let draft = try customizer.newDraft()
        let first = try customizer.save(draft)
        let original = try Data(contentsOf: yaml(first.id, in: project))
        let second = try customizer.newDraft()

        XCTAssertEqual(second.values.slug, "document-intake-2")
        XCTAssertEqual(second.values.title, "Document Intake 2")
        let competingDraft = try customizer.newDraft()
        XCTAssertEqual(try customizer.save(second).number, 1)
        XCTAssertThrowsError(try customizer.save(competingDraft)) { error in
            XCTAssertTrue(error is WorkflowCustomization.DuplicateWorkflowID)
        }
        XCTAssertEqual(try customizer.newDraft().values.slug, "document-intake-3")
        let revision = try customizer.edit(id: first.id)
        XCTAssertEqual(revision.values.slug, draft.values.slug)
        XCTAssertEqual(try customizer.save(revision).number, 2)
        XCTAssertEqual(try Data(contentsOf: yaml(first.id, in: project)), original)

        let builtIn = try customizer.edit(id: "contract-review")
        let copy = try customizer.save(builtIn)
        let duplicatedAgain = try customizer.edit(id: "contract-review")
        XCTAssertEqual(duplicatedAgain.values.slug, "contract-review-copy-2")
        XCTAssertEqual(duplicatedAgain.values.title, "Contract Review Copy 2")
        XCTAssertTrue(duplicatedAgain.recipe.steps.contains(where: \.isAttorneyGate))
        XCTAssertEqual(try customizer.edit(id: copy.id).values, builtIn.values)
    }

    func testChangeSummaryComparesAgainstRecipeThenPreviousVersion() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        var draft = try customizer.edit(id: "contract-review")
        let recipe = draft.recipe.launch
        let side = try XCTUnwrap(recipe.fields.first { $0.param == "reviewer_side" })
        let reviewed = try XCTUnwrap(side.options.first { $0 != side.defaultValue })

        var summary = customizer.changes(in: draft)
        XCTAssertEqual(summary.baseline, "Contract Review")
        XCTAssertEqual(summary.changes, [WorkflowCustomization.Change(
            id: "title", label: "Title", from: "Contract Review", to: "Contract Review Copy")])

        draft.values.title = recipe.title
        draft.values.slug = "synthetic-contract-review"
        draft.values.defaults["reviewer_side"] = reviewed
        summary = customizer.changes(in: draft)
        XCTAssertEqual(summary.changes, [WorkflowCustomization.Change(
            id: "default.reviewer_side", label: side.label, from: side.defaultValue, to: reviewed)])

        let saved = try customizer.save(draft)
        var revision = try customizer.edit(id: saved.id)
        summary = customizer.changes(in: revision)
        XCTAssertEqual(summary.baseline, "v1")
        XCTAssertTrue(summary.changes.isEmpty)

        revision.values.description = "Synthetic buyer-side review."
        revision.values.defaults["reviewer_side"] = side.defaultValue
        summary = customizer.changes(in: revision)
        XCTAssertEqual(summary.changes.map(\.id), ["description", "default.reviewer_side"])
        XCTAssertEqual(summary.changes.last?.from, reviewed)
        XCTAssertEqual(summary.changes.first?.from, recipe.description)
    }

    func testOnlyGuardedRecipesClaimReviewedReportGuards() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let template = try customizer.newDraft()
        XCTAssertTrue(template.recipe.isTemplate)
        XCTAssertFalse(template.recipe.hasReportGuards)
        let saved = try customizer.save(template)
        XCTAssertFalse(try customizer.edit(id: saved.id).recipe.hasReportGuards)
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: saved.id, projectDirectory: project)?.status, .ready)

        for id in WorkflowCustomization.reviewedRecipes.keys {
            let draft = try customizer.edit(id: id)
            XCTAssertTrue(draft.recipe.hasReportGuards, id)
            let copy = try customizer.save(draft)
            XCTAssertTrue(try customizer.edit(id: copy.id).recipe.hasReportGuards, id)
        }
    }

    func testPreviewListsEachReviewedRecipesReportChecksInPlainWords() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let citations = { (record: String, skipped: String) in
            "Dates, numbers, and quotations in the report are checked against \(record). Not checked: the \(skipped)."
        }
        let severity = "Each checklist finding's severity is graded again independently, and findings graded two levels away are flagged."
        let expected: [String: (step: String, details: [String])] = [
            "adversarial-brief": ("report", [citations("the chosen brief", "Limitations section"), severity]),
            "compliance-audit": ("report", [citations("the chosen policy document and knowledge/frameworks", "Limitations section"), severity]),
            "contract-review": ("summary-generation", [citations("the chosen contract", "Limitations section"), severity]),
            "discovery-review": ("report", [
                "Each document in the chosen discovery corpus folder is coded for privilege independently, and the report is blocked if its production set includes a document that should be withheld.",
                severity,
            ]),
            "document-onboarding": ("onboarding-summary", [citations("the chosen document", "Limitations section"), severity]),
            "monte-carlo-trial-simulator": ("report", [
                citations("the chosen case record, the statistics step's output, and the simulate step's output", "Disclaimer and Limitations sections"),
                severity,
            ]),
        ]
        XCTAssertEqual(Set(expected.keys), Set(WorkflowCustomization.reviewedRecipes.keys))
        for (id, want) in expected {
            let recipe = try customizer.edit(id: id).recipe
            XCTAssertEqual(recipe.reportChecks.map(\.detail), want.details, id)
            XCTAssertEqual(Set(recipe.reportChecks.map(\.step)), [want.step], id)
            XCTAssertEqual(recipe.reportChecks.map(\.id), Array(recipe.reportChecks.indices), id)
            // A saved copy previews the same checks as the recipe it came from.
            let copy = try customizer.save(customizer.edit(id: id))
            XCTAssertEqual(try customizer.edit(id: copy.id).recipe.reportChecks, recipe.reportChecks, id)
        }
        XCTAssertEqual(try customizer.edit(id: "discovery-review").recipe.reportChecks.map(\.title),
                       ["Privilege in the production set", "Checklist severity"])
        XCTAssertEqual(try customizer.newDraft().recipe.reportChecks, [])
    }

    func testRestorePreviewShowsReviewedChecksNotTheHandEditedFile() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let reviewed = try customizer.edit(id: "contract-review").recipe.reportChecks
        var draft = try customizer.edit(id: "contract-review")
        draft.values.slug = "acme-msa"
        let saved = try customizer.save(draft)
        let url = yaml(saved.id, in: project)
        let tampered = try String(contentsOf: url, encoding: .utf8)
            .replacingOccurrences(of: "    - { guard: severity }\n", with: "")
        XCTAssertNotEqual(tampered, try String(contentsOf: url, encoding: .utf8))
        try tampered.write(to: url, atomically: true, encoding: .utf8)
        let restore = try customizer.edit(id: saved.id)
        XCTAssertEqual(restore.restores, saved.id)
        XCTAssertEqual(restore.recipe.reportChecks, reviewed)
        XCTAssertEqual(restore.recipe.reportChecks.map(\.guardName), ["citations", "severity"])
    }

    func testReportChecksReadTheFenceLikeTheRuntime() throws {
        func checks(_ fence: String, launch: String = "file: { label: contract, param: target }") throws -> [WorkflowCustomization.ReportCheck] {
            let yaml = """
            name: x
            params:
              - { name: target, required: true }
              - { name: matter }
            doc: |-
              ```orchestrator-launch
              title: X
              \(launch)
              fields:
                - { param: matter, label: Matter, kind: line }
              ```
            \(fence.split(separator: "\n", omittingEmptySubsequences: false).map { "  " + $0 }.joined(separator: "\n"))
            flow: { kind: agent, profile: p, task: Review the document. }
            """
            let doc = try XCTUnwrap(try Yams.compose(yaml: yaml)?["doc"]?.string)
            let spec = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: yaml))
            return WorkflowCustomization.reportChecks(doc: doc, launch: spec)
        }
        // The step defaults to "report"; params map to launch labels; the checks'
        // own Quality guards section is not mentioned; included sections narrow the check.
        let one = try checks("""
        ```orchestrator-guards
        checks:
          - { guard: citations, record: ["{params.target}", "{params.matter}", "{params.other}"], record_text: facts, include: [Findings], skip: [Quality guards] }
        ```
        """)
        XCTAssertEqual(one.map(\.step), ["report"])
        XCTAssertEqual(one.first?.detail,
                       "Dates, numbers, and quotations in the report are checked against the chosen contract, the Matter input, the other input, and the supplied facts. Only the Findings section is checked.")
        // Checklist version 1 adds the local quotation check after the declared ones.
        let versioned = try checks("""
        ```orchestrator-guards
        step: memo
        checklist_version: 1
        checks:
          - { guard: severity }
          - { guard: coaching }
        ```
        """)
        XCTAssertEqual(versioned.map(\.guardName), ["severity", "coaching", "checklist-evidence"])
        XCTAssertEqual(versioned.map(\.step), ["memo", "memo", "memo"])
        // The runtime accepts only the number 1, so a float 1 counts too.
        XCTAssertEqual(try checks("```orchestrator-guards\nchecklist_version: 1.0\nchecks: [{ guard: severity }]\n```").map(\.guardName),
                       ["severity", "checklist-evidence"])
        // Fences the runtime would reject list nothing rather than a partial outline,
        // and are never described as running report guards.
        let rejected = [
            "```orchestrator-guards\nchecks: []\n```",
            "```orchestrator-guards\nchecks:\n  - { record: [a] }\n```",
            "```orchestrator-guards\nchecks: [\n```",
            "```orchestrator-guards\n```",
            "```orchestrator-guards\n\n```",
            "```orchestrator-guards\nstep: report\n```",
            "```orchestrator-guards\n- { guard: severity }\n```",
            "```orchestrator-guards\nchecks: [severity]\n```",
            "```orchestrator-guards\nchecks: [null]\n```",
            "```orchestrator-guards\nchecks: [{ guard: severity }, { guard: novel }]\n```",
            "```orchestrator-guards\nchecks: [{ guard: Severity }]\n```",
            "```orchestrator-guards\nchecks: [{ guard: [severity] }]\n```",
            "no fence",
        ] + ["2", "\"1\"", "'1'", "false", "true", "null", "~", "", "[1]", "{ v: 1 }", "one"].map {
            "```orchestrator-guards\nchecklist_version: \($0)\nchecks: [{ guard: severity }]\n```"
        }
        for fence in rejected {
            XCTAssertEqual(try checks(fence), [], fence)
        }
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: "name: x\ndoc: |-\n  ```orchestrator-launch\n  title: X\n  file: none\n  ```\nflow: { kind: agent, profile: p, task: Review the document. }"))
        // The runtime's block pattern finds no block in a fence with no body line, so it has no checks to read.
        let noBlock = ["no fence", "```orchestrator-guards\n```"]
        for fence in rejected {
            XCTAssertEqual(WorkflowCustomization.hasUnreadableGuards(doc: fence, launch: launch), !noBlock.contains(fence), fence)
        }
        XCTAssertFalse(WorkflowCustomization.hasUnreadableGuards(doc: "```orchestrator-guards\nchecks: [{ guard: severity }]\n```", launch: launch))
        // Like the runtime, a step that is not a non-empty string reads as "report".
        for step in ["5", "true", "null", "\"\"", "[memo]", "{ a: b }"] {
            XCTAssertEqual(try checks("```orchestrator-guards\nstep: \(step)\nchecks: [{ guard: severity }]\n```").map(\.step), ["report"], step)
        }
        // The runtime reads YAML 1.2, where these are strings, not booleans or numbers.
        for step in ["yes", "on", "\"5\"", "0b1"] {
            XCTAssertEqual(try checks("```orchestrator-guards\nstep: \(step)\nchecks: [{ guard: severity }]\n```").map(\.step),
                           [step.trimmingCharacters(in: ["\""])], step)
        }
        // With no file input, a target param is named as an input, not a chosen file.
        let typed = try checks("```orchestrator-guards\nchecks:\n  - { guard: citations, record: [\"{params.target}\"] }\n```",
                               launch: "file: none")
        XCTAssertEqual(typed.first?.detail, "Dates, numbers, and quotations in the report are checked against the target input.")
    }

    func testReportChecksRejectMalformedRecordStepLists() throws {
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: "name: sample\ntask: Review the document."))
        for value in ["notes", "null", "{ label: notes }", "[notes, 3]", "[notes, null]", "[\"\"]"] {
            let doc = """
            ```orchestrator-guards
            checks:
              - { guard: severity }
              - { guard: citations, record_steps: \(value) }
            ```
            """
            XCTAssertTrue(WorkflowCustomization.hasUnreadableGuards(doc: doc, launch: launch), value)
            XCTAssertEqual(WorkflowCustomization.reportChecks(doc: doc, launch: launch), [], value)
        }
    }

    func testReportChecksPreviewOptionalAndExplicitRecordStepLists() throws {
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: "name: sample\ntask: Review the document."))
        for config in ["", ", record_steps: []"] {
            let doc = "```orchestrator-guards\nchecks: [{ guard: citations\(config) }]\n```"
            XCTAssertEqual(WorkflowCustomization.reportChecks(doc: doc, launch: launch).first?.detail,
                           "Dates, numbers, and quotations in the report are checked against the record.")
        }
        let doc = "```orchestrator-guards\nchecks: [{ guard: citations, record_steps: [notes, ' review notes '] }]\n```"
        XCTAssertEqual(WorkflowCustomization.reportChecks(doc: doc, launch: launch).first?.detail,
                       "Dates, numbers, and quotations in the report are checked against the notes step's output and the  review notes  step's output.")
    }

    func testReportChecksRejectWhitespaceOnlyRecordStepLabels() throws {
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: "name: sample\ntask: Review the document."))
        for label in [" ", #"\t\n"#, #"\u00a0\u0085"#] {
            let doc = """
            ```orchestrator-guards
            checks:
              - { guard: severity }
              - { guard: citations, record_steps: [notes, "\(label)"] }
            ```
            """
            XCTAssertTrue(WorkflowCustomization.hasUnreadableGuards(doc: doc, launch: launch), label)
            XCTAssertEqual(WorkflowCustomization.reportChecks(doc: doc, launch: launch), [], label)
        }
    }

    func testBlankValuesReadAsEmptyInChangeSummary() {
        XCTAssertEqual(WorkflowCustomization.Change.display(""), "(empty)")
        XCTAssertEqual(WorkflowCustomization.Change.display("  \n\t "), "(empty)")
        XCTAssertEqual(WorkflowCustomization.Change.display(" a "), " a ")
    }

    func testLegacyGuardlessCopyOffersRevisionBeforeLaunch() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let first = try customizer.save(customizer.edit(id: "contract-review"))
        let file = yaml(first.id, in: project)
        let saved = try String(contentsOf: file, encoding: .utf8)
        let root = try XCTUnwrap(Yams.compose(yaml: saved))
        let header = try XCTUnwrap(saved.split(separator: "\n", maxSplits: 1).first)
        // Reproduce the older serializer, which hid the guard fence in a quoted doc.
        let legacy = Data("\(header)\n\(try Yams.serialize(node: root, allowUnicode: false))".utf8)
        try legacy.write(to: file)

        let oldEntry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project))
        XCTAssertEqual(oldEntry.status, .needsNewVersion)
        XCTAssertEqual(oldEntry.customization, .available)
        XCTAssertFalse(oldEntry.isReady)
        XCTAssertFalse(customizer.canLaunch(try XCTUnwrap(oldEntry.launch)))

        let revision = try customizer.edit(id: first.id)
        XCTAssertEqual(revision.values, first.values)
        XCTAssertTrue(revision.recipe.steps.contains(where: \.isAttorneyGate))
        let second = try customizer.save(revision)
        XCTAssertEqual(second.number, 2)
        XCTAssertEqual(try Data(contentsOf: file), legacy)

        let newEntry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: second.id, projectDirectory: project))
        XCTAssertTrue(newEntry.isReady)
        XCTAssertTrue(customizer.canLaunch(try XCTUnwrap(newEntry.launch)))
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project)?.status, .needsNewVersion)
    }

    func testDuplicateEligibilityRequiresReviewedDependencyEvenWhenWorkflowIsReady() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let saved = try customizer.save(customizer.edit(id: "contract-review"))
        let original = try Data(contentsOf: yaml(saved.id, in: project))
        let dependency = yaml("red-blue-review", in: project)
        let reviewed = try Data(contentsOf: dependency)
        try (reviewed + Data("# Local edit\n".utf8)).write(to: dependency)

        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: "contract-review", projectDirectory: project))
        XCTAssertTrue(entry.isReady)
        let reason = "The installed red-blue-review YAML does not match its reviewed recipe."
        XCTAssertEqual(entry.customization, .restricted(reason))
        XCTAssertThrowsError(try customizer.edit(id: entry.id)) { error in
            XCTAssertEqual(error.localizedDescription, reason)
        }
        XCTAssertEqual(try Data(contentsOf: yaml(saved.id, in: project)), original)

        try reviewed.write(to: dependency)
        let restored = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: entry.id, projectDirectory: project))
        XCTAssertEqual(restored.customization, .available)
        XCTAssertTrue(try customizer.edit(id: restored.id).recipe.steps.contains(where: \.isAttorneyGate))
        XCTAssertTrue(customizer.canLaunch(try XCTUnwrap(customizer.savedLaunch(id: saved.id)?.spec)))
    }

    func testEditClearsFailedSaveFeedbackExceptForAnUnchangedDuplicateID() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        var draft = try customizer.newDraft()
        let initialTitle = draft.values.title
        let directory = project.appendingPathComponent(".pi/workflows")
        try Data().write(to: directory)
        var failure: WorkflowCustomization.SaveFailure?
        XCTAssertThrowsError(try customizer.save(draft)) { error in
            failure = WorkflowCustomization.SaveFailure(error: error)
        }
        XCTAssertNotNil(failure)
        try FileManager.default.removeItem(at: directory)

        draft.values.title = ""
        XCTAssertFalse(customizer.issues(in: draft).isEmpty)
        failure = failure?.afterEdit(idChanged: false)
        draft.values.title = initialTitle
        failure = failure?.afterEdit(idChanged: false)
        XCTAssertTrue(customizer.issues(in: draft).isEmpty)
        XCTAssertNil(failure)

        let version = try customizer.save(draft)
        let file = yaml(version.id, in: project)
        let initialBytes = try Data(contentsOf: file)
        XCTAssertThrowsError(try customizer.save(draft)) { error in
            failure = WorkflowCustomization.SaveFailure(error: error)
        }
        draft.values.title = ""
        failure = failure?.afterEdit(idChanged: false)
        XCTAssertFalse(customizer.issues(in: draft).isEmpty)
        draft.values.title = initialTitle
        failure = failure?.afterEdit(idChanged: false)
        XCTAssertEqual(failure?.message, "That workflow ID already exists. Choose another ID.")
        XCTAssertNil(failure?.afterEdit(idChanged: true))
        XCTAssertEqual(try Data(contentsOf: file), initialBytes)
    }

    func testDraftRejectsInvalidChoiceAndPathAndExtraInputs() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        var draft = try customizer.edit(id: "contract-review")
        draft.values.slug = "../contract-review"
        draft.values.defaults["reviewer_side"] = "Invented side"
        draft.values.defaults["run_id"] = "injected"
        XCTAssertEqual(customizer.issues(in: draft).count, 3)
        XCTAssertThrowsError(try customizer.save(draft))

        draft = try customizer.edit(id: "discovery-review")
        draft.values.defaults["matter"] = "notes\nother"
        XCTAssertEqual(customizer.issues(in: draft).count, 1)
        XCTAssertThrowsError(try customizer.save(draft))
    }

    func testRejectsSymlinkedDestinationAndNeverReplacesExistingFile() throws {
        let project = try workspace()
        let outside = try workspace()
        let manager = FileManager.default
        let dir = project.appendingPathComponent(".pi/workflows")
        try manager.createSymbolicLink(at: dir, withDestinationURL: outside)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let draft = try customizer.newDraft()
        XCTAssertThrowsError(try customizer.save(draft))
        XCTAssertEqual(try manager.contentsOfDirectory(atPath: outside.path), [".pi"])
        try manager.removeItem(at: dir)
        try manager.createDirectory(at: dir, withIntermediateDirectories: false)
        let destination = yaml("pi-custom-document-intake-v1", in: project)
        let sentinel = Data("existing".utf8)
        try sentinel.write(to: destination)
        XCTAssertThrowsError(try customizer.save(draft))
        XCTAssertEqual(try Data(contentsOf: destination), sentinel)
    }

    func testSavedCatalogLaunchReadinessTracksWorkflowAliases() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let version = try customizer.save(customizer.edit(id: "contract-review"))
        let saved = yaml(version.id, in: project)
        let original = try Data(contentsOf: saved)
        let launch = try XCTUnwrap(customizer.savedLaunch(id: version.id)?.spec)
        let manager = FileManager.default

        let alias = saved.deletingLastPathComponent().appendingPathComponent("alternate.json")
        let dependencyAlias = yaml("alternate-dependency", in: project)
        let json = """
            {"name":"\(version.id)","flow":{"kind":"agent","profile":"document-classifier","task":"Synthetic classification"}}
            """
        for aliasURL in [alias, dependencyAlias] {
            if aliasURL == alias {
                try json.write(to: alias, atomically: true, encoding: .utf8)
            } else {
                try manager.createSymbolicLink(at: dependencyAlias, withDestinationURL: yaml("red-blue-review", in: project))
            }

            let blocked = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project))
            XCTAssertFalse(customizer.canLaunch(launch))
            XCTAssertFalse(blocked.isReady)
            XCTAssertEqual(blocked.status.label, "Launch blocked")
            XCTAssertEqual(blocked.customization, .available)
            XCTAssertEqual(blocked.launch, launch)
            XCTAssertTrue(try customizer.edit(id: version.id).recipe.steps.contains(where: \.isAttorneyGate))
            XCTAssertEqual(try Data(contentsOf: saved), original)

            try manager.removeItem(at: aliasURL)
            XCTAssertTrue(customizer.canLaunch(launch))
            XCTAssertTrue(try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project)).isReady)
        }
    }

    func testTamperedVersionAndAliasesCannotLaunchOrBeRepublished() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let first = try customizer.save(customizer.edit(id: "contract-review"))
        let launch = try XCTUnwrap(customizer.savedLaunch(id: first.id)?.spec)
        let revision = try customizer.edit(id: first.id)

        let alias = project.appendingPathComponent(".pi/workflows/alternate.json")
        try "{\"name\":\"\(first.id)\"}".write(to: alias, atomically: true, encoding: .utf8)
        XCTAssertFalse(customizer.canLaunch(launch))
        try FileManager.default.removeItem(at: alias)
        XCTAssertTrue(customizer.canLaunch(launch))

        let url = yaml(first.id, in: project)
        let content = try String(contentsOf: url, encoding: .utf8)
        try content.replacingOccurrences(of: "profile: attorney-gate", with: "profile: unreviewed")
            .write(to: url, atomically: true, encoding: .utf8)
        XCTAssertNil(customizer.savedLaunch(id: first.id))
        XCTAssertFalse(customizer.canLaunch(launch))
        XCTAssertThrowsError(try customizer.save(revision))

        let recipe = yaml("document-onboarding", in: project)
        try (try String(contentsOf: recipe, encoding: .utf8) + "# changed\n")
            .write(to: recipe, atomically: true, encoding: .utf8)
        XCTAssertThrowsError(try customizer.edit(id: "document-onboarding"))
    }

    func testHandEditedCopyStaysListedCannotLaunchAndRestoresFromReviewedRecipe() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        var draft = try customizer.edit(id: "contract-review")
        draft.values.slug = "acme-msa"
        draft.values.title = "Acme MSA Review"
        let first = try customizer.save(draft)
        let url = yaml(first.id, in: project)
        let tampered = try String(contentsOf: url, encoding: .utf8)
            .replacingOccurrences(of: "profile: attorney-gate", with: "profile: unreviewed")
        try tampered.write(to: url, atomically: true, encoding: .utf8)

        // Listed with a reason instead of vanishing, and never launchable.
        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project))
        XCTAssertEqual(entry.status, .unverified)
        XCTAssertEqual(entry.status.label, "Can't verify")
        XCTAssertEqual(entry.title, "Acme MSA Review · v1")
        XCTAssertEqual(entry.groupId, WorkflowCustomization.group)
        XCTAssertEqual(entry.description, WorkflowCustomization.UnverifiedCopy.explanation)
        XCTAssertNil(entry.launch)
        XCTAssertFalse(entry.isReady)
        XCTAssertEqual(entry.customization, .available)

        // Restoring keeps the saved values and ID but rebuilds the run graph.
        var restore = try customizer.edit(id: first.id)
        XCTAssertEqual(restore.restores, first.id)
        XCTAssertNil(restore.previous)
        XCTAssertEqual(restore.values, first.values)
        XCTAssertTrue(restore.recipe.steps.contains(where: \.isAttorneyGate))
        XCTAssertTrue(restore.recipe.hasReportGuards)
        XCTAssertTrue(customizer.issues(in: restore).isEmpty)
        restore.values.slug = "other-id"
        XCTAssertFalse(customizer.issues(in: restore).isEmpty)
        restore.values.slug = first.values.slug

        let second = try customizer.save(restore)
        XCTAssertEqual(second.number, 2)
        XCTAssertEqual(second.values, first.values)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), tampered)
        let restored = try String(contentsOf: yaml(second.id, in: project), encoding: .utf8)
        XCTAssertTrue(restored.contains("profile: attorney-gate"))
        XCTAssertFalse(restored.contains("profile: unreviewed"))
        let ready = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: second.id, projectDirectory: project))
        XCTAssertTrue(ready.isReady)
        XCTAssertTrue(customizer.canLaunch(try XCTUnwrap(ready.launch)))
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project)?.status, .unverified)

        // Without a restore draft, a taken workflow ID still cannot be reused.
        var fresh = try customizer.edit(id: "contract-review")
        fresh.values.slug = first.values.slug
        XCTAssertThrowsError(try customizer.save(fresh)) { XCTAssertTrue($0 is WorkflowCustomization.DuplicateWorkflowID) }
    }

    func testUnreadableCopyIsListedWithRemovalAdviceAndNoRestore() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let first = try customizer.save(customizer.edit(id: "document-onboarding"))
        let url = yaml(first.id, in: project)
        try "name: \(first.id)\nflow: [unterminated\n".write(to: url, atomically: true, encoding: .utf8)

        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project))
        XCTAssertEqual(entry.status, .unverified)
        XCTAssertEqual(entry.title, first.id)
        XCTAssertNil(entry.launch)
        XCTAssertEqual(entry.customization, .restricted(WorkflowCustomization.UnverifiedCopy.removeAdvice))
        XCTAssertThrowsError(try customizer.edit(id: first.id))
        XCTAssertNil(customizer.unverifiedCopy(id: "contract-review"))

        // A valid header whose recipe no longer matches cannot be restored either.
        let other = try customizer.save(customizer.edit(id: "compliance-audit"))
        let otherURL = yaml(other.id, in: project)
        try (try String(contentsOf: otherURL, encoding: .utf8) + "# hand edit\n")
            .write(to: otherURL, atomically: true, encoding: .utf8)
        let recipe = yaml("compliance-audit", in: project)
        try (try String(contentsOf: recipe, encoding: .utf8) + "# changed\n")
            .write(to: recipe, atomically: true, encoding: .utf8)
        let otherEntry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: other.id, projectDirectory: project))
        XCTAssertEqual(otherEntry.status, .unverified)
        XCTAssertEqual(otherEntry.customization, .restricted(WorkflowCustomization.UnverifiedCopy.removeAdvice))
        XCTAssertThrowsError(try customizer.edit(id: other.id))

        // A verified copy is never reported as unverified.
        let good = try customizer.save(customizer.edit(id: "discovery-review"))
        XCTAssertNil(customizer.unverifiedCopy(id: good.id))
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: good.id, projectDirectory: project)?.status, .ready)
    }

    private func writeHeader(_ version: WorkflowCustomization.Version, body: String, in project: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let metadata = try encoder.encode(version).base64EncodedString()
        try FileManager.default.createDirectory(
            at: project.appendingPathComponent(".pi/workflows"), withIntermediateDirectories: true)
        try "# Pi customized workflow 1: \(metadata)\n\(body)"
            .write(to: yaml(version.id, in: project), atomically: true, encoding: .utf8)
    }

    private func workflowDirectoryEntries(in project: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: project.appendingPathComponent(".pi/workflows").path).sorted()
    }

    private func handEdit(_ id: String, in project: URL) throws {
        let url = yaml(id, in: project)
        try (try String(contentsOf: url, encoding: .utf8) + "# hand edit\n").write(to: url, atomically: true, encoding: .utf8)
    }

    func testRemovingUnverifiedCopyDeletesOnlyThatConfirmedFile() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let changed = try customizer.save(customizer.newDraft())
        let kept = try customizer.save(customizer.newDraft())
        try handEdit(changed.id, in: project)
        try "name: notes\n".write(to: yaml("notes", in: project), atomically: true, encoding: .utf8)

        // Only unverified saved copies can be pinned for removal.
        assertRemovalRefused(customizer, id: kept.id, WorkflowCustomization.RemovalTicket.nowVerified)
        assertRemovalRefused(customizer, id: "notes", WorkflowCustomization.RemovalTicket.notRemovable)
        assertRemovalRefused(customizer, id: "document-intake-template", WorkflowCustomization.RemovalTicket.notRemovable)
        assertRemovalRefused(customizer, id: "../\(changed.id)", WorkflowCustomization.RemovalTicket.notRemovable)
        assertRemovalRefused(customizer, id: "pi-custom-missing-v1", WorkflowCustomization.RemovalTicket.alreadyRemoved)
        let ticket = try customizer.removalTicket(id: changed.id)
        XCTAssertEqual(ticket.fileName, "\(changed.id).yaml")

        try customizer.remove(ticket)
        XCTAssertFalse(FileManager.default.fileExists(atPath: yaml(changed.id, in: project).path))
        XCTAssertEqual(try workflowDirectoryEntries(in: project), ["notes.yaml", "\(kept.id).yaml"])
        XCTAssertNil(LegalWorkflowCatalog.workflow(id: changed.id, projectDirectory: project))
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: kept.id, projectDirectory: project)?.status, .ready)

        // A second confirmation for the same file finds nothing to remove.
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.alreadyRemoved)
        }
        XCTAssertEqual(try workflowDirectoryEntries(in: project), ["notes.yaml", "\(kept.id).yaml"])
    }

    func testUnrestorableCopyCanBeRemovedAndAdviceSaysHow() throws {
        let project = try workspace(copyRecipes: true)
        let customizer = WorkflowCustomization(projectDirectory: project)
        let first = try customizer.save(customizer.edit(id: "document-onboarding"))
        try "name: \(first.id)\nflow: [unterminated\n".write(to: yaml(first.id, in: project), atomically: true, encoding: .utf8)
        XCTAssertEqual(customizer.unverifiedCopy(id: first.id)?.canRestore, false)

        try customizer.remove(try customizer.removalTicket(id: first.id))
        XCTAssertNil(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project))
        XCTAssertTrue(FileManager.default.fileExists(atPath: yaml("document-onboarding", in: project).path))
    }

    func testRemovalLeavesAFileThatChangedAfterConfirmation() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let copy = try customizer.save(customizer.newDraft())
        try handEdit(copy.id, in: project)
        let url = yaml(copy.id, in: project)
        let before = try workflowDirectoryEntries(in: project)

        // Different contents in place.
        let ticket = try customizer.removalTicket(id: copy.id)
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("# later edit\n".utf8))
        try handle.close()
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.changed)
        }
        XCTAssertTrue(try String(contentsOf: url, encoding: .utf8).hasSuffix("# later edit\n"))
        XCTAssertEqual(try workflowDirectoryEntries(in: project), before)

        // Same contents, but a different file swapped in under the name.
        let sameBytes = try customizer.removalTicket(id: copy.id)
        let data = try Data(contentsOf: url)
        try FileManager.default.removeItem(at: url)
        try data.write(to: url)
        XCTAssertThrowsError(try customizer.remove(sameBytes)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.changed)
        }
        XCTAssertEqual(try Data(contentsOf: url), data)
        XCTAssertEqual(try workflowDirectoryEntries(in: project), before)

        // A fresh confirmation of the new file still works.
        try customizer.remove(try customizer.removalTicket(id: copy.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testRemovalNeverFollowsOrDeletesSymlinksOrDirectories() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let copy = try customizer.save(customizer.newDraft())
        try handEdit(copy.id, in: project)
        let url = yaml(copy.id, in: project)
        let outside = project.appendingPathComponent("outside.yaml")
        try FileManager.default.copyItem(at: url, to: outside)
        let outsideBytes = try Data(contentsOf: outside)

        // A symlinked copy is listed as unverified but is never pinned for removal.
        let linked = "pi-custom-linked-v1"
        try FileManager.default.createSymbolicLink(at: yaml(linked, in: project), withDestinationURL: outside)
        XCTAssertNotNil(customizer.unverifiedCopy(id: linked))
        assertRemovalRefused(customizer, id: linked, WorkflowCustomization.RemovalTicket.notRemovable)

        // A directory with a saved copy's name is not pinned either.
        let folder = "pi-custom-folder-v1"
        try FileManager.default.createDirectory(at: yaml(folder, in: project), withIntermediateDirectories: false)
        assertRemovalRefused(customizer, id: folder, WorkflowCustomization.RemovalTicket.notRemovable)

        // A symlink swapped in after confirming is put back, and its target is untouched.
        let ticket = try customizer.removalTicket(id: copy.id)
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: outside)
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.notRemovable)
        }
        XCTAssertEqual(try FileManager.default.destinationOfSymbolicLink(atPath: url.path), outside.path)
        XCTAssertEqual(try Data(contentsOf: outside), outsideBytes)
        XCTAssertEqual(try workflowDirectoryEntries(in: project),
                       ["\(copy.id).yaml", "\(folder).yaml", "\(linked).yaml"])
    }

    func testRestoringGuardlessTemplateCopyDescribesOnlyStepsAndAgents() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let first = try customizer.save(customizer.newDraft())
        let url = yaml(first.id, in: project)
        try (try String(contentsOf: url, encoding: .utf8) + "# hand edit\n")
            .write(to: url, atomically: true, encoding: .utf8)
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: first.id, projectDirectory: project)?.customization, .available)

        let restore = try customizer.edit(id: first.id)
        XCTAssertEqual(restore.restores, first.id)
        XCTAssertFalse(restore.recipe.hasReportGuards)
        let note = try XCTUnwrap(restore.restoreNote)
        XCTAssertTrue(note.hasPrefix("Rebuilds the steps and agents from the reviewed recipe."))
        XCTAssertFalse(note.contains("guard"))
        XCTAssertTrue(note.hasSuffix("The changed copy stays listed until you choose Remove This Copy… on it."))
        XCTAssertFalse(WorkflowCustomization.UnverifiedCopy.explanation.contains("guard"))
        XCTAssertTrue(customizer.issues(in: restore).isEmpty)
        let second = try customizer.save(restore)
        XCTAssertEqual(second.number, 2)
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: second.id, projectDirectory: project)?.status, .ready)

        // Guarded recipes still name their report guards, and plain drafts have no note.
        let guarded = try workspace(copyRecipes: true)
        let guardedCustomizer = WorkflowCustomization(projectDirectory: guarded)
        let copy = try guardedCustomizer.save(guardedCustomizer.edit(id: "contract-review"))
        let copyURL = yaml(copy.id, in: guarded)
        try (try String(contentsOf: copyURL, encoding: .utf8) + "# hand edit\n")
            .write(to: copyURL, atomically: true, encoding: .utf8)
        let guardedRestore = try guardedCustomizer.edit(id: copy.id)
        XCTAssertTrue(try XCTUnwrap(guardedRestore.restoreNote)
            .hasPrefix("Rebuilds the steps, agents, and report guards from the reviewed recipe."))
        XCTAssertNil(try customizer.newDraft().restoreNote)
    }

    func testTamperedHeaderWithUnsaveableWorkflowIDCannotRestore() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let defaults = try customizer.newDraft().values.defaults
        let version = WorkflowCustomization.Version(
            recipe: "document-intake-template", number: 1,
            values: .init(slug: "acme--intake", title: "Acme Intake", description: "Tampered.", defaults: defaults))
        try writeHeader(version, body: "name: \(version.id)\n", in: project)

        let copy = try XCTUnwrap(customizer.unverifiedCopy(id: version.id))
        XCTAssertFalse(copy.canRestore)
        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project))
        XCTAssertEqual(entry.status, .unverified)
        XCTAssertEqual(entry.customization, .restricted(WorkflowCustomization.UnverifiedCopy.removeAdvice))
        XCTAssertThrowsError(try customizer.edit(id: version.id))

        // Even a hand-built restore draft for that ID cannot pass issues or save.
        let template = try customizer.newDraft()
        let forged = WorkflowCustomization.Draft(
            recipe: template.recipe, previous: nil, values: version.values, restores: version.id)
        XCTAssertFalse(customizer.issues(in: forged).isEmpty)
        XCTAssertThrowsError(try customizer.save(forged))
    }

    func testTamperedHeaderDefaultsAreNormalizedAgainstTheReviewedRecipe() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let reviewed = try customizer.newDraft().values.defaults
        XCTAssertEqual(Set(reviewed.keys), ["context"])

        // Extra key next to a kept valid value.
        let extra = WorkflowCustomization.Version(
            recipe: "document-intake-template", number: 1,
            values: .init(slug: "extra-keys", title: "Extra Keys", description: "Tampered.",
                          defaults: ["context": "Keep this goal.", "injected": "x"]))
        try writeHeader(extra, body: "name: \(extra.id)\n", in: project)
        XCTAssertEqual(customizer.unverifiedCopy(id: extra.id)?.canRestore, true)
        let extraRestore = try customizer.edit(id: extra.id)
        XCTAssertEqual(extraRestore.values.defaults, ["context": "Keep this goal."])
        XCTAssertTrue(customizer.issues(in: extraRestore).isEmpty)
        let extraSaved = try customizer.save(extraRestore)
        XCTAssertEqual(extraSaved.values.defaults, ["context": "Keep this goal."])
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: extraSaved.id, projectDirectory: project)?.status, .ready)

        // Missing key, and an invalid value, fall back to the reviewed default.
        for (slug, defaults) in [("missing-keys", [String: String]()), ("bad-value", ["context": "a\u{0}b"])] {
            let version = WorkflowCustomization.Version(
                recipe: "document-intake-template", number: 1,
                values: .init(slug: slug, title: "Tampered", description: "Tampered.", defaults: defaults))
            try writeHeader(version, body: "name: \(version.id)\n", in: project)
            XCTAssertEqual(customizer.unverifiedCopy(id: version.id)?.canRestore, true)
            let restore = try customizer.edit(id: version.id)
            XCTAssertEqual(restore.values.defaults, reviewed)
            XCTAssertTrue(customizer.issues(in: restore).isEmpty)
            let saved = try customizer.save(restore)
            XCTAssertEqual(saved.number, 2)
            XCTAssertEqual(LegalWorkflowCatalog.workflow(id: saved.id, projectDirectory: project)?.status, .ready)
        }
    }

    private func assertRemovalRefused(_ customizer: WorkflowCustomization, id: String, _ message: String,
                                      file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try customizer.removalTicket(id: id), file: file, line: line) {
            XCTAssertEqual($0.localizedDescription, message, file: file, line: line)
        }
    }

    func testRemovalExplainsACopyDeletedOutsidePi() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let copy = try customizer.save(customizer.newDraft())
        try handEdit(copy.id, in: project)
        let url = yaml(copy.id, in: project)

        // Deleted while the list still showed it, before choosing Remove This Copy….
        try FileManager.default.removeItem(at: url)
        assertRemovalRefused(customizer, id: copy.id, WorkflowCustomization.RemovalTicket.alreadyRemoved)

        // Deleted while the confirmation was open.
        try "# restored by hand\n".write(to: url, atomically: true, encoding: .utf8)
        let ticket = try customizer.removalTicket(id: copy.id)
        try FileManager.default.removeItem(at: url)
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.alreadyRemoved)
        }
        XCTAssertEqual(try workflowDirectoryEntries(in: project), [])
    }

    func testRemovalKeepsACopyRepairedOutsidePi() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let copy = try customizer.save(customizer.newDraft())
        let url = yaml(copy.id, in: project)
        let original = try Data(contentsOf: url)
        try handEdit(copy.id, in: project)

        // Repaired while the list still showed it as changed.
        try original.write(to: url)
        assertRemovalRefused(customizer, id: copy.id, WorkflowCustomization.RemovalTicket.nowVerified)

        // Repaired while the confirmation was open: the verified copy is kept.
        try handEdit(copy.id, in: project)
        let ticket = try customizer.removalTicket(id: copy.id)
        try original.write(to: url)
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.nowVerified)
        }
        XCTAssertEqual(try Data(contentsOf: url), original)
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: copy.id, projectDirectory: project)?.status, .ready)

        // Changed again but still unverified: left in place to review again.
        try handEdit(copy.id, in: project)
        let stale = try customizer.removalTicket(id: copy.id)
        try handEdit(copy.id, in: project)
        XCTAssertThrowsError(try customizer.remove(stale)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.changed)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
    }

    func testRemovalRefusesAFolderSwappedInAfterConfirming() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let copy = try customizer.save(customizer.newDraft())
        try handEdit(copy.id, in: project)
        let url = yaml(copy.id, in: project)
        let ticket = try customizer.removalTicket(id: copy.id)
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        XCTAssertThrowsError(try customizer.remove(ticket)) {
            XCTAssertEqual($0.localizedDescription, WorkflowCustomization.RemovalTicket.notRemovable)
        }
        var isDirectory: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory))
        XCTAssertTrue(isDirectory.boolValue)
        XCTAssertEqual(try workflowDirectoryEntries(in: project), ["\(copy.id).yaml"])
    }

    func testUnverifiedCopyAdvicePointsToTheInAppButtons() {
        typealias Copy = WorkflowCustomization.UnverifiedCopy
        typealias Ticket = WorkflowCustomization.RemovalTicket
        XCTAssertTrue(Copy.restoreAdvice.contains("Restore from Reviewed Recipe…"))
        XCTAssertTrue(Copy.restoreAdvice.contains("Remove This Copy…"))
        XCTAssertTrue(Copy.removeAdvice.contains("Remove This Copy…"))
        XCTAssertFalse(Copy.removeAdvice.contains("Restore from Reviewed Recipe…"))
        // Manual steps appear only where Pi cannot remove the copy itself.
        for advice in [Copy.restoreAdvice, Copy.removeAdvice, Copy.explanation, Ticket.alreadyRemoved, Ticket.nowVerified, Ticket.changed] {
            XCTAssertFalse(advice.contains("Finder"), advice)
            XCTAssertFalse(advice.contains("yourself"), advice)
        }
        XCTAssertTrue(Ticket.notRemovable.contains("yourself in Finder"))
        XCTAssertNotEqual(Ticket.alreadyRemoved, Ticket.nowVerified)
        // A repaired copy may still need a new version or be blocked from launch,
        // so the refusal must not promise that it can start.
        XCTAssertFalse(Ticket.nowVerified.contains("can start"), Ticket.nowVerified)
        XCTAssertTrue(Ticket.nowVerified.contains("status"), Ticket.nowVerified)
        XCTAssertNotEqual(Ticket.alreadyRemoved, Ticket.notRemovable)
    }
}
