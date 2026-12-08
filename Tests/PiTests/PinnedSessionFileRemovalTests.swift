import Darwin
import XCTest
@testable import Pi

/// Deleting a run removes its Pi session files only through folders opened one
/// inside the other without following a link, and only when the session file is
/// a regular file. A linked sessions folder, linked subfolder, linked session
/// file, folder, pipe or `..` in the journaled path deletes nothing.
final class PinnedSessionFileRemovalTests: XCTestCase {
    private let fm = FileManager.default
    private var base: URL!
    private var sessions: URL!
    private let sessionsFolder = [".pi", "agent", "sessions"]

    override func setUpWithError() throws {
        base = fm.temporaryDirectory.appendingPathComponent("pi-sessions-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: base, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        sessions = base.appendingPathComponent(".pi/agent/sessions", isDirectory: true)
    }

    override func tearDownWithError() throws {
        if let base { try? fm.removeItem(at: base) }
    }

    private func write(_ url: URL) throws {
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{}\n".utf8).write(to: url)
    }

    private func exists(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0
    }

    private func remove(_ paths: [String]) -> Int {
        SessionFiles.remove(paths, base: base, sessionsFolder: sessionsFolder)
    }

    func testARegularSessionFileIsRemovedUnderALinkedTemporaryBase() throws {
        // The temporary folder sits under `/var`, itself a link to `/private/var`.
        let resolvedBase = base.resolvingSymlinksInPath().path
        let file = sessions.appendingPathComponent("--project--/2026-run.jsonl")
        let second = sessions.appendingPathComponent("--project--/2026-other.jsonl")
        let top = sessions.appendingPathComponent("top.jsonl")
        for url in [file, second, top] { try write(url) }

        XCTAssertEqual(remove([file.path]), 1, "the path spelled through the base as given")
        XCTAssertFalse(exists(file))
        XCTAssertTrue(exists(second.deletingLastPathComponent()), "folder kept while it still has a session")

        let resolvedSecond = resolvedBase + "/.pi/agent/sessions/--project--/2026-other.jsonl"
        XCTAssertEqual(remove([resolvedSecond, top.path]), 2, "the path spelled as the system resolves the base")
        XCTAssertFalse(exists(second))
        XCTAssertFalse(exists(top))
        XCTAssertFalse(exists(second.deletingLastPathComponent()), "an emptied session folder goes too")
        XCTAssertTrue(exists(sessions), "the sessions folder itself stays")
    }

    func testALinkedSessionsFolderIsRefused() throws {
        let real = base.appendingPathComponent("real-sessions", isDirectory: true)
        let file = real.appendingPathComponent("sub/a.jsonl")
        try write(file)
        try fm.createDirectory(at: sessions.deletingLastPathComponent(), withIntermediateDirectories: true)
        try fm.createSymbolicLink(at: sessions, withDestinationURL: real)

        XCTAssertEqual(remove([sessions.appendingPathComponent("sub/a.jsonl").path]), 0)
        XCTAssertTrue(exists(file), "nothing is deleted through a linked sessions folder")
    }

    func testALinkedSubfolderIsRefused() throws {
        let real = sessions.appendingPathComponent("real")
        let file = real.appendingPathComponent("a.jsonl")
        try write(file)
        try fm.createSymbolicLink(at: sessions.appendingPathComponent("link"), withDestinationURL: real)

        XCTAssertEqual(remove([sessions.appendingPathComponent("link/a.jsonl").path]), 0)
        XCTAssertTrue(exists(file), "nothing is deleted through a linked subfolder")
    }

    func testALinkedSessionFileIsRefusedAndItsTargetKept() throws {
        let target = sessions.appendingPathComponent("sub/target.jsonl")
        try write(target)
        let link = sessions.appendingPathComponent("sub/link.jsonl")
        try fm.createSymbolicLink(at: link, withDestinationURL: target)

        XCTAssertEqual(remove([link.path]), 0)
        XCTAssertTrue(exists(link), "the link is left alone")
        XCTAssertTrue(exists(target), "the link's target is never deleted")
    }

    func testAFolderOrPipeNamedLikeASessionIsRefused() throws {
        let folder = sessions.appendingPathComponent("sub/folder.jsonl", isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let pipe = sessions.appendingPathComponent("sub/pipe.jsonl")
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)

        XCTAssertEqual(remove([folder.path, pipe.path]), 0)
        XCTAssertTrue(exists(folder))
        XCTAssertTrue(exists(pipe), "a pipe is neither opened blocking nor deleted")
    }

    func testDotDotInTheJournaledPathIsRefused() throws {
        let inside = sessions.appendingPathComponent("a.jsonl")
        let outside = base.appendingPathComponent("matter.jsonl")
        for url in [inside, outside] { try write(url) }
        try fm.createDirectory(at: sessions.appendingPathComponent("sub"), withIntermediateDirectories: true)

        XCTAssertEqual(remove([
            sessions.path + "/sub/../a.jsonl",
            sessions.path + "/../../../matter.jsonl",
            sessions.path + "/./a.jsonl",
        ]), 0)
        XCTAssertTrue(exists(inside), "`..` or `.` never reaches a session")
        XCTAssertTrue(exists(outside), "`..` never reaches outside the sessions folder")
    }

    func testOnlyPlainEntryNamesAreAccepted() {
        for name in ["", ".", "..", "a/b", "a\u{0}b"] {
            XCTAssertFalse(SessionFiles.isPlainName(name), name)
        }
        XCTAssertTrue(SessionFiles.isPlainName("2026-run.jsonl"))
        XCTAssertNil(SessionFiles.relativeComponents(of: "/s/x/notes.md", sessionsPrefixes: [["s"]]))
        XCTAssertNil(SessionFiles.relativeComponents(of: "/other/x.jsonl", sessionsPrefixes: [["s"]]))
        XCTAssertNil(SessionFiles.relativeComponents(of: "relative/x.jsonl", sessionsPrefixes: [["relative"]]))
        XCTAssertEqual(SessionFiles.relativeComponents(of: "/s//x/a.jsonl", sessionsPrefixes: [["s"]]), ["x", "a.jsonl"])
    }
}
