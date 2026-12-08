import Foundation
import Yams

/// One launch field bound to a workflow param. Defaults come from the
/// workflow's own `params` list, so the YAML file stays the single source.
struct LaunchField: Identifiable, Hashable {
    enum Kind: String { case text, choice, line }
    let param: String
    let label: String
    let kind: Kind
    let options: [String]
    let defaultValue: String

    var id: String { param }
}

struct LaunchSample: Identifiable, Hashable {
    let id: String
    let title: String
    let relativePath: String
}

struct LaunchReviewCopy: Hashable {
    var focusTitle = "Attorney review focus"
    var focusSubtitle = "Prioritized questions for counsel. Same shared human-review checkpoint for every Ready workflow."
    var blurb = "Review the report above and record a decision before this run is marked complete."
}

/// The `orchestrator-launch` fenced block inside a saved workflow's `doc:`.
/// pi-agents ignores it (free-form documentation); the app renders it.
/// What the launch card asks for before Start: one file, a folder, or nothing
/// (the workflow is driven entirely by typed fields).
enum LaunchInputKind: String, Hashable {
    case file, folder, none
}

struct WorkflowLaunchSpec: Hashable {
    let workflowName: String
    let description: String
    var title: String
    var icon: String
    var groupId: String
    var inputKind: LaunchInputKind
    var fileLabel: String
    var fileParam: String
    var fields: [LaunchField]
    var samples: [LaunchSample]
    var review: LaunchReviewCopy
    var params: [String: String]        // declared param defaults
    var requiredParams: Set<String>

    static let fenceName = "orchestrator-launch"

    /// The same cap `WorkflowCustomization` puts on a workflow YAML it reads.
    static let maximumYAMLBytes = 256 * 1024

    /// Reads launch metadata only from a regular file of at most
    /// `maximumYAMLBytes` that is not a link, holds no NUL byte and is valid
    /// UTF-8. A pipe, device, folder or oversized file is refused without
    /// waiting or reading it whole, so the catalog can never stall on one.
    /// A file at `<project>/.pi/workflows/<name>` is read through the same
    /// pinned walk as `load(named:projectDirectory:)`, so a link at `.pi` or
    /// `.pi/workflows` is refused rather than followed out of the project.
    static func load(from yamlURL: URL) -> WorkflowLaunchSpec? {
        let folder = yamlURL.deletingLastPathComponent()
        let pi = folder.deletingLastPathComponent()
        if folder.lastPathComponent == "workflows", pi.lastPathComponent == ".pi" {
            return load(named: yamlURL.lastPathComponent, projectDirectory: pi.deletingLastPathComponent())
        }
        guard let entry = try? DurableFile.Entry(yamlURL) else { return nil }
        return load(entry)
    }

    /// Reads `.pi/workflows/<name>` of `projectDirectory`. The project folder is
    /// opened as the user set it up (so a system link such as `/var ->
    /// /private/var` above it still works), then `.pi` and `workflows` are each
    /// opened inside the folder already held with `O_NOFOLLOW`, and the file
    /// itself is opened inside `workflows` with `O_NOFOLLOW`. A link at any of
    /// the three, a name that is not one entry, or a missing file gives nil.
    static func load(named name: String, projectDirectory: URL) -> WorkflowLaunchSpec? {
        guard DurableFile.Entry.isValidName(name) else { return nil }
        let flags = O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        let project = DurableFile.retryingInterrupts { open(projectDirectory.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC) }
        guard project >= 0 else { return nil }
        defer { _ = close(project) }
        let pi = DurableFile.retryingInterrupts { openat(project, ".pi", flags) }
        guard pi >= 0 else { return nil }
        defer { _ = close(pi) }
        let workflows = DurableFile.retryingInterrupts { openat(pi, "workflows", flags) }
        guard workflows >= 0 else { return nil }
        // The entry owns `workflows` from here and closes it when released.
        guard let entry = try? DurableFile.Entry(directory: workflows, name: name) else { return nil }
        return load(entry)
    }

    private static func load(_ entry: DurableFile.Entry) -> WorkflowLaunchSpec? {
        guard case .contents(let bytes) = PiEnvironment.readSettingsFile(entry, maxBytes: maximumYAMLBytes),
              !bytes.contains(0),
              let text = String(data: bytes, encoding: .utf8) else { return nil }
        return parse(yaml: text)
    }

    static func parse(yaml: String) -> WorkflowLaunchSpec? {
        guard let root = try? Yams.load(yaml: yaml) as? [String: Any],
              let name = root["name"] as? String,
              hasWorkflowBody(root) else { return nil }
        return parseLaunchMetadata(root, name: name)
    }

    private static func hasWorkflowBody(_ root: [String: Any]) -> Bool {
        if let flow = root["flow"] {
            return root["task"] == nil && root["profile"] == nil && hasFlowBody(flow)
        }
        return hasText(root["task"]) && (root["profile"] == nil || hasText(root["profile"]))
    }

    /// Check for truncation using the required body fields of the pinned pi-agents
    /// flow nodes. The runtime validates options, expressions, and workflow references.
    private static func hasFlowBody(_ raw: Any?) -> Bool {
        guard let node = raw as? [String: Any], let kind = node["kind"] as? String else { return false }
        switch kind {
        case "agent":
            return hasText(node["task"])
        case "sequence":
            guard let steps = node["steps"] as? [Any], !steps.isEmpty else { return false }
            return steps.allSatisfy { hasFlowBody($0) }
        case "parallel":
            guard let branches = node["branches"] as? [String: Any], !branches.isEmpty else { return false }
            return branches.values.allSatisfy { hasFlowBody($0) }
        case "map":
            return hasText(node["over"]) && hasFlowBody(node["body"])
        case "loop":
            return (node["max"] as? Int ?? 0) > 0 && hasFlowBody(node["body"])
        case "while":
            return hasText(node["on"]) && hasPredicate(node["condition"])
                && (node["max"] as? Int ?? 0) > 0 && hasFlowBody(node["body"])
        case "switch":
            guard hasText(node["on"]), let cases = node["cases"] as? [[String: Any]], !cases.isEmpty else { return false }
            return cases.allSatisfy { hasPredicate($0["when"]) && hasFlowBody($0["then"]) }
                && hasFlowBody(node["else"])
        case "value":
            return node["value"] != nil
        case "workflow":
            return hasText(node["name"])
        default:
            return false
        }
    }

    private static func hasText(_ raw: Any?) -> Bool {
        guard let text = raw as? String else { return false }
        return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func hasPredicate(_ raw: Any?) -> Bool {
        guard let predicate = raw as? [String: Any] else { return false }
        return predicate.count == 1
    }

    private static func parseLaunchMetadata(_ root: [String: Any], name: String) -> WorkflowLaunchSpec? {
        var defaults: [String: String] = [:]
        var required: Set<String> = []
        var order: [String] = []
        for entry in root["params"] as? [Any] ?? [] {
            if let dict = entry as? [String: Any], let param = dict["name"] as? String {
                defaults[param] = (dict["default"]).map { "\($0)" } ?? ""
                if dict["required"] as? Bool == true && dict["default"] == nil { required.insert(param) }
                order.append(param)
            } else if let param = entry as? String {
                defaults[param] = ""
                order.append(param)
            }
        }

        var spec = WorkflowLaunchSpec(
            workflowName: name,
            description: root["description"] as? String ?? "",
            title: name,
            icon: "doc.text",
            groupId: "",
            inputKind: .file,
            fileLabel: "document",
            fileParam: order.first ?? "target",
            fields: [],
            samples: [],
            review: LaunchReviewCopy(),
            params: defaults,
            requiredParams: required
        )

        // No launch block: the generic file launch above. A launch block that is there but
        // broken (unclosed fence, YAML that does not parse to a mapping) gives no spec at all,
        // so the catalog shows the workflow as not ready instead of a launch card that is wrong.
        let launch: [String: Any]
        switch (root["doc"] as? String).map({ fencedBlock(named: fenceName, in: $0) }) ?? .absent {
        case .absent:
            return spec
        case .unterminated:
            return nil
        case .body(let block):
            guard let parsed = (try? Yams.load(yaml: block)) as? [String: Any] else { return nil }
            launch = parsed
        }

        if let title = launch["title"] as? String { spec.title = title }
        if let icon = launch["icon"] as? String { spec.icon = icon }
        if let group = launch["group"] as? String { spec.groupId = group }
        if let file = launch["file"] as? [String: Any] {
            if let rawKind = file["kind"] {
                guard let name = rawKind as? String, let kind = LaunchInputKind(rawValue: name) else { return nil }
                spec.inputKind = kind
            }
            if let label = file["label"] as? String { spec.fileLabel = label }
            if let param = file["param"] as? String { spec.fileParam = param }
        } else if let none = launch["file"] as? String, none == "none" {
            spec.inputKind = .none
        }
        spec.fields = (launch["fields"] as? [Any] ?? []).compactMap { raw in
            guard let dict = raw as? [String: Any], let param = dict["param"] as? String else { return nil }
            let kind = LaunchField.Kind(rawValue: dict["kind"] as? String ?? "text") ?? .text
            return LaunchField(
                param: param,
                label: dict["label"] as? String ?? param,
                kind: kind,
                options: (dict["options"] as? [Any] ?? []).map { "\($0)" },
                defaultValue: (dict["default"]).map { "\($0)" } ?? defaults[param] ?? ""
            )
        }
        spec.samples = (launch["samples"] as? [Any] ?? []).enumerated().compactMap { index, raw in
            guard let dict = raw as? [String: Any], let path = dict["path"] as? String,
                  isValidSamplePath(path) else { return nil }
            return LaunchSample(id: "\(name)-sample-\(index)", title: dict["title"] as? String ?? path, relativePath: path)
        }
        if let review = launch["review"] as? [String: Any] {
            if let value = review["focusTitle"] as? String { spec.review.focusTitle = value }
            if let value = review["focusSubtitle"] as? String { spec.review.focusSubtitle = value }
            if let value = review["blurb"] as? String { spec.review.blurb = value }
        }
        return spec
    }

    /// A sample path names something inside the project: one or more entries
    /// joined by single `/`, each not empty, not `.` or `..` and free of NUL.
    /// An absolute path, a leading, trailing or doubled `/`, or a `..` that
    /// could climb out of the project is refused, so the sample is dropped
    /// from the launch card rather than offered.
    static func isValidSamplePath(_ path: String) -> Bool {
        guard !path.isEmpty, !path.utf8.contains(0) else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false)
            .allSatisfy { DurableFile.Entry.isValidName(String($0)) }
    }

    /// Fields that must be non-empty before Start (required workflow params bound to fields).
    var requiredFieldParams: Set<String> {
        Set(fields.map(\.param)).intersection(requiredParams)
    }

    /// Initial param values for a launch: every declared default, overlaid by field defaults.
    func initialValues() -> [String: String] {
        var values = params
        for field in fields { values[field.param] = field.defaultValue }
        return values
    }

    /// The launch fields' values while `run` is open: the run's saved params over the defaults,
    /// so opening a run shows what it was started with.
    func values(opening run: RunRecord?) -> [String: String] {
        var values = initialValues()
        if let run { values.merge(run.params) { _, stored in stored } }
        return values
    }

    /// Start is allowed once the input the launch block asks for is present (a file or folder,
    /// unless `file: none`) and every required field is filled in, whatever the input kind.
    func canStart(hasInput: Bool, values: [String: String]) -> Bool {
        if inputKind != .none && !hasInput { return false }
        return requiredFieldParams.allSatisfy { !(values[$0] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    enum FencedBlock: Equatable {
        case absent
        case unterminated
        case body(String)
    }

    static func fencedBlock(named fence: String, in text: String) -> FencedBlock {
        let lines = text.components(separatedBy: .newlines)
        var collecting = false
        var body: [String] = []
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if !collecting {
                if trimmed == "```\(fence)" { collecting = true }
            } else if trimmed == "```" {
                return .body(body.joined(separator: "\n"))
            } else {
                body.append(line)
            }
        }
        return collecting ? .unterminated : .absent
    }
}
