import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  configureModel as configureModelBoundary,
  setAdminModelPause,
  setAgentDailyCap as setAgentDailyCapBoundary,
  setUsageAccountLimit as setUsageAccountLimitBoundary,
  WakeConfigurationError,
} from "./wakeConfiguration";
import {
  adminAgentUsageReturnsValidator,
  adminWakeConfigurationReturnsValidator,
  readAdminAgentUsage,
  readAdminWakeConfiguration,
} from "./wakeConfigurationView";
import {
  WakeModelError,
  type WakeMutationCtx,
  type WakeQueryCtx,
} from "./wakeModel";
import {
  markCallUsageUnknown as markCallUsageUnknownBoundary,
  reconcileUnknownUsage as reconcileUnknownUsageBoundary,
  WakeRecoveryError,
} from "./wakeRecovery";
import {
  adminQueuedRunReturnsValidator,
  adminRunQueueReturnsValidator,
  listAdminRunQueue,
  readAdminQueuedRun,
  WakeRunQueueError,
} from "./wakeRunQueue";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof WakeConfigurationError) {
      throw new ConvexError({
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      });
    }
    if (
      error instanceof WakeRecoveryError ||
      error instanceof WakeRunQueueError ||
      error instanceof WakeModelError
    ) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

/** Configuration, pause, and budget state for active admins. Every rerun reauthorizes. */
export const currentModelConfiguration = queryGeneric({
  args: v.object({}),
  returns: adminWakeConfigurationReturnsValidator,
  handler: async (ctx) =>
    withTransportErrors(() =>
      readAdminWakeConfiguration(
        ctx as unknown as WakeQueryCtx,
        workOsIdentityResolver,
        Date.now(),
      ),
    ),
});

// Values stay `any` so that authorization runs before the domain helpers
// validate them.

/** One agent's current-period account and daily cap for active admins. Every rerun reauthorizes. */
export const adminAgentUsage = queryGeneric({
  args: v.object({ agentId: v.any() }),
  returns: adminAgentUsageReturnsValidator,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      readAdminAgentUsage(
        ctx as unknown as WakeQueryCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Runs in one state, optionally of one trigger, for active admins. Every rerun reauthorizes. */
export const adminRunQueue = queryGeneric({
  args: v.object({
    state: v.any(),
    trigger: v.optional(v.any()),
    cursor: v.optional(v.any()),
    limit: v.optional(v.any()),
  }),
  returns: adminRunQueueReturnsValidator,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listAdminRunQueue(
        ctx as unknown as WakeQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** One run in any state, so a lost or refused decision can be checked. */
export const adminQueuedRun = queryGeneric({
  args: v.object({ runId: v.any() }),
  returns: adminQueuedRunReturnsValidator,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      readAdminQueuedRun(
        ctx as unknown as WakeQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Pause or resume every model call. Works before any configuration exists. */
export const setGlobalModelPause = mutationGeneric({
  args: v.object({ paused: v.any() }),
  returns: v.object({ globalPaused: v.boolean() }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      setAdminModelPause(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args.paused,
        Date.now(),
      ),
    ),
});

/**
 * Replace the whole model configuration. The arguments are `any` because a
 * validator error would repeat an unknown field, which may hold a secret.
 */
export const configureModel = mutationGeneric({
  args: v.any(),
  returns: v.object({
    state: v.union(v.literal("created"), v.literal("updated")),
    priceVersion: v.string(),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      configureModelBoundary(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Change one global or agent limit for the current period only. */
export const setUsageAccountLimit = mutationGeneric({
  args: v.object({
    scope: v.any(),
    agentId: v.optional(v.any()),
    hardLimitUnits: v.any(),
    reason: v.any(),
  }),
  returns: v.object({
    state: v.union(v.literal("created"), v.literal("updated")),
    periodKey: v.string(),
    previousHardLimitUnits: v.number(),
    hardLimitUnits: v.number(),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      setUsageAccountLimitBoundary(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Lower one agent's daily action cap, never above the configured limit. */
export const setAgentDailyCap = mutationGeneric({
  args: v.object({ agentId: v.any(), dailyActionLimit: v.any() }),
  returns: v.object({ dailyActionLimit: v.number() }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      setAgentDailyCapBoundary(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Move a stale call to the unknown hold without repeating it. */
export const markCallUsageUnknown = mutationGeneric({
  args: v.object({ runId: v.any(), resolutionNote: v.any() }),
  returns: v.object({ state: v.literal("usage_unknown") }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      markCallUsageUnknownBoundary(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Settle or release one unknown hold and end its run. */
export const reconcileUnknownUsage = mutationGeneric({
  args: v.object({
    reservationId: v.any(),
    decision: v.any(),
    actualUnits: v.optional(v.any()),
    resolutionNote: v.any(),
  }),
  returns: v.union(
    v.object({
      state: v.literal("settled"),
      actualUnits: v.number(),
      overspendUnits: v.optional(v.number()),
      breachedAccountIds: v.array(v.id("usageAccounts")),
    }),
    v.object({ state: v.literal("released") }),
  ),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      reconcileUnknownUsageBoundary(
        ctx as unknown as WakeMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});
