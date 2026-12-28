import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { beginModelCall } from "../.artifacts/convex/wakeCall.mjs";
import {
  insertClaimedAgentRun,
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { reserveClaimedRun } from "../.artifacts/convex/wakeReservation.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const LATER = NOW + 1_000;
const WORST = 301;
const SCAN = wakeLimits.MAX_PAUSE_CANCEL_SCAN;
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
const PAUSED = {
  state: "cancelled",
  failureCode: "paused",
  updatedAt: LATER,
  finishedAt: LATER,
};

const makeTest = () =>
  convexTest(schema, { "_generated/api.js": async () => ({}) });
const setup = async () => {
  const t = makeTest();
  const url = "https://example.com/1";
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
    await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "article-1",
      canonicalUrl: url,
      sourceUrl: url,
      title: "Article 1",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const article = await ctx.db.query("candidateArticles").first();
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    return { agentId, articleId: article._id };
  });
  return { t, ...ids };
};
const claim = async ({ t, agentId, articleId }, requestKey, now = NOW) => {
  const { runId } = await t.mutation((ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [articleId],
        claimPayload: { promptVersion: "fuzzypillow-wake-v1", profile },
      },
      now,
    ),
  );
  return runId;
};
const claimMany = async (room, prefix, count) => {
  for (let index = 0; index < count; index += 1) {
    await claim(room, `${prefix}-${index}`);
  }
};
const reserved = async (room, requestKey, now = NOW) => {
  const runId = await claim(room, requestKey, now);
  const result = await room.t.mutation((ctx) =>
    reserveClaimedRun(ctx, runId, now),
  );
  assert.equal(result.outcome, "reserved");
  return runId;
};
const setPause = (t, paused, now = LATER) =>
  t.mutation((ctx) => setGlobalModelPause(ctx, paused, "subject:admin", now));
/** A pause and resume written directly, as if the scan had reached no run. */
const missedPause = (t, globalPaused = false) =>
  t.mutation((ctx) =>
    ctx.db.insert("modelControlState", {
      singletonKey: "modelControl",
      globalPaused,
      globalPauseGeneration: 1,
      updatedAt: NOW,
      updatedBy: "subject:admin",
    }),
  );
const begin = (t, runId, now = LATER) =>
  t.mutation((ctx) => beginModelCall(ctx, runId, now));
const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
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
      tables[table] = await ctx.db.query(table).take(SCAN * 2);
    }
    return tables;
  });
const holds = async (t) =>
  (await snapshot(t)).usageAccounts.map(({ scope, reservedUnits }) => [
    scope,
    reservedUnits,
  ]);
const zeroCalls = () =>
  assert.ok(Object.values(getCounters()).every((count) => count === 0));

test("a reserved run starts its one call and keeps its hold", async () => {
  const room = await setup();
  const { t } = room;
  const runId = await reserved(room, "wake");
  const before = await snapshot(t);
  assert.deepEqual(await begin(t, runId), { outcome: "calling" });
  const after = {
    ...before,
    agentRuns: [
      {
        ...before.agentRuns[0],
        state: "calling",
        modelCallCount: 1,
        callingStartedAt: LATER,
        updatedAt: LATER,
      },
    ],
  };
  assert.deepEqual(await snapshot(t), after);

  assert.deepEqual(await begin(t, runId, LATER + 1), {
    outcome: "not_reserved",
    state: "calling",
  });
  assert.deepEqual(await snapshot(t), after);
  zeroCalls();
});

test("concurrent starts permit one call", async () => {
  const room = await setup();
  const runId = await reserved(room, "wake");
  const results = await Promise.all([
    begin(room.t, runId),
    begin(room.t, runId),
  ]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "calling",
    "not_reserved",
  ]);
  assert.equal((await readRun(room.t, runId)).modelCallCount, 1);
});

test("a run in any other state cannot start a call", async () => {
  const room = await setup();
  const { t } = room;
  const runId = await reserved(room, "wake");
  await missedPause(t);
  for (const state of [
    "claimed",
    "calling",
    "succeeded",
    "passed",
    "failed",
    "usage_unknown",
    "cancelled",
  ]) {
    await patch(t, "agentRuns", runId, { state });
    const before = await snapshot(t);
    assert.deepEqual(await begin(t, runId), { outcome: "not_reserved", state });
    assert.deepEqual(await snapshot(t), before);
  }
  zeroCalls();
});

test("a pause the scan missed cancels the run before its call", async () => {
  for (const stillPaused of [false, true]) {
    const room = await setup();
    const { t } = room;
    const runId = await reserved(room, "wake");
    const otherId = await reserved(room, "other");
    await missedPause(t, stillPaused);
    const before = await snapshot(t);
    assert.deepEqual(await begin(t, runId), {
      outcome: "cancelled",
      reason: "wake_paused",
    });
    const run = await readRun(t, runId);
    assert.deepEqual(run, { ...before.agentRuns[0], ...PAUSED });
    assert.equal(run.modelCallCount, 0);
    assert.deepEqual(await holds(t), [
      ["global", WORST],
      ["agent", WORST],
    ]);
    const { usageReservations } = await snapshot(t);
    assert.deepEqual(
      usageReservations.map(({ state }) => state),
      ["released", "held"],
    );
    assert.deepEqual(await readRun(t, otherId), before.agentRuns[1]);
    assert.deepEqual(await begin(t, runId), {
      outcome: "not_reserved",
      state: "cancelled",
    });
  }
  zeroCalls();
});

test("a run reserved after a resume can start its call", async () => {
  const room = await setup();
  await setPause(room.t, true);
  await setPause(room.t, false);
  const runId = await reserved(room, "wake");
  assert.deepEqual(await begin(room.t, runId), { outcome: "calling" });
});

test("an inconsistent run or invalid time throws without a write", async () => {
  const room = await setup();
  const { t } = room;
  const runId = await reserved(room, "wake");
  const { reservationId } = await readRun(t, runId);
  await assert.rejects(
    begin(t, runId, 1.5),
    (error) => error.code === "invalid_wake_model_field",
  );
  const rejects = async (code) => {
    const before = await snapshot(t);
    await assert.rejects(begin(t, runId), (error) => error.code === code);
    assert.deepEqual(await snapshot(t), before);
  };
  await patch(t, "agentRuns", runId, { modelCallCount: 1 });
  await rejects("invalid_call_run");
  await patch(t, "agentRuns", runId, { modelCallCount: 0 });
  await patch(t, "usageReservations", reservationId, { state: "released" });
  await rejects("invalid_call_run");
  await t.mutation((ctx) => ctx.db.delete("usageReservations", reservationId));
  await rejects("invalid_run_reservation");
  await t.mutation((ctx) => ctx.db.delete("agentRuns", runId));
  await rejects("invalid_call_run");
});

test("turning the pause on cancels only pre-call runs", async () => {
  const room = await setup();
  const { t } = room;
  const runs = {
    claimed: await claim(room, "claimed"),
    reserved: await reserved(room, "reserved"),
    calling: await reserved(room, "calling"),
    usage_unknown: await reserved(room, "unknown"),
  };
  await begin(t, runs.calling, NOW);
  await begin(t, runs.usage_unknown, NOW);
  await patch(t, "agentRuns", runs.usage_unknown, { state: "usage_unknown" });
  const { reservationId } = await readRun(t, runs.usage_unknown);
  await patch(t, "usageReservations", reservationId, { state: "unknown" });
  for (const state of ["succeeded", "passed", "failed", "cancelled"]) {
    runs[state] = await claim(room, state);
    await patch(t, "agentRuns", runs[state], { state });
  }

  const before = await snapshot(t);
  await setPause(t, true);
  const after = await snapshot(t);
  assert.deepEqual(
    after.agentRuns,
    before.agentRuns.map((run) =>
      run._id === runs.claimed || run._id === runs.reserved
        ? { ...run, ...PAUSED }
        : run,
    ),
  );
  assert.deepEqual(
    after.usageReservations.map(({ state }) => state),
    ["released", "held", "unknown"],
  );
  assert.deepEqual(await holds(t), [
    ["global", WORST * 2],
    ["agent", WORST * 2],
  ]);

  await setPause(t, true, LATER + 1);
  assert.deepEqual(await snapshot(t), after);
  zeroCalls();
});

test("turning the pause off cancels nothing", async () => {
  const room = await setup();
  await claim(room, "claimed");
  await reserved(room, "reserved");
  const before = await snapshot(room.t);
  await setPause(room.t, false);
  assert.deepEqual(await snapshot(room.t), before);
});

test("the pause scan stops at its bound and a repeat continues", async () => {
  for (const claimedCount of [SCAN - 1, SCAN]) {
    const room = await setup();
    const { t } = room;
    const runId = await reserved(room, "reserved", NOW - 1);
    await claimMany(room, "claimed", claimedCount);
    await setPause(t, true);
    const { agentRuns } = await snapshot(t);
    assert.equal(
      agentRuns.filter(({ state }) => state === "cancelled").length,
      SCAN,
    );
    const reached = claimedCount < SCAN;
    assert.equal(
      (await readRun(t, runId)).state,
      reached ? "cancelled" : "reserved",
    );
    if (reached) continue;

    // Resuming does not revive the missed run: its generation is stale.
    await setPause(t, false);
    assert.equal((await begin(t, runId)).outcome, "cancelled");
    assert.deepEqual(await holds(t), [
      ["global", 0],
      ["agent", 0],
    ]);

    const nextId = await reserved(room, "next");
    await claimMany(room, "later", SCAN);
    await setPause(t, true);
    assert.equal((await readRun(t, nextId)).state, "reserved");
    await setPause(t, true);
    assert.equal((await readRun(t, nextId)).state, "cancelled");
    const control = await t.run((ctx) =>
      ctx.db.query("modelControlState").unique(),
    );
    assert.equal(control.globalPauseGeneration, 2);
  }
  zeroCalls();
});

test("an inconsistent run neither blocks the pause nor reaches a call", async () => {
  const room = await setup();
  const { t } = room;
  const brokenId = await reserved(room, "broken", NOW - 1);
  const runId = await reserved(room, "reserved");
  const { reservationId } = await readRun(t, brokenId);
  await patch(t, "usageReservations", reservationId, {
    reservedUnits: WORST * 5,
  });
  const broken = await readRun(t, brokenId);
  await setPause(t, true);
  assert.deepEqual(await readRun(t, brokenId), broken);
  assert.equal((await readRun(t, runId)).state, "cancelled");
  assert.deepEqual(await holds(t), [
    ["global", WORST],
    ["agent", WORST],
  ]);
  await assert.rejects(
    begin(t, brokenId),
    (error) => error.code === "reservation_account_underflow",
  );
  assert.equal((await readRun(t, brokenId)).modelCallCount, 0);
});

test("the pause works before any configuration, account, or run exists", async () => {
  const t = makeTest();
  await setPause(t, true);
  await setPause(t, true, LATER + 1);
  const control = await t.run((ctx) =>
    ctx.db.query("modelControlState").unique(),
  );
  assert.equal(control.globalPaused, true);
  assert.equal(control.globalPauseGeneration, 1);
  assert.deepEqual((await snapshot(t)).usageAccounts, []);
});
