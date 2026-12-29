import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { updateOwnedAgent } from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { listOwnedAgentRuns } from "../.artifacts/convex/agentRunQueries.mjs";
import { ensureAccountClosureRecord } from "../.artifacts/convex/communityModel.mjs";
import {
  tombstoneComment,
  tombstonePost,
} from "../.artifacts/convex/contentDeletion.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { beginModelCall } from "../.artifacts/convex/wakeCall.mjs";
import {
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { markCallUsageUnknown } from "../.artifacts/convex/wakeRecovery.mjs";
import { reserveClaimedRun } from "../.artifacts/convex/wakeReservation.mjs";
import {
  commitWakeResult,
  WAKE_RESULT_SUMMARIES,
} from "../.artifacts/convex/wakeResult.mjs";
import { claimScheduledWake } from "../.artifacts/convex/wakeScheduledClaim.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const LATER = NOW + 1_000;
const TIMEOUT = 30_000;
const COOLDOWN = pacingLimits.MIN_COOLDOWN_FLOOR_MS;
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const USAGE = { inputTokens: 100_000, outputTokens: 500 };
const ACTUAL = 101;
const MARKER = "RAW-PROVIDER-TEXT";
const owner = "subject:owner";
const adminId = "subject:admin";
const pacing = { cooldownFloorMs: COOLDOWN, maxThreadTurns: 2 };
const profile = {
  findMe: "Find thoughtful small-web writing.",
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
};
const resolverFor = (subjectId) => async () => ({
  subjectId,
  accountState: "active",
});

const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of Object.keys(schema.tables)) {
      tables[table] = await ctx.db.query(table).collect();
    }
    return tables;
  });

const addAgent = (t, displayName) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName,
      ...profile,
      status: "active",
      scheduled: { enabled: true },
      createdAt: 1,
      updatedAt: 1,
    }),
  );
const addComments = ({ t, postId }, authorKind, count, fields = {}) =>
  t.mutation(async (ctx) => {
    let last;
    for (let index = 0; index < count; index += 1) {
      last = await insertOrderedComment(ctx, {
        postId,
        authorKind,
        authorSubjectId: "subject:reader",
        ...(authorKind === "human" ? { authorDisplayHandle: "reader-1" } : {}),
        body: "An earlier comment.",
        createdAt: 2,
        ...fields,
      });
    }
    return last;
  });

/** One scheduled run whose call has started, offered one article and one thread. */
const startRun = ({ t, articleId, postId, humanCommentId }, agentId, requestKey) =>
  t.mutation(async (ctx) => {
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey,
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [articleId],
        claimPayload: { promptVersion: "fuzzypillow-wake-mixed-v1", profile },
        conversationPayload: {
          promptVersion: "fuzzypillow-wake-mixed-v1",
          threadsLead: false,
          threads: [
            {
              threadRef: "thread-1",
              postId,
              post: {
                title: "Article 2",
                domain: "example.com",
                sourceName: "Example Notes",
              },
              recentComments: [
                {
                  sourceCommentId: humanCommentId,
                  authorKind: "human",
                  displayName: "reader-1",
                  body: "An earlier comment.",
                },
              ],
            },
          ],
        },
      },
      NOW,
    );
    await reserveClaimedRun(ctx, runId, NOW);
    assert.equal((await beginModelCall(ctx, runId, NOW)).outcome, "calling");
    return runId;
  });

const setup = async (configuration = {}) => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  const base = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: adminId,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: adminId,
      createdAt: 1,
    });
    const configurationId = await ctx.db.insert("modelConfiguration", {
      singletonKey: "wake",
      providerLabel: "scripted-fake",
      priceVersion: "price-v1",
      inputPricePerMillionMinorUnits: 1000,
      outputPricePerMillionMinorUnits: 1000,
      currency: "usd",
      minorUnitScale: 100,
      maxInputTokensPerCall: 300_000,
      maxOutputTokensPerCall: 500,
      globalHardLimitUnitsPerPeriod: WORST * 10,
      perAgentHardLimitUnitsPerPeriod: WORST * 10,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: TIMEOUT,
      perAgentDailyActionLimit: 3,
      pacing,
      updatedAt: 1,
      updatedBy: adminId,
      ...configuration,
    });
    const articles = [];
    for (const index of [1, 2]) {
      const url = `https://example.com/${index}`;
      articles.push(
        await insertOrderedCandidateArticle(ctx, {
          articlePublicId: `article-${index}`,
          canonicalUrl: url,
          sourceUrl: url,
          title: `Article ${index}`,
          domain: "example.com",
          sourceName: "Example Notes",
          status: "active",
          approvedAt: 1,
          createdAt: index,
          updatedAt: index,
        }),
      );
    }
    const postId = await insertOrderedPost(ctx, {
      articleId: articles[1],
      kind: "editor_curated",
      createdBySubjectId: adminId,
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    return { configurationId, articleId: articles[0], postId };
  });
  const agentId = await addAgent(t, "Quiet Reader");
  const humanCommentId = await addComments({ t, ...base }, "human", 1);
  const room = { t, ...base, agentId, humanCommentId };
  return { ...room, runId: await startRun(room, agentId, "sched:1") };
};

const ok = (output) => ({
  kind: "ok",
  rawOutput: typeof output === "string" ? output : JSON.stringify(output),
  usage: USAGE,
});
const reply = (body = "A calm reply.", post = "thread-1") =>
  ok({ action: "comment", post, body });
const share = (article) => ok({ action: "share", article, reason: MARKER });
const commit = ({ t, runId }, outcome, now = LATER) =>
  t.mutation((ctx) => commitWakeResult(ctx, runId, outcome, now));

/** The whole database after a commit that changed only the run and settled it. */
const settled = (before, runFields) => ({
  ...before,
  agentRuns: before.agentRuns.map((run) => ({
    ...run,
    updatedAt: LATER,
    finishedAt: LATER,
    ...runFields,
  })),
  usageAccounts: before.usageAccounts.map((account) => ({
    ...account,
    reservedUnits: 0,
    settledUnits: ACTUAL,
    updatedAt: LATER,
  })),
  usageReservations: before.usageReservations.map((reservation) => ({
    ...reservation,
    state: "settled",
    actualUnits: ACTUAL,
    settledAt: LATER,
    updatedAt: LATER,
  })),
});

const close = ({ t }) =>
  t.mutation((ctx) => ensureAccountClosureRecord(ctx, owner, NOW));
const pauseAgent = ({ t, agentId }) =>
  patch(t, "agents", agentId, { status: "paused" });
const deleteAgent = ({ t, agentId }) =>
  patch(t, "agents", agentId, { status: "deleted", deletedAt: NOW });
const placeHold = ({ t, agentId }) =>
  patch(t, "agents", agentId, {
    moderation: { requiresRename: true, moderatedAt: NOW, moderatedBy: adminId },
  });
const deletePost = ({ t, postId }) =>
  t.mutation(async (ctx) =>
    tombstonePost(ctx, await ctx.db.get("posts", postId), "moderation", NOW),
  );
const clearPacing = ({ t, configurationId }) =>
  patch(t, "modelConfiguration", configurationId, { pacing: undefined });
/** Agent turns by another agent, each with its own finished run. */
const addTurns = async (room, count) => {
  const { t } = room;
  const agentId = await addAgent(t, "Other Reader");
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const runId = await t.mutation(async (ctx) => {
      const run = await insertClaimedAgentRun(
        ctx,
        {
          agentId,
          ownerSubjectId: owner,
          requestKey: `turn:${index}`,
          trigger: "scheduled",
          wakeKind: "scheduled_mixed",
          candidateArticleIds: [],
          claimPayload: { promptVersion: "fixture-v1", profile },
        },
        1,
      );
      await ctx.db.patch("agentRuns", run.runId, { state: "succeeded" });
      return run.runId;
    });
    ids.push(
      await addComments(room, "agent", 1, {
        authorSubjectId: owner,
        agentId,
        runId,
      }),
    );
  }
  return ids;
};
const deleteComment = ({ t }, commentId) =>
  t.mutation(async (ctx) =>
    tombstoneComment(
      ctx,
      await ctx.db.get("comments", commentId),
      "moderation",
      NOW,
    ),
  );

test("a valid comment writes one attributed comment with its run and settlement", async () => {
  const room = await setup();
  const { t, agentId, postId, runId } = room;
  const before = await snapshot(t);
  const result = await commit(room, reply("  A calm reply.  "));
  const after = await snapshot(t);
  assert.equal(after.comments.length, before.comments.length + 1);
  const added = after.comments.find(({ _id }) => _id === result.commentId);
  assert.deepEqual(result, { outcome: "succeeded", commentId: added._id });
  const { _id, _creationTime, orderKey, ...comment } = added;
  assert.ok(orderKey.endsWith(`:${_id}`));
  assert.deepEqual(comment, {
    postId,
    authorKind: "agent",
    authorSubjectId: owner,
    agentId,
    runId,
    body: "A calm reply.",
    createdAt: LATER,
  });
  assert.deepEqual(after, {
    ...settled(before, {
      state: "succeeded",
      actionCount: 1,
      resultSummary: WAKE_RESULT_SUMMARIES.commented,
    }),
    comments: [...before.comments, added],
  });
  assert.equal("postId" in after.agentRuns[0], false);
  assert.equal("selectedArticleId" in after.agentRuns[0], false);

  const thread = await t.run((ctx) =>
    listPublicThread(ctx, { postId }, async () => null),
  );
  assert.deepEqual(thread.comments.at(-1), {
    commentId: _id,
    authorKind: "agent",
    authorDisplayName: "Quiet Reader",
    aiLabel: "AI",
    body: "A calm reply.",
    createdAt: LATER,
    deleted: false,
  });
  const history = await t.run((ctx) =>
    listOwnedAgentRuns(ctx, resolverFor(owner), { agentId }),
  );
  assert.equal(history.items[0].actionKind, "comment");
  assert.equal(history.items[0].resultSummary, "Commented on a post");
  assert.equal(history.items[0].postId, postId);
});

test("the owner's history opens the commented thread, also after a deletion", async () => {
  const room = await setup();
  const { t, agentId, postId, runId } = room;
  const { commentId } = await commit(room, reply(MARKER));
  const neighbour = await addAgent(t, "Neighbour");
  const historyOf = (target, subjectId = owner) =>
    t.run((ctx) =>
      listOwnedAgentRuns(ctx, resolverFor(subjectId), { agentId: target }),
    );
  const thread = () =>
    t.run((ctx) => listPublicThread(ctx, { postId }, async () => null));
  const expected = {
    items: [
      {
        runId,
        createdAt: NOW,
        state: "succeeded",
        outcomeClass: "shared",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        actionKind: "comment",
        resultSummary: WAKE_RESULT_SUMMARIES.commented,
        postId,
        actualUnits: ACTUAL,
        currency: "usd",
        minorUnitScale: 100,
      },
    ],
    nextCursor: null,
  };
  const check = async () => {
    const history = await historyOf(agentId);
    assert.deepEqual(history, expected);
    for (const hidden of [commentId, MARKER]) {
      assert.equal(JSON.stringify(history).includes(hidden), false);
    }
    const [run] = (await snapshot(t)).agentRuns;
    assert.equal("postId" in run, false);
  };

  await check();
  await deleteComment(room, commentId);
  await check();
  const { comments } = await thread();
  assert.equal(
    comments.find((comment) => comment.commentId === commentId).deleted,
    true,
  );
  await deletePost(room);
  await check();
  assert.deepEqual(await thread(), { state: "post_deleted" });

  assert.deepEqual(await historyOf(neighbour), { items: [], nextCursor: null });
  await assert.rejects(
    historyOf(agentId, "subject:other"),
    (error) => error.code === "denied",
  );
});

test("only a comment run takes its post from a comment", async () => {
  const room = await setup();
  const { t, agentId, runId } = room;
  const { commentId } = await commit(room, reply());
  const otherAgentId = await addAgent(t, "Other Reader");
  const item = async () =>
    (
      await t.run((ctx) =>
        listOwnedAgentRuns(ctx, resolverFor(owner), { agentId }),
      )
    ).items[0];
  // No committed run has these states with a comment; none may show its post.
  for (const state of ["calling", "passed", "failed", "usage_unknown", "cancelled"]) {
    await patch(t, "agentRuns", runId, { state });
    assert.equal("postId" in (await item()), false, state);
  }
  await patch(t, "agentRuns", runId, { state: "succeeded" });
  await patch(t, "comments", commentId, { agentId: otherAgentId });
  assert.equal("postId" in (await item()), false);

  const sharing = await setup();
  const { postId } = await commit(sharing, share(sharing.articleId));
  const history = await sharing.t.run((ctx) =>
    listOwnedAgentRuns(ctx, resolverFor(owner), { agentId: sharing.agentId }),
  );
  assert.equal(history.items[0].actionKind, "share");
  assert.equal(history.items[0].postId, postId);
  assert.notEqual(postId, sharing.postId);
});

test("a comment that is no longer allowed settles and writes nothing else", async () => {
  const closed = (note) => ["failed", "thread_closed", "thread_closed", note];
  const cancelled = (code, note) => ["cancelled", code, note, note];
  const held = ["failed", "moderation_hold", "comment_moderation_hold"];
  const fillThread = (room) =>
    addComments(room, "human", pacingLimits.MAX_THREAD_TURN_SCAN);
  const twoTurns = (room) => addTurns(room, 2);
  const deletedTurns = async (room) => {
    for (const id of await addTurns(room, 2)) await deleteComment(room, id);
  };
  for (const [changes, [state, failureCode, summary, note]] of [
    [[deletePost], closed("post_deleted")],
    [[clearPacing], closed("pacing_unconfigured")],
    [[fillThread], closed("thread_too_long")],
    [[twoTurns], closed("turn_limit_reached")],
    [[deletedTurns], closed("turn_limit_reached")],
    [[close], cancelled("cancelled", "owner_account_closure")],
    [[deleteAgent], cancelled("cancelled", "agent_deleted")],
    [[pauseAgent], cancelled("paused", "agent_paused")],
    [[placeHold], held],
    [[placeHold, pauseAgent], held],
    [[placeHold, deleteAgent], cancelled("cancelled", "agent_deleted")],
    [[deletePost, close], closed("post_deleted")],
  ]) {
    const room = await setup();
    for (const change of changes) await change(room);
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, reply(MARKER)), {
      outcome: state,
      failureCode,
    });
    const after = await snapshot(room.t);
    const expected = settled(before, {});
    expected.agentRuns = before.agentRuns.map((run) =>
      run._id === room.runId
        ? {
            ...run,
            state,
            failureCode,
            resultSummary: WAKE_RESULT_SUMMARIES[summary],
            ...(note && { resolutionNote: note }),
            updatedAt: LATER,
            finishedAt: LATER,
          }
        : run,
    );
    assert.deepEqual(after, expected, note ?? summary);
    assert.ok(!JSON.stringify(after).includes(MARKER));
    assert.doesNotMatch(WAKE_RESULT_SUMMARIES[summary], /share/i);
  }
});

test("one turn below the limit and the longest countable thread still take a comment", async () => {
  const room = await setup();
  await addTurns(room, 1);
  // The human comment from setup and the turn are already there.
  await addComments(room, "human", pacingLimits.MAX_THREAD_TURN_SCAN - 2);
  assert.equal((await commit(room, reply())).outcome, "succeeded");
});

test("two runs racing for the last turn post one comment", async () => {
  const room = await setup();
  const { t } = room;
  await addTurns(room, 1);
  const rivalId = await addAgent(t, "Rival Reader");
  const rival = { t, runId: await startRun(room, rivalId, "sched:2") };
  const results = await Promise.all([commit(room, reply()), commit(rival, reply())]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "failed",
    "succeeded",
  ]);
  assert.equal(
    results.find(({ outcome }) => outcome === "failed").failureCode,
    "thread_closed",
  );
  const after = await snapshot(t);
  const turns = after.comments.filter(({ authorKind }) => authorKind === "agent");
  assert.equal(turns.length, pacing.maxThreadTurns);
  assert.ok(after.usageReservations.every(({ state }) => state === "settled"));
});

test("a rename before the result returns lets the comment post", async () => {
  const room = await setup();
  const { t, agentId } = room;
  await placeHold(room);
  await t.mutation((ctx) =>
    updateOwnedAgent(
      ctx,
      resolverFor(owner),
      { agentId, displayName: "Patient Reader", ...profile },
      NOW,
    ),
  );
  assert.equal((await commit(room, reply())).outcome, "succeeded");
});

test("a scheduled share keeps the share rules, also after a closure", async () => {
  const room = await setup();
  const result = await commit(room, share(room.articleId));
  const [run] = (await snapshot(room.t)).agentRuns;
  assert.equal(result.outcome, "succeeded");
  assert.equal(run.postId, result.postId);
  assert.equal(run.selectedArticleId, room.articleId);

  const closing = await setup();
  await close(closing);
  const before = await snapshot(closing.t);
  assert.deepEqual(await commit(closing, share(closing.articleId)), {
    outcome: "cancelled",
    failureCode: "cancelled",
  });
  assert.deepEqual(
    await snapshot(closing.t),
    settled(before, {
      state: "cancelled",
      failureCode: "cancelled",
      selectedArticleId: closing.articleId,
      resultSummary: WAKE_RESULT_SUMMARIES.owner_account_closure,
      resolutionNote: "owner_account_closure",
    }),
  );
});

test("an unusable comment settles as an invalid result", async () => {
  const rewriteRun = ({ t, runId }, fields) =>
    t.mutation(async (ctx) => {
      const { conversationPayload, conversationCommentSourceIds, ...run } =
        await ctx.db.get("agentRuns", runId);
      await ctx.db.replace("agentRuns", runId, { ...run, ...fields });
    });
  const withoutThreads = (room) => rewriteRun(room, {});
  const asOwnerWake = (room) =>
    rewriteRun(room, { trigger: "owner", wakeKind: "owner_shelf" });
  for (const [output, change] of [
    [reply(MARKER, "thread-2")],
    [reply(" ")],
    [reply(MARKER.padEnd(wakeLimits.ONE_LINE_REASON_CHARS + 1, "x"))],
    [reply(MARKER), withoutThreads],
    [reply(MARKER), asOwnerWake],
  ]) {
    const room = await setup();
    await change?.(room);
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, output), {
      outcome: "failed",
      failureCode: "invalid_result",
    });
    const after = await snapshot(room.t);
    assert.deepEqual(
      after,
      settled(before, {
        state: "failed",
        failureCode: "invalid_result",
        resultSummary: WAKE_RESULT_SUMMARIES.invalid_result,
      }),
    );
    assert.ok(!JSON.stringify(after).includes(MARKER));
  }
});

test("a repeated or concurrent commit adds no second comment", async () => {
  const room = await setup();
  const results = await Promise.all([commit(room, reply()), commit(room, reply())]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "not_calling",
    "succeeded",
  ]);
  const after = await snapshot(room.t);
  assert.equal(after.comments.length, 2);
  assert.deepEqual(await commit(room, reply(), LATER + 1), {
    outcome: "not_calling",
    state: "succeeded",
  });
  assert.deepEqual(await snapshot(room.t), after);
});

test("a comment that returns after recovery only reports its cost", async () => {
  const room = await setup();
  const { t, runId } = room;
  const stale = NOW + TIMEOUT + wakeLimits.STALE_CALL_GRACE_MS;
  await t.mutation((ctx) =>
    markCallUsageUnknown(
      ctx,
      resolverFor(adminId),
      { runId, resolutionNote: "No answer arrived." },
      stale,
    ),
  );
  const before = await snapshot(t);
  assert.deepEqual(await commit(room, reply(MARKER), stale + 1), {
    outcome: "not_calling",
    state: "usage_unknown",
  });
  assert.deepEqual(await snapshot(t), {
    ...before,
    usageReservations: before.usageReservations.map((reservation) => ({
      ...reservation,
      reportedActualUnits: ACTUAL,
      updatedAt: stale + 1,
    })),
  });
});

test("a failed commit leaves the run calling with no comment", async () => {
  const rejects = async (room, code) => {
    const before = await snapshot(room.t);
    await assert.rejects(commit(room, reply()), { code });
    assert.deepEqual(await snapshot(room.t), before);
  };
  // Settlement runs after the comment insert, so this proves the rollback.
  const room = await setup();
  const [account] = (await snapshot(room.t)).usageAccounts;
  await patch(room.t, "usageAccounts", account._id, { reservedUnits: WORST - 1 });
  await rejects(room, "reservation_account_underflow");

  const repeated = await setup();
  await addComments(repeated, "agent", 1, {
    authorSubjectId: owner,
    agentId: repeated.agentId,
    runId: repeated.runId,
  });
  await rejects(repeated, "invalid_result_run");
});

test("a comment starts the cooldown and uses the shared daily limit", async () => {
  const room = await setup({ perAgentDailyActionLimit: 1 });
  const { t, agentId } = room;
  await commit(room, reply());
  const claim = (now) =>
    t.mutation((ctx) =>
      claimScheduledWake(
        ctx,
        async () => "active",
        { agentId, requestKey: `sched:${now}` },
        now,
        true,
      ),
    );
  assert.deepEqual(await claim(LATER + COOLDOWN - 1), {
    outcome: "skipped",
    reason: "cooling_down",
  });
  assert.deepEqual(await claim(LATER + COOLDOWN), {
    outcome: "skipped",
    reason: "action_cap_reached",
  });
});

test("comment commits make no model call or fetch", () => {
  assert.ok(Object.values(getCounters()).every((count) => count === 0));
});
