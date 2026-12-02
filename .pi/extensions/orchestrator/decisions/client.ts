import type { Question, SystemOneRequest, SystemOneResponse } from "./types.ts";

export interface DecisionClientOptions {
  /** e.g. http://127.0.0.1:11434. Defaults to DECISION_BASE_URL. */
  baseUrl?: string;
  /** clef or clef-flash. Defaults to DECISION_MODEL, then clef. */
  model?: string;
  /** Sent as a Bearer token when set (a hosted endpoint); Ollama ignores it. Defaults to DECISION_API_KEY. */
  apiKey?: string;
  /** Injected for tests; defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** Defaults to DECISION_TIMEOUT_MS, then 120 s: a cold Clef load takes tens of seconds. */
  timeoutMs?: number;
}

export class DecisionError extends Error {
  // Plain fields, not parameter properties: Node's type stripping (the case runner) rejects those.
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "DecisionError";
    this.status = status;
  }
}

export interface DecisionModel {
  name: string;
  parameterSize?: string;
}

export const DEFAULT_DECISION_MODEL = "clef";

/** Ollama wants raw base64; callers and fixtures carry data:image/... URLs. */
export function toRawBase64(image: string): string {
  return image.startsWith("data:") ? image.slice(image.indexOf(",") + 1) : image;
}

/** Client for a /v1/systemone endpoint (Ollama today). fetch-only, no Node dependencies. */
export class DecisionClient {
  readonly baseUrl: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: DecisionClientOptions = {}) {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const baseUrl = options.baseUrl ?? env.DECISION_BASE_URL;
    if (!baseUrl) throw new DecisionError("DECISION_BASE_URL is not set: point it at local Ollama, e.g. http://127.0.0.1:11434");
    const url = URL.parse(baseUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
      throw new DecisionError("DECISION_BASE_URL must be an HTTP(S) base URL without credentials, a query, or a fragment.");
    }
    this.apiKey = options.apiKey ?? (options.baseUrl === undefined ? env.DECISION_API_KEY ?? "" : "");
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" ||
      /^127\.(?:[0-9]+\.){2}[0-9]+$/.test(url.hostname);
    if (this.apiKey && url.protocol !== "https:" && !loopback) {
      throw new DecisionError("A decision service outside loopback requires HTTPS when using a bearer token.");
    }
    this.baseUrl = url.href.replace(/\/+$/, "");
    this.model = options.model || env.DECISION_MODEL || DEFAULT_DECISION_MODEL;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? (Number(env.DECISION_TIMEOUT_MS) || 120_000);
  }

  /** Ask any mix of questions about one state in a single request. */
  async ask(state: SystemOneRequest["state"], questions: Record<string, Question>, model?: string, images?: string[]): Promise<SystemOneResponse> {
    const body: SystemOneRequest = { state, model: model || this.model, questions, ...(images?.length ? { images: images.map(toRawBase64) } : {}) };
    return (await this.request("/v1/systemone", { method: "POST", body: JSON.stringify(body) })) as SystemOneResponse;
  }

  /** The decision models the endpoint has pulled (Ollama marks them with the `decision` capability). */
  async models(): Promise<DecisionModel[]> {
    const res = (await this.request("/api/tags", { method: "GET" }, 5_000)) as {
      models?: Array<{ name: string; capabilities?: string[]; details?: { parameter_size?: string } }>;
    };
    return (res.models ?? [])
      .filter((m) => m.capabilities?.includes("decision"))
      .map((m) => ({ name: m.name.replace(/:latest$/, ""), parameterSize: m.details?.parameter_size }));
  }

  private async request(path: string, init: RequestInit, timeoutMs = this.timeoutMs): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      redirect: "error",
      headers: { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new DecisionError(`Decision service returned HTTP ${res.status}.`, res.status);
    }
    try {
      return await res.json();
    } catch {
      throw new DecisionError("The decision service returned an invalid JSON response.", res.status);
    }
  }
}
