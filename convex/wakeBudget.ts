import { callCostUnits, periodKey, snapshotModelPrice } from "./wakeCost";
import {
  assertLedgerUnits,
  ensureUsageAccount,
  insertUsageReservation,
  requireSafeInteger,
  requireText,
  wakeLimits,
  WakeModelError,
  type ModelPriceSnapshot,
  type WakeDataModel,
  type WakeMutationCtx,
  type WakeQueryCtx,
} from "./wakeModel";

type AgentId = WakeDataModel["agents"]["document"]["_id"];
type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];
type ModelConfiguration = WakeDataModel["modelConfiguration"]["document"];
type UsageAccount = WakeDataModel["usageAccounts"]["document"];
type UsageReservationId =
  WakeDataModel["usageReservations"]["document"]["_id"];

export type WakeBudgetBlock = {
  outcome: "blocked";
  reason: "budget_unavailable" | "configuration_missing";
};

type WakeBudget = {
  periodKey: string;
  worstCaseUnits: number;
  price: Readonly<ModelPriceSnapshot>;
  configuration: ModelConfiguration;
};

export type WakeBudgetCapacity =
  | WakeBudgetBlock
  | ({ outcome: "available" } & WakeBudget);

export type WakeReservationResult =
  | WakeBudgetBlock
  | { outcome: "reserved"; reservationId: UsageReservationId }
  | { outcome: "existing"; reservationId: UsageReservationId };

const blocked = (reason: WakeBudgetBlock["reason"]): WakeBudgetBlock => ({
  outcome: "blocked",
  reason,
});

export const readModelConfiguration = (
  ctx: WakeQueryCtx,
): Promise<ModelConfiguration | null> =>
  ctx.db
    .query("modelConfiguration")
    .withIndex("by_singletonKey", (query) => query.eq("singletonKey", "wake"))
    .unique();

/** Undefined when any budget value is absent or unusable, so callers fail closed. */
export const readWakeBudget = async (
  ctx: WakeQueryCtx,
  now: number,
): Promise<WakeBudget | undefined> => {
  const configuration = await readModelConfiguration(ctx);
  if (configuration === null) return undefined;
  const key = periodKey(configuration.budgetPeriodPolicy, now);
  if (key === undefined) return undefined;
  try {
    for (const field of [
      "minorUnitScale",
      "maxInputTokensPerCall",
      "maxOutputTokensPerCall",
      "globalHardLimitUnitsPerPeriod",
      "perAgentHardLimitUnitsPerPeriod",
    ] as const) {
      requireSafeInteger(configuration[field], field, 1);
    }
    requireText(
      configuration.currency,
      "currency",
      wakeLimits.MAX_CURRENCY_CHARS,
    );
    requireText(
      configuration.priceVersion,
      "priceVersion",
      wakeLimits.MAX_PRICE_VERSION_CHARS,
    );
    requireSafeInteger(
      configuration.modelCallTimeoutMs,
      "modelCallTimeoutMs",
      wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS,
    );
    if (
      configuration.modelCallTimeoutMs > wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS
    ) {
      return undefined;
    }
    return {
      periodKey: key,
      worstCaseUnits: callCostUnits(
        {
          inputTokens: configuration.maxInputTokensPerCall,
          outputTokens: configuration.maxOutputTokensPerCall,
        },
        configuration,
      ),
      price: snapshotModelPrice(configuration),
      configuration,
    };
  } catch (error) {
    if (error instanceof WakeModelError) return undefined;
    throw error;
  }
};

const hasHeadroom = (
  account: UsageAccount | null,
  configuredLimitUnits: number,
  worstCaseUnits: number,
): boolean => {
  if (account === null) return worstCaseUnits <= configuredLimitUnits;
  const { hardLimitUnits, reservedUnits, settledUnits, breached } = account;
  assertLedgerUnits({ hardLimitUnits, reservedUnits, settledUnits });
  return (
    !breached && reservedUnits + settledUnits + worstCaseUnits <= hardLimitUnits
  );
};

/**
 * Whether an unresolved hold from another period blocks this agent or the global
 * account (WK-13). The scan reads unresolved holds from every period, and one
 * past the bound counts as exposure, because the rest were not inspected.
 */
const hasPriorPeriodExposure = async (
  ctx: WakeQueryCtx,
  agentId: AgentId,
  currentPeriodKey: string,
): Promise<boolean> => {
  const accountIds = new Set<UsageAccount["_id"]>();
  let remaining = wakeLimits.MAX_ROLLOVER_CARRY_SCAN;
  for (const state of ["held", "unknown"] as const) {
    const reservations = await ctx.db
      .query("usageReservations")
      .withIndex("by_state_and_updatedAt", (query) => query.eq("state", state))
      .take(remaining + 1);
    if (reservations.length > remaining) return true;
    remaining -= reservations.length;
    for (const reservation of reservations) {
      for (const accountId of reservation.accountIds) accountIds.add(accountId);
    }
  }
  const accounts = await Promise.all(
    [...accountIds].map((accountId) => ctx.db.get("usageAccounts", accountId)),
  );
  return accounts.some(
    (account) =>
      account === null ||
      (account.periodKey !== currentPeriodKey &&
        (account.scope === "global" || account.agentId === agentId)),
  );
};

/** Claim gate 8 (WK-01): whether one worst-case call fits. Writes nothing. */
export const checkWakeBudget = async (
  ctx: WakeQueryCtx,
  agentId: AgentId,
  now: number,
): Promise<WakeBudgetCapacity> => {
  const budget = await readWakeBudget(ctx, now);
  if (budget === undefined) return blocked("configuration_missing");
  const { configuration, worstCaseUnits } = budget;

  const globalAccount = await ctx.db
    .query("usageAccounts")
    .withIndex("by_scope_and_periodKey", (query) =>
      query.eq("scope", "global").eq("periodKey", budget.periodKey),
    )
    .unique();
  const agentAccount = await ctx.db
    .query("usageAccounts")
    .withIndex("by_agentId_and_periodKey", (query) =>
      query.eq("agentId", agentId).eq("periodKey", budget.periodKey),
    )
    .unique();
  if (
    [globalAccount, agentAccount].some(
      (account) =>
        account !== null &&
        (account.currency !== configuration.currency ||
          account.minorUnitScale !== configuration.minorUnitScale),
    )
  ) {
    return blocked("configuration_missing");
  }
  if (
    !hasHeadroom(
      globalAccount,
      configuration.globalHardLimitUnitsPerPeriod,
      worstCaseUnits,
    ) ||
    !hasHeadroom(
      agentAccount,
      configuration.perAgentHardLimitUnitsPerPeriod,
      worstCaseUnits,
    ) ||
    (await hasPriorPeriodExposure(ctx, agentId, budget.periodKey))
  ) {
    return blocked("budget_unavailable");
  }
  return { outcome: "available", ...budget };
};

/**
 * Hold one worst-case call on the global and agent accounts (WK-06). Capacity is
 * checked again here, so call it in the transaction that moves the run on. A
 * repeat returns the run's reservation whatever its state or the configuration.
 */
export const reserveWakeBudget = async (
  ctx: WakeMutationCtx,
  runId: AgentRunId,
  now: number,
): Promise<WakeReservationResult> => {
  const run = await ctx.db.get("agentRuns", runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_reservation_run",
      "a reservation must reference an existing agent run",
    );
  }
  const existing = await ctx.db
    .query("usageReservations")
    .withIndex("by_runId", (query) => query.eq("runId", runId))
    .unique();
  if (existing !== null) {
    return { outcome: "existing", reservationId: existing._id };
  }

  const capacity = await checkWakeBudget(ctx, run.agentId, now);
  if (capacity.outcome === "blocked") return capacity;
  const { configuration, worstCaseUnits, price } = capacity;
  const accountFields = {
    periodKey: capacity.periodKey,
    currency: configuration.currency,
    minorUnitScale: configuration.minorUnitScale,
    updatedBy: configuration.updatedBy,
  };
  const globalAccount = await ensureUsageAccount(
    ctx,
    {
      ...accountFields,
      scope: "global",
      hardLimitUnits: configuration.globalHardLimitUnitsPerPeriod,
    },
    now,
  );
  const agentAccount = await ensureUsageAccount(
    ctx,
    {
      ...accountFields,
      scope: "agent",
      agentId: run.agentId,
      hardLimitUnits: configuration.perAgentHardLimitUnitsPerPeriod,
    },
    now,
  );
  const accountIds = [globalAccount.accountId, agentAccount.accountId];
  const { reservationId } = await insertUsageReservation(
    ctx,
    {
      runId,
      accountIds,
      reservedUnits: worstCaseUnits,
      currency: configuration.currency,
      minorUnitScale: configuration.minorUnitScale,
      configuration: price,
    },
    now,
  );
  for (const accountId of accountIds) {
    const account = await ctx.db.get("usageAccounts", accountId);
    if (account === null) {
      throw new WakeModelError(
        "invalid_reservation_accounts",
        "a reservation must reference one global and one distinct agent account",
      );
    }
    const reservedUnits = account.reservedUnits + worstCaseUnits;
    assertLedgerUnits({ reservedUnits });
    await ctx.db.patch("usageAccounts", accountId, {
      reservedUnits,
      updatedAt: now,
    });
  }
  return { outcome: "reserved", reservationId };
};
