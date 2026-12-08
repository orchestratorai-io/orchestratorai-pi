/**
 * One bounded, fail-closed read of a regular UTF-8 text file, shared by the record-document loader
 * and the workflow-file reader. The file opens with O_NOFOLLOW | O_NONBLOCK (a link or a FIFO can
 * neither redirect nor stall the read), must be the same regular file the caller lstat'ed, is read
 * through at most `maxBytes + 1` bytes with EINTR retried, must not change size while being read,
 * must contain no NUL byte and must decode as strict UTF-8.
 *
 * Every error names only `subject` (a caller-chosen, workspace-relative label) and a fixed reason or
 * an errno code, never the raw Node message, which carries the absolute host path.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const notRegularFile = (subject: string) => new Error(`${subject} is a symbolic link or not a regular file`);

export const unreadable = (subject: string, cause: unknown) => {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return new Error(`${subject} could not be read${typeof code === "string" ? ` (${code})` : ""}`);
};

const rejected = (subject: string, reason: string) => new Error(`${subject} could not be read (${reason})`);

/** Read at most `max + 1` bytes from `fd`, retrying on EINTR, so a file that grows after fstat still cannot read unbounded bytes. */
function readBounded(fd: number, size: number, max: number, subject: string): Buffer {
  if (size > max) throw rejected(subject, `larger than ${max} bytes`);
  const buffer = Buffer.alloc(size + 1);
  let count = 0;
  while (count < buffer.length) {
    let n: number;
    try {
      n = fs.readSync(fd, buffer, count, buffer.length - count, count);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EINTR") continue;
      throw unreadable(subject, cause);
    }
    if (n === 0) break;
    count += n;
  }
  if (count > max) throw rejected(subject, `larger than ${max} bytes`);
  if (count !== size) throw rejected(subject, "changed while being read");
  return buffer.subarray(0, count);
}

/**
 * Read `full` as strict UTF-8 text. `before` is the caller's lstat of the same path; the opened
 * descriptor must be a regular file with the same device and inode, so a swap between the check and
 * the open fails closed. `maxBytes` must be a positive safe integer.
 */
export function readRegularTextFile(full: string, before: fs.Stats | undefined, maxBytes: number, subject: string): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive safe integer");
  if (!before || !before.isFile()) throw notRegularFile(subject);
  let fd: number;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ELOOP") throw notRegularFile(subject);
    throw unreadable(subject, cause);
  }
  let bytes: Buffer;
  try {
    let opened: fs.Stats;
    try {
      opened = fs.fstatSync(fd);
    } catch (cause) {
      throw unreadable(subject, cause);
    }
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw notRegularFile(subject);
    bytes = readBounded(fd, opened.size, maxBytes, subject);
  } finally {
    fs.closeSync(fd);
  }
  if (bytes.includes(0)) throw rejected(subject, "contains a NUL byte");
  try {
    return decoder.decode(bytes);
  } catch (cause) {
    throw new Error(`${subject} is not valid UTF-8`, { cause });
  }
}

/**
 * The per-file cap for a workflow recipe in `.pi/workflows`: far above any shipped recipe (the
 * largest is under 32 KiB) and equal to the pinned-source per-file limit.
 */
export const WORKFLOW_FILE_MAX_BYTES = 512 * 1024;

/**
 * Read `.pi/workflows/<workflow>.yaml` under `projectDir`. The workflow name must be one plain path
 * component; `.pi`, `.pi/workflows` and the recipe itself must not be symbolic links (the same rule
 * the app's workflow customizer applies), the recipe must be a regular file, and it is read through
 * the bounded reader above. Errors name only the workspace-relative recipe path.
 */
export function readWorkflowFile(projectDir: string, workflow: string, maxBytes = WORKFLOW_FILE_MAX_BYTES): string {
  if (!workflow || workflow === "." || workflow === ".." || /[/\\\0]/.test(workflow) || workflow.length > 255) {
    throw new Error("Workflow name is not a plain file name");
  }
  const subject = `Workflow file '.pi/workflows/${workflow}.yaml'`;
  const lstat = (full: string) => {
    try {
      return fs.lstatSync(full, { throwIfNoEntry: false });
    } catch (cause) {
      throw unreadable(subject, cause);
    }
  };
  let at = path.resolve(projectDir);
  for (const part of [".pi", "workflows"]) {
    at = path.join(at, part);
    const stat = lstat(at);
    if (!stat) throw new Error(`${subject} was not found`);
    if (!stat.isDirectory()) throw new Error(`${subject} is not inside a regular .pi/workflows folder`);
  }
  const full = path.join(at, `${workflow}.yaml`);
  const before = lstat(full);
  if (!before) throw new Error(`${subject} was not found`);
  return readRegularTextFile(full, before, maxBytes, subject);
}
