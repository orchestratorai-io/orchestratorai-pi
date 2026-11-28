import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Source } from "./follow-up-sources.ts";
import type { RunStore } from "./store.ts";
import { inlineText } from "./require-source.ts";
import { RESULT_RECOVERY_PROMPT } from "./submission-recovery.ts";

const HEADING = "## Source excerpts (mechanically attached)";
const LEGACY_HEADING = "## Verified source passages";
const CONTEXT = "Room excerpts for context only. Claim support is identified in the report’s citations.";
const GAP = "Source gap: No verbatim excerpts could be established from the pinned diligence sources.";
const PARTIAL = "Source gap: Additional files or passages were omitted by the source scan limits.";
const MAX_FILES = 32;
const MAX_PASSAGES = 4;
const MAX_PASSAGE_LENGTH = 300;
const MAX_FILE_BYTES = 32 * 1024;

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

export function sourcePassages(sources: Source[]): string {
  const docs = sources.filter(({ document, reason }) =>
    reason !== "hidden entry or folder README" && !path.basename(document).startsWith("."));
  docs.sort((a, b) => a.document < b.document ? -1 : a.document > b.document ? 1 : 0);
  const lines: string[] = [];
  let partial = docs.length > MAX_FILES;
  for (const { document, text, sha256, state } of docs.slice(0, MAX_FILES)) {
    if (state !== "searched" || !sha256 ||
        !/^[^\r\n]{1,160}$/u.test(document) || !/\.(?:md|markdown|txt|text)$/iu.test(document) || Buffer.byteLength(text) > MAX_FILE_BYTES) {
      partial = true;
      continue;
    }
    for (const quote of quotedLines(text)) {
      if (quote.length > MAX_PASSAGE_LENGTH || lines.length >= MAX_PASSAGES) {
        partial = true;
        continue;
      }
      lines.push(`Source: ${document} (SHA-256 ${sha256})\n\n> ${quote}`);
    }
  }
  return [...(lines.length ? lines : [GAP]), ...(partial ? [PARTIAL] : [])].join("\n\n");
}

/** Rebuild excerpts from pinned bytes. The selected handoff cannot supply its own evidence. */
async function contextForMemo(file: string, store: RunStore): Promise<string> {
  const report = await inlineText(file, 64 * 1024);
  return report === undefined ? GAP : sourcePassages(store.diligenceSourcesForReport(report));
}

export function attachPassages(report: string, block: string): string {
  const lines = report.trimEnd().split(/\r?\n/);
  let inEvidence = false;
  const retained = lines.filter((line) => {
    if (/^#{1,2}\s/.test(line)) inEvidence = line === HEADING || line === LEGACY_HEADING;
    return !inEvidence;
  });
  return `${retained.join("\n").trimEnd()}\n\n${HEADING}\n\n${CONTEXT}\n\n${block}`;
}

export function registerSourcePassages(pi: ExtensionAPI, getStore: (cwd: string) => RunStore | undefined): void {
  let task: { file?: string; limit: number } | undefined;
  pi.on("session_shutdown", () => { task = undefined; });
  pi.on("before_agent_start", ({ prompt }) => {
    if (prompt === RESULT_RECOVERY_PROMPT) return;
    task = undefined;
    const diligence = /^Diligence evidence: [^\r\n]+\r?\nPreserve source passages\.\r?\n/.test(prompt);
    const memo = /^Carry source passages: ([^\r\n]+)\r?\n(Assemble|Produce) /.exec(prompt);
    if (diligence || memo) task = { file: memo?.[1], limit: memo?.[2] === "Assemble" ? 13000 : 15000 };
  });
  pi.on("tool_call", async (event, ctx) => {
    if (!task || event.toolName !== "pi_agents_submit_result" || typeof event.input.result !== "string") return;
    const { file, limit } = task;
    let block = GAP;
    try {
      // The native child session may not yet have been bound when its prompt starts.
      // Resolve provenance at submission, including any source changes during drafting.
      const store = getStore(ctx.cwd);
      const session = ctx.sessionManager.getSessionFile();
      if (store && file) block = await contextForMemo(path.resolve(ctx.cwd, file), store);
      else if (store && session) block = sourcePassages(store.diligenceSourcesForSession(session));
    } catch {
      // Legacy, unlinked and drifted records cannot establish source provenance.
    }
    const result = attachPassages(event.input.result, block);
    // Overrides run after Pi's built-in validation, so reapply the report contract.
    if (result.length > limit) {
      return { block: true, reason: "Shorten the report body to leave room for the source excerpts." };
    }
    event.input.result = result;
  });
}
