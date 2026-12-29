import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import schema, {
  agentModerationDocument,
  agentRunFailureCode,
  postDeletionReason,
} from "../.artifacts/convex/schema.mjs";
import {
  assertImportedSourceManifestUnchanged,
  CommunityModelError,
  computeSourceManifestDigest,
  ensureAccountClosureRecord,
  hasSavedThemeDraft,
  prepareApprovedSourceManifest,
  safetyLimits,
  validateAbusePolicyDocument,
} from "../.artifacts/convex/communityModel.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  prepareCandidateArticle,
  projectPublicArticle,
} from "../.artifacts/convex/readingRoom.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const runtimeLiteralValues = (validator) =>
  validator.members.flatMap((member) =>
    member.kind === "literal" ? [member.value] : [],
  );

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "shortParagraph",
};

const sourceEntry = (overrides = {}) => ({
  sourceKey: "example-blog",
  sourceName: "Example Blog",
  siteUrl: "https://example-blog.example/",
  attributionNote: "Credit Example Blog.",
  termsNote: "Link-only reuse reviewed for this fixture.",
  approved: true,
  approvedBy: "subject:admin",
  approvedAt: 1730000000000,
  ...overrides,
});

const abusePolicy = (overrides = {}) => ({
  singletonKey: "abuse",
  maxAgentsPerOwner: 5,
  maxCommentsPerWindow: 20,
  commentWindowMs: 60_000,
  maxReportsPerWindow: 10,
  reportWindowMs: 60_000,
  maxSuggestionsPerWindow: 10,
  suggestionWindowMs: 60_000,
  updatedAt: 1,
  updatedBy: "subject:admin",
  ...overrides,
});

const insertReadingSurface = async (t) => {
  const prepared = await prepareCandidateArticle({
    canonicalUrl: "https://example.com/posts/community-schema",
    sourceUrl: "https://example.com/posts/community-schema",
    title: "A community schema fixture",
    sourceName: "Example Notes",
    metadata: { excerpt: "A bounded excerpt." },
  });
  return t.run(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      ...prepared,
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    const commentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: "reader",
      body: "A bounded comment.",
      createdAt: 1,
    });
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Reader bot",
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    return { articleId, postId, commentId, agentId };
  });
};

test("defines the theme, source, report, import, and safety schema indexes", () => {
  const exported = JSON.parse(schema.export());
  const tableByName = (name) =>
    exported.tables.find((table) => table.tableName === name);
  const indexNames = (name) =>
    tableByName(name).indexes.map((index) => index.indexDescriptor);

  assert.deepEqual(indexNames("themeState"), ["by_singletonKey"]);
  assert.deepEqual(indexNames("themeVersions"), [
    "by_versionNumber",
    "by_publishedAt",
  ]);
  assert.deepEqual(indexNames("sourceSuggestions"), [
    "by_status_and_createdAt",
    "by_status_and_orderKey",
    "by_submittedBy_and_createdAt",
    "by_submittedBy_and_orderKey",
    "by_submittedUrl",
    "by_submittedBy_and_submittedUrl_and_status_and_createdAt",
  ]);
  assert.deepEqual(indexNames("contentReports"), [
    "by_reporter_and_target",
    "by_reporterSubjectId_and_createdAt",
    "by_reporterSubjectId_and_orderKey",
    "by_status_and_createdAt",
    "by_status_and_orderKey",
    "by_postId",
  ]);
  assert.deepEqual(indexNames("importBatches"), [
    "by_batchKey",
    "by_state_and_updatedAt",
  ]);
  assert.deepEqual(indexNames("abusePolicy"), ["by_singletonKey"]);
  assert.deepEqual(indexNames("accountClosures"), ["by_subjectId"]);
  assert.deepEqual(indexNames("viewerMutes"), [
    "by_viewer_and_target",
    "by_viewer_and_createdAt",
    "by_viewer_and_orderKey",
  ]);
  assert.deepEqual(indexNames("unfinishedErasures"), [
    "by_postId_and_commentId",
    "by_deletionReason_and_ownerSubjectId",
  ]);
});

test("keeps optional theme draft fields all-or-none", async () => {
  const t = makeTest();
  const themeVersionId = await t.mutation(async (ctx) =>
    ctx.db.insert("themeVersions", {
      versionNumber: 1,
      tokens: { schemaVersion: 1 },
      publishedBy: "subject:admin",
      publishedAt: 1,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId: themeVersionId,
    }),
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("themeState", {
          singletonKey: "community",
          draftTokens: { schemaVersion: 1 },
        }),
      ),
    /validator|draftUpdatedAt|invalid|missing/i,
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("themeState", {
      singletonKey: "community",
      draftTokens: { schemaVersion: 1 },
      draftUpdatedAt: 2,
      draftUpdatedBy: "subject:admin",
      draftUpdatedByHandle: "admin",
    }),
  );

  assert.equal(hasSavedThemeDraft({}), false);
  assert.equal(
    hasSavedThemeDraft({
      draftTokens: {},
      draftUpdatedAt: 2,
      draftUpdatedBy: "subject:admin",
      draftUpdatedByHandle: "admin",
    }),
    true,
  );
  assert.throws(
    () => hasSavedThemeDraft({ draftTokens: {} }),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_theme_draft_state",
  );
});

test("enforces report target relationships and exact safety-amendment fields", async () => {
  const t = makeTest();
  const { postId, commentId, agentId } = await insertReadingSurface(t);
  await t.mutation(async (ctx) =>
    ctx.db.insert("contentReports", {
      orderKey: "report-order",
      targetType: "post",
      postId,
      reporterSubjectId: "subject:reader",
      reason: "spam",
      status: "pending",
      createdAt: 1,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("contentReports", {
      orderKey: "report-order",
      targetType: "comment",
      postId,
      commentId,
      reporterSubjectId: "subject:reader",
      reason: "other",
      note: "A bounded note.",
      status: "pending",
      createdAt: 1,
    }),
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("contentReports", {
          orderKey: "report-order",
          targetType: "post",
          postId,
          commentId,
          reporterSubjectId: "subject:reader",
          reason: "spam",
          status: "pending",
          createdAt: 1,
        }),
      ),
    /validator|commentId|invalid|extra/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("contentReports", {
          orderKey: "report-order",
          targetType: "comment",
          postId,
          reporterSubjectId: "subject:reader",
          reason: "spam",
          status: "pending",
          createdAt: 1,
        }),
      ),
    /validator|commentId|invalid|missing/i,
  );

  await t.mutation(async (ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Held bot",
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      moderation: {
        requiresRename: true,
        moderatedAt: 2,
        moderatedBy: "subject:admin",
        note: "Choose a non-reserved name.",
      },
    }),
  );
  assert.deepEqual(Object.keys(agentModerationDocument.fields).sort(), [
    "moderatedAt",
    "moderatedBy",
    "note",
    "requiresRename",
  ]);
  assert.equal(
    runtimeLiteralValues(agentRunFailureCode).filter(
      (value) => value === "moderation_hold",
    ).length,
    1,
  );
  assert.equal(
    runtimeLiteralValues(postDeletionReason).filter(
      (value) => value === "account_deletion",
    ).length,
    1,
  );
  assert.deepEqual(
    [...safetyLimits.RESERVED_PRESENTATION_TOKENS],
    [
      "admin",
      "administrator",
      "editor",
      "moderator",
      "staff",
      "system",
      "official",
      "fuzzypillow",
    ],
  );
  assert.equal(safetyLimits.NEUTRAL_CLOSED_ACCOUNT_HANDLE, "unknown");

  await t.mutation(async (ctx) =>
    ctx.db.insert("viewerMutes", {
      orderKey: "mute-order",
      viewerSubjectId: "subject:reader",
      targetAgentId: agentId,
      createdAt: 1,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("sourceSuggestions", {
      orderKey: "suggestion-order",
      submittedBy: "subject:reader",
      submittedUrl: "https://example.net/a-source",
      status: "pending",
      createdAt: 1,
    }),
  );
});

test("validates and canonicalizes a bounded immutable source manifest", async () => {
  const first = sourceEntry();
  const second = sourceEntry({
    sourceKey: "another-blog",
    sourceName: "Another Blog",
    siteUrl: "https://another.example/",
  });
  const prepared = await prepareApprovedSourceManifest([first, second]);
  assert.deepEqual(
    prepared.sourceManifest.map((entry) => entry.sourceKey),
    ["another-blog", "example-blog"],
  );
  assert.match(prepared.sourceManifestDigest, /^[0-9a-f]{64}$/);
  assert.equal(
    await computeSourceManifestDigest([second, first]),
    prepared.sourceManifestDigest,
  );
  assert.notEqual(
    await computeSourceManifestDigest([
      first,
      { ...second, termsNote: "Changed terms evidence." },
    ]),
    prepared.sourceManifestDigest,
  );

  await assertImportedSourceManifestUnchanged(
    prepared.sourceManifest,
    prepared.sourceManifestDigest,
    [second, first],
  );
  await assert.rejects(
    () =>
      assertImportedSourceManifestUnchanged(
        prepared.sourceManifest,
        prepared.sourceManifestDigest,
        [first, { ...second, termsNote: "Changed terms evidence." }],
      ),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "source_manifest_mismatch",
  );

  await assert.rejects(
    () => prepareApprovedSourceManifest([{ ...first, approved: false }]),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_source_manifest",
  );
  await assert.rejects(
    () => prepareApprovedSourceManifest([first, first]),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_source_manifest",
  );
  await assert.rejects(
    () =>
      prepareApprovedSourceManifest([
        { ...first, attributionNote: "x".repeat(501) },
      ]),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_source_manifest",
  );
});

test("stores import batches with the persisted manifest and honest counter fields", async () => {
  const t = makeTest();
  const prepared = await prepareApprovedSourceManifest([sourceEntry()]);
  await t.mutation(async (ctx) =>
    ctx.db.insert("importBatches", {
      batchKey: "fixture-v1-0123456789ab",
      fixtureVersion: 1,
      sourceManifest: prepared.sourceManifest,
      sourceManifestDigest: prepared.sourceManifestDigest,
      state: "running",
      totalRecords: 50,
      processedRecords: 0,
      insertedRecords: 0,
      updatedRecords: 0,
      rejectedRecords: 0,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("importBatches", {
          batchKey: "fixture-v1-0123456789ab",
          fixtureVersion: 1,
          sourceManifest: [{ ...sourceEntry(), approved: false }],
          sourceManifestDigest: prepared.sourceManifestDigest,
          state: "running",
          totalRecords: 50,
          processedRecords: 0,
          insertedRecords: 0,
          updatedRecords: 0,
          rejectedRecords: 0,
          createdAt: 1,
          updatedAt: 1,
        }),
      ),
    /validator|approved|invalid|literal/i,
  );
});

test("validates the abuse-policy schema without product defaults", () => {
  assert.deepEqual(validateAbusePolicyDocument(abusePolicy()), abusePolicy());
  assert.throws(
    () => validateAbusePolicyDocument({ maxAgentsPerOwner: 5 }),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_abuse_policy",
  );
  assert.throws(
    () =>
      validateAbusePolicyDocument(
        abusePolicy({ maxAgentsPerOwner: 0 }),
      ),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_abuse_policy",
  );
  assert.throws(
    () =>
      validateAbusePolicyDocument(
        abusePolicy({ commentWindowMs: 60_000 - 1 }),
      ),
    (error) =>
      error instanceof CommunityModelError &&
      error.code === "invalid_abuse_policy",
  );
});

test("keeps one closure row per subject while leaving denial to identity", async () => {
  const t = makeTest();
  const attempts = await Promise.all([
    t.mutation(async (ctx) => ensureAccountClosureRecord(ctx, "subject:reader", 1)),
    t.mutation(async (ctx) => ensureAccountClosureRecord(ctx, "subject:reader", 1)),
  ]);
  assert.deepEqual(
    attempts.map((attempt) => attempt.state).sort(),
    ["existing", "inserted"],
  );
  assert.equal(attempts[0].closureId, attempts[1].closureId);
  const closures = await t.run(async (ctx) =>
    ctx.db
      .query("accountClosures")
      .withIndex("by_subjectId", (query) =>
        query.eq("subjectId", "subject:reader"),
      )
      .take(10),
  );
  assert.equal(closures.length, 1);
  assert.equal(closures[0].state, "closure_requested");

  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("accountClosures", {
          subjectId: "subject:other",
          state: "content_swept",
          identityClosure: "pending",
          progress: { stage: "not_started", processed: 0 },
          requestedAt: 1,
          updatedAt: 1,
        }),
      ),
    /validator|complete|progress|invalid/i,
  );
});

test("omits report, mute, policy, and closure data from public projections", async () => {
  const t = makeTest();
  const { articleId, postId, agentId } = await insertReadingSurface(t);
  await t.mutation(async (ctx) =>
    ctx.db.insert("contentReports", {
      orderKey: "report-order",
      targetType: "post",
      postId,
      reporterSubjectId: "subject:private-reporter",
      reason: "other",
      note: "Confidential report evidence.",
      status: "pending",
      createdAt: 1,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("viewerMutes", {
      orderKey: "mute-order",
      viewerSubjectId: "subject:private-viewer",
      targetAgentId: agentId,
      createdAt: 1,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("abusePolicy", abusePolicy()),
  );
  await t.mutation(async (ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: "subject:private-closure",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );

  const article = await t.run(async (ctx) => ctx.db.get("candidateArticles", articleId));
  const projection = projectPublicArticle(article);
  const serialized = JSON.stringify(projection);
  for (const privateValue of [
    "subject:private-reporter",
    "subject:private-viewer",
    "subject:private-closure",
    "Confidential report evidence.",
    "maxAgentsPerOwner",
    "report",
    "mute",
  ]) {
    assert.equal(serialized.includes(privateValue), false);
  }
  assert.equal("_id" in projection, false);
  assert.equal("importBatchId" in projection, false);
});
