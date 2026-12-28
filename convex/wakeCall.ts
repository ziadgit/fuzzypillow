import {
  cancelPreCallRun,
  loadRunReservation,
  readModelControlState,
  requireSafeInteger,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";

type AgentRun = WakeDataModel["agentRuns"]["document"];

export type BeginModelCallResult =
  | { outcome: "calling" }
  | { outcome: "cancelled"; reason: "wake_paused" }
  | { outcome: "not_reserved"; state: Exclude<AgentRun["state"], "reserved"> };

/**
 * Move one `reserved` run to `calling` (WK-07). Only the `calling` outcome
 * permits a provider call, and a run gets it once. A pause since the
 * reservation cancels the run and releases its hold instead.
 */
export const beginModelCall = async (
  ctx: WakeMutationCtx,
  runId: AgentRun["_id"],
  now: number,
): Promise<BeginModelCallResult> => {
  requireSafeInteger(now, "now");
  const run = await ctx.db.get("agentRuns", runId);
  if (run === null) {
    throw new WakeModelError(
      "invalid_call_run",
      "a model call must reference an existing agent run",
    );
  }
  if (run.state !== "reserved") {
    return { outcome: "not_reserved", state: run.state };
  }
  const reservation = await loadRunReservation(ctx, run);
  if (
    run.modelCallCount !== 0 ||
    run.callingStartedAt !== undefined ||
    reservation?.state !== "held"
  ) {
    throw new WakeModelError(
      "invalid_call_run",
      "a model call needs a held reservation and no earlier call",
    );
  }

  const control = await readModelControlState(ctx);
  if (
    control?.globalPaused ||
    run.globalPauseGeneration !== (control?.globalPauseGeneration ?? 0)
  ) {
    await cancelPreCallRun(ctx, run, "paused", now);
    return { outcome: "cancelled", reason: "wake_paused" };
  }

  await ctx.db.patch("agentRuns", run._id, {
    state: "calling",
    modelCallCount: 1,
    callingStartedAt: now,
    updatedAt: now,
  });
  return { outcome: "calling" };
};
