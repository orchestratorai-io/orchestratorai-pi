import XCTest
import SQLite3
@testable import Pi

/// 2026-11-23 review P3 items 17-23 on the app side: live text after a resume,
/// store migrations and timestamps, one-query checkpoints, the attorney checklist,
/// `.env` parsing and the folder preview.
final class P3CleanupsTests: XCTestCase {

    // MARK: 17. Stale live text after a crash and resume

    func testLiveTextIgnoresSessionsOpenedBeforeTheLatestResume() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('r', 'contract-review', 'T', '{}', 'running', '2026-11-23T18:00:00.000Z', '2026-11-23T18:00:00.000Z');
        INSERT INTO run_events (run_id, at, type, node_instance, label, summary, detail) VALUES ('r', '2026-11-23T18:00:01.000Z', 'node_session', 'n1', 'red-blue', 's', '/s/before.jsonl');
        INSERT INTO run_progress (session_file, text, updated_at) VALUES ('/s/before.jsonl', 'text from the crashed agent', '2026-11-23T18:00:02.000Z');
        """)
        XCTAssertEqual(store.liveText(runId: "r").map(\.sessionFile), ["/s/before.jsonl"], "live before any resume")

        try seed(store.path, sql: """
        INSERT INTO run_events (run_id, at, type, summary) VALUES ('r', '2026-11-23T18:05:00.000Z', 'resume', 'Resuming from step 1 (1st resume)');
        """)
        XCTAssertEqual(store.liveText(runId: "r"), [], "the crashed agent never completed, but it is not live after the resume")

        try seed(store.path, sql: """
        INSERT INTO run_events (run_id, at, type, node_instance, label, summary, detail) VALUES ('r', '2026-11-23T18:05:01.000Z', 'node_session', 'n1', 'red-blue', 's', '/s/after.jsonl');
        INSERT INTO run_progress (session_file, text, updated_at) VALUES ('/s/after.jsonl', 'new text', '2026-11-23T18:05:02.000Z');
        """)
        XCTAssertEqual(store.liveText(runId: "r").map(\.text), ["new text"])
    }

    // MARK: 18. Migrations and timestamps

    func testOpeningAPreMigrationStoreAddsEveryLaterColumn() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pi-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("data"), withIntermediateDirectories: true)
        // The first release's runs and run_events, before any ALTER TABLE.
        try seed(dir.appendingPathComponent("data/orchestrator.sqlite").path, sql: """
        CREATE TABLE runs (id TEXT PRIMARY KEY, workflow TEXT NOT NULL, title TEXT NOT NULL, source_document TEXT,
          params_json TEXT NOT NULL, model TEXT, pi_run_id TEXT, status TEXT NOT NULL, error TEXT,
          result_markdown TEXT, result_json TEXT, agents INTEGER, created_at TEXT NOT NULL,
          started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL);
        CREATE TABLE run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
          node_path TEXT, node_instance TEXT, node_kind TEXT, agent TEXT, label TEXT, summary TEXT NOT NULL,
          detail TEXT, payload_json TEXT);
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('old', 'contract-review', 'T', '{}', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        """)
        let store = try XCTUnwrap(RunStore(projectDirectory: dir))
        for m in RunStore.migrations {
            XCTAssertTrue(store.columns(of: m.table).contains(m.column), "\(m.table).\(m.column)")
        }
        XCTAssertEqual(store.run(id: "old")?.resumes, 0)
        try seed(store.path, sql: """
        INSERT INTO run_events (run_id, at, type, label, summary, value_json, step_index) VALUES ('old', '2026-01-01T00:00:01.000Z', 'node_completed', 'review', 'c', '"findings"', 0);
        """)
        XCTAssertEqual(store.stepOutputs(runId: "old").map(\.valueText), ["findings"])
        // A second open (the columns now exist) is a no-op, not an error.
        XCTAssertNotNil(RunStore(projectDirectory: dir))
    }

    func testMigrationFailsAtAHeldWriteLockWithoutAddingAnyColumns() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pi-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("data"), withIntermediateDirectories: true)
        let path = dir.appendingPathComponent("data/orchestrator.sqlite").path
        try seed(path, sql: """
        CREATE TABLE runs (id TEXT PRIMARY KEY, workflow TEXT NOT NULL, title TEXT NOT NULL, source_document TEXT,
          params_json TEXT NOT NULL, model TEXT, pi_run_id TEXT, status TEXT NOT NULL, error TEXT,
          result_markdown TEXT, result_json TEXT, agents INTEGER, created_at TEXT NOT NULL,
          started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL);
        CREATE TABLE run_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
          node_path TEXT, node_instance TEXT, node_kind TEXT, agent TEXT, label TEXT, summary TEXT NOT NULL,
          detail TEXT, payload_json TEXT);
        """)

        var blocker: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &blocker), SQLITE_OK)
        defer { sqlite3_close(blocker) }
        XCTAssertEqual(sqlite3_exec(blocker, "BEGIN IMMEDIATE", nil, nil, nil), SQLITE_OK)

        XCTAssertNil(RunStore(projectDirectory: dir, busyTimeoutMilliseconds: 20))

        XCTAssertEqual(sqlite3_exec(blocker, "ROLLBACK", nil, nil, nil), SQLITE_OK)
        var check: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &check), SQLITE_OK)
        defer { sqlite3_close(check) }
        for migration in RunStore.migrations {
            XCTAssertFalse(columns(of: migration.table, in: check).contains(migration.column), migration.column)
        }
    }

    @MainActor
    func testJournalRetryAfterStartupLockOpensTheExistingRun() async throws {
        let (store, dir) = try makeSavedJournal()
        defer { try? FileManager.default.removeItem(at: dir) }

        var blocker: OpaquePointer?
        XCTAssertEqual(sqlite3_open(store.path, &blocker), SQLITE_OK)
        defer { sqlite3_close(blocker) }
        XCTAssertEqual(sqlite3_exec(blocker, "BEGIN IMMEDIATE", nil, nil, nil), SQLITE_OK)
        let files = [store.path, store.path + "-wal"].map { URL(fileURLWithPath: $0) }
        let original = try files.map { try Data(contentsOf: $0) }

        let runner = PiRunner()
        await runner.attach(projectDirectory: dir)
        XCTAssertTrue(runner.storeUnavailable)
        XCTAssertNil(runner.store)
        XCTAssertTrue(runner.runs.isEmpty)
        XCTAssertEqual(try files.map { try Data(contentsOf: $0) }, original)

        let release = Task { @MainActor in
            XCTAssertTrue(runner.isOpeningStore)
            XCTAssertTrue(runner.storeUnavailable)
            XCTAssertNil(runner.store)
            let duplicate = await runner.retryOpeningStore()
            XCTAssertFalse(duplicate)
            XCTAssertTrue(runner.isOpeningStore)
            XCTAssertEqual(sqlite3_exec(blocker, "ROLLBACK", nil, nil, nil), SQLITE_OK)
        }
        let opened = await runner.retryOpeningStore()
        await release.value
        XCTAssertTrue(opened)
        XCTAssertFalse(runner.isOpeningStore)
        XCTAssertFalse(runner.storeUnavailable)
        XCTAssertEqual(runner.runs.map(\.id), ["saved"])
        XCTAssertEqual(runner.selectedRun?.title, "Saved run")
    }

    @MainActor
    func testLockedJournalAttachServicesMainActorBeforeLockRelease() async throws {
        let (store, dir) = try makeSavedJournal()
        defer { try? FileManager.default.removeItem(at: dir) }
        var blocker: OpaquePointer?
        XCTAssertEqual(sqlite3_open(store.path, &blocker), SQLITE_OK)
        defer { sqlite3_close(blocker) }
        XCTAssertEqual(sqlite3_exec(blocker, "BEGIN IMMEDIATE", nil, nil, nil), SQLITE_OK)

        let runner = PiRunner()
        let release = Task { @MainActor in
            XCTAssertFalse(runner.storeUnavailable)
            XCTAssertNil(runner.store)
            XCTAssertEqual(sqlite3_exec(blocker, "ROLLBACK", nil, nil, nil), SQLITE_OK)
        }
        await runner.attach(projectDirectory: dir)
        await release.value
        XCTAssertFalse(runner.storeUnavailable)
        XCTAssertEqual(runner.selectedRun?.title, "Saved run")
    }

    @MainActor
    func testSwitchOpensHealthyJournalWhilePreviousJournalIsLocked() async throws {
        let (first, firstDir) = try makeSavedJournal()
        let (second, secondDir) = try makeSavedJournal()
        defer {
            try? FileManager.default.removeItem(at: firstDir)
            try? FileManager.default.removeItem(at: secondDir)
        }
        try seed(second.path, sql: "UPDATE runs SET title = 'Second journal';")
        var blocker: OpaquePointer?
        XCTAssertEqual(sqlite3_open(first.path, &blocker), SQLITE_OK)
        defer { sqlite3_close(blocker) }
        XCTAssertEqual(sqlite3_exec(blocker, "BEGIN IMMEDIATE", nil, nil, nil), SQLITE_OK)

        let runner = PiRunner()
        let healthyJournalOpened = expectation(description: "Healthy journal opens before the previous journal lock is released")
        let release = Task { @MainActor in
            await fulfillment(of: [healthyJournalOpened], timeout: 3)
            XCTAssertEqual(sqlite3_exec(blocker, "ROLLBACK", nil, nil, nil), SQLITE_OK)
        }
        let switchProject = Task { @MainActor in
            XCTAssertTrue(runner.isOpeningStore)
            let opened = await runner.attach(projectDirectory: secondDir)
            healthyJournalOpened.fulfill()
            return opened
        }
        let firstPublished = await runner.attach(projectDirectory: firstDir)
        let secondPublished = await switchProject.value
        await release.value
        XCTAssertFalse(firstPublished)
        XCTAssertTrue(secondPublished)
        XCTAssertFalse(runner.isOpeningStore)
        XCTAssertFalse(runner.storeUnavailable)
        XCTAssertEqual(runner.store?.path, secondDir.resolvingSymlinksInPath().appendingPathComponent("data/orchestrator.sqlite").path)
        XCTAssertEqual(runner.selectedRun?.title, "Second journal")
    }

    private func makeSavedJournal() throws -> (RunStore, URL) {
        let (store, dir) = try makeStore()
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
        VALUES ('saved', 'contract-review', 'Saved run', '{}', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        """)
        return (store, dir)
    }

    func testMigrationListMatchesStoreTs() throws {
        let storeTs = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".pi/extensions/orchestrator/store.ts")
        let source = try String(contentsOf: storeTs, encoding: .utf8)
        let regex = try NSRegularExpression(pattern: #"\{ table: "(\w+)", column: "(\w+)", ddl: "([^"]+)" \}"#)
        let ts = regex.matches(in: source, range: NSRange(source.startIndex..., in: source)).map { match in
            (0..<3).map { String(source[Range(match.range(at: $0 + 1), in: source)!]) }
        }
        XCTAssertEqual(ts, RunStore.migrations.map { [$0.table, $0.column, $0.ddl] })
    }

    func testTimestampsCarryMillisecondsLikeNode() {
        let date = Date(timeIntervalSince1970: 1_795_000_000.25)
        let stamp = RunStore.timestamp(date)
        XCTAssertNotNil(stamp.range(of: #"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"#, options: .regularExpression), stamp)
        XCTAssertTrue(stamp.hasSuffix(".250Z"))
        // Same second: Node's earlier ".100Z" must sort before the app's ".250Z".
        let node = String(stamp.dropLast(5)) + ".100Z"
        XCTAssertLessThan(node, stamp)
    }

    func testAppWritesSortWithNodeWritesInTheSameSecond() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('r', 'contract-review', 'T', '{}', 'completed', '2026-11-23T18:00:00.000Z', '2026-11-23T18:00:00.000Z');
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('later', 'r', 'gate', 'G', 'approved', '\(String(RunStore.timestamp().prefix(19))).999Z');
        """)
        XCTAssertTrue(store.reopenFinalReview(runId: "r"))
        // The app's row was written after Node's, but within that second it has a
        // smaller fraction, so it sorts first; what matters is it has one at all.
        let requested = store.checkpoints(runId: "r").map(\.requestedAt)
        XCTAssertTrue(requested.allSatisfy { $0.range(of: #"\.\d{3}Z$"#, options: .regularExpression) != nil }, "\(requested)")
    }

    // MARK: 19. One query for checkpoints; the snapshot the runner publishes

    func testCheckpointsByRunGroupsAllRunsInRequestOrder() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('a', 'contract-review', 'A', '{}', 'running', '2026-11-23T18:00:00.000Z', '2026-11-23T18:00:00.000Z');
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('b', 'contract-review', 'B', '{}', 'running', '2026-11-23T18:00:01.000Z', '2026-11-23T18:00:01.000Z');
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('a2', 'a', 'gate', 'G2', 'pending', '2026-11-23T18:00:02.000Z');
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('a1', 'a', 'gate', 'G1', 'approved', '2026-11-23T18:00:01.000Z');
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('b1', 'b', 'gate', 'G', 'pending', '2026-11-23T18:00:03.000Z');
        INSERT INTO run_events (run_id, at, type, summary) VALUES ('b', '2026-11-23T18:00:01.000Z', 'queued', 'Queued');
        """)
        let grouped = store.checkpointsByRun()
        XCTAssertEqual(grouped["a"]?.map(\.id), ["a1", "a2"])
        XCTAssertEqual(grouped["b"]?.map(\.id), ["b1"])
        XCTAssertEqual(grouped["a"], store.checkpoints(runId: "a"))

        let snapshot = RunSnapshot.load(from: store, selectedRunId: "b")
        XCTAssertEqual(snapshot.runs.map(\.id), ["b", "a"])
        XCTAssertEqual(snapshot.checkpointsByRun["a"]?.count, 2)
        XCTAssertEqual(snapshot.selectedRunId, "b")
        XCTAssertEqual(snapshot.events.map(\.type), ["queued"])
        XCTAssertEqual(RunSnapshot.load(from: store, selectedRunId: nil).events, [])
    }

    // MARK: 21. Attorney checklist

    func testChecklistKeepsSubheadingsAndEndsAtASameLevelHeading() {
        let markdown = """
        # Report
        ## Attorney review focus
        - [ ] HIGH — Indemnity is uncapped; negotiate a cap
        ### Commercial
        - [x] MEDIUM — Payment terms are net 90; confirm
        * [ ] LOW — Notice address missing
        #### Detail
        - [X] LOW — Typo in clause 4
        ## Recommended next workflow
        - [ ] Not part of the checklist
        """
        let items = ContentView.parseAttorneyItems(from: markdown)
        XCTAssertEqual(items.map(\.text), [
            "Indemnity is uncapped; negotiate a cap",
            "Payment terms are net 90; confirm",
            "Notice address missing",
            "Typo in clause 4",
        ])
        XCTAssertEqual(items.map(\.severity), ["HIGH", "MEDIUM", "LOW", "LOW"])
        XCTAssertEqual(items.map(\.checkedInReport), [false, true, false, true])
    }

    func testChecklistUnderAnH3EndsAtTheNextH2() {
        let markdown = """
        ### Issues requiring attorney review
        - [ ] HIGH — One
        ## Appendix
        - [ ] HIGH — Not this
        """
        XCTAssertEqual(ContentView.parseAttorneyItems(from: markdown).map(\.text), ["One"])
    }

    func testChecklistParsesSavedDealMemoSeverityPrefixAndKeepsItsTickKey() {
        let items = ContentView.parseAttorneyItems(from: """
        ## Attorney review focus
        - [ ] SEVERITY HIGH - **Unverified Citation:** The citation `[R-11]` is referenced in the Covenants section but does not appear in the supplied diligence record
        - [ ] SEVERITY URGENT - Resolve the citation
        - [ ] Resolve the citation
        """)
        XCTAssertEqual(items.map(\.severity), ["HIGH", nil, nil])
        XCTAssertTrue(items[0].text.hasPrefix("**Unverified Citation:**"))
        XCTAssertTrue(items[0].id.hasPrefix("issue-0-SEVERITY HIGH - **Unverified Citation:**"))
    }

    func testRepeatedChecklistSkipsContextAndPreservesOriginalTickOrdinals() {
        let markdown = """
        ## Attorney review focus
        - [ ] HIGH — Confirm both consents.
         ### Verified source passages
        - [ ] HIGH — A context example.
         ### Closing
        - [ ] MEDIUM — Confirm the consent status.
         ## Attorney review focus (continued)
        - [ ] SEVERITY URGENT - Resolve the citation.
        ## References
        - [ ] LOW — Outside the checklist.
        """
        let items = ContentView.parseAttorneyItems(from: markdown)
        XCTAssertEqual(items.map(\.text), ["Confirm both consents.", "Confirm the consent status.", "SEVERITY URGENT - Resolve the citation."])
        XCTAssertEqual(items.map(\.id), [
            "issue-0-Confirm both consents.",
            "issue-2-Confirm the consent status.",
            "issue-3-SEVERITY URGENT - Resolve the citation.",
        ])
        XCTAssertEqual(items.map(\.severity), ["HIGH", "MEDIUM", nil])
        XCTAssertTrue(ContentView.parseAttorneyItems(from: """
         ## Source excerpts (mechanically attached)
           ### Attorney review focus
        - [ ] HIGH — A context example.
        """).isEmpty)
    }

    func testSavedTicksOverrideTheReportAndSurviveInTheStore() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        let items = ContentView.parseAttorneyItems(from: """
        ## Attorney review focus
        - [ ] HIGH — A
        - [x] LOW — B
        - [ ] LOW — C
        """)
        XCTAssertEqual(AttorneyReviewItem.reviewedIDs(items, saved: [:]), [items[1].id], "the report's own tick counts")

        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('r', 'contract-review', 'T', '{}', 'completed', '2026-11-23T18:00:00.000Z', '2026-11-23T18:00:00.000Z');
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('other', 'contract-review', 'T', '{}', 'completed', '2026-11-23T18:00:00.000Z', '2026-11-23T18:00:00.000Z');
        """)
        XCTAssertTrue(store.setReviewCheck(runId: "r", itemId: items[0].id, checked: true))
        XCTAssertTrue(store.setReviewCheck(runId: "r", itemId: items[1].id, checked: false))
        XCTAssertTrue(store.setReviewCheck(runId: "other", itemId: items[2].id, checked: true))

        let reopened = try XCTUnwrap(RunStore(projectDirectory: dir))
        let saved = reopened.reviewChecks(runId: "r")
        XCTAssertEqual(AttorneyReviewItem.reviewedIDs(items, saved: saved), [items[0].id], "A ticked, B unticked, C untouched")
        XCTAssertEqual(RunSnapshot.load(from: reopened, selectedRunId: "r").reviewChecks, saved)

        XCTAssertTrue(reopened.deleteRun(id: "r"))
        XCTAssertEqual(reopened.reviewChecks(runId: "r"), [:], "Delete deletes the ticks too")
        XCTAssertEqual(reopened.reviewChecks(runId: "other").count, 1)
    }

    // MARK: 22. .env parsing

    func testDotEnvHandlesExportAndInlineComments() {
        let env = PiEnvironment.parseDotEnv("""
        # comment line
        export DECISION_BASE_URL=http://localhost:11434/v1   # local Ollama
        export\tTABBED=yes
        PLAIN=value
        HASH_IN_WORD=abc#def
        QUOTED="has # inside" # trailing comment
        SINGLE='x # y'
        EMPTY= # nothing
        SPACED = spaced value
        UNCLOSED="oops
        not a pair
        """)
        XCTAssertEqual(env["DECISION_BASE_URL"], "http://localhost:11434/v1")
        XCTAssertEqual(env["TABBED"], "yes")
        XCTAssertEqual(env["PLAIN"], "value")
        XCTAssertEqual(env["HASH_IN_WORD"], "abc#def")
        XCTAssertEqual(env["QUOTED"], "has # inside")
        XCTAssertEqual(env["SINGLE"], "x # y")
        XCTAssertEqual(env["EMPTY"], "")
        XCTAssertEqual(env["SPACED"], "spaced value")
        XCTAssertEqual(env["UNCLOSED"], "\"oops")
        XCTAssertNil(env["export DECISION_BASE_URL"])
        XCTAssertEqual(env.count, 9)
    }

    func testProjectEnvironmentRecoversCompleteSettingsBeforeTruncatedUTF8() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = directory.appendingPathComponent(".env")
        let executable = directory.appendingPathComponent("pi").path

        let complete = Data("DECISION_MODEL=review-model\r\nDECISION_TIMEOUT_MS=2500\r\n".utf8)
        let truncated = Data("# Draft note: café".utf8.dropLast())
        try (complete + truncated).write(to: settings, options: .atomic)
        let recovered = PiEnvironment.processEnvironment(
            piExecutable: executable, projectDirectory: directory, inherited: [:]
        )
        XCTAssertEqual(recovered["DECISION_MODEL"], "review-model")
        XCTAssertEqual(recovered["DECISION_TIMEOUT_MS"], "2500")

        try (truncated + Data("\n".utf8) + complete).write(to: settings, options: .atomic)
        XCTAssertTrue(PiEnvironment.dotEnv(projectDirectory: directory).isEmpty)

        try (complete + Data("DECISION_MODEL=updated-model".utf8)).write(to: settings, options: .atomic)
        let valid = PiEnvironment.processEnvironment(
            piExecutable: executable, projectDirectory: directory, inherited: [:]
        )
        XCTAssertEqual(valid["DECISION_MODEL"], "updated-model")
    }

    func testProjectEnvironmentKeepsConnectionSettingsTogether() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let settings = """
        DECISION_BASE_URL=https://project.example
        DECISION_API_KEY=project-test-value
        DECISION_MODEL=project-model
        UNRELATED_WORKSPACE_SETTING=ignored
        """
        try settings.write(to: directory.appendingPathComponent(".env"), atomically: true, encoding: .utf8)
        let executable = directory.appendingPathComponent("pi").path

        let project = PiEnvironment.processEnvironment(piExecutable: executable, projectDirectory: directory, inherited: [:])
        XCTAssertEqual(project["DECISION_BASE_URL"], "https://project.example")
        XCTAssertEqual(project["DECISION_API_KEY"], "project-test-value")
        XCTAssertNil(project["UNRELATED_WORKSPACE_SETTING"])

        let inherited = PiEnvironment.processEnvironment(
            piExecutable: executable, projectDirectory: directory,
            inherited: ["DECISION_BASE_URL": "https://launch.example", "DECISION_MODEL": "launch-model"]
        )
        XCTAssertEqual(inherited["DECISION_BASE_URL"], "https://launch.example")
        XCTAssertEqual(inherited["DECISION_MODEL"], "launch-model")
        XCTAssertNil(inherited["DECISION_API_KEY"])
    }

    // MARK: 23. Folder preview

    @MainActor
    func testSavedSourcePreviewRestoresWorkspaceRelativeWorkflowInput() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let source = project.appendingPathComponent("Matter notes/Review draft.md")
        try FileManager.default.createDirectory(at: source.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "Draft for review".write(to: source, atomically: true, encoding: .utf8)
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
        VALUES ('saved', 'document-review', 'Draft', '{"document":"Matter notes/Review draft.md"}', 'completed',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        """)
        let run = try XCTUnwrap(store.run(id: "saved"))
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: """
        name: document-review
        task: Review the document.
        params:
          - name: document
        """))
        let restored = try XCTUnwrap(SourcePreview.savedURL(for: run, launch: launch, project: project))
        XCTAssertEqual(restored.resolvingSymlinksInPath().path, source.resolvingSymlinksInPath().path)
        let preview = await SourcePreview.load(restored, inWorkspace: project)
        XCTAssertEqual(preview, .text("Draft for review"))
    }

    func testSavedSourcePreviewResolvesContainedJournalPathsForFileWorkflow() async throws {
        let (store, project) = try makeStore()
        let fm = FileManager.default
        defer { try? fm.removeItem(at: project) }
        let file = project.appendingPathComponent("notes.md")
        try Data("Local notes".utf8).write(to: file)
        let alias = project.appendingPathComponent("draft.md")
        try fm.createSymbolicLink(at: alias, withDestinationURL: file)
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, source_document, params_json, status, created_at, updated_at)
        VALUES ('saved', 'document-review', 'Draft', 'draft.md', '{}', 'completed',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        """)
        let run = try XCTUnwrap(store.run(id: "saved"))
        var launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: "name: document-review\ntask: Review the document."))
        let restored = try XCTUnwrap(SourcePreview.savedURL(for: run, launch: launch, project: project))
        XCTAssertEqual(restored.lastPathComponent, file.lastPathComponent)
        XCTAssertEqual(restored.resolvingSymlinksInPath().path, file.resolvingSymlinksInPath().path)
        let preview = await SourcePreview.load(restored, inWorkspace: project)
        XCTAssertEqual(preview, .text("Local notes"))

        launch.inputKind = .none
        XCTAssertNil(SourcePreview.savedURL(for: run, launch: launch, project: project))
        XCTAssertNil(SourcePreview.savedURL(for: run, launch: nil, project: project))
    }

    func testSavedSourcePreviewRejectsCandidatesOutsideCanonicalWorkspace() throws {
        let (store, project) = try makeStore()
        let fm = FileManager.default
        let sibling = URL(fileURLWithPath: project.path + "-sibling", isDirectory: true)
        defer {
            try? fm.removeItem(at: project)
            try? fm.removeItem(at: sibling)
        }
        try fm.createDirectory(at: sibling, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let otherFile = sibling.appendingPathComponent("notes.md")
        try Data().write(to: otherFile)
        try fm.createSymbolicLink(at: project.appendingPathComponent("alias.md"), withDestinationURL: otherFile)
        let absolutePath = otherFile.path.replacingOccurrences(of: "'", with: "''")
        try seed(store.path, sql: """
        INSERT INTO runs (id, workflow, title, source_document, params_json, status, created_at, updated_at)
        VALUES
          ('absolute', 'document-review', 'Draft', '\(absolutePath)', '{}', 'completed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ('relative', 'document-review', 'Draft', 'alias.md', '{}', 'completed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ('parameter', 'document-review', 'Draft', NULL, '{"document":"alias.md"}', 'completed',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        """)
        let launch = try XCTUnwrap(WorkflowLaunchSpec.parse(yaml: """
        name: document-review
        task: Review the document.
        params:
          - name: document
        """))
        for id in ["absolute", "relative", "parameter"] {
            let run = try XCTUnwrap(store.run(id: id))
            XCTAssertNil(SourcePreview.savedURL(for: run, launch: launch, project: project), id)
        }
    }

    /// A saved workflow input swapped for a symlink (file, parent folder, or
    /// folder) between the containment check and the read must fail closed
    /// instead of previewing content from outside the workspace.
    func testSavedSourcePreviewFailsClosedWhenPathIsSwappedAfterContainmentCheck() async throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("pi-swap-\(UUID().uuidString)")
        let project = base.appendingPathComponent("workspace")
        let outside = base.appendingPathComponent("outside")
        defer { try? fm.removeItem(at: base) }
        try fm.createDirectory(at: project.appendingPathComponent("Matter"), withIntermediateDirectories: true)
        try fm.createDirectory(at: project.appendingPathComponent("Exhibits"), withIntermediateDirectories: true)
        try fm.createDirectory(at: outside.appendingPathComponent("Matter"), withIntermediateDirectories: true)
        try Data("inside".utf8).write(to: project.appendingPathComponent("notes.md"))
        try Data("inside".utf8).write(to: project.appendingPathComponent("Matter/notes.md"))
        try Data("inside".utf8).write(to: project.appendingPathComponent("Exhibits/inside.md"))
        try Data("outside secret".utf8).write(to: outside.appendingPathComponent("secret.md"))
        try Data("outside secret".utf8).write(to: outside.appendingPathComponent("Matter/notes.md"))

        func swap(_ relative: String, to target: URL) -> @Sendable () -> Void {
            let victim = project.appendingPathComponent(relative)
            return {
                try? FileManager.default.removeItem(at: victim)
                try? FileManager.default.createSymbolicLink(at: victim, withDestinationURL: target)
            }
        }

        let file = await SourcePreview.load(
            project.appendingPathComponent("notes.md"), inWorkspace: project,
            afterContainmentCheck: swap("notes.md", to: outside.appendingPathComponent("secret.md"))
        )
        XCTAssertEqual(file, .unreadable)

        let parent = await SourcePreview.load(
            project.appendingPathComponent("Matter/notes.md"), inWorkspace: project,
            afterContainmentCheck: swap("Matter", to: outside.appendingPathComponent("Matter"))
        )
        XCTAssertEqual(parent, .unreadable)

        let folder = await SourcePreview.load(
            project.appendingPathComponent("Exhibits"), inWorkspace: project,
            afterContainmentCheck: swap("Exhibits", to: outside)
        )
        XCTAssertEqual(folder, .unreadable)
    }

    func testWorkspaceFolderPreviewListsThroughDescriptorsAndReportsUnlistableFolders() async throws {
        let fm = FileManager.default
        let project = fm.temporaryDirectory.appendingPathComponent("pi-ws-\(UUID().uuidString)")
        let folder = project.appendingPathComponent("Exhibits")
        defer {
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            try? fm.removeItem(at: project)
        }
        try fm.createDirectory(at: folder.appendingPathComponent("schedules"), withIntermediateDirectories: true)
        for name in ["b.md", "a.pdf", "doc10.md", "doc2.md", ".DS_Store"] {
            try Data("x".utf8).write(to: folder.appendingPathComponent(name))
        }
        let listed = await SourcePreview.load(folder, inWorkspace: project)
        XCTAssertEqual(listed, .folder(entries: ["a.pdf", "b.md", "doc2.md", "doc10.md", "schedules/"], more: 0))
        let limited = await SourcePreview.load(folder, inWorkspace: project, maxEntries: 2)
        XCTAssertEqual(limited, .folder(entries: ["a.pdf", "b.md"], more: 3))
        let text = await SourcePreview.load(folder.appendingPathComponent("b.md"), inWorkspace: project)
        XCTAssertEqual(text, .text("x"))

        try fm.setAttributes([.posixPermissions: 0o100], ofItemAtPath: folder.path)
        guard (try? fm.contentsOfDirectory(atPath: folder.path)) == nil else {
            throw XCTSkip("Current user can list folders without read permission")
        }
        let unavailable = await SourcePreview.load(folder, inWorkspace: project)
        XCTAssertEqual(unavailable, .unreadableFolder)
    }

    @MainActor
    func testFolderSourcePreviewListsTheFolder() async throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("pi-folder-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: dir) }
        try fm.createDirectory(at: dir.appendingPathComponent("exhibits"), withIntermediateDirectories: true)
        for name in ["b.md", "a.pdf", "doc10.md", "doc2.md", ".DS_Store"] {
            try Data("x".utf8).write(to: dir.appendingPathComponent(name))
        }
        let folder = await SourcePreview.load(dir)
        XCTAssertEqual(folder, .folder(entries: ["a.pdf", "b.md", "doc2.md", "doc10.md", "exhibits/"], more: 0))
        let limited = await SourcePreview.load(dir, maxEntries: 2)
        XCTAssertEqual(limited, .folder(entries: ["a.pdf", "b.md"], more: 3))
        let text = await SourcePreview.load(dir.appendingPathComponent("b.md"))
        XCTAssertEqual(text, .text("x"))
        let binaryURL = dir.appendingPathComponent("bin.dat")
        try Data([0xFF, 0xFE, 0x00, 0xD8]).write(to: binaryURL)
        let binary = await SourcePreview.load(binaryURL)
        XCTAssertEqual(binary, .unreadable)
        let missing = await SourcePreview.load(dir.appendingPathComponent("missing.md"))
        XCTAssertEqual(missing, .unreadable)
    }

    @MainActor
    func testFolderSourcePreviewDistinguishesReadFailureFromEmptyAndRecovers() async throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent("pi-folder-\(UUID().uuidString)")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        defer {
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            try? fm.removeItem(at: folder)
        }
        let empty = await SourcePreview.load(folder)
        XCTAssertEqual(empty, .folder(entries: [], more: 0))

        let document = folder.appendingPathComponent("notes.md")
        try "Notes".write(to: document, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o100], ofItemAtPath: folder.path)
        guard (try? fm.contentsOfDirectory(atPath: folder.path)) == nil else {
            throw XCTSkip("Current user can list folders without read permission")
        }
        let unavailable = await SourcePreview.load(folder)
        if case .folder = unavailable {
            XCTFail("An unavailable folder should show a preview error")
        }

        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        let recovered = await SourcePreview.load(folder)
        XCTAssertEqual(recovered, .folder(entries: ["notes.md"], more: 0))
    }

    // MARK: helpers

    private func makeStore() throws -> (RunStore, URL) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pi-store-\(UUID().uuidString)")
        let store = try XCTUnwrap(RunStore(projectDirectory: dir))
        return (store, dir)
    }

    private func seed(_ path: String, sql: String) throws {
        var db: OpaquePointer?
        guard sqlite3_open(path, &db) == SQLITE_OK else { throw XCTSkip("cannot open store") }
        defer { sqlite3_close(db) }
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &err) != SQLITE_OK {
            let message = err.map { String(cString: $0) } ?? "?"
            sqlite3_free(err)
            XCTFail("seed failed: \(message)")
        }
    }

    private func columns(of table: String, in db: OpaquePointer?) -> Set<String> {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "PRAGMA table_info(\(table))", -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        var result = Set<String>()
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let text = sqlite3_column_text(stmt, 1) { result.insert(String(cString: text)) }
        }
        return result
    }
}
