import XCTest
@testable import Pi

/// `trust.json` and `.env` are read only as small regular files: a pipe never
/// stalls the app, a link or folder or oversized file is refused, and a refused
/// trust file is never rewritten. Errors never carry the account's home path.
final class BoundedSettingsReadTests: XCTestCase {
    private var root: URL!
    private var trustFile: URL!
    private var project: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let profile = root.appendingPathComponent("agent", isDirectory: true)
        project = root.appendingPathComponent("project", isDirectory: true)
        try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: false)
        trustFile = profile.appendingPathComponent("trust.json")
    }

    override func tearDownWithError() throws {
        if let trustFile { _ = chmod(trustFile.path, 0o600) }
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var canonicalProject: String { project.standardizedFileURL.resolvingSymlinksInPath().path }

    private func profileEntries() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: trustFile.deletingLastPathComponent().path).sorted()
    }

    private func fileType(_ url: URL) -> mode_t {
        var info = stat()
        return lstat(url.path, &info) == 0 ? info.st_mode & S_IFMT : 0
    }

    /// Runs `work` off the main thread. If it is still blocked on `fifo` after a
    /// few seconds, a writer is opened and closed to release it, and the test fails.
    private func withoutBlocking<T>(on fifo: URL, file: StaticString = #filePath, line: UInt = #line,
                                    _ work: @escaping () -> T) -> T? {
        let done = expectation(description: "returned without waiting for a writer")
        var result: T?
        DispatchQueue.global().async {
            result = work()
            done.fulfill()
        }
        if XCTWaiter().wait(for: [done], timeout: 3) != .completed {
            XCTFail("blocked waiting on a pipe", file: file, line: line)
            let writer = open(fifo.path, O_WRONLY | O_NONBLOCK)
            if writer >= 0 { close(writer) }
            _ = XCTWaiter().wait(for: [done], timeout: 5)
        }
        return result
    }

    private func assertRefusedUnreadable(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile), file: file, line: line) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .unreadable(self.trustFile), file: file, line: line)
            XCTAssertFalse(error is CocoaError, file: file, line: line)
        }
        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: trustFile), file: file, line: line)
    }

    /// A valid trust map that trusts this project, padded with whitespace to `size` bytes.
    private func trustingMap(size: Int) -> Data {
        let json = Data("{\"/elsewhere\": false, \"\(canonicalProject)\": true}".utf8)
        return json + Data(repeating: 0x20, count: size - json.count)
    }

    // MARK: trust.json

    func testTrustFilePipeNeverBlocksAndIsLeftAlone() throws {
        XCTAssertEqual(mkfifo(trustFile.path, 0o600), 0)

        let trusted = withoutBlocking(on: trustFile) { PiEnvironment.isProjectTrusted(self.project, trustFile: self.trustFile) }
        XCTAssertEqual(trusted, false)
        let thrown = withoutBlocking(on: trustFile) { () -> Error? in
            do { try PiEnvironment.trustProject(self.project, trustFile: self.trustFile); return nil } catch { return error }
        }
        XCTAssertEqual(thrown.flatMap { $0 } as? PiEnvironment.TrustFileError, .unreadable(trustFile))

        XCTAssertEqual(fileType(trustFile), S_IFIFO)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    func testOversizedTrustFileIsRefusedAndUnchanged() throws {
        let oversized = trustingMap(size: PiEnvironment.maximumTrustFileBytes + 1)
        try oversized.write(to: trustFile)

        assertRefusedUnreadable()

        XCTAssertEqual(try Data(contentsOf: trustFile), oversized)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    func testTrustFileAtTheCapIsStillRead() throws {
        try trustingMap(size: PiEnvironment.maximumTrustFileBytes).write(to: trustFile)

        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
        try PiEnvironment.trustProject(project, trustFile: trustFile)

        let saved = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: trustFile)) as? NSDictionary)
        XCTAssertEqual(saved, ["/elsewhere": false, canonicalProject: true] as NSDictionary)
    }

    func testLinkedTrustFileIsRefusedAndTheLinkKept() throws {
        let target = root.appendingPathComponent("elsewhere-trust.json")
        let contents = trustingMap(size: 200)
        try contents.write(to: target)
        try FileManager.default.createSymbolicLink(at: trustFile, withDestinationURL: target)

        assertRefusedUnreadable()

        XCTAssertEqual(fileType(trustFile), S_IFLNK)
        XCTAssertEqual(try FileManager.default.destinationOfSymbolicLink(atPath: trustFile.path), target.path)
        XCTAssertEqual(try Data(contentsOf: target), contents)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    func testUnreadableTrustFileThrowsTheTrustError() throws {
        let previous = Data("{\"/elsewhere\": false}".utf8)
        try previous.write(to: trustFile)
        XCTAssertEqual(chmod(trustFile.path, 0o000), 0)
        try XCTSkipIf(FileManager.default.isReadableFile(atPath: trustFile.path), "running with privileges that bypass file modes")

        assertRefusedUnreadable()

        XCTAssertEqual(chmod(trustFile.path, 0o600), 0)
        XCTAssertEqual(try Data(contentsOf: trustFile), previous)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    func testFolderAtTrustFileThrowsTheTrustError() throws {
        try FileManager.default.createDirectory(at: trustFile, withIntermediateDirectories: false)

        assertRefusedUnreadable()

        XCTAssertEqual(fileType(trustFile), S_IFDIR)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.path), [])
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    func testTrustErrorsShowTheHomeFolderAsTilde() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let file = home.appendingPathComponent(".pi/agent/trust.json")
        for error in [PiEnvironment.TrustFileError.invalid(file), .unreadable(file)] {
            let message = error.localizedDescription
            XCTAssertTrue(message.hasPrefix("~/.pi/agent/trust.json "), message)
            XCTAssertFalse(message.contains(home.path), message)
        }
    }

    // MARK: .env

    private var dotEnvFile: URL { project.appendingPathComponent(".env") }

    func testDotEnvPipeNeverBlocks() throws {
        XCTAssertEqual(mkfifo(dotEnvFile.path, 0o600), 0)

        let settings = withoutBlocking(on: dotEnvFile) { PiEnvironment.dotEnv(projectDirectory: self.project) }
        XCTAssertEqual(settings, [:])
        let env = withoutBlocking(on: dotEnvFile) {
            PiEnvironment.processEnvironment(piExecutable: "pi", projectDirectory: self.project, inherited: [:])
        }
        XCTAssertNil(env?["DECISION_MODEL"])
        XCTAssertEqual(fileType(dotEnvFile), S_IFIFO)
    }

    func testOversizedDotEnvIsSkipped() throws {
        let line = Data("DECISION_MODEL=review-model\n".utf8)
        try (line + Data(repeating: 0x0A, count: PiEnvironment.maximumDotEnvBytes + 1 - line.count)).write(to: dotEnvFile)

        XCTAssertEqual(PiEnvironment.dotEnv(projectDirectory: project), [:])
    }

    func testDotEnvAtTheCapIsStillRead() throws {
        let line = Data("DECISION_MODEL=review-model\n".utf8)
        try (line + Data(repeating: 0x0A, count: PiEnvironment.maximumDotEnvBytes - line.count)).write(to: dotEnvFile)

        XCTAssertEqual(PiEnvironment.dotEnv(projectDirectory: project), ["DECISION_MODEL": "review-model"])
    }

    func testLinkedOrFolderDotEnvIsSkipped() throws {
        let target = root.appendingPathComponent("outside.env")
        try Data("DECISION_MODEL=outside-model\n".utf8).write(to: target)
        try FileManager.default.createSymbolicLink(at: dotEnvFile, withDestinationURL: target)
        XCTAssertEqual(PiEnvironment.dotEnv(projectDirectory: project), [:])

        try FileManager.default.removeItem(at: dotEnvFile)
        try FileManager.default.createDirectory(at: dotEnvFile, withIntermediateDirectories: false)
        XCTAssertEqual(PiEnvironment.dotEnv(projectDirectory: project), [:])
    }

    func testRegularDotEnvIsReadAsBefore() throws {
        try Data("export DECISION_MODEL=\"review-model\"\nDECISION_TIMEOUT_MS=2500 # ms\n".utf8).write(to: dotEnvFile)

        XCTAssertEqual(PiEnvironment.dotEnv(projectDirectory: project),
                       ["DECISION_MODEL": "review-model", "DECISION_TIMEOUT_MS": "2500"])
    }
}
