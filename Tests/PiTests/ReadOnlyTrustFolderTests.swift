import Darwin
import XCTest
@testable import Pi

/// `isProjectTrusted` opens the trust folder read-only without following a link
/// at the folder itself, never makes a missing folder, and reads `trust.json`
/// through that one open folder. Folders above it are opened as set up, so
/// system links such as `/var -> /private/var` still work.
final class ReadOnlyTrustFolderTests: XCTestCase {
    private var root: URL!
    private var project: URL!

    override func setUpWithError() throws {
        // The temporary folder sits under `/var`, itself a link on macOS, so every
        // test here also checks that a link above the trust folder is followed.
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        project = root.appendingPathComponent("project", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: false)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var canonicalProject: String { project.standardizedFileURL.resolvingSymlinksInPath().path }

    private func trustingProject() throws -> Data {
        try JSONSerialization.data(withJSONObject: [canonicalProject: true])
    }

    private func fileType(_ url: URL) -> mode_t {
        var info = stat()
        return lstat(url.path, &info) == 0 ? info.st_mode & S_IFMT : 0
    }

    func testTrustFileInARealFolderIsTrusted() throws {
        let agent = root.appendingPathComponent("agent", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)
        try trustingProject().write(to: agent.appendingPathComponent("trust.json"))

        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
    }

    func testLinkAboveTheTrustFolderIsFollowed() throws {
        let real = root.appendingPathComponent("real-profile", isDirectory: true)
        let agent = real.appendingPathComponent("agent", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: true)
        try trustingProject().write(to: agent.appendingPathComponent("trust.json"))
        let profile = root.appendingPathComponent("profile")
        try FileManager.default.createSymbolicLink(at: profile, withDestinationURL: real)

        XCTAssertTrue(PiEnvironment.isProjectTrusted(
            project, trustFile: profile.appendingPathComponent("agent/trust.json")))
    }

    func testLinkedTrustFolderIsNotTrustedEvenWhenItsTargetTrustsTheProject() throws {
        let outside = root.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: false)
        try trustingProject().write(to: outside.appendingPathComponent("trust.json"))
        let agent = root.appendingPathComponent("agent")
        try FileManager.default.createSymbolicLink(at: agent, withDestinationURL: outside)

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
        XCTAssertEqual(fileType(agent), S_IFLNK)
    }

    func testDanglingLinkAtTheTrustFolderIsNotTrustedAndNothingIsMade() throws {
        let missing = root.appendingPathComponent("nowhere", isDirectory: true)
        let agent = root.appendingPathComponent("agent")
        try FileManager.default.createSymbolicLink(at: agent, withDestinationURL: missing)

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
        XCTAssertEqual(fileType(missing), 0)
    }

    func testTrustFolderThatIsAFileIsNotTrusted() throws {
        let agent = root.appendingPathComponent("agent")
        try Data("not a folder".utf8).write(to: agent)

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
        XCTAssertEqual(try Data(contentsOf: agent), Data("not a folder".utf8))
    }

    func testMissingTrustFoldersAreNotTrustedAndNotMade() throws {
        let trustFile = root.appendingPathComponent("home/.pi/agent/trust.json")

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
        XCTAssertEqual(fileType(root.appendingPathComponent("home")), 0)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path).sorted(), ["project"])
    }

    func testMissingTrustFileInARealFolderIsNotTrustedAndNotMade() throws {
        let agent = root.appendingPathComponent("agent", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: agent.path), [])
    }

    func testLinkedTrustFileInARealFolderIsNotTrusted() throws {
        let agent = root.appendingPathComponent("agent", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)
        let outside = root.appendingPathComponent("outside.json")
        try trustingProject().write(to: outside)
        try FileManager.default.createSymbolicLink(at: agent.appendingPathComponent("trust.json"),
                                                   withDestinationURL: outside)

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
    }

    func testCorruptTrustFileIsNotTrusted() throws {
        let agent = root.appendingPathComponent("agent", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)
        try Data("{\"\(canonicalProject)\": true".utf8).write(to: agent.appendingPathComponent("trust.json"))

        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: agent.appendingPathComponent("trust.json")))
    }

    func testRelativeTrustFilePathIsNotTrusted() throws {
        XCTAssertFalse(PiEnvironment.isProjectTrusted(project, trustFile: URL(fileURLWithPath: "trust.json", relativeTo: nil)))
    }
}
