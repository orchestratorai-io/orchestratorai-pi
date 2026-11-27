import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { RunRow } from "./store.ts";

export interface SourceAudit {
  document: string;
  state: "searched" | "unreadable" | "limit_exceeded";
  sha256?: string;
}
export interface Source extends SourceAudit {
  text: string;
}

const KB_WORKFLOWS = new Set(["kb-query", "legal-research", "deposition-prep", "cross-exam-simulation"]);
const TEXT_FILE = /\.(?:md|markdown|txt|text|csv|tsv|json|yaml|yml)$/i;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;

function savedSourcePaths(run: RunRow): string[] {
  const params = { ...JSON.parse(run.flow_json ?? "null")?.params, ...JSON.parse(run.params_json) };
  const inputs = [params.target];
  // source_document is a display title for question-only workflows.
  if (!params.target && run.source_document && path.isAbsolute(run.source_document)) inputs.push(run.source_document);
  if (KB_WORKFLOWS.has(run.workflow)) inputs.push(params.knowledge_dir ?? "matters");
  if (run.workflow === "sentinel") inputs.push(params.portfolio ?? "matters/portfolio.md");
  return inputs.filter((value): value is string => typeof value === "string" && !!value.trim());
}

/** Read only the saved run input paths. A file mentioned in a topic, draft or document grants no access. */
export function followUpSources(projectDir: string, run: RunRow): Source[] {
  const sources: Source[] = [];
  const seen = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let visited = 0;
  const add = (document: string, state: Source["state"], text = "", sha256?: string) =>
    sources.push({ document, state, text, ...(sha256 ? { sha256 } : {}) });
  const display = (file: string) => path.relative(projectDir, file) || ".";

  const read = (file: string, root?: string) => {
    const document = display(file);
    if (++visited > MAX_FILES) {
      if (visited === MAX_FILES + 1) add(document, "limit_exceeded");
      return;
    }
    try {
      const stat = fs.lstatSync(file);
      const canonical = fs.realpathSync(file);
      if (root && !canonical.startsWith(root + path.sep)) {
        add(document, "unreadable");
        return;
      }
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file).sort()) {
          if (visited > MAX_FILES) break;
          if (name.startsWith(".") || /^readme\.(?:md|markdown|txt)$/i.test(name)) continue;
          read(path.join(file, name), root ?? canonical);
        }
        return;
      }
      if (!stat.isFile() || !TEXT_FILE.test(file)) {
        add(document, "unreadable");
        return;
      }
      if (seen.has(canonical)) return;
      seen.add(canonical);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) {
          add(document, "unreadable");
          return;
        }
        const max = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - bytes);
        if (opened.size > max) {
          add(document, "limit_exceeded");
          return;
        }
        // Bound the read even if another process appends during the pass.
        const buffer = Buffer.alloc(opened.size + 1);
        const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
        if (count !== opened.size || fs.fstatSync(fd).mtimeMs !== opened.mtimeMs) {
          add(document, "unreadable");
          return;
        }
        const content = buffer.subarray(0, count);
        const text = decoder.decode(content);
        if (!text.trim() || text.includes("\0")) {
          add(document, "unreadable");
          return;
        }
        bytes += content.length;
        add(document, "searched", text, createHash("sha256").update(content).digest("hex"));
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      add(document, "unreadable");
    }
  };

  for (const input of new Set(savedSourcePaths(run))) read(path.resolve(projectDir, input));
  return sources;
}
