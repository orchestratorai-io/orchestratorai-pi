import Darwin
import XCTest
@testable import Pi

/// nvm's Node `bin` folders join `PATH` only through real folders opened
/// without following a link, only for names of the form `v<major>.<minor>.<patch>`,
/// and newest first by number rather than by string.
final class PinnedNVMPathTests: XCTestCase {
    private var root: URL!
    private var home: URL!

    override func setUpWithError() throws {
        // The temporary folder sits under `/var`, itself a link to `/private/var`:
        // a link above the home folder is allowed.
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        home = root.appendingPathComponent("home", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var nodeFolder: URL { home.appendingPathComponent(".nvm/versions/node", isDirectory: true) }

    private func makeVersion(_ name: String, bin: Bool = true, under folder: URL? = nil) throws {
        let version = (folder ?? nodeFolder).appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: version, withIntermediateDirectories: true)
        if bin {
            try FileManager.default.createDirectory(at: version.appendingPathComponent("bin"), withIntermediateDirectories: false)
        }
    }

    private func binPath(_ name: String) -> String {
        "\(home.standardizedFileURL.path)/.nvm/versions/node/\(name)/bin"
    }

    private func discovered() -> [String] {
        PiEnvironment.nvmNodeBinDirectories(homeDirectory: home)
    }

    private func pathEntries() -> [String] {
        let env = PiEnvironment.processEnvironment(
            piExecutable: "/usr/bin/true", inherited: ["PATH": "/usr/bin:/bin"], homeDirectory: home
        )
        return (env["PATH"] ?? "").split(separator: ":").map(String.init)
    }

    private func openDescriptorCount() -> Int {
        (try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? 0
    }

    func testVersionsSortNumericallyNewestFirst() throws {
        for name in ["v9.11.2", "v20.18.1", "v22.12.0", "v20.9.0", "v22.2.0"] { try makeVersion(name) }
        XCTAssertEqual(discovered(), ["v22.12.0", "v22.2.0", "v20.18.1", "v20.9.0", "v9.11.2"].map(binPath))
        let entries = pathEntries()
        XCTAssertEqual(entries.suffix(5), ["v22.12.0", "v22.2.0", "v20.18.1", "v20.9.0", "v9.11.2"].map(binPath)[...])
    }

    func testNameWithColonCannotInjectPathEntries() throws {
        try makeVersion("v22.0.0")
        let injected = "v22.0.0:" + root.appendingPathComponent("evil").path
        try makeVersion(injected)
        XCTAssertEqual(discovered(), [binPath("v22.0.0")])
        let entries = pathEntries()
        XCTAssertFalse(entries.contains(where: { $0.hasPrefix(root.appendingPathComponent("evil").path) }),
                       "no folder named after the colon reaches PATH")
        XCTAssertFalse(entries.contains(where: { $0.contains("v22.0.0:") }))
    }

    func testOnlyStrictVersionNamesCount() throws {
        try makeVersion("v20.1.0")
        for name in ["20.1.0", "v20.1", "v20.1.0.1", "v20.1.0-rc.1", "v20.1.x", "v 20.1.0", "w20.1.0",
                     "v20..0", "v٢٠.1.0", "v20.1.0 ", "system", "v1234567890.0.0"] {
            try makeVersion(name)
        }
        XCTAssertEqual(discovered(), [binPath("v20.1.0")])
        XCTAssertNil(PiEnvironment.nvmVersion("v22.0.0:/evil"))
        XCTAssertNil(PiEnvironment.nvmVersion("v22.0.0/evil"))
        XCTAssertNil(PiEnvironment.nvmVersion("v22.0.0\u{0}"))
        XCTAssertTrue(PiEnvironment.nvmVersion("v22.12.0")! == (22, 12, 0))
    }

    func testFilesAndVersionsWithoutBinAreSkipped() throws {
        try makeVersion("v18.0.0")
        try makeVersion("v19.0.0", bin: false)
        try Data().write(to: nodeFolder.appendingPathComponent("v21.0.0"))
        let fileBin = nodeFolder.appendingPathComponent("v23.0.0", isDirectory: true)
        try FileManager.default.createDirectory(at: fileBin, withIntermediateDirectories: false)
        try Data().write(to: fileBin.appendingPathComponent("bin"))
        XCTAssertEqual(discovered(), [binPath("v18.0.0")])
    }

    func testMissingNVMFolderAddsNothing() {
        XCTAssertEqual(discovered(), [])
        XCTAssertEqual(pathEntries(), ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"])
    }

    func testLinkedNVMFolderIsRefused() throws {
        let elsewhere = root.appendingPathComponent("elsewhere/versions/node", isDirectory: true)
        try makeVersion("v22.0.0", under: elsewhere)
        try FileManager.default.createSymbolicLink(at: home.appendingPathComponent(".nvm"),
                                                   withDestinationURL: root.appendingPathComponent("elsewhere"))
        XCTAssertEqual(discovered(), [])
    }

    func testLinkedVersionsFolderIsRefused() throws {
        let elsewhere = root.appendingPathComponent("elsewhere/node", isDirectory: true)
        try makeVersion("v22.0.0", under: elsewhere)
        try FileManager.default.createDirectory(at: home.appendingPathComponent(".nvm"), withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(at: home.appendingPathComponent(".nvm/versions"),
                                                   withDestinationURL: root.appendingPathComponent("elsewhere"))
        XCTAssertEqual(discovered(), [])
    }

    func testLinkedNodeFolderIsRefused() throws {
        let elsewhere = root.appendingPathComponent("elsewhere", isDirectory: true)
        try makeVersion("v22.0.0", under: elsewhere)
        try FileManager.default.createDirectory(at: home.appendingPathComponent(".nvm/versions"),
                                                withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: nodeFolder, withDestinationURL: elsewhere)
        XCTAssertEqual(discovered(), [])
    }

    func testLinkedVersionFolderIsRefused() throws {
        try makeVersion("v18.0.0")
        let elsewhere = root.appendingPathComponent("elsewhere", isDirectory: true)
        try makeVersion("v22.0.0", under: elsewhere)
        try FileManager.default.createSymbolicLink(at: nodeFolder.appendingPathComponent("v22.0.0"),
                                                   withDestinationURL: elsewhere.appendingPathComponent("v22.0.0"))
        XCTAssertEqual(discovered(), [binPath("v18.0.0")])
    }

    func testLinkedBinFolderIsRefused() throws {
        try makeVersion("v18.0.0")
        try makeVersion("v22.0.0", bin: false)
        let elsewhere = root.appendingPathComponent("elsewhere-bin", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: false)
        try FileManager.default.createSymbolicLink(at: nodeFolder.appendingPathComponent("v22.0.0/bin"),
                                                   withDestinationURL: elsewhere)
        XCTAssertEqual(discovered(), [binPath("v18.0.0")])
    }

    func testHomeUnderLinkedTemporaryFolderWorksWithoutLeakingDescriptors() throws {
        let resolved = try XCTUnwrap(realpath(home.path, nil))
        defer { free(resolved) }
        XCTAssertNotEqual(home.standardizedFileURL.path, String(validatingCString: resolved),
                          "the temporary home sits under a linked folder")
        for name in ["v16.20.2", "v22.12.0"] { try makeVersion(name) }
        try makeVersion("v19.0.0", bin: false)
        try Data().write(to: nodeFolder.appendingPathComponent("notes.txt"))
        let before = openDescriptorCount()
        for _ in 0..<20 {
            XCTAssertEqual(discovered(), [binPath("v22.12.0"), binPath("v16.20.2")])
        }
        try FileManager.default.removeItem(at: nodeFolder.appendingPathComponent("v22.12.0"))
        try FileManager.default.createSymbolicLink(at: nodeFolder.appendingPathComponent("v22.12.0"),
                                                   withDestinationURL: nodeFolder.appendingPathComponent("v16.20.2"))
        for _ in 0..<20 { XCTAssertEqual(discovered(), [binPath("v16.20.2")]) }
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    /// The names `readdir` gives for the `node` folder, in its own order.
    private func directoryOrder() throws -> [String] {
        let stream = try XCTUnwrap(opendir(nodeFolder.path))
        defer { closedir(stream) }
        var names: [String] = []
        while let entry = readdir(stream) {
            names.append(withUnsafeBytes(of: entry.pointee.d_name) { String(decoding: $0.prefix(Int(entry.pointee.d_namlen)), as: UTF8.self) })
        }
        return names
    }

    func testEntryScanIsBounded() throws {
        let all = (0..<8).map { "v20.\($0).0" }
        for name in all { try makeVersion(name) }
        let order = try directoryOrder()
        XCTAssertEqual(order.count, 10, "eight versions plus `.` and `..`")
        XCTAssertEqual(PiEnvironment.nvmNodeBinDirectories(homeDirectory: home, maxEntries: 0), [])
        XCTAssertEqual(PiEnvironment.nvmNodeBinDirectories(homeDirectory: home, maxEntries: -1), [])
        for cap in 1...order.count {
            // Exactly the versions among the first `cap` records count; every later one is skipped.
            let expected = all.filter { order.prefix(cap).contains($0) }.reversed().map(binPath)
            let found = PiEnvironment.nvmNodeBinDirectories(homeDirectory: home, maxEntries: cap)
            XCTAssertEqual(found, Array(expected), "cap \(cap)")
            XCTAssertLessThanOrEqual(found.count, cap)
            if cap < order.count { XCTAssertLessThan(found.count, all.count, "cap \(cap) skips a later version") }
        }
        XCTAssertEqual(discovered(), all.reversed().map(binPath))
    }

    func testHomeWithColonAddsNothing() throws {
        home = root.appendingPathComponent("ho:me", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
        try makeVersion("v22.12.0")
        XCTAssertTrue(FileManager.default.fileExists(atPath: nodeFolder.appendingPathComponent("v22.12.0/bin").path))
        XCTAssertEqual(discovered(), [])
        XCTAssertEqual(pathEntries(), ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"])
    }
}
