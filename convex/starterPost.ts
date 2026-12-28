import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";
import { projectPublicArticle, type PublicArticleProjection } from "./readingRoom";
import { requireAdmin, type IdentityResolver } from "./identity";
import { insertOrderedPost } from "./publicOrder";

export type StarterPostDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type StarterPostMutationCtx = GenericMutationCtx<StarterPostDataModel>;
export type CandidateArticleId =
  StarterPostDataModel["candidateArticles"]["document"]["_id"];
export type StarterPostId = StarterPostDataModel["posts"]["document"]["_id"];

export type SeedEditorCuratedPostArgs = {
  articleId: CandidateArticleId;
};

export type SeedEditorCuratedPostResult =
  | { state: "created"; postId: StarterPostId }
  | { state: "existing"; postId: StarterPostId };

export type EditorCuratedFeedItem = {
  postId: StarterPostId;
  kind: "editor_curated";
  label: "Editor-curated";
  article: PublicArticleProjection;
  createdAt: number;
};

export class StarterPostError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "StarterPostError";
    this.code = code;
  }
}

const fail = (code: string, message: string): never => {
  throw new StarterPostError(code, message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const validateSeedArgs = (rawArgs: unknown): { articleId: string } => {
  if (!isRecord(rawArgs)) {
    throw new StarterPostError(
      "invalid_input",
      "seedEditorCuratedPost accepts only articleId",
    );
  }
  if (
    Object.keys(rawArgs).length !== 1 ||
    !Object.hasOwn(rawArgs, "articleId")
  ) {
    fail("invalid_input", "seedEditorCuratedPost accepts only articleId");
  }
  const articleId = rawArgs.articleId;
  if (
    typeof articleId !== "string" ||
    articleId.length === 0 ||
    articleId.length > 128
  ) {
    throw new StarterPostError(
      "invalid_article_id",
      "articleId must be a bounded Convex id string",
    );
  }
  return { articleId };
};

/**
 * Admin-gated starter-post seed. The article is the only idempotency key;
 * request keys, labels, timestamps, and creator identities are not accepted.
 */
export const seedEditorCuratedPost = async (
  ctx: StarterPostMutationCtx,
  resolver: IdentityResolver,
  rawArgs: unknown,
  now: number,
): Promise<SeedEditorCuratedPostResult> => {
  const decision = await requireAdmin(ctx, resolver);
  if (!decision.allowed) {
    throw new StarterPostError(
      "denied",
      "administrator authorization is required",
    );
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("invalid_timestamp", "now must be a non-negative safe integer");
  }

  const args = validateSeedArgs(rawArgs);
  const articleId = ctx.db.normalizeId("candidateArticles", args.articleId);
  if (articleId === null) {
    throw new StarterPostError(
      "invalid_article_id",
      "articleId must reference a candidate article",
    );
  }

  const article = await ctx.db.get("candidateArticles", articleId);
  if (article === null || article.status !== "active") {
    fail("article_not_available", "the starter article must be on the active shelf");
  }

  const existing = await ctx.db
    .query("posts")
    .withIndex("by_articleId_and_kind", (query) =>
      query.eq("articleId", articleId).eq("kind", "editor_curated"),
    )
    .filter((query) => query.eq(query.field("deletedAt"), undefined))
    .unique();
  if (existing !== null) {
    return { state: "existing", postId: existing._id };
  }

  const postId = await insertOrderedPost(ctx, {
    articleId,
    kind: "editor_curated",
    createdBySubjectId: decision.subjectId,
    label: "Editor-curated",
    createdAt: now,
    updatedAt: now,
  });
  return { state: "created", postId };
};

/** Public feed projection for one active editor-curated starter post. */
export const projectEditorCuratedFeedItem = (
  post: StarterPostDataModel["posts"]["document"],
  article: StarterPostDataModel["candidateArticles"]["document"],
): EditorCuratedFeedItem => {
  if (post.kind !== "editor_curated" || "deletedAt" in post) {
    fail("invalid_post_state", "only an active editor-curated post can be projected");
  }
  if (article._id !== post.articleId) {
    fail("invalid_article_reference", "the post and article must be related");
  }
  return {
    postId: post._id,
    kind: "editor_curated",
    label: "Editor-curated",
    article: projectPublicArticle(article),
    createdAt: post.createdAt,
  };
};
