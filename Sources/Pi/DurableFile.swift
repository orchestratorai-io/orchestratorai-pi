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

        init(_ url: URL) throws {
            let directory = open(url.deletingLastPathComponent().path, O_SEARCH | O_DIRECTORY | O_CLOEXEC)
            guard directory >= 0 else { throw fileError() }
            self.directory = directory
            name = url.lastPathComponent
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
            let result = fstatat(directory, name, &existing, AT_SYMLINK_NOFOLLOW)
            if result != 0, errno != ENOENT { throw fileError() }
            if result == 0, existing.st_mode & S_IFMT == S_IFREG { preservedMode = existing.st_mode & 0o777 }
        }

        let staged = "\(stagingPrefix)\(UUID().uuidString).tmp"
        let flags = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC
        let file = openat(directory, staged, flags, preservedMode == nil ? newFileMode : 0o600)
        guard file >= 0 else { throw fileError() }
        do {
            // The handle owns the descriptor: it is closed exactly once, either by
            // `close()` below or when the handle is released on an earlier error.
            let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
            try handle.write(contentsOf: data)
            if let preservedMode, fchmod(file, preservedMode) != 0 { throw fileError() }
            try synchronize(handle)
            try handle.close()
            guard renameat(directory, staged, directory, name) == 0 else { throw fileError() }
        } catch {
            _ = unlinkat(directory, staged, 0)
            throw error
        }
    }

    static func fileError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
