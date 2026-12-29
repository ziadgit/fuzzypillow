import { effectiveCooldownMs } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import { readLastActionAt } from "./agentScheduling";
import { isAccountActive, type AccountStateReader } from "./identity";
import type { PostId } from "./publicOrder";
import { readModelConfiguration } from "./wakeBudget";
import {
  buildOwnerClaimPayload,
  checkStandingWakeGates,
  findRunByRequestKey,
  selectWakeCandidates,
  type StandingWakeGates,
  type WakeCandidateSelection,
} from "./wakeClaim";
import {
  evaluateModerationWakeGate,
  insertClaimedAgentRun,
  priorRunCount,
  requireSafeInteger,
  requireText,
  wakeLimits,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";
import { MIXED_WAKE_PROMPT_VERSION, mixedWakeThreadsLead } from "./wakePrompt";
import {
  copyConversationThreads,
  selectConversationThreads,
} from "./wakeThreads";

type AgentId = WakeDataModel["agents"]["document"]["_id"];
type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];
type PacingPolicy = NonNullable<
  WakeDataModel["modelConfiguration"]["document"]["pacing"]
>;

/** Internal only: no client ever sees why a scheduled claim was skipped. */
export type ScheduledSkipReason =
  | Extract<StandingWakeGates, { outcome: "blocked" }>["reason"]
  | "owner_inactive"
  | "moderation_hold"
  | "not_participating"
  | "pacing_unconfigured"
  | "cooling_down"
  | "budget_unavailable"
  | "shelf_scan_exceeded"
  | "no_eligible_candidates";

export type ScheduledWakeClaimResult =
  | {
      outcome: "claimed";
      runId: AgentRunId;
      /** Threads set aside for this run, so the rest of the tick skips them. */
      threadPostIds: PostId[];
    }
  | { outcome: "existing"; runId: AgentRunId }
  | { outcome: "skipped"; reason: ScheduledSkipReason };

const skipped = (reason: ScheduledSkipReason): ScheduledWakeClaimResult => ({
  outcome: "skipped",
  reason,
});

/** Whether the agent must still wait since its last share or comment. */
export const isCoolingDown = (
  agent: Pick<WakeDataModel["agents"]["document"], "scheduled">,
  pacing: PacingPolicy,
  lastActionAt: number | undefined,
  now: number,
): boolean =>
  lastActionAt !== undefined &&
  now - lastActionAt <
    effectiveCooldownMs(pacing.cooldownFloorMs, agent.scheduled?.cooldownMs);

const selectShelf = async (
  ctx: WakeMutationCtx,
  agent: WakeDataModel["agents"]["document"],
): Promise<
  WakeCandidateSelection | { outcome: "blocked"; reason: "shelf_scan_exceeded" }
> => {
  try {
    return await selectWakeCandidates(ctx, agent);
  } catch (error) {
    if (
      error instanceof WakeModelError &&
      error.code === "shelf_scan_exceeded"
    ) {
      return { outcome: "blocked", reason: "shelf_scan_exceeded" };
    }
    throw error;
  }
};

/**
 * Claim one due agent for the scheduler (SL-04, SL-05). A closed gate writes
 * nothing at all; success writes one `claimed` run and no reservation. The run
 * stores copies of its threads, and needs an article or a thread to exist.
 */
export const claimScheduledWake = async (
  ctx: WakeMutationCtx,
  readAccountState: AccountStateReader,
  args: {
    agentId: AgentId;
    requestKey: string;
    claimedPostIds?: ReadonlySet<PostId>;
  },
  now: number,
  providerReady: boolean,
): Promise<ScheduledWakeClaimResult> => {
  requireSafeInteger(now, "now");
  const requestKey = requireText(
    args.requestKey,
    "requestKey",
    wakeLimits.MAX_REQUEST_KEY_CHARS,
  );
  const agent = await ctx.db.get("agents", args.agentId);
  if (agent === null) return skipped("agent_not_active");
  const existing = await findRunByRequestKey(ctx, agent._id, requestKey);
  if (existing !== null) return { outcome: "existing", runId: existing._id };

  if (!(await isAccountActive(ctx, readAccountState, agent.ownerSubjectId))) {
    return skipped("owner_inactive");
  }
  if (evaluateModerationWakeGate(agent, "scheduled").held) {
    return skipped("moderation_hold");
  }
  if (!agent.scheduled?.enabled) return skipped("not_participating");
  const pacing = (await readModelConfiguration(ctx))?.pacing;
  if (pacing === undefined) return skipped("pacing_unconfigured");
  const lastActionAt = await readLastActionAt(ctx, agent._id);
  if (isCoolingDown(agent, pacing, lastActionAt, now)) {
    return skipped("cooling_down");
  }

  const gates = await checkStandingWakeGates(ctx, agent, now, providerReady);
  if (gates.outcome === "blocked") return skipped(gates.reason);
  if (!gates.hasBudget) return skipped("budget_unavailable");

  const shelf = await selectShelf(ctx, agent);
  if (
    shelf.outcome === "blocked" &&
    shelf.reason === "shelf_scan_exceeded"
  ) {
    return skipped(shelf.reason);
  }
  const threads = await copyConversationThreads(
    ctx,
    await selectConversationThreads(
      ctx,
      agent,
      pacing,
      now,
      args.claimedPostIds,
    ),
  );
  if (shelf.outcome === "blocked" && threads.length === 0) {
    return skipped(shelf.reason);
  }

  const { runId } = await insertClaimedAgentRun(
    ctx,
    {
      agentId: agent._id,
      ownerSubjectId: agent.ownerSubjectId,
      requestKey,
      trigger: "scheduled",
      wakeKind: "scheduled_mixed",
      candidateArticleIds:
        shelf.outcome === "selected" ? shelf.candidateArticleIds : [],
      claimPayload: {
        ...buildOwnerClaimPayload(agent),
        promptVersion: MIXED_WAKE_PROMPT_VERSION,
      },
      ...(threads.length > 0 && {
        conversationPayload: {
          promptVersion: MIXED_WAKE_PROMPT_VERSION,
          threadsLead: mixedWakeThreadsLead(priorRunCount(agent)),
          threads,
        },
      }),
    },
    now,
  );
  return {
    outcome: "claimed",
    runId,
    threadPostIds: threads.map(({ postId }) => postId),
  };
};
