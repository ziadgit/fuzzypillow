import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import {
  insertClaimedAgentRun,
  releaseHeldUsageReservation,
} from "../.artifacts/convex/wakeModel.mjs";
import {
  markWakeUsageUnknown,
  settleWakeUsage,
} from "../.artifacts/convex/wakeSettlement.mjs";
import { getCounters } from "./doubles/index.mjs";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const LATER = NOW + 1_000;
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const OVER = { inputTokens: 400_000, outputTokens: 1_000 };
const OVER_UNITS = 401;

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const insertAgent = (t) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Quiet Reader",
      findMe: "Find thoughtful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
let requests = 0;
const reserve = (t, agentId, now = NOW) =>
  t.mutation(async (ctx) => {
    requests += 1;
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey: `request:${requests}`,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload: {
          promptVersion: "fuzzypillow-wake-v1",
          profile: { findMe: "Find small-web writing.", tasteControls },
        },
      },
      now,
    );
    return reserveWakeBudget(ctx, runId, now);
  });
const setup = async (overrides = {}) => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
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
      updatedAt: 1,
      updatedBy: "subject:admin",
      ...overrides,
    }),
  );
  const agentId = await insertAgent(t);
  const { outcome, reservationId } = await reserve(t, agentId);
  assert.equal(outcome, "reserved");
  return { t, agentId, reservationId };
};
const settle = (t, reservationId, usage, now = LATER) =>
  t.mutation((ctx) => settleWakeUsage(ctx, reservationId, usage, now));
const markUnknown = (t, reservationId, now = LATER) =>
  t.mutation((ctx) => markWakeUsageUnknown(ctx, reservationId, now));
const release = (t, reservationId) =>
  t.mutation((ctx) => releaseHeldUsageReservation(ctx, reservationId, LATER));
const ledger = (t) =>
  t.run(async (ctx) => ({
    accounts: await ctx.db.query("usageAccounts").take(50),
    reservations: await ctx.db.query("usageReservations").take(50),
  }));
const balances = async (t) =>
  (await ledger(t)).accounts.map((account) => [
    account.scope,
    account.reservedUnits,
    account.settledUnits,
    account.breached,
  ]);

test("settlement posts the same actual units to both accounts", async () => {
  for (const [usage, actualUnits] of [
    [{ inputTokens: 0, outputTokens: 0 }, 0],
    [{ inputTokens: 1, outputTokens: 1 }, 2],
    [{ inputTokens: 1_000, outputTokens: 1_001 }, 3],
    [{ inputTokens: 300_000, outputTokens: 500 }, WORST],
  ]) {
    const { t, reservationId } = await setup();
    const before = (await ledger(t)).reservations[0];
    assert.deepEqual(await settle(t, reservationId, usage), {
      state: "settled",
      actualUnits,
      breachedAccountIds: [],
    });
    assert.deepEqual(await balances(t), [
      ["global", 0, actualUnits, false],
      ["agent", 0, actualUnits, false],
    ]);
    const { accounts, reservations } = await ledger(t);
    assert.deepEqual(reservations, [
      {
        ...before,
        state: "settled",
        actualUnits,
        settledAt: LATER,
        updatedAt: LATER,
      },
    ]);
    assert.ok(accounts.every((account) => account.updatedAt === LATER));
  }
});

test("settlement removes only its own hold", async () => {
  const { t, agentId, reservationId } = await setup();
  await reserve(t, agentId);
  await reserve(t, await insertAgent(t));
  await settle(t, reservationId, { inputTokens: 1_000, outputTokens: 1_000 });
  assert.deepEqual(await balances(t), [
    ["global", WORST * 2, 2, false],
    ["agent", WORST, 2, false],
    ["agent", WORST, 0, false],
  ]);
});

test("a configuration change after the reservation does not change the price", async () => {
  const { t, reservationId } = await setup();
  await t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").first();
    await ctx.db.patch("modelConfiguration", stored._id, {
      priceVersion: "price-v2",
      inputPricePerMillionMinorUnits: 9_000,
      outputPricePerMillionMinorUnits: 9_000,
    });
  });
  const result = await settle(t, reservationId, {
    inputTokens: 100_000,
    outputTokens: 500,
  });
  assert.equal(result.actualUnits, 101);
});

test("each account is judged against its own limit after an overspend", async () => {
  for (const [globalLimit, agentLimit, breachedScopes] of [
    [OVER_UNITS + WORST, OVER_UNITS + WORST, []],
    [OVER_UNITS - 1, OVER_UNITS + WORST, ["global"]],
    [OVER_UNITS + WORST, OVER_UNITS - 1, ["agent"]],
    [OVER_UNITS - 1, OVER_UNITS - 1, ["global", "agent"]],
  ]) {
    const { t, agentId, reservationId } = await setup({
      globalHardLimitUnitsPerPeriod: globalLimit,
      perAgentHardLimitUnitsPerPeriod: agentLimit,
    });
    const result = await settle(t, reservationId, OVER);
    const { accounts, reservations } = await ledger(t);
    assert.deepEqual(result, {
      state: "settled",
      actualUnits: OVER_UNITS,
      overspendUnits: OVER_UNITS - WORST,
      breachedAccountIds: accounts
        .filter((account) => breachedScopes.includes(account.scope))
        .map((account) => account._id),
    });
    assert.deepEqual(await balances(t), [
      ["global", 0, OVER_UNITS, breachedScopes.includes("global")],
      ["agent", 0, OVER_UNITS, breachedScopes.includes("agent")],
    ]);
    assert.equal(reservations[0].actualUnits, OVER_UNITS);
    assert.equal(reservations[0].overspendUnits, OVER_UNITS - WORST);
    assert.equal(reservations[0].resolutionNote, "reserve_exceeded");

    assert.equal(
      (await reserve(t, agentId)).outcome,
      breachedScopes.length === 0 ? "reserved" : "blocked",
    );
    if (breachedScopes.length > 0) {
      assert.equal(
        (await reserve(t, await insertAgent(t))).outcome,
        breachedScopes.includes("global") ? "blocked" : "reserved",
      );
    }
  }
});

test("a later period opens fresh capacity and keeps the old breach", async () => {
  const { t, agentId, reservationId } = await setup({
    globalHardLimitUnitsPerPeriod: OVER_UNITS - 1,
    perAgentHardLimitUnitsPerPeriod: OVER_UNITS - 1,
  });
  await settle(t, reservationId, OVER);
  assert.equal((await reserve(t, agentId)).outcome, "blocked");
  assert.equal((await reserve(t, agentId, NOW + DAY)).outcome, "reserved");
  assert.deepEqual(await balances(t), [
    ["global", 0, OVER_UNITS, true],
    ["agent", 0, OVER_UNITS, true],
    ["global", WORST, 0, false],
    ["agent", WORST, 0, false],
  ]);
});

test("a small settlement does not clear an earlier breach", async () => {
  const { t, agentId, reservationId } = await setup();
  const second = await reserve(t, agentId);
  await t.mutation(async (ctx) => {
    const agentAccount = await ctx.db
      .query("usageAccounts")
      .withIndex("by_agentId_and_periodKey", (q) => q.eq("agentId", agentId))
      .unique();
    await ctx.db.patch("usageAccounts", agentAccount._id, {
      hardLimitUnits: OVER_UNITS + WORST - 1,
    });
  });
  const over = await settle(t, reservationId, OVER);
  assert.equal(over.breachedAccountIds.length, 1);
  const small = await settle(t, second.reservationId, {
    inputTokens: 0,
    outputTokens: 0,
  });
  assert.deepEqual(small.breachedAccountIds, over.breachedAccountIds);
  assert.deepEqual(await balances(t), [
    ["global", 0, OVER_UNITS, false],
    ["agent", 0, OVER_UNITS, true],
  ]);
});

test("a commitment exactly at the limit is not a breach", async () => {
  const { t, reservationId } = await setup({
    globalHardLimitUnitsPerPeriod: OVER_UNITS,
    perAgentHardLimitUnitsPerPeriod: OVER_UNITS,
  });
  const result = await settle(t, reservationId, OVER);
  assert.deepEqual(result.breachedAccountIds, []);
});

test("an unknown hold keeps its full amount across days and a rollover", async () => {
  const { t, agentId, reservationId } = await setup();
  const before = await ledger(t);
  assert.deepEqual(await markUnknown(t, reservationId), { state: "unknown" });
  const held = await ledger(t);
  assert.deepEqual(held.accounts, before.accounts);
  assert.deepEqual(held.reservations, [
    { ...before.reservations[0], state: "unknown", updatedAt: LATER },
  ]);

  for (const days of [1, 2, 40]) {
    const now = NOW + days * DAY;
    assert.equal((await reserve(t, agentId, now)).outcome, "blocked");
    assert.deepEqual(await markUnknown(t, reservationId, now), {
      state: "already_unknown",
    });
    assert.deepEqual(await settle(t, reservationId, OVER, now), {
      state: "not_held",
    });
  }
  assert.deepEqual(await release(t, reservationId), {
    state: "not_releasable",
  });
  assert.deepEqual(await ledger(t), held);
});

test("a settled or released reservation cannot be resolved again", async () => {
  const usage = { inputTokens: 1_000, outputTokens: 1_000 };
  for (const resolve of [(t, id) => settle(t, id, usage), release]) {
    const { t, reservationId } = await setup();
    await resolve(t, reservationId);
    const before = await ledger(t);
    assert.deepEqual(await settle(t, reservationId, OVER), {
      state: "not_held",
    });
    assert.deepEqual(await markUnknown(t, reservationId), {
      state: "not_held",
    });
    assert.deepEqual(await ledger(t), before);
  }
});

test("concurrent settlements post once", async () => {
  const { t, reservationId } = await setup();
  const usage = { inputTokens: 1_000, outputTokens: 1_000 };
  const results = await Promise.all([
    settle(t, reservationId, usage),
    settle(t, reservationId, usage),
  ]);
  assert.deepEqual(results.map((result) => result.state).sort(), [
    "not_held",
    "settled",
  ]);
  assert.deepEqual(await balances(t), [
    ["global", 0, 2, false],
    ["agent", 0, 2, false],
  ]);
});

test("invalid usage leaves the hold untouched", async () => {
  const { t, reservationId } = await setup();
  const before = await ledger(t);
  for (const usage of [
    { inputTokens: -1, outputTokens: 0 },
    { inputTokens: 0, outputTokens: 0.5 },
    { inputTokens: Number.NaN, outputTokens: 0 },
    { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 0 },
    { inputTokens: 1 },
  ]) {
    await assert.rejects(settle(t, reservationId, usage), {
      code: "invalid_wake_model_field",
    });
  }
  assert.deepEqual(await ledger(t), before);
});

test("negative, fractional, or missing stored units stop both writes", async () => {
  for (const [table, patch, code] of [
    ["usageAccounts", { settledUnits: -1 }, "invalid_wake_model_field"],
    ["usageAccounts", { reservedUnits: WORST + 0.5 }, "invalid_wake_model_field"],
    ["usageAccounts", { reservedUnits: WORST - 1 }, "reservation_account_underflow"],
    ["usageReservations", { reservedUnits: -1 }, "invalid_wake_model_field"],
    ["usageReservations", { reservedUnits: 0.5 }, "invalid_wake_model_field"],
  ]) {
    const { t, reservationId } = await setup();
    await t.mutation(async (ctx) => {
      // The agent account comes second, so a partial write would show.
      const rows = await ctx.db.query(table).take(2);
      await ctx.db.patch(table, rows.at(-1)._id, patch);
    });
    const before = await ledger(t);
    await assert.rejects(settle(t, reservationId, OVER), { code });
    await assert.rejects(markUnknown(t, reservationId), { code });
    assert.deepEqual(await ledger(t), before);
  }

  const { t, reservationId } = await setup();
  await t.mutation(async (ctx) => {
    const rows = await ctx.db.query("usageAccounts").take(2);
    await ctx.db.patch("usageAccounts", rows[1]._id, { hardLimitUnits: 10.5 });
  });
  const before = await ledger(t);
  await assert.rejects(settle(t, reservationId, OVER), {
    code: "invalid_wake_model_field",
  });
  assert.deepEqual(await ledger(t), before);
});

test("settlement and unknown holds make no model call or fetch", () => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
