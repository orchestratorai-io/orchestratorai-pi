import Darwin
import XCTest
@testable import Pi

/// `findProjectDirectory` only takes a folder whose `.pi/settings.json` is a
/// regular file reached without a link: `.pi` and `settings.json` are opened
/// inside the folder without following one. Folders above the candidate are
/// opened as set up, so system links such as `/var -> /private/var` still work.
final class PinnedProjectSettingsProbeTests: XCTestCase {
    private var root: URL!
    private var project: URL!
    private var outside: URL!

    override func setUpWithError() throws {
        // The temporary folder sits under `/var`, itself a link on macOS.
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        project = root.appendingPathComponent("project", isDirectory: true)
        outside = root.appendingPathComponent("outside", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: false)
        try FileManager.default.createDirectory(at: outside.appendingPathComponent(".pi"), withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: outside.appendingPathComponent(".pi/settings.json"))
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var piFolder: URL { project.appendingPathComponent(".pi", isDirectory: true) }
    private var settings: URL { piFolder.appendingPathComponent("settings.json") }

    private func makePiFolder() throws {
        try FileManager.default.createDirectory(at: piFolder, withIntermediateDirectories: false)
    }

    func testRealSettingsUnderALinkedTemporaryFolderIsAProject() throws {
        try makePiFolder()
        try Data("{}".utf8).write(to: settings)
        XCTAssertTrue(PiEnvironment.hasProjectSettings(project))
        XCTAssertEqual(PiEnvironment.findProjectDirectory(candidates: [project]), project)
        // The same folder named through the `/var` link (and through its real path) still resolves.
        let real = project.resolvingSymlinksInPath()
        XCTAssertTrue(PiEnvironment.hasProjectSettings(real))
        let viaVar = URL(fileURLWithPath: "/private" + project.standardizedFileURL.path)
        if project.standardizedFileURL.path.hasPrefix("/var/") {
            XCTAssertTrue(PiEnvironment.hasProjectSettings(viaVar))
        }
    }

    func testLinkedPiFolderIsNotAProject() throws {
        try FileManager.default.createSymbolicLink(at: piFolder, withDestinationURL: outside.appendingPathComponent(".pi"))
        XCTAssertFalse(PiEnvironment.hasProjectSettings(project))
        XCTAssertNil(PiEnvironment.findProjectDirectory(candidates: [project]))
    }

    func testLinkedSettingsFileIsNotAProject() throws {
        try makePiFolder()
        try FileManager.default.createSymbolicLink(at: settings, withDestinationURL: outside.appendingPathComponent(".pi/settings.json"))
        XCTAssertFalse(PiEnvironment.hasProjectSettings(project))
        XCTAssertNil(PiEnvironment.findProjectDirectory(candidates: [project]))
    }

    func testFolderNamedSettingsIsNotAProject() throws {
        try makePiFolder()
        try FileManager.default.createDirectory(at: settings, withIntermediateDirectories: false)
        XCTAssertFalse(PiEnvironment.hasProjectSettings(project))
        XCTAssertNil(PiEnvironment.findProjectDirectory(candidates: [project]))
    }

    func testPipeNamedSettingsIsNotAProjectAndDoesNotStall() throws {
        try makePiFolder()
        XCTAssertEqual(mkfifo(settings.path, 0o600), 0)
        XCTAssertFalse(PiEnvironment.hasProjectSettings(project))
        XCTAssertNil(PiEnvironment.findProjectDirectory(candidates: [project]))
    }

    func testRejectedCandidateFallsThroughToTheNextRealProject() throws {
        try FileManager.default.createSymbolicLink(at: piFolder, withDestinationURL: outside.appendingPathComponent(".pi"))
        let missing = root.appendingPathComponent("missing", isDirectory: true)
        XCTAssertEqual(PiEnvironment.findProjectDirectory(candidates: [missing, project, outside]), outside)
    }

    func testLinkedLauncherDoesNotAddItsTargetFolderToPath() throws {
        let runtime = project.appendingPathComponent(".pi/runtime", isDirectory: true)
        try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: true)
        let elsewhere = outside.appendingPathComponent("bin", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: false)
        let target = elsewhere.appendingPathComponent("pi")
        try Data("#!/bin/sh\n".utf8).write(to: target)
        let launcher = runtime.appendingPathComponent("pi")
        try FileManager.default.createSymbolicLink(at: launcher, withDestinationURL: target)

        let env = PiEnvironment.processEnvironment(piExecutable: launcher.path, inherited: ["PATH": "/usr/bin:/bin"])
        let entries = (env["PATH"] ?? "").split(separator: ":").map(String.init)
        XCTAssertEqual(entries.first, runtime.path)
        let targetFolders = [elsewhere.path, elsewhere.resolvingSymlinksInPath().path]
        XCTAssertFalse(entries.contains(where: targetFolders.contains), "PATH followed the launcher link")
    }
}
