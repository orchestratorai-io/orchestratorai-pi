import Darwin
import XCTest
@testable import Pi

/// Every `readdir` consumer decodes entry names through one bounded decoder
/// that reads only the record's own `d_reclen` bytes and rejects names that
/// are not strict UTF-8 or that contain NUL.
final class DirectoryEntryNameTests: XCTestCase {
    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    /// A folder whose packed records fill the `readdir` buffer, so the last
    /// record sits near the end of its heap allocation. Copying a full
    /// 1024-byte `d_name` tuple would read past it (libgmalloc crashes); the
    /// listing must still come back complete and correct.
    func testSourcePreviewListsFullReaddirBufferWithinRecordBounds() async throws {
        let url = try folder()
        var expected: [String] = []
        for index in 0..<400 {
            let name = String(format: "%03d-", index) + String(repeating: "n", count: 200) + ".md"
            FileManager.default.createFile(atPath: url.appendingPathComponent(name).path, contents: Data("x".utf8))
            expected.append(name)
        }
        expected.sort { $0.localizedStandardCompare($1) == .orderedAscending }
        let preview = await SourcePreview.load(url, maxEntries: 500, maxScannedEntries: 500)
        XCTAssertEqual(preview, .folder(entries: expected, more: 0, truncated: false))
        let contained = await SourcePreview.load(url, inWorkspace: url, maxEntries: 500, maxScannedEntries: 500)
        XCTAssertEqual(contained, .folder(entries: expected, more: 0, truncated: false))
    }

    private func record(_ name: [UInt8], reclen: Int? = nil, namlen: Int? = nil) throws -> DirectoryEntryName {
        let nameOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_name))
        let reclenOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_reclen))
        let namlenOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_namlen))
        let size = nameOffset + name.count + 1
        let raw = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: MemoryLayout<dirent>.alignment)
        defer { raw.deallocate() }
        raw.initializeMemory(as: UInt8.self, repeating: 0, count: size)
        raw.storeBytes(of: UInt16(reclen ?? size), toByteOffset: reclenOffset, as: UInt16.self)
        let storedNamlen = namlen ?? name.count
        if MemoryLayout.size(ofValue: dirent().d_namlen) == 1 {
            raw.storeBytes(of: UInt8(storedNamlen), toByteOffset: namlenOffset, as: UInt8.self)
        } else {
            raw.storeBytes(of: UInt16(storedNamlen), toByteOffset: namlenOffset, as: UInt16.self)
        }
        name.withUnsafeBytes { raw.advanced(by: nameOffset).copyMemory(from: $0.baseAddress!, byteCount: name.count) }
        return DirectoryEntryName(record: UnsafeRawPointer(raw))
    }

    func testDecoderReadsPackedRecordAndRejectsBadNamesOrLengths() throws {
        let nameOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_name))
        XCTAssertEqual(try record(Array("notes.md".utf8)), .name("notes.md"))
        XCTAssertEqual(try record(Array("café.md".utf8)), .name("café.md"))
        XCTAssertEqual(try record(Array(".".utf8)), .dotEntry)
        XCTAssertEqual(try record(Array("..".utf8)), .dotEntry)
        for bad: [UInt8] in [[0x62, 0xFF], [0xC3, 0x28], [0xED, 0xA0, 0x80], [0x61, 0x00, 0x62]] {
            XCTAssertEqual(try record(bad), .invalidName)
        }
        for (reclen, namlen) in [(nameOffset - 1, 0), (nameOffset + 4, 5)] {
            XCTAssertEqual(try record(Array("abcd".utf8), reclen: reclen, namlen: namlen), .malformedRecord)
        }
    }
}

/// The workspace launcher is found only when it is an executable regular
/// file, never a folder or pipe that merely carries execute permission, and
/// never through a link inside the workspace's `.pi/runtime`.
final class PiLauncherDiscoveryTests: XCTestCase {
    func testOnlyExecutableRegularFileIsTheLauncher() throws {
        let manager = FileManager.default
        let project = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let runtime = project.appendingPathComponent(".pi/runtime")
        try manager.createDirectory(at: runtime, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: project) }
        let launcher = runtime.appendingPathComponent("pi")

        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project))

        try manager.createDirectory(at: launcher, withIntermediateDirectories: false)
        XCTAssertEqual(chmod(launcher.path, 0o755), 0)
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "folder")
        try manager.removeItem(at: launcher)

        XCTAssertEqual(mkfifo(launcher.path, 0o755), 0)
        XCTAssertEqual(chmod(launcher.path, 0o755), 0)
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "pipe")
        try manager.removeItem(at: launcher)

        let script = project.appendingPathComponent("pi-script")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: script)
        XCTAssertEqual(chmod(script.path, 0o644), 0)
        try manager.copyItem(at: script, to: launcher)
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "not executable")
        XCTAssertEqual(chmod(launcher.path, 0o755), 0)
        XCTAssertEqual(PiEnvironment.findPiExecutable(projectDirectory: project), launcher.path)
        try manager.removeItem(at: launcher)

        XCTAssertEqual(chmod(script.path, 0o755), 0)
        try manager.createSymbolicLink(at: launcher, withDestinationURL: script)
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "linked launcher")
    }

    /// A linked `.pi` or `.pi/runtime` folder would run a launcher from outside
    /// the workspace, so it reads as a missing runtime. A link above the project
    /// folder (as `/var -> /private/var` is) still finds the real launcher.
    func testLinkedRuntimeFoldersAreRefusedButALinkAboveTheProjectWorks() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        let elsewhere = root.appendingPathComponent("elsewhere")
        let outsideRuntime = elsewhere.appendingPathComponent(".pi/runtime")
        try manager.createDirectory(at: outsideRuntime, withIntermediateDirectories: true)
        let outsideLauncher = outsideRuntime.appendingPathComponent("pi")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: outsideLauncher)
        XCTAssertEqual(chmod(outsideLauncher.path, 0o755), 0)
        XCTAssertEqual(PiEnvironment.findPiExecutable(projectDirectory: elsewhere), outsideLauncher.path)

        let project = root.appendingPathComponent("project")
        try manager.createDirectory(at: project, withIntermediateDirectories: true)
        let piFolder = project.appendingPathComponent(".pi")
        try manager.createSymbolicLink(at: piFolder, withDestinationURL: elsewhere.appendingPathComponent(".pi"))
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "linked .pi")
        try manager.removeItem(at: piFolder)

        try manager.createDirectory(at: piFolder, withIntermediateDirectories: false)
        let runtime = piFolder.appendingPathComponent("runtime")
        try manager.createSymbolicLink(at: runtime, withDestinationURL: outsideRuntime)
        XCTAssertNil(PiEnvironment.findPiExecutable(projectDirectory: project), "linked runtime")
        try manager.removeItem(at: runtime)

        try manager.createDirectory(at: runtime, withIntermediateDirectories: false)
        let launcher = runtime.appendingPathComponent("pi")
        try manager.copyItem(at: outsideLauncher, to: launcher)
        XCTAssertEqual(chmod(launcher.path, 0o755), 0)
        XCTAssertEqual(PiEnvironment.findPiExecutable(projectDirectory: project), launcher.path)

        let linkedProject = root.appendingPathComponent("linked-project")
        try manager.createSymbolicLink(at: linkedProject, withDestinationURL: project)
        XCTAssertEqual(PiEnvironment.findPiExecutable(projectDirectory: linkedProject),
                       linkedProject.appendingPathComponent(".pi/runtime/pi").path, "link above the project")
    }
}
