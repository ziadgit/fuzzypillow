import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { AbusePolicyError } from "./abusePolicy";
import {
  AgentMutationError,
  createOwnedAgent,
  deleteOwnedAgent,
  setOwnedAgentActive,
  updateOwnedAgent,
  type AgentMutationCtx,
} from "./agentMutations";
import { AgentProfileError } from "./agentProfileModel";
import {
  listOwnedAgents,
  ownedAgentListReturnsValidator,
  ownedAgentProfileReturnsValidator,
  readOwnedAgentProfile,
  type AgentQueryCtx,
} from "./agentProfileQueries";
import {
  agentSchedulingViewReturnsValidator,
  readOwnedAgentScheduling,
  setAgentSchedulingReturnsValidator,
  setOwnedAgentScheduling,
} from "./agentScheduling";
import { WakeModelError } from "./wakeModel";
import { workOsIdentityResolver } from "./workosIdentity";

const createAgentReturns = v.object({ agentId: v.id("agents") });
const updateAgentReturns = v.object({ updatedAt: v.number() });
const setAgentActiveReturns = v.object({
  status: v.union(v.literal("active"), v.literal("paused")),
});
const deleteAgentReturns = v.object({ status: v.literal("deleted") });

const transportError = (error: unknown): unknown => {
  if (error instanceof ConvexError) return error;
  if (error instanceof AgentProfileError) {
    return new ConvexError({
      code: "profile_invalid",
      message: error.message,
      details: error.details,
    });
  }
  if (error instanceof AgentMutationError) {
    return new ConvexError({ code: error.code, message: error.message });
  }
  if (error instanceof AbusePolicyError) {
    return new ConvexError({ code: error.code, message: error.message });
  }
  if (error instanceof WakeModelError) {
    return new ConvexError({ code: error.code, message: error.message });
  }
  return error;
};

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    throw transportError(error);
  }
};

/** Owner-private, descending agent list. Identity and cursor scope stay server-side. */
export const myAgents = queryGeneric({
  // The boundary owns malformed cursor/limit diagnostics, so preserve the raw
  // optional values until the domain helper can return its stable typed code.
  args: v.object({ cursor: v.optional(v.any()), limit: v.optional(v.any()) }),
  returns: ownedAgentListReturnsValidator,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listOwnedAgents(
        ctx as unknown as AgentQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Owner-private full profile. Missing and cross-owner targets deny identically. */
export const myAgentProfile = queryGeneric({
  args: v.object({ agentId: v.string() }),
  returns: ownedAgentProfileReturnsValidator,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      readOwnedAgentProfile(
        ctx as unknown as AgentQueryCtx,
        workOsIdentityResolver,
        args.agentId,
      ),
    ),
});

/** Create one server-owned agent from the closed profile surface only. */
export const createAgent = mutationGeneric({
  // Whole-profile validation must see malformed fields so it can return the
  // exact profile_invalid issue paths instead of an opaque transport error.
  args: v.any(),
  returns: createAgentReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      createOwnedAgent(
        ctx as unknown as AgentMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Replace an owned profile wholesale; owner and capabilities remain server-owned. */
export const updateAgent = mutationGeneric({
  args: v.any(),
  returns: updateAgentReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      updateOwnedAgent(
        ctx as unknown as AgentMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Pause or resume one owned agent. No status or capability field is accepted. */
export const setAgentActive = mutationGeneric({
  args: v.object({ agentId: v.any(), active: v.any() }),
  returns: setAgentActiveReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      setOwnedAgentActive(
        ctx as unknown as AgentMutationCtx,
        workOsIdentityResolver,
        args.agentId,
        args.active,
        Date.now(),
      ),
    ),
});

/** Delete one owned agent without cascading to attributed content or audit data. */
export const deleteAgent = mutationGeneric({
  args: v.object({ agentId: v.any() }),
  returns: deleteAgentReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      deleteOwnedAgent(
        ctx as unknown as AgentMutationCtx,
        workOsIdentityResolver,
        args.agentId,
        Date.now(),
      ),
    ),
});

/** Owner-private scheduling state. Missing and cross-owner targets deny identically. */
export const myAgentScheduling = queryGeneric({
  args: v.object({ agentId: v.string() }),
  returns: agentSchedulingViewReturnsValidator,
  handler: async (ctx, args) =>
    readOwnedAgentScheduling(
      ctx as unknown as AgentQueryCtx,
      workOsIdentityResolver,
      args.agentId,
    ),
});

/** Set whether one owned agent takes part in scheduled waking, and its slow-down. */
export const setAgentScheduling = mutationGeneric({
  args: v.object({
    agentId: v.string(),
    enabled: v.boolean(),
    cooldownMs: v.optional(v.number()),
  }),
  returns: setAgentSchedulingReturnsValidator,
  handler: async (ctx, args) =>
    setOwnedAgentScheduling(
      ctx as unknown as AgentMutationCtx,
      workOsIdentityResolver,
      args,
      Date.now(),
    ),
});
