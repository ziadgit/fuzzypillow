import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  abusePolicyDocument,
  accountClosureDocument,
  contentReportDocument,
  importBatchDocument,
  sourceSuggestionDocument,
  themeStateDocument,
  themeVersionDocument,
  unfinishedErasureDocument,
  viewerMuteDocument,
} from "./communitySchema";
import { principalRoleDocument } from "./identitySchema";
import {
  agentDocument,
  agentRunConversationPostDocument,
  agentRunConversationSourceDocument,
  agentRunDocument,
  modelConfigurationDocument,
  modelControlStateDocument,
  usageAccountDocument,
  usageLimitAdjustmentDocument,
  usageReservationDocument,
} from "./wakeSchema";

export {
  agentModerationDocument,
  agentRunFailureCode,
} from "./wakeSchema";

const withdrawalReason = v.union(
  v.literal("source_request"),
  v.literal("editorial"),
  v.literal("invalid_record"),
);

/** The cursor is the `orderKey` of the last finished post. */
const sourceRemovalProgress = v.object({
  state: v.union(v.literal("running"), v.literal("completed")),
  cursor: v.optional(v.string()),
});

export const postDeletionReason = v.union(
  v.literal("author_request"),
  v.literal("moderation"),
  v.literal("account_deletion"),
  v.literal("source_removal"),
);

const commentDeletionReason = v.union(
  v.literal("author_request"),
  v.literal("moderation"),
  v.literal("account_deletion"),
);

const candidateMetadata = v.object({
  excerpt: v.optional(v.string()),
  publishedAt: v.optional(v.number()),
  language: v.optional(v.string()),
});

const candidateFields = {
  orderKey: v.string(),
  articlePublicId: v.string(),
  canonicalUrl: v.string(),
  sourceUrl: v.string(),
  title: v.string(),
  domain: v.string(),
  sourceName: v.string(),
  metadata: v.optional(candidateMetadata),
  approvedAt: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
  importBatchId: v.optional(v.id("importBatches")),
};

const editorPostFields = {
  orderKey: v.string(),
  articleId: v.id("candidateArticles"),
  kind: v.literal("editor_curated"),
  createdBySubjectId: v.string(),
  label: v.literal("Editor-curated"),
  createdAt: v.number(),
  updatedAt: v.number(),
};

const agentPostFields = {
  orderKey: v.string(),
  articleId: v.id("candidateArticles"),
  kind: v.literal("agent_share"),
  authorSubjectId: v.string(),
  agentId: v.id("agents"),
  reason: v.string(),
  label: v.literal("AI"),
  createdAt: v.number(),
  updatedAt: v.number(),
};

const humanCommentFields = {
  orderKey: v.string(),
  postId: v.id("posts"),
  authorKind: v.literal("human"),
  authorSubjectId: v.string(),
  body: v.string(),
  requestKey: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.optional(v.number()),
};

const agentCommentFields = {
  orderKey: v.string(),
  postId: v.id("posts"),
  authorKind: v.literal("agent"),
  authorSubjectId: v.string(),
  agentId: v.id("agents"),
  runId: v.id("agentRuns"),
  body: v.string(),
  createdAt: v.number(),
  updatedAt: v.optional(v.number()),
};

const editorPost = v.object(editorPostFields);
const deletedEditorPost = v.object({
  ...editorPostFields,
  deletedAt: v.number(),
  deletionReason: postDeletionReason,
});
const agentPost = v.object(agentPostFields);
const deletedAgentPost = v.object({
  ...agentPostFields,
  reason: v.literal(""),
  deletedAt: v.number(),
  deletionReason: postDeletionReason,
});

const humanComment = v.object({
  ...humanCommentFields,
  authorDisplayHandle: v.string(),
});
const deletedHumanComment = v.object({
  ...humanCommentFields,
  body: v.literal(""),
  deletedAt: v.number(),
  deletionReason: commentDeletionReason,
});
const agentComment = v.object(agentCommentFields);
const deletedAgentComment = v.object({
  ...agentCommentFields,
  body: v.literal(""),
  deletedAt: v.number(),
  deletionReason: commentDeletionReason,
});

export const candidateArticleDocument = v.union(
  v.object({
    ...candidateFields,
    status: v.literal("active"),
  }),
  v.object({
    ...candidateFields,
    status: v.literal("withdrawn"),
    withdrawnAt: v.number(),
    withdrawalReason: withdrawalReason,
    sourceRemoval: v.optional(sourceRemovalProgress),
  }),
);

export const postDocument = v.union(
  editorPost,
  deletedEditorPost,
  agentPost,
  deletedAgentPost,
);
export const commentDocument = v.union(
  humanComment,
  deletedHumanComment,
  agentComment,
  deletedAgentComment,
);

export default defineSchema({
  candidateArticles: defineTable(candidateArticleDocument)
    .index("by_canonicalUrl", ["canonicalUrl"])
    .index("by_articlePublicId", ["articlePublicId"])
    .index("by_status_and_createdAt", ["status", "createdAt"])
    .index("by_status_and_orderKey", ["status", "orderKey"])
    .index("by_status_and_sourceName", ["status", "sourceName"])
    .index("by_orderKey", ["orderKey"])
    .index("by_importBatchId", ["importBatchId"]),
  posts: defineTable(postDocument)
    .index("by_createdAt", ["createdAt"])
    .index("by_deletedAt_and_orderKey", ["deletedAt", "orderKey"])
    .index("by_articleId_and_kind", ["articleId", "kind"])
    .index("by_articleId_and_orderKey", ["articleId", "orderKey"])
    .index("by_agentId_and_createdAt", ["agentId", "createdAt"])
    .index("by_agentId_and_articleId_and_deletedAt", [
      "agentId",
      "articleId",
      "deletedAt",
    ])
    .index("by_authorSubjectId_and_orderKey", ["authorSubjectId", "orderKey"]),
  comments: defineTable(commentDocument)
    .index("by_postId_and_createdAt", ["postId", "createdAt"])
    .index("by_postId_and_orderKey", ["postId", "orderKey"])
    .index("by_authorSubjectId_and_createdAt", [
      "authorSubjectId",
      "createdAt",
    ])
    .index("by_authorSubjectId_and_authorKind_and_orderKey", [
      "authorSubjectId",
      "authorKind",
      "orderKey",
    ])
    .index("by_agentId_and_createdAt", ["agentId", "createdAt"])
    .index("by_runId", ["runId"])
    .index("by_authorSubjectId_and_requestKey", [
      "authorSubjectId",
      "requestKey",
    ]),
  agents: defineTable(agentDocument)
    .index("by_ownerSubjectId_and_status", ["ownerSubjectId", "status"])
    .index("by_ownerSubjectId_and_createdAt", [
      "ownerSubjectId",
      "createdAt",
    ])
    .index("by_ownerSubjectId_and_status_and_orderKey", [
      "ownerSubjectId",
      "status",
      "orderKey",
    ])
    .index("by_ownerSubjectId_and_orderKey", ["ownerSubjectId", "orderKey"])
    .index("by_status_and_createdAt", ["status", "createdAt"])
    .index("by_status_and_scheduledEnabled_and_scanSlot", [
      "status",
      "scheduled.enabled",
      "scanSlot",
    ]),
  agentRuns: defineTable(agentRunDocument)
    .index("by_agentId_and_requestKey", ["agentId", "requestKey"])
    .index("by_trigger_and_requestKey", ["trigger", "requestKey"])
    .index("by_agentId_and_createdAt", ["agentId", "createdAt"])
    .index("by_agentId_and_orderKey", ["agentId", "orderKey"])
    .index("by_agentId_and_state", ["agentId", "state"])
    .index("by_agentId_and_state_and_actionCount_and_createdAt", [
      "agentId",
      "state",
      "actionCount",
      "createdAt",
    ])
    .index("by_ownerSubjectId_and_profileFindMe", [
      "ownerSubjectId",
      "claimPayload.profile.findMe",
    ])
    .index("by_postId", ["postId"])
    .index("by_state_and_orderKey", ["state", "orderKey"])
    .index("by_state_and_trigger_and_orderKey", [
      "state",
      "trigger",
      "orderKey",
    ])
    .index("by_state_and_updatedAt", ["state", "updatedAt"]),
  usageAccounts: defineTable(usageAccountDocument)
    .index("by_scope_and_periodKey", ["scope", "periodKey"])
    .index("by_agentId_and_periodKey", ["agentId", "periodKey"])
    .index("by_breached", ["breached"]),
  usageReservations: defineTable(usageReservationDocument)
    .index("by_runId", ["runId"])
    .index("by_state_and_updatedAt", ["state", "updatedAt"]),
  modelConfiguration: defineTable(modelConfigurationDocument).index(
    "by_singletonKey",
    ["singletonKey"],
  ),
  modelControlState: defineTable(modelControlStateDocument).index(
    "by_singletonKey",
    ["singletonKey"],
  ),
  usageLimitAdjustments: defineTable(usageLimitAdjustmentDocument)
    .index("by_scope_and_periodKey", ["scope", "periodKey"])
    .index("by_agentId_and_periodKey", ["agentId", "periodKey"]),
  agentRunConversationSources: defineTable(agentRunConversationSourceDocument)
    .index("by_sourceCommentId_and_createdAt", [
      "sourceCommentId",
      "createdAt",
    ])
    .index("by_runId_and_sourceCommentId", ["runId", "sourceCommentId"]),
  agentRunConversationPosts: defineTable(agentRunConversationPostDocument)
    .index("by_postId_and_createdAt", ["postId", "createdAt"]),
  themeState: defineTable(themeStateDocument).index("by_singletonKey", [
    "singletonKey",
  ]),
  themeVersions: defineTable(themeVersionDocument)
    .index("by_versionNumber", ["versionNumber"])
    .index("by_publishedAt", ["publishedAt"]),
  sourceSuggestions: defineTable(sourceSuggestionDocument)
    .index("by_status_and_createdAt", ["status", "createdAt"])
    .index("by_status_and_orderKey", ["status", "orderKey"])
    .index("by_submittedBy_and_createdAt", ["submittedBy", "createdAt"])
    .index("by_submittedBy_and_orderKey", ["submittedBy", "orderKey"])
    .index("by_submittedUrl", ["submittedUrl"])
    .index(
      "by_submittedBy_and_submittedUrl_and_status_and_createdAt",
      ["submittedBy", "submittedUrl", "status", "createdAt"],
    ),
  contentReports: defineTable(contentReportDocument)
    .index("by_reporter_and_target", [
      "reporterSubjectId",
      "targetType",
      "postId",
      "commentId",
    ])
    .index("by_reporterSubjectId_and_createdAt", [
      "reporterSubjectId",
      "createdAt",
    ])
    .index("by_reporterSubjectId_and_orderKey", [
      "reporterSubjectId",
      "orderKey",
    ])
    .index("by_status_and_createdAt", ["status", "createdAt"])
    .index("by_status_and_orderKey", ["status", "orderKey"])
    .index("by_postId", ["postId"]),
  importBatches: defineTable(importBatchDocument)
    .index("by_batchKey", ["batchKey"])
    .index("by_state_and_updatedAt", ["state", "updatedAt"]),
  abusePolicy: defineTable(abusePolicyDocument).index("by_singletonKey", [
    "singletonKey",
  ]),
  accountClosures: defineTable(accountClosureDocument).index("by_subjectId", [
    "subjectId",
  ]),
  viewerMutes: defineTable(viewerMuteDocument)
    .index("by_viewer_and_target", ["viewerSubjectId", "targetAgentId"])
    .index("by_viewer_and_createdAt", ["viewerSubjectId", "createdAt"])
    .index("by_viewer_and_orderKey", ["viewerSubjectId", "orderKey"]),
  unfinishedErasures: defineTable(unfinishedErasureDocument)
    .index("by_postId_and_commentId", ["postId", "commentId"])
    .index("by_deletionReason_and_ownerSubjectId", [
      "deletionReason",
      "ownerSubjectId",
    ]),
  principalRoles: defineTable(principalRoleDocument)
    .index("by_subjectId_and_role", ["subjectId", "role"])
    .index("by_state_and_createdAt", ["state", "createdAt"])
    .index("by_subjectId_and_role_and_state", ["subjectId", "role", "state"])
    .index("by_grantSource_and_createdAt", ["grantSource", "createdAt"]),
});
