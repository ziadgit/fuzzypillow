import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import {
  checkWakeBudget,
  reserveWakeBudget,
} from "../.artifacts/convex/wakeBudget.mjs";
import { setUsageAccountLimit } from "../.artifacts/convex/wakeConfiguration.mjs";
import { insertClaimedAgentRun } from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const adminId = "user_01recordedadmin";
const revokedId = "user_01recordedrevoked";
const owner = "user_01recordedowner";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const TODAY = "2026-12-28";
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const GLOBAL_DEFAULT = WORST * 10;
const AGENT_DEFAULT = WORST * 5;
const TABLES = [
  "agents",
  "agentRuns",
  "usageAccounts",
  "usageReservations",
  "usageLimitAdjustments",
  "modelConfiguration",
  "modelControlState",
];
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
const unavailable = { outcome: "blocked", reason: "budget_unavailable" };
const limitReference = makeFunctionReference(
  "wakeAdminBrowser:setUsageAccountLimit",
);

const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });
const adminResolver = async () => ({
  subjectId: adminId,
  accountState: "active",
});
const publish = (t, args) => as(t, adminId).mutation(limitReference, args);
const change = (t, args, now = NOW) =>
  t.mutation((ctx) =>
    setUsageAccountLimit(
      ctx,
      adminResolver,
      { reason: "admin_adjustment", ...args },
      now,
    ),
  );
const snapshot = (t) =>
  t.run(async (ctx) =>
    Object.fromEntries(
      await Promise.all(
        TABLES.map(async (table) => [table, await ctx.db.query(table).take(50)]),
      ),
    ),
  );
const addAgent = (t, status = "active") =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
const setup = async ({ configured = true } = {}) => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
  });
  await t.mutation(async (ctx) => {
    for (const subjectId of [adminId, revokedId]) {
      const revoked = subjectId === revokedId;
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: revoked ? "revoked" : "active",
        grantSource: "admin_action",
        grantedBy: adminId,
        ...(revoked ? { revokedAt: 2, revokedBy: adminId } : {}),
        createdAt: 1,
      });
    }
    if (!configured) return;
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
      globalHardLimitUnitsPerPeriod: GLOBAL_DEFAULT,
      perAgentHardLimitUnitsPerPeriod: AGENT_DEFAULT,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: 30_000,
      updatedAt: 1,
      updatedBy: "subject:configurer",
    });
  });
  return { t, agentId: await addAgent(t) };
};
const reserve = (t, agentId, now = NOW) =>
  t.mutation(async (ctx) => {
    const count = (await ctx.db.query("agentRuns").take(50)).length;
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey: `request:${count}`,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload: { promptVersion: "fuzzypillow-wake-v1", profile },
      },
      now,
    );
    return reserveWakeBudget(ctx, runId, now);
  });
const check = (t, agentId) =>
  t.run((ctx) => checkWakeBudget(ctx, agentId, NOW));
const patchAccount = (t, scope, patch) =>
  t.mutation(async (ctx) => {
    const accounts = await ctx.db.query("usageAccounts").take(50);
    const account = accounts.find((candidate) => candidate.scope === scope);
    await ctx.db.patch("usageAccounts", account._id, patch);
  });
const targets = (agentId) => [
  [{ scope: "global" }, GLOBAL_DEFAULT],
  [{ scope: "agent", agentId }, AGENT_DEFAULT],
];
const failure = async (operation) => {
  const error = await operation.then(
    () => assert.fail("the mutation must reject"),
    (rejection) => rejection,
  );
  return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
};

let originalFetch;
let originalClientId;
let networkCalls;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in account-limit tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("creates, updates, and restores only the selected account", async () => {
  for (const index of [0, 1]) {
    const { t, agentId } = await setup();
    const [target, original] = targets(agentId)[index];
    const before = await snapshot(t);

    assert.deepEqual(await change(t, { ...target, hardLimitUnits: 0 }), {
      state: "created",
      periodKey: TODAY,
      previousHardLimitUnits: original,
      hardLimitUnits: 0,
    });
    const created = await snapshot(t);
    const [{ _id, _creationTime, ...account }, ...others] =
      created.usageAccounts;
    assert.deepEqual(others, []);
    assert.deepEqual(account, {
      ...target,
      periodKey: TODAY,
      currency: "usd",
      minorUnitScale: 100,
      hardLimitUnits: 0,
      reservedUnits: 0,
      settledUnits: 0,
      breached: false,
      hardLimitUpdatedAt: NOW,
      hardLimitUpdatedBy: adminId,
      updatedAt: NOW,
    });
    assert.deepEqual(await check(t, agentId), unavailable);

    assert.deepEqual(
      await change(
        t,
        { ...target, hardLimitUnits: original, reason: "demo_budget_probe" },
        NOW + 1,
      ),
      {
        state: "updated",
        periodKey: TODAY,
        previousHardLimitUnits: 0,
        hardLimitUnits: original,
      },
    );
    assert.equal((await check(t, agentId)).outcome, "available");
    const after = await snapshot(t);
    assert.deepEqual(after.usageAccounts, [
      {
        ...created.usageAccounts[0],
        hardLimitUnits: original,
        hardLimitUpdatedAt: NOW + 1,
        updatedAt: NOW + 1,
      },
    ]);
    assert.deepEqual(
      after.usageLimitAdjustments[0],
      created.usageLimitAdjustments[0],
    );
    const audit = {
      ...target,
      periodKey: TODAY,
      currency: "usd",
      minorUnitScale: 100,
      changedBy: adminId,
    };
    assert.deepEqual(
      after.usageLimitAdjustments.map(
        ({ _id: _row, _creationTime: _time, ...row }) => row,
      ),
      [
        {
          ...audit,
          previousHardLimitUnits: original,
          newHardLimitUnits: 0,
          reason: "admin_adjustment",
          changedAt: NOW,
        },
        {
          ...audit,
          previousHardLimitUnits: 0,
          newHardLimitUnits: original,
          reason: "demo_budget_probe",
          changedAt: NOW + 1,
        },
      ],
    );
    assert.deepEqual(
      { ...after, usageAccounts: [], usageLimitAdjustments: [] },
      before,
    );
  }
});

test("accepts exactly the committed units and refuses one fewer", async () => {
  for (const index of [0, 1]) {
    const { t, agentId } = await setup();
    const [target] = targets(agentId)[index];
    assert.equal((await reserve(t, agentId)).outcome, "reserved");
    await patchAccount(t, target.scope, { settledUnits: 40 });
    const before = await snapshot(t);
    const committed = WORST + 40;

    await assert.rejects(
      change(t, { ...target, hardLimitUnits: committed - 1 }),
      { code: "account_limit_invalid" },
    );
    assert.deepEqual(await snapshot(t), before);

    await change(t, { ...target, hardLimitUnits: committed });
    const after = await snapshot(t);
    assert.deepEqual(
      after.usageAccounts,
      before.usageAccounts.map((account) =>
        account.scope === target.scope
          ? {
              ...account,
              hardLimitUnits: committed,
              hardLimitUpdatedAt: NOW,
              hardLimitUpdatedBy: adminId,
              updatedAt: NOW,
            }
          : account,
      ),
    );
    assert.deepEqual(after.usageReservations, before.usageReservations);
    assert.deepEqual(after.agentRuns, before.agentRuns);
    assert.deepEqual(await reserve(t, agentId), unavailable);
  }
});

test("only a limit that covers a breach clears it, on that account alone", async () => {
  const { t, agentId } = await setup();
  await reserve(t, agentId);
  for (const scope of ["global", "agent"]) {
    await patchAccount(t, scope, {
      reservedUnits: 0,
      settledUnits: 5000,
      breached: true,
    });
  }
  const breaches = async () =>
    (await snapshot(t)).usageAccounts.map((account) => account.breached);

  await assert.rejects(change(t, { scope: "global", hardLimitUnits: 4999 }), {
    code: "account_limit_invalid",
  });
  assert.deepEqual(await breaches(), [true, true]);
  await change(t, { scope: "global", hardLimitUnits: 5000 + WORST });
  assert.deepEqual(await breaches(), [false, true]);
  assert.deepEqual(await reserve(t, agentId), unavailable);
  await change(t, { scope: "agent", agentId, hardLimitUnits: 5000 + WORST });
  assert.deepEqual(await breaches(), [false, false]);
  assert.equal((await snapshot(t)).usageLimitAdjustments.length, 2);
});

test("leaves other agents and other periods alone", async () => {
  const { t, agentId } = await setup();
  const otherId = await addAgent(t);
  await change(t, { scope: "agent", agentId, hardLimitUnits: 7 }, NOW - DAY);
  await change(t, { scope: "agent", agentId: otherId, hardLimitUnits: 8 });
  await change(t, { scope: "agent", agentId, hardLimitUnits: 9 });
  const { usageAccounts } = await snapshot(t);
  assert.deepEqual(
    usageAccounts.map((account) => [
      account.agentId,
      account.periodKey,
      account.hardLimitUnits,
    ]),
    [
      [agentId, "2026-12-27", 7],
      [otherId, TODAY, 8],
      [agentId, TODAY, 9],
    ],
  );
});

test("rejects invalid values, scopes, reasons, and agents without a write", async () => {
  const { t, agentId } = await setup();
  const deletedId = await addAgent(t, "deleted");
  const before = await snapshot(t);
  const valid = { scope: "global", hardLimitUnits: 1 };
  for (const args of [
    ...[-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1", null].map(
      (hardLimitUnits) => ({ ...valid, hardLimitUnits }),
    ),
    { ...valid, scope: "room" },
    { ...valid, reason: "because" },
    { ...valid, agentId },
    { ...valid, scope: "agent" },
    { ...valid, scope: "agent", agentId: "not-an-id" },
    { ...valid, scope: "agent", agentId: before.modelConfiguration[0]._id },
    { ...valid, scope: "agent", agentId: deletedId },
  ]) {
    const error = await failure(
      publish(t, { reason: "admin_adjustment", ...args }),
    );
    assert.equal(error.code, "account_limit_invalid", JSON.stringify(args));
  }
  const missingId = await addAgent(t);
  await t.mutation((ctx) => ctx.db.delete("agents", missingId));
  await assert.rejects(
    change(t, { ...valid, scope: "agent", agentId: missingId }),
    { code: "account_limit_invalid" },
  );
  assert.deepEqual(await snapshot(t), before);
});

test("fails closed without configuration or on a currency mismatch", async () => {
  const bare = await setup({ configured: false });
  const { t, agentId } = await setup();
  await reserve(t, agentId);
  for (const index of [0, 1]) {
    const [bareTarget] = targets(bare.agentId)[index];
    await assert.rejects(change(bare.t, { ...bareTarget, hardLimitUnits: 1 }), {
      code: "configuration_missing",
    });
    const [target] = targets(agentId)[index];
    for (const mismatch of [{ currency: "eur" }, { minorUnitScale: 1000 }]) {
      const original = { currency: "usd", minorUnitScale: 100 };
      await patchAccount(t, target.scope, mismatch);
      const before = await snapshot(t);
      await assert.rejects(change(t, { ...target, hardLimitUnits: 9000 }), {
        code: "usage_account_config_mismatch",
      });
      assert.deepEqual(await snapshot(t), before);
      await patchAccount(t, target.scope, original);
    }
  }
  const { usageAccounts, usageLimitAdjustments } = await snapshot(bare.t);
  assert.deepEqual([usageAccounts, usageLimitAdjustments], [[], []]);
});

test("concurrent changes each audit the limit they replaced", async () => {
  const { t } = await setup();
  await Promise.all(
    [10, 20].map((hardLimitUnits) =>
      change(t, { scope: "global", hardLimitUnits }),
    ),
  );
  const { usageAccounts, usageLimitAdjustments } = await snapshot(t);
  assert.equal(usageAccounts.length, 1);
  const [first, second] = usageLimitAdjustments;
  assert.equal(first.previousHardLimitUnits, GLOBAL_DEFAULT);
  assert.equal(second.previousHardLimitUnits, first.newHardLimitUnits);
  assert.equal(usageAccounts[0].hardLimitUnits, second.newHardLimitUnits);
});

test("the published mutation serves an admin and denies everyone else alike", async () => {
  const { t, agentId } = await setup();
  const before = await snapshot(t);
  for (const caller of [
    t,
    as(t, owner),
    as(t, revokedId),
    as(t, adminId, "https://example.com/other-issuer"),
  ]) {
    for (const args of [
      { scope: "global", hardLimitUnits: 1, reason: "admin_adjustment" },
      { scope: "agent", agentId, hardLimitUnits: 1, reason: "admin_adjustment" },
      { scope: "agent", agentId: "unknown", hardLimitUnits: -1, reason: "x" },
    ]) {
      assert.deepEqual(await failure(caller.mutation(limitReference, args)), {
        code: "denied",
        message: "administrator authorization is required",
      });
    }
  }
  assert.deepEqual(await snapshot(t), before);

  const result = await publish(t, {
    scope: "agent",
    agentId,
    hardLimitUnits: 12,
    reason: "admin_adjustment",
  });
  assert.deepEqual(
    [result.state, result.previousHardLimitUnits, result.hardLimitUnits],
    ["created", AGENT_DEFAULT, 12],
  );
  const { usageAccounts, usageLimitAdjustments } = await snapshot(t);
  assert.equal(usageAccounts[0].hardLimitUpdatedBy, adminId);
  assert.equal(usageLimitAdjustments[0].changedBy, adminId);
});
