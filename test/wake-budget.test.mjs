import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  checkWakeBudget,
  reserveWakeBudget,
} from "../.artifacts/convex/wakeBudget.mjs";
import {
  ensureUsageAccount,
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const makeTest = () =>
  convexTest(schema, { "_generated/api.js": async () => ({}) });
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const TODAY = "2026-12-28";
const YESTERDAY = "2026-12-27";
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const configuration = (overrides = {}) => ({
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
});
const unavailable = { outcome: "blocked", reason: "budget_unavailable" };
const unconfigured = { outcome: "blocked", reason: "configuration_missing" };

const configure = (t, overrides) =>
  t.mutation((ctx) =>
    ctx.db.insert("modelConfiguration", configuration(overrides)),
  );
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
const insertRun = async (t, agentId) => {
  requests += 1;
  const requestKey = `request:${requests}`;
  const { runId } = await t.mutation((ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload: {
          promptVersion: "fuzzypillow-wake-v1",
          profile: { findMe: "Find small-web writing.", tasteControls },
        },
      },
      NOW,
    ),
  );
  return runId;
};
const setup = async (overrides) => {
  const t = makeTest();
  await configure(t, overrides);
  const agentId = await insertAgent(t);
  return { t, agentId, runId: await insertRun(t, agentId) };
};
const check = (t, agentId, now = NOW) =>
  t.run((ctx) => checkWakeBudget(ctx, agentId, now));
const reserve = (t, runId, now = NOW) =>
  t.mutation((ctx) => reserveWakeBudget(ctx, runId, now));
const insertAccount = (t, { patch, ...input }) =>
  t.mutation(async (ctx) => {
    const { accountId } = await ensureUsageAccount(
      ctx,
      {
        periodKey: TODAY,
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: WORST * 10,
        updatedBy: "subject:admin",
        ...input,
      },
      1,
    );
    if (patch !== undefined) {
      await ctx.db.patch("usageAccounts", accountId, patch);
    }
    return accountId;
  });
const insertHold = (t, runId, accountIds, state = "held", count = 1) =>
  t.mutation(async (ctx) => {
    for (let index = 0; index < count; index += 1) {
      await ctx.db.insert("usageReservations", {
        runId,
        accountIds,
        state,
        reservedUnits: 1,
        currency: "usd",
        minorUnitScale: 100,
        providerPriceVersion: "price-v1",
        inputPricePerMillionMinorUnits: 1000,
        outputPricePerMillionMinorUnits: 1000,
        modelCallTimeoutMs: 30_000,
        createdAt: 1,
        updatedAt: 1,
      });
    }
  });
const ledger = (t) =>
  t.run(async (ctx) => ({
    accounts: await ctx.db.query("usageAccounts").take(500),
    reservations: await ctx.db.query("usageReservations").take(500),
  }));
const assertRefused = async (t, agentId, runId, expected, now = NOW) => {
  const before = await ledger(t);
  assert.deepEqual(await check(t, agentId, now), expected);
  assert.deepEqual(await reserve(t, runId, now), expected);
  assert.deepEqual(await ledger(t), before);
};

test("the preflight writes nothing and the reservation debits both accounts", async () => {
  const { t, agentId, runId } = await setup();
  const capacity = await check(t, agentId);
  assert.equal(capacity.outcome, "available");
  assert.equal(capacity.worstCaseUnits, WORST);
  assert.deepEqual(await ledger(t), { accounts: [], reservations: [] });

  const result = await reserve(t, runId);
  assert.equal(result.outcome, "reserved");
  const { accounts, reservations } = await ledger(t);
  assert.deepEqual(
    accounts.map((account) => [
      account.scope,
      account.agentId,
      account.periodKey,
      account.hardLimitUnits,
      account.reservedUnits,
      account.settledUnits,
      account.breached,
      account.hardLimitUpdatedBy,
    ]),
    [
      ["global", undefined, TODAY, WORST * 10, WORST, 0, false, "subject:admin"],
      ["agent", agentId, TODAY, WORST * 5, WORST, 0, false, "subject:admin"],
    ],
  );
  const { _id, _creationTime, ...stored } = reservations[0];
  assert.equal(reservations.length, 1);
  assert.equal(_id, result.reservationId);
  assert.deepEqual(stored, {
    runId,
    accountIds: accounts.map((account) => account._id),
    state: "held",
    reservedUnits: WORST,
    currency: "usd",
    minorUnitScale: 100,
    providerPriceVersion: "price-v1",
    inputPricePerMillionMinorUnits: 1000,
    outputPricePerMillionMinorUnits: 1000,
    modelCallTimeoutMs: 30_000,
    createdAt: NOW,
    updatedAt: NOW,
  });
});

test("a repeat returns the first reservation even after the configuration changes", async () => {
  const { t, runId } = await setup();
  const [first, second] = await Promise.all([
    reserve(t, runId),
    reserve(t, runId),
  ]);
  assert.deepEqual([first.outcome, second.outcome].sort(), [
    "existing",
    "reserved",
  ]);
  assert.equal(first.reservationId, second.reservationId);
  const before = await ledger(t);

  await t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").first();
    await ctx.db.patch("modelConfiguration", stored._id, {
      priceVersion: "price-v2",
      inputPricePerMillionMinorUnits: 9000,
      modelCallTimeoutMs: 60_000,
    });
  });
  assert.equal((await reserve(t, runId)).outcome, "existing");
  await t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").first();
    await ctx.db.delete("modelConfiguration", stored._id);
  });
  assert.equal((await reserve(t, runId, NOW + DAY)).outcome, "existing");
  assert.deepEqual(await ledger(t), before);
});

test("concurrent reservations stop exactly at the global cap", async () => {
  const { t, runId } = await setup({
    globalHardLimitUnitsPerPeriod: WORST * 2,
  });
  const runIds = [runId];
  for (let index = 0; index < 3; index += 1) {
    runIds.push(await insertRun(t, await insertAgent(t)));
  }
  const results = await Promise.all(runIds.map((id) => reserve(t, id)));
  assert.equal(results.filter((r) => r.outcome === "reserved").length, 2);
  assert.deepEqual(
    results.filter((r) => r.outcome !== "reserved"),
    [unavailable, unavailable],
  );
  const { accounts, reservations } = await ledger(t);
  assert.equal(reservations.length, 2);
  assert.equal(accounts.length, 3);
  assert.equal(
    accounts.find((account) => account.scope === "global").reservedUnits,
    WORST * 2,
  );
});

test("concurrent reservations stop exactly at one agent's cap", async () => {
  const { t, agentId, runId } = await setup({
    perAgentHardLimitUnitsPerPeriod: WORST * 2 + 1,
  });
  const runIds = [
    runId,
    await insertRun(t, agentId),
    await insertRun(t, agentId),
  ];
  const results = await Promise.all(runIds.map((id) => reserve(t, id)));
  assert.equal(results.filter((r) => r.outcome === "reserved").length, 2);
  const { accounts } = await ledger(t);
  assert.deepEqual(
    accounts.map((account) => account.reservedUnits),
    [WORST * 2, WORST * 2],
  );
  assert.equal(
    (await reserve(t, await insertRun(t, await insertAgent(t)))).outcome,
    "reserved",
  );
});

test("a limit below one worst-case call refuses without creating accounts", async () => {
  for (const field of [
    "globalHardLimitUnitsPerPeriod",
    "perAgentHardLimitUnitsPerPeriod",
  ]) {
    const { t, agentId, runId } = await setup({ [field]: WORST - 1 });
    await assertRefused(t, agentId, runId, unavailable);
  }
});

test("either account being exhausted or breached blocks with no partial debit", async () => {
  for (const patch of [
    { settledUnits: WORST * 9, reservedUnits: 1 },
    { breached: true },
  ]) {
    for (const scope of ["global", "agent"]) {
      const { t, agentId, runId } = await setup();
      const scoped = (name) =>
        name === "agent" ? { scope: name, agentId } : { scope: name };
      await insertAccount(t, { ...scoped(scope), patch });
      await insertAccount(t, scoped(scope === "agent" ? "global" : "agent"));
      await assertRefused(t, agentId, runId, unavailable);

      const other = await reserve(t, await insertRun(t, await insertAgent(t)));
      assert.equal(
        other.outcome,
        scope === "global" ? "blocked" : "reserved",
        `${scope} ${JSON.stringify(patch)}`,
      );
    }
  }
});

test("an existing account keeps its own limit over the configured default", async () => {
  const { t, agentId, runId } = await setup();
  await insertAccount(t, { scope: "agent", agentId, hardLimitUnits: 0 });
  await assertRefused(t, agentId, runId, unavailable);
});

test("an unresolved prior-period hold blocks every agent and keeps its balance", async () => {
  for (const state of ["held", "unknown"]) {
    const { t, agentId, runId } = await setup();
    const { reservationId } = await reserve(t, runId, NOW - DAY);
    await t.mutation((ctx) =>
      ctx.db.patch("usageReservations", reservationId, { state }),
    );
    await assertRefused(t, agentId, await insertRun(t, agentId), unavailable);
    const otherAgentId = await insertAgent(t);
    const otherRunId = await insertRun(t, otherAgentId);
    await assertRefused(t, otherAgentId, otherRunId, unavailable);

    await t.mutation((ctx) =>
      ctx.db.patch("usageReservations", reservationId, { state: "released" }),
    );
    assert.equal((await reserve(t, otherRunId)).outcome, "reserved");
    const { accounts } = await ledger(t);
    assert.deepEqual(
      accounts
        .filter((account) => account.periodKey === YESTERDAY)
        .map((account) => account.reservedUnits),
      [WORST, WORST],
    );
  }
});

test("prior exposure on an agent account alone blocks only that agent", async () => {
  const { t, agentId, runId } = await setup();
  const accountId = await insertAccount(t, {
    scope: "agent",
    agentId,
    periodKey: YESTERDAY,
  });
  await insertHold(t, runId, [accountId], "unknown");
  assert.deepEqual(await check(t, agentId), unavailable);
  assert.equal((await check(t, await insertAgent(t))).outcome, "available");
});

test("the rollover scan passes at its bound and fails closed past it", async () => {
  const { t, agentId, runId } = await setup();
  const holdRunId = await insertRun(t, agentId);
  const accountIds = [
    await insertAccount(t, { scope: "global" }),
    await insertAccount(t, { scope: "agent", agentId }),
  ];
  const bound = wakeLimits.MAX_ROLLOVER_CARRY_SCAN;
  await insertHold(t, holdRunId, accountIds, "held", bound - 1);
  await insertHold(t, holdRunId, accountIds, "unknown");
  assert.equal((await check(t, agentId)).outcome, "available");
  await insertHold(t, holdRunId, accountIds, "unknown");
  await assertRefused(t, agentId, runId, unavailable);
});

test("a currency or precision mismatch on either account fails closed", async () => {
  for (const mismatch of [{ currency: "eur" }, { minorUnitScale: 1000 }]) {
    for (const scope of ["global", "agent"]) {
      const { t, agentId, runId } = await setup();
      await insertAccount(t, {
        scope,
        ...(scope === "agent" ? { agentId } : {}),
        ...mismatch,
      });
      await assertRefused(t, agentId, runId, unconfigured);
    }
  }
});

test("absent or unusable configuration fails closed", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  await assertRefused(t, agentId, await insertRun(t, agentId), unconfigured);

  for (const overrides of [
    { inputPricePerMillionMinorUnits: -1 },
    { outputPricePerMillionMinorUnits: 0.5 },
    { maxInputTokensPerCall: 1.5 },
    { maxOutputTokensPerCall: 0 },
    { globalHardLimitUnitsPerPeriod: -1 },
    { perAgentHardLimitUnitsPerPeriod: 10.5 },
    { minorUnitScale: 0 },
    { currency: " " },
    { priceVersion: "" },
    { modelCallTimeoutMs: wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS - 1 },
    { modelCallTimeoutMs: wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS + 1 },
    {
      maxInputTokensPerCall: Number.MAX_SAFE_INTEGER,
      inputPricePerMillionMinorUnits: Number.MAX_SAFE_INTEGER,
    },
  ]) {
    const invalid = await setup(overrides);
    await assertRefused(
      invalid.t,
      invalid.agentId,
      invalid.runId,
      unconfigured,
    );
  }
});

test("an absent or unrecognised period policy fails closed", async () => {
  for (const budgetPeriodPolicy of [undefined, "utc_week"]) {
    const { t, agentId } = await setup();
    // The schema refuses these values, so hand the reader a stored-looking copy.
    const result = await t.run((ctx) =>
      checkWakeBudget(
        {
          db: {
            query: (table) =>
              table === "modelConfiguration"
                ? {
                    withIndex: () => ({
                      unique: async () => configuration({ budgetPeriodPolicy }),
                    }),
                  }
                : ctx.db.query(table),
          },
        },
        agentId,
        NOW,
      ),
    );
    assert.deepEqual(result, unconfigured);
  }
});

test("a stored account with negative or fractional units is never debited", async () => {
  for (const patch of [
    { reservedUnits: -1 },
    { settledUnits: 0.5 },
    { hardLimitUnits: 10.5 },
  ]) {
    const { t, runId } = await setup();
    await insertAccount(t, { scope: "global", patch });
    const before = await ledger(t);
    await assert.rejects(reserve(t, runId), {
      code: "invalid_wake_model_field",
    });
    assert.deepEqual(await ledger(t), before);
  }
});

test("budget checks and reservations make no model call or fetch", () => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
