import { requireAdmin, type IdentityResolver } from "./identity";
import { pacingLimits } from "./pacingLimits";
import { readModelConfiguration, readWakeBudget } from "./wakeBudget";
import { callCostUnits } from "./wakeCost";
import {
  appendUsageLimitAdjustment,
  assertLedgerUnits,
  ensureUsageAccount,
  requireSafeInteger,
  setGlobalModelPause,
  wakeLimits,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
  type WakeQueryCtx,
  type UsageLimitAdjustmentInput,
} from "./wakeModel";

type ModelConfiguration = WakeDataModel["modelConfiguration"]["document"];

export type ModelConfigurationInput = Omit<
  ModelConfiguration,
  | "_id"
  | "_creationTime"
  | "singletonKey"
  | "priceVersion"
  | "updatedAt"
  | "updatedBy"
>;

export type ConfigurationIssue = { field: string; message: string };

export type ConfigureModelResult = {
  state: "created" | "updated";
  priceVersion: string;
};

export type SetUsageAccountLimitResult = {
  state: "created" | "updated";
  periodKey: string;
  previousHardLimitUnits: number;
  hardLimitUnits: number;
};

export type WakeConfigurationErrorCode =
  | "denied"
  | "config_invalid"
  | "configuration_missing"
  | "account_limit_invalid"
  | "cap_override_invalid";

export class WakeConfigurationError extends Error {
  readonly code: WakeConfigurationErrorCode;
  readonly details?: { issues: ConfigurationIssue[] };

  constructor(
    code: WakeConfigurationErrorCode,
    message: string,
    issues?: ConfigurationIssue[],
  ) {
    super(message);
    this.name = "WakeConfigurationError";
    this.code = code;
    if (issues !== undefined) this.details = { issues };
  }
}

export const requireOperator = async (
  ctx: WakeQueryCtx,
  resolver: IdentityResolver,
): Promise<string> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    throw new WakeConfigurationError(
      "denied",
      "administrator authorization is required",
    );
  }
  return decision.subjectId;
};

const isPositiveInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

const isPowerOfTen = (value: unknown): boolean =>
  isPositiveInteger(value) && /^10*$/.test(String(value));

// Catches a key pasted into the label by its prefix or by one long random run.
const secretShape =
  /(?:^|[^a-z0-9])(?:sk|pk|rk|gh[pousr]|xox[a-z]|bearer)[-_ ]|[a-z0-9]{24}/i;

const isProviderLabel = (value: unknown): boolean =>
  typeof value === "string" &&
  value.length <= wakeLimits.MAX_PROVIDER_LABEL_CHARS &&
  /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]*$/.test(value) &&
  !secretShape.test(value);

const positiveInteger = {
  accepts: isPositiveInteger,
  message: "must be a positive safe integer",
};

const integerUpTo = (maximum: number, minimum = 1) => ({
  accepts: (value: unknown) =>
    isPositiveInteger(value) && value >= minimum && value <= maximum,
  message: `must be an integer from ${minimum} to ${maximum}`,
});

type FieldRule = { optional?: true } & (
  | { accepts: (value: unknown) => boolean; message: string }
  | { fields: Record<string, FieldRule> }
);

const pacingRules: Record<
  keyof NonNullable<ModelConfigurationInput["pacing"]>,
  FieldRule
> = {
  cooldownFloorMs: integerUpTo(
    pacingLimits.MAX_COOLDOWN_FLOOR_MS,
    pacingLimits.MIN_COOLDOWN_FLOOR_MS,
  ),
  maxThreadTurns: integerUpTo(pacingLimits.MAX_THREAD_TURN_LIMIT_DOMAIN),
};

const fieldRules: Record<keyof ModelConfigurationInput, FieldRule> = {
  providerLabel: {
    accepts: isProviderLabel,
    message: "must be a short plain name and never a key",
  },
  inputPricePerMillionMinorUnits: positiveInteger,
  outputPricePerMillionMinorUnits: positiveInteger,
  currency: {
    accepts: (value) =>
      typeof value === "string" &&
      value.length <= wakeLimits.MAX_CURRENCY_CHARS &&
      /^[A-Za-z]+$/.test(value),
    message: "must be a short currency code in letters",
  },
  minorUnitScale: {
    accepts: isPowerOfTen,
    message: "must be a power of ten",
  },
  maxInputTokensPerCall: positiveInteger,
  maxOutputTokensPerCall: positiveInteger,
  globalHardLimitUnitsPerPeriod: positiveInteger,
  perAgentHardLimitUnitsPerPeriod: positiveInteger,
  budgetPeriodPolicy: {
    accepts: (value) => value === "utc_day" || value === "utc_month",
    message: "must be utc_day or utc_month",
  },
  modelCallTimeoutMs: integerUpTo(
    wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS,
    wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS,
  ),
  perAgentDailyActionLimit: { ...positiveInteger, optional: true },
  pacing: { fields: pacingRules, optional: true },
};

const invalid = (issues: ConfigurationIssue[]) =>
  new WakeConfigurationError(
    "config_invalid",
    "the model configuration is invalid",
    issues,
  );

/** Issues name known fields only, because a rejected name or value may be a secret. */
const objectIssues = (
  value: unknown,
  rules: Record<string, FieldRule>,
  path?: string,
): ConfigurationIssue[] => {
  const name = path ?? "configuration";
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ field: name, message: "must be an object" }];
  }
  const entries = value as Record<string, unknown>;
  const issues: ConfigurationIssue[] = [];
  if (Object.keys(entries).some((key) => !Object.hasOwn(rules, key))) {
    issues.push({
      field: name,
      message: "contains a field that is not accepted",
    });
  }
  for (const [key, rule] of Object.entries(rules)) {
    const field = path === undefined ? key : `${path}.${key}`;
    const entry = Object.hasOwn(entries, key) ? entries[key] : undefined;
    if (entry === undefined) {
      if (!rule.optional) issues.push({ field, message: "is required" });
    } else if ("fields" in rule) {
      issues.push(...objectIssues(entry, rule.fields, field));
    } else if (!rule.accepts(entry)) {
      issues.push({ field, message: rule.message });
    }
  }
  return issues;
};

const validateConfiguration = (rawArgs: unknown): ModelConfigurationInput => {
  const issues = objectIssues(rawArgs, fieldRules);
  if (issues.length > 0) throw invalid(issues);

  const configuration = rawArgs as ModelConfigurationInput;
  try {
    callCostUnits(
      {
        inputTokens: configuration.maxInputTokensPerCall,
        outputTokens: configuration.maxOutputTokensPerCall,
      },
      configuration,
    );
  } catch (error) {
    if (!(error instanceof WakeModelError)) throw error;
    throw invalid([
      {
        field: "configuration",
        message: "prices and token limits make one call too large to account for",
      },
    ]);
  }
  return configuration;
};

/** Built from the pricing fields alone, so it changes exactly when they do. */
const derivePriceVersion = (configuration: ModelConfigurationInput): string =>
  [
    "price",
    configuration.currency,
    configuration.minorUnitScale,
    configuration.inputPricePerMillionMinorUnits,
    configuration.outputPricePerMillionMinorUnits,
  ].join(":");

/**
 * Replace the whole wake configuration (WK-17). Existing accounts and
 * reservations keep their own limits and prices. Omitting `pacing` clears it,
 * which turns scheduled wakes off.
 */
export const configureModel = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ConfigureModelResult> => {
  const updatedBy = await requireOperator(ctx, resolver);
  requireSafeInteger(now, "now");
  const input = validateConfiguration(rawArgs);
  const priceVersion = derivePriceVersion(input);
  const existing = await readModelConfiguration(ctx);
  const document = {
    ...input,
    singletonKey: "wake" as const,
    priceVersion,
    updatedAt: now,
    updatedBy,
  };
  if (existing === null) {
    await ctx.db.insert("modelConfiguration", document);
    return { state: "created", priceVersion };
  }
  await ctx.db.replace("modelConfiguration", existing._id, document);
  return { state: "updated", priceVersion };
};

/** Set the standing pause as an admin (WK-14). It needs no configuration. */
export const setAdminModelPause = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  paused: unknown,
  now: number,
): Promise<{ globalPaused: boolean }> => {
  const updatedBy = await requireOperator(ctx, resolver);
  if (typeof paused !== "boolean") {
    throw new WakeModelError(
      "invalid_wake_model_field",
      "paused must be true or false",
    );
  }
  await setGlobalModelPause(ctx, paused, updatedBy, now);
  return { globalPaused: paused };
};

export const readUndeletedAgent = async (
  ctx: WakeQueryCtx,
  rawAgentId: unknown,
) => {
  const agentId =
    typeof rawAgentId === "string"
      ? ctx.db.normalizeId("agents", rawAgentId)
      : null;
  const agent = agentId === null ? null : await ctx.db.get("agents", agentId);
  return agent === null || agent.status === "deleted" ? null : agent;
};

/**
 * Set one agent's lower-only daily limit (SL-13). Zero is refused because the claim
 * gate reads it as missing configuration; pausing is how an agent is stopped.
 */
export const setAgentDailyCap = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  args: { agentId?: unknown; dailyActionLimit?: unknown },
): Promise<{ dailyActionLimit: number }> => {
  await requireOperator(ctx, resolver);
  const configured = (await readModelConfiguration(ctx))
    ?.perAgentDailyActionLimit;
  if (!isPositiveInteger(configured)) {
    throw new WakeConfigurationError(
      "configuration_missing",
      "a configured daily action limit is required first",
    );
  }
  const { dailyActionLimit } = args;
  if (!isPositiveInteger(dailyActionLimit) || dailyActionLimit > configured) {
    throw new WakeConfigurationError(
      "cap_override_invalid",
      "dailyActionLimit must be a positive integer no higher than the configured limit",
    );
  }
  const agent = await readUndeletedAgent(ctx, args.agentId);
  if (agent === null) {
    throw new WakeConfigurationError(
      "cap_override_invalid",
      "the agent does not exist",
    );
  }
  await ctx.db.patch("agents", agent._id, {
    configuredDailyActionLimit: dailyActionLimit,
  });
  return { dailyActionLimit };
};

const invalidLimit = (message: string) =>
  new WakeConfigurationError("account_limit_invalid", message);

type AccountLimitChange = Pick<
  UsageLimitAdjustmentInput,
  "scope" | "agentId" | "reason"
> & { hardLimitUnits: number };

const readAccountLimitChange = async (
  ctx: WakeMutationCtx,
  rawArgs: unknown,
): Promise<AccountLimitChange> => {
  if (
    typeof rawArgs !== "object" ||
    rawArgs === null ||
    Array.isArray(rawArgs)
  ) {
    throw invalidLimit("arguments must be an object");
  }
  const { scope, agentId: rawAgentId, hardLimitUnits, reason } =
    rawArgs as Record<string, unknown>;
  if (scope !== "global" && scope !== "agent") {
    throw invalidLimit("scope must be global or agent");
  }
  if (reason !== "admin_adjustment" && reason !== "demo_budget_probe") {
    throw invalidLimit("reason must be admin_adjustment or demo_budget_probe");
  }
  if (!Number.isSafeInteger(hardLimitUnits) || (hardLimitUnits as number) < 0) {
    throw invalidLimit("hardLimitUnits must be a non-negative safe integer");
  }
  const change = { reason, hardLimitUnits: hardLimitUnits as number } as const;
  if (scope === "global") {
    if (rawAgentId !== undefined) {
      throw invalidLimit("a global limit cannot name an agent");
    }
    return { ...change, scope };
  }
  const agent = await readUndeletedAgent(ctx, rawAgentId);
  if (agent === null) throw invalidLimit("the agent does not exist");
  return { ...change, scope, agentId: agent._id };
};

/**
 * Change one current-period account's limit and audit it (WK-20). An absent
 * account is first created at its configured default, so its audit row records
 * the limit that applied until now.
 */
export const setUsageAccountLimit = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SetUsageAccountLimitResult> => {
  const changedBy = await requireOperator(ctx, resolver);
  requireSafeInteger(now, "now");
  const { hardLimitUnits, reason, ...target } = await readAccountLimitChange(
    ctx,
    rawArgs,
  );
  const budget = await readWakeBudget(ctx, now);
  if (budget === undefined) {
    throw new WakeConfigurationError(
      "configuration_missing",
      "a complete model configuration is required first",
    );
  }
  const { configuration, periodKey } = budget;
  const accountFields = {
    ...target,
    periodKey,
    currency: configuration.currency,
    minorUnitScale: configuration.minorUnitScale,
  };
  const { state, accountId } = await ensureUsageAccount(
    ctx,
    {
      ...accountFields,
      hardLimitUnits:
        target.scope === "global"
          ? configuration.globalHardLimitUnitsPerPeriod
          : configuration.perAgentHardLimitUnitsPerPeriod,
      updatedBy: changedBy,
    },
    now,
  );
  const account = await ctx.db.get("usageAccounts", accountId);
  if (account === null) throw invalidLimit("the usage account does not exist");
  const { reservedUnits, settledUnits } = account;
  const committedUnits = reservedUnits + settledUnits;
  assertLedgerUnits({
    hardLimitUnits,
    reservedUnits,
    settledUnits,
    committedUnits,
  });
  if (hardLimitUnits < committedUnits) {
    throw invalidLimit(
      "hardLimitUnits must cover the units already held and settled",
    );
  }
  const previousHardLimitUnits = account.hardLimitUnits;
  await appendUsageLimitAdjustment(
    ctx,
    {
      ...accountFields,
      previousHardLimitUnits,
      newHardLimitUnits: hardLimitUnits,
      reason,
      changedBy,
    },
    now,
  );
  // The new limit covers every committed unit, so any earlier breach ends here.
  await ctx.db.patch("usageAccounts", accountId, {
    hardLimitUnits,
    breached: false,
    hardLimitUpdatedAt: now,
    hardLimitUpdatedBy: changedBy,
    updatedAt: now,
  });
  return {
    state: state === "inserted" ? "created" : "updated",
    periodKey,
    previousHardLimitUnits,
    hardLimitUnits,
  };
};
