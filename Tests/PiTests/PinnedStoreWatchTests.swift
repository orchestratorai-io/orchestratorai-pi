import XCTest
@testable import Pi

/// The store watcher reopens `<project>/data/orchestrator.sqlite` and its -wal
/// through the project folder: a link at `data` or at either file is never
/// followed, a pipe there never blocks, and no descriptor is left open. A link
/// above the project folder, such as /var on macOS, still works.
final class PinnedStoreWatchTests: XCTestCase {
    private var root: URL!
    private var project: URL!
    private var outside: URL!

    override func setUpWithError() throws {
        // Left unresolved on purpose: the temporary folder sits under the /var link.
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        project = root.appendingPathComponent("project", isDirectory: true)
        outside = root.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        for name in PiRunner.watchedJournalFiles {
            try Data("x".utf8).write(to: outside.appendingPathComponent(name))
        }
    }

    override func tearDownWithError() throws {
        if let project { _ = chmod(project.path, 0o755) }
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var data: URL { project.appendingPathComponent("data", isDirectory: true) }

    private func makeData() throws {
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: false)
    }

    private func link(_ name: String, to target: URL) throws {
        try FileManager.default.createSymbolicLink(at: data.appendingPathComponent(name), withDestinationURL: target)
    }

    /// The lowest free descriptor: unchanged across a call only if it leaked nothing.
    private func nextDescriptor() -> Int32 {
        let fd = open("/dev/null", O_RDONLY | O_CLOEXEC)
        close(fd)
        return fd
    }

    private func assertRefused(_ name: String, file: StaticString = #filePath, line: UInt = #line) {
        let before = nextDescriptor()
        let fd = PiRunner.openWatchedFile(inProject: project, named: name)
        if let fd { close(fd) }
        XCTAssertNil(fd, "\(name) must not be watched", file: file, line: line)
        XCTAssertEqual(nextDescriptor(), before, "no descriptor is left open", file: file, line: line)
    }

    func testARegularJournalUnderALinkAboveTheProjectOpens() throws {
        // Foundation's resolvingSymlinksInPath drops /private again, so ask realpath.
        let resolved = try XCTUnwrap(realpath(project.path, nil))
        defer { free(resolved) }
        XCTAssertNotEqual(project.path, String(cString: resolved), "the project path crosses a link")
        try makeData()
        for name in PiRunner.watchedJournalFiles {
            try Data("x".utf8).write(to: data.appendingPathComponent(name))
            let before = nextDescriptor()
            let fd = try XCTUnwrap(PiRunner.openWatchedFile(inProject: project, named: name), name)
            XCTAssertNotEqual(fcntl(fd, F_GETFD) & FD_CLOEXEC, 0)
            close(fd)
            XCTAssertEqual(nextDescriptor(), before)
        }
    }

    func testALinkedDataFolderIsNeverFollowed() throws {
        try FileManager.default.createSymbolicLink(at: data, withDestinationURL: outside)
        for name in PiRunner.watchedJournalFiles { assertRefused(name) }
    }

    func testALinkedJournalOrWALIsNeverFollowed() throws {
        try makeData()
        for name in PiRunner.watchedJournalFiles {
            try link(name, to: outside.appendingPathComponent(name))
            assertRefused(name)
        }
    }

    func testAPipeAtTheJournalOrWALIsRefusedWithoutBlocking() throws {
        try makeData()
        for name in PiRunner.watchedJournalFiles {
            let fifo = data.appendingPathComponent(name)
            XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
            let project = self.project!
            let opened = withoutBlocking(on: fifo) { PiRunner.openWatchedFile(inProject: project, named: name) }
            XCTAssertEqual(opened, .some(nil), "a pipe at \(name) is never watched")
        }
    }

    func testAMissingOrPipedDataFolderIsRefused() throws {
        assertRefused(RunStore.databaseName)
        XCTAssertEqual(mkfifo(data.path, 0o600), 0)
        let project = self.project!
        let opened = withoutBlocking(on: data) { PiRunner.openWatchedFile(inProject: project, named: RunStore.databaseName) }
        XCTAssertEqual(opened, .some(nil))
    }

    /// A project folder the user can read but not write still opens its existing
    /// `data` folder and journal; only a missing `data` needs the folder writable.
    func testAnExistingDataFolderOpensInsideAReadOnlyProject() throws {
        try makeData()
        XCTAssertEqual(chmod(project.path, 0o555), 0)
        defer { _ = chmod(project.path, 0o755) }

        let folder = try XCTUnwrap(RunStore.openDataDirectory(in: project))
        var info = stat()
        XCTAssertEqual(fstat(folder, &info), 0)
        XCTAssertEqual(info.st_mode & S_IFMT, S_IFDIR)
        close(folder)
        XCTAssertTrue(RunStore.makeDataDirectory(in: project))
        let store = try XCTUnwrap(RunStore(projectDirectory: project))
        XCTAssertEqual(store.projectDirectory, project)
        XCTAssertTrue(FileManager.default.fileExists(atPath: data.appendingPathComponent(RunStore.databaseName).path))
    }

    func testAMissingDataFolderInsideAReadOnlyProjectFailsClosed() throws {
        XCTAssertEqual(chmod(project.path, 0o555), 0)
        defer { _ = chmod(project.path, 0o755) }
        XCTAssertNil(RunStore.openDataDirectory(in: project))
        XCTAssertFalse(FileManager.default.fileExists(atPath: data.path))
    }

    func testALinkedDataFolderInsideAReadOnlyProjectIsRefused() throws {
        try FileManager.default.createSymbolicLink(at: data, withDestinationURL: outside)
        XCTAssertEqual(chmod(project.path, 0o555), 0)
        defer { _ = chmod(project.path, 0o755) }
        XCTAssertNil(RunStore.openDataDirectory(in: project))
    }
}
