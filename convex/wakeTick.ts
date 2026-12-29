import {
  makeFunctionReference,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
} from "convex/server";
import { scanStart } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import { readLastActionAt } from "./agentScheduling";
import type { AccountStateReader } from "./identity";
import { pacingLimits } from "./pacingLimits";
import type { PostId } from "./publicOrder";
import { readModelConfiguration } from "./wakeBudget";
import {
  readModelControlState,
  type WakeDataModel,
  type WakeMutationCtx,
  type WakeQueryCtx,
} from "./wakeModel";
import {
  driveReference,
  reserveAndScheduleDrive,
  type ReadModelProvider,
} from "./wakeOnce";
import {
  claimScheduledWake,
  isCoolingDown,
  type ScheduledWakeClaimResult,
} from "./wakeScheduledClaim";

type AgentDocument = WakeDataModel["agents"]["document"];
type AgentId = AgentDocument["_id"];
type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];

export type TickScan =
  | { outcome: "replayed"; runIds: AgentRunId[] }
  /** Longest waiting first. */
  | { outcome: "scanned"; dueAgentIds: AgentId[] };

export type TickClaimArgs = {
  agentId: AgentId;
  executionId: string;
  claimedPostIds: PostId[];
};

export type TickResult = {
  runIds: AgentRunId[];
  /** Agents whose claim threw and was rolled back. */
  failedAgentIds: AgentId[];
};

const requestKeyPrefix = (executionId: string): string =>
  `sched:${executionId}`;

const findExecutionRuns = (ctx: WakeQueryCtx, executionId: string) =>
  ctx.db
    .query("agentRuns")
    .withIndex("by_trigger_and_requestKey", (query) =>
      query
        .eq("trigger", "scheduled")
        .gte("requestKey", `${requestKeyPrefix(executionId)}:`)
        // ";" is the character after ":", so this ends the prefix range.
        .lt("requestKey", `${requestKeyPrefix(executionId)};`),
    )
    .take(pacingLimits.MAX_TICK_ACTIONS);

/** This tick's share of the participating agents, wrapping past the last slot. */
const readScanWindow = async (
  ctx: WakeQueryCtx,
  now: number,
): Promise<AgentDocument[]> => {
  const start = scanStart(Math.floor(now / pacingLimits.TICK_INTERVAL_MS));
  const window = await ctx.db
    .query("agents")
    .withIndex("by_status_and_scheduledEnabled_and_scanSlot", (query) =>
      query
        .eq("status", "active")
        .eq("scheduled.enabled", true)
        .gte("scanSlot", start),
    )
    .take(pacingLimits.MAX_TICK_AGENT_SCAN);
  const room = pacingLimits.MAX_TICK_AGENT_SCAN - window.length;
  if (room === 0) return window;
  const wrapped = await ctx.db
    .query("agents")
    .withIndex("by_status_and_scheduledEnabled_and_scanSlot", (query) =>
      query
        .eq("status", "active")
        .eq("scheduled.enabled", true)
        .lt("scanSlot", start),
    )
    .take(room);
  return [...window, ...wrapped];
};

/** Choose which agents a tick should try to claim (SL-04, SL-07). */
export const scanTick = async (
  ctx: WakeQueryCtx,
  executionId: string,
  now: number,
): Promise<TickScan> => {
  const existing = await findExecutionRuns(ctx, executionId);
  if (existing.length > 0) {
    return { outcome: "replayed", runIds: existing.map((run) => run._id) };
  }
  const pacing = (await readModelConfiguration(ctx))?.pacing;
  if (
    pacing === undefined ||
    (await readModelControlState(ctx))?.globalPaused
  ) {
    return { outcome: "scanned", dueAgentIds: [] };
  }

  const agents = await readScanWindow(ctx, now);
  const waiting = await Promise.all(
    agents.map(async (agent) => ({
      agent,
      lastActionAt: await readLastActionAt(ctx, agent._id),
    })),
  );
  const due = waiting.filter(
    ({ agent, lastActionAt }) =>
      !isCoolingDown(agent, pacing, lastActionAt, now),
  );
  due.sort(
    (left, right) =>
      (left.lastActionAt ?? -1) - (right.lastActionAt ?? -1) ||
      (left.agent._id < right.agent._id ? -1 : 1),
  );
  return { outcome: "scanned", dueAgentIds: due.map(({ agent }) => agent._id) };
};

export const createClaimTickAgentHandler =
  (readAccountState: AccountStateReader, readProvider: ReadModelProvider) =>
  async (
    ctx: GenericMutationCtx<GenericDataModel>,
    { agentId, executionId, claimedPostIds }: TickClaimArgs,
  ): Promise<ScheduledWakeClaimResult> => {
    const wakeCtx = ctx as unknown as WakeMutationCtx;
    const now = Date.now();
    const claim = await claimScheduledWake(
      wakeCtx,
      readAccountState,
      {
        agentId,
        requestKey: `${requestKeyPrefix(executionId)}:${agentId}`,
        claimedPostIds: new Set(claimedPostIds),
      },
      now,
      readProvider() !== undefined,
    );
    if (claim.outcome === "claimed") {
      await reserveAndScheduleDrive(wakeCtx, claim.runId, now, (drive) =>
        ctx.scheduler.runAfter(0, driveReference, drive),
      );
    }
    return claim;
  };

const scanReference = makeFunctionReference<
  "query",
  { executionId: string },
  TickScan
>("wakeScheduler:scanTickInternal");
const claimReference = makeFunctionReference<
  "mutation",
  TickClaimArgs,
  ScheduledWakeClaimResult
>("wakeScheduler:claimTickAgentInternal");

/**
 * One tick (SL-04): scan once, then claim due agents one transaction at a time
 * until the action bound is met.
 */
export const runTick = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation">,
  executionId: string,
): Promise<TickResult> => {
  const scan = await ctx.runQuery(scanReference, { executionId });
  if (scan.outcome === "replayed") {
    return { runIds: scan.runIds, failedAgentIds: [] };
  }
  const runIds: AgentRunId[] = [];
  const failedAgentIds: AgentId[] = [];
  const claimedPostIds: PostId[] = [];
  for (const agentId of scan.dueAgentIds) {
    if (runIds.length === pacingLimits.MAX_TICK_ACTIONS) break;
    try {
      const claim = await ctx.runMutation(claimReference, {
        agentId,
        executionId,
        claimedPostIds,
      });
      if (claim.outcome === "skipped") continue;
      runIds.push(claim.runId);
      if (claim.outcome === "claimed") {
        claimedPostIds.push(...claim.threadPostIds);
      }
    } catch {
      // Convex logs the failed transaction; the other agents still get a turn.
      failedAgentIds.push(agentId);
    }
  }
  return { runIds, failedAgentIds };
};

/** `requestId` stands in when Convex gives a cron run no scheduled function id. */
export const runTickHandler = async (
  ctx: GenericActionCtx<GenericDataModel>,
): Promise<TickResult> => {
  const { scheduledFunctionId, requestId } =
    await ctx.meta.getRequestMetadata();
  return runTick(ctx, scheduledFunctionId ?? requestId);
};
