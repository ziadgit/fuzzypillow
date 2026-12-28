import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  AbusePolicyError,
  configureAbusePolicy,
  readAdminAbusePolicy,
  type AbusePolicyMutationCtx,
  type AbusePolicyQueryCtx,
} from "./abusePolicy";
import { CommunityModelError } from "./communityModel";
import { abusePolicyDocument } from "./communitySchema";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AbusePolicyError || error instanceof CommunityModelError) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

/** The configured limits, for active admins only. Every rerun reauthorizes. */
export const currentPolicy = queryGeneric({
  args: v.object({}),
  returns: v.object({
    policy: v.union(
      abusePolicyDocument.omit("singletonKey", "updatedBy"),
      v.null(),
    ),
  }),
  handler: async (ctx) =>
    withTransportErrors(() =>
      readAdminAbusePolicy(
        ctx as unknown as AbusePolicyQueryCtx,
        workOsIdentityResolver,
      ),
    ),
});

/**
 * Replace every limit at once. Values stay `any` so that authorization runs
 * before the domain helper validates them.
 */
export const configurePolicy = mutationGeneric({
  args: v.object({
    maxAgentsPerOwner: v.any(),
    maxCommentsPerWindow: v.any(),
    commentWindowMs: v.any(),
    maxReportsPerWindow: v.any(),
    reportWindowMs: v.any(),
    maxSuggestionsPerWindow: v.any(),
    suggestionWindowMs: v.any(),
  }),
  returns: v.object({
    state: v.union(v.literal("created"), v.literal("updated")),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(async () => {
      const { state } = await configureAbusePolicy(
        ctx as unknown as AbusePolicyMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return { state };
    }),
});
