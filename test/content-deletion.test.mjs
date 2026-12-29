import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import { configureAbusePolicy } from "../.artifacts/convex/abusePolicy.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { createHumanComment } from "../.artifacts/convex/comments.mjs";
import {
  deleteOwnComment,
  deleteOwnPost,
  moderateDelete,
} from "../.artifacts/convex/contentDeletion.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { seedEditorCuratedPost } from "../.artifacts/convex/starterPost.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
  publicDisplayHandle: "bounded_reader",
});
const reader = as("subject:reader");
const other = as("subject:other");
const agentOwner = as("subject:owner");
const creator = as("subject:creator");
const admin = as("subject:admin");
const deniedCallers = [
  [async () => null, "unauthenticated"],
  [
    async () => {
      throw new Error("identity provider unavailable");
    },
    "unauthenticated",
  ],
  [as("subject:reader", "inactive"), "account_inactive"],
  [as("subject:closed"), "denied"],
];
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const secretText = {
  human: "Human text to erase",
  handle: "reader_handle_to_erase",
  agent: "Agent text to erase",
  reason: "Agent reason to erase",
};

const setup = async (t) =>
  t.mutation(async (ctx) => {
    for (const [subjectId, state] of [
      ["subject:admin", "active"],
      ["subject:revoked", "revoked"],
    ]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state,
        grantSource: state === "active" ? "bootstrap" : "admin_action",
        ...(state === "active"
          ? {}
          : {
              grantedBy: "subject:admin",
              revokedAt: 2,
              revokedBy: "subject:admin",
            }),
        createdAt: 1,
      });
    }
    await ctx.db.insert("accountClosures", {
      subjectId: "subject:closed",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/deletion",
      sourceUrl: "https://example.com/article/deletion",
      title: "A deletable article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Margin",
      findMe: "Find careful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 10,
      updatedAt: 10,
    });
    const insertRun = (requestKey) =>
      ctx.db.insert("agentRuns", {
        orderKey: "",
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        state: "succeeded",
        candidateArticleIds: [articleId],
        modelCallCount: 1,
        actionCount: 1,
        claimPayload: {
          promptVersion: "fixture-v1",
          profile: { findMe: "Find careful small-web writing.", tasteControls },
        },
        createdAt: 90,
        updatedAt: 90,
        finishedAt: 90,
      });
    const editorPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:creator",
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const agentPost = (createdAt) => ({
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId,
      reason: secretText.reason,
      label: "AI",
      createdAt,
      updatedAt: createdAt,
    });
    const agentPostId = await insertOrderedPost(ctx, agentPost(101));
    const runId = await insertRun("creating-run");
    await ctx.db.patch("agentRuns", runId, { postId: agentPostId });
    const unlinkedPostId = await insertOrderedPost(ctx, agentPost(99));
    const accountId = await ctx.db.insert("usageAccounts", {
      scope: "global",
      periodKey: "2026-12-27",
      currency: "USD",
      minorUnitScale: 9,
      hardLimitUnits: 1_000,
      reservedUnits: 0,
      settledUnits: 5,
      breached: false,
      hardLimitUpdatedAt: 1,
      hardLimitUpdatedBy: "subject:admin",
      updatedAt: 1,
    });
    await ctx.db.insert("usageReservations", {
      runId,
      accountIds: [accountId],
      state: "settled",
      reservedUnits: 5,
      actualUnits: 5,
      settledAt: 90,
      currency: "USD",
      minorUnitScale: 9,
      providerPriceVersion: "fixture-price-v1",
      inputPricePerMillionMinorUnits: 1,
      outputPricePerMillionMinorUnits: 1,
      modelCallTimeoutMs: 30_000,
      createdAt: 90,
      updatedAt: 90,
    });
    const humanCommentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: secretText.handle,
      body: secretText.human,
      requestKey: "retry-key",
      createdAt: 110,
    });
    const agentCommentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "agent",
      authorSubjectId: "subject:owner",
      agentId,
      runId: await insertRun("comment-run"),
      body: secretText.agent,
      createdAt: 111,
    });
    const siblingCommentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "human",
      authorSubjectId: "subject:other",
      authorDisplayHandle: "sibling",
      body: "A surviving reply",
      createdAt: 112,
    });
    return {
      articleId,
      agentId,
      editorPostId,
      agentPostId,
      unlinkedPostId,
      humanCommentId,
      agentCommentId,
      siblingCommentId,
    };
  });

const tables = Object.keys(schema.tables);
const snapshot = async (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of tables) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });

const run = (t, operation, resolver, args, timestamp = now) =>
  t.mutation((ctx) => operation(ctx, resolver, args, timestamp));

const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.code, code);
  return error;
};

/** Assert that exactly one document changed, and return both versions. */
const singleChange = (before, after, table, id) => {
  for (const name of tables) {
    if (name !== table) assert.deepEqual(after[name], before[name], name);
  }
  const others = (rows) => rows.filter((row) => row._id !== id);
  assert.deepEqual(others(after[table]), others(before[table]));
  const find = (rows) => rows.find((row) => row._id === id);
  return { was: find(before[table]), is: find(after[table]) };
};

const assertZeroCalls = () =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });

test("clears free text and keeps the shell for every authorized deletion", async () => {
  const cases = [
    ["humanCommentId", "comments", deleteOwnComment, reader, "author_request"],
    ["editorPostId", "posts", deleteOwnPost, creator, "author_request"],
    ["agentPostId", "posts", deleteOwnPost, agentOwner, "author_request"],
    ["humanCommentId", "comments", moderateDelete, admin, "moderation"],
    ["agentCommentId", "comments", moderateDelete, admin, "moderation"],
    ["editorPostId", "posts", moderateDelete, admin, "moderation"],
    ["agentPostId", "posts", moderateDelete, admin, "moderation"],
    ["unlinkedPostId", "posts", moderateDelete, admin, "moderation"],
  ];
  for (const [key, table, operation, resolver, deletionReason] of cases) {
    const t = makeTest();
    const ids = await setup(t);
    const own = table === "posts" ? { postId: ids[key] } : { commentId: ids[key] };
    const args =
      operation !== moderateDelete
        ? own
        : table === "posts"
          ? { targetType: "post", ...own }
          : { targetType: "comment", postId: ids.editorPostId, ...own };
    const before = await snapshot(t);
    assert.deepEqual(await run(t, operation, resolver, args), {
      state: "deleted",
      promptCopies: "cleared",
    });
    const after = await snapshot(t);
    const { was, is } = singleChange(before, after, table, ids[key]);

    const { authorDisplayHandle: _handle, ...shell } = was;
    assert.deepEqual(is, {
      ...shell,
      ...("body" in was ? { body: "" } : {}),
      ...("reason" in was ? { reason: "" } : {}),
      deletedAt: now,
      deletionReason,
    });

    // Replaying through either path confirms the no-op and rewrites nothing.
    assert.deepEqual(await run(t, operation, resolver, args, now + 5), {
      state: "already_deleted",
      promptCopies: "cleared",
    });
    assert.deepEqual(
      await run(
        t,
        moderateDelete,
        admin,
        table === "posts"
          ? { targetType: "post", ...own }
          : { targetType: "comment", postId: ids.editorPostId, ...own },
        now + 5,
      ),
      { state: "already_deleted", promptCopies: "cleared" },
    );
    assert.deepEqual(await snapshot(t), after);
  }
  assertZeroCalls();
});

test("denies unauthorized, missing, and malformed deletions without a write", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const missing = await t.mutation(async (ctx) => {
    const post = await ctx.db.get("posts", ids.editorPostId);
    const { _id, _creationTime, ...postFields } = post;
    const postId = await ctx.db.insert("posts", postFields);
    const comment = await ctx.db.get("comments", ids.humanCommentId);
    const { _id: _cid, _creationTime: _ctime, ...commentFields } = comment;
    const commentId = await ctx.db.insert("comments", commentFields);
    await ctx.db.delete("posts", postId);
    await ctx.db.delete("comments", commentId);
    return { postId, commentId };
  });
  const before = await snapshot(t);

  const operations = [
    [deleteOwnComment, { commentId: ids.humanCommentId }],
    [deleteOwnPost, { postId: ids.editorPostId }],
    [moderateDelete, { targetType: "post", postId: ids.editorPostId }],
  ];
  for (const [operation, args] of operations) {
    for (const [resolver, code] of deniedCallers) {
      await expectCode(run(t, operation, resolver, args), code);
    }
  }

  // Missing, malformed, and cross-owner targets are indistinguishable.
  const denials = [];
  for (const [operation, resolver, args] of [
    [deleteOwnComment, other, { commentId: ids.humanCommentId }],
    [deleteOwnComment, admin, { commentId: ids.humanCommentId }],
    [deleteOwnComment, agentOwner, { commentId: ids.agentCommentId }],
    [deleteOwnComment, reader, { commentId: missing.commentId }],
    [deleteOwnComment, reader, { commentId: "not-an-id" }],
    [deleteOwnPost, other, { postId: ids.editorPostId }],
    [deleteOwnPost, admin, { postId: ids.editorPostId }],
    [deleteOwnPost, creator, { postId: ids.agentPostId }],
    [deleteOwnPost, agentOwner, { postId: ids.unlinkedPostId }],
    [deleteOwnPost, creator, { postId: missing.postId }],
    [deleteOwnPost, creator, { postId: "not-an-id" }],
    [moderateDelete, reader, { targetType: "post", postId: ids.editorPostId }],
    [moderateDelete, reader, { targetType: "post", postId: missing.postId }],
    [
      moderateDelete,
      as("subject:revoked"),
      { targetType: "post", postId: ids.editorPostId },
    ],
  ]) {
    denials.push((await expectCode(run(t, operation, resolver, args), "denied")).message);
  }
  assert.equal(new Set(denials).size, 1);

  for (const args of [
    { targetType: "post", postId: missing.postId },
    {
      targetType: "comment",
      postId: ids.editorPostId,
      commentId: missing.commentId,
    },
    {
      targetType: "comment",
      postId: ids.agentPostId,
      commentId: ids.humanCommentId,
    },
  ]) {
    await expectCode(run(t, moderateDelete, admin, args), "target_not_available");
  }

  for (const [operation, resolver, args] of [
    [deleteOwnComment, reader, null],
    [deleteOwnComment, reader, {}],
    [deleteOwnComment, reader, { commentId: 7 }],
    [deleteOwnComment, reader, { commentId: "x".repeat(129) }],
    [
      deleteOwnComment,
      reader,
      { commentId: ids.humanCommentId, deletionReason: "moderation" },
    ],
    [
      deleteOwnPost,
      creator,
      { postId: ids.editorPostId, createdBySubjectId: "subject:creator" },
    ],
    [moderateDelete, admin, { targetType: "agent", postId: ids.editorPostId }],
    [moderateDelete, admin, { targetType: "comment", postId: ids.editorPostId }],
    [
      moderateDelete,
      admin,
      {
        targetType: "post",
        postId: ids.editorPostId,
        commentId: ids.humanCommentId,
      },
    ],
  ]) {
    await expectCode(run(t, operation, resolver, args), "deletion_invalid");
  }
  await expectCode(
    run(t, deleteOwnComment, reader, { commentId: ids.humanCommentId }, -1),
    "deletion_invalid",
  );
  assert.deepEqual(await snapshot(t), before);
  assertZeroCalls();
});

test("rejects tombstones that retain free text at the schema boundary", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const deletion = { deletedAt: now, deletionReason: "moderation" };
  for (const [table, id, patch] of [
    ["posts", ids.agentPostId, deletion],
    ["comments", ids.humanCommentId, deletion],
    ["comments", ids.humanCommentId, { ...deletion, body: "" }],
    ["comments", ids.agentCommentId, deletion],
  ]) {
    await assert.rejects(t.run((ctx) => ctx.db.patch(table, id, patch)));
  }
});

test("projects tombstones, rejects new comments, and allows a fresh active post", async () => {
  const t = makeTest();
  const ids = await setup(t);
  await t.mutation((ctx) =>
    configureAbusePolicy(
      ctx,
      admin,
      {
        maxAgentsPerOwner: 10,
        maxCommentsPerWindow: 10,
        commentWindowMs: 60_000,
        maxReportsPerWindow: 10,
        reportWindowMs: 60_000,
        maxSuggestionsPerWindow: 10,
        suggestionWindowMs: 60_000,
      },
      now,
    ),
  );
  const thread = (postId) => t.query((ctx) => listPublicThread(ctx, { postId }));
  const feed = () => t.query((ctx) => listPublicFeed(ctx, {}));

  await run(t, deleteOwnComment, reader, { commentId: ids.humanCommentId });
  await run(t, moderateDelete, admin, {
    targetType: "comment",
    postId: ids.editorPostId,
    commentId: ids.agentCommentId,
  });
  const open = await thread(ids.editorPostId);
  assert.deepEqual(open.comments.slice(0, 2), [
    { commentId: ids.humanCommentId, createdAt: 110, deleted: true },
    { commentId: ids.agentCommentId, createdAt: 111, deleted: true },
  ]);
  assert.equal(open.comments[2].body, "A surviving reply");

  // A late retry finds the tombstone instead of resurrecting the comment.
  assert.deepEqual(
    await run(t, createHumanComment, reader, {
      postId: ids.editorPostId,
      body: secretText.human,
      requestKey: "retry-key",
    }),
    { commentId: ids.humanCommentId },
  );

  await run(t, deleteOwnPost, creator, { postId: ids.editorPostId });
  await run(t, deleteOwnPost, agentOwner, { postId: ids.agentPostId });
  assert.deepEqual(await thread(ids.editorPostId), { state: "post_deleted" });
  assert.deepEqual(await thread(ids.agentPostId), { state: "post_deleted" });
  assert.deepEqual(
    (await feed()).items.map((item) => item.postId),
    [ids.unlinkedPostId],
  );
  const beforeComment = await snapshot(t);
  await expectCode(
    run(t, createHumanComment, other, {
      postId: ids.editorPostId,
      body: "Too late",
    }),
    "post_not_available",
  );
  assert.deepEqual(await snapshot(t), beforeComment);

  await run(t, moderateDelete, admin, {
    targetType: "post",
    postId: ids.unlinkedPostId,
  });
  const stored = JSON.stringify(await snapshot(t));
  for (const text of Object.values(secretText)) {
    assert.equal(stored.includes(text), false, text);
  }

  const reseeded = await run(t, seedEditorCuratedPost, admin, {
    articleId: ids.articleId,
  });
  assert.equal(reseeded.state, "created");
  assert.notEqual(reseeded.postId, ids.editorPostId);
  assert.deepEqual(
    await run(t, seedEditorCuratedPost, admin, { articleId: ids.articleId }),
    { state: "existing", postId: reseeded.postId },
  );
  const reshareId = await t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId: ids.articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId: ids.agentId,
      reason: "A fresh reason",
      label: "AI",
      createdAt: now + 1,
      updatedAt: now + 1,
    }),
  );
  assert.deepEqual(
    (await feed()).items.map((item) => item.postId),
    [reshareId, reseeded.postId],
  );
  assertZeroCalls();
});

test("converges two live observers after deletion and reconnect", async () => {
  const { makePager } = await import(
    "../lib/es6/src/Rescript/ReadingRoomDomain.res.mjs"
  );
  const t = makeTest();
  const ids = await setup(t);
  const queries = {
    feed: (cursor) =>
      t.query((ctx) =>
        listPublicFeed(ctx, { limit: 2, ...(cursor === undefined ? {} : { cursor }) }),
      ),
    thread: async (cursor) => {
      const result = await t.query((ctx) =>
        listPublicThread(ctx, {
          postId: ids.editorPostId,
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      return result.state === "ok"
        ? { items: result.comments, nextCursor: result.nextCursor }
        : { items: [], nextCursor: null };
    },
  };

  // Every subscriber re-runs the real server query, as a live client would.
  const observe = (kind, key) => {
    const subscribers = new Set();
    let connected = true;
    const pager = makePager(
      (cursor, onPage) => {
        const subscriber = { cursor, onPage };
        subscribers.add(subscriber);
        return () => subscribers.delete(subscriber);
      },
      (item) => item[key],
      undefined,
      () => {},
    );
    pager.start();
    return {
      items: () => pager.items(),
      loadMore: () => pager.loadMore(),
      setConnected: (value) => {
        connected = value;
      },
      sync: async () => {
        for (let pass = 0; connected && pass < 4; pass += 1) {
          for (const subscriber of [...subscribers]) {
            const page = await queries[kind](subscriber.cursor);
            if (subscribers.has(subscriber)) subscriber.onPage(page);
          }
        }
      },
      destroy: () => pager.destroy(),
    };
  };
  const observers = [0, 1].map(() => ({
    feed: observe("feed", "postId"),
    thread: observe("thread", "commentId"),
  }));
  const all = observers.flatMap(({ feed, thread }) => [feed, thread]);
  const sync = async () => {
    for (const observer of all) await observer.sync();
  };
  await sync();
  for (const observer of all) observer.loadMore();
  await sync();
  for (const { feed, thread } of observers) {
    assert.equal(feed.items().length, 3);
    assert.equal(thread.items().length, 3);
  }

  observers[1].feed.setConnected(false);
  observers[1].thread.setConnected(false);
  await run(t, deleteOwnComment, reader, { commentId: ids.humanCommentId });
  await run(t, deleteOwnPost, agentOwner, { postId: ids.agentPostId });
  await sync();
  assert.equal(observers[0].thread.items()[0].deleted, true);
  assert.equal(observers[1].thread.items()[0].body, secretText.human);

  observers[1].feed.setConnected(true);
  observers[1].thread.setConnected(true);
  await sync();
  for (const { feed, thread } of observers) {
    assert.deepEqual(
      feed.items().map((item) => item.postId),
      [ids.editorPostId, ids.unlinkedPostId],
    );
    assert.deepEqual(
      thread.items().map((item) => [item.commentId, item.deleted]),
      [
        [ids.humanCommentId, true],
        [ids.agentCommentId, false],
        [ids.siblingCommentId, false],
      ],
    );
    assert.equal(JSON.stringify(thread.items()).includes(secretText.human), false);
  }

  await run(t, moderateDelete, admin, {
    targetType: "post",
    postId: ids.editorPostId,
  });
  await sync();
  for (const { feed, thread } of observers) {
    assert.deepEqual(
      feed.items().map((item) => item.postId),
      [ids.unlinkedPostId],
    );
    assert.deepEqual(thread.items(), []);
  }
  for (const observer of all) observer.destroy();
  assertZeroCalls();
});

test("keeps the deletion boundary unpublished and call-free", async () => {
  const source = await readFile(
    new URL("../convex/contentDeletion.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b|\bscheduler\b/);
  assert.doesNotMatch(source, /db\.delete\s*\(|\.collect\s*\(/);
  assertZeroCalls();
});
