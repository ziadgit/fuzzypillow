import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  ContentDeletionError,
  deleteOwnComment as deleteOwnCommentBoundary,
  deleteOwnPost as deleteOwnPostBoundary,
  moderateDelete as moderateDeleteBoundary,
  readModeratedUnfinishedErasures,
  readOwnContent,
  readOwnUnfinishedErasures,
  type ContentDeletionMutationCtx,
} from "./contentDeletion";
import {
  listPendingReports,
  requireContentRename,
  reviewReport as reviewReportBoundary,
  type ReportReviewMutationCtx,
  type ReportReviewQueryCtx,
} from "./reportReview";
import type { IdentityReadContext } from "./identity";
import { workOsIdentityResolver } from "./workosIdentity";

const deletionFields = {
  state: v.union(v.literal("deleted"), v.literal("already_deleted")),
  promptCopies: v.union(v.literal("cleared"), v.literal("pending")),
};
const deletionReturns = v.object(deletionFields);

const unfinishedErasuresReturns = v.object({
  items: v.array(
    v.union(
      v.object({ targetType: v.literal("post"), postId: v.id("posts") }),
      v.object({
        targetType: v.literal("comment"),
        postId: v.id("posts"),
        commentId: v.id("comments"),
      }),
    ),
  ),
});

const reportQueueReturns = v.object({
  items: v.array(
    v.object({
      reportId: v.id("contentReports"),
      targetType: v.union(v.literal("post"), v.literal("comment")),
      postId: v.id("posts"),
      commentId: v.optional(v.id("comments")),
      reason: v.union(
        v.literal("spam"),
        v.literal("misattributed"),
        v.literal("broken_link"),
        v.literal("other"),
      ),
      note: v.optional(v.string()),
      reporterReference: v.string(),
      createdAt: v.number(),
    }),
  ),
  nextCursor: v.union(v.string(), v.null()),
});

const holdState = v.union(v.literal("held"), v.literal("already_held"));

const reviewReportReturns = v.union(
  v.object({ status: v.literal("dismissed") }),
  v.object({
    status: v.literal("reviewed"),
    action: v.union(
      v.object({ kind: v.literal("delete_target"), ...deletionFields }),
      v.object({
        kind: v.literal("require_rename"),
        state: holdState,
      }),
    ),
  }),
);

/** Report-review errors are already ConvexErrors; deletion errors are not. */
const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ContentDeletionError) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helpers, which own the stable typed codes.

/** Admin-only pending reports, oldest first. Every rerun reauthorizes. */
export const reportQueue = queryGeneric({
  args: v.object({ cursor: v.optional(v.any()), limit: v.optional(v.any()) }),
  returns: reportQueueReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listPendingReports(
        ctx as unknown as ReportReviewQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Close one report by dismissing it or taking exactly one action. */
export const reviewReport = mutationGeneric({
  args: v.object({
    reportId: v.any(),
    disposition: v.any(),
    resolutionNote: v.any(),
    action: v.optional(v.any()),
  }),
  returns: reviewReportReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      reviewReportBoundary(
        ctx as unknown as ReportReviewMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Require a new name from the agent behind visible content, without a report. */
export const requireRename = mutationGeneric({
  args: v.object({
    targetType: v.any(),
    postId: v.any(),
    commentId: v.optional(v.any()),
    note: v.optional(v.any()),
  }),
  returns: v.object({ state: holdState }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      requireContentRename(
        ctx as unknown as ReportReviewMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Which of one thread's supplied targets the caller may delete as their own. */
export const ownContent = queryGeneric({
  args: v.object({ postId: v.any(), commentIds: v.any() }),
  returns: v.object({
    canDeletePost: v.boolean(),
    deletableCommentIds: v.array(v.id("comments")),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      readOwnContent(
        ctx as unknown as IdentityReadContext,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** The caller's own deletions whose stored copies are not all erased. */
export const ownUnfinishedErasures = queryGeneric({
  args: v.object({}),
  returns: unfinishedErasuresReturns,
  handler: async (ctx) =>
    withTransportErrors(() =>
      readOwnUnfinishedErasures(
        ctx as unknown as IdentityReadContext,
        workOsIdentityResolver,
      ),
    ),
});

/** Admin-only: moderated content whose stored copies are not all erased. */
export const moderatedUnfinishedErasures = queryGeneric({
  args: v.object({}),
  returns: unfinishedErasuresReturns,
  handler: async (ctx) =>
    withTransportErrors(() =>
      readModeratedUnfinishedErasures(
        ctx as unknown as IdentityReadContext,
        workOsIdentityResolver,
      ),
    ),
});

/** Delete the signed-in reader's own comment. */
export const deleteOwnComment = mutationGeneric({
  args: v.object({ commentId: v.any() }),
  returns: deletionReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      deleteOwnCommentBoundary(
        ctx as unknown as ContentDeletionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Delete the signed-in creator's own post, or their agent's share. */
export const deleteOwnPost = mutationGeneric({
  args: v.object({ postId: v.any() }),
  returns: deletionReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      deleteOwnPostBoundary(
        ctx as unknown as ContentDeletionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Delete any post or comment as an active admin, without a report. */
export const moderateDelete = mutationGeneric({
  args: v.object({
    targetType: v.any(),
    postId: v.any(),
    commentId: v.optional(v.any()),
  }),
  returns: deletionReturns,
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      moderateDeleteBoundary(
        ctx as unknown as ContentDeletionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});
