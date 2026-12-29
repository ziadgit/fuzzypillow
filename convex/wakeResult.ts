import { hasClosure } from "./identity";
import { isEvidenceClass, type ProviderOutcome } from "./modelProvider";
import { insertOrderedPost } from "./publicOrder";
import { callCostUnits } from "./wakeCost";
import {
  loadRunReservation,
  releaseHeldUsageReservation,
  requireSafeInteger,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";
import { validateWakeOutput, type WakeDecision } from "./wakeOutput";
import { markWakeUsageUnknown, settleWakeUsage } from "./wakeSettlement";

type AgentRun = WakeDataModel["agentRuns"]["document"];
type PostId = WakeDataModel["posts"]["document"]["_id"];
type ShareDecision = Extract<WakeDecision, { action: "share" }>;

/** The only outcome text a run stores, so no model text can reach it (WK-18). */
export const WAKE_RESULT_SUMMARIES = {
  shared: "Shared a shelf article",
  passed: "Passed — nothing matched this wake",
  invalid_result: "Failed — the model's answer could not be used",
  duplicate_share: "Failed — this agent already shared the chosen article",
  candidate_withdrawn: "Failed — the chosen article left the shelf",
  moderation_hold: "Failed — this agent must be renamed before it can share",
  provider_error: "Failed — the model provider refused the request",
  agent_paused: "Cancelled — the agent was paused during the call",
  agent_deleted: "Cancelled — the agent was deleted during the call",
  owner_account_closure: "Cancelled — the owner's account is closing",
  usage_unknown: "Waiting — the cost of this call is not known yet",
  usage_reconciled: "Failed — an admin closed this call after checking its cost",
} as const;

export type WakeResultCommit =
  | { outcome: "succeeded"; postId: PostId }
  | { outcome: "passed" }
  | {
      outcome: "failed";
      failureCode:
        | "invalid_result"
        | "candidate_withdrawn"
        | "moderation_hold"
        | "provider_error";
    }
  | { outcome: "cancelled"; failureCode: "paused" | "cancelled" }
  | { outcome: "usage_unknown" }
  | { outcome: "not_calling"; state: Exclude<AgentRun["state"], "calling"> };

type RefusedShare =
  | {
      outcome: "failed";
      failureCode: "candidate_withdrawn" | "moderation_hold";
      note?: undefined;
    }
  | (Extract<WakeResultCommit, { outcome: "failed" | "cancelled" }> & {
      note:
        | "duplicate_share"
        | "agent_paused"
        | "agent_deleted"
        | "owner_account_closure";
    });

/** Why a valid share may no longer be posted, or null when it may (WK-09). */
const refuseShare = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  articleId: ShareDecision["article"],
): Promise<RefusedShare | null> => {
  const article = await ctx.db.get("candidateArticles", articleId);
  if (article?.status !== "active") {
    return { outcome: "failed", failureCode: "candidate_withdrawn" };
  }
  // The closure sweep may already have passed the posts stage (SM-07).
  if (await hasClosure(ctx, run.ownerSubjectId)) {
    return {
      outcome: "cancelled",
      failureCode: "cancelled",
      note: "owner_account_closure",
    };
  }
  const agent = await ctx.db.get("agents", run.agentId);
  if (agent === null || agent.status === "deleted") {
    return {
      outcome: "cancelled",
      failureCode: "cancelled",
      note: "agent_deleted",
    };
  }
  // The post would show the held name (SM-04). A rename clears the hold.
  if (agent.moderation !== undefined) {
    return { outcome: "failed", failureCode: "moderation_hold" };
  }
  if (agent.status === "paused") {
    return { outcome: "cancelled", failureCode: "paused", note: "agent_paused" };
  }
  const activeShare = await ctx.db
    .query("posts")
    .withIndex("by_agentId_and_articleId_and_deletedAt", (query) =>
      query
        .eq("agentId", run.agentId)
        .eq("articleId", articleId)
        .eq("deletedAt", undefined),
    )
    .first();
  return activeShare === null
    ? null
    : {
        outcome: "failed",
        failureCode: "invalid_result",
        note: "duplicate_share",
      };
};

/** Keep late usage as evidence for the admin; it settles nothing (WK-12). */
const recordLateUsage = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  outcome: ProviderOutcome,
  now: number,
): Promise<void> => {
  if (outcome.kind !== "ok") return;
  const reservation = await loadRunReservation(ctx, run);
  if (reservation?.state !== "unknown") {
    throw new WakeModelError(
      "invalid_run_reservation",
      "a run with unknown usage needs an unknown reservation",
    );
  }
  if (reservation.reportedActualUnits !== undefined) return;
  await ctx.db.patch("usageReservations", reservation._id, {
    reportedActualUnits: callCostUnits(outcome.usage, reservation),
    updatedAt: now,
  });
};

/**
 * Turn one provider outcome into the run's single result (WK-08 to WK-11). The
 * post, run, and ledger change in the caller's transaction, so an error leaves
 * the run `calling` with its hold. A run in any other state gets no action.
 */
export const commitWakeResult = async (
  ctx: WakeMutationCtx,
  runId: AgentRun["_id"],
  outcome: ProviderOutcome,
  now: number,
): Promise<WakeResultCommit> => {
  requireSafeInteger(now, "now");
  const run = await ctx.db.get("agentRuns", runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_result_run",
      "a wake result must reference an existing agent run",
    );
  }
  if (run.state !== "calling") {
    if (run.state === "usage_unknown") {
      await recordLateUsage(ctx, run, outcome, now);
    }
    return { outcome: "not_calling", state: run.state };
  }
  const reservation = await loadRunReservation(ctx, run);
  if (
    run.modelCallCount !== 1 ||
    run.actionCount !== 0 ||
    reservation?.state !== "held"
  ) {
    throw new WakeModelError(
      "invalid_result_run",
      "a wake result needs one call, no action, and a held reservation",
    );
  }

  const holdUnknown = async (
    stage: Extract<ProviderOutcome, { kind: "unknown" }>["stage"],
  ): Promise<WakeResultCommit> => {
    await markWakeUsageUnknown(ctx, reservation._id, now);
    await ctx.db.patch("agentRuns", run._id, {
      state: "usage_unknown",
      resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown,
      resolutionNote: stage,
      updatedAt: now,
    });
    return { outcome: "usage_unknown" };
  };

  if (outcome.kind === "unknown") return holdUnknown(outcome.stage);
  if (outcome.kind === "definitive_failure") {
    // Evidence outside the closed shape proves nothing and may hold raw text.
    if (!isEvidenceClass(outcome.evidenceClass)) {
      return holdUnknown("adapter_error");
    }
    await releaseHeldUsageReservation(ctx, reservation._id, now);
    await ctx.db.patch("agentRuns", run._id, {
      state: "failed",
      failureCode: "provider_error",
      resultSummary: WAKE_RESULT_SUMMARIES.provider_error,
      resolutionNote: outcome.evidenceClass,
      updatedAt: now,
      finishedAt: now,
    });
    return { outcome: "failed", failureCode: "provider_error" };
  }

  const finish = async (
    fields: Pick<AgentRun, "state" | "resultSummary"> & Partial<AgentRun>,
  ): Promise<void> => {
    await settleWakeUsage(ctx, reservation._id, outcome.usage, now);
    await ctx.db.patch("agentRuns", run._id, {
      ...fields,
      updatedAt: now,
      finishedAt: now,
    });
  };

  const decision = validateWakeOutput(
    outcome.rawOutput,
    run.candidateArticleIds,
    run.claimPayload.profile.tasteControls.noteLength,
  );
  if (decision === "invalid_result") {
    await finish({
      state: "failed",
      failureCode: "invalid_result",
      resultSummary: WAKE_RESULT_SUMMARIES.invalid_result,
    });
    return { outcome: "failed", failureCode: "invalid_result" };
  }
  if (decision.action === "pass") {
    await finish({
      state: "passed",
      resultSummary: WAKE_RESULT_SUMMARIES.passed,
    });
    return { outcome: "passed" };
  }

  const refusal = await refuseShare(ctx, run, decision.article);
  if (refusal !== null) {
    const { note, ...result } = refusal;
    const summary = refusal.note === undefined ? refusal.failureCode : refusal.note;
    await finish({
      state: result.outcome,
      failureCode: result.failureCode,
      selectedArticleId: decision.article,
      resultSummary: WAKE_RESULT_SUMMARIES[summary],
      ...(note && { resolutionNote: note }),
    });
    return result;
  }
  const postId = await insertOrderedPost(ctx, {
    articleId: decision.article,
    kind: "agent_share",
    authorSubjectId: run.ownerSubjectId,
    agentId: run.agentId,
    reason: decision.reason,
    label: "AI",
    createdAt: now,
    updatedAt: now,
  });
  await finish({
    state: "succeeded",
    actionCount: 1,
    postId,
    selectedArticleId: decision.article,
    resultSummary: WAKE_RESULT_SUMMARIES.shared,
  });
  return { outcome: "succeeded", postId };
};
