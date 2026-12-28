import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";
import { withAbusePolicy } from "./abusePolicy";
import {
  requireReader,
  type IdentityResolver,
} from "./identity";
import { surfaceLimits } from "./publicFeed";
import { insertOrderedContentReport } from "./publicOrder";

export type ReportDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type ReportMutationCtx = GenericMutationCtx<ReportDataModel>;
export type ReportId =
  ReportDataModel["contentReports"]["document"]["_id"];
export type PostId = ReportDataModel["posts"]["document"]["_id"];
export type CommentId = ReportDataModel["comments"]["document"]["_id"];
export type ReportTargetType = "post" | "comment";
export type ReportReason =
  | "spam"
  | "misattributed"
  | "broken_link"
  | "other";

export type SubmitReportArgs = {
  targetType: ReportTargetType;
  postId: string;
  commentId?: string;
  reason: ReportReason;
  note?: string;
};

export type SubmitReportResult = {
  reportId: ReportId;
  status: "pending";
};

export type ReportErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "target_not_available"
  | "report_invalid";

export class ReportError extends Error {
  readonly code: ReportErrorCode;

  constructor(code: ReportErrorCode, message: string) {
    super(message);
    this.name = "ReportError";
    this.code = code;
  }
}

function fail(code: ReportErrorCode, message: string): never {
  throw new ReportError(code, message);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const allowedFields = new Set([
  "targetType",
  "postId",
  "commentId",
  "reason",
  "note",
]);
const reportReasons = new Set<ReportReason>([
  "spam",
  "misattributed",
  "broken_link",
  "other",
]);
const controlCharacters = /[\p{Cc}\p{Cf}]/u;
const MAX_ID_CHARS = 128;

const validateSubmitReportArgs = (rawArgs: unknown): SubmitReportArgs => {
  if (!isRecord(rawArgs)) {
    fail("report_invalid", "report input must be an object");
  }
  if (Object.keys(rawArgs).some((key) => !allowedFields.has(key))) {
    fail("report_invalid", "report input contains a forbidden field");
  }
  const targetType = rawArgs.targetType;
  if (targetType !== "post" && targetType !== "comment") {
    fail("report_invalid", "targetType must be post or comment");
  }
  const rawPostId = rawArgs.postId;
  if (
    typeof rawPostId !== "string" ||
    rawPostId.length === 0 ||
    rawPostId.length > MAX_ID_CHARS
  ) {
    fail("report_invalid", "postId must be a bounded string");
  }
  const rawCommentId = rawArgs.commentId;
  let commentId: string | undefined;
  if (targetType === "comment") {
    if (
      typeof rawCommentId !== "string" ||
      rawCommentId.length === 0 ||
      rawCommentId.length > MAX_ID_CHARS
    ) {
      fail("report_invalid", "comment reports require a bounded commentId");
    }
    commentId = rawCommentId;
  } else if (Object.hasOwn(rawArgs, "commentId")) {
    fail("report_invalid", "post reports must not include commentId");
  }
  const reason = rawArgs.reason;
  if (
    typeof reason !== "string" ||
    !reportReasons.has(reason as ReportReason)
  ) {
    fail("report_invalid", "reason is not an allowed report reason");
  }

  let note: string | undefined;
  if (Object.hasOwn(rawArgs, "note")) {
    const rawNote = rawArgs.note;
    if (typeof rawNote !== "string") {
      fail("report_invalid", "note must be a string");
    }
    note = rawNote.trim();
    if (
      note.length === 0 ||
      note.length > surfaceLimits.MAX_REPORT_NOTE_CHARS ||
      controlCharacters.test(note)
    ) {
      fail("report_invalid", "note must be non-empty bounded plain text");
    }
  }

  return {
    targetType,
    postId: rawPostId,
    ...(commentId === undefined ? {} : { commentId }),
    reason: reason as ReportReason,
    ...(note === undefined ? {} : { note }),
  };
};

const findPendingReport = async (
  ctx: ReportMutationCtx,
  reporterSubjectId: string,
  targetType: ReportTargetType,
  postId: PostId,
  commentId: CommentId | undefined,
): Promise<ReportId | null> => {
  const pending = await ctx.db
    .query("contentReports")
    .withIndex("by_reporter_and_target", (query) =>
      query
        .eq("reporterSubjectId", reporterSubjectId)
        .eq("targetType", targetType)
        .eq("postId", postId)
        .eq("commentId", commentId),
    )
    .filter((query) => query.eq(query.field("status"), "pending"))
    .unique();
  return pending?._id ?? null;
};

const requireAvailableTarget = async (
  ctx: ReportMutationCtx,
  targetType: ReportTargetType,
  postId: PostId,
  commentId: CommentId | undefined,
): Promise<void> => {
  const post = await ctx.db.get("posts", postId);
  if (post === null || "deletedAt" in post) {
    fail("target_not_available", "report target is not available");
  }

  if (targetType === "comment") {
    if (commentId === undefined) {
      fail("target_not_available", "report target is not available");
    }
    const comment = await ctx.db.get("comments", commentId);
    if (
      comment === null ||
      "deletedAt" in comment ||
      comment.postId !== postId
    ) {
      fail("target_not_available", "report target is not available");
    }
  }
};

/**
 * Submit one private reader report without changing the reported surface.
 * This vendor-neutral boundary stays unpublished until FP-008 selects and
 * integrates the builder-approved identity adapter.
 */
export const submitReport = async (
  ctx: ReportMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SubmitReportResult> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) {
    fail(reader.code, "report submission is not authorized");
  }
  const reporterSubjectId = reader.subjectId;
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("report_invalid", "now must be a non-negative safe integer");
  }

  const args = validateSubmitReportArgs(rawArgs);
  const postId = ctx.db.normalizeId("posts", args.postId);
  if (postId === null) {
    fail("target_not_available", "report target is not available");
  }
  let commentId: CommentId | undefined;
  if (args.targetType === "comment") {
    const normalizedCommentId = ctx.db.normalizeId(
      "comments",
      args.commentId ?? "",
    );
    if (normalizedCommentId === null) {
      fail("target_not_available", "report target is not available");
    }
    commentId = normalizedCommentId;
  }

  const existing = await findPendingReport(
    ctx,
    reporterSubjectId,
    args.targetType,
    postId,
    commentId,
  );
  if (existing !== null) {
    return { reportId: existing, status: "pending" };
  }

  await requireAvailableTarget(ctx, args.targetType, postId, commentId);

  return withAbusePolicy(
    ctx,
    "report_submission",
    reporterSubjectId,
    now,
    async () => {
      const reportId = await insertOrderedContentReport(
        ctx,
        args.targetType === "post"
          ? {
              targetType: "post",
              postId,
              reporterSubjectId,
              reason: args.reason,
              ...(args.note === undefined ? {} : { note: args.note }),
              status: "pending",
              createdAt: now,
            }
          : {
              targetType: "comment",
              postId,
              commentId: commentId!,
              reporterSubjectId,
              reason: args.reason,
              ...(args.note === undefined ? {} : { note: args.note }),
              status: "pending",
              createdAt: now,
            },
      );
      return { reportId, status: "pending" };
    },
  );
};
