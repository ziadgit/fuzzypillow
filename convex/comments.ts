import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";
import { withAbusePolicy } from "./abuse-policy";
import {
  requireCommentAuthor,
  type IdentityResolver,
} from "./identity";
import {
  insertOrderedComment,
  type CommentId,
  type CommentInsert,
} from "./public-order";
import { surfaceLimits } from "./public-feed";

export type CommentDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type CommentMutationCtx = GenericMutationCtx<CommentDataModel>;

export type CreateCommentArgs = {
  postId: string;
  body: string;
  requestKey?: string;
};

export type CreateCommentResult = { commentId: CommentId };

export type CommentCreationErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "post_not_available"
  | "body_invalid"
  | "author_handle_unavailable"
  | "request_key_invalid";

export class CommentCreationError extends Error {
  readonly code: CommentCreationErrorCode;

  constructor(code: CommentCreationErrorCode, message: string) {
    super(message);
    this.name = "CommentCreationError";
    this.code = code;
  }
}

function fail(
  code: CommentCreationErrorCode,
  message: string,
): never {
  throw new CommentCreationError(code, message);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validateCreateCommentArgs = (rawArgs: unknown): CreateCommentArgs => {
  if (!isRecord(rawArgs)) {
    fail("body_invalid", "comment input must be an object");
  }
  const allowed = new Set(["postId", "body", "requestKey"]);
  if (Object.keys(rawArgs).some((key) => !allowed.has(key))) {
    fail(
      "body_invalid",
      "comment input accepts only postId, body, and optional requestKey",
    );
  }
  if (
    !Object.hasOwn(rawArgs, "postId") ||
    typeof rawArgs.postId !== "string" ||
    rawArgs.postId.length === 0
  ) {
    fail("post_not_available", "post is not available");
  }
  if (
    !Object.hasOwn(rawArgs, "body") ||
    typeof rawArgs.body !== "string"
  ) {
    fail("body_invalid", "comment body must be a string");
  }
  const body = rawArgs.body.trim();
  if (
    body.length === 0 ||
    body.length > surfaceLimits.MAX_COMMENT_BODY_CHARS
  ) {
    fail("body_invalid", "comment body must be non-empty and bounded");
  }

  let requestKey: string | undefined;
  if (Object.hasOwn(rawArgs, "requestKey")) {
    if (
      typeof rawArgs.requestKey !== "string" ||
      rawArgs.requestKey.trim().length === 0 ||
      rawArgs.requestKey.length > surfaceLimits.MAX_REQUEST_KEY_CHARS
    ) {
      fail(
        "request_key_invalid",
        "requestKey must be a bounded non-empty string",
      );
    }
    requestKey = rawArgs.requestKey;
  }
  return {
    postId: rawArgs.postId,
    body,
    ...(requestKey === undefined ? {} : { requestKey }),
  };
};

/**
 * Human comment mutation boundary. It remains vendor-neutral and is not exposed
 * as a Convex function until the builder-selected identity adapter (FP-008)
 * and the shipped browser mutation (FP-016c) are integrated.
 */
export const createHumanComment = async (
  ctx: CommentMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<CreateCommentResult> => {
  const author = await requireCommentAuthor(ctx, resolver);
  if (!author.allowed) {
    fail(author.code, "comment creation is not authorized");
  }

  const args = validateCreateCommentArgs(rawArgs);
  if (args.requestKey !== undefined) {
    const existing = await ctx.db
      .query("comments")
      .withIndex("by_authorSubjectId_and_requestKey", (query) =>
        query
          .eq("authorSubjectId", author.subjectId)
          .eq("requestKey", args.requestKey!),
      )
      .unique();
    if (existing !== null) return { commentId: existing._id };
  }

  const postId = ctx.db.normalizeId("posts", args.postId);
  if (postId === null) {
    fail("post_not_available", "post is not available");
  }
  const post = await ctx.db.get("posts", postId);
  if (post === null || "deletedAt" in post) {
    fail("post_not_available", "post is not available");
  }

  return withAbusePolicy(
    ctx,
    "comment_creation",
    author.subjectId,
    now,
    async () => {
      const document: CommentInsert = {
        postId,
        authorKind: "human",
        authorSubjectId: author.subjectId,
        authorDisplayHandle: author.publicDisplayHandle,
        body: args.body,
        ...(args.requestKey === undefined
          ? {}
          : { requestKey: args.requestKey }),
        createdAt: now,
      };
      const commentId = await insertOrderedComment(ctx, document);
      return { commentId };
    },
  );
};
