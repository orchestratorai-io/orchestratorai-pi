import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RESULT_RECOVERY_PROMPT } from "./submission-recovery.ts";

const RESULT_TOOL = "pi_agents_submit_result";

// pi-agents 0.21 rejects a submission that carries both `result` and `error` (or
// neither) with a thrown "Submit exactly one of 'result' or 'error', then retry." and
// places no limit on how often the model may repeat it. A local model that keeps
// sending the same malformed call then spins until the workflow deadline. This guard
// answers those calls before pi-agents does: it explains the shape, allows a bounded
// number of corrections per agent run, and then stops the agent without a result.
export const MAX_SHAPE_CORRECTIONS = 2;

export type SubmissionShape = "result" | "error" | "both" | "neither";

/** Mirrors the pi-agents envelope check: exactly one own `result` or `error` key. */
export function submissionShape(input: unknown): SubmissionShape {
  if (typeof input !== "object" || input === null) return "neither";
  const hasResult = Object.hasOwn(input, "result");
  const hasError = Object.hasOwn(input, "error");
  if (hasResult && hasError) return "both";
  if (hasResult) return "result";
  return hasError ? "error" : "neither";
}

const SHAPE_HELP =
  `${RESULT_TOOL} accepts exactly one top-level key. To deliver the work, call it with only ` +
  "`result` holding the complete deliverable. To report that the assignment cannot be completed, " +
  "call it with only `error`, shaped {\"error\": {\"reason\": \"<the concrete blocker>\"}}, and no `result`.";

function problem(shape: "both" | "neither"): string {
  return shape === "both"
    ? "This call supplied both `result` and `error`."
    : "This call supplied neither `result` nor `error`.";
}

export function registerSubmissionShape(pi: ExtensionAPI): void {
  let invalid = 0;

  pi.on("session_shutdown", () => {
    invalid = 0;
  });

  pi.on("before_agent_start", ({ prompt }) => {
    // The runtime's one recovery nudge continues the same assignment.
    if (prompt === RESULT_RECOVERY_PROMPT) return;
    invalid = 0;
  });

  pi.on("tool_call", (event) => {
    if (event.toolName !== RESULT_TOOL) return;
    const shape = submissionShape(event.input);
    if (shape === "result" || shape === "error") return;
    invalid++;
    if (invalid > MAX_SHAPE_CORRECTIONS) {
      return {
        block: true,
        terminate: true,
        reason: `Submission refused (fail-closed after ${MAX_SHAPE_CORRECTIONS} corrections): ${problem(shape)} ` +
          "The agent is stopping without a result.",
      };
    }
    return {
      block: true,
      reason: `Submission rejected (shape correction ${invalid}/${MAX_SHAPE_CORRECTIONS}): ${problem(shape)} ${SHAPE_HELP} ` +
        "Do not repeat this call shape.",
    };
  });
}
