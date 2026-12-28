import { importLimits } from "./catalog";
import { safetyLimits } from "./communityModel";
import {
  tombstonePost,
  type ContentDeletionDataModel,
  type ContentDeletionMutationCtx,
} from "./contentDeletion";
import { requireAdmin, type IdentityResolver } from "./identity";
import { hasScrubHeadroom } from "./wakeModel";

type CandidateArticle =
  ContentDeletionDataModel["candidateArticles"]["document"];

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
