import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import { ollamaThinkingPayload } from "./ollama-thinking.ts";

interface ReviewModel {
  provider: string;
  id: string;
  api: string;
  baseUrl: string;
}

export interface FollowUpContext {
  model?: ReviewModel;
  signal?: AbortSignal;
  modelRegistry: {
    getApiKeyAndHeaders(model: ReviewModel): Promise<{ ok: boolean; baseUrl?: string; apiKey?: string }>;
  };
}

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "spark-vllm"]);
const ENDPOINT_ERROR = "Follow-up requires a numeric loopback URL or an explicitly approved private model endpoint.";
const MAX_RESPONSE_BYTES = 1024 * 1024;

function endpoint(raw: string): URL {
  // Use the same parsed URL for policy and transport. Disallow userinfo, query
  // strings and fragments, which can hide routing or credentials in configuration.
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) throw new Error(ENDPOINT_ERROR);
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

export function approvedEndpoint(raw: string, approved = process.env.ORCHESTRATORAI_FOLLOW_UP_ENDPOINTS ?? ""): URL {
  const url = endpoint(raw);
  const parts = isIPv4(url.hostname) ? url.hostname.split(".").map(Number) : [];
  if (url.hostname === "[::1]" || (parts.length === 4 && parts[0] === 127)) return url;
  const [a, b] = parts;
  const privateIPv4 = parts.length === 4 && (a === 10 || a === 172 && b >= 16 && b <= 31 ||
    a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127);
  if (privateIPv4 && approved.split(",").filter((item) => item.trim()).some((item) => endpoint(item.trim()).href === url.href)) {
    return url;
  }
  throw new Error(ENDPOINT_ERROR);
}

export async function resolveFollowUpModel(ctx: FollowUpContext) {
  const model = ctx.model;
  if (!model || !LOCAL_PROVIDERS.has(model.provider) || model.api !== "openai-completions") {
    throw new Error("Select an approved OpenAI-compatible local model for follow-up.");
  }
  approvedEndpoint(model.baseUrl);
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error("The local follow-up model could not be authorized.");
  const url = approvedEndpoint(auth.baseUrl ?? model.baseUrl);
  url.pathname = url.pathname.replace(/\/$/, "") + "/chat/completions";
  return { model, url, apiKey: auth.apiKey };
}

/** Direct HTTP(S) to the approved address. No environment proxy, SDK
 * re-resolution, custom routing headers, or redirect following. */
export function requestFollowUpModel(
  resolved: Awaited<ReturnType<typeof resolveFollowUpModel>>,
  instructions: string,
  input: unknown,
  signal: AbortSignal,
): Promise<string> {
  const { model, url, apiKey } = resolved;
  const payload = {
    model: model.id,
    messages: [{ role: "system", content: instructions }, { role: "user", content: JSON.stringify(input) }],
    max_tokens: 3800,
    stream: false,
  };
  const body = JSON.stringify(ollamaThinkingPayload(payload, model, "off") ?? payload);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "POST", agent: false, signal,
      ...(url.protocol === "https:" ? { rejectUnauthorized: true } : {}),
      headers: {
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
    }, (response) => {
      response.on("error", reject);
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(response.statusCode && response.statusCode >= 300 && response.statusCode < 400
          ? "The model endpoint redirected the request. Follow-up does not follow redirects."
          : "The local model rejected the follow-up request."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          reject(new Error("The follow-up model response exceeded the size limit."));
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on("end", () => {
        try {
          const responseJSON = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const answer = responseJSON.choices?.[0];
          if (answer?.finish_reason === "stop" && typeof answer.message?.content === "string") {
            resolve(answer.message.content.trim());
            return;
          }
        } catch { /* A malformed or truncated reply cannot ground a report. */ }
        reject(new Error("The model could not complete the follow-up. Retry this request."));
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}
