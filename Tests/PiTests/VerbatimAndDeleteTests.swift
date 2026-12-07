import XCTest
import SQLite3
@testable import Pi

/// 2026-11-23: attorney notes stay verbatim, and deleting a run deletes its contents.
final class VerbatimAndDeleteTests: XCTestCase {

    // MARK: 1. "Approved by attorney." inserted into verbatim answers

    func testApprovalKeepsTheNoteExactlyAsTyped() {
        let answer = "I don't recall signing that addendum.\nI was in Denver that week."
        let d = PiRunner.decision(approved: true, comment: answer)
        XCTAssertEqual(d.status, "approved")
        XCTAssertEqual(d.comment, answer)
    }

    func testChangesRequestedKeepsTheNoteExactlyAsTyped() {
        let d = PiRunner.decision(approved: false, comment: "Narrow the question to 2024.")
        XCTAssertEqual(d.status, "changes_requested")
        XCTAssertEqual(d.comment, "Narrow the question to 2024.")
    }

    func testEmptyNoteStaysEmptyAndOnlyTheStatusRecordsTheDecision() {
        // An empty cross-exam answer must reach the scorer empty, so it can end the simulation.
        XCTAssertEqual(PiRunner.decision(approved: true, comment: "  \n ").comment, "")
        XCTAssertEqual(PiRunner.decision(approved: false, comment: "").comment, "")
        for approved in [true, false] {
            XCTAssertFalse(PiRunner.decision(approved: approved, comment: "end simulation").comment.contains("attorney"))
        }
    }

    func testStoredDecisionCommentIsTheNoteAndStatusIsSeparate() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seed(store.path, sql: "INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('cp-1', 'run-1', 'gate', 'Cross-examination', 'pending', '2026-11-23T18:00:00Z');")
        let d = PiRunner.decision(approved: true, comment: "No, never.")
        XCTAssertTrue(store.decide(checkpointId: "cp-1", status: d.status, comment: d.comment))
        let row = try rows(store.path, "SELECT status || '|' || decision_comment FROM checkpoints WHERE id = 'cp-1'")
        XCTAssertEqual(row, ["approved|No, never."])
    }

    // MARK: 2. Deleting a run leaves its contents behind

    func testDeleteRunRemovesEveryTableRowOfThatRunAndNoOtherRun() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        for id in ["gone", "kept"] {
            try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at) VALUES ('\(id)', 'contract-review', 'T', '{}', 'completed', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            INSERT INTO run_events (run_id, at, type, summary, detail) VALUES ('\(id)', '2026-11-23T18:00:00Z', 'node_session', 's', '/sessions/\(id).jsonl');
            INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('cp-\(id)', '\(id)', 'gate', 'G', 'approved', '2026-11-23T18:00:00Z');
            INSERT INTO evaluations (id, run_id, rubric, rubric_version, decision, answers_json, at) VALUES ('ev-\(id)', '\(id)', 'r', 1, 'pass', '{}', '2026-11-23T18:00:00Z');
            INSERT INTO run_progress (session_file, text, updated_at) VALUES ('/sessions/\(id).jsonl', 'privileged draft text', '2026-11-23T18:00:00Z');
            INSERT INTO run_state (run_id, key, value_json, reducer, updated_at) VALUES ('\(id)', 'k', '"v"', 'set', '2026-11-23T18:00:00Z');
            INSERT INTO step_overrides (run_id, step_index, value_json, at) VALUES ('\(id)', 0, '"edited"', '2026-11-23T18:00:00Z');
            INSERT INTO follow_up_requests (run_id, request_id, requested_by, requested_at, topics_json, lease_until) VALUES ('\(id)', 'req', 'reviewer', '2026-11-23T18:00:00Z', '["Fees"]', 0);
            INSERT INTO report_revisions (run_id, version, stage, created_at, markdown) VALUES ('\(id)', 1, 'completed', '2026-11-23T18:00:00Z', 'Report');
            """)
        }
        XCTAssertEqual(store.sessionFiles(runId: "gone"), ["/sessions/gone.jsonl"])
        XCTAssertTrue(store.deleteRun(id: "gone"))

        let checks: [(String, String)] = [
            ("runs", "id"), ("run_events", "run_id"), ("checkpoints", "run_id"), ("evaluations", "run_id"),
            ("run_state", "run_id"), ("step_overrides", "run_id"),
            ("follow_up_requests", "run_id"), ("report_revisions", "run_id"),
        ]
        for (table, column) in checks {
            XCTAssertEqual(try rows(store.path, "SELECT \(column) FROM \(table)"), ["kept"], table)
        }
        XCTAssertEqual(try rows(store.path, "SELECT session_file FROM run_progress"), ["/sessions/kept.jsonl"])
    }

    @MainActor
    func testFailedJournalDeletionIsReportedInlineAndClearsOnRetry() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('finished', 'contract-review', 'Completed review', '{}', 'completed', '2026-01-01T12:00:00Z', '2026-01-01T12:00:00Z');
            INSERT INTO run_events (run_id, at, type, summary)
            VALUES ('finished', '2026-01-01T12:00:00Z', 'run_completed', 'Review completed');
            """)

        let runner = PiRunner()
        await runner.attach(projectDirectory: project)
        let run = try XCTUnwrap(runner.selectedRun)
        try seed(store.path, sql: """
            CREATE TRIGGER reject_delete BEFORE DELETE ON runs
              BEGIN SELECT RAISE(ABORT, 'journal write failed'); END;
            """)

        runner.deleteRun(run)

        XCTAssertEqual(runner.failedRunDeletions, [run.id])
        XCTAssertNil(runner.errorMessage)
        XCTAssertEqual(runner.selectedRunId, run.id)
        XCTAssertEqual(store.run(id: run.id)?.status, "completed")
        XCTAssertEqual(store.events(runId: run.id).map(\.type), ["run_completed"])

        try seed(store.path, sql: "DROP TRIGGER reject_delete")
        runner.deleteRun(run)

        XCTAssertTrue(runner.failedRunDeletions.isEmpty)
        XCTAssertNil(runner.selectedRunId)
        XCTAssertNil(store.run(id: run.id))
        XCTAssertTrue(store.events(runId: run.id).isEmpty)
    }

    @MainActor
    func testWorkspaceSwitchClearsDeletionRetryBeforePublishingTheOpeningState() async throws {
        let (firstStore, firstProject) = try makeStore()
        let (secondStore, secondProject) = try makeStore()
        defer {
            try? FileManager.default.removeItem(at: firstProject)
            try? FileManager.default.removeItem(at: secondProject)
        }
        for store in [firstStore, secondStore] {
            try seed(store.path, sql: """
                INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
                VALUES ('finished', 'contract-review', 'Completed review', '{}', 'completed',
                        '2026-01-01T12:00:00Z', '2026-01-01T12:00:00Z');
                """)
        }
        try seed(firstStore.path, sql: """
            CREATE TRIGGER reject_delete BEFORE DELETE ON runs
              BEGIN SELECT RAISE(ABORT, 'journal write failed'); END;
            """)

        let runner = PiRunner()
        let firstOpened = await runner.attach(projectDirectory: firstProject)
        XCTAssertTrue(firstOpened)
        let run = try XCTUnwrap(runner.selectedRun)
        runner.deleteRun(run)
        XCTAssertEqual(runner.failedRunDeletions, [run.id])

        let reopened = await runner.attach(projectDirectory: firstProject)
        XCTAssertTrue(reopened)
        XCTAssertEqual(runner.failedRunDeletions, [run.id])

        var retryStatesAtOpen: [Set<String>] = []
        let observation = runner.$isOpeningStore.sink { isOpeningStore in
            if isOpeningStore { retryStatesAtOpen.append(runner.failedRunDeletions) }
        }
        defer { observation.cancel() }

        let secondOpened = await runner.attach(projectDirectory: secondProject)
        XCTAssertTrue(secondOpened)
        XCTAssertEqual(retryStatesAtOpen, [Set<String>()])
        XCTAssertEqual(runner.selectedRunId, run.id)
        XCTAssertTrue(runner.failedRunDeletions.isEmpty)
        XCTAssertNotNil(firstStore.run(id: run.id))
        XCTAssertNotNil(secondStore.run(id: run.id))
    }

    func testReportHistoryUsesCurrentStageAndRetainsTheOriginalDraft() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seed(store.path, sql: """
        INSERT INTO report_revisions (run_id, version, stage, created_at, markdown)
        VALUES ('run', 3, 'completed', '2026-11-23T18:00:00Z', 'Final report with follow-up'),
               ('run', 1, 'gate', '2026-11-23T17:00:00Z', 'Original gate draft'),
               ('run', 2, 'gate', '2026-11-23T17:30:00Z', 'Gate draft with follow-up'),
               ('other-run', 1, 'completed', '2026-11-23T16:00:00Z', 'Another matter');
        """)
        let revisions = RunSnapshot.load(from: store, selectedRunId: "run").reportRevisions
        XCTAssertEqual(revisions.map(\.version), [1, 2, 3])
        XCTAssertEqual(ReportRevision.displayed(in: revisions, selectedVersion: nil, stage: "gate")?.version, 2)
        XCTAssertEqual(ReportRevision.displayed(in: revisions, selectedVersion: nil, stage: "completed")?.version, 3)
        XCTAssertEqual(ReportRevision.displayed(in: revisions, selectedVersion: 1, stage: "completed")?.markdown, "Original gate draft")
        XCTAssertNil(ReportRevision.displayed(in: revisions, selectedVersion: nil, stage: "different-gate"))
    }

    func testFollowUpDraftRetainsTheRetryIDUntilTopicsChange() {
        var draft = PartnerFollowUpDraft(text: "- Check control rights\n• Review the liability cap")
        XCTAssertTrue(draft.hasValidTopics)
        let first = draft.nextAttempt(stage: "gate")
        draft.attempt = first
        XCTAssertEqual(draft.nextAttempt(stage: "gate").requestID, first.requestID)
        XCTAssertNotEqual(draft.nextAttempt(stage: "completed").requestID, first.requestID)
        draft.text = "New topic"
        XCTAssertNotEqual(draft.nextAttempt(stage: "gate").requestID, first.requestID)
        draft.text = (1...6).map(String.init).joined(separator: "\n")
        XCTAssertFalse(draft.hasValidTopics)
    }

    @MainActor
    func testWorkspaceLauncherRequiresCurrentTrustAndTrustedResumeUsesTheSameProfile() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-profile/trust.json")
        try FileManager.default.createDirectory(at: trust.deletingLastPathComponent(), withIntermediateDirectories: true)
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        func writeTrust(_ decisions: [String: Any]) throws {
            try JSONSerialization.data(withJSONObject: decisions).write(to: trust, options: .atomic)
        }
        try writeTrust([canonical: true])
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at, source_manifest_json)
            VALUES ('stopped', 'contract-review', 'Synthetic', '{}', 'stopped', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z', '{}');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            printf '%s\\n%s\\n' "$PI_CODING_AGENT_DIR" "$request" > .fixture-started
            IFS= read -r hold
            """, in: project)
        try "PI_CODING_AGENT_DIR=./wrong-profile\n".write(to: project.appendingPathComponent(".env"), atomically: true, encoding: .utf8)

        let runner = PiRunner(trustFile: trust.standardizedFileURL.resolvingSymlinksInPath())
        await runner.attach(projectDirectory: project)
        defer { runner.stop() }
        let run = try XCTUnwrap(runner.selectedRun)
        let workflow = WorkflowDefinition(id: run.workflow, title: run.title, icon: "", description: "", groupId: "", status: .ready, launch: nil)
        let marker = project.appendingPathComponent(".fixture-started")

        // Revocation after attach beats an inherited permit and any cached UI state.
        try writeTrust([canonical: false, (canonical as NSString).deletingLastPathComponent: true])
        runner.resume(run: run, project: project, model: "fixture", fallbackModel: "fixture")
        XCTAssertFalse(runner.isRunning)
        XCTAssertTrue(runner.errorMessage?.hasPrefix("Allow Pi to use this folder") == true)

        // Trust for a different project does not authorize starting this one.
        try writeTrust([canonical + "-other": true])
        runner.start(workflow: workflow, params: [:], sourceDocument: "fixture.md", model: "fixture")
        XCTAssertFalse(runner.isRunning)
        XCTAssertTrue(runner.errorMessage?.hasPrefix("Allow Pi to use this folder") == true)

        // A JSON number does not count as a trust decision.
        try writeTrust([canonical: 1])
        runner.followUp(run: run, project: project, stage: "completed", topics: "Fees", requestID: UUID(), model: "fixture")
        XCTAssertNil(runner.followUpRunId)
        XCTAssertTrue(runner.followUpResults[run.id]?.error?.hasPrefix("Allow Pi to use this folder") == true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path))

        try writeTrust([canonical: true])
        runner.resume(run: run, project: project, model: "fixture", fallbackModel: "fixture")
        XCTAssertTrue(runner.isRunning)
        for _ in 0..<100 where !FileManager.default.fileExists(atPath: marker.path) { try await Task.sleep(for: .milliseconds(10)) }
        let receipt = try String(contentsOf: marker, encoding: .utf8).split(separator: "\n", maxSplits: 1)
        XCTAssertEqual(receipt.first.map(String.init), canonical + "/fixture-profile")
        let line = try XCTUnwrap(receipt.dropFirst().first)
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: String])
        let message = try XCTUnwrap(envelope["message"])
        let prefix = "/orchestrator resume "
        XCTAssertTrue(message.hasPrefix(prefix))
        let request = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(message.dropFirst(prefix.count).utf8)) as? [String: String])
        XCTAssertEqual(request, ["runId": run.id, "model": "fixture"])
    }

    @MainActor
    func testSwitchingProjectsCancelsFollowUpAndDiscardsThePreviousSnapshot() async throws {
        let (firstStore, firstProject) = try makeStore()
        let (secondStore, secondProject) = try makeStore()
        defer {
            try? FileManager.default.removeItem(at: firstProject)
            try? FileManager.default.removeItem(at: secondProject)
        }
        for (store, title) in [(firstStore, "First project"), (secondStore, "Second project")] {
            try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at, source_manifest_json)
            VALUES ('shared-id', 'contract-review', '\(title)', '{}', 'completed',
                    '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z', '{}');
            INSERT INTO report_revisions (run_id, version, stage, created_at, markdown)
            VALUES ('shared-id', 1, 'completed', '2026-11-23T18:00:00Z', '\(title)');
            """)
        }

        let launchScript = """
        #!/bin/sh
        IFS= read -r request || exit 1
        if test -f .fixture-reply; then
            while IFS= read -r line; do printf '%s\n' "$line"; done < .fixture-reply
            IFS= read -r hold
        else
            \(followUpWorker)
            wait
        fi
        """
        for project in [firstProject, secondProject] {
            try installLauncherStub(launchScript, in: project)
        }

        let trust = firstProject.appendingPathComponent("fixture-trust.json")
        let approved = Dictionary(uniqueKeysWithValues: [firstProject, secondProject].map {
            ($0.standardizedFileURL.resolvingSymlinksInPath().path, true)
        })
        try JSONSerialization.data(withJSONObject: approved).write(to: trust)
        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: firstProject)
        let oldRun = try XCTUnwrap(runner.selectedRun)
        runner.followUp(run: oldRun, project: firstProject, stage: "completed", topics: "Fees",
                        requestID: UUID(), model: "fixture")
        XCTAssertEqual(runner.followUpRunId, "shared-id")
        let worker = try await startedFollowUpWorker(in: firstProject)
        defer { worker.cleanUp() }

        // Queue a read for the former project immediately before attaching the next one.
        runner.refresh()
        await runner.attach(projectDirectory: secondProject)
        let newRun = try XCTUnwrap(runner.selectedRun)
        XCTAssertEqual(newRun.title, "Second project")
        XCTAssertNil(runner.followUpRunId)
        XCTAssertTrue(runner.followUpResults.isEmpty)
        try await worker.assertExited()
        XCTAssertEqual(firstStore.run(id: oldRun.id)?.status, "completed")
        XCTAssertEqual(firstStore.reportRevisions(runId: oldRun.id).map(\.markdown), ["First project"])

        // Both stores have the same run ID and timestamp. A stale click must still be ignored.
        runner.followUp(run: oldRun, project: firstProject, stage: "completed", topics: "Fees",
                        requestID: UUID(), model: "fixture")
        XCTAssertNil(runner.followUpRunId)
        let requestID = UUID()
        let payload: [String: Any] = [
            "ok": true, "op": "follow-up", "runId": "shared-id", "requestId": requestID.uuidString.lowercased(),
            "stage": "completed", "version": 2, "historical": false
        ]
        let content = String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
        var event = try JSONSerialization.data(withJSONObject: [
            "type": "message_start", "message": ["customType": "orchestrator:reply", "content": content]
        ])
        event.append(0x0A)
        try event.write(to: secondProject.appendingPathComponent(".fixture-reply"))
        runner.followUp(run: newRun, project: secondProject, stage: "completed", topics: "Fees",
                        requestID: requestID, model: "fixture")
        for _ in 0..<100 where runner.followUpResults.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(runner.followUpResults["shared-id"]?.version, 2)
        XCTAssertEqual(runner.followUpResults["shared-id"]?.requestID, requestID)
        XCTAssertEqual(runner.reportRevisions.map(\.markdown), ["Second project"])
    }

    @MainActor
    func testFollowUpLauncherExitEndsDelegatedWorkerAndPreservesSavedReview() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        let release = project.appendingPathComponent(".fixture-finish")
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('review', 'contract-review', 'Synthetic review', '{}', 'completed',
                    '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at)
            VALUES ('review-gate', 'review', 'gate', 'Attorney review', 'pending', '2026-11-23T18:00:00Z');
            INSERT INTO report_revisions (run_id, version, stage, created_at, markdown)
            VALUES ('review', 1, 'review-gate', '2026-11-23T18:00:00Z', 'Original report');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            \(followUpWorker)
            while test ! -f .fixture-finish; do /bin/sleep 0.01; done
            exit 1
            """, in: project)

        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        let run = try XCTUnwrap(runner.selectedRun)
        let requestID = UUID()
        runner.followUp(run: run, project: project, stage: "review-gate", topics: "Fees",
                        requestID: requestID, model: "fixture")
        let worker = try await startedFollowUpWorker(in: project)
        defer { worker.cleanUp() }
        try Data().write(to: release, options: .atomic)
        for _ in 0..<200 where runner.followUpRunId != nil { try await Task.sleep(for: .milliseconds(10)) }

        XCTAssertNil(runner.followUpRunId)
        XCTAssertEqual(runner.followUpResults[run.id]?.requestID, requestID)
        XCTAssertEqual(runner.followUpResults[run.id]?.error, "Pi exited before confirming the result. Retry this request.")
        try await worker.assertExited()
        XCTAssertEqual(runner.selectedRunId, run.id)
        XCTAssertEqual(store.run(id: run.id)?.status, "completed")
        XCTAssertEqual(store.checkpoints(runId: run.id).map(\.status), ["pending"])
        XCTAssertEqual(store.reportRevisions(runId: run.id).map(\.markdown), ["Original report"])
    }

    @MainActor
    func testFollowUpTimeoutTerminatesDelegatedSubprocess() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at, source_manifest_json)
            VALUES ('run', 'contract-review', 'Synthetic review', '{}', 'completed',
                    '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z', '{}');
            """)
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        let pidFile = project.appendingPathComponent("subprocess.pid")
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            trap '' TERM
            /bin/sh -c '
                /bin/sleep 30 &
                printf "%s %s" "$1" "$!" > subprocess.pid.tmp
                /bin/mv subprocess.pid.tmp subprocess.pid
                wait
            ' delegate "$$" &
            wait
            """, in: project)

        let runner = PiRunner(trustFile: trust, followUpTimeoutDuration: .seconds(1))
        await runner.attach(projectDirectory: project)
        let run = try XCTUnwrap(runner.selectedRun)
        let requestID = UUID()
        runner.followUp(run: run, project: project, stage: "completed", topics: "Fees",
                        requestID: requestID, model: "fixture")
        for _ in 0..<100 where !FileManager.default.fileExists(atPath: pidFile.path) {
            try await Task.sleep(for: .milliseconds(10))
        }
        let pids = try String(contentsOf: pidFile, encoding: .utf8).split(separator: " ").compactMap { Int32($0) }
        let launcher = try XCTUnwrap(pids.first)
        let subprocess = try XCTUnwrap(pids.dropFirst().first)
        defer {
            if ProcessTree.ownsGroup(pid: launcher) { killpg(launcher, SIGKILL) }
            if kill(subprocess, 0) == 0 { kill(subprocess, SIGKILL) }
        }
        XCTAssertTrue(ProcessTree.ownsGroup(pid: launcher))
        XCTAssertEqual(kill(subprocess, 0), 0, "The delegated subprocess must start before the timeout")

        for _ in 0..<300 where runner.followUpRunId != nil || kill(launcher, 0) == 0 || kill(subprocess, 0) == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNil(runner.followUpRunId)
        XCTAssertEqual(runner.followUpResults[run.id]?.requestID, requestID)
        XCTAssertEqual(runner.followUpResults[run.id]?.error, "Pi did not confirm the result in time. Retry this request.")
        XCTAssertNotEqual(kill(launcher, 0), 0, "The launcher survived the follow-up timeout")
        XCTAssertNotEqual(kill(subprocess, 0), 0, "The delegated subprocess survived the follow-up timeout")
    }

    @MainActor
    func testDeletingDeselectedRunDiscardsItsPendingFollowUp() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('first', 'contract-review', 'First review', '{}', 'completed', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z'),
                   ('second', 'contract-review', 'Second review', '{}', 'completed', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            if test ! -f subprocess.pid; then
                \(followUpWorker)
                wait
            fi
            exit 1
            """, in: project)

        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        let first = try XCTUnwrap(store.run(id: "first"))
        let second = try XCTUnwrap(store.run(id: "second"))
        runner.select(runId: first.id)
        runner.followUp(run: first, project: project, stage: "completed", topics: "Fees",
                        requestID: UUID(), model: "fixture")
        let worker = try await startedFollowUpWorker(in: project)
        defer { worker.cleanUp() }
        XCTAssertEqual(runner.followUpRunId, first.id)

        runner.select(runId: second.id)
        runner.deleteRun(first)
        XCTAssertNil(store.run(id: first.id))
        XCTAssertEqual(runner.selectedRunId, second.id)
        XCTAssertNil(runner.followUpRunId)

        let requestID = UUID()
        runner.followUp(run: second, project: project, stage: "completed", topics: "Fees",
                        requestID: requestID, model: "fixture")
        XCTAssertEqual(runner.followUpRunId, second.id)
        for _ in 0..<200 where runner.followUpRunId != nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNil(runner.followUpRunId)
        XCTAssertNil(runner.followUpResults[first.id])
        XCTAssertEqual(runner.followUpResults[second.id]?.requestID, requestID)
        try await worker.assertExited()
        XCTAssertEqual(store.run(id: second.id)?.status, "completed")
    }

    @MainActor
    func testDelayedExitUpdatesTheOwningRunWithoutChangingTheOtherMatterView() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('interrupted', 'contract-review', 'First matter', '{}', 'stopped', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z'),
                   ('review', 'contract-review', 'Second matter', '{}', 'completed', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            INSERT INTO report_revisions (run_id, version, stage, created_at, markdown)
            VALUES ('review', 1, 'completed', '2026-11-23T18:00:00Z', 'Second matter report');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            : > .fixture-started
            while test ! -f .fixture-finish; do /bin/sleep 0.01; done
            exit 1
            """, in: project)

        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        defer { runner.stop() }
        let run = try XCTUnwrap(store.run(id: "interrupted"))
        runner.resume(run: run, project: project, model: "fixture", fallbackModel: "fixture")
        let marker = project.appendingPathComponent(".fixture-started").path
        for _ in 0..<200 where !FileManager.default.fileExists(atPath: marker) {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: marker))
        XCTAssertTrue(runner.isRunning)

        try seed(store.path, sql: "UPDATE runs SET status = 'running' WHERE id = 'interrupted'")
        runner.refresh()
        for _ in 0..<200 where runner.selectedRun?.status != "running" {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(runner.selectedRun?.status, "running")

        runner.select(runId: "review")
        for _ in 0..<200 where runner.reportRevisions.isEmpty {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(runner.reportRevisions.map(\.markdown), ["Second matter report"])
        XCTAssertEqual(runner.status, "Ready")
        try Data().write(to: project.appendingPathComponent(".fixture-finish"), options: .atomic)
        for _ in 0..<200 where runner.isRunning {
            try await Task.sleep(for: .milliseconds(10))
        }

        XCTAssertFalse(runner.isRunning)
        XCTAssertEqual(runner.selectedRun?.id, "review")
        XCTAssertEqual(runner.reportRevisions.map(\.markdown), ["Second matter report"])
        XCTAssertEqual(runner.status, "Ready")
        XCTAssertNil(runner.errorMessage)
        let stopped = try XCTUnwrap(store.run(id: run.id))
        XCTAssertEqual(stopped.status, "stopped")
        XCTAssertTrue(stopped.error?.contains("exit 1") == true)
    }

    @MainActor
    func testPromptRejectionReleasesResumeAndFollowUpWithoutChangingSavedReview() async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('interrupted', 'contract-review', 'Synthetic', '{}', 'stopped', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z'),
                   ('review', 'contract-review', 'Synthetic', '{}', 'completed', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at, decision_comment)
            VALUES ('prior', 'interrupted', 'gate', 'Prior decision', 'approved', '2026-11-23T18:00:00Z', 'Keep the original wording.'),
                   ('review-gate', 'review', 'gate', 'Attorney review', 'pending', '2026-11-23T18:00:00Z', NULL);
            INSERT INTO report_revisions (run_id, version, stage, created_at, markdown)
            VALUES ('review', 1, 'review-gate', '2026-11-23T18:00:00Z', 'Original report'),
                   ('review', 2, 'review-gate', '2026-11-23T18:00:00Z', 'Earlier follow-up');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            id=$(printf '%s\\n' "$request" | /usr/bin/sed -En 's/.*"id"[[:space:]]*:[[:space:]]*"([^"]+)".*/\\1/p')
            printf '%s\\n' '{"id":"another-request","type":"response","command":"prompt","success":false,"error":"Unrelated reply"}'
            printf '{"id":"%s","type":"response","command":"other","success":false,"error":"Unrelated command"}\\n' "$id"
            printf '{"id":"%s","type":"response","command":"prompt","success":true}\\n' "$id"
            printf '{"id":"%s","type":"response","command":"prompt","success":false,"error":"Prompt rejected"}\\n' "$id"
            while IFS= read -r hold; do :; done
            """, in: project)
        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        defer { runner.stop() }
        let interrupted = try XCTUnwrap(store.run(id: "interrupted"))
        runner.resume(run: interrupted, project: project, model: "fixture", fallbackModel: "fixture")
        for _ in 0..<100 where runner.isRunning { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertFalse(runner.isRunning)
        XCTAssertEqual(runner.errorMessage, "Prompt rejected")
        XCTAssertEqual(runner.status, "Could not launch")
        XCTAssertEqual(try rows(store.path, "SELECT status FROM runs WHERE id = 'interrupted'"), ["stopped"])
        XCTAssertEqual(try rows(store.path, "SELECT status || '|' || decision_comment FROM checkpoints WHERE id = 'prior'"),
                       ["approved|Keep the original wording."])

        let review = try XCTUnwrap(store.run(id: "review"))
        let requestID = UUID()
        runner.followUp(run: review, project: project, stage: "review-gate", topics: "Fees",
                        requestID: requestID, model: "fixture")
        for _ in 0..<100 where runner.followUpResults[review.id] == nil { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNil(runner.followUpRunId)
        XCTAssertEqual(runner.followUpResults[review.id]?.error, "Prompt rejected")
        XCTAssertEqual(runner.followUpResults[review.id]?.requestID, requestID)
        XCTAssertNil(runner.followUpResults[review.id]?.version)
        // Attaching elsewhere also releases a follow-up still waiting on its fixture.
        await runner.attach(projectDirectory: project.appendingPathComponent("cleanup"))
        XCTAssertEqual(try rows(store.path, "SELECT status FROM checkpoints WHERE id = 'review-gate'"), ["pending"])
        XCTAssertEqual(store.reportRevisions(runId: review.id).map(\.markdown), ["Original report", "Earlier follow-up"])
    }

    @MainActor
    func testNativeStopCannotBeStrandedByLaunchingWithoutAStore() async throws {
        let fm = FileManager.default
        let project = fm.temporaryDirectory.appendingPathComponent("pi-missing-store-\(UUID().uuidString)")
        let database = project.appendingPathComponent("data/orchestrator.sqlite")
        try fm.createDirectory(at: database, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            printf '%s' "$request" > .fixture-request
            """, in: project)

        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        XCTAssertTrue(runner.storeUnavailable)
        let workflow = WorkflowDefinition(id: "contract-review", title: "Synthetic", icon: "", description: "", groupId: "", status: .ready, launch: nil)
        let requestFile = project.appendingPathComponent(".fixture-request")
        runner.start(workflow: workflow, params: [:], sourceDocument: "fixture.md", model: "fixture")
        XCTAssertFalse(runner.isRunning)
        XCTAssertNil(runner.selectedRunId)
        XCTAssertEqual(runner.status, "Ready")
        XCTAssertTrue(runner.errorMessage?.contains("run journal") == true)
        guard !runner.isRunning else { return }
        XCTAssertFalse(fm.fileExists(atPath: requestFile.path))
        XCTAssertTrue(runner.stop())

        try fm.removeItem(at: database)
        let reopened = await runner.retryOpeningStore()
        XCTAssertTrue(reopened)
        XCTAssertFalse(runner.storeUnavailable)
        runner.start(workflow: workflow, params: [:], sourceDocument: "fixture.md", model: "fixture")
        XCTAssertTrue(runner.isRunning)
        XCTAssertNil(runner.errorMessage)
        XCTAssertNotNil(runner.selectedRunId)
        for _ in 0..<200 where runner.isRunning {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(runner.isRunning)
        let request = try String(contentsOf: requestFile, encoding: .utf8)
        XCTAssertTrue(request.contains("/orchestrator start "))
    }

    @MainActor
    func testNativeStopCommitsTheInterruptionAndEndsPi() async throws {
        try await checkNativeStop(rejectFirst: false)
    }

    @MainActor
    func testNativeStopKeepsPiAndThePendingGateWhenTheJournalWriteFails() async throws {
        try await checkNativeStop(rejectFirst: true)
    }

    @MainActor
    private func checkNativeStop(rejectFirst: Bool) async throws {
        let (store, project) = try makeStore()
        defer { try? FileManager.default.removeItem(at: project) }
        let trust = project.appendingPathComponent("fixture-trust.json")
        let canonical = project.standardizedFileURL.resolvingSymlinksInPath().path
        try JSONSerialization.data(withJSONObject: [canonical: true]).write(to: trust)
        try seed(store.path, sql: """
            INSERT INTO runs (id, workflow, title, params_json, status, created_at, updated_at)
            VALUES ('interrupted', 'contract-review', 'Synthetic', '{}', 'stopped', '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
            INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at)
            VALUES ('gate', 'interrupted', 'gate', 'Attorney review', 'pending', '2026-11-23T18:00:00Z');
            """)
        try installLauncherStub("""
            #!/bin/sh
            IFS= read -r request || exit 1
            printf '%s' "$$" > .fixture-pid
            while IFS= read -r request; do :; done
            """, in: project)

        let runner = PiRunner(trustFile: trust)
        await runner.attach(projectDirectory: project)
        defer {
            try? seed(store.path, sql: "DROP TRIGGER IF EXISTS reject_interrupt")
            runner.stop()
        }
        let run = try XCTUnwrap(store.run(id: "interrupted"))
        runner.resume(run: run, project: project, model: "fixture", fallbackModel: "fixture")
        let pidFile = project.appendingPathComponent(".fixture-pid")
        var pid: Int32?
        for _ in 0..<200 {
            if let text = try? String(contentsOf: pidFile, encoding: .utf8), let started = Int32(text), started > 0 {
                pid = started
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        let pi = try XCTUnwrap(pid)
        XCTAssertTrue(runner.isRunning)
        XCTAssertEqual(kill(pi, 0), 0)
        try seed(store.path, sql: "UPDATE runs SET status = 'running' WHERE id = 'interrupted'")

        if rejectFirst {
            try seed(store.path, sql: """
                CREATE TRIGGER reject_interrupt BEFORE INSERT ON run_events
                  WHEN NEW.type = 'run_interrupted' BEGIN SELECT RAISE(ABORT, 'interrupt journal failed'); END;
                """)
            runner.stop()
            XCTAssertTrue(runner.isRunning, "A rolled-back interruption must keep the active transport")
            XCTAssertTrue(runner.errorMessage?.contains("Retry Stop") == true)
            XCTAssertEqual(kill(pi, 0), 0)
            XCTAssertEqual(store.run(id: run.id)?.status, "running")
            XCTAssertEqual(store.checkpoints(runId: run.id).map(\.status), ["pending"])
            XCTAssertTrue(store.events(runId: run.id).isEmpty)
            guard runner.isRunning else { return }

            let workflow = WorkflowDefinition(id: run.workflow, title: run.title, icon: "", description: "", groupId: "", status: .ready, launch: nil)
            runner.start(workflow: workflow, params: [:], sourceDocument: "fixture.md", model: "fixture")
            XCTAssertEqual(runner.selectedRunId, run.id)
            runner.deleteRun(run)
            XCTAssertEqual(store.run(id: run.id)?.status, "running")
            XCTAssertTrue(runner.isRunning)
            try seed(store.path, sql: "DROP TRIGGER reject_interrupt")
        }

        runner.stop()
        XCTAssertFalse(runner.isRunning)
        XCTAssertNil(runner.errorMessage)
        XCTAssertEqual(store.run(id: run.id)?.status, "stopped")
        XCTAssertEqual(store.checkpoints(runId: run.id).map(\.status), ["cancelled"])
        XCTAssertEqual(store.events(runId: run.id).map(\.type), ["run_interrupted"])
        for _ in 0..<200 where kill(pi, 0) == 0 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNotEqual(kill(pi, 0), 0, "Pi should exit after the interruption is saved")
    }

    private func installLauncherStub(_ script: String, in project: URL) throws {
        let launcher = project.appendingPathComponent(".pi/runtime/pi")
        try FileManager.default.createDirectory(at: launcher.deletingLastPathComponent(), withIntermediateDirectories: true)
        try script.write(to: launcher, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: launcher.path)
    }

    func testSessionFilesOfTheDeletedRunAreRemovedAndNothingOutsidePiSessions() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("pi-delete-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: base) }
        let root = base.appendingPathComponent("sessions/pi-agents")
        let runFolder = root.appendingPathComponent("pi-run-1")
        try fm.createDirectory(at: runFolder, withIntermediateDirectories: true)
        let a = runFolder.appendingPathComponent("a.jsonl"), b = runFolder.appendingPathComponent("b.jsonl")
        let otherRun = root.appendingPathComponent("pi-run-2/c.jsonl")
        try fm.createDirectory(at: otherRun.deletingLastPathComponent(), withIntermediateDirectories: true)
        let outside = base.appendingPathComponent("matter.jsonl")
        let notSession = runFolder.appendingPathComponent("notes.md")
        for url in [a, b, otherRun, outside, notSession] { try Data("x".utf8).write(to: url) }

        let removed = SessionFiles.remove(
            [a.path, b.path, outside.path, notSession.path, root.appendingPathComponent("../../matter.jsonl").path, "/nonexistent/x.jsonl"],
            base: base, sessionsFolder: ["sessions", "pi-agents"]
        )
        XCTAssertEqual(removed, 2)
        XCTAssertFalse(fm.fileExists(atPath: a.path))
        XCTAssertFalse(fm.fileExists(atPath: b.path))
        XCTAssertTrue(fm.fileExists(atPath: otherRun.path), "another run's session is untouched")
        XCTAssertTrue(fm.fileExists(atPath: outside.path), "nothing outside Pi's sessions folder is deleted")
        XCTAssertTrue(fm.fileExists(atPath: notSession.path), "only .jsonl session files are deleted")
        XCTAssertTrue(fm.fileExists(atPath: runFolder.path), "folder kept while it still has files")

        try fm.removeItem(at: notSession)
        let c = runFolder.appendingPathComponent("c.jsonl")
        try Data("x".utf8).write(to: c)
        SessionFiles.remove([c.path], base: base, sessionsFolder: ["sessions", "pi-agents"])
        XCTAssertFalse(fm.fileExists(atPath: runFolder.path), "an emptied session folder goes too")
        XCTAssertTrue(fm.fileExists(atPath: root.path), "the sessions root itself stays")
    }

    // MARK: helpers

    private let followUpWorker = """
        (trap '' TERM; exec /bin/sleep 30) &
        printf '%s %s' "$$" "$!" > subprocess.pid.tmp
        /bin/mv subprocess.pid.tmp subprocess.pid
        """

    private struct FollowUpWorker {
        let launcher: Int32
        let child: Int32

        func cleanUp() {
            if getpgid(child) == launcher { killpg(launcher, SIGKILL) }
        }

        func assertExited() async throws {
            for _ in 0..<200 where kill(launcher, 0) == 0 || kill(child, 0) == 0 {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertNotEqual(kill(launcher, 0), 0, "The follow-up launcher survived teardown")
            XCTAssertNotEqual(kill(child, 0), 0, "The delegated worker survived follow-up teardown")
        }
    }

    @MainActor
    private func startedFollowUpWorker(in project: URL) async throws -> FollowUpWorker {
        let marker = project.appendingPathComponent("subprocess.pid")
        for _ in 0..<200 where !FileManager.default.fileExists(atPath: marker.path) {
            try await Task.sleep(for: .milliseconds(10))
        }
        let pids = try String(contentsOf: marker, encoding: .utf8).split(separator: " ").compactMap { Int32($0) }
        XCTAssertEqual(pids.count, 2)
        let worker = FollowUpWorker(launcher: try XCTUnwrap(pids.first), child: try XCTUnwrap(pids.dropFirst().first))
        XCTAssertTrue(ProcessTree.ownsGroup(pid: worker.launcher))
        XCTAssertEqual(getpgid(worker.child), worker.launcher)
        return worker
    }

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

    private func rows(_ path: String, _ sql: String) throws -> [String] {
        var db: OpaquePointer?
        guard sqlite3_open(path, &db) == SQLITE_OK else { throw XCTSkip("cannot open store") }
        defer { sqlite3_close(db) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { XCTFail("bad sql \(sql)"); return [] }
        defer { sqlite3_finalize(stmt) }
        var out: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            out.append(sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? "")
        }
        return out
    }
}
