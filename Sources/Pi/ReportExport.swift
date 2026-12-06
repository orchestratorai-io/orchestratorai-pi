import Foundation
import Darwin
import Observation

enum ReportExport {
    enum Problem: String, Sendable {
        case sourceFile = "The report cannot replace a source document or the living matter record. Choose a different filename."
        case destinationCheck = "Could not verify that the report destination is separate from the run’s source files. Choose a different filename."
        case writeFailed = "Could not save the report. Check the destination permissions or choose a different folder."
    }

    struct FileIdentity: Equatable, Sendable {
        let device: dev_t
        let inode: ino_t
    }

    struct Request {
        let markdown: String
        let filename: String
        let protectedFiles: Set<URL>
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

    static func protectedFiles(for run: RunRecord, launch: WorkflowLaunchSpec?, project: URL) -> Set<URL> {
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
        _ markdown: String, to destination: URL, protecting sources: Set<URL>,
        identity: @escaping @Sendable (URL) throws -> FileIdentity? = fileIdentity,
        write: @escaping @Sendable (String, URL) throws -> Void = { try writeAtomically($0, to: $1) }
    ) async -> Problem? {
        await withCheckedContinuation { continuation in
            queue.async {
                let problem = saveToDisk(markdown, to: destination, protecting: sources, identity: identity, write: write)
                continuation.resume(returning: problem)
            }
        }
    }

    private static func saveToDisk(
        _ markdown: String, to destination: URL, protecting sources: Set<URL>,
        identity: (URL) throws -> FileIdentity?, write: (String, URL) throws -> Void
    ) -> Problem? {
        if !sources.isEmpty {
            if sources.contains(where: { $0.standardizedFileURL.path == destination.standardizedFileURL.path }) {
                return .sourceFile
            }
            do {
                if let existing = try identity(destination) {
                    // Compare file identity so a second name for the same file
                    // is treated the same as the original name.
                    if try sources.contains(where: { try identity($0) == existing }) { return .sourceFile }
                }
            } catch {
                return .destinationCheck
            }
        }

        do {
            try write(markdown, destination)
            return nil
        } catch {
            return .writeFailed
        }
    }

    private static func fileIdentity(_ url: URL) throws -> FileIdentity? {
        var info = stat()
        if stat(url.path, &info) == 0 {
            return FileIdentity(device: info.st_dev, inode: info.st_ino)
        }
        if errno == ENOENT { return nil }
        throw fileError()
    }

    static func writeAtomically(
        _ markdown: String, to url: URL,
        synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        let directory = open(url.deletingLastPathComponent().path, O_SEARCH | O_CLOEXEC)
        guard directory >= 0 else { throw fileError() }
        defer { _ = close(directory) }

        let name = url.lastPathComponent
        var existing = stat()
        let result = fstatat(directory, name, &existing, AT_SYMLINK_NOFOLLOW)
        if result != 0, errno != ENOENT { throw fileError() }
        let replacesFile = result == 0 && existing.st_mode & S_IFMT == S_IFREG

        let staged = ".pi-export-\(UUID().uuidString).tmp"
        let flags = O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC
        let file = openat(directory, staged, flags, replacesFile ? 0o600 : 0o666)
        guard file >= 0 else { throw fileError() }
        do {
            let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
            try handle.write(contentsOf: Data(markdown.utf8))
            if replacesFile, fchmod(file, existing.st_mode & 0o777) != 0 { throw fileError() }
            try synchronize(handle)
            try handle.close()
            guard renameat(directory, staged, directory, name) == 0 else { throw fileError() }
        } catch {
            _ = unlinkat(directory, staged, 0)
            throw error
        }
    }

    private static func fileError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
