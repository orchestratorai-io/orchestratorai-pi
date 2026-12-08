import * as fs from "node:fs";
import * as path from "node:path";
import type { RunRow } from "./store.ts";
import { CORRUPT_PARAMS, parseStoredObject } from "./stored-json.ts";

export const MATTER_RECORD_TOOL = "matter_record_write";
export const DEFAULT_MATTER_RECORD = "matters/matter-record.md";
const NO_AUTHORIZATION = "There is no active matter intake with an authorized record destination.";
const INPUT_IS_READ_ONLY = "The incoming batch is read-only. Choose a matter record path outside the batch folder.";
const UNVERIFIED_DESTINATION = "Could not verify the matter record destination. Choose a separate regular file.";
const UNSAFE_RECORD_FOLDER =
  "A folder on the matter record path is not a real folder (a link, file or pipe is in its place). Move it aside and try again.";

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
      // EACCES, ENOTDIR, ELOOP and the rest carry the host path: never echo it.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(UNVERIFIED_DESTINATION);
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
    let entry: Entry;
    try {
      entry = files.stat(directory);
    } catch {
      // A dangling link or loop on the record path: never echo the host path.
      throw new Error(UNVERIFIED_DESTINATION);
    }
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

/** lstat that reports a missing entry as undefined and any other failure as "error". */
function lstatOrAbsent(file: string): fs.Stats | undefined | "error" {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "error";
  }
}

/**
 * Walks the record's folders one at a time, from the folder the user picked down to the
 * record's parent, and accepts each only as a real folder: a link (even to a folder), a
 * file, a pipe or a dangling link fails closed, so the record can never be written through
 * a link planted on its path. With `create`, a missing folder is made with a single
 * non-recursive mkdir, which never follows a link at its last component, and checked again.
 * Without it, the walk stops at the first missing folder. The anchor is the project folder
 * for a record inside it, otherwise the nearest existing folder of the chosen path; links
 * above the anchor are the user's own (such as /var -> /private/var on macOS, above the
 * system temp folder). An anchor outside the project must itself lstat as a real folder:
 * it is the folder the record (and any folders made for it) would land in, so a link there
 * is refused like a link on the walk. Returns the record's parent. Errors never name a path.
 */
function recordFolder(project: string, output: string, create: boolean): string {
  const parent = path.dirname(output);
  let anchor = path.resolve(project);
  if (within(parent, anchor)) {
    try {
      if (!fs.statSync(anchor).isDirectory()) throw new Error(UNSAFE_RECORD_FOLDER);
    } catch {
      throw new Error(UNSAFE_RECORD_FOLDER);
    }
  } else {
    let entry: fs.Stats | undefined | "error";
    for (const directory of ancestors(parent)) {
      anchor = directory;
      entry = lstatOrAbsent(directory);
      if (entry !== undefined) break;
    }
    if (!entry || entry === "error" || entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(UNSAFE_RECORD_FOLDER);
    }
  }
  let directory = anchor;
  for (const segment of path.relative(anchor, parent).split(path.sep).filter(Boolean)) {
    directory = path.join(directory, segment);
    let entry = lstatOrAbsent(directory);
    if (entry === undefined) {
      if (!create) return parent;
      try {
        fs.mkdirSync(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(UNSAFE_RECORD_FOLDER);
      }
      entry = lstatOrAbsent(directory);
    }
    if (!entry || entry === "error" || entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(UNSAFE_RECORD_FOLDER);
    }
  }
  return parent;
}

export function writeMatterRecord(launch: Launch, content: string): void {
  const output = path.resolve(launch.project, launch.record);
  recordFolder(launch.project, output, false);
  const destination = matterRecordDestination(launch);
  const parent = path.dirname(destination.file);
  // The folders made here must be the ones the destination check resolved to.
  let made: string;
  try {
    made = fs.realpathSync.native(recordFolder(launch.project, output, true));
  } catch (error) {
    throw new Error((error as Error).message === UNSAFE_RECORD_FOLDER ? UNSAFE_RECORD_FOLDER : UNVERIFIED_DESTINATION);
  }
  if (made !== parent) throw new Error(UNVERIFIED_DESTINATION);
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
    recordFolder(launch.project, output, false);
    const current = matterRecordDestination(launch);
    if (destination.file !== current.file) throw new Error(UNVERIFIED_DESTINATION);
    fs.chmodSync(record, current.mode);
    fs.renameSync(record, destination.file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
