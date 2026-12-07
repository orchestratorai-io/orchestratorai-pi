// The run store keeps its SQLite journal in the project's own data folder and opens
// only regular journal files, like RunStore.swift. Run: npm test (from .pi/extensions/orchestrator).
//
// A pipe at a journal path would make SQLite wait forever for a writer, so every case
// that opens the store runs it in a child process with a timeout: a regression fails
// the test instead of hanging the suite.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const STORE_URL = pathToFileURL(path.join(import.meta.dirname, "..", "store.ts")).href;
const GUARD_CHECK = path.join(import.meta.dirname, "..", "guard-check.ts");
const DATA_MESSAGE = /^The project's data folder is not a real folder/;
const JOURNAL_MESSAGE = /^A run store file in the project's data folder is not a regular file/;
const SUFFIXES = ["", "-wal", "-shm", "-journal"];

/** Opens and closes a RunStore in a child process; reports what happened. */
function openStore(project: string, entry: "RunStore" | "checkedStorePath" = "RunStore"): string {
  const script = `
    const { RunStore, checkedStorePath } = await import(process.argv[1]);
    try {
      if (process.argv[3] === "RunStore") new RunStore(process.argv[2]).close();
      else checkedStorePath(process.argv[2]);
      console.log("OPENED");
    } catch (error) {
      console.log("ERROR " + (error instanceof Error ? error.message : String(error)));
    }`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, STORE_URL, project, entry], {
    encoding: "utf8",
    timeout: 8_000,
  });
  if (child.signal) return `TIMEOUT ${child.signal}`;
  return child.stdout.trim().split("\n").at(-1) ?? "";
}

// Every fixture root (and the links, pipes and folders planted in it) is removed after each test.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-store-paths-"));
  roots.push(root);
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  return { root, project, outside, data: path.join(project, "data"), db: path.join(project, "data", "orchestrator.sqlite") };
}

function assertRefused(result: string, message: RegExp, root: string) {
  assert.match(result, /^ERROR /, result);
  const text = result.slice("ERROR ".length);
  assert.match(text, message);
  // The message names no host path: not the fixture, not a home folder.
  assert.ok(!text.includes(root) && !text.includes(fs.realpathSync(root)), text);
  assert.doesNotMatch(text, /\/(?:Users|home|private|var|tmp)\//);
}

for (const kind of ["absolute", "relative"] as const) {
  test(`a ${kind} link at data/ is refused and nothing is written through it`, () => {
    const { root, project, outside, data } = fixture();
    fs.symlinkSync(kind === "absolute" ? outside : path.join("..", "outside"), data);
    assertRefused(openStore(project), DATA_MESSAGE, root);
    assert.deepEqual(fs.readdirSync(outside), []);
    assertRefused(openStore(project, "checkedStorePath"), DATA_MESSAGE, root);
  });
}

test("a file, a pipe, a dangling link or a link loop at data/ is refused", () => {
  const cases: Array<[string, (data: string) => void]> = [
    ["file", (data) => fs.writeFileSync(data, "")],
    ["pipe", (data) => execFileSync("mkfifo", [data])],
    ["dangling link", (data) => fs.symlinkSync(path.join("..", "missing"), data)],
    ["link loop", (data) => fs.symlinkSync("data", data)],
  ];
  for (const [label, plant] of cases) {
    const { root, project, data } = fixture();
    plant(data);
    assertRefused(openStore(project), DATA_MESSAGE, root);
    assert.ok(!fs.existsSync(path.join(root, "missing")), label);
  }
});

for (const suffix of SUFFIXES) {
  const name = `orchestrator.sqlite${suffix}`;
  test(`a pipe, folder, dangling link, link loop or link to a pipe at ${name} fails closed without blocking`, () => {
    const cases: Array<[string, (file: string, root: string) => void]> = [
      ["pipe", (file) => execFileSync("mkfifo", [file])],
      ["folder", (file) => fs.mkdirSync(file)],
      ["dangling link", (file, root) => fs.symlinkSync(path.join(root, "missing"), file)],
      ["link loop", (file) => fs.symlinkSync(path.basename(file), file)],
      ["link to a pipe", (file, root) => {
        const pipe = path.join(root, "outside", "pipe");
        execFileSync("mkfifo", [pipe]);
        fs.symlinkSync(pipe, file);
      }],
    ];
    for (const [label, plant] of cases) {
      const { root, project, data, db } = fixture();
      fs.mkdirSync(data);
      plant(db + suffix, root);
      const result = openStore(project);
      assert.doesNotMatch(result, /^TIMEOUT/, `${label}: the store open blocked`);
      assertRefused(result, JOURNAL_MESSAGE, root);
      assertRefused(openStore(project, "checkedStorePath"), JOURNAL_MESSAGE, root);
    }
  });
}

test("a missing data folder (and project folder) is created as a real folder and the store opens", () => {
  const { root, project, data, db } = fixture();
  assert.equal(openStore(project), "OPENED");
  const entry = fs.lstatSync(data);
  assert.ok(entry.isDirectory() && !entry.isSymbolicLink());
  assert.ok(fs.lstatSync(db).isFile());
  assert.equal(openStore(project), "OPENED");
  assert.equal(openStore(project, "checkedStorePath"), "OPENED");

  const fresh = path.join(root, "new-project");
  assert.equal(openStore(fresh), "OPENED");
  assert.ok(fs.lstatSync(path.join(fresh, "data")).isDirectory());
});

test("checkedStorePath never creates the data folder", () => {
  const { root, project, data } = fixture();
  assertRefused(openStore(project, "checkedStorePath"), DATA_MESSAGE, root);
  assert.ok(!fs.existsSync(data));
});

for (const suffix of SUFFIXES) {
  const name = `orchestrator.sqlite${suffix}`;
  test(`a link to a regular file at ${name}, even inside data/, fails closed as in RunStore.swift`, () => {
    const { root, project, data, db } = fixture();
    fs.mkdirSync(data);
    assert.equal(openStore(project), "OPENED");
    for (const s of SUFFIXES.slice(1)) fs.rmSync(db + s, { force: true });
    const target = path.join(data, `real${suffix}`);
    fs.copyFileSync(db, target);
    if (suffix === "") fs.rmSync(db);
    fs.symlinkSync(path.basename(target), db + suffix);
    assertRefused(openStore(project), JOURNAL_MESSAGE, root);
    assertRefused(openStore(project, "checkedStorePath"), JOURNAL_MESSAGE, root);
    fs.rmSync(db + suffix);
    if (suffix === "") fs.renameSync(target, db);
    assert.equal(openStore(project), "OPENED", "the store opens again once the link is moved aside");
  });
}

/** Runs guard-check (not --dry) against a project with no catalog workflows. */
function guardCheck(project: string) {
  fs.mkdirSync(path.join(project, ".pi", "workflows"), { recursive: true });
  const child = spawnSync(process.execPath, [GUARD_CHECK, `--project=${project}`], { encoding: "utf8", timeout: 8_000 });
  assert.equal(child.signal, null, "guard-check blocked");
  return child;
}

test("guard-check on a project with no data folder (or no database) exits cleanly as no store", () => {
  const { project, data } = fixture();
  let child = guardCheck(project);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /No run store yet/);
  assert.ok(!fs.existsSync(data), "guard-check must not create data/");

  fs.mkdirSync(data);
  child = guardCheck(project);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /No run store yet/);
  assert.deepEqual(fs.readdirSync(data), []);
});

test("guard-check still fails closed on a link, file, pipe or dangling link at data/", () => {
  const cases: Array<[string, (data: string, outside: string) => void]> = [
    ["link", (data, outside) => fs.symlinkSync(outside, data)],
    ["file", (data) => fs.writeFileSync(data, "")],
    ["pipe", (data) => execFileSync("mkfifo", [data])],
    ["dangling link", (data) => fs.symlinkSync(path.join("..", "missing"), data)],
  ];
  for (const [label, plant] of cases) {
    const { root, project, outside, data } = fixture();
    plant(data, outside);
    const child = guardCheck(project);
    assert.equal(child.status, 1, `${label}: ${child.stdout}`);
    assert.doesNotMatch(child.stdout, /No run store yet/, label);
    assertRefused(`ERROR ${child.stderr.trim()}`, DATA_MESSAGE, root);
    assert.deepEqual(fs.readdirSync(outside), [], label);
  }
});

test("guard-check refuses an empty --project= instead of replaying the working folder", () => {
  const { root, project } = fixture();
  // The working folder is a project guard-check would otherwise accept and report as having no store.
  fs.mkdirSync(path.join(project, ".pi", "workflows"), { recursive: true });
  const child = spawnSync(process.execPath, [GUARD_CHECK, "--project="], { cwd: project, encoding: "utf8", timeout: 8_000 });
  assert.equal(child.signal, null, "guard-check blocked");
  assert.equal(child.status, 1, child.stdout);
  assert.doesNotMatch(child.stdout, /No run store yet/);
  assertRefused(`ERROR ${child.stderr.trim()}`, /^--project needs a folder/, root);
});

test("guard-check without --project checks this repo's catalog", () => {
  const { project } = fixture();
  const child = spawnSync(process.execPath, [GUARD_CHECK, "--dry"], { cwd: project, encoding: "utf8", timeout: 8_000 });
  assert.equal(child.signal, null, "guard-check blocked");
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /^[1-9]\d* catalog workflows declare guards\./);
});
