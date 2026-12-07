import * as fs from "node:fs";
import * as path from "node:path";
import type { RunRow } from "./store.ts";
import { CORRUPT_PARAMS, parseStoredObject } from "./stored-json.ts";

export const MATTER_RECORD_TOOL = "matter_record_write";
export const DEFAULT_MATTER_RECORD = "matters/matter-record.md";
const NO_AUTHORIZATION = "There is no active matter intake with an authorized record destination.";
const INPUT_IS_READ_ONLY = "The incoming batch is read-only. Choose a matter record path outside the batch folder.";
const UNVERIFIED_DESTINATION = "Could not verify the matter record destination. Choose a separate regular file.";

type Entry = Pick<fs.BigIntStats, "dev" | "ino" | "mode" | "nlink" | "isFile" | "isDirectory">;
interface FileLookup {
  stat(file: string): Entry;
  lstat(file: string): Entry | undefined;
  realpath(file: string): string;
}

const disk: FileLookup = {
  stat: file => fs.statSync(file, { bigint: true }),
  lstat(file) {
    try {
      return fs.lstatSync(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  },
  realpath: fs.realpathSync.native,
};

type Launch = { project: string; batch: string; record: string };

/** Bind writes to the journaled launch for this native delegated Pi run. */
export function matterRecordLaunch(
  project: string, piRunId: string,
  run: Pick<RunRow, "workflow" | "status" | "pi_run_id" | "params_json"> | undefined,
): Launch {
  if (!run || run.workflow !== "persistent-case-team" || run.status !== "running" || run.pi_run_id !== piRunId) {
    throw new Error(NO_AUTHORIZATION);
  }
  const { target, matter_record = DEFAULT_MATTER_RECORD } = parseStoredObject(run.params_json, CORRUPT_PARAMS);
  if (typeof target !== "string" || !target.trim() ||
      typeof matter_record !== "string" || !matter_record.trim()) {
    throw new Error(NO_AUTHORIZATION);
  }
  return { project, batch: target, record: matter_record };
}

function* ancestors(directory: string) {
  for (;;) {
    yield directory;
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

function within(file: string, directory: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/** Verify both the chosen path and its on-disk ancestry before any filesystem mutation. */
export function matterRecordDestination({ project, batch, record }: Launch, files: FileLookup = disk) {
  const input = path.resolve(project, batch);
  const output = path.resolve(project, record);
  if (within(output, input)) throw new Error(INPUT_IS_READ_ONLY);

  const inputDirectory = files.stat(input);
  if (!inputDirectory.isDirectory()) throw new Error(UNVERIFIED_DESTINATION);
  const insideBatch = (directory: string) => {
    const entry = files.stat(directory);
    if (!entry.isDirectory()) throw new Error(UNVERIFIED_DESTINATION);
    return entry.dev === inputDirectory.dev && entry.ino === inputDirectory.ino;
  };

  const existing = files.lstat(output);
  if (existing && (!existing.isFile() || existing.nlink !== 1n)) throw new Error(UNVERIFIED_DESTINATION);

  let parent: string | undefined;
  for (const directory of ancestors(path.dirname(output))) {
    if (!files.lstat(directory)) continue;
    if (insideBatch(directory)) throw new Error(INPUT_IS_READ_ONLY);
    parent ??= directory;
  }
  if (!parent) throw new Error(UNVERIFIED_DESTINATION);
  const canonicalParent = files.realpath(parent);
  for (const directory of ancestors(canonicalParent)) {
    if (insideBatch(directory)) throw new Error(INPUT_IS_READ_ONLY);
  }
  return {
    file: path.join(canonicalParent, path.relative(parent, output)),
    mode: existing ? Number(existing.mode & 0o777n) : 0o600,
  };
}

export function writeMatterRecord(launch: Launch, content: string): void {
  const destination = matterRecordDestination(launch);
  const parent = path.dirname(destination.file);
  fs.mkdirSync(parent, { recursive: true });
  // Publish the complete, flushed record in one rename. Never truncate an existing inode.
  const staging = fs.mkdtempSync(path.join(parent, ".matter-record-"));
  try {
    const record = path.join(staging, "record");
    // Flush the staged bytes before the rename can make them the matter record.
    const descriptor = fs.openSync(record, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, content);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    const current = matterRecordDestination(launch);
    if (destination.file !== current.file) throw new Error(UNVERIFIED_DESTINATION);
    fs.chmodSync(record, current.mode);
    fs.renameSync(record, destination.file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
