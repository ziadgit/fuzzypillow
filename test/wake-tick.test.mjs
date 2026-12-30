import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
  internalActionGeneric,
  internalMutationGeneric,
  makeFunctionReference,
} from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import {
  ensureUsageAccount,
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { createDriveWakeHandler } from "../.artifacts/convex/wakeOnce.mjs";
import * as wakeScheduler from "../.artifacts/convex/wakeScheduler.mjs";
import {
  createClaimTickAgentHandler,
  runTick,
  scanTick,
} from "../.artifacts/convex/wakeTick.mjs";
import { workOsAccountStateReader } from "../.artifacts/convex/workosIdentity.mjs";
import {
  assertCounterCounts,
  createFakeClock,
  createFakeTickDriver,
  createScriptedModelProvider,
  expectCounterCounts,
} from "./doubles/index.mjs";

const NOW = Date.UTC(2026, 11, 28, 12);
const MINUTE = pacingLimits.TICK_INTERVAL_MS;
const DAY = 86_400_000;
const COOLDOWN = pacingLimits.MIN_COOLDOWN_FLOOR_MS;
const { MAX_TICK_ACTIONS, MAX_TICK_AGENT_SCAN } = pacingLimits;
const WORST = 301;
const owner = "user_01tickowner";
const admin = "user_01tickadmin";
const usage = { inputTokens: 100_000, outputTokens: 500 };
const reply = (value) => ({
  kind: "ok",
  rawOutput: JSON.stringify(value),
  usage,
});
const pass = reply({ action: "pass" });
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

let originalFetch;
let fetches;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("network access is forbidden in tick tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(fetches, 0);
});

const addAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      scheduled: { enabled: true },
      scanSlot: 0.5,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );
const addAgents = async (t, count) => {
  const ids = [];
  for (let index = 0; index < count; index += 1) ids.push(await addAgent(t));
  return ids;
};
const addArticle = (t, index) =>
  t.mutation((ctx) => {
    const url = `https://example.com/${index}`;
    return insertOrderedCandidateArticle(ctx, {
      articlePublicId: `article-${index}`,
      canonicalUrl: url,
      sourceUrl: url,
      title: `Article ${index}`,
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: index,
      updatedAt: index,
    });
  });
const addShare = (t, agentId, articleId, createdAt) =>
  t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "Worth reading.",
      label: "AI",
      createdAt,
      updatedAt: createdAt,
    }),
  );
/** An old editor post with one human comment. */
const addThread = (t, articleId) =>
  t.mutation(async (ctx) => {
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    await insertOrderedComment(ctx, {
      postId,
      authorSubjectId: "user_01tickreader",
      authorKind: "human",
      authorDisplayHandle: "reader",
      body: "A calm reply.",
      createdAt: 2,
    });
    return postId;
  });

/**
 * The published modules with a fake provider, a fake clock, and a record of
 * every claim result, or with `live` the published modules alone. `tick(id)` runs one execution; `published()` runs the
 * registered action itself.
 */
const setup = async (
  context,
  { configuration, answer = () => pass, live = false } = {},
) => {
  const clock = createFakeClock(NOW);
  context.mock.method(Date, "now", () => clock.now());
  const provider = {
    generateOnce: (request) =>
      createScriptedModelProvider({ script: [answer(request)] }).generateOnce(
        request,
      ),
  };
  const claims = [];
  const claimHandler = createClaimTickAgentHandler(
    workOsAccountStateReader,
    () => provider,
  );
  const t = convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "wakeBrowser.js": async () =>
        live
          ? wakeBrowser
          : {
              ...wakeBrowser,
              driveWakeInternal: internalActionGeneric({
                handler: createDriveWakeHandler(() => provider),
              }),
            },
      "wakeScheduler.js": async () =>
        live
          ? wakeScheduler
          : {
              ...wakeScheduler,
              claimTickAgentInternal: internalMutationGeneric({
                handler: async (ctx, args) => {
                  const result = await claimHandler(ctx, args);
                  claims.push(result);
                  return result;
                },
              }),
            },
    },
  });
  if (configuration !== null) {
    await t.mutation((ctx) =>
      ctx.db.insert("modelConfiguration", {
        singletonKey: "wake",
        providerLabel: "scripted-fake",
        priceVersion: "price-v1",
        inputPricePerMillionMinorUnits: 1000,
        outputPricePerMillionMinorUnits: 1000,
        currency: "usd",
        minorUnitScale: 100,
        maxInputTokensPerCall: 300_000,
        maxOutputTokensPerCall: 500,
        globalHardLimitUnitsPerPeriod: WORST * 100,
        perAgentHardLimitUnitsPerPeriod: WORST * 50,
        budgetPeriodPolicy: "utc_day",
        modelCallTimeoutMs: 30_000,
        perAgentDailyActionLimit: 3,
        pacing: { cooldownFloorMs: COOLDOWN, maxThreadTurns: 3 },
        updatedAt: 1,
        updatedBy: admin,
        ...configuration,
      }),
    );
  }
  const articleIds = [await addArticle(t, 1), await addArticle(t, 2)];
  return {
    t,
    clock,
    claims,
    articleIds,
    tick: (executionId) => t.action((ctx) => runTick(ctx, executionId)),
    published: () =>
      t.action(makeFunctionReference("wakeScheduler:runTickInternal"), {}),
  };
};
/** The shared counter guard checks this after the test, and checks fetches. */
const assertCalls = (expected) => {
  expectCounterCounts({ modelCalls: expected });
  assertCounterCounts();
};
const readJobs = (t) =>
  t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
/** Wait until every scheduled function, and any it schedules, has ended. */
const drain = async (t) => {
  while (
    (await readJobs(t)).some((job) =>
      ["pending", "inProgress"].includes(job.state.kind),
    )
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    await t.finishInProgressScheduledFunctions();
  }
};
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of Object.keys(schema.tables)) {
      tables[table] = await ctx.db.query(table).collect();
    }
    tables.jobs = await ctx.db.system.query("_scheduled_functions").collect();
    return tables;
  });
const readRuns = async (t) => (await snapshot(t)).agentRuns;

test("the tick is internal and takes no argument", () => {
  assert.deepEqual(Object.keys(wakeScheduler).sort(), [
    "claimTickAgentInternal",
    "runTickInternal",
    "scanTickInternal",
  ]);
  for (const [name, fn] of Object.entries(wakeScheduler)) {
    assert.equal(fn.isInternal, true, name);
    assert.equal(fn.isPublic, undefined, name);
  }
  assert.equal(wakeScheduler.runTickInternal.isAction, true);
  assert.deepEqual(
    JSON.parse(wakeScheduler.runTickInternal.exportArgs()).value,
    {},
  );
});

test("claims the longest-waiting agents up to the bound and drives each once", async (context) => {
  const { t, tick, articleIds } = await setup(context);
  const agents = await addAgents(t, 6);
  // Two share an age, one is still cooling down, and two have never acted.
  await addShare(t, agents[0], articleIds[0], NOW - COOLDOWN);
  await addShare(t, agents[1], articleIds[0], NOW - DAY);
  await addShare(t, agents[2], articleIds[0], NOW - DAY);
  await addShare(t, agents[3], articleIds[0], NOW - COOLDOWN + 1);
  const expected = [
    ...agents.slice(4).sort(),
    ...agents.slice(1, 3).sort(),
  ].slice(0, MAX_TICK_ACTIONS);

  const { runIds, failedAgentIds } = await tick("one");
  assert.deepEqual(failedAgentIds, []);
  const queued = await snapshot(t);
  assert.deepEqual(
    runIds.map((id) => queued.agentRuns.find((run) => run._id === id).agentId),
    expected,
  );
  assert.equal(queued.agentRuns.length, MAX_TICK_ACTIONS);
  assert.ok(
    queued.agentRuns.every(
      (run) =>
        run.state === "reserved" &&
        run.trigger === "scheduled" &&
        run.requestKey === `sched:one:${run.agentId}`,
    ),
  );
  assert.equal(queued.usageReservations.length, MAX_TICK_ACTIONS);
  assert.deepEqual(
    queued.jobs.map((job) => job.args[0].runId),
    runIds,
  );

  await drain(t);
  const runs = await readRuns(t);
  assert.ok(
    runs.every((run) => run.state === "passed" && run.modelCallCount === 1),
  );
  assertCalls(MAX_TICK_ACTIONS);
});

test("orders equal waits by agent id", async (context) => {
  const { t } = await setup(context);
  const agents = await addAgents(t, 5);
  const articleId = await addArticle(t, 3);
  for (const agentId of agents) await addShare(t, agentId, articleId, 5);
  const scan = await t.run((ctx) => scanTick(ctx, "one", NOW));
  assert.deepEqual(scan, {
    outcome: "scanned",
    dueAgentIds: agents.toSorted(),
  });
});

test("running one execution again returns its runs and claims nothing", async (context) => {
  const { t, tick, clock } = await setup(context);
  await addAgents(t, 5);
  const driver = createFakeTickDriver({
    clock,
    handler: ({ key }) => tick(key),
  });
  const key = driver.mintKey("community");
  assert.equal(key, "tick:community:1");
  const first = await tick(key);
  assert.equal(first.runIds.length, MAX_TICK_ACTIONS);
  await drain(t);

  // Later, with every agent free again and a different scan start.
  clock.advance(DAY);
  const before = await snapshot(t);
  const replay = await tick(key);
  assert.deepEqual(replay.runIds.toSorted(), first.runIds.toSorted());
  assert.deepEqual(await snapshot(t), before);
  assertCalls(MAX_TICK_ACTIONS);

  const next = (await driver.run("community")).outcome;
  assert.ok(next.runIds.every((id) => !first.runIds.includes(id)));
  await drain(t);
  assertCalls(next.runIds.length + MAX_TICK_ACTIONS);
});

test("a replay of a tick that stopped early claims no more", async (context) => {
  const { t, tick } = await setup(context);
  const [agentId] = await addAgents(t, 1);
  const first = await tick("one");
  await addAgents(t, 3);
  assert.deepEqual(await tick("one"), first);
  assert.deepEqual(
    (await readRuns(t)).map((run) => run.agentId),
    [agentId],
  );
  await drain(t);
  assertCalls(1);
});

test("one execution running twice at once claims each run once", async (context) => {
  const { t, tick } = await setup(context);
  await addAgents(t, 5);
  const [left, right] = await Promise.all([tick("one"), tick("one")]);
  assert.deepEqual(left.runIds.toSorted(), right.runIds.toSorted());
  await drain(t);
  assert.equal((await readRuns(t)).length, MAX_TICK_ACTIONS);
  assertCalls(MAX_TICK_ACTIONS);
});

test("two overlapping ticks never give one agent two runs", async (context) => {
  const { t, tick } = await setup(context);
  await addAgents(t, 4);
  await Promise.all([tick("one"), tick("two")]);
  const runs = await readRuns(t);
  assert.equal(new Set(runs.map((run) => run.agentId)).size, runs.length);
  for (const id of ["one", "two"]) {
    assert.ok(
      runs.filter((run) => run.requestKey.startsWith(`sched:${id}:`)).length <=
        MAX_TICK_ACTIONS,
    );
  }
  assert.equal(runs.length, 4);
  await drain(t);
  assertCalls(4);
});

test("the execution id is the scheduled function's id, or else the request's", async (context) => {
  const { t, published } = await setup(context);
  const [first] = await addAgents(t, 1);
  const { runIds } = await published();
  const [run] = await readRuns(t);
  assert.deepEqual(runIds, [run._id]);
  assert.match(run.requestKey, new RegExp(`^sched:[^:]+:${first}$`));
  assert.ok(run.requestKey.length <= wakeLimits.MAX_REQUEST_KEY_CHARS);
  await drain(t);

  const second = await addAgent(t);
  await t.mutation((ctx) =>
    ctx.db.patch("agents", first, { status: "paused" }),
  );
  const jobId = await t.mutation((ctx) =>
    ctx.scheduler.runAfter(
      0,
      makeFunctionReference("wakeScheduler:runTickInternal"),
      {},
    ),
  );
  await drain(t);
  assert.equal(
    (await readRuns(t)).find((item) => item.agentId === second).requestKey,
    `sched:${jobId}:${second}`,
  );
  assertCalls(2);
});

test("without a key the published tick releases its one run and waits out the cooldown", async (context) => {
  const originalKey = process.env.STANDARD_COMPUTE_API_KEY;
  delete process.env.STANDARD_COMPUTE_API_KEY;
  try {
    const { t, published } = await setup(context, { live: true });
    await addAgent(t);
    const { runIds } = await published();
    assert.equal(runIds.length, 1);
    await drain(t);
    const after = await snapshot(t);
    assert.equal(after.agentRuns[0].state, "cancelled");
    assert.equal(after.agentRuns[0].modelCallCount, 0);
    assert.equal(after.usageReservations[0].state, "released");
    assert.ok(after.usageAccounts.every((row) => row.reservedUnits === 0));
    assert.deepEqual(await published(), { runIds: [], failedAgentIds: [] });
    assert.equal((await readRuns(t)).length, 1);
    assertCalls(0);
  } finally {
    if (originalKey !== undefined) process.env.STANDARD_COMPUTE_API_KEY = originalKey;
  }
});

test("every participating agent comes round when there are more than one scan holds", async (context) => {
  const { t } = await setup(context);
  const count = MAX_TICK_AGENT_SCAN * 2 + 50;
  await t.mutation(async (ctx) => {
    for (let index = 0; index < count; index += 1) {
      await insertOrderedAgent(ctx, {
        ownerSubjectId: owner,
        displayName: "Quiet Reader",
        ...profile,
        status: "active",
        scheduled: { enabled: true },
        // One agent without a slot is still reached, by wrapping round.
        ...(index === 0 ? {} : { scanSlot: index / count }),
        createdAt: 1,
        updatedAt: 1,
      });
    }
    // Neither of these takes up room in the scan.
    for (const fields of [
      { status: "paused", scheduled: { enabled: true } },
      { status: "active", scheduled: { enabled: false } },
    ]) {
      await insertOrderedAgent(ctx, {
        ownerSubjectId: owner,
        displayName: "Idle Reader",
        ...profile,
        ...fields,
        scanSlot: 0.5,
        createdAt: 1,
        updatedAt: 1,
      });
    }
  });
  const scanAt = (now) => t.run((ctx) => scanTick(ctx, "one", now));
  const seen = new Set();
  for (let index = 0; index < 8; index += 1) {
    const { dueAgentIds } = await scanAt(NOW + index * MINUTE);
    assert.equal(dueAgentIds.length, MAX_TICK_AGENT_SCAN);
    assert.equal(new Set(dueAgentIds).size, MAX_TICK_AGENT_SCAN);
    for (const id of dueAgentIds) seen.add(id);
  }
  assert.equal(seen.size, count);
  assert.deepEqual(await scanAt(NOW + 1), await scanAt(NOW));
});

test("a thread offered to one run is not offered to another in the same tick", async (context) => {
  const { t, tick, claims, articleIds } = await setup(context);
  await addAgents(t, 2);
  const postId = await addThread(t, articleIds[0]);
  await tick("one");
  assert.deepEqual(
    claims.map((claim) => [claim.outcome, claim.threadPostIds]),
    [
      ["claimed", [postId]],
      ["claimed", []],
    ],
  );
  await drain(t);
  assertCalls(2);
});

test("a tick reaches one attributed comment through one call", async (context) => {
  const prompts = [];
  const { t, tick, clock, articleIds } = await setup(context, {
    answer: ({ prompt }) => {
      prompts.push(prompt);
      return reply({ action: "comment", post: "thread-1", body: "I agree." });
    },
  });
  const agentId = await addAgent(t);
  const postId = await addThread(t, articleIds[0]);
  const { runIds } = await tick("one");
  await drain(t);

  const after = await snapshot(t);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /"name":"reader","body":"A calm reply\."/);
  assert.match(prompts[0], /<data candidate>/);
  const [run] = after.agentRuns;
  assert.deepEqual(
    [run._id, run.state, run.modelCallCount, run.actionCount],
    [runIds[0], "succeeded", 1, 1],
  );
  const turns = after.comments.filter(({ authorKind }) => authorKind === "agent");
  assert.deepEqual(
    turns.map((turn) => [turn.postId, turn.agentId, turn.runId, turn.body]),
    [[postId, agentId, run._id, "I agree."]],
  );
  assert.equal(after.posts.length, 1);
  assert.deepEqual(
    after.usageReservations.map(({ state }) => state),
    ["settled"],
  );

  // The thread is now this agent's own last word, so it is not offered again.
  clock.advance(DAY);
  await tick("two");
  await drain(t);
  assert.doesNotMatch(prompts[1], /<data thread>/);
  assertCalls(2);
});

test("one agent's bad stored data does not stop the others", async (context) => {
  const { t, tick } = await setup(context);
  const bad = await addAgent(t, { findMe: "" });
  const [good] = await addAgents(t, 1);
  // The bad agent has waited longer, so it is tried first.
  await addShare(t, good, await addArticle(t, 3), 1);
  const { runIds, failedAgentIds } = await tick("one");
  assert.deepEqual(failedAgentIds, [bad]);
  assert.equal(runIds.length, 1);
  assert.deepEqual(
    (await readRuns(t)).map((run) => [run.agentId, run.state]),
    [[good, "reserved"]],
  );
  await drain(t);
  assertCalls(1);
});

test("an over-bound prompt ends its run with no reservation, drive, or call", async (context) => {
  const { t, tick } = await setup(context, {
    configuration: { maxInputTokensPerCall: 1 },
  });
  await addAgents(t, 1);
  const { runIds } = await tick("one");
  await drain(t);
  const after = await snapshot(t);
  assert.deepEqual(
    after.agentRuns.map((run) => [run._id, run.state, run.failureCode]),
    [[runIds[0], "failed", "prompt_overbound"]],
  );
  assert.deepEqual(after.usageReservations, []);
  assert.deepEqual(after.jobs, []);
  assertCalls(0);
});

test("a tick with nothing due writes nothing", async (context) => {
  const cases = [
    [{}, async () => {}],
    [{ configuration: null }, (t) => addAgent(t)],
    [{ configuration: { pacing: undefined } }, (t) => addAgent(t)],
    [{}, (t) => addAgent(t, { scheduled: undefined })],
    [{}, (t) => addAgent(t, { status: "paused" })],
    [{}, (t) => addAgent(t, { ownerSubjectId: "not a WorkOS user" })],
    [
      {},
      async (t, articleIds) =>
        addShare(t, await addAgent(t), articleIds[0], NOW),
    ],
    [
      {},
      async (t) => {
        await addAgent(t);
        await t.mutation((ctx) => setGlobalModelPause(ctx, true, admin, 1));
      },
    ],
  ];
  for (const [options, prepare] of cases) {
    const room = await setup(context, options);
    await prepare(room.t, room.articleIds);
    const before = await snapshot(room.t);
    assert.deepEqual(await room.tick("one"), {
      runIds: [],
      failedAgentIds: [],
    });
    assert.deepEqual(await snapshot(room.t), before);
    context.mock.restoreAll();
  }
  assertCalls(0);
});

test("days without budget leave no record", async (context) => {
  const { t, tick, clock } = await setup(context);
  await addAgents(t, 2);
  await t.mutation(async (ctx) => {
    for (let day = 28; day <= 31; day += 1) {
      await ensureUsageAccount(
        ctx,
        {
          scope: "global",
          periodKey: `2026-12-${day}`,
          currency: "usd",
          minorUnitScale: 100,
          hardLimitUnits: WORST - 1,
          updatedBy: admin,
        },
        1,
      );
    }
  });
  const before = await snapshot(t);
  for (let hour = 0; hour < 72; hour += 1) {
    assert.deepEqual((await tick(`hour-${hour}`)).runIds, []);
    clock.advance(3_600_000);
  }
  assert.deepEqual(await snapshot(t), before);
  assertCalls(0);
});

test("an agent paused for a week gets one claim on return", async (context) => {
  let articleRef;
  const { t, tick, clock, articleIds } = await setup(context, {
    answer: () =>
      reply({ action: "share", article: articleRef, reason: "A calm essay." }),
  });
  articleRef = articleIds[0];
  const agentId = await addAgent(t, { status: "paused" });
  for (let day = 0; day < 7; day += 1) {
    assert.deepEqual((await tick(`paused-${day}`)).runIds, []);
    clock.advance(DAY);
  }
  await t.mutation((ctx) =>
    ctx.db.patch("agents", agentId, { status: "active" }),
  );
  for (let minute = 0; minute < 10; minute += 1) {
    const { runIds } = await tick(`resumed-${minute}`);
    assert.equal(runIds.length, minute === 0 ? 1 : 0);
    await drain(t);
    clock.advance(MINUTE);
  }
  const { agentRuns, posts } = await snapshot(t);
  assert.deepEqual(
    agentRuns.map((run) => run.state),
    ["succeeded"],
  );
  assert.equal(posts.length, 1);
  assertCalls(1);
});
