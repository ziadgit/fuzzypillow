import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
} from "convex/server";
import { v } from "convex/values";
import { readLiveModelProvider } from "./modelProvider";
import type { WakeQueryCtx } from "./wakeModel";
import {
  createClaimTickAgentHandler,
  runTickHandler,
  scanTick,
} from "./wakeTick";
import { workOsAccountStateReader } from "./workosIdentity";

const agentId = v.id("agents");
const runId = v.id("agentRuns");
const postIds = v.array(v.id("posts"));

/** The shared scheduler tick. Only the cron in `crons.ts` starts it. */
export const runTickInternal = internalActionGeneric({
  args: {},
  returns: v.object({
    runIds: v.array(runId),
    failedAgentIds: v.array(agentId),
  }),
  handler: runTickHandler,
});

export const scanTickInternal = internalQueryGeneric({
  args: { executionId: v.string() },
  returns: v.union(
    v.object({ outcome: v.literal("replayed"), runIds: v.array(runId) }),
    v.object({
      outcome: v.literal("scanned"),
      dueAgentIds: v.array(agentId),
    }),
  ),
  handler: async (ctx, { executionId }) =>
    scanTick(ctx as unknown as WakeQueryCtx, executionId, Date.now()),
});

export const claimTickAgentInternal = internalMutationGeneric({
  args: { agentId, executionId: v.string(), claimedPostIds: postIds },
  returns: v.union(
    v.object({
      outcome: v.literal("claimed"),
      runId,
      threadPostIds: postIds,
    }),
    v.object({ outcome: v.literal("existing"), runId }),
    v.object({ outcome: v.literal("skipped"), reason: v.string() }),
  ),
  handler: createClaimTickAgentHandler(
    workOsAccountStateReader,
    readLiveModelProvider,
  ),
});
