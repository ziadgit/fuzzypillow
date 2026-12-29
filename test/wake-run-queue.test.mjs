import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import { insertAgentRun, wakeLimits } from "../.artifacts/convex/wakeModel.mjs";
import { commitWakeResult } from "../.artifacts/convex/wakeResult.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const adminId = "user_01recordedadmin";
const secondAdminId = "user_01recordedsecond";
const revokedId = "user_01recordedrevoked";
const owner = "user_01recordedowner";
const PRIVATE = "PRIVATE-MARKER";
const NOTE = "Checked the provider's usage page.";
const TIMEOUT = 45_000;
const NOW = Date.UTC(2026, 11, 28, 12);
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const LATE_UNITS = 101;
const DENIED = {
  code: "denied",
  message: "administrator authorization is required",
};
const STATES = [
  "claimed",
  "reserved",
  "calling",
  "succeeded",
  "passed",
  "failed",
  "usage_unknown",
  "cancelled",
];
const profile = {
  findMe: PRIVATE,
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

const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });
const queue = (caller, args) =>
  caller.query(makeFunctionReference("wakeAdminBrowser:adminRunQueue"), args);
const one = (caller, runId) =>
  caller.query(makeFunctionReference("wakeAdminBrowser:adminQueuedRun"), {
    runId,
  });
const list = (t, state, args = {}) => queue(as(t, adminId), { state, ...args });
const mutate = (t, name, args, subject = adminId) =>
  as(t, subject).mutation(
    makeFunctionReference(`wakeAdminBrowser:${name}`),
    args,
  );
const failure = async (operation) => {
  const error = await operation.then(
    () => assert.fail("the call must reject"),
    (rejection) => rejection,
  );
  return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
};
const patch = (t, table, id, fields) =>
  t.mutation((ctx) => ctx.db.patch(table, id, fields));
const TRIGGERS = [
  { trigger: "owner", wakeKind: "owner_shelf" },
  { trigger: "scheduled", wakeKind: "scheduled_mixed" },
];
const addRun = (t, agentId, overrides = {}) =>
  t.mutation((ctx) =>
    insertAgentRun(ctx, {
      agentId,
      ownerSubjectId: owner,
      requestKey: PRIVATE,
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "claimed",
      candidateArticleIds: [],
      modelCallCount: 0,
      actionCount: 0,
      claimPayload: { promptVersion: PRIVATE, profile },
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides,
    }),
  );
/** One run whose call started at `startedAt` and has not finished. */
const addCall = async (t, agentId, startedAt = NOW) => {
  const runId = await addRun(t, agentId, {
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  const { reservationId } = await t.mutation((ctx) =>
    reserveWakeBudget(ctx, runId, startedAt),
  );
  await patch(t, "agentRuns", runId, {
    state: "calling",
    modelCallCount: 1,
    callingStartedAt: startedAt,
    reservationId,
  });
  return { runId, reservationId };
};
const setup = async () => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
    "wakeBrowser.js": async () => wakeBrowser,
  });
  const agentId = await t.mutation(async (ctx) => {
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
  return { t, agentId };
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
    throw new Error("network access is forbidden in run queue tests");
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

test("each state filter lists only its own runs", async () => {
  const { t, agentId } = await setup();
  const ids = {};
  for (const state of STATES) {
    assert.deepEqual(await list(t, state), { items: [], nextCursor: null });
    ids[state] = await addRun(t, agentId, { state });
  }
  for (const state of STATES) {
    const { items, nextCursor } = await list(t, state);
    assert.deepEqual(items, [
      {
        runId: ids[state],
        agentId,
        agentDisplayName: "Quiet Reader",
        trigger: "owner",
        state,
        createdAt: NOW,
        updatedAt: NOW,
        reservation: null,
        reservationConflict: false,
      },
    ]);
    assert.equal(nextCursor, null);
  }
  for (const state of ["", "unknown", "toString", 7, null]) {
    assert.equal((await failure(list(t, state))).code, "state_invalid");
  }
});

test("pages newest first across exact ties without gaps or repeats", async () => {
  const { t, agentId } = await setup();
  const max = wakeLimits.MAX_RUN_HISTORY_PAGE_ITEMS;
  const state = "usage_unknown";
  const inserted = [];
  const add = async (createdAt) =>
    inserted.push({ createdAt, id: await addRun(t, agentId, { state, createdAt }) });
  for (let index = 0; index < max; index += 1) {
    await add(NOW + Math.floor(index / 5));
  }
  await addRun(t, agentId, { state: "failed", createdAt: NOW + 1 });
  const ordered = () =>
    [...inserted]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .map(({ id }) => id);
  const ids = (page) => page.items.map(({ runId }) => runId);

  const full = await list(t, state);
  assert.deepEqual(ids(full), ordered());
  assert.equal(full.nextCursor, null);

  await add(NOW);
  const first = await list(t, state);
  assert.equal(first.items.length, max);
  const second = await list(t, state, { cursor: first.nextCursor });
  assert.deepEqual([...ids(first), ...ids(second)], ordered());
  assert.equal(second.nextCursor, null);

  const walked = [];
  let cursor;
  do {
    const page = await list(t, state, {
      limit: 3,
      ...(cursor === undefined ? {} : { cursor }),
    });
    walked.push(...ids(page));
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(walked, ordered());

  const issued = first.nextCursor;
  for (const invalid of [
    "",
    "junk",
    7,
    null,
    `${issued}:extra`,
    issued.replace("run-queue-v1", "run-v1"),
    issued.replace(/:[^:]+$/, ":not-a-run"),
    issued.replace(/:[^:]+$/, `:${agentId}`),
    "x".repeat(300),
  ]) {
    const { code } = await failure(list(t, state, { cursor: invalid }));
    assert.equal(code, "cursor_invalid", String(invalid));
  }
  assert.equal(
    (await failure(list(t, "failed", { cursor: issued }))).code,
    "cursor_invalid",
  );
  for (const limit of [0, -1, 1.5, max + 1, "2", null]) {
    const { code } = await failure(list(t, state, { limit }));
    assert.equal(code, "limit_invalid", String(limit));
  }
});

test("an optional trigger narrows each state filter", async () => {
  const { t, agentId } = await setup();
  const ids = ({ items }) => items.map(({ runId }) => runId);
  for (const state of STATES) {
    const added = {};
    for (const [index, fields] of TRIGGERS.entries()) {
      added[fields.trigger] = await addRun(t, agentId, {
        ...fields,
        state,
        createdAt: NOW + index,
      });
    }
    for (const { trigger } of TRIGGERS) {
      const page = await list(t, state, { trigger });
      assert.deepEqual(ids(page), [added[trigger]]);
      assert.equal(page.items[0].trigger, trigger);
      assert.equal(page.nextCursor, null);
      const frame = JSON.stringify(page);
      for (const hidden of [PRIVATE, owner]) {
        assert.equal(frame.includes(hidden), false, `${state} ${trigger}`);
      }
    }
    assert.deepEqual(ids(await list(t, state)), [added.scheduled, added.owner]);
  }
  for (const trigger of ["", "Owner", "scheduled_mixed", "toString", 7, null]) {
    const { code } = await failure(list(t, "failed", { trigger }));
    assert.equal(code, "trigger_invalid", String(trigger));
  }
});

test("a trigger filter pages across ties and rejects another filter's cursor", async () => {
  const { t, agentId } = await setup();
  const state = "failed";
  const inserted = [];
  for (let index = 0; index < 14; index += 1) {
    const fields = TRIGGERS[index % 2];
    const createdAt = NOW + Math.floor(index / 5);
    const id = await addRun(t, agentId, { ...fields, state, createdAt });
    inserted.push({ id, createdAt, trigger: fields.trigger });
  }
  const ordered = (trigger) =>
    inserted
      .filter((run) => trigger === undefined || run.trigger === trigger)
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .map(({ id }) => id);

  const filters = [
    { state },
    { state, trigger: "owner" },
    { state, trigger: "scheduled" },
    { state: "passed", trigger: "owner" },
  ];
  for (const filter of filters.slice(0, 3)) {
    const { trigger } = filter;
    const args = trigger === undefined ? {} : { trigger };
    // Seven runs per trigger: one exact page, then a walk in uneven pages.
    const exact = await list(t, state, { ...args, limit: ordered(trigger).length });
    assert.equal(exact.nextCursor, null);

    const walked = [];
    let cursor;
    let issued;
    do {
      const page = await list(t, state, {
        ...args,
        limit: 3,
        ...(cursor === undefined ? {} : { cursor }),
      });
      walked.push(...page.items.map(({ runId }) => runId));
      issued ??= page.nextCursor;
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(walked, ordered(trigger));

    for (const other of filters) {
      if (other === filter) continue;
      const { state: otherState, ...otherArgs } = other;
      const { code } = await failure(
        list(t, otherState, { ...otherArgs, cursor: issued }),
      );
      assert.equal(code, "cursor_invalid", JSON.stringify([filter, other]));
    }
  }
});

test("a run moves between states with its evidence and each acting admin", async () => {
  for (const [decision, outcome] of [
    [{ decision: "settle", actualUnits: 7 }, { state: "settled", actualUnits: 7 }],
    [{ decision: "release" }, { state: "released" }],
  ]) {
    const { t, agentId } = await setup();
    // The published mutations read the real clock, so this call is long stale.
    const { runId, reservationId } = await addCall(t, agentId);
    const observe = async (state) => {
      const frames = await Promise.all(
        [adminId, secondAdminId].map((subject) =>
          queue(as(t, subject), { state }),
        ),
      );
      assert.deepEqual(frames[0], frames[1]);
      return frames[0].items;
    };
    const hold = {
      reservationId,
      reservedUnits: WORST,
      currency: "usd",
      minorUnitScale: 100,
    };

    const [calling] = await observe("calling");
    assert.equal(calling.runId, runId);
    assert.equal(calling.callingStartedAt, NOW);
    assert.equal(
      calling.recoverableAt,
      NOW + TIMEOUT + wakeLimits.STALE_CALL_GRACE_MS,
    );
    assert.deepEqual(calling.reservation, {
      ...hold,
      state: "held",
      resolutionActions: [],
    });

    await patch(t, "agentRuns", runId, { callingStartedAt: 1 });
    await mutate(t, "markCallUsageUnknown", { runId, resolutionNote: NOTE });
    await t.mutation((ctx) =>
      commitWakeResult(
        ctx,
        runId,
        {
          kind: "ok",
          rawOutput: PRIVATE,
          usage: { inputTokens: 100_000, outputTokens: 500 },
        },
        NOW,
      ),
    );
    assert.deepEqual(await observe("calling"), []);
    const [unknown] = await observe("usage_unknown");
    assert.equal(unknown.resolutionNote, "stale_call");
    assert.equal("recoverableAt" in unknown, false);
    const [recovered] = unknown.reservation.resolutionActions;
    assert.equal(typeof recovered.at, "number");
    assert.deepEqual(unknown.reservation, {
      ...hold,
      state: "unknown",
      reportedActualUnits: LATE_UNITS,
      resolutionNote: NOTE,
      resolutionActions: [
        { action: "recovered", adminSubjectId: adminId, at: recovered.at },
      ],
    });

    await mutate(
      t,
      "reconcileUnknownUsage",
      { reservationId, resolutionNote: NOTE, ...decision },
      secondAdminId,
    );
    assert.deepEqual(await observe("usage_unknown"), []);
    const [failed] = await observe("failed");
    assert.equal(failed.failureCode, "usage_reconciled");
    assert.deepEqual(failed.reservation, {
      ...hold,
      ...outcome,
      reportedActualUnits: LATE_UNITS,
      resolutionNote: `${NOTE}\n${NOTE}`,
      resolutionActions: [
        recovered,
        {
          action: outcome.state,
          adminSubjectId: secondAdminId,
          at: failed.finishedAt,
        },
      ],
    });

    const frame = JSON.stringify([calling, unknown, failed]);
    for (const hidden of [PRIVATE, owner]) {
      assert.equal(frame.includes(hidden), false, hidden);
    }
    // One run can be read whatever state it has reached.
    assert.deepEqual(await one(as(t, secondAdminId), runId), failed);
    // The owner's own reads never name the admins.
    for (const name of ["myAgentRuns", "myAgentUsage"]) {
      const owned = JSON.stringify(
        await as(t, owner).query(makeFunctionReference(`wakeBrowser:${name}`), {
          agentId,
        }),
      );
      for (const hidden of [adminId, secondAdminId, "resolutionActions"]) {
        assert.equal(owned.includes(hidden), false, `${name} ${hidden}`);
      }
    }
  }
});

test("offers recovery only for a call that recovery would accept", async () => {
  const { t, agentId } = await setup();
  const { runId, reservationId } = await addCall(t, agentId);
  const offered = async (state = "calling") =>
    "recoverableAt" in (await list(t, state)).items[0];
  assert.equal(await offered(), true);
  for (const [table, id, broken, restored] of [
    ["agentRuns", runId, { modelCallCount: 0 }, { modelCallCount: 1 }],
    ["agentRuns", runId, { actionCount: 1 }, { actionCount: 0 }],
    [
      "agentRuns",
      runId,
      { callingStartedAt: undefined },
      { callingStartedAt: NOW },
    ],
    ["usageReservations", reservationId, { state: "released" }, { state: "held" }],
  ]) {
    await patch(t, table, id, broken);
    assert.equal(await offered(), false);
    await patch(t, table, id, restored);
    assert.equal(await offered(), true);
  }
  await patch(t, "agentRuns", runId, { state: "reserved" });
  assert.equal(await offered("reserved"), false);
});

test("an inconsistent reservation is flagged without hiding other runs", async () => {
  const { t, agentId } = await setup();
  const broken = await addCall(t, agentId);
  const sound = await addCall(t, agentId, NOW + 1);
  await patch(t, "agentRuns", broken.runId, {
    reservationId: sound.reservationId,
  });
  const { items } = await list(t, "calling");
  assert.deepEqual(
    items.map((item) => [
      item.runId,
      item.reservation?.reservationId,
      item.reservationConflict,
      "recoverableAt" in item,
    ]),
    [
      [sound.runId, sound.reservationId, false, true],
      [broken.runId, undefined, true, false],
    ],
  );
});

test("denies every non-admin alike and stops a revoked admin", async () => {
  const { t, agentId } = await setup();
  const runIds = [];
  const denied = async (caller) => {
    for (const args of [
      { state: "usage_unknown" },
      { state: "usage_unknown", trigger: "scheduled" },
      { state: "junk", trigger: "junk", cursor: "junk", limit: 0 },
    ]) {
      assert.deepEqual(await failure(queue(caller, args)), DENIED);
    }
    for (const runId of [...runIds, "junk", 7]) {
      assert.deepEqual(await failure(one(caller, runId)), DENIED);
    }
  };
  const callers = [
    t,
    as(t, owner),
    as(t, revokedId),
    as(t, adminId, "https://example.com/other-issuer"),
  ];
  for (const caller of callers) await denied(caller);
  runIds.push(await addRun(t, agentId, { state: "usage_unknown" }));
  for (const caller of callers) await denied(caller);
  assert.equal((await one(as(t, adminId), runIds[0])).runId, runIds[0]);
  for (const missing of ["junk", 7, agentId]) {
    assert.equal(await one(as(t, adminId), missing), null);
  }

  const second = as(t, secondAdminId);
  assert.equal((await queue(second, { state: "usage_unknown" })).items.length, 1);
  await t.mutation(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const grant = grants.find(({ subjectId }) => subjectId === secondAdminId);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: adminId,
    });
  });
  await denied(second);
  assert.equal((await list(t, "usage_unknown")).items.length, 1);
});
