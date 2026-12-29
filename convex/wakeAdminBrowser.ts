import { mutationGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { WakeModelError, type WakeMutationCtx } from "./wakeModel";
import {
  markCallUsageUnknown as markCallUsageUnknownBoundary,
  reconcileUnknownUsage as reconcileUnknownUsageBoundary,
  WakeRecoveryError,
} from "./wakeRecovery";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof WakeRecoveryError || error instanceof WakeModelError) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

// Values stay `any` so that authorization runs before the domain helpers
// validate them.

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
