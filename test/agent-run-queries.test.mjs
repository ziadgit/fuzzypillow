import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { readOwnedAgentUsage } from "../.artifacts/convex/agentRunQueries.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import {
  insertAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { settleWakeUsage } from "../.artifacts/convex/wakeSettlement.mjs";
import { getCounters } from "./doubles/index.mjs";

const issuer = "https://api.workos.com/";
const owner = "user_01runowner";
const other = "user_01runother";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 28, 12);
const PRIVATE = "PRIVATE-MARKER";
const LIMIT = 1_505;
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

afterEach(() => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

const makeTest = () =>
  convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "wakeBrowser.js": async () => wakeBrowser,
    },
  });
const addAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      findMe: PRIVATE,
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );
const runFields = (agentId, overrides = {}) => ({
  agentId,
  ownerSubjectId: owner,
  requestKey: PRIVATE,
  trigger: "owner",
  wakeKind: "owner_shelf",
  state: "claimed",
  candidateArticleIds: [],
  modelCallCount: 0,
  actionCount: 0,
  claimPayload: {
    promptVersion: PRIVATE,
    profile: { findMe: PRIVATE, tasteControls },
  },
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});
const addRun = (t, agentId, overrides) =>
  t.mutation((ctx) => insertAgentRun(ctx, runFields(agentId, overrides)));
const configure = (t, overrides = {}) =>
  t.mutation((ctx) =>
    ctx.db.insert("modelConfiguration", {
      singletonKey: "wake",
      providerLabel: PRIVATE,
      priceVersion: PRIVATE,
      inputPricePerMillionMinorUnits: 1000,
      outputPricePerMillionMinorUnits: 1000,
      currency: "usd",
      minorUnitScale: 100,
      maxInputTokensPerCall: 300_000,
      maxOutputTokensPerCall: 500,
      globalHardLimitUnitsPerPeriod: 987_654,
      perAgentHardLimitUnitsPerPeriod: LIMIT,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: 30_000,
      updatedAt: 1,
      updatedBy: PRIVATE,
      ...overrides,
    }),
  );
const read = (t, name, args, subject = owner) =>
  (subject === null ? t : t.withIdentity({ issuer, subject })).query(
    makeFunctionReference(`wakeBrowser:${name}`),
    args,
  );
const runs = (t, args, subject) => read(t, "myAgentRuns", args, subject);
const usageAt = (t, agentId, now) =>
  t.run((ctx) =>
    readOwnedAgentUsage(
      ctx,
      async () => ({ subjectId: owner, accountState: "active" }),
      agentId,
      now,
    ),
  );
const failure = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return typeof error.data === "string" ? JSON.parse(error.data) : error.data;
  }
  return assert.fail("the read must be refused");
};

test("both reads are public queries with a closed argument set", () => {
  for (const [name, fields] of [
    ["myAgentRuns", ["agentId", "cursor", "limit"]],
    ["myAgentUsage", ["agentId"]],
  ]) {
    assert.equal(wakeBrowser[name].isPublic, true, name);
    assert.equal(wakeBrowser[name].isQuery, true, name);
    assert.deepEqual(
      Object.keys(JSON.parse(wakeBrowser[name].exportArgs()).value).sort(),
      fields,
    );
  }
});

test("each run state shows only its own outcome fields", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const postId = await t.mutation(async (ctx) => {
    const articleId = await ctx.db.insert("candidateArticles", {
      orderKey: "",
      articlePublicId: "article-1",
      canonicalUrl: "https://example.com/1",
      sourceUrl: "https://example.com/1",
      title: "Article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    return ctx.db.insert("posts", {
      orderKey: "",
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:editor",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  const cost = { actualUnits: 7, currency: "usd", minorUnitScale: 100 };
  // [state, outcome class, visible run fields, reservation state, visible cost]
  const cases = [
    ["claimed", "in_flight", {}, null, {}],
    ["reserved", "in_flight", {}, "held", {}],
    ["calling", "in_flight", {}, "held", {}],
    ["succeeded", "shared", { resultSummary: "Shared", postId }, "settled", cost],
    ["passed", "passed", { resultSummary: "Passed" }, "settled", cost],
    ["failed", "failed", { failureCode: "invalid_result" }, "settled", cost],
    ["failed", "failed", { failureCode: "provider_error" }, "released", {}],
    ["failed", "failed", { failureCode: "budget_unavailable" }, null, {}],
    ["usage_unknown", "usage_unknown", { resultSummary: "Unknown" }, "unknown", {}],
    ["cancelled", "cancelled", { failureCode: "paused" }, "released", {}],
    ["cancelled", "cancelled", { failureCode: "cancelled" }, "settled", cost],
  ];
  const expected = [];
  for (const [index, entry] of cases.entries()) {
    const [state, outcomeClass, fields, held, visibleCost] = entry;
    const createdAt = NOW + index;
    const runId = await addRun(t, agentId, {
      state,
      createdAt,
      resolutionNote: PRIVATE,
      ...fields,
    });
    if (held !== null) {
      await t.mutation(async (ctx) => {
        const reservationId = await ctx.db.insert("usageReservations", {
          runId,
          accountIds: [],
          state: held,
          reservedUnits: 54_321,
          currency: "usd",
          minorUnitScale: 100,
          providerPriceVersion: PRIVATE,
          inputPricePerMillionMinorUnits: 1,
          outputPricePerMillionMinorUnits: 1,
          modelCallTimeoutMs: 30_000,
          createdAt,
          updatedAt: createdAt,
          ...(held === "settled"
            ? { actualUnits: 7, settledAt: createdAt }
            : {}),
          ...(held === "held"
            ? {}
            : {
                resolutionNote: PRIVATE,
                reportedActualUnits: 54_321,
                resolutionActions: [
                  { action: "recovered", adminSubjectId: PRIVATE, at: createdAt },
                ],
              }),
        });
        await ctx.db.patch("agentRuns", runId, { reservationId });
      });
    }
    expected.unshift({
      runId,
      createdAt,
      state,
      outcomeClass,
      trigger: "owner",
      wakeKind: "owner_shelf",
      ...fields,
      ...visibleCost,
    });
  }

  const page = await runs(t, { agentId });
  assert.deepEqual(page, { items: expected, nextCursor: null });
  const frame = JSON.stringify(page);
  for (const hidden of [PRIVATE, owner, "54321"]) {
    assert.equal(frame.includes(hidden), false, hidden);
  }
});

test("only a finished scheduled run names its action", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const { articleId, postId, commentId } = await t.mutation(async (ctx) => {
    const articleId = await ctx.db.insert("candidateArticles", {
      orderKey: "",
      articlePublicId: "article-1",
      canonicalUrl: "https://example.com/1",
      sourceUrl: "https://example.com/1",
      title: "Article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await ctx.db.insert("posts", {
      orderKey: "",
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:editor",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    const commentId = await ctx.db.insert("comments", {
      orderKey: "",
      postId,
      authorKind: "human",
      authorSubjectId: other,
      authorDisplayHandle: "reader",
      body: PRIVATE,
      createdAt: 1,
    });
    return { articleId, postId, commentId };
  });
  const shared = { postId, selectedArticleId: articleId, actionCount: 1 };
  // [state, stored run fields, outcome class, action of a scheduled run]
  const cases = [
    ["claimed", {}, "in_flight"],
    ["reserved", {}, "in_flight"],
    ["calling", {}, "in_flight"],
    ["succeeded", shared, "shared", "share"],
    ["succeeded", { actionCount: 1 }, "shared", "comment"],
    ["succeeded", { postId, actionCount: 1 }, "shared", "comment"],
    ["passed", {}, "passed", "pass"],
    ["failed", { selectedArticleId: articleId }, "failed"],
    ["failed", { failureCode: "thread_closed" }, "failed"],
    ["usage_unknown", {}, "usage_unknown"],
    ["cancelled", {}, "cancelled"],
  ];
  const conversationPayload = {
    promptVersion: PRIVATE,
    threadsLead: false,
    threads: [
      {
        threadRef: PRIVATE,
        postId,
        post: { title: PRIVATE, domain: PRIVATE, sourceName: PRIVATE },
        recentComments: [
          {
            copyId: PRIVATE,
            sourceCommentId: commentId,
            authorKind: "human",
            body: PRIVATE,
          },
        ],
      },
    ],
  };
  for (const [trigger, wakeKind, payload] of [
    ["owner", "owner_shelf", {}],
    [
      "scheduled",
      "scheduled_mixed",
      { conversationPayload, conversationCommentSourceIds: [commentId] },
    ],
  ]) {
    for (const [state, fields, outcomeClass, actionKind] of cases) {
      const runId = await addRun(t, agentId, {
        trigger,
        wakeKind,
        state,
        ...payload,
        ...fields,
      });
      const page = await runs(t, { agentId });
      const item = page.items.find((entry) => entry.runId === runId);
      assert.deepEqual(item, {
        runId,
        createdAt: NOW,
        state,
        outcomeClass,
        trigger,
        wakeKind,
        ...(trigger === "scheduled" && actionKind !== undefined
          ? { actionKind }
          : {}),
        ...(fields.postId === undefined ? {} : { postId }),
        ...(fields.failureCode === undefined
          ? {}
          : { failureCode: fields.failureCode }),
      });
      const frame = JSON.stringify(page);
      for (const hidden of [PRIVATE, owner, other, articleId, commentId]) {
        assert.equal(frame.includes(hidden), false, `${trigger} ${state}`);
      }
      await t.mutation((ctx) => ctx.db.delete("agentRuns", runId));
    }
  }
});

test("history pages newest first across exact ties without gaps or repeats", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const neighbour = await addAgent(t);
  assert.deepEqual(await runs(t, { agentId }), { items: [], nextCursor: null });

  const max = wakeLimits.MAX_RUN_HISTORY_PAGE_ITEMS;
  const inserted = [];
  for (let index = 0; index < max; index += 1) {
    const createdAt = NOW + Math.floor(index / 5);
    inserted.push({ createdAt, id: await addRun(t, agentId, { createdAt }) });
  }
  await addRun(t, neighbour, { createdAt: NOW + 2 });
  const ordered = () =>
    [...inserted]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .map(({ id }) => id);
  const ids = (page) => page.items.map(({ runId }) => runId);

  const full = await runs(t, { agentId });
  assert.deepEqual(ids(full), ordered());
  assert.equal(full.nextCursor, null);

  inserted.push({ createdAt: NOW, id: await addRun(t, agentId) });
  const first = await runs(t, { agentId });
  assert.equal(first.items.length, max);
  const second = await runs(t, { agentId, cursor: first.nextCursor });
  assert.deepEqual([...ids(first), ...ids(second)], ordered());
  assert.equal(second.nextCursor, null);

  const walked = [];
  let cursor;
  do {
    const page = await runs(t, {
      agentId,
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
    issued.replace("run-v1", "run-v2"),
    issued.replace(/:[^:]+$/, ":not-a-run"),
    issued.replace(/:[^:]+$/, `:${agentId}`),
    "x".repeat(300),
  ]) {
    const { code } = await failure(runs(t, { agentId, cursor: invalid }));
    assert.equal(code, "cursor_invalid", String(invalid));
  }
  assert.equal(
    (await failure(runs(t, { agentId: neighbour, cursor: issued }))).code,
    "cursor_invalid",
  );
  for (const limit of [0, -1, 1.5, max + 1, "2", null]) {
    const { code } = await failure(runs(t, { agentId, limit }));
    assert.equal(code, "limit_invalid", String(limit));
  }
});

test("only the resolved owner reads either query", async () => {
  const t = makeTest();
  await configure(t);
  const agentId = await addAgent(t);
  await addRun(t, agentId);
  const missing = await addAgent(t);
  await t.mutation((ctx) => ctx.db.delete("agents", missing));
  const deleted = await addAgent(t, { status: "deleted", deletedAt: 2 });

  for (const name of ["myAgentRuns", "myAgentUsage"]) {
    const denied = await failure(read(t, name, { agentId }, other));
    assert.equal(denied.code, "denied");
    for (const [target, subject] of [
      [missing, other],
      [deleted, other],
      ["not-an-agent", other],
      [missing, owner],
      ["not-an-agent", owner],
    ]) {
      assert.deepEqual(
        await failure(read(t, name, { agentId: target }, subject)),
        denied,
      );
    }

    const signedOut = await failure(read(t, name, { agentId }, null));
    assert.equal(signedOut.code, "unauthenticated");
    for (const target of [missing, deleted, "not-an-agent"]) {
      assert.deepEqual(
        await failure(read(t, name, { agentId: target }, null)),
        signedOut,
      );
    }
    assert.equal(
      (await failure(read(t, name, { agentId: deleted }))).code,
      "agent_deleted",
    );
  }
  // Authorization comes before validation, so a bad cursor reveals nothing.
  assert.equal(
    (await failure(runs(t, { agentId, cursor: "junk" }, other))).code,
    "denied",
  );
});

test("usage covers a missing configuration, a missing account, and a new period", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const neighbour = await addAgent(t);
  assert.deepEqual(await read(t, "myAgentUsage", { agentId }), {
    state: "unavailable",
  });

  const configurationId = await configure(t);
  const empty = {
    state: "available",
    periodKey: "2026-12-28",
    reservedUnits: 0,
    settledUnits: 0,
    perAgentHardLimitUnits: LIMIT,
    currency: "usd",
    minorUnitScale: 100,
  };
  assert.deepEqual(await usageAt(t, agentId, NOW), empty);

  const runId = await addRun(t, agentId);
  const { reservationId } = await t.mutation((ctx) =>
    reserveWakeBudget(ctx, runId, NOW),
  );
  assert.deepEqual(await usageAt(t, agentId, NOW), {
    ...empty,
    reservedUnits: WORST,
  });
  await t.mutation((ctx) =>
    settleWakeUsage(
      ctx,
      reservationId,
      { inputTokens: 100_000, outputTokens: 500 },
      NOW,
    ),
  );
  const settled = { ...empty, settledUnits: 101 };
  assert.deepEqual(await usageAt(t, agentId, NOW), settled);
  // The global account now holds the same usage; another agent sees none of it.
  assert.deepEqual(await usageAt(t, neighbour, NOW), empty);

  // A later default reaches the next period's account, not the current one.
  await t.mutation((ctx) =>
    ctx.db.patch("modelConfiguration", configurationId, {
      perAgentHardLimitUnitsPerPeriod: 900,
    }),
  );
  assert.deepEqual(await usageAt(t, agentId, NOW), settled);
  assert.deepEqual(await usageAt(t, agentId, NOW + DAY), {
    ...empty,
    periodKey: "2026-12-29",
    perAgentHardLimitUnits: 900,
  });
});

test("two owner clients see the same run and usage changes", async () => {
  const t = makeTest();
  await configure(t);
  const agentId = await addAgent(t);
  const now = Date.now();
  const runId = await addRun(t, agentId, { createdAt: now, updatedAt: now });
  const clients = [0, 1].map(() => t.withIdentity({ issuer, subject: owner }));
  const observe = async () => {
    const frames = await Promise.all(
      clients.map(async (client) => ({
        history: await client.query(
          makeFunctionReference("wakeBrowser:myAgentRuns"),
          { agentId },
        ),
        usage: await client.query(
          makeFunctionReference("wakeBrowser:myAgentUsage"),
          { agentId },
        ),
      })),
    );
    assert.deepEqual(frames[0], frames[1]);
    const [{ history, usage }] = frames;
    return [
      history.items[0].outcomeClass,
      history.items[0].actualUnits,
      usage.reservedUnits,
      usage.settledUnits,
    ];
  };

  assert.deepEqual(await observe(), ["in_flight", undefined, 0, 0]);
  const reservationId = await t.mutation(async (ctx) => {
    const reservation = await reserveWakeBudget(ctx, runId, now);
    await ctx.db.patch("agentRuns", runId, {
      state: "reserved",
      reservationId: reservation.reservationId,
    });
    return reservation.reservationId;
  });
  assert.deepEqual(await observe(), ["in_flight", undefined, WORST, 0]);
  await t.mutation(async (ctx) => {
    await settleWakeUsage(
      ctx,
      reservationId,
      { inputTokens: 100_000, outputTokens: 500 },
      now,
    );
    await ctx.db.patch("agentRuns", runId, { state: "passed" });
  });
  assert.deepEqual(await observe(), ["passed", 101, 0, 101]);
});
