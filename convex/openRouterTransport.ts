import type { ProviderTermination, ProviderTransport } from "./modelProvider";
import { readOpenRouterConfig } from "./openRouterConfig";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

/**
 * Statuses that refuse a request before any model runs. Every other status
 * keeps the hold, including 403 and 408, which can follow some processing.
 */
const refusals = new Map([
  [400, "invalid_request"],
  [401, "authentication"],
  [402, "insufficient_credit"],
  [404, "model_unavailable"],
  [429, "rate_limited"],
]);

type ChatCompletion = {
  choices?: { message?: { content?: unknown } }[];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    completion_tokens_details?: { reasoning_tokens?: unknown } | null;
  };
} | null;

/** `completion_tokens` already includes reasoning, so a larger part is a fault. */
const readUsage = (body: ChatCompletion): unknown => {
  const usage = body?.usage;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  const inputTokens = usage?.prompt_tokens;
  const outputTokens = usage?.completion_tokens;
  // A prompt is never empty, so zero input tokens is a placeholder.
  return inputTokens === 0 ||
    typeof reasoning !== "number" ||
    typeof outputTokens !== "number" ||
    !(reasoning <= outputTokens)
    ? undefined
    : { inputTokens, outputTokens };
};

const readCompletion = (text: string): ProviderTermination => {
  let body: ChatCompletion;
  try {
    body = JSON.parse(text) as ChatCompletion;
  } catch {
    return { kind: "completed", rawOutput: undefined, usage: undefined };
  }
  return {
    kind: "completed",
    rawOutput: body?.choices?.[0]?.message?.content,
    usage: readUsage(body),
  };
};

/** One request to the one approved model. Errors are dropped, never repeated. */
export const openRouterTransport: ProviderTransport = async (
  request,
  signal,
) => {
  const config = readOpenRouterConfig();
  if (config === undefined) {
    return { kind: "rejected_before_execution", evidenceClass: "missing_key" };
  }
  try {
    const response = await fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.modelId,
        messages: [{ role: "user", content: request.prompt }],
        max_tokens: request.maxOutputTokens,
        reasoning: { effort: "none" },
        response_format: { type: "json_object" },
        // Without this OpenRouter may retry the request with another host.
        provider: { allow_fallbacks: false },
        stream: false,
      }),
      redirect: "error",
      signal,
    });
    if (response.status === 200) return readCompletion(await response.text());
    const evidenceClass = refusals.get(response.status);
    return evidenceClass === undefined
      ? { kind: "ambiguous_status", httpStatus: response.status }
      : { kind: "rejected_before_execution", evidenceClass };
  } catch {
    return { kind: "connection_lost" };
  }
};
