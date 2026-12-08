import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inventorySourcePath } from "./diligence-boundary.ts";
import { PINNED_SOURCE_MAX_FILE_BYTES, PINNED_SOURCE_MAX_TOTAL_BYTES, type Source } from "./follow-up-sources.ts";
import type { RunStore } from "./store.ts";
import { RESULT_RECOVERY_PROMPT } from "./submission-recovery.ts";

const HEADING = "## Source excerpts (mechanically attached)";
const LEGACY_HEADING = "## Verified source passages";
const CONTEXT = "Room excerpts for context only. Claim support is identified in the report’s citations.";
const GAP = "Source gap: No verbatim excerpts could be established from the pinned diligence sources.";
const UNREADABLE = "Source gap: Some pinned documents could not be read as UTF-8.";
const PARTIAL = "Source gap: Additional files or passages were omitted by the source scan limits.";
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

export function sourcePassages(sources: Source[]): string {
  const docs = sources.filter(({ document, reason }) =>
    reason !== "hidden entry or folder README" && !path.basename(document).startsWith("."));
  const candidates = docs.filter(({ state }) => state !== "unreadable");
  candidates.sort((a, b) => a.document < b.document ? -1 : a.document > b.document ? 1 : 0);
  const lines: string[] = [];
  let scannedBytes = 0;
  let partial = candidates.length > MAX_FILES;
  for (const { document, text, sha256, state } of candidates.slice(0, MAX_FILES)) {
    if (state !== "searched" || !sha256 ||
        !/^[^\r\n]{1,160}$/u.test(document) || !/\.(?:md|markdown|txt|text)$/iu.test(document)) {
      partial = true;
      continue;
    }
    const bytes = Buffer.byteLength(text);
    if (bytes > PINNED_SOURCE_MAX_FILE_BYTES || scannedBytes + bytes > PINNED_SOURCE_MAX_TOTAL_BYTES) {
      partial = true;
      continue;
    }
    scannedBytes += bytes;
    for (const quote of quotedLines(text)) {
      if (quote.length > MAX_PASSAGE_LENGTH || lines.length >= MAX_PASSAGES) {
        partial = true;
        continue;
      }
      lines.push(`Source: ${document} (SHA-256 ${sha256})\n\n> ${quote}`);
    }
  }
  if (!lines.length) lines.push(GAP);
  if (candidates.length !== docs.length) lines.push(UNREADABLE);
  if (partial) lines.push(PARTIAL);
  return lines.join("\n\n");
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
  let diligence: RegExpExecArray | null = null;
  pi.on("session_shutdown", () => { diligence = null; });
  pi.on("before_agent_start", ({ prompt }) => {
    if (prompt === RESULT_RECOVERY_PROMPT) return;
    diligence = /^(Diligence boundary: report\r?\n)?Diligence evidence: [^\r\n]+\r?\nPreserve source passages\.\r?\n/.exec(prompt);
  });
  pi.on("tool_call", (event, ctx) => {
    if (!diligence || event.toolName !== "pi_agents_submit_result" || typeof event.input.result !== "string") return;
    let block = GAP;
    try {
      const store = getStore(ctx.cwd);
      const session = ctx.sessionManager.getSessionFile();
      if (store && session) {
        const sources = store.diligenceSourcesForSession(session);
        block = sourcePassages(diligence[1]
          ? sources.filter(source => source.state !== "searched" || inventorySourcePath(source, store.projectDir))
          : sources);
      }
    } catch {
      // Legacy, unlinked and drifted records cannot establish source provenance.
    }
    const result = attachPassages(event.input.result, block);
    if (result.length > 26000) {
      return { block: true, reason: "Shorten the report body to leave room for the source excerpts." };
    }
    event.input.result = result;
  });
}
