import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { updateOwnedAgent } from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { ensureAccountClosureRecord } from "../.artifacts/convex/communityModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { beginModelCall } from "../.artifacts/convex/wakeCall.mjs";
import {
  insertClaimedAgentRun,
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { reserveClaimedRun } from "../.artifacts/convex/wakeReservation.mjs";
import {
  commitWakeResult,
  WAKE_RESULT_SUMMARIES,
} from "../.artifacts/convex/wakeResult.mjs";
import { markWakeUsageUnknown } from "../.artifacts/convex/wakeSettlement.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const LATER = NOW + 1_000;
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const USAGE = { inputTokens: 100_000, outputTokens: 500 };
const ACTUAL = 101;
const MARKER = "RAW-PROVIDER-TEXT";
const owner = "subject:owner";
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
const TABLES = [
  "candidateArticles",
  "agents",
  "agentRuns",
  "usageAccounts",
  "usageReservations",
  "posts",
  "comments",
  "accountClosures",
  "modelConfiguration",
  "modelControlState",
];

const setup = async () => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  const ids = await t.mutation(async (ctx) => {
    await ctx.db.insert("modelConfiguration", {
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
      modelCallTimeoutMs: 30_000,
      perAgentDailyActionLimit: 3,
      updatedAt: 1,
      updatedBy: "subject:admin",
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
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    // Only the first article is in the run's candidate snapshot.
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey: "wake",
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [articles[0]],
        claimPayload: { promptVersion: "fuzzypillow-wake-v1", profile },
      },
      NOW,
    );
    const { reservationId } = await reserveClaimedRun(ctx, runId, NOW);
    assert.equal((await beginModelCall(ctx, runId, NOW)).outcome, "calling");
    return { agentId, articleId: articles[0], otherId: articles[1], runId, reservationId };
  });
  return { t, ...ids };
};
const ok = (output, usage = USAGE) => ({
  kind: "ok",
  rawOutput: typeof output === "string" ? output : JSON.stringify(output),
  usage,
});
const share = (article, reason = "A calm note on tending a site.") =>
  ok({ action: "share", article, reason });
const pass = ok({ action: "pass" });
const commit = ({ t, runId }, outcome, now = LATER) =>
  t.mutation((ctx) => commitWakeResult(ctx, runId, outcome, now));
const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
const placeHold = ({ t, agentId }) =>
  patch(t, "agents", agentId, {
    moderation: {
      requiresRename: true,
      moderatedAt: NOW,
      moderatedBy: "subject:admin",
    },
  });
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of TABLES) tables[table] = await ctx.db.query(table).take(50);
    return tables;
  });

/** The whole database after a commit that changed only the run and ledger. */
const expected = (before, runFields, ledger) => ({
  ...before,
  agentRuns: [{ ...before.agentRuns[0], updatedAt: LATER, ...runFields }],
  usageAccounts: before.usageAccounts.map((account) => ({
    ...account,
    ...ledger.account,
  })),
  usageReservations: [
    { ...before.usageReservations[0], updatedAt: LATER, ...ledger.reservation },
  ],
});
const SETTLED = {
  account: { reservedUnits: 0, settledUnits: ACTUAL, updatedAt: LATER },
  reservation: { state: "settled", actualUnits: ACTUAL, settledAt: LATER },
};
const RELEASED = {
  account: { reservedUnits: 0, updatedAt: LATER },
  reservation: { state: "released" },
};
const HELD = { account: {}, reservation: { state: "unknown" } };

test("a valid share writes one labeled post with its run and settlement", async () => {
  const room = await setup();
  const { t, agentId, articleId } = room;
  const before = await snapshot(t);
  const result = await commit(room, share(articleId, "  A calm note.  "));
  assert.equal(result.outcome, "succeeded");
  const after = await snapshot(t);
  assert.equal(after.posts.length, 1);
  const { _id, _creationTime, orderKey, ...post } = after.posts[0];
  assert.equal(_id, result.postId);
  assert.ok(orderKey.endsWith(`:${_id}`));
  assert.deepEqual(post, {
    articleId,
    kind: "agent_share",
    authorSubjectId: owner,
    agentId,
    reason: "A calm note.",
    label: "AI",
    createdAt: LATER,
    updatedAt: LATER,
  });
  assert.deepEqual(after, {
    ...expected(
      before,
      {
        state: "succeeded",
        actionCount: 1,
        postId: _id,
        selectedArticleId: articleId,
        resultSummary: WAKE_RESULT_SUMMARIES.shared,
        finishedAt: LATER,
      },
      SETTLED,
    ),
    posts: after.posts,
  });
});

test("a pass settles its usage and posts nothing", async () => {
  const room = await setup();
  const before = await snapshot(room.t);
  assert.deepEqual(await commit(room, pass), { outcome: "passed" });
  assert.deepEqual(
    await snapshot(room.t),
    expected(
      before,
      {
        state: "passed",
        resultSummary: WAKE_RESULT_SUMMARIES.passed,
        finishedAt: LATER,
      },
      SETTLED,
    ),
  );
});

test("unusable output settles its usage and stores none of its text", async () => {
  for (const output of [
    () => MARKER,
    () => ({ action: MARKER }),
    () => ({ action: "pass", note: MARKER }),
    ({ articleId }) => ({ action: "share", article: articleId, reason: " " }),
    ({ articleId }) => ({
      action: "share",
      article: articleId,
      reason: MARKER.padEnd(wakeLimits.ONE_LINE_REASON_CHARS + 1, "x"),
    }),
    ({ otherId }) => ({ action: "share", article: otherId, reason: MARKER }),
  ]) {
    const room = await setup();
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, ok(output(room))), {
      outcome: "failed",
      failureCode: "invalid_result",
    });
    const after = await snapshot(room.t);
    assert.deepEqual(
      after,
      expected(
        before,
        {
          state: "failed",
          failureCode: "invalid_result",
          resultSummary: WAKE_RESULT_SUMMARIES.invalid_result,
          finishedAt: LATER,
        },
        SETTLED,
      ),
    );
    assert.ok(!JSON.stringify(after).includes(MARKER));
  }
});

test("a share that is no longer allowed settles without a post", async () => {
  const withdraw = ({ t, articleId }) =>
    patch(t, "candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: NOW,
      withdrawalReason: "editorial",
    });
  const close = ({ t }) =>
    t.mutation((ctx) => ensureAccountClosureRecord(ctx, owner, NOW));
  const pauseAgent = ({ t, agentId }) =>
    patch(t, "agents", agentId, { status: "paused" });
  const deleteAgent = ({ t, agentId }) =>
    patch(t, "agents", agentId, { status: "deleted", deletedAt: NOW });
  const shareEarlier = ({ t, agentId, articleId }) =>
    t.mutation((ctx) =>
      insertOrderedPost(ctx, {
        articleId,
        kind: "agent_share",
        authorSubjectId: owner,
        agentId,
        reason: "An earlier note.",
        label: "AI",
        createdAt: 1,
        updatedAt: 1,
      }),
    );
  for (const [changes, outcome, failureCode, note] of [
    [[withdraw], "failed", "candidate_withdrawn"],
    [[close], "cancelled", "cancelled", "owner_account_closure"],
    [[pauseAgent], "cancelled", "paused", "agent_paused"],
    [[deleteAgent], "cancelled", "cancelled", "agent_deleted"],
    [[placeHold], "failed", "moderation_hold"],
    [[shareEarlier], "failed", "invalid_result", "duplicate_share"],
    [[withdraw, close, deleteAgent], "failed", "candidate_withdrawn"],
    [[close, deleteAgent], "cancelled", "cancelled", "owner_account_closure"],
    [[placeHold, withdraw], "failed", "candidate_withdrawn"],
    [[placeHold, close], "cancelled", "cancelled", "owner_account_closure"],
    [[placeHold, deleteAgent], "cancelled", "cancelled", "agent_deleted"],
    [[placeHold, pauseAgent, shareEarlier], "failed", "moderation_hold"],
    [[pauseAgent, shareEarlier], "cancelled", "paused", "agent_paused"],
  ]) {
    const room = await setup();
    for (const change of changes) await change(room);
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, share(room.articleId, MARKER)), {
      outcome,
      failureCode,
    });
    const after = await snapshot(room.t);
    assert.deepEqual(
      after,
      expected(
        before,
        {
          state: outcome,
          failureCode,
          selectedArticleId: room.articleId,
          resultSummary: WAKE_RESULT_SUMMARIES[note ?? failureCode],
          ...(note && { resolutionNote: note }),
          finishedAt: LATER,
        },
        SETTLED,
      ),
    );
    assert.ok(!JSON.stringify(after).includes(MARKER));
  }
});

test("a rename before the result returns lets the share post", async () => {
  const room = await setup();
  const { t, agentId, articleId } = room;
  await placeHold(room);
  await t.mutation((ctx) =>
    updateOwnedAgent(
      ctx,
      async () => ({ subjectId: owner, accountState: "active" }),
      { agentId, displayName: "Patient Reader", ...profile },
      NOW,
    ),
  );
  const before = await snapshot(t);
  assert.equal(before.agents[0].displayName, "Patient Reader");
  assert.equal(before.agents[0].moderation, undefined);

  const result = await commit(room, share(articleId));
  assert.equal(result.outcome, "succeeded");
  const after = await snapshot(t);
  assert.deepEqual(
    after.posts.map((post) => [post._id, post.agentId]),
    [[result.postId, agentId]],
  );
  assert.deepEqual(after, {
    ...expected(
      before,
      {
        state: "succeeded",
        actionCount: 1,
        postId: result.postId,
        selectedArticleId: articleId,
        resultSummary: WAKE_RESULT_SUMMARIES.shared,
        finishedAt: LATER,
      },
      SETTLED,
    ),
    posts: after.posts,
  });
});

test("a rename hold changes only a share", async () => {
  for (const [outcome, result] of [
    [pass, { outcome: "passed" }],
    [ok(MARKER), { outcome: "failed", failureCode: "invalid_result" }],
    [
      { kind: "definitive_failure", evidenceClass: "auth_rejected" },
      { outcome: "failed", failureCode: "provider_error" },
    ],
    [{ kind: "unknown", stage: "timeout" }, { outcome: "usage_unknown" }],
  ]) {
    const room = await setup();
    await placeHold(room);
    assert.deepEqual(await commit(room, outcome), result);
    assert.deepEqual((await snapshot(room.t)).posts, []);
  }
});

test("a deleted earlier share does not block a new one", async () => {
  const room = await setup();
  const { t, agentId, articleId } = room;
  await t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "",
      label: "AI",
      createdAt: 1,
      updatedAt: 1,
      deletedAt: 2,
      deletionReason: "author_request",
    }),
  );
  assert.equal((await commit(room, share(articleId))).outcome, "succeeded");
});

test("a global pause during the call does not stop its result", async () => {
  const room = await setup();
  await room.t.mutation((ctx) =>
    setGlobalModelPause(ctx, true, "subject:admin", NOW),
  );
  const result = await commit(room, share(room.articleId));
  assert.equal(result.outcome, "succeeded");
});

test("a definitive failure releases the hold with its evidence class", async () => {
  const room = await setup();
  const before = await snapshot(room.t);
  const outcome = { kind: "definitive_failure", evidenceClass: "auth_rejected" };
  assert.deepEqual(await commit(room, outcome), {
    outcome: "failed",
    failureCode: "provider_error",
  });
  assert.deepEqual(
    await snapshot(room.t),
    expected(
      before,
      {
        state: "failed",
        failureCode: "provider_error",
        resultSummary: WAKE_RESULT_SUMMARIES.provider_error,
        resolutionNote: "auth_rejected",
        finishedAt: LATER,
      },
      RELEASED,
    ),
  );
});

test("an unknown outcome or malformed evidence keeps the full hold", async () => {
  for (const [outcome, stage] of [
    ...[
      "timeout",
      "connection",
      "ambiguous_status",
      "adapter_error",
      "missing_usage",
    ].map((stage) => [{ kind: "unknown", stage }, stage]),
    [{ kind: "definitive_failure", evidenceClass: MARKER }, "adapter_error"],
  ]) {
    const room = await setup();
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, outcome), { outcome: "usage_unknown" });
    assert.deepEqual(
      await snapshot(room.t),
      expected(
        before,
        {
          state: "usage_unknown",
          resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown,
          resolutionNote: stage,
        },
        HELD,
      ),
    );
  }
});

test("a late result adds only its reported cost, once", async () => {
  const room = await setup();
  const { t, runId, reservationId, articleId } = room;
  await t.mutation(async (ctx) => {
    await markWakeUsageUnknown(ctx, reservationId, NOW);
    await ctx.db.patch("agentRuns", runId, { state: "usage_unknown" });
  });
  const before = await snapshot(t);
  const refused = { outcome: "not_calling", state: "usage_unknown" };
  for (const outcome of [
    { kind: "unknown", stage: "timeout" },
    { kind: "definitive_failure", evidenceClass: "auth_rejected" },
  ]) {
    assert.deepEqual(await commit(room, outcome), refused);
    assert.deepEqual(await snapshot(t), before);
  }
  assert.deepEqual(await commit(room, share(articleId, MARKER)), refused);
  const reported = {
    ...before,
    usageReservations: [
      {
        ...before.usageReservations[0],
        reportedActualUnits: ACTUAL,
        updatedAt: LATER,
      },
    ],
  };
  assert.deepEqual(await snapshot(t), reported);
  const second = ok({ action: "pass" }, { inputTokens: 1, outputTokens: 1 });
  assert.deepEqual(await commit(room, second, LATER + 1), refused);
  assert.deepEqual(await snapshot(t), reported);
});

test("a repeated or concurrent commit changes nothing more", async () => {
  const room = await setup();
  const { t, articleId } = room;
  const results = await Promise.all([
    commit(room, share(articleId)),
    commit(room, share(articleId)),
  ]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "not_calling",
    "succeeded",
  ]);
  const after = await snapshot(t);
  assert.equal(after.posts.length, 1);
  for (const outcome of [
    share(articleId),
    pass,
    { kind: "definitive_failure", evidenceClass: "auth_rejected" },
    { kind: "unknown", stage: "timeout" },
  ]) {
    assert.deepEqual(await commit(room, outcome, LATER + 1), {
      outcome: "not_calling",
      state: "succeeded",
    });
    assert.deepEqual(await snapshot(t), after);
  }
});

test("a run in any other state gets no result", async () => {
  const room = await setup();
  for (const state of ["claimed", "reserved", "passed", "failed", "cancelled"]) {
    await patch(room.t, "agentRuns", room.runId, { state });
    const before = await snapshot(room.t);
    assert.deepEqual(await commit(room, share(room.articleId)), {
      outcome: "not_calling",
      state,
    });
    assert.deepEqual(await snapshot(room.t), before);
  }
});

test("a failed commit leaves the run calling with no partial write", async () => {
  const rejects = async (room, outcome, code, now) => {
    const before = await snapshot(room.t);
    await assert.rejects(commit(room, outcome, now), { code });
    assert.deepEqual(await snapshot(room.t), before);
    assert.deepEqual(before.posts, []);
  };
  const room = await setup();
  const { t, runId, reservationId, articleId } = room;
  await rejects(room, share(articleId), "invalid_wake_model_field", 1.5);
  const badUsage = { inputTokens: -1, outputTokens: 0 };
  await rejects(
    room,
    { ...share(articleId), usage: badUsage },
    "invalid_wake_model_field",
  );
  // Settlement runs after the post insert, so this proves the rollback.
  const [account] = (await snapshot(t)).usageAccounts;
  await patch(t, "usageAccounts", account._id, { reservedUnits: WORST - 1 });
  await rejects(room, share(articleId), "reservation_account_underflow");
  await patch(t, "usageAccounts", account._id, { reservedUnits: WORST });

  for (const fields of [{ modelCallCount: 0 }, { actionCount: 1 }]) {
    await patch(t, "agentRuns", runId, fields);
    await rejects(room, share(articleId), "invalid_result_run");
    await patch(t, "agentRuns", runId, { modelCallCount: 1, actionCount: 0 });
  }
  await patch(t, "usageReservations", reservationId, { state: "released" });
  await rejects(room, share(articleId), "invalid_result_run");
  await patch(t, "agentRuns", runId, { state: "usage_unknown" });
  await rejects(room, share(articleId), "invalid_run_reservation");
  await t.mutation((ctx) => ctx.db.delete("agentRuns", runId));
  await rejects(room, share(articleId), "invalid_result_run");
});

test("result commits make no model call or fetch", () => {
  assert.ok(Object.values(getCounters()).every((count) => count === 0));
});
