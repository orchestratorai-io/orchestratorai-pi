import XCTest
@testable import Pi

/// Trusting one folder must never discard the decisions already saved for others.
final class TrustFilePreservationTests: XCTestCase {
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

    private func assertRefusedAndUnchanged(_ contents: Data, file: StaticString = #filePath, line: UInt = #line) throws {
        try contents.write(to: trustFile)
        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile), file: file, line: line) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .invalid(self.trustFile), file: file, line: line)
            XCTAssertFalse(error.localizedDescription.contains("elsewhere"), file: file, line: line)
        }
        XCTAssertEqual(try Data(contentsOf: trustFile), contents, file: file, line: line)
        XCTAssertEqual(try profileEntries(), ["trust.json"], file: file, line: line)
        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: trustFile), file: file, line: line)
    }

    private func savedDecisions() throws -> NSDictionary {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: trustFile)) as? NSDictionary)
    }

    // MARK: Refused: the existing file is kept byte for byte

    func testTruncatedTrustFileIsNotReplaced() throws {
        try assertRefusedAndUnchanged(Data("{\n  \"/elsewhere\" : false,\n  \"/other\" : tr".utf8))
    }

    func testNonObjectTrustFileIsNotReplaced() throws {
        for json in ["[\"/elsewhere\"]", "null", "\"/elsewhere\"", "true", "1"] {
            try assertRefusedAndUnchanged(Data(json.utf8))
        }
    }

    func testNonBooleanDecisionIsNotReplaced() throws {
        // isProjectTrusted rejects such a file, so adding an entry would still leave
        // the folder untrusted while the app reported it as trusted.
        for json in ["{\"/elsewhere\": 1}", "{\"/elsewhere\": \"yes\"}", "{\"/elsewhere\": {}}", "{\"/elsewhere\": [true]}"] {
            try assertRefusedAndUnchanged(Data(json.utf8))
        }
    }

    func testUndecodableTrustFileIsNotReplaced() throws {
        try assertRefusedAndUnchanged(Data([0x7B, 0x22, 0xFF, 0xFE, 0x22, 0x3A, 0x74, 0x72, 0x75, 0x65, 0x7D]))
    }

    func testUnreadableTrustFileIsNotReplaced() throws {
        let previous = Data("{\"/elsewhere\": false}".utf8)
        try previous.write(to: trustFile)
        XCTAssertEqual(chmod(trustFile.path, 0o000), 0)
        try XCTSkipIf(FileManager.default.isReadableFile(atPath: trustFile.path), "running with privileges that bypass file modes")

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile))

        XCTAssertEqual(chmod(trustFile.path, 0o600), 0)
        XCTAssertEqual(try Data(contentsOf: trustFile), previous)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
    }

    // MARK: Accepted boundaries

    func testMissingTrustFileIsCreated() throws {
        try FileManager.default.removeItem(at: trustFile.deletingLastPathComponent())

        try PiEnvironment.trustProject(project, trustFile: trustFile)

        XCTAssertEqual(try savedDecisions(), [canonicalProject: true] as NSDictionary)
        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
    }

    func testEmptyOrBlankTrustFileHoldsNoDecisionsToKeep() throws {
        for contents in ["", " \n\t\r\n"] {
            try Data(contents.utf8).write(to: trustFile)

            try PiEnvironment.trustProject(project, trustFile: trustFile)

            XCTAssertEqual(try savedDecisions(), [canonicalProject: true] as NSDictionary)
            XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
        }
    }

    func testOtherDecisionsIncludingNullAreKeptAndThisFolderIsOverwritten() throws {
        let json = "{\"/elsewhere\": false, \"/cleared\": null, \"/team\": true, \"\(canonicalProject)\": false}"
        try Data(json.utf8).write(to: trustFile)
        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))

        try PiEnvironment.trustProject(project, trustFile: trustFile)

        let expected: NSDictionary = ["/elsewhere": false, "/cleared": NSNull(), "/team": true, canonicalProject: true]
        XCTAssertEqual(try savedDecisions(), expected)
        XCTAssertEqual(try profileEntries(), ["trust.json"])
        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
    }

    func testEmptyObjectTrustFileGainsTheEntry() throws {
        try Data("{}".utf8).write(to: trustFile)

        try PiEnvironment.trustProject(project, trustFile: trustFile)

        XCTAssertEqual(try savedDecisions(), [canonicalProject: true] as NSDictionary)
    }
}
