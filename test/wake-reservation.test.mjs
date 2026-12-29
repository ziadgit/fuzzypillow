import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  claimOwnerWake,
  OWNER_WAKE_PROMPT_VERSION,
} from "../.artifacts/convex/wakeClaim.mjs";
import {
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { assembleWakePrompt } from "../.artifacts/convex/wakePrompt.mjs";
import {
  PROMPT_OVERBOUND_SUMMARY,
  reserveClaimedRun,
} from "../.artifacts/convex/wakeReservation.mjs";
import { getCounters } from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const LATER = NOW + 1_000;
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

const insertAgent = (t, displayName = "Quiet Reader") =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName,
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
const claim = async (t, agentId) => {
  const result = await t.mutation((ctx) =>
    claimOwnerWake(
      ctx,
      async () => ({ subjectId: owner, accountState: "active" }),
      { agentId, requestKey: "wake" },
      NOW,
      true,
    ),
  );
  assert.equal(result.outcome, "claimed");
  return result.runId;
};
const setup = async () => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  const configurationId = await t.mutation(async (ctx) => {
    for (const index of [1, 2]) {
      const url = `https://example.com/${index}`;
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
      });
    }
    return ctx.db.insert("modelConfiguration", {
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
      perAgentDailyActionLimit: 3,
      updatedAt: 1,
      updatedBy: "subject:admin",
    });
  });
  const agentId = await insertAgent(t);
  return { t, configurationId, agentId, runId: await claim(t, agentId) };
};
const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
const setPause = (t, paused) =>
  t.mutation((ctx) => setGlobalModelPause(ctx, paused, "subject:admin", NOW));
const reserve = (t, runId, now = LATER) =>
  t.mutation((ctx) => reserveClaimedRun(ctx, runId, now));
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

/** The run ends with exactly `ending` added, and nothing else is written. */
const assertEnded = async (t, runId, reason, ending) => {
  const before = await snapshot(t);
  assert.deepEqual(await reserve(t, runId), { outcome: "blocked", reason });
  const ended = {
    ...before,
    agentRuns: before.agentRuns.map((run) =>
      run._id === runId
        ? { ...run, ...ending, updatedAt: LATER, finishedAt: LATER }
        : run,
    ),
  };
  assert.deepEqual(await snapshot(t), ended);
  assert.deepEqual(await reserve(t, runId, LATER + 1), {
    outcome: "not_claimed",
    state: ending.state,
  });
  assert.deepEqual(await snapshot(t), ended);
  zeroCalls();
};

test("a prompt that fits reserves the run and debits both accounts once", async () => {
  const { t, runId } = await setup();
  const claimed = await readRun(t, runId);
  const result = await reserve(t, runId);
  assert.equal(result.outcome, "reserved");
  assert.deepEqual(await readRun(t, runId), {
    ...claimed,
    state: "reserved",
    reservationId: result.reservationId,
    globalPauseGeneration: 0,
    updatedAt: LATER,
  });
  const after = await snapshot(t);
  assert.deepEqual(
    after.usageAccounts.map(({ scope, reservedUnits }) => [scope, reservedUnits]),
    [
      ["global", WORST],
      ["agent", WORST],
    ],
  );
  assert.equal(after.usageReservations.length, 1);
  assert.equal(after.usageReservations[0].runId, runId);
  assert.equal(after.usageReservations[0].state, "held");

  assert.deepEqual(await reserve(t, runId, LATER + 1), {
    outcome: "not_claimed",
    state: "reserved",
  });
  assert.deepEqual(await snapshot(t), after);
  zeroCalls();
});

test("concurrent attempts on one run reserve once", async () => {
  const { t, runId } = await setup();
  const results = await Promise.all([reserve(t, runId), reserve(t, runId)]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "not_claimed",
    "reserved",
  ]);
  const { usageAccounts, usageReservations } = await snapshot(t);
  assert.equal(usageReservations.length, 1);
  assert.ok(usageAccounts.every(({ reservedUnits }) => reservedUnits === WORST));
});

test("the pause generation current at reservation is recorded", async () => {
  const { t } = await setup();
  await setPause(t, true);
  await setPause(t, false);
  const runId = await claim(t, await insertAgent(t, "Other Reader"));
  assert.equal((await reserve(t, runId)).outcome, "reserved");
  assert.equal((await readRun(t, runId)).globalPauseGeneration, 1);
});

test("a pause that missed the claimed run still cancels it here", async () => {
  const { t, runId } = await setup();
  // Written directly, as if the pause had not reached this run.
  await t.mutation((ctx) =>
    ctx.db.insert("modelControlState", {
      singletonKey: "modelControl",
      globalPaused: true,
      globalPauseGeneration: 1,
      updatedAt: NOW,
      updatedBy: "subject:admin",
    }),
  );
  await assertEnded(t, runId, "wake_paused", {
    state: "cancelled",
    failureCode: "paused",
  });
});

test("an over-bound prompt fails before the budget is considered", async () => {
  const { t, configurationId, runId } = await setup();
  await patch(t, "modelConfiguration", configurationId, {
    maxInputTokensPerCall: 10,
    globalHardLimitUnitsPerPeriod: 1,
  });
  await assertEnded(t, runId, "prompt_overbound", {
    state: "failed",
    failureCode: "prompt_overbound",
    resultSummary: PROMPT_OVERBOUND_SUMMARY,
  });
});

test("budget lost after the claim fails the run with no partial debit", async () => {
  for (const scope of ["global", "agent"]) {
    const { t, agentId, runId } = await setup();
    const otherRunId = await claim(t, await insertAgent(t, "Other Reader"));
    assert.equal((await reserve(t, otherRunId)).outcome, "reserved");
    await t.mutation(async (ctx) => {
      const accounts = await ctx.db.query("usageAccounts").take(5);
      const globalAccount = accounts.find((row) => row.scope === "global");
      if (scope === "global") {
        await ctx.db.patch("usageAccounts", globalAccount._id, {
          hardLimitUnits: WORST * 2 - 1,
        });
        return;
      }
      const { _id, _creationTime, ...fields } = globalAccount;
      await ctx.db.insert("usageAccounts", {
        ...fields,
        scope: "agent",
        agentId,
        reservedUnits: 0,
        hardLimitUnits: WORST - 1,
      });
    });
    await assertEnded(t, runId, "budget_unavailable", {
      state: "failed",
      failureCode: "budget_unavailable",
    });
  }
});

test("configuration lost after the claim fails the run", async () => {
  const removed = await setup();
  await removed.t.mutation((ctx) =>
    ctx.db.delete("modelConfiguration", removed.configurationId),
  );
  const invalid = await setup();
  await patch(invalid.t, "modelConfiguration", invalid.configurationId, {
    maxInputTokensPerCall: 0.5,
  });
  for (const { t, runId } of [removed, invalid]) {
    await assertEnded(t, runId, "configuration_missing", {
      state: "failed",
      failureCode: "configuration_missing",
    });
  }
});

test("a run in any other state is left unchanged", async () => {
  const { t, runId } = await setup();
  for (const state of [
    "reserved",
    "calling",
    "succeeded",
    "passed",
    "failed",
    "usage_unknown",
    "cancelled",
  ]) {
    await patch(t, "agentRuns", runId, { state });
    const before = await snapshot(t);
    assert.deepEqual(await reserve(t, runId), { outcome: "not_claimed", state });
    assert.deepEqual(await snapshot(t), before);
  }
  zeroCalls();
});

test("the prompt uses the stored payload and candidate order, not later edits", async () => {
  // Order decides which record must fit, so a long first record is over-bound
  // exactly when it leads the snapshot.
  const { t, configurationId, agentId, runId } = await setup();
  const { candidateArticleIds } = await readRun(t, runId);
  const [first, second] = await t.run((ctx) =>
    Promise.all(
      candidateArticleIds.map((id) => ctx.db.get("candidateArticles", id)),
    ),
  );
  const claimPayload = { promptVersion: OWNER_WAKE_PROMPT_VERSION, profile };
  const { prompt } = assembleWakePrompt(claimPayload, [second], 300_000);
  await patch(t, "modelConfiguration", configurationId, {
    maxInputTokensPerCall: Math.ceil(
      prompt.length / wakeLimits.PROMPT_CHARS_PER_TOKEN_CONSERVATIVE,
    ),
  });
  await patch(t, "candidateArticles", first._id, { title: "Long ".repeat(50) });
  await patch(t, "agents", agentId, {
    findMe: "f".repeat(280),
    advancedPersonality: "p".repeat(1_000),
  });

  const leading = await t.mutation(async (ctx) => {
    const { _id, _creationTime, ...run } = await ctx.db.get("agentRuns", runId);
    return ctx.db.insert("agentRuns", { ...run, requestKey: "long-first" });
  });
  await patch(t, "agentRuns", runId, {
    candidateArticleIds: [second._id, first._id],
  });
  // The edited profile alone would overflow this bound.
  assert.equal((await reserve(t, runId)).outcome, "reserved");
  assert.deepEqual((await readRun(t, runId)).claimPayload, claimPayload);
  assert.deepEqual(await reserve(t, leading), {
    outcome: "blocked",
    reason: "prompt_overbound",
  });
});

test("a missing run or candidate and an invalid time throw without a write", async () => {
  const { t, agentId, runId } = await setup();
  await assert.rejects(
    reserve(t, runId, 1.5),
    (error) => error.code === "invalid_wake_model_field",
  );
  const [articleId] = (await readRun(t, runId)).candidateArticleIds;
  await t.mutation((ctx) => ctx.db.delete("candidateArticles", articleId));
  const before = await snapshot(t);
  await assert.rejects(
    reserve(t, runId),
    (error) => error.code === "invalid_candidate_snapshot",
  );
  assert.deepEqual(await snapshot(t), before);

  await t.mutation((ctx) => ctx.db.delete("agentRuns", runId));
  await assert.rejects(
    reserve(t, runId),
    (error) => error.code === "invalid_reservation_run",
  );
  assert.equal((await snapshot(t)).agents[0]._id, agentId);
});
