import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/readingRoom.mjs";
import { makePublicOrderKey } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  claimOwnerWake,
  OWNER_WAKE_PROMPT_VERSION,
} from "../.artifacts/convex/wakeClaim.mjs";
import {
  ensureUsageAccount,
  insertAgentRun,
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const DAY_START = Date.UTC(2026, 11, 28);
const LIMIT = 2;
const WORST = 301;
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
const claimPayload = { promptVersion: OWNER_WAKE_PROMPT_VERSION, profile };
const moderation = {
  requiresRename: true,
  moderatedAt: 1,
  moderatedBy: "subject:admin",
};

const insertAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );
const configure = (t, overrides = {}) =>
  t.mutation((ctx) =>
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
      updatedAt: 1,
      updatedBy: "subject:admin",
      ...overrides,
    }),
  );
const insertArticles = (t, count) =>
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
const setup = async ({ agent, configuration, articles = 1 } = {}) => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  if (configuration !== null) await configure(t, configuration);
  return {
    t,
    agentId: await insertAgent(t, agent),
    articleIds: await insertArticles(t, articles),
  };
};
const patchAgent = (t, agentId, patch) =>
  t.mutation((ctx) => ctx.db.patch("agents", agentId, patch));
const pause = (t) =>
  t.mutation((ctx) => setGlobalModelPause(ctx, true, "subject:admin", 1));
let history = 0;
const insertRun = (t, agentId, fields = {}) =>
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
const insertActions = async (t, agentId, count, fields) => {
  for (let index = 0; index < count; index += 1) {
    await insertRun(t, agentId, fields);
  }
};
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
        updatedBy: "subject:admin",
      },
      1,
    ),
  );
const signedIn = (subjectId, accountState = "active") => async () =>
  subjectId === null ? null : { subjectId, accountState };
const claim = (
  t,
  agentId,
  {
    requestKey = "wake",
    resolver = signedIn(owner),
    now = NOW,
    providerReady = true,
  } = {},
) =>
  t.mutation((ctx) =>
    claimOwnerWake(
      ctx,
      resolver,
      { agentId, requestKey },
      now,
      providerReady,
    ),
  );
const readAgent = (t, agentId) => t.run((ctx) => ctx.db.get("agents", agentId));
const readRun = (t, runId) => t.run((ctx) => ctx.db.get("agentRuns", runId));
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of [
      "agents",
      "agentRuns",
      "usageAccounts",
      "usageReservations",
      "posts",
      "comments",
    ]) {
      tables[table] = await ctx.db.query(table).take(50);
    }
    return tables;
  });
const zeroCalls = () =>
  assert.ok(Object.values(getCounters()).every((count) => count === 0));

const assertDenied = async (t, agentId, reason, options) => {
  const before = await snapshot(t);
  assert.deepEqual(await claim(t, agentId, options), {
    outcome: "blocked",
    reason,
  });
  assert.deepEqual(await snapshot(t), before);
  zeroCalls();
};
const assertRecorded = async (t, agentId, reason, candidateArticleIds = []) => {
  const before = await snapshot(t);
  const agent = await readAgent(t, agentId);
  const result = await claim(t, agentId);
  assert.deepEqual(result, {
    outcome: "blocked",
    reason,
    runId: result.runId,
  });
  const { _id, _creationTime, orderKey, ...run } = await readRun(
    t,
    result.runId,
  );
  assert.equal(orderKey, makePublicOrderKey(NOW, _id));
  assert.deepEqual(run, {
    agentId,
    ownerSubjectId: owner,
    requestKey: "wake",
    trigger: "owner",
    wakeKind: "owner_shelf",
    state: "failed",
    failureCode: reason,
    candidateArticleIds,
    modelCallCount: 0,
    actionCount: 0,
    claimPayload,
    createdAt: NOW,
    updatedAt: NOW,
    finishedAt: NOW,
  });
  const after = await snapshot(t);
  assert.equal(after.agentRuns.length, before.agentRuns.length + 1);
  assert.deepEqual(await readAgent(t, agentId), {
    ...agent,
    runCount: (agent.runCount ?? 0) + 1,
  });
  for (const table of [
    "usageAccounts",
    "usageReservations",
    "posts",
    "comments",
  ]) {
    assert.deepEqual(after[table], before[table]);
  }
  // Replaying the refused intent returns its record, even once it could pass.
  assert.deepEqual(await claim(t, agentId), {
    outcome: "existing",
    runId: result.runId,
  });
  assert.deepEqual(await snapshot(t), after);
  zeroCalls();
};

test("writes one claimed run and no hold when every gate passes", async () => {
  const { t, agentId, articleIds } = await setup({ articles: 3 });
  const result = await claim(t, agentId);
  assert.equal(result.outcome, "claimed");
  const { _id, _creationTime, orderKey, ...run } = await readRun(
    t,
    result.runId,
  );
  assert.equal(orderKey, makePublicOrderKey(NOW, _id));
  assert.deepEqual(run, {
    agentId,
    ownerSubjectId: owner,
    requestKey: "wake",
    trigger: "owner",
    wakeKind: "owner_shelf",
    state: "claimed",
    candidateArticleIds: articleIds,
    modelCallCount: 0,
    actionCount: 0,
    claimPayload,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const tables = await snapshot(t);
  assert.equal(tables.agentRuns.length, 1);
  assert.equal(tables.agents[0].runCount, 1);
  assert.deepEqual(tables.usageAccounts, []);
  assert.deepEqual(tables.usageReservations, []);
  zeroCalls();
});

test("gate 1 denies without a record or an existence hint", async () => {
  const { t, agentId } = await setup({ agent: { moderation } });
  await insertRun(t, agentId, { requestKey: "wake" });
  for (const [resolver, reason] of [
    [signedIn(null), "unauthenticated"],
    [signedIn(owner, "inactive"), "account_inactive"],
    [signedIn("subject:other"), "denied"],
  ]) {
    await assertDenied(t, agentId, reason, { resolver });
  }
  await assertDenied(t, "not-an-agent", "denied");

  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: owner,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  await assertDenied(t, agentId, "denied");
});

test("rejects an unusable request key without a record", async () => {
  const { t, agentId } = await setup();
  for (const requestKey of [
    "",
    "   ",
    "x".repeat(wakeLimits.MAX_REQUEST_KEY_CHARS + 1),
  ]) {
    await assert.rejects(
      claim(t, agentId, { requestKey }),
      (error) => error.code === "invalid_wake_model_field",
    );
  }
  assert.deepEqual((await snapshot(t)).agentRuns, []);
});

test("gate 2 records a moderation hold and denies an inactive agent", async () => {
  // The hold is checked ahead of status, pause, and configuration.
  const held = await setup({
    agent: { moderation, status: "paused" },
    configuration: null,
  });
  await pause(held.t);
  await assertRecorded(held.t, held.agentId, "moderation_hold");

  // A name stored before the reserved-word rule must still be recordable.
  const reserved = await setup({
    agent: { moderation, displayName: "Admin" },
  });
  await assertRecorded(reserved.t, reserved.agentId, "moderation_hold");

  for (const status of ["paused", "deleted"]) {
    const { t, agentId } = await setup({ agent: { status } });
    await pause(t);
    await assertDenied(t, agentId, "agent_not_active");
  }
});

test("gate 3 denies during a global pause, ahead of configuration", async () => {
  const { t, agentId } = await setup({ configuration: null });
  await pause(t);
  await assertDenied(t, agentId, "wake_paused");
});

test("gate 4 denies missing or inconsistent configuration, ahead of an open run", async () => {
  for (const configuration of [
    null,
    { perAgentDailyActionLimit: undefined },
    { perAgentDailyActionLimit: 0 },
    { perAgentDailyActionLimit: 1.5 },
    { modelCallTimeoutMs: 1 },
  ]) {
    const { t, agentId } = await setup({ configuration });
    await insertRun(t, agentId, { state: "calling", actionCount: 0 });
    await assertDenied(t, agentId, "configuration_missing");
  }

  const noProvider = await setup();
  await insertRun(noProvider.t, noProvider.agentId, {
    state: "calling",
    actionCount: 0,
  });
  await assertDenied(noProvider.t, noProvider.agentId, "configuration_missing", {
    providerReady: false,
  });

  const mismatch = await setup({ configuration: { currency: "eur" } });
  await exhaustBudget(mismatch.t);
  await assertDenied(mismatch.t, mismatch.agentId, "configuration_missing");

  const override = await setup({ agent: { configuredDailyActionLimit: 0.5 } });
  await assertDenied(override.t, override.agentId, "configuration_missing");
});

test("gate 5 denies while any earlier run is open, ahead of the action cap", async () => {
  for (const state of ["claimed", "reserved", "calling", "usage_unknown"]) {
    const { t, agentId } = await setup();
    await insertActions(t, agentId, LIMIT);
    await insertRun(t, agentId, { state, actionCount: 0 });
    await assertDenied(t, agentId, "wake_in_flight");
  }
});

test("gate 6 records the action cap exactly at the limit, ahead of an empty shelf", async () => {
  const { t, agentId } = await setup({ articles: 0 });
  await insertActions(t, agentId, LIMIT - 1);
  await assertDenied(t, agentId, "no_eligible_candidates");
  await insertRun(t, agentId, { createdAt: DAY_START });
  await assertRecorded(t, agentId, "action_cap_reached");
});

test("only this agent's successful actions from the current UTC day use quota", async () => {
  const { t, agentId } = await setup();
  const otherAgentId = await insertAgent(t, { displayName: "Other Reader" });
  await insertActions(t, otherAgentId, LIMIT);
  await insertActions(t, agentId, LIMIT, { createdAt: DAY_START - 1 });
  for (const state of ["passed", "failed", "cancelled"]) {
    await insertActions(t, agentId, LIMIT, { state, actionCount: 0 });
  }
  await insertActions(t, agentId, LIMIT - 1);
  assert.equal((await claim(t, agentId)).outcome, "claimed");
});

test("an agent's own limit lowers the configured limit and never raises it", async () => {
  const lowered = await setup({
    agent: { configuredDailyActionLimit: LIMIT - 1 },
  });
  await insertActions(lowered.t, lowered.agentId, LIMIT - 1);
  await assertRecorded(lowered.t, lowered.agentId, "action_cap_reached");

  const raised = await setup({
    agent: { configuredDailyActionLimit: LIMIT + 5 },
  });
  await insertActions(raised.t, raised.agentId, LIMIT);
  await assertRecorded(raised.t, raised.agentId, "action_cap_reached");
});

test("gate 7 denies an empty shelf ahead of the budget", async () => {
  const { t, agentId } = await setup({ articles: 0 });
  await exhaustBudget(t);
  await assertDenied(t, agentId, "no_eligible_candidates");
});

test("an over-bound shelf throws without a record", async () => {
  const { t, agentId } = await setup({
    articles: wakeLimits.MAX_SHELF_SELECTION_SCAN + 1,
  });
  const before = await snapshot(t);
  await assert.rejects(
    claim(t, agentId),
    (error) => error.code === "shelf_scan_exceeded",
  );
  assert.deepEqual(await snapshot(t), before);
  zeroCalls();
});

test("gate 8 records an unavailable budget with the window it had chosen", async () => {
  const { t, agentId, articleIds } = await setup({ articles: 12 });
  await exhaustBudget(t);
  await assertRecorded(
    t,
    agentId,
    "budget_unavailable",
    articleIds.slice(0, wakeLimits.MAX_CANDIDATES_PER_WAKE),
  );
});

test("a replayed key returns its run unchanged whatever has changed since", async () => {
  const { t, agentId } = await setup();
  const { runId } = await claim(t, agentId);
  await patchAgent(t, agentId, { moderation, status: "paused" });
  await pause(t);
  const before = await snapshot(t);
  assert.deepEqual(await claim(t, agentId, { now: NOW + 1 }), {
    outcome: "existing",
    runId,
  });
  assert.deepEqual(await snapshot(t), before);
});

test("concurrent claims open one run per agent", async () => {
  const { t, agentId } = await setup();
  const otherAgentId = await insertAgent(t, { displayName: "Other Reader" });
  const results = await Promise.all([
    claim(t, agentId, { requestKey: "one" }),
    claim(t, agentId, { requestKey: "two" }),
    claim(t, otherAgentId, { requestKey: "one" }),
  ]);
  assert.deepEqual(
    results.slice(0, 2).map((result) => result.reason ?? result.outcome).sort(),
    ["claimed", "wake_in_flight"],
  );
  assert.equal(results[2].outcome, "claimed");
  assert.equal((await snapshot(t)).agentRuns.length, 2);

  const same = await setup();
  const replays = await Promise.all([
    claim(same.t, same.agentId),
    claim(same.t, same.agentId),
  ]);
  assert.deepEqual(replays.map((result) => result.outcome).sort(), [
    "claimed",
    "existing",
  ]);
  assert.equal(replays[0].runId, replays[1].runId);
  zeroCalls();
});
