import type { GenericQueryCtx } from "convex/server";
import { importLimits } from "./catalog";
import { safetyLimits } from "./communityModel";
import {
  tombstonePost,
  type ContentDeletionDataModel,
  type ContentDeletionMutationCtx,
} from "./contentDeletion";
import { requireAdmin, type IdentityResolver } from "./identity";
import { surfaceLimits } from "./publicFeed";
import { makePublicOrderKey } from "./publicOrder";
import { hasScrubHeadroom } from "./wakeModel";

type CandidateArticle =
  ContentDeletionDataModel["candidateArticles"]["document"];

export type ShelfRecordsQueryCtx = GenericQueryCtx<ContentDeletionDataModel>;

export type ShelfRecord = {
  articleId: CandidateArticle["_id"];
  title: string;
  domain: string;
  sourceName: string;
  sourceUrl: string;
  state: "active" | "withdrawn" | "removal_unfinished" | "removed";
};

export type ShelfRecordsPage = {
  items: ShelfRecord[];
  nextCursor: string | null;
};

export type RemoveArticleForSourceArgs = { articleId: string };

/**
 * `unfinished` means posts or prompt copies remain; repeating the same removal
 * continues. `removedPosts` counts only the posts this call newly removed.
 */
export type SourceRemovalResult = {
  articlePublicId: string;
  state: "removed" | "unfinished" | "already_removed";
  removedPosts: number;
};

export type SourceRemovalErrorCode =
  | "denied"
  | "cursor_invalid"
  | "removal_invalid"
  | "article_not_found";

export class SourceRemovalError extends Error {
  readonly code: SourceRemovalErrorCode;

  constructor(code: SourceRemovalErrorCode, message: string) {
    super(message);
    this.name = "SourceRemovalError";
    this.code = code;
  }
}

function fail(code: SourceRemovalErrorCode, message: string): never {
  throw new SourceRemovalError(code, message);
}

const MAX_ID_CHARS = 128;

const requireArticle = async (
  ctx: ContentDeletionMutationCtx,
  rawArgs: unknown,
): Promise<CandidateArticle> => {
  if (
    typeof rawArgs !== "object" ||
    rawArgs === null ||
    Object.keys(rawArgs).length !== 1 ||
    !("articleId" in rawArgs) ||
    typeof rawArgs.articleId !== "string" ||
    rawArgs.articleId.length > MAX_ID_CHARS
  ) {
    fail("removal_invalid", "removal accepts only a bounded articleId");
  }
  const articleId = ctx.db.normalizeId("candidateArticles", rawArgs.articleId);
  const article =
    articleId === null
      ? null
      : await ctx.db.get("candidateArticles", articleId);
  if (article === null) {
    fail("article_not_found", "the candidate article does not exist");
  }
  return article;
};

/** Withdraw the record and clear its text; keep its link and attribution. */
const beginRemoval = async (
  ctx: ContentDeletionMutationCtx,
  article: CandidateArticle,
  now: number,
): Promise<void> => {
  const { excerpt: _excerpt, ...metadata } = article.metadata ?? {};
  await ctx.db.patch("candidateArticles", article._id, {
    status: "withdrawn",
    withdrawnAt: article.status === "withdrawn" ? article.withdrawnAt : now,
    withdrawalReason: "source_request",
    title: safetyLimits.REMOVED_ARTICLE_TITLE,
    ...(article.metadata === undefined ? {} : { metadata }),
    sourceRemoval: { state: "running" },
    updatedAt: now,
  });
};

/**
 * Remove one shelf record because its source asked for more than withdrawal.
 * Posts are visited in `orderKey` order, including ones already deleted, whose
 * prompt copies may still be pending. The stored cursor passes a post only once
 * its copies are cleared. No post can join meanwhile, because every post needs
 * an active article.
 */
export const removeArticleForSource = async (
  ctx: ContentDeletionMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SourceRemovalResult> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    fail("denied", "administrator authorization is required");
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("removal_invalid", "now must be a non-negative safe integer");
  }
  const article = await requireArticle(ctx, rawArgs);
  const { articlePublicId } = article;
  const progress =
    article.status === "withdrawn" ? article.sourceRemoval : undefined;
  if (progress?.state === "completed") {
    return { articlePublicId, state: "already_removed", removedPosts: 0 };
  }
  if (progress === undefined) await beginRemoval(ctx, article, now);

  let cursor = progress?.cursor;
  const posts = await ctx.db
    .query("posts")
    .withIndex("by_articleId_and_orderKey", (query) =>
      query.eq("articleId", article._id).gt("orderKey", cursor ?? ""),
    )
    .take(importLimits.MAX_WITHDRAW_SCAN + 1);
  let removedPosts = 0;
  let finished = posts.length <= importLimits.MAX_WITHDRAW_SCAN;
  for (const post of posts.slice(0, importLimits.MAX_WITHDRAW_SCAN)) {
    if (!(await hasScrubHeadroom(ctx))) {
      finished = false;
      break;
    }
    const result = await tombstonePost(ctx, post, "source_removal", now);
    if (result.state === "deleted") removedPosts += 1;
    if (result.promptCopies === "pending") {
      finished = false;
      break;
    }
    cursor = post.orderKey;
  }

  await ctx.db.patch("candidateArticles", article._id, {
    sourceRemoval: finished
      ? { state: "completed" }
      : { state: "running", ...(cursor === undefined ? {} : { cursor }) },
    updatedAt: now,
  });
  return {
    articlePublicId,
    state: finished ? "removed" : "unfinished",
    removedPosts,
  };
};

const CURSOR_PREFIX = "shelf-v1:";

/** The cursor holds only the date and id of a record already shown. */
const decodeShelfCursor = (
  ctx: ShelfRecordsQueryCtx,
  cursor: unknown,
): string => {
  const match =
    typeof cursor === "string" && cursor.length <= 256
      ? /^shelf-v1:([0-9]{16}):([^:]+)$/.exec(cursor)
      : null;
  const createdAt = Number(match?.[1]);
  const articleId =
    match === null
      ? null
      : ctx.db.normalizeId("candidateArticles", match[2]!);
  if (articleId === null || !Number.isSafeInteger(createdAt)) {
    fail("cursor_invalid", "cursor is not a valid shelf cursor");
  }
  return makePublicOrderKey(createdAt, articleId);
};

const shelfRecordState = (article: CandidateArticle): ShelfRecord["state"] => {
  if (article.status === "active") return "active";
  if (article.sourceRemoval === undefined) return "withdrawn";
  return article.sourceRemoval.state === "completed"
    ? "removed"
    : "removal_unfinished";
};

/**
 * Admin-only shelf records, oldest first. Withdrawn records stay listed, so an
 * admin can still escalate a withdrawal or continue an unfinished removal.
 */
export const listShelfRecords = async (
  ctx: ShelfRecordsQueryCtx,
  resolver: IdentityResolver,
  args: { cursor?: unknown },
): Promise<ShelfRecordsPage> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    fail("denied", "administrator authorization is required");
  }
  const after =
    args.cursor === undefined ? "" : decodeShelfCursor(ctx, args.cursor);
  const limit = surfaceLimits.MAX_LIBRARY_PAGE_ITEMS;
  const articles = await ctx.db
    .query("candidateArticles")
    .withIndex("by_orderKey", (query) => query.gt("orderKey", after))
    .take(limit + 1);
  const page = articles.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((article) => ({
      articleId: article._id,
      title: article.title,
      domain: article.domain,
      sourceName: article.sourceName,
      sourceUrl: article.sourceUrl,
      state: shelfRecordState(article),
    })),
    nextCursor:
      articles.length > limit && last !== undefined
        ? `${CURSOR_PREFIX}${last.orderKey}`
        : null,
  };
};
