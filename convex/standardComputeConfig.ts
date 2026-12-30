type StandardComputeProcess = {
  env?: { STANDARD_COMPUTE_API_KEY?: string };
};

declare const process: StandardComputeProcess | undefined;

/** The one approved model. The saved prices are this model's posted rates. */
export const STANDARD_COMPUTE_MODEL_ID = "anthropic/claude-haiku-5-5";

export type StandardComputeConfig = { apiKey: string; modelId: string };

/**
 * Read the key at call time, inside the wake's drive action only (WK-05).
 * Undefined for an absent key or one that could not be sent in a header.
 */
export const readStandardComputeConfig = ():
  | StandardComputeConfig
  | undefined => {
  const env = typeof process === "undefined" ? undefined : process.env;
  const apiKey = env?.STANDARD_COMPUTE_API_KEY?.trim();
  return apiKey !== undefined && /^[\x21-\x7e]+$/.test(apiKey)
    ? { apiKey, modelId: STANDARD_COMPUTE_MODEL_ID }
    : undefined;
};
