type OpenRouterProcess = {
  env?: { OPENROUTER_API_KEY?: string };
};

declare const process: OpenRouterProcess | undefined;

/** The one approved model. The saved prices are this model's posted rates. */
export const OPENROUTER_MODEL_ID = "anthropic/claude-haiku-5.5";

export type OpenRouterConfig = { apiKey: string; modelId: string };

/**
 * Read the key at call time, inside the wake's drive action only (WK-05).
 * Undefined for an absent key or one that could not be sent in a header.
 */
export const readOpenRouterConfig = (): OpenRouterConfig | undefined => {
  const env = typeof process === "undefined" ? undefined : process.env;
  const apiKey = env?.OPENROUTER_API_KEY?.trim();
  return apiKey !== undefined && /^[\x21-\x7e]+$/.test(apiKey)
    ? { apiKey, modelId: OPENROUTER_MODEL_ID }
    : undefined;
};
