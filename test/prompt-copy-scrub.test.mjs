import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import {
  deleteOwnComment,
  deleteOwnPost,
  moderateDelete,
} from "../.artifacts/convex/contentDeletion.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  deriveConversationCopyId,
  insertClaimedAgentRun,
} from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () =>
  convexTest({ schema, modules, transactionLimits: true });
const now = 1_000_000;
const pageSize = safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN;
const as = (subjectId) => async () => ({
  subjectId,
  accountState: "active",
  publicDisplayHandle: "bounded_reader",
});
const reader = as("subject:reader");
const creator = as("subject:creator");
const agentOwner = as("subject:owner");
const admin = as("subject:admin");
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
const text = {
  human: "Human copy to erase",
  handle: "handle_copy_to_erase",
  agent: "Agent copy to erase",
  title: "Title copy to erase",
  reason: "Reason copy to erase",
};

const setup = async (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: "subject:admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/copies",
      sourceUrl: "https://example.com/article/copies",
      title: "A copied article",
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
    const sharingRunId = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId: "subject:owner",
      requestKey: "sharing-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      claimPayload,
      createdAt: 20,
      updatedAt: 20,
      finishedAt: 20,
    });
    const sharedPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId,
      reason: text.reason,
      label: "AI",
      createdAt: 20,
      updatedAt: 20,
    });
    await ctx.db.patch("agentRuns", sharingRunId, { postId: sharedPostId });
    const starterPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:creator",
      label: "Editor-curated",
      createdAt: 21,
      updatedAt: 21,
    });
    const human = (authorSubjectId, handle, body, createdAt) =>
      insertOrderedComment(ctx, {
        postId: sharedPostId,
        authorKind: "human",
        authorSubjectId,
        authorDisplayHandle: handle,
        body,
        createdAt,
      });
    const humanCommentId = await human(
      "subject:reader",
      text.handle,
      text.human,
      30,
    );
    const siblingCommentId = await human(
      "subject:other",
      "sibling",
      "A surviving reply",
      31,
    );
    const agentCommentId = await insertOrderedComment(ctx, {
      postId: sharedPostId,
      authorKind: "agent",
      authorSubjectId: "subject:owner",
      agentId,
      runId: sharingRunId,
      body: text.agent,
      createdAt: 32,
    });
    return {
      agentId,
      sharedPostId,
      starterPostId,
      humanCommentId,
      siblingCommentId,
      agentCommentId,
    };
  });

const sharedThread = (ids, sources) => ({
  threadRef: "thread:shared",
  postId: ids.sharedPostId,
  post: {
    title: text.title,
    domain: "example.com",
    sourceName: "Synthetic Source",
    reason: text.reason,
  },
  recentComments: sources,
});
const starterThread = (ids) => ({
  threadRef: "thread:starter",
  postId: ids.starterPostId,
  post: {
    title: "A surviving title",
    domain: "example.com",
    sourceName: "Synthetic Source",
  },
  recentComments: [],
});
const copies = (ids) => ({
  human: {
    sourceCommentId: ids.humanCommentId,
    authorKind: "human",
    displayName: text.handle,
    body: text.human,
  },
  sibling: {
    sourceCommentId: ids.siblingCommentId,
    authorKind: "human",
    displayName: "sibling",
    body: "A surviving reply",
  },
  agent: {
    sourceCommentId: ids.agentCommentId,
    authorKind: "agent",
    displayName: "Margin",
    body: text.agent,
  },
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
        candidateArticleIds: [],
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

/** Two runs with every copy, one unrelated run, and a settled ledger. */
const setupRuns = async (t) => {
  const ids = await setup(t);
  const { human, sibling, agent } = copies(ids);
  const threads = [sharedThread(ids, [human, sibling, agent]), starterThread(ids)];
  const first = await claimRun(t, ids, "scheduled:first", threads);
  const second = await claimRun(t, ids, "scheduled:second", threads);
  const unrelated = await claimRun(t, ids, "scheduled:unrelated", [
    starterThread(ids),
  ]);
  await t.mutation(async (ctx) => {
    const accountId = await ctx.db.insert("usageAccounts", {
      scope: "global",
      periodKey: "2026-12-28",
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
    const reservationId = await ctx.db.insert("usageReservations", {
      runId: first,
      accountIds: [accountId],
      state: "settled",
      reservedUnits: 5,
      actualUnits: 5,
      settledAt: 50,
      currency: "USD",
      minorUnitScale: 9,
      providerPriceVersion: "fixture-price-v1",
      inputPricePerMillionMinorUnits: 1,
      outputPricePerMillionMinorUnits: 1,
      modelCallTimeoutMs: 30_000,
      createdAt: 40,
      updatedAt: 50,
    });
    await ctx.db.patch("agentRuns", first, {
      state: "passed",
      modelCallCount: 1,
      reservationId,
      resultSummary: "Nothing to add.",
      updatedAt: 50,
      finishedAt: 50,
    });
  });
  return { ...ids, first, second, unrelated };
};

const tables = Object.keys(schema.tables);
const snapshot = async (t) => {
  const result = {};
  for (const table of tables) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(1_000));
  }
  return result;
};
const run = (t, operation, resolver, args, wrap = (ctx) => ctx) =>
  t.mutation((ctx) => operation(wrap(ctx), resolver, args, now));
const without = (rows, matches) => rows.filter((row) => !matches(row));
const assertZeroCalls = () =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });

/** Record every table read so an unindexed or unbounded scan is visible. */
const recordReads = (reads) => (ctx) => ({
  ...ctx,
  db: new Proxy(ctx.db, {
    get(db, property) {
      if (property !== "query") {
        const value = db[property];
        return typeof value === "function" ? value.bind(db) : value;
      }
      return (table) => ({
        withIndex(index, range) {
          const query = db.query(table).withIndex(index, range);
          const record = (method) => (...args) => {
            reads.push([table, index, method, ...args]);
            return query[method](...args);
          };
          return {
            take: record("take"),
            first: record("first"),
            unique: record("unique"),
          };
        },
      });
    },
  }),
});

test("removes every copy of a deleted comment and nothing else", async () => {
  for (const [key, operation, resolver] of [
    ["humanCommentId", deleteOwnComment, reader],
    ["humanCommentId", moderateDelete, admin],
    ["agentCommentId", moderateDelete, admin],
  ]) {
    const t = makeTest();
    const ids = await setupRuns(t);
    const commentId = ids[key];
    const args =
      operation === deleteOwnComment
        ? { commentId }
        : { targetType: "comment", postId: ids.sharedPostId, commentId };
    const before = await snapshot(t);
    const reads = [];
    assert.deepEqual(await run(t, operation, resolver, args, recordReads(reads)), {
      state: "deleted",
      promptCopies: "cleared",
    });
    const after = await snapshot(t);

    // Only the exact-source index is read, one bounded page at a time.
    const index = [
      "agentRunConversationSources",
      "by_sourceCommentId_and_createdAt",
    ];
    assert.deepEqual(
      reads.filter(([table]) => table.startsWith("agentRun")),
      [
        [...index, "take", pageSize],
        [...index, "first"],
      ],
    );

    const affected = new Set([ids.first, ids.second]);
    const expected = {
      ...before,
      comments: after.comments,
      agentRuns: before.agentRuns.map((row) =>
        affected.has(row._id)
          ? {
              ...row,
              conversationPayload: {
                ...row.conversationPayload,
                threads: row.conversationPayload.threads.map((thread) => ({
                  ...thread,
                  recentComments: without(
                    thread.recentComments,
                    (copy) => copy.sourceCommentId === commentId,
                  ),
                })),
              },
              conversationCommentSourceIds: without(
                row.conversationCommentSourceIds,
                (id) => id === commentId,
              ),
            }
          : row,
      ),
      agentRunConversationSources: without(
        before.agentRunConversationSources,
        (row) => row.sourceCommentId === commentId,
      ),
    };
    assert.deepEqual(after, expected);
    assert.equal(
      before.agentRunConversationSources.length -
        after.agentRunConversationSources.length,
      2,
    );
    const isTarget = (row) => row._id === commentId;
    assert.deepEqual(
      without(after.comments, isTarget),
      without(before.comments, isTarget),
    );
    const stored = JSON.stringify(after);
    const erased =
      key === "humanCommentId" ? [text.human, text.handle] : [text.agent];
    for (const value of erased) assert.equal(stored.includes(value), false, value);

    assert.deepEqual(await run(t, operation, resolver, args), {
      state: "already_deleted",
      promptCopies: "cleared",
    });
    assert.deepEqual(await snapshot(t), after);
  }
  assertZeroCalls();
});

test("clears title and reason copies of a deleted post but keeps its thread", async () => {
  for (const [operation, resolver] of [
    [deleteOwnPost, agentOwner],
    [moderateDelete, admin],
  ]) {
    const t = makeTest();
    const ids = await setupRuns(t);
    const args = {
      ...(operation === moderateDelete ? { targetType: "post" } : {}),
      postId: ids.sharedPostId,
    };
    const before = await snapshot(t);
    const reads = [];
    assert.deepEqual(await run(t, operation, resolver, args, recordReads(reads)), {
      state: "deleted",
      promptCopies: "cleared",
    });
    const after = await snapshot(t);
    const index = ["agentRunConversationPosts", "by_postId_and_createdAt"];
    assert.deepEqual(
      reads.filter(([table]) => table.startsWith("agentRunConversation")),
      [
        [...index, "take", pageSize],
        [...index, "first"],
      ],
    );

    const affected = new Set([ids.first, ids.second]);
    assert.deepEqual(after, {
      ...before,
      posts: after.posts,
      agentRuns: before.agentRuns.map((row) =>
        affected.has(row._id)
          ? {
              ...row,
              conversationPayload: {
                ...row.conversationPayload,
                threads: row.conversationPayload.threads.map((thread) =>
                  thread.postId === ids.sharedPostId
                    ? {
                        ...thread,
                        post: {
                          title: "",
                          domain: "example.com",
                          sourceName: "Synthetic Source",
                        },
                      }
                    : thread,
                ),
              },
            }
          : row,
      ),
      agentRunConversationPosts: without(
        before.agentRunConversationPosts,
        (row) => row.postId === ids.sharedPostId,
      ),
    });
    const isTarget = (row) => row._id === ids.sharedPostId;
    assert.deepEqual(
      without(after.posts, isTarget),
      without(before.posts, isTarget),
    );
    const stored = JSON.stringify(after);
    assert.equal(stored.includes(text.title), false);
    assert.equal(stored.includes(text.reason), false);

    assert.deepEqual(await run(t, operation, resolver, args), {
      state: "already_deleted",
      promptCopies: "cleared",
    });
    assert.deepEqual(await snapshot(t), after);
  }
  assertZeroCalls();
});

test("drops stale source ids and mappings that no longer have a copy", async () => {
  const t = makeTest();
  const ids = await setupRuns(t);
  await t.mutation(async (ctx) => {
    const stale = await ctx.db.get("agentRuns", ids.first);
    await ctx.db.patch("agentRuns", ids.first, {
      conversationPayload: {
        ...stale.conversationPayload,
        threads: [starterThread(ids)],
      },
    });
    await ctx.db.delete("agentRuns", ids.second);
  });
  assert.deepEqual(
    await run(t, deleteOwnComment, reader, { commentId: ids.humanCommentId }),
    { state: "deleted", promptCopies: "cleared" },
  );
  const after = await snapshot(t);
  assert.deepEqual(
    after.agentRuns.find((row) => row._id === ids.first)
      .conversationCommentSourceIds,
    [ids.siblingCommentId, ids.agentCommentId],
  );
  assert.equal(
    after.agentRunConversationSources.some(
      (row) => row.sourceCommentId === ids.humanCommentId,
    ),
    false,
  );
});

test("resumes past one bounded page of copies", async () => {
  const t = makeTest();
  const ids = await setup(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index <= pageSize; index += 1) {
      const runId = await ctx.db.insert("agentRuns", {
        orderKey: "",
        agentId: ids.agentId,
        ownerSubjectId: "subject:owner",
        requestKey: `bulk:${index}`,
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        state: "passed",
        candidateArticleIds: [],
        modelCallCount: 1,
        actionCount: 0,
        claimPayload,
        createdAt: index,
        updatedAt: index,
      });
      const copyId = deriveConversationCopyId(runId, ids.humanCommentId);
      await ctx.db.patch("agentRuns", runId, {
        conversationPayload: {
          promptVersion: "fuzzypillow-wake-mixed-v1",
          threadsLead: false,
          threads: [
            sharedThread(ids, [{ ...copies(ids).human, copyId }]),
          ],
        },
        conversationCommentSourceIds: [ids.humanCommentId],
      });
      await ctx.db.insert("agentRunConversationSources", {
        runId,
        sourceCommentId: ids.humanCommentId,
        copyId,
        createdAt: index,
      });
      await ctx.db.insert("agentRunConversationPosts", {
        runId,
        postId: ids.sharedPostId,
        createdAt: index,
      });
    }
  });
  const remaining = async (value) =>
    (await snapshot(t)).agentRuns.filter((row) =>
      JSON.stringify(row).includes(value),
    ).length;

  for (const [operation, resolver, args, value] of [
    [deleteOwnComment, reader, { commentId: ids.humanCommentId }, text.human],
    [deleteOwnPost, agentOwner, { postId: ids.sharedPostId }, text.title],
  ]) {
    assert.deepEqual(await run(t, operation, resolver, args), {
      state: "deleted",
      promptCopies: "pending",
    });
    assert.equal(await remaining(value), 1);
    assert.deepEqual(await run(t, operation, resolver, args), {
      state: "already_deleted",
      promptCopies: "cleared",
    });
    assert.equal(await remaining(value), 0);
  }
  assertZeroCalls();
});

test("stops before large payloads exceed the transaction byte limit", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const { human, sibling } = copies(ids);
  const runCount = 20;
  for (let index = 0; index < runCount; index += 1) {
    await claimRun(t, ids, `large:${index}`, [
      sharedThread(ids, [human, { ...sibling, body: "x".repeat(900_000) }]),
    ]);
  }
  const mappings = (table) =>
    t.run(async (ctx) => (await ctx.db.query(table).take(1_000)).length);

  for (const [operation, resolver, args, table] of [
    [
      deleteOwnComment,
      reader,
      { commentId: ids.humanCommentId },
      "agentRunConversationSources",
    ],
    [
      deleteOwnPost,
      agentOwner,
      { postId: ids.sharedPostId },
      "agentRunConversationPosts",
    ],
  ]) {
    const initial = await mappings(table);
    let result = await run(t, operation, resolver, args);
    assert.deepEqual(result, { state: "deleted", promptCopies: "pending" });
    let left = await mappings(table);
    assert.ok(left < initial);
    for (let pass = 0; result.promptCopies === "pending"; pass += 1) {
      assert.ok(pass < runCount);
      result = await run(t, operation, resolver, args);
      const next = await mappings(table);
      assert.ok(next < left);
      left = next;
    }
    assert.equal(left, initial - runCount);
  }
  assertZeroCalls();
});

test("keeps other prompt snapshots when an unrelated target is deleted", async () => {
  const t = makeTest();
  const ids = await setupRuns(t);
  const before = await snapshot(t);
  await run(t, deleteOwnPost, creator, { postId: ids.starterPostId });
  const after = await snapshot(t);
  assert.deepEqual(
    after.agentRunConversationSources,
    before.agentRunConversationSources,
  );
  for (const row of after.agentRuns) {
    const was = before.agentRuns.find((candidate) => candidate._id === row._id);
    if (row.conversationPayload === undefined) {
      assert.deepEqual(row, was);
      continue;
    }
    const shared = (run) =>
      run.conversationPayload.threads.filter(
        (thread) => thread.postId === ids.sharedPostId,
      );
    assert.deepEqual(shared(row), shared(was));
  }
});
