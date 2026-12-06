import XCTest
@testable import Pi

final class ReportExportTests: XCTestCase {
    func testMatterExportProtectsTheStoredRecordAndBatchPaths() throws {
        let project = FileManager.default.temporaryDirectory.appendingPathComponent("project", isDirectory: true)
        let batch = project.appendingPathComponent("batch")
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: """
        name: persistent-case-team
        params:
          - { name: target, required: true }
        doc: |-
          ```orchestrator-launch
          file: { kind: folder, param: target }
          ```
        """))
        let run = RunRecord(
            id: "matter-run", workflow: "persistent-case-team", title: "Matter",
            sourceDocument: nil, params: ["target": "batch", "matter_record": "records/matter.md"],
            model: nil, piRunId: nil, status: "completed", error: nil, resultMarkdown: nil,
            agents: nil, resumes: 0, createdAt: "", startedAt: nil, completedAt: nil, updatedAt: ""
        )
        let record = project.appendingPathComponent("records/matter.md")
        let protectedFiles = ReportExport.protectedFiles(for: run, launch: launch, project: project)
        XCTAssertEqual(protectedFiles, [batch, record])
        XCTAssertEqual(ReportExport.save("Report", to: record, protecting: protectedFiles, identity: { _ in
            XCTFail("The recorded path can be rejected without a filesystem lookup")
            return nil
        }, write: { _, _ in XCTFail("The living record must not be replaced") }), .sourceFile)
    }

    func testMatchingFileIdentityBlocksTheWrite() {
        let root = FileManager.default.temporaryDirectory
        let source = root.appendingPathComponent("source.md")
        let destination = root.appendingPathComponent("report.md")
        let identity = ReportExport.FileIdentity(device: 1, inode: 2)
        XCTAssertEqual(ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            identity
        }, write: { _, _ in XCTFail("An identity match must block the write") }), .sourceFile)
    }

    func testUnverifiedDestinationAndWriteFailureReturnSanitizedDiagnostics() {
        let root = FileManager.default.temporaryDirectory
        let source = root.appendingPathComponent("source.md")
        let destination = root.appendingPathComponent("report.md")
        let error = CocoaError(.fileWriteUnknown, userInfo: [NSFilePathErrorKey: destination.path])
        let checkFailure = ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            throw error
        }, write: { _, _ in XCTFail("An unverified destination must block the write") })
        XCTAssertEqual(checkFailure, .destinationCheck)
        XCTAssertFalse(checkFailure?.rawValue.contains(destination.path) ?? true)

        let writeFailure = ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            nil
        }, write: { _, _ in throw error })
        XCTAssertEqual(writeFailure, .writeFailed)
        XCTAssertFalse(writeFailure?.rawValue.contains(destination.path) ?? true)
    }

    func testSavesAndReplacesASeparateReportInTheSameDirectory() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appendingPathComponent("source.md")
        let report = root.appendingPathComponent("report.md")
        try "Source".write(to: source, atomically: true, encoding: .utf8)

        XCTAssertNil(ReportExport.save("First report", to: report, protecting: [source]))
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "First report")
        XCTAssertNil(ReportExport.save("Revised report", to: report, protecting: [source]))
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "Revised report")
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "Source")
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: root.path)), ["report.md", "source.md"])
    }
}
