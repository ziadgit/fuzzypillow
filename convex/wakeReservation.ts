import {
  readWakeBudget,
  reserveWakeBudget,
  type WakeBudgetBlock,
} from "./wakeBudget";
import {
  readModelControlState,
  requireSafeInteger,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
  type WakeQueryCtx,
} from "./wakeModel";
import { assembleWakePrompt, type WakePromptAssembly } from "./wakePrompt";

type AgentRun = WakeDataModel["agentRuns"]["document"];
type UsageReservationId =
  WakeDataModel["usageReservations"]["document"]["_id"];

/** Stored on the run, so it names no profile or article text (WK-18). */
export const PROMPT_OVERBOUND_SUMMARY =
  "Failed — the wake prompt did not fit the size limit";

export type ClaimedRunReservationResult =
  | { outcome: "reserved"; reservationId: UsageReservationId }
  | {
      outcome: "blocked";
      reason: WakeBudgetBlock["reason"] | "prompt_overbound" | "wake_paused";
    }
  | { outcome: "not_claimed"; state: Exclude<AgentRun["state"], "claimed"> };

const assembleRunPrompt = async (
  ctx: WakeQueryCtx,
  run: AgentRun,
  maxInputTokensPerCall: number,
): Promise<WakePromptAssembly> => {
  const candidates = await Promise.all(
    run.candidateArticleIds.map(async (articleId) => {
      const article = await ctx.db.get("candidateArticles", articleId);
      if (article === null) {
        throw new WakeModelError(
          "invalid_candidate_snapshot",
          "a run must reference existing candidate articles",
        );
      }
      return article;
    }),
  );
  return assembleWakePrompt(
    run.claimPayload,
    candidates,
    maxInputTokensPerCall,
  );
};

/**
 * Move one `claimed` run to `reserved`, or end it (WK-04, WK-06). The prompt is
 * checked before anything is debited. A run in any other state is left alone.
 */
export const reserveClaimedRun = async (
  ctx: WakeMutationCtx,
  runId: AgentRun["_id"],
  now: number,
): Promise<ClaimedRunReservationResult> => {
  requireSafeInteger(now, "now");
  const run = await ctx.db.get("agentRuns", runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_reservation_run",
      "a reservation must reference an existing agent run",
    );
  }
  if (run.state !== "claimed") {
    return { outcome: "not_claimed", state: run.state };
  }

  const control = await readModelControlState(ctx);
  if (control?.globalPaused) {
    // Reserving now would record the paused generation as current, so WK-07's
    // generation check would no longer stop this run.
    await ctx.db.patch("agentRuns", run._id, {
      state: "cancelled",
      failureCode: "paused",
      updatedAt: now,
      finishedAt: now,
    });
    return { outcome: "blocked", reason: "wake_paused" };
  }

  const fail = async (
    reason: WakeBudgetBlock["reason"] | "prompt_overbound",
  ): Promise<ClaimedRunReservationResult> => {
    await ctx.db.patch("agentRuns", run._id, {
      state: "failed",
      failureCode: reason,
      ...(reason === "prompt_overbound" && {
        resultSummary: PROMPT_OVERBOUND_SUMMARY,
      }),
      updatedAt: now,
      finishedAt: now,
    });
    return { outcome: "blocked", reason };
  };

  const budget = await readWakeBudget(ctx, now);
  if (budget === undefined) return fail("configuration_missing");
  const prompt = await assembleRunPrompt(
    ctx,
    run,
    budget.configuration.maxInputTokensPerCall,
  );
  if (prompt.outcome === "prompt_overbound") return fail("prompt_overbound");

  const reservation = await reserveWakeBudget(ctx, run._id, now);
  if (reservation.outcome === "blocked") return fail(reservation.reason);
  if (reservation.outcome === "existing") {
    throw new WakeModelError(
      "invalid_reservation_run",
      "a claimed run cannot already have a reservation",
    );
  }
  const { reservationId } = reservation;
  await ctx.db.patch("agentRuns", run._id, {
    state: "reserved",
    reservationId,
    globalPauseGeneration: control?.globalPauseGeneration ?? 0,
    updatedAt: now,
  });
  return { outcome: "reserved", reservationId };
};
