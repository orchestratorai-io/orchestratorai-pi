import Foundation
import SQLite3

/// Reader (and attorney-decision writer) for the on-device run store that the
/// Pi extension maintains at `data/orchestrator.sqlite`. Same schema as
/// `.pi/extensions/orchestrator/store.ts`; WAL mode lets both processes hold
/// the file open at once.
struct RunRecord: Identifiable, Hashable {
    let id: String
    let workflow: String
    let title: String
    let sourceDocument: String?
    var hasSourceManifest = false
    let params: [String: String]
    /// True when the stored `params_json` is not a JSON object of strings. The
    /// run still lists with empty `params`, but anything that relies on them
    /// for a safety check (such as report export) must refuse to proceed.
    var paramsUnreadable = false
    let model: String?
    let piRunId: String?
    let status: String          // queued | running | completed | failed | stopped
    let error: String?
    let resultMarkdown: String?
    let agents: Int?
    let resumes: Int
    /// Process id of the Pi driving the run (nil for rows from before it was recorded).
    var ownerPid: Int32? = nil
    /// Refreshed by that Pi every 30 s while it lives; cleared when it shuts down.
    var heartbeatAt: String? = nil
    let createdAt: String
    let startedAt: String?
    let completedAt: String?
    let updatedAt: String

    var isLive: Bool { status == "queued" || status == "running" }
}

struct RunEventRecord: Identifiable, Hashable {
    let id: Int
    let runId: String
    let at: String
    let type: String
    let nodeInstance: String?
    let agent: String?
    let summary: String
    let detail: String?

    var isFailure: Bool {
        type == "node_failed" || type == "start_failed" || (type == "run_completed" && !summary.hasPrefix("Workflow completed"))
    }
}

struct CheckpointRecord: Identifiable, Hashable {
    let id: String
    let runId: String
    let kind: String            // gate | final_review
    let title: String
    let summaryMarkdown: String?
    let status: String          // pending | approved | changes_requested | cancelled | timed_out
    let decisionComment: String?
    let requestedAt: String
    let decidedAt: String?

    var isPending: Bool { status == "pending" }
    var isGate: Bool { kind == "gate" }
    /// The gate waited its full time and nobody decided. Rows from before the
    /// `timed_out` status say `cancelled` with a "Timed out…" comment.
    var isTimedOut: Bool { status == "timed_out" }

    /// The status as the attorney reads it.
    var statusLabel: String {
        switch status {
        case "pending": return "Pending"
        case "approved": return "Approved"
        case "changes_requested": return "Changes requested"
        case "cancelled": return "Cancelled"
        case "timed_out": return "Timed out (no decision in time)"
        default: return status.replacingOccurrences(of: "_", with: " ")
        }
    }
}

/// One calibrated answer from a rubric question, reduced to its headline numbers.
struct EvaluationAnswer: Hashable {
    enum Kind: String, Hashable {
        case noul, score, choice
    }

    let questionId: String
    let kind: Kind
    /// Probability the statement is true (`noul` answers only).
    let noul: Double?
    /// Probability-weighted level (`score` answers only).
    let score: Double?
    /// Selected option (`choice` answers only).
    let choice: String?
    /// Calibrated confidence (`score` and `choice` answers; nouls carry none).
    let confidence: Double?

    /// e.g. `scripts_testimony 0.97`, `level 2.00 @1.00`, `severity HIGH @0.90`.
    var headline: String {
        func two(_ value: Double) -> String { String(format: "%.2f", value) }
        let tail: String
        switch kind {
        case .noul:
            tail = noul.map(two) ?? "?"
        case .score:
            tail = (score.map(two) ?? "?") + (confidence.map { " @" + two($0) } ?? "")
        case .choice:
            tail = (choice ?? "?") + (confidence.map { " @" + two($0) } ?? "")
        }
        return "\(questionId) \(tail)"
    }
}

/// A rubric check recorded against a run (`evaluations` table).
struct EvaluationRecord: Identifiable, Hashable {
    let id: String
    let runId: String?
    let rubric: String
    let rubricVersion: Int
    let decision: String        // pass | review | block
    let reason: String?
    let answers: [EvaluationAnswer]
    let answersJSON: String
    let statePreview: String?
    let model: String?
    let inputTokens: Int?
    let outputTokens: Int?
    let at: String

    var isBlock: Bool { decision == "block" }
    var isReview: Bool { decision == "review" }
}

/// Attorney-facing state derived from the engine status plus checkpoints.
enum ReviewState: Hashable {
    case queued
    case running
    case awaitingGate(CheckpointRecord)
    case awaitingReview
    case approved
    case changesRequested
    case failed
    case stopped

    var label: String {
        switch self {
        case .queued: return "Queued"
        case .running: return "Running"
        case .awaitingGate: return "Awaiting attorney decision"
        case .awaitingReview: return "Awaiting attorney review"
        case .approved: return "Approved"
        case .changesRequested: return "Changes requested"
        case .failed: return "Failed"
        case .stopped: return "Stopped"
        }
    }

    var needsAttention: Bool {
        switch self {
        case .awaitingGate, .awaitingReview, .changesRequested, .failed: return true
        default: return false
        }
    }

    var isLive: Bool {
        switch self {
        case .queued, .running, .awaitingGate: return true
        default: return false
        }
    }
}

/// What the human-review card offers when no final-review card is pending.
enum FinalReviewControl: Equatable {
    case none
    /// The run completed but has no pending final review (it was never created, or
    /// the last one was cancelled): without this it sat in Needs attention with no buttons.
    case start
    /// The attorney decided; they may reopen it.
    case reopen

    static func choose(state: ReviewState, checkpoints: [CheckpointRecord]) -> FinalReviewControl {
        if checkpoints.contains(where: { $0.kind == "final_review" && $0.isPending }) { return .none }
        switch state {
        case .awaitingReview: return .start
        case .approved, .changesRequested: return .reopen
        default: return .none
        }
    }
}

/// Everything the app shows from the store, read in one go off the main thread
/// (`PiRunner.refresh`) and published on it.
struct ReportRevision: Identifiable, Hashable, Sendable {
    let version: Int
    let stage: String
    let markdown: String

    var id: Int { version }
    var title: String { "v\(version) · \(stage == "completed" ? "Final report" : "Attorney review draft")" }

    static func displayed(in revisions: [Self], selectedVersion: Int?, stage: String?) -> Self? {
        if let selectedVersion, let revision = revisions.first(where: { $0.version == selectedVersion }) {
            return revision
        }
        return revisions.last { $0.stage == stage }
    }
}

struct RunSnapshot: Sendable {
    var runs: [RunRecord] = []
    var checkpointsByRun: [String: [CheckpointRecord]] = [:]
    var evaluationCounts: [String: (block: Int, review: Int, pass: Int)] = [:]
    /// The selection the per-run lists below were read for.
    var selectedRunId: String?
    var events: [RunEventRecord] = []
    var stepOutputs: [RunStore.StepOutput] = []
    var liveText: [RunStore.LiveText] = []
    var evaluations: [EvaluationRecord] = []
    var reviewChecks: [String: Bool] = [:]
    var reportRevisions: [ReportRevision] = []

    /// A fixed number of queries whatever the number of runs (checkpoints come in one SELECT).
    static func load(from store: RunStore, selectedRunId: String?) -> RunSnapshot {
        var snapshot = RunSnapshot(selectedRunId: selectedRunId)
        // Model experiments stay in the store (hidden, not deleted); only the buyer's lists skip them.
        snapshot.runs = store.runs().filter { !LegalWorkflowCatalog.isHiddenFromRunList($0) }
        let all = store.checkpointsByRun()
        for run in snapshot.runs { snapshot.checkpointsByRun[run.id] = all[run.id] ?? [] }
        snapshot.evaluationCounts = store.evaluationSummary()
        if let selectedRunId {
            snapshot.events = store.events(runId: selectedRunId)
            snapshot.stepOutputs = store.stepOutputs(runId: selectedRunId)
            snapshot.liveText = store.liveText(runId: selectedRunId)
            snapshot.evaluations = store.evaluations(runId: selectedRunId)
            snapshot.reviewChecks = store.reviewChecks(runId: selectedRunId)
            snapshot.reportRevisions = store.reportRevisions(runId: selectedRunId)
        }
        return snapshot
    }
}

/// `@unchecked Sendable`: the connection is opened `SQLITE_OPEN_FULLMUTEX`, so SQLite
/// serialises every call on it. The app still gives its background reads a connection
/// of their own (see `PiRunner`), so they never land inside a write transaction.
final class RunStore: @unchecked Sendable {
    private var db: OpaquePointer?
    let path: String
    /// The project folder whose `data` folder holds this journal. The store watcher
    /// reopens the journal through it, never through `path`, which follows links.
    let projectDirectory: URL
    static let databaseName = "orchestrator.sqlite"

    init?(projectDirectory: URL, busyTimeoutMilliseconds: Int32 = 5_000) {
        let url = projectDirectory.appendingPathComponent("data").appendingPathComponent(Self.databaseName)
        path = url.path
        self.projectDirectory = projectDirectory
        // The journal lives in the project's own `data` folder: a link there could put
        // it, and every later write, anywhere on the disk. SQLite would also open a pipe
        // at the database or a sidecar and then wait on it for a writer, holding the
        // store-open queue for good. Both are checked through the one `data` folder
        // descriptor, with fstatat, which never blocks.
        guard let dataFolder = Self.openDataDirectory(in: projectDirectory) else { return nil }
        let journalSafe = Self.journalFilesAreRegular(in: dataFolder, named: url.lastPathComponent)
        _ = close(dataFolder)
        guard journalSafe else { return nil }
        // The checks above can be raced: SQLite opens by path afterwards. Its own opens
        // refuse a pipe or device that appeared in between, without waiting on it.
        guard Self.installOpenGuard() else { return nil }
        guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            // SQLite can return a connection even when the open fails.
            if let db { sqlite3_close(db) }
            db = nil
            return nil
        }
        // Install the busy handler before WAL negotiation: journal_mode itself
        // needs a lock and concurrent opens must wait here too.
        guard sqlite3_busy_timeout(db, busyTimeoutMilliseconds) == SQLITE_OK,
              exec("PRAGMA journal_mode = WAL;"),
              exec(Self.schema),
              migrate() else {
            sqlite3_close(db)
            db = nil
            return nil
        }
    }

    /// Makes `<project>/data` if it is missing and accepts it only as a real folder:
    /// a link (even to a folder), a file, a pipe or a dangling link fails closed.
    static func makeDataDirectory(in projectDirectory: URL) -> Bool {
        guard let folder = openDataDirectory(in: projectDirectory) else { return false }
        _ = close(folder)
        return true
    }

    /// Opens `<project>/data`, making it if it is missing, and returns its descriptor
    /// (the caller closes it), or nil unless it is a real folder. The project folder is
    /// opened by path, so links above it (such as /var on macOS) still work; `data` is
    /// opened with `O_NOFOLLOW` inside that descriptor, and made with `mkdirat` only
    /// when it is missing, so a
    /// link, file or pipe put there, even at the same moment, fails closed instead of
    /// moving the store elsewhere.
    static func openDataDirectory(in projectDirectory: URL) -> Int32? {
        let folderFlags = O_SEARCH | O_DIRECTORY | O_CLOEXEC
        var project = DurableFile.retryingInterrupts { open(projectDirectory.path, folderFlags) }
        if project < 0 {
            // The project folder itself is the one the user picked; only `data` is ours.
            guard errno == ENOENT,
                  (try? FileManager.default.createDirectory(at: projectDirectory, withIntermediateDirectories: true)) != nil
            else { return nil }
            project = DurableFile.retryingInterrupts { open(projectDirectory.path, folderFlags) }
            guard project >= 0 else { return nil }
        }
        defer { _ = close(project) }
        // Open an existing `data` first: a project folder the user can read but not
        // write still opens its journal. Only a missing `data` is made; another
        // process making it at the same moment is fine, and it is opened again.
        var data = DurableFile.retryingInterrupts { openat(project, "data", folderFlags | O_NOFOLLOW) }
        if data < 0 {
            guard errno == ENOENT,
                  DurableFile.retryingInterrupts({ mkdirat(project, "data", 0o755) }) == 0 || errno == EEXIST
            else { return nil }
            data = DurableFile.retryingInterrupts { openat(project, "data", folderFlags | O_NOFOLLOW) }
            guard data >= 0 else { return nil }
        }
        var info = stat()
        guard DurableFile.retryingInterrupts({ fstat(data, &info) }) == 0, info.st_mode & S_IFMT == S_IFDIR else {
            _ = close(data)
            return nil
        }
        return data
    }

    private typealias OpenCall = @convention(c) (UnsafePointer<CChar>?, Int32, Int32) -> Int32
    private typealias CloseCall = @convention(c) (Int32) -> Int32

    /// SQLite's own `open` and `close` from the `unix` VFS's system-call table, read
    /// before the guard replaces `open`. macOS's SQLite opens guarded descriptors and
    /// closes them through its own `close`, so a plain `open(2)` in their place breaks
    /// every later write: the guard wraps SQLite's calls rather than the system's.
    private static let sqliteCalls: (open: OpenCall, close: CloseCall)? = {
        // The system-call table is part of the VFS from version 3: an older struct ends
        // before these fields, so they are read only once the version says they exist.
        guard let unix = sqlite3_vfs_find("unix"), unix.pointee.iVersion >= 3,
              let get = unix.pointee.xGetSystemCall,
              let open = get(unix, "open"), let close = get(unix, "close") else { return nil }
        return (unsafeBitCast(open, to: OpenCall.self), unsafeBitCast(close, to: CloseCall.self))
    }()

    /// Routes the `unix` VFS's file opens through `guardedOpen`, once per process.
    /// SQLite looks the call up in its system-call table on every open, so this
    /// covers the database, its sidecars, and a pipe swapped in after the checks.
    private static let openGuardInstalled: Bool = {
        guard sqliteCalls != nil, let unix = sqlite3_vfs_find("unix"), unix.pointee.iVersion >= 3,
              let setSystemCall = unix.pointee.xSetSystemCall else { return false }
        let guarded: OpenCall = { path, flags, mode in RunStore.guardedOpen(path, flags: flags, mode: mode) }
        return setSystemCall(unix, "open", unsafeBitCast(guarded, to: sqlite3_syscall_ptr.self)) == SQLITE_OK
    }()

    static func installOpenGuard() -> Bool { openGuardInstalled }

    /// SQLite's `open`, except that it never waits on a pipe or device: it opens
    /// without blocking, keeps only a regular file or folder (plus, by exact path, the
    /// random-number device SQLite seeds from and the /dev/null its `robust_open` uses
    /// to fill descriptors 0-2 when an app starts with them closed), and fails anything
    /// else, other devices and every pipe, with EFTYPE. The hook is
    /// process-wide, but the regular files and folders SQLite normally opens see no change.
    static func guardedOpen(_ path: UnsafePointer<CChar>?, flags: Int32, mode: Int32) -> Int32 {
        guard let path, let calls = sqliteCalls else {
            errno = EFAULT
            return -1
        }
        let fd = calls.open(path, flags | O_NONBLOCK | O_CLOEXEC, mode)
        guard fd >= 0 else { return fd }
        var info = stat()
        let kind = fstat(fd, &info) == 0 ? info.st_mode & S_IFMT : 0
        let allowed = kind == S_IFREG || kind == S_IFDIR
            || (kind == S_IFCHR && (strcmp(path, "/dev/urandom") == 0 || strcmp(path, "/dev/null") == 0))
        if allowed, flags & O_NONBLOCK == 0 {
            let status = fcntl(fd, F_GETFL)
            if status >= 0, fcntl(fd, F_SETFL, status & ~O_NONBLOCK) == 0 { return fd }
        } else if allowed {
            return fd
        }
        let failure = allowed ? errno : EFTYPE
        _ = calls.close(fd)
        errno = failure
        return -1
    }

    /// Closes a descriptor from `guardedOpen` the way SQLite does: a plain `close(2)`
    /// on one of macOS SQLite's guarded descriptors ends the process.
    static func closeGuarded(_ fd: Int32) {
        _ = sqliteCalls?.close(fd)
    }

    /// The database and the sidecars SQLite may open beside it.
    static let journalSuffixes = ["", "-wal", "-shm", "-journal"]

    /// True when the database and each sidecar in the open `data` folder is absent
    /// (SQLite creates it) or a regular file itself. A link (even to a regular file:
    /// SQLite would follow it and put the WAL beside its target), pipe, device, socket
    /// or folder fails closed.
    static func journalFilesAreRegular(in dataFolder: Int32, named database: String) -> Bool {
        journalSuffixes.allSatisfy { suffix in
            var info = stat()
            guard DurableFile.retryingInterrupts({ fstatat(dataFolder, database + suffix, &info, AT_SYMLINK_NOFOLLOW) }) == 0 else {
                return errno == ENOENT
            }
            return info.st_mode & S_IFMT == S_IFREG
        }
    }

    /// Columns added after the first release, the same list as `MIGRATIONS` in
    /// store.ts. `CREATE TABLE IF NOT EXISTS` leaves an older file's tables as they
    /// were, so without these the app reading a store Pi has not opened since an
    /// upgrade found no `step_index`/`value_json` and showed no step outputs.
    static let migrations: [(table: String, column: String, ddl: String)] = [
        ("runs", "deal_memo_handoff_json", "ALTER TABLE runs ADD COLUMN deal_memo_handoff_json TEXT"),
        ("runs", "source_manifest_json", "ALTER TABLE runs ADD COLUMN source_manifest_json TEXT"),
        ("follow_up_requests", "stage", "ALTER TABLE follow_up_requests ADD COLUMN stage TEXT"),
        ("runs", "flow_json", "ALTER TABLE runs ADD COLUMN flow_json TEXT"),
        ("runs", "display", "ALTER TABLE runs ADD COLUMN display TEXT"),
        ("runs", "resume_offset", "ALTER TABLE runs ADD COLUMN resume_offset INTEGER NOT NULL DEFAULT 0"),
        ("runs", "resumes", "ALTER TABLE runs ADD COLUMN resumes INTEGER NOT NULL DEFAULT 0"),
        ("run_events", "value_json", "ALTER TABLE run_events ADD COLUMN value_json TEXT"),
        ("run_events", "step_index", "ALTER TABLE run_events ADD COLUMN step_index INTEGER"),
        ("runs", "owner_pid", "ALTER TABLE runs ADD COLUMN owner_pid INTEGER"),
        ("runs", "heartbeat_at", "ALTER TABLE runs ADD COLUMN heartbeat_at TEXT"),
        ("runs", "origin", "ALTER TABLE runs ADD COLUMN origin TEXT"),
        ("runs", "resume_rebinds", "ALTER TABLE runs ADD COLUMN resume_rebinds INTEGER NOT NULL DEFAULT 0"),
        ("runs", "resume_claim_token", "ALTER TABLE runs ADD COLUMN resume_claim_token TEXT"),
    ]

    /// Applies `migrations` idempotently, in one write transaction so a Pi opening the
    /// store at the same moment takes turns with the app instead of racing on a column.
    /// A column the other side added in the meantime makes the ALTER fail harmlessly.
    private func migrate() -> Bool {
        guard exec("BEGIN IMMEDIATE;") else { return false }
        for m in Self.migrations where !columns(of: m.table).contains(m.column) {
            guard exec(m.ddl + ";") else {
                _ = exec("ROLLBACK;")
                return false
            }
        }
        let protectManifest = """
            CREATE TRIGGER IF NOT EXISTS run_source_manifest_immutable
            BEFORE UPDATE OF source_manifest_json ON runs BEGIN
              SELECT RAISE(ABORT, 'Run source manifests are immutable');
            END;
            CREATE TRIGGER IF NOT EXISTS deal_memo_handoff_immutable
            BEFORE UPDATE OF deal_memo_handoff_json ON runs BEGIN
              SELECT RAISE(ABORT, 'Deal Memo handoffs are immutable');
            END;
            """
        guard exec(protectManifest) else {
            _ = exec("ROLLBACK;")
            return false
        }
        guard exec("COMMIT;") else {
            _ = exec("ROLLBACK;")
            return false
        }
        return true
    }

    func columns(of table: String) -> Set<String> {
        Set(query("PRAGMA table_info(\(table))") { Self.text($0, named: "name") })
    }

    /// An ISO-8601 time with milliseconds, like Node's `toISOString()`. Node writes
    /// `…00.123Z`; a bare `…00Z` sorts after it within the same second (`.` < `Z`),
    /// which put the app's writes out of order against Pi's in `ORDER BY` on text.
    static func timestamp(_ date: Date = Date()) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    // Mirrors store.ts so the app can open the file before Pi ever ran.
    private static let schema = """
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, workflow TEXT NOT NULL, title TEXT NOT NULL, source_document TEXT,
      params_json TEXT NOT NULL, model TEXT, pi_run_id TEXT, status TEXT NOT NULL, error TEXT,
      result_markdown TEXT, result_json TEXT, agents INTEGER, created_at TEXT NOT NULL,
      started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL,
      flow_json TEXT, display TEXT, resume_offset INTEGER NOT NULL DEFAULT 0, resumes INTEGER NOT NULL DEFAULT 0,
      owner_pid INTEGER, heartbeat_at TEXT, resume_rebinds INTEGER NOT NULL DEFAULT 0, resume_claim_token TEXT
    );
    CREATE INDEX IF NOT EXISTS runs_pi_run_id ON runs(pi_run_id);
    CREATE INDEX IF NOT EXISTS runs_created_at ON runs(created_at);
    CREATE TABLE IF NOT EXISTS run_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
      node_path TEXT, node_instance TEXT, node_kind TEXT, agent TEXT, label TEXT, summary TEXT NOT NULL,
      detail TEXT, payload_json TEXT, value_json TEXT, step_index INTEGER
    );
    CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, seq);
    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      summary_markdown TEXT, status TEXT NOT NULL, decision_comment TEXT, requested_at TEXT NOT NULL,
      decided_at TEXT, node_instance TEXT
    );
    CREATE INDEX IF NOT EXISTS checkpoints_run ON checkpoints(run_id, requested_at);
    CREATE TABLE IF NOT EXISTS evaluations (
      id TEXT PRIMARY KEY, run_id TEXT, rubric TEXT NOT NULL, rubric_version INTEGER NOT NULL,
      decision TEXT NOT NULL, reason TEXT, answers_json TEXT NOT NULL, state_preview TEXT,
      model TEXT, input_tokens INTEGER, output_tokens INTEGER, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS evaluations_run ON evaluations(run_id, at);
    CREATE TABLE IF NOT EXISTS run_progress (
      session_file TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS run_state (
      run_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, reducer TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, key)
    );
    CREATE TABLE IF NOT EXISTS step_overrides (
      run_id TEXT NOT NULL, step_index INTEGER NOT NULL, value_json TEXT NOT NULL, note TEXT, at TEXT NOT NULL,
      PRIMARY KEY (run_id, step_index)
    );
    CREATE TABLE IF NOT EXISTS review_checks (
      run_id TEXT NOT NULL, item_id TEXT NOT NULL, checked INTEGER NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY (run_id, item_id)
    );
    CREATE TABLE IF NOT EXISTS follow_up_requests (
      run_id TEXT NOT NULL, request_id TEXT NOT NULL, requested_by TEXT NOT NULL,
      requested_at TEXT NOT NULL, topics_json TEXT NOT NULL, token TEXT,
      lease_until INTEGER NOT NULL, result_version INTEGER, stage TEXT,
      PRIMARY KEY (run_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS report_revisions (
      run_id TEXT NOT NULL, version INTEGER NOT NULL, stage TEXT NOT NULL,
      created_at TEXT NOT NULL, markdown TEXT NOT NULL, pass_json TEXT,
      PRIMARY KEY (run_id, version)
    );
    CREATE TRIGGER IF NOT EXISTS report_revisions_immutable
    BEFORE UPDATE ON report_revisions BEGIN
      SELECT RAISE(ABORT, 'Report revisions are immutable');
    END;
    """

    // MARK: Reads

    func runs() -> [RunRecord] {
        query("SELECT * FROM runs ORDER BY created_at DESC") { Self.run(from: $0) }
    }

    func run(id: String) -> RunRecord? {
        query("SELECT * FROM runs WHERE id = ?", bind: [id]) { Self.run(from: $0) }.first
    }

    func reportRevisions(runId: String) -> [ReportRevision] {
        query("SELECT version, stage, markdown FROM report_revisions WHERE run_id = ? ORDER BY version", bind: [runId]) { stmt in
            ReportRevision(
                version: Int(sqlite3_column_int64(stmt, 0)),
                stage: Self.text(stmt, 1) ?? "",
                markdown: Self.text(stmt, 2) ?? ""
            )
        }
    }

    func events(runId: String) -> [RunEventRecord] {
        query("SELECT seq, run_id, at, type, node_instance, agent, summary, detail FROM run_events WHERE run_id = ? ORDER BY seq", bind: [runId]) { stmt in
            RunEventRecord(
                id: Int(sqlite3_column_int64(stmt, 0)),
                runId: Self.text(stmt, 1) ?? "",
                at: Self.text(stmt, 2) ?? "",
                type: Self.text(stmt, 3) ?? "",
                nodeInstance: Self.text(stmt, 4),
                agent: Self.text(stmt, 5),
                summary: Self.text(stmt, 6) ?? "",
                detail: Self.text(stmt, 7)
            )
        }
    }

    func checkpoints(runId: String) -> [CheckpointRecord] {
        query("SELECT * FROM checkpoints WHERE run_id = ? ORDER BY requested_at", bind: [runId]) { Self.checkpoint(from: $0) }
    }

    /// Every run's checkpoints, in request order, from one query.
    func checkpointsByRun() -> [String: [CheckpointRecord]] {
        Dictionary(grouping: query("SELECT * FROM checkpoints ORDER BY run_id, requested_at") { Self.checkpoint(from: $0) }, by: \.runId)
    }

    func pendingCheckpoints() -> [CheckpointRecord] {
        query("SELECT * FROM checkpoints WHERE status = 'pending' ORDER BY requested_at") { Self.checkpoint(from: $0) }
    }

    func evaluations(runId: String) -> [EvaluationRecord] {
        query("SELECT * FROM evaluations WHERE run_id = ? ORDER BY at", bind: [runId]) { Self.evaluation(from: $0) }
    }

    /// Decision counts per run, in one pass over the table.
    func evaluationSummary() -> [String: (block: Int, review: Int, pass: Int)] {
        let rows: [(String, Int, Int, Int)] = query(
            """
            SELECT run_id,
                   SUM(CASE WHEN decision = 'block' THEN 1 ELSE 0 END),
                   SUM(CASE WHEN decision = 'review' THEN 1 ELSE 0 END),
                   SUM(CASE WHEN decision = 'pass' THEN 1 ELSE 0 END)
            FROM evaluations WHERE run_id IS NOT NULL GROUP BY run_id
            """
        ) { stmt in
            guard let runId = Self.text(stmt, 0) else { return nil }
            return (
                runId,
                Int(sqlite3_column_int64(stmt, 1)),
                Int(sqlite3_column_int64(stmt, 2)),
                Int(sqlite3_column_int64(stmt, 3))
            )
        }
        var summary: [String: (block: Int, review: Int, pass: Int)] = [:]
        for (runId, block, review, pass) in rows {
            summary[runId] = (block: block, review: review, pass: pass)
        }
        return summary
    }

    func reviewState(for run: RunRecord, checkpoints: [CheckpointRecord]) -> ReviewState {
        // A run that ended badly is that, whatever checkpoint it happened to be
        // holding. `markOrphaned` deliberately leaves a pending gate pending so a
        // resume can pick it back up — but if the gate won the state, an orphaned
        // run read as "Awaiting attorney decision" forever: the resume card is only
        // offered for a stopped or failed run, so the one run that needed resuming
        // was the one run that could not be. Terminal status comes first.
        switch run.status {
        case "failed": return .failed
        case "stopped": return .stopped
        default: break
        }
        if let gate = checkpoints.last(where: { $0.isGate && $0.isPending }) {
            return .awaitingGate(gate)
        }
        switch run.status {
        case "queued": return .queued
        case "running": return .running
        default: break
        }
        guard let final = checkpoints.last(where: { $0.kind == "final_review" }) else {
            return .awaitingReview
        }
        switch final.status {
        case "approved": return .approved
        case "changes_requested": return .changesRequested
        default: return .awaitingReview
        }
    }

    // MARK: Checkpoint and run writes

    @discardableResult
    func decide(checkpointId: String, status: String, comment: String) -> Bool {
        let now = Self.timestamp()
        return writeTransaction {
            guard execute(
                "UPDATE checkpoints SET status = ?, decision_comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
                bind: [status, comment, now, checkpointId]
            ), changes() > 0 else { return false }
            // Pi records delivery separately, so a decision made while it is down
            // is still available to the resumed step.
            return execute(
                """
                INSERT INTO run_events (run_id, at, type, summary, detail, payload_json)
                SELECT run_id, ?, 'checkpoint_decided', 'Attorney ' || replace(status, '_', ' ') || ' — ' || title,
                       decision_comment, json_object('checkpointId', id, 'status', status)
                FROM checkpoints WHERE id = ?
                """,
                bind: [now, checkpointId]
            ) && changes() == 1
        }
    }

    /// Opens a fresh final review of a completed run: "Reopen for review" after a
    /// decision, or "Start final review" when the run finished without one (see
    /// `FinalReviewControl`). The report is copied in as the card's summary, and
    /// nothing is added while a final review is already pending.
    @discardableResult
    func reopenFinalReview(runId: String) -> Bool {
        let now = Self.timestamp()
        return execute(
            """
            INSERT INTO checkpoints (id, run_id, kind, title, summary_markdown, status, requested_at)
            SELECT ?, id, 'final_review', 'Attorney review of final report', result_markdown, 'pending', ?
            FROM runs WHERE id = ? AND status = 'completed'
              AND NOT EXISTS (SELECT 1 FROM checkpoints WHERE run_id = ? AND kind = 'final_review' AND status = 'pending')
            """,
            bind: [UUID().uuidString.lowercased(), now, runId, runId]
        ) && changes() > 0
    }

    /// The session files of a run's delegated agents, as journaled in its node_session events.
    func sessionFiles(runId: String) -> [String] {
        query("SELECT DISTINCT detail FROM run_events WHERE run_id = ? AND type = 'node_session' AND detail IS NOT NULL", bind: [runId]) {
            Self.text($0, 0)
        }
    }

    /// Deletes everything the store holds for one run, in one transaction: its journal,
    /// gates, evaluations, step edits, checklist ticks, workflow state and its agents' live text. For a
    /// legal app "Delete" has to delete; the run's session files on disk are removed by
    /// `SessionFiles.remove` (the caller collects them with `sessionFiles(runId:)` first).
    @discardableResult
    func deleteRun(id: String) -> Bool {
        guard exec("BEGIN IMMEDIATE;") else { return false }
        let ok = execute(
            "DELETE FROM run_progress WHERE session_file IN (SELECT detail FROM run_events WHERE run_id = ? AND type = 'node_session' AND detail IS NOT NULL)",
            bind: [id]
        )
            && execute("DELETE FROM step_overrides WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM review_checks WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM run_state WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM run_events WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM checkpoints WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM evaluations WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM follow_up_requests WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM report_revisions WHERE run_id = ?", bind: [id])
            && execute("DELETE FROM runs WHERE id = ?", bind: [id])
        if ok, exec("COMMIT;") { return true }
        exec("ROLLBACK;")
        return false
    }

    /// Marks a queued/running run as stopped when the Pi process died underneath it.
    /// Pending gates are left pending on purpose: a resume re-runs the gate step and
    /// the idempotent attorney_review tool picks the existing checkpoint back up.
    @discardableResult
    func markOrphaned(runId: String, message: String) -> Bool {
        markInterrupted(runId: runId, message: message, cancelCheckpoints: false)
    }

    /// The attorney pressed Stop: the run is stopped and its waiting gates are
    /// cancelled, in one transaction before the app ends the Pi process.
    /// `markOrphaned` keeps gates pending so a resume picks them back up.
    func markStoppedByUser(runId: String, message: String = "Stopped by the user.") -> Bool {
        markInterrupted(runId: runId, message: message, cancelCheckpoints: true)
    }

    private func markInterrupted(runId: String, message: String, cancelCheckpoints: Bool) -> Bool {
        let now = Self.timestamp()
        return writeTransaction {
            guard execute(
                "UPDATE runs SET status = 'stopped', error = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued','running')",
                bind: [message, now, now, runId]
            ) else { return false }
            let runChanged = changes() > 0
            var checkpointsChanged = false
            if cancelCheckpoints {
                guard execute(
                    "UPDATE checkpoints SET status = 'cancelled', decision_comment = ?, decided_at = ? WHERE run_id = ? AND status = 'pending'",
                    bind: [message, now, runId]
                ) else { return false }
                checkpointsChanged = changes() > 0
            }
            guard runChanged || checkpointsChanged else { return true }
            return execute(
                "INSERT INTO run_events (run_id, at, type, summary, detail) VALUES (?, ?, 'run_interrupted', ?, ?)",
                bind: [runId, now, cancelCheckpoints ? "Run stopped by the user" : "Run interrupted", message]
            ) && changes() == 1
        }
    }

    // MARK: Attorney checklist

    /// The attorney's ticks on a run's review checklist, by item id: true ticked,
    /// false unticked (an item the report had ticked that the attorney cleared).
    func reviewChecks(runId: String) -> [String: Bool] {
        let rows: [(String, Bool)] = query("SELECT item_id, checked FROM review_checks WHERE run_id = ?", bind: [runId]) { stmt in
            guard let item = Self.text(stmt, 0) else { return nil }
            return (item, sqlite3_column_int64(stmt, 1) != 0)
        }
        return Dictionary(rows, uniquingKeysWith: { _, last in last })
    }

    @discardableResult
    func setReviewCheck(runId: String, itemId: String, checked: Bool) -> Bool {
        execute(
            "INSERT OR REPLACE INTO review_checks (run_id, item_id, checked, at) VALUES (?, ?, ?, ?)",
            bind: [runId, itemId, checked ? "1" : "0", Self.timestamp()]
        )
    }

    // MARK: Live text

    struct LiveText: Identifiable, Hashable {
        let sessionFile: String
        let label: String
        let text: String
        let updatedAt: String
        var id: String { sessionFile }
    }

    /// What each still-running agent of a run is writing right now. Children write
    /// run_progress keyed by their session file; the parent's node_session event carries it.
    /// Only sessions opened since the run's latest resume count: an agent killed by a
    /// crash never journals node_completed, and its last text would otherwise show as live.
    func liveText(runId: String) -> [LiveText] {
        query(
            """
            SELECT e.detail, e.label, p.text, p.updated_at
            FROM run_events e JOIN run_progress p ON p.session_file = e.detail
            WHERE e.run_id = ? AND e.type = 'node_session'
              AND e.seq > COALESCE((SELECT MAX(r.seq) FROM run_events r WHERE r.run_id = e.run_id AND r.type = 'resume'), 0)
              AND NOT EXISTS (SELECT 1 FROM run_events d WHERE d.run_id = e.run_id AND d.node_instance = e.node_instance
                              AND d.type IN ('node_completed','node_failed','node_cancelled') AND d.seq > e.seq)
            ORDER BY p.updated_at DESC
            """,
            bind: [runId]
        ) { stmt in
            LiveText(sessionFile: Self.text(stmt, 0) ?? "", label: Self.text(stmt, 1) ?? "agent", text: Self.text(stmt, 2) ?? "", updatedAt: Self.text(stmt, 3) ?? "")
        }
    }

    // MARK: Resume support

    /// A completed top-level step of a run: what resume will re-bind, and what an attorney may edit first.
    struct StepOutput: Identifiable, Hashable {
        let stepIndex: Int
        let label: String
        let valueText: String
        let isOverridden: Bool
        var id: Int { stepIndex }
    }

    /// Each completed step as resume will use it: an attorney's saved edit
    /// (`step_overrides.value_json`) is shown in place of the stored output, so the
    /// card and a re-opened edit sheet start from the edit, not the original.
    func stepOutputs(runId: String) -> [StepOutput] {
        var overrides: [Int: String] = [:]
        let saved: [(Int, String)] = query("SELECT step_index, value_json FROM step_overrides WHERE run_id = ?", bind: [runId]) { stmt in
            (Int(sqlite3_column_int64(stmt, 0)), Self.text(stmt, 1) ?? "")
        }
        for (index, json) in saved { overrides[index] = json }
        return query(
            """
            SELECT step_index, label, value_json FROM run_events WHERE seq IN (
                SELECT MAX(seq) FROM run_events
                WHERE run_id = ? AND type = 'node_completed' AND step_index IS NOT NULL
                GROUP BY step_index
            ) ORDER BY step_index
            """,
            bind: [runId]
        ) { stmt in
            let index = Int(sqlite3_column_int64(stmt, 0))
            let raw = overrides[index] ?? Self.text(stmt, 2) ?? ""
            return StepOutput(stepIndex: index, label: Self.text(stmt, 1) ?? "step \(index + 1)", valueText: Self.displayText(json: raw), isOverridden: overrides[index] != nil)
        }
    }

    /// Decode strings and format containers, keeping scalar or malformed values as stored.
    static func displayText(json raw: String) -> String {
        guard let obj = try? JSONSerialization.jsonObject(with: Data(raw.utf8), options: [.fragmentsAllowed]) else { return raw }
        if let str = obj as? String { return str }
        // Foundation's JSON writer requires an object or array without fragment writing enabled.
        guard obj is [String: Any] || obj is [Any] else { return raw }
        guard let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) else { return raw }
        return String(data: pretty, encoding: .utf8) ?? raw
    }

    /// The JSON an edited step output is saved as. Text that parses as a JSON object
    /// or array is saved as that structure, because later steps read fields of it
    /// (`{inventory.items}`, `map.over`, `switch`) and a quoted string breaks them.
    /// Anything else, including bare numbers and `true`, stays the attorney's text.
    static func overrideJSON(for text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            if let obj = try? JSONSerialization.jsonObject(with: Data(trimmed.utf8)),
               obj is [String: Any] || obj is [Any],
               let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) {
                return String(data: data, encoding: .utf8)
            }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: text, options: [.fragmentsAllowed]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Attorney edit of a completed step's output; resume uses it instead of the stored value.
    @discardableResult
    func setStepOverride(runId: String, stepIndex: Int, text: String, note: String?) -> Bool {
        guard let json = Self.overrideJSON(for: text) else { return false }
        let now = Self.timestamp()
        return execute(
            "INSERT OR REPLACE INTO step_overrides (run_id, step_index, value_json, note, at) VALUES (?, ?, ?, ?, ?)",
            bind: [runId, String(stepIndex), json, note, now]
        )
    }

    @discardableResult
    func clearStepOverride(runId: String, stepIndex: Int) -> Bool {
        execute("DELETE FROM step_overrides WHERE run_id = ? AND step_index = ?", bind: [runId, String(stepIndex)])
    }

    // MARK: SQLite plumbing

    @discardableResult
    private func exec(_ sql: String) -> Bool {
        sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK
    }

    private func writeTransaction(_ writes: () -> Bool) -> Bool {
        guard exec("BEGIN IMMEDIATE;") else { return false }
        if writes(), exec("COMMIT;") { return true }
        exec("ROLLBACK;")
        return false
    }

    /// Rows changed by the last statement on this connection.
    private func changes() -> Int {
        Int(sqlite3_changes(db))
    }

    private func execute(_ sql: String, bind: [String?]) -> Bool {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return false }
        defer { sqlite3_finalize(stmt) }
        Self.bind(bind, to: stmt)
        return sqlite3_step(stmt) == SQLITE_DONE
    }

    private func query<T>(_ sql: String, bind: [String?] = [], map: (OpaquePointer) -> T?) -> [T] {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(stmt) }
        Self.bind(bind, to: stmt)
        var rows: [T] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let stmt, let row = map(stmt) { rows.append(row) }
        }
        return rows
    }

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private static func bind(_ values: [String?], to stmt: OpaquePointer?) {
        for (index, value) in values.enumerated() {
            if let value {
                sqlite3_bind_text(stmt, Int32(index + 1), value, -1, transient)
            } else {
                sqlite3_bind_null(stmt, Int32(index + 1))
            }
        }
    }

    private static func text(_ stmt: OpaquePointer, _ column: Int32) -> String? {
        guard let cString = sqlite3_column_text(stmt, column) else { return nil }
        return String(cString: cString)
    }

    private static func column(_ stmt: OpaquePointer, _ name: String) -> Int32? {
        for index in 0..<sqlite3_column_count(stmt) {
            if let cName = sqlite3_column_name(stmt, index), String(cString: cName) == name { return index }
        }
        return nil
    }

    private static func text(_ stmt: OpaquePointer, named name: String) -> String? {
        guard let index = column(stmt, name) else { return nil }
        return text(stmt, index)
    }

    private static func int(_ stmt: OpaquePointer, named name: String) -> Int? {
        guard let index = column(stmt, name), sqlite3_column_type(stmt, index) != SQLITE_NULL else { return nil }
        return Int(sqlite3_column_int64(stmt, index))
    }

    private static func run(from stmt: OpaquePointer) -> RunRecord? {
        guard let id = text(stmt, named: "id") else { return nil }
        let params = text(stmt, named: "params_json").map(Self.params(fromJSON:)) ?? [:]
        return RunRecord(
            id: id,
            workflow: text(stmt, named: "workflow") ?? "",
            title: text(stmt, named: "title") ?? id,
            sourceDocument: text(stmt, named: "source_document"),
            hasSourceManifest: text(stmt, named: "source_manifest_json") != nil,
            params: params ?? [:],
            paramsUnreadable: params == nil,
            model: text(stmt, named: "model"),
            piRunId: text(stmt, named: "pi_run_id"),
            status: text(stmt, named: "status") ?? "queued",
            error: text(stmt, named: "error"),
            resultMarkdown: text(stmt, named: "result_markdown"),
            agents: int(stmt, named: "agents"),
            resumes: int(stmt, named: "resumes") ?? 0,
            ownerPid: int(stmt, named: "owner_pid").map { Int32(truncatingIfNeeded: $0) },
            heartbeatAt: text(stmt, named: "heartbeat_at"),
            createdAt: text(stmt, named: "created_at") ?? "",
            startedAt: text(stmt, named: "started_at"),
            completedAt: text(stmt, named: "completed_at"),
            updatedAt: text(stmt, named: "updated_at") ?? ""
        )
    }

    /// The extension writes `params_json` as a `Record<string, string>`. Anything
    /// else (truncated JSON, a non-object, or a non-string value) is unreadable:
    /// returns nil rather than silently dropping entries.
    static func params(fromJSON json: String) -> [String: String]? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { return nil }
        var params: [String: String] = [:]
        for (key, value) in object {
            guard let string = value as? String else { return nil }
            params[key] = string
        }
        return params
    }

    private static func checkpoint(from stmt: OpaquePointer) -> CheckpointRecord? {
        guard let id = text(stmt, named: "id") else { return nil }
        return CheckpointRecord(
            id: id,
            runId: text(stmt, named: "run_id") ?? "",
            kind: text(stmt, named: "kind") ?? "gate",
            title: text(stmt, named: "title") ?? "",
            summaryMarkdown: text(stmt, named: "summary_markdown"),
            status: text(stmt, named: "status") ?? "pending",
            decisionComment: text(stmt, named: "decision_comment"),
            requestedAt: text(stmt, named: "requested_at") ?? "",
            decidedAt: text(stmt, named: "decided_at")
        )
    }

    private static func evaluation(from stmt: OpaquePointer) -> EvaluationRecord? {
        guard let id = text(stmt, named: "id") else { return nil }
        let answersJSON = text(stmt, named: "answers_json") ?? "{}"
        return EvaluationRecord(
            id: id,
            runId: text(stmt, named: "run_id"),
            rubric: text(stmt, named: "rubric") ?? "",
            rubricVersion: int(stmt, named: "rubric_version") ?? 0,
            decision: text(stmt, named: "decision") ?? "review",
            reason: text(stmt, named: "reason"),
            answers: answers(fromJSON: answersJSON),
            answersJSON: answersJSON,
            statePreview: text(stmt, named: "state_preview"),
            model: text(stmt, named: "model"),
            inputTokens: int(stmt, named: "input_tokens"),
            outputTokens: int(stmt, named: "output_tokens"),
            at: text(stmt, named: "at") ?? ""
        )
    }

    /// `{ "<questionId>": { "type": "noul", "noul": 0.97 } | { "type": "score", "score": 2.0, "confidence": 1.0, ... } | { "type": "choice", "choice": "x", "confidence": 0.9, ... } }`
    private static func answers(fromJSON json: String) -> [EvaluationAnswer] {
        guard let object = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { return [] }
        func number(_ value: Any?) -> Double? {
            if let number = value as? NSNumber { return number.doubleValue }
            if let string = value as? String { return Double(string) }
            return nil
        }
        return object.keys.sorted().compactMap { questionId in
            guard let answer = object[questionId] as? [String: Any],
                  let kind = (answer["type"] as? String).flatMap(EvaluationAnswer.Kind.init(rawValue:)) else { return nil }
            return EvaluationAnswer(
                questionId: questionId,
                kind: kind,
                noul: kind == .noul ? number(answer["noul"]) : nil,
                score: kind == .score ? number(answer["score"]) : nil,
                choice: kind == .choice ? answer["choice"] as? String : nil,
                confidence: kind == .noul ? nil : number(answer["confidence"])
            )
        }
    }
}

/// Removes the on-disk Pi session files of a run the user deleted in the app. Only
/// `.jsonl` regular files inside Pi's sessions folder are touched, so a stray path in
/// the journal can never delete anything else; a session folder left empty goes too.
///
/// The base folder (the home folder for Pi's own sessions) is opened as given, so a
/// link above it such as `/var -> /private/var` still works. Every folder below it
/// (`.pi`, `agent`, `sessions` and the session's own subfolders) is opened inside the
/// folder already held without following a link, and the session file is opened the
/// same way and must be a regular file. It is then unlinked from the folder already
/// held, never by path, so a link swapped in at any level can neither redirect the
/// delete outside the sessions folder nor make it delete a link's target.
enum SessionFiles {
    /// Pi's sessions folder, relative to the home folder.
    static let defaultSessionsFolder = [".pi", "agent", "sessions"]

    static var defaultBase: URL {
        FileManager.default.homeDirectoryForCurrentUser
    }

    /// Where one journaled session file sits relative to the sessions folder: the
    /// subfolders leading to it, then its file name. Nil for a path outside the
    /// sessions folder, one that names `.` or `..`, or one that is not a `.jsonl` file.
    static func relativeComponents(of path: String, sessionsPrefixes: [[String]]) -> [String]? {
        guard path.hasPrefix("/"), !path.utf8.contains(0) else { return nil }
        let components = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        for prefix in sessionsPrefixes where components.count > prefix.count && Array(components.prefix(prefix.count)) == prefix {
            let relative = Array(components.dropFirst(prefix.count))
            guard relative.allSatisfy(isPlainName),
                  let name = relative.last, name.hasSuffix(".jsonl"), name.count > ".jsonl".count else { return nil }
            return relative
        }
        return nil
    }

    /// A single folder entry name: not empty, not `.` or `..`, and free of `/` and NUL.
    static func isPlainName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && !name.contains("/") && !name.utf8.contains(0)
    }

    @discardableResult
    static func remove(_ paths: [String]) -> Int {
        remove(paths, base: defaultBase, sessionsFolder: defaultSessionsFolder)
    }

    /// Removes each journaled session file found under `base/sessionsFolder` and
    /// returns how many were removed.
    @discardableResult
    static func remove(_ paths: [String], base: URL, sessionsFolder: [String]) -> Int {
        guard sessionsFolder.allSatisfy(isPlainName) else { return 0 }
        let baseFolder = DurableFile.retryingInterrupts {
            open(base.path, O_SEARCH | O_DIRECTORY | O_CLOEXEC)
        }
        guard baseFolder >= 0 else { return 0 }
        defer { _ = close(baseFolder) }

        // A journaled path may spell the base as given or as the system resolves it
        // (`/private/var/...` for `/var/...`); both name the same pinned folder.
        var basePaths = [base.standardizedFileURL.path]
        var resolved = [UInt8](repeating: 0, count: Int(MAXPATHLEN))
        if fcntl(baseFolder, F_GETPATH, &resolved) == 0 {
            basePaths.append(String(decoding: resolved.prefix { $0 != 0 }, as: UTF8.self))
        }
        let prefixes = basePaths.map { basePath in
            basePath.split(separator: "/", omittingEmptySubsequences: true).map(String.init) + sessionsFolder
        }

        let sessions = openFolders(sessionsFolder, from: baseFolder)
        guard sessions >= 0 else { return 0 }
        defer { _ = close(sessions) }

        var removed = 0
        for path in paths {
            guard let relative = relativeComponents(of: path, sessionsPrefixes: prefixes),
                  removeFile(relative, in: sessions) else { continue }
            removed += 1
        }
        return removed
    }

    /// Opens `names` one below the other starting at `start`, never following a
    /// link. Returns a descriptor the caller closes, or -1.
    private static func openFolders(_ names: [String], from start: Int32) -> Int32 {
        var current = DurableFile.retryingInterrupts { fcntl(start, F_DUPFD_CLOEXEC, 0) }
        guard current >= 0 else { return -1 }
        for name in names {
            let next = DurableFile.retryingInterrupts {
                openat(current, name, O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            }
            _ = close(current)
            guard next >= 0 else { return -1 }
            current = next
        }
        return current
    }

    /// Unlinks `relative` (subfolders, then a `.jsonl` file name) inside the held
    /// sessions folder when it is a regular file reached without a link, then drops
    /// its folder if that left it empty. The sessions folder itself always stays.
    private static func removeFile(_ relative: [String], in sessions: Int32) -> Bool {
        guard let name = relative.last else { return false }
        let subfolders = Array(relative.dropLast())
        let parentOfFolder = subfolders.isEmpty ? -1 : openFolders(Array(subfolders.dropLast()), from: sessions)
        defer { if parentOfFolder >= 0 { _ = close(parentOfFolder) } }
        guard subfolders.isEmpty || parentOfFolder >= 0 else { return false }
        let folder = subfolders.isEmpty
            ? openFolders([], from: sessions)
            : openFolders([subfolders[subfolders.count - 1]], from: parentOfFolder)
        guard folder >= 0 else { return false }
        defer { _ = close(folder) }

        let file = DurableFile.retryingInterrupts {
            openat(folder, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard file >= 0 else { return false }
        defer { _ = close(file) }
        var opened = stat()
        guard DurableFile.retryingInterrupts({ fstat(file, &opened) }) == 0,
              opened.st_mode & S_IFMT == S_IFREG else { return false }
        // Unlink only the entry still naming the regular file just checked.
        var entry = stat()
        guard DurableFile.retryingInterrupts({ fstatat(folder, name, &entry, AT_SYMLINK_NOFOLLOW) }) == 0,
              entry.st_dev == opened.st_dev, entry.st_ino == opened.st_ino,
              unlinkat(folder, name, 0) == 0 else { return false }

        // `AT_REMOVEDIR` removes only an empty folder, and never through a link.
        // Like `renameat`, `unlinkat` is not retried: an interrupted attempt may
        // already have removed the entry.
        if let folderName = subfolders.last {
            _ = unlinkat(parentOfFolder, folderName, AT_REMOVEDIR)
        }
        return true
    }
}
