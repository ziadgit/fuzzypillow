import assert from "node:assert/strict";
import test from "node:test";
import { defineTestApp } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listPublicFeed,
  publicFeed,
  publicLibrary,
  surfaceLimits,
} from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
  makePublicOrderKey,
} from "../.artifacts/convex/publicOrder.mjs";
import { getCounters } from "./doubles/registry.mjs";

const publicFeedApp = defineTestApp({ schema });
const { api, createTest } = publicFeedApp.defineModules({
  publicFeed: { publicFeed, publicLibrary },
});
const makeTest = () => createTest();

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

const article = (index, createdAt = 100, overrides = {}) => ({
  articlePublicId: index.toString(16).padStart(16, "0"),
  canonicalUrl: `https://example.com/article/${index}`,
  sourceUrl: `https://example.com/article/${index}`,
  title: `Synthetic article ${index}`,
  domain: "example.com",
  sourceName: "Synthetic Source",
  metadata: { excerpt: `Excerpt ${index}`, publishedAt: 1_730_000_000_000 },
  status: "active",
  approvedAt: 1,
  createdAt,
  updatedAt: createdAt,
  ...overrides,
});

const editorPost = (articleId, createdAt) => ({
  articleId,
  kind: "editor_curated",
  createdBySubjectId: "subject:admin",
  label: "Editor-curated",
  createdAt,
  updatedAt: createdAt,
});

const insertArticle = (t, index, createdAt = 100, overrides = {}) =>
  t.mutation(async (ctx) =>
    insertOrderedCandidateArticle(ctx, article(index, createdAt, overrides)),
  );

const insertPost = (t, articleId, createdAt) =>
  t.mutation(async (ctx) => insertOrderedPost(ctx, editorPost(articleId, createdAt)));

const expectQueryCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error.name, "ConvexError");
    assert.equal(error.data?.code, code);
    return true;
  });
};

test("materializes exact id ordering and returns bounded public projections", async () => {
  const t = makeTest();
  assert.deepEqual(await t.query(api.publicFeed.publicFeed, {}), {
    items: [],
    nextCursor: null,
  });
  assert.deepEqual(await t.query(api.publicFeed.publicLibrary, {}), {
    items: [],
    nextCursor: null,
  });
  const articleId = await insertArticle(t, 1);
  const agentId = await t.mutation(async (ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Marginalia",
      findMe: "Find careful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 100,
      updatedAt: 100,
    }),
  );
  const editorPostId = await insertPost(t, articleId, 100);
  const agentPostId = await t.mutation(async (ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId,
      reason: "Worth keeping for later.",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    }),
  );

  const storedArticle = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", articleId),
  );
  const storedEditorPost = await t.run(async (ctx) =>
    ctx.db.get("posts", editorPostId),
  );
  assert.equal(
    storedArticle.orderKey,
    makePublicOrderKey(storedArticle.createdAt, storedArticle._id),
  );
  assert.equal(
    storedEditorPost.orderKey,
    makePublicOrderKey(storedEditorPost.createdAt, storedEditorPost._id),
  );
  assert.ok(
    makePublicOrderKey(100, "synthetic-a") <
      makePublicOrderKey(100, "synthetic-z"),
  );
  assert.ok(makePublicOrderKey(9, "synthetic-z") < makePublicOrderKey(10, "synthetic-a"));
  const syntheticPostIds = await t.run(async (ctx) => {
    const first = await ctx.db.insert("posts", {
      ...editorPost(articleId, 100),
      orderKey: makePublicOrderKey(100, "synthetic-a"),
    });
    const second = await ctx.db.insert("posts", {
      ...editorPost(articleId, 100),
      orderKey: makePublicOrderKey(100, "synthetic-z"),
    });
    return { first, second };
  });

  const feed = await t.query(api.publicFeed.publicFeed, {});
  assert.equal(feed.items.length, 4);
  assert.equal(feed.items[0].postId, agentPostId);
  assert.equal(feed.items[0].label, "AI");
  assert.deepEqual(
    feed.items
      .filter((item) =>
        [syntheticPostIds.first, syntheticPostIds.second].includes(item.postId),
      )
      .map((item) => item.postId),
    [syntheticPostIds.second, syntheticPostIds.first],
  );
  assert.equal(
    feed.items.some((item) => item.postId === editorPostId),
    true,
  );
  assert.equal(feed.items[0].agentDisplayName, "Marginalia");
  assert.equal(feed.items[0].reason, "Worth keeping for later.");
  assert.equal(feed.nextCursor, null);

  const library = await t.query(api.publicFeed.publicLibrary, {});
  assert.deepEqual(Object.keys(library.items[0]).sort(), [
    "articlePublicId",
    "domain",
    "excerpt",
    "publishedAt",
    "sourceName",
    "sourceUrl",
    "title",
  ]);
  assert.equal(library.nextCursor, null);
  const serialized = JSON.stringify({ feed, library });
  for (const privateField of [
    "subject:admin",
    "subject:owner",
    "agentId",
    "authorSubjectId",
    "createdBySubjectId",
    "canonicalUrl",
    "importBatchId",
    "orderKey",
    articleId,
  ]) {
    assert.equal(serialized.includes(privateField), false, privateField);
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("keeps cursors stable across anchor deletion and later inserts", async () => {
  const t = makeTest();
  const articleId = await insertArticle(t, 1);
  const postIds = [];
  for (let index = 0; index < 3; index += 1) {
    postIds.push(await insertPost(t, articleId, 100));
  }

  const first = await t.query(api.publicFeed.publicFeed, { limit: 1 });
  assert.equal(first.items[0].postId, postIds[2]);
  assert.equal(typeof first.nextCursor, "string");

  await t.run(async (ctx) =>
    ctx.db.patch("posts", postIds[2], {
      deletedAt: 200,
      deletionReason: "moderation",
    }),
  );
  const second = await t.query(api.publicFeed.publicFeed, { limit: 1, cursor: first.nextCursor });
  assert.equal(second.items[0].postId, postIds[1]);
  assert.equal(
    second.items.some((item) => item.postId === postIds[2]),
    false,
  );

  const newerPostId = await insertPost(t, articleId, 300);
  const third = await t.query(api.publicFeed.publicFeed, { limit: 1, cursor: second.nextCursor });
  assert.equal(third.items[0].postId, postIds[0]);
  assert.equal(
    third.items.some((item) => item.postId === newerPostId),
    false,
  );
  const terminal = await t.query(api.publicFeed.publicFeed, {});
  assert.equal(terminal.items[0].postId, newerPostId);
  assert.equal(terminal.nextCursor, null);
});

test("keeps withdrawn posts readable while excluding them from Library", async () => {
  const t = makeTest();
  const articleId = await insertArticle(t, 1);
  const postId = await insertPost(t, articleId, 100);
  await t.run(async (ctx) =>
    ctx.db.patch("candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: 200,
      withdrawalReason: "editorial",
      updatedAt: 200,
    }),
  );

  const feed = await t.query(api.publicFeed.publicFeed, {});
  const library = await t.query(api.publicFeed.publicLibrary, {});
  assert.equal(feed.items[0].postId, postId);
  assert.equal(feed.items[0].article.articlePublicId, "0000000000000001");
  assert.deepEqual(library, { items: [], nextCursor: null });
});

test("pages the Library in stable ascending keyset order", async () => {
  const t = makeTest();
  const articleIds = [];
  articleIds.push(await insertArticle(t, 1));
  articleIds.push(await insertArticle(t, 2));
  articleIds.push(await insertArticle(t, 3));

  const first = await t.query(api.publicFeed.publicLibrary, { limit: 1 });
  assert.equal(first.items[0].articlePublicId, "0000000000000001");
  assert.equal(typeof first.nextCursor, "string");
  assert.equal(first.nextCursor.includes(articleIds[0]), false);

  await t.run(async (ctx) =>
    ctx.db.patch("candidateArticles", articleIds[0], {
      status: "withdrawn",
      withdrawnAt: 200,
      withdrawalReason: "editorial",
      updatedAt: 200,
    }),
  );
  const second = await t.query(api.publicFeed.publicLibrary, {
    limit: 1,
    cursor: first.nextCursor,
  });
  assert.equal(second.items[0].articlePublicId, "0000000000000002");

  await insertArticle(t, 4, 200);
  const third = await t.query(api.publicFeed.publicLibrary, {
    limit: 1,
    cursor: second.nextCursor,
  });
  assert.equal(third.items[0].articlePublicId, "0000000000000003");
  const fourth = await t.query(api.publicFeed.publicLibrary, {
    limit: 1,
    cursor: third.nextCursor,
  });
  assert.equal(fourth.items[0].articlePublicId, "0000000000000004");
  assert.equal(fourth.nextCursor, null);
});

test("rejects invalid cursors and limits through typed query transport", async () => {
  const t = makeTest();
  const articleId = await insertArticle(t, 1);
  await insertPost(t, articleId, 100);
  await insertPost(t, articleId, 100);

  await expectQueryCode(
    t.query(api.publicFeed.publicFeed, { cursor: "not-a-cursor" }),
    "cursor_invalid",
  );
  await expectQueryCode(
    t.query(api.publicFeed.publicFeed, { limit: 0 }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicFeed.publicFeed, { limit: surfaceLimits.MAX_FEED_PAGE_ITEMS + 1 }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicFeed.publicFeed, { limit: 1.5 }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicFeed.publicLibrary, {
      limit: surfaceLimits.MAX_LIBRARY_PAGE_ITEMS + 1,
    }),
    "limit_invalid",
  );

  const library = await t.query(api.publicFeed.publicLibrary, { limit: 1 });
  const feed = await t.query(api.publicFeed.publicFeed, { limit: 1 });
  const forged = `${feed.nextCursor.slice(0, -1)}${feed.nextCursor.endsWith("0") ? "1" : "0"}`;
  await expectQueryCode(
    t.query(api.publicFeed.publicFeed, { cursor: forged }),
    "cursor_invalid",
  );
  await expectQueryCode(
    t.query(api.publicFeed.publicLibrary, { cursor: feed.nextCursor }),
    "cursor_invalid",
  );
  assert.equal(library.nextCursor, null);
});

test("uses one bounded index read and no model or source calls", async () => {
  const t = createTest({
    transactionLimits: { databaseQueries: 2, documentsRead: 8 },
  });
  const articleId = await insertArticle(t, 1);
  await insertPost(t, articleId, 100);
  await insertPost(t, articleId, 100);

  const probe = await t.query(async (ctx) => {
    const page = await listPublicFeed(ctx, { limit: 2 });
    const metrics = await ctx.meta.getTransactionMetrics();
    return { page, metrics };
  });
  assert.equal(probe.page.items.length, 2);
  assert.equal(probe.metrics.databaseQueries.used, 2);
  assert.ok(probe.metrics.documentsRead.used <= 4);

  const invalidProbe = await t.query(async (ctx) => {
    let rejected = false;
    try {
      await listPublicFeed(ctx, { cursor: "forged" });
    } catch (error) {
      rejected = error.data?.code === "cursor_invalid";
    }
    if (!rejected) throw new Error("invalid cursor was not rejected");
    return await ctx.meta.getTransactionMetrics();
  });
  assert.equal(invalidProbe.databaseQueries.used, 0);
  assert.equal(invalidProbe.documentsRead.used, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
