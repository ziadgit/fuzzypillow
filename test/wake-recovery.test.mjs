import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import {
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import {
  markCallUsageUnknown,
  reconcileUnknownUsage,
} from "../.artifacts/convex/wakeRecovery.mjs";
import {
  commitWakeResult,
  WAKE_RESULT_SUMMARIES,
} from "../.artifacts/convex/wakeResult.mjs";
import { getCounters } from "./doubles/index.mjs";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const TIMEOUT = 45_000;
const STALE = NOW + TIMEOUT + wakeLimits.STALE_CALL_GRACE_MS;
const LATER = STALE + 1_000;
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const ACTUAL = 101;
const LATE = {
  kind: "ok",
  rawOutput: '{"action":"pass"}',
  usage: { inputTokens: 100_000, outputTokens: 500 },
};
const acted = (action, at) => ({ action, adminSubjectId: adminId, at });
const NOTE = "Checked the provider's usage page.";
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const adminId = "user_01recordedadmin";
const revokedId = "user_01recordedrevoked";
const closedId = "user_01recordedclosed";
const owner = "user_01recordedowner";
const admin = async () => ({ subjectId: adminId, accountState: "active" });
const modules = {
  "_generated/api.js": async () => ({}),
  "wakeAdminBrowser.js": async () => wakeAdminBrowser,
};
const TABLES = [
  "agents",
  "agentRuns",
  "usageAccounts",
  "usageReservations",
  "posts",
  "modelConfiguration",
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
    return { runId, ...(await reserveWakeBudget(ctx, runId, now)) };
  });
/** One run whose call started at NOW and has not finished. */
const setup = async (overrides = {}) => {
  const t = convexTest(schema, modules);
  const agentId = await t.mutation(async (ctx) => {
    for (const subjectId of [adminId, revokedId, closedId]) {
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
    await ctx.db.insert("accountClosures", {
      subjectId: closedId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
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
      modelCallTimeoutMs: TIMEOUT,
      updatedAt: 1,
      updatedBy: adminId,
      ...overrides,
    });
    return insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  const { runId, reservationId } = await reserve(t, agentId);
  await patch(t, "agentRuns", runId, {
    state: "calling",
    modelCallCount: 1,
    callingStartedAt: NOW,
  });
  return { t, agentId, runId, reservationId };
};
const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
const recover = ({ t, runId }, now = STALE, args = {}) =>
  t.mutation((ctx) =>
    markCallUsageUnknown(ctx, admin, { runId, resolutionNote: NOTE, ...args }, now),
  );
const reconcile = ({ t, reservationId }, args, now = LATER) =>
  t.mutation((ctx) =>
    reconcileUnknownUsage(
      ctx,
      admin,
      { reservationId, resolutionNote: NOTE, ...args },
      now,
    ),
  );
const settle = (room, actualUnits, now) =>
  reconcile(room, { decision: "settle", actualUnits }, now);
const release = (room, now) => reconcile(room, { decision: "release" }, now);
const complete = ({ t, runId }, now = STALE) =>
  t.mutation((ctx) => commitWakeResult(ctx, runId, LATE, now));
const setupUnknown = async (overrides) => {
  const room = await setup(overrides);
  await recover(room);
  return room;
};
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of TABLES) tables[table] = await ctx.db.query(table).take(50);
    return tables;
  });
/** A refusal has the given code and changes nothing. */
const refuses = async (room, attempt, code) => {
  const before = await snapshot(room.t);
  await assert.rejects(attempt(), { code });
  assert.deepEqual(await snapshot(room.t), before);
};
const expected = (before, run, account, reservation) => ({
  ...before,
  agentRuns: [{ ...before.agentRuns[0], ...run }],
  usageAccounts: before.usageAccounts.map((row) => ({ ...row, ...account })),
  usageReservations: [{ ...before.usageReservations[0], ...reservation }],
});
const RECONCILED = {
  state: "failed",
  failureCode: "usage_reconciled",
  resultSummary: WAKE_RESULT_SUMMARIES.usage_reconciled,
  updatedAt: LATER,
  finishedAt: LATER,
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
    throw new Error("network access is forbidden in wake recovery tests");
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

test("recovery opens exactly at the call's timeout plus the grace", async () => {
  const room = await setup();
  // The reservation's own timeout counts, not a later configuration.
  await room.t.mutation(async (ctx) => {
    const stored = await ctx.db.query("modelConfiguration").first();
    await ctx.db.patch("modelConfiguration", stored._id, {
      modelCallTimeoutMs: 1_000,
    });
  });
  await refuses(room, () => recover(room, STALE - 1), "recovery_invalid");
  const before = await snapshot(room.t);
  assert.deepEqual(await recover(room), { state: "usage_unknown" });
  assert.deepEqual(
    await snapshot(room.t),
    expected(
      before,
      {
        state: "usage_unknown",
        resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown,
        resolutionNote: "stale_call",
        updatedAt: STALE,
      },
      {},
      {
        state: "unknown",
        resolutionNote: NOTE,
        resolutionActions: [acted("recovered", STALE)],
        updatedAt: STALE,
      },
    ),
  );
  await refuses(room, () => recover(room, LATER), "recovery_invalid");
});

test("each failing recovery condition refuses on its own", async () => {
  for (const fields of [
    ...["claimed", "reserved", "succeeded", "passed", "failed", "cancelled"].map(
      (state) => ({ state }),
    ),
    { state: "usage_unknown" },
    { modelCallCount: 0 },
    { modelCallCount: 2 },
    { actionCount: 1 },
    { callingStartedAt: undefined },
  ]) {
    const room = await setup();
    await patch(room.t, "agentRuns", room.runId, fields);
    await refuses(room, () => recover(room), "recovery_invalid");
  }
  for (const fields of [
    { state: "unknown" },
    { state: "released" },
    { state: "settled", actualUnits: 1, settledAt: NOW },
  ]) {
    const room = await setup();
    await patch(room.t, "usageReservations", room.reservationId, fields);
    await refuses(room, () => recover(room), "recovery_invalid");
  }
  const room = await setup();
  for (const runId of [room.agentId, "not-an-id", 7, undefined]) {
    await refuses(room, () => recover(room, STALE, { runId }), "recovery_invalid");
  }
  await room.t.mutation((ctx) =>
    ctx.db.delete("usageReservations", room.reservationId),
  );
  await refuses(room, () => recover(room), "recovery_invalid");
});

test("whichever of recovery and completion commits first wins", async () => {
  const finished = await setup();
  assert.deepEqual(await complete(finished), { outcome: "passed" });
  await refuses(finished, () => recover(finished), "recovery_invalid");

  const recovered = await setup();
  await recover(recovered);
  const before = await snapshot(recovered.t);
  assert.deepEqual(await complete(recovered, LATER), {
    outcome: "not_calling",
    state: "usage_unknown",
  });
  assert.deepEqual(
    await snapshot(recovered.t),
    expected(before, {}, {}, { reportedActualUnits: ACTUAL, updatedAt: LATER }),
  );

  const raced = await setup();
  const results = await Promise.allSettled([recover(raced), complete(raced)]);
  const [run] = (await snapshot(raced.t)).agentRuns;
  assert.equal(
    run.state,
    results[0].status === "fulfilled" ? "usage_unknown" : "passed",
  );
});

test("a settlement posts the admin's units to both accounts and ends the run", async () => {
  for (const actualUnits of [0, 1, WORST]) {
    const room = await setupUnknown();
    const before = await snapshot(room.t);
    assert.deepEqual(await settle(room, actualUnits), {
      state: "settled",
      actualUnits,
      breachedAccountIds: [],
    });
    assert.deepEqual(
      await snapshot(room.t),
      expected(
        before,
        RECONCILED,
        { reservedUnits: 0, settledUnits: actualUnits, updatedAt: LATER },
        {
          state: "settled",
          actualUnits,
          settledAt: LATER,
          updatedAt: LATER,
          resolutionNote: `${NOTE}\n${NOTE}`,
          resolutionActions: [
            acted("recovered", STALE),
            acted("settled", LATER),
          ],
        },
      ),
    );
  }
});

test("a release removes only its own hold and reopens the wake gate", async () => {
  const room = await setupUnknown();
  await reserve(room.t, room.agentId);
  const before = await snapshot(room.t);
  assert.deepEqual(await release(room), { state: "released" });
  const after = await snapshot(room.t);
  assert.deepEqual(after.agentRuns, [
    { ...before.agentRuns[0], ...RECONCILED },
    before.agentRuns[1],
  ]);
  assert.deepEqual(
    after.usageAccounts,
    before.usageAccounts.map((row) => ({
      ...row,
      reservedUnits: WORST,
      updatedAt: LATER,
    })),
  );
  assert.deepEqual(after.usageReservations, [
    {
      ...before.usageReservations[0],
      state: "released",
      resolutionNote: `${NOTE}\n${NOTE}`,
      resolutionActions: [acted("recovered", STALE), acted("released", LATER)],
      updatedAt: LATER,
    },
    before.usageReservations[1],
  ]);
});

test("late reported usage stays as evidence and never sets the amount", async () => {
  for (const [resolve, state] of [
    [(room) => settle(room, 7), "settled"],
    [release, "released"],
  ]) {
    const room = await setupUnknown();
    await complete(room);
    assert.equal((await resolve(room)).state, state);
    const { usageAccounts, usageReservations } = await snapshot(room.t);
    assert.equal(usageReservations[0].reportedActualUnits, ACTUAL);
    for (const account of usageAccounts) {
      assert.equal(account.settledUnits, state === "settled" ? 7 : 0);
    }
  }
});

test("a run held by an unknown provider outcome reconciles without recovery", async () => {
  const room = await setup();
  await room.t.mutation((ctx) =>
    commitWakeResult(ctx, room.runId, { kind: "unknown", stage: "timeout" }, NOW),
  );
  assert.equal((await settle(room, 5)).state, "settled");
  const { agentRuns, usageReservations } = await snapshot(room.t);
  assert.equal(agentRuns[0].resolutionNote, "timeout");
  assert.equal(usageReservations[0].resolutionNote, NOTE);
  assert.deepEqual(usageReservations[0].resolutionActions, [
    acted("settled", LATER),
  ]);
});

test("a reconciled overspend freezes each account past its own limit", async () => {
  const OVER = WORST + 100;
  for (const [globalLimit, agentLimit, breachedScopes] of [
    [OVER, OVER, []],
    [OVER - 1, OVER, ["global"]],
    [OVER, OVER - 1, ["agent"]],
    [OVER - 1, OVER - 1, ["global", "agent"]],
  ]) {
    const room = await setupUnknown({
      globalHardLimitUnitsPerPeriod: globalLimit,
      perAgentHardLimitUnitsPerPeriod: agentLimit,
    });
    const result = await settle(room, OVER);
    const { usageAccounts, usageReservations } = await snapshot(room.t);
    const breached = usageAccounts.filter((account) => account.breached);
    assert.deepEqual(breached.map(({ scope }) => scope), breachedScopes);
    assert.deepEqual(result, {
      state: "settled",
      actualUnits: OVER,
      overspendUnits: 100,
      breachedAccountIds: breached.map(({ _id }) => _id),
    });
    assert.equal(usageReservations[0].overspendUnits, 100);
    assert.equal(
      usageReservations[0].resolutionNote,
      `${NOTE}\nreserve_exceeded\n${NOTE}`,
    );
  }
});

test("only an unknown reservation with its waiting run reconciles, once", async () => {
  const both = [(room) => settle(room, 1), (room) => release(room)];
  const calling = await setup();
  for (const attempt of both) {
    await refuses(calling, () => attempt(calling), "reconciliation_invalid");
  }
  for (const first of both) {
    const room = await setupUnknown();
    await first(room);
    for (const attempt of both) {
      await refuses(room, () => attempt(room), "reconciliation_invalid");
    }
    assert.deepEqual(await complete(room, LATER), {
      outcome: "not_calling",
      state: "failed",
    });
  }
  const raced = await setupUnknown();
  const results = await Promise.allSettled([settle(raced, 1), release(raced)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);

  const moved = await setupUnknown();
  await patch(moved.t, "agentRuns", moved.runId, { state: "calling" });
  for (const attempt of both) {
    await refuses(moved, () => attempt(moved), "reconciliation_invalid");
  }
});

test("an unknown hold blocks later days until an admin reconciles it", async () => {
  const room = await setupUnknown();
  const held = await snapshot(room.t);
  assert.equal(
    (await reserve(room.t, room.agentId, NOW + 40 * DAY)).outcome,
    "blocked",
  );
  assert.deepEqual((await snapshot(room.t)).usageAccounts, held.usageAccounts);
  await release(room, NOW + 40 * DAY);
  assert.equal(
    (await reserve(room.t, room.agentId, NOW + 40 * DAY)).outcome,
    "reserved",
  );
});

test("notes are required, bounded, and plain", async () => {
  const max = safetyLimits.MAX_RESOLUTION_NOTE_CHARS;
  const invalid = [undefined, 7, "", "  ", "x".repeat(max + 1), "a\nb", "a\u202eb"];
  const longest = ` ${"x".repeat(max)} `;
  const room = await setup();
  for (const resolutionNote of invalid) {
    await refuses(
      room,
      () => recover(room, STALE, { resolutionNote }),
      "recovery_invalid",
    );
  }
  await recover(room, STALE, { resolutionNote: longest });
  for (const resolutionNote of invalid) {
    for (const args of [{ decision: "settle", actualUnits: 1 }, { decision: "release" }]) {
      await refuses(
        room,
        () => reconcile(room, { ...args, resolutionNote }),
        "reconciliation_invalid",
      );
    }
  }
  await reconcile(room, { decision: "release", resolutionNote: longest });
  const [stored] = (await snapshot(room.t)).usageReservations;
  assert.equal(stored.resolutionNote, `${"x".repeat(max)}\n${"x".repeat(max)}`);
});

test("invalid units or decisions leave the hold untouched", async () => {
  const room = await setupUnknown();
  for (const args of [
    ...[-1, 0.5, Number.NaN, Infinity, 2 ** 53, "1", null, undefined].map(
      (actualUnits) => ({ decision: "settle", actualUnits }),
    ),
    { decision: "release", actualUnits: 0 },
    { decision: "retry" },
    {},
    { decision: "release", reservationId: room.runId },
    { decision: "release", reservationId: 7 },
  ]) {
    await refuses(room, () => reconcile(room, args), "reconciliation_invalid");
  }
  await refuses(
    room,
    () => release(room, 1.5),
    "invalid_wake_model_field",
  );
  // The agent account comes second, so a partial write would show.
  const [, account] = (await snapshot(room.t)).usageAccounts;
  await patch(room.t, "usageAccounts", account._id, { reservedUnits: WORST - 1 });
  for (const attempt of [() => settle(room, 1), () => release(room)]) {
    await refuses(room, attempt, "reservation_account_underflow");
  }
});

test("the published mutations give every non-admin the same denial", async () => {
  assert.deepEqual(Object.keys(wakeAdminBrowser).sort(), [
    "adminAgentUsage",
    "adminQueuedRun",
    "adminRunQueue",
    "configureModel",
    "currentModelConfiguration",
    "markCallUsageUnknown",
    "reconcileUnknownUsage",
    "setAgentDailyCap",
    "setGlobalModelPause",
    "setUsageAccountLimit",
  ]);
  const mark = makeFunctionReference("wakeAdminBrowser:markCallUsageUnknown");
  const resolve = makeFunctionReference("wakeAdminBrowser:reconcileUnknownUsage");
  const errorData = async (operation) => {
    const error = await operation.then(
      () => assert.fail("the mutation must reject"),
      (rejection) => rejection,
    );
    return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
  };
  const room = await setup();
  const { t, runId, reservationId } = room;
  // The published mutations read the real clock.
  await patch(t, "agentRuns", runId, { callingStartedAt: 1 });
  const as = (subject, tokenIssuer = issuer) =>
    t.withIdentity({ issuer: tokenIssuer, subject });
  const markArgs = { runId, resolutionNote: NOTE };
  const settleArgs = {
    reservationId,
    decision: "settle",
    actualUnits: 5,
    resolutionNote: NOTE,
  };
  const denyAll = async () => {
    const before = await snapshot(t);
    for (const caller of [
      t,
      as(owner),
      as(revokedId),
      as(closedId),
      as(adminId, "https://example.com/other-issuer"),
    ]) {
      for (const [reference, args] of [
        [mark, markArgs],
        [mark, { runId: "missing", resolutionNote: 7 }],
        [resolve, settleArgs],
        [resolve, { ...settleArgs, reservationId: "missing", actualUnits: -1 }],
      ]) {
        assert.deepEqual(await errorData(caller.mutation(reference, args)), {
          code: "denied",
          message: "administrator authorization is required",
        });
      }
    }
    assert.deepEqual(await snapshot(t), before);
  };
  await denyAll();
  assert.equal(
    (await errorData(as(adminId).mutation(resolve, settleArgs))).code,
    "reconciliation_invalid",
  );
  assert.deepEqual(await as(adminId).mutation(mark, markArgs), {
    state: "usage_unknown",
  });
  await denyAll();
  assert.equal(
    (await errorData(as(adminId).mutation(mark, markArgs))).code,
    "recovery_invalid",
  );
  assert.deepEqual(await as(adminId).mutation(resolve, settleArgs), {
    state: "settled",
    actualUnits: 5,
    breachedAccountIds: [],
  });
});
