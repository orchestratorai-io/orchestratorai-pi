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

        if let match = candidates.first(where: {
            fileManager.fileExists(atPath: $0.appendingPathComponent(".pi/settings.json").path)
        }) {
            return match
        }
        return candidates.first ?? URL(fileURLWithPath: fileManager.currentDirectoryPath)
    }

    /// The managed launcher and both locked npm graphs live in the selected workspace.
    /// Only an executable regular file counts: a folder or pipe at the launcher
    /// path passes an execute-permission check but can never run, so it reads as
    /// a missing runtime (with the setup message) instead of a failed launch.
    static func findPiExecutable(projectDirectory: URL) -> String? {
        let launcher = projectDirectory.appendingPathComponent(".pi/runtime/pi").path
        var info = stat()
        guard stat(launcher, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return nil }
        return FileManager.default.isExecutableFile(atPath: launcher) ? launcher : nil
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
        var descriptor: Int32
        repeat {
            descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        } while descriptor < 0 && errno == EINTR
        guard descriptor >= 0 else { return errno == ENOENT ? .missing : .rejected }
        defer { _ = close(descriptor) }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size <= off_t(maxBytes),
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
        inherited: [String: String] = ProcessInfo.processInfo.environment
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
        let fileManager = FileManager.default
        let resolvedPi = URL(fileURLWithPath: piExecutable).resolvingSymlinksInPath().deletingLastPathComponent().path
        let piDir = URL(fileURLWithPath: piExecutable).deletingLastPathComponent().path
        let existing = (env["PATH"] ?? "/usr/bin:/bin").split(separator: ":").map(String.init)
        var entries = [piDir, resolvedPi] + existing + ["/opt/homebrew/bin", "/usr/local/bin"]
        if let versions = try? fileManager.contentsOfDirectory(atPath: "\(fileManager.homeDirectoryForCurrentUser.path)/.nvm/versions/node") {
            entries += versions.sorted(by: >).map { "\(fileManager.homeDirectoryForCurrentUser.path)/.nvm/versions/node/\($0)/bin" }
        }
        var seen = Set<String>()
        env["PATH"] = entries.filter { seen.insert($0).inserted }.joined(separator: ":")
        // Tells the extension (and the delegated agents, which inherit it) that this app is
        // watching, so an attorney gate waits for a decision here. A terminal Pi lacks it and
        // skips the gate instead of waiting 12 hours for a console nobody has open.
        env[consoleEnvironmentKey] = "1"
        return env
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

        var errorDescription: String? {
            switch self {
            case .invalid(let url):
                return "\(Self.displayPath(url)) is not a valid Pi trust file, so it was left unchanged. Repair or remove it, then try again."
            case .unreadable(let url):
                return "\(Self.displayPath(url)) could not be read as a regular Pi trust file of at most \(maximumTrustFileBytes / 1024) KB, so it was left unchanged. Make it a readable file (not a link, folder or pipe), or remove it, then try again."
            }
        }

        /// The home folder is shown as `~` so the message never carries the account's home path.
        private static func displayPath(_ url: URL) -> String {
            (url.path as NSString).abbreviatingWithTildeInPath
        }
    }

    /// The trust file's bytes, nil when it does not exist yet.
    private static func trustFileContents(_ trustFile: URL) throws -> Data? {
        switch readSettingsFile(trustFile, maxBytes: maximumTrustFileBytes) {
        case .missing: return nil
        case .contents(let data): return data
        case .rejected: throw TrustFileError.unreadable(trustFile)
        }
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
    static func trustProject(
        _ projectDirectory: URL, trustFile: URL? = nil,
        synchronize: (FileHandle) throws -> Void = { try $0.synchronize() }
    ) throws {
        let trustFile = trustFile ?? self.trustFile(for: projectDirectory)
        // Every other folder's decision is kept, so a file that cannot be read
        // or is not a trust map is left alone rather than replaced with one entry.
        var decisions: [String: Any] = [:]
        // A linked trust file is refused too, so the rename below never silently
        // replaces a link with a regular file.
        let existing = try trustFileContents(trustFile)
        if let existing, !existing.allSatisfy({ [0x20, 0x09, 0x0A, 0x0D].contains($0) }) {
            decisions = try trustDecisions(in: existing, file: trustFile)
        }
        decisions[canonical(projectDirectory)] = true
        try FileManager.default.createDirectory(at: trustFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONSerialization.data(withJSONObject: decisions, options: [.prettyPrinted, .sortedKeys])
        // Owner-only, flushed, and published with one rename so an interrupted
        // save leaves the previous trust decisions intact.
        try DurableFile.replace(trustFile, with: data, newFileMode: 0o600, preservesExistingMode: false,
                                stagingPrefix: ".trust-", synchronize: synchronize)
    }
}
