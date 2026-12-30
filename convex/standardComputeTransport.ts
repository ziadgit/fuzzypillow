import type { ProviderTermination, ProviderTransport } from "./modelProvider";
import { readStandardComputeConfig } from "./standardComputeConfig";

const STANDARD_COMPUTE_CHAT_URL = "https://api.stdcmpt.com/v1/chat/completions";

/**
 * Statuses that Standard Compute documents as refused before any model runs.
 * Every other status keeps the hold, including 403 and 404.
 */
const refusals = new Map([
  [400, "invalid_request"],
  [401, "authentication"],
  [402, "insufficient_credit"],
  [429, "rate_limited"],
]);

type ChatCompletion = {
  model?: unknown;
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

const readCompletion = (
  text: string,
  modelId: string,
): ProviderTermination => {
  let body: ChatCompletion;
  try {
    body = JSON.parse(text) as ChatCompletion;
  } catch {
    return { kind: "completed", rawOutput: undefined, usage: undefined };
  }
  // Another model has another price, so its usage cannot settle this hold.
  if (body?.model !== undefined && body.model !== modelId) {
    return { kind: "ambiguous_status" };
  }
  return {
    kind: "completed",
    rawOutput: body?.choices?.[0]?.message?.content,
    usage: readUsage(body),
  };
};

/**
 * One request to the one approved model. Errors are dropped, never repeated here;
 * Standard Compute may retry on its side before it answers.
 */
export const standardComputeTransport: ProviderTransport = async (
  request,
  signal,
) => {
  const config = readStandardComputeConfig();
  if (config === undefined) {
    return { kind: "rejected_before_execution", evidenceClass: "missing_key" };
  }
  try {
    const response = await fetch(STANDARD_COMPUTE_CHAT_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: config.modelId,
        messages: [{ role: "user", content: request.prompt }],
        max_tokens: request.maxOutputTokens,
        reasoning_effort: "none",
        stream: false,
      }),
      redirect: "error",
      signal,
    });
    if (response.status === 200) {
      return readCompletion(await response.text(), config.modelId);
    }
    const evidenceClass = refusals.get(response.status);
    return evidenceClass === undefined
      ? { kind: "ambiguous_status", httpStatus: response.status }
      : { kind: "rejected_before_execution", evidenceClass };
  } catch {
    return { kind: "connection_lost" };
  }
};
