// Workflow-file reads for report_guard and loadDocs option bounds both fail closed.
// Run: npm test (from .pi/extensions/orchestrator).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readWorkflowFile, WORKFLOW_FILE_MAX_BYTES } from "../bounded-file.ts";
import { loadDocs } from "../guards.ts";

const EXT = path.resolve(import.meta.dirname, "..");
const REPO = path.resolve(EXT, "..", "..", "..");

/** A throwaway project with `.pi/workflows`, plus a check that a message names no host path. */
function project(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflows = path.join(dir, ".pi", "workflows");
  fs.mkdirSync(workflows, { recursive: true });
  return {
    dir,
    workflows,
    noHostPath: (text: string) =>
      !text.includes(dir) && !text.includes(os.tmpdir()) && !text.includes(fs.realpathSync(os.tmpdir())) &&
      !/\/(?:Users|private|var|tmp|home)\//.test(text),
    error: (name: string, max?: number) => {
      try {
        readWorkflowFile(dir, name, max);
      } catch (e) {
        return e as Error;
      }
      return assert.fail(`expected workflow '${name}' to be rejected`);
    },
  };
}

test("report_guard reads its workflow file through the bounded reader, not a raw readFileSync", () => {
  const index = fs.readFileSync(path.join(EXT, "index.ts"), "utf8");
  const tool = index.slice(index.indexOf('name: "report_guard"'));
  const next = tool.indexOf("pi.registerTool(");
  const body = next === -1 ? tool : tool.slice(0, next);
  assert.match(body, /readWorkflowFile\(projectDir, run\.workflow\)/);
  assert.doesNotMatch(body, /readFileSync\(/);
});

test("every tracked workflow loads through the bounded reader, well under the cap", () => {
  const files = fs.readdirSync(path.join(REPO, ".pi", "workflows")).filter((f) => f.endsWith(".yaml"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const text = readWorkflowFile(REPO, f.replace(/\.yaml$/, ""));
    assert.equal(text, fs.readFileSync(path.join(REPO, ".pi", "workflows", f), "utf8"), f);
    assert.ok(Buffer.byteLength(text) * 4 < WORKFLOW_FILE_MAX_BYTES, `${f} is far below the workflow cap`);
  }
});

test("a workflow file of exactly the cap loads; one byte over is rejected without a host path", (t) => {
  const p = project(t);
  const file = path.join(p.workflows, "big.yaml");
  fs.writeFileSync(file, "a".repeat(WORKFLOW_FILE_MAX_BYTES));
  assert.equal(readWorkflowFile(p.dir, "big").length, WORKFLOW_FILE_MAX_BYTES);
  fs.writeFileSync(file, "a".repeat(WORKFLOW_FILE_MAX_BYTES + 1));
  const error = p.error("big");
  assert.equal(error.message, `Workflow file '.pi/workflows/big.yaml' could not be read (larger than ${WORKFLOW_FILE_MAX_BYTES} bytes)`);
  assert.ok(p.noHostPath(error.message));
  fs.writeFileSync(file, "x".repeat(65));
  assert.equal(p.error("big", 64).message, "Workflow file '.pi/workflows/big.yaml' could not be read (larger than 64 bytes)");
});

test("a workflow file with a NUL byte or invalid UTF-8 is rejected without a host path", (t) => {
  const p = project(t);
  const file = path.join(p.workflows, "bad.yaml");
  fs.writeFileSync(file, Buffer.from("name: bad\0\n", "utf8"));
  assert.equal(p.error("bad").message, "Workflow file '.pi/workflows/bad.yaml' could not be read (contains a NUL byte)");
  for (const bytes of [Buffer.from([0xff, 0xfe, 0x41]), Buffer.from([0x41, 0x80, 0x42])]) {
    fs.writeFileSync(file, bytes);
    const error = p.error("bad");
    assert.equal(error.message, "Workflow file '.pi/workflows/bad.yaml' is not valid UTF-8");
    assert.ok(p.noHostPath(error.message));
  }
  fs.writeFileSync(file, "﻿name: ok\n", "utf8");
  assert.equal(readWorkflowFile(p.dir, "bad"), "﻿name: ok\n");
});

test("a linked, folder or FIFO workflow file, or a linked .pi or workflows folder, fails closed", { skip: process.platform === "win32" }, (t) => {
  const p = project(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "elsewhere.yaml"), "name: outside\n");
  fs.mkdirSync(path.join(outside, "workflows"));
  fs.writeFileSync(path.join(outside, "workflows", "real.yaml"), "name: outside\n");

  fs.symlinkSync(path.join(outside, "elsewhere.yaml"), path.join(p.workflows, "linked.yaml"));
  fs.mkdirSync(path.join(p.workflows, "folder.yaml"));
  execFileSync("mkfifo", [path.join(p.workflows, "pipe.yaml")]);
  for (const name of ["linked", "folder", "pipe"]) {
    const error = p.error(name);
    assert.equal(error.message, `Workflow file '.pi/workflows/${name}.yaml' is a symbolic link or not a regular file`);
    assert.ok(p.noHostPath(error.message));
  }

  fs.writeFileSync(path.join(p.workflows, "real.yaml"), "name: real\n");
  assert.equal(readWorkflowFile(p.dir, "real"), "name: real\n");
  fs.rmSync(p.workflows, { recursive: true });
  fs.symlinkSync(path.join(outside, "workflows"), p.workflows);
  const linkedFolder = p.error("real");
  assert.equal(linkedFolder.message, "Workflow file '.pi/workflows/real.yaml' is not inside a regular .pi/workflows folder");
  assert.ok(p.noHostPath(linkedFolder.message));

  fs.rmSync(path.join(p.dir, ".pi"), { recursive: true });
  fs.symlinkSync(outside, path.join(p.dir, ".pi"));
  assert.equal(p.error("real").message, "Workflow file '.pi/workflows/real.yaml' is not inside a regular .pi/workflows folder");
});

test("a workflow name that is not one plain file name never reaches the file system", (t) => {
  const p = project(t);
  fs.writeFileSync(path.join(p.dir, ".pi", "escape.yaml"), "name: escape\n");
  for (const name of ["", ".", "..", "../escape", "sub/x", "a\\b", "a\0b", "x".repeat(256)]) {
    assert.equal(p.error(name).message, "Workflow name is not a plain file name", JSON.stringify(name.slice(0, 20)));
  }
  const missing = p.error("absent");
  assert.equal(missing.message, "Workflow file '.pi/workflows/absent.yaml' was not found");
  assert.ok(p.noHostPath(missing.message));
});

test("loadDocs rejects maxFiles and maxBytes that are not positive safe integers, before reading", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loaddocs-bounds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "one.md"), "The parties met.");
  const bad = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2];
  for (const n of bad) {
    assert.throws(() => loadDocs(["one.md"], dir, n), (e: unknown) =>
      e instanceof RangeError && e.message === "loadDocs maxFiles must be a positive safe integer", `maxFiles=${n}`);
    assert.throws(() => loadDocs(["one.md"], dir, 200, n), (e: unknown) =>
      e instanceof RangeError && /^loadDocs maxBytes must be a positive safe integer no larger than 524288$/.test(e.message), `maxBytes=${n}`);
  }
  // A huge but safe byte cap would size the read buffer from it; it is bounded by the pinned per-file limit.
  for (const n of [Number.MAX_SAFE_INTEGER, 512 * 1024 + 1]) {
    assert.throws(() => loadDocs(["one.md"], dir, 200, n), RangeError, `maxBytes=${n}`);
  }
  // Rejected even when no path would be read.
  assert.throws(() => loadDocs([], dir, 0), RangeError);
  assert.throws(() => loadDocs([], dir, 200, Number.NaN), RangeError);

  assert.deepEqual(loadDocs(["one.md"], dir, 1, 1024 * 512), [{ name: "one.md", text: "The parties met." }]);
  assert.deepEqual(loadDocs(["one.md"], dir, Number.MAX_SAFE_INTEGER, 16), [{ name: "one.md", text: "The parties met." }]);
  assert.deepEqual(loadDocs(["one.md"], dir), [{ name: "one.md", text: "The parties met." }]);
});
