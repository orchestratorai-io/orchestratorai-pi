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

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
