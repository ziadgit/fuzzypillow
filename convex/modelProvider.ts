import { readStandardComputeConfig } from "./standardComputeConfig";
import { standardComputeTransport } from "./standardComputeTransport";
import { wakeLimits } from "./wakeModel";

export type ProviderRequest = {
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
};

export type ProviderUsage = { inputTokens: number; outputTokens: number };

export type ProviderOutcome =
  | { kind: "ok"; rawOutput: string; usage: ProviderUsage }
  | { kind: "definitive_failure"; evidenceClass: string }
  | {
      kind: "unknown";
      stage:
        | "timeout"
        | "connection"
        | "ambiguous_status"
        | "adapter_error"
        | "missing_usage";
      /** The HTTP status behind an `ambiguous_status`, when there was one. */
      httpStatus?: number;
    };

/** The only path that may contact a model provider; call it from actions only. */
export type ModelProvider = {
  generateOnce(request: ProviderRequest): Promise<ProviderOutcome>;
  /** Whether a call could be made now. It may read the key, so actions only. */
  isCallable?(): boolean;
};

/**
 * What a vendor transport observed. Report `rejected_before_execution` only when
 * the provider proves that nothing ran or was priced.
 */
export type ProviderTermination =
  | { kind: "completed"; rawOutput: unknown; usage: unknown }
  | { kind: "rejected_before_execution"; evidenceClass: string }
  | { kind: "connection_lost" }
  | { kind: "ambiguous_status"; httpStatus?: number };

export type ProviderTransport = (
  request: ProviderRequest,
  signal: AbortSignal,
) => Promise<ProviderTermination>;

type UnknownStage = Extract<ProviderOutcome, { kind: "unknown" }>["stage"];

const unknown = (stage: UnknownStage): ProviderOutcome => ({
  kind: "unknown",
  stage,
});

// A closed shape keeps provider messages, and any secret in them, out of records.
export const isEvidenceClass = (value: string): boolean =>
  /^[a-z_]{1,64}$/.test(value);

/** Only a real status code may reach a record. */
export const isHttpStatus = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 100 &&
  value <= 599;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const classify = (termination: ProviderTermination): ProviderOutcome => {
  switch (termination?.kind) {
    case "completed": {
      const usage = termination.usage as Partial<ProviderUsage> | null;
      const inputTokens = usage?.inputTokens;
      const outputTokens = usage?.outputTokens;
      if (!isCount(inputTokens) || !isCount(outputTokens)) {
        return unknown("missing_usage");
      }
      return typeof termination.rawOutput === "string"
        ? {
            kind: "ok",
            rawOutput: termination.rawOutput,
            usage: { inputTokens, outputTokens },
          }
        : unknown("adapter_error");
    }
    case "rejected_before_execution":
      return isEvidenceClass(termination.evidenceClass)
        ? {
            kind: "definitive_failure",
            evidenceClass: termination.evidenceClass,
          }
        : unknown("adapter_error");
    case "connection_lost":
      return unknown("connection");
    case "ambiguous_status":
      return isHttpStatus(termination.httpStatus)
        ? {
            kind: "unknown",
            stage: "ambiguous_status",
            httpStatus: termination.httpStatus,
          }
        : unknown("ambiguous_status");
    default:
      return unknown("ambiguous_status");
  }
};

const isValidRequest = (request: ProviderRequest): boolean =>
  request.prompt.length > 0 &&
  isCount(request.maxOutputTokens) &&
  request.maxOutputTokens > 0 &&
  isCount(request.timeoutMs) &&
  request.timeoutMs >= wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS &&
  request.timeoutMs <= wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS;

export const createModelProvider = (
  transport: ProviderTransport,
): ModelProvider => ({
  async generateOnce(request) {
    if (!isValidRequest(request)) {
      return { kind: "definitive_failure", evidenceClass: "invalid_request" };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<ProviderOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve(unknown("timeout"));
        controller.abort();
      }, request.timeoutMs);
    });
    try {
      return await Promise.race([
        transport(request, controller.signal).then(classify),
        timedOut,
      ]);
    } catch {
      return unknown("adapter_error");
    } finally {
      clearTimeout(timer);
    }
  },
});

const liveModelProvider: ModelProvider = {
  ...createModelProvider(standardComputeTransport),
  isCallable: () => readStandardComputeConfig() !== undefined,
};

/** Reads no key, so mutations may use it to see that an adapter exists. */
export const readLiveModelProvider = (): ModelProvider | undefined =>
  liveModelProvider;
