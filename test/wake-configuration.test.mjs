import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  checkWakeBudget,
  reserveWakeBudget,
} from "../.artifacts/convex/wakeBudget.mjs";
import {
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { effectiveCooldownMs } from "../lib/es6/src/Rescript/Pacing.res.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const adminId = "user_01recordedadmin";
const revokedId = "user_01recordedrevoked";
const owner = "user_01recordedowner";
const SECRET = "sk-" + "or-fixture-000";
const DENIED = {
  code: "denied",
  message: "administrator authorization is required",
};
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
const input = (overrides = {}) => ({
  providerLabel: "scripted-fake",
  inputPricePerMillionMinorUnits: 1000,
  outputPricePerMillionMinorUnits: 2000,
  currency: "usd",
  minorUnitScale: 100,
  maxInputTokensPerCall: 300_000,
  maxOutputTokensPerCall: 500,
  globalHardLimitUnitsPerPeriod: 3000,
  perAgentHardLimitUnitsPerPeriod: 1500,
  budgetPeriodPolicy: "utc_month",
  modelCallTimeoutMs: 30_000,
  perAgentDailyActionLimit: 2,
  ...overrides,
});
const pacing = {
  cooldownFloorMs: pacingLimits.MIN_COOLDOWN_FLOOR_MS + 1,
  maxThreadTurns: 2,
};
const without = (field) => {
  const { [field]: _omitted, ...rest } = input();
  return rest;
};

const configureReference = makeFunctionReference(
  "wakeAdminBrowser:configureModel",
);
const pauseReference = makeFunctionReference(
  "wakeAdminBrowser:setGlobalModelPause",
);
const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });
const configure = (t, args = input()) =>
  as(t, adminId).mutation(configureReference, args);
const pause = (t, paused) =>
  as(t, adminId).mutation(pauseReference, { paused });
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(50));
const snapshot = async (t) =>
  Object.fromEntries(
    await Promise.all(TABLES.map(async (table) => [table, await rows(t, table)])),
  );
const failure = async (operation) => {
  const error = await operation.then(
    () => assert.fail("the mutation must reject"),
    (rejection) => rejection,
  );
  return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
};

const setup = async () => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
  });
  const agentId = await t.mutation(async (ctx) => {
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
    return insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  return { t, agentId };
};
let requests = 0;
const claim = (t, agentId) =>
  t.mutation(async (ctx) => {
    requests += 1;
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey: `request:${requests}`,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload: { promptVersion: "fuzzypillow-wake-v1", profile },
      },
      Date.now(),
    );
    return runId;
  });
const reserve = async (t, agentId) => {
  const runId = await claim(t, agentId);
  return t.mutation((ctx) => reserveWakeBudget(ctx, runId, Date.now()));
};
const check = (t, agentId) =>
  t.run((ctx) => checkWakeBudget(ctx, agentId, Date.now()));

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
    throw new Error("network access is forbidden in configuration tests");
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

test("stores one whole configuration with a server-derived version and actor", async () => {
  const { t, agentId } = await setup();
  const { state, priceVersion } = await configure(t);
  assert.equal(state, "created");
  const [stored, ...others] = await rows(t, "modelConfiguration");
  assert.deepEqual(others, []);
  const { _id, _creationTime, updatedAt, ...fields } = stored;
  assert.deepEqual(fields, {
    ...input(),
    singletonKey: "wake",
    priceVersion,
    updatedBy: adminId,
  });
  assert.equal(Number.isSafeInteger(updatedAt), true);
  assert.equal((await check(t, agentId)).outcome, "available");
});

test("rejects each invalid field by name and writes nothing", async () => {
  const { t } = await setup();
  await configure(t);
  const before = await snapshot(t);
  const badIntegers = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null];
  const table = {
    providerLabel: ["", " ", 7, "a\nb", "x".repeat(23) + " ".repeat(80), SECRET, "a1".repeat(12)],
    inputPricePerMillionMinorUnits: badIntegers,
    outputPricePerMillionMinorUnits: badIntegers,
    currency: ["", "us d", "$", 7, "u".repeat(wakeLimits.MAX_CURRENCY_CHARS + 1)],
    minorUnitScale: [...badIntegers, 9, 20, 101],
    maxInputTokensPerCall: badIntegers,
    maxOutputTokensPerCall: badIntegers,
    globalHardLimitUnitsPerPeriod: badIntegers,
    perAgentHardLimitUnitsPerPeriod: badIntegers,
    budgetPeriodPolicy: ["", "utc_week", 1, null],
    modelCallTimeoutMs: [
      ...badIntegers,
      wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS - 1,
      wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS + 1,
    ],
    perAgentDailyActionLimit: badIntegers,
  };
  assert.deepEqual(Object.keys(table).sort(), Object.keys(input()).sort());
  for (const [field, values] of Object.entries(table)) {
    for (const value of values) {
      const error = await failure(configure(t, input({ [field]: value })));
      assert.equal(error.code, "config_invalid");
      assert.deepEqual(
        error.details.issues.map((issue) => issue.field),
        [field],
        `${field}: ${String(value)}`,
      );
    }
    if (field === "perAgentDailyActionLimit") continue;
    assert.deepEqual((await failure(configure(t, without(field)))).details, {
      issues: [{ field, message: "is required" }],
    });
  }
  assert.deepEqual(
    (await failure(configure(t, {}))).details.issues.map(({ field }) => field),
    Object.keys(input()).filter((field) => field !== "perAgentDailyActionLimit"),
  );
  const overflow = await failure(
    configure(
      t,
      input({
        inputPricePerMillionMinorUnits: Number.MAX_SAFE_INTEGER,
        maxInputTokensPerCall: Number.MAX_SAFE_INTEGER,
      }),
    ),
  );
  assert.equal(overflow.code, "config_invalid");
  assert.deepEqual(await snapshot(t), before);
});

test("accepts the boundary values and ordinary provider labels", async () => {
  const { t } = await setup();
  for (const overrides of [
    { modelCallTimeoutMs: wakeLimits.MIN_MODEL_CALL_TIMEOUT_MS },
    { modelCallTimeoutMs: wakeLimits.MAX_MODEL_CALL_TIMEOUT_MS },
    { minorUnitScale: 1 },
    { minorUnitScale: 1_000_000_000 },
    { budgetPeriodPolicy: "utc_day" },
    { providerLabel: "Vendor: family/risk-model-3.5 (small)" },
    { pacing: { cooldownFloorMs: pacingLimits.MIN_COOLDOWN_FLOOR_MS, maxThreadTurns: 1 } },
    {
      pacing: {
        cooldownFloorMs: pacingLimits.MAX_COOLDOWN_FLOOR_MS,
        maxThreadTurns: pacingLimits.MAX_THREAD_TURN_LIMIT_DOMAIN,
      },
    },
  ]) {
    await configure(t, input(overrides));
  }
});

test("rejects unknown and secret-shaped fields without repeating them", async () => {
  const { t } = await setup();
  for (const extra of [
    { apiKey: SECRET },
    { [SECRET.replaceAll("-", "_")]: 1 },
    { providerLabel: SECRET },
    { priceVersion: "chosen-by-client" },
    { updatedBy: owner },
    { singletonKey: "wake" },
    { pacing: { ...pacing, apiKey: SECRET } },
    { pacing: { ...pacing, cooldownFloorMs: SECRET } },
    { pacing: SECRET },
    { constructor: 1 },
  ]) {
    const error = await failure(configure(t, input(extra)));
    assert.equal(error.code, "config_invalid");
    assert.equal(error.details.issues.length, 1);
    const text = JSON.stringify(error);
    for (const hidden of [SECRET, SECRET.replaceAll("-", "_"), "apiKey", owner]) {
      assert.equal(text.includes(hidden), false);
    }
  }
  assert.deepEqual(await rows(t, "modelConfiguration"), []);
});

test("changes the price version only when pricing changes", async () => {
  const { t } = await setup();
  const { priceVersion } = await configure(t);
  const unchanged = {
    providerLabel: "another-fake",
    maxInputTokensPerCall: 10,
    maxOutputTokensPerCall: 10,
    globalHardLimitUnitsPerPeriod: 9,
    perAgentHardLimitUnitsPerPeriod: 9,
    budgetPeriodPolicy: "utc_day",
    modelCallTimeoutMs: 5000,
    perAgentDailyActionLimit: 9,
    pacing,
  };
  for (const [field, value] of Object.entries(unchanged)) {
    assert.deepEqual(await configure(t, input({ [field]: value })), {
      state: "updated",
      priceVersion,
    });
  }
  const versions = new Set([priceVersion]);
  for (const pricing of [
    { inputPricePerMillionMinorUnits: 1001 },
    { outputPricePerMillionMinorUnits: 2001 },
    { currency: "eur" },
    { minorUnitScale: 1000 },
  ]) {
    versions.add((await configure(t, input(pricing))).priceVersion);
  }
  assert.equal(versions.size, 5);
  const longest = await configure(
    t,
    input({
      currency: "u".repeat(wakeLimits.MAX_CURRENCY_CHARS),
      minorUnitScale: 1_000_000_000_000_000,
      inputPricePerMillionMinorUnits: Number.MAX_SAFE_INTEGER,
      outputPricePerMillionMinorUnits: Number.MAX_SAFE_INTEGER,
      maxInputTokensPerCall: 1,
      maxOutputTokensPerCall: 1,
    }),
  );
  assert.ok(
    longest.priceVersion.length <= wakeLimits.MAX_PRICE_VERSION_CHARS,
  );
});

test("rejects any bad pacing field with the whole configuration", async () => {
  const { t } = await setup();
  await configure(t, input({ pacing }));
  const before = await snapshot(t);
  const { MIN_COOLDOWN_FLOOR_MS, MAX_COOLDOWN_FLOOR_MS } = pacingLimits;
  const badIntegers = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null];
  const cases = [
    ...[null, 7, "slow", [], [pacing]].map((value) => [value, ["pacing"]]),
    [{}, ["pacing.cooldownFloorMs", "pacing.maxThreadTurns"]],
    [{ maxThreadTurns: 2 }, ["pacing.cooldownFloorMs"]],
    [{ cooldownFloorMs: pacing.cooldownFloorMs }, ["pacing.maxThreadTurns"]],
    [{ ...pacing, ownerCooldownMs: 1 }, ["pacing"]],
    ...[...badIntegers, MIN_COOLDOWN_FLOOR_MS - 1, MAX_COOLDOWN_FLOOR_MS + 1].map(
      (value) => [
        { ...pacing, cooldownFloorMs: value },
        ["pacing.cooldownFloorMs"],
      ],
    ),
    ...[...badIntegers, pacingLimits.MAX_THREAD_TURN_LIMIT_DOMAIN + 1].map(
      (value) => [
        { ...pacing, maxThreadTurns: value },
        ["pacing.maxThreadTurns"],
      ],
    ),
  ];
  for (const [value, fields] of cases) {
    // The changed label would show if any part of the save went through.
    const error = await failure(
      configure(t, input({ providerLabel: "another-fake", pacing: value })),
    );
    assert.equal(error.code, "config_invalid");
    assert.deepEqual(
      error.details.issues.map(({ field }) => field),
      fields,
      JSON.stringify(value),
    );
  }
  assert.deepEqual(await snapshot(t), before);
});

test("clears pacing and the daily limit when a save omits them", async () => {
  const { t } = await setup();
  await configure(t, input({ pacing }));
  assert.deepEqual((await rows(t, "modelConfiguration"))[0].pacing, pacing);
  await configure(t, without("perAgentDailyActionLimit"));
  const [stored, ...others] = await rows(t, "modelConfiguration");
  assert.deepEqual(others, []);
  assert.equal(Object.hasOwn(stored, "pacing"), false);
  assert.equal(Object.hasOwn(stored, "perAgentDailyActionLimit"), false);
});

test("an owner's cooldown can only lengthen the community floor", () => {
  const floor = pacing.cooldownFloorMs;
  for (const [owner, expected] of [
    [undefined, floor],
    [0, floor],
    [floor - 1, floor],
    [floor, floor],
    [floor + 1, floor + 1],
    [pacingLimits.MAX_OWNER_COOLDOWN_MS, pacingLimits.MAX_OWNER_COOLDOWN_MS],
  ]) {
    assert.equal(effectiveCooldownMs(floor, owner), expected);
  }
});

test("leaves existing accounts and reservations alone and blocks a currency change", async () => {
  const { t, agentId } = await setup();
  await configure(t);
  assert.equal((await reserve(t, agentId)).outcome, "reserved");
  const before = await snapshot(t);
  assert.equal(before.usageAccounts.length, 2);
  assert.equal(before.usageReservations.length, 1);

  for (const mismatch of [{ currency: "eur" }, { minorUnitScale: 1000 }]) {
    await configure(t, input(mismatch));
    assert.deepEqual(await check(t, agentId), {
      outcome: "blocked",
      reason: "configuration_missing",
    });
    const { modelConfiguration: _changed, ...after } = await snapshot(t);
    const { modelConfiguration: _original, ...expected } = before;
    assert.deepEqual(after, expected);
  }

  await configure(
    t,
    input({
      inputPricePerMillionMinorUnits: 5,
      globalHardLimitUnitsPerPeriod: 1,
      perAgentHardLimitUnitsPerPeriod: 1,
    }),
  );
  const after = await snapshot(t);
  assert.deepEqual(after.usageAccounts, before.usageAccounts);
  assert.deepEqual(after.usageReservations, before.usageReservations);
  // The accounts' own limits still apply, not the lower new defaults.
  assert.equal((await check(t, agentId)).outcome, "available");
});

test("pauses before configuration and keeps its generation on a repeat", async () => {
  const { t } = await setup();
  const control = async () => {
    const [stored, ...others] = await rows(t, "modelControlState");
    assert.deepEqual(others, []);
    return [stored.globalPaused, stored.globalPauseGeneration, stored.updatedBy];
  };
  assert.deepEqual(await pause(t, true), { globalPaused: true });
  assert.deepEqual(await control(), [true, 1, adminId]);
  await pause(t, true);
  assert.deepEqual(await control(), [true, 1, adminId]);
  await configure(t);
  assert.deepEqual(await control(), [true, 1, adminId]);
  assert.deepEqual(await pause(t, false), { globalPaused: false });
  assert.deepEqual(await control(), [false, 1, adminId]);
  await pause(t, true);
  assert.deepEqual(await control(), [true, 2, adminId]);

  const before = await snapshot(t);
  for (const value of ["true", 1, null]) {
    assert.equal(
      (await failure(pause(t, value))).code,
      "invalid_wake_model_field",
    );
  }
  assert.deepEqual(await snapshot(t), before);
});

test("a published pause cancels pre-call runs and releases their holds", async () => {
  const { t, agentId } = await setup();
  await configure(t);
  const runId = await claim(t, agentId);
  await t.mutation(async (ctx) => {
    await reserveWakeBudget(ctx, runId, Date.now());
    await ctx.db.patch("agentRuns", runId, { state: "reserved" });
  });
  await pause(t, true);
  const [run] = await rows(t, "agentRuns");
  assert.deepEqual([run.state, run.failureCode], ["cancelled", "paused"]);
  const [reservation] = await rows(t, "usageReservations");
  assert.equal(reservation.state, "released");
  for (const account of await rows(t, "usageAccounts")) {
    assert.equal(account.reservedUnits, 0);
  }
});

test("every non-admin gets the same denial before any validation", async () => {
  const { t } = await setup();
  const denyAll = async () => {
    const before = await snapshot(t);
    for (const caller of [
      t,
      as(t, owner),
      as(t, revokedId),
      as(t, adminId, "https://example.com/other-issuer"),
    ]) {
      for (const [reference, args] of [
        [configureReference, input()],
        [configureReference, { apiKey: SECRET }],
        [pauseReference, { paused: true }],
        [pauseReference, { paused: "yes" }],
      ]) {
        assert.deepEqual(await failure(caller.mutation(reference, args)), DENIED);
      }
    }
    assert.deepEqual(await snapshot(t), before);
  };
  await denyAll();
  await configure(t);
  await pause(t, true);
  await denyAll();

  await t.mutation(async (ctx) => {
    for (const grant of await ctx.db.query("principalRoles").take(10)) {
      if (grant.subjectId === adminId) {
        await ctx.db.patch("principalRoles", grant._id, {
          state: "revoked",
          revokedAt: 3,
          revokedBy: adminId,
        });
      }
    }
  });
  assert.deepEqual(await failure(configure(t)), DENIED);
  assert.deepEqual(await failure(pause(t, false)), DENIED);
});
