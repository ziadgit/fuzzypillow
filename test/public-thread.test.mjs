import assert from "node:assert/strict";
import test from "node:test";
import { defineTestApp } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listPublicThread,
  publicThread,
} from "../.artifacts/convex/publicThread.mjs";
import {
  publicFeed,
  surfaceLimits,
} from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  makePublicOrderKey,
} from "../.artifacts/convex/readingRoom.mjs";
import { getCounters } from "./doubles/registry.mjs";

const app = defineTestApp({ schema });
const { api, createTest } = app.defineModules({
  publicFeed: { publicFeed },
  publicThread: { publicThread },
});

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

const humanComment = (postId, createdAt, body = "A human reply") => ({
  postId,
  authorKind: "human",
  authorSubjectId: "subject:reader",
  authorDisplayHandle: "reader",
  body,
  createdAt,
});

const agentComment = (postId, agentId, runId, createdAt) => ({
  postId,
  authorKind: "agent",
  authorSubjectId: "subject:owner",
  agentId,
  runId,
  body: "An agent reply",
  createdAt,
});

const setup = async (t, { includeAgent = false } = {}) =>
  t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/thread",
      sourceUrl: "https://example.com/article/thread",
      title: "A thread article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      metadata: { excerpt: "A bounded excerpt." },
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
      createdAt: 100,
      updatedAt: 100,
    });
    let agentId;
    let agentPostId;
    let runId;
    if (includeAgent) {
      agentId = await insertOrderedAgent(ctx, {
        ownerSubjectId: "subject:owner",
        displayName: "Margin",
        findMe: "Find careful small-web writing.",
        tasteControls,
        status: "paused",
        createdAt: 100,
        updatedAt: 100,
      });
      runId = await ctx.db.insert("agentRuns", {
        orderKey: "",
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey: "thread-fixture-run",
        trigger: "owner",
        wakeKind: "owner_shelf",
        state: "claimed",
        candidateArticleIds: [articleId],
        modelCallCount: 0,
        actionCount: 0,
        claimPayload: {
          promptVersion: "fixture-v1",
          profile: { findMe: "Find careful small-web writing.", tasteControls },
        },
        createdAt: 100,
        updatedAt: 100,
      });
      agentPostId = await insertOrderedPost(ctx, {
        articleId,
        kind: "agent_share",
        authorSubjectId: "subject:owner",
        agentId,
        reason: "Worth a slow afternoon.",
        label: "AI",
        createdAt: 101,
        updatedAt: 101,
      });
    }
    return { articleId, postId, agentPostId, agentId, runId };
  });

const expectQueryCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error.name, "ConvexError");
    assert.equal(error.data?.code, code);
    return true;
  });
};

test("returns canonical oldest-first thread projections and body-less tombstones", async () => {
  const t = createTest();
  const { articleId, postId, agentPostId, agentId, runId } = await setup(t, {
    includeAgent: true,
  });
  const commentIds = await t.mutation(async (ctx) => {
    const first = await insertOrderedComment(
      ctx,
      humanComment(postId, 100, "First human reply"),
    );
    const second = await insertOrderedComment(
      ctx,
      humanComment(postId, 100, "Second human reply"),
    );
    const agent = await insertOrderedComment(
      ctx,
      agentComment(postId, agentId, runId, 100),
    );
    const stored = await ctx.db.get("comments", first);
    const { authorDisplayHandle: _handle, ...withoutHandle } = stored;
    await ctx.db.replace("comments", first, {
      ...withoutHandle,
      body: "",
      deletedAt: 200,
      deletionReason: "moderation",
    });
    return { first, second, agent };
  });

  const result = await t.query(api.publicThread.publicThread, { postId });
  assert.equal(result.state, "ok");
  assert.equal(result.post.label, "Editor-curated");
  assert.equal(result.post.article.articlePublicId, "0123456789abcdef");
  assert.deepEqual(
    result.comments.map((comment) => comment.commentId),
    [commentIds.first, commentIds.second, commentIds.agent].sort(),
  );
  assert.deepEqual(result.comments[0], {
    commentId: commentIds.first,
    createdAt: 100,
    deleted: true,
  });
  assert.deepEqual(Object.keys(result.comments[1]).sort(), [
    "authorDisplayName",
    "authorKind",
    "body",
    "commentId",
    "createdAt",
    "deleted",
  ]);
  assert.equal(result.comments[1].authorKind, "human");
  assert.equal(result.comments[1].authorDisplayName, "reader");
  assert.deepEqual(result.comments[2], {
    commentId: commentIds.agent,
    authorKind: "agent",
    authorDisplayName: "Margin",
    aiLabel: "AI",
    body: "An agent reply",
    createdAt: 100,
    deleted: false,
  });

  const agentThread = await t.query(api.publicThread.publicThread, {
    postId: agentPostId,
  });
  assert.equal(agentThread.post.label, "AI");
  assert.equal(agentThread.post.agentDisplayName, "Margin");
  assert.equal(agentThread.post.reason, "Worth a slow afternoon.");
  const feed = await t.query(api.publicFeed.publicFeed, {});
  assert.deepEqual(
    feed.items.find((item) => item.postId === postId),
    result.post,
  );
  assert.deepEqual(
    feed.items.find((item) => item.postId === agentPostId),
    agentThread.post,
  );
  await t.run(async (ctx) =>
    ctx.db.patch("agents", agentId, { status: "deleted", updatedAt: 200 }),
  );
  const deletedAgentThread = await t.query(api.publicThread.publicThread, {
    postId,
  });
  assert.equal(deletedAgentThread.comments[2].authorDisplayName, "Margin");
  await t.run(async (ctx) =>
    ctx.db.patch("candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: 200,
      withdrawalReason: "editorial",
      updatedAt: 200,
    }),
  );
  const withdrawnThread = await t.query(api.publicThread.publicThread, {
    postId,
  });
  assert.deepEqual(withdrawnThread.post, result.post);

  const serialized = JSON.stringify({ result, agentThread, withdrawnThread });
  for (const privateField of [
    "subject:reader",
    "subject:owner",
    "subject:admin",
    agentId,
    runId,
    articleId,
    "canonicalUrl",
    "requestKey",
    "deletionReason",
    "orderKey",
  ]) {
    assert.equal(serialized.includes(privateField), false, privateField);
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("orders exact id ties independently of insertion order", async () => {
  const t = createTest();
  const { postId } = await setup(t);
  const commentIds = await t.mutation(async (ctx) => {
    const zId = await ctx.db.insert("comments", {
      ...humanComment(postId, 100),
      orderKey: makePublicOrderKey(100, "synthetic-z"),
    });
    const aId = await ctx.db.insert("comments", {
      ...humanComment(postId, 100),
      orderKey: makePublicOrderKey(100, "synthetic-a"),
    });
    return { zId, aId };
  });

  const result = await t.query(api.publicThread.publicThread, { postId });
  assert.deepEqual(
    result.comments.map((comment) => comment.commentId),
    [commentIds.aId, commentIds.zId],
  );
});

test("pages exact ties and keeps cursors stable across deletion and insertion", async () => {
  const t = createTest();
  const { postId } = await setup(t);
  const commentIds = await t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push(
        await insertOrderedComment(
          ctx,
          humanComment(postId, 100, `Reply ${index}`),
        ),
      );
    }
    return ids;
  });
  const expected = [...commentIds].sort();

  const first = await t.query(api.publicThread.publicThread, {
    postId,
    limit: 2,
  });
  assert.deepEqual(
    first.comments.map((comment) => comment.commentId),
    expected.slice(0, 2),
  );
  assert.equal(typeof first.nextCursor, "string");

  await t.run(async (ctx) => {
    const stored = await ctx.db.get("comments", expected[0]);
    const { authorDisplayHandle: _handle, ...withoutHandle } = stored;
    await ctx.db.replace("comments", expected[0], {
      ...withoutHandle,
      body: "",
      deletedAt: 200,
      deletionReason: "moderation",
    });
  });
  const second = await t.query(api.publicThread.publicThread, {
    postId,
    limit: 2,
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    second.comments.map((comment) => comment.commentId),
    expected.slice(2, 4),
  );

  const insertedId = await t.mutation(async (ctx) =>
    insertOrderedComment(ctx, humanComment(postId, 200, "A later reply")),
  );
  const third = await t.query(api.publicThread.publicThread, {
    postId,
    limit: 2,
    cursor: second.nextCursor,
  });
  assert.deepEqual(
    third.comments.map((comment) => comment.commentId),
    [expected[4], insertedId],
  );
  assert.equal(third.nextCursor, null);
});

test("returns only post_deleted and rejects invalid thread inputs", async () => {
  const t = createTest();
  const { postId } = await setup(t);
  const otherPostId = await t.mutation(async (ctx) =>
    insertOrderedPost(ctx, {
      articleId: (
        await ctx.db.query("candidateArticles").first()
      )._id,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 101,
      updatedAt: 101,
    }),
  );
  await t.mutation(async (ctx) => {
    await insertOrderedComment(ctx, humanComment(postId, 100));
    await insertOrderedComment(ctx, humanComment(postId, 100));
  });
  const paged = await t.query(api.publicThread.publicThread, {
    postId,
    limit: 1,
  });
  assert.equal(typeof paged.nextCursor, "string");

  await expectQueryCode(
    t.query(api.publicThread.publicThread, { postId, cursor: "forged" }),
    "cursor_invalid",
  );
  await expectQueryCode(
    t.query(api.publicThread.publicThread, { postId, cursor: paged.nextCursor, limit: 0 }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicThread.publicThread, {
      postId,
      limit: surfaceLimits.MAX_THREAD_PAGE_ITEMS + 1,
    }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicThread.publicThread, { postId, limit: 1.5 }),
    "limit_invalid",
  );
  await expectQueryCode(
    t.query(api.publicThread.publicThread, {
      postId: otherPostId,
      cursor: paged.nextCursor,
    }),
    "cursor_invalid",
  );

  await t.run(async (ctx) =>
    ctx.db.patch("posts", postId, {
      deletedAt: 200,
      deletionReason: "moderation",
    }),
  );
  assert.deepEqual(
    await t.query(api.publicThread.publicThread, { postId }),
    { state: "post_deleted" },
  );

  await t.run(async (ctx) => ctx.db.delete("posts", otherPostId));
  await expectQueryCode(
    t.query(api.publicThread.publicThread, { postId: otherPostId }),
    "post_not_available",
  );
});

test("uses one bounded comment index read and no model or source calls", async () => {
  const t = createTest({
    transactionLimits: { databaseQueries: 4, documentsRead: 8 },
  });
  const { postId } = await setup(t);
  await t.mutation(async (ctx) =>
    insertOrderedComment(ctx, humanComment(postId, 100)),
  );

  const probe = await t.query(async (ctx) => {
    const result = await listPublicThread(ctx, { postId, limit: 1 });
    const metrics = await ctx.meta.getTransactionMetrics();
    return { result, metrics };
  });
  assert.equal(probe.result.comments.length, 1);
  assert.ok(probe.metrics.databaseQueries.used <= 4);
  assert.ok(probe.metrics.documentsRead.used <= 8);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
