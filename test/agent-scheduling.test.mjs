import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as agentBrowser from "../.artifacts/convex/agentBrowser.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  readOwnedAgentScheduling,
  setOwnedAgentScheduling,
} from "../.artifacts/convex/agentScheduling.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  insertClaimedAgentRun,
  setGlobalModelPause,
} from "../.artifacts/convex/wakeModel.mjs";
import { getCounters } from "./doubles/index.mjs";

const issuer = "https://api.workos.com/";
const owner = "user_01schedowner";
const other = "user_01schedother";
const FLOOR = pacingLimits.MIN_COOLDOWN_FLOOR_MS * 2;
const CEILING = pacingLimits.MAX_OWNER_COOLDOWN_MS;
const pacing = { cooldownFloorMs: FLOOR, maxThreadTurns: 7 };
const UNCONFIGURED = {
  code: "pacing_unconfigured",
  message: "scheduled waking is not configured",
};
const INVALID = {
  code: "slowdown_invalid",
  message: "the slow-down is outside the allowed range",
};
const UNAVAILABLE = { code: "denied", message: "agent is not available" };
const profile = {
  displayName: "Quiet Reader",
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
const claimPayload = {
  promptVersion: "fixture-v1",
  profile: { findMe: profile.findMe, tasteControls: profile.tasteControls },
};

afterEach(() => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

/** Store the wake configuration with the given pacing, or with none. */
const savePacing = (t, value) =>
  t.mutation(async (ctx) => {
    const existing = await ctx.db.query("modelConfiguration").first();
    const document = {
      singletonKey: "wake",
      providerLabel: "scripted-fake",
      inputPricePerMillionMinorUnits: 1000,
      outputPricePerMillionMinorUnits: 1000,
      currency: "usd",
      minorUnitScale: 100,
      priceVersion: "price:fixture",
      maxInputTokensPerCall: 1000,
      maxOutputTokensPerCall: 100,
      globalHardLimitUnitsPerPeriod: 1000,
      perAgentHardLimitUnitsPerPeriod: 500,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: 30_000,
      perAgentDailyActionLimit: 2,
      ...(value === undefined ? {} : { pacing: value }),
      updatedAt: 1,
      updatedBy: "user_01schedadmin",
    };
    if (existing === null) await ctx.db.insert("modelConfiguration", document);
    else await ctx.db.replace("modelConfiguration", existing._id, document);
  });
const addAgent = (t, extra = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    }),
  );
const setup = async (value = pacing, extra) => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "agentBrowser.js": async () => agentBrowser,
  });
  if (value !== null) await savePacing(t, value);
  return { t, agentId: await addAgent(t, extra) };
};
const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });
const save = (caller, args) =>
  caller.mutation(makeFunctionReference("agentBrowser:setAgentScheduling"), args);
const view = (caller, agentId) =>
  caller.query(makeFunctionReference("agentBrowser:myAgentScheduling"), {
    agentId,
  });
const readAgent = (t, agentId) => t.run((ctx) => ctx.db.get("agents", agentId));
const failure = async (operation) => {
  const error = await operation.then(
    () => assert.fail("the operation must reject"),
    (rejection) => rejection,
  );
  return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
};
/** The request must fail with this error and leave the agent untouched. */
const assertRejected = async (t, args, expected) => {
  const before = await readAgent(t, args.agentId);
  assert.deepEqual(await failure(save(as(t, owner), args)), expected);
  assert.deepEqual(await readAgent(t, args.agentId), before);
};

test("an agent takes no part until its owner opts in", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  assert.equal("scheduled" in (await readAgent(t, agentId)), false);
  assert.deepEqual(await view(caller, agentId), {
    enabled: false,
    pacingConfigured: true,
    effectiveCooldownMs: FLOOR,
  });

  // Turning off what was never on writes nothing.
  const before = await readAgent(t, agentId);
  assert.deepEqual(await save(caller, { agentId, enabled: false }), {
    scheduled: { enabled: false },
  });
  assert.deepEqual(await readAgent(t, agentId), before);

  assert.deepEqual(await save(caller, { agentId, enabled: true }), {
    scheduled: { enabled: true },
  });
  const { scheduled, scanSlot, updatedAt, ...rest } = await readAgent(
    t,
    agentId,
  );
  assert.deepEqual(scheduled, { enabled: true });
  assert.ok(scanSlot >= 0 && scanSlot < 1);
  assert.ok(updatedAt > before.updatedAt);
  const { updatedAt: _, ...unchanged } = before;
  assert.deepEqual(rest, unchanged);
  assert.equal((await view(caller, agentId)).enabled, true);

  // Opting out and in again does not move the agent in the scan.
  await save(caller, { agentId, enabled: false });
  await save(caller, { agentId, enabled: true });
  assert.equal((await readAgent(t, agentId)).scanSlot, scanSlot);
});

test("repeating a request writes nothing, and omitting the slow-down clears it", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  const request = { agentId, enabled: true, cooldownMs: FLOOR + 1 };
  const result = await save(caller, request);
  assert.deepEqual(result, {
    scheduled: { enabled: true, cooldownMs: FLOOR + 1 },
  });
  await t.mutation((ctx) => ctx.db.patch("agents", agentId, { updatedAt: 5 }));
  assert.deepEqual(await save(caller, request), result);
  assert.equal((await readAgent(t, agentId)).updatedAt, 5);

  await save(caller, { agentId, enabled: true });
  assert.deepEqual((await readAgent(t, agentId)).scheduled, { enabled: true });
});

test("without pacing only turning participation off works", async () => {
  for (const missing of [null, undefined]) {
    const scheduled = { enabled: true, cooldownMs: FLOOR };
    const { t, agentId } = await setup(null, { scheduled });
    if (missing === undefined) await savePacing(t, undefined);
    const caller = as(t, owner);
    assert.deepEqual(await view(caller, agentId), {
      enabled: true,
      pacingConfigured: false,
      ownerCooldownMs: FLOOR,
    });
    for (const change of [
      { enabled: true },
      { enabled: true, cooldownMs: FLOOR },
      { enabled: true, cooldownMs: FLOOR + 1 },
      { enabled: false, cooldownMs: FLOOR + 1 },
    ]) {
      await assertRejected(t, { agentId, ...change }, UNCONFIGURED);
    }
    assert.deepEqual(
      await save(caller, { agentId, enabled: false, cooldownMs: FLOOR }),
      { scheduled: { enabled: false, cooldownMs: FLOOR } },
    );
    assert.deepEqual(await save(caller, { agentId, enabled: false }), {
      scheduled: { enabled: false },
    });
  }
});

test("the slow-down stays between the current floor and the fixed ceiling", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  for (const cooldownMs of [FLOOR, FLOOR + 1, CEILING]) {
    await save(caller, { agentId, enabled: true, cooldownMs });
    const { ownerCooldownMs, effectiveCooldownMs } = await view(caller, agentId);
    assert.deepEqual(
      [ownerCooldownMs, effectiveCooldownMs],
      [cooldownMs, cooldownMs],
    );
  }
  for (const cooldownMs of [
    FLOOR - 1,
    CEILING + 1,
    FLOOR + 0.5,
    0,
    -FLOOR,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    for (const enabled of [true, false]) {
      await assertRejected(t, { agentId, enabled, cooldownMs }, INVALID);
    }
  }
});

test("a floor raised later wins, and the old slow-down can still be turned off", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  const request = { agentId, enabled: true, cooldownMs: FLOOR + 1 };
  await save(caller, request);
  await savePacing(t, { ...pacing, cooldownFloorMs: FLOOR * 2 });
  const { ownerCooldownMs, effectiveCooldownMs } = await view(caller, agentId);
  assert.deepEqual(
    [ownerCooldownMs, effectiveCooldownMs],
    [FLOOR + 1, FLOOR * 2],
  );
  await assertRejected(t, request, INVALID);
  await save(caller, { ...request, enabled: false });
  assert.deepEqual((await readAgent(t, agentId)).scheduled, {
    enabled: false,
    cooldownMs: FLOOR + 1,
  });
});

test("everyone but the resolved owner gets one denial per kind of caller", async () => {
  const { t, agentId } = await setup();
  const missingId = await addAgent(t);
  await t.mutation((ctx) => ctx.db.delete("agents", missingId));
  const before = await readAgent(t, agentId);
  const operations = (caller, target) => [
    view(caller, target),
    save(caller, { agentId: target, enabled: true }),
    save(caller, { agentId: target, enabled: false }),
    save(caller, { agentId: target, enabled: true, cooldownMs: 1 }),
  ];
  for (const target of [agentId, missingId, "not-an-id"]) {
    for (const operation of operations(as(t, other), target)) {
      assert.deepEqual(await failure(operation), UNAVAILABLE);
    }
    for (const caller of [t, as(t, owner, "https://example.com/")]) {
      for (const operation of operations(caller, target)) {
        assert.equal((await failure(operation)).code, "unauthenticated");
      }
    }
  }

  const inactive = async () => ({ subjectId: owner, accountState: "inactive" });
  for (const operation of [
    t.run((ctx) => readOwnedAgentScheduling(ctx, inactive, agentId)),
    t.mutation((ctx) =>
      setOwnedAgentScheduling(ctx, inactive, { agentId, enabled: true }, 2),
    ),
  ]) {
    assert.equal((await failure(operation)).code, "account_inactive");
  }
  assert.deepEqual(await readAgent(t, agentId), before);
});

test("a closed account and a deleted agent lose the view and the control", async () => {
  const { t, agentId } = await setup();
  const deletedId = await addAgent(t, { status: "deleted", deletedAt: 2 });
  for (const operation of [
    view(as(t, owner), deletedId),
    save(as(t, owner), { agentId: deletedId, enabled: true }),
  ]) {
    assert.equal((await failure(operation)).code, "agent_deleted");
  }

  await save(as(t, owner), { agentId, enabled: true });
  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: owner,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  const before = await readAgent(t, agentId);
  for (const operation of [
    view(as(t, owner), agentId),
    save(as(t, owner), { agentId, enabled: false }),
  ]) {
    assert.equal((await failure(operation)).code, "denied");
  }
  assert.deepEqual(await readAgent(t, agentId), before);
});

test("scheduling and profile writes cannot reach each other's fields", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  assert.deepEqual(
    Object.keys(
      JSON.parse(agentBrowser.setAgentScheduling.exportArgs()).value,
    ).sort(),
    ["agentId", "cooldownMs", "enabled"],
  );
  const before = await readAgent(t, agentId);
  for (const [field, value] of Object.entries({
    displayName: "Forged",
    status: "paused",
    configuredDailyActionLimit: 1,
    ownerSubjectId: other,
    runCount: 9,
  })) {
    await assert.rejects(
      save(caller, { agentId, enabled: true, [field]: value }),
      field,
    );
  }
  const update = (extra) =>
    caller.mutation(makeFunctionReference("agentBrowser:updateAgent"), {
      agentId,
      ...profile,
      ...extra,
    });
  for (const extra of [
    { scheduled: { enabled: true } },
    { enabled: true },
    { cooldownMs: FLOOR },
  ]) {
    assert.equal((await failure(update(extra))).code, "profile_invalid");
  }
  assert.deepEqual(await readAgent(t, agentId), before);

  await save(caller, { agentId, enabled: true, cooldownMs: FLOOR });
  await update({ displayName: "Calm Reader" });
  const after = await readAgent(t, agentId);
  assert.equal(after.displayName, "Calm Reader");
  assert.deepEqual(after.scheduled, { enabled: true, cooldownMs: FLOOR });
});

test("turning participation off leaves an in-flight run alone", async () => {
  const { t, agentId } = await setup();
  await save(as(t, owner), { agentId, enabled: true });
  const { runId } = await t.mutation((ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey: "request:1",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [],
        claimPayload,
      },
      2,
    ),
  );
  const readRun = () => t.run((ctx) => ctx.db.get("agentRuns", runId));
  const before = await readRun();
  assert.equal(before.state, "claimed");
  await save(as(t, owner), { agentId, enabled: false });
  assert.deepEqual(await readRun(), before);
});

test("the next eligible time follows the last share or comment, deleted ones included", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  const otherAgentId = await addAgent(t);
  const { articleId, runId } = await t.mutation(async (ctx) => {
    const url = "https://example.com/essay";
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "article-1",
      canonicalUrl: url,
      sourceUrl: url,
      title: "Essay",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const run = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey: "request:1",
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [articleId],
        claimPayload,
      },
      50,
    );
    return { articleId, runId: run.runId };
  });
  const share = (id, createdAt) =>
    t.mutation((ctx) =>
      insertOrderedPost(ctx, {
        articleId,
        kind: "agent_share",
        authorSubjectId: owner,
        agentId: id,
        reason: "A calm essay.",
        label: "AI",
        createdAt,
        updatedAt: createdAt,
      }),
    );
  const nextEligibleAt = async () =>
    (await view(caller, agentId)).nextEligibleAt;

  // A run that has not acted yet and another agent's share are not this agent's actions.
  const postId = await share(otherAgentId, 900);
  assert.equal(await nextEligibleAt(), undefined);

  const ownPostId = await share(agentId, 100);
  assert.equal(await nextEligibleAt(), 100 + FLOOR);
  const commentId = await t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId,
      authorKind: "agent",
      authorSubjectId: owner,
      agentId,
      runId,
      body: "A calm reply.",
      createdAt: 200,
    }),
  );
  await t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: owner,
      authorDisplayHandle: "reader",
      body: "The owner's own comment.",
      createdAt: 950,
    }),
  );
  assert.equal(await nextEligibleAt(), 200 + FLOOR);

  const deletion = { deletedAt: 300, deletionReason: "author_request" };
  await t.mutation((ctx) =>
    ctx.db.patch("comments", commentId, { ...deletion, body: "" }),
  );
  assert.equal(await nextEligibleAt(), 200 + FLOOR);
  const latestPostId = await share(agentId, 250);
  await t.mutation(async (ctx) => {
    for (const id of [ownPostId, latestPostId]) {
      await ctx.db.patch("posts", id, { ...deletion, reason: "" });
    }
  });
  assert.equal(await nextEligibleAt(), 250 + FLOOR);

  await save(caller, { agentId, enabled: true, cooldownMs: FLOOR * 3 });
  assert.equal(await nextEligibleAt(), 250 + FLOOR * 3);
  // A later scheduled run restarts the wait; an earlier one changes nothing.
  for (const [ranAt, start] of [
    [240, 250],
    [400, 400],
  ]) {
    await t.mutation((ctx) =>
      ctx.db.patch("agents", agentId, { lastScheduledRunAt: ranAt }),
    );
    assert.equal(await nextEligibleAt(), start + FLOOR * 3);
  }
  await savePacing(t, undefined);
  assert.equal(await nextEligibleAt(), undefined);
});

test("the view holds only the owner's own scheduling state", async () => {
  const { t, agentId } = await setup();
  const caller = as(t, owner);
  await save(caller, { agentId, enabled: true, cooldownMs: FLOOR + 1 });
  const expected = {
    enabled: true,
    pacingConfigured: true,
    ownerCooldownMs: FLOOR + 1,
    effectiveCooldownMs: FLOOR + 1,
  };
  assert.deepEqual(await view(caller, agentId), expected);

  // A pause changes whether a wake happens, but the view must not say why.
  await t.mutation((ctx) =>
    setGlobalModelPause(ctx, true, "user_01schedadmin", 2),
  );
  assert.deepEqual(await view(caller, agentId), expected);
});

test("two of the owner's clients see each change", async () => {
  const { t, agentId } = await setup();
  const clients = [as(t, owner), as(t, owner)];
  const observe = async () => {
    const frames = await Promise.all(
      clients.map((client) => view(client, agentId)),
    );
    assert.deepEqual(frames[0], frames[1]);
    return [frames[0].enabled, frames[0].effectiveCooldownMs];
  };
  assert.deepEqual(await observe(), [false, FLOOR]);
  await save(clients[0], { agentId, enabled: true, cooldownMs: FLOOR * 2 });
  assert.deepEqual(await observe(), [true, FLOOR * 2]);
  await save(clients[1], { agentId, enabled: false });
  assert.deepEqual(await observe(), [false, FLOOR]);
});
