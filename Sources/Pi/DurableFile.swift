import Foundation
import Darwin

/// Replaces a file through a private staged sibling that is flushed before a
/// single rename, so a crash leaves either the previous bytes or the new ones.
enum DurableFile {
    /// One name inside a folder that is opened once. Every check and the final
    /// rename go through the same open folder, so swapping that folder, or one
    /// above it, for a link afterwards cannot redirect the write.
    final class Entry: Sendable {
        let directory: Int32
        let name: String

        /// Takes ownership of `directory`, an open folder descriptor: it is closed
        /// when the entry is released, or right away when `name` is refused.
        init(directory: Int32, name: String) throws {
            guard Self.isValidName(name) else {
                _ = close(directory)
                throw POSIXError(.EINVAL)
            }
            self.directory = directory
            self.name = name
        }

        /// `name` inside `folder`. A name that is not one entry is refused before
        /// the folder is opened.
        convenience init(folder: URL, name: String) throws {
            guard Self.isValidName(name) else { throw POSIXError(.EINVAL) }
            let directory = retryingInterrupts { open(folder.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC) }
            guard directory >= 0 else { throw fileError() }
            try self.init(directory: directory, name: name)
        }

        convenience init(_ url: URL) throws {
            try self.init(folder: url.deletingLastPathComponent(), name: url.lastPathComponent)
        }

        /// One entry of a folder: not empty, not `.` or `..`, and no `/` or NUL,
        /// so every `*at` call names a child of the open folder and nothing else.
        static func isValidName(_ name: String) -> Bool {
            !name.isEmpty && name != "." && name != ".." && !name.utf8.contains(where: { $0 == 0x2F || $0 == 0 })
        }

        deinit { _ = close(directory) }
    }

    static func replace(
        _ url: URL, with data: Data, newFileMode: mode_t, preservesExistingMode: Bool,
        stagingPrefix: String, synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        try replace(Entry(url), with: data, newFileMode: newFileMode, preservesExistingMode: preservesExistingMode,
                    stagingPrefix: stagingPrefix, synchronize: synchronize)
    }

    /// - Parameters:
    ///   - newFileMode: permission bits for the staged file.
    ///   - preservesExistingMode: when true and `url` is already a regular file,
    ///     its permission bits are carried over instead of `newFileMode`.
    static func replace(
        _ entry: Entry, with data: Data, newFileMode: mode_t, preservesExistingMode: Bool,
        stagingPrefix: String, synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        let directory = entry.directory
        let name = entry.name
        var preservedMode: mode_t?
        if preservesExistingMode {
            var existing = stat()
            let result = retryingInterrupts { fstatat(directory, name, &existing, AT_SYMLINK_NOFOLLOW) }
            if result != 0, errno != ENOENT { throw fileError() }
            if result == 0, existing.st_mode & S_IFMT == S_IFREG { preservedMode = existing.st_mode & 0o777 }
        }

        let staged = "\(stagingPrefix)\(UUID().uuidString).tmp"
        let flags = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC
        let mode = preservedMode == nil ? newFileMode : 0o600
        let file = retryingInterrupts { openat(directory, staged, flags, mode) }
        guard file >= 0 else { throw fileError() }
        do {
            // The handle owns the descriptor: it is closed exactly once, either by
            // `close()` below or when the handle is released on an earlier error.
            let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
            try handle.write(contentsOf: data)
            if let preservedMode, retryingInterrupts({ fchmod(file, preservedMode) }) != 0 { throw fileError() }
            try synchronize(handle)
            try handle.close()
            guard renameat(directory, staged, directory, name) == 0 else { throw fileError() }
        } catch {
            _ = unlinkat(directory, staged, 0)
            throw error
        }
    }

    /// Repeats a call that failed only because a signal interrupted it. `close`
    /// is never retried (the descriptor may already be gone), nor is `renameat`,
    /// whose interrupted attempt may already have moved the staged file.
    static func retryingInterrupts(_ call: () -> Int32) -> Int32 {
        var result: Int32
        repeat { result = call() } while result < 0 && errno == EINTR
        return result
    }

    static func fileError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
