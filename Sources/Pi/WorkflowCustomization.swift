import CryptoKit
import Darwin
import Foundation
import Yams

/// The editor accepts launch metadata and literal defaults. Executable YAML is
/// reconstructed from a reviewed recipe, including when checking a saved version.
struct WorkflowCustomization: Sendable {
    static let prefix = "pi-custom-"
    static let group = "custom-workflows"

    struct Values: Codable, Equatable {
        var slug: String
        var title: String
        var description: String
        var defaults: [String: String]
    }

    struct Version: Codable, Equatable {
        let recipe: String
        let number: Int
        let values: Values

        var id: String { "\(prefix)\(values.slug)-v\(number)" }
    }

    struct Step: Identifiable {
        let id: Int
        let depth: Int
        let title: String
        let detail: String
        let isAttorneyGate: Bool
    }

    struct Draft: Identifiable {
        let id = UUID()
        let recipe: Recipe
        let previous: Version?
        var values: Values
        /// The saved copy this draft rebuilds from the reviewed recipe because
        /// its file no longer verifies. It keeps that copy's workflow ID.
        let restores: String?

        init(recipe: Recipe, previous: Version?, values: Values, restores: String? = nil) {
            self.recipe = recipe
            self.previous = previous
            self.values = values
            self.restores = restores
        }

        /// What a restore rebuilds, naming report guards only when the recipe has them.
        var restoreNote: String? {
            guard restores != nil else { return nil }
            let rebuilt = recipe.hasReportGuards ? "steps, agents, and report guards" : "steps and agents"
            return "Rebuilds the \(rebuilt) from the reviewed recipe. Edits made to the file outside Pi are not kept. The changed copy stays listed until you choose Remove This Copy… on it."
        }
    }

    /// A saved copy whose file no longer matches what Pi wrote from its
    /// reviewed recipe, for example after a hand edit. It is listed so the
    /// copy does not silently vanish, and it can never launch.
    struct UnverifiedCopy: Equatable {
        let id: String
        let title: String
        /// Whether its saved values can seed a new version from the reviewed recipe.
        let canRestore: Bool

        static let explanation = "This saved workflow was changed outside Pi, so Pi cannot confirm that it still matches its reviewed recipe. It will not start from this app."
        static let restoreAdvice = "Choose Restore from Reviewed Recipe… to save a new version with its title and launch defaults. Edits made to the file outside Pi are not kept. Choose Remove This Copy… when you no longer need the changed file."
        static let removeAdvice = "Pi cannot rebuild this copy from a reviewed recipe. Choose Remove This Copy… to delete the changed file, then start a new copy from the original workflow if you need one."
    }

    /// The exact file a removal confirmation describes. Removal goes ahead only
    /// while the file at that name is still this regular file with these
    /// contents, so a file swapped in after confirming is never removed.
    struct RemovalTicket: Equatable {
        let id: String
        fileprivate let device: dev_t
        fileprivate let inode: ino_t
        fileprivate let digest: SHA256Digest

        var fileName: String { "\(id).yaml" }

        static let warning = "This permanently deletes the changed file from .pi/workflows on this Mac. The original workflow, your other saved versions and past runs are not affected."
        static let notRemovable = "Pi only removes a saved copy that is a regular file in .pi/workflows. This one is a link, a folder or another kind of file, so Pi left it in place. Remove it yourself in Finder if you no longer need it."
        static let changed = "This copy changed after you chose Remove, so Pi left it in place. Choose Remove This Copy… again to review it."
        static let alreadyRemoved = "This copy is no longer in .pi/workflows. It was already removed outside Pi, so there is nothing left to remove."
        static let nowVerified = "This copy passes verification again, so Pi kept it. Check its status in the list before you start a run."
    }

    struct Recipe {
        let id: String
        let launch: WorkflowLaunchSpec
        let steps: [Step]
        var isTemplate: Bool { id == templateID }
        /// Whether the runtime would run report guards for this recipe: its
        /// guard fence is present and passes the runtime's validation.
        var hasReportGuards: Bool { !reportChecks.isEmpty }
        /// Whether the recipe has a guard fence that the runtime would reject,
        /// so no report checks run and the report is marked for review instead.
        var hasUnreadableReportGuards: Bool { WorkflowCustomization.hasUnreadableGuards(doc: doc, launch: launch) }
        /// The declared report guards in plain words, in fence order; empty when
        /// the recipe has none or the runtime would reject its fence.
        var reportChecks: [ReportCheck] { WorkflowCustomization.reportChecks(doc: doc, launch: launch) }

        fileprivate let yaml: Node
        fileprivate let launchYAML: Node
        fileprivate let doc: String
    }

    /// One report guard the runtime runs over the guarded step's output,
    /// described for an attorney rather than as fence YAML.
    struct ReportCheck: Identifiable, Equatable {
        let id: Int
        let guardName: String
        let title: String
        let detail: String
        /// The step whose output is checked, as its label in the recipe.
        let step: String

        /// Shown when a recipe's guard fence would be rejected by the runtime.
        static let unreadable = "This workflow's orchestrator-guards block cannot be read, so no automated report checks run. The report is marked for attorney review instead."
        static let none = "This workflow has no automated report checks. Only attorney review checks the report."
        static let howChecked = "Checked on this Mac after the report is written, independently of the model that wrote it. Results appear in the report's Quality guards section."
    }

    struct Problem: LocalizedError {
        let message: String
        /// The errno behind a failed file operation, or 0.
        var code: Int32 = 0
        var errorDescription: String? { message }
    }

    struct DuplicateWorkflowID: LocalizedError {
        var errorDescription: String? { "That workflow ID already exists. Choose another ID." }
    }

    struct SaveFailure {
        let error: Error

        var message: String { error.localizedDescription }

        func afterEdit(idChanged: Bool) -> Self? {
            error is DuplicateWorkflowID && !idChanged ? self : nil
        }
    }

    private static let header = "# Pi customized workflow 1: "
    private static let maximumBytes = 256 * 1024
    private static let templateID = "document-intake-template"

    // These reviewed recipes all use the generic target-based source scope.
    // Revisit the recipe and its tests when changing a pinned workflow.
    static let reviewedRecipes = [
        "adversarial-brief": "7fc44532cf7e852f341eade448e9bc5e3475f3d2cfd8e9d39df6cd113ac98abd",
        "compliance-audit": "3a870c145ba0f75b0b4c9b4ce40cb15db78dfd136e03b1dc6f7142e628ce259c",
        "contract-review": "a110780901ac46ed2f8e1baec27ecfb3282fe47f42e58bc3623c69e6a9a660ec",
        "discovery-review": "8f3e503085d1b96d767ba094a2be7deab5ec65f9b5ab40fd891548d101b13da2",
        "document-onboarding": "605ea656e12831ac0db281ebec217c803fbeeba856f079123cb5ce9a9605d97d",
        "monte-carlo-trial-simulator": "6e34c0ce795a17fc3c454a9d3fb28f7432d1b6d3c9c58ea2d0570254fcc64c2d",
    ]

    static func customizationRestriction(for id: String) -> String? {
        switch id {
        case "due-diligence", "deal-memo":
            return "The Due Diligence to Deal Memo handoff requires the built-in workflows."
        case "kb-query", "legal-research", "deposition-prep", "cross-exam-simulation":
            return "Knowledge-folder source tracking requires the built-in workflow."
        case "sentinel":
            return "Portfolio source tracking requires the built-in workflow."
        case "persistent-case-team":
            return "Matter record updates require the built-in workflow."
        default:
            return nil
        }
    }

    private static let contractDependencies = [
        "red-blue-review": "6f3a1cec790cb2b80c2d0e238982fdb0b1c2d3031c5a00656c16d724b9a6d914",
        "summary-generation": "664d5521eac3f7de3aa8da66d73e5e92c72edd9d0df32a04eeba04dd50a9f08a",
    ]

    /// A small read-only flow using the existing document classifier persona.
    private static let template = """
    name: document-intake-template
    description: Classify a document and identify intake questions for attorney review.
    params:
      - { name: target, required: true, description: Source document }
      - { name: context, description: Intake goal }
      - { name: run_id, default: "" }
    doc: |-
      ```orchestrator-launch
      title: Document Intake
      icon: doc.badge.plus
      group: custom-workflows
      file: { kind: file, label: document, param: target }
      fields:
        - { param: context, label: Intake goal, kind: text, default: Identify important terms and missing materials. }
      review:
        focusTitle: Attorney intake focus
        focusSubtitle: Verify the intake findings against the source document.
        blurb: Confirm the classification and flag any missing material before recording a decision.
      ```
    flow:
      kind: agent
      profile: document-classifier
      label: intake-classification
      task: |-
        Classify the document at {params.target}.
        Intake goal: {params.context}
        Include an Attorney intake focus section with unchecked Markdown checklist items for counsel.
        Return the complete report using pi_agents_submit_result.
    """

    let projectDirectory: URL

    static func owns(_ id: String) -> Bool { id.lowercased().hasPrefix(prefix) }

    func prepareDraft(editing id: String?) async throws -> sending Draft {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let draft = try id.map { try edit(id: $0) } ?? newDraft()
                    continuation.resume(returning: draft)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func newDraft() throws -> Draft {
        try makeDraft(recipe: loadRecipe(Self.templateID), titleSuffix: "", slug: "document-intake")
    }

    func edit(id: String) throws -> Draft {
        if Self.owns(id) {
            if let (version, recipe, _) = verified(id: id) {
                return Draft(recipe: recipe, previous: version, values: version.values)
            }
            return try restoreDraft(id: id)
        }
        return try makeDraft(recipe: loadRecipe(id), titleSuffix: " Copy", slug: "\(id)-copy")
    }

    /// Seeds a new version of an unverified copy from its reviewed recipe. Only
    /// the saved title, description, and defaults carry over, and they are
    /// checked like any other draft; the file's steps and guards are ignored.
    func restoreDraft(id: String) throws -> Draft {
        guard Self.restorableID(id), let (version, _) = savedHeader(id: id),
              let recipe = try? loadRecipe(version.recipe) else {
            throw Problem(message: "This saved workflow could not be verified against its reviewed recipe.")
        }
        var values = version.values
        values.defaults = normalizedDefaults(values.defaults, for: recipe)
        return Draft(recipe: recipe, previous: nil, values: values, restores: id)
    }

    /// Keeps each launch field's saved value when it is valid, otherwise the
    /// reviewed default, and drops keys the recipe does not declare.
    private func normalizedDefaults(_ saved: [String: String], for recipe: Recipe) -> [String: String] {
        Dictionary(uniqueKeysWithValues: recipe.launch.fields.map { field in
            if let value = saved[field.param],
               Self.fieldIssues([field], values: [field.param: value], project: projectDirectory).isEmpty {
                return (field.param, value)
            }
            return (field.param, field.defaultValue)
        })
    }

    /// Describes a saved copy that fails verification; nil when it verifies or is not a saved copy.
    func unverifiedCopy(id: String) -> UnverifiedCopy? {
        guard Self.validSavedID(id), verified(id: id) == nil else { return nil }
        guard let (version, _) = savedHeader(id: id) else {
            return UnverifiedCopy(id: id, title: id, canRestore: false)
        }
        let title = version.values.title
        let readable = Self.validText(title, limit: 100, multiline: false)
            && !title.trimmingCharacters(in: .whitespaces).isEmpty
        return UnverifiedCopy(
            id: id,
            title: readable ? "\(title) · v\(version.number)" : id,
            canRestore: Self.restorableID(id) && (try? loadRecipe(version.recipe)) != nil
        )
    }

    /// Pins the unverified copy a removal confirmation will describe. Throws
    /// a message saying why not when the copy is already gone, verifies again,
    /// or is a symlink or not a regular file Pi can read.
    func removalTicket(id: String) throws -> RemovalTicket {
        guard Self.validSavedID(id) else { throw Problem(message: RemovalTicket.notRemovable) }
        let target = try withWorkflowDirectory { fd in try Self.removalTarget("\(id).yaml", in: fd) }
        switch target {
        case .missing:
            throw Problem(message: RemovalTicket.alreadyRemoved)
        case .notRegular:
            throw Problem(message: RemovalTicket.notRemovable)
        case let .file(info, data):
            guard verified(id: id) == nil else { throw Problem(message: RemovalTicket.nowVerified) }
            return RemovalTicket(id: id, device: info.st_dev, inode: info.st_ino, digest: SHA256.hash(data: data))
        }
    }

    /// Deletes the confirmed unverified copy. The file is first renamed to a
    /// private name inside the pinned workflows directory and checked there, so
    /// only the confirmed file can be deleted; anything else is put back.
    func remove(_ ticket: RemovalTicket) throws {
        guard Self.validSavedID(ticket.id) else { throw Problem(message: RemovalTicket.notRemovable) }
        guard verified(id: ticket.id) == nil else { throw Problem(message: RemovalTicket.nowVerified) }
        try withWorkflowDirectory { fd in
            let name = ticket.fileName
            let holding = ".pi-custom-\(UUID().uuidString).removing"
            guard renameatx_np(fd, name, fd, holding, UInt32(RENAME_EXCL)) == 0 else {
                if errno == ENOENT { throw Problem(message: RemovalTicket.alreadyRemoved) }
                throw Self.ioProblem()
            }
            func putBack(_ reason: String) -> Problem {
                guard renameatx_np(fd, holding, fd, name, UInt32(RENAME_EXCL)) == 0 else {
                    return Problem(message: "\(reason) Pi could not put it back, so it is in .pi/workflows as \(holding).")
                }
                return Problem(message: reason)
            }
            // A symlink or folder swapped in after confirming is never opened and is put back.
            switch try? Self.removalTarget(holding, in: fd) {
            case .missing:
                throw Problem(message: RemovalTicket.alreadyRemoved)
            case .notRegular:
                throw putBack(RemovalTicket.notRemovable)
            case let .file(info, data)?
                where info.st_dev == ticket.device && info.st_ino == ticket.inode
                    && SHA256.hash(data: data) == ticket.digest:
                break
            default:
                throw putBack(RemovalTicket.changed)
            }
            guard unlinkat(fd, holding, 0) == 0 else {
                let reason = String(cString: strerror(errno))
                throw putBack("Pi could not remove this copy (\(reason)). Remove .pi/workflows/\(name) yourself in Finder if you no longer need it.")
            }
        }
    }

    private enum RemovalTarget {
        case missing
        case notRegular
        case file(stat, Data)
    }

    /// What is at a name a removal would delete, without following a symlink.
    private static func removalTarget(_ name: String, in directory: Int32) throws -> RemovalTarget {
        var info = stat()
        guard fstatat(directory, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else {
            if errno == ENOENT { return .missing }
            throw ioProblem()
        }
        guard info.st_mode & S_IFMT == S_IFREG else { return .notRegular }
        // O_NOFOLLOW: a symlink swapped in after the check fails to open.
        guard let (opened, data) = try readFile(name, from: directory) else {
            return fstatat(directory, name, &info, AT_SYMLINK_NOFOLLOW) == 0 ? .notRegular : .missing
        }
        return .file(opened, data)
    }

    private func makeDraft(recipe: Recipe, titleSuffix: String, slug: String) -> Draft {
        let launch = recipe.launch
        var number = 1
        var suggestedSlug = slug
        if let names = try? withWorkflowDirectory({ try workflowNames(in: $0) }) {
            while Self.latestVersion(slug: suggestedSlug, names: names) > 0 {
                number += 1
                suggestedSlug = "\(slug)-\(number)"
            }
        }
        let title = launch.title + titleSuffix + (number > 1 ? " \(number)" : "")
        return Draft(recipe: recipe, previous: nil, values: Values(
            slug: suggestedSlug, title: title, description: launch.description,
            defaults: Dictionary(uniqueKeysWithValues: launch.fields.map { ($0.param, $0.defaultValue) })
        ))
    }

    func issues(in draft: Draft) -> [String] {
        let values = draft.values
        var issues: [String] = []
        var slugAccepted = Self.validSlug(values.slug)
        if let previous = draft.previous, previous.values.slug != values.slug { slugAccepted = false }
        if let restores = draft.restores, !Self.restorableID(restores) || Self.slug(ofSavedID: restores) != values.slug {
            slugAccepted = false
        }
        if !slugAccepted {
            issues.append("Use 1–48 lowercase letters, digits, or single hyphens between words for the workflow ID.")
        }
        if !Self.validText(values.title, limit: 100, multiline: false) || values.title.trimmingCharacters(in: .whitespaces).isEmpty {
            issues.append("Enter a title of 1–100 characters on one line.")
        }
        if !Self.validText(values.description, limit: 800, multiline: true) || values.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            issues.append("Enter a description of 1–800 characters.")
        }
        let fields = draft.recipe.launch.fields
        if Set(values.defaults.keys) != Set(fields.map(\.param)) {
            issues.append("Defaults must match the recipe's launch fields.")
        }
        issues.append(contentsOf: Self.fieldIssues(fields, values: values.defaults, project: projectDirectory))
        return issues
    }

    /// One reviewed value the draft would change, in launch-card order.
    struct Change: Identifiable, Equatable {
        let id: String
        let label: String
        let from: String
        let to: String

        /// How a compared value reads in the summary; blank values read as empty.
        static func display(_ value: String) -> String {
            value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "(empty)" : value
        }
    }

    /// What saving would change: against the previous version when revising,
    /// otherwise against the reviewed recipe. Steps and guards never change.
    func changes(in draft: Draft) -> (baseline: String, changes: [Change]) {
        let launch = draft.recipe.launch
        let base = draft.previous?.values ?? Values(
            slug: "", title: launch.title, description: launch.description,
            defaults: Dictionary(uniqueKeysWithValues: launch.fields.map { ($0.param, $0.defaultValue) })
        )
        let baseline = draft.previous.map { "v\($0.number)" } ?? launch.title
        var changes: [Change] = []
        func compare(_ id: String, _ label: String, _ from: String, _ to: String) {
            if from != to { changes.append(Change(id: id, label: label, from: from, to: to)) }
        }
        compare("title", "Title", base.title, draft.values.title)
        compare("description", "Description", base.description, draft.values.description)
        for field in launch.fields {
            compare("default.\(field.param)", field.label,
                    base.defaults[field.param] ?? "", draft.values.defaults[field.param] ?? "")
        }
        return (baseline, changes)
    }

    private static func validText(_ value: String, limit: Int, multiline: Bool) -> Bool {
        value.count <= limit && value.utf8.count <= limit * 4 && value.unicodeScalars.allSatisfy {
            if $0 == "\n" || $0 == "\t" { return multiline }
            return !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
        }
    }

    private static func validSlug(_ slug: String) -> Bool {
        slug.utf8.count <= 48 && slug.range(of: "^[a-z0-9]+(-[a-z0-9]+)*$", options: [.regularExpression, .anchored])
            .map { $0 == slug.startIndex..<slug.endIndex } == true
    }

    static func fieldIssues(_ fields: [LaunchField], values: [String: String], project: URL) -> [String] {
        fields.compactMap { field in
            let value = values[field.param] ?? ""
            switch field.kind {
            case .choice:
                guard field.options.contains(value) else { return "Choose an option for \(field.label)." }
            case .line:
                guard validText(value, limit: 512, multiline: false) else {
                    return "Use a single line of up to 512 characters for \(field.label)."
                }
            case .text:
                guard validText(value, limit: 4000, multiline: true) else {
                    return "Use up to 4,000 characters for \(field.label), with no control characters."
                }
            }
            if field.param == "knowledge_dir", !value.isEmpty {
                let parts = value.split(separator: "/", omittingEmptySubsequences: false)
                let root = project.standardizedFileURL.resolvingSymlinksInPath().path
                let resolved = project.appendingPathComponent(value).standardizedFileURL.resolvingSymlinksInPath().path
                guard parts.allSatisfy({ !$0.isEmpty && !$0.hasPrefix(".") }),
                      resolved.hasPrefix(root + "/"),
                      !resolved.dropFirst(root.count + 1).split(separator: "/").contains(where: { $0.hasPrefix(".") }) else {
                    return "\(field.label) must be a relative folder inside this workspace."
                }
            }
            return nil
        }
    }

    enum Availability: Hashable {
        case hidden
        case available
        case restricted(String)
    }

    func duplicationAvailability(id: String) -> Availability {
        if let reason = Self.customizationRestriction(for: id) {
            return .restricted(reason)
        }
        guard Self.reviewedRecipes[id] != nil else { return .hidden }
        do {
            _ = try loadRecipe(id)
            return .available
        } catch {
            return .restricted(error.localizedDescription)
        }
    }

    private func loadRecipe(_ id: String) throws -> Recipe {
        let yaml: String
        var dependencies: [String: Node] = [:]
        if id == Self.templateID {
            yaml = Self.template
        } else if let hash = Self.reviewedRecipes[id] {
            yaml = try reviewedYAML(id: id, hash: hash)
            if id == "contract-review" {
                for (dependency, hash) in Self.contractDependencies {
                    let source = try reviewedYAML(id: dependency, hash: hash)
                    dependencies[dependency] = try Yams.compose(yaml: source)
                }
            }
        } else {
            throw Problem(message: Self.customizationRestriction(for: id)
                          ?? "This workflow has no reviewed recipe for customization.")
        }
        guard let root = try Yams.compose(yaml: yaml), root["name"]?.string == id,
              let doc = root["doc"]?.string,
              case .body(let block) = WorkflowLaunchSpec.fencedBlock(named: WorkflowLaunchSpec.fenceName, in: doc),
              let launchYAML = try Yams.compose(yaml: block),
              let launch = WorkflowLaunchSpec.parse(yaml: yaml),
              Set(launch.fields.map(\.param)).count == launch.fields.count,
              launch.fields.allSatisfy({ launch.params[$0.param] != nil && $0.param != "run_id" && (launch.inputKind == .none || $0.param != launch.fileParam) }) else {
            throw Problem(message: "Could not read the recipe's launch fields.")
        }
        var steps: [Step] = []
        Self.preview(root["flow"] ?? root, dependencies: dependencies, depth: 0, steps: &steps)
        return Recipe(id: id, launch: launch, steps: steps, yaml: root, launchYAML: launchYAML, doc: doc)
    }

    private func reviewedYAML(id: String, hash: String) throws -> String {
        // The pinned hash admits only the reviewed bytes, which are UTF-8 text.
        let data = try withWorkflowDirectory { fd in try Self.readFile("\(id).yaml", from: fd)?.data }
        guard let data, SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == hash,
              let yaml = String(data: data, encoding: .utf8) else {
            throw Problem(message: "The installed \(id) YAML does not match its reviewed recipe.")
        }
        return yaml
    }

    private static func preview(_ node: Node, dependencies: [String: Node], depth: Int, steps: inout [Step]) {
        let kind = node["kind"]?.string ?? "agent"
        let profile = node["profile"]?.string
        let name = node["name"]?.string
        let isGate = profile == "attorney-gate"
        let title = node["label"]?.string ?? name ?? profile ?? kind.capitalized
        let detail = isGate ? "Attorney decision" : (profile ?? kind.capitalized)
        steps.append(Step(id: steps.count, depth: depth, title: title, detail: detail, isAttorneyGate: isGate))
        if let name, kind == "workflow", let child = dependencies[name] {
            preview(child["flow"] ?? child, dependencies: dependencies, depth: depth + 1, steps: &steps)
        }
        for step in node["steps"]?.array() ?? [] {
            preview(step, dependencies: dependencies, depth: depth + 1, steps: &steps)
        }
        if let branches = node["branches"]?.mapping {
            for branch in branches.values {
                preview(branch, dependencies: dependencies, depth: depth + 1, steps: &steps)
            }
        }
        for arm in node["cases"]?.array() ?? [] {
            if let step = arm["then"] {
                preview(step, dependencies: dependencies, depth: depth + 1, steps: &steps)
            }
        }
        for key in ["body", "else", "reduce"] {
            if let step = node[key] {
                preview(step, dependencies: dependencies, depth: depth + 1, steps: &steps)
            }
        }
    }

    /// Preview and persistence share the same typed representation. Only
    /// string scalars are introduced by the draft, so YAML syntax stays inert.
    private func render(_ version: Version, recipe: Recipe, allowUnicode: Bool = true) throws -> Data {
        let parameters = version.values.defaults
        var root = recipe.yaml
        var launch = recipe.launchYAML
        root["name"] = Self.string(version.id)
        root["description"] = Self.string(version.values.description)
        if var mapping = root.mapping {
            mapping["trigger"] = nil
            root = .mapping(mapping)
        }
        launch["title"] = Self.string("\(version.values.title) · v\(version.number)")
        launch["group"] = Self.string(Self.group)
        if var fields = launch["fields"]?.sequence {
            for i in fields.indices {
                guard let name = fields[i]["param"]?.string, let value = parameters[name] else { continue }
                fields[i]["default"] = Self.string(value)
            }
            launch["fields"] = .sequence(fields)
        }
        let opening = "```\(WorkflowLaunchSpec.fenceName)\n"
        let closed = "\n```"
        guard let start = recipe.doc.range(of: opening),
              let end = recipe.doc.range(of: closed, range: start.upperBound..<recipe.doc.endIndex) else {
            throw Problem(message: "The recipe's launch section could not be replaced.")
        }
        let block = try Yams.serialize(node: launch, width: -1).trimmingCharacters(in: .newlines)
        let doc = String(recipe.doc[..<start.upperBound]) + block + String(recipe.doc[end.lowerBound...])
        root["doc"] = Node(doc, .implicit, .literal)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let metadata = try encoder.encode(version).base64EncodedString()
        // The guard reader finds the fence in the raw YAML. Preserve the
        // literal doc block even when the recipe contains Unicode.
        return Data(try "\(Self.header)\(metadata)\n\(Yams.serialize(node: root, allowUnicode: allowUnicode))".utf8)
    }

    private static func string(_ value: String) -> Node { Node(value, .implicit, .doubleQuoted) }

    func save(_ draft: Draft) throws -> Version {
        if let issue = issues(in: draft).first { throw Problem(message: issue) }
        let recipe = try loadRecipe(draft.recipe.id)
        if let previous = draft.previous {
            guard verified(id: previous.id)?.0 == previous, previous.recipe == recipe.id else {
                throw Problem(message: "The previous version changed on disk. Reopen it before saving.")
            }
        }
        if let restores = draft.restores {
            guard let (header, _) = savedHeader(id: restores), header.recipe == recipe.id,
                  header.values.slug == draft.values.slug else {
                throw Problem(message: "The saved workflow changed on disk. Reopen it before restoring.")
            }
        }
        return try withWorkflowDirectory(createIfMissing: true) { fd in
            let names = try workflowNames(in: fd)
            let latest = Self.latestVersion(slug: draft.values.slug, names: names)
            let base = max(latest, draft.previous?.number ?? 0)
            guard draft.previous != nil || draft.restores != nil || base == 0 else {
                throw DuplicateWorkflowID()
            }
            guard base < Int.max else { throw Problem(message: "No version number is available.") }
            let version = Version(recipe: recipe.id, number: base + 1, values: draft.values)
            try Self.publish(render(version, recipe: recipe), named: "\(version.id).yaml", in: fd)
            return version
        }
    }

    private static func latestVersion(slug: String, names: [String]) -> Int {
        let stem = "\(prefix)\(slug)-v"
        return names.filter { $0.hasPrefix(stem) }.compactMap { Int($0.dropFirst(stem.count)) }.max() ?? 0
    }

    /// Keep filenames so verified copies and their pinned dependencies can exclude their own files.
    struct WorkflowNameIndex {
        fileprivate var filesByName: [String: Set<String>] = [:]
        fileprivate var unreadableFiles: Set<String> = []

        fileprivate func permits(_ expectedNames: Set<String>) -> Bool {
            let expectedFiles = Set(expectedNames.map { "\($0).yaml" })
            return unreadableFiles.isSubset(of: expectedFiles) && expectedNames.allSatisfy {
                filesByName[$0, default: []].isSubset(of: expectedFiles)
            }
        }
    }

    func savedLaunch(id: String) -> (spec: WorkflowLaunchSpec, status: WorkflowInstallStatus)? {
        savedLaunch(id: id) { workflowNameIndex() }
    }

    func savedLaunch(id: String, names: () -> WorkflowNameIndex?) -> (spec: WorkflowLaunchSpec, status: WorkflowInstallStatus)? {
        guard let (version, recipe, yaml) = verified(id: id),
              let spec = WorkflowLaunchSpec.parse(yaml: yaml) else { return nil }
        if Self.needsNewVersion(recipe: recipe, yaml: yaml) {
            return (spec, .needsNewVersion)
        }

        var expectedNames: Set<String> = [id]
        if version.recipe == "contract-review" {
            expectedNames.formUnion(Self.contractDependencies.keys)
        }
        let namesAvailable = names()?.permits(expectedNames) == true
        return (spec, namesAvailable ? .ready : .launchBlocked)
    }

    func canLaunch(_ launch: WorkflowLaunchSpec) -> Bool {
        guard let saved = savedLaunch(id: launch.workflowName) else { return false }
        return saved.spec == launch && saved.status == .ready
    }

    // Older saves can match the reviewed recipe after parsing but hide its guard
    // fence from the runtime, which looks for the fence in the raw YAML. Any
    // saved file whose raw text the runtime would read differently needs a new version.
    private static func needsNewVersion(recipe: Recipe, yaml: String) -> Bool {
        reportChecks(doc: yaml, launch: recipe.launch) != recipe.reportChecks
    }

    /// Whether the text has a guard block that the runtime would reject.
    static func hasUnreadableGuards(doc: String, launch: WorkflowLaunchSpec) -> Bool {
        guardBlock(doc) != nil && reportChecks(doc: doc, launch: launch).isEmpty
    }

    /// The guard names `validateSpec` in guards.ts accepts.
    private static let runtimeGuards: Set<String> = ["citations", "severity", "privilege", "signals", "coaching"]

    /// The YAML 1.2 core schema the runtime's `yaml` package uses, so `yes`
    /// stays a string and only `true`/`false` are booleans.
    // swiftlint:disable force_try
    private static var coreSchema: Resolver { try! Resolver.basic
        .appending(.null, "^(?:~|null|Null|NULL|)$")
        .appending(.bool, "^(?:true|True|TRUE|false|False|FALSE)$")
        .appending(.int, "^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$")
        .appending(.float, "^(?:[-+]?(?:\\.[0-9]+|[0-9]+(?:\\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\\.(?:inf|Inf|INF)|\\.(?:nan|NaN|NAN))$") }
    // swiftlint:enable force_try

    /// The guard block text, found and unindented the way `guardBlock` in guards.ts does.
    static func guardBlock(_ text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: "```orchestrator-guards\\s*\\n([\\s\\S]*?)\\n\\s*```"),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let range = Range(match.range(at: 1), in: text) else { return nil }
        let lines = text[range].split(separator: "\n", omittingEmptySubsequences: false)
        let indents = lines.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .map { $0.prefix(while: { $0 == " " }).count }
        guard let indent = indents.min() else { return lines.map { _ in "" }.joined(separator: "\n") }
        return lines.map { String($0.dropFirst(indent)) }.joined(separator: "\n")
    }

    /// Whether `validateSpec` in guards.ts accepts the parsed fence: a mapping
    /// whose `checks` is a non-empty list of known guards with valid `record_steps`, and whose
    /// `checklist_version`, when present at all, is the number 1.
    /// Returns the step the runtime reads, or nil when it rejects the fence.
    private static func runtimeStep(_ raw: Any?) -> String? {
        guard let root = raw as? [AnyHashable: Any],
              let checks = root["checks"] as? [Any], !checks.isEmpty else { return nil }
        for rawCheck in checks {
            guard let check = rawCheck as? [AnyHashable: Any],
                  let name = check["guard"] as? String,
                  runtimeGuards.contains(name) else { return nil }
            if let recordSteps = check["record_steps"] {
                guard let labels = recordSteps as? [String],
                      labels.allSatisfy({ label in
                          label.unicodeScalars.contains { !$0.properties.isWhitespace }
                      }) else { return nil }
            }
        }
        if let version = root["checklist_version"] {
            // A YAML boolean can bridge to a number, so rule it out first.
            guard !(version is Bool) else { return nil }
            if let int = version as? Int {
                guard int == 1 else { return nil }
            } else if let double = version as? Double {
                guard double == 1 else { return nil }
            } else {
                return nil
            }
        }
        guard let step = root["step"] as? String, !step.isEmpty else { return "report" }
        return step
    }

    /// Reads the guard fence the same way the runtime does: the whole fence is
    /// rejected unless `validateSpec` would accept it, and `step` is used only
    /// when it is a non-empty string, otherwise "report".
    static func reportChecks(doc: String, launch: WorkflowLaunchSpec) -> [ReportCheck] {
        guard let block = guardBlock(doc),
              let stepName = runtimeStep(try? Yams.load(yaml: block, coreSchema)),
              let root = try? Yams.compose(yaml: block, coreSchema),
              let checks = root["checks"]?.array() else { return [] }
        var result: [ReportCheck] = []
        for check in checks {
            guard let name = check["guard"]?.string else { return [] }
            let sources = recordSources(check, launch: launch)
            let (title, detail): (String, String)
            switch name {
            case "citations":
                title = "Statements in the record"
                detail = "Dates, numbers, and quotations in the report are checked against \(sources ?? "the record")."
                    + sectionScope(check)
            case "severity":
                title = "Checklist severity"
                detail = "Each checklist finding's severity is graded again independently, and findings graded two levels away are flagged."
            case "privilege":
                title = "Privilege in the production set"
                detail = "Each document in \(sources ?? "the record") is coded for privilege independently, and the report is blocked if its production set includes a document that should be withheld."
            case "signals":
                title = "Missed alerts"
                detail = "Signal files in \(sources ?? "the record") are classified independently and compared with the report."
            case "coaching":
                title = "Witness coaching"
                detail = "The report is checked independently for language that could coach a witness."
            default:
                return []
            }
            result.append(ReportCheck(id: result.count, guardName: name, title: title, detail: detail, step: stepName))
        }
        if root["checklist_version"] != nil {
            result.append(ReportCheck(
                id: result.count, guardName: "checklist-evidence", title: "Checklist source quotations",
                detail: "Each checklist item must quote the source it names word for word, and the periods and rates it states must match that quotation.",
                step: stepName))
        }
        return result
    }

    /// The record a check reads, naming launch inputs by their labels.
    private static func recordSources(_ check: Node, launch: WorkflowLaunchSpec) -> String? {
        var names: [String] = []
        for path in check["record"]?.array().compactMap(\.string) ?? [] {
            let trimmed = path.trimmingCharacters(in: .whitespaces)
            if let match = trimmed.wholeMatch(of: /\{params\.([\w-]+)\}/) {
                let param = String(match.1)
                if param == launch.fileParam, launch.inputKind != .none {
                    names.append("the chosen \(launch.fileLabel)")
                } else if let field = launch.fields.first(where: { $0.param == param }) {
                    names.append("the \(field.label) input")
                } else {
                    names.append("the \(param) input")
                }
            } else if !trimmed.isEmpty {
                names.append(trimmed)
            }
        }
        for step in check["record_steps"]?.array().compactMap(\.string) ?? [] {
            names.append("the \(step) step's output")
        }
        if check["record_text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false {
            names.append("the supplied facts")
        }
        return names.isEmpty ? nil : prose(names)
    }

    private static func prose(_ names: [String]) -> String {
        switch names.count {
        case 1: return names[0]
        case 2: return "\(names[0]) and \(names[1])"
        default: return names.dropLast().joined(separator: ", ") + ", and " + names[names.count - 1]
        }
    }

    /// Which report sections a citation check reads. The Quality guards
    /// section is the checks' own output, so it is not mentioned.
    private static func sectionScope(_ check: Node) -> String {
        func list(_ key: String) -> [String] {
            (check[key]?.array().compactMap(\.string) ?? []).filter { $0 != "Quality guards" }
        }
        func sections(_ names: [String]) -> String {
            "the \(prose(names)) section\(names.count == 1 ? "" : "s")"
        }
        var scope = ""
        let included = list("include"), skipped = list("skip")
        if !included.isEmpty { scope += " Only \(sections(included)) \(included.count == 1 ? "is" : "are") checked." }
        if !skipped.isEmpty { scope += " Not checked: \(sections(skipped))." }
        return scope
    }

    private static func validSavedID(_ id: String) -> Bool {
        id.range(of: "^pi-custom-[a-z0-9-]{1,48}-v[1-9][0-9]*$", options: .regularExpression)
            .map({ $0 == id.startIndex..<id.endIndex }) == true
    }

    /// A saved ID whose workflow ID could be saved again, so a restore can keep it.
    private static func restorableID(_ id: String) -> Bool {
        slug(ofSavedID: id).map(validSlug) == true
    }

    private static func slug(ofSavedID id: String) -> String? {
        guard validSavedID(id), let v = id.range(of: "-v", options: .backwards) else { return nil }
        return String(id[id.index(id.startIndex, offsetBy: prefix.count)..<v.lowerBound])
    }

    /// The version metadata a saved file claims in its first line. It is
    /// trusted only after `verified` re-renders the file byte for byte.
    private func savedHeader(id: String) -> (Version, Data)? {
        guard Self.validSavedID(id),
              let data = try? withWorkflowDirectory({ try Self.readText("\(id).yaml", from: $0)?.data }),
              let firstLine = data.split(separator: UInt8(ascii: "\n"), maxSplits: 1).first,
              let line = String(data: Data(firstLine), encoding: .utf8), line.hasPrefix(Self.header),
              let metadata = Data(base64Encoded: String(line.dropFirst(Self.header.count))),
              let version = try? JSONDecoder().decode(Version.self, from: metadata),
              version.id == id, version.number > 0 else { return nil }
        return (version, data)
    }

    private func verified(id: String) -> (Version, Recipe, String)? {
        guard let (version, data) = savedHeader(id: id),
              let yaml = String(data: data, encoding: .utf8),
              let recipe = try? loadRecipe(version.recipe),
              issues(in: Draft(recipe: recipe, previous: nil, values: version.values)).isEmpty else { return nil }
        // Earlier versions can still be reopened and saved as a new version.
        guard (try? render(version, recipe: recipe)) == data
                || (try? render(version, recipe: recipe, allowUnicode: false)) == data else { return nil }
        return (version, recipe, yaml)
    }

    private var directory: URL { projectDirectory.appendingPathComponent(".pi/workflows", isDirectory: true) }

    /// The workflow files in `.pi/workflows`, listed through the same pinned
    /// descriptors as every read, so a symlinked `.pi` or `.pi/workflows` is
    /// refused rather than listing a folder outside the project.
    func workflowFiles() throws -> [URL] {
        let names = try withWorkflowDirectory { try Self.workflowFileNames(in: $0) }
        return names.map { directory.appendingPathComponent($0, isDirectory: false) }
    }

    /// The most entries `.pi/workflows` may hold before listing it fails
    /// closed. A real project has a few dozen; the cap bounds the scan.
    static let maxWorkflowDirectoryEntries = 500

    /// The name of a `readdir` entry: nil for `.` and `..`, and a thrown
    /// problem when the bytes are not valid UTF-8, so a name Pi cannot read
    /// is never silently left out of the collision index.
    static func workflowEntryName<Bytes: Collection>(_ bytes: Bytes) throws -> String? where Bytes.Element == UInt8 {
        guard !bytes.contains(0), let name = String(bytes: bytes, encoding: .utf8) else {
            throw Problem(message: "Could not access .pi/workflows safely. A file name is not valid UTF-8.")
        }
        return name == "." || name == ".." ? nil : name
    }

    /// The name of the packed `readdir` record at `record`. `readdir` hands
    /// back records only `d_reclen` bytes long, shorter than a full `dirent`,
    /// so neither the record nor its `d_name` tuple is ever copied by value:
    /// the header is read field by field and only the `d_namlen` name bytes
    /// are viewed. A length that does not fit inside the record fails closed.
    static func workflowEntryName(_ record: UnsafeRawPointer) throws -> String? {
        func field<Value: BinaryInteger>(_ path: KeyPath<dirent, Value>) -> Int? {
            MemoryLayout<dirent>.offset(of: path).map { Int(record.loadUnaligned(fromByteOffset: $0, as: Value.self)) }
        }
        guard let nameOffset = MemoryLayout<dirent>.offset(of: \dirent.d_name),
              let reclen = field(\dirent.d_reclen), let namlen = field(\dirent.d_namlen),
              reclen >= nameOffset, namlen <= reclen - nameOffset else {
            throw Problem(message: "Could not access .pi/workflows safely. A folder entry could not be read.")
        }
        let name = UnsafeRawBufferPointer(start: record.advanced(by: nameOffset), count: namlen)
        return try workflowEntryName(name)
    }

    /// Lists the pinned directory without following any name in it. A read
    /// error, an undecodable name or more than `maxEntries` entries fails
    /// closed rather than returning a partial listing.
    static func workflowFileNames(in directory: Int32, maxEntries: Int = maxWorkflowDirectoryEntries) throws -> [String] {
        let listing = openatRetrying(directory, ".", O_RDONLY | O_DIRECTORY | O_NONBLOCK | O_CLOEXEC)
        guard listing >= 0 else { throw ioProblem() }
        guard let stream = fdopendir(listing) else {
            let problem = ioProblem()
            close(listing)
            throw problem
        }
        defer { closedir(stream) }
        var names: [String] = []
        var entries = 0
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                guard errno == 0 else { throw ioProblem() }
                break
            }
            guard let name = try workflowEntryName(UnsafeRawPointer(entry)) else { continue }
            entries += 1
            guard entries <= maxEntries else {
                throw Problem(message: "Could not access .pi/workflows safely. It holds more than \(maxEntries) entries.")
            }
            if ["yaml", "yml", "json"].contains((name as NSString).pathExtension) { names.append(name) }
        }
        return names
    }

    /// A catalog workflow file read through the pinned folder: whether any
    /// entry (even a link) sits at the name, and its launch metadata when it is
    /// a small regular UTF-8 file, not a link, that parses as a workflow.
    struct LaunchFile {
        let exists: Bool
        let spec: WorkflowLaunchSpec?
    }

    /// Reads each named file through the same pinned `.pi` -> `workflows`
    /// descriptors as every other read. An empty map when the folder is
    /// missing, and nil when it cannot be pinned (a symlinked `.pi` or
    /// `.pi/workflows`), so a file outside the project is never loaded.
    func launchFiles(named names: [String]) -> [String: LaunchFile]? {
        do {
            return try withWorkflowDirectory { fd in
                var files: [String: LaunchFile] = [:]
                for name in names {
                    var info = stat()
                    guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else {
                        files[name] = LaunchFile(exists: errno != ENOENT, spec: nil)
                        continue
                    }
                    let text = (try? Self.readText(name, from: fd))??.text
                    files[name] = LaunchFile(exists: true, spec: text.flatMap(WorkflowLaunchSpec.parse(yaml:)))
                }
                return files
            }
        } catch let problem as Problem where problem.code == ENOENT {
            return [:]
        } catch {
            return nil
        }
    }

    func workflowNameIndex(files: [URL]? = nil) -> WorkflowNameIndex? {
        try? withWorkflowDirectory { fd in
            let files = try files ?? Self.workflowFileNames(in: fd).map {
                directory.appendingPathComponent($0, isDirectory: false)
            }
            var index = WorkflowNameIndex()
            for file in files {
                do {
                    for name in try Self.workflowNames(for: file, in: fd) {
                        index.filesByName[name, default: []].insert(file.lastPathComponent)
                    }
                } catch {
                    index.unreadableFiles.insert(file.lastPathComponent)
                }
            }
            return index
        }
    }

    private func workflowNames(in fd: Int32) throws -> [String] {
        try Self.workflowFileNames(in: fd).flatMap {
            try Self.workflowNames(for: directory.appendingPathComponent($0, isDirectory: false), in: fd)
        }
    }

    private static func workflowNames(for file: URL, in fd: Int32) throws -> [String] {
        let stem = file.deletingPathExtension().lastPathComponent.lowercased()
        // Pi accepts symlinked workflow files, so include their declared names in
        // collision checks. Only a link to a regular file is read; a link to a
        // FIFO, device or folder is never read and counts by its file name alone.
        // A file that is not UTF-8 text throws, so the index fails closed on it.
        guard let yaml = try readText(file.lastPathComponent, from: fd, allowSymlink: true)?.text,
              let name = (try? Yams.compose(yaml: yaml))?["name"]?.string else { return [stem] }
        return [stem, name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }

    /// Pin each directory by descriptor, rejecting symlinks for both workspace
    /// components. Publishing uses an exclusive rename in that same directory.
    private func withWorkflowDirectory<T>(createIfMissing: Bool = false, _ work: (Int32) throws -> T) throws -> T {
        let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC
        let path = projectDirectory.standardizedFileURL.resolvingSymlinksInPath().path
        var workspace: Int32
        repeat { workspace = open(path, flags) } while workspace < 0 && errno == EINTR
        guard workspace >= 0 else { throw Self.ioProblem() }
        defer { close(workspace) }
        let project = Self.openatRetrying(workspace, ".pi", flags)
        guard project >= 0 else { throw Self.ioProblem() }
        defer { close(project) }
        if createIfMissing, mkdirat(project, "workflows", 0o755) != 0, errno != EEXIST {
            throw Self.ioProblem()
        }
        let workflows = Self.openatRetrying(project, "workflows", flags)
        guard workflows >= 0 else { throw Self.ioProblem() }
        defer { close(workflows) }
        return try work(workflows)
    }

    /// Reads a workflow file as text: nil when it is missing or not a regular
    /// file, and a thrown problem when it has a NUL byte or is not strict UTF-8,
    /// so a binary or mis-encoded file is never parsed as YAML.
    private static func readText(_ name: String, from directory: Int32, allowSymlink: Bool = false) throws -> (data: Data, text: String)? {
        guard let (_, data) = try readFile(name, from: directory, allowSymlink: allowSymlink) else { return nil }
        guard !data.contains(0), let text = String(data: data, encoding: .utf8) else {
            throw Problem(message: "Workflow YAML must be UTF-8 text without NUL bytes.")
        }
        return (data, text)
    }

    /// Reads a regular file and the identity of the inode it read; nil when
    /// the name is missing or is not a regular file. The type is checked on the
    /// opened descriptor, so even a followed symlink to a FIFO, device or
    /// folder is never read, and O_NONBLOCK keeps opening a FIFO from blocking.
    /// The bytes are returned as-is so a removal can pin a damaged copy.
    private static func readFile(_ name: String, from directory: Int32, allowSymlink: Bool = false) throws -> (info: stat, data: Data)? {
        let flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC | (allowSymlink ? 0 : O_NOFOLLOW)
        let file = openatRetrying(directory, name, flags)
        if file < 0, errno == ENOENT { return nil }
        guard file >= 0 else { throw ioProblem() }
        defer { close(file) }
        var info = stat()
        guard fstat(file, &info) == 0 else { throw ioProblem() }
        guard info.st_mode & S_IFMT == S_IFREG else { return nil }
        guard info.st_size <= maximumBytes else {
            throw Problem(message: "Expected a regular workflow YAML file under 256 KB.")
        }
        guard let (data, truncated) = SourcePreview.readPrefix(descriptor: file, maxBytes: maximumBytes) else {
            throw ioProblem()
        }
        guard !truncated else { throw Problem(message: "Workflow YAML is too large.") }
        return (info, data)
    }

    private static func openatRetrying(_ directory: Int32, _ name: String, _ flags: Int32) -> Int32 {
        while true {
            let descriptor = openat(directory, name, flags)
            if descriptor >= 0 || errno != EINTR { return descriptor }
        }
    }

    private static func publish(_ data: Data, named name: String, in directory: Int32) throws {
        guard data.count <= maximumBytes else { throw Problem(message: "Workflow YAML is too large.") }
        let temporary = ".pi-custom-\(UUID().uuidString).tmp"
        let file = openat(directory, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard file >= 0 else { throw ioProblem() }
        defer { _ = unlinkat(directory, temporary, 0) }
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.synchronize()
        try handle.close()
        if renameatx_np(directory, temporary, directory, name, UInt32(RENAME_EXCL)) != 0 {
            if errno == EEXIST { throw Problem(message: "That version already exists. Reopen the workflow and try again.") }
            throw ioProblem()
        }
    }

    private static func ioProblem() -> Problem {
        let code = errno
        let reason = String(cString: strerror(code))
        return Problem(message: "Could not access .pi/workflows safely. \(reason).", code: code)
    }
}
