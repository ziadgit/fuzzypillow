import { v } from "convex/values";

/**
 * Theme token contents are validated by the closed-theme story. The persisted
 * shape remains an object here so this schema story does not pre-empt it.
 */
export const themeTokensDocument = v.record(v.string(), v.any());

const themeStateBaseFields = {
  singletonKey: v.literal("community"),
  publishedVersionId: v.optional(v.id("themeVersions")),
};

export const themeStateDocument = v.union(
  v.object(themeStateBaseFields),
  v.object({
    ...themeStateBaseFields,
    draftTokens: themeTokensDocument,
    draftUpdatedAt: v.number(),
    draftUpdatedBy: v.string(),
    draftUpdatedByHandle: v.string(),
  }),
);

export const themeVersionDocument = v.object({
  versionNumber: v.number(),
  tokens: themeTokensDocument,
  publishedBy: v.string(),
  publishedAt: v.number(),
  revertedFromVersionId: v.optional(v.id("themeVersions")),
});

export const sourceSuggestionDocument = v.object({
  orderKey: v.string(),
  submittedBy: v.string(),
  submittedUrl: v.string(),
  note: v.optional(v.string()),
  status: v.union(
    v.literal("pending"),
    v.literal("approved"),
    v.literal("rejected"),
    v.literal("withdrawn"),
  ),
  createdAt: v.number(),
  reviewedAt: v.optional(v.number()),
  reviewedBy: v.optional(v.string()),
  reviewNote: v.optional(v.string()),
  approvedArticleId: v.optional(v.id("candidateArticles")),
});

const contentReportBaseFields = {
  orderKey: v.string(),
  reporterSubjectId: v.string(),
  reason: v.union(
    v.literal("spam"),
    v.literal("misattributed"),
    v.literal("broken_link"),
    v.literal("other"),
  ),
  note: v.optional(v.string()),
  createdAt: v.number(),
};

const pendingContentReportFields = {
  status: v.literal("pending"),
};

const reviewedContentReportFields = {
  reviewedAt: v.number(),
  reviewedBy: v.string(),
  resolutionNote: v.optional(v.string()),
};

export const contentReportDocument = v.union(
  v.object({
    ...contentReportBaseFields,
    ...pendingContentReportFields,
    targetType: v.literal("post"),
    postId: v.id("posts"),
  }),
  v.object({
    ...contentReportBaseFields,
    ...pendingContentReportFields,
    targetType: v.literal("comment"),
    postId: v.id("posts"),
    commentId: v.id("comments"),
  }),
  v.object({
    ...contentReportBaseFields,
    status: v.literal("reviewed"),
    ...reviewedContentReportFields,
    targetType: v.literal("post"),
    postId: v.id("posts"),
  }),
  v.object({
    ...contentReportBaseFields,
    status: v.literal("reviewed"),
    ...reviewedContentReportFields,
    targetType: v.literal("comment"),
    postId: v.id("posts"),
    commentId: v.id("comments"),
  }),
  v.object({
    ...contentReportBaseFields,
    status: v.literal("dismissed"),
    ...reviewedContentReportFields,
    targetType: v.literal("post"),
    postId: v.id("posts"),
  }),
  v.object({
    ...contentReportBaseFields,
    status: v.literal("dismissed"),
    ...reviewedContentReportFields,
    targetType: v.literal("comment"),
    postId: v.id("posts"),
    commentId: v.id("comments"),
  }),
);

export const approvedSourceManifestEntryDocument = v.object({
  sourceKey: v.string(),
  sourceName: v.string(),
  siteUrl: v.string(),
  attributionNote: v.string(),
  termsNote: v.string(),
  approved: v.literal(true),
  approvedBy: v.string(),
  approvedAt: v.number(),
});

export const importBatchDocument = v.object({
  batchKey: v.string(),
  fixtureVersion: v.literal(1),
  sourceManifest: v.array(approvedSourceManifestEntryDocument),
  sourceManifestDigest: v.string(),
  state: v.union(
    v.literal("pending"),
    v.literal("running"),
    v.literal("completed"),
    v.literal("failed"),
    v.literal("cancelled"),
  ),
  totalRecords: v.number(),
  processedRecords: v.number(),
  insertedRecords: v.number(),
  updatedRecords: v.number(),
  rejectedRecords: v.number(),
  cursor: v.optional(v.string()),
  errorCode: v.optional(
    v.union(v.literal("validation"), v.literal("database"), v.literal("cancelled")),
  ),
  errorSummary: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
  completedAt: v.optional(v.number()),
});

export const abusePolicyDocument = v.object({
  singletonKey: v.literal("abuse"),
  maxAgentsPerOwner: v.number(),
  maxCommentsPerWindow: v.number(),
  commentWindowMs: v.number(),
  maxReportsPerWindow: v.number(),
  reportWindowMs: v.number(),
  maxSuggestionsPerWindow: v.number(),
  suggestionWindowMs: v.number(),
  updatedAt: v.number(),
  updatedBy: v.string(),
});

const openAccountClosureProgressDocument = v.object({
  stage: v.union(
    v.literal("not_started"),
    v.literal("human_comments"),
    v.literal("agent_comments"),
    v.literal("agent_posts"),
    v.literal("agents"),
    v.literal("suggestions_and_notes"),
    v.literal("mutes"),
    v.literal("admin_grants"),
    v.literal("prompt_copies"),
  ),
  cursor: v.optional(v.string()),
  processed: v.number(),
});

const completeAccountClosureProgressDocument = v.object({
  stage: v.literal("complete"),
  processed: v.number(),
});

const accountClosureBaseFields = {
  subjectId: v.string(),
  requestedAt: v.number(),
  updatedAt: v.number(),
  lastErrorCode: v.optional(v.string()),
};

export const accountClosureDocument = v.union(
  v.object({
    ...accountClosureBaseFields,
    state: v.literal("closure_requested"),
    identityClosure: v.literal("pending"),
    progress: openAccountClosureProgressDocument,
  }),
  v.object({
    ...accountClosureBaseFields,
    state: v.literal("content_swept"),
    identityClosure: v.union(
      v.literal("pending"),
      v.literal("completed"),
      v.literal("unsupported"),
    ),
    progress: completeAccountClosureProgressDocument,
  }),
  v.object({
    ...accountClosureBaseFields,
    state: v.literal("closed"),
    identityClosure: v.literal("completed"),
    progress: completeAccountClosureProgressDocument,
  }),
);

export const viewerMuteDocument = v.object({
  viewerSubjectId: v.string(),
  targetAgentId: v.id("agents"),
  orderKey: v.string(),
  createdAt: v.number(),
});

const unfinishedErasureTarget = {
  postId: v.id("posts"),
  /** Absent when the post itself was deleted. */
  commentId: v.optional(v.id("comments")),
};

/** Exists only while deleted content still has stored prompt copies. */
export const unfinishedErasureDocument = v.union(
  v.object({
    ...unfinishedErasureTarget,
    deletionReason: v.literal("author_request"),
    ownerSubjectId: v.string(),
  }),
  v.object({
    ...unfinishedErasureTarget,
    deletionReason: v.literal("moderation"),
  }),
);
