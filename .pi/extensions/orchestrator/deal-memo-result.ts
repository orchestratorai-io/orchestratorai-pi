import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RESULT_TOOL = "pi_agents_submit_result";
const SECTION_LIMIT = 4200;
const HEADINGS = new Set([
  "Representations and Warranties",
  "Indemnification",
  "Disclosure Schedules",
  "Conditions Precedent",
  "Covenants",
]);

export function sectionResult(text: string, heading: string): string | undefined {
  if (text.length > SECTION_LIMIT || !HEADINGS.has(heading)) return;
  const [first, ...body] = text.split(/\r?\n/);
  if (first !== `## ${heading}` || !body.join("\n").trim()) return;
  // A complete response for one section cannot contain another peer section.
  if (body.some((line) => /^ {0,3}#{1,2}\s/.test(line))) return;
  return text;
}

/** Route a complete Markdown section through the real pi-agents result tool. */
export function registerDealMemoResult(pi: ExtensionAPI): void {
  let heading: string | undefined;
  pi.on("before_agent_start", ({ prompt }) => {
    const match = /^Section result: ([^\r\n]+)\r?\n/.exec(prompt);
    if (match) heading = match[1];
  });
  pi.on("message_end", ({ message }) => {
    if (!heading || message.role !== "assistant" || message.stopReason !== "stop" ||
        pi.getActiveTools().join() !== RESULT_TOOL || message.content.some((part) => part.type !== "text")) return;
    const result = sectionResult(message.content.map((part) => part.text).join(""), heading);
    if (result === undefined) return;
    // Pi applies this replacement before dispatching tools. Native schema validation,
    // attachment holds and the parent result-envelope check all still run.
    return { message: {
      ...message,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: `call_${randomUUID()}`, name: RESULT_TOOL, arguments: { result } }],
    } };
  });
}
