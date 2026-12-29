import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { beforeEach } from "node:test";
import { convexTest } from "convex-test";
import {
  createOwnedAgent,
  updateOwnedAgent,
} from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const ownerSubjectId = "subject:owner";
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
const policy = (maxAgentsPerOwner = 1) => ({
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

const configurePolicy = (t, maxAgentsPerOwner = 1) =>
  t.mutation((ctx) => ctx.db.insert("abusePolicy", policy(maxAgentsPerOwner)));

const create = (t, args = profile(), timestamp = now) =>
  t.mutation((ctx) => createOwnedAgent(ctx, resolver, args, timestamp));

const update = (t, agentId, args = profile(), timestamp = now) =>
  t.mutation((ctx) =>
    updateOwnedAgent(ctx, resolver, { agentId, ...args }, timestamp),
  );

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
      ...(advancedPersonality === undefined ? {} : { advancedPersonality }),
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

test("creates one normalized active agent and changes no other product record", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const result = await create(t, {
    displayName: "  Quiet Reader  ",
    findMe: "  Find thoughtful\nsmall-web writing.  ",
    advancedPersonality: "   ",
    tasteControls: { ...tasteControls },
  });
  const stored = await t.run((ctx) => ctx.db.get("agents", result.agentId));
  assert.equal(stored.ownerSubjectId, ownerSubjectId);
  assert.equal(stored.displayName, "Quiet Reader");
  assert.equal(stored.findMe, "Find thoughtful\nsmall-web writing.");
  assert.equal("advancedPersonality" in stored, false);
  assert.equal(stored.status, "active");
  assert.equal(stored.createdAt, now);
  assert.equal(stored.updatedAt, now);
  for (const serverField of [
    "label",
    "configuredDailyActionLimit",
    "budget",
    "provider",
    "attribution",
    "scheduled",
    "moderation",
  ]) {
    assert.equal(serverField in stored, false, serverField);
  }
  const delta = await t.run(async (ctx) => ({
    agents: await ctx.db.query("agents").take(10),
    runs: await ctx.db.query("agentRuns").take(10),
    reservations: await ctx.db.query("usageReservations").take(10),
    accounts: await ctx.db.query("usageAccounts").take(10),
  }));
  assert.equal(delta.agents.length, 1);
  assert.deepEqual(delta.runs, []);
  assert.deepEqual(delta.reservations, []);
  assert.deepEqual(delta.accounts, []);
});

test("checks authorization before profile and policy validation", async () => {
  const t = makeTest();
  await configurePolicy(t);
  currentIdentity = null;
  await expectCode(create(t, { displayName: "" }), "unauthenticated");
  currentIdentity = {
    subjectId: ownerSubjectId,
    accountState: "inactive",
  };
  await expectCode(create(t, { displayName: "" }), "account_inactive");
  currentIdentity = {
    subjectId: ownerSubjectId,
    accountState: "active",
  };
  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: ownerSubjectId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  await expectCode(create(t, { displayName: "" }), "denied");
  assert.equal(
    (await t.run((ctx) => ctx.db.query("agents").take(10))).length,
    0,
  );
});

test("rejects malformed whole profiles and forged capability fields atomically", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const invalidProfiles = [
    { ...profile(), displayName: "" },
    { ...profile(), findMe: " " },
    { ...profile(), tasteControls: { ...tasteControls, tone: "formal" } },
    { ...profile(), ownerSubjectId: "forged" },
    { ...profile(), status: "paused" },
    { ...profile(), configuredDailyActionLimit: 3 },
    { ...profile(), runCount: 3 },
    { ...profile(), createdAt: 1 },
    { ...profile(), updatedAt: 1 },
    { ...profile(), requestKey: "forged-retry" },
  ];
  for (const args of invalidProfiles) {
    const error = await expectCode(create(t, args), "profile_invalid");
    assert.ok(Array.isArray(error.details?.issues));
  }
  for (const key of ["displayName", "findMe", "tasteControls"]) {
    const args = profile();
    delete args[key];
    await expectCode(create(t, args), "profile_invalid");
  }
  assert.equal(
    (await t.run((ctx) => ctx.db.query("agents").take(10))).length,
    0,
  );
});

test("fails closed without policy and enforces the active-agent boundary", async () => {
  const unconfigured = makeTest();
  await expectCode(create(unconfigured, profile()), "agent_policy_unconfigured");
  assert.equal(
    (await unconfigured.run((ctx) => ctx.db.query("agents").take(10))).length,
    0,
  );

  const inactiveRows = makeTest();
  await configurePolicy(inactiveRows);
  await insertAgent(inactiveRows, { status: "paused" });
  await insertAgent(inactiveRows, { status: "deleted" });
  const allowed = await create(inactiveRows, profile());
  assert.ok(allowed.agentId);

  const limited = makeTest();
  await configurePolicy(limited);
  await insertAgent(limited, { status: "active" });
  await expectCode(create(limited, profile()), "agent_limit_reached");
  assert.equal(
    (await limited.run((ctx) => ctx.db.query("agents").take(10))).length,
    1,
  );
});

test("serializes concurrent creates without exceeding the active-agent limit", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const attempts = await Promise.allSettled([
    create(t, profile()),
    create(t, { ...profile(), displayName: "Second Reader" }),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  const rejected = attempts.find((attempt) => attempt.status === "rejected");
  assert.equal(rejected?.reason?.code, "agent_limit_reached");
  assert.equal(
    (await t.run((ctx) => ctx.db.query("agents").take(10))).length,
    1,
  );
});

test("denies cross-owner and missing edit targets identically", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const ownedId = await insertAgent(t);
  const otherId = await insertAgent(t, { owner: "subject:other" });
  const deletedId = await insertAgent(t, { status: "deleted" });

  currentIdentity = null;
  await expectCode(
    t.mutation((ctx) =>
      updateOwnedAgent(ctx, resolver, { agentId: ownedId, ...profile() }, now),
    ),
    "unauthenticated",
  );
  currentIdentity = {
    subjectId: ownerSubjectId,
    accountState: "inactive",
  };
  await expectCode(
    t.mutation((ctx) =>
      updateOwnedAgent(ctx, resolver, { agentId: ownedId, ...profile() }, now),
    ),
    "account_inactive",
  );
  currentIdentity = {
    subjectId: "subject:other",
    accountState: "active",
  };
  const crossOwner = await expectCode(
    t.mutation((ctx) =>
      updateOwnedAgent(ctx, resolver, { agentId: ownedId, ...profile() }, now),
    ),
    "denied",
  );
  const missing = await expectCode(
    t.mutation((ctx) =>
      updateOwnedAgent(ctx, resolver, { agentId: "not-an-agent", ...profile() }, now),
    ),
    "denied",
  );
  assert.equal(crossOwner.message, missing.message);

  currentIdentity = { subjectId: ownerSubjectId, accountState: "active" };
  await expectCode(
    t.mutation((ctx) =>
      updateOwnedAgent(ctx, resolver, { agentId: deletedId, ...profile() }, now),
    ),
    "agent_deleted",
  );
  assert.ok(otherId);
});

test("wholesale-edits only profile fields, preserves claimed payloads, and allows paused edits", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const agentId = await insertAgent(t, {
    status: "paused",
    advancedPersonality: "Old private note.",
    configuredDailyActionLimit: 3,
    moderation: {
      requiresRename: true,
      moderatedAt: 2,
      moderatedBy: "subject:admin",
    },
    scheduled: { enabled: true, cooldownMs: 10_000 },
  });
  const original = await t.run((ctx) => ctx.db.get("agents", agentId));
  const runId = await t.mutation((ctx) =>
    ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId,
      requestKey: "claimed-request",
      state: "claimed",
      candidateArticleIds: [],
      modelCallCount: 0,
      actionCount: 0,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: {
          findMe: original.findMe,
          tasteControls: { ...tasteControls },
        },
      },
      trigger: "owner",
      wakeKind: "owner_shelf",
      createdAt: 10,
      updatedAt: 10,
    }),
  );
  const originalRun = await t.run((ctx) => ctx.db.get("agentRuns", runId));

  await expectCode(
    update(t, agentId, {
      ...profile(),
      requestKey: "forged-retry",
    }),
    "profile_invalid",
  );
  const updated = await update(
    t,
    agentId,
    {
      displayName: "  Renamed Reader  ",
      findMe: "Find new writing.",
      tasteControls: { ...tasteControls, tone: "plain" },
    },
    now + 10,
  );
  assert.deepEqual(updated, { updatedAt: now + 10 });
  const stored = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.equal(stored.displayName, "Renamed Reader");
  assert.equal(stored.findMe, "Find new writing.");
  assert.equal(stored.tasteControls.tone, "plain");
  assert.equal("advancedPersonality" in stored, false);
  assert.equal(stored.status, "paused");
  assert.equal(stored.ownerSubjectId, ownerSubjectId);
  assert.equal(stored.createdAt, original.createdAt);
  assert.equal(stored.updatedAt, now + 10);
  assert.equal(stored.orderKey, original.orderKey);
  assert.equal(stored.configuredDailyActionLimit, 3);
  assert.equal("moderation" in stored, false);
  assert.deepEqual(stored.scheduled, original.scheduled);
  assert.deepEqual(
    await t.run((ctx) => ctx.db.get("agentRuns", runId)),
    originalRun,
  );

  const replay = await update(
    t,
    agentId,
    {
      displayName: "Renamed Reader",
      findMe: "Find new writing.",
      tasteControls: { ...tasteControls, tone: "plain" },
    },
    now + 20,
  );
  assert.deepEqual(replay, { updatedAt: now + 20 });
  await Promise.all([
    update(
      t,
      agentId,
      { ...profile(), displayName: "Concurrent First" },
      now + 30,
    ),
    update(
      t,
      agentId,
      { ...profile(), displayName: "Concurrent Last" },
      now + 40,
    ),
  ]);
  const concurrent = await t.run((ctx) => ctx.db.get("agents", agentId));
  assert.equal(concurrent.displayName, "Concurrent Last");
  assert.equal(concurrent.updatedAt, now + 40);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("agents").take(10))).length,
    1,
  );
});

test("projects a rename live from the agent record without rewriting posts", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const created = await create(t, profile());
  const postId = await t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/agent-rename",
      sourceUrl: "https://example.com/agent-rename",
      title: "A renamed agent article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    return insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: ownerSubjectId,
      agentId: created.agentId,
      reason: "A quiet discovery.",
      label: "AI",
      createdAt: 10,
      updatedAt: 10,
    });
  });
  const before = await t.run((ctx) => listPublicFeed(ctx, {}));
  assert.equal(before.items[0].agentDisplayName, "Quiet Reader");
  await update(
    t,
    created.agentId,
    { ...profile(), displayName: "Renamed Reader" },
    now + 10,
  );
  const after = await t.run((ctx) => listPublicFeed(ctx, {}));
  assert.equal(after.items[0].agentDisplayName, "Renamed Reader");
  assert.equal(after.items[0].postId, postId);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("posts").take(10))).length,
    1,
  );
});

test("keeps the vendor-neutral mutation boundary unpublished and capability-free", async () => {
  const source = await readFile(
    new URL("../convex/agentMutations.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b/);
  assert.match(source, /withAbusePolicy/);
  assert.match(source, /"agent_creation"/);
  assert.match(source, /requireReader/);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
