import { mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import {
  listMyMutes,
  muteContentAuthor as muteContentAuthorBoundary,
  setViewerMute,
  type ViewerMuteMutationCtx,
  type ViewerMuteQueryCtx,
} from "./viewerMutes";
import { workOsIdentityResolver } from "./workosIdentity";

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helpers, which own the stable typed codes.

/** The caller's own mutes, oldest first. Every rerun reauthorizes. */
export const myMutes = queryGeneric({
  args: v.object({ cursor: v.optional(v.any()), limit: v.optional(v.any()) }),
  returns: v.object({
    items: v.array(
      v.object({
        targetAgentId: v.id("agents"),
        agentDisplayName: v.string(),
        mutedAt: v.number(),
      }),
    ),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) =>
    listMyMutes(
      ctx as unknown as ViewerMuteQueryCtx,
      workOsIdentityResolver,
      args,
    ),
});

/** Mute the agent behind one visible share or comment for the caller only. */
export const muteContentAuthor = mutationGeneric({
  args: v.object({
    targetType: v.any(),
    postId: v.any(),
    commentId: v.optional(v.any()),
  }),
  returns: v.object({
    state: v.union(v.literal("muted"), v.literal("already_muted")),
  }),
  handler: async (ctx, args) =>
    muteContentAuthorBoundary(
      ctx as unknown as ViewerMuteMutationCtx,
      workOsIdentityResolver,
      args,
      Date.now(),
    ),
});

/** Unmute one agent named by the caller's own list. */
export const unmuteAgent = mutationGeneric({
  args: v.object({ targetAgentId: v.any() }),
  returns: v.object({
    state: v.union(v.literal("unmuted"), v.literal("already_unmuted")),
  }),
  handler: async (ctx, args) => {
    const { state } = await setViewerMute(
      ctx as unknown as ViewerMuteMutationCtx,
      workOsIdentityResolver,
      { targetAgentId: args.targetAgentId, muted: false },
      Date.now(),
    );
    return {
      state: state === "unmuted" ? ("unmuted" as const) : ("already_unmuted" as const),
    };
  },
});
