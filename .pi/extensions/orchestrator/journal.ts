/**
 * The run journal and the start/resume/stop commands, kept apart from index.ts so
 * they can be tested without Pi (see test/journal.test.ts). index.ts wires
 * them to Pi's event bus and the `/orchestrator` command.
 *
 * Every pi-agents run event is written to the on-device store against the
 * local run row the app knows. A row is "owned" by the Pi process driving it
 * (`owner_pid`), which refreshes `heartbeat_at` while it lives, so the app and
 * a second Pi can tell a run that is waiting (on an attorney, on a slow model)
 * from one whose Pi is gone.
 */

import { randomUUID } from "node:crypto";
import type { EventInsert, RunRow, RunStore } from "./store.ts";
import { bindInventory, completeHandoff, hasPinnedInventory } from "./diligence-boundary.ts";
import { readPinnedSources } from "./follow-up-sources.ts";
import { CORRUPT_FLOW, CORRUPT_PARAMS, CorruptRecordError, isRecord, parseStoredObject } from "./stored-json.ts";

/** How often the owning Pi refreshes `heartbeat_at` for the runs it drives. */
export const HEARTBEAT_MS = 30_000;
/** A live owner pid whose heartbeat is older than this is treated as a reused pid, not a live run. */
export const HEARTBEAT_STALE_MS = 10 * 60_000;
/** Rows from before `owner_pid` existed: live if journalled to within this long. */
export const LEGACY_STALE_MS = 180_000;

// pi-agents run-event shapes we care about (see pi-agents/src/run/events.ts).
export type RunHeader = {
  id: string;
  label?: string;
  display?: string;
  source: { kind: string; workflow?: string; caller?: string };
  params?: Record<string, unknown>;
  /** Expanded flow; a saved-workflow start is a root `workflow` node carrying the params. */
  flow?: { kind?: string; name?: string; params?: Record<string, unknown> };
};
export type TraceEvent = {
  type: string;
  at?: number;
  runId?: string;
  run?: RunHeader;
  path?: string;
  instance?: string;
  kind?: string;
  profile?: string;
  label?: string;
  model?: string;
  sessionFile?: string;
  value?: unknown;
  error?: string;
  status?: string;
  reason?: string;
  iteration?: number;
  agents?: number;
  message?: string;
};

// ---------------------------------------------------------------- helpers

// Only node_started carries profile/label; remember them per node instance so
// later lifecycle events for the same node read the same way.
const nodeNames = new Map<string, string>();

function readableNode(event: TraceEvent): string {
  const key = `${event.runId ?? ""}:${event.instance ?? event.path ?? ""}`;
  const own = event.label ?? event.profile;
  if (own) {
    nodeNames.set(key, own);
    return own;
  }
  return nodeNames.get(key) ?? event.kind ?? "node";
}

/** Forgets a finished run's node names, so the map does not grow for the life of the Pi. */
function forgetNodeNames(piRunId: string | undefined): void {
  const prefix = `${piRunId ?? ""}:`;
  for (const key of [...nodeNames.keys()]) if (key.startsWith(prefix)) nodeNames.delete(key);
}

/** How many node names are remembered for a pi-agents run (for tests). */
export function rememberedNodeNames(piRunId: string): number {
  const prefix = `${piRunId}:`;
  return [...nodeNames.keys()].filter((key) => key.startsWith(prefix)).length;
}

function summarize(event: TraceEvent): string {
  switch (event.type) {
    case "run_created": {
      const workflow = event.run?.source?.workflow ?? "workflow";
      return `Started ${workflow}${event.run?.label ? ` — ${event.run.label}` : ""}`;
    }
    case "node_started":
      return `Started ${readableNode(event)}`;
    case "node_completed":
      return `Completed ${readableNode(event)}`;
    case "node_failed":
      return `Failed ${readableNode(event)}${event.error ? ` — ${event.error}` : ""}`;
    case "node_cancelled":
      return `Cancelled ${readableNode(event)}${event.reason ? ` (${event.reason})` : ""}`;
    case "node_steered":
      return `Steered ${readableNode(event)}`;
    case "node_model":
      return `Model ${event.model ?? ""} for ${readableNode(event)}`.trim();
    case "node_session":
      return `Session opened for ${readableNode(event)}`;
    case "loop_iteration":
      return `Iteration ${event.iteration ?? ""}`.trim();
    case "run_backgrounded":
      return "Workflow running in background";
    case "run_completed":
      return event.status === "completed"
        ? `Workflow completed · ${event.agents ?? 0} agent calls`
        : `Workflow ${event.status ?? "finished"}${event.error ? ` — ${event.error}` : ""}`;
    default:
      return event.type;
  }
}

function resolvePath(value: unknown, dotPath: string | undefined): unknown {
  if (!dotPath) return undefined;
  let current: unknown = value;
  for (const part of dotPath.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Human-facing Markdown for a completed run, mirroring pi-agents' rules. */
function presentResult(value: unknown, display: string | undefined): string | undefined {
  const pinned = resolvePath(value, display);
  if (typeof pinned === "string") return pinned;
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const report = (value as Record<string, unknown>).report;
    if (typeof report === "string") return report;
  }
  return undefined;
}

/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th … 21st, 22nd, 23rd. */
export function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

export function jsonText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function stringMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}
// ----------------------------------------------------------------- resume

/**
 * Top-level step index for a node path. A saved-workflow run's root is a
 * `workflow` node whose body is the sequence, so steps are `$.body.steps[i]`.
 * A resumed run is an inline sequence, so steps are `$.steps[k]` and map back
 * to the original index via the run's resume offset. The first `rebinds`
 * steps of a resumed flow are its `resume:*` value nodes, which re-bind steps
 * that already have their completion journalled: they get no index at all.
 */
export function topLevelStepIndex(path: string | undefined, resumeOffset: number, rebinds = 0): number | undefined {
  if (!path) return undefined;
  let m = /^\$\.body\.steps\[(\d+)\]$/.exec(path);
  if (m) return Number(m[1]);
  m = /^\$\.steps\[(\d+)\]$/.exec(path);
  if (m) {
    const k = Number(m[1]);
    return k < rebinds ? undefined : k + resumeOffset;
  }
  return undefined;
}

/** pi-agents interpolates `{...}` in strings; stored values must be re-submitted literally. */
function escapeBraces(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\{/g, "{{").replace(/\}/g, "}}");
  if (Array.isArray(value)) return value.map(escapeBraces);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, escapeBraces(v)]));
  return value;
}

/** Inline flows carry no params. A switch selector must still resolve through a binding. */
function substituteParams(node: unknown, params: Record<string, string>, switchParams: { binding: string; used: boolean }): unknown {
  if (typeof node === "string") {
    return node.replace(/\{params\.([A-Za-z0-9_-]+)\}/g, (whole, name: string) =>
      // Only a saved or default parameter: `{params.constructor}` is not `Object.prototype.constructor`.
      Object.hasOwn(params, name) ? (escapeBraces(params[name]) as string) : whole,
    );
  }
  if (Array.isArray(node)) return node.map((n) => substituteParams(n, params, switchParams));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      // Expansion-derived fields cannot be author-supplied; pi-agents re-expands workflow refs by name.
      if (k === "body" && (node as { kind?: string }).kind === "workflow") continue;
      if (k === "paramDefs") continue;
      const selector = k === "on" && (node as { kind?: string }).kind === "switch" && typeof v === "string"
        ? /^\{params\.([A-Za-z0-9_-]+)\}$/.exec(v)?.[1]
        : undefined;
      if (selector && Object.hasOwn(params, selector)) {
        switchParams.used = true;
        out[k] = `{${switchParams.binding}.${selector}}`;
      } else {
        out[k] = substituteParams(v, params, switchParams);
      }
    }
    return out;
  }
  return node;
}

/**
 * Build the flow that finishes an interrupted run: `value` nodes re-bind every
 * completed top-level step's result (an attorney override wins over the stored
 * value), then the remaining steps run unchanged. A step that was partly done
 * (a loop mid-iteration, a gate mid-wait) re-runs whole; gates are idempotent.
 * A workflow whose root is one node rather than a sequence resumes as a
 * one-step sequence, i.e. that node runs again.
 */
export function buildResumeFlow(run: RunRow, completed: Map<number, unknown>, overrides: Map<number, unknown>, projectDir?: string) {
  if (!run.flow_json) throw new Error("run has no stored flow (started before resume support)");
  const flow = parseStoredObject(run.flow_json, CORRUPT_FLOW) as {
    kind: string;
    body?: { kind: string; steps?: unknown[] };
    steps?: unknown[];
    paramDefs?: { name: string; default?: string }[];
  };
  const paramDefs = flow.paramDefs ?? [];
  if (!Array.isArray(paramDefs) || !paramDefs.every(param => isRecord(param) && typeof param.name === "string")) {
    throw new CorruptRecordError(CORRUPT_FLOW);
  }
  const root = flow.kind === "workflow" ? flow.body : flow;
  if (!root || typeof root.kind !== "string") throw new Error("run has no resumable flow");
  // A single-node root (kb-query is one agent, not a sequence) is a one-step sequence:
  // nothing before it can have completed, so resume simply runs that node again.
  const steps = (root.kind === "sequence" ? root.steps : [root]) as Array<{ as?: string; body?: { task?: string } }>;
  if (!Array.isArray(steps)) throw new Error("run has no resumable flow");
  if (!steps.every(isRecord)) throw new CorruptRecordError(CORRUPT_FLOW);
  const savedParams = parseStoredObject(run.params_json, CORRUPT_PARAMS);
  let resumeAt = 0;
  while (resumeAt < steps.length && (overrides.has(resumeAt) || completed.has(resumeAt))) resumeAt++;
  if (resumeAt >= steps.length) throw new Error("nothing to resume: every step already completed");
  const valueAt = (index: number) => overrides.has(index) ? overrides.get(index) : completed.get(index);
  const inventoryIndex = steps.findIndex(step => step.as === "inventory");
  const findingsIndex = steps.findIndex(step => step.as === "findings");
  const pinnedInventory = run.workflow === "due-diligence" && hasPinnedInventory(run.flow_json);
  if (pinnedInventory && (overrides.has(inventoryIndex) || overrides.has(findingsIndex))) {
    throw new Error("Remove the Due Diligence inventory or findings override before resuming. Use attorney gate comments to record corrections.");
  }
  if (projectDir && run.workflow === "due-diligence" && inventoryIndex >= 0 && inventoryIndex < resumeAt &&
      steps.some(step => step.body?.task?.startsWith("Diligence boundary: analyst "))) {
    const pins = readPinnedSources(projectDir, run.source_manifest_json);
    const inventory = bindInventory(valueAt(inventoryIndex), projectDir, projectDir, pins, pinnedInventory);
    if (findingsIndex >= 0 && findingsIndex < resumeAt) completeHandoff(inventory, valueAt(findingsIndex));
  }
  const defaults = paramDefs.map(param => [param.name, param.default ?? ""]);
  const params = { ...Object.fromEntries(defaults), ...savedParams } as Record<string, string>;
  const rebinds = [];
  for (let i = 0; i < resumeAt; i++) {
    const as = steps[i].as;
    if (!as) continue;
    const value = valueAt(i);
    rebinds.push({ kind: "value", value: escapeBraces(value), as, label: `resume:${as}` });
  }
  const switchParams = { binding: "resumeParams", used: false };
  while (run.flow_json.includes(JSON.stringify(switchParams.binding))) switchParams.binding += "_";
  const remaining = steps.slice(resumeAt).map((st) => substituteParams(st, params, switchParams));
  if (switchParams.used) rebinds.unshift({
    kind: "value", value: escapeBraces(params), as: switchParams.binding, label: "resume:params",
  });
  // In the rebuilt flow, `$.steps[k]` is original step `k - rebinds.length + resumeAt`.
  const resumeOffset = resumeAt - rebinds.length;
  return { flow: { kind: "sequence", steps: [...rebinds, ...remaining] }, resumeAt, resumeOffset, rebinds: rebinds.length, display: run.display ?? undefined };
}
// ------------------------------------------------------------- liveness

/** Whether a process with this pid exists (EPERM: it exists but is not ours). */
export function processAlive(pid: number): boolean {
  // 0 and negative pids name process groups, so kill(pid, 0) would "succeed" for them.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function ageMs(iso: string | null, now: number): number {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Infinity : now - t;
}

/**
 * Why this run must not be resumed now because a Pi is still driving it, or
 * undefined when nothing is. The row's status is not enough: a run can read
 * `stopped` while its Pi is still waiting at a gate.
 */
export function stillRunningReason(
  row: RunRow,
  ctx: { selfPid: number; ownedHere: boolean; now: number; pidAlive: (pid: number) => boolean },
): string | undefined {
  if (ctx.ownedHere) return "this run is already running in this Pi";
  if (row.owner_pid !== null && row.owner_pid !== undefined) {
    if (row.owner_pid === ctx.selfPid) return undefined; // claimed by this process earlier, since finished
    if (ctx.pidAlive(row.owner_pid) && ageMs(row.heartbeat_at, ctx.now) < HEARTBEAT_STALE_MS) {
      return `this run is still running in another Pi (process ${row.owner_pid}). Stop it there, or wait for it to finish, before resuming`;
    }
    return undefined;
  }
  if ((row.status === "queued" || row.status === "running") && ageMs(row.updated_at, ctx.now) < LEGACY_STALE_MS) {
    return "this run is still running (it was updated in the last 3 minutes). Stop it before resuming";
  }
  return undefined;
}

// --------------------------------------------------------------- journal

export interface AgentsApi {
  start(params: { workflow?: string; flow?: unknown; params?: Record<string, string>; label?: string; display?: string }): Promise<{ runId: string; warnings?: string[] }>;
}

export interface JournalOptions {
  pid?: number;
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
  /** How long resume waits for a previous Pi that is still exiting (the app stops it just before resuming). */
  ownerExitWaitMs?: number;
}

export type Reply = Record<string, unknown> & { ok: boolean; op: string };

export class Journal {
  private readonly headers = new Map<string, RunHeader>();
  private readonly piToLocal = new Map<string, string>();
  /** Local run ids with a resume in flight in this Pi, reserved before the first await. */
  private readonly resuming = new Set<string>();
  /** Resumes whose `start` is in flight, by local run id, so each `run_created` lands on the run being resumed. */
  private readonly pendingResumes = new Map<string, { runId: string; label: string; resumeOffset: number; rebinds: number; attachedTo?: string }>();
  /** pi-agents run ids whose run_completed has been seen, so a late `start` reply cannot revive them. */
  private readonly finishedPi = new Set<string>();
  readonly pid: number;
  private readonly pidAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly store: () => RunStore | undefined;
  private readonly agents: AgentsApi;
  private readonly ownerExitWaitMs: number;

  constructor(store: () => RunStore | undefined, agents: AgentsApi, opts: JournalOptions = {}) {
    this.store = store;
    this.agents = agents;
    this.pid = opts.pid ?? process.pid;
    this.pidAlive = opts.pidAlive ?? processAlive;
    this.now = opts.now ?? Date.now;
    this.ownerExitWaitMs = opts.ownerExitWaitMs ?? 5_000;
  }

  /** Local run ids this Pi is driving right now. */
  liveRunIds(): string[] {
    return [...new Set(this.piToLocal.values())];
  }

  heartbeat(): void {
    const ids = this.liveRunIds();
    if (ids.length) this.store()?.heartbeat(ids, this.pid);
  }

  /**
   * A new copy of this extension in the same Pi (after a reload or session
   * switch) starts with an empty run map. Take back the runs this process still
   * drives so their heartbeat keeps going. Only call this when an earlier copy
   * ran in this process: in a fresh process a matching owner_pid is a reused pid.
   */
  adopt(store?: RunStore): number {
    const db = store ?? this.store();
    if (!db) return 0;
    let n = 0;
    for (const row of db.liveRunsOwnedBy(this.pid)) {
      if (!row.pi_run_id || this.finishedPi.has(row.pi_run_id)) continue;
      this.piToLocal.set(row.pi_run_id, row.id);
      n++;
    }
    return n;
  }

  /** Pi is shutting down: nothing drives its runs any more. */
  release(): void {
    this.store()?.releaseOwnedRuns(this.pid);
  }

  private retirePiRun(piRunId: string): void {
    this.headers.delete(piRunId);
    forgetNodeNames(piRunId);
    this.piToLocal.delete(piRunId);
    this.finishedPi.add(piRunId);
    if (this.finishedPi.size > 1000) this.finishedPi.delete(this.finishedPi.values().next().value!);
  }

  // Resolve (or lazily create) the local run row for a pi-agents run id.
  private localRunFor(event: TraceEvent, db: RunStore): RunRow | undefined {
    const piRunId = event.type === "run_created" ? event.run?.id : event.runId;
    if (!piRunId) return undefined;
    const cached = this.piToLocal.get(piRunId);
    if (cached) return db.getRun(cached);

    let row = db.findRunByPiId(piRunId);
    if (!row && event.type === "run_created" && event.run) {
      // pi-agents emits run_created inside `start`, before its reply. For a resume
      // that is the resumed run; an inline resume flow carries no run_id param, so
      // without this it used to get a junk "inline … (resumed)" row of its own.
      // Map order is start order, so two same-titled resumes attach first-come first-served.
      const pending = [...this.pendingResumes.values()].find((p) => !p.attachedTo && p.label === event.run!.label);
      if (pending) {
        pending.attachedTo = piRunId;
        db.markResumed(pending.runId, piRunId, pending.resumeOffset, this.pid, pending.rebinds);
        this.piToLocal.set(piRunId, pending.runId);
        return db.getRun(pending.runId);
      }
      const declared = event.run.params?.run_id ?? event.run.flow?.params?.run_id;
      if (typeof declared === "string" && declared) row = db.getRun(declared);
      if (!row) {
        // A run started from the TUI (or another extension): journal it too.
        row = db.createRun({
          id: piRunId,
          workflow: event.run.source.workflow ?? event.run.flow?.name ?? "inline",
          title: event.run.label ?? event.run.source.workflow ?? "Workflow run",
          params: { ...stringMap(event.run.flow?.params), ...stringMap(event.run.params) },
          ownerPid: this.pid,
          origin: "tui",
        });
      }
      db.markStarted(row.id, piRunId, this.pid);
      row = db.getRun(row.id);
    }
    if (row) this.piToLocal.set(piRunId, row.id);
    return row;
  }

  onRunEvent(raw: unknown): void {
    let event = raw as TraceEvent;
    const db = this.store();
    if (!db || typeof event?.type !== "string") return;

    const piRunId = event.type === "run_created" ? event.run?.id : event.runId;
    if (piRunId && this.finishedPi.has(piRunId)) return;
    if (event.type === "run_created" && event.run) this.headers.set(event.run.id, event.run);
    const run = this.localRunFor(event, db);
    if (!run) return;
    if (event.type === "run_completed" && (event.status === "completed" || event.status === "failed") && run.workflow === "deal-memo") {
      try {
        const { parent } = db.verifyDealMemoHandoff(run);
        if (parent) db.diligenceSourceContext(parent);
      } catch (error) {
        event = { ...event, status: "failed", error: (error as Error).message, value: undefined };
      }
    }
    if (event.type === "run_created" && event.run) {
      // Keep the expanded flow: resume rebuilds the remainder of it from stored step values.
      if (run.resumes === 0) db.setFlow(run.id, event.run.flow, event.run.display);
    }

    const detail =
      event.type === "node_completed"
        ? (typeof event.value === "string" ? event.value : jsonText(event.value))
        : event.type === "node_failed"
          ? event.error
          : undefined;

    const summary = summarize(event); // also remembers node_started's label for later events of that node
    const label = event.label ?? nodeNames.get(`${event.runId ?? ""}:${event.instance ?? event.path ?? ""}`);
    // A resume's `resume:*` value nodes only re-bind steps that already have their
    // completion (or an attorney override) journalled. Recording them as step
    // completions again would file them under a wrong step number whenever an
    // earlier step has no `as`, and would turn an override into the stored value.
    const rebind = typeof label === "string" && label.startsWith("resume:");
    const entry: EventInsert = {
      runId: run.id,
      type: event.type,
      at: event.at,
      summary,
      nodePath: event.path,
      nodeInstance: event.instance,
      nodeKind: event.kind,
      agent: event.profile,
      label,
      detail: detail ?? (event.type === "node_session" ? event.sessionFile : undefined),
      value: event.type === "node_completed" ? event.value : undefined,
      stepIndex: event.type === "node_completed" && !rebind ? topLevelStepIndex(event.path, run.resume_offset, run.resume_rebinds ?? 0) : undefined,
    };

    if (event.type === "run_completed") {
      const header = this.headers.get(event.runId ?? "");
      const status = (event.status ?? "failed") as "completed" | "failed" | "stopped";
      // The header is gone if this Pi never saw run_created; the row kept the run's `display`.
      const markdown = presentResult(event.value, header?.display ?? run.display ?? undefined);
      db.transaction(() => {
        db.appendEvent(entry);
        db.finishRun(
          run.id,
          { status, error: event.error, resultMarkdown: markdown, resultJson: jsonText(event.value), agents: event.agents, at: event.at },
          { checkpointId: randomUUID() },
        );
      });
      if (event.runId) this.retirePiRun(event.runId);
    } else {
      db.appendEvent(entry);
    }
  }

  async stop(db: RunStore, input: Record<string, unknown>, stopEngine: (piRunId: string) => Promise<void | "not_live">): Promise<Reply> {
    const runId = typeof input.runId === "string" ? input.runId : "";
    const reason = "Stopped by the user.";
    const piRunId = db.transaction(() => {
      const row = db.getRun(runId);
      // The app can mark a row stopped while this Pi still drives the engine run.
      if (!row?.pi_run_id || row.status === "completed" || row.status === "failed"
        || this.piToLocal.get(row.pi_run_id) !== runId) {
        throw new Error(`no live run '${runId}'`);
      }
      if (db.cancelPendingCheckpoints(runId, reason) > 0) {
        db.appendEvent({ runId, type: "run_interrupted", summary: "Pending checkpoints cancelled", detail: reason });
      }
      return row.pi_run_id;
    });
    // The abort can immediately produce a terminal event. Commit the user interruption first.
    let notLive = false;
    let detail: string;
    try {
      notLive = await stopEngine(piRunId) === "not_live";
      if (!notLive) return { ok: true, op: "stop", runId };
      detail = "Pi reports that the engine run is no longer live.";
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }

    const failure = { ok: false, op: "stop", runId };
    const row = db.getRun(runId);
    if (this.piToLocal.get(piRunId) !== runId || row?.pi_run_id !== piRunId) {
      const message = this.finishedPi.has(piRunId) ? "The run already finished." : "This Pi no longer drives that run.";
      return { ...failure, error: `Pi did not confirm Stop. ${message} ${detail}` };
    }
    if (row.status === "completed" || row.status === "failed") {
      this.retirePiRun(piRunId);
      return { ...failure, error: `Pi did not confirm Stop. The run already finished. ${detail}` };
    }

    try {
      db.transaction(() => {
        db.appendEvent({ runId, type: "run_stop_failed", summary: "Pi did not confirm Stop", detail });
        // An explicit "not live" response lets us release ownership even if a
        // terminal event is missing. The journal has no result to recover.
        if (notLive) {
          db.cancelPendingCheckpoints(runId, reason);
          db.markFinished(runId, { status: "stopped", error: detail });
        }
      });
    } catch (error) {
      const journalError = error instanceof Error ? error.message : String(error);
      return { ...failure, error: `Pi did not confirm Stop. Retry Stop. ${detail} Could not record the Stop outcome. ${journalError}` };
    }
    if (notLive) {
      this.retirePiRun(piRunId);
      return { ...failure, error: `${detail} You can resume the run.` };
    }
    return { ...failure, error: `Pi did not confirm Stop. If the run is still active, retry Stop. ${detail}` };
  }

  async start(db: RunStore, input: Record<string, unknown>, fallbackModel: string | undefined): Promise<Reply> {
    const workflow = typeof input.workflow === "string" ? input.workflow : "";
    if (!workflow) throw new Error("'workflow' is required");
    const runId = typeof input.runId === "string" && input.runId ? input.runId : randomUUID();
    const title = typeof input.title === "string" && input.title ? input.title : workflow;
    const params = { ...stringMap(input.params), run_id: runId };
    const row = db.createRun({
      id: runId,
      workflow,
      title,
      sourceDocument: typeof input.sourceDocument === "string" ? input.sourceDocument : undefined,
      params,
      model: typeof input.model === "string" ? input.model : fallbackModel,
      ownerPid: this.pid,
      origin: "app",
    });
    db.appendEvent({ runId: row.id, type: "queued", summary: `Queued ${workflow}` });
    try {
      if (workflow === "deal-memo") db.verifyDealMemoHandoff(row);
      const started = await this.agents.start({ workflow, params, label: title });
      // A run that failed at once can report run_completed before `start` replies; leave it finished.
      if (!this.finishedPi.has(started.runId)) {
        db.markStarted(row.id, started.runId, this.pid);
        this.piToLocal.set(started.runId, row.id);
      }
      return { ok: true, op: "start", runId: row.id, piRunId: started.runId, warnings: started.warnings ?? [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.appendEvent({ runId: row.id, type: "start_failed", summary: `Could not start — ${message}` });
      db.markFinished(row.id, { status: "failed", error: message });
      return { ok: false, op: "start", runId: row.id, error: message };
    }
  }

  async resume(db: RunStore, input: Record<string, unknown>): Promise<Reply> {
    const runId = typeof input.runId === "string" ? input.runId : "";
    const first = db.getRun(runId);
    if (!first) throw new Error(`unknown run '${runId}'`);
    if (first.status === "completed") throw new Error("run already completed");
    const ownedHere = () => this.resuming.has(runId) || this.liveRunIds().includes(runId);
    if (ownedHere()) throw new Error(`not resumed: ${stillRunningReason(first, { selfPid: this.pid, ownedHere: true, now: this.now(), pidAlive: this.pidAlive })}.`);
    // Reserved before the first await: a second resume of this run in this Pi is refused above.
    this.resuming.add(runId);
    try {
      const busyNow = () =>
        stillRunningReason(db.getRun(runId) ?? first, { selfPid: this.pid, ownedHere: false, now: this.now(), pidAlive: this.pidAlive });
      let busy = busyNow();
      // The app stops the old Pi right before it resumes; give that process a moment to exit.
      for (const deadline = Date.now() + this.ownerExitWaitMs; busy && Date.now() < deadline; busy = busyNow()) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (busy) throw new Error(`not resumed: ${busy}.`);
      // The previous Pi may have finished (or resumed) the run while we waited: decide on the row as it is now.
      const row = db.getRun(runId);
      if (!row) throw new Error(`unknown run '${runId}'`);
      if (row.status === "completed") throw new Error("run already completed");
      const claim = randomUUID();
      if (!db.claimResume(runId, claim)) {
        const latest = db.getRun(runId);
        if (latest?.status === "completed") throw new Error("run already completed");
        throw new Error("not resumed: another Pi is already resuming this run.");
      }
      try {
        // Re-read after the atomic claim so flow inputs and the resume count match
        // the row that this process actually reserved.
        return await this.startResume(db, db.getRun(runId) ?? row, input);
      } finally {
        // markResumed clears a successful claim; failed starts are made retryable here.
        db.releaseResumeClaim(runId, claim);
      }
    } finally {
      this.resuming.delete(runId);
    }
  }

  private async startResume(db: RunStore, row: RunRow, input: Record<string, unknown>): Promise<Reply> {
    if (row.workflow === "deal-memo") db.verifyDealMemoHandoff(row);
    const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
    const { flow, resumeAt, resumeOffset, rebinds, display } = buildResumeFlow(
      row, db.completedStepValues(row.id), db.stepOverrides(row.id), db.projectDir,
    );
    const nth = row.resumes + 1;
    db.appendEvent({ runId: row.id, type: "resume", summary: `Resuming from step ${resumeAt + 1} (${ordinal(nth)} resume${model ? ` on ${model}` : ""})` });
    const label = `${row.title} (resumed)`;
    const pending: { runId: string; label: string; resumeOffset: number; rebinds: number; attachedTo?: string } = { runId: row.id, label, resumeOffset, rebinds };
    this.pendingResumes.set(row.id, pending);
    try {
      const started = await this.agents.start({ flow, label, display });
      // run_created normally arrives inside `start` and has already claimed the row.
      // A resume that already reported run_completed stays finished.
      if (!this.finishedPi.has(started.runId)) {
        if (pending.attachedTo !== started.runId) db.markResumed(row.id, started.runId, resumeOffset, this.pid, rebinds);
        this.piToLocal.set(started.runId, row.id);
      }
      if (model) db.setModel(row.id, model);
      return { ok: true, op: "resume", runId: row.id, piRunId: started.runId, resumeAt, model: model ?? row.model, warnings: started.warnings ?? [] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.appendEvent({ runId: row.id, type: "start_failed", summary: `Could not resume — ${message}` });
      return { ok: false, op: "resume", runId: row.id, error: message };
    } finally {
      this.pendingResumes.delete(row.id);
    }
  }
}
