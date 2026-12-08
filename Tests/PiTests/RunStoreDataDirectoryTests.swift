import SQLite3
import XCTest
@testable import Pi

/// The store lives only in the project's own `data` folder, and SQLite's own opens
/// never wait on a pipe, even one swapped in after the store's checks.
final class RunStoreDataDirectoryTests: XCTestCase {
    private var root: URL!
    private var project: URL { root.appendingPathComponent("project", isDirectory: true) }
    private var data: URL { project.appendingPathComponent("data", isDirectory: true) }
    private var outside: URL { root.appendingPathComponent("outside", isDirectory: true) }

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    func testLinkedDataFolderFailsClosedAndWritesNothingThroughIt() throws {
        try FileManager.default.createSymbolicLink(at: data, withDestinationURL: outside)
        XCTAssertNil(RunStore(projectDirectory: project))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: outside.path), [],
                       "no journal may be created through a linked data folder")
    }

    func testRelativeLinkToAFolderInsideTheProjectFailsClosed() throws {
        try FileManager.default.createDirectory(at: project.appendingPathComponent("real"), withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(atPath: data.path, withDestinationPath: "real")
        XCTAssertNil(RunStore(projectDirectory: project))
    }

    func testDanglingLinkFileOrPipeAtTheDataFolderFailsClosed() throws {
        let fm = FileManager.default
        let cases: [(String, () throws -> Void)] = [
            ("dangling link", { try fm.createSymbolicLink(atPath: self.data.path, withDestinationPath: "../outside/missing") }),
            ("file", { XCTAssertTrue(fm.createFile(atPath: self.data.path, contents: Data("x".utf8))) }),
            ("pipe", { XCTAssertEqual(mkfifo(self.data.path, 0o600), 0) }),
        ]
        for (name, make) in cases {
            try? fm.removeItem(at: data)
            try make()
            XCTAssertNil(RunStore(projectDirectory: project), name)
            XCTAssertEqual(try fm.contentsOfDirectory(atPath: outside.path), [], name)
        }
    }

    func testMissingDataAndProjectFoldersAreCreated() throws {
        XCTAssertNotNil(RunStore(projectDirectory: project))
        let fresh = root.appendingPathComponent("new/project", isDirectory: true)
        XCTAssertNotNil(RunStore(projectDirectory: fresh))
        var isDirectory: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.appendingPathComponent("data/orchestrator.sqlite").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.appendingPathComponent("data").path, isDirectory: &isDirectory))
        XCTAssertTrue(isDirectory.boolValue)
    }

    /// Links above the project folder are the user's (on macOS /var itself is one):
    /// only `data` is held to being a real folder.
    func testLinkAboveTheProjectStillOpens() throws {
        let linked = root.appendingPathComponent("linked-parent")
        try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: root)
        XCTAssertNotNil(RunStore(projectDirectory: linked.appendingPathComponent("project", isDirectory: true)))
        XCTAssertTrue(FileManager.default.fileExists(atPath: data.appendingPathComponent("orchestrator.sqlite").path))
    }

    /// The pinned opener hands back a descriptor of the real `data` folder, and nil
    /// for a link, file or pipe in its place.
    func testOpenDataDirectoryReturnsOnlyARealFolder() throws {
        let fm = FileManager.default
        let opened = try XCTUnwrap(RunStore.openDataDirectory(in: project))
        var info = stat()
        XCTAssertEqual(fstat(opened, &info), 0)
        XCTAssertEqual(info.st_mode & S_IFMT, S_IFDIR)
        close(opened)
        let cases: [(String, () throws -> Void)] = [
            ("link to a folder", { try fm.createSymbolicLink(at: self.data, withDestinationURL: self.outside) }),
            ("file", { XCTAssertTrue(fm.createFile(atPath: self.data.path, contents: Data("x".utf8))) }),
            ("pipe", { XCTAssertEqual(mkfifo(self.data.path, 0o600), 0) }),
        ]
        for (name, make) in cases {
            try fm.removeItem(at: data)
            try make()
            XCTAssertNil(RunStore.openDataDirectory(in: project), name)
            XCTAssertFalse(RunStore.makeDataDirectory(in: project), name)
        }
    }

    /// A pipe that appears after the store's checks reaches SQLite's own open
    /// (here, of a rollback journal on its first write): that open must fail at once
    /// instead of waiting for a writer.
    func testPipeSwappedInAfterTheChecksDoesNotBlockSQLite() throws {
        XCTAssertNotNil(RunStore(projectDirectory: project))
        let database = data.appendingPathComponent("swapped.sqlite")
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil), SQLITE_OK)
        defer { sqlite3_close(db) }
        XCTAssertEqual(sqlite3_exec(db, "CREATE TABLE before_swap(a);", nil, nil, nil), SQLITE_OK)
        let fifo = data.appendingPathComponent("swapped.sqlite-journal")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        let connection = ConnectionBox(db)
        let code = withoutBlocking(on: fifo) { sqlite3_exec(connection.db, "CREATE TABLE after_swap(a);", nil, nil, nil) }
        XCTAssertNotNil(code)
        XCTAssertNotEqual(code, SQLITE_OK)
    }

    func testGuardedOpenKeepsRegularFilesBlockingAndRefusesPipesAndDevices() throws {
        XCTAssertTrue(RunStore.installOpenGuard())
        let file = outside.appendingPathComponent("plain")
        let fd = RunStore.guardedOpen(file.path, flags: O_RDWR | O_CREAT, mode: 0o600)
        XCTAssertGreaterThanOrEqual(fd, 0)
        XCTAssertEqual(fcntl(fd, F_GETFL) & O_NONBLOCK, 0, "SQLite's file must not be left non-blocking")
        XCTAssertNotEqual(fcntl(fd, F_GETFD) & FD_CLOEXEC, 0)
        RunStore.closeGuarded(fd)

        let fifo = outside.appendingPathComponent("pipe")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        for path in [fifo.path, "/dev/zero", "/dev/tty", "/dev/null/", "/dev/nullx", "/dev/./null"] {
            XCTAssertEqual(RunStore.guardedOpen(path, flags: O_RDWR, mode: 0), -1, path)
            XCTAssertNotEqual(errno, 0, path)
            if path == fifo.path || path == "/dev/zero" || path == "/dev/./null" {
                XCTAssertEqual(errno, EFTYPE, path)
            }
        }
        let random = RunStore.guardedOpen("/dev/urandom", flags: O_RDONLY, mode: 0)
        XCTAssertGreaterThanOrEqual(random, 0, "SQLite seeds its random numbers from this device")
        RunStore.closeGuarded(random)
        let null = RunStore.guardedOpen("/dev/null", flags: O_RDWR, mode: 0)
        XCTAssertGreaterThanOrEqual(null, 0, "SQLite reserves descriptors 0-2 with this device")
        XCTAssertEqual(fcntl(null, F_GETFL) & O_NONBLOCK, 0)
        RunStore.closeGuarded(null)
    }

    /// SQLite's `robust_open` opens /dev/null through the VFS's `open` when it gets
    /// descriptor 0, 1 or 2 (a GUI app started with them closed). The guarded call
    /// in the table must let that through, or every open fails with SQLITE_CANTOPEN.
    func testSQLitesOwnOpenOfDevNullSucceedsThroughTheGuard() throws {
        XCTAssertTrue(RunStore.installOpenGuard())
        let unix = try XCTUnwrap(sqlite3_vfs_find("unix"))
        XCTAssertGreaterThanOrEqual(unix.pointee.iVersion, 3)
        let get = try XCTUnwrap(unix.pointee.xGetSystemCall)
        let call = try XCTUnwrap(get(unix, "open"))
        typealias OpenCall = @convention(c) (UnsafePointer<CChar>?, Int32, Int32) -> Int32
        let open = unsafeBitCast(call, to: OpenCall.self)
        let fd = open("/dev/null", O_RDWR, 0)
        XCTAssertGreaterThanOrEqual(fd, 0, "errno \(errno)")
        if fd >= 0 { RunStore.closeGuarded(fd) }
        let zero = open("/dev/zero", O_RDWR, 0)
        XCTAssertEqual(zero, -1)
        XCTAssertEqual(errno, EFTYPE)
    }
}

private final class ConnectionBox: @unchecked Sendable {
    let db: OpaquePointer?
    init(_ db: OpaquePointer?) { self.db = db }
}
