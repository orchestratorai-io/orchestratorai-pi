import { lstat, opendir } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inlineText } from "./require-source.ts";

const HEADING = "## Verified source passages";
const GAP = "Source gap: No verified verbatim passages were available in the bounded source set.";
const PARTIAL = "Source gap: Additional files or passages exceeded the scan limits.";
const MAX_FILES = 32;
const MAX_PASSAGES = 4;
const MAX_PASSAGE_LENGTH = 300;

export function quotedLines(text: string): string[] {
  let fence: string | undefined;
  const passages: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(```+|~~~+)/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const excerpt = /^(?:> (\S.*)|"([^"]+)"|“([^”]+)”)/.exec(line);
    if (excerpt) passages.push(excerpt[1] ?? excerpt[2] ?? excerpt[3]);
  }
  return passages;
}

async function collect(dir: string): Promise<string> {
  const lines: string[] = [];
  let partial = false;
  try {
    if (!(await lstat(dir)).isDirectory()) return GAP;
    let count = 0;
    const directory = await opendir(dir);
    for await (const entry of directory) {
      if (++count > MAX_FILES) { partial = true; break; }
      if (entry.name.startsWith(".") || /^readme\./i.test(entry.name)) continue;
      if (!entry.isFile() || !/^[^\r\n]+\.(?:md|markdown|txt|text)$/i.test(entry.name)) {
        partial = true;
        continue;
      }
      const text = await inlineText(path.join(dir, entry.name), 32 * 1024);
      if (text === undefined) { partial = true; continue; }
      for (const quote of quotedLines(text)) {
        if (quote.length > MAX_PASSAGE_LENGTH || lines.length >= MAX_PASSAGES) {
          partial = true;
          continue;
        }
        lines.push(`Source: ${entry.name}\n\n> ${quote}`);
      }
    }
  } catch {
    partial = true;
  }
  return [...(lines.length ? lines : [GAP]), ...(partial ? [PARTIAL] : [])].join("\n\n");
}

export function carriedPassages(report: string): string {
  const lines = report.split(/\r?\n/);
  const heading = lines.lastIndexOf(HEADING);
  if (heading === -1) return GAP;
  const end = lines.findIndex((line, i) => i > heading && /^#{1,2}\s/.test(line));
  const block = lines.slice(heading + 1, end === -1 ? undefined : end).join("\n").replace(/^\n+|\n+$/g, "");
  // Accept only the bounded evidence format written by the diligence step.
  const parts = block.split(/\n\n(?=Source: |Source gap: )/);
  if (parts.length > MAX_PASSAGES + 2 || parts.some((part) =>
    part !== GAP && part !== PARTIAL &&
    !/^Source: [^\r\n]{1,255}\n\n> \S[^\r\n]{0,299}$/.test(part))) return GAP;
  return block;
}

export function attachPassages(report: string, block: string): string {
  // Give the mechanically attached section sole ownership of this heading.
  const lines = report.trimEnd().split(/\r?\n/);
  let inEvidence = false;
  const retained = lines.filter((line) => {
    if (/^#{1,2}\s/.test(line)) inEvidence = line === HEADING;
    return !inEvidence;
  });
  return `${retained.join("\n").trimEnd()}\n\n${HEADING}\n\n${block}`;
}

export function registerSourcePassages(pi: ExtensionAPI): void {
  let block: string | undefined;
  let limit: number | undefined;
  pi.on("before_agent_start", async ({ prompt }, ctx) => {
    const room = /^Diligence evidence: ([^\r\n]+)\r?\nPreserve source passages\.\r?\n/.exec(prompt)?.[1];
    if (room) block = await collect(path.resolve(ctx.cwd, room));
    const memo = /^Carry source passages: ([^\r\n]+)\r?\n(Assemble|Produce) /.exec(prompt);
    if (memo) {
      const file = await inlineText(path.resolve(ctx.cwd, memo[1]), 64 * 1024);
      block = file === undefined ? GAP : carriedPassages(file);
      limit = memo[2] === "Assemble" ? 13000 : 15000;
    }
  });
  pi.on("tool_call", (event) => {
    if (!block || event.toolName !== "pi_agents_submit_result" || typeof event.input.result !== "string") return;
    const result = attachPassages(event.input.result, block);
    // Pi has already validated the args before this hook. Keep the same
    // size contract after appending the verified evidence.
    if (limit !== undefined && result.length > limit) {
      return { block: true, reason: "Shorten the memo body to leave room for the verified source passages." };
    }
    event.input.result = result;
  });
}
