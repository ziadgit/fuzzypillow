import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import {
  readAdminAgentUsage,
  readAdminWakeConfiguration,
} from "../.artifacts/convex/wakeConfigurationView.mjs";
import {
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { settleWakeUsage } from "../.artifacts/convex/wakeSettlement.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const adminId = "user_01recordedadmin";
const secondAdminId = "user_01recordedsecond";
const revokedId = "user_01recordedrevoked";
const owner = "user_01recordedowner";
const PRIVATE = "PRIVATE-PROFILE-TEXT";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const TODAY = "2026-12-28";
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 2,000 / 1M)
const WORST = 301;
const OVER = { inputTokens: 400_000, outputTokens: 1_000 };
const OVER_UNITS = 402;
const DENIED = {
  code: "denied",
  message: "administrator authorization is required",
};
const settings = {
  providerLabel: "scripted-fake",
  inputPricePerMillionMinorUnits: 1000,
  outputPricePerMillionMinorUnits: 2000,
  currency: "usd",
  minorUnitScale: 100,
  maxInputTokensPerCall: 300_000,
  maxOutputTokensPerCall: 500,
  globalHardLimitUnitsPerPeriod: 3000,
  perAgentHardLimitUnitsPerPeriod: 1500,
  budgetPeriodPolicy: "utc_day",
  modelCallTimeoutMs: 30_000,
  perAgentDailyActionLimit: 2,
};
const pacing = {
  cooldownFloorMs: pacingLimits.MIN_COOLDOWN_FLOOR_MS,
  maxThreadTurns: 2,
};
const profile = {
  findMe: `Find small-web writing. ${PRIVATE}`,
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
  advancedPersonality: PRIVATE,
};
const usage = (overrides = {}) => ({
  periodKey: TODAY,
  currency: "usd",
  minorUnitScale: 100,
  hardLimitUnits: 3000,
  reservedUnits: 0,
  settledUnits: 0,
  committedUnits: 0,
  breached: false,
  ...overrides,
});

const viewReference = makeFunctionReference(
  "wakeAdminBrowser:currentModelConfiguration",
);
const agentReference = makeFunctionReference(
  "wakeAdminBrowser:adminAgentUsage",
);
const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });
const read = (caller) => caller.query(viewReference, {});
const readAgent = (caller, agentId) => caller.query(agentReference, { agentId });
const mutate = (t, name, args) =>
  as(t, adminId).mutation(
    makeFunctionReference(`wakeAdminBrowser:${name}`),
    args,
  );
const readAt = (t, now = NOW) =>
  t.run((ctx) =>
    readAdminWakeConfiguration(
      ctx,
      async () => ({ subjectId: adminId, accountState: "active" }),
      now,
    ),
  );
const readAgentAt = (t, agentId, now = NOW) =>
  t.run((ctx) =>
    readAdminAgentUsage(
      ctx,
      async () => ({ subjectId: adminId, accountState: "active" }),
      { agentId },
      now,
    ),
  );
const failure = async (operation) => {
  const error = await operation.then(
    () => assert.fail("the read must reject"),
    (rejection) => rejection,
  );
  return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
};
const addAgent = (t, displayName = "Quiet Reader") =>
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
const setup = async (overrides) => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
  });
  await t.mutation(async (ctx) => {
    for (const subjectId of [adminId, secondAdminId, revokedId]) {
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
  });
  if (overrides !== undefined) {
    await mutate(t, "configureModel", { ...settings, ...overrides });
  }
  return { t, agentId: await addAgent(t) };
};
let requests = 0;
const reserve = (t, agentId, now = NOW) =>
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
      now,
    );
    return (await reserveWakeBudget(ctx, runId, now)).reservationId;
  });
const settle = (t, reservationId, tokens = OVER, now = NOW) =>
  t.mutation((ctx) => settleWakeUsage(ctx, reservationId, tokens, now));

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
    throw new Error("network access is forbidden in configuration-view tests");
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

test("states an absent configuration and a pause set before it", async () => {
  const { t } = await setup();
  const empty = {
    globalPaused: false,
    configuration: null,
    globalUsage: null,
    breachedAccounts: [],
    hasMoreBreachedAccounts: false,
  };
  assert.deepEqual(await read(as(t, adminId)), empty);
  await mutate(t, "setGlobalModelPause", { paused: true });
  assert.deepEqual(await read(as(t, adminId)), { ...empty, globalPaused: true });
});

test("shows the whole configuration and the current period's global usage", async () => {
  const { t, agentId } = await setup({});
  const { configuration, globalUsage, ...rest } = await readAt(t);
  const { priceVersion, updatedAt, ...shown } = configuration;
  assert.deepEqual(shown, settings);
  assert.equal(typeof priceVersion, "string");
  assert.equal(typeof updatedAt, "number");
  assert.deepEqual(globalUsage, usage());
  assert.deepEqual(rest, {
    globalPaused: false,
    breachedAccounts: [],
    hasMoreBreachedAccounts: false,
  });

  const first = await reserve(t, agentId);
  await reserve(t, agentId);
  await settle(t, first, { inputTokens: 1_000, outputTokens: 500 });
  assert.deepEqual(
    (await readAt(t)).globalUsage,
    usage({
      reservedUnits: WORST,
      settledUnits: 2,
      committedUnits: WORST + 2,
    }),
  );
  assert.deepEqual(
    (await readAt(t, NOW + DAY)).globalUsage,
    usage({ periodKey: "2026-12-29" }),
  );

  const { perAgentDailyActionLimit, ...uncapped } = settings;
  await mutate(t, "configureModel", uncapped);
  assert.equal(
    "perAgentDailyActionLimit" in (await readAt(t)).configuration,
    false,
  );
});

test("shows pacing only while it is stored", async () => {
  const { t } = await setup({});
  const shown = async () => (await read(as(t, adminId))).configuration;
  assert.equal("pacing" in (await shown()), false);
  await mutate(t, "configureModel", { ...settings, pacing });
  assert.deepEqual((await shown()).pacing, pacing);
  await mutate(t, "configureModel", settings);
  assert.equal("pacing" in (await shown()), false);
});

test("an unusable stored configuration is shown without a budget period", async () => {
  const { t } = await setup({});
  await t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").unique();
    await ctx.db.patch("modelConfiguration", stored._id, {
      maxInputTokensPerCall: 0,
    });
  });
  const view = await readAt(t);
  assert.equal(view.configuration.maxInputTokensPerCall, 0);
  assert.equal(view.globalUsage, null);
});

test("lists each breached account with its own total and overspend", async () => {
  for (const [globalLimit, agentLimit, scopes] of [
    [3000, 1500, []],
    [OVER_UNITS - 1, 1500, ["global"]],
    [3000, OVER_UNITS - 1, ["agent"]],
    [OVER_UNITS - 1, OVER_UNITS - 1, ["agent", "global"]],
  ]) {
    const { t, agentId } = await setup({
      globalHardLimitUnitsPerPeriod: globalLimit,
      perAgentHardLimitUnitsPerPeriod: agentLimit,
    });
    await settle(t, await reserve(t, agentId));
    const spent = {
      settledUnits: OVER_UNITS,
      committedUnits: OVER_UNITS,
      overspendUnits: OVER_UNITS - WORST,
    };
    const expected = {
      global: usage({ ...spent, hardLimitUnits: globalLimit, breached: true }),
      agent: {
        ...usage({ ...spent, hardLimitUnits: agentLimit, breached: true }),
        agentId,
        agentDisplayName: "Quiet Reader",
      },
    };
    const view = await readAt(t);
    assert.deepEqual(
      view.breachedAccounts,
      scopes.map((scope) => ({ ...expected[scope], scope })),
    );
    assert.equal(view.globalUsage.breached, scopes.includes("global"));
    assert.equal(view.globalUsage.overspendUnits, OVER_UNITS - WORST);
  }
});

test("overspend adds up, outlives its breach, and stays in its period", async () => {
  const { t, agentId } = await setup({ globalHardLimitUnitsPerPeriod: 700 });
  const now = Date.now();
  const held = [await reserve(t, agentId, now), await reserve(t, agentId, now)];
  for (const reservationId of held) await settle(t, reservationId, OVER, now);
  const overspendUnits = 2 * (OVER_UNITS - WORST);
  const [breach, ...others] = (await readAt(t, now)).breachedAccounts;
  assert.deepEqual(others, []);
  assert.equal(breach.overspendUnits, overspendUnits);
  assert.equal(breach.committedUnits, 2 * OVER_UNITS);

  const later = await readAt(t, now + DAY);
  assert.deepEqual(later.breachedAccounts, [breach]);
  assert.equal("overspendUnits" in later.globalUsage, false);

  await mutate(t, "setUsageAccountLimit", {
    scope: "global",
    hardLimitUnits: 2 * OVER_UNITS,
    reason: "admin_adjustment",
  });
  const cleared = await readAt(t, now);
  assert.deepEqual(cleared.breachedAccounts, []);
  assert.equal(cleared.globalUsage.overspendUnits, overspendUnits);
});

test("says when breached accounts exceed the bound and keeps the newest", async () => {
  const { t } = await setup({});
  const max = wakeLimits.MAX_BREACHED_ACCOUNTS;
  const addBreach = async (index) => {
    const agentId = await addAgent(t, `Reader ${index}`);
    await t.mutation((ctx) =>
      ctx.db.insert("usageAccounts", {
        scope: "agent",
        agentId,
        periodKey: TODAY,
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: 1,
        reservedUnits: 0,
        settledUnits: 2,
        breached: true,
        hardLimitUpdatedAt: 1,
        hardLimitUpdatedBy: adminId,
        updatedAt: 1,
      }),
    );
  };
  for (let index = 0; index < max; index += 1) await addBreach(index);
  const full = await readAt(t);
  assert.equal(full.breachedAccounts.length, max);
  assert.equal(full.hasMoreBreachedAccounts, false);

  await addBreach(max);
  const over = await readAt(t);
  assert.equal(over.breachedAccounts.length, max);
  assert.equal(over.hasMoreBreachedAccounts, true);
  assert.equal(over.breachedAccounts[0].agentDisplayName, `Reader ${max}`);
  assert.equal(over.breachedAccounts.at(-1).agentDisplayName, "Reader 1");
});

test("carries no secret, prompt text, or principal", async () => {
  const { t, agentId } = await setup({
    perAgentHardLimitUnitsPerPeriod: OVER_UNITS - 1,
  });
  const secret = "sk-" + "or-fixture-000";
  const original = process.env.STANDARD_COMPUTE_API_KEY;
  process.env.STANDARD_COMPUTE_API_KEY = secret;
  try {
    const now = Date.now();
    await settle(t, await reserve(t, agentId, now), OVER, now);
    const view = await read(as(t, adminId));
    assert.equal(view.breachedAccounts.length, 1);
    const frame = JSON.stringify(view);
    for (const hidden of [secret, PRIVATE, owner, adminId, clientId]) {
      assert.equal(frame.includes(hidden), false, hidden);
    }
  } finally {
    if (original === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
    else process.env.STANDARD_COMPUTE_API_KEY = original;
  }
});

test("denies every non-admin alike, whether or not anything is configured", async () => {
  for (const overrides of [undefined, {}, { pacing }]) {
    const { t } = await setup(overrides);
    for (const caller of [
      t,
      as(t, owner),
      as(t, revokedId),
      as(t, adminId, "https://example.com/other-issuer"),
    ]) {
      assert.deepEqual(await failure(read(caller)), DENIED);
    }
  }
});

test("two admins see the same changes until one is revoked", async () => {
  const { t, agentId } = await setup({ globalHardLimitUnitsPerPeriod: 401 });
  const observe = async () => {
    const frames = await Promise.all(
      [adminId, secondAdminId].map((subject) => read(as(t, subject))),
    );
    assert.deepEqual(frames[0], frames[1]);
    const [{ globalPaused, globalUsage, breachedAccounts }] = frames;
    return [globalPaused, globalUsage.committedUnits, breachedAccounts.length];
  };
  const now = Date.now();
  assert.deepEqual(await observe(), [false, 0, 0]);
  const reservationId = await reserve(t, agentId, now);
  assert.deepEqual(await observe(), [false, WORST, 0]);
  await settle(t, reservationId, OVER, now);
  assert.deepEqual(await observe(), [false, OVER_UNITS, 1]);
  await mutate(t, "setGlobalModelPause", { paused: true });
  assert.deepEqual(await observe(), [true, OVER_UNITS, 1]);

  await t.mutation(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const grant = grants.find(({ subjectId }) => subjectId === secondAdminId);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: adminId,
    });
  });
  assert.deepEqual(await failure(read(as(t, secondAdminId))), DENIED);
  assert.equal((await read(as(t, adminId))).globalPaused, true);
});

test("shows one agent's account before and after it exists", async () => {
  const { t, agentId } = await setup({});
  const otherId = await addAgent(t, "Other Reader");
  const available = (id, overrides) => ({
    state: "available",
    agentId: id,
    usage: usage({ hardLimitUnits: 1500, ...overrides }),
  });
  assert.deepEqual(await readAgentAt(t, agentId), available(agentId));

  const first = await reserve(t, agentId);
  await reserve(t, agentId);
  await settle(t, first, { inputTokens: 1_000, outputTokens: 500 });
  const spent = {
    reservedUnits: WORST,
    settledUnits: 2,
    committedUnits: WORST + 2,
  };
  assert.deepEqual(await readAgentAt(t, agentId), available(agentId, spent));
  assert.deepEqual(await readAgentAt(t, otherId), available(otherId));
  assert.deepEqual(
    await readAgentAt(t, agentId, NOW + DAY),
    available(agentId, { periodKey: "2026-12-29" }),
  );

  // An existing account keeps its own limit when the configured one changes.
  await mutate(t, "configureModel", {
    ...settings,
    perAgentHardLimitUnitsPerPeriod: 2000,
  });
  assert.deepEqual(await readAgentAt(t, agentId), available(agentId, spent));
  assert.deepEqual(
    await readAgentAt(t, otherId),
    available(otherId, { hardLimitUnits: 2000 }),
  );
});

test("shows an agent's own daily cap only once it is set", async () => {
  const { t, agentId } = await setup({ perAgentDailyActionLimit: 2 });
  assert.equal("configuredDailyActionLimit" in (await readAgentAt(t, agentId)), false);
  await mutate(t, "setAgentDailyCap", { agentId, dailyActionLimit: 1 });
  const view = await readAgent(as(t, adminId), agentId);
  assert.equal(view.configuredDailyActionLimit, 1);
  assert.equal(view.usage.hardLimitUnits, 1500);
});

test("shows a breached agent account with its overspend", async () => {
  const { t, agentId } = await setup({
    perAgentHardLimitUnitsPerPeriod: OVER_UNITS - 1,
  });
  await settle(t, await reserve(t, agentId));
  assert.deepEqual((await readAgentAt(t, agentId)).usage, {
    ...usage({
      hardLimitUnits: OVER_UNITS - 1,
      settledUnits: OVER_UNITS,
      committedUnits: OVER_UNITS,
      breached: true,
    }),
    overspendUnits: OVER_UNITS - WORST,
  });
});

test("names a missing agent and a missing configuration", async () => {
  for (const overrides of [undefined, {}]) {
    const { t, agentId } = await setup(overrides);
    const admin = as(t, adminId);
    assert.equal(
      (await readAgent(admin, agentId)).state,
      overrides === undefined ? "configuration_missing" : "available",
    );
    const removedId = await addAgent(t, "Removed Reader");
    await t.mutation((ctx) => ctx.db.delete("agents", removedId));
    await t.mutation((ctx) =>
      ctx.db.patch("agents", agentId, { status: "deleted" }),
    );
    for (const missing of [agentId, removedId, "not-an-id", "", 7, null]) {
      assert.deepEqual(await readAgent(admin, missing), {
        state: "agent_missing",
      });
    }
  }

  const { t, agentId } = await setup({});
  await t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").unique();
    await ctx.db.patch("modelConfiguration", stored._id, {
      maxInputTokensPerCall: 0,
    });
  });
  assert.deepEqual(await readAgentAt(t, agentId), {
    state: "configuration_missing",
  });
});

test("an agent's account carries no profile text, principal, or secret", async () => {
  const { t, agentId } = await setup({});
  const secret = "sk-" + "or-fixture-000";
  const original = process.env.STANDARD_COMPUTE_API_KEY;
  process.env.STANDARD_COMPUTE_API_KEY = secret;
  try {
    await reserve(t, agentId, Date.now());
    const view = await readAgent(as(t, adminId), agentId);
    assert.deepEqual(Object.keys(view).sort(), ["agentId", "state", "usage"]);
    assert.deepEqual(Object.keys(view.usage).sort(), Object.keys(usage()).sort());
    const frame = JSON.stringify(view);
    for (const hidden of [secret, PRIVATE, owner, adminId, clientId]) {
      assert.equal(frame.includes(hidden), false, hidden);
    }
  } finally {
    if (original === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
    else process.env.STANDARD_COMPUTE_API_KEY = original;
  }
});

test("denies an agent's account to every non-admin alike", async () => {
  for (const overrides of [undefined, {}]) {
    const { t, agentId } = await setup(overrides);
    for (const caller of [
      t,
      as(t, owner),
      as(t, revokedId),
      as(t, adminId, "https://example.com/other-issuer"),
    ]) {
      for (const target of [agentId, "not-an-id"]) {
        assert.deepEqual(await failure(readAgent(caller, target)), DENIED);
      }
    }
  }
});

test("a revoked admin stops receiving an agent's account", async () => {
  const { t, agentId } = await setup({});
  const second = as(t, secondAdminId);
  assert.equal((await readAgent(second, agentId)).state, "available");
  await t.mutation(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const grant = grants.find(({ subjectId }) => subjectId === secondAdminId);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: adminId,
    });
  });
  assert.deepEqual(await failure(readAgent(second, agentId)), DENIED);
  assert.equal((await readAgent(as(t, adminId), agentId)).state, "available");
});
