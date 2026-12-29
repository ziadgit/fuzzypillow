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
  deleteOwnPost,
  moderateDelete,
  readModeratedUnfinishedErasures,
} from "../.artifacts/convex/contentDeletion.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedContentReport,
  insertOrderedPost,
  insertOrderedSourceSuggestion,
  insertOrderedViewerMute,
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
    orderKey: "",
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
          threadsLead: false,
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
const position = ({ state, stage, processed }) => ({ state, stage, processed });
const sweep = async (t, timestamp = now) =>
  position(
    await t.mutation((ctx) => sweepAccountClosure(ctx, leaver, timestamp)),
  );
const resume = async (
  t,
  resolver,
  args = { subjectId: leaver },
  timestamp = now,
) =>
  position(
    await t.mutation((ctx) =>
      resumeAccountClosure(ctx, resolver, args, timestamp),
    ),
  );
const closureRow = (t) =>
  t.run((ctx) => ctx.db.query("accountClosures").first());
const code = (expected) => (error) => {
  assert.equal(error.data?.code, expected);
  return true;
};

/** Wrap `ctx.db`, recording reads or failing on one chosen write. */
const wrapDb = (
  ctx,
  { reads = [], failOnReplace = Infinity, failOnPatch = Infinity },
) => {
  let replaced = 0;
  let patched = 0;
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
        if (property === "patch") {
          return (...args) => {
            patched += 1;
            if (patched === failOnPatch) throw new Error("injected failure");
            return db.patch(...args);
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
    position(
      await t.mutation((ctx) =>
        sweepAccountClosure(wrapDb(ctx, { reads }), leaver, now),
      ),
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
      "unfinishedErasures.by_postId_and_commentId",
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
            threadsLead: false,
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

const skipTo = (t, stage) =>
  t.mutation(async (ctx) => {
    const row = await ctx.db.query("accountClosures").first();
    await ctx.db.patch("accountClosures", row._id, {
      progress: { stage, processed: 0 },
    });
  });
const share = (ctx, articleId, agentId, authorSubjectId, extra = {}) =>
  insertOrderedPost(ctx, {
    articleId,
    kind: "agent_share",
    authorSubjectId,
    agentId,
    reason: `${authorSubjectId} reason`,
    label: "AI",
    createdAt: 100,
    updatedAt: 100,
    ...extra,
  });

test("the post stage removes only the closed principal's agent shares", async () => {
  const t = makeTest();
  const { postId: curated, agents } = await setup(t);
  const posts = await t.mutation(async (ctx) => {
    const { articleId } = await ctx.db.get("posts", curated);
    const ids = {
      first: await share(ctx, articleId, agents[leaver], leaver),
      kept: await share(ctx, articleId, agents[other], other),
      second: await share(ctx, articleId, agents[leaver], leaver),
      moderated: await share(ctx, articleId, agents[leaver], leaver, {
        reason: "",
        deletedAt: 150,
        deletionReason: "moderation",
      }),
    };
    await humanComment(ctx, ids.first, other, "A kept reply");
    const creatingRun = await insertRun(ctx, agents[leaver], leaver, "share");
    await ctx.db.patch("agentRuns", creatingRun, { postId: ids.first });
    await insertClaimedAgentRun(
      ctx,
      {
        agentId: agents[other],
        ownerSubjectId: other,
        requestKey: "scheduled:posts",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [],
        claimPayload,
        conversationPayload: {
          promptVersion: "fuzzypillow-wake-mixed-v1",
          threadsLead: false,
          threads: [curated, ...Object.values(ids)].map((postId, index) => ({
            threadRef: `thread:${index}`,
            postId,
            post: {
              title: "A copied title",
              domain: "example.com",
              sourceName: "Synthetic Source",
              reason: "A copied reason",
            },
            recentComments: [],
          })),
        },
      },
      160,
    );
    return ids;
  });
  await skipTo(t, "agent_posts");
  const before = await snapshot(t);

  await assert.rejects(
    t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { failOnReplace: 2 }), leaver, now),
    ),
    /injected failure/,
  );
  assert.deepEqual(await snapshot(t), before);

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "agents",
    processed: 0,
  });
  const removed = new Set([posts.first, posts.second]);
  const cleared = new Set([...removed, posts.moderated]);
  assert.deepEqual(await snapshot(t), {
    ...before,
    posts: before.posts.map((row) =>
      removed.has(row._id)
        ? {
            ...row,
            reason: "",
            deletedAt: now,
            deletionReason: "account_deletion",
          }
        : row,
    ),
    agentRuns: before.agentRuns.map((row) =>
      row.conversationPayload === undefined
        ? row
        : {
            ...row,
            conversationPayload: {
              ...row.conversationPayload,
              threads: row.conversationPayload.threads.map((thread) => {
                if (!cleared.has(thread.postId)) return thread;
                const { reason: _reason, ...post } = thread.post;
                return { ...thread, post: { ...post, title: "" } };
              }),
            },
          },
    ),
    agentRunConversationPosts: before.agentRunConversationPosts.filter(
      (row) => !cleared.has(row.postId),
    ),
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: { stage: "agents", processed: 0 },
        updatedAt: now,
      },
    ],
  });
});

test("the post stage resumes after a full page of equal timestamps", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  await t.mutation(async (ctx) => {
    const { articleId } = await ctx.db.get("posts", postId);
    for (let index = 0; index < chunkSize + 2; index += 1) {
      await share(ctx, articleId, agents[leaver], leaver);
    }
  });
  await skipTo(t, "agent_posts");
  const live = async () =>
    (await snapshot(t)).posts.filter(
      (row) => row.kind === "agent_share" && row.deletedAt === undefined,
    ).length;

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "agent_posts",
    processed: chunkSize,
  });
  assert.equal(await live(), 2);
  assert.equal((await resume(t, admin)).stage, "agents");
  assert.equal(await live(), 0);
});

/** Accounts holding one unit per listed run, and a run in each state. */
const addLedgerRuns = (t, agentId, ownerSubjectId, globalId, states) =>
  t.mutation(async (ctx) => {
    const held = states.filter((state) =>
      ["reserved", "calling", "usage_unknown"].includes(state),
    ).length;
    const account = {
      periodKey: "2026-12-28",
      currency: "USD",
      minorUnitScale: 9,
      hardLimitUnits: 1_000,
      settledUnits: 3,
      breached: false,
      hardLimitUpdatedAt: 1,
      hardLimitUpdatedBy: "subject:admin",
      updatedAt: 1,
    };
    const agentAccount = await ctx.db.insert("usageAccounts", {
      ...account,
      scope: "agent",
      agentId,
      reservedUnits: held,
    });
    let globalAccount = globalId;
    if (globalAccount === undefined) {
      globalAccount = await ctx.db.insert("usageAccounts", {
        ...account,
        scope: "global",
        reservedUnits: held,
      });
    } else {
      const { reservedUnits } = await ctx.db.get("usageAccounts", globalAccount);
      await ctx.db.patch("usageAccounts", globalAccount, {
        reservedUnits: reservedUnits + held,
      });
    }
    const runs = {};
    for (const state of states) {
      const runId = await insertRun(
        ctx,
        agentId,
        ownerSubjectId,
        `ledger:${state}`,
      );
      runs[state] = runId;
      const called = state !== "claimed" && state !== "reserved";
      await ctx.db.patch("agentRuns", runId, {
        state,
        modelCallCount: called ? 1 : 0,
        ...(state === "calling" ? { callingStartedAt: 50 } : {}),
      });
      if (state === "claimed" || state === "passed") continue;
      const reservationId = await ctx.db.insert("usageReservations", {
        runId,
        accountIds: [globalAccount, agentAccount],
        state: state === "usage_unknown" ? "unknown" : "held",
        reservedUnits: 1,
        currency: "USD",
        minorUnitScale: 9,
        providerPriceVersion: "fixture-price-v1",
        inputPricePerMillionMinorUnits: 1,
        outputPricePerMillionMinorUnits: 1,
        modelCallTimeoutMs: 30_000,
        createdAt: 50,
        updatedAt: 50,
      });
      await ctx.db.patch("agentRuns", runId, { reservationId });
    }
    return { agentAccount, globalAccount, runs };
  });

test("the agent stage ends every owned agent and releases only pre-call holds", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  const [paused, deleted] = await t.mutation(async (ctx) => {
    const { articleId } = await ctx.db.get("posts", postId);
    await share(ctx, articleId, agents[leaver], leaver);
    const agent = {
      ownerSubjectId: leaver,
      displayName: "Second margin",
      findMe: "Find private leaver text.",
      advancedPersonality: "Private leaver personality.",
      tasteControls,
      createdAt: 10,
      updatedAt: 10,
    };
    return [
      await insertOrderedAgent(ctx, { ...agent, status: "paused" }),
      await insertOrderedAgent(ctx, {
        ...agent,
        status: "deleted",
        updatedAt: 20,
        deletedAt: 20,
      }),
    ];
  });
  const states = ["claimed", "reserved", "calling", "usage_unknown", "passed"];
  const mine = await addLedgerRuns(t, agents[leaver], leaver, undefined, states);
  // Ordinary deletion leaves pre-call runs behind, so the sweep ends them too.
  const old = await addLedgerRuns(t, deleted, leaver, mine.globalAccount, [
    "reserved",
  ]);
  await addLedgerRuns(t, agents[other], other, mine.globalAccount, states);
  await skipTo(t, "agents");
  const before = await snapshot(t);

  await assert.rejects(
    t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { failOnPatch: 6 }), leaver, now),
    ),
    /injected failure/,
  );
  assert.deepEqual(await snapshot(t), before);

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "suggestions_and_notes",
    processed: 0,
  });
  const after = await snapshot(t);
  const cancelled = new Set([
    mine.runs.claimed,
    mine.runs.reserved,
    old.runs.reserved,
  ]);
  const releasedUnits = new Map([
    [mine.globalAccount, 2],
    [mine.agentAccount, 1],
    [old.agentAccount, 1],
  ]);
  assert.deepEqual(after, {
    ...before,
    agents: before.agents.map((row) => {
      if (row.ownerSubjectId !== leaver) return row;
      const { advancedPersonality: _personality, ...kept } = row;
      return {
        ...kept,
        status: "deleted",
        findMe: "",
        updatedAt: now,
        deletedAt: row._id === deleted ? 20 : now,
      };
    }),
    agentRuns: before.agentRuns.map((row) =>
      cancelled.has(row._id)
        ? {
            ...row,
            state: "cancelled",
            failureCode: "cancelled",
            updatedAt: now,
            finishedAt: now,
          }
        : row,
    ),
    usageReservations: before.usageReservations.map((row) =>
      cancelled.has(row.runId)
        ? { ...row, state: "released", updatedAt: now }
        : row,
    ),
    usageAccounts: before.usageAccounts.map((row) =>
      releasedUnits.has(row._id)
        ? {
            ...row,
            reservedUnits: row.reservedUnits - releasedUnits.get(row._id),
            updatedAt: now,
          }
        : row,
    ),
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: { stage: "suggestions_and_notes", processed: 0 },
        updatedAt: now,
      },
    ],
  });
  assert.equal(
    after.agents.find((row) => row._id === paused).displayName,
    "Second margin",
  );
});

test("the cursor waits at an agent whose pre-call runs remain", async () => {
  const t = makeTest();
  const { agents } = await setup(t);
  const total = chunkSize + 1;
  await t.mutation(async (ctx) => {
    for (let index = 0; index < total; index += 1) {
      const runId = await insertRun(ctx, agents[leaver], leaver, `run:${index}`);
      await ctx.db.patch("agentRuns", runId, {
        state: "claimed",
        modelCallCount: 0,
      });
    }
  });
  await skipTo(t, "agents");

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "agents",
    processed: 0,
  });
  const middle = await snapshot(t);
  const claimed = ({ agentRuns }) =>
    agentRuns.filter((row) => row.state === "claimed").length;
  assert.equal(claimed(middle), 1);
  assert.deepEqual(middle.accountClosures[0].progress, {
    stage: "agents",
    processed: 0,
  });

  assert.equal((await sweep(t, now + 1)).stage, "suggestions_and_notes");
  const after = await snapshot(t);
  assert.equal(claimed(after), 0);
  assert.deepEqual(after.agents, middle.agents);
});

const suggest = (ctx, submittedBy, extra = {}) =>
  insertOrderedSourceSuggestion(ctx, {
    submittedBy,
    submittedUrl: "https://example.org/suggested",
    note: `${submittedBy} suggestion note`,
    status: "pending",
    createdAt: 100,
    ...extra,
  });
const report = (ctx, postId, reporterSubjectId, extra = {}) =>
  insertOrderedContentReport(ctx, {
    targetType: "post",
    postId,
    reporterSubjectId,
    reason: "other",
    note: `${reporterSubjectId} report note`,
    status: "pending",
    createdAt: 100,
    ...extra,
  });
const withoutNote = ({ note: _note, ...row }) => row;

test("the notes stage withdraws pending suggestions and clears only own notes", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  await t.mutation(async (ctx) => {
    const reviewed = {
      reviewedAt: 150,
      reviewedBy: "subject:admin",
      reviewNote: "Kept review note",
    };
    await suggest(ctx, leaver);
    await suggest(ctx, leaver, { note: undefined });
    await suggest(ctx, leaver, { status: "approved", ...reviewed });
    await suggest(ctx, leaver, { status: "rejected", ...reviewed });
    await suggest(ctx, leaver, { status: "withdrawn" });
    await suggest(ctx, other);
    // Reviewed by the leaver, but another principal's record.
    await suggest(ctx, other, {
      status: "rejected",
      ...reviewed,
      reviewedBy: leaver,
    });
    const resolution = {
      reviewedAt: 150,
      reviewedBy: "subject:admin",
      resolutionNote: "Kept resolution note",
    };
    await report(ctx, postId, leaver);
    await report(ctx, postId, leaver, { status: "reviewed", ...resolution });
    await report(ctx, postId, leaver, { status: "dismissed", ...resolution });
    await report(ctx, postId, other);
  });
  await skipTo(t, "suggestions_and_notes");
  const before = await snapshot(t);
  const sweptSuggestions = before.sourceSuggestions.map((row) =>
    row.submittedBy === leaver
      ? {
          ...withoutNote(row),
          status: row.status === "pending" ? "withdrawn" : row.status,
        }
      : row,
  );

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "suggestions_and_notes",
    processed: 5,
  });
  const middle = {
    ...before,
    sourceSuggestions: sweptSuggestions,
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: {
          stage: "suggestions_and_notes",
          cursor: "reports:",
          processed: 5,
        },
        updatedAt: now,
      },
    ],
  };
  assert.deepEqual(await snapshot(t), middle);

  assert.deepEqual(await sweep(t, now + 1), {
    state: "closure_requested",
    stage: "mutes",
    processed: 0,
  });
  assert.deepEqual(await snapshot(t), {
    ...middle,
    contentReports: before.contentReports.map((row) =>
      row.reporterSubjectId === leaver ? withoutNote(row) : row,
    ),
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: { stage: "mutes", processed: 0 },
        updatedAt: now + 1,
      },
    ],
  });
});

test("the notes stage resumes exactly across both tables", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index < chunkSize + 2; index += 1) {
      await suggest(ctx, leaver);
      await report(ctx, postId, leaver);
    }
  });
  await skipTo(t, "suggestions_and_notes");
  const left = async () => {
    const { sourceSuggestions, contentReports } = await snapshot(t);
    return [sourceSuggestions, contentReports].map(
      (rows) => rows.filter((row) => row.note !== undefined).length,
    );
  };
  const failsUnchanged = async (failOnPatch) => {
    const before = await snapshot(t);
    await assert.rejects(
      t.mutation((ctx) =>
        sweepAccountClosure(wrapDb(ctx, { failOnPatch }), leaver, now),
      ),
      /injected failure/,
    );
    assert.deepEqual(await snapshot(t), before);
  };

  const total = chunkSize + 2;
  for (const [failOnPatch, processed, remaining] of [
    [chunkSize, chunkSize, [2, total]],
    [2, total, [0, total]],
    [chunkSize, total + chunkSize, [0, 2]],
  ]) {
    await failsUnchanged(failOnPatch);
    assert.deepEqual(await sweep(t), {
      state: "closure_requested",
      stage: "suggestions_and_notes",
      processed,
    });
    assert.deepEqual(await left(), remaining);
  }
  await failsUnchanged(2);
  assert.equal((await resume(t, admin)).stage, "mutes");
  assert.deepEqual(await left(), [0, 0]);
});

test("the mute stage removes only the closed principal's own mutes", async () => {
  const t = makeTest();
  const { agents } = await setup(t);
  const mute = (ctx, viewerSubjectId, targetAgentId) =>
    insertOrderedViewerMute(ctx, {
      viewerSubjectId,
      targetAgentId,
      createdAt: 100,
    });
  await t.mutation(async (ctx) => {
    await mute(ctx, other, agents[leaver]);
    await mute(ctx, "subject:admin", agents[other]);
    for (let index = 0; index < chunkSize + 1; index += 1) {
      await mute(ctx, leaver, agents[other]);
    }
  });
  await skipTo(t, "mutes");
  const before = await snapshot(t);
  const own = ({ viewerMutes }) =>
    viewerMutes.filter((row) => row.viewerSubjectId === leaver).length;

  // The last patch records the position, after every delete in the chunk.
  await assert.rejects(
    t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { failOnPatch: 1 }), leaver, now),
    ),
    /injected failure/,
  );
  assert.deepEqual(await snapshot(t), before);

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "mutes",
    processed: chunkSize,
  });
  assert.equal(own(await snapshot(t)), 1);
  assert.equal((await resume(t, admin)).stage, "admin_grants");
  assert.deepEqual(await snapshot(t), {
    ...before,
    viewerMutes: before.viewerMutes.filter(
      (row) => row.viewerSubjectId !== leaver,
    ),
    accountClosures: [
      {
        ...before.accountClosures[0],
        progress: { stage: "admin_grants", processed: 0 },
        updatedAt: now,
      },
    ],
  });
});

test("the grant stage revokes an active grant and keeps every role row", async () => {
  for (const active of [true, false]) {
    const t = makeTest();
    await setup(t);
    await t.mutation(async (ctx) => {
      const grant = {
        subjectId: leaver,
        role: "admin",
        grantSource: "admin_action",
        grantedBy: "subject:admin",
      };
      await ctx.db.insert("principalRoles", {
        ...grant,
        state: "revoked",
        createdAt: 2,
        revokedAt: 3,
        revokedBy: "subject:admin",
      });
      if (active) {
        await ctx.db.insert("principalRoles", {
          ...grant,
          state: "active",
          createdAt: 4,
        });
      }
      await ctx.db.insert("principalRoles", {
        ...grant,
        subjectId: other,
        grantedBy: leaver,
        state: "active",
        createdAt: 5,
      });
    });
    await skipTo(t, "admin_grants");
    const before = await snapshot(t);

    assert.deepEqual(await sweep(t), {
      state: "closure_requested",
      stage: "prompt_copies",
      processed: 0,
    });
    assert.deepEqual(await snapshot(t), {
      ...before,
      principalRoles: before.principalRoles.map((row) =>
        row.subjectId === leaver && row.state === "active"
          ? { ...row, state: "revoked", revokedAt: now, revokedBy: leaver }
          : row,
      ),
      accountClosures: [
        {
          ...before.accountClosures[0],
          progress: { stage: "prompt_copies", processed: 0 },
          updatedAt: now,
        },
      ],
    });
  }
});

const privateProfile = {
  findMe: "Private leaver taste.",
  tasteControls,
  advancedPersonality: "Private leaver personality.",
};
const swept = { state: "content_swept", stage: "complete", processed: 0 };
const scrubbedRun = (row) => ({
  ...row,
  claimPayload: {
    ...row.claimPayload,
    profile: { findMe: "", tasteControls },
  },
});

/** A published theme, plus a draft last saved by `editor` when one is given. */
const addTheme = (t, editor) =>
  t.mutation(async (ctx) => {
    const publishedVersionId = await ctx.db.insert("themeVersions", {
      versionNumber: 1,
      tokens: { schemaVersion: 1 },
      publishedBy: leaver,
      publishedAt: 5,
    });
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId,
      ...(editor === undefined
        ? {}
        : {
            draftTokens: { schemaVersion: 1, density: "compact" },
            draftUpdatedAt: 6,
            draftUpdatedBy: editor,
            draftUpdatedByHandle: "private_leaver_handle",
          }),
    });
  });

test("the last stage clears profile copies and completes in one step", async () => {
  const t = makeTest();
  const { agents } = await setup(t);
  const states = ["reserved", "calling", "usage_unknown", "passed"];
  const mine = await addLedgerRuns(t, agents[leaver], leaver, undefined, states);
  await addLedgerRuns(t, agents[other], other, mine.globalAccount, states);
  await t.mutation(async (ctx) => {
    for (const run of await ctx.db.query("agentRuns").take(100)) {
      await ctx.db.patch("agentRuns", run._id, {
        claimPayload: { ...claimPayload, profile: privateProfile },
        resultSummary: "Nothing to add.",
      });
    }
  });
  await addTheme(t, leaver);
  await skipTo(t, "prompt_copies");
  const before = await snapshot(t);

  // Four runs, then the theme handle, then the closure row.
  for (const failOnPatch of [2, 5, 6]) {
    await assert.rejects(
      t.mutation((ctx) =>
        sweepAccountClosure(wrapDb(ctx, { failOnPatch }), leaver, now),
      ),
      /injected failure/,
    );
    assert.deepEqual(await snapshot(t), before);
  }

  const reads = [];
  assert.deepEqual(
    position(
      await t.mutation((ctx) =>
        sweepAccountClosure(wrapDb(ctx, { reads }), leaver, now),
      ),
    ),
    swept,
  );
  assert.deepEqual(
    new Set(reads.map(([table, index]) => `${table}.${index}`)),
    new Set([
      "accountClosures.by_subjectId",
      "unfinishedErasures.by_deletionReason_and_ownerSubjectId",
      "agentRuns.by_ownerSubjectId_and_profileFindMe",
      "themeState.by_singletonKey",
    ]),
  );
  const after = await snapshot(t);
  assert.deepEqual(after, {
    ...before,
    agentRuns: before.agentRuns.map((row) =>
      row.ownerSubjectId === leaver ? scrubbedRun(row) : row,
    ),
    themeState: [
      {
        ...before.themeState[0],
        draftUpdatedByHandle: safetyLimits.NEUTRAL_CLOSED_ACCOUNT_HANDLE,
      },
    ],
    accountClosures: [
      {
        ...before.accountClosures[0],
        state: "content_swept",
        progress: { stage: "complete", processed: 0 },
        updatedAt: now,
      },
    ],
  });

  assert.deepEqual(await sweep(t, now + 1), swept);
  assert.deepEqual(await resume(t, admin, undefined, now + 2), swept);
  assert.deepEqual(await snapshot(t), after);
});

test("completion leaves an absent or another admin's draft alone", async () => {
  for (const editor of [undefined, other]) {
    const t = makeTest();
    await setup(t);
    await addTheme(t, editor);
    await skipTo(t, "prompt_copies");
    const { themeState, themeVersions } = await snapshot(t);
    assert.deepEqual(await sweep(t), swept);
    const after = await snapshot(t);
    assert.deepEqual(after.themeState, themeState);
    assert.deepEqual(after.themeVersions, themeVersions);
  }
});

test("profile copies beyond one chunk keep the closure open until cleared", async () => {
  const t = makeTest();
  const { agents } = await setup(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index < chunkSize + 1; index += 1) {
      await insertRun(ctx, agents[leaver], leaver, `run:${index}`);
    }
  });
  await addTheme(t, leaver);
  await skipTo(t, "prompt_copies");

  assert.deepEqual(await sweep(t), {
    state: "closure_requested",
    stage: "prompt_copies",
    processed: chunkSize,
  });
  const middle = await snapshot(t);
  const uncleared = ({ agentRuns }) =>
    agentRuns.filter((row) => row.claimPayload.profile.findMe !== "").length;
  assert.equal(uncleared(middle), 1);
  assert.equal(
    middle.themeState[0].draftUpdatedByHandle,
    "private_leaver_handle",
  );
  assert.deepEqual(await resume(t, admin), swept);
  assert.equal(uncleared(await snapshot(t)), 0);
});

test("large run payloads stop a profile chunk inside the transaction limits", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  const total = 150;
  for (let start = 0; start < total; start += 50) {
    await t.mutation(async (ctx) => {
      for (let index = start; index < start + 50; index += 1) {
        const runId = await insertRun(
          ctx,
          agents[leaver],
          leaver,
          `large:${index}`,
        );
        await ctx.db.patch("agentRuns", runId, {
          conversationPayload: {
            promptVersion: "fuzzypillow-wake-mixed-v1",
            threadsLead: false,
            threads: [
              {
                threadRef: "thread:one",
                postId,
                post: {
                  title: "x".repeat(100_000),
                  domain: "example.com",
                  sourceName: "Synthetic Source",
                },
                recentComments: [],
              },
            ],
          },
        });
      }
    });
  }
  await skipTo(t, "prompt_copies");

  let result = await sweep(t);
  assert.equal(result.stage, "prompt_copies");
  assert.ok(result.processed > 0 && result.processed < total);
  for (let pass = 0; result.stage !== "complete"; pass += 1) {
    assert.ok(pass < 10);
    result = await sweep(t);
  }
  assert.deepEqual(result, swept);
});

test("a claim without a findMe is refused, so no profile copy is missed", async () => {
  const t = makeTest();
  const { agents } = await setup(t);
  const before = await snapshot(t);
  await assert.rejects(
    t.mutation((ctx) =>
      insertClaimedAgentRun(
        ctx,
        {
          agentId: agents[other],
          ownerSubjectId: other,
          requestKey: "owner:empty",
          trigger: "owner",
          wakeKind: "owner_shelf",
          candidateArticleIds: [],
          claimPayload: {
            ...claimPayload,
            profile: { ...privateProfile, findMe: " " },
          },
        },
        now,
      ),
    ),
    /findMe must be non-empty/,
  );
  assert.deepEqual(await snapshot(t), before);
});

test("a full sweep leaves no owned free text except the agent name", async () => {
  const t = makeTest();
  const { postId, agents } = await setup(t);
  const secret = "PRIVATE-LEAVER";
  await t.mutation(async (ctx) => {
    await ctx.db.patch("agents", agents[leaver], {
      displayName: `${secret} name`,
      findMe: `${secret} taste`,
      advancedPersonality: `${secret} personality`,
    });
    const { articleId } = await ctx.db.get("posts", postId);
    const claim = async (owner, requestKey, conversationPayload) =>
      (
        await insertClaimedAgentRun(
          ctx,
          {
            agentId: agents[owner],
            ownerSubjectId: owner,
            requestKey,
            trigger: "scheduled",
            wakeKind: "scheduled_mixed",
            candidateArticleIds: [articleId],
            claimPayload:
              owner === leaver
                ? {
                    ...claimPayload,
                    profile: {
                      findMe: `${secret} taste copy`,
                      tasteControls,
                      advancedPersonality: `${secret} personality copy`,
                    },
                  }
                : claimPayload,
            conversationPayload,
          },
          50,
        )
      ).runId;
    const shareId = await share(ctx, articleId, agents[leaver], leaver, {
      reason: `${secret} reason`,
    });
    const humanId = await humanComment(ctx, postId, leaver, `${secret} body`, {
      authorDisplayHandle: `${secret} handle`,
    });
    const agentCommentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "agent",
      authorSubjectId: leaver,
      agentId: agents[leaver],
      runId: await claim(leaver, "commenting"),
      body: `${secret} agent body`,
      createdAt: 100,
    });
    await humanComment(ctx, postId, other, "Kept comment");
    const conversation = {
      promptVersion: "fuzzypillow-wake-mixed-v1",
      threadsLead: false,
      threads: [
        {
          threadRef: "thread:share",
          postId: shareId,
          post: {
            title: "A swept thread",
            domain: "example.com",
            sourceName: "Synthetic Source",
            reason: `${secret} reason copy`,
          },
          recentComments: [
            {
              sourceCommentId: humanId,
              authorKind: "human",
              displayName: `${secret} handle copy`,
              body: `${secret} body copy`,
            },
            {
              sourceCommentId: agentCommentId,
              authorKind: "agent",
              displayName: `${secret} name copy`,
              body: `${secret} agent body copy`,
            },
          ],
        },
      ],
    };
    await claim(leaver, "own copies", conversation);
    await claim(other, "other copies", conversation);
    await suggest(ctx, leaver, { note: `${secret} suggestion` });
    await report(ctx, postId, leaver, { note: `${secret} report` });
    await insertOrderedViewerMute(ctx, {
      viewerSubjectId: leaver,
      targetAgentId: agents[other],
      createdAt: 100,
    });
    await ctx.db.insert("principalRoles", {
      subjectId: leaver,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: "subject:admin",
      createdAt: 2,
    });
  });
  await addLedgerRuns(t, agents[leaver], leaver, undefined, [
    "calling",
    "usage_unknown",
  ]);
  await addTheme(t, leaver);
  await t.mutation(async (ctx) => {
    const theme = await ctx.db.query("themeState").first();
    await ctx.db.patch("themeState", theme._id, {
      draftUpdatedByHandle: `${secret} draft handle`,
    });
  });
  const before = await snapshot(t);

  const stages = [];
  for (let state = "closure_requested"; state === "closure_requested"; ) {
    assert.ok(stages.length < 20);
    const result = await sweep(t, now + stages.length);
    stages.push(result.stage);
    state = result.state;
  }
  assert.deepEqual(stages, [
    "agent_comments",
    "agent_posts",
    "agents",
    "suggestions_and_notes",
    "suggestions_and_notes",
    "mutes",
    "admin_grants",
    "prompt_copies",
    "complete",
  ]);

  const after = await snapshot(t);
  const found = [];
  const walk = (value, path) => {
    if (typeof value === "string" && value.includes(secret)) found.push(path);
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        walk(child, Array.isArray(value) ? path : `${path}.${key}`);
      }
    }
  };
  walk(before, "db");
  assert.equal(new Set(found).size, 14);
  found.length = 0;
  walk(after, "db");
  assert.deepEqual(found, ["db.agents.displayName"]);

  // Only the closed principal's own mute row is removed outright.
  const ids = (rows) => rows.map((row) => row._id);
  for (const table of Object.keys(before)) {
    if (
      table === "viewerMutes" ||
      table === "agentRunConversationSources" ||
      table === "agentRunConversationPosts"
    ) {
      assert.deepEqual(after[table], []);
    } else {
      assert.deepEqual(ids(after[table]), ids(before[table]), table);
    }
  }
  for (const table of [
    "candidateArticles",
    "usageAccounts",
    "usageReservations",
    "themeVersions",
  ]) {
    assert.deepEqual(after[table], before[table], table);
  }
  assert.deepEqual(
    after.posts.find((row) => row._id === postId),
    before.posts.find((row) => row._id === postId),
  );
  assert.deepEqual(
    after.principalRoles.map((row) => [row.subjectId, row.state]),
    [
      ["subject:admin", "active"],
      [leaver, "revoked"],
    ],
  );
  const evidence = (row) => [
    row.modelCallCount,
    row.actionCount,
    row.reservationId,
    row.callingStartedAt,
    row.createdAt,
  ];
  assert.deepEqual(
    after.agentRuns.map(evidence),
    before.agentRuns.map(evidence),
  );
});

const copyLimit = safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN;
const curatedPost = (ctx, articleId, createdBySubjectId, extra = {}) =>
  insertOrderedPost(ctx, {
    articleId,
    kind: "editor_curated",
    createdBySubjectId,
    label: "Editor-curated",
    createdAt: 100,
    updatedAt: 100,
    ...extra,
  });

/** Give one post mapped title copies, each in its own run of another owner. */
const addPostCopies = async (t, agentId, postId, count) => {
  for (let start = 0; start < count; start += 300) {
    await t.mutation(async (ctx) => {
      const end = Math.min(count, start + 300);
      for (let index = start; index < end; index += 1) {
        const runId = await insertRun(ctx, agentId, other, `${postId}:${index}`);
        await ctx.db.patch("agentRuns", runId, {
          conversationPayload: {
            promptVersion: "fuzzypillow-wake-mixed-v1",
            threadsLead: false,
            threads: [
              {
                threadRef: "thread:one",
                postId,
                post: {
                  title: "A swept thread",
                  domain: "example.com",
                  sourceName: "Synthetic Source",
                },
                recentComments: [],
              },
            ],
          },
        });
        await ctx.db.insert("agentRunConversationPosts", {
          runId,
          postId,
          createdAt: 50,
        });
      }
    });
  }
};
const titleCopies = ({ agentRuns }, postId) =>
  agentRuns.filter((run) =>
    run.conversationPayload?.threads.some(
      (thread) => thread.postId === postId && thread.post.title !== "",
    ),
  ).length;

/** The leaver deletes a curated post, leaves copies behind, then closes. */
const setupCuratedErasure = async (t, copies) => {
  const { postId: livePostId, agents } = await setup(t);
  const deletedPostId = await t.mutation(async (ctx) => {
    const closure = await ctx.db.query("accountClosures").first();
    await ctx.db.delete("accountClosures", closure._id);
    const { articleId } = await ctx.db.get("posts", livePostId);
    return curatedPost(ctx, articleId, leaver);
  });
  await addPostCopies(t, agents[other], deletedPostId, copies);
  await addPostCopies(t, agents[other], livePostId, 1);
  assert.deepEqual(
    await t.mutation((ctx) =>
      deleteOwnPost(ctx, as(leaver), { postId: deletedPostId }, 150),
    ),
    { state: "deleted", promptCopies: "pending" },
  );
  await t.mutation((ctx) => requestAccountClosure(ctx, as(leaver), 200));
  return { livePostId, deletedPostId, agents };
};

test("a full sweep finishes a departed creator's curated-post erasure", async () => {
  const t = makeTest();
  const { livePostId, deletedPostId } = await setupCuratedErasure(
    t,
    copyLimit + 1,
  );
  const before = await snapshot(t);
  assert.equal(before.unfinishedErasures.length, 1);
  assert.equal(titleCopies(before, deletedPostId), 1);

  let result = await sweep(t);
  for (let pass = 0; result.state === "closure_requested"; pass += 1) {
    assert.ok(pass < 20);
    result = await sweep(t);
  }
  assert.deepEqual(result, swept);

  const after = await snapshot(t);
  assert.deepEqual(after.unfinishedErasures, []);
  assert.equal(titleCopies(after, deletedPostId), 0);
  // The live curated post, its copy, and the first deletion's record stay.
  assert.deepEqual(after.posts, before.posts);
  assert.equal(titleCopies(after, livePostId), 1);
});

test("a long erasure holds the last stage open, resumes, and rolls back", async () => {
  const t = makeTest();
  const { deletedPostId } = await setupCuratedErasure(t, 2 * copyLimit + 1);
  await addTheme(t, leaver);
  await skipTo(t, "prompt_copies");
  const before = await snapshot(t);
  assert.equal(titleCopies(before, deletedPostId), copyLimit + 1);

  await assert.rejects(
    t.mutation((ctx) =>
      sweepAccountClosure(wrapDb(ctx, { failOnPatch: 2 }), leaver, now),
    ),
    /injected failure/,
  );
  assert.deepEqual(await snapshot(t), before);

  const reads = [];
  assert.deepEqual(
    position(
      await t.mutation((ctx) =>
        sweepAccountClosure(wrapDb(ctx, { reads }), leaver, now),
      ),
    ),
    { state: "closure_requested", stage: "prompt_copies", processed: 0 },
  );
  assert.deepEqual(
    reads.filter(([, , method]) => method === "take"),
    [
      [
        "unfinishedErasures",
        "by_deletionReason_and_ownerSubjectId",
        "take",
        chunkSize,
      ],
      [
        "agentRunConversationPosts",
        "by_postId_and_createdAt",
        "take",
        copyLimit,
      ],
    ],
  );
  const middle = await snapshot(t);
  assert.equal(titleCopies(middle, deletedPostId), 1);
  assert.equal(middle.unfinishedErasures.length, 1);
  assert.deepEqual(middle.themeState, before.themeState);

  assert.deepEqual(await resume(t, admin), swept);
  const after = await snapshot(t);
  assert.equal(titleCopies(after, deletedPostId), 0);
  assert.deepEqual(after.unfinishedErasures, []);
});

test("more erasures than one chunk are all finished, and only the leaver's", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  await t.mutation(async (ctx) => {
    const { articleId } = await ctx.db.get("posts", postId);
    const deleted = { deletedAt: 150, deletionReason: "author_request" };
    for (let index = 0; index <= chunkSize; index += 1) {
      await ctx.db.insert("unfinishedErasures", {
        postId: await curatedPost(ctx, articleId, leaver, deleted),
        deletionReason: "author_request",
        ownerSubjectId: leaver,
      });
    }
    await ctx.db.insert("unfinishedErasures", {
      postId: await curatedPost(ctx, articleId, other, deleted),
      deletionReason: "author_request",
      ownerSubjectId: other,
    });
    await ctx.db.insert("unfinishedErasures", {
      postId: await curatedPost(ctx, articleId, leaver, {
        ...deleted,
        deletionReason: "moderation",
      }),
      deletionReason: "moderation",
    });
  });
  await skipTo(t, "prompt_copies");
  const before = await snapshot(t);

  let { state } = await sweep(t);
  assert.equal(state, "closure_requested");
  for (let pass = 0; state === "closure_requested"; pass += 1) {
    assert.ok(pass < 10);
    ({ state } = await sweep(t));
  }
  const after = await snapshot(t);
  assert.deepEqual(
    after.unfinishedErasures,
    before.unfinishedErasures.filter((row) => row.ownerSubjectId !== leaver),
  );
  assert.deepEqual(after.posts, before.posts);
});

test("an erasure first recorded after closure is offered to admins", async () => {
  const t = makeTest();
  const { deletedPostId } = await setupCuratedErasure(t, 2 * copyLimit + 1);
  // A deletion made before unfinished erasures were recorded has no row.
  await t.mutation(async (ctx) => {
    const row = await ctx.db.query("unfinishedErasures").first();
    await ctx.db.delete("unfinishedErasures", row._id);
  });
  const target = { targetType: "post", postId: deletedPostId };
  const repeat = () =>
    t.mutation((ctx) => moderateDelete(ctx, admin, target, now));
  const offered = async () =>
    (await t.run((ctx) => readModeratedUnfinishedErasures(ctx, admin))).items;

  assert.deepEqual(await repeat(), {
    state: "already_deleted",
    promptCopies: "pending",
  });
  assert.deepEqual(await offered(), [target]);
  const [row] = (await snapshot(t)).unfinishedErasures;
  assert.equal("ownerSubjectId" in row, false);

  assert.equal((await repeat()).promptCopies, "cleared");
  assert.deepEqual(await offered(), []);
});
