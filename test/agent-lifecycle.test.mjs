import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { beforeEach } from "node:test";
import { convexTest } from "convex-test";
import {
  deleteOwnedAgent,
  setOwnedAgentActive,
  updateOwnedAgent,
} from "../.artifacts/convex/agentMutations.mjs";
import {
  listOwnedAgents,
  readOwnedAgentProfile,
} from "../.artifacts/convex/agentProfileQueries.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 2_000_000;
const ownerSubjectId = "subject:owner";
const otherSubjectId = "subject:other";
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const profile = () => ({
  displayName: "Quiet Reader",
  findMe: "Find thoughtful small-web writing.",
  tasteControls: { ...tasteControls },
});

let currentIdentity = {
  subjectId: ownerSubjectId,
  accountState: "active",
};
const resolver = async () => currentIdentity;

beforeEach(() => {
  currentIdentity = {
    subjectId: ownerSubjectId,
    accountState: "active",
  };
});

const configurePolicy = (t, maxAgentsPerOwner = 5) =>
  t.mutation((ctx) =>
    ctx.db.insert("abusePolicy", {
      singletonKey: "abuse",
      maxAgentsPerOwner,
      maxCommentsPerWindow: 30,
      commentWindowMs: 3_600_000,
      maxReportsPerWindow: 10,
      reportWindowMs: 86_400_000,
      maxSuggestionsPerWindow: 5,
      suggestionWindowMs: 86_400_000,
      updatedAt: 1,
      updatedBy: "subject:admin",
    }),
  );

const insertAgent = async (
  t,
  {
    owner = ownerSubjectId,
    displayName = "Existing Reader",
    status = "active",
    createdAt = 10,
    advancedPersonality,
    configuredDailyActionLimit,
    moderation,
    scheduled,
  } = {},
) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName,
      findMe: "Find small-web writing.",
      tasteControls: { ...tasteControls },
      ...(advancedPersonality === undefined
        ? {}
        : { advancedPersonality }),
      ...(configuredDailyActionLimit === undefined
        ? {}
        : { configuredDailyActionLimit }),
      ...(moderation === undefined ? {} : { moderation }),
      ...(scheduled === undefined ? {} : { scheduled }),
      status,
      createdAt,
      updatedAt: createdAt,
    }),
  );

const setActive = (t, agentId, active, timestamp = now) =>
  t.mutation((ctx) =>
    setOwnedAgentActive(ctx, resolver, agentId, active, timestamp),
  );

const removeAgent = (t, agentId, timestamp = now) =>
  t.mutation((ctx) => deleteOwnedAgent(ctx, resolver, agentId, timestamp));

const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.code, code);
  return error;
};

const insertRun = async (
  t,
  agentId,
  {
    state = "claimed",
    requestKey = "request-key",
    modelCallCount = 0,
    createdAt = 10,
  } = {},
) =>
  t.mutation((ctx) =>
    ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId,
      requestKey,
      state,
      candidateArticleIds: [],
      modelCallCount,
      actionCount: 0,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: {
          findMe: "Find small-web writing.",
          tasteControls: { ...tasteControls },
        },
      },
      trigger: "owner",
      wakeKind: "owner_shelf",
      ...(state === "calling" ? { callingStartedAt: createdAt } : {}),
      createdAt,
      updatedAt: createdAt,
    }),
  );

const insertAccount = async (
  t,
  {
    scope,
    agentId,
    reservedUnits = 0,
    periodKey = "2026-12-27",
  } = {},
) =>
  t.mutation((ctx) =>
    ctx.db.insert("usageAccounts", {
      scope,
      ...(scope === "agent" ? { agentId } : {}),
      periodKey,
      currency: "USD",
      minorUnitScale: 9,
      hardLimitUnits: 1_000,
      reservedUnits,
      settledUnits: 0,
      breached: false,
      hardLimitUpdatedAt: 1,
      hardLimitUpdatedBy: "subject:admin",
      updatedAt: 1,
    }),
  );

const attachReservation = async (
  t,
  runId,
  accountIds,
  reservedUnits,
) => {
  const reservationId = await t.mutation((ctx) =>
    ctx.db.insert("usageReservations", {
      runId,
      accountIds,
      state: "held",
      reservedUnits,
      currency: "USD",
      minorUnitScale: 9,
      providerPriceVersion: "fixture-price-v1",
      inputPricePerMillionMinorUnits: 1,
      outputPricePerMillionMinorUnits: 1,
      modelCallTimeoutMs: 30_000,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  await t.mutation((ctx) =>
    ctx.db.patch("agentRuns", runId, { reservationId }),
  );
  return reservationId;
};

test("enforces the owner matrix for pause, resume, and delete", async () => {
  const t = makeTest();
  const ownedId = await insertAgent(t);
  const otherId = await insertAgent(t, { owner: otherSubjectId });
  const deletedId = await insertAgent(t, { status: "deleted" });
  const before = await t.run((ctx) => ctx.db.query("agents").take(10));

  for (const operation of [
    (agentId) => setActive(t, agentId, false),
    (agentId) => setActive(t, agentId, true),
    (agentId) => removeAgent(t, agentId),
  ]) {
    currentIdentity = null;
    await expectCode(operation(ownedId), "unauthenticated");
    currentIdentity = {
      subjectId: ownerSubjectId,
      accountState: "inactive",
    };
    await expectCode(operation(ownedId), "account_inactive");
  }

  currentIdentity = {
    subjectId: otherSubjectId,
    accountState: "active",
  };
  for (const operation of [
    (agentId) => setActive(t, agentId, false),
    (agentId) => setActive(t, agentId, true),
    (agentId) => removeAgent(t, agentId),
  ]) {
    const crossOwner = await expectCode(operation(ownedId), "denied");
    const missing = await expectCode(
      operation("not-an-agent-id"),
      "denied",
    );
    assert.equal(crossOwner.message, missing.message);
  }

  currentIdentity = {
    subjectId: ownerSubjectId,
    accountState: "active",
  };
  for (const operation of [
    (agentId) => setActive(t, agentId, false),
    (agentId) => setActive(t, agentId, true),
    (agentId) => removeAgent(t, agentId),
  ]) {
    await expectCode(operation(deletedId), "agent_deleted");
  }
  await expectCode(setActive(t, ownedId, "yes"), "invalid_request");

  assert.deepEqual(
    await t.run((ctx) => ctx.db.query("agents").take(10)),
    before,
  );
  assert.equal(
    await t.run((ctx) => ctx.db.query("agentRuns").take(10)).then((r) => r.length),
    0,
  );
  assert.ok(otherId);
});

test("keeps pause and resume idempotent without creating work or touching the ledger", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const agentId = await insertAgent(t);
  await t.mutation((ctx) =>
    ctx.db.insert("modelControlState", {
      singletonKey: "modelControl",
      globalPaused: true,
      globalPauseGeneration: 1,
      updatedAt: 1,
      updatedBy: "subject:admin",
    }),
  );

  assert.deepEqual(await setActive(t, agentId, false, now), {
    status: "paused",
  });
  const paused = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.equal(paused.status, "paused");
  assert.equal(paused.updatedAt, now);

  assert.deepEqual(await setActive(t, agentId, false, now + 10), {
    status: "paused",
  });
  const replayedPause = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.deepEqual(replayedPause, paused);

  assert.deepEqual(await setActive(t, agentId, true, now + 20), {
    status: "active",
  });
  const active = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.equal(active.status, "active");
  assert.equal(active.updatedAt, now + 20);

  assert.deepEqual(await setActive(t, agentId, true, now + 30), {
    status: "active",
  });
  assert.deepEqual(await t.run((ctx) => ctx.db.get("agents", agentId)), active);
  for (const table of ["agentRuns", "usageReservations", "usageAccounts"]) {
    assert.deepEqual(
      await t.run((ctx) => ctx.db.query(table).take(10)),
      [],
      table,
    );
  }
});

test("cancels claimed and reserved runs, releases their holds, and spares a calling run", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const globalAccountId = await insertAccount(t, {
    scope: "global",
    reservedUnits: 10,
  });
  const agentAccountId = await insertAccount(t, {
    scope: "agent",
    agentId,
    reservedUnits: 10,
  });
  const accountIds = [globalAccountId, agentAccountId];

  const claimedRunId = await insertRun(t, agentId, { requestKey: "claimed" });
  const reservedRunId = await insertRun(t, agentId, {
    state: "reserved",
    requestKey: "reserved",
  });
  const reservedReservationId = await attachReservation(
    t,
    reservedRunId,
    accountIds,
    4,
  );
  const callingRunId = await insertRun(t, agentId, {
    state: "calling",
    requestKey: "calling",
    modelCallCount: 1,
  });
  const callingReservationId = await attachReservation(
    t,
    callingRunId,
    accountIds,
    6,
  );
  const callingBefore = await t.run((ctx) =>
    ctx.db.get("agentRuns", callingRunId),
  );
  const callingReservationBefore = await t.run((ctx) =>
    ctx.db.get("usageReservations", callingReservationId),
  );

  assert.deepEqual(await setActive(t, agentId, false, now), {
    status: "paused",
  });

  for (const runId of [claimedRunId, reservedRunId]) {
    const run = await t.run((ctx) => ctx.db.get("agentRuns", runId));
    assert.equal(run.state, "cancelled");
    assert.equal(run.failureCode, "paused");
    assert.equal(run.updatedAt, now);
    assert.equal(run.finishedAt, now);
    assert.equal(run.modelCallCount, 0);
    assert.equal(run.actionCount, 0);
  }
  const released = await t.run((ctx) =>
    ctx.db.get("usageReservations", reservedReservationId),
  );
  assert.equal(released.state, "released");
  assert.equal(released.updatedAt, now);

  assert.deepEqual(
    await t.run((ctx) => ctx.db.get("agentRuns", callingRunId)),
    callingBefore,
  );
  assert.deepEqual(
    await t.run((ctx) =>
      ctx.db.get("usageReservations", callingReservationId),
    ),
    callingReservationBefore,
  );
  for (const accountId of accountIds) {
    const account = await t.run((ctx) =>
      ctx.db.get("usageAccounts", accountId),
    );
    assert.equal(account.reservedUnits, 6);
    assert.equal(account.settledUnits, 0);
    assert.equal(account.updatedAt, now);
  }
});

test("rolls back a pause when a held reservation cannot be released", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const globalAccountId = await insertAccount(t, {
    scope: "global",
    reservedUnits: 1,
  });
  const agentAccountId = await insertAccount(t, {
    scope: "agent",
    agentId,
    reservedUnits: 1,
  });
  const runId = await insertRun(t, agentId, {
    state: "reserved",
    requestKey: "reserved",
  });
  const reservationId = await attachReservation(
    t,
    runId,
    [globalAccountId, agentAccountId],
    4,
  );

  await expectCode(
    setActive(t, agentId, false, now),
    "reservation_account_underflow",
  );
  const agent = await t.run((ctx) => ctx.db.get("agents", agentId));
  const run = await t.run((ctx) => ctx.db.get("agentRuns", runId));
  const reservation = await t.run((ctx) =>
    ctx.db.get("usageReservations", reservationId),
  );
  assert.equal(agent.status, "active");
  assert.equal(agent.updatedAt, 10);
  assert.equal(run.state, "reserved");
  assert.equal(reservation.state, "held");
  for (const accountId of [globalAccountId, agentAccountId]) {
    const account = await t.run((ctx) =>
      ctx.db.get("usageAccounts", accountId),
    );
    assert.equal(account.reservedUnits, 1);
    assert.equal(account.updatedAt, 1);
  }
});

test("fails resume closed without policy or active-agent capacity", async () => {
  const unconfigured = makeTest();
  const unconfiguredId = await insertAgent(unconfigured, { status: "paused" });
  const unconfiguredError = await expectCode(
    setActive(unconfigured, unconfiguredId, true),
    "agent_policy_unconfigured",
  );
  assert.equal(unconfiguredError.details?.action, "agent_resume");
  assert.equal(
    (await unconfigured.run((ctx) => ctx.db.get("agents", unconfiguredId))).status,
    "paused",
  );

  const limited = makeTest();
  await configurePolicy(limited, 1);
  const limitedId = await insertAgent(limited, { status: "paused" });
  await insertAgent(limited);
  await expectCode(setActive(limited, limitedId, true), "agent_limit_reached");
  assert.equal(
    (await limited.run((ctx) => ctx.db.get("agents", limitedId))).status,
    "paused",
  );
  assert.deepEqual(
    await limited.run((ctx) => ctx.db.query("agentRuns").take(10)),
    [],
  );

  const available = makeTest();
  await configurePolicy(available, 2);
  const availableId = await insertAgent(available, { status: "paused" });
  await insertAgent(available);
  assert.deepEqual(await setActive(available, availableId, true), {
    status: "active",
  });
});

test("deletes terminally without cascading and retains historical attribution", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t, {
    displayName: "Retained Name",
    advancedPersonality: "Private note.",
    configuredDailyActionLimit: 3,
    moderation: {
      requiresRename: true,
      moderatedAt: 2,
      moderatedBy: "subject:admin",
    },
    scheduled: { enabled: true, cooldownMs: 10_000 },
  });
  const { articleId, postId } = await t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/lifecycle",
      sourceUrl: "https://example.com/lifecycle",
      title: "A lifecycle article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: ownerSubjectId,
      agentId,
      reason: "A quiet discovery.",
      label: "AI",
      createdAt: 10,
      updatedAt: 10,
    });
    await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: ownerSubjectId,
      authorDisplayHandle: "reader",
      body: "A retained human comment.",
      createdAt: 20,
    });
    return { articleId, postId };
  });
  const agentAccountId = await insertAccount(t, {
    scope: "agent",
    agentId,
    reservedUnits: 5,
  });
  const globalAccountId = await insertAccount(t, {
    scope: "global",
    reservedUnits: 5,
  });
  const runId = await insertRun(t, agentId, {
    state: "calling",
    requestKey: "calling",
    modelCallCount: 1,
  });
  const reservationId = await attachReservation(
    t,
    runId,
    [globalAccountId, agentAccountId],
    5,
  );
  const before = await t.run(async (ctx) => ({
    posts: await ctx.db.query("posts").take(10),
    comments: await ctx.db.query("comments").take(10),
    runs: await ctx.db.query("agentRuns").take(10),
    reservations: await ctx.db.query("usageReservations").take(10),
    accounts: await ctx.db.query("usageAccounts").take(10),
  }));
  const agentBefore = await t.run((ctx) => ctx.db.get("agents", agentId));

  assert.deepEqual(await removeAgent(t, agentId, now), { status: "deleted" });
  const deleted = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.updatedAt, now);
  assert.equal(deleted.deletedAt, now);
  const {
    status: _deletedStatus,
    updatedAt: _deletedUpdatedAt,
    deletedAt: _deletedAt,
    ...deletedProfile
  } = deleted;
  const {
    status: _beforeStatus,
    updatedAt: _beforeUpdatedAt,
    deletedAt: _beforeDeletedAt,
    ...beforeProfile
  } = agentBefore;
  assert.deepEqual(deletedProfile, beforeProfile);

  assert.deepEqual(
    await t.run(async (ctx) => ({
      posts: await ctx.db.query("posts").take(10),
      comments: await ctx.db.query("comments").take(10),
      runs: await ctx.db.query("agentRuns").take(10),
      reservations: await ctx.db.query("usageReservations").take(10),
      accounts: await ctx.db.query("usageAccounts").take(10),
    })),
    before,
  );
  const ownerList = await t.run((ctx) => listOwnedAgents(ctx, resolver, {}));
  assert.deepEqual(ownerList.items, []);
  await expectCode(
    t.run((ctx) => readOwnedAgentProfile(ctx, resolver, agentId)),
    "agent_deleted",
  );
  for (const operation of [
    (agentId) => setActive(t, agentId, false),
    (agentId) => setActive(t, agentId, true),
    (agentId) => removeAgent(t, agentId),
    (agentId) =>
      t.mutation((ctx) =>
        updateOwnedAgent(ctx, resolver, { agentId, ...profile() }, now),
      ),
  ]) {
    await expectCode(operation(agentId), "agent_deleted");
  }

  const feed = await t.run((ctx) => listPublicFeed(ctx, {}));
  assert.equal(feed.items[0].postId, postId);
  assert.equal(feed.items[0].agentDisplayName, "Retained Name");
  assert.equal(feed.items[0].label, "AI");
  assert.ok(articleId);
  assert.ok(reservationId);
});

test("deletion cancels pre-call runs and keeps every hold that reached a call", async () => {
  for (const status of ["active", "paused"]) {
    const t = makeTest();
    const agentId = await insertAgent(t, { status });
    const otherAgentId = await insertAgent(t);
    const reservedUnits = 4 + 6 + 7 + 8;
    const accountIds = [
      await insertAccount(t, { scope: "global", reservedUnits }),
      await insertAccount(t, { scope: "agent", agentId, reservedUnits }),
    ];
    const addRun = async (state, units, id = agentId) => {
      const runId = await insertRun(t, id, {
        state,
        requestKey: `${state}-${id}`,
        modelCallCount: state === "calling" || state === "usage_unknown" ? 1 : 0,
      });
      const reservationId =
        units === undefined
          ? undefined
          : await attachReservation(t, runId, accountIds, units);
      return { runId, reservationId };
    };
    const claimed = await addRun("claimed");
    const reserved = await addRun("reserved", 4);
    const calling = await addRun("calling", 6);
    const unknown = await addRun("usage_unknown", 7);
    await t.mutation((ctx) =>
      ctx.db.patch("usageReservations", unknown.reservationId, {
        state: "unknown",
      }),
    );
    const passed = await addRun("passed");
    const otherReserved = await addRun("reserved", 8, otherAgentId);
    const read = ({ runId, reservationId }) =>
      t.run(async (ctx) => ({
        run: await ctx.db.get("agentRuns", runId),
        reservation:
          reservationId === undefined
            ? null
            : await ctx.db.get("usageReservations", reservationId),
      }));
    const kept = [calling, unknown, passed, otherReserved];
    const keptBefore = await Promise.all(kept.map(read));

    assert.deepEqual(await removeAgent(t, agentId), { status: "deleted" });

    for (const entry of [claimed, reserved]) {
      const { run } = await read(entry);
      assert.equal(run.state, "cancelled");
      assert.equal(run.failureCode, "cancelled");
      assert.equal(run.finishedAt, now);
      assert.equal(run.modelCallCount, 0);
      assert.equal(run.actionCount, 0);
    }
    const { reservation } = await read(reserved);
    assert.equal(reservation.state, "released");
    assert.equal(reservation.reservedUnits, 4);
    assert.deepEqual(await Promise.all(kept.map(read)), keptBefore);
    for (const accountId of accountIds) {
      const account = await t.run((ctx) =>
        ctx.db.get("usageAccounts", accountId),
      );
      assert.equal(account.reservedUnits, reservedUnits - 4);
      assert.equal(account.settledUnits, 0);
    }
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("rolls back a deletion when a held reservation cannot be released", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const accountIds = [
    await insertAccount(t, { scope: "global", reservedUnits: 1 }),
    await insertAccount(t, { scope: "agent", agentId, reservedUnits: 1 }),
  ];
  await insertRun(t, agentId, { requestKey: "claimed" });
  const runId = await insertRun(t, agentId, { state: "reserved" });
  await attachReservation(t, runId, accountIds, 4);
  const read = () =>
    t.run(async (ctx) => ({
      agents: await ctx.db.query("agents").take(10),
      runs: await ctx.db.query("agentRuns").take(10),
      reservations: await ctx.db.query("usageReservations").take(10),
      accounts: await ctx.db.query("usageAccounts").take(10),
    }));
  const before = await read();

  await expectCode(removeAgent(t, agentId), "reservation_account_underflow");
  assert.deepEqual(await read(), before);
});

test("keeps the lifecycle boundary local, indexed, and call-free", async () => {
  const agentSource = await readFile(
    new URL("../convex/agentMutations.ts", import.meta.url),
    "utf8",
  );
  const wakeSource = await readFile(
    new URL("../convex/wakeModel.ts", import.meta.url),
    "utf8",
  );
  const schemaSource = await readFile(
    new URL("../convex/schema.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(agentSource, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(agentSource, /\bfetch\s*\(|\bmodelCall\b/);
  assert.doesNotMatch(wakeSource, /\bfetch\s*\(|\bmodelCall\b/);
  assert.match(agentSource, /"agent_resume"/);
  assert.match(agentSource, /cancelPreCallRun/);
  assert.match(schemaSource, /by_agentId_and_state/);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
