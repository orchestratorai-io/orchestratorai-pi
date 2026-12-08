import Foundation
import CoreFoundation

/// Where Pi lives and whether it will load this project's resources.
enum PiEnvironment {
    static func findProjectDirectory() -> URL {
        let fileManager = FileManager.default
        let candidates = [
            ProcessInfo.processInfo.environment["PI_PROJECT_PATH"].map(URL.init(fileURLWithPath:)),
            URL(fileURLWithPath: fileManager.currentDirectoryPath),
            Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
        ].compactMap { $0 }
        return findProjectDirectory(candidates: candidates)
            ?? candidates.first ?? URL(fileURLWithPath: fileManager.currentDirectoryPath)
    }

    /// The first candidate that holds a real `.pi/settings.json`, nil when none does.
    static func findProjectDirectory(candidates: [URL]) -> URL? {
        candidates.first(where: hasProjectSettings)
    }

    /// Whether `directory/.pi/settings.json` is a regular file reached without a link.
    ///
    /// The candidate folder is opened as given (so a link above it, such as
    /// `/var -> /private/var`, still works), but `.pi` is opened inside it and
    /// `settings.json` is checked inside `.pi` without following a link. A linked
    /// `.pi`, a linked `settings.json`, or a folder or pipe named `settings.json`
    /// does not make a folder a Pi project. The file is opened non-blocking, so
    /// a pipe there cannot stall the check.
    static func hasProjectSettings(_ directory: URL) -> Bool {
        let project = DurableFile.retryingInterrupts {
            open(directory.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC)
        }
        guard project >= 0 else { return false }
        defer { _ = close(project) }
        let piFolder = DurableFile.retryingInterrupts {
            openat(project, ".pi", O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard piFolder >= 0 else { return false }
        defer { _ = close(piFolder) }
        let settings = DurableFile.retryingInterrupts {
            openat(piFolder, "settings.json", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard settings >= 0 else { return false }
        defer { _ = close(settings) }
        var info = stat()
        return DurableFile.retryingInterrupts({ fstat(settings, &info) }) == 0
            && info.st_mode & S_IFMT == S_IFREG
    }

    /// The managed launcher and both locked npm graphs live in the selected workspace.
    /// Only an executable regular file counts: a folder or pipe at the launcher
    /// path passes an execute-permission check but can never run, so it reads as
    /// a missing runtime (with the setup message) instead of a failed launch.
    ///
    /// The project folder is opened as the user chose it (so a link above it,
    /// such as `/var -> /private/var`, still works), but `.pi`, `runtime` and
    /// the launcher itself are each opened inside the folder already open
    /// without following a link. The checked-in launcher is a real file, so a
    /// link anywhere inside the workspace's `.pi/runtime` cannot point the
    /// launch at a program outside it.
    static func findPiExecutable(projectDirectory: URL) -> String? {
        let launcherPath = projectDirectory.appendingPathComponent(".pi/runtime/pi").path
        let project = DurableFile.retryingInterrupts {
            open(projectDirectory.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC)
        }
        guard project >= 0 else { return nil }
        defer { _ = close(project) }
        let folderFlags = O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        let piFolder = DurableFile.retryingInterrupts { openat(project, ".pi", folderFlags) }
        guard piFolder >= 0 else { return nil }
        defer { _ = close(piFolder) }
        let runtime = DurableFile.retryingInterrupts { openat(piFolder, "runtime", folderFlags) }
        guard runtime >= 0 else { return nil }
        defer { _ = close(runtime) }
        let launcher = DurableFile.retryingInterrupts {
            openat(runtime, "pi", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard launcher >= 0 else { return nil }
        defer { _ = close(launcher) }
        var opened = stat()
        guard DurableFile.retryingInterrupts({ fstat(launcher, &opened) }) == 0,
              opened.st_mode & S_IFMT == S_IFREG,
              DurableFile.retryingInterrupts({ faccessat(runtime, "pi", X_OK, AT_SYMLINK_NOFOLLOW) }) == 0 else {
            return nil
        }
        // The execute check names the entry again, so it must still be the file opened above.
        var named = stat()
        guard DurableFile.retryingInterrupts({ fstatat(runtime, "pi", &named, AT_SYMLINK_NOFOLLOW) }) == 0,
              named.st_dev == opened.st_dev, named.st_ino == opened.st_ino else { return nil }
        return launcherPath
    }

    static let runtimeSetupMessage =
        "Run .pi/runtime/install in this workspace with Node 22.19.0 or newer to install Pi CLI 1.7.0."
    static let runtimePreflightExit: Int32 = 78

    /// Read the project’s gitignored settings for Finder-launched processes.
    /// A link, folder, pipe, unreadable file or one over `maximumDotEnvBytes` is
    /// skipped, so a stray `.env` can never stall or exhaust launch.
    static func dotEnv(projectDirectory: URL) -> [String: String] {
        guard case .contents(let bytes) = readSettingsFile(
            projectDirectory.appendingPathComponent(".env"), maxBytes: maximumDotEnvBytes
        ) else { return [:] }
        if let text = String(data: bytes, encoding: .utf8) {
            return parseDotEnv(text)
        }
        // A partial write can leave an undecodable final line. Only parse the
        // completed lines if that entire prefix still decodes as UTF-8.
        guard let lineEnd = bytes.lastIndex(where: { $0 == 0x0A || $0 == 0x0D }),
              let completeLines = String(data: bytes[...lineEnd], encoding: .utf8) else { return [:] }
        return parseDotEnv(completeLines)
    }

    static let maximumDotEnvBytes = 256 * 1024
    static let maximumTrustFileBytes = 512 * 1024

    enum SettingsFileRead: Equatable {
        case missing
        case contents(Data)
        /// Present but not a readable regular file within the byte cap.
        case rejected
    }

    /// Reads a small settings file without following a final symlink or waiting
    /// on a pipe or device: only a regular file of at most `maxBytes` is read.
    static func readSettingsFile(_ url: URL, maxBytes: Int) -> SettingsFileRead {
        readSettingsFile(maxBytes: maxBytes) { open(url.path, $0) }
    }

    /// The same read for `entry.name` inside the folder `entry` already holds open.
    static func readSettingsFile(_ entry: DurableFile.Entry, maxBytes: Int) -> SettingsFileRead {
        readSettingsFile(maxBytes: maxBytes) { openat(entry.directory, entry.name, $0) }
    }

    private static func readSettingsFile(maxBytes: Int, opening: (Int32) -> Int32) -> SettingsFileRead {
        var descriptor: Int32
        repeat {
            descriptor = opening(O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        } while descriptor < 0 && errno == EINTR
        guard descriptor >= 0 else { return errno == ENOENT ? .missing : .rejected }
        defer { _ = close(descriptor) }
        var info = stat()
        guard DurableFile.retryingInterrupts({ fstat(descriptor, &info) }) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size <= off_t(maxBytes),
              let (data, truncated) = SourcePreview.readPrefix(descriptor: descriptor, maxBytes: maxBytes), !truncated
        else { return .rejected }
        return .contents(data)
    }

    /// `KEY=VALUE` lines as a shell would read them: an optional leading `export`,
    /// a value in matching single or double quotes taken as written (anything after
    /// the closing quote, such as a comment, dropped), and on an unquoted value a
    /// `#` that starts the value or follows whitespace begins a comment. A `#` inside
    /// a word (`abc#def`) stays, as it does in a shell.
    static func parseDotEnv(_ text: String) -> [String: String] {
        var out: [String: String] = [:]
        for raw in text.components(separatedBy: .newlines) {
            var line = raw.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty, !line.hasPrefix("#") else { continue }
            if line.hasPrefix("export "), let rest = line.split(separator: " ", maxSplits: 1).last {
                line = String(rest).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("export\t"), let rest = line.split(separator: "\t", maxSplits: 1).last {
                line = String(rest).trimmingCharacters(in: .whitespaces)
            }
            guard let eq = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<eq]).trimmingCharacters(in: .whitespaces)
            let value = unquotedValue(String(line[line.index(after: eq)...]).trimmingCharacters(in: .whitespaces))
            if !key.isEmpty, !key.contains(where: \.isWhitespace) { out[key] = value }
        }
        return out
    }

    private static func unquotedValue(_ value: String) -> String {
        if let quote = value.first, quote == "\"" || quote == "'" {
            let body = value.dropFirst()
            if let close = body.firstIndex(of: quote) { return String(body[..<close]) }
            return value   // no closing quote: keep it as written
        }
        var previous: Character = " "
        for index in value.indices {
            if value[index] == "#", previous.isWhitespace {
                return String(value[..<index]).trimmingCharacters(in: .whitespaces)
            }
            previous = value[index]
        }
        return value
    }

    /// Same name as `CONSOLE_ENV` in `.pi/extensions/orchestrator/gate.ts`.
    static let consoleEnvironmentKey = "ORCHESTRATORAI_CONSOLE"

    static func processEnvironment(
        piExecutable: String,
        projectDirectory: URL? = nil,
        inherited: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> [String: String] {
        var env = inherited
        if let projectDirectory {
            let settings = dotEnv(projectDirectory: projectDirectory)
            let connectionKeys = ["DECISION_BASE_URL", "DECISION_API_KEY"]
            var keys = ["DECISION_MODEL", "DECISION_TIMEOUT_MS", "DECISION_RUBRIC_DIR", "ORCHESTRATORAI_FOLLOW_UP_ENDPOINTS"]
            // Keep the endpoint and its credential together when choosing a configuration source.
            if !connectionKeys.contains(where: { inherited[$0] != nil }) {
                keys += connectionKeys
            }
            for key in keys where env[key] == nil {
                env[key] = settings[key]
            }
        }
        // Only the launcher's own folder goes first. `findPiExecutable` accepts
        // only a regular file there, so the launcher is never resolved through a
        // link: a link swapped in after that check cannot put a folder outside
        // the workspace ahead of the system PATH.
        let piDir = URL(fileURLWithPath: piExecutable).deletingLastPathComponent().path
        let existing = (env["PATH"] ?? "/usr/bin:/bin")
            .split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        let entries = [piDir] + existing + ["/opt/homebrew/bin", "/usr/local/bin"]
            + nvmNodeBinDirectories(homeDirectory: homeDirectory)
        env["PATH"] = safePathEntries(entries).joined(separator: ":")
        // Tells the extension (and the delegated agents, which inherit it) that this app is
        // watching, so an attorney gate waits for a decision here. A terminal Pi lacks it and
        // skips the gate instead of waiting 12 hours for a console nobody has open.
        env[consoleEnvironmentKey] = "1"
        return env
    }

    /// `entries` with every unsafe one dropped and repeats removed, first one kept.
    ///
    /// An empty entry or one not starting with `/` (`.`, `bin`, `./bin`) is looked
    /// up from the child's working directory, which is the workspace, so a program
    /// planted there could shadow `node` or `git`. A `..` component, a `:` (which
    /// would split into more entries), or a NUL, CR or LF is dropped as well.
    static func safePathEntries(_ entries: [String]) -> [String] {
        var seen = Set<String>()
        return entries.filter { isSafePathEntry($0) && seen.insert($0).inserted }
    }

    /// Checked byte by byte: Swift reads `"\r\n"` as one character, so a
    /// character test for `"\r"` or `"\n"` alone would miss that pair.
    static func isSafePathEntry(_ entry: String) -> Bool {
        entry.hasPrefix("/")
            && !entry.utf8.contains(where: { [0x3A, 0x00, 0x0D, 0x0A].contains($0) })
            && !entry.split(separator: "/", omittingEmptySubsequences: true).contains("..")
    }

    /// Most nvm version folders looked at; a larger `node` folder is read only this far.
    static let maxNVMVersionEntries = 512

    /// The `bin` folders of nvm's installed Node versions, newest first by
    /// numeric `(major, minor, patch)`. The home folder is opened as the user
    /// set it up (so `/var -> /private/var` still works); `.nvm`, `versions`,
    /// `node`, each version folder and its `bin` are opened without following
    /// a link and must be real folders. Only names of the exact form
    /// `v<major>.<minor>.<patch>` (ASCII digits) count, so no name can carry a
    /// `:` or `/` into `PATH`. Any problem drops that entry, or all of them.
    static func nvmNodeBinDirectories(
        homeDirectory: URL, maxEntries: Int = maxNVMVersionEntries
    ) -> [String] {
        let homePath = homeDirectory.standardizedFileURL.path
        guard homePath.hasPrefix("/"), !homePath.contains(":") else { return [] }
        let home = DurableFile.retryingInterrupts { open(homePath, O_SEARCH | O_DIRECTORY | O_CLOEXEC) }
        guard home >= 0 else { return [] }
        defer { _ = close(home) }
        let searchFlags = O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        var folder = home
        var opened: [Int32] = []
        defer { opened.forEach { _ = close($0) } }
        for name in [".nvm", "versions"] {
            let next = DurableFile.retryingInterrupts { openat(folder, name, searchFlags) }
            guard next >= 0, isDirectory(next) else {
                if next >= 0 { _ = close(next) }
                return []
            }
            opened.append(next)
            folder = next
        }
        let listing = DurableFile.retryingInterrupts {
            openat(folder, "node", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard listing >= 0 else { return [] }
        guard isDirectory(listing), let stream = fdopendir(listing) else {
            _ = close(listing)
            return []
        }
        // `fdopendir` owns `listing` from here; `closedir` closes it.
        defer { closedir(stream) }
        let node = dirfd(stream)
        var versions: [(version: (Int, Int, Int), name: String)] = []
        var records = 0
        while records < max(0, maxEntries) {
            guard let entry = readdir(stream) else { break }
            records += 1
            guard case .name(let name) = DirectoryEntryName(record: UnsafeRawPointer(entry)) else { continue }
            guard let version = nvmVersion(name),
                  hasRealBinFolder(node, version: name, flags: searchFlags) else { continue }
            versions.append((version, name))
        }
        return versions
            .sorted { $0.version != $1.version ? $0.version > $1.version : $0.name < $1.name }
            .map { "\(homePath)/.nvm/versions/node/\($0.name)/bin" }
    }

    /// `(major, minor, patch)` for a name of exactly `v<digits>.<digits>.<digits>`, else nil.
    static func nvmVersion(_ name: String) -> (Int, Int, Int)? {
        let bytes = Array(name.utf8)
        guard bytes.first == UInt8(ascii: "v") else { return nil }
        let parts = bytes.dropFirst().split(separator: UInt8(ascii: "."), omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var numbers: [Int] = []
        for part in parts {
            guard (1...9).contains(part.count),
                  part.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }),
                  let number = Int(String(decoding: part, as: UTF8.self)) else { return nil }
            numbers.append(number)
        }
        return (numbers[0], numbers[1], numbers[2])
    }

    private static func hasRealBinFolder(_ node: Int32, version: String, flags: Int32) -> Bool {
        let folder = DurableFile.retryingInterrupts { openat(node, version, flags) }
        guard folder >= 0 else { return false }
        defer { _ = close(folder) }
        guard isDirectory(folder) else { return false }
        let bin = DurableFile.retryingInterrupts { openat(folder, "bin", flags) }
        guard bin >= 0 else { return false }
        defer { _ = close(bin) }
        return isDirectory(bin)
    }

    private static func isDirectory(_ descriptor: Int32) -> Bool {
        var info = stat()
        return fstat(descriptor, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
    }

    // MARK: Project trust

    static func trustFile(for projectDirectory: URL) -> URL {
        let agentDirectory: URL
        if let configured = ProcessInfo.processInfo.environment["PI_CODING_AGENT_DIR"], !configured.isEmpty {
            let path = (configured as NSString).expandingTildeInPath
            agentDirectory = path.hasPrefix("/")
                ? URL(fileURLWithPath: path, isDirectory: true)
                : projectDirectory.appendingPathComponent(path, isDirectory: true)
        } else {
            agentDirectory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".pi/agent")
        }
        return agentDirectory.standardizedFileURL.appendingPathComponent("trust.json")
    }

    private static func canonical(_ url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path
    }

    enum TrustFileError: LocalizedError, Equatable {
        case invalid(URL)
        /// A link, folder, pipe, unreadable file, or one over `maximumTrustFileBytes`.
        case unreadable(URL)
        /// The trust folder, or a folder made for it, is a link or not a folder.
        case unsafeFolder

        var errorDescription: String? {
            switch self {
            case .invalid(let url):
                return "\(Self.displayPath(url)) is not a valid Pi trust file, so it was left unchanged. Repair or remove it, then try again."
            case .unreadable(let url):
                return "\(Self.displayPath(url)) could not be read as a regular Pi trust file of at most \(maximumTrustFileBytes / 1024) KB, so it was left unchanged. Make it a readable file (not a link, folder or pipe), or remove it, then try again."
            case .unsafeFolder:
                return "The Pi trust folder is a link or not a folder, so the trust decision was not saved. Make it a real folder, then try again."
            }
        }

        /// The home folder is shown as `~` so the message never carries the account's home path.
        private static func displayPath(_ url: URL) -> String {
            (url.path as NSString).abbreviatingWithTildeInPath
        }
    }

    /// The trust file's bytes for a read-only check, nil when the trust folder or
    /// the file does not exist. Nothing is made: the folder above the trust folder
    /// is opened as the user set it up (so `/var -> /private/var` still works), the
    /// trust folder itself is opened without following a link, and `trust.json`
    /// is read through that one open folder. A linked or non-folder trust folder
    /// throws, so the caller fails closed instead of trusting a redirected file.
    private static func trustFileContents(_ trustFile: URL) throws -> Data? {
        let path = trustFile.path as NSString
        let folderPath = path.deletingLastPathComponent
        let folderName = (folderPath as NSString).lastPathComponent
        let parentPath = (folderPath as NSString).deletingLastPathComponent
        guard folderPath.hasPrefix("/"), parentPath != folderPath,
              DurableFile.Entry.isValidName(folderName), DurableFile.Entry.isValidName(path.lastPathComponent) else {
            throw TrustFileError.unsafeFolder
        }
        let parent = DurableFile.retryingInterrupts { open(parentPath, O_RDONLY | O_DIRECTORY | O_CLOEXEC) }
        guard parent >= 0 else {
            if errno == ENOENT { return nil }
            throw unsafeFolderError()
        }
        defer { _ = close(parent) }
        let folder = DurableFile.retryingInterrupts {
            openat(parent, folderName, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        }
        guard folder >= 0 else {
            if errno == ENOENT { return nil }
            throw unsafeFolderError()
        }
        let entry = try DurableFile.Entry(directory: folder, name: path.lastPathComponent)
        return try trustFileContents(readSettingsFile(entry, maxBytes: maximumTrustFileBytes), trustFile)
    }

    private static func trustFileContents(_ read: SettingsFileRead, _ trustFile: URL) throws -> Data? {
        switch read {
        case .missing: return nil
        case .contents(let data): return data
        case .rejected: throw TrustFileError.unreadable(trustFile)
        }
    }

    /// Opens `folderPath`, making any missing folder with one non-recursive
    /// `mkdirat` inside its already-open parent. The folder itself, and every
    /// folder made for it, is opened without following a link, so a link there
    /// (even a dangling one) is refused instead of redirecting the trust file.
    /// An existing folder above it is opened as the user set it up, so system
    /// links such as `/var -> /private/var` still work.
    private static func openTrustFolder(_ folderPath: String, isTrustFolder: Bool = true) throws -> Int32 {
        let name = (folderPath as NSString).lastPathComponent
        let parentPath = (folderPath as NSString).deletingLastPathComponent
        guard folderPath.hasPrefix("/"), DurableFile.Entry.isValidName(name), parentPath != folderPath else {
            throw TrustFileError.unsafeFolder
        }
        if !isTrustFolder {
            let existing = DurableFile.retryingInterrupts { open(folderPath, O_SEARCH | O_DIRECTORY | O_CLOEXEC) }
            if existing >= 0 { return existing }
            guard errno == ENOENT else { throw unsafeFolderError() }
        }
        let parent = try openTrustFolder(parentPath, isTrustFolder: false)
        defer { _ = close(parent) }
        let flags = O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        var folder = DurableFile.retryingInterrupts { openat(parent, name, flags) }
        if folder < 0, errno == ENOENT {
            guard mkdirat(parent, name, 0o755) == 0 || errno == EEXIST else { throw DurableFile.fileError() }
            folder = DurableFile.retryingInterrupts { openat(parent, name, flags) }
        }
        guard folder >= 0 else { throw unsafeFolderError() }
        return folder
    }

    /// A link, a file, or a dangling link where a folder belongs is reported
    /// without its path; any other failure keeps its system error.
    private static func unsafeFolderError() -> Error {
        [ELOOP, ENOTDIR, ENOENT].contains(errno) ? TrustFileError.unsafeFolder : DurableFile.fileError()
    }

    /// The decisions in a trust file: a JSON object whose values are booleans or null.
    private static func trustDecisions(in data: Data, file: URL) throws -> [String: Any] {
        let invalid = TrustFileError.invalid(file)
        guard let decisions = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { throw invalid }
        for value in decisions.values where !(value is NSNull) {
            guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { throw invalid }
        }
        return decisions
    }

    /// Delegated agents are spawned by pi-agents without `--approve`, so the
    /// project must be trusted persistently in the Pi profile's `trust.json` or the
    /// children will not load project skills, profiles, or the gate tool.
    static func isProjectTrusted(_ projectDirectory: URL, trustFile: URL? = nil) -> Bool {
        let trustFile = trustFile ?? self.trustFile(for: projectDirectory)
        guard let data = try? trustFileContents(trustFile),
              let decisions = try? trustDecisions(in: data, file: trustFile) else { return false }
        var dir = canonical(projectDirectory)
        while true {
            if let decision = decisions[dir] as? Bool { return decision }
            let parent = (dir as NSString).deletingLastPathComponent
            if parent == dir || parent.isEmpty { return false }
            dir = parent
        }
    }

    /// Same file and shape pi's own `/trust` command writes: `{ "<canonical dir>": true }`.
    ///
    /// The trust folder is opened once and both the read of `trust.json` and its
    /// replacement go through that open folder, so moving or relinking the folder
    /// in between cannot make the write land beside a file that was never read.
    static func trustProject(
        _ projectDirectory: URL, trustFile: URL? = nil,
        afterReading: () throws -> Void = {},
        synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        let trustFile = trustFile ?? self.trustFile(for: projectDirectory)
        let path = trustFile.path as NSString
        let folder = try openTrustFolder(path.deletingLastPathComponent)
        let entry = try DurableFile.Entry(directory: folder, name: path.lastPathComponent)
        // Every other folder's decision is kept, so a file that cannot be read
        // or is not a trust map is left alone rather than replaced with one entry.
        var decisions: [String: Any] = [:]
        // A linked trust file is refused too, so the rename below never silently
        // replaces a link with a regular file.
        let existing = try trustFileContents(readSettingsFile(entry, maxBytes: maximumTrustFileBytes), trustFile)
        if let existing, !existing.allSatisfy({ [0x20, 0x09, 0x0A, 0x0D].contains($0) }) {
            decisions = try trustDecisions(in: existing, file: trustFile)
        }
        try afterReading()
        decisions[canonical(projectDirectory)] = true
        let data = try JSONSerialization.data(withJSONObject: decisions, options: [.prettyPrinted, .sortedKeys])
        // Owner-only, flushed, and published with one rename so an interrupted
        // save leaves the previous trust decisions intact.
        try DurableFile.replace(entry, with: data, newFileMode: 0o600, preservesExistingMode: false,
                                stagingPrefix: ".trust-", synchronize: synchronize)
    }
}
