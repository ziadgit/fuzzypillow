import { safetyLimits } from "./communityModel";
import { requireAdmin, type IdentityResolver } from "./identity";
import {
  loadRunReservation,
  releaseReservationHold,
  requireSafeInteger,
  wakeLimits,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";
import { WAKE_RESULT_SUMMARIES } from "./wakeResult";
import {
  markWakeUsageUnknown,
  settleReservationHold,
  type SettledReservation,
} from "./wakeSettlement";

type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];
type ReservationId = WakeDataModel["usageReservations"]["document"]["_id"];

export type MarkCallUsageUnknownArgs = {
  runId: AgentRunId;
  resolutionNote: string;
};
export type ReconcileUnknownUsageArgs = {
  reservationId: ReservationId;
  resolutionNote: string;
} & ({ decision: "settle"; actualUnits: number } | { decision: "release" });
export type ReconcileUnknownUsageResult =
  | SettledReservation
  | { state: "released" };

export type WakeRecoveryErrorCode =
  | "denied"
  | "recovery_invalid"
  | "reconciliation_invalid";

export class WakeRecoveryError extends Error {
  readonly code: WakeRecoveryErrorCode;

  constructor(code: WakeRecoveryErrorCode, message: string) {
    super(message);
    this.name = "WakeRecoveryError";
    this.code = code;
  }
}

function fail(code: WakeRecoveryErrorCode, message: string): never {
  throw new WakeRecoveryError(code, message);
}

const controlCharacters = /[\p{Cc}\p{Cf}]/u;

const requireOperator = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
): Promise<void> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) fail("denied", "administrator authorization is required");
};

const readFields = (
  rawArgs: unknown,
  code: WakeRecoveryErrorCode,
): Record<string, unknown> =>
  typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : fail(code, "arguments must be an object");

const requireNote = (value: unknown, code: WakeRecoveryErrorCode): string => {
  const note = typeof value === "string" ? value.trim() : "";
  if (
    note.length === 0 ||
    note.length > safetyLimits.MAX_RESOLUTION_NOTE_CHARS ||
    controlCharacters.test(note)
  ) {
    fail(code, "resolutionNote must be non-empty bounded plain text");
  }
  return note;
};

/**
 * Move one stale `calling` run to the unknown hold (WK-12), for a call whose
 * result never committed. It keeps the full hold and never repeats the call.
 */
export const markCallUsageUnknown = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<{ state: "usage_unknown" }> => {
  await requireOperator(ctx, resolver);
  requireSafeInteger(now, "now");
  const args = readFields(rawArgs, "recovery_invalid");
  const note = requireNote(args.resolutionNote, "recovery_invalid");
  const runId =
    typeof args.runId === "string"
      ? ctx.db.normalizeId("agentRuns", args.runId)
      : null;
  const run = runId === null ? null : await ctx.db.get("agentRuns", runId);
  if (
    run?.state !== "calling" ||
    run.modelCallCount !== 1 ||
    run.actionCount !== 0 ||
    run.callingStartedAt === undefined
  ) {
    fail("recovery_invalid", "the run is not waiting on an unfinished call");
  }
  const reservation = await loadRunReservation(ctx, run);
  if (reservation?.state !== "held") {
    fail("recovery_invalid", "the run has no held reservation");
  }
  const staleAt =
    run.callingStartedAt +
    reservation.modelCallTimeoutMs +
    wakeLimits.STALE_CALL_GRACE_MS;
  if (now < staleAt) {
    fail("recovery_invalid", "the call may still finish");
  }

  await markWakeUsageUnknown(ctx, reservation._id, now, note);
  await ctx.db.patch("agentRuns", run._id, {
    state: "usage_unknown",
    resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown,
    resolutionNote: "stale_call",
    updatedAt: now,
  });
  return { state: "usage_unknown" };
};

/**
 * Resolve one unknown hold on an admin's evidence and end its run (WK-12).
 * Late usage stored on the reservation is evidence only: the admin's explicit
 * units are what settles.
 */
export const reconcileUnknownUsage = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ReconcileUnknownUsageResult> => {
  await requireOperator(ctx, resolver);
  requireSafeInteger(now, "now");
  const args = readFields(rawArgs, "reconciliation_invalid");
  const note = requireNote(args.resolutionNote, "reconciliation_invalid");
  const { decision, actualUnits } = args;
  if (decision !== "settle" && decision !== "release") {
    fail("reconciliation_invalid", "decision must be settle or release");
  }
  if (decision === "release" && actualUnits !== undefined) {
    fail("reconciliation_invalid", "a release cannot carry actualUnits");
  }
  if (
    decision === "settle" &&
    (!Number.isSafeInteger(actualUnits) || (actualUnits as number) < 0)
  ) {
    fail(
      "reconciliation_invalid",
      "actualUnits must be a non-negative safe integer",
    );
  }
  const reservationId =
    typeof args.reservationId === "string"
      ? ctx.db.normalizeId("usageReservations", args.reservationId)
      : null;
  const reservation =
    reservationId === null
      ? null
      : await ctx.db.get("usageReservations", reservationId);
  if (reservation?.state !== "unknown") {
    fail("reconciliation_invalid", "the reservation has no unknown usage");
  }
  const run = await ctx.db.get("agentRuns", reservation.runId);
  if (
    run?.state !== "usage_unknown" ||
    (await loadRunReservation(ctx, run))?._id !== reservation._id
  ) {
    fail("reconciliation_invalid", "the reservation has no waiting run");
  }

  let result: ReconcileUnknownUsageResult;
  if (decision === "settle") {
    result = await settleReservationHold(
      ctx,
      reservation,
      actualUnits as number,
      now,
      note,
    );
  } else {
    await releaseReservationHold(ctx, reservation, now, note);
    result = { state: "released" };
  }
  await ctx.db.patch("agentRuns", run._id, {
    state: "failed",
    failureCode: "usage_reconciled",
    resultSummary: WAKE_RESULT_SUMMARIES.usage_reconciled,
    updatedAt: now,
    finishedAt: now,
  });
  return result;
};
