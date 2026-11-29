/** The versioned checklist format used by the Deal Memo and Due Diligence report guards. */
export const CHECKLIST_VERSION = 1;

export type ChecklistSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export interface ChecklistItem {
  text: string;
  severity?: ChecklistSeverity;
  evidence: { value: string; line: number }[];
}

export const contextHeadings = ["Source excerpts (mechanically attached)", "Verified source passages"];
const checklistHeading = /^(?:Attorney (?:review|intake) focus|Issues requiring attorney review)\b/i;
const box = /^\s*[-*]\s+\[[ xX]\][ \t]*(.*)$/;
const severityPrefix = /^(?:SEVERITY[ \t]+)?(?:\*\*|\[)?(CRITICAL|HIGH|MEDIUM|LOW)(?:\*\*|\])?(?:[ \t]*[—–:-][ \t]*|[ \t]+(?![—–:-]))(\S.*)$/i;
const evidenceLine = /^[ \t]+Evidence:[ \t]*(.*)$/i;

export function attorneyChecklist(report: string): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  let sectionLevel: number | undefined;
  let fence: string | undefined;
  let current: ChecklistItem | undefined;
  for (const [lineNumber, line] of report.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      current = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (sectionLevel !== undefined && level <= sectionLevel) break;
      if (sectionLevel === undefined && checklistHeading.test(heading[2])) sectionLevel = level;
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
