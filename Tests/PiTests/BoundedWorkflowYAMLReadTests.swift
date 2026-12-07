import XCTest
@testable import Pi

/// Workflow launch metadata is read only from a small regular YAML file: a
/// link, folder, pipe, oversized file, NUL byte or invalid UTF-8 gives no
/// launch spec, a pipe never stalls the catalog, and nothing reports the
/// account's home path. The shipped and user-authored workflows load as before.
final class BoundedWorkflowYAMLReadTests: XCTestCase {
    private var root: URL!
    private var project: URL!
    private var workflows: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        project = root.appendingPathComponent("project", isDirectory: true)
        workflows = project.appendingPathComponent(".pi/workflows", isDirectory: true)
        try FileManager.default.createDirectory(at: workflows, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var repoRoot: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    private func workflowYAML(name: String, group: String = "tax") -> String {
        """
        name: \(name)
        description: d
        params:
          - { name: document }
        doc: |-
          Notes.

          ```orchestrator-launch
          group: \(group)
          ```
        profile: p
        task: t

        """
    }

    private func write(_ text: String, to name: String) throws -> URL {
        let url = workflows.appendingPathComponent(name)
        try Data(text.utf8).write(to: url)
        return url
    }

    /// Runs `work` off the main thread. If it is still blocked on `fifo` after a
    /// few seconds, a writer is opened and closed to release it, and the test fails.
    private func withoutBlocking<T>(on fifo: URL, file: StaticString = #filePath, line: UInt = #line,
                                    _ work: @escaping () -> T) -> T? {
        let done = expectation(description: "returned without waiting for a writer")
        var result: T?
        DispatchQueue.global().async {
            result = work()
            done.fulfill()
        }
        if XCTWaiter().wait(for: [done], timeout: 3) != .completed {
            XCTFail("blocked waiting on a pipe", file: file, line: line)
            let writer = open(fifo.path, O_WRONLY | O_NONBLOCK)
            if writer >= 0 { close(writer) }
            _ = XCTWaiter().wait(for: [done], timeout: 5)
        }
        return result
    }

    private func assertNoHostPath(_ catalog: [WorkflowDefinition], file: StaticString = #filePath, line: UInt = #line) {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        for entry in catalog {
            for text in [entry.id, entry.title, entry.description, entry.groupId, entry.status.label] {
                XCTAssertFalse(text.contains(root.lastPathComponent), text, file: file, line: line)
                XCTAssertFalse(text.contains(home), text, file: file, line: line)
            }
        }
    }

    // MARK: Refused files

    func testOversizedYAMLIsRefusedButTheCapItselfStillLoads() throws {
        let base = workflowYAML(name: "contract-review", group: "document-management")
        let cap = WorkflowLaunchSpec.maximumYAMLBytes
        XCTAssertEqual(cap, 256 * 1024)
        let padding = { (size: Int) in base + "#" + String(repeating: " ", count: size - base.utf8.count - 2) + "\n" }

        let url = try write(padding(cap), to: "contract-review.yaml")
        XCTAssertEqual(try Data(contentsOf: url).count, cap)
        let atCap = try XCTUnwrap(WorkflowLaunchSpec.load(from: url))
        XCTAssertEqual(atCap, WorkflowLaunchSpec.parse(yaml: base))

        _ = try write(padding(cap + 1), to: "contract-review.yaml")
        XCTAssertEqual(try Data(contentsOf: url).count, cap + 1)
        XCTAssertNil(WorkflowLaunchSpec.load(from: url))
        let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
        let entry = try XCTUnwrap(catalog.first { $0.id == "contract-review" })
        XCTAssertNil(entry.launch)
        XCTAssertEqual(entry.status, .launchBlocked)
        assertNoHostPath(catalog)
    }

    func testSymlinkedYAMLIsRefusedEvenWhenItsTargetIsValid() throws {
        let outside = root.appendingPathComponent("outside.yaml")
        try Data(workflowYAML(name: "contract-review", group: "document-management").utf8).write(to: outside)
        XCTAssertNotNil(WorkflowLaunchSpec.load(from: outside))
        let link = workflows.appendingPathComponent("contract-review.yaml")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
        XCTAssertNil(WorkflowLaunchSpec.load(from: link))

        let extra = workflows.appendingPathComponent("tax-review.yaml")
        let extraTarget = root.appendingPathComponent("tax.yaml")
        try Data(workflowYAML(name: "tax-review").utf8).write(to: extraTarget)
        try FileManager.default.createSymbolicLink(at: extra, withDestinationURL: extraTarget)
        XCTAssertNil(WorkflowLaunchSpec.load(from: extra))

        let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
        let seed = try XCTUnwrap(catalog.first { $0.id == "contract-review" })
        XCTAssertNil(seed.launch)
        XCTAssertFalse(seed.isReady)
        XCTAssertFalse(catalog.contains { $0.id == "tax-review" })
        assertNoHostPath(catalog)
    }

    func testFolderAndPipeAreRefusedWithoutWaiting() throws {
        let folder = workflows.appendingPathComponent("contract-review.yaml", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        XCTAssertNil(WorkflowLaunchSpec.load(from: folder))

        let fifo = workflows.appendingPathComponent("tax-review.yaml")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        let loaded = withoutBlocking(on: fifo) { WorkflowLaunchSpec.load(from: fifo) }
        XCTAssertNil(loaded.flatMap { $0 })

        let catalog = withoutBlocking(on: fifo) { LegalWorkflowCatalog.workflows(projectDirectory: self.project) }
        let entries = try XCTUnwrap(catalog)
        XCTAssertNil(try XCTUnwrap(entries.first { $0.id == "contract-review" }).launch)
        XCTAssertFalse(entries.contains { $0.id == "tax-review" })
        assertNoHostPath(entries)
        var info = stat()
        XCTAssertEqual(lstat(fifo.path, &info), 0)
        XCTAssertEqual(info.st_mode & S_IFMT, S_IFIFO, "the pipe is left in place")
    }

    func testNULByteIsRefused() throws {
        let text = workflowYAML(name: "tax-review") + "# trailing\u{0}note\n"
        let url = try write(text, to: "tax-review.yaml")
        XCTAssertTrue(try Data(contentsOf: url).contains(0))
        XCTAssertNil(WorkflowLaunchSpec.load(from: url))
        XCTAssertFalse(LegalWorkflowCatalog.workflows(projectDirectory: project).contains { $0.id == "tax-review" })
    }

    func testInvalidUTF8IsRefusedNotRepaired() throws {
        let url = workflows.appendingPathComponent("tax-review.yaml")
        var bytes = Data(workflowYAML(name: "tax-review").utf8)
        bytes.append(contentsOf: Array("# bad ".utf8) + [0xC3, 0x28, 0xFF, 0x0A])
        try bytes.write(to: url)
        XCTAssertNil(String(data: bytes, encoding: .utf8))
        XCTAssertNil(WorkflowLaunchSpec.load(from: url))
        XCTAssertFalse(LegalWorkflowCatalog.workflows(projectDirectory: project).contains { $0.id == "tax-review" })
    }

    // MARK: Valid files keep working

    func testShippedWorkflowsLoadExactlyAsTheirParsedText() throws {
        let shipped = repoRoot.appendingPathComponent(".pi/workflows")
        let files = try FileManager.default.contentsOfDirectory(at: shipped, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "yaml" }
        XCTAssertFalse(files.isEmpty)
        var ready = 0
        for url in files {
            let expected = WorkflowLaunchSpec.parse(yaml: try String(contentsOf: url, encoding: .utf8))
            XCTAssertEqual(WorkflowLaunchSpec.load(from: url), expected, url.lastPathComponent)
            if expected != nil { ready += 1 }
        }
        XCTAssertGreaterThan(ready, 0)
        for seed in ["contract-review", "deal-memo", "due-diligence"] {
            XCTAssertNotNil(WorkflowLaunchSpec.load(from: shipped.appendingPathComponent("\(seed).yaml")), seed)
        }
    }

    func testUserAuthoredWorkflowIsStillListedAndReady() throws {
        _ = try write(workflowYAML(name: "tax-review"), to: "my-tax.yaml")
        _ = try write(workflowYAML(name: "contract-review", group: "document-management"), to: "contract-review.yaml")
        let catalog = LegalWorkflowCatalog.workflows(projectDirectory: project)
        XCTAssertTrue(try XCTUnwrap(catalog.first { $0.id == "tax-review" }).isReady)
        XCTAssertTrue(try XCTUnwrap(catalog.first { $0.id == "contract-review" }).isReady)
    }
}
