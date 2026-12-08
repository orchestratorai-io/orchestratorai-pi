// No script under scripts/ writes to a fixed path in a shared temp folder.
// Run: npm test (from .pi/extensions/orchestrator).
//
// scripts/clickthrough/: the worker runs whatever lands in `in.sh` with
// Terminal's Accessibility grant, so its folder must be one nobody else could
// have created or can write to. pidrv-dir.sh sets `umask 077` and refuses a
// folder that is a symlink (also when named with a trailing slash), has a `.`
// or `..` component, is not a folder, not ours or not mode 700 exactly, and the
// worker refuses an `in.sh` that is a symlink or not a regular file of ours.
//
// scripts/smoke-test.sh: build and window-probe logs go in a fresh 0700
// `mktemp -d` folder, not at /tmp/pi-smoke-*.log.
//
// Every case runs in its own temp folder with PIDRV_DIR / TMPDIR pointed into
// it. Nothing opens an app, runs osascript or touches a real /tmp/pidrv.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL("../../../../scripts/", import.meta.url));
const CLICK = path.join(SCRIPTS, "clickthrough");
const HELPER = path.join(CLICK, "pidrv-dir.sh");
const SAFE_PATH = path.join(SCRIPTS, "safe-path.sh");
const SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin";

const roots: string[] = [];
after(() => {
  for (const root of roots) {
    // A 0700/0000 folder or a read-only one would stop rmSync; open them up first.
    spawnSync("/bin/chmod", ["-R", "u+rwx", root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-tmp-safety-")));
  roots.push(root);
  return root;
}

function mode(p: string): number {
  return fs.lstatSync(p).mode & 0o777;
}

/** Source pidrv-dir.sh under /bin/sh (and bash) with PIDRV_DIR set, then run `after`. */
function sourced(shell: string, env: Record<string, string>, afterCmd = 'echo "ok $PIDRV_DIR $(umask)"') {
  return spawnSync(shell, ["-c", `set -eu; . "$1"; ${afterCmd}`, shell, HELPER], {
    env: { PATH: SYSTEM, ...env }, encoding: "utf8",
  });
}

function ownerOnlyDir(root: string, name = "pidrv"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

// ------------------------------------------------------------- the folder guard

test("pidrv-dir.sh accepts a clean 0700 folder of ours and sets umask 077", () => {
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    const dir = ownerOnlyDir(tempRoot());
    const r = sourced(shell, { PIDRV_DIR: dir });
    assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), `ok ${dir} 0077`);
    assert.equal(r.stderr, "");
  }
});

test("pidrv-dir.sh refuses a symlinked folder, even one pointing at a clean 0700 folder", () => {
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    const root = tempRoot();
    const real = ownerOnlyDir(root, "real");
    const link = path.join(root, "pidrv");
    fs.symlinkSync(real, link);
    const r = sourced(shell, { PIDRV_DIR: link });
    assert.notEqual(r.status, 0, `${shell}: a symlinked folder was accepted`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /refusing .*: it is a symlink/);
  }
});

test("pidrv-dir.sh refuses a group- or world-accessible folder (0777, 0755, 0750, 0770, 0701)", () => {
  for (const bits of [0o777, 0o755, 0o750, 0o770, 0o701, 0o1777]) {
    const root = tempRoot();
    const dir = path.join(root, "pidrv");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, bits);
    const r = sourced("/bin/sh", { PIDRV_DIR: dir });
    assert.notEqual(r.status, 0, `mode ${bits.toString(8)} was accepted`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, new RegExp(`refusing .*: mode ${bits.toString(8)}, need 700`));
  }
});

test("pidrv-dir.sh refuses a symlinked folder named with trailing slashes (link/, link///)", () => {
  // `[ -L link/ ]` follows the link and is false, so the slashes go first.
  for (const shell of ["/bin/sh", "/bin/bash"]) {
    for (const slashes of ["/", "///"]) {
      const root = tempRoot();
      const real = ownerOnlyDir(root, "real");
      const link = path.join(root, "pidrv");
      fs.symlinkSync(real, link);
      const r = sourced(shell, { PIDRV_DIR: link + slashes });
      assert.notEqual(r.status, 0, `${shell}: ${link}${slashes} was accepted`);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /refusing .*: it is a symlink/);
    }
  }
});

test("pidrv-dir.sh drops trailing slashes from a clean folder and refuses / itself", () => {
  const dir = ownerOnlyDir(tempRoot());
  for (const slashes of ["/", "///"]) {
    const r = sourced("/bin/sh", { PIDRV_DIR: dir + slashes });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `ok ${dir} 0077`);
  }
  for (const root of ["/", "//"]) {
    const r = sourced("/bin/sh", { PIDRV_DIR: root });
    assert.notEqual(r.status, 0, `${root} was accepted`);
    assert.match(r.stderr, /refusing \/: not a folder of its own/);
  }
});

test("pidrv-dir.sh refuses a 0700 folder with the sticky, setgid or setuid bit (1700, 2700, 4700)", () => {
  for (const bits of [0o1700, 0o2700, 0o4700]) {
    const dir = ownerOnlyDir(tempRoot());
    // macOS drops setgid when the folder's group is not one of ours.
    fs.chownSync(dir, process.getuid!(), process.getgid!());
    fs.chmodSync(dir, bits);
    assert.equal(fs.lstatSync(dir).mode & 0o7777, bits, `chmod ${bits.toString(8)} did not stick`);
    const r = sourced("/bin/sh", { PIDRV_DIR: dir });
    assert.notEqual(r.status, 0, `mode ${bits.toString(8)} was accepted`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, new RegExp(`refusing .*: mode ${bits.toString(8)}, need 700`));
  }
});

test("pidrv-dir.sh refuses a . or .. component but keeps a name like foo..bar", () => {
  const root = tempRoot();
  const dir = ownerOnlyDir(root, "pidrv");
  ownerOnlyDir(root, "other");
  for (const p of [`${root}/other/../pidrv`, `${dir}/..`, `${dir}/.`, `${root}/./pidrv`]) {
    const r = sourced("/bin/sh", { PIDRV_DIR: p });
    assert.notEqual(r.status, 0, `${p} was accepted`);
    assert.match(r.stderr, /it has a \. or \.\. component/);
  }
  const dotted = ownerOnlyDir(root, "foo..bar");
  const r = sourced("/bin/sh", { PIDRV_DIR: dotted });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `ok ${dotted} 0077`);
});

test("pidrv-dir.sh refuses a missing folder, a regular file and a relative path", () => {
  const root = tempRoot();
  const file = path.join(root, "file");
  fs.writeFileSync(file, "x");
  fs.chmodSync(file, 0o700);
  for (const [dir, why] of [
    [path.join(root, "missing"), /not a folder/],
    [file, /not a folder/],
    ["pidrv", /not an absolute path/],
  ] as const) {
    const r = sourced("/bin/sh", { PIDRV_DIR: dir });
    assert.notEqual(r.status, 0, `${dir} was accepted`);
    assert.match(r.stderr, why);
  }
});

test("pidrv-dir.sh defaults to a per-user folder under TMPDIR, or /tmp when TMPDIR is unset or relative", () => {
  const uid = String(os.userInfo().uid);
  const root = tempRoot();
  const dir = ownerOnlyDir(root, `pidrv-${uid}`);
  for (const tmpdir of [root, `${root}/`, `${root}//`]) {
    const r = sourced("/bin/sh", { TMPDIR: tmpdir });
    assert.equal(r.status, 0, `${tmpdir}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), `ok ${dir} 0077`);
  }
  // Without an absolute TMPDIR the default is /tmp/pidrv-<uid>. Only print it:
  // the guard's verdict on the real folder is not this test's business.
  for (const env of [{}, { TMPDIR: "rel/tmp" }]) {
    const r = spawnSync("/bin/sh", ["-c", '. "$1" 2>/dev/null; echo "$PIDRV_DIR"', "sh", HELPER],
      { env: { PATH: SYSTEM, ...env }, encoding: "utf8" });
    assert.equal(r.stdout.trim(), `/tmp/pidrv-${uid}`);
  }
});

test("pidrv_file_ok refuses a symlinked in.sh and a folder, and accepts a regular file of ours", () => {
  const dir = ownerOnlyDir(tempRoot());
  const target = path.join(dir, "target.sh");
  fs.writeFileSync(target, "echo hi\n");
  const cases: Array<[string, () => void, boolean]> = [
    ["regular", () => fs.writeFileSync(path.join(dir, "in.sh"), "echo hi\n"), true],
    ["symlink", () => fs.symlinkSync(target, path.join(dir, "in.sh")), false],
    ["dangling symlink", () => fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "in.sh")), false],
    ["folder", () => fs.mkdirSync(path.join(dir, "in.sh")), false],
  ];
  for (const [name, make, ok] of cases) {
    fs.rmSync(path.join(dir, "in.sh"), { recursive: true, force: true });
    make();
    const r = sourced("/bin/sh", { PIDRV_DIR: dir }, 'pidrv_file_ok "$PIDRV_DIR/in.sh"');
    assert.equal(r.status === 0, ok, `${name}: ${r.stderr}`);
  }
});

// ------------------------------------------------------------- the worker step

function runJob(dir: string) {
  return sourced("/bin/sh", { PIDRV_DIR: dir }, "pidrv_run_job");
}

test("the worker runs a regular in.sh of ours and leaves owner-only out.txt, rc.txt and done", () => {
  const root = tempRoot();
  const dir = ownerOnlyDir(root);
  const marker = path.join(root, "ran");
  fs.writeFileSync(path.join(dir, "in.sh"), `echo ran > '${marker}'\necho hello\nexit 3\n`);
  const r = runJob(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(marker), "in.sh did not run");
  assert.equal(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), "hello\n");
  assert.equal(fs.readFileSync(path.join(dir, "rc.txt"), "utf8").trim(), "3");
  assert.ok(fs.existsSync(path.join(dir, "done")));
  assert.ok(!fs.existsSync(path.join(dir, "in.sh")) && !fs.existsSync(path.join(dir, "running.sh")));
  for (const f of ["out.txt", "rc.txt", "done"]) assert.equal(mode(path.join(dir, f)), 0o600, `${f} is not 0600`);
});

test("the worker never runs a symlinked in.sh: it removes the link, keeps the target and answers rc 97", () => {
  const root = tempRoot();
  const dir = ownerOnlyDir(root);
  const marker = path.join(root, "ran");
  const target = path.join(root, "planted.sh");
  fs.writeFileSync(target, `echo ran > '${marker}'\n`);
  fs.symlinkSync(target, path.join(dir, "in.sh"));
  const r = runJob(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(marker), "the symlinked in.sh ran");
  assert.equal(fs.readFileSync(target, "utf8"), `echo ran > '${marker}'\n`, "the link's target changed");
  assert.ok(!fs.existsSync(path.join(dir, "in.sh")) && !fs.lstatSync(dir).isSymbolicLink());
  let linkGone = true;
  try { fs.lstatSync(path.join(dir, "in.sh")); linkGone = false; } catch { /* removed */ }
  assert.ok(linkGone, "the symlink was left in place");
  assert.equal(fs.readFileSync(path.join(dir, "rc.txt"), "utf8").trim(), "97");
  assert.match(fs.readFileSync(path.join(dir, "out.txt"), "utf8"), /refusing .*in\.sh: it is a symlink/);
  assert.ok(fs.existsSync(path.join(dir, "done")));
});

test("the worker runs nothing once its folder has been opened up to group/other", () => {
  const root = tempRoot();
  const dir = ownerOnlyDir(root);
  const marker = path.join(root, "ran");
  // Source the helper while the folder is clean, then open it up before the job.
  fs.writeFileSync(path.join(dir, "in.sh"), `echo ran > '${marker}'\n`);
  const r = sourced("/bin/sh", { PIDRV_DIR: dir }, `chmod 777 "$PIDRV_DIR"; pidrv_run_job`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mode 777, need 700/);
  assert.ok(!fs.existsSync(marker), "in.sh ran from a world-writable folder");
});

// ------------------------------------------------------ live: copied scripts

/** README setup: `cp scripts/clickthrough/* "$PIDRV_DIR"/`, into a temp folder. */
function copiedHarness(dest: string): void {
  const files = fs.readdirSync(CLICK).map((n) => path.join(CLICK, n));
  const cp = spawnSync("/bin/cp", [...files, dest], { encoding: "utf8" });
  assert.equal(cp.status, 0, cp.stderr);
  assert.ok(fs.lstatSync(path.join(dest, "safe-path.sh")).isFile());
  assert.equal(fs.readFileSync(path.join(dest, "safe-path.sh"), "utf8"), fs.readFileSync(SAFE_PATH, "utf8"));
}

test("worker.sh and r, copied into an owner-only folder, round-trip a command through in.sh", async () => {
  const root = tempRoot();
  const dir = ownerOnlyDir(root);
  copiedHarness(dir);
  const env = { PATH: SYSTEM, PIDRV_DIR: dir, HOME: root };
  const worker = spawn(path.join(dir, "worker.sh"), [], { env, stdio: "ignore" });
  try {
    const r = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const c = spawn(path.join(dir, "r"), ["/bin/echo", "hello world"], { env: { ...env, R_TIMEOUT: "20" } });
      let stdout = "";
      c.stdout.on("data", (d) => { stdout += d; });
      c.on("close", (status) => resolve({ status, stdout }));
    });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.stdout, "hello world\n");
    assert.match(fs.readFileSync(path.join(dir, "worker.log"), "utf8"), /^pidrv worker up .* in /);
    for (const f of ["worker.log", "out.txt", "rc.txt", "done"]) assert.equal(mode(path.join(dir, f)), 0o600, `${f} is not 0600`);
  } finally {
    worker.kill("SIGTERM");
  }
});

test("worker.sh, r, d, k and t stop at once on a symlinked or world-writable folder and write nothing into it", () => {
  for (const shape of ["symlink", "0777", "0755"] as const) {
    const root = tempRoot();
    const harness = ownerOnlyDir(root, "harness");
    copiedHarness(harness);
    const real = ownerOnlyDir(root, "real");
    let dir = real;
    if (shape === "symlink") {
      dir = path.join(root, "pidrv");
      fs.symlinkSync(real, dir);
    } else {
      fs.chmodSync(real, shape === "0777" ? 0o777 : 0o755);
    }
    for (const name of ["worker.sh", "r", "d", "k", "t"]) {
      const r = spawnSync(path.join(harness, name), ["/bin/echo", "x"], {
        env: { PATH: SYSTEM, PIDRV_DIR: dir, HOME: root, R_TIMEOUT: "2" }, encoding: "utf8", timeout: 15_000,
      });
      assert.equal(r.error, undefined, `${shape} ${name}: ${r.error}`);
      assert.equal(r.status, 1, `${shape} ${name}: exit ${r.status} ${r.stdout} ${r.stderr}`);
      assert.match(r.stderr, /pidrv: refusing /, `${shape} ${name}`);
      assert.deepEqual(fs.readdirSync(real), [], `${shape} ${name} wrote into the folder`);
    }
  }
});

test("no clickthrough script or the README uses the fixed /tmp/pidrv folder any more", () => {
  for (const name of fs.readdirSync(CLICK)) {
    if (name === "pidrv-dir.sh") continue; // explains why /tmp/pidrv is refused
    const text = fs.readFileSync(path.join(CLICK, name), "utf8");
    const lines = text.split("\n").filter((l) => l.includes("/tmp/pidrv"));
    if (name === "README.md") {
      // Only the sentence explaining why a shared /tmp/pidrv is unsafe.
      assert.deepEqual(lines, ["shared, fixed folder such as `/tmp/pidrv` could be created first by another"]);
      assert.match(text, /umask 077/);
      assert.match(text, /mkdir -m 700 "\$PIDRV_DIR"/);
    } else {
      assert.deepEqual(lines, [], `${name} still uses /tmp/pidrv`);
    }
    if (/\$PIDRV_DIR/.test(text) && name !== "README.md" && name !== "pidrv-dir.sh") {
      assert.ok(text.includes('. "$script_dir/pidrv-dir.sh" || exit 1'), `${name} uses $PIDRV_DIR without the guard`);
    }
  }
});

// ------------------------------------------------------------- smoke-test.sh

test("smoke-test.sh writes no fixed /tmp path and makes its log folder with umask 077 and mktemp -d", () => {
  const text = fs.readFileSync(path.join(SCRIPTS, "smoke-test.sh"), "utf8");
  assert.ok(!text.includes("/tmp/pi-smoke-"), "smoke-test.sh still writes /tmp/pi-smoke-*");
  assert.doesNotMatch(text, />\s*\/tmp\//, "smoke-test.sh redirects into /tmp");
  assert.match(text, /log_dir="\$\(umask 077 && mktemp -d "\$\{tmp_root%\/\}\/pi-smoke\.XXXXXX"\)"/);
  const build = fs.readFileSync(path.join(SCRIPTS, "build-app.sh"), "utf8");
  assert.ok(!/\/tmp\//.test(build), "build-app.sh writes into /tmp");
});

/** A temp project in which smoke-test.sh gets as far as the build step. */
function smokeProject(buildScript: string, pkg = "platforms: [.macOS(.v11)]\n", stubs: Record<string, string> = {}) {
  const root = tempRoot();
  const proj = path.join(root, "proj");
  fs.mkdirSync(path.join(proj, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(SCRIPTS, "smoke-test.sh"), path.join(proj, "scripts", "smoke-test.sh"));
  fs.chmodSync(path.join(proj, "scripts", "smoke-test.sh"), 0o755);
  fs.copyFileSync(SAFE_PATH, path.join(proj, "scripts", "safe-path.sh"));
  fs.writeFileSync(path.join(proj, "scripts", "build-app.sh"), buildScript);
  fs.chmodSync(path.join(proj, "scripts", "build-app.sh"), 0o755);
  // Deployment target 11, which every Mac running this test satisfies.
  fs.writeFileSync(path.join(proj, "Package.swift"), pkg);
  fs.mkdirSync(path.join(proj, "Resources"));
  fs.writeFileSync(path.join(proj, "Resources", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>LSMinimumSystemVersion</key><string>11.0</string></dict></plist>\n');
  // A stub `xcrun` names a toolchain that has the SwiftUI macro plugin, so the
  // Xcode preflight passes without depending on this Mac's install.
  const tc = path.join(root, "tc");
  fs.mkdirSync(path.join(tc, "bin"), { recursive: true });
  fs.mkdirSync(path.join(tc, "lib", "swift", "host", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(tc, "lib", "swift", "host", "plugins", "libSwiftUIMacros.dylib"), "");
  const safebin = path.join(root, "safebin");
  fs.mkdirSync(safebin);
  fs.writeFileSync(path.join(safebin, "xcrun"), `#!/bin/sh\necho '${tc}/bin/swiftc'\n`);
  fs.chmodSync(path.join(safebin, "xcrun"), 0o755);
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(safebin, name), body);
    fs.chmodSync(path.join(safebin, name), 0o755);
  }
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { mode: 0o700 });
  const r = spawnSync(path.join(proj, "scripts", "smoke-test.sh"), [], {
    cwd: proj, env: { PATH: `${safebin}:${SYSTEM}`, HOME: root, TMPDIR: `${tmp}/` }, encoding: "utf8", timeout: 60_000,
  });
  return { root, tmp, r };
}

test("smoke-test.sh keeps a failed build's log in a fresh 0700 folder under TMPDIR and says where", () => {
  const { tmp, r } = smokeProject("#!/bin/sh\necho 'stub build output'\nexit 1\n");
  assert.equal(r.status, 1, r.stderr);
  const kept = fs.readdirSync(tmp);
  assert.equal(kept.length, 1, `expected one log folder, got ${kept}`);
  assert.match(kept[0], /^pi-smoke\.[A-Za-z0-9]{6}$/);
  const logDir = path.join(tmp, kept[0]);
  assert.ok(fs.lstatSync(logDir).isDirectory() && !fs.lstatSync(logDir).isSymbolicLink());
  assert.equal(mode(logDir), 0o700);
  assert.equal(fs.readFileSync(path.join(logDir, "build.log"), "utf8"), "stub build output\n");
  assert.ok(r.stderr.includes(`full log: ${logDir}/build.log`), r.stderr);
  assert.ok(r.stderr.includes(`logs kept in ${logDir}`), r.stderr);
  assert.ok(!r.stderr.includes("/tmp/pi-smoke-"), r.stderr);
});

test("smoke-test.sh keeps its 0700 log folder when a later check fails", () => {
  // The build passes but leaves no dist/Pi.app, so the bundle check fails.
  const { tmp, r } = smokeProject("#!/bin/sh\nexit 0\n");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /FAIL: .*Contents\/MacOS\/Pi is missing/);
  const kept = fs.readdirSync(tmp);
  assert.equal(kept.length, 1);
  assert.equal(mode(path.join(tmp, kept[0])), 0o700);
  assert.deepEqual(fs.readdirSync(path.join(tmp, kept[0])), ["build.log"]);
});

test("smoke-test.sh removes its log folder when it fails before writing any log", () => {
  const { tmp, r } = smokeProject("#!/bin/sh\nexit 0\n", "// no platform here\n");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /could not read the macOS platform/);
  assert.deepEqual(fs.readdirSync(tmp), [], "an empty log folder was left behind");
  assert.ok(!r.stderr.includes("logs kept"), r.stderr);
});

// Parity with pidrv-dir.sh: the log folder's mode is read with the setuid,
// setgid and sticky bits (BSD `%Mp%Lp`, GNU `%a`), so 1700 cannot pass as 700.
test("smoke-test.sh refuses a log folder whose mode is 1700, 2700 or 4700, not just 700", () => {
  const text = fs.readFileSync(path.join(SCRIPTS, "smoke-test.sh"), "utf8");
  assert.ok(!/stat -f '%Lp'/.test(text), "smoke-test.sh still reads the mode with %Lp alone");
  assert.ok(text.includes(`stat -f '%Mp%Lp' "$log_dir"`) && text.includes(`stat -c '%a' "$log_dir"`));
  let checked = 0;
  for (const special of ["1700", "2700", "4700"]) {
    // A stub mktemp makes the folder as usual, then sets a special bit on it.
    const mktemp = `#!/bin/sh\nd=$(/usr/bin/mktemp "$@") || exit 1\n/bin/chmod ${special} "$d" || exit 1\necho "$d"\n`;
    const { tmp, r } = smokeProject("#!/bin/sh\necho 'build ran'\nexit 0\n", undefined, { mktemp });
    assert.equal(r.status, 1, r.stderr);
    const made = fs.readdirSync(tmp);
    assert.equal(made.length, 1, String(made));
    const got = fs.lstatSync(path.join(tmp, made[0])).mode & 0o7777;
    // The sticky bit always sticks on a folder; setgid/setuid can be dropped by the OS.
    if (special === "1700") assert.equal(got, 0o1700);
    if (got !== parseInt(special, 8)) continue;
    checked += 1;
    assert.match(r.stderr, new RegExp(`FAIL: .*pi-smoke\\.[A-Za-z0-9]{6} is not an owner-only folder \\(mode ${special}\\)`), r.stderr);
    assert.ok(!r.stdout.includes("== Build =="), "the build ran in a folder with a special bit");
    assert.deepEqual(fs.readdirSync(path.join(tmp, made[0])), [], "something was written into the refused folder");
  }
  assert.ok(checked >= 1);
});
