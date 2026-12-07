import AppKit
import Darwin
import Foundation
import SwiftUI
import Textual
import UniformTypeIdentifiers

struct AttorneyReviewItem: Identifiable, Hashable {
    let id: String
    let text: String
    let severity: String?
    /// The report already had it ticked (`- [x]`).
    var checkedInReport = false

    /// Which items show as reviewed: the attorney's saved tick or untick
    /// (`review_checks`) where there is one, otherwise what the report said.
    static func reviewedIDs(_ items: [AttorneyReviewItem], saved: [String: Bool]) -> Set<String> {
        Set(items.filter { saved[$0.id] ?? $0.checkedInReport }.map(\.id))
    }
}

/// What the launch card's source box shows for the chosen file or folder.
enum SourcePreview: Equatable, Sendable {
    case text(String)
    /// The first `maxPreviewBytes` of a longer UTF-8 file, cut on a scalar boundary.
    case truncatedText(String)
    /// A folder's visible entries, sorted, subfolders ending in "/"; `more` counts
    /// those read but not listed. `truncated` means the listing stopped after
    /// `maxPreviewDirectoryEntries` visible entries, or after
    /// `maxPreviewDirectoryRecords` records of any kind, and the folder holds more.
    case folder(entries: [String], more: Int, truncated: Bool = false)
    case unreadableFolder
    case unreadable

    static func savedURL(for run: RunRecord, launch: WorkflowLaunchSpec?, project: URL) -> URL? {
        guard launch?.inputKind != LaunchInputKind.none else { return nil }
        if let source = run.sourceDocument, source.hasPrefix("/") {
            return workspaceURL(for: source, project: project)
        }
        // The declared input parameter takes precedence over a relative journal
        // label. Treat a relative sourceDocument as a path only for file/folder workflows.
        guard let launch else { return nil }
        let source = run.params[launch.fileParam].flatMap { $0.isEmpty ? nil : $0 } ?? run.sourceDocument
        guard let source else { return nil }
        return workspaceURL(for: source, project: project)
    }

    private static func workspaceURL(for source: String, project: URL) -> URL? {
        guard !source.isEmpty, !source.utf8.contains(0),
              let root = canonicalPath(project.path) else { return nil }
        let prefix = root == "/" ? root : root + "/"
        let path = source.hasPrefix("/") ? source : prefix + source
        guard let resolved = canonicalPath(path),
              resolved.utf8.elementsEqual(root.utf8) || resolved.utf8.starts(with: prefix.utf8) else { return nil }
        return URL(fileURLWithPath: resolved, isDirectory: false)
    }

    private static func canonicalPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(validatingCString: resolved)
    }

    /// The most bytes of a file the preview reads. Larger files show only this
    /// prefix, so a huge workspace document cannot balloon memory or stall the card.
    static let maxPreviewBytes = 256 * 1024

    /// The most visible folder entries the preview reads. Listing stops once one
    /// more is seen, so a huge folder cannot stall the card or balloon memory.
    static let maxPreviewDirectoryEntries = 500

    /// The most folder records, hidden or visible (never "." or ".."), the
    /// preview scans. Listing stops once one more is seen, so a folder stuffed
    /// with dotfiles or hidden-flagged files cannot be scanned without bound.
    static let maxPreviewDirectoryRecords = 5_000

    /// `afterContainmentCheck` runs between the workspace containment check and
    /// the read; tests use it to swap paths underneath the preview.
    static func load(
        _ url: URL,
        inWorkspace project: URL? = nil,
        maxEntries: Int = 200,
        maxScannedEntries: Int = maxPreviewDirectoryEntries,
        maxScannedRecords: Int = maxPreviewDirectoryRecords,
        maxBytes: Int = maxPreviewBytes,
        afterContainmentCheck: (@Sendable () -> Void)? = nil
    ) async -> SourcePreview {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                guard let project else {
                    continuation.resume(returning: read(
                        url, maxEntries: maxEntries, maxScannedEntries: maxScannedEntries,
                        maxScannedRecords: maxScannedRecords, maxBytes: maxBytes
                    ))
                    return
                }
                guard let root = canonicalPath(project.path),
                      let contained = workspaceURL(for: url.path, project: project) else {
                    continuation.resume(returning: .unreadable)
                    return
                }
                afterContainmentCheck?()
                continuation.resume(returning: readContained(
                    contained.path, root: root, maxEntries: maxEntries,
                    maxScannedEntries: maxScannedEntries, maxScannedRecords: maxScannedRecords,
                    maxBytes: maxBytes
                ))
            }
        }
    }

    /// Reads a workspace source through descriptors opened component by
    /// component from the canonical workspace root, refusing every symlink, so a
    /// path swapped after the containment check fails closed instead of being
    /// followed outside the workspace.
    private static func readContained(
        _ path: String, root: String, maxEntries: Int, maxScannedEntries: Int,
        maxScannedRecords: Int, maxBytes: Int
    ) -> SourcePreview {
        let prefix = root == "/" ? root : root + "/"
        let relative: Substring
        if path.utf8.elementsEqual(root.utf8) {
            relative = ""
        } else if path.utf8.starts(with: prefix.utf8) {
            relative = path.dropFirst(prefix.count)
        } else {
            return .unreadable
        }
        let components = relative.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !components.contains(where: { $0 == "." || $0 == ".." }) else { return .unreadable }

        let directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        var current = openRetrying(root, directoryFlags)
        guard current >= 0 else { return .unreadable }
        for name in components.dropLast() {
            let next = openatRetrying(current, name, directoryFlags)
            close(current)
            guard next >= 0 else { return .unreadable }
            current = next
        }
        if let last = components.last {
            let next = openatRetrying(current, last, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
            guard next >= 0 else {
                // A real (non-symlink) folder that cannot be opened is a listing failure.
                var info = stat()
                let isFolder = fstatat(current, last, &info, AT_SYMLINK_NOFOLLOW) == 0
                    && (info.st_mode & S_IFMT) == S_IFDIR
                close(current)
                return isFolder ? .unreadableFolder : .unreadable
            }
            close(current)
            current = next
        }

        var info = stat()
        guard fstat(current, &info) == 0 else {
            close(current)
            return .unreadable
        }
        switch info.st_mode & S_IFMT {
        case S_IFDIR:
            return listDirectory(
                descriptor: current, maxEntries: maxEntries,
                maxScannedEntries: maxScannedEntries, maxScannedRecords: maxScannedRecords
            )
        case S_IFREG:
            defer { close(current) }
            return textPreview(descriptor: current, maxBytes: maxBytes)
        default:
            close(current)
            return .unreadable
        }
    }

    /// Lists an already-opened folder; takes ownership of `descriptor`. Reading
    /// stops after `maxScannedEntries + 1` visible entries or
    /// `maxScannedRecords + 1` records of any kind ("." and ".." excluded), and
    /// reports truncation; a read error or an undecodable entry name fails
    /// closed rather than showing a partial listing as complete.
    private static func listDirectory(
        descriptor: Int32, maxEntries: Int, maxScannedEntries: Int, maxScannedRecords: Int
    ) -> SourcePreview {
        guard let stream = fdopendir(descriptor) else {
            close(descriptor)
            return .unreadableFolder
        }
        defer { closedir(stream) }
        let folder = dirfd(stream)
        let scanLimit = max(0, maxScannedEntries)
        let recordLimit = max(0, maxScannedRecords)
        var records = 0
        var names: [String] = []
        var truncated = false
        while true {
            errno = 0
            guard let entry = readdir(stream) else {
                guard errno == 0 else { return .unreadableFolder }
                break
            }
            // Decoded within the record's own bytes; a name that is not strict
            // UTF-8 fails the listing closed rather than being shown garbled or dropped.
            let name: String
            switch DirectoryEntryName(record: UnsafeRawPointer(entry)) {
            case .name(let decoded): name = decoded
            case .dotEntry: continue
            case .invalidName, .malformedRecord: return .unreadableFolder
            }
            // Every other record counts, hidden or not, before any stat.
            guard records < recordLimit else {
                truncated = true
                break
            }
            records += 1
            guard !name.hasPrefix(".") else { continue }
            var info = stat()
            guard fstatat(folder, name, &info, AT_SYMLINK_NOFOLLOW) == 0 else { continue }
            guard info.st_flags & UInt32(UF_HIDDEN) == 0 else { continue }
            guard names.count < scanLimit else {
                truncated = true
                break
            }
            names.append(name + ((info.st_mode & S_IFMT) == S_IFDIR ? "/" : ""))
        }
        names.sort { $0.localizedStandardCompare($1) == .orderedAscending }
        let shown = max(0, maxEntries)
        return .folder(
            entries: Array(names.prefix(shown)), more: max(0, names.count - shown), truncated: truncated
        )
    }

    /// Reads a source picked outside any workspace: a folder is listed through
    /// the same bounded descriptor listing, a regular file through the bounded prefix.
    private static func read(
        _ url: URL, maxEntries: Int, maxScannedEntries: Int, maxScannedRecords: Int, maxBytes: Int
    ) -> SourcePreview {
        let descriptor = openRetrying(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else {
            var info = stat()
            let isFolder = stat(url.path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
            return isFolder ? .unreadableFolder : .unreadable
        }
        var info = stat()
        guard fstat(descriptor, &info) == 0 else {
            close(descriptor)
            return .unreadable
        }
        switch info.st_mode & S_IFMT {
        case S_IFDIR:
            return listDirectory(
                descriptor: descriptor, maxEntries: maxEntries,
                maxScannedEntries: maxScannedEntries, maxScannedRecords: maxScannedRecords
            )
        case S_IFREG:
            defer { close(descriptor) }
            return textPreview(descriptor: descriptor, maxBytes: maxBytes)
        default:
            close(descriptor)
            return .unreadable
        }
    }

    /// Reads at most `maxBytes` of a regular file (one more to tell whether it
    /// was cut) and decodes it as UTF-8. Does not close `descriptor`.
    private static func textPreview(descriptor: Int32, maxBytes: Int) -> SourcePreview {
        guard let (data, truncated) = readPrefix(descriptor: descriptor, maxBytes: maxBytes) else {
            return .unreadable
        }
        return decodePreview(data, truncated: truncated)
    }

    /// Reads up to `maxBytes + 1` bytes, retrying reads interrupted by a signal.
    /// Returns the first `maxBytes` and whether the file had more, or nil on error.
    static func readPrefix(descriptor: Int32, maxBytes: Int) -> (Data, truncated: Bool)? {
        let limit = max(0, maxBytes)
        var buffer = [UInt8](repeating: 0, count: limit + 1)
        var count = 0
        while count < buffer.count {
            let got = buffer.withUnsafeMutableBytes { raw in
                Darwin.read(descriptor, raw.baseAddress! + count, raw.count - count)
            }
            if got < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if got == 0 { break }
            count += got
        }
        let truncated = count > limit
        return (Data(buffer[0..<min(count, limit)]), truncated)
    }

    /// Decodes a previewed prefix. When the file was cut at the byte cap, a
    /// multi-byte UTF-8 scalar split by the cut is dropped rather than making
    /// valid text look unreadable. A NUL byte anywhere in the prefix marks the
    /// file as binary (or UTF-16), so it is unreadable even if it is valid UTF-8.
    static func decodePreview(_ data: Data, truncated: Bool) -> SourcePreview {
        guard !data.contains(0) else { return .unreadable }
        var bytes = data
        if truncated {
            bytes.removeLast(incompleteUTF8SuffixLength(bytes))
        }
        guard let text = String(data: bytes, encoding: .utf8) else { return .unreadable }
        return truncated ? .truncatedText(text) : .text(text)
    }

    /// How many trailing bytes (1...3) are a strict incomplete prefix of a
    /// well-formed RFC 3629 UTF-8 scalar whose remaining bytes were cut off,
    /// or 0. Illegal leads (C0, C1, F5...FF), lone continuation bytes, and
    /// illegal second or third bytes are never trimmed, so decoding fails closed.
    private static func incompleteUTF8SuffixLength(_ data: Data) -> Int {
        let bytes = Array(data.suffix(3))
        for count in 1...3 where count <= bytes.count {
            if isIncompleteUTF8Prefix(Array(bytes.suffix(count))) { return count }
        }
        return 0
    }

    private static func isIncompleteUTF8Prefix(_ tail: [UInt8]) -> Bool {
        let continuation: ClosedRange<UInt8> = 0x80...0xBF
        // The legal range for the second byte, and the scalar's total length.
        let second: ClosedRange<UInt8>
        let length: Int
        switch tail[0] {
        case 0xC2...0xDF: second = continuation; length = 2
        case 0xE0: second = 0xA0...0xBF; length = 3
        case 0xE1...0xEC, 0xEE...0xEF: second = continuation; length = 3
        case 0xED: second = 0x80...0x9F; length = 3
        case 0xF0: second = 0x90...0xBF; length = 4
        case 0xF1...0xF3: second = continuation; length = 4
        case 0xF4: second = 0x80...0x8F; length = 4
        default: return false
        }
        guard tail.count < length else { return false }
        if tail.count >= 2, !second.contains(tail[1]) { return false }
        if tail.count >= 3, !continuation.contains(tail[2]) { return false }
        return true
    }

    private static func openRetrying(_ path: String, _ flags: Int32) -> Int32 {
        while true {
            let descriptor = open(path, flags)
            if descriptor >= 0 || errno != EINTR { return descriptor }
        }
    }

    private static func openatRetrying(_ directory: Int32, _ name: String, _ flags: Int32) -> Int32 {
        while true {
            let descriptor = openat(directory, name, flags)
            if descriptor >= 0 || errno != EINTR { return descriptor }
        }
    }
}

private struct SourceSelection: Hashable {
    let url: URL
    var workspace: URL? = nil
}

private struct SourcePreviewContent: View {
    let source: SourceSelection
    @State private var preview: SourcePreview?

    var body: some View {
        Group {
            switch preview {
            case .text(let source):
                ScrollView {
                    Text(source)
                        .font(.system(.body, design: .serif))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
                .frame(minHeight: 120, maxHeight: 300)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            case .truncatedText(let source):
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(source)
                            .font(.system(.body, design: .serif))
                            .textSelection(.enabled)
                        Text("Preview shows the first \(SourcePreview.maxPreviewBytes / 1024) KB of this file.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                }
                .frame(minHeight: 120, maxHeight: 300)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            case .folder(let entries, let more, let truncated):
                ScrollView {
                    VStack(alignment: .leading, spacing: 3) {
                        if entries.isEmpty {
                            Text("This folder is empty.")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(entries, id: \.self) { name in
                            Label(name, systemImage: name.hasSuffix("/") ? "folder" : "doc")
                        }
                        if more > 0 {
                            Text("… and \(more)\(truncated ? "+" : "") more")
                                .foregroundStyle(.secondary)
                        }
                        if truncated {
                            Text("Showing the first \(entries.count + more) items read; this folder contains more.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .font(.callout)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                }
                .frame(minHeight: 120, maxHeight: 300)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
            case .unreadableFolder:
                Text("This folder could not be listed. Check that it is accessible, then reopen the preview.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .unreadable:
                Text("This file could not be previewed as UTF-8 text (binary/PDF previews are not shown). The workflow can still use the path if the runtime supports it.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case nil:
                ProgressView("Loading preview…")
            }
        }
        .task {
            let result = await SourcePreview.load(source.url, inWorkspace: source.workspace)
            guard !Task.isCancelled else { return }
            preview = result
        }
    }
}

private struct ReportExportControl: View {
    struct Scope: Hashable {
        let project: URL
        let runID: String
        let revision: Int?
    }

    let request: ReportExport.Request
    @State private var session = ReportExport.Session()

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button {
                Task { await session.save(request, chooseDestination: chooseDestination) }
            } label: {
                Label("Save Markdown", systemImage: "square.and.arrow.down")
            }
            .disabled(request.markdown.isEmpty)
            .accessibilityIdentifier("report.save")

            if let problem = session.problem {
                Text(problem.rawValue)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing)
                    .frame(maxWidth: 260, alignment: .trailing)
                HStack {
                    Button("Choose Destination…") {
                        Task { await session.retry(chooseDestination: chooseDestination) }
                    }
                    .accessibilityIdentifier("report.retry")
                    Button("Dismiss") { session.dismiss() }
                }
            }
        }
        .buttonStyle(.borderless)
        .disabled(session.isBusy)
    }

    private func chooseDestination(filename: String) async -> URL? {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.plainText]
        panel.nameFieldStringValue = filename
        return await withCheckedContinuation { continuation in
            panel.begin { response in
                continuation.resume(returning: response == .OK ? panel.url : nil)
            }
        }
    }
}

@main
struct PiApp: App {
    var body: some Scene {
        WindowGroup("Pi - OrchestratorAI Legal") {
            ContentView()
                .frame(minWidth: 960, idealWidth: 1500, minHeight: 720, idealHeight: 1150)
        }
        .windowResizability(.contentMinSize)
    }
}

struct ContentView: View {
    /// The "Local model" box's starting value. Matt chose qwen3.6:35b-mlx on
    /// 2026-11-23 because qwen3.6:latest is no longer installed on the Studio
    /// (docs/matt-queue-archive.md).
    nonisolated static let defaultModel = "qwen3.6:35b-mlx"

    @StateObject private var runner = PiRunner()
    @State private var sourceSelection: SourceSelection?
    @State private var showingImporter = false
    @State private var paramValues: [String: String] = [:]
    @State private var model = ContentView.defaultModel
    @State private var selectedWorkflow = "contract-review"
    @State private var showingActivity = false
    @State private var showingSourcePreview = false
    @State private var reviewDecisionComment = ""
    @State private var gateDecisionComment = ""
    @State private var followUpDrafts: [String: PartnerFollowUpDraft] = [:]
    @State private var selectedReportVersion: Int?
    @State private var runPendingDeletion: RunRecord?
    @State private var showingDeleteConfirmation = false
    @State private var runsPendingClear: [RunRecord] = []
    @State private var showingClearApprovedConfirmation = false
    @State private var sidebarSelection: SidebarSelection? = .workflow("contract-review")
    @State private var expandedGroups: Set<String> = Set(LegalWorkflowCatalog.groups.map(\.id))
    @State private var projectDirectory = PiEnvironment.findProjectDirectory()
    @State private var projectTrusted = false
    @State private var workflows: [WorkflowDefinition] = []
    @State private var customizationDraft: WorkflowCustomization.Draft?
    @State private var customizationRequest: CustomizationRequest?
    @State private var copyPendingRemoval: WorkflowCustomization.RemovalTicket?

    private struct CustomizationRequest: Equatable {
        let id = UUID()
        let workflowID: String?
        let project: URL
    }

    private var customizer: WorkflowCustomization { WorkflowCustomization(projectDirectory: projectDirectory) }

    private var selectedFile: URL? { sourceSelection?.url }

    private var activeWorkflow: WorkflowDefinition? {
        DetailSelection.activeWorkflow(selected: selectedWorkflow, openRun: runner.selectedRun, in: workflows)
    }

    /// The run shown in the detail pane: the selected run when it belongs to the selected
    /// workflow, including a run whose workflow has no catalog entry (an `inline` TUI run).
    private var displayedRun: RunRecord? {
        DetailSelection.displayedRun(runner.selectedRun, selectedWorkflow: selectedWorkflow, activeWorkflow: activeWorkflow)
    }

    private var displayedState: ReviewState? {
        displayedRun.map { runner.reviewState(for: $0) }
    }

    var body: some View {
        NavigationSplitView {
            SidebarView(
                runner: runner,
                workflows: workflows,
                selection: $sidebarSelection,
                expandedGroups: $expandedGroups,
                onNewWorkflow: { openCustomizer() }
            )
        } content: {
            RunListView(
                runner: runner,
                selection: sidebarSelection,
                workflow: sidebarSelection?.workflowId.flatMap { id in workflows.first(where: { $0.id == id }) },
                onOpen: openRun,
                onNewRun: startNewRun,
                onDelete: { run in
                    runPendingDeletion = run
                    showingDeleteConfirmation = true
                },
                onClearApproved: { runs in
                    guard !runs.isEmpty else { return }
                    runsPendingClear = runs
                    showingClearApprovedConfirmation = true
                }
            )
        } detail: {
            if sidebarSelection == .inbox, runner.selectedRun == nil, !runner.storeUnavailable, !runner.isOpeningStore {
                inboxPlaceholder
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    header

                    ScrollView {
                        VStack(alignment: .leading, spacing: 22) {
                            if !projectTrusted { trustCard }
                            if runner.storeUnavailable {
                                storeCard
                            } else if runner.isOpeningStore {
                                ProgressView("Opening run journal…")
                            }
                            taskCard
                            if activeWorkflow?.isReady == true || displayedRun != nil {
                                contextCard
                                sourceDocumentCard
                                gateCard
                                partnerFollowUpCard
                                attorneyReviewCard
                                resultCard
                                resumeCard
                                EvaluationsCard(evaluations: runner.evaluations)
                                humanReviewCard
                            }
                        }
                        .padding(28)
                    }
                }
                .frame(minWidth: 400)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .sheet(item: $customizationDraft) { draft in
            WorkflowCustomizerView(customizer: customizer, onSave: openSavedWorkflow, draft: draft)
        }
        .task(id: customizationRequest) { [request = customizationRequest] in
            guard !Task.isCancelled, let request, request.project == projectDirectory else { return }
            let customizer = WorkflowCustomization(projectDirectory: request.project)
            do {
                let draft = try await customizer.prepareDraft(editing: request.workflowID)
                guard !Task.isCancelled, customizationRequest == request, projectDirectory == request.project else { return }
                customizationDraft = draft
            } catch {
                guard !Task.isCancelled, customizationRequest == request, projectDirectory == request.project else { return }
                runner.errorMessage = error.localizedDescription
            }
            customizationRequest = nil
        }
        .onAppear {
            reloadProject()
            if let firstReady = workflows.first(where: \.isReady) {
                selectedWorkflow = firstReady.id
            }
            sidebarSelection = workflows.contains(where: { $0.id == selectedWorkflow }) ? .workflow(selectedWorkflow) : .inbox
            resetParams()
        }
        .onChange(of: displayedRun?.id) { _, _ in selectedReportVersion = nil }
        .onChange(of: displayedFollowUpStage) { _, _ in selectedReportVersion = nil }
        .onChange(of: projectDirectory, initial: true) { _, project in
            if let request = customizationRequest, request.project != project {
                customizationRequest = nil
            }
            followUpDrafts = [:]
            selectedReportVersion = nil
            showingDeleteConfirmation = false
            runPendingDeletion = nil
            showingClearApprovedConfirmation = false
            runsPendingClear = []
            Task {
                guard project == projectDirectory,
                      await runner.attach(projectDirectory: project),
                      project == projectDirectory, let run = runner.selectedRun else { return }
                openRun(run)
                // An inline TUI run has no catalog row and opens under Inbox.
                sidebarSelection = workflows.contains(where: { $0.id == run.workflow }) ? .workflow(run.workflow) : .inbox
            }
        }
        .onChange(of: displayedFollowUpResult?.version) { _, version in
            if version != nil { selectedReportVersion = nil }
        }
        .onChange(of: sidebarSelection) { _, newValue in
            // Inbox keeps whatever run is open; a catalog row switches the active workflow.
            if case .workflow(let id) = newValue {
                selectedWorkflow = id
            }
        }
        .onChange(of: selectedWorkflow) { _, _ in
            // Switching into the run that is already open (openRun sets the workflow, then this
            // fires later) keeps the params openRun filled in from the run; anything else is a
            // fresh launch card for the new workflow.
            guard !DetailSelection.isOpening(runner.selectedRun, workflow: selectedWorkflow) else { return }
            reviewDecisionComment = ""
            gateDecisionComment = ""
            sourceSelection = nil
            runner.select(runId: nil)
            resetParams()
        }
        .fileImporter(
            isPresented: $showingImporter,
            allowedContentTypes: activeWorkflow?.launch?.inputKind == .folder ? [.folder] : [.item, .data, .text, .pdf],
            allowsMultipleSelection: false
        ) { result in
            if case .success(let urls) = result {
                sourceSelection = urls.first.map { SourceSelection(url: $0) }
            }
        }
        .alert("OrchestratorAI - Pi", isPresented: Binding(
            get: { runner.errorMessage != nil },
            set: { if !$0 { runner.errorMessage = nil } }
        )) {
            Button("OK", role: .cancel) { runner.errorMessage = nil }
        } message: {
            Text(runner.errorMessage ?? "Unknown error")
        }
        .alert("Delete this run?", isPresented: $showingDeleteConfirmation) {
            Button("Delete Run", role: .destructive) {
                if let run = runPendingDeletion { runner.deleteRun(run) }
                runPendingDeletion = nil
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This permanently removes the run and everything stored with it on this Mac: its journal, attorney checkpoints, edits, live agent text and agent session files.\n\n\(runPendingDeletion?.title ?? "This run")")
        }
        .alert("Remove this changed copy?", isPresented: Binding(
            get: { copyPendingRemoval != nil },
            set: { if !$0 { copyPendingRemoval = nil } }
        ), presenting: copyPendingRemoval) { ticket in
            Button("Remove Copy", role: .destructive) { removeUnverifiedCopy(ticket) }
            Button("Cancel", role: .cancel) { copyPendingRemoval = nil }
        } message: { ticket in
            Text("\(WorkflowCustomization.RemovalTicket.warning)\n\n.pi/workflows/\(ticket.fileName)")
        }
        .alert("Clear approved runs?", isPresented: $showingClearApprovedConfirmation) {
            Button("Delete \(runsPendingClear.count) Approved", role: .destructive) {
                for run in runsPendingClear { runner.deleteRun(run) }
                runsPendingClear = []
            }
            Button("Cancel", role: .cancel) { runsPendingClear = [] }
        } message: {
            Text("This permanently removes \(runsPendingClear.count) approved run\(runsPendingClear.count == 1 ? "" : "s") in this list, and everything stored with them on this Mac (journals, attorney checkpoints, edits, live agent text and agent session files).")
        }
    }

    private func reloadProject() {
        projectDirectory = PiEnvironment.findProjectDirectory()
        refreshProjectContents()
    }

    private func refreshProjectContents() {
        let seenGroups = Set(workflows.map(\.groupId))
        workflows = LegalWorkflowCatalog.workflows(projectDirectory: projectDirectory)
        // A group only a user's own workflow names starts expanded, like Legal's five.
        expandedGroups.formUnion(Set(workflows.map(\.groupId)).subtracting(seenGroups).subtracting(LegalWorkflowCatalog.groups.map(\.id)))
        projectTrusted = PiEnvironment.isProjectTrusted(projectDirectory)
    }

    private func openCustomizer(for workflow: WorkflowDefinition? = nil) {
        customizationRequest = CustomizationRequest(workflowID: workflow?.id, project: projectDirectory)
    }

    /// Pins the file the confirmation names, so only that file can be removed.
    private func confirmRemoval(of workflow: WorkflowDefinition) {
        do {
            copyPendingRemoval = try customizer.removalTicket(id: workflow.id)
        } catch {
            // The list may be stale: the copy was removed or repaired outside Pi.
            runner.errorMessage = error.localizedDescription
            reloadAfterRemoval()
        }
    }

    private func removeUnverifiedCopy(_ ticket: WorkflowCustomization.RemovalTicket) {
        copyPendingRemoval = nil
        do {
            try customizer.remove(ticket)
        } catch {
            runner.errorMessage = error.localizedDescription
        }
        reloadAfterRemoval()
    }

    /// Refreshes the list, leaving the selection only when its copy is gone.
    /// A copy that stays (say, repaired outside Pi) gets its launch fields
    /// again from the reloaded recipe, since an unverified copy had none.
    private func reloadAfterRemoval() {
        reloadProject()
        if !workflows.contains(where: { $0.id == selectedWorkflow }) {
            sidebarSelection = .workflow("contract-review")
            selectedWorkflow = "contract-review"
            startNewRun()
        } else {
            resetParams()
        }
    }

    private func openSavedWorkflow(_ version: WorkflowCustomization.Version) {
        // Select the saved version in the workspace where the sheet wrote it.
        refreshProjectContents()
        expandedGroups.insert(WorkflowCustomization.group)
        sidebarSelection = .workflow(version.id)
        selectedWorkflow = version.id
        startNewRun()
    }

    /// The launch fields for the active workflow; while a run is open, its saved params.
    private func resetParams() {
        paramValues = activeWorkflow?.launch?.values(opening: displayedRun) ?? displayedRun?.params ?? [:]
    }

    // MARK: Selection

    /// Inbox with nothing open: the detail has no workflow to frame, so say so.
    private var inboxPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "tray")
                .font(.largeTitle)
                .foregroundStyle(.secondary)
            Text("Select a run")
                .font(.headline)
            Text("Pick a run from the list to review it, or choose a workflow in the sidebar to start a new one.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(28)
        .frame(minWidth: 400)
    }

    /// "New run" in the list: drop the open run so the detail shows the bare launch card.
    private func startNewRun() {
        reviewDecisionComment = ""
        gateDecisionComment = ""
        sourceSelection = nil
        runner.select(runId: nil)
        resetParams()
    }

    private func openRun(_ run: RunRecord) {
        reviewDecisionComment = ""
        gateDecisionComment = ""
        selectedWorkflow = run.workflow
        runner.select(runId: run.id)
        let launch = workflows.first(where: { $0.id == run.workflow })?.launch
        sourceSelection = SourcePreview.savedURL(for: run, launch: launch, project: projectDirectory)
            .map { SourceSelection(url: $0, workspace: projectDirectory) }
        // The run's saved params over the defaults of its own workflow (not the one shown before).
        resetParams()
        // Show the run's own model, so Resume runs on it unless the attorney types another.
        model = ResumeModel.boxValue(opening: run, current: model)
    }

    // MARK: Header and setup cards

    private var header: some View {
        HStack(spacing: 12) {
            Image(systemName: "scalemass.fill")
                .font(.title2)
                .foregroundStyle(.blue)
            VStack(alignment: .leading, spacing: 2) {
                Text("Pi - try OrchestratorAI Legal on your Mac")
                    .font(.title2.weight(.semibold))
                Text(activeWorkflow?.title ?? displayedRun?.workflow ?? "Workflows")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Circle()
                .fill(runner.isRunning || (displayedState?.isLive ?? false) ? .orange : .green)
                .frame(width: 9, height: 9)
            Text(displayedState?.label ?? runner.status)
                .font(.caption)
                .foregroundStyle(.secondary)
            if let run = displayedRun {
                Text("· \(run.title)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 18)
        .background(.regularMaterial)
    }

    private var trustCard: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                Label("Allow Pi to run workflows from this folder", systemImage: "lock.shield")
                    .font(.headline)
                Text("Pi is a free way to try the OrchestratorAI Legal workflows on this Mac. They use the legal agents, skills and attorney review steps stored in this folder. Pi needs your permission once before it will load them. Until you allow it, no workflow can start.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Text(projectDirectory.path)
                    .font(.caption.monospaced())
                    .foregroundStyle(.tertiary)
                Button("Allow Pi to use this folder") {
                    do {
                        try PiEnvironment.trustProject(projectDirectory)
                        projectTrusted = true
                    } catch {
                        runner.errorMessage = "Could not save the trust decision: \(error.localizedDescription)"
                    }
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("trust.approve")
            }
            .padding(8)
        }
    }

    private var storeCard: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                Label("Could not open data/orchestrator.sqlite in \(projectDirectory.path)", systemImage: "externaldrive.badge.xmark")
                    .font(.callout)
                    .foregroundStyle(.red)
                Button("Retry") {
                    let project = projectDirectory
                    Task {
                        guard project == projectDirectory,
                              await runner.retryOpeningStore(),
                              project == projectDirectory, let run = runner.selectedRun else { return }
                        openRun(run)
                    }
                }
                .disabled(runner.isOpeningStore)
                .accessibilityIdentifier("journal.retry")
                if runner.isOpeningStore { ProgressView("Opening run journal…") }
            }
            .padding(8)
        }
    }

    // MARK: Launch

    private var taskCard: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 16) {
                if let workflow = activeWorkflow {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(workflow.title)
                                    .font(.title3.weight(.semibold))
                                Text(workflow.status.label)
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(workflow.isReady ? Color.green.opacity(0.18) : Color.secondary.opacity(0.14))
                                    .foregroundStyle(workflow.isReady ? Color.green : Color.secondary)
                                    .clipShape(Capsule())
                            }
                            Text(workflow.description)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Image(systemName: workflow.icon)
                            .font(.largeTitle)
                            .foregroundStyle(.blue.opacity(0.75))
                    }

                    switch workflow.customization {
                    case .available:
                        Button {
                            openCustomizer(for: workflow)
                        } label: {
                            if workflow.status == .unverified {
                                Label("Restore from Reviewed Recipe…", systemImage: "arrow.uturn.backward")
                            } else {
                                Label(WorkflowCustomization.owns(workflow.id) ? "Customize…" : "Duplicate & Customize…",
                                      systemImage: "square.on.square")
                            }
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("customizer.duplicate")
                    case .restricted(let reason):
                        Text(reason)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("customizer.restriction")
                    case .hidden:
                        EmptyView()
                    }

                    if workflow.status == .unverified {
                        unverifiedCopy(workflow: workflow)
                    } else if let launch = workflow.launch {
                        launchControls(workflow: workflow, launch: launch)
                    } else {
                        unavailableWorkflow(workflow: workflow)
                    }
                } else if let run = displayedRun {
                    Label("Workflow \u{201C}\(run.workflow)\u{201D}", systemImage: "doc.text")
                        .font(.title3.weight(.semibold))
                    Text("This run's workflow is not in this Mac's workflow list (runs started in the Pi terminal are recorded as \u{201C}inline\u{201D}). You can review the run here, but a new one cannot be started from this card.")
                        .foregroundStyle(.secondary)
                } else {
                    Text("No workflows found in \(projectDirectory.appendingPathComponent(".pi/workflows").path)")
                        .foregroundStyle(.secondary)
                }
            }
            .padding(8)
        }
    }

    /// Start is allowed once the input the launch block asks for is present and every required field is filled.
    private func canStart(_ launch: WorkflowLaunchSpec) -> Bool {
        launch.canStart(hasInput: selectedFile != nil, values: paramValues) && customFieldIssues(launch).isEmpty
    }

    private func customFieldIssues(_ launch: WorkflowLaunchSpec) -> [String] {
        guard WorkflowCustomization.owns(launch.workflowName) else { return [] }
        return WorkflowCustomization.fieldIssues(launch.fields, values: paramValues, project: projectDirectory)
    }

    @ViewBuilder
    private func launchControls(workflow: WorkflowDefinition, launch: WorkflowLaunchSpec) -> some View {
        if workflow.status == .unverified {
            // Unverified copies show restore advice instead of launch controls.
            EmptyView()
        } else {
            readyLaunchControls(workflow: workflow, launch: launch)
        }
    }

    @ViewBuilder
    private func readyLaunchControls(workflow: WorkflowDefinition, launch: WorkflowLaunchSpec) -> some View {
        switch workflow.status {
        case .needsNewVersion:
            Label("Choose Customize… and Save New Version to restore the report guards before starting a new run.",
                  systemImage: "exclamationmark.circle")
                .font(.callout)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("customizer.needs_revision")
        case .launchBlocked:
            Label("Check for duplicate workflow names or unreadable files in .pi/workflows, then reopen Pi.",
                  systemImage: "exclamationmark.circle")
                .font(.callout)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("customizer.launch_blocked")
        case .unverified:
            // Unreachable: launchControls returns no controls for unverified copies.
            EmptyView()
        case .ready, .comingSoon:
            launchInputs(launch)
        }

        HStack {
            Button {
                startRun(workflow: workflow, launch: launch)
            } label: {
                Label(runner.isRunning ? "Working…" : "Start local workflow", systemImage: "play.fill")
            }
            .buttonStyle(.borderedProminent)
            .disabled(!workflow.isReady || !canStart(launch) || runner.isRunning || runner.isOpeningStore || !projectTrusted)
            .accessibilityIdentifier("launch.start")

            if runner.isRunning {
                Button("Stop", role: .destructive) {
                    runner.stop()
                }
                .accessibilityIdentifier("launch.stop")
            }
        }
    }

    @ViewBuilder
    private func launchInputs(_ launch: WorkflowLaunchSpec) -> some View {
        if launch.inputKind != .none {
            Button {
                showingImporter = true
            } label: {
                Label(
                    selectedFile == nil ? "Choose a \(launch.fileLabel)" : "Choose a different \(launch.fileLabel)",
                    systemImage: launch.inputKind == .folder ? "folder.badge.plus" : "folder"
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("launch.choose_file")
        } else {
            Text("No document upload — fill in the fields below, then start.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }

        if let selectedFile, launch.inputKind != .none {
            Label(selectedFile.path, systemImage: "doc")
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }

        if !launch.samples.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Demo samples")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                // Samples come from the workflow's own launch block — not a per-workflow screen.
                ForEach(launch.samples) { sample in
                    let url = projectDirectory.appendingPathComponent(sample.relativePath)
                    // Pinned below the project: a link, pipe or device at the sample is not offered.
                    let exists = LaunchSampleProbe.kind(of: sample.relativePath, in: projectDirectory) != nil
                    Button {
                        // Checked again on click, since the folder may have changed since it was drawn.
                        guard LaunchSampleProbe.kind(of: sample.relativePath, in: projectDirectory) != nil else {
                            runner.errorMessage = "Demo sample missing: \(sample.relativePath)"
                            return
                        }
                        sourceSelection = SourceSelection(url: url)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: selectedFile?.path == url.path ? "checkmark.circle.fill" : "doc.text")
                            Text(sample.title)
                            Spacer(minLength: 0)
                            if !exists {
                                Text("missing")
                                    .font(.caption2)
                                    .foregroundStyle(.red)
                            }
                        }
                        .font(.caption)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.bordered)
                    .disabled(!exists)
                    .accessibilityIdentifier("launch.sample.\(sample.id)")
                }
            }
        }
    }

    /// A saved copy that changed on disk: say why it cannot start and what to do.
    private func unverifiedCopy(workflow: WorkflowDefinition) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Changed outside Pi", systemImage: "exclamationmark.triangle")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.orange)
            Text("`.pi/workflows/\(workflow.id).yaml`")
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
            if workflow.customization == .available {
                Text(WorkflowCustomization.UnverifiedCopy.restoreAdvice)
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            Button(role: .destructive) {
                confirmRemoval(of: workflow)
            } label: {
                Label("Remove This Copy…", systemImage: "trash")
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("customizer.removeUnverified")
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("customizer.unverified")
    }

    private func unavailableWorkflow(workflow: WorkflowDefinition) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if workflow.status == .launchBlocked {
                Label("Workflow could not be loaded", systemImage: "exclamationmark.circle")
                    .font(.subheadline.weight(.semibold))
                Text("Check `.pi/workflows/\(workflow.id).yaml` or restore a complete copy, then reopen Pi.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                Label("Not installed yet", systemImage: "hourglass")
                    .font(.subheadline.weight(.semibold))
                Text("No `.pi/workflows/\(workflow.id).yaml` in this project. Add the workflow YAML with an `orchestrator-launch` block in its `doc:` and it appears here with its own launch UI — no app change needed.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            Button {
                // Intentionally disabled — do not fake a run.
            } label: {
                Label("Start local workflow", systemImage: "play.fill")
            }
            .buttonStyle(.borderedProminent)
            .disabled(true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private var contextCard: some View {
        Group {
            if let launch = activeWorkflow?.launch {
                GroupBox("Workflow context") {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(launch.fields) { field in
                            HStack(alignment: field.kind == .text ? .top : .center) {
                                Text(field.label)
                                    .frame(width: 90, alignment: .leading)
                                switch field.kind {
                                case .choice:
                                    Picker(field.label, selection: binding(for: field.param)) {
                                        ForEach(field.options, id: \.self) { Text($0).tag($0) }
                                    }
                                    .labelsHidden()
                                    .accessibilityIdentifier("context.field.\(field.param)")
                                case .line:
                                    TextField(field.label, text: binding(for: field.param))
                                        .textFieldStyle(.roundedBorder)
                                        .accessibilityIdentifier("context.field.\(field.param)")
                                case .text:
                                    TextEditor(text: binding(for: field.param))
                                        .font(.body)
                                        .frame(minHeight: 68)
                                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(.quaternary))
                                        .accessibilityIdentifier("context.field.\(field.param)")
                                }
                            }
                        }

                        if let issue = customFieldIssues(launch).first {
                            Text(issue)
                                .font(.callout)
                                .foregroundStyle(.red)
                        }

                        HStack {
                            Text("Local model")
                                .frame(width: 90, alignment: .leading)
                            TextField("Ollama model", text: $model)
                                .textFieldStyle(.roundedBorder)
                                .accessibilityIdentifier("context.model")
                            Text("Ollama")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(8)
                }
            }
        }
    }

    private func binding(for param: String) -> Binding<String> {
        Binding(
            get: { paramValues[param] ?? "" },
            set: { paramValues[param] = $0 }
        )
    }

    /// A run of a typed workflow is titled after its first field, which for
    /// `legal-research` or `kb-query` is a whole question. Eighty characters of it
    /// needs around 650pt to draw — wider than the runs column at any laptop size,
    /// so the run list showed a sentence cut mid-word. Keep enough to tell two runs
    /// apart, and end on a word.
    static func runTitleFragment(_ text: String, limit: Int = 48) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > limit else { return trimmed }
        let head = trimmed.prefix(limit)
        let cut = head.lastIndex(of: " ").map { head[..<$0] } ?? head
        return cut.trimmingCharacters(in: .whitespaces) + "…"
    }

    private func startRun(workflow: WorkflowDefinition, launch: WorkflowLaunchSpec) {
        guard workflow.isReady, canStart(launch), projectTrusted, !runner.isRunning else { return }
        if WorkflowCustomization.owns(workflow.id), !customizer.canLaunch(launch) {
            runner.errorMessage = "Pi could not verify this customized workflow for launch. Reopen the workspace or save a new version from the reviewed recipe."
            return
        }
        var params = paramValues
        params.removeValue(forKey: "run_id")
        let source: String
        if launch.inputKind == .none {
            // Title the run after the first required field (e.g. the research question).
            let key = launch.fields.first(where: { launch.requiredFieldParams.contains($0.param) })?.param ?? launch.fields.first?.param ?? ""
            source = Self.runTitleFragment(paramValues[key] ?? workflow.title)
        } else {
            guard let selectedFile else { return }
            params[launch.fileParam] = selectedFile.path
            source = selectedFile.path
        }
        reviewDecisionComment = ""
        gateDecisionComment = ""
        runner.start(workflow: workflow, params: params, sourceDocument: source, model: model)
    }

    // MARK: Resume (crash recovery + edit-before-resume)

    private var resumeCard: some View {
        let displayedProject = projectDirectory
        return Group {
            if let run = displayedRun, let state = displayedState, state == .failed || state == .stopped, !runner.isRunning {
                StepOutputsCard(
                    run: run,
                    steps: runner.stepOutputs,
                    canResume: projectTrusted,
                    onResume: { runner.resume(run: run, project: displayedProject, model: model, fallbackModel: ContentView.defaultModel) },
                    onOverride: { index, text in runner.overrideStep(runId: run.id, stepIndex: index, text: text, note: nil) },
                    onClearOverride: { index in runner.clearOverride(runId: run.id, stepIndex: index) }
                )
            }
        }
    }

    // MARK: Gate (mid-flow attorney decision)

    private var gateCard: some View {
        Group {
            if let run = displayedRun, case .awaitingGate(let gate) = runner.reviewState(for: run),
               let selection = runner.journalSelection(for: run.id) {
                GroupBox {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Label(gate.title, systemImage: "hand.raised.fill")
                                .font(.headline)
                            Spacer()
                            Text("Workflow paused")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.orange.opacity(0.18))
                                .foregroundStyle(.orange)
                                .clipShape(Capsule())
                        }
                        Text("An agent is waiting on your direction before the workflow continues. Your decision and note are handed back to the next step verbatim.")
                            .font(.callout)
                            .foregroundStyle(.secondary)

                        if let summary = gate.summaryMarkdown, !summary.isEmpty {
                            ScrollView {
                                StructuredText(markdown: summary)
                                    .textual.structuredTextStyle(.gitHub)
                                    .textual.textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                            .frame(minHeight: 160, maxHeight: 360)
                            .background(Color(nsColor: .textBackgroundColor))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }

                        TextField("Direction for the next step (optional)…", text: $gateDecisionComment)
                            .textFieldStyle(.roundedBorder)
                            .accessibilityIdentifier("gate.comment")

                        HStack {
                            Button("Approve and continue") {
                                if runner.decideGate(selection, checkpoint: gate, approved: true, comment: gateDecisionComment) {
                                    gateDecisionComment = ""
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("gate.approve")
                            Button("Request changes and continue") {
                                if runner.decideGate(selection, checkpoint: gate, approved: false, comment: gateDecisionComment) {
                                    gateDecisionComment = ""
                                }
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("gate.request_changes")
                        }
                    }
                    .padding(8)
                }
            }
        }
    }

    private var displayedFollowUpStage: String? {
        if displayedRun?.status == "completed" { return "completed" }
        if case .awaitingGate(let checkpoint) = displayedState { return checkpoint.id }
        return nil
    }

    private var displayedFollowUpResult: PiRunner.FollowUpResult? {
        guard let run = displayedRun, let result = runner.followUpResults[run.id],
              result.stage == displayedFollowUpStage else { return nil }
        return result
    }

    private var partnerFollowUpCard: some View {
        let displayedProject = projectDirectory
        return Group {
            if let run = displayedRun, let stage = displayedFollowUpStage, run.hasSourceManifest {
                PartnerFollowUpCard(
                    draft: Binding(
                        get: { followUpDrafts[run.id] ?? PartnerFollowUpDraft() },
                        set: { followUpDrafts[run.id] = $0 }
                    ),
                    stage: stage,
                    isSearching: runner.followUpRunId == run.id,
                    canSubmit: projectTrusted && runner.followUpRunId == nil,
                    result: displayedFollowUpResult
                ) { attempt in
                    runner.followUp(
                        run: run, project: displayedProject, stage: stage, topics: attempt.text, requestID: attempt.requestID,
                        model: ResumeModel.choose(picked: model, runModel: run.model, fallback: Self.defaultModel)
                    )
                }
                .id(run.id)
            } else if displayedRun != nil, displayedFollowUpStage != nil {
                Label("This earlier run has no pinned sources for follow-up.", systemImage: "doc.badge.clock")
                    .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: Report

    private var finalMarkdown: String {
        displayedRun?.resultMarkdown?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private var displayedReportRevision: ReportRevision? {
        ReportRevision.displayed(in: runner.reportRevisions, selectedVersion: selectedReportVersion, stage: displayedFollowUpStage)
    }

    private var reportMarkdown: String {
        displayedReportRevision?.markdown ?? finalMarkdown
    }

    private var attorneyReviewItems: [AttorneyReviewItem] {
        Self.parseAttorneyItems(from: finalMarkdown)
    }


    private var resultCard: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top) {
                    Text(displayedReportRevision?.title ?? "Final report")
                        .font(.headline)
                    Spacer()
                    if !runner.reportRevisions.isEmpty {
                        Picker("Report revision", selection: $selectedReportVersion) {
                            Text("Current report").tag(nil as Int?)
                            ForEach(runner.reportRevisions.reversed()) { revision in
                                Text(revision.title).tag(Optional(revision.version))
                            }
                        }
                        .fixedSize()
                        .accessibilityIdentifier("report.revision")
                    }
                    if let run = displayedRun {
                        let revision = displayedReportRevision?.version
                        let suffix = revision.map { "-v\($0)" } ?? ""
                        let title = run.title.replacingOccurrences(of: " — ", with: "-").replacingOccurrences(of: " ", with: "-")
                        ReportExportControl(request: .init(
                            markdown: reportMarkdown,
                            filename: "\(title)-Report\(suffix).md",
                            protectedFiles: ReportExport.protectedFiles(for: run, launch: activeWorkflow?.launch, project: projectDirectory)
                        ))
                        .id(ReportExportControl.Scope(project: projectDirectory, runID: run.id, revision: revision))
                    }
                }

                if let run = displayedRun, let state = displayedState {
                    if state == .failed || state == .stopped, reportMarkdown.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "xmark.octagon")
                                .font(.largeTitle)
                                .foregroundStyle(.red)
                            Text(state == .failed ? "Workflow failed" : "Workflow stopped")
                                .font(.headline)
                            Text(run.error ?? "The local workflow stopped without a final report. Check Activity for the failing step, fix the input or model, and re-run. No alternate workflow was launched.")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity, minHeight: 220)
                        .padding(.horizontal, 12)
                    } else if reportMarkdown.isEmpty {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text(state.label)
                                .font(.headline)
                            Text(runner.events.last?.summary ?? "Waiting for the first agent…")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            // Live text: what each running agent is writing, streamed by the child process itself.
                            ForEach(runner.liveText) { live in
                                VStack(alignment: .leading, spacing: 4) {
                                    Label(live.label, systemImage: "text.cursor")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                    ScrollView {
                                        Text(live.text.isEmpty ? "…" : live.text)
                                            .font(.caption.monospaced())
                                            .textSelection(.enabled)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(8)
                                    }
                                    .frame(maxHeight: 180)
                                    .background(Color(nsColor: .textBackgroundColor))
                                    .clipShape(RoundedRectangle(cornerRadius: 6))
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier("live.\(live.label)")
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 220)
                        .padding(.horizontal, 12)
                    } else {
                        ScrollView {
                            StructuredText(markdown: reportMarkdown)
                                .textual.structuredTextStyle(.gitHub)
                                .textual.textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(14)
                        }
                        .frame(minHeight: 260, maxHeight: 430)
                        .background(Color(nsColor: .textBackgroundColor))
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                    activitySection
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.largeTitle)
                            .foregroundStyle(.secondary)
                        Text("No report yet")
                            .font(.headline)
                        Text("Choose a \(activeWorkflow?.fileLabel ?? "document") (or a demo sample), set context, and start the local workflow. Results and the attorney checklist appear here.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity, minHeight: 220)
                    .padding(.horizontal, 12)
                }
            }
            .padding(8)
        }
    }

    private var attorneyReviewCard: some View {
        let items = attorneyReviewItems
        let reviewSelection = displayedRun.flatMap { runner.journalSelection(for: $0.id) }
        // Ticks are saved in the store per run, so they survive opening another run or quitting.
        let reviewedIssueIDs = AttorneyReviewItem.reviewedIDs(items, saved: runner.reviewChecks)
        let reviewedCount = reviewedIssueIDs.count
        let copy = activeWorkflow?.launch?.review ?? LaunchReviewCopy()
        return GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    Label(copy.focusTitle, systemImage: "exclamationmark.bubble")
                        .font(.headline)
                    Spacer()
                    if !items.isEmpty {
                        Text("\(reviewedCount)/\(items.count) marked reviewed")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Text(copy.focusSubtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let state = displayedState, state.isLive {
                    Label("Workflow running — checklist appears when the report is ready.", systemImage: "hourglass")
                        .font(.caption)
                        .foregroundStyle(.orange)
                } else if displayedState == .failed || displayedState == .stopped {
                    Label("No checklist — the workflow ended before a report was produced.", systemImage: "xmark.octagon")
                        .font(.caption)
                        .foregroundStyle(.red)
                } else if finalMarkdown.isEmpty {
                    Text("After you run a Ready workflow, prioritized issues for counsel appear here as a shared checklist (same HITL path for every workflow).")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else if items.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("Report has no attorney-review checklist", systemImage: "questionmark.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.orange)
                        Text("Expected unchecked items under “Attorney review focus” (`- [ ] HIGH — issue; action`). Open the final report below, or re-run if the model omitted the section.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    ProgressView(value: Double(reviewedCount), total: Double(max(items.count, 1)))
                        .tint(reviewedCount == items.count ? .green : .orange)
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(items) { item in
                            Button {
                                if let reviewSelection {
                                    runner.setReviewed(reviewSelection, itemId: item.id, reviewed: !reviewedIssueIDs.contains(item.id))
                                }
                            } label: {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: reviewedIssueIDs.contains(item.id) ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(reviewedIssueIDs.contains(item.id) ? .green : .orange)
                                    if let severity = item.severity {
                                        Text(severity)
                                            .font(.caption2.weight(.bold))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(severityTint(severity).opacity(0.18))
                                            .foregroundStyle(severityTint(severity))
                                            .clipShape(Capsule())
                                    }
                                    Text(item.text)
                                        .font(.callout)
                                        .foregroundStyle(.primary)
                                        .multilineTextAlignment(.leading)
                                        .strikethrough(reviewedIssueIDs.contains(item.id), color: .secondary)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(8)
        }
    }

    private func severityTint(_ severity: String) -> Color {
        switch severity.uppercased() {
        case "HIGH", "CRITICAL": return .red
        case "MEDIUM": return .orange
        case "LOW": return .blue
        default: return .secondary
        }
    }

    private var humanReviewCard: some View {
        let items = attorneyReviewItems
        // Ticks are saved in the store per run, so they survive opening another run or quitting.
        let reviewedIssueIDs = AttorneyReviewItem.reviewedIDs(items, saved: runner.reviewChecks)
        let reviewedCount = reviewedIssueIDs.count
        let allReviewed = items.isEmpty || reviewedCount == items.count
        let copy = activeWorkflow?.launch?.review ?? LaunchReviewCopy()

        return Group {
            if let run = displayedRun, let state = displayedState,
               let reviewSelection = runner.journalSelection(for: run.id) {
                let pendingFinal = runner.checkpoints(for: run.id).last(where: { $0.kind == "final_review" && $0.isPending })
                if let pendingFinal {
                    GroupBox {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Label("Attorney review required", systemImage: "person.badge.key")
                                    .font(.headline)
                                Spacer()
                                Text("HITL checkpoint")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Color.orange.opacity(0.18))
                                    .foregroundStyle(.orange)
                                    .clipShape(Capsule())
                            }

                            Text(copy.blurb)
                                .font(.callout)
                                .foregroundStyle(.secondary)

                            if !items.isEmpty {
                                HStack(spacing: 8) {
                                    Image(systemName: allReviewed ? "checkmark.seal.fill" : "circle.dashed")
                                        .foregroundStyle(allReviewed ? .green : .orange)
                                    Text(allReviewed
                                         ? "All \(items.count) focus items marked reviewed."
                                         : "\(reviewedCount) of \(items.count) focus items marked reviewed — finish the checklist above before approving when possible.")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            } else {
                                Text("No checklist items were parsed from the report. You can still approve or request changes after reading the full report.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            VStack(alignment: .leading, spacing: 4) {
                                Text("Decision note (saved to checkpoint)")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                TextField("Optional note for the matter file…", text: $reviewDecisionComment)
                                    .textFieldStyle(.roundedBorder)
                                    .accessibilityIdentifier("review.comment")
                            }

                            HStack {
                                Button("Approve review") {
                                    if runner.decideFinalReview(reviewSelection, checkpoint: pendingFinal, approved: true, comment: reviewDecisionComment) {
                                        reviewDecisionComment = ""
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                                .accessibilityIdentifier("review.approve")

                                Button("Request changes") {
                                    if runner.decideFinalReview(reviewSelection, checkpoint: pendingFinal, approved: false, comment: reviewDecisionComment) {
                                        reviewDecisionComment = ""
                                    }
                                }
                                .buttonStyle(.bordered)
                                .accessibilityIdentifier("review.request_changes")
                            }

                            if !allReviewed && !items.isEmpty {
                                Text("Approve stays available so demos are not blocked — the progress cue above is guidance, not a hard gate.")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                        .padding(8)
                    }
                } else if FinalReviewControl.choose(state: state, checkpoints: runner.checkpoints(for: run.id)) == .start {
                    // Completed, but no final review is waiting (it was never written, or the
                    // last one was cancelled). Without this the run sat in Needs attention
                    // with nothing to press.
                    GroupBox {
                        VStack(alignment: .leading, spacing: 10) {
                            Label("Final review not started", systemImage: "person.badge.key")
                                .font(.headline)
                            Text("This run finished, but no attorney review was opened for it. Start one to approve the report or request changes.")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                            Button("Start final review") {
                                runner.reopenReview(reviewSelection)
                            }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("review.start")
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                    }
                } else if state == .approved || state == .changesRequested {
                    GroupBox {
                        VStack(alignment: .leading, spacing: 10) {
                            Label(state == .approved ? "Approved by attorney" : "Changes requested — re-run when ready", systemImage: state == .approved ? "checkmark.seal.fill" : "arrow.uturn.backward.circle")
                                .font(.headline)
                            ForEach(runner.checkpoints(for: run.id).filter { !$0.isPending }) { checkpoint in
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: checkpoint.isTimedOut ? "clock.badge.exclamationmark" : checkpoint.isGate ? "hand.raised" : "person.badge.key")
                                        .foregroundStyle(checkpoint.isTimedOut ? .orange : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(checkpoint.title) — \(checkpoint.statusLabel)")
                                            .font(.caption.weight(.semibold))
                                        if let comment = checkpoint.decisionComment, !comment.isEmpty {
                                            Text(comment)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                        Text(Self.displayDate(checkpoint.decidedAt ?? checkpoint.requestedAt))
                                            .font(.caption2)
                                            .foregroundStyle(.tertiary)
                                    }
                                }
                            }
                            Button("Reopen for review") {
                                runner.reopenReview(reviewSelection)
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("review.reopen")
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                    }
                }
            }
        }
    }

    private var sourceDocumentCard: some View {
        Group {
            if activeWorkflow?.launch?.inputKind != LaunchInputKind.none {
                sourceDocumentBox
            }
        }
    }

    private var sourceDocumentBox: some View {
        GroupBox {
            DisclosureGroup(isExpanded: $showingSourcePreview) {
                if showingSourcePreview {
                    if let sourceSelection {
                        SourcePreviewContent(source: sourceSelection)
                            .id(sourceSelection)
                            .id(displayedRun?.id)
                    } else {
                        Text(displayedRun == nil
                             ? "Choose a readable text or Markdown \(activeWorkflow?.fileLabel ?? "document") to preview it here."
                             : "No saved source is available to preview inside this workspace.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } label: {
                let isFolder = activeWorkflow?.launch?.inputKind == .folder
                let noun = isFolder ? "Source folder" : "Source document"
                Label(
                    selectedFile == nil ? noun : "\(noun) — \(selectedFile?.deletingPathExtension().lastPathComponent ?? "")",
                    systemImage: isFolder ? "folder" : "doc.plaintext"
                )
                .font(.headline)
            }
            .padding(8)
        }
    }

    private var activitySection: some View {
        DisclosureGroup(isExpanded: $showingActivity) {
            VStack(alignment: .leading, spacing: 10) {
                if runner.events.isEmpty {
                    Text("No journal entries yet.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    Text("Workflow journal")
                        .font(.subheadline.weight(.semibold))
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(runner.events) { event in
                            DisclosureGroup {
                                if let detail = event.detail, !detail.isEmpty {
                                    Text(detail)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.vertical, 4)
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    Text(Self.displayTime(event.at))
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.tertiary)
                                    Text(event.summary)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(event.isFailure ? .red : .secondary)
                                        .textSelection(.enabled)
                                }
                            }
                            .disclosureGroupStyle(.automatic)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(nsColor: .controlBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 7))
                }
            }
            .padding(.top, 8)
        } label: {
            HStack {
                Label("Activity", systemImage: "clock.arrow.circlepath")
                Spacer()
                Text("\(runner.events.count) journal entries · \(displayedRun?.agents.map { "\($0) agent calls" } ?? "on-device store")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: Parsing helpers

    /// Consecutive focus headings share one checklist. An unrelated heading at
    /// the same or a higher level ends it. Context appendices and fences are excluded.
    nonisolated static func parseAttorneyItems(from markdown: String) -> [AttorneyReviewItem] {
        let lines = markdown.components(separatedBy: .newlines)
        // Keep the old ordinal for every previously displayed item, even if a
        // preceding context-only item is now hidden.
        let legacyOrdinals = Dictionary(uniqueKeysWithValues:
            attorneyItemLines(lines, legacy: true).enumerated().map { ($0.element.line, $0.offset) })
        return attorneyItemLines(lines, legacy: false).map { item in
            let severity = parseSeverity(from: item.value)
            let display = stripSeverityPrefix(from: item.value)
            let tickText = item.value.range(of: #"^SEVERITY[ \t]+"#, options: [.regularExpression, .caseInsensitive]) == nil ? display : item.value
            let ordinal = legacyOrdinals[item.line].map(String.init) ?? "line-\(item.line)"
            return AttorneyReviewItem(id: "issue-\(ordinal)-\(tickText)", text: display, severity: severity, checkedInReport: item.checked)
        }
    }

    nonisolated private static func attorneyItemLines(_ lines: [String], legacy: Bool) -> [(line: Int, value: String, checked: Bool)] {
        let focusPattern = #"^#{1,6}\s+(?:Attorney (?:review|intake) focus|Issues requiring attorney review)"# + (legacy ? "" : #"\b"#)
        let contextPattern = #"(?:^|[^a-z0-9])(?:Source excerpts \(mechanically attached\)|Verified source passages\b)"#
        let boxPattern = legacy ? #"^[-*] \[[ xX]\]\s*"# : #"^[-*]\s+\[[ xX]\]\s*"#
        var sectionLevel: Int?
        var contextLevel: Int?
        var fence: String?
        var items: [(line: Int, value: String, checked: Bool)] = []
        for (index, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            let atxIndent = line.range(of: #"^ {0,3}(?=\S)"#, options: .regularExpression) != nil
            if !legacy {
                if atxIndent, let marker = trimmed.range(of: #"^(?:`{3,}|~{3,})"#, options: .regularExpression) {
                    let markerText = String(trimmed[marker])
                    if let open = fence {
                        if markerText.first == open.first && markerText.count >= open.count &&
                            trimmed[marker.upperBound...].allSatisfy(\.isWhitespace) { fence = nil }
                    } else {
                        fence = markerText
                    }
                    continue
                }
                if fence != nil { continue }
            }
            if legacy || atxIndent, let level = headingLevel(trimmed) {
                if !legacy {
                    if let context = contextLevel, level <= context { contextLevel = nil }
                    let title = trimmed.dropFirst(level).replacingOccurrences(of: #"[*_`]"#, with: "", options: .regularExpression)
                    if contextLevel == nil, title.range(of: contextPattern, options: [.regularExpression, .caseInsensitive]) != nil {
                        contextLevel = level
                    }
                }
                if contextLevel == nil, trimmed.range(of: focusPattern, options: [.regularExpression, .caseInsensitive]) != nil {
                    sectionLevel = level
                } else if let current = sectionLevel, level <= current {
                    break
                }
                continue
            }
            guard contextLevel == nil, sectionLevel != nil,
                  let box = trimmed.range(of: boxPattern, options: .regularExpression) else { continue }
            let value = String(trimmed[box.upperBound...])
            guard !value.isEmpty else { continue }
            let checked = trimmed[box].contains { $0 == "x" || $0 == "X" }
            items.append((index, value, checked))
        }
        return items
    }

    /// 1–6 for a Markdown ATX heading (`## Title`), nil for anything else.
    nonisolated private static func headingLevel(_ line: String) -> Int? {
        guard let range = line.range(of: "^#{1,6}(\\s|$)", options: .regularExpression) else { return nil }
        return line[range].filter { $0 == "#" }.count
    }

    nonisolated private static func parseSeverity(from text: String) -> String? {
        let pattern = #"^(?:SEVERITY[ \t]+)?\**(CRITICAL|HIGH|MEDIUM|LOW|INFO)\**\b"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              let swiftRange = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[swiftRange]).uppercased()
    }

    nonisolated private static func stripSeverityPrefix(from text: String) -> String {
        var result = text
        if parseSeverity(from: text) != nil,
           let range = result.range(of: #"^(?:SEVERITY[ \t]+)?\**(CRITICAL|HIGH|MEDIUM|LOW|INFO)\**"#, options: [.regularExpression, .caseInsensitive]) {
            result.removeSubrange(range)
        }
        result = result.trimmingCharacters(in: .whitespaces)
        if result.hasPrefix("—") || result.hasPrefix("-") || result.hasPrefix(":") {
            result = String(result.dropFirst()).trimmingCharacters(in: .whitespaces)
        }
        return result.isEmpty ? text : result
    }

    static func displayDate(_ value: String) -> String {
        guard let date = parseDate(value) else { return value }
        let display = DateFormatter()
        display.dateStyle = .medium
        display.timeStyle = .short
        return display.string(from: date)
    }

    private static func displayTime(_ value: String) -> String {
        guard let date = parseDate(value) else { return value }
        let display = DateFormatter()
        display.dateFormat = "HH:mm:ss"
        return display.string(from: date)
    }

    private static func parseDate(_ value: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return withFraction.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }
}
