import Foundation
import Darwin
import Observation

enum ReportExport {
    enum Problem: String, Sendable {
        case sourceFile = "The report cannot replace a source document or the living matter record. Choose a different filename."
        case destinationCheck = "Could not verify that the report destination is separate from the run’s source files. Choose a different filename."
        case writeFailed = "Could not save the report. Check the destination permissions or choose a different folder."
        case unreadableRun = "Could not read this run’s saved inputs, so the report cannot be checked against its source files. The report was not saved."
    }

    struct FileIdentity: Equatable, Sendable {
        let device: dev_t
        let inode: ino_t
    }

    struct Request {
        let markdown: String
        let filename: String
        /// nil when the run's source files could not be determined; saving is refused.
        let protectedFiles: Set<URL>?
    }

    @MainActor @Observable
    final class Session {
        private var failure: (request: Request, problem: Problem)?
        private(set) var isBusy = false
        var problem: Problem? { failure?.problem }

        func save(_ request: Request, chooseDestination: (String) async -> URL?) async {
            guard !isBusy else { return }
            isBusy = true
            defer { isBusy = false }
            guard request.protectedFiles != nil else {
                failure = (request, .unreadableRun)
                return
            }
            guard let destination = await chooseDestination(request.filename) else { return }

            let problem = await ReportExport.save(request.markdown, to: destination, protecting: request.protectedFiles)
            failure = problem.map { (request, $0) }
        }

        func retry(chooseDestination: (String) async -> URL?) async {
            guard let failure else { return }
            await save(failure.request, chooseDestination: chooseDestination)
        }

        func dismiss() {
            failure = nil
        }
    }

    /// Returns nil when the run's stored parameters are unreadable: the source
    /// list is then unknown, and an empty set would disable the overwrite check.
    static func protectedFiles(for run: RunRecord, launch: WorkflowLaunchSpec?, project: URL) -> Set<URL>? {
        guard !run.paramsUnreadable else { return nil }
        var paths: Set<String> = []
        // The native app stores an absolute source path here. Runs without a
        // file input may store a title fragment in the same column.
        if launch?.inputKind != LaunchInputKind.none, let source = run.sourceDocument, source.hasPrefix("/") {
            paths.insert(source)
        }
        if let launch, launch.inputKind != .none, let source = run.params[launch.fileParam], !source.isEmpty {
            paths.insert(source)
        }
        if run.workflow == "persistent-case-team", let record = run.params["matter_record"], !record.isEmpty {
            paths.insert(record)
        }
        return Set(paths.map { path in
            path.hasPrefix("/") ? URL(fileURLWithPath: path) : project.appendingPathComponent(path)
        })
    }

    // Keep the destination check and the write together for each export.
    private static let queue = DispatchQueue(label: "report-export", qos: .userInitiated)

    static func save(
        _ markdown: String, to destination: URL, protecting sources: Set<URL>?,
        identity: @escaping @Sendable (DurableFile.Entry) throws -> FileIdentity? = fileIdentity,
        write: @escaping @Sendable (String, DurableFile.Entry) throws -> Void = { try writeAtomically($0, to: $1) }
    ) async -> Problem? {
        await withCheckedContinuation { continuation in
            queue.async {
                let problem = saveToDisk(markdown, to: destination, protecting: sources, identity: identity, write: write)
                continuation.resume(returning: problem)
            }
        }
    }

    private static func saveToDisk(
        _ markdown: String, to destination: URL, protecting sources: Set<URL>?,
        identity: (DurableFile.Entry) throws -> FileIdentity?, write: (String, DurableFile.Entry) throws -> Void
    ) -> Problem? {
        guard let sources else { return .unreadableRun }
        if sources.contains(where: { $0.standardizedFileURL.path == destination.standardizedFileURL.path }) {
            return .sourceFile
        }
        // The destination folder is opened once: the identity check below and
        // the write both use it, so a folder swapped for a link in between
        // cannot send the report onto a source file.
        guard let target = try? DurableFile.Entry(destination) else { return .writeFailed }
        if !sources.isEmpty {
            do {
                if let existing = try identity(target) {
                    // Compare file identity so a second name for the same file
                    // is treated the same as the original name.
                    if try sources.contains(where: { try sourceIdentity($0, identity) == existing }) { return .sourceFile }
                }
            } catch {
                return .destinationCheck
            }
        }

        do {
            try write(markdown, target)
            return nil
        } catch {
            return .writeFailed
        }
    }

    /// A source whose folder is missing has no file to protect.
    private static func sourceIdentity(
        _ url: URL, _ identity: (DurableFile.Entry) throws -> FileIdentity?
    ) throws -> FileIdentity? {
        let entry: DurableFile.Entry
        do {
            entry = try DurableFile.Entry(url)
        } catch POSIXError.ENOENT {
            return nil
        }
        return try identity(entry)
    }

    /// Follows a final link the way `stat` does, but looks the name up in the
    /// already opened folder.
    private static func fileIdentity(_ entry: DurableFile.Entry) throws -> FileIdentity? {
        var info = stat()
        if fstatat(entry.directory, entry.name, &info, 0) == 0 {
            return FileIdentity(device: info.st_dev, inode: info.st_ino)
        }
        if errno == ENOENT { return nil }
        throw DurableFile.fileError()
    }

    static func writeAtomically(
        _ markdown: String, to entry: DurableFile.Entry,
        synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        try DurableFile.replace(entry, with: Data(markdown.utf8), newFileMode: 0o666, preservesExistingMode: true,
                                stagingPrefix: ".pi-export-", synchronize: synchronize)
    }
}
