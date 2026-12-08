import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  DEFAULT_MATTER_RECORD, matterRecordDestination, matterRecordLaunch, writeMatterRecord,
} from "../matter-record-write.ts";

const launch = { project: "/workspace", batch: "incoming", record: "records/matter.md" };

test("record authorization comes from the active matter launch and supports the workflow default", () => {
  const piRunId = "current";
  const run = {
    workflow: "persistent-case-team", status: "running" as const,
    pi_run_id: piRunId, params_json: JSON.stringify({ target: launch.batch, matter_record: launch.record }),
  };
  assert.deepEqual(matterRecordLaunch(launch.project, piRunId, run), launch);
  assert.equal(matterRecordLaunch(launch.project, piRunId, {
    ...run, params_json: JSON.stringify({ target: launch.batch }),
  }).record, DEFAULT_MATTER_RECORD);
  for (const unavailable of [
    undefined,
    { ...run, workflow: "document-onboarding" },
    { ...run, pi_run_id: "previous" },
    { ...run, status: "stopped" as const },
    { ...run, params_json: JSON.stringify({ target: launch.batch, matter_record: "" }) },
  ]) {
    assert.throws(() => matterRecordLaunch(launch.project, piRunId, unavailable), /no active matter intake/);
  }
});

test("record destination decision protects the input directory and requires a verified regular output", () => {
  const entry = (ino: bigint, kind: "file" | "directory" | "link", nlink = 1n) => ({
    dev: 1n, ino, nlink, mode: 0o640n,
    isFile: () => kind === "file", isDirectory: () => kind === "directory",
  });
  const directories = new Map([
    ["/", entry(1n, "directory")], [launch.project, entry(2n, "directory")],
    ["/workspace/incoming", entry(3n, "directory")], ["/workspace/records", entry(4n, "directory")],
    ["/workspace/INCOMING", entry(3n, "directory")],
  ]);
  const destination = path.join(launch.project, launch.record);
  let existing = entry(5n, "file");
  const files = {
    lstat: (file: string) => file === destination ? existing : directories.get(file),
    stat(file: string) {
      const directory = directories.get(file);
      if (!directory) throw new Error("Missing directory");
      return directory;
    },
    realpath: (file: string) => file,
  };
  assert.deepEqual(matterRecordDestination(launch, files), { file: destination, mode: 0o640 });
  assert.throws(() => matterRecordDestination({ ...launch, record: "incoming/source.md" }, files), /read-only/);
  assert.throws(() => matterRecordDestination({ ...launch, record: "INCOMING/record.md" }, files), /read-only/);
  assert.throws(() => matterRecordDestination(launch, {
    ...files,
    realpath: () => "/workspace/incoming",
  }), /read-only/);
  assert.throws(() => matterRecordDestination({ ...launch, batch: "missing" }, files), /Missing directory/);
  for (const entryType of [entry(5n, "link"), entry(5n, "directory"), entry(5n, "file", 2n)]) {
    existing = entryType;
    assert.throws(() => matterRecordDestination(launch, files), /Could not verify/);
  }
});

test("authorized record creation and replacement preserve the source and unrelated files", t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "matter-record-test-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const batch = path.join(project, launch.batch);
  const source = path.join(batch, "source.md");
  const sibling = path.join(project, "other.md");
  const record = path.join(project, launch.record);
  fs.mkdirSync(batch);
  fs.writeFileSync(source, "Incoming source");
  fs.writeFileSync(sibling, "Other matter");

  writeMatterRecord({ ...launch, project }, "First record");
  assert.equal(fs.readFileSync(record, "utf8"), "First record");
  assert.equal(fs.statSync(record).mode & 0o777, 0o600);
  fs.chmodSync(record, 0o640);
  writeMatterRecord({ project, batch, record }, "Updated record");
  assert.equal(fs.readFileSync(record, "utf8"), "Updated record");
  assert.equal(fs.statSync(record).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(source, "utf8"), "Incoming source");
  assert.equal(fs.readFileSync(sibling, "utf8"), "Other matter");
  assert.deepEqual(fs.readdirSync(path.dirname(record)), ["matter.md"]);
});

test("a failed record flush preserves the previous record and can be retried", t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "matter-record-test-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, launch.batch));
  const record = path.join(project, launch.record);
  writeMatterRecord({ ...launch, project }, "Previous record");

  const flushed: number[] = [];
  const fsync = t.mock.method(fsDefault, "fsyncSync", (fd: number) => {
    flushed.push(fd);
    throw Object.assign(new Error("EIO: injected record flush failure"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());
  assert.throws(() => writeMatterRecord({ ...launch, project }, "Unflushed record"), /injected record flush failure/);
  assert.equal(flushed.length, 1);
  assert.equal(fs.readFileSync(record, "utf8"), "Previous record");
  assert.deepEqual(fs.readdirSync(path.dirname(record)), ["matter.md"]);

  fsync.mock.restore();
  syncBuiltinESMExports();
  writeMatterRecord({ ...launch, project }, "Retried record");
  assert.equal(fs.readFileSync(record, "utf8"), "Retried record");
  assert.deepEqual(fs.readdirSync(path.dirname(record)), ["matter.md"]);
});

const FOLDER_MESSAGE = /^A folder on the matter record path is not a real folder/;

function assertSanitized(error: unknown, root: string) {
  const text = error instanceof Error ? error.message : String(error);
  assert.match(text, FOLDER_MESSAGE);
  // The message names no host path: not the fixture, not a home folder.
  assert.ok(!text.includes(root) && !text.includes(fs.realpathSync(root)), text);
  assert.doesNotMatch(text, /\/(?:Users|home|private|var|tmp)\//);
  return true;
}

function linkedFixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "matter-record-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(project, launch.batch), { recursive: true });
  fs.mkdirSync(outside);
  return { root, project, outside };
}

for (const kind of ["absolute", "relative"] as const) {
  test(`${kind === "absolute" ? "an" : "a"} ${kind} link at an intermediate record folder fails closed and nothing is written through it`, t => {
    const { root, project, outside } = linkedFixture(t);
    fs.mkdirSync(path.join(project, "matters"));
    fs.symlinkSync(kind === "absolute" ? outside : path.join("..", "..", "outside"), path.join(project, "matters", "linked"));
    const record = "matters/linked/deep/matter-record.md";
    assert.throws(() => writeMatterRecord({ ...launch, project, record }, "Record"), e => assertSanitized(e, root));
    assert.deepEqual(fs.readdirSync(outside), []);

    // An existing record reached through the link is refused too, and left untouched.
    fs.writeFileSync(path.join(outside, "matter-record.md"), "Outside file");
    assert.throws(() => writeMatterRecord({ ...launch, project, record: "matters/linked/matter-record.md" }, "Record"),
      e => assertSanitized(e, root));
    assert.equal(fs.readFileSync(path.join(outside, "matter-record.md"), "utf8"), "Outside file");
    assert.deepEqual(fs.readdirSync(outside), ["matter-record.md"]);
  });
}

test("a file, a pipe or a dangling link at a record folder fails closed without creating anything", t => {
  const cases: Array<[string, (folder: string) => void]> = [
    ["file", folder => fs.writeFileSync(folder, "")],
    ["pipe", folder => execFileSync("mkfifo", [folder])],
    ["dangling link", folder => fs.symlinkSync(path.join("..", "missing"), folder)],
    ["link loop", folder => fs.symlinkSync("folder", folder)],
  ];
  for (const [label, plant] of cases) {
    const { root, project } = linkedFixture(t);
    fs.mkdirSync(path.join(project, "matters"));
    plant(path.join(project, "matters", "folder"));
    assert.throws(() => writeMatterRecord({ ...launch, project, record: "matters/folder/sub/matter.md" }, "Record"),
      e => assertSanitized(e, root), label);
    assert.ok(!fs.existsSync(path.join(project, "missing")), label);
    assert.deepEqual(fs.readdirSync(path.join(project, "matters")), ["folder"], label);
  }
});

test("missing record folders are made one at a time as real folders", t => {
  const { root, project } = linkedFixture(t);
  writeMatterRecord({ ...launch, project, record: "matters/a/b/c/matter.md" }, "Deep record");
  let folder = project;
  for (const segment of ["matters", "a", "b", "c"]) {
    folder = path.join(folder, segment);
    const entry = fs.lstatSync(folder);
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), segment);
  }
  assert.equal(fs.readFileSync(path.join(folder, "matter.md"), "utf8"), "Deep record");

  // A record the user placed outside the project is still written below the nearest existing folder.
  const elsewhere = path.join(root, "elsewhere", "nested", "matter.md");
  writeMatterRecord({ ...launch, project, record: elsewhere }, "Elsewhere record");
  assert.equal(fs.readFileSync(elsewhere, "utf8"), "Elsewhere record");
});

test("a link at the nearest existing folder of a record outside the project fails closed and nothing is made through it", t => {
  const { root, project, outside } = linkedFixture(t);
  fs.mkdirSync(path.join(root, "elsewhere"));
  for (const target of [outside, path.join("..", "outside")]) {
    fs.symlinkSync(target, path.join(root, "elsewhere", "linked"));
    const record = path.join(root, "elsewhere", "linked", "deep", "m.md");
    assert.throws(() => writeMatterRecord({ ...launch, project, record }, "Record"), e => assertSanitized(e, root));
    assert.deepEqual(fs.readdirSync(outside), [], target);
    // A record directly in the linked folder is refused too.
    assert.throws(() => writeMatterRecord({ ...launch, project, record: path.join(root, "elsewhere", "linked", "m.md") }, "Record"),
      e => assertSanitized(e, root));
    assert.deepEqual(fs.readdirSync(outside), [], target);
    fs.unlinkSync(path.join(root, "elsewhere", "linked"));
  }

  // The system temp folder (behind /var -> /private/var on macOS) still takes a record outside the project.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "matter-record-temp-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const record = path.join(temp, "deep", "er", "m.md");
  writeMatterRecord({ ...launch, project, record }, "Temp record");
  assert.equal(fs.readFileSync(record, "utf8"), "Temp record");
});

test("an unreadable, non-folder or looping record path fails with a message that names no host path", t => {
  const { root, project } = linkedFixture(t);
  const locked = path.join(project, "locked");
  fs.mkdirSync(path.join(locked, "sub"), { recursive: true });
  fs.writeFileSync(path.join(project, "plain"), "");
  fs.symlinkSync("loop", path.join(project, "loop"));
  for (const [code, record] of [["EACCES", "locked/sub/m.md"], ["ENOTDIR", "plain/m.md"], ["ELOOP", "loop/m.md"]]) {
    let error: unknown;
    fs.chmodSync(locked, 0o000);
    try {
      matterRecordDestination({ ...launch, project, record });
    } catch (caught) {
      error = caught;
    } finally {
      // Restore access before the fixture root is removed.
      fs.chmodSync(locked, 0o700);
    }
    const text = error instanceof Error ? error.message : String(error);
    assert.match(text, /^Could not verify the matter record destination/, code);
    assert.ok(!text.includes(root) && !text.includes(fs.realpathSync(root)), `${code}: ${text}`);
    assert.doesNotMatch(text, /\/(?:Users|home|private|var|tmp)\/|EACCES|ENOTDIR|ELOOP/, code);
  }
});
