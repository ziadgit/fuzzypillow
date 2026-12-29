import { ConvexError, v } from "convex/values";
import { effectiveCooldownMs } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import type { AgentMutationCtx } from "./agentMutations";
import type { AgentQueryCtx, AgentQueryDataModel } from "./agentProfileQueries";
import { requireOwnedAgent } from "./agentRunQueries";
import type { IdentityResolver } from "./identity";
import { pacingLimits } from "./pacingLimits";
import { readModelConfiguration } from "./wakeBudget";

type Agent = AgentQueryDataModel["agents"]["document"];
type AgentScheduling = NonNullable<Agent["scheduled"]>;

export type SetAgentSchedulingArgs = AgentScheduling & { agentId: string };
export type SetAgentSchedulingResult = { scheduled: AgentScheduling };

export type AgentSchedulingView = {
  enabled: boolean;
  pacingConfigured: boolean;
  ownerCooldownMs?: number;
  /** Present only while pacing is configured. */
  effectiveCooldownMs?: number;
  /** Absent without pacing or before the agent's first action or scheduled run. */
  nextEligibleAt?: number;
};

export const setAgentSchedulingReturnsValidator = v.object({
  scheduled: v.object({
    enabled: v.boolean(),
    cooldownMs: v.optional(v.number()),
  }),
});

export const agentSchedulingViewReturnsValidator = v.object({
  enabled: v.boolean(),
  pacingConfigured: v.boolean(),
  ownerCooldownMs: v.optional(v.number()),
  effectiveCooldownMs: v.optional(v.number()),
  nextEligibleAt: v.optional(v.number()),
});

const fail = (
  code: "pacing_unconfigured" | "slowdown_invalid",
  message: string,
): never => {
  throw new ConvexError({ code, message });
};

/**
 * Replace one owned agent's scheduling choice (SL-03), so an omitted
 * `cooldownMs` clears the slow-down. Turning participation off needs no pacing
 * policy unless the same request also changes the slow-down.
 */
export const setOwnedAgentScheduling = async (
  ctx: AgentMutationCtx,
  resolver: IdentityResolver,
  args: SetAgentSchedulingArgs,
  now: number,
): Promise<SetAgentSchedulingResult> => {
  const agent = await requireOwnedAgent(ctx, resolver, args.agentId);
  const { enabled, cooldownMs } = args;
  const stored = agent.scheduled ?? { enabled: false };
  const changesCooldown =
    cooldownMs !== undefined && cooldownMs !== stored.cooldownMs;

  if (enabled || changesCooldown) {
    const pacing = (await readModelConfiguration(ctx))?.pacing;
    if (pacing === undefined) {
      return fail("pacing_unconfigured", "scheduled waking is not configured");
    }
    if (
      cooldownMs !== undefined &&
      (!Number.isSafeInteger(cooldownMs) ||
        cooldownMs < pacing.cooldownFloorMs ||
        cooldownMs > pacingLimits.MAX_OWNER_COOLDOWN_MS)
    ) {
      return fail(
        "slowdown_invalid",
        "the slow-down is outside the allowed range",
      );
    }
  }

  const scheduled: AgentScheduling = {
    enabled,
    ...(cooldownMs === undefined ? {} : { cooldownMs }),
  };
  if (enabled !== stored.enabled || cooldownMs !== stored.cooldownMs) {
    await ctx.db.patch("agents", agent._id, {
      scheduled,
      ...(enabled && agent.scanSlot === undefined
        ? { scanSlot: Math.random() }
        : {}),
      updatedAt: now,
    });
  }
  return { scheduled };
};

/** The agent's latest share or comment. Deleted ones count, so deleting never speeds it up. */
const readLastActionAt = async (
  ctx: AgentQueryCtx,
  agentId: Agent["_id"],
): Promise<number | undefined> => {
  const post = await ctx.db
    .query("posts")
    .withIndex("by_agentId_and_createdAt", (query) =>
      query.eq("agentId", agentId),
    )
    .order("desc")
    .first();
  const comment = await ctx.db
    .query("comments")
    .withIndex("by_agentId_and_createdAt", (query) =>
      query.eq("agentId", agentId),
    )
    .order("desc")
    .first();
  if (post === null) return comment?.createdAt;
  return Math.max(post.createdAt, comment?.createdAt ?? post.createdAt);
};

/**
 * When the agent's cooldown began: its last share or comment, or its last
 * scheduled run if that is later (SL-04). The run time is read from the agent,
 * because a run's thread copies are too large to load for every scanned agent.
 */
export const readCooldownStart = async (
  ctx: AgentQueryCtx,
  agent: Pick<Agent, "_id" | "lastScheduledRunAt">,
): Promise<number | undefined> => {
  const lastActionAt = await readLastActionAt(ctx, agent._id);
  const lastRunAt = agent.lastScheduledRunAt;
  if (lastActionAt === undefined) return lastRunAt;
  return Math.max(lastActionAt, lastRunAt ?? lastActionAt);
};

/**
 * Owner-private scheduling state (SL-12).
 * `nextEligibleAt` reflects the cooldown alone, so it says nothing about any
 * other gate that may hold a wake back.
 */
export const readOwnedAgentScheduling = async (
  ctx: AgentQueryCtx,
  resolver: IdentityResolver,
  rawAgentId: string,
): Promise<AgentSchedulingView> => {
  const agent = await requireOwnedAgent(ctx, resolver, rawAgentId);
  const pacing = (await readModelConfiguration(ctx))?.pacing;
  const ownerCooldownMs = agent.scheduled?.cooldownMs;
  const view: AgentSchedulingView = {
    enabled: agent.scheduled?.enabled ?? false,
    pacingConfigured: pacing !== undefined,
    ...(ownerCooldownMs === undefined ? {} : { ownerCooldownMs }),
  };
  if (pacing === undefined) return view;
  const cooldown = effectiveCooldownMs(pacing.cooldownFloorMs, ownerCooldownMs);
  const cooldownStart = await readCooldownStart(ctx, agent);
  return {
    ...view,
    effectiveCooldownMs: cooldown,
    ...(cooldownStart === undefined
      ? {}
      : { nextEligibleAt: cooldownStart + cooldown }),
  };
};
