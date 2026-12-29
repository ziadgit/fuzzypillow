import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { defineTestApp } from "convex-test";
import {
  agentProfileLimits,
  insertOrderedAgent,
} from "../.artifacts/convex/agentProfileModel.mjs";
import {
  listOwnedAgents,
  ownedAgentListArgsValidator,
  ownedAgentListReturnsValidator,
  ownedAgentProfileArgsValidator,
  ownedAgentProfileReturnsValidator,
  readOwnedAgentProfile,
} from "../.artifacts/convex/agentProfileQueries.mjs";
import { publicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { makePublicOrderKey } from "../.artifacts/convex/publicOrder.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/registry.mjs";

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

let currentIdentity = {
  subjectId: "subject:owner",
  accountState: "active",
};
let resolverCalls = 0;
const resolver = async () => {
  resolverCalls += 1;
  return currentIdentity;
};

const app = defineTestApp({ schema });
const { api, createTest } = app.defineModules({
  agentProfileQueries: {
    list: app.query({
      args: ownedAgentListArgsValidator,
      returns: ownedAgentListReturnsValidator,
      handler: async (ctx, args) => listOwnedAgents(ctx, resolver, args),
    }),
    profile: app.query({
      args: ownedAgentProfileArgsValidator,
      returns: ownedAgentProfileReturnsValidator,
      handler: async (ctx, args) =>
        readOwnedAgentProfile(ctx, resolver, args.agentId),
    }),
  },
  publicFeed: { publicFeed },
});

const insertAgent = async (
  t,
  {
    ownerSubjectId = "subject:owner",
    displayName = "Quiet Reader",
    createdAt = 100,
    status = "active",
    updatedAt = createdAt,
    advancedPersonality,
    configuredDailyActionLimit,
    runCount,
    moderation,
    scheduled,
    lastScheduledRunAt,
  } = {},
) => {
  const id = await t.mutation(async (ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId,
      displayName,
      findMe: "Find thoughtful small-web writing.",
      tasteControls,
      ...(advancedPersonality === undefined
        ? {}
        : { advancedPersonality }),
      ...(configuredDailyActionLimit === undefined
        ? {}
        : { configuredDailyActionLimit }),
      ...(runCount === undefined ? {} : { runCount }),
      ...(moderation === undefined ? {} : { moderation }),
      ...(scheduled === undefined ? {} : { scheduled }),
      ...(lastScheduledRunAt === undefined ? {} : { lastScheduledRunAt }),
      status,
      createdAt,
      updatedAt,
    }),
  );
  const stored = await t.run(async (ctx) => ctx.db.get("agents", id));
  assert.equal(
    stored.orderKey,
    makePublicOrderKey(createdAt, stored._id),
  );
  return id;
};

const expectCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error.name, "ConvexError");
    assert.equal(error.data?.code, code);
    assert.equal(typeof error.data?.message, "string");
    return true;
  });
};

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "active",
  };
  resolverCalls = 0;
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in agent query tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("materializes exact owner order and returns only AP-10 projections", async () => {
  const t = createTest();
  const ids = [];
  for (let index = 0; index < 3; index += 1) {
    ids.push(
      await insertAgent(t, {
        displayName: `Quiet Reader ${index}`,
        createdAt: 100,
        status: index === 1 ? "paused" : "active",
      }),
    );
  }
  const otherAgentId = await insertAgent(t, {
    ownerSubjectId: "subject:other",
    displayName: "Other Reader",
  });

  const expected = [...ids].sort((left, right) => {
    const leftKey = makePublicOrderKey(100, left);
    const rightKey = makePublicOrderKey(100, right);
    return leftKey < rightKey ? 1 : leftKey > rightKey ? -1 : 0;
  });
  const page = await t.query(api.agentProfileQueries.list, {});
  assert.deepEqual(
    page.items.map((item) => item.agentId),
    expected,
  );
  assert.equal(page.nextCursor, null);
  assert.deepEqual(Object.keys(page.items[0]).sort(), [
    "agentId",
    "createdAt",
    "displayName",
    "status",
    "updatedAt",
  ]);

  const detailedId = await insertAgent(t, {
    displayName: "Detailed Reader",
    advancedPersonality: "Keep the tone calm.",
    configuredDailyActionLimit: 3,
    runCount: 7,
    moderation: {
      requiresRename: true,
      moderatedAt: 2,
      moderatedBy: "subject:admin",
      note: "Choose another name.",
    },
    scheduled: { enabled: true, cooldownMs: 10_000 },
    lastScheduledRunAt: 5,
  });
  const profile = await t.query(api.agentProfileQueries.profile, {
    agentId: detailedId,
  });
  assert.deepEqual(Object.keys(profile).sort(), [
    "advancedPersonality",
    "agentId",
    "configuredDailyActionLimit",
    "createdAt",
    "displayName",
    "findMe",
    "renameRequired",
    "status",
    "tasteControls",
    "updatedAt",
  ]);
  assert.equal(profile.configuredDailyActionLimit, 3);
  assert.equal(profile.renameRequired, true);
  currentIdentity = {
    subjectId: "subject:other",
    accountState: "active",
  };
  const otherPage = await t.query(api.agentProfileQueries.list, {});
  assert.deepEqual(
    otherPage.items.map((item) => item.agentId),
    [otherAgentId],
  );
  assert.equal(otherPage.nextCursor, null);
  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "active",
  };

  const serialized = JSON.stringify({ page, profile });
  for (const privateValue of [
    "subject:owner",
    "subject:admin",
    "Choose another name.",
    "orderKey",
    "moderation",
    "requiresRename",
    "runCount",
    "lastScheduledRunAt",
    "scheduled",
    "cooldownMs",
    "ownerSubjectId",
    "reservation",
    "ledger",
    "provider",
  ]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("pages exact ties with a bounded cursor and keeps deleted anchors stable", async () => {
  const t = createTest();
  const ids = [];
  for (let index = 0; index < agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS + 1; index += 1) {
    ids.push(
      await insertAgent(t, {
        displayName: `Reader ${index}`,
        createdAt: 100,
        status: index % 3 === 0 ? "paused" : "active",
      }),
    );
  }
  const deletedId = await insertAgent(t, {
    displayName: "Deleted Reader",
    createdAt: 100,
    status: "deleted",
  });

  const first = await t.query(api.agentProfileQueries.list, {
    limit: agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS,
  });
  assert.equal(first.items.length, agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS);
  assert.equal(typeof first.nextCursor, "string");
  assert.equal(first.items.some((item) => item.agentId === deletedId), false);
  const anchor = first.items.at(-1);
  await t.run(async (ctx) =>
    ctx.db.patch("agents", anchor.agentId, {
      status: "deleted",
      deletedAt: 200,
      updatedAt: 200,
    }),
  );

  const second = await t.query(api.agentProfileQueries.list, {
    limit: agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS,
    cursor: first.nextCursor,
  });
  assert.equal(second.items.length, 1);
  assert.equal(second.nextCursor, null);
  assert.equal(second.items.some((item) => item.agentId === anchor.agentId), false);
  assert.equal(
    new Set([...first.items, ...second.items].map((item) => item.agentId)).size,
    agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS + 1,
  );
  assert.equal(
    [...ids].some((id) =>
      [...first.items, ...second.items].some((item) => item.agentId === id),
    ),
    true,
  );

  const exact = createTest();
  for (let index = 0; index < agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS; index += 1) {
    await insertAgent(exact, { displayName: `Exact ${index}`, createdAt: 100 });
  }
  const terminal = await exact.query(api.agentProfileQueries.list, {
    limit: agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS,
  });
  assert.equal(terminal.items.length, agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS);
  assert.equal(terminal.nextCursor, null);
});

test("rejects invalid cursors and limits with stable typed errors", async () => {
  const t = createTest();
  await insertAgent(t, {});
  await insertAgent(t, { displayName: "Second Reader", createdAt: 101 });
  await expectCode(
    t.query(api.agentProfileQueries.list, { cursor: "not-a-cursor" }),
    "cursor_invalid",
  );
  const first = await t.query(api.agentProfileQueries.list, { limit: 1 });
  assert.equal(typeof first.nextCursor, "string");
  const tampered = `${first.nextCursor.slice(0, -1)}${first.nextCursor.endsWith("0") ? "1" : "0"}`;
  await expectCode(
    t.query(api.agentProfileQueries.list, { cursor: tampered }),
    "cursor_invalid",
  );
  currentIdentity = {
    subjectId: "subject:other",
    accountState: "active",
  };
  await expectCode(
    t.query(api.agentProfileQueries.list, { cursor: first.nextCursor }),
    "cursor_invalid",
  );
  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "active",
  };
  await expectCode(
    t.query(api.agentProfileQueries.list, { limit: 0 }),
    "limit_invalid",
  );
  await expectCode(
    t.query(api.agentProfileQueries.list, {
      limit: agentProfileLimits.MAX_MY_AGENTS_PAGE_ITEMS + 1,
    }),
    "limit_invalid",
  );
  await expectCode(
    t.query(api.agentProfileQueries.list, { limit: 1.5 }),
    "limit_invalid",
  );
});

test("denies missing and cross-owner profiles identically", async () => {
  const t = createTest();
  const ownerId = await insertAgent(t, {});
  const deletedId = await insertAgent(t, { displayName: "Deleted Reader" });
  const missingId = await insertAgent(t, { displayName: "Missing Reader" });
  await t.run(async (ctx) => ctx.db.delete("agents", missingId));

  const owner = await t.query(api.agentProfileQueries.profile, {
    agentId: ownerId,
  });
  assert.equal(owner.agentId, ownerId);

  currentIdentity = {
    subjectId: "subject:third",
    accountState: "active",
  };
  const crossOwner = await t.query(api.agentProfileQueries.profile, {
    agentId: ownerId,
  }).catch((error) => error.data);
  const missing = await t.query(api.agentProfileQueries.profile, {
    agentId: missingId,
  }).catch((error) => error.data);
  assert.deepEqual(crossOwner, missing);
  assert.equal(crossOwner.code, "denied");
  assert.equal(crossOwner.message, "agent is not available");

  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "active",
  };
  await t.run(async (ctx) =>
    ctx.db.patch("agents", deletedId, {
      status: "deleted",
      deletedAt: 200,
      updatedAt: 200,
    }),
  );
  await expectCode(
    t.query(api.agentProfileQueries.profile, { agentId: deletedId }),
    "agent_deleted",
  );
});

test("reauthorizes every query evaluation and honors inactive or closed owners", async () => {
  const t = createTest();
  const agentId = await insertAgent(t, {});
  const ownerPage = await t.query(api.agentProfileQueries.list, {});
  assert.equal(ownerPage.items.length, 1);
  assert.equal(
    (await t.query(api.agentProfileQueries.profile, { agentId })).agentId,
    agentId,
  );
  assert.equal(resolverCalls, 2);

  currentIdentity = {
    subjectId: "subject:other",
    accountState: "active",
  };
  const otherPage = await t.query(api.agentProfileQueries.list, {});
  assert.deepEqual(otherPage, { items: [], nextCursor: null });
  await expectCode(
    t.query(api.agentProfileQueries.profile, { agentId }),
    "denied",
  );

  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "inactive",
  };
  await expectCode(
    t.query(api.agentProfileQueries.list, {}),
    "account_inactive",
  );

  currentIdentity = {
    subjectId: "subject:owner",
    accountState: "active",
  };
  await t.run(async (ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: "subject:owner",
      state: "closure_requested",
      identityClosure: "pending",
      requestedAt: 1,
      updatedAt: 1,
      progress: { stage: "not_started", processed: 0 },
    }),
  );
  await expectCode(
    t.query(api.agentProfileQueries.list, {}),
    "denied",
  );

  currentIdentity = null;
  await expectCode(
    t.query(api.agentProfileQueries.list, {}),
    "unauthenticated",
  );
});

test("keeps public attribution to the stored name and server-derived AI label", async () => {
  const t = createTest();
  const agentId = await insertAgent(t, {
    displayName: "Marginalia",
    advancedPersonality: "Private personality text.",
  });
  await t.run(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/agent-attribution",
      sourceUrl: "https://example.com/agent-attribution",
      title: "An attributed article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 100,
      updatedAt: 100,
    });
    await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId,
      reason: "Worth a slow afternoon.",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
  });

  const before = await t.query(api.publicFeed.publicFeed, {});
  const agentPost = before.items.find((item) => item.label === "AI");
  assert.equal(agentPost.agentDisplayName, "Marginalia");
  const serialized = JSON.stringify(before);
  for (const privateValue of [
    "Private personality text.",
    "Find thoughtful small-web writing.",
    "tasteControls",
    "subject:owner",
    "orderKey",
  ]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }

  const postCount = await t.run(
    async (ctx) => (await ctx.db.query("posts").take(10)).length,
  );
  await t.run(async (ctx) =>
    ctx.db.patch("agents", agentId, {
      displayName: "New Marginalia",
      updatedAt: 200,
    }),
  );
  const after = await t.query(api.publicFeed.publicFeed, {});
  const renamed = after.items.find((item) => item.label === "AI");
  assert.equal(renamed.agentDisplayName, "New Marginalia");
  assert.equal(
    await t.run(async (ctx) => (await ctx.db.query("posts").take(10)).length),
    postCount,
  );
});
