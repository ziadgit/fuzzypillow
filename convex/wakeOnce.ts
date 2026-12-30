import {
  makeFunctionReference,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
} from "convex/server";
import { ConvexError } from "convex/values";
import { AgentProfileError } from "./agentProfileModel";
import type { IdentityResolver } from "./identity";
import type {
  ModelProvider,
  ProviderOutcome,
  ProviderRequest,
} from "./modelProvider";
import { readModelConfiguration } from "./wakeBudget";
import { beginModelCall } from "./wakeCall";
import { claimOwnerWake, type OwnerWakeClaimResult } from "./wakeClaim";
import {
  cancelPreCallRun,
  loadRunReservation,
  WakeModelError,
  type WakeDataModel,
  type WakeMutationCtx,
} from "./wakeModel";
import { wakeOutputCap } from "./wakeOutput";
import {
  assembleRunPrompt,
  reserveClaimedRun,
  type ClaimedRunReservationResult,
} from "./wakeReservation";
import type { WakeResultCommit } from "./wakeResult";

type AgentRunId = WakeDataModel["agentRuns"]["document"]["_id"];

/** Undefined where no adapter exists, so wakes fail closed. */
export type ReadModelProvider = () => ModelProvider | undefined;

/** The token caps the reservation paid for, which the one call must keep to. */
export type WakeDrive = {
  runId: AgentRunId;
  maxInputTokensPerCall: number;
  maxOutputTokensPerCall: number;
};

export type WakeCallStart =
  | { outcome: "calling"; request: ProviderRequest }
  | { outcome: "stopped" };

/** A new claim either holds its reservation or ended without one. */
type ReservedWake =
  | { outcome: "reserved"; runId: AgentRunId }
  | {
      outcome: "blocked";
      reason: Extract<
        ClaimedRunReservationResult,
        { outcome: "blocked" }
      >["reason"];
      runId: AgentRunId;
    };

export type WakeOnceResult =
  | ReservedWake
  | Exclude<OwnerWakeClaimResult, { outcome: "claimed" }>
  | { outcome: "blocked"; reason: "wake_unavailable"; message: string };

export const WAKE_UNAVAILABLE_MESSAGE =
  "Wake unavailable — the shelf is too large for an agent to read right now";

export const CALL_NOT_STARTED_SUMMARY =
  "Cancelled — the model call could not be started";

export type ScheduleDrive = (drive: WakeDrive) => Promise<unknown>;

/**
 * Reserve a run claimed in this same transaction, then schedule its one drive
 * as the last step (WK-06, WK-07).
 */
export const reserveAndScheduleDrive = async (
  ctx: WakeMutationCtx,
  runId: AgentRunId,
  now: number,
  scheduleDrive: ScheduleDrive,
): Promise<ReservedWake> => {
  const reservation = await reserveClaimedRun(ctx, runId, now);
  if (reservation.outcome === "blocked") return { ...reservation, runId };
  const configuration = await readModelConfiguration(ctx);
  if (reservation.outcome !== "reserved" || configuration === null) {
    throw new WakeModelError(
      "invalid_reservation_run",
      "a new claim must be reserved under the current configuration",
    );
  }
  await scheduleDrive({
    runId,
    maxInputTokensPerCall: configuration.maxInputTokensPerCall,
    maxOutputTokensPerCall: configuration.maxOutputTokensPerCall,
  });
  return { outcome: "reserved", runId };
};

/**
 * Claim and reserve one owner wake, then schedule its drive as the last step
 * (WK-01, WK-06, WK-07). All of it commits together or not at all.
 */
export const requestOwnerWake = async (
  ctx: WakeMutationCtx,
  resolver: IdentityResolver,
  args: { agentId: string; requestKey: string },
  now: number,
  options: {
    providerReady: boolean;
    scheduleDrive: ScheduleDrive;
  },
): Promise<WakeOnceResult> => {
  let claim: OwnerWakeClaimResult;
  try {
    claim = await claimOwnerWake(
      ctx,
      resolver,
      args,
      now,
      options.providerReady,
    );
  } catch (error) {
    // The shelf is read before the claim writes anything.
    if (
      error instanceof WakeModelError &&
      error.code === "shelf_scan_exceeded"
    ) {
      return {
        outcome: "blocked",
        reason: "wake_unavailable",
        message: WAKE_UNAVAILABLE_MESSAGE,
      };
    }
    throw error;
  }
  if (claim.outcome !== "claimed") return claim;

  return reserveAndScheduleDrive(
    ctx,
    claim.runId,
    now,
    options.scheduleDrive,
  );
};

/**
 * Build the request and start the run's one call in the same transaction. A
 * reserved run that cannot be called is cancelled and its hold released.
 */
export const startWakeCall = async (
  ctx: WakeMutationCtx,
  drive: WakeDrive,
  providerReady: boolean,
  now: number,
): Promise<WakeCallStart> => {
  const run = await ctx.db.get("agentRuns", drive.runId);
  if (run?.state !== "reserved") return { outcome: "stopped" };

  const assembly = providerReady
    ? await assembleRunPrompt(ctx, run, drive.maxInputTokensPerCall)
    : undefined;
  if (assembly?.outcome !== "assembled") {
    await cancelPreCallRun(ctx, run, "cancelled", now);
    await ctx.db.patch("agentRuns", run._id, {
      resultSummary: CALL_NOT_STARTED_SUMMARY,
    });
    return { outcome: "stopped" };
  }

  const reservation = await loadRunReservation(ctx, run);
  const begun = await beginModelCall(ctx, run._id, now);
  if (begun.outcome !== "calling" || reservation === null) {
    return { outcome: "stopped" };
  }
  return {
    outcome: "calling",
    request: {
      prompt: assembly.prompt,
      maxOutputTokens: wakeOutputCap(
        run.claimPayload.profile.tasteControls.noteLength,
        drive.maxOutputTokensPerCall,
      ),
      timeoutMs: reservation.modelCallTimeoutMs,
    },
  };
};

const generateOnce = async (
  provider: ModelProvider,
  request: ProviderRequest,
): Promise<ProviderOutcome> => {
  try {
    return await provider.generateOnce(request);
  } catch {
    // The call may have run, so its cost is unknown.
    return { kind: "unknown", stage: "adapter_error" };
  }
};

export const driveReference = makeFunctionReference<"action", WakeDrive, null>(
  "wakeBrowser:driveWakeInternal",
);
const startReference = makeFunctionReference<
  "mutation",
  WakeDrive & { providerReady: boolean },
  WakeCallStart
>("wakeBrowser:startWakeCallInternal");
const commitReference = makeFunctionReference<
  "mutation",
  { runId: AgentRunId; outcome: ProviderOutcome },
  WakeResultCommit["outcome"]
>("wakeBrowser:commitWakeResultInternal");

export const createWakeOnceHandler =
  (resolver: IdentityResolver, readProvider: ReadModelProvider) =>
  async (
    ctx: GenericMutationCtx<GenericDataModel>,
    args: { agentId: string; requestKey: string },
  ): Promise<WakeOnceResult> => {
    try {
      return await requestOwnerWake(
        ctx as unknown as WakeMutationCtx,
        resolver,
        args,
        Date.now(),
        {
          providerReady: readProvider() !== undefined,
          scheduleDrive: (drive) =>
            ctx.scheduler.runAfter(0, driveReference, drive),
        },
      );
    } catch (error) {
      if (
        error instanceof WakeModelError ||
        error instanceof AgentProfileError
      ) {
        throw new ConvexError({ code: error.code, message: error.message });
      }
      throw error;
    }
  };

/**
 * The only path to a provider call (WK-07). An error after the call leaves the
 * run `calling` with its hold, for an admin to recover without a second call.
 */
export const createDriveWakeHandler =
  (readProvider: ReadModelProvider) =>
  async (
    ctx: GenericActionCtx<GenericDataModel>,
    drive: WakeDrive,
  ): Promise<null> => {
    const provider = readProvider();
    const start = await ctx.runMutation(startReference, {
      ...drive,
      providerReady: provider !== undefined && provider.isCallable?.() !== false,
    });
    if (provider === undefined || start.outcome !== "calling") return null;
    const outcome = await generateOnce(provider, start.request);
    await ctx.runMutation(commitReference, { runId: drive.runId, outcome });
    return null;
  };
