// The installer `.pi/runtime/install` rebuilds PATH the same way as the
// launcher `.pi/runtime/pi`: only absolute, colon-, CR- and LF-free folders
// without a `..` component, then Homebrew and nvm's Node folders newest first
// by number. Run: npm test (from .pi/extensions/orchestrator).
//
// Nothing here touches the network. Each case copies the real installer into a
// temp workspace whose preflight and `pi` are small stubs, and puts a clean
// stub folder on PATH holding the real Node (as `node`) and a fake `npm`. The
// fake `npm` uses `#!/usr/bin/env node`, like the real one, and only records
// which Node ran it, its arguments and its PATH. A `node` or `npm` planted in
// the workspace writes a marker if it runs.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const INSTALLER = fileURLToPath(new URL("../../../runtime/install", import.meta.url));
const REAL_NODE = process.execPath;
const SYSTEM = "/usr/bin:/bin";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

interface Workspace {
  root: string;
  ws: string;
  installer: string;
  runtimeDir: string;
  stubBin: string;
  home: string;
  marker: string;
  log: string;
}

function workspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-install-test-"));
  roots.push(root);
  const ws = path.join(root, "ws");
  const runtimeDir = path.join(ws, ".pi", "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const installer = path.join(runtimeDir, "install");
  fs.copyFileSync(INSTALLER, installer);
  fs.chmodSync(installer, 0o755);
  const log = path.join(root, "log.jsonl");
  const record = (what: string) =>
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ what: ${JSON.stringify(what)}, execPath: process.execPath, path: process.env.PATH, argv: process.argv.slice(2) }) + '\\n');\n`;
  fs.writeFileSync(path.join(runtimeDir, "preflight.cjs"), record("preflight"));
  const pi = path.join(runtimeDir, "pi");
  fs.writeFileSync(pi, `#!/bin/sh\nprintf '%s\\n' "{\\"what\\":\\"pi\\",\\"argv\\":\\"$*\\"}" >> '${log}'\n`);
  fs.chmodSync(pi, 0o755);

  const stubBin = path.join(root, "stub-bin");
  fs.mkdirSync(stubBin);
  fs.symlinkSync(REAL_NODE, path.join(stubBin, "node"));
  const npm = path.join(stubBin, "npm");
  fs.writeFileSync(npm, `#!/usr/bin/env node\n${record("npm")}`);
  fs.chmodSync(npm, 0o755);

  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, ws, installer, runtimeDir, stubBin, home, marker: path.join(root, "trapped"), log };
}

/** A fake program that records it ran and exits 0, as a planted one would. */
function plant(dir: string, name: string, marker: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const fake = path.join(dir, name);
  fs.writeFileSync(fake, `#!/bin/sh\necho ${name} >> '${marker}'\nexit 0\n`);
  fs.chmodSync(fake, 0o755);
}

interface Entry { what: string; execPath?: string; path?: string; argv: string[] | string }

function run(w: Workspace, env: Record<string, string>, args: string[] = []) {
  const result = spawnSync(w.installer, args, { cwd: w.ws, env: { HOME: w.home, ...env }, encoding: "utf8", timeout: 30_000 });
  const entries: Entry[] = fs.existsSync(w.log)
    ? fs.readFileSync(w.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const trapped = fs.existsSync(w.marker) ? fs.readFileSync(w.marker, "utf8").trim().split("\n") : [];
  return { status: result.status, stderr: result.stderr, entries, trapped };
}

function assertSafePath(value: string | undefined): string[] {
  assert.ok(value, "the stub should report PATH");
  const entries = value.split(":");
  for (const entry of entries) {
    assert.match(entry, /^\//, `PATH entry ${JSON.stringify(entry)} must be absolute`);
    assert.ok(!entry.split("/").includes(".."), `PATH entry ${JSON.stringify(entry)} must not hold ..`);
    assert.ok(!/[\r\n]/.test(entry), `PATH entry ${JSON.stringify(entry)} must not hold CR or LF`);
  }
  assert.equal(new Set(entries).size, entries.length, "PATH entries should not repeat");
  return entries;
}

/** The three `npm ci` calls run with the real Node, then the launcher check. */
function assertCleanInstall(w: Workspace, r: ReturnType<typeof run>, extra: string[] = []): void {
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.trapped, [], "a planted program ran");
  assert.deepEqual(r.entries.map((e) => e.what), ["preflight", "npm", "npm", "npm", "pi"]);
  assert.equal(r.entries[0].execPath, REAL_NODE);
  assert.deepEqual(r.entries[0].argv, ["--node-only"]);
  const prefixes = [w.runtimeDir, path.join(w.runtimeDir, "agents"), `${w.runtimeDir}/../extensions/orchestrator`];
  for (const [i, e] of r.entries.slice(1, 4).entries()) {
    assert.equal(e.execPath, REAL_NODE, "npm's `env node` found the real Node");
    const argv = e.argv as string[];
    assert.deepEqual(argv.slice(0, 3), ["ci", "--prefix", prefixes[i]]);
    assert.ok(argv.includes("--ignore-scripts"));
    assert.deepEqual(argv.slice(argv.length - extra.length), extra);
    assert.ok(assertSafePath(e.path).includes(w.stubBin), "the clean stub folder is kept");
  }
  assert.equal(r.entries[4].argv, "--check");
}

test("a normal install runs preflight, the three `npm ci` calls and the launcher check, passing --offline", () => {
  const w = workspace();
  assertCleanInstall(w, run(w, { PATH: `${w.stubBin}:${SYSTEM}` }));
  const offline = workspace();
  assertCleanInstall(offline, run(offline, { PATH: `${offline.stubBin}:${SYSTEM}` }, ["--offline"]), ["--offline"]);

  const bad = workspace();
  const r = run(bad, { PATH: `${bad.stubBin}:${SYSTEM}` }, ["--online"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage: \.pi\/runtime\/install \[--offline\]/);
  assert.deepEqual(r.entries, []);
});

test("the installer runs through sh (dash too) and from a relative path", () => {
  for (const shell of ["/bin/sh", "/bin/dash"].filter((s) => fs.existsSync(s))) {
    const w = workspace();
    const result = spawnSync(shell, [".pi/runtime/install"], { cwd: w.ws, env: { HOME: w.home, PATH: `${w.stubBin}:${SYSTEM}` }, encoding: "utf8" });
    assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
    const lines = fs.readFileSync(w.log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Entry);
    assert.equal(fs.realpathSync(lines[1].argv[2]), fs.realpathSync(w.runtimeDir), shell);
  }
});

test("a workspace `node` or `npm` reached through `.`, an empty entry, `bin` or a `..` entry never runs", () => {
  const cases: Array<{ name: string; entry: (w: Workspace) => string; dir: (w: Workspace) => string }> = [
    { name: "`.`", entry: () => ".", dir: (w) => w.ws },
    { name: "leading `:`", entry: () => "", dir: (w) => w.ws },
    { name: "`bin`", entry: () => "bin", dir: (w) => path.join(w.ws, "bin") },
    { name: "`./bin`", entry: () => "./bin", dir: (w) => path.join(w.ws, "bin") },
    { name: "a `..` component", entry: (w) => path.join(w.ws, "sub") + "/../trapbin", dir: (w) => path.join(w.ws, "trapbin") },
    { name: "a LF", entry: (w) => path.join(w.ws, "line\nbin"), dir: (w) => path.join(w.ws, "line\nbin") },
  ];
  for (const c of cases) {
    for (const planted of [["node"], ["npm"], ["node", "npm"]]) {
      const w = workspace();
      for (const name of planted) plant(c.dir(w), name, w.marker);
      fs.mkdirSync(path.join(w.ws, "sub"), { recursive: true });
      const r = run(w, { PATH: `${c.entry(w)}:${w.stubBin}` });
      const label = `${c.name} with a planted ${planted.join(" and ")}`;
      assert.deepEqual(r.trapped, [], `${label}: a planted program ran`);
      assertCleanInstall(w, r);
    }
  }
});

test("doubled and trailing `:` add no empty entry", () => {
  for (const make of [(d: string) => `/usr/bin::${d}`, (d: string) => `${d}:`, (d: string) => `::${d}::`]) {
    const w = workspace();
    plant(w.ws, "node", w.marker);
    plant(w.ws, "npm", w.marker);
    assertCleanInstall(w, run(w, { PATH: make(w.stubBin) }));
  }
});

function nvmBins(entries: string[], home: string): string[] {
  const prefix = `${home}/.nvm/versions/node/`;
  return entries.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length));
}

test("nvm's Node folders follow PATH, newest first by number (08 and 09 too), skipping links and malformed names", () => {
  const w = workspace();
  const node = path.join(w.home, ".nvm", "versions", "node");
  for (const v of ["v9.11.2", "v22.12.0", "v22.2.0", "v22.08.0", "v22.09.1", "v1.2.3-rc", "v1.2", "va.b.c", "v1234567890.0.0"]) {
    fs.mkdirSync(path.join(node, v, "bin"), { recursive: true });
  }
  fs.mkdirSync(path.join(node, "v10.0.0"));                         // no bin folder
  fs.symlinkSync(path.join(node, "v22.12.0"), path.join(node, "v30.0.0"));
  fs.mkdirSync(path.join(node, "v31.0.0"));
  fs.symlinkSync(path.join(node, "v22.12.0", "bin"), path.join(node, "v31.0.0", "bin"));

  const r = run(w, { PATH: `${w.stubBin}:${SYSTEM}` });
  assertCleanInstall(w, r);
  const entries = assertSafePath(r.entries[1].path);
  assert.deepEqual(nvmBins(entries, w.home), ["v22.12.0/bin", "v22.09.1/bin", "v22.08.0/bin", "v22.2.0/bin", "v9.11.2/bin"]);
  assert.ok(entries.indexOf(`${node}/v22.12.0/bin`) > entries.indexOf("/bin"), "nvm folders are fallbacks after PATH");
});

test("a linked `.nvm`, `versions` or `node` folder adds no nvm folder", () => {
  for (const link of [".nvm", "versions", "node"]) {
    const w = workspace();
    const chain = [".nvm", "versions", "node"];
    fs.mkdirSync(path.join(w.root, "elsewhere", ...chain, "v22.12.0", "bin"), { recursive: true });
    const at = chain.indexOf(link);
    const parent = path.join(w.home, ...chain.slice(0, at));
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(path.join(w.root, "elsewhere", ...chain.slice(0, at + 1)), path.join(parent, link));
    const r = run(w, { PATH: `${w.stubBin}:${SYSTEM}` });
    assertCleanInstall(w, r);
    assert.deepEqual(nvmBins(assertSafePath(r.entries[1].path), w.home), [], link);
  }
});

test("a folder named with `..` inside a name, such as `foo..bar`, is kept", () => {
  const w = workspace();
  const odd = path.join(w.root, "foo..bar");
  fs.mkdirSync(odd);
  fs.symlinkSync(REAL_NODE, path.join(odd, "node"));
  fs.copyFileSync(path.join(w.stubBin, "npm"), path.join(odd, "npm"));
  fs.chmodSync(path.join(odd, "npm"), 0o755);
  const r = run(w, { PATH: `${odd}:${SYSTEM}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(assertSafePath(r.entries[1].path)[0], odd);
});
