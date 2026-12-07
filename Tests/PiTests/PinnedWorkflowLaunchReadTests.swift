import XCTest
@testable import Pi

/// `WorkflowLaunchSpec.load` reads `.pi/workflows/<name>.yaml` through one
/// pinned walk: a link planted at `.pi` or `.pi/workflows` is refused rather
/// than followed to a workflow outside the project, while a project reached
/// through a system link above it (such as `/var -> /private/var`) still loads.
final class PinnedWorkflowLaunchReadTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private let yaml = "name: outside-workflow\ndescription: d\nprofile: p\ntask: t\n"

    /// A real `.pi/workflows/<name>.yaml` tree under `folder`.
    private func realTree(_ folder: String) throws -> URL {
        let pi = root.appendingPathComponent(folder, isDirectory: true).appendingPathComponent(".pi", isDirectory: true)
        let workflows = pi.appendingPathComponent("workflows", isDirectory: true)
        try FileManager.default.createDirectory(at: workflows, withIntermediateDirectories: true)
        try Data(yaml.utf8).write(to: workflows.appendingPathComponent("w.yaml"))
        return pi
    }

    private func openDescriptorCount() -> Int {
        (try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? 0
    }

    func testRealProjectLoadsIncludingThroughALinkedTemporaryFolder() throws {
        _ = try realTree("project")
        let project = root.appendingPathComponent("project", isDirectory: true)
        let file = project.appendingPathComponent(".pi/workflows/w.yaml")
        XCTAssertEqual(WorkflowLaunchSpec.load(from: file)?.workflowName, "outside-workflow")
        XCTAssertEqual(WorkflowLaunchSpec.load(named: "w.yaml", projectDirectory: project)?.workflowName, "outside-workflow")
        // The resolved and unresolved spellings of the project both work.
        let resolved = project.resolvingSymlinksInPath().appendingPathComponent(".pi/workflows/w.yaml")
        XCTAssertEqual(WorkflowLaunchSpec.load(from: resolved)?.workflowName, "outside-workflow")
        // A link above the project, set up by the user, is still followed.
        let alias = root.appendingPathComponent("alias", isDirectory: true)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: project)
        XCTAssertEqual(WorkflowLaunchSpec.load(from: alias.appendingPathComponent(".pi/workflows/w.yaml"))?.workflowName,
                       "outside-workflow")
    }

    func testLinkedPiFolderIsRefused() throws {
        let outside = try realTree("outside")
        let project = root.appendingPathComponent("project", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: project.appendingPathComponent(".pi"), withDestinationURL: outside)
        let file = project.appendingPathComponent(".pi/workflows/w.yaml")
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "the link resolves to a valid workflow")
        let before = openDescriptorCount()
        XCTAssertNil(WorkflowLaunchSpec.load(from: file))
        XCTAssertNil(WorkflowLaunchSpec.load(named: "w.yaml", projectDirectory: project))
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testLinkedWorkflowsFolderIsRefused() throws {
        let outside = try realTree("outside")
        let pi = root.appendingPathComponent("project/.pi", isDirectory: true)
        try FileManager.default.createDirectory(at: pi, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: pi.appendingPathComponent("workflows"),
                                                   withDestinationURL: outside.appendingPathComponent("workflows"))
        let file = pi.appendingPathComponent("workflows/w.yaml")
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "the link resolves to a valid workflow")
        let before = openDescriptorCount()
        XCTAssertNil(WorkflowLaunchSpec.load(from: file))
        XCTAssertNil(WorkflowLaunchSpec.load(named: "w.yaml", projectDirectory: root.appendingPathComponent("project")))
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testLinkedFileAndOddNamesAreRefused() throws {
        let outside = try realTree("outside")
        let pi = try realTree("project")
        let link = pi.appendingPathComponent("workflows/linked.yaml")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside.appendingPathComponent("workflows/w.yaml"))
        XCTAssertNil(WorkflowLaunchSpec.load(from: link))
        let project = root.appendingPathComponent("project", isDirectory: true)
        XCTAssertNil(WorkflowLaunchSpec.load(named: "linked.yaml", projectDirectory: project))
        for name in ["", ".", "..", "../w.yaml", "sub/w.yaml", "w\u{0}.yaml"] {
            XCTAssertNil(WorkflowLaunchSpec.load(named: name, projectDirectory: project), name)
        }
        XCTAssertNil(WorkflowLaunchSpec.load(named: "missing.yaml", projectDirectory: project))
    }
}
