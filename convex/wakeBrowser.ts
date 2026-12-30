import {
  internalActionGeneric,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
import type { AgentQueryCtx } from "./agentProfileQueries";
import {
  listOwnedAgentRuns,
  ownedAgentRunsReturnsValidator,
  ownedAgentUsageReturnsValidator,
  readOwnedAgentUsage,
} from "./agentRunQueries";
import { readLiveModelProvider } from "./modelProvider";
import type { WakeMutationCtx } from "./wakeModel";
import {
  createDriveWakeHandler,
  createWakeOnceHandler,
  startWakeCall,
} from "./wakeOnce";
import { commitWakeResult } from "./wakeResult";
import { workOsIdentityResolver } from "./workosIdentity";

const runId = v.id("agentRuns");
const wakeDrive = {
  runId,
  maxInputTokensPerCall: v.number(),
  maxOutputTokensPerCall: v.number(),
};
const providerOutcome = v.union(
  v.object({
    kind: v.literal("ok"),
    rawOutput: v.string(),
    usage: v.object({ inputTokens: v.number(), outputTokens: v.number() }),
  }),
  v.object({
    kind: v.literal("definitive_failure"),
    evidenceClass: v.string(),
  }),
  v.object({
    kind: v.literal("unknown"),
    stage: v.union(
      v.literal("timeout"),
      v.literal("connection"),
      v.literal("ambiguous_status"),
      v.literal("adapter_error"),
      v.literal("missing_usage"),
    ),
    httpStatus: v.optional(v.number()),
  }),
);

/** Wake one owned agent. Retries of the same intent must reuse `requestKey`. */
export const wakeOnce = mutationGeneric({
  args: { agentId: v.string(), requestKey: v.string() },
  returns: v.union(
    v.object({ outcome: v.literal("reserved"), runId }),
    v.object({ outcome: v.literal("existing"), runId }),
    v.object({
      outcome: v.literal("blocked"),
      runId: v.optional(runId),
      reason: v.union(
        v.literal("unauthenticated"),
        v.literal("denied"),
        v.literal("account_inactive"),
        v.literal("agent_not_active"),
        v.literal("wake_paused"),
        v.literal("configuration_missing"),
        v.literal("moderation_hold"),
        v.literal("wake_in_flight"),
        v.literal("action_cap_reached"),
        v.literal("no_eligible_candidates"),
        v.literal("prompt_overbound"),
        v.literal("budget_unavailable"),
      ),
    }),
    v.object({
      outcome: v.literal("blocked"),
      reason: v.literal("wake_unavailable"),
      message: v.string(),
    }),
  ),
  handler: createWakeOnceHandler(workOsIdentityResolver, readLiveModelProvider),
});

/** Owner-private run history, newest first. */
export const myAgentRuns = queryGeneric({
  // The boundary returns the typed error for a malformed cursor or limit.
  args: {
    agentId: v.string(),
    cursor: v.optional(v.any()),
    limit: v.optional(v.any()),
  },
  returns: ownedAgentRunsReturnsValidator,
  handler: async (ctx, args) =>
    listOwnedAgentRuns(
      ctx as unknown as AgentQueryCtx,
      workOsIdentityResolver,
      args,
    ),
});

/** Owner-private usage of one agent's current-period account. */
export const myAgentUsage = queryGeneric({
  args: { agentId: v.string() },
  returns: ownedAgentUsageReturnsValidator,
  handler: async (ctx, args) =>
    readOwnedAgentUsage(
      ctx as unknown as AgentQueryCtx,
      workOsIdentityResolver,
      args.agentId,
      Date.now(),
    ),
});

export const driveWakeInternal = internalActionGeneric({
  args: wakeDrive,
  returns: v.null(),
  handler: createDriveWakeHandler(readLiveModelProvider),
});

export const startWakeCallInternal = internalMutationGeneric({
  args: { ...wakeDrive, providerReady: v.boolean() },
  returns: v.union(
    v.object({
      outcome: v.literal("calling"),
      request: v.object({
        prompt: v.string(),
        maxOutputTokens: v.number(),
        timeoutMs: v.number(),
      }),
    }),
    v.object({ outcome: v.literal("stopped") }),
  ),
  handler: async (ctx, { providerReady, ...drive }) =>
    startWakeCall(
      ctx as unknown as WakeMutationCtx,
      drive,
      providerReady,
      Date.now(),
    ),
});

export const commitWakeResultInternal = internalMutationGeneric({
  args: { runId, outcome: providerOutcome },
  returns: v.string(),
  handler: async (ctx, args) =>
    (
      await commitWakeResult(
        ctx as unknown as WakeMutationCtx,
        args.runId,
        args.outcome,
        Date.now(),
      )
    ).outcome,
});
