import XCTest
import SQLite3
@testable import Pi

/// 2026-11-23 review leftovers, app side: structured step edits (5), Stop (8),
/// a completed run with no final review (11). Items 9-11's extension halves are
/// tested in `.pi/extensions/orchestrator/test/overrides-stop-resume.test.ts`.
final class OverridesStopResumeTests: XCTestCase {

    // MARK: 5. Structured step overrides

    func testJSONObjectAndArrayEditsAreSavedAsStructures() {
        XCTAssertEqual(RunStore.overrideJSON(for: "{\n  \"items\": [\"a\", \"b\"],\n  \"count\": 2\n}"), #"{"count":2,"items":["a","b"]}"#)
        XCTAssertEqual(RunStore.overrideJSON(for: "  [1, {\"x\": true}]\n"), #"[1,{"x":true}]"#)
    }

    func testPlainTextAndNonContainerJSONStayStrings() {
        XCTAssertEqual(RunStore.overrideJSON(for: "Narrow to 2024."), #""Narrow to 2024.""#)
        // Looks like JSON but is not: kept as the attorney's text.
        XCTAssertEqual(RunStore.overrideJSON(for: "{ not json"), #""{ not json""#)
        // Bare scalars are text an attorney typed, not a structure.
        XCTAssertEqual(RunStore.overrideJSON(for: "42"), #""42""#)
        XCTAssertEqual(RunStore.overrideJSON(for: "true"), #""true""#)
    }

    func testSavedStructuredOverrideIsWhatResumeReadsAndWhatTheCardShows() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "run-5", status: "stopped")
        try seed(store.path, sql: """
        INSERT INTO run_events (run_id, at, type, label, summary, value_json, step_index)
        VALUES ('run-5', '2026-11-23T18:00:00Z', 'node_completed', 'inventory', 'Completed inventory', '{"items":["original"]}', 0),
               ('run-5', '2026-11-23T18:00:01Z', 'node_completed', 'report', 'Completed report', '"draft"', 1);
        """)
        XCTAssertTrue(store.setStepOverride(runId: "run-5", stepIndex: 0, text: "{\"items\": [\"edited\", \"added\"]}", note: nil))
        XCTAssertTrue(store.setStepOverride(runId: "run-5", stepIndex: 1, text: "final wording", note: nil))

        // The extension JSON.parses value_json: an object, not a quoted string.
        XCTAssertEqual(try rows(store.path, "SELECT value_json FROM step_overrides WHERE run_id = 'run-5' ORDER BY step_index"),
                       [#"{"items":["edited","added"]}"#, #""final wording""#])

        let outputs = store.stepOutputs(runId: "run-5")
        XCTAssertEqual(outputs.map(\.isOverridden), [true, true])
        XCTAssertEqual(outputs[0].valueText, "{\n  \"items\" : [\n    \"edited\",\n    \"added\"\n  ]\n}")
        XCTAssertEqual(outputs[1].valueText, "final wording")

        // Revert brings the stored output back.
        XCTAssertTrue(store.clearStepOverride(runId: "run-5", stepIndex: 0))
        let reverted = store.stepOutputs(runId: "run-5")
        XCTAssertFalse(reverted[0].isOverridden)
        XCTAssertTrue(reverted[0].valueText.contains("original"))
    }

    func testStepCardRendersLatestHistoricalValuesWithoutChangingTheJournal() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "history", status: "stopped")
        try seedRun(store.path, id: "other", status: "stopped")
        try seed(store.path, sql: """
        INSERT INTO run_events (run_id, at, type, label, summary, value_json, step_index) VALUES
          ('history', '2026-11-23T18:00:00Z', 'node_completed', 'obsolete', '', 'true', 0),
          ('history', '2026-11-23T18:00:01Z', 'node_completed', 'incomplete JSON', '', '{"notes":', 1),
          ('history', '2026-11-23T18:00:02Z', 'node_completed', 'current', '', '"Recovered notes"', 0),
          ('history', '2026-11-23T18:00:03Z', 'node_completed', 'scalar', '', 'null', 2),
          ('history', '2026-11-23T18:00:04Z', 'node_completed', 'child', '', '"Child output"', NULL),
          ('history', '2026-11-23T18:00:05Z', 'node_failed', 'failed attempt', '', '"Failed attempt"', 0),
          ('other',   '2026-11-23T18:00:06Z', 'node_completed', 'other run', '', '"Other output"', 0);
        """)
        let historySQL = "SELECT label || '|' || value_json FROM run_events WHERE run_id = 'history' ORDER BY seq"
        let history = try rows(store.path, historySQL)
        XCTAssertEqual(history.count, 6)

        let outputs = store.stepOutputs(runId: "history")
        XCTAssertEqual(outputs.map(\.stepIndex), [0, 1, 2])
        XCTAssertEqual(outputs.map(\.label), ["current", "incomplete JSON", "scalar"])
        XCTAssertEqual(outputs.map(\.valueText), ["Recovered notes", #"{"notes":"#, "null"])
        XCTAssertEqual(outputs.map(\.isOverridden), [false, false, false])
        XCTAssertEqual(try rows(store.path, historySQL), history)
    }

    // MARK: 8. Stop

    @MainActor
    func testDeselectedGateDecisionDoesNotWriteToJournal() async throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "first", status: "running")
        try seedRun(store.path, id: "second", status: "running")
        let now = RunStore.timestamp()
        try seed(store.path, sql: """
        UPDATE runs SET updated_at = '\(now)';
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES
          ('first-gate', 'first', 'gate', 'Review the first draft', 'pending', '\(now)'),
          ('second-gate', 'second', 'gate', 'Review the second draft', 'pending', '\(now)');
        """)
        let runner = PiRunner()
        let attached = await runner.attach(projectDirectory: dir)
        XCTAssertTrue(attached)
        runner.select(runId: "first")
        let first = try XCTUnwrap(runner.selectedRun)
        guard case .awaitingGate(let gate) = runner.reviewState(for: first) else {
            return XCTFail("Expected a pending gate for the first run")
        }
        let selection = try XCTUnwrap(runner.journalSelection(for: first.id))

        runner.select(runId: "second")
        XCTAssertFalse(runner.decideGate(selection, checkpoint: gate, approved: true, comment: "Continue."))
        runner.select(runId: nil)
        XCTAssertFalse(runner.decideGate(selection, checkpoint: gate, approved: false, comment: "Revise the draft."))
        XCTAssertEqual(store.checkpoints(runId: "first"), [gate])
        XCTAssertTrue(store.events(runId: "first").isEmpty)
        XCTAssertEqual(store.checkpoints(runId: "second").map(\.status), ["pending"])
        XCTAssertTrue(store.events(runId: "second").isEmpty)
        XCTAssertNil(runner.errorMessage)

        runner.select(runId: "first")
        let note = "Review the term.\nKeep the existing definition."
        XCTAssertTrue(runner.decideGate(selection, checkpoint: gate, approved: false, comment: note))
        XCTAssertEqual(store.checkpoints(runId: "first").map(\.status), ["changes_requested"])
        XCTAssertEqual(store.checkpoints(runId: "first").first?.decisionComment, note)
        XCTAssertEqual(store.events(runId: "first").map(\.type), ["checkpoint_decided"])
    }

    @MainActor
    func testGateDecisionFromPreviousProjectLeavesCurrentJournalAndErrorStateAlone() async throws {
        let (firstStore, firstDir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: firstDir) }
        let (secondStore, secondDir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: secondDir) }
        let runId = "review"
        let now = RunStore.timestamp()
        for (store, gateId) in [(firstStore, "first-gate"), (secondStore, "second-gate")] {
            try seedRun(store.path, id: runId, status: "running")
            try seed(store.path, sql: """
            UPDATE runs SET updated_at = '\(now)';
            INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at)
            VALUES ('\(gateId)', '\(runId)', 'gate', 'Review the draft', 'pending', '\(now)');
            """)
        }

        let runner = PiRunner()
        let attachedFirst = await runner.attach(projectDirectory: firstDir)
        XCTAssertTrue(attachedFirst)
        let firstRun = try XCTUnwrap(runner.selectedRun)
        guard case .awaitingGate(let firstGate) = runner.reviewState(for: firstRun) else {
            return XCTFail("Expected a pending gate in the first journal")
        }
        let firstSelection = try XCTUnwrap(runner.journalSelection(for: firstRun.id))

        let attachedSecond = await runner.attach(projectDirectory: secondDir)
        XCTAssertTrue(attachedSecond)
        let secondRun = try XCTUnwrap(runner.selectedRun)
        guard case .awaitingGate(let secondGate) = runner.reviewState(for: secondRun) else {
            return XCTFail("Expected a pending gate in the second journal")
        }
        let secondSelection = try XCTUnwrap(runner.journalSelection(for: secondRun.id))
        XCTAssertFalse(runner.decideGate(firstSelection, checkpoint: firstGate, approved: true, comment: "Continue."))
        XCTAssertFalse(runner.decideGate(firstSelection, checkpoint: firstGate, approved: false, comment: "Revise the draft."))
        XCTAssertEqual(firstStore.checkpoints(runId: runId), [firstGate])
        XCTAssertEqual(secondStore.checkpoints(runId: runId), [secondGate])
        XCTAssertTrue(firstStore.events(runId: runId).isEmpty)
        XCTAssertTrue(secondStore.events(runId: runId).isEmpty)
        XCTAssertNil(runner.errorMessage)

        XCTAssertTrue(runner.decideGate(secondSelection, checkpoint: secondGate, approved: true, comment: "Continue."))
        XCTAssertEqual(secondStore.checkpoints(runId: runId).map(\.status), ["approved"])
        XCTAssertEqual(secondStore.checkpoints(runId: runId).first?.decisionComment, "Continue.")
        XCTAssertEqual(secondStore.events(runId: runId).map(\.type), ["checkpoint_decided"])

        let reattachedFirst = await runner.attach(projectDirectory: firstDir)
        XCTAssertTrue(reattachedFirst)
        XCTAssertFalse(runner.decideGate(firstSelection, checkpoint: firstGate, approved: false, comment: "Revise the draft."))
        XCTAssertEqual(firstStore.checkpoints(runId: runId), [firstGate])
        XCTAssertNil(runner.errorMessage)
        let reselected = try XCTUnwrap(runner.journalSelection(for: firstRun.id))
        XCTAssertTrue(runner.decideGate(reselected, checkpoint: firstGate, approved: false, comment: "Revise the draft."))
        XCTAssertEqual(firstStore.checkpoints(runId: runId).map(\.status), ["changes_requested"])
        XCTAssertEqual(firstStore.checkpoints(runId: runId).first?.decisionComment, "Revise the draft.")
        XCTAssertEqual(firstStore.events(runId: runId).map(\.type), ["checkpoint_decided"])
    }

    func testCheckpointDecisionJournalFailureRollsBackAndAllowsRetry() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "r", status: "running")
        try seed(store.path, sql: """
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES
          ('gate', 'r', 'gate', 'Review this step', 'pending', '2026-11-23T18:00:00Z'),
          ('final', 'r', 'final_review', 'Review the report', 'pending', '2026-11-23T18:00:00Z');
        CREATE TRIGGER reject_decision BEFORE INSERT ON run_events
          WHEN NEW.type = 'checkpoint_decided' BEGIN SELECT RAISE(ABORT, 'decision journal failed'); END;
        """)
        for id in ["gate", "final"] {
            XCTAssertFalse(store.decide(checkpointId: id, status: "approved", comment: "Signed."))
        }
        XCTAssertEqual(store.checkpoints(runId: "r").map(\.status), ["pending", "pending"])
        XCTAssertTrue(store.checkpoints(runId: "r").allSatisfy { $0.decidedAt == nil && $0.decisionComment == nil })
        XCTAssertTrue(store.events(runId: "r").isEmpty)

        try seed(store.path, sql: "DROP TRIGGER reject_decision")
        XCTAssertTrue(store.decide(checkpointId: "gate", status: "approved", comment: "Signed."))
        XCTAssertTrue(store.decide(checkpointId: "final", status: "changes_requested", comment: ""))
        XCTAssertFalse(store.decide(checkpointId: "gate", status: "changes_requested", comment: "Duplicate"))
        XCTAssertEqual(store.checkpoints(runId: "r").map(\.decisionComment), ["Signed.", ""])
        XCTAssertEqual(try rows(store.path, """
        SELECT json_extract(payload_json, '$.checkpointId') || '|' || json_extract(payload_json, '$.status')
        FROM run_events WHERE run_id = 'r' AND type = 'checkpoint_decided' ORDER BY seq
        """), ["gate|approved", "final|changes_requested"])
    }

    func testStopJournalFailureRollsBackRunAndCheckpointAndAllowsRetry() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "r", status: "running")
        try seed(store.path, sql: """
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at)
        VALUES ('g', 'r', 'gate', 'Review this step', 'pending', '2026-11-23T18:00:00Z');
        CREATE TRIGGER reject_interrupt BEFORE INSERT ON run_events
          WHEN NEW.type = 'run_interrupted' BEGIN SELECT RAISE(ABORT, 'interrupt journal failed'); END;
        """)
        XCTAssertFalse(store.markStoppedByUser(runId: "r"))
        XCTAssertEqual(store.run(id: "r")?.status, "running")
        XCTAssertEqual(store.checkpoints(runId: "r").map(\.status), ["pending"])
        XCTAssertTrue(store.events(runId: "r").isEmpty)

        try seed(store.path, sql: "DROP TRIGGER reject_interrupt")
        XCTAssertTrue(store.markStoppedByUser(runId: "r"))
        XCTAssertTrue(store.markStoppedByUser(runId: "r"))
        XCTAssertEqual(store.run(id: "r")?.status, "stopped")
        XCTAssertEqual(store.checkpoints(runId: "r").map(\.status), ["cancelled"])
        XCTAssertEqual(store.events(runId: "r").map(\.type), ["run_interrupted"])
    }

    func testStopByUserStopsTheRunAndCancelsItsWaitingGatesOnly() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "run-8", status: "running")
        try seedRun(store.path, id: "other", status: "running")
        try seed(store.path, sql: """
        INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES
          ('g-wait', 'run-8', 'gate', 'Approve?', 'pending', '2026-11-23T18:00:00Z'),
          ('g-done', 'run-8', 'gate', 'Earlier', 'approved', '2026-11-23T17:00:00Z'),
          ('g-other', 'other', 'gate', 'Approve?', 'pending', '2026-11-23T18:00:00Z');
        """)
        XCTAssertTrue(store.markStoppedByUser(runId: "run-8"))
        XCTAssertEqual(try rows(store.path, "SELECT status || '|' || error FROM runs WHERE id = 'run-8'"), ["stopped|Stopped by the user."])
        XCTAssertEqual(try rows(store.path, "SELECT id || '|' || status FROM checkpoints ORDER BY id"),
                       ["g-done|approved", "g-other|pending", "g-wait|cancelled"])
        let run = try XCTUnwrap(store.run(id: "run-8"))
        XCTAssertEqual(store.reviewState(for: run, checkpoints: store.checkpoints(runId: "run-8")), .stopped)
        XCTAssertTrue(store.pendingCheckpoints().allSatisfy { $0.runId == "other" })
    }

    func testOrphanedRunsStillKeepTheirGatesPendingForResume() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "run-8", status: "running")
        try seed(store.path, sql: "INSERT INTO checkpoints (id, run_id, kind, title, status, requested_at) VALUES ('g', 'run-8', 'gate', 'Approve?', 'pending', '2026-11-23T18:00:00Z');")
        XCTAssertTrue(store.markOrphaned(runId: "run-8", message: "Pi exited."))
        XCTAssertEqual(try rows(store.path, "SELECT status FROM checkpoints"), ["pending"])
    }

    func testTerminatingPiEndsItsGrandchildrenToo() throws {
        let pidFile = FileManager.default.temporaryDirectory.appendingPathComponent("pi-grandchild-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: pidFile) }
        // Pi -> delegated agent (inner sh) -> its own process (sleep): a grandchild of Pi.
        let pi = Process()
        pi.executableURL = URL(fileURLWithPath: "/bin/sh")
        pi.arguments = ["-c", "/bin/sh -c 'sleep 60 & echo $! > \"$1\"; wait' inner \"$0\" & wait", pidFile.path]
        try pi.run()
        defer { if pi.isRunning { kill(pi.processIdentifier, SIGKILL) } }

        let grandchild = try waitForPid(in: pidFile)
        XCTAssertTrue(ProcessTree.ownsGroup(pid: pi.processIdentifier), "Process should start Pi as its own group leader")
        XCTAssertFalse(ProcessTree.ownsGroup(pid: getpid()), "the app's own group must never be signalled")
        XCTAssertEqual(kill(grandchild, 0), 0)

        ProcessTree.terminate(pid: pi.processIdentifier)
        pi.terminate()
        let deadline = Date().addingTimeInterval(5)
        while kill(grandchild, 0) == 0 && Date() < deadline { usleep(50_000) }
        XCTAssertNotEqual(kill(grandchild, 0), 0, "a grandchild of Pi survived Stop")
    }

    // MARK: 11. Completed run with no final review

    @MainActor
    func testFinalReviewActionsFollowRunSelectionAndAllowReselection() async throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "first", status: "completed", result: "# First report")
        try seedRun(store.path, id: "second", status: "completed", result: "# Second report")
        let runner = PiRunner()
        let attached = await runner.attach(projectDirectory: dir)
        XCTAssertTrue(attached)
        runner.select(runId: "first")
        let selection = try XCTUnwrap(runner.journalSelection(for: "first"))

        runner.select(runId: "second")
        runner.reopenReview(selection)
        runner.setReviewed(selection, itemId: "issue", reviewed: true)
        XCTAssertTrue(store.checkpoints(runId: "first").isEmpty)
        XCTAssertTrue(store.reviewChecks(runId: "first").isEmpty)

        runner.select(runId: "first")
        runner.reopenReview(selection)
        runner.setReviewed(selection, itemId: "issue", reviewed: true)
        let checkpoint = try XCTUnwrap(store.checkpoints(runId: "first").first)
        XCTAssertEqual(checkpoint.summaryMarkdown, "# First report")
        XCTAssertEqual(store.reviewChecks(runId: "first"), ["issue": true])

        runner.select(runId: "second")
        XCTAssertFalse(runner.decideFinalReview(selection, checkpoint: checkpoint, approved: true, comment: "Approved."))
        runner.select(runId: nil)
        XCTAssertFalse(runner.decideFinalReview(selection, checkpoint: checkpoint, approved: false, comment: "Revise."))
        XCTAssertEqual(store.checkpoints(runId: "first"), [checkpoint])
        XCTAssertTrue(store.events(runId: "first").isEmpty)
        XCTAssertNil(runner.errorMessage)

        runner.select(runId: "first")
        let note = "Review the term.\nKeep the existing definition."
        XCTAssertTrue(runner.decideFinalReview(selection, checkpoint: checkpoint, approved: false, comment: note))
        runner.select(runId: "second")
        runner.reopenReview(selection)
        XCTAssertEqual(store.checkpoints(runId: "first").map(\.status), ["changes_requested"])
        XCTAssertEqual(store.checkpoints(runId: "first").first?.decisionComment, note)
        XCTAssertTrue(store.checkpoints(runId: "second").isEmpty)
        XCTAssertTrue(store.reviewChecks(runId: "second").isEmpty)

        runner.select(runId: "first")
        runner.reopenReview(selection)
        runner.reopenReview(selection)
        let reopened = store.checkpoints(runId: "first").filter(\.isPending)
        XCTAssertEqual(reopened.count, 1)
        XCTAssertTrue(runner.decideFinalReview(selection, checkpoint: try XCTUnwrap(reopened.first), approved: true, comment: "Approved."))
        XCTAssertEqual(store.events(runId: "first").map(\.type), ["checkpoint_decided", "checkpoint_decided"])
    }

    @MainActor
    func testFinalReviewActionsStayWithTheirJournalAcrossProjectSwitch() async throws {
        let (firstStore, firstDir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: firstDir) }
        let (secondStore, secondDir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: secondDir) }
        let runId = "review"
        try seedRun(firstStore.path, id: runId, status: "completed", result: "# First report")
        try seedRun(secondStore.path, id: runId, status: "completed", result: "# Second report")
        XCTAssertTrue(firstStore.reopenFinalReview(runId: runId))
        let firstCheckpoint = try XCTUnwrap(firstStore.checkpoints(runId: runId).first)
        let runner = PiRunner()
        let attachedFirst = await runner.attach(projectDirectory: firstDir)
        XCTAssertTrue(attachedFirst)
        let firstSelection = try XCTUnwrap(runner.journalSelection(for: runId))

        let attachedSecond = await runner.attach(projectDirectory: secondDir)
        XCTAssertTrue(attachedSecond)
        let secondSelection = try XCTUnwrap(runner.journalSelection(for: runId))
        runner.reopenReview(firstSelection)
        runner.setReviewed(firstSelection, itemId: "issue", reviewed: true)
        XCTAssertFalse(runner.decideFinalReview(firstSelection, checkpoint: firstCheckpoint, approved: true, comment: "Approved."))
        XCTAssertEqual(firstStore.checkpoints(runId: runId), [firstCheckpoint])
        XCTAssertTrue(firstStore.reviewChecks(runId: runId).isEmpty)
        XCTAssertTrue(firstStore.events(runId: runId).isEmpty)
        XCTAssertTrue(secondStore.checkpoints(runId: runId).isEmpty)
        XCTAssertTrue(secondStore.reviewChecks(runId: runId).isEmpty)
        XCTAssertTrue(secondStore.events(runId: runId).isEmpty)
        XCTAssertTrue(runner.reviewChecks.isEmpty)
        XCTAssertNil(runner.errorMessage)

        runner.reopenReview(secondSelection)
        let secondCheckpoint = try XCTUnwrap(secondStore.checkpoints(runId: runId).first)
        XCTAssertEqual(secondCheckpoint.summaryMarkdown, "# Second report")
        XCTAssertTrue(runner.decideFinalReview(secondSelection, checkpoint: secondCheckpoint, approved: true, comment: "Approved."))

        let reattachedFirst = await runner.attach(projectDirectory: firstDir)
        XCTAssertTrue(reattachedFirst)
        let reselected = try XCTUnwrap(runner.journalSelection(for: runId))
        runner.setReviewed(reselected, itemId: "issue", reviewed: true)
        XCTAssertEqual(firstStore.reviewChecks(runId: runId), ["issue": true])
        XCTAssertTrue(runner.decideFinalReview(reselected, checkpoint: firstCheckpoint, approved: true, comment: "Approved."))
        XCTAssertEqual(firstStore.events(runId: runId).map(\.type), ["checkpoint_decided"])
        XCTAssertEqual(secondStore.events(runId: runId).map(\.type), ["checkpoint_decided"])
    }

    func testCompletedRunWithoutFinalReviewOffersStartFinalReview() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "run-11", status: "completed", result: "# The report")
        let run = try XCTUnwrap(store.run(id: "run-11"))
        XCTAssertEqual(store.reviewState(for: run, checkpoints: []), .awaitingReview)
        XCTAssertEqual(FinalReviewControl.choose(state: .awaitingReview, checkpoints: []), .start)

        XCTAssertTrue(store.reopenFinalReview(runId: "run-11"))
        let checkpoints = store.checkpoints(runId: "run-11")
        XCTAssertEqual(checkpoints.count, 1)
        XCTAssertEqual(checkpoints.first?.kind, "final_review")
        XCTAssertTrue(checkpoints.first?.isPending == true)
        XCTAssertEqual(checkpoints.first?.summaryMarkdown, "# The report")
        XCTAssertEqual(FinalReviewControl.choose(state: store.reviewState(for: run, checkpoints: checkpoints), checkpoints: checkpoints), .none)

        // A second press adds no second pending card.
        XCTAssertFalse(store.reopenFinalReview(runId: "run-11"))
        XCTAssertEqual(store.checkpoints(runId: "run-11").count, 1)
    }

    func testCancelledFinalReviewAlsoOffersStartAndDecidedOnesOfferReopen() throws {
        let cancelled = checkpoint(kind: "final_review", status: "cancelled")
        XCTAssertEqual(FinalReviewControl.choose(state: .awaitingReview, checkpoints: [cancelled]), .start)
        XCTAssertEqual(FinalReviewControl.choose(state: .approved, checkpoints: [checkpoint(kind: "final_review", status: "approved")]), .reopen)
        XCTAssertEqual(FinalReviewControl.choose(state: .changesRequested, checkpoints: []), .reopen)
        XCTAssertEqual(FinalReviewControl.choose(state: .running, checkpoints: []), .none)
        XCTAssertEqual(FinalReviewControl.choose(state: .stopped, checkpoints: []), .none)
    }

    func testStartFinalReviewIsRefusedForARunThatDidNotComplete() throws {
        let (store, dir) = try makeStore()
        defer { try? FileManager.default.removeItem(at: dir) }
        try seedRun(store.path, id: "run-f", status: "failed")
        XCTAssertFalse(store.reopenFinalReview(runId: "run-f"))
        XCTAssertTrue(store.checkpoints(runId: "run-f").isEmpty)
    }

    // MARK: helpers

    private func checkpoint(kind: String, status: String) -> CheckpointRecord {
        CheckpointRecord(id: UUID().uuidString, runId: "r", kind: kind, title: "t", summaryMarkdown: nil, status: status,
                         decisionComment: nil, requestedAt: "2026-11-23T18:00:00Z", decidedAt: nil)
    }

    private func waitForPid(in file: URL) throws -> Int32 {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if let text = try? String(contentsOf: file, encoding: .utf8),
               let pid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)) { return pid }
            usleep(50_000)
        }
        throw XCTSkip("the test's grandchild process never started")
    }

    private func makeStore() throws -> (RunStore, URL) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pi-store-\(UUID().uuidString)")
        let store = try XCTUnwrap(RunStore(projectDirectory: dir))
        return (store, dir)
    }

    private func seedRun(_ path: String, id: String, status: String, result: String? = nil) throws {
        let resultSQL = result.map { "'\($0)'" } ?? "NULL"
        try seed(path, sql: """
        INSERT INTO runs (id, workflow, title, params_json, status, result_markdown, created_at, updated_at)
        VALUES ('\(id)', 'contract-review', 'T', '{}', '\(status)', \(resultSQL), '2026-11-23T18:00:00Z', '2026-11-23T18:00:00Z');
        """)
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
