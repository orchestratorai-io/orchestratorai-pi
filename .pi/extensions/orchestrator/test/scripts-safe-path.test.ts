// scripts/safe-path.sh keeps only absolute PATH folders with no `..`
// component, CR or LF, and every shell script under scripts/ sources it before
// running any outside program. Run: npm test (from .pi/extensions/orchestrator).
//
// The live cases copy a real script into a temp project, plant programs that
// record they ran in the folder the script runs from, and put that folder on
// PATH as `.`, an empty entry, `bin`, `./bin`, a `..` entry or a CR/LF entry.
// A planted program records its name, then runs the real one, so the script
// behaves the same either way and only the marker tells the two apart. Nothing
// outside the temp folder is written, opened or quit.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../../../scripts/", import.meta.url));
const HELPER = path.join(SCRIPTS, "safe-path.sh");
const SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-scripts-path-")));
  roots.push(root);
  return root;
}

function copyExecutable(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, fs.statSync(from).mode & 0o777);
}

/** Planted programs: each appends its name to `marker`, then runs the real one. */
function plant(dir: string, names: string[], marker: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\necho ${name} >> '${marker}'\nPATH='${SYSTEM}' exec ${name} "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
}

function trapped(marker: string): string[] {
  return fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n") : [];
}

/** PATH values that put `cwd` (or a folder under it) in front of `safe`. */
function unsafePaths(cwd: string, safe: string): Array<{ name: string; value: string; dir: string; setup?: () => void }> {
  return [
    { name: "`.`", value: `.:${safe}`, dir: cwd },
    { name: "leading `:`", value: `:${safe}`, dir: cwd },
    { name: "doubled `::`", value: `/nonexistent::${safe}`, dir: cwd },
    { name: "trailing `:`", value: `${safe}:`, dir: cwd },
    { name: "`bin`", value: `bin:${safe}`, dir: path.join(cwd, "bin") },
    { name: "`./bin`", value: `./bin:${safe}`, dir: path.join(cwd, "bin") },
    {
      name: "a `..` component", value: `${cwd}/sub/../trapbin:${safe}`, dir: path.join(cwd, "trapbin"),
      setup: () => fs.mkdirSync(path.join(cwd, "sub"), { recursive: true }),
    },
    { name: "a LF", value: `${cwd}/line\nbin:${safe}`, dir: path.join(cwd, "line\nbin") },
    { name: "a CR", value: `${cwd}/line\rbin:${safe}`, dir: path.join(cwd, "line\rbin") },
  ];
}

// ------------------------------------------------------------- the helper

function filtered(shell: string, value: string | undefined, prelude = "set -eu"): { status: number | null; path: string; stderr: string } {
  // With no PATH in its environment a shell sets its own default, so the
  // unset case unsets it inside the shell.
  const env: Record<string, string> = {};
  if (value !== undefined) env.PATH = value;
  else prelude = `unset PATH; ${prelude}`;
  const r = spawnSync(shell, ["-c", `${prelude}; . "$1"; printf '%s' "$PATH"`, "sh", HELPER], { env, encoding: "utf8" });
  return { status: r.status, path: r.stdout, stderr: r.stderr };
}

const shells = ["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh"].filter((s) => fs.existsSync(s));

test("safe-path.sh keeps only absolute entries without a `..` component, CR or LF, in order, without repeats", () => {
  const cases: Array<[string | undefined, string]> = [
    ["/usr/bin:/bin", "/usr/bin:/bin"],
    [".:/usr/bin", "/usr/bin"],
    ["./bin:/usr/bin", "/usr/bin"],
    ["bin:/usr/bin", "/usr/bin"],
    [":/usr/bin", "/usr/bin"],
    ["/usr/bin:", "/usr/bin"],
    ["/usr/bin::/bin", "/usr/bin:/bin"],
    ["..:/usr/bin", "/usr/bin"],
    ["/a/../b:/usr/bin", "/usr/bin"],
    ["/a/..:/usr/bin", "/usr/bin"],
    ["/..:/usr/bin", "/usr/bin"],
    ["/opt/foo..bar/bin:/usr/bin", "/opt/foo..bar/bin:/usr/bin"],
    ["/opt/..foo/bin:/opt/foo../bin", "/opt/..foo/bin:/opt/foo../bin"],
    ["/x\nbin:/usr/bin", "/usr/bin"],
    ["/x\rbin:/usr/bin", "/usr/bin"],
    ["/usr/bin:/bin:/usr/bin", "/usr/bin:/bin"],
    ["/opt/a b/bin:/opt/*/bin", "/opt/a b/bin:/opt/*/bin"],
    ["", "/usr/bin:/bin"],
    [":", "/usr/bin:/bin"],
    [".:bin::./bin:..", "/usr/bin:/bin"],
    [undefined, "/usr/bin:/bin"],
  ];
  assert.ok(shells.length > 0);
  for (const shell of shells) {
    for (const [value, expected] of cases) {
      const r = filtered(shell, value);
      assert.equal(r.status, 0, `${shell} ${JSON.stringify(value)}: ${r.stderr}`);
      assert.equal(r.path, expected, `${shell} ${JSON.stringify(value)}`);
    }
  }
});

test("safe-path.sh works under bash's `set -euo pipefail`, exports PATH and leaves no helper names behind", () => {
  const r = spawnSync("/bin/bash", ["-c",
    'set -euo pipefail; . "$1"; env | grep "^PATH="; for n in safe_path_keep safe_path_out safe_path_rest safe_path_entry safe_path_nl safe_path_cr; do if declare -p "$n" >/dev/null 2>&1 || declare -F "$n" >/dev/null; then echo "left $n"; fi; done',
    "bash", HELPER], { env: { PATH: `.:${SYSTEM}:` }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `PATH=${SYSTEM}\n`);
});

// ------------------------------------------------ every script sources it first

function shellScripts(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(full); continue; }
      if (!entry.isFile()) continue;
      const head = fs.readFileSync(full, "utf8").slice(0, 64);
      if (full.endsWith(".sh") || /^#!.*\b(ba|da|z)?sh\b/.test(head)) out.push(full);
    }
  };
  walk(SCRIPTS);
  return out.sort();
}

test("every shell script under scripts/ sources safe-path.sh before any other command", () => {
  const scripts = shellScripts();
  const rel = scripts.map((s) => path.relative(SCRIPTS, s));
  for (const name of ["build-app.sh", "smoke-test.sh", "clickthrough/runwf.sh", "clickthrough/mkrows.sh", "clickthrough/worker.sh", "clickthrough/r"]) {
    assert.ok(rel.includes(name), `${name} should be found`);
  }
  // Sourced, not run: the helper itself, decideloop.sh, which runwf.sh and
  // reviewrun.sh source after they have filtered PATH, and pidrv-dir.sh, which
  // the clickthrough scripts source right after safe-path.sh.
  const sourcedOnly = new Set(["safe-path.sh", "clickthrough/decideloop.sh", "clickthrough/pidrv-dir.sh"]);
  for (const [i, file] of scripts.entries()) {
    if (sourcedOnly.has(rel[i])) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const at = lines.findIndex((l) => l === '. "$script_dir/safe-path.sh" || exit 1');
    assert.ok(at > 0, `${rel[i]} does not source safe-path.sh`);
    const before = lines.slice(1, at).filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
    assert.deepEqual(before.filter((l) => !/^set -[euo pipefail]+$/.test(l)), [
      'case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac',
      "script_dir=${script_dir:-/}",
    ], `${rel[i]} runs something before filtering PATH`);
  }
  for (const caller of ["clickthrough/runwf.sh", "clickthrough/reviewrun.sh"]) {
    const text = fs.readFileSync(path.join(SCRIPTS, caller), "utf8");
    assert.ok(text.indexOf("safe-path.sh") < text.indexOf("decideloop.sh"), `${caller} filters PATH before sourcing decideloop.sh`);
  }
  const link = path.join(SCRIPTS, "clickthrough", "safe-path.sh");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readlinkSync(link), "../safe-path.sh");
});

// ----------------------------------------------------------- live: build-app.sh

function buildProject() {
  const root = tempRoot();
  const proj = path.join(root, "proj");
  copyExecutable(path.join(SCRIPTS, "build-app.sh"), path.join(proj, "scripts", "build-app.sh"));
  if (fs.existsSync(HELPER)) fs.copyFileSync(HELPER, path.join(proj, "scripts", "safe-path.sh"));
  fs.mkdirSync(path.join(proj, "Resources"));
  fs.writeFileSync(path.join(proj, "Resources", "Info.plist"), "<plist>stub</plist>\n");
  // The real toolchain is not needed: a stub `swift` in an absolute folder
  // "builds" by pointing --show-bin-path at a folder holding a Pi binary.
  const safebin = path.join(root, "safebin");
  const binPath = path.join(root, "release");
  fs.mkdirSync(safebin);
  fs.mkdirSync(binPath);
  fs.writeFileSync(path.join(binPath, "Pi"), "stub binary\n");
  fs.writeFileSync(path.join(safebin, "swift"),
    `#!/bin/sh\ncase " $* " in *" --show-bin-path "*) echo '${binPath}' ;; esac\nexit 0\n`);
  fs.chmodSync(path.join(safebin, "swift"), 0o755);
  return { root, proj, safebin, marker: path.join(root, "trapped") };
}

test("build-app.sh never runs a planted dirname, swift, rm, mkdir or cp from the folder it runs in", () => {
  const names = ["dirname", "swift", "rm", "mkdir", "cp"];
  for (const shape of unsafePaths("CWD", "SAFE")) {
    const b = buildProject();
    const c = unsafePaths(b.proj, `${b.safebin}:${SYSTEM}`).find((x) => x.name === shape.name)!;
    c.setup?.();
    plant(c.dir, names, b.marker);
    const r = spawnSync("./scripts/build-app.sh", [], { cwd: b.proj, env: { PATH: c.value, HOME: b.root }, encoding: "utf8" });
    assert.deepEqual(trapped(b.marker), [], `${c.name}: a planted program ran`);
    assert.equal(r.status, 0, `${c.name}: ${r.stderr}`);
    const app = path.join(b.proj, "dist", "Pi.app");
    assert.equal(fs.readFileSync(path.join(app, "Contents", "MacOS", "Pi"), "utf8"), "stub binary\n", c.name);
    assert.equal(fs.readFileSync(path.join(app, "Contents", "Info.plist"), "utf8"), "<plist>stub</plist>\n", c.name);
    assert.ok(fs.statSync(path.join(app, "Contents", "Resources")).isDirectory(), c.name);
    assert.match(r.stdout, new RegExp(`^Built ${b.proj}/dist/Pi\\.app$`, "m"), c.name);
  }
});

test("build-app.sh still works run by bare name from scripts/, through bash, and with a stale bundle to replace", () => {
  const b = buildProject();
  const stale = path.join(b.proj, "dist", "Pi.app", "Contents", "stale");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "old");
  const r = spawnSync("/bin/bash", ["build-app.sh"], { cwd: path.join(b.proj, "scripts"), env: { PATH: `${b.safebin}:${SYSTEM}`, HOME: b.root }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(stale), false, "the old bundle is replaced");
  assert.ok(fs.existsSync(path.join(b.proj, "dist", "Pi.app", "Contents", "MacOS", "Pi")));
});

// ------------------------------------------- the interpreter: no `env bash`

// `#!/usr/bin/env bash` looks bash up through the PATH the script was started
// with, before safe-path.sh can run, so a planted `./bash` with `.` on PATH
// would be the interpreter. Every script that is run names its shell by
// absolute path.
test("every run script under scripts/ names its shell by absolute path, not through env", () => {
  const sourcedOnly = new Set(["safe-path.sh", "clickthrough/pidrv-dir.sh"]);
  for (const file of shellScripts()) {
    const rel = path.relative(SCRIPTS, file);
    if (sourcedOnly.has(rel)) continue;
    const first = fs.readFileSync(file, "utf8").split("\n", 1)[0];
    assert.match(first, /^#!\/bin\/(ba)?sh$/, `${rel}: ${first}`);
  }
});

test("build-app.sh and smoke-test.sh never run a planted ./bash as their interpreter", () => {
  // build-app.sh, with a stub swift in an absolute folder.
  {
    const b = buildProject();
    plant(b.proj, ["bash", "dirname", "swift"], b.marker);
    const r = spawnSync("./scripts/build-app.sh", [], { cwd: b.proj, env: { PATH: `.:${b.safebin}:${SYSTEM}`, HOME: b.root }, encoding: "utf8" });
    assert.deepEqual(trapped(b.marker), [], "build-app.sh: a planted program ran");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^Built ${b.proj}/dist/Pi\\.app$`, "m"));
  }
  // smoke-test.sh, stopping at its deployment-target check.
  {
    const root = tempRoot();
    const proj = path.join(root, "proj");
    copyExecutable(path.join(SCRIPTS, "smoke-test.sh"), path.join(proj, "scripts", "smoke-test.sh"));
    fs.copyFileSync(HELPER, path.join(proj, "scripts", "safe-path.sh"));
    fs.writeFileSync(path.join(proj, "Package.swift"), "platforms: [.macOS(.v99)],\n");
    fs.mkdirSync(path.join(proj, "Resources"));
    fs.writeFileSync(path.join(proj, "Resources", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>LSMinimumSystemVersion</key><string>15.0</string></dict></plist>\n');
    const marker = path.join(root, "trapped");
    plant(proj, ["bash", "dirname", "swift"], marker);
    const r = spawnSync("./scripts/smoke-test.sh", ["--skip-build"], { cwd: proj, env: { PATH: `.:${SYSTEM}`, HOME: root }, encoding: "utf8" });
    assert.deepEqual(trapped(marker), [], "smoke-test.sh: a planted program ran");
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /FAIL: Package\.swift builds for macOS 99 but Resources\/Info\.plist advertises 15\.0/);
  }
});

// ---------------------------------------------------------- live: smoke-test.sh

test("smoke-test.sh never runs a planted dirname, sw_vers, uname, sed or head, and still reports a target mismatch", () => {
  // Package.swift asks for macOS 99, so the script stops at its deployment
  // target check, before it builds, opens, or quits anything.
  for (const shape of unsafePaths("CWD", "SAFE")) {
    const root = tempRoot();
    const proj = path.join(root, "proj");
    copyExecutable(path.join(SCRIPTS, "smoke-test.sh"), path.join(proj, "scripts", "smoke-test.sh"));
    if (fs.existsSync(HELPER)) fs.copyFileSync(HELPER, path.join(proj, "scripts", "safe-path.sh"));
    fs.writeFileSync(path.join(proj, "Package.swift"), "platforms: [.macOS(.v99)],\n");
    fs.mkdirSync(path.join(proj, "Resources"));
    fs.writeFileSync(path.join(proj, "Resources", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>LSMinimumSystemVersion</key><string>15.0</string></dict></plist>\n');
    const marker = path.join(root, "trapped");
    const c = unsafePaths(proj, SYSTEM).find((x) => x.name === shape.name)!;
    c.setup?.();
    plant(c.dir, ["dirname", "sw_vers", "uname", "sed", "head", "scutil", "hostname", "pgrep", "osascript", "open"], marker);
    const r = spawnSync("./scripts/smoke-test.sh", ["--skip-build"], { cwd: proj, env: { PATH: c.value, HOME: root }, encoding: "utf8" });
    assert.deepEqual(trapped(marker), [], `${c.name}: a planted program ran`);
    assert.equal(r.status, 1, `${c.name}: ${r.stderr}`);
    assert.match(r.stderr, /FAIL: Package\.swift builds for macOS 99 but Resources\/Info\.plist advertises 15\.0/, c.name);
    assert.match(r.stdout, /== Deployment target ==/, c.name);
  }
});

// ------------------------------------------------------ live: clickthrough

function sqliteStub(root: string): string {
  const safebin = path.join(root, "safebin");
  fs.mkdirSync(safebin);
  fs.writeFileSync(path.join(safebin, "sqlite3"), "#!/bin/sh\nexit 0\n");
  fs.chmodSync(path.join(safebin, "sqlite3"), 0o755);
  return safebin;
}

test("clickthrough/mkrows.sh, in the repo and copied as the README says, never runs a planted sqlite3 or dirname", () => {
  for (const layout of ["repo", "copied"] as const) {
    for (const shape of unsafePaths("CWD", "SAFE")) {
      const root = tempRoot();
      const safebin = sqliteStub(root);
      let script: string;
      if (layout === "repo") {
        const dir = path.join(root, "proj", "scripts", "clickthrough");
        copyExecutable(path.join(SCRIPTS, "clickthrough", "mkrows.sh"), path.join(dir, "mkrows.sh"));
        if (fs.existsSync(HELPER)) {
          fs.copyFileSync(HELPER, path.join(root, "proj", "scripts", "safe-path.sh"));
          fs.symlinkSync("../safe-path.sh", path.join(dir, "safe-path.sh"));
        }
        script = path.join(dir, "mkrows.sh");
      } else {
        // README setup: `cp scripts/clickthrough/* /tmp/pidrv/`, here into a temp folder.
        const dest = path.join(root, "pidrv");
        fs.mkdirSync(dest);
        const files = fs.readdirSync(path.join(SCRIPTS, "clickthrough")).map((n) => path.join(SCRIPTS, "clickthrough", n));
        const cp = spawnSync("/bin/cp", [...files, dest], { encoding: "utf8" });
        assert.equal(cp.status, 0, cp.stderr);
        if (fs.existsSync(path.join(SCRIPTS, "clickthrough", "safe-path.sh"))) {
          assert.ok(fs.lstatSync(path.join(dest, "safe-path.sh")).isFile(), "cp copies the helper itself");
          assert.equal(fs.readFileSync(path.join(dest, "safe-path.sh"), "utf8"), fs.readFileSync(HELPER, "utf8"));
        }
        script = path.join(dest, "mkrows.sh");
      }
      const cwd = path.join(root, "work");
      fs.mkdirSync(cwd);
      const marker = path.join(root, "trapped");
      const c = unsafePaths(cwd, `${safebin}:${SYSTEM}`).find((x) => x.name === shape.name)!;
      c.setup?.();
      plant(c.dir, ["sqlite3", "dirname"], marker);
      const r = spawnSync(script, [], { cwd, env: { PATH: c.value, HOME: root }, encoding: "utf8" });
      assert.deepEqual(trapped(marker), [], `${layout} ${c.name}: a planted program ran`);
      assert.equal(r.status, 0, `${layout} ${c.name}: ${r.stderr}`);
      const rows = r.stdout.trim().split("\n");
      assert.equal(rows.length, 14, `${layout} ${c.name}: ${r.stdout}`);
      for (const row of rows) assert.match(row, /^\| `[a-z-]+` \| NOT RUN \| — \|$/);
    }
  }
});
