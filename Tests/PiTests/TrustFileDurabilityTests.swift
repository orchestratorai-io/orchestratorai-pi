import XCTest
@testable import Pi

final class TrustFileDurabilityTests: XCTestCase {
    private func makeProfile() throws -> (root: URL, trustFile: URL, project: URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        let profile = root.appendingPathComponent("agent", isDirectory: true)
        let project = root.appendingPathComponent("project", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: false)
        return (root, profile.appendingPathComponent("trust.json"), project)
    }

    private func canonical(_ url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path
    }

    func testTrustingAProjectFlushesPrivateJSONAndLeavesNoStagedFiles() throws {
        let (root, trustFile, project) = try makeProfile()
        defer { try? FileManager.default.removeItem(at: root) }
        var flushedBytes: UInt64?

        try PiEnvironment.trustProject(project, trustFile: trustFile, synchronize: { handle in
            flushedBytes = try handle.offset()
            try handle.synchronize()
        })

        let expected = try JSONSerialization.data(withJSONObject: [canonical(project): true],
                                                  options: [.prettyPrinted, .sortedKeys])
        XCTAssertEqual(try Data(contentsOf: trustFile), expected)
        XCTAssertEqual(flushedBytes, UInt64(expected.count))
        let attributes = try FileManager.default.attributesOfItem(atPath: trustFile.path)
        XCTAssertEqual(attributes[.posixPermissions] as? NSNumber, 0o600)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.deletingLastPathComponent().path),
                       ["trust.json"])
        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
    }

    func testFlushFailureKeepsThePreviousTrustBytesAndARetrySucceeds() throws {
        let (root, trustFile, project) = try makeProfile()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: trustFile.deletingLastPathComponent(), withIntermediateDirectories: false)
        let previous = Data("{\n  \"/elsewhere\" : false\n}".utf8)
        try previous.write(to: trustFile)
        var attempted = false

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile, synchronize: { _ in
            attempted = true
            XCTAssertEqual(try Data(contentsOf: trustFile), previous)
            throw POSIXError(.EIO)
        })) { error in
            XCTAssertEqual((error as? POSIXError)?.code, .EIO)
        }

        XCTAssertTrue(attempted)
        XCTAssertEqual(try Data(contentsOf: trustFile), previous)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.deletingLastPathComponent().path),
                       ["trust.json"])
        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))

        try PiEnvironment.trustProject(project, trustFile: trustFile)

        let expected = try JSONSerialization.data(withJSONObject: ["/elsewhere": false, canonical(project): true],
                                                  options: [.prettyPrinted, .sortedKeys])
        XCTAssertEqual(try Data(contentsOf: trustFile), expected)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.deletingLastPathComponent().path),
                       ["trust.json"])
        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
    }

    func testRenameFailureLeavesNoStagedTrustFile() throws {
        let (root, trustFile, project) = try makeProfile()
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: trustFile, withIntermediateDirectories: true)

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile))

        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.deletingLastPathComponent().path),
                       ["trust.json"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: trustFile.path), [])
    }
}
