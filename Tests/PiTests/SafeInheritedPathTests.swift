import XCTest
@testable import Pi

/// The child's `PATH` keeps only absolute, colon-free, NUL/CR/LF-free entries
/// without a `..` component. Relative and empty entries resolve against the
/// child's working directory (the workspace), so they are dropped. The inherited
/// `PATH` is passed in, so no test touches this process's environment.
final class SafeInheritedPathTests: XCTestCase {
    private var root: URL!
    private var home: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        home = root.appendingPathComponent("home", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private func pathEntries(_ inheritedPath: String?, piExecutable: String = "/usr/bin/true") -> [String] {
        let inherited = inheritedPath.map { ["PATH": $0] } ?? [:]
        let env = PiEnvironment.processEnvironment(piExecutable: piExecutable, inherited: inherited,
                                                   homeDirectory: home)
        return (env["PATH"] ?? "").split(separator: ":", omittingEmptySubsequences: false).map(String.init)
    }

    private let tail = ["/opt/homebrew/bin", "/usr/local/bin"]

    func testRelativeEntriesAreDropped() {
        XCTAssertEqual(pathEntries(".:./bin:bin:/usr/bin:node_modules/.bin:/bin"),
                       ["/usr/bin", "/bin"] + tail)
    }

    func testEmptySegmentsAreDropped() {
        let cases: [(String, [String])] = [
            (":/usr/bin:/bin", ["/usr/bin", "/bin"]),
            ("/usr/bin:/bin:", ["/usr/bin", "/bin"]),
            ("/usr/bin::/bin", ["/usr/bin", "/bin"]),
            ("::/usr/sbin:::/bin::", ["/usr/sbin", "/bin"]),
            (":", []),
        ]
        for (path, kept) in cases {
            let entries = pathEntries(path, piExecutable: "/opt/pi/runtime/pi")
            XCTAssertEqual(entries, ["/opt/pi/runtime"] + kept + tail, path)
            XCTAssertFalse(entries.contains(""), path)
        }
    }

    func testDotDotComponentsAreDropped() {
        XCTAssertEqual(pathEntries("/usr/bin:/usr/../tmp:/opt/x/..:..:../bin:/bin:/a..b/bin"),
                       ["/usr/bin", "/bin", "/a..b/bin"] + tail)
    }

    func testControlCharactersAreDropped() {
        XCTAssertEqual(pathEntries("/usr/bin:/evil\u{0}bin:/evil\rbin:/evil\nbin:/evil\r\nbin:/bin"),
                       ["/usr/bin", "/bin"] + tail)
    }

    func testStandardEntriesStayInOrderWithoutRepeats() throws {
        let nvmBin = home.appendingPathComponent(".nvm/versions/node/v22.12.0/bin", isDirectory: true)
        try FileManager.default.createDirectory(at: nvmBin, withIntermediateDirectories: true)
        let nvmPath = "\(home.standardizedFileURL.path)/.nvm/versions/node/v22.12.0/bin"
        let inherited = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
                         nvmPath, "/usr/bin", "/opt/homebrew/bin"].joined(separator: ":")
        XCTAssertEqual(pathEntries(inherited),
                       ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", "/bin", "/usr/sbin", "/sbin", nvmPath])
    }

    func testLauncherFolderStaysFirstAndMissingPathFallsBack() {
        XCTAssertEqual(pathEntries(nil, piExecutable: "/opt/pi/runtime/pi"),
                       ["/opt/pi/runtime", "/usr/bin", "/bin"] + tail)
        XCTAssertEqual(pathEntries("", piExecutable: "/opt/pi/runtime/pi"), ["/opt/pi/runtime"] + tail)
    }

    func testUnsafeLauncherFolderIsDropped() {
        XCTAssertEqual(pathEntries("/usr/bin", piExecutable: "/opt/a:b/pi"), ["/usr/bin"] + tail)
        XCTAssertEqual(pathEntries("/usr/bin", piExecutable: "/opt/a\nb/pi"), ["/usr/bin"] + tail)
    }

    func testEntryCheck() {
        for safe in ["/", "/usr/bin", "/opt/homebrew/bin", "/a..b", "/a/.../b", "/a/./b"] {
            XCTAssertTrue(PiEnvironment.isSafePathEntry(safe), safe)
        }
        for unsafe in ["", ".", "./bin", "bin", "~/bin", "..", "/..", "/a/../b", "/a/..", "/a:b",
                       "/a\u{0}", "/a\r", "/a\n", "/a\r\n"] {
            XCTAssertFalse(PiEnvironment.isSafePathEntry(unsafe), unsafe.debugDescription)
        }
    }
}
