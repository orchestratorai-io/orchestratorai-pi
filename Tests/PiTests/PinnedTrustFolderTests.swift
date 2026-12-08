import Darwin
import XCTest
@testable import Pi

/// The trust folder is opened once, without following a link at the folder
/// itself, and `trust.json` is both read and replaced through that one open
/// folder. `DurableFile.Entry` refuses a name that is not a single entry.
final class PinnedTrustFolderTests: XCTestCase {
    private var root: URL!
    private var project: URL!

    override func setUpWithError() throws {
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

    private func fileType(_ url: URL) -> mode_t {
        var info = stat()
        return lstat(url.path, &info) == 0 ? info.st_mode & S_IFMT : 0
    }

    private func entries(_ url: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: url.path).sorted()
    }

    // MARK: DurableFile.Entry names

    func testEntryRefusesNamesThatAreNotOneEntry() throws {
        for name in ["", ".", "..", "a/b", "/", "trust.json/", "a\0b"] {
            XCTAssertThrowsError(try DurableFile.Entry(folder: root, name: name), "name \(name.debugDescription)") { error in
                XCTAssertEqual((error as? POSIXError)?.code, .EINVAL)
            }
            XCTAssertFalse(DurableFile.Entry.isValidName(name))
        }
        XCTAssertTrue(DurableFile.Entry.isValidName("trust.json"))
        XCTAssertTrue(DurableFile.Entry.isValidName(".trust.json"))
        XCTAssertTrue(DurableFile.Entry.isValidName("..."))
    }

    func testRefusedEntryNameWritesNothing() throws {
        let before = try entries(root)
        for name in ["", ".", "..", "a/b"] {
            XCTAssertThrowsError(try {
                let entry = try DurableFile.Entry(folder: root, name: name)
                try DurableFile.replace(entry, with: Data("x".utf8), newFileMode: 0o600,
                                        preservesExistingMode: false, stagingPrefix: ".t-")
            }())
        }
        XCTAssertEqual(try entries(root), before)
    }

    func testEntryWritesAValidNameInTheOpenedFolder() throws {
        let entry = try DurableFile.Entry(folder: root, name: "note.txt")
        try DurableFile.replace(entry, with: Data("hello".utf8), newFileMode: 0o600,
                                preservesExistingMode: false, stagingPrefix: ".t-")
        XCTAssertEqual(try Data(contentsOf: root.appendingPathComponent("note.txt")), Data("hello".utf8))
    }

    // MARK: Trust folder

    func testLinkedTrustFolderIsRefusedAndTheLinkedFolderIsUntouched() throws {
        let real = root.appendingPathComponent("real-agent", isDirectory: true)
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: false)
        let previous = Data("{\"/elsewhere\": false}".utf8)
        try previous.write(to: real.appendingPathComponent("trust.json"))
        let linked = root.appendingPathComponent("agent")
        try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: real)
        let trustFile = linked.appendingPathComponent("trust.json")

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile)) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .unsafeFolder)
            XCTAssertFalse(error.localizedDescription.contains("/"))
        }

        XCTAssertEqual(fileType(linked), S_IFLNK)
        XCTAssertEqual(try Data(contentsOf: real.appendingPathComponent("trust.json")), previous)
        XCTAssertEqual(try entries(real), ["trust.json"])
    }

    func testDanglingLinkAtTheTrustFolderIsRefusedAndNothingIsMade() throws {
        let missing = root.appendingPathComponent("nowhere", isDirectory: true)
        let linked = root.appendingPathComponent("agent")
        try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: missing)

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: linked.appendingPathComponent("trust.json"))) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .unsafeFolder)
        }

        XCTAssertEqual(fileType(linked), S_IFLNK)
        XCTAssertEqual(fileType(missing), 0)
    }

    func testLinkAtAMissingFolderBelowTheTrustFolderIsNotFollowed() throws {
        // `profile/agent` is missing and `profile` is a dangling link: a recursive
        // mkdir would make `outside/agent`; the trust folder must be refused instead.
        let outside = root.appendingPathComponent("outside", isDirectory: true)
        let profile = root.appendingPathComponent("profile")
        try FileManager.default.createSymbolicLink(at: profile, withDestinationURL: outside)
        let trustFile = profile.appendingPathComponent("agent").appendingPathComponent("trust.json")

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: trustFile)) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .unsafeFolder)
        }
        XCTAssertEqual(fileType(outside), 0)
    }

    func testMissingTrustFoldersAreMadeOneAtATime() throws {
        let trustFile = root.appendingPathComponent("home/.pi/agent/trust.json")

        try PiEnvironment.trustProject(project, trustFile: trustFile)

        for folder in ["home", "home/.pi", "home/.pi/agent"] {
            XCTAssertEqual(fileType(root.appendingPathComponent(folder)), S_IFDIR, folder)
        }
        XCTAssertEqual(try entries(trustFile.deletingLastPathComponent()), ["trust.json"])
        XCTAssertTrue(PiEnvironment.isProjectTrusted(project, trustFile: trustFile))
    }

    func testTrustFileIsReadAndReplacedThroughTheSameOpenedFolder() throws {
        // Between reading trust.json and replacing it, the trust folder is moved
        // aside and a different one is put at its path. The replacement must land
        // next to the file that was read, never in the folder now at that path.
        let agent = root.appendingPathComponent("agent", isDirectory: true)
        let movedAside = root.appendingPathComponent("agent-moved", isDirectory: true)
        try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)
        let trustFile = agent.appendingPathComponent("trust.json")
        try Data("{\"/elsewhere\": false}".utf8).write(to: trustFile)
        let planted = Data("{\"/planted\": true}".utf8)
        var swapped = false

        try PiEnvironment.trustProject(project, trustFile: trustFile, afterReading: {
            try FileManager.default.moveItem(at: agent, to: movedAside)
            try FileManager.default.createDirectory(at: agent, withIntermediateDirectories: false)
            try planted.write(to: trustFile)
            swapped = true
        })

        XCTAssertTrue(swapped)
        XCTAssertEqual(try Data(contentsOf: trustFile), planted)
        XCTAssertEqual(try entries(agent), ["trust.json"])
        let saved = try XCTUnwrap(JSONSerialization.jsonObject(
            with: Data(contentsOf: movedAside.appendingPathComponent("trust.json"))) as? NSDictionary)
        XCTAssertEqual(saved, ["/elsewhere": false, canonicalProject: true] as NSDictionary)
        XCTAssertEqual(try entries(movedAside), ["trust.json"])
    }

    func testTrustFolderThatIsAFileIsRefusedWithoutAPath() throws {
        let agent = root.appendingPathComponent("agent")
        try Data("not a folder".utf8).write(to: agent)

        XCTAssertThrowsError(try PiEnvironment.trustProject(project, trustFile: agent.appendingPathComponent("trust.json"))) { error in
            XCTAssertEqual(error as? PiEnvironment.TrustFileError, .unsafeFolder)
            XCTAssertFalse(error.localizedDescription.contains("/"))
        }
        XCTAssertEqual(try Data(contentsOf: agent), Data("not a folder".utf8))
    }
}
