// Kept compatible with older Node so the launcher can explain the minimum.
const fs = require("node:fs");
const path = require("node:path");
const cliManifest = require("./package.json");
const agentsManifest = require("./agents/package.json");
const cliName = "@earendil-works/pi-coding-agent";
const cliVersion = cliManifest.dependencies[cliName];
const agentsVersion = agentsManifest.dependencies["pi-agents"];
const minNode = cliManifest.engines.node.slice(2);

function runtimeError(nodeVersion, cli, agents) {
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(nodeVersion);
  const floor = minNode.split(".").map(Number);
  const actual = version && version.slice(1).map(Number);
  const firstDifference = actual && actual.findIndex((part, i) => part !== floor[i]);
  if (!actual || (firstDifference !== -1 && actual[firstDifference] < floor[firstDifference])) {
    return `Node ${minNode} or newer is required; found ${nodeVersion}. Select a supported Node on PATH.`;
  }
  if (cli !== undefined && cli !== cliVersion) return `Expected Pi CLI ${cliVersion}; found ${cli}. Run .pi/runtime/install in this workspace.`;
  if (agents !== undefined && agents !== agentsVersion) return `Expected pi-agents ${agentsVersion}; found ${agents}. Run .pi/runtime/install in this workspace.`;
}

const cliEntry = path.join(__dirname, "node_modules", cliName, "dist", "bundle", "cli.js");

function hasLockedGraph(directory, pinFile) {
  try {
    const readLock = file => JSON.parse(fs.readFileSync(path.join(directory, file), "utf8")).packages;
    const pinned = readLock(pinFile);
    const installed = readLock("node_modules/.package-lock.json");
    const keys = Object.keys(pinned).filter(Boolean);
    return keys.length === Object.keys(installed).length &&
      keys.every(key => pinned[key].version === installed[key]?.version && pinned[key].integrity === installed[key]?.integrity);
  } catch {
    return false;
  }
}

function installedVersion(manifest) {
  try { return JSON.parse(fs.readFileSync(manifest, "utf8")).version ?? "unknown"; }
  catch { return "missing"; }
}

const installedCli = () => installedVersion(path.join(__dirname, "node_modules", cliName, "package.json"));
const installedAgents = () => installedVersion(path.join(__dirname, "agents", "node_modules", "pi-agents", "package.json"));

function installedRuntimeError() {
  return runtimeError(process.versions.node, installedCli(), installedAgents()) ??
    (!fs.existsSync(cliEntry) ? "The pinned CLI entry is missing. Run .pi/runtime/install in this workspace." : undefined) ??
    (!hasLockedGraph(__dirname, "npm-shrinkwrap.json") || !hasLockedGraph(path.join(__dirname, "agents"), "package-lock.json") ||
      !hasLockedGraph(path.join(__dirname, "../extensions/orchestrator"), "package-lock.json")
      ? "The installed graph differs from the pinned Pi runtime. Run .pi/runtime/install in this workspace." : undefined);
}

if (require.main === module) {
  const error = process.argv[2] === "--node-only" ? runtimeError(process.versions.node) : installedRuntimeError();
  if (error) {
    console.error("Pi runtime preflight: " + error);
    process.exitCode = 78;
  } else if (process.argv[2] === "--check") {
    console.log(`Pi ${installedCli()}; pi-agents ${installedAgents()}; Node ${process.versions.node}`);
  }
}

module.exports = { cliEntry, installedRuntimeError, runtimeError };
