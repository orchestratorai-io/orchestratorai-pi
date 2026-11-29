/** The versioned checklist format used by the Deal Memo and Due Diligence report guards. */
export const CHECKLIST_VERSION = 1;

export type ChecklistSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export interface ChecklistItem {
  text: string;
  severity?: ChecklistSeverity;
  evidence: { value: string; line: number }[];
}

const contextHeading = /(?:^|[^a-z0-9])(?:Source excerpts \(mechanically attached\)|Verified source passages\b)/i;
const checklistHeading = /^(?:Attorney (?:review|intake) focus|Issues requiring attorney review)\b/i;
const box = /^\s*[-*]\s+\[[ xX]\][ \t]*(.*)$/;
const severityPrefix = /^(?:SEVERITY[ \t]+)?(?:\*\*|\[)?(CRITICAL|HIGH|MEDIUM|LOW)(?:\*\*|\])?(?:[ \t]*[—–:-][ \t]*|[ \t]+(?![—–:-]))(\S.*)$/i;
const evidenceLine = /^[ \t]+Evidence:[ \t]*(.*)$/i;

/** Preserve original line indices and bytes while marking Markdown context subtrees. */
export function markdownLines(markdown: string) {
  let fence: string | undefined;
  let contextLevel: number | undefined;
  return markdown.split("\n").map(raw => {
    const line = raw.replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const fenced = !!(marker || fence);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
    }
    const heading = fenced ? null : /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    const level = heading?.[1].length;
    const title = heading?.[2] ?? "";
    if (level !== undefined) {
      if (contextLevel !== undefined && level <= contextLevel) contextLevel = undefined;
      if (contextLevel === undefined && contextHeading.test(title.replace(/[*_`]/g, ""))) contextLevel = level;
    }
    return { raw, line, level, title, fenced, inContext: contextLevel !== undefined };
  });
}

export function attorneyChecklist(lines: ReturnType<typeof markdownLines>): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  let sectionLevel: number | undefined;
  let current: ChecklistItem | undefined;
  for (const [lineNumber, { line, level, title, fenced, inContext }] of lines.entries()) {
    if (level !== undefined) {
      if (!inContext && checklistHeading.test(title)) sectionLevel = level;
      else if (sectionLevel !== undefined && level <= sectionLevel) break;
      current = undefined;
      continue;
    }
    if (inContext || fenced) {
      current = undefined;
      continue;
    }
    if (sectionLevel === undefined) continue;
    const item = box.exec(line);
    if (item) {
      const value = item[1].trim();
      const prefix = severityPrefix.exec(value);
      current = {
        text: prefix?.[2] ?? value,
        severity: prefix?.[1].toUpperCase() as ChecklistSeverity | undefined,
        evidence: [],
      };
      items.push(current);
      continue;
    }
    const evidence = evidenceLine.exec(line);
    if (current && evidence) current.evidence.push({ value: evidence[1], line: lineNumber });
    else current = undefined;
  }
  return items;
}
