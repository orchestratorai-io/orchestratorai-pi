import Foundation
import Darwin

/// Checks a workflow's demo sample inside the project without following any
/// link below the project folder. The project folder is opened as the user set
/// it up (so a system link such as `/var -> /private/var` above it still
/// works); every folder of the sample path is then opened inside the one
/// already held with `O_NOFOLLOW`, and the sample itself is opened with
/// `O_NOFOLLOW | O_NONBLOCK` and checked with `fstat`. Only a regular file or
/// a real folder counts: a link, pipe, socket or device is refused without
/// waiting on it, and every descriptor is closed before returning.
enum LaunchSampleProbe {
    enum Kind: Equatable {
        case file
        case folder
    }

    /// What `relativePath` is inside `projectDirectory`, or nil when the path
    /// is not a valid sample path, is missing, or is anything but a regular
    /// file or real folder reached without a link.
    static func kind(of relativePath: String, in projectDirectory: URL) -> Kind? {
        guard WorkflowLaunchSpec.isValidSamplePath(relativePath) else { return nil }
        let names = relativePath.split(separator: "/").map(String.init)
        guard let leaf = names.last else { return nil }

        var folder = DurableFile.retryingInterrupts { open(projectDirectory.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC) }
        guard folder >= 0 else { return nil }
        defer { _ = close(folder) }
        for name in names.dropLast() {
            let parent = folder
            let child = DurableFile.retryingInterrupts {
                openat(parent, name, O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            }
            guard child >= 0 else { return nil }
            _ = close(parent)
            folder = child
        }

        let parent = folder
        let item = DurableFile.retryingInterrupts {
            openat(parent, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard item >= 0 else { return nil }
        defer { _ = close(item) }
        var info = stat()
        guard DurableFile.retryingInterrupts({ fstat(item, &info) }) == 0 else { return nil }
        switch info.st_mode & S_IFMT {
        case S_IFREG: return .file
        case S_IFDIR: return .folder
        default: return nil
        }
    }
}
