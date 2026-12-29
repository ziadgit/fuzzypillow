import { mutationGeneric, queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import { AbusePolicyError } from "./abusePolicy";
import {
  listMySourceSuggestions,
  listSuggestionQueue,
  reviewSourceSuggestion,
  SourceSuggestionError,
  submitSourceSuggestion,
  withdrawSourceSuggestion,
  type SourceSuggestionMutationCtx,
  type SourceSuggestionQueryCtx,
} from "./sourceSuggestions";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (
      error instanceof SourceSuggestionError ||
      error instanceof AbusePolicyError
    ) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helper, which owns the stable typed codes.

/** Suggest one source. The reader's equivalent pending one is kept unchanged. */
export const submitSuggestion = mutationGeneric({
  args: v.object({ submittedUrl: v.any(), note: v.optional(v.any()) }),
  returns: v.object({
    suggestionId: v.id("sourceSuggestions"),
    state: v.union(v.literal("created"), v.literal("existing")),
    status: v.literal("pending"),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      submitSourceSuggestion(
        ctx as unknown as SourceSuggestionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});

/** The signed-in reader's own suggestions. Every rerun reauthorizes. */
export const mySuggestions = queryGeneric({
  args: v.object({
    cursor: v.optional(v.any()),
    limit: v.optional(v.any()),
  }),
  returns: v.object({
    items: v.array(
      v.object({
        suggestionId: v.id("sourceSuggestions"),
        submittedUrl: v.string(),
        note: v.optional(v.string()),
        status: v.union(
          v.literal("pending"),
          v.literal("approved"),
          v.literal("rejected"),
          v.literal("withdrawn"),
        ),
        submittedAt: v.number(),
        reviewedAt: v.optional(v.number()),
      }),
    ),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listMySourceSuggestions(
        ctx as unknown as SourceSuggestionQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Withdraw one of the signed-in reader's own pending suggestions. */
export const withdrawSuggestion = mutationGeneric({
  args: v.object({ suggestionId: v.any() }),
  returns: v.object({
    state: v.union(v.literal("withdrawn"), v.literal("already_withdrawn")),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      withdrawSourceSuggestion(
        ctx as unknown as SourceSuggestionMutationCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/** Admin-only suggestions of one review status. Every rerun reauthorizes. */
export const suggestionQueue = queryGeneric({
  args: v.object({
    status: v.optional(v.any()),
    cursor: v.optional(v.any()),
    limit: v.optional(v.any()),
  }),
  returns: v.object({
    items: v.array(
      v.object({
        suggestionId: v.id("sourceSuggestions"),
        submittedUrl: v.string(),
        note: v.optional(v.string()),
        submitterReference: v.string(),
        status: v.union(
          v.literal("pending"),
          v.literal("approved"),
          v.literal("rejected"),
        ),
        submittedAt: v.number(),
        reviewedAt: v.optional(v.number()),
        reviewNote: v.optional(v.string()),
        approvedArticleId: v.optional(v.id("candidateArticles")),
      }),
    ),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      listSuggestionQueue(
        ctx as unknown as SourceSuggestionQueryCtx,
        workOsIdentityResolver,
        args,
      ),
    ),
});

/**
 * Close one pending suggestion as an active admin. Approval records the
 * decision only: nothing is fetched, imported, or added to the shelf.
 */
export const reviewSuggestion = mutationGeneric({
  args: v.object({
    suggestionId: v.any(),
    decision: v.any(),
    reviewNote: v.optional(v.any()),
    approvedArticleId: v.optional(v.any()),
  }),
  returns: v.object({
    suggestionId: v.id("sourceSuggestions"),
    status: v.union(v.literal("approved"), v.literal("rejected")),
    approvedArticleId: v.optional(v.id("candidateArticles")),
  }),
  handler: async (ctx, args) =>
    withTransportErrors(() =>
      reviewSourceSuggestion(
        ctx as unknown as SourceSuggestionMutationCtx,
        workOsIdentityResolver,
        args,
        Date.now(),
      ),
    ),
});
