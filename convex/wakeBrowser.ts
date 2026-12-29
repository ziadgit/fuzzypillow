import {
  internalActionGeneric,
  internalMutationGeneric,
  mutationGeneric,
} from "convex/server";
import { v } from "convex/values";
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
