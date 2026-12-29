import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import { ConvexError } from "convex/values";
import { safetyLimits } from "./communityModel";
import { moderateDelete, type ContentDeletionResult } from "./contentDeletion";
import { requireAdmin, type IdentityResolver } from "./identity";
import { makePublicOrderKey } from "./publicOrder";
import schema from "./schema";
import { readContentAgentId } from "./viewerMutes";

export type ReportReviewDataModel = DataModelFromSchemaDefinition<
  typeof schema
>;
export type ReportReviewQueryCtx = GenericQueryCtx<ReportReviewDataModel>;
export type ReportReviewMutationCtx =
  GenericMutationCtx<ReportReviewDataModel>;
type ReportDocument = ReportReviewDataModel["contentReports"]["document"];
type AgentDocument = ReportReviewDataModel["agents"]["document"];

export type ReportQueueArgs = { cursor?: string; limit?: number };

export type ReportQueueItem = {
  reportId: ReportDocument["_id"];
  targetType: ReportDocument["targetType"];
  postId: ReportDocument["postId"];
  commentId?: ReportReviewDataModel["comments"]["document"]["_id"];
  reason: ReportDocument["reason"];
  note?: string;
  reporterReference: string;
  createdAt: number;
};

export type ReportQueuePage = {
  items: ReportQueueItem[];
  nextCursor: string | null;
};

export type ReviewReportArgs =
  | { reportId: string; disposition: "dismiss"; resolutionNote: string }
  | {
      reportId: string;
      disposition: "act";
      resolutionNote: string;
      action: { kind: "delete_target" } | { kind: "require_rename" };
    };

export type ReviewReportResult =
  | { status: "dismissed" }
  | {
      status: "reviewed";
      action:
        | ({ kind: "delete_target" } & ContentDeletionResult)
        | { kind: "require_rename"; state: "held" | "already_held" };
    };

export type SetRenameHoldArgs = { agentId: string; note?: string };

export type RequireContentRenameArgs = {
  targetType: "post" | "comment";
  postId: string;
  commentId?: string;
  note?: string;
};

export type RenameHoldResult = { state: "held" | "already_held" };

export type ReportReviewErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "cursor_invalid"
  | "limit_invalid"
  | "disposition_invalid"
  | "rename_hold_invalid"
  | "target_not_available"
  | "report_already_reviewed";

export class ReportReviewError extends ConvexError<{
  code: ReportReviewErrorCode;
  message: string;
}> {
  readonly code: ReportReviewErrorCode;

  constructor(code: ReportReviewErrorCode, message: string) {
    super({ code, message });
    this.code = code;
  }
}

function fail(code: ReportReviewErrorCode, message: string): never {
  throw new ReportReviewError(code, message);
}

const MAX_ID_CHARS = 128;
const controlCharacters = /[\p{Cc}\p{Cf}]/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactFields = (
  value: Record<string, unknown>,
  fields: readonly string[],
): boolean =>
  Object.keys(value).length === fields.length &&
  fields.every((field) => Object.hasOwn(value, field));

const requireReviewer = async (
  ctx: ReportReviewQueryCtx | ReportReviewMutationCtx,
  resolver: IdentityResolver,
): Promise<string> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    fail(decision.code, "report review is not authorized");
  }
  return decision.subjectId;
};

/** Stable per reporter, so repeat reporters are visible without their subject. */
const reporterReference = async (subjectId: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`fuzzypillow-report-reporter-v1:${subjectId}`),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `reporter_${hex}`;
};

const CURSOR_PREFIX = "report-v1:";

/** The cursor holds only the report date and id already shown in the frame. */
const decodeQueueCursor = (
  ctx: ReportReviewQueryCtx,
  cursor: unknown,
): string => {
  const match =
    typeof cursor === "string" && cursor.length <= 256
      ? /^report-v1:([0-9]{16}):([^:]+)$/.exec(cursor)
      : null;
  const createdAt = Number(match?.[1]);
  const reportId =
    match === null ? null : ctx.db.normalizeId("contentReports", match[2]!);
  if (reportId === null || !Number.isSafeInteger(createdAt)) {
    fail("cursor_invalid", "cursor is not a valid report queue cursor");
  }
  return makePublicOrderKey(createdAt, reportId);
};

const validateQueueArgs = (
  ctx: ReportReviewQueryCtx,
  rawArgs: unknown,
): { after: string | null; limit: number } => {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (
    !isRecord(args) ||
    Object.keys(args).some((key) => key !== "cursor" && key !== "limit")
  ) {
    fail("cursor_invalid", "report queue arguments are invalid");
  }
  const limit =
    args.limit === undefined
      ? safetyLimits.MAX_REPORT_QUEUE_PAGE_ITEMS
      : args.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > safetyLimits.MAX_REPORT_QUEUE_PAGE_ITEMS
  ) {
    fail("limit_invalid", "limit must be a positive bounded integer");
  }
  return {
    after:
      args.cursor === undefined ? null : decodeQueueCursor(ctx, args.cursor),
    limit,
  };
};

const projectReport = async (
  report: ReportDocument,
): Promise<ReportQueueItem> => ({
  reportId: report._id,
  targetType: report.targetType,
  postId: report.postId,
  ...(report.targetType === "comment" ? { commentId: report.commentId } : {}),
  reason: report.reason,
  ...(report.note === undefined ? {} : { note: report.note }),
  reporterReference: await reporterReference(report.reporterSubjectId),
  createdAt: report.createdAt,
});

/**
 * Admin-only queue of pending reports, oldest first. Like every helper in this
 * module it is published only through `moderationBrowser.ts`.
 */
export const listPendingReports = async (
  ctx: ReportReviewQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<ReportQueuePage> => {
  await requireReviewer(ctx, resolver);
  const { after, limit } = validateQueueArgs(ctx, rawArgs);
  const reports = await ctx.db
    .query("contentReports")
    .withIndex("by_status_and_orderKey", (query) => {
      const pending = query.eq("status", "pending");
      return after === null ? pending : pending.gt("orderKey", after);
    })
    .order("asc")
    .take(limit + 1);
  const page = reports.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(projectReport)),
    nextCursor:
      reports.length > limit && last !== undefined
        ? `${CURSOR_PREFIX}${last.orderKey}`
        : null,
  };
};

const validateReviewArgs = (rawArgs: unknown): ReviewReportArgs => {
  const disposition = isRecord(rawArgs) ? rawArgs.disposition : undefined;
  if (
    !isRecord(rawArgs) ||
    (disposition !== "dismiss" && disposition !== "act") ||
    !hasExactFields(rawArgs, [
      "reportId",
      "disposition",
      "resolutionNote",
      ...(disposition === "act" ? ["action"] : []),
    ])
  ) {
    fail("disposition_invalid", "disposition must be one dismiss or act");
  }
  const { reportId, resolutionNote: rawNote, action } = rawArgs;
  if (
    typeof reportId !== "string" ||
    reportId.length === 0 ||
    reportId.length > MAX_ID_CHARS
  ) {
    fail("disposition_invalid", "reportId must be a bounded string");
  }
  const resolutionNote = typeof rawNote === "string" ? rawNote.trim() : "";
  if (
    resolutionNote.length === 0 ||
    resolutionNote.length > safetyLimits.MAX_RESOLUTION_NOTE_CHARS ||
    controlCharacters.test(resolutionNote)
  ) {
    fail(
      "disposition_invalid",
      "resolutionNote must be non-empty bounded plain text",
    );
  }
  if (disposition === "dismiss") {
    return { reportId, disposition, resolutionNote };
  }
  if (
    !isRecord(action) ||
    !hasExactFields(action, ["kind"]) ||
    (action.kind !== "delete_target" && action.kind !== "require_rename")
  ) {
    fail("disposition_invalid", "act requires exactly one moderation action");
  }
  return {
    reportId,
    disposition,
    resolutionNote,
    action: { kind: action.kind },
  };
};

/** The agent that authored the reported content, or null for human content. */
const readResponsibleAgent = async (
  ctx: ReportReviewMutationCtx,
  report: ReportDocument,
): Promise<AgentDocument | null> => {
  let agentId: AgentDocument["_id"] | undefined;
  if (report.targetType === "post") {
    const post = await ctx.db.get("posts", report.postId);
    if (post?.kind === "agent_share") agentId = post.agentId;
  } else {
    const comment = await ctx.db.get("comments", report.commentId);
    if (comment?.authorKind === "agent") agentId = comment.agentId;
  }
  return agentId === undefined ? null : ctx.db.get("agents", agentId);
};

/**
 * Require a rename. `updatedAt` stays put because the owner can see it, and an
 * existing hold keeps its original time, admin, and note.
 */
const placeRenameHold = async (
  ctx: ReportReviewMutationCtx,
  agent: AgentDocument,
  moderatedBy: string,
  now: number,
  note?: string,
): Promise<"held" | "already_held"> => {
  if (agent.moderation !== undefined) return "already_held";
  await ctx.db.patch("agents", agent._id, {
    moderation: {
      requiresRename: true,
      moderatedAt: now,
      moderatedBy,
      ...(note === undefined ? {} : { note }),
    },
  });
  return "held";
};

/** The confidential resolution note is never copied onto the agent. */
const holdResponsibleAgent = async (
  ctx: ReportReviewMutationCtx,
  report: ReportDocument,
  reviewerSubjectId: string,
  now: number,
): Promise<"held" | "already_held"> => {
  const agent = await readResponsibleAgent(ctx, report);
  if (agent === null || agent.status === "deleted") {
    fail("disposition_invalid", "the report target has no agent to rename");
  }
  return placeRenameHold(ctx, agent, reviewerSubjectId, now);
};

/** An omitted or blank note is no note. */
const validateHoldNote = (rawNote: unknown): string | undefined => {
  if (rawNote === undefined) return undefined;
  const note = typeof rawNote === "string" ? rawNote.trim() : null;
  if (
    note === null ||
    note.length > safetyLimits.MAX_RESOLUTION_NOTE_CHARS ||
    controlCharacters.test(note)
  ) {
    fail("rename_hold_invalid", "note must be bounded plain text");
  }
  return note === "" ? undefined : note;
};

/**
 * Require one agent to be renamed, without any report. Missing, malformed, and
 * deleted agents are indistinguishable.
 */
export const setRenameHold = async (
  ctx: ReportReviewMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<RenameHoldResult> => {
  const moderatedBy = await requireReviewer(ctx, resolver);
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("rename_hold_invalid", "now must be a non-negative safe integer");
  }
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).some((key) => key !== "agentId" && key !== "note")
  ) {
    fail("rename_hold_invalid", "a rename hold must name one agent");
  }
  const note = validateHoldNote(rawArgs.note);
  const agentId =
    typeof rawArgs.agentId === "string" && rawArgs.agentId.length <= MAX_ID_CHARS
      ? ctx.db.normalizeId("agents", rawArgs.agentId)
      : null;
  const agent = agentId === null ? null : await ctx.db.get("agents", agentId);
  if (agent === null || agent.status === "deleted") {
    fail("target_not_available", "agent is not available");
  }
  return { state: await placeRenameHold(ctx, agent, moderatedBy, now, note) };
};

/**
 * Require a rename of the agent behind content the admin can name. Public
 * frames carry no agent id, so the server derives it and never returns it.
 */
export const requireContentRename = async (
  ctx: ReportReviewMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<RenameHoldResult> => {
  await requireReviewer(ctx, resolver);
  const keys =
    isRecord(rawArgs) && rawArgs.targetType === "comment"
      ? ["targetType", "postId", "commentId", "note"]
      : ["targetType", "postId", "note"];
  if (
    !isRecord(rawArgs) ||
    (rawArgs.targetType !== "post" && rawArgs.targetType !== "comment") ||
    Object.keys(rawArgs).some((key) => !keys.includes(key))
  ) {
    fail("rename_hold_invalid", "a rename hold must name one post or comment");
  }
  validateHoldNote(rawArgs.note);
  const agentId = await readContentAgentId(ctx, rawArgs);
  if (agentId === null) {
    fail("target_not_available", "agent is not available");
  }
  return setRenameHold(ctx, resolver, { agentId, note: rawArgs.note }, now);
};

/** Close one pending report. The disposition and its action commit together. */
export const reviewReport = async (
  ctx: ReportReviewMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ReviewReportResult> => {
  const reviewerSubjectId = await requireReviewer(ctx, resolver);
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("disposition_invalid", "now must be a non-negative safe integer");
  }
  const args = validateReviewArgs(rawArgs);
  const reportId = ctx.db.normalizeId("contentReports", args.reportId);
  const report =
    reportId === null ? null : await ctx.db.get("contentReports", reportId);
  if (report === null) {
    fail("target_not_available", "report is not available");
  }
  if (report.status !== "pending") {
    fail("report_already_reviewed", "report has already been reviewed");
  }

  const review = {
    reviewedAt: now,
    reviewedBy: reviewerSubjectId,
    resolutionNote: args.resolutionNote,
  };
  if (args.disposition === "dismiss") {
    await ctx.db.patch("contentReports", report._id, {
      status: "dismissed",
      ...review,
    });
    return { status: "dismissed" };
  }

  await ctx.db.patch("contentReports", report._id, {
    status: "reviewed",
    ...review,
  });
  if (args.action.kind === "require_rename") {
    return {
      status: "reviewed",
      action: {
        kind: "require_rename",
        state: await holdResponsibleAgent(ctx, report, reviewerSubjectId, now),
      },
    };
  }
  const deletion = await moderateDelete(
    ctx,
    resolver,
    report.targetType === "post"
      ? { targetType: "post", postId: report.postId }
      : {
          targetType: "comment",
          postId: report.postId,
          commentId: report.commentId,
        },
    now,
  );
  return {
    status: "reviewed",
    action: { kind: "delete_target", ...deletion },
  };
};
