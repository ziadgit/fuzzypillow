import { v, type Infer } from "convex/values";
import type { IdentityResolver } from "./identity";
import { makePublicOrderKey } from "./publicOrder";
import { requireOperator } from "./wakeConfiguration";
import {
  loadRunReservation,
  wakeLimits,
  WakeModelError,
  type WakeDataModel,
  type WakeQueryCtx,
} from "./wakeModel";
import { callRecoverableAt } from "./wakeRecovery";
import {
  agentRunFailureCode,
  agentRunState,
  reservationResolutionAction,
} from "./wakeSchema";

type AgentRun = WakeDataModel["agentRuns"]["document"];
type AgentRunState = AgentRun["state"];
type AgentRunTrigger = AgentRun["trigger"];
type UsageReservation = WakeDataModel["usageReservations"]["document"];

export type WakeRunQueueErrorCode =
  | "state_invalid"
  | "trigger_invalid"
  | "cursor_invalid"
  | "limit_invalid";

export class WakeRunQueueError extends Error {
  readonly code: WakeRunQueueErrorCode;

  constructor(code: WakeRunQueueErrorCode, message: string) {
    super(message);
    this.name = "WakeRunQueueError";
    this.code = code;
  }
}

const queuedReservation = v.object({
  reservationId: v.id("usageReservations"),
  state: v.union(
    v.literal("held"),
    v.literal("settled"),
    v.literal("released"),
    v.literal("unknown"),
  ),
  reservedUnits: v.number(),
  actualUnits: v.optional(v.number()),
  overspendUnits: v.optional(v.number()),
  reportedActualUnits: v.optional(v.number()),
  currency: v.string(),
  minorUnitScale: v.number(),
  resolutionNote: v.optional(v.string()),
  resolutionActions: v.array(reservationResolutionAction),
});

const queuedRun = v.object({
  runId: v.id("agentRuns"),
  agentId: v.id("agents"),
  agentDisplayName: v.optional(v.string()),
  trigger: v.union(v.literal("owner"), v.literal("scheduled")),
  state: agentRunState,
  createdAt: v.number(),
  updatedAt: v.number(),
  finishedAt: v.optional(v.number()),
  callingStartedAt: v.optional(v.number()),
  /** When `markCallUsageUnknown` starts to accept this run; absent if it never will. */
  recoverableAt: v.optional(v.number()),
  resultSummary: v.optional(v.string()),
  failureCode: v.optional(agentRunFailureCode),
  resolutionNote: v.optional(v.string()),
  reservation: v.union(queuedReservation, v.null()),
  /** True when the run and its reservation disagree, so neither action works. */
  reservationConflict: v.boolean(),
});

export const adminRunQueueReturnsValidator = v.object({
  items: v.array(queuedRun),
  nextCursor: v.union(v.string(), v.null()),
});

export const adminQueuedRunReturnsValidator = v.union(queuedRun, v.null());

export type AdminQueuedRun = Infer<typeof queuedRun>;
export type AdminRunQueuePage = Infer<typeof adminRunQueueReturnsValidator>;

function fail(code: WakeRunQueueErrorCode, message: string): never {
  throw new WakeRunQueueError(code, message);
}

const runStates: readonly unknown[] = agentRunState.members.map(
  ({ value }) => value,
);
const isRunState = (value: unknown): value is AgentRunState =>
  runStates.includes(value);

const isRunTrigger = (value: unknown): value is AgentRunTrigger =>
  value === "owner" || value === "scheduled";

const cursorPrefix = (
  state: AgentRunState,
  trigger: AgentRunTrigger | undefined,
): string =>
  trigger === undefined
    ? `run-queue-v1:${state}:`
    : `run-queue-v1:${state}:${trigger}:`;

/** A cursor belongs to one filter and holds only a listed date and run id. */
const decodeCursor = (
  ctx: WakeQueryCtx,
  prefix: string,
  cursor: unknown,
): string => {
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
    fail("cursor_invalid", "cursor is not a valid run queue cursor");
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

/** One inconsistent ledger row must not hide the rest of the queue. */
const readReservation = async (
  ctx: WakeQueryCtx,
  run: AgentRun,
): Promise<{ reservation: UsageReservation | null; conflict: boolean }> => {
  try {
    return { reservation: await loadRunReservation(ctx, run), conflict: false };
  } catch (error) {
    if (!(error instanceof WakeModelError)) throw error;
    return { reservation: null, conflict: true };
  }
};

const projectReservation = (
  reservation: UsageReservation,
): Infer<typeof queuedReservation> => {
  const resolved = reservation.state === "held" ? undefined : reservation;
  const settled = reservation.state === "settled" ? reservation : undefined;
  return {
    reservationId: reservation._id,
    state: reservation.state,
    reservedUnits: reservation.reservedUnits,
    ...(settled === undefined ? {} : { actualUnits: settled.actualUnits }),
    ...(settled?.overspendUnits === undefined
      ? {}
      : { overspendUnits: settled.overspendUnits }),
    ...(resolved?.reportedActualUnits === undefined
      ? {}
      : { reportedActualUnits: resolved.reportedActualUnits }),
    currency: reservation.currency,
    minorUnitScale: reservation.minorUnitScale,
    ...(resolved?.resolutionNote === undefined
      ? {}
      : { resolutionNote: resolved.resolutionNote }),
    resolutionActions: resolved?.resolutionActions ?? [],
  };
};

const projectRun = async (
  ctx: WakeQueryCtx,
  run: AgentRun,
): Promise<AdminQueuedRun> => {
  const agent = await ctx.db.get("agents", run.agentId);
  const { reservation, conflict } = await readReservation(ctx, run);
  const recoverableAt = callRecoverableAt(run, reservation);
  return {
    runId: run._id,
    agentId: run.agentId,
    ...(agent === null ? {} : { agentDisplayName: agent.displayName }),
    trigger: run.trigger,
    state: run.state,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(run.callingStartedAt === undefined
      ? {}
      : { callingStartedAt: run.callingStartedAt }),
    ...(recoverableAt === undefined ? {} : { recoverableAt }),
    ...(run.resultSummary === undefined
      ? {}
      : { resultSummary: run.resultSummary }),
    ...(run.failureCode === undefined ? {} : { failureCode: run.failureCode }),
    ...(run.resolutionNote === undefined
      ? {}
      : { resolutionNote: run.resolutionNote }),
    reservation: reservation === null ? null : projectReservation(reservation),
    reservationConflict: conflict,
  };
};

/**
 * Runs in one state, and one trigger when given, newest first with exact
 * `(createdAt, _id)` ties (WK-17, SL-13).
 */
export const listAdminRunQueue = async (
  ctx: WakeQueryCtx,
  resolver: IdentityResolver,
  args: {
    state?: unknown;
    trigger?: unknown;
    cursor?: unknown;
    limit?: unknown;
  },
): Promise<AdminRunQueuePage> => {
  await requireOperator(ctx, resolver);
  const { state, trigger } = args;
  if (!isRunState(state)) fail("state_invalid", "state must be a run state");
  if (trigger !== undefined && !isRunTrigger(trigger)) {
    fail("trigger_invalid", "trigger must be a run trigger");
  }
  const limit = requireLimit(args.limit);
  const prefix = cursorPrefix(state, trigger);
  const before =
    args.cursor === undefined ? null : decodeCursor(ctx, prefix, args.cursor);
  const table = ctx.db.query("agentRuns");
  const filteredRuns =
    trigger === undefined
      ? table.withIndex("by_state_and_orderKey", (query) => {
          const filtered = query.eq("state", state);
          return before === null ? filtered : filtered.lt("orderKey", before);
        })
      : table.withIndex("by_state_and_trigger_and_orderKey", (query) => {
          const filtered = query.eq("state", state).eq("trigger", trigger);
          return before === null ? filtered : filtered.lt("orderKey", before);
        });
  const runs = await filteredRuns.order("desc").take(limit + 1);
  const page = runs.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map((run) => projectRun(ctx, run))),
    nextCursor:
      runs.length > limit && last !== undefined
        ? `${prefix}${last.orderKey}`
        : null,
  };
};

/** One run in any state, as the queue shows it. Null when no run has this id. */
export const readAdminQueuedRun = async (
  ctx: WakeQueryCtx,
  resolver: IdentityResolver,
  args: { runId?: unknown },
): Promise<AdminQueuedRun | null> => {
  await requireOperator(ctx, resolver);
  const runId =
    typeof args.runId === "string"
      ? ctx.db.normalizeId("agentRuns", args.runId)
      : null;
  const run = runId === null ? null : await ctx.db.get("agentRuns", runId);
  return run === null ? null : projectRun(ctx, run);
};
