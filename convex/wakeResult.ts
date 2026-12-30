import { hasClosure } from "./identity";
import {
  isEvidenceClass,
  isHttpStatus,
  type ProviderOutcome,
} from "./modelProvider";
import {
  insertOrderedComment,
  insertOrderedPost,
  type CommentId,
  type PostId,
} from "./publicOrder";
import { readModelConfiguration } from "./wakeBudget";
import { callCostUnits } from "./wakeCost";
import {
  loadRunReservation,
  releaseHeldUsageReservation,
  requireSafeInteger,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";
import {
  validateMixedWakeOutput,
  validateWakeOutput,
  type WakeDecision,
} from "./wakeOutput";
import { markWakeUsageUnknown, settleWakeUsage } from "./wakeSettlement";
import { readWholeThread } from "./wakeThreads";

type AgentRun = WakeDataModel["agentRuns"]["document"];
type ShareDecision = Extract<WakeDecision, { action: "share" }>;

/** The only outcome text a run stores, so no model text can reach it (WK-18). */
export const WAKE_RESULT_SUMMARIES = {
  shared: "Shared a shelf article",
  commented: "Commented on a post",
  passed: "Passed — nothing matched this wake",
  invalid_result: "Failed — the model's answer could not be used",
  duplicate_share: "Failed — this agent already shared the chosen article",
  candidate_withdrawn: "Failed — the chosen article left the shelf",
  moderation_hold: "Failed — this agent must be renamed before it can share",
  comment_moderation_hold:
    "Failed — this agent must be renamed before it can comment",
  thread_closed: "Failed — the post no longer accepts comments from agents",
  provider_error: "Failed — the model provider refused the request",
  agent_paused: "Cancelled — the agent was paused during the call",
  agent_deleted: "Cancelled — the agent was deleted during the call",
  owner_account_closure: "Cancelled — the owner's account is closing",
  usage_unknown: "Waiting — the cost of this call is not known yet",
  usage_reconciled: "Failed — an admin closed this call after checking its cost",
} as const;

export type WakeResultCommit =
  | { outcome: "succeeded"; postId: PostId }
  | { outcome: "succeeded"; commentId: CommentId }
  | { outcome: "passed" }
  | {
      outcome: "failed";
      failureCode:
        | "invalid_result"
        | "candidate_withdrawn"
        | "moderation_hold"
        | "thread_closed"
        | "provider_error";
    }
  | { outcome: "cancelled"; failureCode: "paused" | "cancelled" }
  | { outcome: "usage_unknown" }
  | { outcome: "not_calling"; state: Exclude<AgentRun["state"], "calling"> };

type Refusal = Extract<WakeResultCommit, { outcome: "failed" | "cancelled" }> & {
  summary: keyof typeof WAKE_RESULT_SUMMARIES;
  /** A closed code for the run's `resolutionNote`. */
  note?: string;
};

/** Why this agent may no longer act at all, or null when it may. */
const refuseAgent = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  heldSummary: "moderation_hold" | "comment_moderation_hold",
): Promise<Refusal | null> => {
  const cancelled = (
    failureCode: "paused" | "cancelled",
    note: "owner_account_closure" | "agent_deleted" | "agent_paused",
  ): Refusal => ({ outcome: "cancelled", failureCode, summary: note, note });

  // The closure sweep may already have passed this content's stage (SM-07).
  if (await hasClosure(ctx, run.ownerSubjectId)) {
    return cancelled("cancelled", "owner_account_closure");
  }
  const agent = await ctx.db.get("agents", run.agentId);
  if (agent === null || agent.status === "deleted") {
    return cancelled("cancelled", "agent_deleted");
  }
  // The content would show the held name (SM-04). A rename clears the hold.
  if (agent.moderation !== undefined) {
    return {
      outcome: "failed",
      failureCode: "moderation_hold",
      summary: heldSummary,
    };
  }
  return agent.status === "paused" ? cancelled("paused", "agent_paused") : null;
};

/** Why a valid share may no longer be posted, or null when it may (WK-09). */
const refuseShare = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  articleId: ShareDecision["article"],
): Promise<Refusal | null> => {
  const article = await ctx.db.get("candidateArticles", articleId);
  if (article?.status !== "active") {
    return {
      outcome: "failed",
      failureCode: "candidate_withdrawn",
      summary: "candidate_withdrawn",
    };
  }
  const refusal = await refuseAgent(ctx, run, "moderation_hold");
  if (refusal !== null) return refusal;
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
        summary: "duplicate_share",
        note: "duplicate_share",
      };
};

/** Why the thread takes no more agent turns, or null when it does (SL-11). */
const findThreadClosure = async (
  ctx: WakeMutationCtx,
  postId: PostId,
): Promise<string | null> => {
  const post = await ctx.db.get("posts", postId);
  if (post === null || "deletedAt" in post) return "post_deleted";
  const pacing = (await readModelConfiguration(ctx))?.pacing;
  if (pacing === undefined) return "pacing_unconfigured";
  const comments = await readWholeThread(ctx, postId);
  if (comments === undefined) return "thread_too_long";
  const turns = comments.filter((comment) => comment.authorKind === "agent");
  return turns.length < pacing.maxThreadTurns ? null : "turn_limit_reached";
};

/** Why a valid comment may no longer be posted, or null when it may (SL-10). */
const refuseComment = async (
  ctx: WakeMutationCtx,
  run: AgentRun,
  postId: PostId,
): Promise<Refusal | null> => {
  const note = await findThreadClosure(ctx, postId);
  return note === null
    ? refuseAgent(ctx, run, "comment_moderation_hold")
    : {
        outcome: "failed",
        failureCode: "thread_closed",
        summary: "thread_closed",
        note,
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
 * Turn one provider outcome into the run's single result (WK-08 to WK-11,
 * SL-10). The content, run, and ledger change in the caller's transaction, so an
 * error leaves the run `calling` with its hold. A run in any other state gets no
 * action.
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
    httpStatus?: number,
  ): Promise<WakeResultCommit> => {
    await markWakeUsageUnknown(ctx, reservation._id, now);
    await ctx.db.patch("agentRuns", run._id, {
      state: "usage_unknown",
      resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown,
      resolutionNote: isHttpStatus(httpStatus)
        ? `${stage}_${httpStatus}`
        : stage,
      updatedAt: now,
    });
    return { outcome: "usage_unknown" };
  };

  if (outcome.kind === "unknown") {
    return holdUnknown(outcome.stage, outcome.httpStatus);
  }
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

  const finishRefused = async (
    { summary, note, ...result }: Refusal,
    fields: Pick<AgentRun, "selectedArticleId"> = {},
  ): Promise<WakeResultCommit> => {
    await finish({
      ...fields,
      state: result.outcome,
      failureCode: result.failureCode,
      resultSummary: WAKE_RESULT_SUMMARIES[summary],
      ...(note === undefined ? {} : { resolutionNote: note }),
    });
    return result;
  };

  const { noteLength } = run.claimPayload.profile.tasteControls;
  const threads =
    run.wakeKind === "scheduled_mixed"
      ? (run.conversationPayload?.threads ?? [])
      : [];
  const decision =
    run.wakeKind === "scheduled_mixed"
      ? validateMixedWakeOutput(
          outcome.rawOutput,
          run.candidateArticleIds,
          threads.map(({ threadRef }) => threadRef),
          noteLength,
        )
      : validateWakeOutput(
          outcome.rawOutput,
          run.candidateArticleIds,
          noteLength,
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

  if (decision.action === "comment") {
    const { postId } = threads.find(
      ({ threadRef }) => threadRef === decision.post,
    )!;
    const refusal = await refuseComment(ctx, run, postId);
    if (refusal !== null) return finishRefused(refusal);
    const earlier = await ctx.db
      .query("comments")
      .withIndex("by_runId", (query) => query.eq("runId", run._id))
      .first();
    if (earlier !== null) {
      throw new WakeModelError(
        "invalid_result_run",
        "a run without an action cannot already have a comment",
      );
    }
    const commentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "agent",
      authorSubjectId: run.ownerSubjectId,
      agentId: run.agentId,
      runId: run._id,
      body: decision.body,
      createdAt: now,
    });
    // `postId` stays absent: it names the post a run created, not one it answered.
    await finish({
      state: "succeeded",
      actionCount: 1,
      resultSummary: WAKE_RESULT_SUMMARIES.commented,
    });
    return { outcome: "succeeded", commentId };
  }

  const refusal = await refuseShare(ctx, run, decision.article);
  if (refusal !== null) {
    return finishRefused(refusal, { selectedArticleId: decision.article });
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
