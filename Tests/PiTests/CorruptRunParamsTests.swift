import XCTest
import SQLite3
@testable import Pi

/// A run whose stored `params_json` is unreadable still lists in history, but
/// report export must refuse rather than check the destination against an
/// empty source list.
@MainActor
final class CorruptRunParamsTests: XCTestCase {
    private static let corruptParams = [
        "{truncated",
        "null",
        "[]",
        "42",
        "\"str\"",
        "{\"target\": \"batch\", \"matter_record\": 123}",
        "{\"target\": 123, \"matter_record\": \"records/matter.md\"}",
        "{\"target\": \"batch\", \"matter_record\": [\"records/matter.md\"]}",
        "{\"target\": \"batch\", \"matter_record\": null}",
    ]

    private var dir: URL!
    private var project: URL { dir.appendingPathComponent("project", isDirectory: true) }

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("pi-params-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: project.appendingPathComponent("records"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: project.appendingPathComponent("batch"), withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func matterLaunch() throws -> WorkflowLaunchSpec {
        try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: """
        name: persistent-case-team
        task: Review the matter record.
        params:
          - { name: target, required: true }
        doc: |-
          ```orchestrator-launch
          file: { kind: folder, param: target }
          ```
        """))
    }

    private func makeStore(rows: [(id: String, workflow: String, params: String)]) throws -> RunStore {
        let store = try XCTUnwrap(RunStore(projectDirectory: dir))
        var db: OpaquePointer?
        guard sqlite3_open(store.path, &db) == SQLITE_OK else { throw XCTSkip("cannot open store") }
        defer { sqlite3_close(db) }
        for (index, row) in rows.enumerated() {
            var stmt: OpaquePointer?
            let sql = "INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES (?, ?, 'T', ?, 'completed', ?, ?)"
            XCTAssertEqual(sqlite3_prepare_v2(db, sql, -1, &stmt, nil), SQLITE_OK)
            let stamp = String(format: "2026-11-23T18:00:%02d.000Z", index)
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            for (column, value) in [row.id, row.workflow, row.params, stamp, stamp].enumerated() {
                sqlite3_bind_text(stmt, Int32(column + 1), value, -1, transient)
            }
            XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
            sqlite3_finalize(stmt)
        }
        return store
    }

    func testCorruptParamsFailExportClosedWithASanitizedProblem() async throws {
        let launch = try matterLaunch()
        let store = try makeStore(rows: Self.corruptParams.enumerated().map { ("run-\($0.offset)", "persistent-case-team", $0.element) })
        let record = project.appendingPathComponent("records/matter.md")
        try "Living matter record".write(to: record, atomically: true, encoding: .utf8)

        for (index, json) in Self.corruptParams.enumerated() {
            let run = try XCTUnwrap(store.run(id: "run-\(index)"), json)
            XCTAssertTrue(run.paramsUnreadable, json)
            XCTAssertEqual(run.params, [:], json)
            let protected = ReportExport.protectedFiles(for: run, launch: launch, project: project)
            XCTAssertNil(protected, "unreadable params must not yield a source list: \(json)")

            let problem = await ReportExport.save("Report", to: record, protecting: protected, identity: { _ in nil },
                                                  write: { _, _ in XCTFail("export must not write with unknown sources: \(json)") })
            XCTAssertEqual(problem, .unreadableRun, json)
            let message = try XCTUnwrap(problem?.rawValue)
            XCTAssertFalse(message.contains(dir.path), json)
            XCTAssertFalse(message.contains("/"), json)
            XCTAssertFalse(message.contains("{") || message.contains("["), json)
            XCTAssertFalse(message.contains("matter_record") || message.contains("truncated"), json)
            XCTAssertEqual(try String(contentsOf: record, encoding: .utf8), "Living matter record", json)
        }
    }

    func testExportSessionRefusesBeforeChoosingADestination() async throws {
        let store = try makeStore(rows: [("bad", "persistent-case-team", "{truncated")])
        let run = try XCTUnwrap(store.run(id: "bad"))
        let request = ReportExport.Request(markdown: "Report", filename: "report.md",
                                           protectedFiles: ReportExport.protectedFiles(for: run, launch: try matterLaunch(), project: project))
        let session = ReportExport.Session()
        await session.save(request) { _ in
            XCTFail("No destination picker for a run whose sources are unknown")
            return nil
        }
        XCTAssertEqual(session.problem, .unreadableRun)
        XCTAssertFalse(session.isBusy)
    }

    func testValidAndEmptyParamsStillLoadAndExport() async throws {
        let launch = try matterLaunch()
        let store = try makeStore(rows: [
            ("empty", "contract-review", "{}"),
            ("matter", "persistent-case-team", "{\"target\": \"batch\", \"matter_record\": \"records/matter.md\"}"),
        ])
        let empty = try XCTUnwrap(store.run(id: "empty"))
        XCTAssertFalse(empty.paramsUnreadable)
        XCTAssertEqual(empty.params, [:])
        XCTAssertEqual(ReportExport.protectedFiles(for: empty, launch: nil, project: project), [])
        let separate = dir.appendingPathComponent("empty-report.md")
        let emptySave = await ReportExport.save("Report", to: separate, protecting: [])
        XCTAssertNil(emptySave)
        XCTAssertEqual(try String(contentsOf: separate, encoding: .utf8), "Report")

        let matter = try XCTUnwrap(store.run(id: "matter"))
        XCTAssertFalse(matter.paramsUnreadable)
        XCTAssertEqual(matter.params, ["target": "batch", "matter_record": "records/matter.md"])
        let record = project.appendingPathComponent("records/matter.md")
        let protected = ReportExport.protectedFiles(for: matter, launch: launch, project: project)
        XCTAssertEqual(protected, [project.appendingPathComponent("batch"), record])
        let blocked = await ReportExport.save("Report", to: record, protecting: protected,
                                              write: { _, _ in XCTFail("The living record must not be replaced") })
        XCTAssertEqual(blocked, .sourceFile)
        let report = dir.appendingPathComponent("matter-report.md")
        let saved = await ReportExport.save("Report", to: report, protecting: protected)
        XCTAssertNil(saved)
        XCTAssertEqual(try String(contentsOf: report, encoding: .utf8), "Report")
    }

    func testHistoryListsEveryRunWhenOneHasCorruptParams() throws {
        let store = try makeStore(rows: [
            ("good-1", "contract-review", "{\"file\": \"a.md\"}"),
            ("bad", "persistent-case-team", "{truncated"),
            ("good-2", "contract-review", "{}"),
        ])
        let runs = store.runs()
        XCTAssertEqual(runs.map(\.id), ["good-2", "bad", "good-1"])
        XCTAssertEqual(runs.map(\.paramsUnreadable), [false, true, false])
        XCTAssertEqual(runs.first { $0.id == "good-1" }?.params, ["file": "a.md"])
    }

    func testParamsParserAcceptsOnlyAnObjectOfStrings() {
        XCTAssertEqual(RunStore.params(fromJSON: "{}"), [:])
        XCTAssertEqual(RunStore.params(fromJSON: "{\"a\": \"\", \"b\": \"x\"}"), ["a": "", "b": "x"])
        for json in Self.corruptParams + ["", "{\"a\": true}", "{\"a\": {}}"] {
            XCTAssertNil(RunStore.params(fromJSON: json), json)
        }
    }
}
