type PayloadModel = { provider: string; api: string; id: string } | undefined;

const isPayload = (payload: unknown): payload is Record<string, unknown> =>
  !!payload && typeof payload === "object" && !Array.isArray(payload);

const isOllamaCompletions = (model: PayloadModel) =>
  model?.provider === "ollama" && model.api === "openai-completions";

/** Ollama enables Qwen's default thinking when Pi omits reasoning_effort. */
export function ollamaThinkingPayload(
  payload: unknown,
  model: PayloadModel,
  thinking: string,
): object | undefined {
  if (thinking !== "off" || !isOllamaCompletions(model) || !/^qwen3\.[56](?::|$)/.test(model!.id) ||
      !isPayload(payload)) return;
  return { ...payload, reasoning_effort: "none" };
}

/**
 * Per-turn output ceiling for Ollama, in tokens. Ollama's OpenAI-compatible route
 * honours `max_tokens` (thinking and answer together, ending with finish_reason
 * "length") but ignores `max_completion_tokens`, the field Pi sends, so without this a
 * single turn has no limit at all. The largest completed turns seen on the legal
 * workflows (full ~20-26k-character reports with thinking) used about 21k tokens; the
 * ceiling leaves room for those and stops a turn that keeps re-deliberating.
 */
export const OLLAMA_TURN_OUTPUT_TOKENS = 32_768;

export function ollamaOutputBudgetPayload(payload: unknown, model: PayloadModel): object | undefined {
  if (!isOllamaCompletions(model) || !isPayload(payload)) return;
  const current = payload.max_tokens;
  if (typeof current === "number" && current > 0 && current <= OLLAMA_TURN_OUTPUT_TOKENS) return;
  return { ...payload, max_tokens: OLLAMA_TURN_OUTPUT_TOKENS };
}

/** Thinking, then the output ceiling; undefined when the payload is unchanged. */
export function ollamaRequestPayload(payload: unknown, model: PayloadModel, thinking: string): object | undefined {
  const thought = ollamaThinkingPayload(payload, model, thinking);
  return ollamaOutputBudgetPayload(thought ?? payload, model) ?? thought;
}
