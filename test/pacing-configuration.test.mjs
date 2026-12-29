import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
import {
  createFakeClock,
  createScriptedModelProvider,
  expectCounterCounts,
} from "./doubles/index.mjs";

const approved = JSON.parse(
  await readFile(
    new URL(
      "../fixtures/approved-model-configuration-v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const { pacing: approvedPacing, ...withoutPacing } = approved;
const FLOOR = approvedPacing.cooldownFloorMs;
const TURNS = approvedPacing.maxThreadTurns;
const NOW = Date.UTC(2026, 11, 29);
const MINUTE = pacingLimits.TICK_INTERVAL_MS;
const DAY = 86_400_000;
const issuer = "https://api.workos.com/";
const admin = "user_01pacingadmin";
const owner = "user_01pacingowner";

let originalFetch;
let fetches;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("network access is forbidden in pacing tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(fetches, 0);
});

const reply = (value) => ({
  kind: "ok",
  rawOutput: JSON.stringify(value),
  usage: { inputTokens: 100, outputTokens: 10 },
});
/** Answers a thread whenever one is offered. */
const answer = ({ prompt }) =>
  prompt.includes("<data thread>")
    ? reply({ action: "comment", post: "thread-1", body: "A calm reply." })
    : reply({ action: "pass" });

let loads = 0;
/** Evaluate the bundled functions again, so nothing held in memory survives. */
const loadFunctions = async () => {
  loads += 1;
  const load = (name) =>
    import(`../.artifacts/convex/${name}.mjs?pacing=${loads}`);
  const [agentBrowser, wakeAdminBrowser, wakeBrowser, wakeScheduler] =
    await Promise.all(
      ["agentBrowser", "wakeAdminBrowser", "wakeBrowser", "wakeScheduler"].map(
        load,
      ),
    );
  const [{ createDriveWakeHandler }, { createClaimTickAgentHandler }, identity] =
    await Promise.all(["wakeOnce", "wakeTick", "workosIdentity"].map(load));
  const readProvider = () => ({
    generateOnce: (request) =>
      createScriptedModelProvider({
        script: [answer(request)],
      }).generateOnce(request),
  });
  return {
    agentBrowser,
    wakeAdminBrowser,
    wakeBrowser: {
      ...wakeBrowser,
      driveWakeInternal: internalActionGeneric({
        handler: createDriveWakeHandler(readProvider),
      }),
    },
    wakeScheduler: {
      ...wakeScheduler,
      claimTickAgentInternal: internalMutationGeneric({
        handler: createClaimTickAgentHandler(
          identity.workOsAccountStateReader,
          readProvider,
        ),
      }),
    },
  };
};

const setup = async (context) => {
  const clock = createFakeClock(NOW);
  context.mock.method(Date, "now", () => clock.now());
  let functions = await loadFunctions();
  const t = convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      ...Object.fromEntries(
        Object.keys(functions).map((name) => [
          `${name}.js`,
          async () => functions[name],
        ]),
      ),
    },
  });
  const postId = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "article-1",
      canonicalUrl: "https://example.com/1",
      sourceUrl: "https://example.com/1",
      title: "Article 1",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const id = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    await insertOrderedComment(ctx, {
      postId: id,
      authorKind: "human",
      authorSubjectId: "user_01pacingreader",
      authorDisplayHandle: "reader-1",
      body: "What did others think?",
      createdAt: 2,
    });
    return id;
  });
  return {
    t,
    clock,
    postId,
    restart: async () => {
      functions = await loadFunctions();
    },
  };
};

const as = (t, subject) => t.withIdentity({ issuer, subject });
const configure = (t, configuration, subject = admin) =>
  as(t, subject).mutation(
    makeFunctionReference("wakeAdminBrowser:configureModel"),
    configuration,
  );
const addAgent = (t, fields = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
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
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    }),
  );
const enable = (t, agentId) =>
  as(t, owner).mutation(
    makeFunctionReference("agentBrowser:setAgentScheduling"),
    { agentId, enabled: true },
  );
const drain = async (t) => {
  const busy = () =>
    t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).some(
        ({ state }) => ["pending", "inProgress"].includes(state.kind),
      ),
    );
  while (await busy()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    await t.finishInProgressScheduledFunctions();
  }
};
/** Run the cron's own function to the end. Returns how many agents it claimed. */
const tick = async (t) => {
  const { runIds, failedAgentIds } = await t.action(
    makeFunctionReference("wakeScheduler:runTickInternal"),
    {},
  );
  assert.deepEqual(failedAgentIds, []);
  await drain(t);
  return runIds.length;
};
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).collect());
const agentTurns = async (t) =>
  (await rows(t, "comments")).filter(({ authorKind }) => authorKind === "agent");

test("the approved pacing is exactly the recorded decision", () => {
  assert.deepEqual(approvedPacing, {
    cooldownFloorMs: 6 * 60 * 60 * 1_000,
    maxThreadTurns: 3,
  });
});

test("the scheduler stays dormant until an admin saves the pacing", async (context) => {
  const { t, clock } = await setup(context);
  const agentId = await addAgent(t);
  // Already opted in, so only the missing pacing can stop it.
  await addAgent(t, { scheduled: { enabled: true }, scanSlot: 0.5 });

  for (const configuration of [undefined, withoutPacing]) {
    if (configuration !== undefined) await configure(t, configuration);
    await assert.rejects(enable(t, agentId), (error) =>
      JSON.stringify(error.data).includes("pacing_unconfigured"),
    );
    for (let elapsed = 0; elapsed < 2 * DAY; elapsed += FLOOR) {
      clock.advance(FLOOR);
      assert.equal(await tick(t), 0);
    }
  }
  assert.deepEqual(await rows(t, "agentRuns"), []);
  assert.deepEqual(await rows(t, "usageReservations"), []);
  await assert.rejects(configure(t, approved, owner));

  expectCounterCounts({ modelCalls: 2 });
  await configure(t, approved);
  const view = await as(t, admin).query(
    makeFunctionReference("wakeAdminBrowser:currentModelConfiguration"),
    {},
  );
  assert.equal(JSON.stringify(view).includes(JSON.stringify(FLOOR)), true);
  await enable(t, agentId);
  assert.equal(await tick(t), 2);

  // Saving the configuration without its pacing turns scheduling off again.
  await configure(t, withoutPacing);
  clock.advance(DAY);
  assert.equal(await tick(t), 0);
});

test("the approved cooldown holds to its boundary across a restart", async (context) => {
  expectCounterCounts({ modelCalls: 2 });
  const { t, clock, restart } = await setup(context);
  await configure(t, approved);
  const agentId = await addAgent(t);
  await enable(t, agentId);
  const saved = await rows(t, "modelConfiguration");
  assert.equal(await tick(t), 1);

  await restart();
  assert.deepEqual(await rows(t, "modelConfiguration"), saved);
  assert.deepEqual(saved[0].pacing, approvedPacing);
  // The wait runs from the comment, which convex-test dates a little after the tick.
  const [{ createdAt }] = await agentTurns(t);
  assert.ok(createdAt - NOW < 1_000);
  clock.advance(MINUTE);
  assert.equal(await tick(t), 0);
  clock.advance(createdAt + FLOOR - 1_000 - clock.now());
  assert.equal(await tick(t), 0);
  clock.advance(1_000);
  assert.equal(await tick(t), 1);
});

test("a thread takes the approved number of agent turns and no more, across restarts", async (context) => {
  const { t, clock, postId, restart } = await setup(context);
  await configure(t, approved);
  for (let index = 0; index < 2; index += 1) await enable(t, await addAgent(t));

  const turnsAfterRound = [];
  for (let round = 0; round < TURNS + 2; round += 1) {
    await tick(t);
    turnsAfterRound.push((await agentTurns(t)).length);
    await restart();
    clock.advance(FLOOR + MINUTE);
  }
  assert.deepEqual(turnsAfterRound, [1, 2, 3, 3, 3]);

  const turns = await agentTurns(t);
  assert.ok(turns.every((turn) => turn.postId === postId));
  for (const [index, turn] of turns.slice(1).entries()) {
    assert.notEqual(turn.agentId, turns[index].agentId);
    assert.ok(turn.createdAt - turns[index].createdAt >= FLOOR);
  }
  // Both agents still run each round; they are only no longer offered the thread.
  const runs = await rows(t, "agentRuns");
  assert.equal(runs.length, 2 * (TURNS + 2));
  assert.equal(
    runs.filter((run) => run.conversationPayload !== undefined).length,
    TURNS,
  );
  expectCounterCounts({ modelCalls: runs.length });
});
