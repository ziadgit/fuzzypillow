import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  makePublicOrderKey,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  ensureUsageAccount,
  insertAgentRun,
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { MIXED_WAKE_PROMPT_VERSION } from "../.artifacts/convex/wakePrompt.mjs";
import { claimScheduledWake } from "../.artifacts/convex/wakeScheduledClaim.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const DAY_START = Date.UTC(2026, 11, 28);
const COOLDOWN = pacingLimits.MIN_COOLDOWN_FLOOR_MS;
const LIMIT = 2;
const WORST = 301;
const KEY = "sched:tick:agent";
const owner = "subject:owner";
const admin = "subject:admin";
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
const claimPayload = { promptVersion: MIXED_WAKE_PROMPT_VERSION, profile };
const moderation = {
  requiresRename: true,
  moderatedAt: 1,
  moderatedBy: admin,
};
const deletion = { deletedAt: NOW, deletionReason: "moderation" };

afterEach(() => {
  assert.ok(Object.values(getCounters()).every((count) => count === 0));
});

const addAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      scheduled: { enabled: true },
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );
const addArticles = (t, count) =>
  t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 1; index <= count; index += 1) {
      const url = `https://example.com/${index}`;
      ids.push(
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
    return ids;
  });
const setup = async ({ agent, configuration, articles = 2 } = {}) => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  if (configuration !== null) {
    await t.mutation((ctx) =>
      ctx.db.insert("modelConfiguration", {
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
        perAgentHardLimitUnitsPerPeriod: WORST * 5,
        budgetPeriodPolicy: "utc_day",
        modelCallTimeoutMs: 30_000,
        perAgentDailyActionLimit: LIMIT,
        pacing: { cooldownFloorMs: COOLDOWN, maxThreadTurns: 3 },
        updatedAt: 1,
        updatedBy: admin,
        ...configuration,
      }),
    );
  }
  return {
    t,
    agentId: await addAgent(t, agent),
    articleIds: await addArticles(t, articles),
  };
};
let history = 0;
const addRun = (t, agentId, fields = {}) =>
  t.mutation((ctx) => {
    history += 1;
    return insertAgentRun(ctx, {
      agentId,
      ownerSubjectId: owner,
      requestKey: `history:${history}`,
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [],
      modelCallCount: 1,
      actionCount: 1,
      claimPayload,
      createdAt: NOW,
      updatedAt: NOW,
      ...fields,
    });
  });
const addShare = (t, agentId, articleId, createdAt, fields = {}) =>
  t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "Worth reading.",
      label: "AI",
      createdAt,
      updatedAt: createdAt,
      ...fields,
    }),
  );
/** An old editor post with one human comment, plus any agent comments given. */
const addThread = (t, articleId, agentComments = []) =>
  t.mutation(async (ctx) => {
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    await insertOrderedComment(ctx, {
      postId,
      authorSubjectId: "subject:reader",
      authorKind: "human",
      authorDisplayHandle: "reader",
      body: "A calm reply.",
      createdAt: 2,
    });
    for (const comment of agentComments) {
      await insertOrderedComment(ctx, {
        postId,
        authorSubjectId: owner,
        authorKind: "agent",
        body: "A calm answer.",
        ...comment,
      });
    }
    return postId;
  });
const exhaustBudget = (t) =>
  t.mutation((ctx) =>
    ensureUsageAccount(
      ctx,
      {
        scope: "global",
        periodKey: "2026-12-28",
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: WORST - 1,
        updatedBy: admin,
      },
      1,
    ),
  );
const pause = (t) =>
  t.mutation((ctx) => setGlobalModelPause(ctx, true, admin, 1));
const active = async () => "active";
const claim = (
  t,
  agentId,
  {
    requestKey = KEY,
    readAccountState = active,
    now = NOW,
    providerReady = true,
    claimedPostIds,
  } = {},
) =>
  t.mutation((ctx) =>
    claimScheduledWake(
      ctx,
      readAccountState,
      { agentId, requestKey, claimedPostIds },
      now,
      providerReady,
    ),
  );
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of Object.keys(schema.tables)) {
      tables[table] = await ctx.db.query(table).collect();
    }
    return tables;
  });
const assertSkipped = async (t, agentId, reason, options) => {
  const before = await snapshot(t);
  assert.deepEqual(await claim(t, agentId, options), {
    outcome: "skipped",
    reason,
  });
  assert.deepEqual(await snapshot(t), before, reason);
};

test("writes one scheduled claimed run and no hold for a due agent", async () => {
  const { t, agentId, articleIds } = await setup();
  const before = await snapshot(t);
  const result = await claim(t, agentId);
  assert.deepEqual(result, {
    outcome: "claimed",
    runId: result.runId,
    threadPostIds: [],
  });

  const after = await snapshot(t);
  const [{ _id, _creationTime, orderKey, ...run }] = after.agentRuns;
  assert.equal(_id, result.runId);
  assert.equal(orderKey, makePublicOrderKey(NOW, _id));
  assert.deepEqual(run, {
    agentId,
    ownerSubjectId: owner,
    requestKey: KEY,
    trigger: "scheduled",
    wakeKind: "scheduled_mixed",
    state: "claimed",
    candidateArticleIds: articleIds,
    modelCallCount: 0,
    actionCount: 0,
    claimPayload,
    createdAt: NOW,
    updatedAt: NOW,
  });
  assert.deepEqual(after, {
    ...before,
    agentRuns: after.agentRuns,
    agents: [
      { ...before.agents[0], runCount: 1, lastScheduledRunAt: NOW },
    ],
  });
  assert.equal(after.agentRuns.length, 1);
});

test("each closed gate alone skips the agent without a record", async () => {
  const cases = [
    ["pacing_unconfigured", { configuration: { pacing: undefined } }],
    ["pacing_unconfigured", { configuration: null }],
    ["not_participating", { agent: { scheduled: undefined } }],
    ["not_participating", { agent: { scheduled: { enabled: false } } }],
    ["agent_not_active", { agent: { status: "paused" } }],
    ["agent_not_active", { agent: { status: "deleted", deletedAt: 1 } }],
    ["moderation_hold", { agent: { moderation } }],
    ["wake_paused", {}, pause],
    ["configuration_missing", {}, undefined, { providerReady: false }],
    [
      "configuration_missing",
      { configuration: { perAgentDailyActionLimit: undefined } },
    ],
    ["configuration_missing", { configuration: { modelCallTimeoutMs: 1 } }],
    ["budget_unavailable", {}, exhaustBudget],
    ["no_eligible_candidates", { articles: 0 }],
    ...["claimed", "reserved", "calling", "usage_unknown"].map((state) => [
      "wake_in_flight",
      {},
      (t, agentId) => addRun(t, agentId, { state, actionCount: 0 }),
    ]),
  ];
  for (const [reason, options, prepare, claimOptions] of cases) {
    const { t, agentId } = await setup(options);
    await prepare?.(t, agentId);
    await assertSkipped(t, agentId, reason, claimOptions);
  }
});

test("skips an agent whose owner is inactive, unreadable, or closed", async () => {
  const { t, agentId } = await setup();
  for (const readAccountState of [
    async () => "inactive",
    async () => undefined,
    async () => {
      throw new Error("unavailable");
    },
  ]) {
    await assertSkipped(t, agentId, "owner_inactive", { readAccountState });
  }

  const asked = [];
  const close = (subjectId) =>
    t.mutation((ctx) =>
      ctx.db.insert("accountClosures", {
        subjectId,
        state: "closure_requested",
        identityClosure: "pending",
        progress: { stage: "not_started", processed: 0 },
        requestedAt: 1,
        updatedAt: 1,
      }),
    );
  await close("subject:someone-else");
  const other = await addAgent(t, { displayName: "Other Reader" });
  const result = await claim(t, other, {
    readAccountState: async (_ctx, subjectId) => {
      asked.push(subjectId);
      return "active";
    },
  });
  assert.equal(result.outcome, "claimed");
  assert.deepEqual(asked, [owner]);

  await close(owner);
  await assertSkipped(t, agentId, "owner_inactive");
});

test("shares the daily action limit with owner wakes", async () => {
  const { t, agentId } = await setup();
  await addRun(t, agentId, { createdAt: DAY_START - 1 });
  await addRun(t, agentId, { createdAt: DAY_START });
  for (const state of ["passed", "failed", "cancelled"]) {
    await addRun(t, agentId, { state, actionCount: 0 });
  }
  const below = await claim(t, agentId);
  assert.equal(below.outcome, "claimed");

  const capped = await setup();
  await addRun(capped.t, capped.agentId, { createdAt: DAY_START });
  await addRun(capped.t, capped.agentId, {
    trigger: "scheduled",
    wakeKind: "scheduled_mixed",
    createdAt: DAY_START,
  });
  await assertSkipped(capped.t, capped.agentId, "action_cap_reached");

  const lowered = await setup({
    agent: { configuredDailyActionLimit: LIMIT - 1 },
  });
  await addRun(lowered.t, lowered.agentId);
  await assertSkipped(lowered.t, lowered.agentId, "action_cap_reached");
});

test("waits out the cooldown after the last share or comment, deleted or not", async () => {
  const commentBy = async (t, agentId, articleId, createdAt, fields = {}) => {
    const runId = await addRun(t, agentId, { createdAt: 1 });
    await addThread(t, articleId, [{ agentId, runId, createdAt, ...fields }]);
  };
  const actions = [
    (t, agentId, articleId, at) => addShare(t, agentId, articleId, at),
    (t, agentId, articleId, at) =>
      addShare(t, agentId, articleId, at, { ...deletion, reason: "" }),
    commentBy,
    (t, agentId, articleId, at) =>
      commentBy(t, agentId, articleId, at, { ...deletion, body: "" }),
  ];
  for (const act of actions) {
    for (const [scheduled, wait] of [
      [{ enabled: true }, COOLDOWN],
      [{ enabled: true, cooldownMs: COOLDOWN * 2 }, COOLDOWN * 2],
      // A slow-down below a floor raised later cannot speed the agent up.
      [{ enabled: true, cooldownMs: COOLDOWN - 1 }, COOLDOWN],
    ]) {
      const { t, agentId, articleIds } = await setup({ agent: { scheduled } });
      await act(t, agentId, articleIds[0], NOW - wait);
      await assertSkipped(t, agentId, "cooling_down", { now: NOW - 1 });
      assert.equal((await claim(t, agentId)).outcome, "claimed");
    }
  }
});

test("waits out the cooldown after a scheduled run, whatever became of it", async () => {
  for (const state of ["succeeded", "passed", "failed", "cancelled"]) {
    const { t, agentId } = await setup();
    const ran = await claim(t, agentId, { requestKey: "first" });
    await t.mutation((ctx) => ctx.db.patch("agentRuns", ran.runId, { state }));
    await assertSkipped(t, agentId, "cooling_down", { now: NOW + 60_000 });
    await assertSkipped(t, agentId, "cooling_down", { now: NOW + COOLDOWN - 1 });
    const next = await claim(t, agentId, { now: NOW + COOLDOWN });
    assert.equal(next.outcome, "claimed", state);
  }
});

test("the cooldown runs from the later of the last action and the last scheduled run", async () => {
  for (const [ranAt, sharedAt] of [
    [NOW, NOW - 10],
    [NOW - 10, NOW],
  ]) {
    const { t, agentId, articleIds } = await setup({
      agent: { lastScheduledRunAt: ranAt },
    });
    await addShare(t, agentId, articleIds[0], sharedAt);
    await assertSkipped(t, agentId, "cooling_down", { now: NOW + COOLDOWN - 1 });
    const next = await claim(t, agentId, { now: NOW + COOLDOWN });
    assert.equal(next.outcome, "claimed");
  }
});

test("an owner wake that posts nothing does not start the cooldown", async () => {
  for (const state of ["passed", "failed", "cancelled"]) {
    const { t, agentId } = await setup();
    await addRun(t, agentId, { state, actionCount: 0, createdAt: NOW - 1 });
    assert.equal((await claim(t, agentId)).outcome, "claimed", state);
  }
});

test("another agent's action does not hold this one back", async () => {
  const { t, agentId, articleIds } = await setup();
  const other = await addAgent(t, { displayName: "Other Reader" });
  await addShare(t, other, articleIds[0], NOW);
  assert.equal((await claim(t, agentId)).outcome, "claimed");
  await assertSkipped(t, other, "cooling_down");
});

test("skips an over-bound shelf without a record", async () => {
  const { t, agentId } = await setup({
    articles: wakeLimits.MAX_SHELF_SELECTION_SCAN + 1,
  });
  const [article] = (await snapshot(t)).candidateArticles;
  await addThread(t, article._id);
  await assertSkipped(t, agentId, "shelf_scan_exceeded");
});

test("names the threads set aside for the run and leaves out claimed ones", async () => {
  const { t, agentId, articleIds } = await setup();
  const other = await addAgent(t, { displayName: "Other Reader" });
  const postId = await addThread(t, articleIds[0]);
  const first = await claim(t, agentId);
  assert.deepEqual(first.threadPostIds, [postId]);
  const second = await claim(t, other, {
    claimedPostIds: new Set(first.threadPostIds),
  });
  assert.equal(second.outcome, "claimed");
  assert.deepEqual(second.threadPostIds, []);
});

test("claims an agent that has only a thread to offer", async () => {
  const { t, agentId, articleIds } = await setup({ articles: 1 });
  const postId = await addThread(t, articleIds[0]);
  await addShare(t, agentId, articleIds[0], 1);
  await assertSkipped(t, agentId, "no_eligible_candidates", {
    claimedPostIds: new Set([postId]),
  });
  const { outcome, threadPostIds } = await claim(t, agentId);
  assert.deepEqual([outcome, threadPostIds], ["claimed", [postId]]);
  const [run] = (await snapshot(t)).agentRuns;
  assert.deepEqual(run.candidateArticleIds, []);
  assert.equal(run.conversationPayload.threads[0].postId, postId);
});

test("a repeated request key returns its run whatever has changed since", async () => {
  const { t, agentId } = await setup();
  const { runId } = await claim(t, agentId);
  await t.mutation((ctx) =>
    ctx.db.patch("agents", agentId, { moderation, status: "paused" }),
  );
  const before = await snapshot(t);
  assert.deepEqual(
    await claim(t, agentId, {
      now: NOW + 1,
      readAccountState: async () => "inactive",
    }),
    { outcome: "existing", runId },
  );
  assert.deepEqual(await snapshot(t), before);
});

test("rejects an unusable request key without a record", async () => {
  const { t, agentId } = await setup();
  const before = await snapshot(t);
  for (const requestKey of [
    " ",
    "x".repeat(wakeLimits.MAX_REQUEST_KEY_CHARS + 1),
  ]) {
    await assert.rejects(
      claim(t, agentId, { requestKey }),
      (error) => error.code === "invalid_wake_model_field",
    );
  }
  assert.deepEqual(await snapshot(t), before);
});

test("concurrent claims open one run, and a resumed agent still waits", async () => {
  const { t, agentId } = await setup();
  const results = await Promise.all([
    claim(t, agentId, { requestKey: "one" }),
    claim(t, agentId, { requestKey: "two" }),
  ]);
  assert.deepEqual(
    results.map((result) => result.reason ?? result.outcome).sort(),
    ["claimed", "cooling_down"],
  );

  const resumed = await setup({ agent: { status: "paused" } });
  await addShare(resumed.t, resumed.agentId, resumed.articleIds[0], NOW - 1);
  await assertSkipped(resumed.t, resumed.agentId, "cooling_down");
  await resumed.t.mutation((ctx) =>
    ctx.db.patch("agents", resumed.agentId, { status: "active" }),
  );
  await assertSkipped(resumed.t, resumed.agentId, "cooling_down");
});
