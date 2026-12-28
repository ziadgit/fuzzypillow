import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import schema from "./schema";
import {
  canonicalizeUrl,
  deriveArticlePublicId,
  importLimits,
} from "./catalog";
import { insertOrderedCandidateArticle } from "./publicOrder";

export { deriveArticlePublicId };
export {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  makePublicOrderKey,
} from "./publicOrder";

export type ReadingRoomDataModel = DataModelFromSchemaDefinition<typeof schema>;
export type ReadingRoomMutationCtx = GenericMutationCtx<ReadingRoomDataModel>;
export type ReadingRoomQueryCtx = GenericQueryCtx<ReadingRoomDataModel>;

export const readingRoomLimits = {
  MAX_URL_CHARS: importLimits.MAX_URL_CHARS,
  MAX_TITLE_CHARS: importLimits.MAX_TITLE_CHARS,
  MAX_EXCERPT_CHARS: importLimits.MAX_EXCERPT_CHARS,
  MAX_SOURCE_NAME_CHARS: importLimits.MAX_SOURCE_NAME_CHARS,
  MAX_REASON_CHARS: importLimits.MAX_NOTE_CHARS,
  MAX_COMMENT_CHARS: 2000,
  MAX_HANDLE_CHARS: 64,
  MAX_REQUEST_KEY_CHARS: 128,
} as const;

export type ValidationCode =
  | "invalid_input"
  | "unexpected_field"
  | "client_owned_field"
  | "invalid_canonical_url"
  | "invalid_source_url"
  | "title_missing"
  | "title_too_long"
  | "title_multiline"
  | "source_name_missing"
  | "source_name_too_long"
  | "excerpt_too_long"
  | "invalid_language"
  | "invalid_timestamp"
  | "field_mismatch"
  | "reason_missing"
  | "reason_too_long"
  | "body_missing"
  | "body_too_long"
  | "handle_missing"
  | "handle_too_long"
  | "request_key_invalid"
  | "invalid_reference";

export type ValidationIssue = {
  code: ValidationCode;
  path: string;
  message: string;
};

export class ReadingRoomError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ReadingRoomError";
    this.code = code;
    this.details = details;
  }
}

const clientOwnedFields = new Set([
  "articlePublicId",
  "approvedAt",
  "createdAt",
  "updatedAt",
  "deletedAt",
  "deletionReason",
  "status",
  "withdrawnAt",
  "withdrawalReason",
  "sourceRemoval",
  "importBatchId",
  "label",
  "orderKey",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const issue = (
  code: ValidationCode,
  path: string,
  message: string,
): ValidationIssue => ({ code, path, message });

const checkAllowedFields = (
  input: Record<string, unknown>,
  allowed: readonly string[],
): ValidationIssue[] => {
  const allowedSet = new Set(allowed);
  return Object.keys(input)
    .filter((key) => !allowedSet.has(key))
    .map((key) =>
      issue(
        clientOwnedFields.has(key) ? "client_owned_field" : "unexpected_field",
        key,
        `${key} is not accepted by this boundary`,
      ),
    );
};

const asTrimmedText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() === value && value.trim().length > 0
    ? value
    : null;

const validateHttpUrl = (
  value: unknown,
  path: string,
  canonical: boolean,
): ValidationIssue[] => {
  if (typeof value !== "string") {
    return [issue("invalid_input", path, `${path} must be a string`)];
  }
  if (canonical) {
    const result = canonicalizeUrl(value);
    return result.ok && result.canonicalUrl === value
      ? []
      : [
          issue(
            "invalid_canonical_url",
            path,
            `${path} must equal the canonical URL form`,
          ),
        ];
  }
  if (value.length > readingRoomLimits.MAX_URL_CHARS) {
    return [issue("invalid_input", path, `${path} is too long`)];
  }
  if (value.trim() !== value || /\s/.test(value)) {
    return [
      issue(
        canonical ? "invalid_canonical_url" : "invalid_source_url",
        path,
        `${path} must not contain whitespace`,
      ),
    ];
  }
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.hostname.length === 0
    ) {
      throw new Error("unsupported URL");
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new Error("credentials in URL");
    }
    if (
      canonical &&
      (url.hash !== "" ||
        url.host !== url.hostname.toLowerCase() ||
        (url.protocol === "http:" && url.port === "80") ||
        (url.protocol === "https:" && url.port === "443"))
    ) {
      throw new Error("URL is not canonical");
    }
  } catch {
    return [
      issue(
        canonical ? "invalid_canonical_url" : "invalid_source_url",
        path,
        `${path} must be an absolute HTTP(S) URL without credentials`,
      ),
    ];
  }
  return [];
};

export const validateCandidateArticleInput = (
  input: unknown,
): ValidationIssue[] => {
  if (!isRecord(input)) {
    return [issue("invalid_input", "", "candidate article must be an object")];
  }
  const issues = checkAllowedFields(input, [
    "canonicalUrl",
    "sourceUrl",
    "title",
    "sourceName",
    "metadata",
  ]);
  issues.push(...validateHttpUrl(input.canonicalUrl, "canonicalUrl", true));
  issues.push(...validateHttpUrl(input.sourceUrl, "sourceUrl", false));

  if (typeof input.title !== "string" || input.title.trim().length === 0) {
    issues.push(issue("title_missing", "title", "title must not be empty"));
  } else if (input.title.length > readingRoomLimits.MAX_TITLE_CHARS) {
    issues.push(
      issue("title_too_long", "title", "title exceeds the bounded length"),
    );
  } else if (/[\r\n\u2028\u2029]/.test(input.title)) {
    issues.push(issue("title_multiline", "title", "title must be single-line"));
  }

  if (
    typeof input.sourceName !== "string" ||
    input.sourceName.trim().length === 0
  ) {
    issues.push(
      issue("source_name_missing", "sourceName", "sourceName must not be empty"),
    );
  } else if (
    input.sourceName.length > readingRoomLimits.MAX_SOURCE_NAME_CHARS
  ) {
    issues.push(
      issue(
        "source_name_too_long",
        "sourceName",
        "sourceName exceeds the bounded length",
      ),
    );
  }

  if (input.metadata !== undefined) {
    if (!isRecord(input.metadata)) {
      issues.push(
        issue("invalid_input", "metadata", "metadata must be an object"),
      );
    } else {
      issues.push(
        ...checkAllowedFields(input.metadata, [
          "excerpt",
          "publishedAt",
          "language",
        ]).map((entry) => ({ ...entry, path: `metadata.${entry.path}` })),
      );
      if (
        typeof input.metadata.excerpt === "string" &&
        input.metadata.excerpt.length > readingRoomLimits.MAX_EXCERPT_CHARS
      ) {
        issues.push(
          issue(
            "excerpt_too_long",
            "metadata.excerpt",
            "excerpt exceeds the bounded length",
          ),
        );
      }
      if (
        input.metadata.publishedAt !== undefined &&
        (typeof input.metadata.publishedAt !== "number" ||
          !Number.isSafeInteger(input.metadata.publishedAt) ||
          input.metadata.publishedAt <= 0)
      ) {
        issues.push(
          issue(
            "invalid_timestamp",
            "metadata.publishedAt",
            "publishedAt must be a positive epoch-millisecond integer",
          ),
        );
      }
      if (
        input.metadata.language !== undefined &&
        (typeof input.metadata.language !== "string" ||
          !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(
            input.metadata.language,
          ))
      ) {
        issues.push(
          issue(
            "invalid_language",
            "metadata.language",
            "language must be a bounded language tag",
          ),
        );
      }
    }
  }
  return issues;
};

export type CandidateArticleInput = {
  canonicalUrl: string;
  sourceUrl: string;
  title: string;
  sourceName: string;
  metadata?: {
    excerpt?: string;
    publishedAt?: number;
    language?: string;
  };
};

export const validatePostInput = (input: unknown): ValidationIssue[] => {
  if (!isRecord(input)) {
    return [issue("invalid_input", "", "post must be an object")];
  }
  const issues = checkAllowedFields(input, [
    "articleId",
    "kind",
    "createdBySubjectId",
    "authorSubjectId",
    "agentId",
    "reason",
  ]);
  if (input.kind === "editor_curated") {
    if (
      typeof input.createdBySubjectId !== "string" ||
      input.createdBySubjectId.length === 0
    ) {
      issues.push(
        issue(
          "field_mismatch",
          "createdBySubjectId",
          "editor posts require the server-resolved creator",
        ),
      );
    }
    for (const forbidden of ["authorSubjectId", "agentId", "reason"]) {
      if (forbidden in input) {
        issues.push(
          issue("field_mismatch", forbidden, `${forbidden} is forbidden here`),
        );
      }
    }
  } else if (input.kind === "agent_share") {
    for (const required of ["authorSubjectId", "agentId"]) {
      if (typeof input[required] !== "string" || input[required].length === 0) {
        issues.push(
          issue("field_mismatch", required, `${required} is required here`),
        );
      }
    }
    if (asTrimmedText(input.reason) === null) {
      issues.push(issue("reason_missing", "reason", "agent reason is required"));
    } else if (
      typeof input.reason === "string" &&
      input.reason.length > readingRoomLimits.MAX_REASON_CHARS
    ) {
      issues.push(
        issue("reason_too_long", "reason", "reason exceeds the bounded length"),
      );
    }
    if ("createdBySubjectId" in input) {
      issues.push(
        issue(
          "field_mismatch",
          "createdBySubjectId",
          "createdBySubjectId is forbidden here",
        ),
      );
    }
  } else {
    issues.push(issue("field_mismatch", "kind", "unknown post kind"));
  }
  return issues;
};

export type CandidateArticleId =
  ReadingRoomDataModel["candidateArticles"]["document"]["_id"];
export type PostId = ReadingRoomDataModel["posts"]["document"]["_id"];

export type PostInput = {
  articleId: CandidateArticleId;
  kind: "editor_curated" | "agent_share";
  createdBySubjectId?: string;
  authorSubjectId?: string;
  agentId?: string;
  reason?: string;
};

export const validateCommentInput = (input: unknown): ValidationIssue[] => {
  if (!isRecord(input)) {
    return [issue("invalid_input", "", "comment must be an object")];
  }
  const issues = checkAllowedFields(input, [
    "postId",
    "authorKind",
    "authorSubjectId",
    "authorDisplayHandle",
    "agentId",
    "runId",
    "body",
    "requestKey",
  ]);
  if (typeof input.body !== "string" || input.body.trim().length === 0) {
    issues.push(issue("body_missing", "body", "comment body must not be empty"));
  } else if (input.body.length > readingRoomLimits.MAX_COMMENT_CHARS) {
    issues.push(
      issue("body_too_long", "body", "comment body exceeds the bounded length"),
    );
  }
  if (input.authorKind === "human") {
    if (
      typeof input.authorDisplayHandle !== "string" ||
      input.authorDisplayHandle.trim().length === 0
    ) {
      issues.push(
        issue(
          "handle_missing",
          "authorDisplayHandle",
          "human comments require a server-captured handle",
        ),
      );
    } else if (
      input.authorDisplayHandle.length > readingRoomLimits.MAX_HANDLE_CHARS
    ) {
      issues.push(
        issue(
          "handle_too_long",
          "authorDisplayHandle",
          "handle exceeds the bounded length",
        ),
      );
    }
    for (const forbidden of ["agentId", "runId"]) {
      if (forbidden in input) {
        issues.push(
          issue("field_mismatch", forbidden, `${forbidden} is forbidden here`),
        );
      }
    }
    if (
      input.requestKey !== undefined &&
      (typeof input.requestKey !== "string" ||
        input.requestKey.length === 0 ||
        input.requestKey.length > readingRoomLimits.MAX_REQUEST_KEY_CHARS)
    ) {
      issues.push(
        issue(
          "request_key_invalid",
          "requestKey",
          "requestKey must be a bounded non-empty string",
        ),
      );
    }
  } else if (input.authorKind === "agent") {
    for (const required of ["agentId", "runId"]) {
      if (typeof input[required] !== "string" || input[required].length === 0) {
        issues.push(
          issue("field_mismatch", required, `${required} is required here`),
        );
      }
    }
    for (const forbidden of ["authorDisplayHandle", "requestKey"]) {
      if (forbidden in input) {
        issues.push(
          issue("field_mismatch", forbidden, `${forbidden} is forbidden here`),
        );
      }
    }
  } else {
    issues.push(issue("field_mismatch", "authorKind", "unknown comment author"));
  }
  return issues;
};

export type CommentInput = {
  postId: PostId;
  authorKind: "human" | "agent";
  authorSubjectId: string;
  authorDisplayHandle?: string;
  agentId?: string;
  runId?: string;
  body: string;
  requestKey?: string;
};

export const prepareCandidateArticle = async (
  input: CandidateArticleInput,
): Promise<
  CandidateArticleInput & {
    articlePublicId: string;
    domain: string;
  }
> => {
  const issues = validateCandidateArticleInput(input);
  if (issues.length > 0) {
    throw new ReadingRoomError(
      "invalid_candidate_article",
      "candidate article failed boundary validation",
      issues,
    );
  }
  return {
    ...input,
    title: input.title.trim(),
    sourceName: input.sourceName.trim(),
    ...(input.metadata === undefined
      ? {}
      : {
          metadata: {
            ...input.metadata,
            ...(input.metadata.excerpt === undefined
              ? {}
              : { excerpt: input.metadata.excerpt.trim() }),
          },
        }),
    articlePublicId: await deriveArticlePublicId(input.canonicalUrl),
    domain: new URL(input.canonicalUrl).hostname.toLowerCase(),
  };
};

export type CandidateArticleRecord =
  ReadingRoomDataModel["candidateArticles"]["document"];

export type CandidateArticleInsertResult =
  | { state: "inserted"; articleId: string; articlePublicId: string }
  | { state: "existing"; articleId: string; articlePublicId: string };

export const insertCandidateArticle = async (
  ctx: ReadingRoomMutationCtx,
  input: CandidateArticleInput,
  now: number,
): Promise<CandidateArticleInsertResult> => {
  const prepared = await prepareCandidateArticle(input);
  const canonicalMatch = await ctx.db
    .query("candidateArticles")
    .withIndex("by_canonicalUrl", (query) =>
      query.eq("canonicalUrl", prepared.canonicalUrl),
    )
    .unique();
  if (canonicalMatch !== null) {
    return {
      state: "existing",
      articleId: canonicalMatch._id,
      articlePublicId: canonicalMatch.articlePublicId,
    };
  }

  const publicIdMatch = await ctx.db
    .query("candidateArticles")
    .withIndex("by_articlePublicId", (query) =>
      query.eq("articlePublicId", prepared.articlePublicId),
    )
    .unique();
  if (publicIdMatch !== null) {
    throw new ReadingRoomError(
      "public_id_collision",
      "derived articlePublicId already exists",
    );
  }

  const articleId = await insertOrderedCandidateArticle(ctx, {
    articlePublicId: prepared.articlePublicId,
    canonicalUrl: prepared.canonicalUrl,
    sourceUrl: prepared.sourceUrl,
    title: prepared.title,
    domain: prepared.domain,
    sourceName: prepared.sourceName,
    metadata: prepared.metadata,
    status: "active",
    approvedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return { state: "inserted", articleId, articlePublicId: prepared.articlePublicId };
};

export const assertPostArticleReference = async (
  ctx: ReadingRoomQueryCtx,
  articleId: CandidateArticleId,
): Promise<void> => {
  const article = await ctx.db.get("candidateArticles", articleId);
  if (article === null || article.status !== "active") {
    throw new ReadingRoomError(
      "invalid_reference",
      "post must reference an active candidate article",
    );
  }
};

export const assertCommentPostReference = async (
  ctx: ReadingRoomQueryCtx,
  postId: PostId,
): Promise<void> => {
  const post = await ctx.db.get("posts", postId);
  if (post === null || "deletedAt" in post) {
    throw new ReadingRoomError(
      "invalid_reference",
      "comment must reference an active post",
    );
  }
};

export type PublicArticleProjection = {
  articlePublicId: string;
  title: string;
  domain: string;
  sourceUrl: string;
  sourceName: string;
  excerpt?: string;
  publishedAt?: number;
};

export const projectPublicArticle = (
  article: CandidateArticleRecord,
): PublicArticleProjection => ({
  articlePublicId: article.articlePublicId,
  title: article.title,
  domain: article.domain,
  sourceUrl: article.sourceUrl,
  sourceName: article.sourceName,
  ...(article.metadata?.excerpt === undefined
    ? {}
    : { excerpt: article.metadata.excerpt }),
  ...(article.metadata?.publishedAt === undefined
    ? {}
    : { publishedAt: article.metadata.publishedAt }),
});

export type KeysetItem = { createdAt: number; _id: string };

export const compareKeysetAscending = (
  left: KeysetItem,
  right: KeysetItem,
): number => {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  if (left._id === right._id) return 0;
  return left._id < right._id ? -1 : 1;
};

export const compareFeedKeyset = (
  left: KeysetItem,
  right: KeysetItem,
): number => -compareKeysetAscending(left, right);
