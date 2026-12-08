import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { CorruptRecordError, isRecord, parseStoredJson } from "./stored-json.ts";

export interface SourceAudit {
  document: string;
  state: "searched" | "unreadable" | "limit_exceeded" | "excluded";
  sha256?: string;
  reason?: string;
}
export interface Source extends SourceAudit {
  text: string;
}

interface ManifestEntry extends Omit<SourceAudit, "state"> {
  state: SourceAudit["state"] | "directory";
  canonical?: string;
  identity?: string;
}
interface SourceManifest {
  version: 1;
  roots: string[];
  entries: ManifestEntry[];
}

const KB_WORKFLOWS = new Set(["kb-query", "legal-research", "deposition-prep", "cross-exam-simulation"]);
const TEXT_FILE = /\.(?:md|markdown|txt|text|csv|tsv|json|yaml|yml)$/i;
const MAX_ENTRIES = 200;
export const PINNED_SOURCE_MAX_FILE_BYTES = 512 * 1024;
export const PINNED_SOURCE_MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function sourceRoots(input: { workflow: string; sourceDocument?: string; params: Record<string, string> }): string[] {
  const { workflow, params, sourceDocument } = input;
  const roots = [params.target || (sourceDocument && path.isAbsolute(sourceDocument) ? sourceDocument : undefined)];
  if (KB_WORKFLOWS.has(workflow)) roots.push(params.knowledge_dir ?? "matters");
  if (workflow === "sentinel") roots.push(params.portfolio ?? "matters/portfolio.md");
  return [...new Set(roots.filter((value): value is string => !!value?.trim()))];
}

function identity(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

class SourceDrift extends Error {
  constructor() {
    super("The pinned matter sources changed. Start a new run with the current matter documents.");
  }
}

function capture(project: string, roots: string[], expected?: SourceManifest): { manifest: SourceManifest; sources: Source[] } {
  const entries: ManifestEntry[] = [];
  const sources: Source[] = [];
  const seen = new Set<string>();
  const pinned = expected && new Map(expected.entries.map((entry) => [entry.document, entry]));
  const confirm = (document: string, metadata: Pick<ManifestEntry, "identity" | "canonical">) => {
    if (!pinned) return;
    const entry = pinned.get(document);
    if (!entry || entry.identity !== metadata.identity || entry.canonical !== metadata.canonical) throw new SourceDrift();
  };
  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  let bytes = 0;
  let capped = false;
  const add = (entry: ManifestEntry, text = "") => {
    entries.push(entry);
    if (entry.state !== "directory") {
      const { document, state, sha256, reason } = entry;
      sources.push({ document, state, sha256, reason, text });
    }
  };
  const canonical = (file: string) => fs.realpathSync.native(file);
  const broadRoots = new Set([project, homedir(), path.join(project, "matters")].map((file) => {
    try { return canonical(file); } catch { return path.resolve(file); }
  }));

  const read = (file: string, root?: string) => {
    const document = path.relative(project, file) || ".";
    if (entries.length >= MAX_ENTRIES) {
      if (!capped) add({ document, state: "limit_exceeded", reason: "entry limit" });
      capped = true;
      return;
    }
    let metadata: Pick<ManifestEntry, "canonical" | "identity"> = {};
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      metadata.identity = identity(stat);
      if (stat.isSymbolicLink()) {
        confirm(document, metadata);
        add({ document, ...metadata, state: "excluded", reason: "symbolic link" });
        return;
      }
      const resolved = canonical(file);
      metadata.canonical = resolved;
      if (seen.has(resolved)) return;
      confirm(document, metadata);
      if ((root && !resolved.startsWith(root + path.sep)) ||
          (!root && stat.isDirectory() && (broadRoots.has(resolved) || resolved === path.parse(resolved).root))) {
        add({ document, ...metadata, state: "excluded", reason: "select an individual matter folder or document" });
        return;
      }
      if (root && (path.basename(file).startsWith(".") || /^readme\.(?:md|markdown|txt)$/i.test(path.basename(file)))) {
        add({ document, ...metadata, state: "excluded", reason: "hidden entry or folder README" });
        return;
      }
      seen.add(resolved);
      if (stat.isDirectory()) {
        add({ document, ...metadata, state: "directory" });
        for (const name of fs.readdirSync(file).sort()) {
          if (capped) break;
          read(path.join(file, name), root ?? resolved);
        }
        if (canonical(file) !== resolved || identity(fs.lstatSync(file, { bigint: true })) !== metadata.identity) {
          throw new Error("Directory changed while being read");
        }
        return;
      }
      if (!stat.isFile() || !TEXT_FILE.test(file)) {
        add({ document, ...metadata, state: "excluded", reason: "unsupported file type" });
        return;
      }
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || identity(opened) !== metadata.identity) throw new Error("File changed before read");
        const max = Math.min(PINNED_SOURCE_MAX_FILE_BYTES, PINNED_SOURCE_MAX_TOTAL_BYTES - bytes);
        if (opened.size > BigInt(max)) {
          add({ document, ...metadata, state: "limit_exceeded", reason: "byte limit" });
          return;
        }
        const buffer = Buffer.alloc(Number(opened.size) + 1);
        const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
        if (count !== Number(opened.size) || identity(fs.fstatSync(fd, { bigint: true })) !== metadata.identity ||
            canonical(file) !== resolved || identity(fs.lstatSync(file, { bigint: true })) !== metadata.identity) {
          throw new Error("File changed while being read");
        }
        const content = buffer.subarray(0, count);
        const text = decoder.decode(content);
        if (!text.trim() || text.includes("\0")) throw new Error("Empty or binary document");
        bytes += content.length;
        add({ document, ...metadata, state: "searched", sha256: sha(content) }, text);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error instanceof SourceDrift) throw error;
      add({ document, ...metadata, state: "unreadable", reason: "missing, unstable or unreadable UTF-8" });
    }
  };

  for (const input of roots) read(input);
  return { manifest: { version: 1, roots, entries }, sources };
}

export function createSourceManifest(project: string, input: Parameters<typeof sourceRoots>[0]): string {
  const roots = [...new Set(sourceRoots(input).map((entry) => path.resolve(project, entry)))];
  return JSON.stringify(capture(project, roots).manifest);
}

const CORRUPT_MANIFEST = "This run's pinned source manifest is unreadable. Start a new run with the matter documents.";

/** The roots a saved manifest pins; a malformed or wrong-shape manifest pins none. */
export function pinnedSourceRoots(saved: string | null): string[] {
  if (!saved) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(saved);
  } catch {
    return [];
  }
  if (!isRecord(manifest) || manifest.version !== 1 || !Array.isArray(manifest.roots)) return [];
  return manifest.roots.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/** Decode a saved manifest, failing closed on any text or shape that capture() could not have written. */
function savedManifest(saved: string): SourceManifest {
  const manifest = parseStoredJson(saved, CORRUPT_MANIFEST);
  if (!isRecord(manifest)) throw new CorruptRecordError(CORRUPT_MANIFEST);
  if (manifest.version !== 1) throw new Error("This run uses an unsupported source manifest.");
  const { roots, entries } = manifest;
  if (!Array.isArray(roots) || !roots.every((root) => typeof root === "string" && root.length > 0) ||
      !Array.isArray(entries) || !entries.every((entry) => isRecord(entry) && typeof entry.document === "string")) {
    throw new CorruptRecordError(CORRUPT_MANIFEST);
  }
  return manifest as unknown as SourceManifest;
}

export function readPinnedSources(project: string, saved: string | null): Source[] {
  if (!saved) throw new Error("This earlier run has no pinned source manifest. Start a new run with the matter documents.");
  const manifest = savedManifest(saved);
  const current = capture(project, manifest.roots, manifest);
  if (JSON.stringify(current.manifest) !== saved) {
    throw new SourceDrift();
  }
  return current.sources;
}
