import { v } from "convex/values";
import {
  OwnedAgentQueryError,
  type AgentId,
  type AgentQueryCtx,
  type AgentQueryDataModel,
  type OwnedAgentQueryErrorCode,
} from "./agentProfileQueries";
import { requireReader, type IdentityResolver } from "./identity";
import { makePublicOrderKey } from "./publicOrder";
import { readModelConfiguration } from "./wakeBudget";
import { periodKey } from "./wakeCost";
import { wakeLimits } from "./wakeModel";
import { agentRunFailureCode } from "./wakeSchema";

type Agent = AgentQueryDataModel["agents"]["document"];
type AgentRun = AgentQueryDataModel["agentRuns"]["document"];

const OUTCOME_CLASSES = {
  claimed: "in_flight",
  reserved: "in_flight",
  calling: "in_flight",
  succeeded: "shared",
  passed: "passed",
  failed: "failed",
  usage_unknown: "usage_unknown",
  cancelled: "cancelled",
} as const satisfies Record<AgentRun["state"], string>;

type RealizedActionKind = "share" | "comment" | "pass";

export type OwnedAgentRun = {
  runId: AgentRun["_id"];
  createdAt: number;
  state: AgentRun["state"];
  outcomeClass: (typeof OUTCOME_CLASSES)[AgentRun["state"]];
  trigger: AgentRun["trigger"];
  wakeKind: AgentRun["wakeKind"];
  /** Only on a scheduled run that finished with a share, comment, or pass. */
  actionKind?: RealizedActionKind;
  resultSummary?: string;
  postId?: NonNullable<AgentRun["postId"]>;
  failureCode?: NonNullable<AgentRun["failureCode"]>;
  actualUnits?: number;
  currency?: string;
  minorUnitScale?: number;
};

export type OwnedAgentRunsPage = {
  items: OwnedAgentRun[];
  nextCursor: string | null;
};

/** `unavailable` means no budget period exists yet, so there is nothing to show. */
export type OwnedAgentUsage =
  | { state: "unavailable" }
  | {
      state: "available";
      periodKey: string;
      reservedUnits: number;
      settledUnits: number;
      perAgentHardLimitUnits: number;
      currency: string;
      minorUnitScale: number;
    };

export const ownedAgentRunsReturnsValidator = v.object({
  items: v.array(
    v.object({
      runId: v.id("agentRuns"),
      createdAt: v.number(),
      state: v.union(
        v.literal("claimed"),
        v.literal("reserved"),
        v.literal("calling"),
        v.literal("succeeded"),
        v.literal("passed"),
        v.literal("failed"),
        v.literal("usage_unknown"),
        v.literal("cancelled"),
      ),
      outcomeClass: v.union(
        v.literal("shared"),
        v.literal("passed"),
        v.literal("failed"),
        v.literal("cancelled"),
        v.literal("in_flight"),
        v.literal("usage_unknown"),
      ),
      trigger: v.union(v.literal("owner"), v.literal("scheduled")),
      wakeKind: v.union(
        v.literal("owner_shelf"),
        v.literal("scheduled_mixed"),
      ),
      actionKind: v.optional(
        v.union(v.literal("share"), v.literal("comment"), v.literal("pass")),
      ),
      resultSummary: v.optional(v.string()),
      postId: v.optional(v.id("posts")),
      failureCode: v.optional(agentRunFailureCode),
      actualUnits: v.optional(v.number()),
      currency: v.optional(v.string()),
      minorUnitScale: v.optional(v.number()),
    }),
  ),
  nextCursor: v.union(v.string(), v.null()),
});

export const ownedAgentUsageReturnsValidator = v.union(
  v.object({ state: v.literal("unavailable") }),
  v.object({
    state: v.literal("available"),
    periodKey: v.string(),
    reservedUnits: v.number(),
    settledUnits: v.number(),
    perAgentHardLimitUnits: v.number(),
    currency: v.string(),
    minorUnitScale: v.number(),
  }),
);

function fail(code: OwnedAgentQueryErrorCode, message: string): never {
  throw new OwnedAgentQueryError(code, message);
}

/** Missing, malformed, and cross-owner targets deny identically (IA-07). */
export const requireOwnedAgent = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
): Promise<Agent> => {
  const decision = await requireReader(ctx, resolver);
  if (!decision.allowed) {
    fail(decision.code, "agent access is not authorized");
  }
  const agentId = ctx.db.normalizeId("agents", rawAgentId);
  const agent = agentId === null ? null : await ctx.db.get("agents", agentId);
  if (agent === null || agent.ownerSubjectId !== decision.subjectId) {
    fail("denied", "agent is not available");
  }
  if (agent.status === "deleted") {
    fail("agent_deleted", "agent has been deleted");
  }
  return agent;
};

const cursorPrefix = (agentId: AgentId): string => `run-v1:${agentId}:`;

/** The cursor holds only the agent, date, and run id already shown to the owner. */
const decodeRunCursor = (
  ctx: AgentQueryCtx,
  agentId: AgentId,
  cursor: unknown,
): string => {
  const prefix = cursorPrefix(agentId);
  const match =
    typeof cursor === "string" &&
    cursor.length <= 256 &&
    cursor.startsWith(prefix)
      ? /^([0-9]{16}):([^:]+)$/.exec(cursor.slice(prefix.length))
      : null;
  const createdAt = Number(match?.[1]);
  const runId =
    match === null ? null : ctx.db.normalizeId("agentRuns", match[2]!);
  if (runId === null || !Number.isSafeInteger(createdAt)) {
    fail("cursor_invalid", "cursor is not a valid run history cursor");
  }
  return makePublicOrderKey(createdAt, runId);
};

const requireLimit = (limit: unknown): number => {
  if (limit === undefined) return wakeLimits.MAX_RUN_HISTORY_PAGE_ITEMS;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > wakeLimits.MAX_RUN_HISTORY_PAGE_ITEMS
  ) {
    fail("limit_invalid", "limit must be a positive bounded integer");
  }
  return limit;
};

/** A share records its article in the same commit; a comment never has one. */
const realizedActionKind = (run: AgentRun): RealizedActionKind | undefined => {
  if (run.trigger !== "scheduled") return undefined;
  if (run.state === "passed") return "pass";
  if (run.state !== "succeeded") return undefined;
  return run.selectedArticleId === undefined ? "comment" : "share";
};

/**
 * The post a comment run answered. The run itself never stores it, because
 * `agentRuns.postId` names a post the run created. A deleted comment or post
 * keeps its record, so the owner can still open the thread.
 */
const readCommentedPostId = async (
  ctx: AgentQueryCtx,
  run: AgentRun,
): Promise<OwnedAgentRun["postId"]> => {
  const comment = await ctx.db
    .query("comments")
    .withIndex("by_runId", (query) => query.eq("runId", run._id))
    .first();
  return comment?.authorKind === "agent" && comment.agentId === run.agentId
    ? comment.postId
    : undefined;
};

const projectRun = async (
  ctx: AgentQueryCtx,
  run: AgentRun,
): Promise<OwnedAgentRun> => {
  const reservation =
    run.reservationId === undefined
      ? null
      : await ctx.db.get("usageReservations", run.reservationId);
  const actionKind = realizedActionKind(run);
  const postId =
    run.postId ??
    (actionKind === "comment"
      ? await readCommentedPostId(ctx, run)
      : undefined);
  return {
    runId: run._id,
    createdAt: run.createdAt,
    state: run.state,
    outcomeClass: OUTCOME_CLASSES[run.state],
    trigger: run.trigger,
    wakeKind: run.wakeKind,
    ...(actionKind === undefined ? {} : { actionKind }),
    ...(run.resultSummary === undefined
      ? {}
      : { resultSummary: run.resultSummary }),
    ...(postId === undefined ? {} : { postId }),
    ...(run.failureCode === undefined ? {} : { failureCode: run.failureCode }),
    ...(reservation?.state === "settled" && reservation.runId === run._id
      ? {
          actualUnits: reservation.actualUnits,
          currency: reservation.currency,
          minorUnitScale: reservation.minorUnitScale,
        }
      : {}),
  };
};

/** One owned agent's runs, newest first with exact `(createdAt, _id)` ties. */
export const listOwnedAgentRuns = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  args: { agentId: string; cursor?: unknown; limit?: unknown },
): Promise<OwnedAgentRunsPage> => {
  const { _id: agentId } = await requireOwnedAgent(ctx, resolver, args.agentId);
  const limit = requireLimit(args.limit);
  const before =
    args.cursor === undefined
      ? null
      : decodeRunCursor(ctx, agentId, args.cursor);
  const runs = await ctx.db
    .query("agentRuns")
    .withIndex("by_agentId_and_orderKey", (query) => {
      const owned = query.eq("agentId", agentId);
      return before === null ? owned : owned.lt("orderKey", before);
    })
    .order("desc")
    .take(limit + 1);
  const page = runs.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map((run) => projectRun(ctx, run))),
    nextCursor:
      runs.length > limit && last !== undefined
        ? `${cursorPrefix(agentId)}${last.orderKey}`
        : null,
  };
};

/**
 * One owned agent's account for the period containing `now`. Before the first
 * reservation creates it, this shows the empty account that reservation would
 * create. An open subscription moves to a new period when the agent next wakes,
 * because every new run writes the agent record read here.
 */
export const readOwnedAgentUsage = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
  now: number,
): Promise<OwnedAgentUsage> => {
  const { _id: agentId } = await requireOwnedAgent(ctx, resolver, rawAgentId);
  const configuration = await readModelConfiguration(ctx);
  const key =
    configuration === null
      ? undefined
      : periodKey(configuration.budgetPeriodPolicy, now);
  if (configuration === null || key === undefined) {
    return { state: "unavailable" };
  }
  const account = await ctx.db
    .query("usageAccounts")
    .withIndex("by_agentId_and_periodKey", (query) =>
      query.eq("agentId", agentId).eq("periodKey", key),
    )
    .unique();
  return {
    state: "available",
    periodKey: key,
    reservedUnits: account?.reservedUnits ?? 0,
    settledUnits: account?.settledUnits ?? 0,
    perAgentHardLimitUnits:
      account?.hardLimitUnits ?? configuration.perAgentHardLimitUnitsPerPeriod,
    currency: account?.currency ?? configuration.currency,
    minorUnitScale: account?.minorUnitScale ?? configuration.minorUnitScale,
  };
};
