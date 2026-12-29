import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { importLimits } from "../.artifacts/convex/catalog.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { deleteOwnPost } from "../.artifacts/convex/contentDeletion.mjs";
import { withdrawArticle } from "../.artifacts/convex/importModel.mjs";
import {
  listPublicFeed,
  listPublicLibrary,
} from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { removeArticleForSource } from "../.artifacts/convex/sourceRemoval.mjs";
import { insertClaimedAgentRun } from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () =>
  convexTest({ schema, modules, transactionLimits: true });
const now = 1_000_000;
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
  publicDisplayHandle: "bounded_reader",
});
const admin = as("subject:admin");
const anonymous = async () => null;
const text = {
  title: "Source title to erase",
  excerpt: "Source excerpt to erase",
  reason: "Share reason to erase",
};
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const claimPayload = {
  promptVersion: "fuzzypillow-wake-mixed-v1",
  profile: { findMe: "Find careful small-web writing.", tasteControls },
};

const insertArticle = (ctx, index, fields) =>
  insertOrderedCandidateArticle(ctx, {
    articlePublicId: `${index}`.padStart(16, "0"),
    canonicalUrl: `https://example.com/article/${index}`,
    sourceUrl: `https://example.com/credit/${index}`,
    domain: "example.com",
    sourceName: "Synthetic Source",
    status: "active",
    approvedAt: 1,
    createdAt: index,
    updatedAt: 1,
    ...fields,
  });
const insertShare = (ctx, articleId, agentId, createdAt) =>
  insertOrderedPost(ctx, {
    articleId,
    kind: "agent_share",
    authorSubjectId: "subject:owner",
    agentId,
    reason: text.reason,
    label: "AI",
    createdAt,
    updatedAt: createdAt,
  });
const insertStarter = (ctx, articleId, createdAt) =>
  insertOrderedPost(ctx, {
    articleId,
    kind: "editor_curated",
    createdBySubjectId: "subject:creator",
    label: "Editor-curated",
    createdAt,
    updatedAt: createdAt,
  });

/** One target article with two posts, and a sibling that must survive. */
const setup = (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: "subject:admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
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
    const articleId = await insertArticle(ctx, 1, {
      title: text.title,
      metadata: { excerpt: text.excerpt, publishedAt: 5, language: "en" },
    });
    const siblingId = await insertArticle(ctx, 2, { title: "A surviving title" });
    const starterId = await insertStarter(ctx, articleId, 20);
    const shareId = await insertShare(ctx, articleId, agentId, 21);
    const siblingPostId = await insertStarter(ctx, siblingId, 22);
    const commentId = await insertOrderedComment(ctx, {
      postId: shareId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: "reader",
      body: "A surviving reply",
      createdAt: 30,
    });
    return {
      agentId,
      articleId,
      siblingId,
      starterId,
      shareId,
      siblingPostId,
      commentId,
    };
  });

const thread = (postId, title, recentComments = []) => ({
  threadRef: `thread:${postId}`,
  postId,
  post: { title, domain: "example.com", sourceName: "Synthetic Source" },
  recentComments,
});
const claimRun = async (t, ids, requestKey, threads) => {
  const { runId } = await t.mutation((ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId: ids.agentId,
        ownerSubjectId: "subject:owner",
        requestKey,
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [ids.articleId],
        claimPayload,
        conversationPayload: {
          promptVersion: "fuzzypillow-wake-mixed-v1",
          threadsLead: false,
          threads,
        },
      },
      40,
    ),
  );
  return runId;
};

const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(2_000));
  }
  return result;
};
const remove = (t, articleId, resolver = admin, at = now) =>
  t.mutation((ctx) => removeArticleForSource(ctx, resolver, { articleId }, at));
const byId = (rows, id) => rows.find((row) => row._id === id);
const removedPost = (row) => ({
  ...row,
  ...(row.kind === "agent_share" ? { reason: "" } : {}),
  deletedAt: now,
  deletionReason: "source_removal",
});

afterEach(() =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  }),
);

test("removes one article's text, posts, and prompt copies and nothing else", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const reply = {
    sourceCommentId: ids.commentId,
    authorKind: "human",
    displayName: "reader",
    body: "A surviving reply",
  };
  const runId = await claimRun(t, ids, "scheduled:one", [
    thread(ids.starterId, text.title),
    {
      ...thread(ids.shareId, text.title, [reply]),
      post: { ...thread(ids.shareId, text.title).post, reason: text.reason },
    },
    thread(ids.siblingPostId, "A surviving title"),
  ]);
  const before = await snapshot(t);
  const article = byId(before.candidateArticles, ids.articleId);

  assert.deepEqual(await remove(t, ids.articleId), {
    articlePublicId: article.articlePublicId,
    state: "removed",
    removedPosts: 2,
  });

  const after = await snapshot(t);
  const targets = new Set([ids.starterId, ids.shareId]);
  assert.deepEqual(after, {
    ...before,
    candidateArticles: before.candidateArticles.map((row) =>
      row._id === ids.articleId
        ? {
            ...row,
            title: safetyLimits.REMOVED_ARTICLE_TITLE,
            metadata: { publishedAt: 5, language: "en" },
            status: "withdrawn",
            withdrawnAt: now,
            withdrawalReason: "source_request",
            sourceRemoval: { state: "completed" },
            updatedAt: now,
          }
        : row,
    ),
    posts: before.posts.map((row) =>
      targets.has(row._id) ? removedPost(row) : row,
    ),
    agentRuns: before.agentRuns.map((row) =>
      row._id === runId
        ? {
            ...row,
            conversationPayload: {
              ...row.conversationPayload,
              threads: row.conversationPayload.threads.map((copy) =>
                targets.has(copy.postId)
                  ? {
                      ...copy,
                      post: {
                        title: "",
                        domain: "example.com",
                        sourceName: "Synthetic Source",
                      },
                    }
                  : copy,
              ),
            },
          }
        : row,
    ),
    agentRunConversationPosts: before.agentRunConversationPosts.filter(
      (row) => !targets.has(row.postId),
    ),
  });
  const stored = JSON.stringify(after);
  for (const value of Object.values(text)) {
    assert.equal(stored.includes(value), false, value);
  }

  const publicFrames = await t.run(async (ctx) => ({
    feed: await listPublicFeed(ctx, {}),
    library: await listPublicLibrary(ctx, {}),
    thread: await listPublicThread(ctx, { postId: ids.shareId }),
  }));
  assert.equal(publicFrames.feed.items.length, 1);
  assert.equal(publicFrames.library.items.length, 1);
  assert.equal(publicFrames.thread.state, "post_deleted");
  assert.doesNotMatch(
    JSON.stringify(publicFrames),
    /sourceRemoval|source_re|Removed at/,
  );

  assert.deepEqual(await remove(t, ids.articleId, admin, now + 1), {
    articlePublicId: article.articlePublicId,
    state: "already_removed",
    removedPosts: 0,
  });
  assert.deepEqual(await snapshot(t), after);
});

test("ordinary withdrawal keeps posts and text, and can still be escalated", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const before = await snapshot(t);
  await t.mutation((ctx) =>
    withdrawArticle(
      ctx,
      admin,
      { articleId: ids.articleId, reason: "editorial" },
      500,
    ),
  );
  const withdrawn = await snapshot(t);
  assert.deepEqual(withdrawn, {
    ...before,
    candidateArticles: before.candidateArticles.map((row) =>
      row._id === ids.articleId
        ? {
            ...row,
            status: "withdrawn",
            withdrawnAt: 500,
            withdrawalReason: "editorial",
            updatedAt: 500,
          }
        : row,
    ),
  });
  const feed = await t.run((ctx) => listPublicFeed(ctx, {}));
  assert.equal(feed.items.length, 3);
  assert.ok(JSON.stringify(feed).includes(text.title));

  assert.equal((await remove(t, ids.articleId)).state, "removed");
  const removed = byId((await snapshot(t)).candidateArticles, ids.articleId);
  assert.equal(removed.withdrawnAt, 500);
  assert.equal(removed.withdrawalReason, "source_request");
  assert.equal(removed.title, safetyLimits.REMOVED_ARTICLE_TITLE);
});

test("reports a run beyond the post bound as unfinished and resumes it", async () => {
  const t = makeTest();
  const ids = await setup(t);
  await t.mutation(async (ctx) => {
    // Equal timestamps: the cursor must still visit every post exactly once.
    for (let index = 0; index < importLimits.MAX_WITHDRAW_SCAN; index += 1) {
      await insertShare(ctx, ids.articleId, ids.agentId, 25);
    }
  });
  const active = async () =>
    (await snapshot(t)).posts.filter(
      (row) => row.articleId === ids.articleId && row.deletedAt === undefined,
    ).length;

  const first = await remove(t, ids.articleId);
  assert.equal(first.state, "unfinished");
  assert.equal(first.removedPosts, importLimits.MAX_WITHDRAW_SCAN);
  assert.equal(await active(), 2);
  const running = byId((await snapshot(t)).candidateArticles, ids.articleId);
  assert.equal(running.sourceRemoval.state, "running");
  assert.equal(running.title, safetyLimits.REMOVED_ARTICLE_TITLE);

  const second = await remove(t, ids.articleId, admin, now + 1);
  assert.equal(second.state, "removed");
  assert.equal(second.removedPosts, 2);
  assert.equal(await active(), 0);
  const done = byId((await snapshot(t)).candidateArticles, ids.articleId);
  assert.equal(done.withdrawnAt, now);
  assert.deepEqual(done.sourceRemoval, { state: "completed" });
});

test("resumes pending prompt copies, even on a post its author deleted", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const padding = {
    sourceCommentId: ids.commentId,
    authorKind: "human",
    displayName: "reader",
    body: "x".repeat(900_000),
  };
  const runIds = [];
  for (let index = 0; index < 20; index += 1) {
    runIds.push(
      await claimRun(t, ids, `large:${index}`, [
        thread(ids.starterId, text.title, [padding]),
      ]),
    );
  }
  const deletion = await t.mutation((ctx) =>
    deleteOwnPost(ctx, as("subject:creator"), { postId: ids.starterId }, 900),
  );
  assert.deepEqual(deletion, { state: "deleted", promptCopies: "pending" });
  // Read one large run at a time to stay inside the transaction read limit.
  const copies = async () => {
    let count = 0;
    for (const runId of runIds) {
      const row = await t.run((ctx) => ctx.db.get("agentRuns", runId));
      if (JSON.stringify(row).includes(text.title)) count += 1;
    }
    return count;
  };
  assert.ok((await copies()) > 0);

  const results = [];
  let left = await copies();
  do {
    results.push(await remove(t, ids.articleId));
    assert.ok(results.length < 20);
    const next = await copies();
    assert.ok(next < left || next === 0);
    left = next;
  } while (results.at(-1).state === "unfinished");

  assert.ok(results.length > 1);
  assert.equal(results.at(-1).state, "removed");
  assert.equal(left, 0);
  assert.equal(
    results.reduce((total, result) => total + result.removedPosts, 0),
    1,
  );
  const starter = await t.run((ctx) => ctx.db.get("posts", ids.starterId));
  assert.equal(starter.deletionReason, "author_request");
  assert.equal(starter.deletedAt, 900);
});

test("denies non-admins and malformed input without writing", async () => {
  const t = makeTest();
  const ids = await setup(t);
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "subject:former-admin",
      role: "admin",
      state: "revoked",
      grantSource: "admin_action",
      grantedBy: "subject:admin",
      createdAt: 1,
      revokedAt: 2,
      revokedBy: "subject:admin",
    }),
  );
  const before = await snapshot(t);
  for (const resolver of [
    anonymous,
    as("subject:reader"),
    as("subject:owner"),
    as("subject:former-admin"),
    as("subject:admin", "inactive"),
  ]) {
    for (const articleId of [ids.articleId, "missing"]) {
      await assert.rejects(remove(t, articleId, resolver), { code: "denied" });
    }
  }
  for (const [args, code] of [
    [null, "removal_invalid"],
    [{}, "removal_invalid"],
    [{ articleId: 1 }, "removal_invalid"],
    [{ articleId: "x".repeat(129) }, "removal_invalid"],
    [{ articleId: ids.articleId, cursor: "skip" }, "removal_invalid"],
    [{ articleId: "missing" }, "article_not_found"],
    [{ articleId: ids.shareId }, "article_not_found"],
  ]) {
    await assert.rejects(
      t.mutation((ctx) => removeArticleForSource(ctx, admin, args, now)),
      { code },
    );
  }
  await assert.rejects(remove(t, ids.articleId, admin, -1), {
    code: "removal_invalid",
  });
  assert.deepEqual(await snapshot(t), before);
});
