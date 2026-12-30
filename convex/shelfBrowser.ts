import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { ContentDeletionMutationCtx } from "./contentDeletion";
import {
  ImportModelError,
  withdrawArticle,
  withdrawArticlesBySource,
  type ImportMutationCtx,
} from "./importModel";
import {
  listShelfRecords,
  removeArticleForSource,
  SourceRemovalError,
  type ShelfRecordsQueryCtx,
} from "./sourceRemoval";
import {
  seedEditorCuratedPost,
  StarterPostError,
  type StarterPostMutationCtx,
} from "./starterPost";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (
      error instanceof ImportModelError ||
      error instanceof SourceRemovalError ||
      error instanceof StarterPostError
    ) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helpers, which own the stable typed codes.

/** Every shelf record, for active admins only. Every rerun reauthorizes. */
export const shelfRecords = queryGeneric({
  args: v.object({ cursor: v.optional(v.any()) }),
  returns: v.object({
    items: v.array(
      v.object({
        articleId: v.id("candidateArticles"),
        title: v.string(),
        domain: v.string(),
        sourceName: v.string(),
        sourceUrl: v.string(),
        state: v.union(
          v.literal("active"),
          v.literal("withdrawn"),
          v.literal("removal_unfinished"),
          v.literal("removed"),
        ),
      }),
    ),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listShelfRecords(
        ctx as unknown as ShelfRecordsQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/**
 * Publish one active record as an editor-curated post. Repeating the call
 * returns the same post unchanged.
 */
export const publishEditorPost = mutationGeneric({
  args: v.object({ articleId: v.any() }),
  returns: v.object({
    state: v.union(v.literal("created"), v.literal("existing")),
    postId: v.id("posts"),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      seedEditorCuratedPost(
        ctx as unknown as StarterPostMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** Take one record off the shelf. Its posts stay readable. */
export const withdraw = mutationGeneric({
  args: v.object({ articleId: v.any(), reason: v.any() }),
  returns: v.object({
    state: v.union(v.literal("withdrawn"), v.literal("existing")),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(async () => {
      const { state } = await withdrawArticle(
        ctx as unknown as ImportMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return { state };
    }),
});

/** Take every active record of one source off the shelf. */
export const withdrawSource = mutationGeneric({
  args: v.object({ sourceName: v.any(), reason: v.any() }),
  returns: v.object({ withdrawnCount: v.number() }),
  handler: async (ctx, args) =>
    withTransportErrors(async () => {
      const { withdrawnCount } = await withdrawArticlesBySource(
        ctx as unknown as ImportMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return { withdrawnCount };
    }),
});

/**
 * Remove one record's text and posts because its source asked. While the state
 * is `unfinished`, repeating the same call continues.
 */
export const removeForSource = mutationGeneric({
  args: v.object({ articleId: v.any() }),
  returns: v.object({
    state: v.union(
      v.literal("removed"),
      v.literal("unfinished"),
      v.literal("already_removed"),
    ),
    removedPosts: v.number(),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(async () => {
      const { state, removedPosts } = await removeArticleForSource(
        ctx as unknown as ContentDeletionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      );
      return { state, removedPosts };
    }),
});
