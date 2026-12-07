/**
 * On-device run store shared by the Pi extension (writer) and the macOS app
 * (reader + attorney decisions). One SQLite file under the project's data/
 * directory, WAL mode so both processes can hold it open at once.
 *
 * Node ≥ 22.5 ships `node:sqlite`; Pi 0.85 runs on Node 26, so no native
 * dependency is needed on the extension side. The Swift app reads the same
 * file through the system SQLite3 library.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { createSourceManifest, readPinnedSources, type Source } from "./follow-up-sources.ts";
import { renderRevision, type FollowUpPass } from "./follow-up-report.ts";
import { CorruptRecordError, isRecord, parseStoredJson } from "./stored-json.ts";

export const STORE_RELATIVE_PATH = "data/orchestrator.sqlite";
/** Title of the attorney's final-review checkpoint (RunStore.swift uses the same). */
export const FINAL_REVIEW_TITLE = "Attorney review of final report";

export type RunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export type CheckpointKind = "gate" | "final_review";
export type CheckpointStatus =
  | "pending"
  | "approved"
  | "changes_requested"
  | "cancelled"
  /** The gate waited GATE_MAX_WAIT_MS and nobody decided. Older rows from
   * before this status existed say 'cancelled' with a "Timed out…" comment. */
  | "timed_out";

/** Who started a run: the macOS app (`start` over RPC), or a Pi terminal /
 * another extension (journalled lazily from its run_created event). */
export type RunOrigin = "app" | "tui";

export interface RunRow {
  id: string;
  workflow: string;
  title: string;
  source_document: string | null;
  source_manifest_json: string | null;
  deal_memo_handoff_json: string | null;
  params_json: string;
  model: string | null;
  pi_run_id: string | null;
  status: RunStatus;
  error: string | null;
  result_markdown: string | null;
  result_json: string | null;
  agents: number | null;
  flow_json: string | null;
  display: string | null;
  resume_offset: number;
  /** How many `resume:*` value nodes lead the current resume flow (`$.steps[0..n-1]`); 0 if not resumed. */
  resume_rebinds: number;
  resumes: number;
  /** Process id of the Pi that drives this run right now; null when none has claimed it. */
  owner_pid: number | null;
  /** Last time that Pi said it is still alive (every HEARTBEAT_MS while it owns the run). */
  heartbeat_at: string | null;
  /** Null on rows written before the column existed. */
  origin: RunOrigin | null;
  /** Opaque, short-lived reservation held while a Pi process starts a resume. */
  resume_claim_token: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface CheckpointRow {
  id: string;
  run_id: string;
  kind: CheckpointKind;
  title: string;
  summary_markdown: string | null;
  status: CheckpointStatus;
  decision_comment: string | null;
  requested_at: string;
  decided_at: string | null;
  node_instance: string | null;
}

interface FollowUpScope {
  stage: string;
  base: string;
  run: RunRow;
}

export interface FollowUpReservation extends FollowUpScope {
  token: string;
  requestedAt: string;
}

interface ReportRevisionRow {
  version: number;
  stage: string;
  pass_json: string | null;
}

export interface EventInsert {
  runId: string;
  type: string;
  summary: string;
  nodePath?: string;
  nodeInstance?: string;
  nodeKind?: string;
  agent?: string;
  label?: string;
  detail?: string;
  payload?: unknown;
  at?: number;
  /** Raw JSON of a completed node's value, kept for resume. */
  value?: unknown;
  /** Index of the top-level sequence step this event belongs to, if any. */
  stepIndex?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  title TEXT NOT NULL,
  source_document TEXT,
  params_json TEXT NOT NULL,
  model TEXT,
  pi_run_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  result_markdown TEXT,
  result_json TEXT,
  agents INTEGER,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_pi_run_id ON runs(pi_run_id);
CREATE INDEX IF NOT EXISTS runs_created_at ON runs(created_at);

CREATE TABLE IF NOT EXISTS run_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  node_path TEXT,
  node_instance TEXT,
  node_kind TEXT,
  agent TEXT,
  label TEXT,
  summary TEXT NOT NULL,
  detail TEXT,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, seq);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary_markdown TEXT,
  status TEXT NOT NULL,
  decision_comment TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  node_instance TEXT
);
CREATE INDEX IF NOT EXISTS checkpoints_run ON checkpoints(run_id, requested_at);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  rubric TEXT NOT NULL,
  rubric_version INTEGER NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT,
  answers_json TEXT NOT NULL,
  state_preview TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS evaluations_run ON evaluations(run_id, at);

CREATE TABLE IF NOT EXISTS run_progress (
  session_file TEXT PRIMARY KEY,   -- joins run_events.detail of the node_session event
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_state (
  run_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  reducer TEXT NOT NULL,          -- set | append | merge
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);

CREATE TABLE IF NOT EXISTS step_overrides (
  run_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  value_json TEXT NOT NULL,
  note TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, step_index)
);

-- Written by the app (RunStore.swift): the attorney's ticks on a run's review checklist.
CREATE TABLE IF NOT EXISTS review_checks (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  checked INTEGER NOT NULL,       -- 1 ticked, 0 unticked
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, item_id)
);

CREATE TABLE IF NOT EXISTS follow_up_requests (
  run_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  token TEXT,
  lease_until INTEGER NOT NULL,
  result_version INTEGER,
  stage TEXT,
  PRIMARY KEY (run_id, request_id)
);
CREATE TABLE IF NOT EXISTS report_revisions (
  run_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  stage TEXT NOT NULL,
  created_at TEXT NOT NULL,
  markdown TEXT NOT NULL,
  pass_json TEXT,
  PRIMARY KEY (run_id, version)
);
CREATE TRIGGER IF NOT EXISTS report_revisions_immutable
BEFORE UPDATE ON report_revisions BEGIN
  SELECT RAISE(ABORT, 'Report revisions are immutable');
END;

`;

/** Columns added after the first release; applied idempotently at open. */
const MIGRATIONS: Array<{ table: string; column: string; ddl: string }> = [
  { table: "runs", column: "deal_memo_handoff_json", ddl: "ALTER TABLE runs ADD COLUMN deal_memo_handoff_json TEXT" },
  { table: "runs", column: "source_manifest_json", ddl: "ALTER TABLE runs ADD COLUMN source_manifest_json TEXT" },
  { table: "follow_up_requests", column: "stage", ddl: "ALTER TABLE follow_up_requests ADD COLUMN stage TEXT" },
  { table: "runs", column: "flow_json", ddl: "ALTER TABLE runs ADD COLUMN flow_json TEXT" },
  { table: "runs", column: "display", ddl: "ALTER TABLE runs ADD COLUMN display TEXT" },
  { table: "runs", column: "resume_offset", ddl: "ALTER TABLE runs ADD COLUMN resume_offset INTEGER NOT NULL DEFAULT 0" },
  { table: "runs", column: "resumes", ddl: "ALTER TABLE runs ADD COLUMN resumes INTEGER NOT NULL DEFAULT 0" },
  { table: "run_events", column: "value_json", ddl: "ALTER TABLE run_events ADD COLUMN value_json TEXT" },
  { table: "run_events", column: "step_index", ddl: "ALTER TABLE run_events ADD COLUMN step_index INTEGER" },
  { table: "runs", column: "owner_pid", ddl: "ALTER TABLE runs ADD COLUMN owner_pid INTEGER" },
  { table: "runs", column: "heartbeat_at", ddl: "ALTER TABLE runs ADD COLUMN heartbeat_at TEXT" },
  { table: "runs", column: "origin", ddl: "ALTER TABLE runs ADD COLUMN origin TEXT" },
  { table: "runs", column: "resume_rebinds", ddl: "ALTER TABLE runs ADD COLUMN resume_rebinds INTEGER NOT NULL DEFAULT 0" },
  { table: "runs", column: "resume_claim_token", ddl: "ALTER TABLE runs ADD COLUMN resume_claim_token TEXT" },
];

function nowIso(at?: number): string {
  return new Date(at ?? Date.now()).toISOString();
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

type HandoffFormat = "export" | "draft" | "wrapped-draft";
interface DealMemoHandoff {
  document: string;
  inputSha256: string;
  parent?: { id: string; exportSha256: string; format: HandoffFormat };
}

const wrappedDiligence = "# Completed diligence report\n\n";
const textDigest = (text: string) => createHash("sha256").update(text).digest("hex");
const handoffError = (reason: string) => new Error(`Deal Memo handoff rejected: ${reason} Start a new Deal Memo from the intended diligence export.`);
const HANDOFF_FORMATS = new Set<unknown>(["export", "draft", "wrapped-draft"]);
const isText = (value: unknown): value is string => typeof value === "string";

/** A saved handoff is null (a legacy row), a recorded rejection, or a pinned input; anything else is corrupt. */
function savedHandoff(raw: string | null): DealMemoHandoff | { error: string } | null {
  const unreadable = () => handoffError("The pinned Deal Memo input record is unreadable.");
  let saved: unknown;
  try {
    saved = JSON.parse(raw ?? "null");
  } catch {
    throw unreadable();
  }
  if (saved === null) return null;
  if (!isRecord(saved)) throw unreadable();
  if ("error" in saved) {
    if (!isText(saved.error)) throw unreadable();
    return { error: saved.error };
  }
  const { document, inputSha256, parent } = saved;
  if (!isText(document) || !isText(inputSha256)) throw unreadable();
  if (parent === undefined) return { document, inputSha256 };
  if (!isRecord(parent) || !isText(parent.id) || !isText(parent.exportSha256) || !HANDOFF_FORMATS.has(parent.format)) throw unreadable();
  return { document, inputSha256, parent: { id: parent.id, exportSha256: parent.exportSha256, format: parent.format as HandoffFormat } };
}

const CORRUPT_PASS = "A saved partner follow-up pass for this run is corrupt. Its report revision cannot be rebuilt.";
const SOURCE_STATES = new Set<unknown>(["searched", "unreadable", "limit_exceeded", "excluded"]);
const FINDING_STATUSES = new Set<unknown>(["found", "partial", "not_found_in_record"]);
const SEVERITIES = new Set<unknown>(["HIGH", "MEDIUM", "LOW", "INFO"]);

/** Decode one saved pass, failing closed on anything renderRevision could misreport. */
function savedPass(raw: string): FollowUpPass {
  const pass = parseStoredJson(raw, CORRUPT_PASS);
  const valid = isRecord(pass) && isText(pass.requestedBy) && isText(pass.requestedAt) && isText(pass.model) &&
    Array.isArray(pass.sources) && pass.sources.every((source) => isRecord(source) && isText(source.document) &&
      SOURCE_STATES.has(source.state) && (source.reason === undefined || isText(source.reason))) &&
    Array.isArray(pass.findings) && pass.findings.every((finding) => isRecord(finding) && isText(finding.topic) &&
      FINDING_STATUSES.has(finding.status) && SEVERITIES.has(finding.severity) &&
      isText(finding.analysis) && isText(finding.suggested_action) &&
      Array.isArray(finding.verbatim_quotes) && finding.verbatim_quotes.every((quote) => isRecord(quote) &&
        isText(quote.document) && isText(quote.location) && isText(quote.text)));
  if (!valid) throw new CorruptRecordError(CORRUPT_PASS);
  return pass as unknown as FollowUpPass;
}

const CORRUPT_STATE = "A stored run state value is corrupt. Replace it with a set write before appending or merging.";

/** The database and the sidecars SQLite may open beside it (RunStore.swift uses the same). */
export const JOURNAL_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
export const UNSAFE_DATA_DIRECTORY =
  "The project's data folder is not a real folder (a link, file or pipe is in its place). Move it aside and try again.";
export const UNSAFE_JOURNAL_FILE =
  "A run store file in the project's data folder is not a regular file (a pipe, folder, device or broken link). Move it aside and try again.";

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** lstat that reports a missing entry as undefined and any other failure as "error". */
function lstatOrAbsent(file: string): fs.Stats | undefined | "error" {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? undefined : "error";
  }
}

/**
 * Makes `<project>/data` if it is missing and accepts it only as a real folder:
 * a link (even to a folder), a file, a pipe or a dangling link fails closed, so
 * the journal and every later write stay inside the project. `mkdir` never
 * follows a link at its last component, so a link put there at the same moment
 * makes it fail instead of creating a folder elsewhere. Mirrors
 * `RunStore.makeDataDirectory` in RunStore.swift. Errors never name a path.
 */
export function makeDataDirectory(projectDir: string, create = true): string {
  const data = path.join(projectDir, path.dirname(STORE_RELATIVE_PATH));
  let entry = lstatOrAbsent(data);
  if (entry === undefined && create) {
    // The project folder itself is the one the user picked; only `data` is ours.
    if (lstatOrAbsent(projectDir) === undefined) {
      try {
        fs.mkdirSync(projectDir, { recursive: true });
      } catch {
        throw new Error(UNSAFE_DATA_DIRECTORY);
      }
    }
    try {
      fs.mkdirSync(data, 0o755);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw new Error(UNSAFE_DATA_DIRECTORY);
    }
    entry = lstatOrAbsent(data);
  }
  if (!entry || entry === "error" || entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(UNSAFE_DATA_DIRECTORY);
  }
  return data;
}

/**
 * Fails closed unless the database and each sidecar is absent (SQLite creates it)
 * or a regular file, directly or through a link. SQLite would open a pipe at any of
 * these and wait on it for a writer, hanging the process; a folder, device, socket,
 * dangling link or link loop is refused too. lstat/stat never block. Mirrors
 * `RunStore.journalFilesAreRegular` in RunStore.swift.
 */
export function assertJournalFilesRegular(databasePath: string): void {
  for (const suffix of JOURNAL_SUFFIXES) {
    const file = databasePath + suffix;
    const entry = lstatOrAbsent(file);
    if (entry === undefined) continue;
    if (entry !== "error" && entry.isFile()) continue;
    if (entry !== "error" && entry.isSymbolicLink()) {
      try {
        if (fs.statSync(file).isFile()) continue;
      } catch {
        // dangling link or link loop: fall through and refuse
      }
    }
    throw new Error(UNSAFE_JOURNAL_FILE);
  }
}

/**
 * The store's database path after checking, without creating anything, that
 * `<project>/data` is a real folder and the journal files are absent or regular.
 * For read-only openers such as guard-check.
 */
export function checkedStorePath(projectDir: string): string {
  makeDataDirectory(projectDir, false);
  const file = path.join(projectDir, STORE_RELATIVE_PATH);
  assertJournalFilesRegular(file);
  return file;
}

/**
 * Like checkedStorePath, but a project with no store yet (no `data` folder, or no
 * database in it) is undefined rather than an error. Anything unsafe in their place
 * still fails closed. For read-only openers such as guard-check.
 */
export function existingStorePath(projectDir: string): string | undefined {
  const data = path.join(projectDir, path.dirname(STORE_RELATIVE_PATH));
  if (lstatOrAbsent(data) === undefined) return undefined;
  const file = checkedStorePath(projectDir);
  return lstatOrAbsent(file) === undefined ? undefined : file;
}

export class RunStore {
  readonly path: string;
  private db: DatabaseSync;
  private readonly projectDir: string;

  constructor(projectDir: string) {
    this.path = path.join(projectDir, STORE_RELATIVE_PATH);
    makeDataDirectory(projectDir);
    // node:sqlite offers no hook on SQLite's own opens, so these checks can be raced
    // by a swap after them; they still keep an ordinary pipe or link from hanging Pi.
    assertJournalFilesRegular(this.path);
    this.projectDir = fs.realpathSync.native(projectDir);
    this.db = new DatabaseSync(this.path);
    // Install the busy handler before WAL negotiation: journal_mode itself needs
    // a lock and concurrent opens otherwise fail before reaching this setting.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
    // One write transaction for the check-then-ALTER loop: two Pis (or a parallel
    // child) opening the store at once take turns instead of racing on a column.
    this.transaction(() => {
      for (const m of MIGRATIONS) {
        const cols = this.db.prepare(`PRAGMA table_info(${m.table})`).all() as Array<{ name: string }>;
        if (cols.some((c) => c.name === m.column)) continue;
        try {
          this.db.exec(m.ddl);
        } catch (error) {
          // The app (RunStore.swift) may have added it in the meantime.
          if (!/duplicate column/i.test(String(error))) throw error;
        }
      }
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS run_source_manifest_immutable
        BEFORE UPDATE OF source_manifest_json ON runs BEGIN
          SELECT RAISE(ABORT, 'Run source manifests are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS deal_memo_handoff_immutable
        BEFORE UPDATE OF deal_memo_handoff_json ON runs BEGIN
          SELECT RAISE(ABORT, 'Deal Memo handoffs are immutable');
        END;`);
    });
  }

  /**
   * Runs `fn` inside BEGIN IMMEDIATE ... COMMIT, rolling back if it throws.
   * IMMEDIATE takes the write lock up front, so a read-modify-write in `fn`
   * cannot interleave with another connection's (busy_timeout makes the other
   * side wait). A call made inside an open transaction just joins it.
   */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- runs

  createRun(input: {
    id: string;
    workflow: string;
    title: string;
    sourceDocument?: string;
    params: Record<string, string>;
    model?: string;
    /** The Pi process creating the run, which will drive it. */
    ownerPid?: number;
    origin?: RunOrigin;
  }): RunRow {
    const at = nowIso();
    const sourceManifest = createSourceManifest(this.projectDir, input);
    let handoff: string | null = null;
    if (input.workflow === "deal-memo") {
      try {
        handoff = JSON.stringify(this.pinDealMemoHandoff(input.params, sourceManifest));
      } catch (error) {
        handoff = JSON.stringify({ error: (error as Error).message });
      }
    }
    this.db
      .prepare(
        `INSERT INTO runs (id, workflow, title, source_document, source_manifest_json, deal_memo_handoff_json, params_json, model, status, owner_pid, heartbeat_at, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workflow,
        input.title,
        input.sourceDocument ?? null,
        sourceManifest,
        handoff,
        JSON.stringify(input.params),
        input.model ?? null,
        input.ownerPid ?? null,
        input.ownerPid === undefined ? null : at,
        input.origin ?? null,
        at,
        at,
      );
    return this.getRun(input.id)!;
  }

  getRun(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      | RunRow
      | undefined;
  }

  findRunByPiId(piRunId: string): RunRow | undefined {
    return this.db
      .prepare("SELECT * FROM runs WHERE pi_run_id = ?")
      .get(piRunId) as RunRow | undefined;
  }

  /** The run a tool call names: by our id, or by the pi-agents run id. An empty
   * id names no run; there is deliberately no "newest running run" fallback,
   * which could pick a terminal run or someone else's. */
  namedRun(runId: string): RunRow | undefined {
    if (!runId) return undefined;
    return this.getRun(runId) ?? this.findRunByPiId(runId);
  }

  markStarted(id: string, piRunId: string, ownerPid?: number): void {
    const at = nowIso();
    this.db
      .prepare(
        `UPDATE runs SET pi_run_id = ?, status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?,
           owner_pid = COALESCE(?, owner_pid), heartbeat_at = ? WHERE id = ?`,
      )
      .run(piRunId, at, at, ownerPid ?? null, at, id);
  }

  /** The owning Pi is still alive: refresh the heartbeat of the runs it drives. */
  heartbeat(ids: string[], ownerPid: number): void {
    const at = nowIso();
    // Keyed on the owner, not the status: a row can read `stopped` (an older app's sweep)
    // while this Pi still drives it, and resume must keep seeing that Pi as alive.
    const stmt = this.db.prepare("UPDATE runs SET heartbeat_at = ? WHERE id = ? AND owner_pid = ?");
    for (const id of ids) stmt.run(at, id, ownerPid);
  }

  /** Runs this Pi process still drives: it owns them and has neither finished nor released them. */
  liveRunsOwnedBy(ownerPid: number): RunRow[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE owner_pid = ? AND heartbeat_at IS NOT NULL AND pi_run_id IS NOT NULL AND status NOT IN ('completed', 'failed')")
      .all(ownerPid) as unknown as RunRow[];
  }

  /** The owning Pi is shutting down: its runs no longer have a live process behind them. */
  releaseOwnedRuns(ownerPid: number): void {
    this.db.prepare("UPDATE runs SET heartbeat_at = NULL WHERE owner_pid = ?").run(ownerPid);
  }

  /** Record the model a resume runs on (the one the attorney picked in the app). */
  setModel(id: string, model: string): void {
    this.db.prepare("UPDATE runs SET model = ?, updated_at = ? WHERE id = ?").run(model, nowIso(), id);
  }

  markFinished(
    id: string,
    input: {
      status: Exclude<RunStatus, "queued" | "running">;
      error?: string;
      resultMarkdown?: string;
      resultJson?: string;
      agents?: number;
      at?: number;
    },
  ): void {
    const at = nowIso(input.at);
    this.db
      .prepare(
        `UPDATE runs SET status = ?, error = ?, result_markdown = ?, result_json = ?, agents = ?,
           completed_at = ?, updated_at = ?, heartbeat_at = NULL WHERE id = ?`,
      )
      .run(
        input.status,
        input.error ?? null,
        input.resultMarkdown ?? null,
        input.resultJson ?? null,
        input.agents ?? null,
        at,
        at,
        id,
      );
  }

  /**
   * The end of a run, as one transaction: the finished mark plus, for a completed
   * run, its pending final_review checkpoint (or, for a failed/stopped run, the
   * cancelling of its still-open gates). Written separately, a crash in between
   * left a completed run with no final review: "Awaiting attorney review" forever,
   * with nothing to approve.
   */
  finishRun(
    id: string,
    input: Parameters<RunStore["markFinished"]>[1],
    finalReview: { checkpointId: string; title?: string },
  ): void {
    this.transaction(() => {
      this.markFinished(id, input);
      if (input.status === "completed") {
        const revisions = this.reportRevisionRows(id);
        if (revisions.length && revisions.at(-1)?.stage !== "completed") {
          this.insertRevision(id, revisions.at(-1)!.version + 1, "completed",
            renderRevision(input.resultMarkdown ?? "", this.followUpPasses(revisions)));
        }
        this.createCheckpoint({
          id: finalReview.checkpointId,
          runId: id,
          kind: "final_review",
          title: finalReview.title ?? FINAL_REVIEW_TITLE,
          summaryMarkdown: input.resultMarkdown,
        });
      } else {
        this.cancelPendingCheckpoints(id, `Workflow ${input.status}.`);
      }
    });
  }

  // ----------------------------------------------------- partner follow-up

  private followUpScope(runId: string): FollowUpScope | undefined {
    const run = this.getRun(runId);
    if (!run) throw new Error("The run is unavailable.");
    if (run.status === "completed") return { stage: "completed", base: run.result_markdown ?? "", run };
    if (run.status !== "running") return;
    const gate = this.db.prepare(
      `SELECT * FROM checkpoints WHERE run_id = ? AND kind = 'gate' AND status = 'pending'
       ORDER BY requested_at DESC, rowid DESC LIMIT 1`,
    ).get(runId) as CheckpointRow | undefined;
    if (gate) return { stage: gate.id, base: gate.summary_markdown ?? "", run };
  }

  reserveFollowUp(runId: string, requestId: string, requestedBy: string, topics: string[], stage?: string):
    { version: number; stage: string; historical: boolean } | FollowUpReservation {
    return this.transaction(() => {
      const previous = this.db.prepare(
        `SELECT q.*, COALESCE(q.stage, r.stage) AS bound_stage FROM follow_up_requests q
         LEFT JOIN report_revisions r ON r.run_id = q.run_id AND r.version = q.result_version
         WHERE q.run_id = ? AND q.request_id = ?`,
      ).get(runId, requestId) as {
        requested_by: string; topics_json: string; requested_at: string;
        result_version: number | null; bound_stage: string | null;
      } | undefined;
      const topicsJson = JSON.stringify(topics);
      if (previous && (previous.requested_by !== requestedBy || previous.topics_json !== topicsJson)) {
        throw new Error("This request ID is already bound to a different reviewer or set of topics.");
      }
      const scope = this.followUpScope(runId);
      const requestedStage = stage ?? scope?.stage;
      if (previous && (!previous.bound_stage || requestedStage !== previous.bound_stage)) {
        throw new Error("This request ID belongs to another review stage. Use a new request ID for the current report.");
      }
      if (previous?.result_version != null) {
        return { version: previous.result_version, stage: previous.bound_stage!, historical: scope?.stage !== previous.bound_stage };
      }
      if (!scope || scope.stage !== requestedStage) {
        throw new Error("Follow-up requires the current attorney review gate or a completed run.");
      }

      // An attempt can only save to its own stage. A closed gate's lease may
      // remain after the reviewing process is interrupted.
      if (this.db.prepare("SELECT 1 FROM follow_up_requests WHERE run_id = ? AND stage = ? AND lease_until > ?")
        .get(runId, scope.stage, Date.now())) {
        throw new Error("A follow-up is already in progress for this run. Retry shortly.");
      }
      const token = randomUUID();
      const requestedAt = previous?.requested_at ?? nowIso();
      this.db.prepare(
        `INSERT INTO follow_up_requests (run_id, request_id, requested_by, topics_json, requested_at, token, lease_until, stage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id, request_id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until`,
      ).run(runId, requestId, requestedBy, topicsJson, requestedAt, token, Date.now() + 140_000, scope.stage);
      return { ...scope, token, requestedAt };
    });
  }

  private requireFollowUpScope(requestId: string, reservation: FollowUpReservation): FollowUpScope {
    const scope = this.followUpScope(reservation.run.id);
    if (!scope || scope.stage !== reservation.stage || scope.base !== reservation.base ||
        scope.run.params_json !== reservation.run.params_json || scope.run.flow_json !== reservation.run.flow_json ||
        scope.run.source_manifest_json !== reservation.run.source_manifest_json ||
        scope.run.source_document !== reservation.run.source_document || scope.run.resumes !== reservation.run.resumes) {
      throw new Error("The run changed during follow-up. Retry against its current report.");
    }
    if (!this.db.prepare(
      "SELECT 1 FROM follow_up_requests WHERE run_id = ? AND request_id = ? AND token = ? AND stage = ? AND lease_until > ?",
    ).get(scope.run.id, requestId, reservation.token, reservation.stage, Date.now())) {
      throw new Error("The follow-up attempt expired. Retry this request.");
    }
    return scope;
  }

  followUpSources(requestId: string, reservation: FollowUpReservation) {
    return this.transaction(() => {
      const { run } = this.requireFollowUpScope(requestId, reservation);
      return readPinnedSources(this.projectDir, run.source_manifest_json);
    });
  }

  appendFollowUp(requestId: string, reservation: FollowUpReservation, pass: FollowUpPass): number {
    return this.transaction(() => {
      const scope = this.requireFollowUpScope(requestId, reservation);
      const runId = scope.run.id;
      readPinnedSources(this.projectDir, scope.run.source_manifest_json);
      const revisions = this.reportRevisionRows(runId);
      const version = (revisions.at(-1)?.version ?? 1) + 1;
      const consumed = this.db.prepare(
        `UPDATE follow_up_requests SET result_version = ?, token = NULL, lease_until = 0
         WHERE run_id = ? AND request_id = ? AND token = ? AND lease_until > ?`,
      ).run(version, runId, requestId, reservation.token, Date.now());
      if (!consumed.changes) throw new Error("The follow-up attempt expired. Retry this request.");

      if (!revisions.length) this.insertRevision(runId, 1, scope.stage, scope.base);
      const passes = [...this.followUpPasses(revisions), pass];
      this.insertRevision(runId, version, scope.stage, renderRevision(scope.base, passes), pass);
      this.appendEvent({ runId, type: "partner_follow_up", summary: `Partner follow-up pass #${passes.length} saved as report v${version}` });
      return version;
    });
  }

  releaseFollowUp(runId: string, requestId: string, token: string): void {
    this.db.prepare(
      "UPDATE follow_up_requests SET token = NULL, lease_until = 0 WHERE run_id = ? AND request_id = ? AND token = ?",
    ).run(runId, requestId, token);
  }

  private reportRevisionRows(runId: string): ReportRevisionRow[] {
    return this.db.prepare(
      "SELECT version, stage, pass_json FROM report_revisions WHERE run_id = ? ORDER BY version",
    ).all(runId) as unknown as ReportRevisionRow[];
  }

  private followUpPasses(revisions: ReportRevisionRow[]): FollowUpPass[] {
    // Only a base revision has no pass. An empty or damaged pass fails closed: dropping it
    // would rebuild the report without findings the partner already saved.
    return revisions.flatMap(({ pass_json }) => pass_json === null ? [] : [savedPass(pass_json)]);
  }

  private insertRevision(runId: string, version: number, stage: string, markdown: string, pass?: FollowUpPass): void {
    this.db.prepare(
      "INSERT INTO report_revisions (run_id, version, stage, created_at, markdown, pass_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(runId, version, stage, nowIso(), markdown, pass ? JSON.stringify(pass) : null);
  }

  /** Persist the expanded flow and display path so the run can be resumed later. */
  setFlow(id: string, flow: unknown, display: string | undefined): void {
    this.db
      .prepare("UPDATE runs SET flow_json = ?, display = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(flow) ?? null, display ?? null, nowIso(), id);
  }

  /** Values of completed top-level steps, by original step index (latest wins). */
  completedStepValues(runId: string): Map<number, unknown> {
    // Select the authoritative events before decoding. A superseded, malformed
    // value must not prevent resume, but a malformed latest value still fails.
    const rows = this.db
      .prepare(`SELECT step_index, value_json FROM run_events WHERE seq IN (
                  SELECT MAX(seq) FROM run_events
                  WHERE run_id = ? AND type = 'node_completed' AND step_index IS NOT NULL
                  GROUP BY step_index
                ) ORDER BY seq`)
      .all(runId) as Array<{ step_index: number; value_json: string | null }>;
    const out = new Map<number, unknown>();
    for (const r of rows) {
      out.set(r.step_index, r.value_json === null ? null :
        parseStoredJson(r.value_json, `The saved result of step ${r.step_index + 1} is corrupt. Re-run or override that step.`));
    }
    return out;
  }

  /**
   * The latest completed output of a step, found by its label (or by the `resume:<as>`
   * label a resumed run rebinds it under). Text as journaled; undefined if not yet completed.
   */
  latestStepOutput(runId: string, label: string, binding = label): string | undefined {
    const row = this.db
      .prepare("SELECT detail FROM run_events WHERE run_id = ? AND type = 'node_completed' AND label IN (?, ?) ORDER BY seq DESC LIMIT 1")
      .get(runId, label, `resume:${binding}`) as { detail: string | null } | undefined;
    return row?.detail ?? undefined;
  }

  stepOverrides(runId: string): Map<number, unknown> {
    const rows = this.db
      .prepare("SELECT step_index, value_json FROM step_overrides WHERE run_id = ?")
      .all(runId) as Array<{ step_index: number; value_json: string }>;
    return new Map(rows.map((r) => [r.step_index,
      parseStoredJson(r.value_json, `The saved override for step ${r.step_index + 1} is corrupt. Remove or re-enter it.`)]));
  }

  /** Atomically reserve a stopped/failed run while pi-agents starts its resume. */
  claimResume(id: string, token: string): boolean {
    const result = this.db
      .prepare("UPDATE runs SET resume_claim_token = ? WHERE id = ? AND resume_claim_token IS NULL AND status != 'completed'")
      .run(token, id);
    return result.changes === 1;
  }

  /** Release only the reservation made by this caller; another claim is never disturbed. */
  releaseResumeClaim(id: string, token: string): void {
    this.db.prepare("UPDATE runs SET resume_claim_token = NULL WHERE id = ? AND resume_claim_token = ?").run(id, token);
  }

  markResumed(id: string, piRunId: string, resumeOffset: number, ownerPid?: number, rebinds = 0): void {
    const at = nowIso();
    this.db
      .prepare(
        `UPDATE runs SET pi_run_id = ?, status = 'running', error = NULL, completed_at = NULL, resume_offset = ?, resume_rebinds = ?,
           resumes = resumes + 1, updated_at = ?, owner_pid = COALESCE(?, owner_pid), heartbeat_at = ?, resume_claim_token = NULL WHERE id = ?`,
      )
      .run(piRunId, resumeOffset, rebinds, at, ownerPid ?? null, at, id);
  }

  // ------------------------------------------------------------- progress

  /** Live text of a delegated agent, written by the child process itself. */
  setProgress(sessionFile: string, text: string): void {
    this.db
      .prepare(
        `INSERT INTO run_progress (session_file, text, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_file) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
      )
      .run(sessionFile, text, nowIso());
  }

  clearProgress(sessionFile: string): void {
    this.db.prepare("DELETE FROM run_progress WHERE session_file = ?").run(sessionFile);
  }

  // ---------------------------------------------------------------- state

  /**
   * Typed run state with reducers, enforced here rather than by the model:
   *   set    - replace the value
   *   append - value must be an array; incoming items are pushed (an object is pushed as one item)
   *   merge  - value must be an object; incoming keys overwrite existing ones
   * The reducer is fixed on first write for a key; later writes must agree.
   */
  updateState(runId: string, key: string, reducer: "set" | "append" | "merge", incoming: unknown): { value: unknown; version: number } {
    // Parallel agents each write through their own connection: read, reduce and write
    // under one write lock, or two appends both read the old list and one is lost.
    return this.transaction(() => this.updateStateLocked(runId, key, reducer, incoming));
  }

  private updateStateLocked(runId: string, key: string, reducer: "set" | "append" | "merge", incoming: unknown): { value: unknown; version: number } {
    const row = this.db
      .prepare("SELECT value_json, reducer, version FROM run_state WHERE run_id = ? AND key = ?")
      .get(runId, key) as { value_json: string; reducer: string; version: number } | undefined;
    if (row && row.reducer !== reducer) throw new Error(`state key '${key}' uses reducer '${row.reducer}', not '${reducer}'`);
    let next: unknown;
    // A set replaces the stored value without reading it, so it also repairs a damaged one.
    // Append and merge only ever store an array or an object: anything else stored is
    // corrupt, and reducing over it would silently discard what was there.
    const current = row && reducer !== "set" ? parseStoredJson(row.value_json, CORRUPT_STATE) : undefined;
    switch (reducer) {
      case "set": next = incoming; break;
      case "append": {
        if (row && !Array.isArray(current)) throw new CorruptRecordError(CORRUPT_STATE);
        const base = Array.isArray(current) ? current : [];
        next = base.concat(Array.isArray(incoming) ? incoming : [incoming]);
        break;
      }
      case "merge": {
        if (incoming === null || typeof incoming !== "object" || Array.isArray(incoming)) throw new Error(`merge into '${key}' needs an object`);
        if (row && !isRecord(current)) throw new CorruptRecordError(CORRUPT_STATE);
        next = { ...(isRecord(current) ? current : {}), ...(incoming as object) };
        break;
      }
    }
    const version = (row?.version ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO run_state (run_id, key, value_json, reducer, version, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(runId, key, JSON.stringify(next), reducer, version, nowIso());
    return { value: next, version };
  }

  getState(runId: string, key?: string): Record<string, unknown> {
    const rows = (key
      ? this.db.prepare("SELECT key, value_json FROM run_state WHERE run_id = ? AND key = ?").all(runId, key)
      : this.db.prepare("SELECT key, value_json FROM run_state WHERE run_id = ?").all(runId)) as Array<{ key: string; value_json: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, parseStoredJson(r.value_json, CORRUPT_STATE)]));
  }

  // -------------------------------------------------------------- events

  /** Associate a validated child-side result with the exact node that owns its session. */
  recordAdaptedSubmission(sessionFile: string): void {
    this.db.prepare(
      `INSERT INTO run_events (run_id, at, type, node_path, node_instance, label, summary)
       SELECT run_id, ?, 'submitted_via_prose_adapter', node_path, node_instance, label,
         'Validated Markdown submitted through the result tool'
       FROM run_events WHERE type = 'node_session' AND detail = ?
       ORDER BY seq DESC LIMIT 1`,
    ).run(nowIso(), sessionFile);
  }

  diligenceSourcesForSession(sessionFile: string): ReturnType<typeof readPinnedSources> {
    const match = this.db.prepare(
      `SELECT runs.source_manifest_json FROM runs JOIN run_events ON runs.id = run_events.run_id
       WHERE runs.workflow = 'due-diligence' AND run_events.type = 'node_session' AND run_events.detail = ?
       ORDER BY run_events.seq DESC LIMIT 1`,
    ).get(sessionFile) as Pick<RunRow, "source_manifest_json"> | undefined;
    return readPinnedSources(this.projectDir, match?.source_manifest_json ?? null);
  }

  private memoInput(manifest: string | null, document: string): Source & { sha256: string } {
    let sources: Source[];
    try {
      sources = readPinnedSources(this.projectDir, manifest);
    } catch {
      throw handoffError("The selected input no longer matches its pinned identity and digest.");
    }
    const source = sources.length === 1 ? sources[0] : undefined;
    if (!source?.sha256 || source.document !== document || Buffer.byteLength(source.text) > 64 * 1024) {
      throw handoffError("Select one readable text report of at most 64 KiB.");
    }
    return { ...source, sha256: source.sha256 };
  }

  private diligenceFormat(parent: RunRow, input: string): HandoffFormat | undefined {
    if (parent.workflow !== "due-diligence" || parent.status !== "completed" || !parent.result_markdown) return;
    if (parent.result_markdown === input) return "export";
    const draft = this.latestStepOutput(parent.id, "report");
    if (!draft || !parent.result_markdown.startsWith(draft + "\n\n")) return;
    if (input === draft) return "draft";
    if (input === wrappedDiligence + draft) return "wrapped-draft";
  }

  private pinDealMemoHandoff(params: Record<string, string>, manifest: string): DealMemoHandoff {
    const document = path.relative(this.projectDir, path.resolve(this.projectDir, params.target ?? ""));
    const source = this.memoInput(manifest, document);
    const requested = params.parent_run_id?.trim();
    const draft = source.text.startsWith(wrappedDiligence) ? source.text.slice(wrappedDiligence.length) : source.text;
    const candidates = requested ? [this.getRun(requested)].filter((row): row is RunRow => !!row) : this.db.prepare(
      `SELECT runs.* FROM runs
       WHERE workflow = 'due-diligence' AND status = 'completed' AND (
         result_markdown = ? OR id IN (
           SELECT run_id FROM run_events WHERE type = 'node_completed' AND label = 'report' AND detail = ?
         )
       )`,
    ).all(source.text, draft) as unknown as RunRow[];
    const matches = candidates.flatMap((parent) => {
      const format = this.diligenceFormat(parent, source.text);
      return format && parent.result_markdown ? [{ id: parent.id, exportSha256: textDigest(parent.result_markdown), format }] : [];
    });
    if (matches.length > 1) throw handoffError("More than one completed diligence run matches the selected input. Supply its parent_run_id.");
    if (requested && !matches.length) throw handoffError("The selected input does not match the authorized export from the requested parent run.");
    return { document, inputSha256: source.sha256, parent: matches[0] };
  }

  /** Verify the same authorized input at each stage. A standalone file cannot acquire a parent later. */
  verifyDealMemoHandoff(run: RunRow): { source: Source; parent?: RunRow } {
    const saved = savedHandoff(run.deal_memo_handoff_json);
    if (!saved) throw handoffError("This run predates pinned Deal Memo inputs.");
    if ("error" in saved) throw new Error(saved.error);
    const source = this.memoInput(run.source_manifest_json, saved.document);
    if (source.sha256 !== saved.inputSha256) throw handoffError("The selected input does not match its pinned SHA-256.");
    if (!saved.parent) return { source };
    const parent = this.getRun(saved.parent.id);
    if (!parent?.result_markdown || this.diligenceFormat(parent, source.text) !== saved.parent.format ||
        textDigest(parent.result_markdown) !== saved.parent.exportSha256) {
      throw handoffError("The pinned parent or its authorized completed export changed.");
    }
    return { source, parent };
  }

  runForSession(sessionFile: string): RunRow | undefined {
    return this.db.prepare(
      `SELECT runs.* FROM runs JOIN run_events ON runs.id = run_events.run_id
       WHERE run_events.type = 'node_session' AND run_events.detail = ?
       ORDER BY run_events.seq DESC LIMIT 1`,
    ).get(sessionFile) as RunRow | undefined;
  }

  diligenceSourceContext(run: RunRow): Source[] {
    try {
      return readPinnedSources(this.projectDir, run.source_manifest_json);
    } catch {
      throw handoffError("The pinned parent diligence sources changed or are unavailable.");
    }
  }

  appendEvent(event: EventInsert): void {
    this.db
      .prepare(
        `INSERT INTO run_events (run_id, at, type, node_path, node_instance, node_kind, agent, label, summary, detail, payload_json, value_json, step_index)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.runId,
        nowIso(event.at),
        event.type,
        event.nodePath ?? null,
        event.nodeInstance ?? null,
        event.nodeKind ?? null,
        event.agent ?? null,
        event.label ?? null,
        event.summary,
        event.detail ?? null,
        event.payload === undefined ? null : (textOf(event.payload) ?? null),
        event.value === undefined ? null : JSON.stringify(event.value),
        event.stepIndex ?? null,
      );
  }

  // --------------------------------------------------------- checkpoints

  createCheckpoint(input: {
    id: string;
    runId: string;
    kind: CheckpointKind;
    title: string;
    summaryMarkdown?: string;
    nodeInstance?: string;
  }): CheckpointRow {
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, run_id, kind, title, summary_markdown, status, requested_at, node_instance)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        input.id,
        input.runId,
        input.kind,
        input.title,
        input.summaryMarkdown ?? null,
        nowIso(),
        input.nodeInstance ?? null,
      );
    return this.getCheckpoint(input.id)!;
  }

  getCheckpoint(id: string): CheckpointRow | undefined {
    return this.db
      .prepare("SELECT * FROM checkpoints WHERE id = ?")
      .get(id) as CheckpointRow | undefined;
  }

  /** Most recent live (not cancelled or timed out) attorney gate in this run asking exactly
   * this question: same title and same summary. The title alone is not enough,
   * because a workflow loop (cross-exam) asks under one title every turn. */
  findGateCheckpoint(runId: string, title: string, summary: string): CheckpointRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM checkpoints
         WHERE run_id = ? AND kind = 'gate' AND title = ? AND summary_markdown IS ? AND status NOT IN ('cancelled', 'timed_out')
         ORDER BY requested_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId, title, summary) as CheckpointRow | undefined;
  }

  /** Whether an already-decided gate may be handed out again. Yes if no step
   * has received the decision yet (the attorney decided while Pi was down).
   * Once it has been handed out, only the same step may get it again (an agent
   * retrying the tool): not after any step has completed or the run has been
   * resumed since, because by then a new call is a new turn that needs its own
   * decision. Ordered by event seq, since the app writes decided_at in a
   * different timestamp format. */
  gateDecisionReusable(checkpoint: CheckpointRow): boolean {
    const delivered = this.gateDecisionDeliverySeq(checkpoint);
    if (delivered === null) return true;
    const movedOn = this.db
      .prepare("SELECT 1 FROM run_events WHERE run_id = ? AND type IN ('node_completed', 'resume') AND seq > ? LIMIT 1")
      .get(checkpoint.run_id, delivered);
    return !movedOn;
  }

  private gateDecisionDeliverySeq(checkpoint: CheckpointRow): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(seq) AS seq FROM run_events
         WHERE run_id = ? AND type = 'gate_decided'
           AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.checkpointId') END = ?`,
      )
      .get(checkpoint.run_id, checkpoint.id) as { seq: number | null };
    return row.seq;
  }

  /** gate_decided marks delivery to Pi, including for decisions saved by older app versions. */
  recordGateDecisionDelivery(checkpoint: CheckpointRow): void {
    if (checkpoint.status !== "approved" && checkpoint.status !== "changes_requested") return;
    this.transaction(() => {
      if (this.gateDecisionDeliverySeq(checkpoint) !== null) return;
      this.appendEvent({
        runId: checkpoint.run_id,
        type: "gate_decided",
        summary: `Attorney ${checkpoint.status.replace("_", " ")} — ${checkpoint.title}`,
        detail: checkpoint.decision_comment?.trim() || "(no comment)",
        payload: { checkpointId: checkpoint.id },
      });
    });
  }

  /** Cancels gates with this title that were still waiting when the run was
   * last resumed but ask a different question than `summary`. A resumed loop
   * starts its turns over with new questions, so those old asks have no step
   * left to answer them. */
  cancelGatesOrphanedByResume(runId: string, title: string, summary: string): void {
    const at = nowIso();
    this.db
      .prepare(
        `UPDATE checkpoints SET status = 'cancelled', decision_comment = ?, decided_at = ?
         WHERE run_id = ? AND kind = 'gate' AND status = 'pending' AND title = ? AND summary_markdown IS NOT ?
           AND requested_at < (SELECT MAX(at) FROM run_events WHERE run_id = ? AND type = 'resume')`,
      )
      .run("Superseded after the run was resumed.", at, runId, title, summary, runId);
  }

  // ---------------------------------------------------------- evaluations

  /** A decision-rubric (jev_check) result, recorded so the app can badge runs and the harness can grade history. */
  recordEvaluation(input: {
    id: string;
    runId?: string;
    rubric: string;
    rubricVersion: number;
    decision: string;
    reason?: string;
    answers: unknown;
    statePreview?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO evaluations (id, run_id, rubric, rubric_version, decision, reason, answers_json, state_preview, model, input_tokens, output_tokens, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id, input.runId ?? null, input.rubric, input.rubricVersion, input.decision, input.reason ?? null,
        JSON.stringify(input.answers), input.statePreview ?? null, input.model ?? null,
        input.inputTokens ?? null, input.outputTokens ?? null, nowIso(),
      );
  }

  /** Marks one checkpoint timed out if it is still pending. Returns false when
   * the attorney decided it first, so the caller can use that decision instead. */
  timeOutCheckpointIfPending(id: string, reason: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE checkpoints SET status = 'timed_out', decision_comment = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(reason, nowIso(), id);
    return Number(result.changes) > 0;
  }

  cancelPendingCheckpoints(runId: string, reason: string): number {
    const at = nowIso();
    const result = this.db
      .prepare(
        `UPDATE checkpoints SET status = 'cancelled', decision_comment = ?, decided_at = ?
         WHERE run_id = ? AND status = 'pending'`,
      )
      .run(reason, at, runId);
    return Number(result.changes);
  }
}
