import { candidateWindow } from "../lib/es6/src/Rescript/WakeSelection.res.mjs";
import { requireValidAgentProfile } from "./agentProfileModel";
import {
  requireReader,
  type DenialCode,
  type IdentityResolver,
} from "./identity";
import { checkWakeBudget, readModelConfiguration } from "./wakeBudget";
import { periodKey } from "./wakeCost";
import {
  evaluateModerationWakeGate,
  insertAgentRun,
  insertClaimedAgentRun,
  priorRunCount,
  readModelControlState,
  requireSafeInteger,
  requireText,
  wakeLimits,
  WakeModelError,
  type ClaimPayloadInput,
  type WakeDataModel,
  type WakeMutationCtx,
  type WakeQueryCtx,
} from "./wakeModel";

type AgentDocument = WakeDataModel["agents"]["document"];
type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];
type ArticleId = WakeDataModel["candidateArticles"]["document"]["_id"];

/** Names the prompt contract an owner wake is assembled under (WK-04). */
export const OWNER_WAKE_PROMPT_VERSION = "fuzzypillow-wake-v1";

export type WakeCandidateSelection =
  | { outcome: "selected"; candidateArticleIds: ArticleId[] }
  | { outcome: "blocked"; reason: "no_eligible_candidates" };

/**
 * Choose this wake's shelf window (WK-02). Call it in the claim transaction
 * before the run is inserted, because inserting the run moves the rotation on.
 */
export const selectWakeCandidates = async (
  ctx: WakeQueryCtx,
  agent: Pick<AgentDocument, "_id" | "runCount">,
): Promise<WakeCandidateSelection> => {
  const shelf = await ctx.db
    .query("candidateArticles")
    .withIndex("by_status_and_orderKey", (query) => query.eq("status", "active"))
    .order("asc")
    .take(wakeLimits.MAX_SHELF_SELECTION_SCAN + 1);
  if (shelf.length > wakeLimits.MAX_SHELF_SELECTION_SCAN) {
    throw new WakeModelError(
      "shelf_scan_exceeded",
      "the active shelf is larger than one wake may read",
    );
  }

  const activeShares = await Promise.all(
    shelf.map((article) =>
      ctx.db
        .query("posts")
        .withIndex("by_agentId_and_articleId_and_deletedAt", (query) =>
          query
            .eq("agentId", agent._id)
            .eq("articleId", article._id)
            .eq("deletedAt", undefined),
        )
        .first(),
    ),
  );
  const eligible = shelf
    .filter((_, index) => activeShares[index] === null)
    .map((article) => article._id);
  if (eligible.length === 0) {
    return { outcome: "blocked", reason: "no_eligible_candidates" };
  }
  return {
    outcome: "selected",
    candidateArticleIds: candidateWindow(
      eligible,
      priorRunCount(agent),
      wakeLimits.MAX_CANDIDATES_PER_WAKE,
    ),
  };
};

/**
 * Copy the stored profile into a run (WK-03). The whole profile is validated
 * again, so a stored value that no longer passes throws instead of being copied.
 */
export const buildOwnerClaimPayload = (
  agent: Pick<
    AgentDocument,
    "displayName" | "findMe" | "tasteControls" | "advancedPersonality"
  >,
): ClaimPayloadInput => {
  const { findMe, tasteControls, advancedPersonality } =
    requireValidAgentProfile({
      displayName: agent.displayName,
      findMe: agent.findMe,
      tasteControls: agent.tasteControls,
      ...(agent.advancedPersonality === undefined
        ? {}
        : { advancedPersonality: agent.advancedPersonality }),
    });
  return {
    promptVersion: OWNER_WAKE_PROMPT_VERSION,
    profile: {
      findMe,
      tasteControls,
      ...(advancedPersonality === undefined ? {} : { advancedPersonality }),
    },
  };
};

/** Gates that end the wake with one failed run instead of a pure denial (WK-01). */
type RecordedBlockReason =
  | "moderation_hold"
  | "action_cap_reached"
  | "budget_unavailable";

type DeniedReason =
  | DenialCode
  | "agent_not_active"
  | "wake_paused"
  | "configuration_missing"
  | "wake_in_flight"
  | "no_eligible_candidates";

/** Gates 2 to 6 without the moderation hold, which each trigger handles itself. */
export type StandingWakeGates =
  | {
      outcome: "blocked";
      reason:
        | "agent_not_active"
        | "wake_paused"
        | "configuration_missing"
        | "wake_in_flight"
        | "action_cap_reached";
    }
  | { outcome: "open"; hasBudget: boolean };

export type OwnerWakeClaimResult =
  | { outcome: "claimed"; runId: AgentRunId }
  | { outcome: "existing"; runId: AgentRunId }
  | { outcome: "blocked"; reason: DeniedReason }
  | { outcome: "blocked"; reason: RecordedBlockReason; runId: AgentRunId };

const denied = (reason: DeniedReason): OwnerWakeClaimResult => ({
  outcome: "blocked",
  reason,
});

/**
 * The configured daily limit, which an agent's own value can only lower (WK-15).
 * Undefined when either value is absent or unusable, so the claim fails closed.
 */
const readDailyActionLimit = async (
  ctx: WakeQueryCtx,
  agent: AgentDocument,
): Promise<number | undefined> => {
  const configured = (await readModelConfiguration(ctx))
    ?.perAgentDailyActionLimit;
  if (configured === undefined) return undefined;
  const limit = Math.min(
    configured,
    agent.configuredDailyActionLimit ?? configured,
  );
  return Number.isSafeInteger(configured) &&
    Number.isSafeInteger(limit) &&
    limit > 0
    ? limit
    : undefined;
};

const hasUnfinishedRun = async (
  ctx: WakeQueryCtx,
  agentId: AgentDocument["_id"],
): Promise<boolean> => {
  for (const state of [
    "claimed",
    "reserved",
    "calling",
    "usage_unknown",
  ] as const) {
    const run = await ctx.db
      .query("agentRuns")
      .withIndex("by_agentId_and_state", (query) =>
        query.eq("agentId", agentId).eq("state", state),
      )
      .first();
    if (run !== null) return true;
  }
  return false;
};

/** Reads no more than `limit` runs, all from the UTC day that holds `now`. */
const hasReachedDailyLimit = async (
  ctx: WakeQueryCtx,
  agentId: AgentDocument["_id"],
  limit: number,
  dayKey: string,
): Promise<boolean> => {
  const actions = await ctx.db
    .query("agentRuns")
    .withIndex(
      "by_agentId_and_state_and_actionCount_and_createdAt",
      (query) =>
        query
          .eq("agentId", agentId)
          .eq("state", "succeeded")
          .eq("actionCount", 1)
          .gte("createdAt", Date.parse(dayKey)),
    )
    .take(limit);
  return actions.length === limit;
};

/** The run this agent already has under a request key, or null. */
export const findRunByRequestKey = (
  ctx: WakeQueryCtx,
  agentId: AgentDocument["_id"],
  requestKey: string,
) =>
  ctx.db
    .query("agentRuns")
    .withIndex("by_agentId_and_requestKey", (query) =>
      query.eq("agentId", agentId).eq("requestKey", requestKey),
    )
    .unique();

/**
 * The gates owner and scheduled wakes share, in WK-01's order. Writes nothing.
 * Budget capacity is read here but reported apart, because it blocks last.
 */
export const checkStandingWakeGates = async (
  ctx: WakeQueryCtx,
  agent: AgentDocument,
  now: number,
  providerReady: boolean,
): Promise<StandingWakeGates> => {
  if (agent.status !== "active") {
    return { outcome: "blocked", reason: "agent_not_active" };
  }
  if ((await readModelControlState(ctx))?.globalPaused) {
    return { outcome: "blocked", reason: "wake_paused" };
  }

  const budget = await checkWakeBudget(ctx, agent._id, now);
  const dailyLimit = await readDailyActionLimit(ctx, agent);
  const dayKey = periodKey("utc_day", now);
  if (
    !providerReady ||
    (budget.outcome === "blocked" &&
      budget.reason === "configuration_missing") ||
    dailyLimit === undefined ||
    dayKey === undefined
  ) {
    return { outcome: "blocked", reason: "configuration_missing" };
  }
  if (await hasUnfinishedRun(ctx, agent._id)) {
    return { outcome: "blocked", reason: "wake_in_flight" };
  }
  if (await hasReachedDailyLimit(ctx, agent._id, dailyLimit, dayKey)) {
    return { outcome: "blocked", reason: "action_cap_reached" };
  }
  return { outcome: "open", hasBudget: budget.outcome === "available" };
};

/**
 * Claim one owner wake (WK-01): run gates 1 to 8 in order, then write one
 * `claimed` run. It reserves nothing and builds no prompt. An over-bound shelf
 * throws `shelf_scan_exceeded` and records nothing. Without a provider to call,
 * gate 4 denies the wake as `configuration_missing`.
 */
export const claimOwnerWake = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  args: { agentId: string; requestKey: string },
  now: number,
  providerReady: boolean,
): Promise<OwnerWakeClaimResult> => {
  requireSafeInteger(now, "now");
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) return denied(reader.code);
  const agentId = ctx.db.normalizeId("agents", args.agentId);
  const agent = agentId === null ? null : await ctx.db.get("agents", agentId);
  if (agent === null || agent.ownerSubjectId !== reader.subjectId) {
    // Missing and cross-owner agents are deliberately indistinguishable.
    return denied("denied");
  }
  const requestKey = requireText(
    args.requestKey,
    "requestKey",
    wakeLimits.MAX_REQUEST_KEY_CHARS,
  );

  const existing = await findRunByRequestKey(ctx, agent._id, requestKey);
  if (existing !== null) return { outcome: "existing", runId: existing._id };

  const runFields = {
    agentId: agent._id,
    ownerSubjectId: agent.ownerSubjectId,
    requestKey,
    trigger: "owner" as const,
    wakeKind: "owner_shelf" as const,
  };
  const recordFailure = async (
    reason: RecordedBlockReason,
    claimPayload: ClaimPayloadInput,
    candidateArticleIds: ArticleId[] = [],
  ): Promise<OwnerWakeClaimResult> => ({
    outcome: "blocked",
    reason,
    runId: await insertAgentRun(ctx, {
      ...runFields,
      state: "failed",
      failureCode: reason,
      candidateArticleIds,
      modelCallCount: 0,
      actionCount: 0,
      claimPayload,
      createdAt: now,
      updatedAt: now,
      finishedAt: now,
    }),
  });

  if (evaluateModerationWakeGate(agent, "owner").held) {
    // The held name may break today's naming rule, and the payload omits it.
    return recordFailure(
      "moderation_hold",
      buildOwnerClaimPayload({ ...agent, displayName: "Held agent" }),
    );
  }

  const gates = await checkStandingWakeGates(ctx, agent, now, providerReady);
  if (gates.outcome === "blocked" && gates.reason !== "action_cap_reached") {
    return denied(gates.reason);
  }
  const claimPayload = buildOwnerClaimPayload(agent);
  if (gates.outcome === "blocked") {
    return recordFailure("action_cap_reached", claimPayload);
  }
  const selection = await selectWakeCandidates(ctx, agent);
  if (selection.outcome === "blocked") return denied(selection.reason);
  const { candidateArticleIds } = selection;
  if (!gates.hasBudget) {
    return recordFailure(
      "budget_unavailable",
      claimPayload,
      candidateArticleIds,
    );
  }

  const { runId } = await insertClaimedAgentRun(
    ctx,
    { ...runFields, candidateArticleIds, claimPayload },
    now,
  );
  return { outcome: "claimed", runId };
};
