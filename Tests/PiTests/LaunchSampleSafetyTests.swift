import XCTest
import Yams
@testable import Pi

/// A workflow's demo samples must name something inside the project. The
/// launch block drops a sample whose path is absolute, climbs with `..`,
/// carries `.`, NUL or empty segments; and the sample check walks the path
/// below the project without following links, so a linked folder or sample,
/// or a pipe at the sample path, is never offered. A project reached through
/// a link above it (such as `/var -> /private/var`) still works.
final class LaunchSampleSafetyTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    private var repoRoot: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    private func openDescriptorCount() -> Int {
        (try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? 0
    }

    private func spec(samplePaths: [String]) -> WorkflowLaunchSpec? {
        let quoted = samplePaths.map { path -> String in
            let escaped = path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
                .replacingOccurrences(of: "\0", with: "\\0")
            return "    - { title: s, path: \"\(escaped)\" }"
        }.joined(separator: "\n")
        let block = "file: { kind: file }\nsamples:\n\(quoted)\n"
        let doc = "```orchestrator-launch\n\(block)```\n"
        let root: [String: Any] = ["name": "w", "task": "t", "doc": doc]
        let yaml = try? Yams.dump(object: root)
        return yaml.flatMap { WorkflowLaunchSpec.parse(yaml: $0) }
    }

    /// A project with `docs/a.md` and `docs/batch/one.md`.
    private func project(_ name: String = "project") throws -> URL {
        let project = root.appendingPathComponent(name, isDirectory: true)
        let batch = project.appendingPathComponent("docs/batch", isDirectory: true)
        try FileManager.default.createDirectory(at: batch, withIntermediateDirectories: true)
        try Data("a".utf8).write(to: project.appendingPathComponent("docs/a.md"))
        try Data("b".utf8).write(to: batch.appendingPathComponent("one.md"))
        return project
    }

    // MARK: Path validation in the launch block

    func testUnsafeSamplePathsAreDroppedFromTheLaunchCard() throws {
        let unsafe = ["", "/etc/hosts", "../outside.md", "docs/../../outside.md", "docs/..", "./docs/a.md",
                      "docs/./a.md", ".", "..", "/docs/a.md", "docs/", "docs//a.md", "docs/a\0.md", "docs/\0"]
        for path in unsafe {
            let parsed = try XCTUnwrap(spec(samplePaths: [path]), "the workflow itself still parses")
            XCTAssertEqual(parsed.samples, [], "unsafe sample path is dropped: \(path.debugDescription)")
            XCTAssertFalse(WorkflowLaunchSpec.isValidSamplePath(path), path.debugDescription)
        }
        let mixed = try XCTUnwrap(spec(samplePaths: ["../x.md", "docs/a.md", "/etc/hosts", "docs/batch"]))
        XCTAssertEqual(mixed.samples.map(\.relativePath), ["docs/a.md", "docs/batch"])
    }

    func testSafeSamplePathsAreKept() throws {
        let safe = ["a.md", "docs/a.md", "docs/batch", "fixtures/onboarding/routing-memo.md", "dir.with.dots/..a/b..md"]
        let parsed = try XCTUnwrap(spec(samplePaths: safe))
        XCTAssertEqual(parsed.samples.map(\.relativePath), safe)
    }

    /// Every sample shipped in `.pi/workflows` passes both the path rule and the pinned check.
    func testShippedWorkflowSamplesAreValidAndFound() throws {
        let workflows = repoRoot.appendingPathComponent(".pi/workflows")
        let names = try FileManager.default.contentsOfDirectory(atPath: workflows.path).filter { $0.hasSuffix(".yaml") }
        var checked = 0
        for name in names.sorted() {
            let text = try String(contentsOf: workflows.appendingPathComponent(name), encoding: .utf8)
            guard text.contains("samples:") else { continue }
            let launch = try XCTUnwrap(WorkflowLaunchSpec.load(named: name, projectDirectory: repoRoot), name)
            XCTAssertFalse(launch.samples.isEmpty, "\(name) keeps its samples")
            for sample in launch.samples {
                XCTAssertNotNil(LaunchSampleProbe.kind(of: sample.relativePath, in: repoRoot),
                                "\(name): \(sample.relativePath) is found")
                checked += 1
            }
        }
        XCTAssertGreaterThan(checked, 0)
    }

    // MARK: Pinned check below the project

    func testRealFileAndFolderAreFoundIncludingThroughALinkAboveTheProject() throws {
        let project = try project()
        XCTAssertEqual(LaunchSampleProbe.kind(of: "docs/a.md", in: project), .file)
        XCTAssertEqual(LaunchSampleProbe.kind(of: "docs/batch", in: project), .folder)
        XCTAssertEqual(LaunchSampleProbe.kind(of: "docs/batch/one.md", in: project), .file)
        XCTAssertNil(LaunchSampleProbe.kind(of: "docs/missing.md", in: project))
        // The temporary folder sits under `/var -> /private/var`; both spellings work.
        XCTAssertEqual(LaunchSampleProbe.kind(of: "docs/a.md", in: project.resolvingSymlinksInPath()), .file)
        let alias = root.appendingPathComponent("alias", isDirectory: true)
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: project)
        XCTAssertEqual(LaunchSampleProbe.kind(of: "docs/batch", in: alias), .folder)
    }

    func testTraversalAbsoluteAndNulPathsAreRefusedEvenWhenTheTargetExists() throws {
        let project = try project()
        _ = try self.project("sibling")
        XCTAssertTrue(FileManager.default.fileExists(atPath: project.appendingPathComponent("../sibling/docs/a.md").path))
        let before = openDescriptorCount()
        for path in ["../sibling/docs/a.md", "docs/../../sibling/docs/a.md", "/etc/hosts", "docs/a.md\0",
                     "docs//a.md", "./docs/a.md", "docs/", ""] {
            XCTAssertNil(LaunchSampleProbe.kind(of: path, in: project), path.debugDescription)
        }
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testLinkedIntermediateFolderIsRefused() throws {
        let project = try project()
        let outside = try self.project("outside")
        try FileManager.default.createSymbolicLink(at: project.appendingPathComponent("linked"),
                                                   withDestinationURL: outside.appendingPathComponent("docs"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: project.appendingPathComponent("linked/a.md").path),
                      "the link resolves to a real file outside the project")
        let before = openDescriptorCount()
        XCTAssertNil(LaunchSampleProbe.kind(of: "linked/a.md", in: project))
        XCTAssertNil(LaunchSampleProbe.kind(of: "linked/batch/one.md", in: project))
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testLinkedSampleFileAndFolderAreRefused() throws {
        let project = try project()
        let outside = try self.project("outside")
        let docs = project.appendingPathComponent("docs")
        try FileManager.default.createSymbolicLink(at: docs.appendingPathComponent("file-link.md"),
                                                   withDestinationURL: outside.appendingPathComponent("docs/a.md"))
        try FileManager.default.createSymbolicLink(at: docs.appendingPathComponent("folder-link"),
                                                   withDestinationURL: outside.appendingPathComponent("docs/batch"))
        try FileManager.default.createSymbolicLink(at: docs.appendingPathComponent("inner-link.md"),
                                                   withDestinationURL: docs.appendingPathComponent("a.md"))
        let before = openDescriptorCount()
        for path in ["docs/file-link.md", "docs/folder-link", "docs/inner-link.md"] {
            XCTAssertTrue(FileManager.default.fileExists(atPath: project.appendingPathComponent(path).path), path)
            XCTAssertNil(LaunchSampleProbe.kind(of: path, in: project), path)
        }
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testPipeAtTheSamplePathIsRefusedWithoutWaiting() throws {
        let project = try project()
        let fifo = project.appendingPathComponent("docs/pipe.md")
        XCTAssertEqual(mkfifo(fifo.path, 0o600), 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: fifo.path))
        let before = openDescriptorCount()
        let result = withoutBlocking(on: fifo) { LaunchSampleProbe.kind(of: "docs/pipe.md", in: project) }
        XCTAssertNil(result ?? nil)
        XCTAssertEqual(openDescriptorCount(), before, "no descriptor is left open")
    }

    func testDeviceAtTheSamplePathIsRefused() throws {
        let project = try project()
        try FileManager.default.createSymbolicLink(at: project.appendingPathComponent("docs/null"),
                                                   withDestinationURL: URL(fileURLWithPath: "/dev/null"))
        XCTAssertNil(LaunchSampleProbe.kind(of: "docs/null", in: project))
        // `/dev` itself as the project: a real device leaf is refused by type, not just as a link.
        XCTAssertNil(LaunchSampleProbe.kind(of: "null", in: URL(fileURLWithPath: "/dev")))
    }
}
