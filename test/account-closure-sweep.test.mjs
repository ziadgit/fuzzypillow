import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import {
  requestAccountClosure,
  resumeAccountClosure,
  sweepAccountClosure,
} from "../.artifacts/convex/accountClosure.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  deriveConversationCopyId,
  insertClaimedAgentRun,
} from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest({ schema, modules, transactionLimits: true });
const now = 1_000_000;
const chunkSize = safetyLimits.MAX_ACCOUNT_SWEEP_SCAN;
const leaver = "subject:leaver";
const other = "subject:other";
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
  publicDisplayHandle: "bounded_reader",
});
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

const humanComment = (ctx, postId, authorSubjectId, body, extra = {}) =>
  insertOrderedComment(ctx, {
    postId,
    authorKind: "human",
    authorSubjectId,
    authorDisplayHandle: "bounded_reader",
    body,
    createdAt: 100,
    ...extra,
  });

/** One post, an agent for each owner, and a requested closure for the leaver. */
const setup = (t) =>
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
      canonicalUrl: "https://example.com/article/sweep",
      sourceUrl: "https://example.com/article/sweep",
      title: "A swept thread",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: leaver,
      label: "Editor-curated",
      createdAt: 2,
      updatedAt: 2,
    });
    const agents = {};
    for (const ownerSubjectId of [leaver, other]) {
      agents[ownerSubjectId] = await insertOrderedAgent(ctx, {
        ownerSubjectId,
        displayName: "Margin",
        findMe: "Find careful small-web writing.",
        tasteControls,
        status: "active",
        createdAt: 10,
        updatedAt: 10,
      });
    }
    await requestAccountClosure(ctx, as(leaver), 200);
    return { postId, agents };
  });

const insertRun = (ctx, agentId, ownerSubjectId, requestKey) =>
  ctx.db.insert("agentRuns", {
    agentId,
    ownerSubjectId,
    requestKey,
    trigger: "scheduled",
    wakeKind: "scheduled_mixed",
    state: "passed",
    candidateArticleIds: [],
    modelCallCount: 1,
    actionCount: 0,
    claimPayload,
    createdAt: 50,
    updatedAt: 50,
  });

/** Comments by both principals, all copied into another owner's run. */
const setupComments = async (t) => {
  const ids = await setup(t);
  return t.mutation(async (ctx) => {
    const { postId, agents } = ids;
    const agentComment = async (owner, body) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "agent",
        authorSubjectId: owner,
        agentId: agents[owner],
        runId: await insertRun(ctx, agents[owner], owner, `comment:${body}`),
        body,
        createdAt: 100,
      });
    const comments = {
      humanA: await humanComment(ctx, postId, leaver, "leaver human one"),
      agentA: await agentComment(leaver, "leaver agent one"),
      keptHuman: await humanComment(ctx, postId, other, "kept human"),
      humanB: await humanComment(ctx, postId, leaver, "leaver human two"),
      keptAgent: await agentComment(other, "kept agent"),
      agentB: await agentComment(leaver, "leaver agent two"),
    };
    // Already moderated, but its prompt copy was never cleared.
    comments.moderated = await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: leaver,
      body: "",
      createdAt: 100,
      deletedAt: 150,
      deletionReason: "moderation",
    });
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId: agents[other],
        ownerSubjectId: other,
        requestKey: "scheduled:copies",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [],
        claimPayload,
        conversationPayload: {
          promptVersion: "fuzzypillow-wake-mixed-v1",
          threads: [
            {
              threadRef: "thread:one",
              postId,
              post: {
                title: "A swept thread",
                domain: "example.com",
                sourceName: "Synthetic Source",
              },
              recentComments: Object.entries(comments).map(
                ([key, sourceCommentId]) => ({
                  sourceCommentId,
                  authorKind: /agent/i.test(key) ? "agent" : "human",
                  displayName: "bounded_reader",
                  body: key.startsWith("kept") ? `kept copy` : `leaver copy`,
                }),
              ),
            },
          ],
        },
      },
      160,
    );
    return { ...ids, comments, copyRunId: runId };
  });
};

const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(5_000));
  }
  return result;
};
const sweep = (t, timestamp = now) =>
  t.mutation((ctx) => sweepAccountClosure(ctx, leaver, timestamp));
const resume = (t, resolver, args = { subjectId: leaver }, timestamp = now) =>
  t.mutation((ctx) => resumeAccountClosure(ctx, resolver, args, timestamp));
const closureRow = (t) =>
  t.run((ctx) => ctx.db.query("accountClosures").first());
const code = (expected) => (error) => {
  assert.equal(error.data?.code, expected);
  return true;
};

/** Wrap `ctx.db`, recording reads or failing on one chosen write. */
const wrapDb = (ctx, { reads = [], failOnReplace = Infinity }) => {
  let replaced = 0;
  return {
    ...ctx,
    db: new Proxy(ctx.db, {
      get(db, property) {
        if (property === "query") {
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
        }
        if (property === "replace") {
          return (...args) => {
            replaced += 1;
            if (replaced === failOnReplace) throw new Error("injected failure");
            return db.replace(...args);
          };
        }
        const value = db[property];
        return typeof value === "function" ? value.bind(db) : value;
      },
    }),
  };
};

afterEach(() =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  }),
);

test("the comment stages scrub only the closed principal, in order", async () => {
  const t = makeTest();
  const { comments, copyRunId } = await setupComments(t);
  const before = await snapshot(t);
  const reads = [];

  assert.deepEqual(
    await t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { reads }), leaver, now),
    ),
    { state: "closure_requested", stage: "agent_comments", processed: 0 },
  );
  const middle = await snapshot(t);
  assert.deepEqual(middle.accountClosures[0].progress, {
    stage: "agent_comments",
    processed: 0,
  });
  const isAgent = (row) => row.authorKind === "agent";
  assert.deepEqual(
    middle.comments.filter(isAgent),
    before.comments.filter(isAgent),
  );

  // Copies are reached only through the source-id mapping, never a run scan.
  assert.deepEqual(
    new Set(reads.map(([table, index]) => `${table}.${index}`)),
    new Set([
      "accountClosures.by_subjectId",
      "comments.by_authorSubjectId_and_authorKind_and_orderKey",
      "agentRunConversationSources.by_sourceCommentId_and_createdAt",
    ]),
  );
  assert.deepEqual(
    reads.filter(([table]) => table === "comments").map((read) => read.slice(2)),
    [["take", chunkSize]],
  );

  assert.deepEqual(await sweep(t, now + 1), {
    state: "closure_requested",
    stage: "agent_posts",
    processed: 0,
  });
  const after = await snapshot(t);

  const swept = new Map([
    [comments.humanA, now],
    [comments.humanB, now],
    [comments.agentA, now + 1],
    [comments.agentB, now + 1],
  ]);
  const cleared = new Set([...swept.keys(), comments.moderated]);
  const kept = [comments.keptHuman, comments.keptAgent];
  assert.deepEqual(after, {
    ...before,
    comments: before.comments.map((row) => {
      if (!swept.has(row._id)) return row;
      const { authorDisplayHandle: _handle, ...shell } = row;
      return {
        ...shell,
        body: "",
        deletedAt: swept.get(row._id),
        deletionReason: "account_deletion",
      };
    }),
    agentRuns: before.agentRuns.map((row) =>
      row._id === copyRunId
        ? {
            ...row,
            conversationPayload: {
              ...row.conversationPayload,
              threads: row.conversationPayload.threads.map((thread) => ({
                ...thread,
                recentComments: thread.recentComments.filter(
                  (copy) => !cleared.has(copy.sourceCommentId),
                ),
              })),
            },
            conversationCommentSourceIds: kept,
          }
        : row,
    ),
    agentRunConversationSources: before.agentRunConversationSources.filter(
      (row) => !cleared.has(row.sourceCommentId),
    ),
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: { stage: "agent_posts", processed: 0 },
        updatedAt: now + 1,
      },
    ],
  });
  assert.doesNotMatch(JSON.stringify(after.comments), /leaver (human|agent)/);
  assert.doesNotMatch(JSON.stringify(after.agentRuns), /leaver copy/);

  // The next stage has no runner yet, so another call must not pass it.
  assert.equal((await sweep(t, now + 2)).stage, "agent_posts");
  assert.deepEqual(await snapshot(t), after);
});

test("a failed chunk changes nothing and resumes across equal timestamps", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  const extra = 3;
  await t.mutation(async (ctx) => {
    for (let index = 0; index < chunkSize + extra; index += 1) {
      await humanComment(ctx, postId, leaver, `Comment ${index}`);
    }
  });
  const failing = (failOnReplace) =>
    t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { failOnReplace }), leaver, now),
    );
  const remaining = async () =>
    (await snapshot(t)).comments.filter((row) => row.body !== "");

  let before = await snapshot(t);
  await assert.rejects(failing(chunkSize), /injected failure/);
  assert.deepEqual(await snapshot(t), before);

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "human_comments",
    processed: chunkSize,
  });
  const { progress } = await closureRow(t);
  const left = await remaining();
  assert.equal(left.length, extra);
  assert.ok(left.every((row) => row.orderKey > progress.cursor));

  before = await snapshot(t);
  await assert.rejects(failing(2), /injected failure/);
  assert.deepEqual(await snapshot(t), before);

  assert.equal((await resume(t, admin)).stage, "agent_comments");
  assert.equal((await remaining()).length, 0);
  assert.deepEqual((await closureRow(t)).progress, {
    stage: "agent_comments",
    processed: 0,
  });
});

test("a full last page needs one more empty chunk to finish its stage", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index < chunkSize; index += 1) {
      await humanComment(ctx, postId, leaver, `Comment ${index}`);
    }
  });
  assert.equal((await sweep(t)).stage, "human_comments");
  assert.equal((await sweep(t)).stage, "agent_comments");
});

/** Give each listed comment its own runs, each holding one mapped copy. */
const addCopies = async (t, agentId, postId, commentIds, runsPerComment) => {
  const jobs = commentIds.flatMap((commentId) =>
    Array.from({ length: runsPerComment }, () => commentId),
  );
  for (let start = 0; start < jobs.length; start += 300) {
    await t.mutation(async (ctx) => {
      for (const [index, commentId] of jobs.slice(start, start + 300).entries()) {
        const runId = await insertRun(ctx, agentId, other, `bulk:${start + index}`);
        const copyId = deriveConversationCopyId(runId, commentId);
        await ctx.db.patch("agentRuns", runId, {
          conversationPayload: {
            promptVersion: "fuzzypillow-wake-mixed-v1",
            threads: [
              {
                threadRef: "thread:one",
                postId,
                post: {
                  title: "A swept thread",
                  domain: "example.com",
                  sourceName: "Synthetic Source",
                },
                recentComments: [
                  {
                    copyId,
                    sourceCommentId: commentId,
                    authorKind: "human",
                    displayName: "bounded_reader",
                    body: "leaver copy",
                  },
                ],
              },
            ],
          },
          conversationCommentSourceIds: [commentId],
        });
        await ctx.db.insert("agentRunConversationSources", {
          runId,
          sourceCommentId: commentId,
          copyId,
          createdAt: 50,
        });
      }
    });
  }
};
const copiesLeft = (t) =>
  t.run(
    async (ctx) =>
      (await ctx.db.query("agentRunConversationSources").take(5_000)).length,
  );

test("the cursor waits at a comment whose prompt copies are pending", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  const [first, second] = await t.mutation(async (ctx) => [
    await humanComment(ctx, postId, leaver, "First", { createdAt: 101 }),
    await humanComment(ctx, postId, leaver, "Second", { createdAt: 102 }),
  ]);
  await addCopies(
    t,
    agents[other],
    postId,
    [second],
    safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN + 1,
  );

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "human_comments",
    processed: 1,
  });
  const { comments, accountClosures } = await snapshot(t);
  const row = (id) => comments.find(({ _id }) => _id === id);
  assert.equal(accountClosures[0].progress.cursor, row(first).orderKey);
  assert.equal(row(second).deletedAt, now);
  assert.equal(await copiesLeft(t), 1);

  assert.equal((await sweep(t, now + 1)).stage, "agent_comments");
  assert.equal(await copiesLeft(t), 0);
  const settled = (await snapshot(t)).comments;
  assert.deepEqual(settled, comments);
});

test("a chunk with many copies stops inside the transaction limits", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  const commentIds = await t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 0; index < chunkSize - 1; index += 1) {
      ids.push(await humanComment(ctx, postId, leaver, `Comment ${index}`));
    }
    return ids;
  });
  await addCopies(t, agents[other], postId, commentIds, 3);

  let result = await sweep(t);
  assert.equal(result.stage, "human_comments");
  let { processed } = result;
  assert.ok(processed > 0 && processed < commentIds.length);
  for (let pass = 0; result.stage === "human_comments"; pass += 1) {
    assert.ok(pass < 10);
    result = await sweep(t);
    if (result.stage === "human_comments") {
      assert.ok(result.processed > processed);
      processed = result.processed;
    }
  }
  assert.equal(result.stage, "agent_comments");
  assert.equal(await copiesLeft(t), 0);
  assert.ok((await snapshot(t)).comments.every((row) => row.body === ""));
});

test("only an active admin resumes, and only a requested closure", async () => {
  const t = makeTest();
  await setupComments(t);
  const before = await snapshot(t);
  for (const [resolver, args, expected] of [
    [async () => null, undefined, "unauthenticated"],
    [as(leaver), undefined, "denied"],
    [as(other), undefined, "denied"],
    [as("subject:admin", "inactive"), undefined, "account_inactive"],
    [admin, { subjectId: other }, "target_not_available"],
    [admin, null, "closure_invalid"],
    [admin, {}, "closure_invalid"],
    [admin, { subjectId: "" }, "closure_invalid"],
    [admin, { subjectId: "x".repeat(257) }, "closure_invalid"],
    [admin, { subjectId: leaver, stage: "complete" }, "closure_invalid"],
  ]) {
    await assert.rejects(resume(t, resolver, args), code(expected));
  }
  await assert.rejects(sweep(t, -1), code("closure_invalid"));
  assert.deepEqual(await snapshot(t), before);

  assert.equal((await resume(t, admin)).stage, "agent_comments");
});

test("a completed closure is returned unchanged", async () => {
  for (const [state, identityClosure] of [
    ["content_swept", "pending"],
    ["closed", "completed"],
  ]) {
    const t = makeTest();
    await setupComments(t);
    await t.mutation(async (ctx) => {
      const row = await ctx.db.query("accountClosures").first();
      await ctx.db.patch("accountClosures", row._id, {
        state,
        identityClosure,
        progress: { stage: "complete", processed: 0 },
      });
    });
    const before = await snapshot(t);
    assert.deepEqual(await resume(t, admin), {
      state,
      stage: "complete",
      processed: 0,
    });
    assert.deepEqual(await snapshot(t), before);
  }
});
