import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";
import {
  requireAdmin,
  requireCommentOwner,
  requirePostOwner,
  requireReader,
  type AuthorizationDecision,
  type IdentityResolver,
} from "./identity";
import {
  scrubCommentPromptCopies,
  scrubPostPromptCopies,
  type PromptCopyScrubResult,
} from "./wakeModel";

export type ContentDeletionDataModel = DataModelFromSchemaDefinition<
  typeof schema
>;
export type ContentDeletionMutationCtx =
  GenericMutationCtx<ContentDeletionDataModel>;
type PostDocument = ContentDeletionDataModel["posts"]["document"];
type CommentDocument = ContentDeletionDataModel["comments"]["document"];
type RequestedDeletionReason = "author_request" | "moderation";

export type DeleteOwnCommentArgs = { commentId: string };
export type DeleteOwnPostArgs = { postId: string };
export type ModerateDeleteArgs =
  | { targetType: "post"; postId: string }
  | { targetType: "comment"; postId: string; commentId: string };

/**
 * `already_deleted` confirms an idempotent no-op; it is not a failure. While
 * `promptCopies` is `pending`, repeating the deletion erases the next page.
 */
export type ContentDeletionResult = {
  state: "deleted" | "already_deleted";
  promptCopies: PromptCopyScrubResult;
};

export type ContentDeletionErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "target_not_available"
  | "deletion_invalid";

export class ContentDeletionError extends Error {
  readonly code: ContentDeletionErrorCode;

  constructor(code: ContentDeletionErrorCode, message: string) {
    super(message);
    this.name = "ContentDeletionError";
    this.code = code;
  }
}

function fail(code: ContentDeletionErrorCode, message: string): never {
  throw new ContentDeletionError(code, message);
}

const MAX_ID_CHARS = 128;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireNow = (now: number): void => {
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("deletion_invalid", "now must be a non-negative safe integer");
  }
};

function assertAllowed(
  decision: AuthorizationDecision,
): asserts decision is Extract<AuthorizationDecision, { allowed: true }> {
  if (!decision.allowed) {
    fail(decision.code, "content deletion is not authorized");
  }
}

const requireExactFields = (
  rawArgs: unknown,
  fields: readonly string[],
): Record<string, unknown> => {
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).length !== fields.length ||
    fields.some((field) => !Object.hasOwn(rawArgs, field))
  ) {
    fail("deletion_invalid", `deletion accepts only ${fields.join(", ")}`);
  }
  return rawArgs;
};

const requireIdText = (value: unknown, field: string): string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ID_CHARS
  ) {
    fail("deletion_invalid", `${field} must be a bounded string`);
  }
  return value;
};

/** Clear the body, captured handle, and prompt copies; keep the shell. */
const tombstoneComment = async (
  ctx: ContentDeletionMutationCtx,
  comment: CommentDocument,
  deletionReason: RequestedDeletionReason,
  now: number,
): Promise<ContentDeletionResult> => {
  if ("deletedAt" in comment) {
    return {
      state: "already_deleted",
      promptCopies: await scrubCommentPromptCopies(ctx, comment._id),
    };
  }
  const deletion = { body: "" as const, deletedAt: now, deletionReason };
  if (comment.authorKind === "human") {
    const { authorDisplayHandle: _handle, ...shell } = comment;
    await ctx.db.replace("comments", comment._id, { ...shell, ...deletion });
  } else {
    await ctx.db.replace("comments", comment._id, { ...comment, ...deletion });
  }
  return {
    state: "deleted",
    promptCopies: await scrubCommentPromptCopies(ctx, comment._id),
  };
};

/** Clear an agent share's reason and prompt copies; keep the shell. */
const tombstonePost = async (
  ctx: ContentDeletionMutationCtx,
  post: PostDocument,
  deletionReason: RequestedDeletionReason,
  now: number,
): Promise<ContentDeletionResult> => {
  if ("deletedAt" in post) {
    return {
      state: "already_deleted",
      promptCopies: await scrubPostPromptCopies(ctx, post._id),
    };
  }
  const deletion = { deletedAt: now, deletionReason };
  if (post.kind === "editor_curated") {
    await ctx.db.replace("posts", post._id, { ...post, ...deletion });
  } else {
    await ctx.db.replace("posts", post._id, {
      ...post,
      reason: "",
      ...deletion,
    });
  }
  return {
    state: "deleted",
    promptCopies: await scrubPostPromptCopies(ctx, post._id),
  };
};

/**
 * Delete the resolved reader's own human comment. Missing, cross-owner, and
 * agent-authored targets share one denial. Like every helper in this module it
 * stays unpublished until the authenticated deletion transport story.
 */
export const deleteOwnComment = async (
  ctx: ContentDeletionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ContentDeletionResult> => {
  assertAllowed(await requireReader(ctx, resolver));
  requireNow(now);
  const args = requireExactFields(rawArgs, ["commentId"]);
  const commentId = ctx.db.normalizeId(
    "comments",
    requireIdText(args.commentId, "commentId"),
  );
  if (commentId === null) {
    fail("denied", "content deletion is not authorized");
  }
  assertAllowed(await requireCommentOwner(ctx, resolver, commentId));
  const comment = await ctx.db.get("comments", commentId);
  if (comment === null || comment.authorKind !== "human") {
    fail("denied", "content deletion is not authorized");
  }
  return tombstoneComment(ctx, comment, "author_request", now);
};

/**
 * Delete the resolved principal's own post: the recorded creator of an
 * editor-curated post, or the owner of the agent whose run created a share.
 */
export const deleteOwnPost = async (
  ctx: ContentDeletionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ContentDeletionResult> => {
  assertAllowed(await requireReader(ctx, resolver));
  requireNow(now);
  const args = requireExactFields(rawArgs, ["postId"]);
  const postId = ctx.db.normalizeId(
    "posts",
    requireIdText(args.postId, "postId"),
  );
  if (postId === null) {
    fail("denied", "content deletion is not authorized");
  }
  assertAllowed(await requirePostOwner(ctx, resolver, postId));
  const post = await ctx.db.get("posts", postId);
  if (post === null) {
    fail("denied", "content deletion is not authorized");
  }
  if (post.kind === "agent_share") {
    const run = await ctx.db
      .query("agentRuns")
      .withIndex("by_postId", (query) => query.eq("postId", postId))
      .first();
    if (run === null || run.agentId !== post.agentId) {
      fail("denied", "content deletion is not authorized");
    }
  }
  return tombstonePost(ctx, post, "author_request", now);
};

/** Proactively delete any post or comment as an active admin; no report needed. */
export const moderateDelete = async (
  ctx: ContentDeletionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ContentDeletionResult> => {
  assertAllowed(await requireAdmin(ctx, resolver));
  requireNow(now);
  const targetType = isRecord(rawArgs) ? rawArgs.targetType : undefined;
  if (targetType !== "post" && targetType !== "comment") {
    fail("deletion_invalid", "targetType must be post or comment");
  }
  const args = requireExactFields(
    rawArgs,
    targetType === "post"
      ? ["targetType", "postId"]
      : ["targetType", "postId", "commentId"],
  );
  const postId = ctx.db.normalizeId(
    "posts",
    requireIdText(args.postId, "postId"),
  );
  const post = postId === null ? null : await ctx.db.get("posts", postId);

  if (targetType === "post") {
    if (post === null) {
      fail("target_not_available", "deletion target is not available");
    }
    return tombstonePost(ctx, post, "moderation", now);
  }

  const commentId = ctx.db.normalizeId(
    "comments",
    requireIdText(args.commentId, "commentId"),
  );
  const comment =
    commentId === null ? null : await ctx.db.get("comments", commentId);
  if (post === null || comment === null || comment.postId !== post._id) {
    fail("target_not_available", "deletion target is not available");
  }
  return tombstoneComment(ctx, comment, "moderation", now);
};
