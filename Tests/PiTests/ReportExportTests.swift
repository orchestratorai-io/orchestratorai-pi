import XCTest
@testable import Pi

@MainActor
final class ReportExportTests: XCTestCase {
    func testMatterExportProtectsTheStoredRecordAndBatchPaths() async throws {
        let project = FileManager.default.temporaryDirectory.appendingPathComponent("project", isDirectory: true)
        let batch = project.appendingPathComponent("batch")
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: """
        name: persistent-case-team
        task: Review the matter record.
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
        let problem = await ReportExport.save("Report", to: record, protecting: protectedFiles, identity: { _ in
            XCTFail("The recorded path can be rejected without a filesystem lookup")
            return nil
        }, write: { _, _ in XCTFail("The living record must not be replaced") })
        XCTAssertEqual(problem, .sourceFile)
    }

    func testMatchingFileIdentityBlocksTheWrite() async {
        let root = FileManager.default.temporaryDirectory
        let source = root.appendingPathComponent("source.md")
        let destination = root.appendingPathComponent("report.md")
        let identity = ReportExport.FileIdentity(device: 1, inode: 2)
        let problem = await ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            identity
        }, write: { _, _ in XCTFail("An identity match must block the write") })
        XCTAssertEqual(problem, .sourceFile)
    }

    func testUnverifiedDestinationAndWriteFailureReturnSanitizedDiagnostics() async {
        let root = FileManager.default.temporaryDirectory
        let source = root.appendingPathComponent("source.md")
        let destination = root.appendingPathComponent("report.md")
        let error = CocoaError(.fileWriteUnknown, userInfo: [NSFilePathErrorKey: destination.path])
        let checkFailure = await ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            XCTAssertFalse(Thread.isMainThread)
            throw error
        }, write: { _, _ in XCTFail("An unverified destination must block the write") })
        XCTAssertEqual(checkFailure, .destinationCheck)
        XCTAssertFalse(checkFailure?.rawValue.contains(destination.path) ?? true)

        let writeFailure = await ReportExport.save("Report", to: destination, protecting: [source], identity: { _ in
            nil
        }, write: { _, _ in
            XCTAssertFalse(Thread.isMainThread)
            throw error
        })
        XCTAssertEqual(writeFailure, .writeFailed)
        XCTAssertFalse(writeFailure?.rawValue.contains(destination.path) ?? true)
    }

    func testSavesAndReplacesASeparateReportInTheSameDirectory() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appendingPathComponent("source.md")
        let report = root.appendingPathComponent("report.md")
        try "Source".write(to: source, atomically: true, encoding: .utf8)

        let firstSave = await ReportExport.save("First report", to: report, protecting: [source])
        XCTAssertNil(firstSave)
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "First report")
        try FileManager.default.setAttributes([.posixPermissions: 0o640], ofItemAtPath: report.path)
        let revisedSave = await ReportExport.save("Revised report", to: report, protecting: [source])
        XCTAssertNil(revisedSave)
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "Revised report")
        let attributes = try FileManager.default.attributesOfItem(atPath: report.path)
        XCTAssertEqual(attributes[.posixPermissions] as? NSNumber, 0o640)
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "Source")
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: root.path)), ["report.md", "source.md"])
    }

    func testExportCanRetryAfterDestinationFolderBecomesAvailable() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appendingPathComponent("source.md")
        try "Source".write(to: source, atomically: true, encoding: .utf8)
        let destinationFolder = root.appendingPathComponent("exports", isDirectory: true)
        let destination = destinationFolder.appendingPathComponent("report.md")

        let failedSave = await ReportExport.save("Report", to: destination, protecting: [source])
        XCTAssertEqual(failedSave, .writeFailed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: destination.path))

        try FileManager.default.createDirectory(at: destinationFolder, withIntermediateDirectories: false)
        let retriedSave = await ReportExport.save("Report", to: destination, protecting: [source])
        XCTAssertNil(retriedSave)
        XCTAssertEqual(try String(contentsOf: destination, encoding: .utf8), "Report")
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "Source")
    }

    func testFlushFailureKeepsTheExistingReportAndRemovesTheStagedFile() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let report = root.appendingPathComponent("report.md")
        try "Existing report".write(to: report, atomically: true, encoding: .utf8)
        let revision = "Revised report with résumé"

        let problem = await ReportExport.save(revision, to: report, protecting: [], write: { markdown, destination in
            try ReportExport.writeAtomically(markdown, to: destination, synchronize: { handle in
                XCTAssertFalse(Thread.isMainThread)
                XCTAssertEqual(try handle.offset(), UInt64(revision.utf8.count))
                XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "Existing report")
                throw POSIXError(.EIO)
            })
        })

        XCTAssertEqual(problem, .writeFailed)
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "Existing report")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), ["report.md"])
    }

    func testRenameFailureLeavesNoStagedReport() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let destination = root.appendingPathComponent("report.md", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)

        let problem = await ReportExport.save("Report", to: destination, protecting: [])

        XCTAssertEqual(problem, .writeFailed)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), ["report.md"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: destination.path), [])
    }

    func testExportSessionRetainsTheReportAfterAFailedSaveAndCancelledRetry() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appendingPathComponent("source.md")
        let missing = root.appendingPathComponent("missing/report.md")
        let recovered = root.appendingPathComponent("recovered.md")
        try "Source".write(to: source, atomically: true, encoding: .utf8)
        let report = ReportExport.Request(markdown: "Historical revision", filename: "report-v1.md",
                                          protectedFiles: [source])
        let session = ReportExport.Session()

        await session.save(report) { filename in
            XCTAssertEqual(filename, "report-v1.md")
            XCTAssertTrue(session.isBusy)
            // Another click while the destination picker is up cannot start a save.
            await session.save(report) { _ in
                XCTFail("Only one destination picker may be open")
                return recovered
            }
            return missing
        }
        XCTAssertEqual(session.problem, .writeFailed)
        XCTAssertFalse(session.isBusy)
        XCTAssertFalse(FileManager.default.fileExists(atPath: missing.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: recovered.path))

        await session.retry { _ in nil }
        XCTAssertEqual(session.problem, .writeFailed)
        await session.retry { _ in source }
        XCTAssertEqual(session.problem, .sourceFile)
        XCTAssertEqual(try String(contentsOf: source, encoding: .utf8), "Source")

        await session.retry { filename in
            XCTAssertEqual(filename, "report-v1.md")
            return recovered
        }
        XCTAssertNil(session.problem)
        XCTAssertFalse(session.isBusy)
        XCTAssertEqual(try String(contentsOf: recovered, encoding: .utf8), "Historical revision")

        await session.save(report) { _ in missing }
        XCTAssertEqual(session.problem, .writeFailed)
        session.dismiss()
        XCTAssertNil(session.problem)
        await session.retry { _ in
            XCTFail("A dismissed failure must release its export request")
            return nil
        }
    }
}
