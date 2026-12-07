/**
 * Decoding of JSON columns read back from the run store.
 *
 * A stored payload that no longer parses, or parses to the wrong shape, is a
 * damaged record. It raises a CorruptRecordError whose message names only the
 * kind of record, never the stored text: V8's own SyntaxError quotes the input,
 * and a stored payload can hold matter paths or document text. The error
 * extends SyntaxError so callers that already treat malformed JSON that way keep
 * working.
 */
export class CorruptRecordError extends SyntaxError {
  constructor(message: string) {
    super(message);
    this.name = "CorruptRecordError";
  }
}

/** Parse a stored JSON column, or throw a CorruptRecordError that does not echo it. */
export function parseStoredJson(raw: string, message: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new CorruptRecordError(message);
  }
}

/** A run's saved workflow (flow_json) that no longer parses or is not a flow object. */
export const CORRUPT_FLOW = "This run's saved workflow is unreadable. Start a new run.";
/** A run's saved parameters (params_json) that no longer parse or are not an object. */
export const CORRUPT_PARAMS = "This run's saved parameters are unreadable. Start a new run.";
/** A due-diligence run's journaled analyst findings that no longer parse. */
export const CORRUPT_FINDINGS = "The saved diligence findings are unreadable. Restart the review from the analyst step.";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Parse a stored JSON column that must hold an object, or throw a CorruptRecordError that does not echo it. */
export function parseStoredObject(raw: string, message: string): Record<string, unknown> {
  const value = parseStoredJson(raw, message);
  if (!isRecord(value)) throw new CorruptRecordError(message);
  return value;
}
