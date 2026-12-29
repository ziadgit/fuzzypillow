import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";
import {
  requireAdmin,
  requireReader,
  type AuthorizationDecision,
  type IdentityReadContext,
  type IdentityResolver,
} from "./identity";
import { surfaceLimits } from "./publicFeed";
import {
  listUnfinishedErasures,
  trackErasure,
  type UnfinishedErasuresResult,
} from "./unfinishedErasures";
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
type DeletionReason = "author_request" | "moderation" | "account_deletion";
export type PostDeletionReason = DeletionReason | "source_removal";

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

/** What the resolved principal may delete among one thread's supplied ids. */
export type OwnContentResult = {
  canDeletePost: boolean;
  deletableCommentIds: CommentDocument["_id"][];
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

/** Only human comments are deletable by their author. */
const isOwnComment = (
  comment: CommentDocument | null,
  subjectId: string,
): comment is CommentDocument =>
  comment !== null &&
  comment.authorKind === "human" &&
  comment.authorSubjectId === subjectId;

/** A share also needs the linked run that created it. */
const isOwnPost = async (
  ctx: IdentityReadContext,
  post: PostDocument,
  subjectId: string,
): Promise<boolean> => {
  if (post.kind === "editor_curated") {
    return post.createdBySubjectId === subjectId;
  }
  const agent = await ctx.db.get("agents", post.agentId);
  if (agent?.ownerSubjectId !== subjectId) return false;
  const run = await ctx.db
    .query("agentRuns")
    .withIndex("by_postId", (query) => query.eq("postId", post._id))
    .first();
  return run?.agentId === post.agentId;
};

/** Clear the body, captured handle, and prompt copies; keep the shell. */
export const tombstoneComment = async (
  ctx: ContentDeletionMutationCtx,
  comment: CommentDocument,
  deletionReason: DeletionReason,
  now: number,
): Promise<ContentDeletionResult> => {
  const target = { postId: comment.postId, commentId: comment._id };
  const ownerSubjectId = comment.authorSubjectId;
  if ("deletedAt" in comment) {
    return trackErasure(
      ctx,
      target,
      { deletionReason: comment.deletionReason, ownerSubjectId },
      {
        state: "already_deleted",
        promptCopies: await scrubCommentPromptCopies(ctx, comment._id),
      },
    );
  }
  const deletion = { body: "" as const, deletedAt: now, deletionReason };
  if (comment.authorKind === "human") {
    const { authorDisplayHandle: _handle, ...shell } = comment;
    await ctx.db.replace("comments", comment._id, { ...shell, ...deletion });
  } else {
    await ctx.db.replace("comments", comment._id, { ...comment, ...deletion });
  }
  return trackErasure(
    ctx,
    target,
    { deletionReason, ownerSubjectId },
    {
      state: "deleted",
      promptCopies: await scrubCommentPromptCopies(ctx, comment._id),
    },
  );
};

/** Clear an agent share's reason and prompt copies; keep the shell. */
export const tombstonePost = async (
  ctx: ContentDeletionMutationCtx,
  post: PostDocument,
  deletionReason: PostDeletionReason,
  now: number,
): Promise<ContentDeletionResult> => {
  const target = { postId: post._id };
  const ownerSubjectId =
    post.kind === "editor_curated"
      ? post.createdBySubjectId
      : post.authorSubjectId;
  if ("deletedAt" in post) {
    return trackErasure(
      ctx,
      target,
      { deletionReason: post.deletionReason, ownerSubjectId },
      {
        state: "already_deleted",
        promptCopies: await scrubPostPromptCopies(ctx, post._id),
      },
    );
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
  return trackErasure(
    ctx,
    target,
    { deletionReason, ownerSubjectId },
    {
      state: "deleted",
      promptCopies: await scrubPostPromptCopies(ctx, post._id),
    },
  );
};

/**
 * Delete the resolved reader's own human comment. Missing, cross-owner, and
 * agent-authored targets share one denial. Like every helper in this module it
 * is published only through `moderationBrowser.ts`.
 */
export const deleteOwnComment = async (
  ctx: ContentDeletionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ContentDeletionResult> => {
  const reader = await requireReader(ctx, resolver);
  assertAllowed(reader);
  requireNow(now);
  const args = requireExactFields(rawArgs, ["commentId"]);
  const commentId = ctx.db.normalizeId(
    "comments",
    requireIdText(args.commentId, "commentId"),
  );
  const comment =
    commentId === null ? null : await ctx.db.get("comments", commentId);
  if (!isOwnComment(comment, reader.subjectId)) {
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
  const reader = await requireReader(ctx, resolver);
  assertAllowed(reader);
  requireNow(now);
  const args = requireExactFields(rawArgs, ["postId"]);
  const postId = ctx.db.normalizeId(
    "posts",
    requireIdText(args.postId, "postId"),
  );
  const post = postId === null ? null : await ctx.db.get("posts", postId);
  if (post === null || !(await isOwnPost(ctx, post, reader.subjectId))) {
    fail("denied", "content deletion is not authorized");
  }
  return tombstonePost(ctx, post, "author_request", now);
};

/**
 * Report which of one thread's supplied targets `deleteOwnPost` and
 * `deleteOwnComment` would delete for the resolved principal. Every other id,
 * including a missing or malformed one, is simply absent from the answer.
 */
export const readOwnContent = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<OwnContentResult> => {
  const reader = await requireReader(ctx, resolver);
  assertAllowed(reader);
  const args = requireExactFields(rawArgs, ["postId", "commentIds"]);
  if (
    !Array.isArray(args.commentIds) ||
    args.commentIds.length > surfaceLimits.MAX_THREAD_PAGE_ITEMS
  ) {
    fail("deletion_invalid", "commentIds must be a bounded list");
  }
  const isIdText = (value: unknown): value is string =>
    typeof value === "string" && value.length <= MAX_ID_CHARS;

  const postId = isIdText(args.postId)
    ? ctx.db.normalizeId("posts", args.postId)
    : null;
  const post = postId === null ? null : await ctx.db.get("posts", postId);
  if (post === null) return { canDeletePost: false, deletableCommentIds: [] };

  const deletableCommentIds: CommentDocument["_id"][] = [];
  for (const rawId of new Set<unknown>(args.commentIds)) {
    const commentId = isIdText(rawId)
      ? ctx.db.normalizeId("comments", rawId)
      : null;
    const comment =
      commentId === null ? null : await ctx.db.get("comments", commentId);
    if (
      isOwnComment(comment, reader.subjectId) &&
      comment.postId === post._id &&
      !("deletedAt" in comment)
    ) {
      deletableCommentIds.push(comment._id);
    }
  }
  return {
    canDeletePost:
      !("deletedAt" in post) && (await isOwnPost(ctx, post, reader.subjectId)),
    deletableCommentIds,
  };
};

/**
 * The oldest of the resolved principal's own deletions that still have prompt
 * copies. Finished ones leave the list, so later ones move into view.
 */
export const readOwnUnfinishedErasures = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<UnfinishedErasuresResult> => {
  const reader = await requireReader(ctx, resolver);
  assertAllowed(reader);
  return listUnfinishedErasures(ctx, "author_request", reader.subjectId);
};

/** The same list for moderated content, which any active admin may finish. */
export const readModeratedUnfinishedErasures = async (
  ctx: IdentityReadContext,
  resolver: IdentityResolver,
): Promise<UnfinishedErasuresResult> => {
  assertAllowed(await requireAdmin(ctx, resolver));
  return listUnfinishedErasures(ctx, "moderation", undefined);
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
