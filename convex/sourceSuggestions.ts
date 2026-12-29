import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import schema from "./schema";
import { canonicalizeUrl, importLimits } from "./catalog";
import { withAbusePolicy } from "./abusePolicy";
import { insertOrderedSourceSuggestion, makePublicOrderKey } from "./publicOrder";
import {
  opaqueSubjectReference,
  requireAdmin,
  requireReader,
  type IdentityResolver,
} from "./identity";

export type SourceSuggestionDataModel =
  DataModelFromSchemaDefinition<typeof schema>;
export type SourceSuggestionMutationCtx =
  GenericMutationCtx<SourceSuggestionDataModel>;
export type SourceSuggestionQueryCtx =
  GenericQueryCtx<SourceSuggestionDataModel>;
export type SourceSuggestionId =
  SourceSuggestionDataModel["sourceSuggestions"]["document"]["_id"];
export type SourceSuggestionArticleId =
  SourceSuggestionDataModel["candidateArticles"]["document"]["_id"];

export const sourceSuggestionLimits = Object.freeze({
  MAX_URL_CHARS: importLimits.MAX_URL_CHARS,
  MAX_NOTE_CHARS: importLimits.MAX_NOTE_CHARS,
  MAX_REVIEW_NOTE_CHARS: importLimits.MAX_NOTE_CHARS,
  MAX_HISTORY_PAGE_ITEMS: 50,
  MAX_QUEUE_PAGE_ITEMS: 50,
});

export type SubmitSourceSuggestionArgs = {
  submittedUrl: string;
  note?: string;
};

export type SubmitSourceSuggestionResult = {
  suggestionId: SourceSuggestionId;
  state: "created" | "existing";
  status: "pending";
};

export type ReviewSourceSuggestionArgs = {
  suggestionId: string;
  decision: "approve" | "reject";
  reviewNote?: string;
  approvedArticleId?: string;
};

export type ReviewSourceSuggestionResult = {
  suggestionId: SourceSuggestionId;
  status: "approved" | "rejected";
  approvedArticleId?: SourceSuggestionArticleId;
};

export type MySourceSuggestionsArgs = { cursor?: string; limit?: number };

export type MySourceSuggestionsResult = {
  items: Array<{
    suggestionId: SourceSuggestionId;
    submittedUrl: string;
    note?: string;
    status: "pending" | "approved" | "rejected" | "withdrawn";
    submittedAt: number;
    reviewedAt?: number;
  }>;
  nextCursor: string | null;
};

export type WithdrawSourceSuggestionArgs = { suggestionId: string };

export type WithdrawSourceSuggestionResult = {
  state: "withdrawn" | "already_withdrawn";
};

export type SuggestionQueueStatus = "pending" | "approved" | "rejected";

export type SuggestionQueueArgs = {
  status?: SuggestionQueueStatus;
  cursor?: string;
  limit?: number;
};

export type SuggestionQueueItem = {
  suggestionId: SourceSuggestionId;
  submittedUrl: string;
  note?: string;
  submitterReference: string;
  status: SuggestionQueueStatus;
  submittedAt: number;
  reviewedAt?: number;
  reviewNote?: string;
  approvedArticleId?: SourceSuggestionArticleId;
};

export type SuggestionQueueResult = {
  items: SuggestionQueueItem[];
  nextCursor: string | null;
};

export type SourceSuggestionErrorCode =
  | "unauthenticated"
  | "denied"
  | "account_inactive"
  | "invalid_input"
  | "url_invalid"
  | "note_invalid"
  | "suggestion_already_reviewed"
  | "article_not_available"
  | "cursor_invalid"
  | "limit_invalid";

export class SourceSuggestionError extends Error {
  readonly code: SourceSuggestionErrorCode;

  constructor(code: SourceSuggestionErrorCode, message: string) {
    super(message);
    this.name = "SourceSuggestionError";
    this.code = code;
  }
}

function fail(code: SourceSuggestionErrorCode, message: string): never {
  throw new SourceSuggestionError(code, message);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

const requireNow = (now: number): void => {
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("invalid_input", "now must be a non-negative safe integer");
  }
};

const requireBoundedNote = (
  value: unknown,
  path: string,
  maxChars: number,
): string => {
  if (typeof value !== "string") {
    fail("note_invalid", `${path} must be a string`);
  }
  const note = value.trim();
  if (
    note.length === 0 ||
    note.length > maxChars ||
    CONTROL_CHARACTERS.test(note)
  ) {
    fail("note_invalid", `${path} must be non-empty bounded plain text`);
  }
  return note;
};

const validateSubmitArgs = (
  rawArgs: unknown,
): SubmitSourceSuggestionArgs => {
  if (!isRecord(rawArgs)) {
    fail("invalid_input", "suggestion input must be an object");
  }
  const allowed = new Set(["submittedUrl", "note"]);
  if (Object.keys(rawArgs).some((key) => !allowed.has(key))) {
    fail(
      "invalid_input",
      "suggestion input accepts only submittedUrl and optional note",
    );
  }
  if (
    !Object.hasOwn(rawArgs, "submittedUrl") ||
    typeof rawArgs.submittedUrl !== "string"
  ) {
    fail("url_invalid", "submittedUrl must be a string");
  }
  const canonical = canonicalizeUrl(rawArgs.submittedUrl);
  if (!canonical.ok) {
    fail("url_invalid", "submittedUrl must be a valid HTTP(S) URL");
  }
  let note: string | undefined;
  if (Object.hasOwn(rawArgs, "note")) {
    note = requireBoundedNote(
      rawArgs.note,
      "note",
      sourceSuggestionLimits.MAX_NOTE_CHARS,
    );
  }
  return {
    submittedUrl: canonical.canonicalUrl,
    ...(note === undefined ? {} : { note }),
  };
};

const validateReviewArgs = (
  rawArgs: unknown,
): ReviewSourceSuggestionArgs => {
  if (!isRecord(rawArgs)) {
    fail("invalid_input", "review input must be an object");
  }
  const allowed = new Set([
    "suggestionId",
    "decision",
    "reviewNote",
    "approvedArticleId",
  ]);
  if (Object.keys(rawArgs).some((key) => !allowed.has(key))) {
    fail(
      "invalid_input",
      "review input accepts only suggestionId, decision, and optional review fields",
    );
  }
  if (
    !Object.hasOwn(rawArgs, "suggestionId") ||
    typeof rawArgs.suggestionId !== "string" ||
    rawArgs.suggestionId.length === 0 ||
    rawArgs.suggestionId.length > 128
  ) {
    fail("denied", "suggestion is not available");
  }
  if (
    !Object.hasOwn(rawArgs, "decision") ||
    (rawArgs.decision !== "approve" && rawArgs.decision !== "reject")
  ) {
    fail("invalid_input", "decision must be approve or reject");
  }
  let reviewNote: string | undefined;
  if (Object.hasOwn(rawArgs, "reviewNote")) {
    reviewNote = requireBoundedNote(
      rawArgs.reviewNote,
      "reviewNote",
      sourceSuggestionLimits.MAX_REVIEW_NOTE_CHARS,
    );
  }
  let approvedArticleId: string | undefined;
  if (Object.hasOwn(rawArgs, "approvedArticleId")) {
    if (
      typeof rawArgs.approvedArticleId !== "string" ||
      rawArgs.approvedArticleId.length === 0 ||
      rawArgs.approvedArticleId.length > 128
    ) {
      fail("article_not_available", "approved article is not available");
    }
    approvedArticleId = rawArgs.approvedArticleId;
  }
  if (rawArgs.decision === "reject" && approvedArticleId !== undefined) {
    fail(
      "invalid_input",
      "approvedArticleId is forbidden when rejecting a suggestion",
    );
  }
  return {
    suggestionId: rawArgs.suggestionId,
    decision: rawArgs.decision,
    ...(reviewNote === undefined ? {} : { reviewNote }),
    ...(approvedArticleId === undefined ? {} : { approvedArticleId }),
  };
};

// Deduplication is deliberately scoped to the resolved submitter. Another
// reader's pending row is never returned, so a duplicate cannot reveal another
// principal's suggestion id, note, or review state.
const findOwnPendingSuggestion = async (
  ctx: SourceSuggestionMutationCtx,
  submittedBy: string,
  submittedUrl: string,
): Promise<SourceSuggestionId | null> => {
  const existing = await ctx.db
    .query("sourceSuggestions")
    .withIndex(
      "by_submittedBy_and_submittedUrl_and_status_and_createdAt",
      (query) =>
        query
          .eq("submittedBy", submittedBy)
          .eq("submittedUrl", submittedUrl)
          .eq("status", "pending"),
    )
    .first();
  return existing?._id ?? null;
};

/**
 * Submit an inert source suggestion. The resolved principal owns the record;
 * identity, status, timestamps, and review fields cannot be supplied by the
 * client. Published only through `suggestionBrowser.ts`.
 */
export const submitSourceSuggestion = async (
  ctx: SourceSuggestionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SubmitSourceSuggestionResult> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) {
    fail(reader.code, "suggestion submission is not authorized");
  }
  requireNow(now);
  const args = validateSubmitArgs(rawArgs);

  const existing = await findOwnPendingSuggestion(
    ctx,
    reader.subjectId,
    args.submittedUrl,
  );
  if (existing !== null) {
    return { suggestionId: existing, state: "existing", status: "pending" };
  }

  return withAbusePolicy(
    ctx,
    "suggestion_submission",
    reader.subjectId,
    now,
    async () => {
      const suggestionId = await insertOrderedSourceSuggestion(ctx, {
        submittedBy: reader.subjectId,
        submittedUrl: args.submittedUrl,
        ...(args.note === undefined ? {} : { note: args.note }),
        status: "pending",
        createdAt: now,
      });
      return { suggestionId, state: "created", status: "pending" };
    },
  );
};

/**
 * Admin-only terminal review. Approval records review state and an optional
 * reference to an already-imported active article; it never creates, imports,
 * crawls, or fetches an article. Published only through
 * `suggestionBrowser.ts`.
 */
export const reviewSourceSuggestion = async (
  ctx: SourceSuggestionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<ReviewSourceSuggestionResult> => {
  const admin = await requireAdmin(ctx, resolver);
  if (!admin.allowed) {
    fail(admin.code, "administrator authorization is required");
  }
  requireNow(now);
  const args = validateReviewArgs(rawArgs);
  const suggestionId = ctx.db.normalizeId("sourceSuggestions", args.suggestionId);
  if (suggestionId === null) {
    fail("denied", "suggestion is not available");
  }
  const suggestion = await ctx.db.get("sourceSuggestions", suggestionId);
  if (suggestion === null) {
    fail("denied", "suggestion is not available");
  }
  if (suggestion.status !== "pending") {
    fail("suggestion_already_reviewed", "suggestion has already been reviewed");
  }

  let approvedArticleId: SourceSuggestionArticleId | undefined;
  if (args.approvedArticleId !== undefined) {
    const articleId = ctx.db.normalizeId(
      "candidateArticles",
      args.approvedArticleId,
    );
    if (articleId === null) {
      fail("article_not_available", "approved article is not available");
    }
    const article = await ctx.db.get("candidateArticles", articleId);
    if (article === null || article.status !== "active") {
      fail("article_not_available", "approved article is not available");
    }
    approvedArticleId = articleId;
  }

  const status = args.decision === "approve" ? "approved" : "rejected";
  await ctx.db.patch("sourceSuggestions", suggestionId, {
    status,
    reviewedAt: now,
    reviewedBy: admin.subjectId,
    ...(args.reviewNote === undefined ? {} : { reviewNote: args.reviewNote }),
    ...(approvedArticleId === undefined ? {} : { approvedArticleId }),
  });
  return {
    suggestionId,
    status,
    ...(approvedArticleId === undefined ? {} : { approvedArticleId }),
  };
};

const QUEUE_CURSOR_PREFIX = "suggestion-v1:";

/**
 * The cursor holds only the date and id already shown in the frame, so it still
 * works after its suggestion is reviewed or withdrawn.
 */
const decodeQueueCursor = (
  ctx: SourceSuggestionQueryCtx,
  cursor: unknown,
): string => {
  const match =
    typeof cursor === "string" && cursor.length <= 256
      ? /^suggestion-v1:([0-9]{16}):([^:]+)$/.exec(cursor)
      : null;
  const createdAt = Number(match?.[1]);
  const suggestionId =
    match === null ? null : ctx.db.normalizeId("sourceSuggestions", match[2]!);
  if (suggestionId === null || !Number.isSafeInteger(createdAt)) {
    fail("cursor_invalid", "cursor is not a valid suggestion queue cursor");
  }
  return makePublicOrderKey(createdAt, suggestionId);
};

/**
 * Admin-only suggestions of one review status, oldest submission first.
 * Withdrawn suggestions are never listed, the submitter appears only as a
 * stable pseudonym, and the reviewing admin is omitted. Published only through
 * `suggestionBrowser.ts`.
 */
export const listSuggestionQueue = async (
  ctx: SourceSuggestionQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<SuggestionQueueResult> => {
  const admin = await requireAdmin(ctx, resolver);
  if (!admin.allowed) {
    fail(admin.code, "administrator authorization is required");
  }
  const args = rawArgs === undefined ? {} : rawArgs;
  if (
    !isRecord(args) ||
    Object.keys(args).some(
      (key) => key !== "status" && key !== "cursor" && key !== "limit",
    )
  ) {
    fail("invalid_input", "queue input accepts only status, cursor, and limit");
  }
  const status = args.status === undefined ? "pending" : args.status;
  if (status !== "pending" && status !== "approved" && status !== "rejected") {
    fail("invalid_input", "status must be pending, approved, or rejected");
  }
  const limit =
    args.limit === undefined
      ? sourceSuggestionLimits.MAX_QUEUE_PAGE_ITEMS
      : args.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > sourceSuggestionLimits.MAX_QUEUE_PAGE_ITEMS
  ) {
    fail("limit_invalid", "limit must be a positive bounded integer");
  }
  const after =
    args.cursor === undefined ? null : decodeQueueCursor(ctx, args.cursor);
  const suggestions = await ctx.db
    .query("sourceSuggestions")
    .withIndex("by_status_and_orderKey", (query) => {
      const matching = query.eq("status", status);
      return after === null ? matching : matching.gt("orderKey", after);
    })
    .order("asc")
    .take(limit + 1);
  const page = suggestions.slice(0, limit);
  return {
    items: await Promise.all(
      page.map(async (suggestion) => ({
        suggestionId: suggestion._id,
        submittedUrl: suggestion.submittedUrl,
        ...(suggestion.note === undefined ? {} : { note: suggestion.note }),
        submitterReference: await opaqueSubjectReference(
          "submitter",
          "fuzzypillow-suggestion-submitter-v1",
          suggestion.submittedBy,
        ),
        status,
        submittedAt: suggestion.createdAt,
        ...(suggestion.reviewedAt === undefined
          ? {}
          : { reviewedAt: suggestion.reviewedAt }),
        ...(suggestion.reviewNote === undefined
          ? {}
          : { reviewNote: suggestion.reviewNote }),
        ...(suggestion.approvedArticleId === undefined
          ? {}
          : { approvedArticleId: suggestion.approvedArticleId }),
      })),
    ),
    nextCursor:
      suggestions.length > limit
        ? `${QUEUE_CURSOR_PREFIX}${page.at(-1)!.orderKey}`
        : null,
  };
};

const readOwnSuggestion = async (
  ctx: SourceSuggestionQueryCtx,
  subjectId: string,
  value: unknown,
) => {
  const suggestionId =
    typeof value === "string" && value.length <= 128
      ? ctx.db.normalizeId("sourceSuggestions", value)
      : null;
  const suggestion =
    suggestionId === null
      ? null
      : await ctx.db.get("sourceSuggestions", suggestionId);
  return suggestion?.submittedBy === subjectId ? suggestion : null;
};

/**
 * The resolved reader's own suggestions, newest first. The reviewer, review
 * note, and linked article stay admin-confidential. The cursor is the last
 * returned suggestion id, which only its submitter can use.
 */
export const listMySourceSuggestions = async (
  ctx: SourceSuggestionQueryCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<MySourceSuggestionsResult> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) {
    fail(reader.code, "suggestion history is not authorized");
  }
  const args = rawArgs === undefined ? {} : rawArgs;
  if (
    !isRecord(args) ||
    Object.keys(args).some((key) => key !== "cursor" && key !== "limit")
  ) {
    fail("invalid_input", "history input accepts only cursor and limit");
  }
  const limit =
    args.limit === undefined
      ? sourceSuggestionLimits.MAX_HISTORY_PAGE_ITEMS
      : args.limit;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > sourceSuggestionLimits.MAX_HISTORY_PAGE_ITEMS
  ) {
    fail("limit_invalid", "limit must be a positive bounded integer");
  }
  let before: string | null = null;
  if (args.cursor !== undefined) {
    const last = await readOwnSuggestion(ctx, reader.subjectId, args.cursor);
    if (last === null) {
      fail("cursor_invalid", "cursor is not a valid suggestion history cursor");
    }
    before = last.orderKey;
  }
  const suggestions = await ctx.db
    .query("sourceSuggestions")
    .withIndex("by_submittedBy_and_orderKey", (query) => {
      const own = query.eq("submittedBy", reader.subjectId);
      return before === null ? own : own.lt("orderKey", before);
    })
    .order("desc")
    .take(limit + 1);
  const page = suggestions.slice(0, limit);
  return {
    items: page.map((suggestion) => ({
      suggestionId: suggestion._id,
      submittedUrl: suggestion.submittedUrl,
      ...(suggestion.note === undefined ? {} : { note: suggestion.note }),
      status: suggestion.status,
      submittedAt: suggestion.createdAt,
      ...(suggestion.reviewedAt === undefined
        ? {}
        : { reviewedAt: suggestion.reviewedAt }),
    })),
    nextCursor: suggestions.length > limit ? page.at(-1)!._id : null,
  };
};

/**
 * Withdraw one of the resolved reader's own pending suggestions. A replay
 * changes nothing, and a reviewed suggestion keeps its outcome. Missing and
 * other readers' suggestions are denied identically.
 */
export const withdrawSourceSuggestion = async (
  ctx: SourceSuggestionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
): Promise<WithdrawSourceSuggestionResult> => {
  const reader = await requireReader(ctx, resolver);
  if (!reader.allowed) {
    fail(reader.code, "suggestion withdrawal is not authorized");
  }
  if (
    !isRecord(rawArgs) ||
    Object.keys(rawArgs).some((key) => key !== "suggestionId")
  ) {
    fail("invalid_input", "withdrawal input accepts only suggestionId");
  }
  const suggestion = await readOwnSuggestion(
    ctx,
    reader.subjectId,
    rawArgs.suggestionId,
  );
  if (suggestion === null) {
    fail("denied", "suggestion is not available");
  }
  if (suggestion.status === "withdrawn") return { state: "already_withdrawn" };
  if (suggestion.status !== "pending") {
    fail("suggestion_already_reviewed", "suggestion has already been reviewed");
  }
  await ctx.db.patch("sourceSuggestions", suggestion._id, {
    status: "withdrawn",
  });
  return { state: "withdrawn" };
};
