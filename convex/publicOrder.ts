import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import schema from "./schema";

export type PublicOrderDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type PublicOrderMutationCtx = GenericMutationCtx<PublicOrderDataModel>;
export type CandidateArticleId =
  PublicOrderDataModel["candidateArticles"]["document"]["_id"];
export type PostId = PublicOrderDataModel["posts"]["document"]["_id"];
export type CommentId = PublicOrderDataModel["comments"]["document"]["_id"];
export type ContentReportId =
  PublicOrderDataModel["contentReports"]["document"]["_id"];
export type ViewerMuteId =
  PublicOrderDataModel["viewerMutes"]["document"]["_id"];
export type SourceSuggestionId =
  PublicOrderDataModel["sourceSuggestions"]["document"]["_id"];

type WithoutOrderFields<Document> = Document extends unknown
  ? Omit<Document, "_id" | "_creationTime" | "orderKey">
  : never;

export type CandidateArticleInsert = WithoutOrderFields<
  PublicOrderDataModel["candidateArticles"]["document"]
>;
export type PostInsert = WithoutOrderFields<
  PublicOrderDataModel["posts"]["document"]
>;
export type CommentInsert = WithoutOrderFields<
  PublicOrderDataModel["comments"]["document"]
>;
export type ContentReportInsert = WithoutOrderFields<
  PublicOrderDataModel["contentReports"]["document"]
>;
export type ViewerMuteInsert = WithoutOrderFields<
  PublicOrderDataModel["viewerMutes"]["document"]
>;
export type SourceSuggestionInsert = WithoutOrderFields<
  PublicOrderDataModel["sourceSuggestions"]["document"]
>;

export class PublicOrderError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PublicOrderError";
    this.code = code;
  }
}

/**
 * Convex 1.52 cannot index `_id`, and every index otherwise falls back to
 * `_creationTime`. This materialized key keeps the canonical `(createdAt,_id)`
 * order in one comparable string. The timestamp is fixed-width so lexical
 * ordering is numeric timestamp ordering, followed by the document id.
 */
export const makePublicOrderKey = (
  createdAt: number,
  id: string,
): string => {
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new PublicOrderError(
      "invalid_timestamp",
      "createdAt must be a non-negative safe integer",
    );
  }
  if (id.length === 0 || id.length > 128) {
    throw new PublicOrderError(
      "invalid_id",
      "the document id must be a bounded non-empty string",
    );
  }
  return `${createdAt.toString().padStart(16, "0")}:${id}`;
};

export const insertOrderedCandidateArticle = async (
  ctx: PublicOrderMutationCtx,
  document: CandidateArticleInsert,
): Promise<CandidateArticleId> => {
  const articleId = await ctx.db.insert("candidateArticles", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("candidateArticles", articleId, {
    orderKey: makePublicOrderKey(document.createdAt, articleId),
  });
  return articleId;
};

export const insertOrderedPost = async (
  ctx: PublicOrderMutationCtx,
  document: PostInsert,
): Promise<PostId> => {
  const postId = await ctx.db.insert("posts", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("posts", postId, {
    orderKey: makePublicOrderKey(document.createdAt, postId),
  });
  return postId;
};

export const insertOrderedComment = async (
  ctx: PublicOrderMutationCtx,
  document: CommentInsert,
): Promise<CommentId> => {
  const commentId = await ctx.db.insert("comments", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("comments", commentId, {
    orderKey: makePublicOrderKey(document.createdAt, commentId),
  });
  return commentId;
};

export const insertOrderedContentReport = async (
  ctx: PublicOrderMutationCtx,
  document: ContentReportInsert,
): Promise<ContentReportId> => {
  const reportId = await ctx.db.insert("contentReports", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("contentReports", reportId, {
    orderKey: makePublicOrderKey(document.createdAt, reportId),
  });
  return reportId;
};

export const insertOrderedViewerMute = async (
  ctx: PublicOrderMutationCtx,
  document: ViewerMuteInsert,
): Promise<ViewerMuteId> => {
  const muteId = await ctx.db.insert("viewerMutes", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("viewerMutes", muteId, {
    orderKey: makePublicOrderKey(document.createdAt, muteId),
  });
  return muteId;
};

export const insertOrderedSourceSuggestion = async (
  ctx: PublicOrderMutationCtx,
  document: SourceSuggestionInsert,
): Promise<SourceSuggestionId> => {
  const suggestionId = await ctx.db.insert("sourceSuggestions", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("sourceSuggestions", suggestionId, {
    orderKey: makePublicOrderKey(document.createdAt, suggestionId),
  });
  return suggestionId;
};
