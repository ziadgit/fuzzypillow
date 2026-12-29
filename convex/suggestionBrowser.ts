import { queryGeneric } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  listSuggestionQueue,
  SourceSuggestionError,
  type SourceSuggestionQueryCtx,
} from "./sourceSuggestions";
import { workOsIdentityResolver } from "./workosIdentity";

const withTransportErrors = async <Result>(
  operation: () => Promise<Result>,
): Promise<Result> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof SourceSuggestionError) {
      throw new ConvexError({ code: error.code, message: error.message });
    }
    throw error;
  }
};

// Field values stay `any` below so that authorization runs first and malformed
// values reach the domain helper, which owns the stable typed codes.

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
