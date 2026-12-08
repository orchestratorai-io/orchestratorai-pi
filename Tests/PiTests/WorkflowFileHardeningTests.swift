import Darwin
import XCTest
@testable import Pi

/// How `.pi/workflows` is listed and read for customized-workflow checks and
/// the Legal catalog: only regular UTF-8 text is parsed, links to FIFOs,
/// devices and folders are never read, a symlinked workflows folder is never
/// listed, and a dangling link at a catalog path is a blocked install.
final class WorkflowFileHardeningTests: XCTestCase {
    private func workspace(copyRecipes: Bool = false) throws -> URL {
        let manager = FileManager.default
        let project = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: project.appendingPathComponent(".pi"), withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: project) }
        let workflows = project.appendingPathComponent(".pi/workflows")
        if copyRecipes {
            let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
            try manager.copyItem(at: repo.appendingPathComponent(".pi/workflows"), to: workflows)
        } else {
            try manager.createDirectory(at: workflows, withIntermediateDirectories: false)
        }
        return project
    }

    private func workflows(_ project: URL) -> URL {
        project.appendingPathComponent(".pi/workflows")
    }

    /// Runs `work` off the main thread and fails rather than hanging when it blocks.
    private func withoutHanging<T>(_ work: @escaping @Sendable () -> T) -> T? {
        let done = expectation(description: "returns without blocking")
        nonisolated(unsafe) var result: T?
        DispatchQueue.global().async {
            result = work()
            done.fulfill()
        }
        wait(for: [done], timeout: 10)
        return result
    }

    /// An extra file naming a saved copy's workflow must block that copy. A
    /// file Pi cannot read as text cannot be cleared, so it blocks too.
    func testAliasWithNulOrInvalidUTF8BlocksSavedCopyLaunch() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        let version = try customizer.save(customizer.newDraft())
        XCTAssertEqual(customizer.savedLaunch(id: version.id)?.status, .ready)

        let alias = workflows(project).appendingPathComponent("alias.yaml")
        let declared = Data("name: \(version.id)\nflow: { kind: agent, task: Synthetic }\n".utf8)
        for damage in [Data([0x00]), Data("# ".utf8) + Data([0xFF, 0xFE]) + Data("\n".utf8)] {
            try (declared + damage).write(to: alias)
            XCTAssertEqual(customizer.savedLaunch(id: version.id)?.status, .launchBlocked)
            let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project))
            XCTAssertEqual(entry.status.label, "Launch blocked")
            XCTAssertFalse(entry.isReady)
            // Saving checks every declared name first, so it refuses rather than guessing.
            XCTAssertThrowsError(try customizer.save(customizer.newDraft())) { error in
                XCTAssertEqual(error.localizedDescription, "Workflow YAML must be UTF-8 text without NUL bytes.")
            }
            try FileManager.default.removeItem(at: alias)
            XCTAssertEqual(customizer.savedLaunch(id: version.id)?.status, .ready)
        }
    }

    /// A saved copy with a NUL byte or invalid UTF-8 never verifies, and it
    /// can still be pinned and removed because removal reads raw bytes.
    func testSavedCopyWithNulOrInvalidUTF8IsUnverifiedButRemovable() throws {
        let project = try workspace()
        let customizer = WorkflowCustomization(projectDirectory: project)
        for damage in [Data([0x00]), Data([0xC3, 0x28])] {
            let version = try customizer.save(customizer.newDraft())
            let url = workflows(project).appendingPathComponent("\(version.id).yaml")
            try (try Data(contentsOf: url) + damage).write(to: url)
            XCTAssertNil(customizer.savedLaunch(id: version.id))
            XCTAssertNotNil(customizer.unverifiedCopy(id: version.id))
            let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project))
            XCTAssertEqual(entry.status, .unverified)
            try customizer.remove(customizer.removalTicket(id: version.id))
            XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        }
    }

    /// Links to a FIFO, a character device and a folder are listed by name but
    /// never read, so nothing blocks and only their file names are reserved.
    func testSymlinksToFIFODeviceOrFolderAreNeverRead() throws {
        let project = try workspace()
        let outside = try workspace()
        let fifo = outside.appendingPathComponent("pipe")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        let folder = outside.appendingPathComponent("folder.yaml")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let manager = FileManager.default
        let targets = ["fifo-link": fifo.path, "device-link": "/dev/zero", "folder-link": folder.path]
        for (name, target) in targets {
            try manager.createSymbolicLink(
                atPath: workflows(project).appendingPathComponent("\(name).yaml").path, withDestinationPath: target
            )
        }
        // Also a FIFO placed directly in the folder under a workflow name.
        XCTAssertEqual(mkfifo(workflows(project).appendingPathComponent("raw-fifo.yml").path, 0o600), 0)

        let customizer = WorkflowCustomization(projectDirectory: project)
        let listed = withoutHanging { (try? customizer.workflowFiles())?.map(\.lastPathComponent).sorted() }
        XCTAssertEqual(listed, ["device-link.yaml", "fifo-link.yaml", "folder-link.yaml", "raw-fifo.yml"])
        let version = withoutHanging { try? customizer.save(customizer.newDraft()) }
        let saved = try XCTUnwrap(version ?? nil)
        XCTAssertEqual(withoutHanging { customizer.savedLaunch(id: saved.id)?.status }, .ready)
        let catalog = withoutHanging { LegalWorkflowCatalog.workflows(projectDirectory: project).map(\.id) }
        XCTAssertEqual(catalog?.contains(saved.id), true)
        // A saved ID taken only by a link's file name is still reserved.
        try manager.createSymbolicLink(
            atPath: workflows(project).appendingPathComponent("pi-custom-document-intake-2-v1.yaml").path,
            withDestinationPath: fifo.path
        )
        let next = withoutHanging { try? customizer.newDraft() }
        XCTAssertEqual(next??.values.slug, "document-intake-3")
    }

    /// A symlinked `.pi/workflows` or `.pi` is never listed, so a launchable
    /// workflow in a folder outside the project never reaches the catalog.
    func testSymlinkedWorkflowsOrPiFolderIsNotListed() throws {
        let outside = try workspace()
        let foreign = """
            name: outside-workflow
            doc: |-
              ```orchestrator-launch
              title: Outside Workflow
              group: tax
              ```
            flow: { kind: agent, task: Synthetic task }
            """
        try foreign.write(to: workflows(outside).appendingPathComponent("outside-workflow.yaml"), atomically: true, encoding: .utf8)
        // The fixture is launchable where it really lives.
        XCTAssertTrue(LegalWorkflowCatalog.workflows(projectDirectory: outside).contains { $0.id == "outside-workflow" })

        for linked in [".pi/workflows", ".pi"] {
            let project = try workspace()
            let manager = FileManager.default
            let link = project.appendingPathComponent(linked)
            try manager.removeItem(at: link)
            let target = linked == ".pi" ? outside.appendingPathComponent(".pi") : workflows(outside)
            try manager.createSymbolicLink(at: link, withDestinationURL: target)

            let customizer = WorkflowCustomization(projectDirectory: project)
            XCTAssertThrowsError(try customizer.workflowFiles()) { error in
                let message = error.localizedDescription
                XCTAssertTrue(message.hasPrefix("Could not access .pi/workflows safely."), message)
                XCTAssertFalse(message.contains(project.path), message)
                XCTAssertFalse(message.contains(outside.path), message)
            }
            XCTAssertNil(customizer.workflowNameIndex())
            XCTAssertFalse(LegalWorkflowCatalog.workflows(projectDirectory: project).contains { $0.id == "outside-workflow" })
        }
    }

    /// A dangling link at a catalog path is an install that cannot launch, not
    /// a workflow that is still to come.
    func testDanglingSymlinkAtCatalogPathIsLaunchBlocked() throws {
        let project = try workspace(copyRecipes: true)
        let path = workflows(project).appendingPathComponent("legal-research.yaml")
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: "legal-research", projectDirectory: project)?.status, .ready)
        try FileManager.default.removeItem(at: path)
        XCTAssertEqual(LegalWorkflowCatalog.workflow(id: "legal-research", projectDirectory: project)?.status.label, "Coming soon")
        try FileManager.default.createSymbolicLink(atPath: path.path, withDestinationPath: "missing-target.yaml")
        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: "legal-research", projectDirectory: project))
        XCTAssertEqual(entry.status.label, "Launch blocked")
        XCTAssertFalse(entry.isReady)
        XCTAssertFalse(entry.description.contains(project.path))
    }

    /// The bundled catalog and a saved copy stay launchable.
    func testBundledCatalogAndSavedCopyStayReady() throws {
        let project = try workspace(copyRecipes: true)
        let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
        let seeds = catalog.filter { !WorkflowCustomization.owns($0.id) && $0.groupId != "custom-workflows" }
        XCTAssertGreaterThanOrEqual(seeds.count, 14)
        XCTAssertTrue(seeds.allSatisfy(\.isReady), seeds.filter { !$0.isReady }.map(\.id).joined(separator: ", "))

        let customizer = WorkflowCustomization(projectDirectory: project)
        let names = Set(try customizer.workflowFiles().map(\.lastPathComponent))
        let bundled = try FileManager.default.contentsOfDirectory(atPath: workflows(project).path)
            .filter { ["yaml", "yml", "json"].contains(($0 as NSString).pathExtension) }
        XCTAssertEqual(names, Set(bundled))

        let version = try customizer.save(customizer.edit(id: "contract-review"))
        XCTAssertEqual(customizer.savedLaunch(id: version.id)?.status, .ready)
        let entry = try XCTUnwrap(LegalWorkflowCatalog.workflow(id: version.id, projectDirectory: project))
        XCTAssertTrue(entry.isReady)
        XCTAssertTrue(customizer.canLaunch(try XCTUnwrap(entry.launch)))
    }

    /// A `readdir` name that is not valid UTF-8 fails the listing closed
    /// instead of being skipped. APFS refuses such names on disk, so the
    /// decoder is exercised directly with raw bytes.
    func testNonUTF8EntryNameFailsClosed() throws {
        for raw: [UInt8] in [[0x62, 0x61, 0x64, 0xFF, 0x2E, 0x79, 0x61, 0x6D, 0x6C], [0xC3, 0x28], [0xED, 0xA0, 0x80]] {
            XCTAssertThrowsError(try WorkflowCustomization.workflowEntryName(raw)) { error in
                XCTAssertEqual(error.localizedDescription, "Could not access .pi/workflows safely. A file name is not valid UTF-8.")
            }
        }
        XCTAssertEqual(try WorkflowCustomization.workflowEntryName(Array("contract-review.yaml".utf8)), "contract-review.yaml")
        XCTAssertEqual(try WorkflowCustomization.workflowEntryName(Array("café.yaml".utf8)), "café.yaml")
        XCTAssertNil(try WorkflowCustomization.workflowEntryName(Array(".".utf8)))
        XCTAssertNil(try WorkflowCustomization.workflowEntryName(Array("..".utf8)))
    }

    /// A packed `readdir` record of exactly `d_name` offset + name + NUL bytes,
    /// far shorter than a full `dirent`, is decoded from its own bytes only;
    /// lengths that overrun the record fail closed instead of reading past it.
    func testPackedDirentRecordIsReadWithinItsLength() throws {
        let nameOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_name))
        let reclenOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_reclen))
        let namlenOffset = try XCTUnwrap(MemoryLayout<dirent>.offset(of: \dirent.d_namlen))
        XCTAssertLessThan(nameOffset + 64, MemoryLayout<dirent>.size)

        func record(_ name: [UInt8], reclen: Int? = nil, namlen: Int? = nil) throws -> String? {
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
            return try WorkflowCustomization.workflowEntryName(UnsafeRawPointer(raw))
        }

        XCTAssertEqual(try record(Array("w.yaml".utf8)), "w.yaml")
        XCTAssertEqual(try record(Array("café.yaml".utf8)), "café.yaml")
        XCTAssertNil(try record(Array(".".utf8)))
        XCTAssertNil(try record(Array("..".utf8)))
        XCTAssertThrowsError(try record([0x62, 0xFF])) { error in
            XCTAssertEqual(error.localizedDescription, "Could not access .pi/workflows safely. A file name is not valid UTF-8.")
        }
        for (reclen, namlen) in [(nameOffset - 1, 0), (nameOffset + 4, 5)] {
            XCTAssertThrowsError(try record(Array("abcd".utf8), reclen: reclen, namlen: namlen)) { error in
                XCTAssertEqual(error.localizedDescription, "Could not access .pi/workflows safely. A folder entry could not be read.")
            }
        }
    }

    /// More entries than the cap fail the listing, the name index and saving
    /// closed; at the cap everything still lists.
    func testWorkflowFolderOverEntryCapFailsClosed() throws {
        let project = try workspace()
        let cap = WorkflowCustomization.maxWorkflowDirectoryEntries
        XCTAssertEqual(cap, 500)
        let manager = FileManager.default
        for n in 0..<cap {
            XCTAssertTrue(manager.createFile(atPath: workflows(project).appendingPathComponent("w\(n).yaml").path, contents: Data()))
        }
        let customizer = WorkflowCustomization(projectDirectory: project)
        XCTAssertEqual(try customizer.workflowFiles().count, cap)
        XCTAssertNotNil(customizer.workflowNameIndex())

        XCTAssertTrue(manager.createFile(atPath: workflows(project).appendingPathComponent("notes.txt").path, contents: Data()))
        XCTAssertThrowsError(try customizer.workflowFiles()) { error in
            XCTAssertEqual(error.localizedDescription, "Could not access .pi/workflows safely. It holds more than \(cap) entries.")
        }
        XCTAssertNil(customizer.workflowNameIndex())
        XCTAssertThrowsError(try customizer.save(customizer.newDraft()))
    }

    /// A symlinked `.pi/workflows` or `.pi` pointing at a folder outside the
    /// project that holds real seed workflows never shows them as Ready, and
    /// custom workflows there are refused too.
    func testSymlinkedWorkflowsOrPiFolderNeverMarksOutsideSeedReady() throws {
        let outside = try workspace(copyRecipes: true)
        let foreign = """
            name: outside-workflow
            doc: |-
              ```orchestrator-launch
              title: Outside Workflow
              group: tax
              ```
            flow: { kind: agent, task: Synthetic task }
            """
        try foreign.write(to: workflows(outside).appendingPathComponent("outside-workflow.yaml"), atomically: true, encoding: .utf8)
        // The seeds are Ready where they really live.
        let real = LegalWorkflowCatalog.workflows(projectDirectory: outside)
        XCTAssertEqual(real.first { $0.id == "contract-review" }?.status, .ready)
        XCTAssertTrue(real.contains { $0.id == "outside-workflow" })

        for linked in [".pi/workflows", ".pi"] {
            let project = try workspace()
            let manager = FileManager.default
            let link = project.appendingPathComponent(linked)
            try manager.removeItem(at: link)
            let target = linked == ".pi" ? outside.appendingPathComponent(".pi") : workflows(outside)
            try manager.createSymbolicLink(at: link, withDestinationURL: target)

            let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
            let contract = try XCTUnwrap(catalog.first { $0.id == "contract-review" }, linked)
            XCTAssertEqual(contract.status, .launchBlocked, linked)
            XCTAssertFalse(contract.isReady, linked)
            XCTAssertNil(contract.launch, linked)
            XCTAssertFalse(catalog.contains { $0.isReady }, linked)
            XCTAssertFalse(catalog.contains { $0.id == "outside-workflow" }, linked)
            XCTAssertNil(LegalWorkflowCatalog.workflow(id: "outside-workflow", projectDirectory: project))
            XCTAssertNil(WorkflowCustomization(projectDirectory: project).launchFiles(named: ["contract-review.yaml"]))
        }
    }

    /// Seeds read through the pinned folder match the path-based loader for
    /// every shipped seed, and a project without `.pi/workflows` shows them as
    /// Coming soon rather than blocked.
    func testPinnedSeedLoadingMatchesShippedWorkflows() throws {
        let project = try workspace(copyRecipes: true)
        let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
        let files = try FileManager.default.contentsOfDirectory(atPath: workflows(project).path).filter { $0.hasSuffix(".yaml") }
        let pinned = try XCTUnwrap(WorkflowCustomization(projectDirectory: project).launchFiles(named: files))
        for name in files {
            let direct = WorkflowLaunchSpec.load(from: workflows(project).appendingPathComponent(name))
            XCTAssertEqual(pinned[name]?.exists, true, name)
            XCTAssertEqual(pinned[name]?.spec?.workflowName, direct?.workflowName, name)
            XCTAssertEqual(pinned[name]?.spec?.title, direct?.title, name)
        }
        XCTAssertGreaterThanOrEqual(catalog.filter(\.isReady).count, 14)

        let empty = try workspace()
        try FileManager.default.removeItem(at: workflows(empty))
        let bare = LegalWorkflowCatalog.workflows(projectDirectory: empty)
        XCTAssertEqual(bare.first { $0.id == "contract-review" }?.status, .comingSoon)
        XCTAssertFalse(bare.contains { $0.isReady })
    }
}
