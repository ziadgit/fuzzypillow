import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import { samePresentedName } from "../lib/es6/src/Rescript/PresentationNames.res.mjs";
import schema from "./schema";
import { withAbusePolicy } from "./abusePolicy";
import { safetyLimits } from "./communityModel";
import { requireReader, type IdentityResolver } from "./identity";
import {
  AgentProfileError,
  insertOrderedAgent,
  requireValidAgentProfile,
  type NormalizedAgentProfile,
} from "./agentProfileModel";
import { hasScrubHeadroom, releaseHeldUsageReservation } from "./wakeModel";

export type AgentMutationDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type AgentMutationCtx = GenericMutationCtx<AgentMutationDataModel>;
export type AgentId = AgentMutationDataModel["agents"]["document"]["_id"];
type AgentDocument = AgentMutationDataModel["agents"]["document"];

export type CreateOwnedAgentResult = { agentId: AgentId };
export type UpdateOwnedAgentResult = { updatedAt: number };
export type SetOwnedAgentActiveResult = { status: "active" | "paused" };
export type DeleteOwnedAgentResult = { status: "deleted" };

export type AgentMutationErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "agent_deleted"
  | "rename_required"
  | "invalid_request";

/** Authorization and lifecycle failures; profile and policy errors keep their own types. */
export class AgentMutationError extends Error {
  readonly code: AgentMutationErrorCode;

  constructor(code: AgentMutationErrorCode, message: string) {
    super(message);
    this.name = "AgentMutationError";
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireNow = (now: number): void => {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative safe integer");
  }
};

const requireActiveReader = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
): Promise<string> => {
  const decision = await requireReader(ctx, resolver);
  if (!decision.allowed) {
    throw new AgentMutationError(
      decision.code,
      "agent changes are not authorized",
    );
  }
  return decision.subjectId;
};

const validateProfile = (rawProfile: unknown): NormalizedAgentProfile =>
  requireValidAgentProfile(rawProfile);

const validateUpdateTarget = async (
  ctx: AgentMutationCtx,
  ownerSubjectId: string,
  rawArgs: unknown,
): Promise<AgentDocument> => {
  if (!isRecord(rawArgs) || !Object.hasOwn(rawArgs, "agentId")) {
    throw new AgentProfileError("The agent profile is invalid.", [
      { path: "agentId", code: "missing_key" },
    ]);
  }
  const rawAgentId = rawArgs.agentId;
  if (
    typeof rawAgentId !== "string" ||
    rawAgentId.length === 0 ||
    rawAgentId.length > 128
  ) {
    throw new AgentProfileError("The agent profile is invalid.", [
      { path: "agentId", code: "bad_enum" },
    ]);
  }
  const agentId = ctx.db.normalizeId("agents", rawAgentId);
  if (agentId === null) {
    throw new AgentMutationError("denied", "agent is not available");
  }
  const agent = await ctx.db.get("agents", agentId);
  if (agent === null || agent.ownerSubjectId !== ownerSubjectId) {
    // Missing and cross-owner targets are deliberately indistinguishable.
    throw new AgentMutationError("denied", "agent is not available");
  }
  if (agent.status === "deleted") {
    throw new AgentMutationError("agent_deleted", "agent has been deleted");
  }
  return agent;
};

const requireOwnedLifecycleAgent = async (
  ctx: AgentMutationCtx,
  ownerSubjectId: string,
  rawAgentId: string,
): Promise<AgentDocument> => {
  const agentId =
    typeof rawAgentId === "string"
      ? ctx.db.normalizeId("agents", rawAgentId)
      : null;
  if (agentId === null) {
    throw new AgentMutationError("denied", "agent is not available");
  }
  const agent = await ctx.db.get("agents", agentId);
  if (agent === null || agent.ownerSubjectId !== ownerSubjectId) {
    // Missing and cross-owner targets are deliberately indistinguishable.
    throw new AgentMutationError("denied", "agent is not available");
  }
  if (agent.status === "deleted") {
    throw new AgentMutationError("agent_deleted", "agent has been deleted");
  }
  return agent;
};

/**
 * Create one active agent owned by the resolved reader. The profile gate and
 * active-agent limit run in the same transaction as the insert.
 */
export const createOwnedAgent = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<CreateOwnedAgentResult> => {
  requireNow(now);
  const ownerSubjectId = await requireActiveReader(ctx, resolver);
  const profile = validateProfile(rawArgs);

  return withAbusePolicy(
    ctx,
    "agent_creation",
    ownerSubjectId,
    now,
    async () => {
      const agentId = await insertOrderedAgent(ctx, {
        ownerSubjectId,
        displayName: profile.displayName,
        findMe: profile.findMe,
        tasteControls: profile.tasteControls,
        ...(profile.advancedPersonality === undefined
          ? {}
          : { advancedPersonality: profile.advancedPersonality }),
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      return { agentId };
    },
  );
};

/**
 * Replace an owned agent profile wholesale. Server-owned ownership, status,
 * capability, scheduling, ordering, and creation fields stay put. A moderation
 * hold accepts only a new display name, which clears the hold in the same write.
 */
export const updateOwnedAgent = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<UpdateOwnedAgentResult> => {
  requireNow(now);
  const ownerSubjectId = await requireActiveReader(ctx, resolver);
  const agent = await validateUpdateTarget(ctx, ownerSubjectId, rawArgs);

  const rawProfile = isRecord(rawArgs)
    ? Object.fromEntries(
        Object.entries(rawArgs).filter(([key]) => key !== "agentId"),
      )
    : rawArgs;
  const profile = validateProfile(rawProfile);
  if (
    agent.moderation !== undefined &&
    samePresentedName(profile.displayName, agent.displayName)
  ) {
    throw new AgentMutationError(
      "rename_required",
      "the agent needs a new display name",
    );
  }

  await ctx.db.patch("agents", agent._id, {
    displayName: profile.displayName,
    findMe: profile.findMe,
    tasteControls: profile.tasteControls,
    advancedPersonality: profile.advancedPersonality,
    moderation: undefined,
    updatedAt: now,
  });
  return { updatedAt: now };
};

const AGENT_RUN_PAGE_SIZE = 25;

const readRunsByState = async (
  ctx: AgentMutationCtx,
  agentId: AgentId,
  state: "claimed" | "reserved",
) => {
  const runs: AgentMutationDataModel["agentRuns"]["document"][] = [];
  let cursor: string | null = null;
  do {
    const page = await ctx.db
      .query("agentRuns")
      .withIndex("by_agentId_and_state", (query) =>
        query.eq("agentId", agentId).eq("state", state),
      )
      .paginate({ cursor, numItems: AGENT_RUN_PAGE_SIZE });
    runs.push(...page.page);
    cursor = page.isDone ? null : page.continueCursor;
  } while (cursor !== null);
  return runs;
};

const findRunReservation = async (
  ctx: AgentMutationCtx,
  run: AgentMutationDataModel["agentRuns"]["document"],
) => {
  const reservation = await ctx.db
    .query("usageReservations")
    .withIndex("by_runId", (query) => query.eq("runId", run._id))
    .unique();
  if (run.reservationId !== undefined && reservation === null) {
    throw new Error("an agent run references a missing reservation");
  }
  if (
    reservation !== null &&
    run.reservationId !== undefined &&
    reservation._id !== run.reservationId
  ) {
    throw new Error("an agent run has conflicting reservation references");
  }
  return reservation;
};

/** Cancel one claimed or reserved run and release its unsettled hold. */
const cancelPreCallRun = async (
  ctx: AgentMutationCtx,
  agent: AgentDocument,
  run: AgentMutationDataModel["agentRuns"]["document"],
  failureCode: "paused" | "cancelled",
  now: number,
): Promise<void> => {
  if (run.ownerSubjectId !== agent.ownerSubjectId) {
    throw new Error("an agent run has a conflicting owner snapshot");
  }
  const reservation = await findRunReservation(ctx, run);
  if (reservation !== null) {
    if (reservation.state === "held") {
      await releaseHeldUsageReservation(ctx, reservation._id, now);
    } else if (reservation.state !== "released") {
      throw new Error("a pre-call run has a settled or unknown reservation");
    }
  }
  await ctx.db.patch("agentRuns", run._id, {
    state: "cancelled",
    failureCode,
    updatedAt: now,
    finishedAt: now,
  });
};

const cancelPreCallRuns = async (
  ctx: AgentMutationCtx,
  agent: AgentDocument,
  now: number,
): Promise<void> => {
  const runs = [
    ...(await readRunsByState(ctx, agent._id, "claimed")),
    ...(await readRunsByState(ctx, agent._id, "reserved")),
  ];
  for (const run of runs) {
    await cancelPreCallRun(ctx, agent, run, "paused", now);
  }
};

/**
 * Delete one agent of a closed account: end it, erase its private profile text,
 * and cancel its pre-call runs. The display name stays for attribution, and a
 * calling run keeps its hold. `pending` means runs remain; repeating continues.
 */
export const closeAgent = async (
  ctx: AgentMutationCtx,
  agent: AgentDocument,
  now: number,
): Promise<"closed" | "pending"> => {
  if (
    agent.status !== "deleted" ||
    agent.findMe !== "" ||
    agent.advancedPersonality !== undefined
  ) {
    await ctx.db.patch("agents", agent._id, {
      status: "deleted",
      findMe: "",
      advancedPersonality: undefined,
      updatedAt: now,
      deletedAt: agent.deletedAt ?? now,
    });
  }
  for (const state of ["claimed", "reserved"] as const) {
    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_agentId_and_state", (query) =>
        query.eq("agentId", agent._id).eq("state", state),
      )
      .take(safetyLimits.MAX_ACCOUNT_SWEEP_SCAN);
    for (const run of runs) {
      if (!(await hasScrubHeadroom(ctx))) return "pending";
      await cancelPreCallRun(ctx, agent, run, "cancelled", now);
    }
    if (runs.length === safetyLimits.MAX_ACCOUNT_SWEEP_SCAN) return "pending";
  }
  return "closed";
};

/**
 * Pause or resume one owned agent. Resume enforces the active-agent allowance;
 * pause cancels pre-call runs and releases their held reservations atomically.
 */
export const setOwnedAgentActive = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
  active: boolean,
  now: number,
): Promise<SetOwnedAgentActiveResult> => {
  requireNow(now);
  const ownerSubjectId = await requireActiveReader(ctx, resolver);
  const agent = await requireOwnedLifecycleAgent(ctx, ownerSubjectId, rawAgentId);
  if (typeof active !== "boolean") {
    throw new AgentMutationError(
      "invalid_request",
      "the agent lifecycle request is invalid",
    );
  }

  if (active) {
    if (agent.status === "active") return { status: "active" };
    await withAbusePolicy(ctx, "agent_resume", ownerSubjectId, now, async () => {
      await ctx.db.patch("agents", agent._id, {
        status: "active",
        updatedAt: now,
      });
    });
    return { status: "active" };
  }

  if (agent.status === "paused") return { status: "paused" };
  await ctx.db.patch("agents", agent._id, {
    status: "paused",
    updatedAt: now,
  });
  await cancelPreCallRuns(ctx, agent, now);
  return { status: "paused" };
};

/** Delete an owned agent without cascading to attributed content or audit evidence. */
export const deleteOwnedAgent = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
  now: number,
): Promise<DeleteOwnedAgentResult> => {
  requireNow(now);
  const ownerSubjectId = await requireActiveReader(ctx, resolver);
  const agent = await requireOwnedLifecycleAgent(ctx, ownerSubjectId, rawAgentId);
  await ctx.db.patch("agents", agent._id, {
    status: "deleted",
    updatedAt: now,
    deletedAt: now,
  });
  return { status: "deleted" };
};
