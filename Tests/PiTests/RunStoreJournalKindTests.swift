import XCTest
@testable import Pi

/// The store opens only regular journal files. A pipe, device, folder or link to
/// one at the database or a sidecar path fails closed at once, instead of SQLite
/// waiting forever on the store-open queue and leaving the app "opening".
final class RunStoreJournalKindTests: XCTestCase {
    private var project: URL!
    private var data: URL { project.appendingPathComponent("data", isDirectory: true) }

    override func setUpWithError() throws {
        project = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let project { try? FileManager.default.removeItem(at: project) }
    }

    /// A store already on disk, as after any earlier launch, with its sidecars
    /// gone so a pipe can stand in for one.
    private func seedStore() {
        XCTAssertNotNil(RunStore(projectDirectory: project))
        for sidecar in ["-wal", "-shm"] {
            try? FileManager.default.removeItem(at: data.appendingPathComponent("orchestrator.sqlite" + sidecar))
        }
    }

    private func makeFIFO(_ name: String) -> URL {
        if name.hasPrefix("orchestrator.sqlite-") { seedStore() }
        let fifo = data.appendingPathComponent(name)
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        return fifo
    }

    private func assertOpenFailsClosed(on fifo: URL, file: StaticString = #filePath, line: UInt = #line) {
        let project = self.project!
        let opened = withoutBlocking(on: fifo, file: file, line: line) { RunStore(projectDirectory: project) != nil }
        XCTAssertEqual(opened, false, "the store must not open over a non-regular journal file", file: file, line: line)
    }

    func testPipeAtTheDatabaseFailsClosedWithoutBlocking() {
        assertOpenFailsClosed(on: makeFIFO("orchestrator.sqlite"))
    }

    func testPipeAtTheWALFailsClosedWithoutBlocking() {
        assertOpenFailsClosed(on: makeFIFO("orchestrator.sqlite-wal"))
    }

    func testPipeAtTheSharedMemoryFileFailsClosedWithoutBlocking() {
        assertOpenFailsClosed(on: makeFIFO("orchestrator.sqlite-shm"))
    }

    func testPipeAtTheRollbackJournalFailsClosedWithoutBlocking() {
        assertOpenFailsClosed(on: makeFIFO("orchestrator.sqlite-journal"))
    }

    func testLinkToAPipeAtTheDatabaseFailsClosedWithoutBlocking() throws {
        let fifo = makeFIFO("elsewhere")
        try FileManager.default.createSymbolicLink(
            atPath: data.appendingPathComponent("orchestrator.sqlite").path, withDestinationPath: "elsewhere")
        assertOpenFailsClosed(on: fifo)
    }

    func testLinkToAPipeAtTheWALFailsClosedWithoutBlocking() throws {
        let fifo = makeFIFO("elsewhere")
        try FileManager.default.createSymbolicLink(
            atPath: data.appendingPathComponent("orchestrator.sqlite-wal").path, withDestinationPath: "elsewhere")
        assertOpenFailsClosed(on: fifo)
    }

    func testFolderDeviceOrDanglingLinkAtAJournalPathFailsClosed() throws {
        let fm = FileManager.default
        let cases: [(String, (URL) throws -> Void)] = [
            ("orchestrator.sqlite", { try fm.createDirectory(at: $0, withIntermediateDirectories: false) }),
            ("orchestrator.sqlite-wal", { try fm.createDirectory(at: $0, withIntermediateDirectories: false) }),
            ("orchestrator.sqlite-shm", { try fm.createSymbolicLink(atPath: $0.path, withDestinationPath: "/dev/null") }),
            ("orchestrator.sqlite", { try fm.createSymbolicLink(atPath: $0.path, withDestinationPath: "missing") }),
            ("orchestrator.sqlite-wal", { try fm.createSymbolicLink(atPath: $0.path, withDestinationPath: "missing") }),
        ]
        for (name, make) in cases {
            try? fm.removeItem(at: data)
            try fm.createDirectory(at: data, withIntermediateDirectories: true)
            if name != "orchestrator.sqlite" { seedStore() }
            try make(data.appendingPathComponent(name))
            XCTAssertNil(RunStore(projectDirectory: project), name)
        }
    }

    /// The happy paths keep working: a fresh store is created with no sidecars and
    /// reopens over its own WAL and shared-memory files.
    func testRegularStoresStillOpen() throws {
        XCTAssertFalse(FileManager.default.fileExists(atPath: data.appendingPathComponent("orchestrator.sqlite").path))
        var store = RunStore(projectDirectory: project)
        XCTAssertNotNil(store)
        let second = RunStore(projectDirectory: project)
        XCTAssertNotNil(second, "a second connection opens over the live WAL and shared-memory files")
        store = nil
        _ = second
    }

    /// A link at the database or a sidecar fails closed even when it names a regular
    /// file in `data`: SQLite follows a linked database and puts its WAL beside the
    /// target, so a link could move every later write out of the project.
    func testLinkToARegularFileAtAnyJournalPathFailsClosed() throws {
        let fm = FileManager.default
        for suffix in RunStore.journalSuffixes {
            try? fm.removeItem(at: data)
            try fm.createDirectory(at: data, withIntermediateDirectories: true)
            seedStore()
            let database = data.appendingPathComponent("orchestrator.sqlite")
            let target = data.appendingPathComponent("real" + suffix)
            try fm.copyItem(at: database, to: target)
            if suffix.isEmpty { try fm.removeItem(at: database) }
            try fm.createSymbolicLink(atPath: database.path + suffix, withDestinationPath: target.lastPathComponent)
            XCTAssertNil(RunStore(projectDirectory: project), "link at orchestrator.sqlite\(suffix)")
            try fm.removeItem(atPath: database.path + suffix)
            if suffix.isEmpty { try fm.moveItem(at: target, to: database) }
            XCTAssertNotNil(RunStore(projectDirectory: project), "opens again once the link at orchestrator.sqlite\(suffix) is gone")
        }
    }

    /// The pinned check itself, on a `data` descriptor: absent and regular pass,
    /// every other kind (including a link to a regular file) fails.
    func testPinnedJournalCheckRefusesEveryNonRegularKind() throws {
        let fm = FileManager.default
        let folder = open(data.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC)
        XCTAssertGreaterThanOrEqual(folder, 0)
        defer { close(folder) }
        XCTAssertTrue(RunStore.journalFilesAreRegular(in: folder, named: "orchestrator.sqlite"), "all absent")
        XCTAssertTrue(fm.createFile(atPath: data.appendingPathComponent("orchestrator.sqlite").path, contents: Data()))
        XCTAssertTrue(RunStore.journalFilesAreRegular(in: folder, named: "orchestrator.sqlite"), "regular database")
        let plants: [(String, (String) throws -> Void)] = [
            ("link to a regular file", { try fm.createSymbolicLink(atPath: $0, withDestinationPath: "orchestrator.sqlite") }),
            ("dangling link", { try fm.createSymbolicLink(atPath: $0, withDestinationPath: "missing") }),
            ("folder", { try fm.createDirectory(atPath: $0, withIntermediateDirectories: false) }),
            ("pipe", { XCTAssertEqual(mkfifo($0, 0o600), 0) }),
        ]
        for suffix in RunStore.journalSuffixes.dropFirst() {
            for (label, plant) in plants {
                let name = data.appendingPathComponent("orchestrator.sqlite" + suffix).path
                try plant(name)
                XCTAssertFalse(RunStore.journalFilesAreRegular(in: folder, named: "orchestrator.sqlite"), "\(label) at \(suffix)")
                try fm.removeItem(atPath: name)
            }
        }
    }

    /// The app is never left "opening" when a journal file is a pipe: attach returns,
    /// marks the store unavailable, and a retry is allowed.
    func testAttachIsNotWedgedByAPipeAtTheRollbackJournal() {
        let fifo = makeFIFO("orchestrator.sqlite-journal")
        let project = self.project!
        let result = withoutBlocking(on: fifo) { () -> (Bool, Bool, Bool) in
            let done = DispatchSemaphore(value: 0)
            let box = AttachBox()
            Task { @MainActor in
                let runner = PiRunner()
                let attached = await runner.attach(projectDirectory: project)
                box.value = (attached, runner.isOpeningStore, runner.storeUnavailable)
                done.signal()
            }
            done.wait()
            return box.value ?? (true, true, false)
        }
        XCTAssertEqual(result?.0, false)
        XCTAssertEqual(result?.1, false, "isOpeningStore must be reset when the open fails")
        XCTAssertEqual(result?.2, true)
    }
}

private final class AttachBox: @unchecked Sendable {
    var value: (Bool, Bool, Bool)?
}
