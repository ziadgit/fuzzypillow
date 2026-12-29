import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { canonicalizeUrl } from "../.artifacts/convex/catalog.mjs";
import {
  ReadingRoomError,
  assertCommentPostReference,
  assertPostArticleReference,
  compareFeedKeyset,
  compareKeysetAscending,
  deriveArticlePublicId,
  insertCandidateArticle,
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  prepareCandidateArticle,
  projectPublicArticle,
  validateCandidateArticleInput,
  validateCommentInput,
  validatePostInput,
} from "../.artifacts/convex/readingRoom.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const candidate = (overrides = {}) => ({
  canonicalUrl: "https://example.com/posts/one",
  sourceUrl: "https://example.com/posts/one",
  title: "A small-web note",
  sourceName: "Example Notes",
  metadata: {
    excerpt: "A short supplied excerpt.",
    publishedAt: 1730000000000,
    language: "en",
  },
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

const humanComment = (postId, createdAt, body = "A thoughtful reply") => ({
  postId,
  authorKind: "human",
  authorSubjectId: "subject:reader",
  authorDisplayHandle: "reader",
  body,
  createdAt,
});

test("defines the core reading-room tables and canonical indexes", () => {
  const exported = JSON.parse(schema.export());
  const tables = new Map(exported.tables.map((table) => [table.tableName, table]));
  assert.deepEqual([...tables.keys()].slice(0, 3), [
    "candidateArticles",
    "posts",
    "comments",
  ]);

  const indexNames = (table) =>
    tables.get(table).indexes.map((index) => index.indexDescriptor);
  assert.deepEqual(indexNames("candidateArticles"), [
    "by_canonicalUrl",
    "by_articlePublicId",
    "by_status_and_createdAt",
    "by_status_and_orderKey",
    "by_status_and_sourceName",
    "by_orderKey",
    "by_importBatchId",
  ]);
  assert.deepEqual(indexNames("posts"), [
    "by_createdAt",
    "by_deletedAt_and_orderKey",
    "by_articleId_and_kind",
    "by_articleId_and_orderKey",
    "by_agentId_and_createdAt",
    "by_agentId_and_articleId_and_deletedAt",
    "by_authorSubjectId_and_orderKey",
  ]);
  assert.deepEqual(indexNames("comments"), [
    "by_postId_and_createdAt",
    "by_postId_and_orderKey",
    "by_authorSubjectId_and_createdAt",
    "by_authorSubjectId_and_authorKind_and_orderKey",
    "by_agentId_and_createdAt",
    "by_runId",
    "by_authorSubjectId_and_requestKey",
  ]);
});

test("rejects malformed, unbounded, client-owned, and mismatched inputs", () => {
  assert.deepEqual(validateCandidateArticleInput(candidate()), []);

  const malformedUrl = validateCandidateArticleInput(
    candidate({ canonicalUrl: "ftp://example.com/post" }),
  );
  assert(malformedUrl.some((entry) => entry.code === "invalid_canonical_url"));

  const nonCanonicalUrl = validateCandidateArticleInput(
    candidate({ canonicalUrl: "https://EXAMPLE.com/posts/one" }),
  );
  assert(
    nonCanonicalUrl.some((entry) => entry.code === "invalid_canonical_url"),
  );

  const oversizedTitle = validateCandidateArticleInput(
    candidate({ title: "x".repeat(301) }),
  );
  assert(oversizedTitle.some((entry) => entry.code === "title_too_long"));

  const multilineTitle = validateCandidateArticleInput(
    candidate({ title: "one\ntwo" }),
  );
  assert(multilineTitle.some((entry) => entry.code === "title_multiline"));

  const clientOwned = validateCandidateArticleInput(
    candidate({ createdAt: 1, articlePublicId: "forged" }),
  );
  assert(
    clientOwned.some(
      (entry) =>
        entry.code === "client_owned_field" &&
        ["createdAt", "articlePublicId"].includes(entry.path),
    ),
  );

  const oversizedExcerpt = validateCandidateArticleInput(
    candidate({ metadata: { excerpt: "x".repeat(501) } }),
  );
  assert(
    oversizedExcerpt.some((entry) => entry.code === "excerpt_too_long"),
  );

  const editorMismatch = validatePostInput({
    articleId: "candidateArticles|article",
    kind: "editor_curated",
    createdBySubjectId: "subject:admin",
    agentId: "agents|agent",
  });
  assert(editorMismatch.some((entry) => entry.code === "field_mismatch"));

  const agentMismatch = validatePostInput({
    articleId: "candidateArticles|article",
    kind: "agent_share",
    authorSubjectId: "subject:owner",
    agentId: "agents|agent",
  });
  assert(
    agentMismatch.some(
      (entry) => entry.code === "reason_missing" && entry.path === "reason",
    ),
  );

  const emptyComment = validateCommentInput({
    postId: "posts|post",
    authorKind: "human",
    authorSubjectId: "subject:reader",
    authorDisplayHandle: "reader",
    body: " ",
  });
  assert(emptyComment.some((entry) => entry.code === "body_missing"));

  const mismatchedComment = validateCommentInput({
    postId: "posts|post",
    authorKind: "human",
    authorSubjectId: "subject:reader",
    authorDisplayHandle: "reader",
    body: "hello",
    runId: "agentRuns|run",
  });
  assert(mismatchedComment.some((entry) => entry.code === "field_mismatch"));
});

test("enforces document relationships at the Convex schema boundary", async () => {
  const t = makeTest();
  const prepared = await prepareCandidateArticle(candidate());
  const articleId = await t.run(async (ctx) =>
    insertOrderedCandidateArticle(ctx, {
      ...prepared,
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  const postId = await t.run(async (ctx) =>
    insertOrderedPost(ctx, editorPost(articleId, 1)),
  );

  await assert.rejects(
    () =>
      t.run(async (ctx) =>
        ctx.db.insert("candidateArticles", {
          ...prepared,
          orderKey: "invalid-fixture",
          status: "active",
          approvedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          body: "a full article body is not a shelf field",
        }),
      ),
    /validation|invalid|extra|body/i,
  );
  await assert.rejects(
    () =>
      t.run(async (ctx) =>
        ctx.db.insert("posts", {
          ...editorPost(articleId, 1),
          orderKey: "invalid-fixture",
          agentId: "agents|forged",
        }),
      ),
    /validation|invalid|extra|agentId/i,
  );
  await assert.rejects(
    () =>
      t.run(async (ctx) =>
        insertOrderedComment(ctx, {
          ...humanComment(postId, 1),
          runId: "agentRuns|forged",
        }),
      ),
    /validation|invalid|extra|runId/i,
  );
});

test("derives one stable public article id and projects no internal id", async () => {
  const derived = await deriveArticlePublicId("https://example.com/");
  assert.equal(derived, "0f115db062b7c0dd");
  assert.match(derived, /^[0-9a-f]{16}$/);
  assert.equal(derived, await deriveArticlePublicId("https://example.com/"));

  const t = makeTest();
  const result = await t.mutation(async (ctx) =>
    insertCandidateArticle(ctx, candidate(), 1730000000000),
  );
  assert.equal(result.state, "inserted");
  assert.equal(result.articlePublicId, "6b3e7dc6d5f0edea");

  const article = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", result.articleId),
  );
  const projection = projectPublicArticle(article);
  assert.deepEqual(Object.keys(projection).sort(), [
    "articlePublicId",
    "domain",
    "excerpt",
    "publishedAt",
    "sourceName",
    "sourceUrl",
    "title",
  ]);
  assert.equal(projection.articlePublicId, result.articlePublicId);
  assert.equal("_id" in projection, false);
  assert.equal("canonicalUrl" in projection, false);
  assert.equal("importBatchId" in projection, false);
});

test("deduplicates canonical URLs transactionally and rejects id collisions", async () => {
  const t = makeTest();
  const first = await t.mutation(async (ctx) =>
    insertCandidateArticle(ctx, candidate(), 1),
  );
  const repeated = await t.mutation(async (ctx) =>
    insertCandidateArticle(ctx, candidate(), 2),
  );
  assert.equal(first.state, "inserted");
  assert.equal(repeated.state, "existing");
  assert.equal(repeated.articleId, first.articleId);

  const stored = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(stored.length, 1);
  assert.equal(stored[0].createdAt, 1);

  const originalDigest = globalThis.crypto.subtle.digest;
  const forcedDigest = Uint8Array.from(
    Buffer.from("6b3e7dc6d5f0edea", "hex"),
  );
  globalThis.crypto.subtle.digest = async () => forcedDigest.buffer;
  try {
    await assert.rejects(
      () =>
        t.mutation(async (ctx) =>
          insertCandidateArticle(
            ctx,
            candidate({
              canonicalUrl: "https://example.com/posts/two",
              sourceUrl: "https://example.com/posts/two",
            }),
            3,
          ),
        ),
      (error) => {
        assert.equal(error instanceof ReadingRoomError, true);
        assert.equal(error.code, "public_id_collision");
        return true;
      },
    );
  } finally {
    globalThis.crypto.subtle.digest = originalDigest;
  }

  const afterCollision = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(afterCollision.length, 1);
  assert.equal(afterCollision[0].canonicalUrl, "https://example.com/posts/one");
});

test("serializes concurrent canonical inserts without creating a duplicate", async () => {
  const t = makeTest();
  const attempts = await Promise.allSettled([
    t.mutation(async (ctx) => insertCandidateArticle(ctx, candidate(), 1)),
    t.mutation(async (ctx) => insertCandidateArticle(ctx, candidate(), 1)),
  ]);
  assert.ok(attempts.some((attempt) => attempt.status === "fulfilled"));

  const stored = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(stored.length, 1);
});

test("deduplicates canonical-equivalent URL variants concurrently", async () => {
  const uppercase = canonicalizeUrl("https://EXAMPLE.com:443#fragment");
  const explicitPath = canonicalizeUrl("https://example.com:443/");
  assert.equal(uppercase.ok, true);
  assert.equal(explicitPath.ok, true);
  assert.equal(uppercase.canonicalUrl, explicitPath.canonicalUrl);

  const t = makeTest();
  const attempts = await Promise.allSettled([
    t.mutation(async (ctx) =>
      insertCandidateArticle(
        ctx,
        candidate({
          canonicalUrl: uppercase.canonicalUrl,
          sourceUrl: uppercase.canonicalUrl,
        }),
        1,
      ),
    ),
    t.mutation(async (ctx) =>
      insertCandidateArticle(
        ctx,
        candidate({
          canonicalUrl: explicitPath.canonicalUrl,
          sourceUrl: explicitPath.canonicalUrl,
        }),
        1,
      ),
    ),
  ]);
  assert.ok(attempts.some((attempt) => attempt.status === "fulfilled"));

  const stored = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(stored.length, 1);
  assert.equal(stored[0].canonicalUrl, "https://example.com/");
});

test("keeps feed and thread pagination deterministic with tie breakers", async () => {
  const t = makeTest();
  const prepared = await prepareCandidateArticle(candidate());
  const articleId = await t.run(async (ctx) =>
    insertOrderedCandidateArticle(ctx, {
      ...prepared,
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  const postIds = await t.run(async (ctx) => {
    const ids = [];
    for (let index = 0; index < 3; index += 1) {
      ids.push(await insertOrderedPost(ctx, editorPost(articleId, 100)));
    }
    return ids;
  });

  const feedFirst = await t.run(async (ctx) =>
    ctx.db
      .query("posts")
      .withIndex("by_createdAt", (query) =>
        query.gte("createdAt", Number.MIN_SAFE_INTEGER),
      )
      .order("desc")
      .paginate({ cursor: null, numItems: 2 }),
  );
  const feedSecond = await t.run(async (ctx) =>
    ctx.db
      .query("posts")
      .withIndex("by_createdAt", (query) =>
        query.gte("createdAt", Number.MIN_SAFE_INTEGER),
      )
      .order("desc")
      .paginate({ cursor: feedFirst.continueCursor, numItems: 2 }),
  );
  assert.equal(feedFirst.page.length, 2);
  assert.equal(feedSecond.page.length, 1);
  assert.equal(feedFirst.isDone, false);
  assert.equal(feedSecond.isDone, true);
  const feedIds = [...feedFirst.page, ...feedSecond.page].map((post) => post._id);
  assert.equal(new Set(feedIds).size, 3);
  for (let index = 1; index < feedIds.length; index += 1) {
    const left = feedFirst.page[0];
    assert.ok(left);
    const previous = { createdAt: 100, _id: feedIds[index - 1] };
    const current = { createdAt: 100, _id: feedIds[index] };
    assert.ok(compareFeedKeyset(previous, current) <= 0);
  }

  const postId = postIds[0];
  await t.run(async (ctx) => {
    for (let index = 0; index < 3; index += 1) {
      await insertOrderedComment(ctx, humanComment(postId, 100));
    }
  });
  const thread = await t.run(async (ctx) =>
    ctx.db
      .query("comments")
      .withIndex("by_postId_and_orderKey", (query) =>
        query.eq("postId", postId),
      )
      .order("asc")
      .paginate({ cursor: null, numItems: 10 }),
  );
  assert.equal(thread.page.length, 3);
  for (let index = 1; index < thread.page.length; index += 1) {
    assert.ok(
      compareKeysetAscending(thread.page[index - 1], thread.page[index]) <= 0,
    );
  }

  await t.run(async (ctx) =>
    ctx.db.patch("posts", postId, {
      deletedAt: 200,
      deletionReason: "moderation",
    }),
  );
  await assert.rejects(
    () => t.run(async (ctx) => assertCommentPostReference(ctx, postId)),
    (error) => error instanceof ReadingRoomError && error.code === "invalid_reference",
  );

  await t.run(async (ctx) =>
    ctx.db.patch("candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: 300,
      withdrawalReason: "editorial",
    }),
  );
  await assert.rejects(
    () => t.run(async (ctx) => assertPostArticleReference(ctx, articleId)),
    (error) => error instanceof ReadingRoomError && error.code === "invalid_reference",
  );
});
