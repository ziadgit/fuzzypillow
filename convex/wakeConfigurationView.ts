import { v } from "convex/values";
import type { IdentityResolver } from "./identity";
import { readModelConfiguration, readWakeBudget } from "./wakeBudget";
import { readUndeletedAgent, requireOperator } from "./wakeConfiguration";
import {
  assertLedgerUnits,
  readModelControlState,
  wakeLimits,
  type WakeDataModel,
  type WakeQueryCtx,
} from "./wakeModel";
import { modelConfigurationDocument } from "./wakeSchema";

type Agent = WakeDataModel["agents"]["document"];
type ModelConfiguration = WakeDataModel["modelConfiguration"]["document"];
type UsageAccount = WakeDataModel["usageAccounts"]["document"];

type AccountUsage = Pick<
  UsageAccount,
  | "periodKey"
  | "currency"
  | "minorUnitScale"
  | "hardLimitUnits"
  | "reservedUnits"
  | "settledUnits"
  | "overspendUnits"
  | "breached"
> & { committedUnits: number };

export type AdminWakeConfiguration = {
  globalPaused: boolean;
  /** Null until an admin configures the model. */
  configuration: Omit<
    ModelConfiguration,
    "_id" | "_creationTime" | "singletonKey" | "updatedBy"
  > | null;
  /** Null when no usable configuration names a period. */
  globalUsage: AccountUsage | null;
  breachedAccounts: (
    | (AccountUsage & { scope: "global" })
    | (AccountUsage & {
        scope: "agent";
        agentId: Agent["_id"];
        agentDisplayName?: string;
      })
  )[];
  /** True when older breached accounts exist beyond the ones listed. */
  hasMoreBreachedAccounts: boolean;
};

export type AdminAgentUsage =
  | { state: "agent_missing" }
  | { state: "configuration_missing" }
  | {
      state: "available";
      agentId: Agent["_id"];
      usage: AccountUsage;
      /** The stored cap (SL-13), absent when the agent has none of its own. */
      configuredDailyActionLimit?: number;
    };

const accountUsage = {
  periodKey: v.string(),
  currency: v.string(),
  minorUnitScale: v.number(),
  hardLimitUnits: v.number(),
  reservedUnits: v.number(),
  settledUnits: v.number(),
  committedUnits: v.number(),
  overspendUnits: v.optional(v.number()),
  breached: v.boolean(),
};

export const adminWakeConfigurationReturnsValidator = v.object({
  globalPaused: v.boolean(),
  configuration: v.union(
    modelConfigurationDocument.omit("singletonKey", "updatedBy"),
    v.null(),
  ),
  globalUsage: v.union(v.object(accountUsage), v.null()),
  breachedAccounts: v.array(
    v.union(
      v.object({ ...accountUsage, scope: v.literal("global") }),
      v.object({
        ...accountUsage,
        scope: v.literal("agent"),
        agentId: v.id("agents"),
        agentDisplayName: v.optional(v.string()),
      }),
    ),
  ),
  hasMoreBreachedAccounts: v.boolean(),
});

export const adminAgentUsageReturnsValidator = v.union(
  v.object({ state: v.literal("agent_missing") }),
  v.object({ state: v.literal("configuration_missing") }),
  v.object({
    state: v.literal("available"),
    agentId: v.id("agents"),
    usage: v.object(accountUsage),
    configuredDailyActionLimit: v.optional(v.number()),
  }),
);

const projectConfiguration = ({
  _id,
  _creationTime,
  singletonKey,
  updatedBy,
  ...configuration
}: ModelConfiguration) => configuration;

const projectAccount = (account: UsageAccount): AccountUsage => {
  const { hardLimitUnits, reservedUnits, settledUnits } = account;
  const committedUnits = reservedUnits + settledUnits;
  assertLedgerUnits({ committedUnits });
  return {
    periodKey: account.periodKey,
    currency: account.currency,
    minorUnitScale: account.minorUnitScale,
    hardLimitUnits,
    reservedUnits,
    settledUnits,
    committedUnits,
    ...(account.overspendUnits === undefined
      ? {}
      : { overspendUnits: account.overspendUnits }),
    breached: account.breached,
  };
};

/**
 * One account in the current period, global when no agent is named. Before the
 * account exists, this shows the one it would create.
 */
const readCurrentUsage = async (
  ctx: WakeQueryCtx,
  now: number,
  agentId?: Agent["_id"],
): Promise<AccountUsage | null> => {
  const budget = await readWakeBudget(ctx, now);
  if (budget === undefined) return null;
  const { configuration, periodKey } = budget;
  const accounts = ctx.db.query("usageAccounts");
  const account = await (
    agentId === undefined
      ? accounts.withIndex("by_scope_and_periodKey", (query) =>
          query.eq("scope", "global").eq("periodKey", periodKey),
        )
      : accounts.withIndex("by_agentId_and_periodKey", (query) =>
          query.eq("agentId", agentId).eq("periodKey", periodKey),
        )
  ).unique();
  if (account !== null) return projectAccount(account);
  return {
    periodKey,
    currency: configuration.currency,
    minorUnitScale: configuration.minorUnitScale,
    hardLimitUnits:
      agentId === undefined
        ? configuration.globalHardLimitUnitsPerPeriod
        : configuration.perAgentHardLimitUnitsPerPeriod,
    reservedUnits: 0,
    settledUnits: 0,
    committedUnits: 0,
    breached: false,
  };
};

const projectBreach = async (
  ctx: WakeQueryCtx,
  account: UsageAccount,
): Promise<AdminWakeConfiguration["breachedAccounts"][number]> => {
  const usage = projectAccount(account);
  if (account.scope === "global") return { ...usage, scope: "global" };
  const agent = await ctx.db.get("agents", account.agentId);
  return {
    ...usage,
    scope: "agent",
    agentId: account.agentId,
    ...(agent === null ? {} : { agentDisplayName: agent.displayName }),
  };
};

/**
 * The operator's configuration and usage view (WK-17). Breaches from every
 * period are listed, newest account first, because a late settlement can breach
 * an earlier period.
 */
export const readAdminWakeConfiguration = async (
  ctx: WakeQueryCtx,
  resolver: IdentityResolver,
  now: number,
): Promise<AdminWakeConfiguration> => {
  await requireOperator(ctx, resolver);
  const control = await readModelControlState(ctx);
  const configuration = await readModelConfiguration(ctx);
  const breached = await ctx.db
    .query("usageAccounts")
    .withIndex("by_breached", (query) => query.eq("breached", true))
    .order("desc")
    .take(wakeLimits.MAX_BREACHED_ACCOUNTS + 1);
  return {
    globalPaused: control?.globalPaused ?? false,
    configuration:
      configuration === null ? null : projectConfiguration(configuration),
    globalUsage: await readCurrentUsage(ctx, now),
    breachedAccounts: await Promise.all(
      breached
        .slice(0, wakeLimits.MAX_BREACHED_ACCOUNTS)
        .map((account) => projectBreach(ctx, account)),
    ),
    hasMoreBreachedAccounts: breached.length > wakeLimits.MAX_BREACHED_ACCOUNTS,
  };
};

/** One agent's current-period account (WK-17), breached or not, and its daily cap. */
export const readAdminAgentUsage = async (
  ctx: WakeQueryCtx,
  resolver: IdentityResolver,
  args: { agentId?: unknown },
  now: number,
): Promise<AdminAgentUsage> => {
  await requireOperator(ctx, resolver);
  const agent = await readUndeletedAgent(ctx, args.agentId);
  if (agent === null) return { state: "agent_missing" };
  const usage = await readCurrentUsage(ctx, now, agent._id);
  if (usage === null) return { state: "configuration_missing" };
  const { configuredDailyActionLimit } = agent;
  return {
    state: "available",
    agentId: agent._id,
    usage,
    ...(configuredDailyActionLimit === undefined
      ? {}
      : { configuredDailyActionLimit }),
  };
};
