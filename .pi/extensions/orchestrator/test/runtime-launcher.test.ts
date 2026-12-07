// The shell launcher `.pi/runtime/pi` keeps only absolute, colon-, CR- and
// LF-free PATH folders without a `..` component, and adds nvm's Node folders
// newest first by number, like PiEnvironment.processEnvironment in Swift.
// Run: npm test (from .pi/extensions/orchestrator).
//
// Each case copies the real launcher into a temp workspace whose preflight and
// Pi CLI are small stubs. The CLI stub prints which Node ran it and the PATH it
// was given; a fake `node` planted in the workspace writes a marker if it runs.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = fileURLToPath(new URL("../../../runtime/pi", import.meta.url));
const REAL_NODE = process.execPath;
const REAL_NODE_DIR = path.dirname(REAL_NODE);
const SYSTEM = "/usr/bin:/bin";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

interface Workspace {
  root: string;
  ws: string;
  launcher: string;
  runtimeDir: string;
  home: string;
  marker: string;
}

function workspace(subfolder = "ws"): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-launcher-test-"));
  roots.push(root);
  const ws = path.join(root, subfolder);
  const runtimeDir = path.join(ws, ".pi", "runtime");
  const cliDir = path.join(runtimeDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle");
  fs.mkdirSync(cliDir, { recursive: true });
  const launcher = path.join(runtimeDir, "pi");
  fs.copyFileSync(LAUNCHER, launcher);
  fs.chmodSync(launcher, 0o755);
  fs.writeFileSync(path.join(runtimeDir, "preflight.cjs"),
    "if (process.argv.includes('--check')) console.log(JSON.stringify({ check: true, execPath: process.execPath }));\n");
  fs.writeFileSync(path.join(cliDir, "cli.js"),
    "console.log(JSON.stringify({ execPath: process.execPath, path: process.env.PATH, argv: process.argv.slice(2) }));\n");
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, ws, launcher, runtimeDir, home, marker: path.join(root, "trapped") };
}

/** A fake `node` that records it ran and exits 0, as a planted program would. */
function plantNode(dir: string, marker: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const fake = path.join(dir, "node");
  fs.writeFileSync(fake, `#!/bin/sh\necho trapped >> '${marker}'\nexit 0\n`);
  fs.chmodSync(fake, 0o755);
}

function run(w: Workspace, env: Record<string, string>, args: string[] = ["hello"]) {
  const result = spawnSync(w.launcher, args, { cwd: w.ws, env: { HOME: w.home, ...env }, encoding: "utf8", timeout: 30_000 });
  const line = result.stdout.trim().split("\n").pop() ?? "";
  let out: { execPath?: string; path?: string; argv?: string[]; check?: boolean } = {};
  try { out = JSON.parse(line); } catch { /* the stub did not run */ }
  return { status: result.status, stderr: result.stderr, out, trapped: fs.existsSync(w.marker) };
}

function assertSafePath(value: string | undefined): string[] {
  assert.ok(value, "the CLI stub should report PATH");
  const entries = value.split(":");
  for (const entry of entries) {
    assert.match(entry, /^\//, `PATH entry ${JSON.stringify(entry)} must be absolute`);
    assert.ok(!entry.split("/").includes(".."), `PATH entry ${JSON.stringify(entry)} must not hold ..`);
    assert.ok(!/[\r\n]/.test(entry), `PATH entry ${JSON.stringify(entry)} must not hold CR or LF`);
  }
  assert.equal(new Set(entries).size, entries.length, "PATH entries should not repeat");
  return entries;
}

test("a normal launch with a clean PATH runs the real Node, passes arguments, and puts the launcher first", () => {
  const w = workspace();
  const r = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}` }, ["hello", "a b"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.execPath, REAL_NODE);
  assert.deepEqual(r.out.argv, ["hello", "a b"]);
  const entries = assertSafePath(r.out.path);
  assert.deepEqual(entries.slice(0, 4), [w.runtimeDir, REAL_NODE_DIR, "/usr/bin", "/bin"]);

  // Already first (as the app sets it): not added twice.
  const again = run(w, { PATH: `${w.runtimeDir}:${REAL_NODE_DIR}:${SYSTEM}` });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(assertSafePath(again.out.path)[0], w.runtimeDir);

  const check = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}` }, ["--check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.out.check, true);
  assert.equal(check.out.execPath, REAL_NODE);
});

test("the launcher runs through sh (dash too) and with an unset PATH", () => {
  for (const shell of ["/bin/sh", "/bin/dash"].filter((s) => fs.existsSync(s))) {
    const w = workspace();
    const result = spawnSync(shell, [w.launcher], { cwd: w.ws, env: { HOME: w.home, PATH: `${REAL_NODE_DIR}:${SYSTEM}` }, encoding: "utf8" });
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout.trim()).execPath, REAL_NODE, shell);
  }
  const w = workspace();
  const unset = spawnSync("/usr/bin/env", ["-i", `HOME=${w.home}`, "/bin/sh", "-c", 'unset PATH; exec "$0"', w.launcher],
    { cwd: w.ws, encoding: "utf8" });
  // With no PATH the launcher still starts from /usr/bin:/bin and the fallbacks; it
  // either finds a Node there or stops with the preflight message, never a shell error.
  assert.ok(unset.status === 0 || unset.status === 78, unset.stderr);
  if (unset.status === 0) assertSafePath(JSON.parse(unset.stdout.trim()).path);
});

test("a workspace `node` reached through a relative, empty, `..` or CR/LF PATH entry never runs", () => {
  const cases: Array<{ name: string; entry: (w: Workspace) => string; plant: (w: Workspace) => string }> = [
    { name: "`.`", entry: () => ".", plant: (w) => w.ws },
    { name: "leading `:`", entry: () => "", plant: (w) => w.ws },
    { name: "`bin`", entry: () => "bin", plant: (w) => path.join(w.ws, "bin") },
    { name: "`./bin`", entry: () => "./bin", plant: (w) => path.join(w.ws, "bin") },
    { name: "a `..` component", entry: (w) => path.join(w.ws, "sub") + "/../trapbin", plant: (w) => path.join(w.ws, "trapbin") },
    { name: "a trailing `..`", entry: (w) => path.join(w.ws, "trapbin", "sub") + "/..", plant: (w) => path.join(w.ws, "trapbin") },
    { name: "a LF", entry: (w) => path.join(w.ws, "line\nbin"), plant: (w) => path.join(w.ws, "line\nbin") },
    { name: "a CR", entry: (w) => path.join(w.ws, "line\rbin"), plant: (w) => path.join(w.ws, "line\rbin") },
  ];
  for (const c of cases) {
    const w = workspace();
    plantNode(c.plant(w), w.marker);
    if (c.name === "a `..` component") fs.mkdirSync(path.join(w.ws, "sub"));
    if (c.name === "a trailing `..`") fs.mkdirSync(path.join(w.ws, "trapbin", "sub"));
    const r = run(w, { PATH: `${c.entry(w)}:${REAL_NODE_DIR}:${SYSTEM}` });
    assert.equal(r.trapped, false, `${c.name}: the workspace node ran`);
    assert.equal(r.status, 0, `${c.name}: ${r.stderr}`);
    assert.equal(r.out.execPath, REAL_NODE, c.name);
    const entries = assertSafePath(r.out.path);
    assert.deepEqual(entries.slice(0, 2), [w.runtimeDir, REAL_NODE_DIR], c.name);
  }
});

test("doubled and trailing `:` add no empty entry, so the current folder is never searched", () => {
  for (const make of [
    (d: string) => `/usr/bin::/bin:${d}`,
    (d: string) => `${SYSTEM}:${d}:`,
    (d: string) => `::${d}::`,
  ]) {
    const w = workspace();
    plantNode(w.ws, w.marker);
    const r = run(w, { PATH: make(REAL_NODE_DIR) });
    assert.equal(r.trapped, false, make("<node>"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.out.execPath, REAL_NODE);
    assertSafePath(r.out.path);
  }
  // Only empty or relative entries: nothing of them is kept, and the workspace node
  // still never runs (a Homebrew or nvm Node may, or the preflight stops).
  for (const value of [":", "", ".:bin::"]) {
    const w = workspace();
    plantNode(w.ws, w.marker);
    plantNode(path.join(w.ws, "bin"), w.marker);
    const r = run(w, { PATH: value });
    assert.equal(r.trapped, false, JSON.stringify(value));
    assert.ok(r.status === 0 || r.status === 78, r.stderr);
    if (r.status === 0) assertSafePath(r.out.path);
  }
});

test("a launcher folder holding `:` is not put on PATH, so it cannot split into a relative entry", () => {
  const w = workspace("a:b");
  const r = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.execPath, REAL_NODE);
  const entries = assertSafePath(r.out.path);
  assert.equal(entries[0], REAL_NODE_DIR);
  assert.ok(!entries.some((e) => e.startsWith(w.root)), "no part of the launcher folder is on PATH");
});

function nvmBins(entries: string[], home: string): string[] {
  const prefix = `${home}/.nvm/versions/node/`;
  return entries.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length));
}

test("nvm's Node folders follow the system ones, newest first by number, skipping links and malformed names", () => {
  const w = workspace();
  const node = path.join(w.home, ".nvm", "versions", "node");
  for (const v of ["v9.11.2", "v22.12.0", "v22.2.0", "v1.2.3-rc", "v1.2.3.4", "v1.2", "va.b.c", "v1234567890.0.0", "x22.0.0", "v4.0.0:x"]) {
    fs.mkdirSync(path.join(node, v, "bin"), { recursive: true });
  }
  fs.mkdirSync(path.join(node, "v10.0.0"));                         // no bin folder
  fs.writeFileSync(path.join(node, "v11.0.0"), "");                 // a file
  fs.symlinkSync(path.join(node, "v22.12.0"), path.join(node, "v30.0.0"));
  fs.mkdirSync(path.join(node, "v31.0.0"));
  fs.symlinkSync(path.join(node, "v22.12.0", "bin"), path.join(node, "v31.0.0", "bin"));

  const r = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}` });
  assert.equal(r.status, 0, r.stderr);
  const entries = assertSafePath(r.out.path);
  assert.deepEqual(nvmBins(entries, w.home), ["v22.12.0/bin", "v22.2.0/bin", "v9.11.2/bin"]);
  assert.ok(entries.indexOf(`${node}/v22.12.0/bin`) > entries.indexOf("/bin"), "nvm folders are fallbacks after PATH");
});

test("with no Node on PATH, nvm Node folders are offered newest first (after Homebrew, as in the app)", () => {
  const w = workspace();
  const node = path.join(w.home, ".nvm", "versions", "node");
  for (const v of ["v9.11.2", "v22.12.0"]) {
    const bin = path.join(node, v, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho ${v} >> '${w.marker}.nvm'\nexec '${REAL_NODE}' "$@"\n`);
    fs.chmodSync(path.join(bin, "node"), 0o755);
  }
  const r = run(w, { PATH: SYSTEM });
  assert.equal(r.status, 0, r.stderr);
  const entries = assertSafePath(r.out.path);
  assert.deepEqual(nvmBins(entries, w.home), ["v22.12.0/bin", "v9.11.2/bin"]);
  // A Homebrew or /usr/local Node comes first when one is installed, as in the app.
  const brew = ["/opt/homebrew/bin/node", "/usr/local/bin/node"].some((p) => fs.existsSync(p));
  if (!brew) assert.deepEqual(fs.readFileSync(`${w.marker}.nvm`, "utf8").trim().split("\n"), ["v22.12.0", "v22.12.0"]);
});

test("a linked `.nvm`, `versions` or `node` folder, or a HOME holding `:`, adds no nvm folder", () => {
  for (const link of [".nvm", "versions", "node"]) {
    const w = workspace();
    const real = path.join(w.root, "elsewhere", ".nvm", "versions", "node", "v22.12.0", "bin");
    fs.mkdirSync(real, { recursive: true });
    const chain = [".nvm", "versions", "node"];
    const at = chain.indexOf(link);
    const parent = path.join(w.home, ...chain.slice(0, at));
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(path.join(w.root, "elsewhere", ...chain.slice(0, at + 1)), path.join(parent, link));
    const r = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}` });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(nvmBins(assertSafePath(r.out.path), w.home), [], link);
  }
  const w = workspace();
  const home = path.join(w.root, "h:ome");
  fs.mkdirSync(path.join(home, ".nvm", "versions", "node", "v22.12.0", "bin"), { recursive: true });
  const r = run(w, { PATH: `${REAL_NODE_DIR}:${SYSTEM}`, HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!assertSafePath(r.out.path).some((e) => e.startsWith(path.join(w.root, "h"))), "nothing under the colon HOME");
});
