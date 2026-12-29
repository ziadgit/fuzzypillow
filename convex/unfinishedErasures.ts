import { safetyLimits } from "./communityModel";
import type {
  ContentDeletionDataModel,
  ContentDeletionMutationCtx,
  ContentDeletionResult,
  PostDeletionReason,
} from "./contentDeletion";
import { hasClosure, type IdentityReadContext } from "./identity";

type PostId = ContentDeletionDataModel["posts"]["document"]["_id"];
type CommentId = ContentDeletionDataModel["comments"]["document"]["_id"];

/** Deleted targets only: no text, date, reason, or principal. */
export type UnfinishedErasuresResult = {
  items: (
    | { targetType: "post"; postId: PostId }
    | {
        targetType: "comment";
        postId: PostId;
        commentId: CommentId;
      }
  )[];
};

/**
 * Keep one row while a deleted target has prompt copies left, so a later
 * session can find it. Account closure and source removal store their own
 * progress, so content they deleted gets no row. A closed principal can finish
 * nothing, so their row is offered to admins instead.
 */
export const trackErasure = async (
  ctx: ContentDeletionMutationCtx,
  target: { postId: PostId; commentId?: CommentId },
  deletion: { deletionReason: PostDeletionReason; ownerSubjectId: string },
  result: ContentDeletionResult,
): Promise<ContentDeletionResult> => {
  const isCleared = result.promptCopies === "cleared";
  if (isCleared && result.state === "deleted") return result;
  const row = await ctx.db
    .query("unfinishedErasures")
    .withIndex("by_postId_and_commentId", (query) =>
      query.eq("postId", target.postId).eq("commentId", target.commentId),
    )
    .unique();
  if (isCleared) {
    if (row !== null) await ctx.db.delete("unfinishedErasures", row._id);
  } else if (row === null) {
    const { deletionReason, ownerSubjectId } = deletion;
    const isAuthorRequest = deletionReason === "author_request";
    if (isAuthorRequest && !(await hasClosure(ctx, ownerSubjectId))) {
      await ctx.db.insert("unfinishedErasures", {
        ...target,
        deletionReason,
        ownerSubjectId,
      });
    } else if (isAuthorRequest || deletionReason === "moderation") {
      await ctx.db.insert("unfinishedErasures", {
        ...target,
        deletionReason: "moderation",
      });
    }
  }
  return result;
};

/** This has no caller check: only an authorized read may call it. */
export const listUnfinishedErasures = async (
  ctx: IdentityReadContext,
  deletionReason: "author_request" | "moderation",
  ownerSubjectId: string | undefined,
): Promise<UnfinishedErasuresResult> => {
  const rows = await ctx.db
    .query("unfinishedErasures")
    .withIndex("by_deletionReason_and_ownerSubjectId", (query) =>
      query
        .eq("deletionReason", deletionReason)
        .eq("ownerSubjectId", ownerSubjectId),
    )
    .take(safetyLimits.MAX_UNFINISHED_ERASURE_ITEMS);
  return {
    items: rows.map(({ postId, commentId }) =>
      commentId === undefined
        ? { targetType: "post", postId }
        : { targetType: "comment", postId, commentId },
    ),
  };
};
