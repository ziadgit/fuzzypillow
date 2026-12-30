import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
  internalActionGeneric,
  makeFunctionReference,
  mutationGeneric,
} from "convex/server";
import { convexTest } from "convex-test";
import { deleteOwnedAgent } from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import {
  setGlobalModelPause,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import {
  CALL_NOT_STARTED_SUMMARY,
  createDriveWakeHandler,
  createWakeOnceHandler,
  WAKE_UNAVAILABLE_MESSAGE,
} from "../.artifacts/convex/wakeOnce.mjs";
import { assembleWakePrompt } from "../.artifacts/convex/wakePrompt.mjs";
import { workOsIdentityResolver } from "../.artifacts/convex/workosIdentity.mjs";
import {
  createScriptedModelProvider,
  expectCounterCounts,
  getCounters,
} from "./doubles/index.mjs";

const issuer = "https://api.workos.com/";
const owner = "user_01wakeowner";
const other = "user_01wakeother";
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;
const ACTUAL = 101;
const TIMEOUT = 30_000;
const usage = { inputTokens: 100_000, outputTokens: 500 };
const ok = (value) => ({
  kind: "ok",
  rawOutput: typeof value === "string" ? value : JSON.stringify(value),
  usage,
});
const pass = ok({ action: "pass" });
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
    throw new Error("network access is forbidden in wake tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(fetches, 0);
});

/** The scripted fake, which also keeps each full request it was given. */
const scripted = (...script) => {
  const double = createScriptedModelProvider({ script });
  const requests = [];
  return {
    requests,
    generateOnce(request) {
      requests.push(request);
      return double.generateOnce(request);
    },
  };
};

/**
 * The published module. A `readProvider` replaces only the live provider lookup
 * in the two functions that use one.
 */
const makeTest = (readProvider) =>
  convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "wakeBrowser.js": async () =>
        readProvider === undefined
          ? wakeBrowser
          : {
              ...wakeBrowser,
              wakeOnce: mutationGeneric({
                handler: createWakeOnceHandler(
                  workOsIdentityResolver,
                  readProvider,
                ),
              }),
              driveWakeInternal: internalActionGeneric({
                handler: createDriveWakeHandler(readProvider),
              }),
            },
    },
  });
const insertAgent = (t, ownerSubjectId = owner) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
const insertArticles = (t, count) =>
  t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 1; index <= count; index += 1) {
      const url = `https://example.com/${index}`;
      ids.push(
        await insertOrderedCandidateArticle(ctx, {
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
        }),
      );
    }
    return ids;
  });
const setup = async (
  readProvider,
  { configuration = {}, articles = 2 } = {},
) => {
  const t = makeTest(readProvider);
  const configurationId = await t.mutation((ctx) =>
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
      globalHardLimitUnitsPerPeriod: WORST * 10,
      perAgentHardLimitUnitsPerPeriod: WORST * 5,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: TIMEOUT,
      perAgentDailyActionLimit: 3,
      updatedAt: 1,
      updatedBy: "subject:admin",
      ...configuration,
    }),
  );
  return {
    t,
    configurationId,
    articleIds: await insertArticles(t, articles),
    agentId: await insertAgent(t),
  };
};
const wake = (t, agentId, { requestKey = "wake", subject = owner } = {}) =>
  (subject === null ? t : t.withIdentity({ issuer, subject })).mutation(
    makeFunctionReference("wakeBrowser:wakeOnce"),
    { agentId, requestKey },
  );
const drive = (t, runId) =>
  t.action(makeFunctionReference("wakeBrowser:driveWakeInternal"), {
    runId,
    maxInputTokensPerCall: 300_000,
    maxOutputTokensPerCall: 500,
  });
/** Let every drive scheduled with no delay start, then wait for it to end. */
const drain = async (t) => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await t.finishInProgressScheduledFunctions();
};
const snapshot = (t) =>
  t.run(async (ctx) => {
    const tables = {};
    for (const table of [
      "agents",
      "agentRuns",
      "usageAccounts",
      "usageReservations",
      "posts",
      "comments",
    ]) {
      tables[table] = await ctx.db.query(table).take(50);
    }
    return tables;
  });
const jobs = (t) =>
  t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
const balances = ({ usageAccounts }) =>
  usageAccounts.map(({ reservedUnits, settledUnits }) => [
    reservedUnits,
    settledUnits,
  ]);
/** Provider calls equal the runs that reached `calling`, at most one each. */
const assertCalls = async (t, expected) => {
  expectCounterCounts({ modelCalls: expected });
  const { agentRuns } = await snapshot(t);
  assert.equal(
    agentRuns.filter((run) => run.callingStartedAt !== undefined).length,
    expected,
  );
  assert.ok(
    agentRuns.every(
      (run) =>
        run.modelCallCount === (run.callingStartedAt === undefined ? 0 : 1),
    ),
  );
  assert.deepEqual(getCounters(), {
    modelCalls: expected,
    sourceFetches: 0,
    meteredRequests: 0,
  });
};

test("wakeOnce is the only public write, and it accepts no owner or capability field", () => {
  assert.equal(wakeBrowser.wakeOnce.isPublic, true);
  assert.equal(wakeBrowser.wakeOnce.isMutation, true);
  assert.deepEqual(
    Object.keys(JSON.parse(wakeBrowser.wakeOnce.exportArgs()).value).sort(),
    ["agentId", "requestKey"],
  );
  for (const name of [
    "driveWakeInternal",
    "startWakeCallInternal",
    "commitWakeResultInternal",
  ]) {
    assert.equal(wakeBrowser[name].isInternal, true, name);
    assert.equal(wakeBrowser[name].isPublic, undefined, name);
  }
  assert.equal(wakeBrowser.driveWakeInternal.isAction, true);
});

test("a wake is denied with zero records while no provider exists", async () => {
  const { t, agentId } = await setup(() => undefined);
  const before = await snapshot(t);
  assert.deepEqual(await wake(t, agentId), {
    outcome: "blocked",
    reason: "configuration_missing",
  });
  for (const [subject, reason] of [
    [null, "unauthenticated"],
    [other, "denied"],
  ]) {
    assert.deepEqual(await wake(t, agentId, { subject }), {
      outcome: "blocked",
      reason,
    });
  }
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(await jobs(t), []);
  await assertCalls(t, 0);
});

test("a wake reserves, schedules one drive, and shares one article", async () => {
  const script = [];
  const provider = scripted();
  const room = await setup(() => ({
    generateOnce: (request) => {
      provider.requests.push(request);
      return createScriptedModelProvider({ script }).generateOnce(request);
    },
  }));
  const { t, agentId, articleIds } = room;
  script.push(
    ok({ action: "share", article: articleIds[1], reason: "A calm essay." }),
  );

  const result = await wake(t, agentId);
  assert.equal(result.outcome, "reserved");
  const queued = await snapshot(t);
  assert.equal(queued.agentRuns[0].state, "reserved");
  assert.deepEqual(balances(queued), [
    [WORST, 0],
    [WORST, 0],
  ]);
  const [job, ...others] = await jobs(t);
  assert.deepEqual(others, []);
  assert.match(job.name, /^wakeBrowser(\.js)?:driveWakeInternal$/);
  assert.deepEqual(job.args, [
    {
      runId: result.runId,
      maxInputTokensPerCall: 300_000,
      maxOutputTokensPerCall: 500,
    },
  ]);

  await drain(t);
  const { agentRuns, posts, ...rest } = await snapshot(t);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].articleId, articleIds[1]);
  assert.equal(posts[0].reason, "A calm essay.");
  assert.equal(posts[0].label, "AI");
  assert.equal(agentRuns.length, 1);
  assert.equal(agentRuns[0].state, "succeeded");
  assert.equal(agentRuns[0].actionCount, 1);
  assert.equal(agentRuns[0].postId, posts[0]._id);
  assert.deepEqual(balances(rest), [
    [0, ACTUAL],
    [0, ACTUAL],
  ]);

  const candidates = await t.run((ctx) =>
    Promise.all(
      agentRuns[0].candidateArticleIds.map((id) =>
        ctx.db.get("candidateArticles", id),
      ),
    ),
  );
  assert.deepEqual(provider.requests, [
    {
      prompt: assembleWakePrompt(
        agentRuns[0].claimPayload,
        candidates,
        300_000,
      ).prompt,
      maxOutputTokens: wakeLimits.OUTPUT_TOKEN_FLOOR_ONE_LINE,
      timeoutMs: TIMEOUT,
    },
  ]);

  // The same intent again returns its run and starts nothing.
  assert.deepEqual(await wake(t, agentId), {
    outcome: "existing",
    runId: result.runId,
  });
  await drain(t);
  assert.equal((await jobs(t)).length, 1);
  await assertCalls(t, 1);
});

test("each unshared outcome ends with its ledger state and no retry", async () => {
  const cases = [
    [pass, "passed", undefined, [0, ACTUAL]],
    [ok("not json"), "failed", "invalid_result", [0, ACTUAL]],
    [
      { kind: "definitive_failure", evidenceClass: "authentication" },
      "failed",
      "provider_error",
      [0, 0],
    ],
    [
      { kind: "unknown", stage: "timeout" },
      "usage_unknown",
      undefined,
      [WORST, 0],
    ],
    [new Error("adapter broke"), "usage_unknown", undefined, [WORST, 0]],
  ];
  let calls = 0;
  for (const [outcome, state, failureCode, balance] of cases) {
    const provider = scripted(outcome instanceof Error ? pass : outcome);
    const { t, agentId } = await setup(() => ({
      async generateOnce(request) {
        const result = await provider.generateOnce(request);
        if (outcome instanceof Error) throw outcome;
        return result;
      },
    }));
    await wake(t, agentId);
    await drain(t);
    await drain(t);
    calls += 1;

    const after = await snapshot(t);
    assert.equal(after.agentRuns[0].state, state);
    assert.equal(after.agentRuns[0].failureCode, failureCode);
    assert.equal(after.agentRuns[0].modelCallCount, 1);
    assert.deepEqual(after.posts, []);
    assert.deepEqual(balances(after), [balance, balance]);
    assert.equal((await jobs(t)).length, 1);
    assert.equal(provider.requests.length, 1);
    if (state === "usage_unknown") {
      assert.deepEqual(await wake(t, agentId, { requestKey: "next" }), {
        outcome: "blocked",
        reason: "wake_in_flight",
      });
    }
  }
  expectCounterCounts({ modelCalls: calls });
});

test("repeated and concurrent drives make one call", async () => {
  const provider = scripted(pass, pass, pass);
  const { t, agentId } = await setup(() => provider);
  const { runId } = await wake(t, agentId);
  await Promise.all([drive(t, runId), drive(t, runId)]);
  await drain(t);
  const settled = await snapshot(t);
  assert.equal(settled.agentRuns[0].state, "passed");
  await drive(t, runId);
  assert.deepEqual(await snapshot(t), settled);
  await assertCalls(t, 1);
});

test("two owners waking at once cannot pass the global limit", async () => {
  const provider = scripted(pass, pass);
  const { t, agentId } = await setup(() => provider, {
    configuration: { globalHardLimitUnitsPerPeriod: WORST * 2 - 1 },
  });
  const otherAgentId = await insertAgent(t, other);
  const results = await Promise.all([
    wake(t, agentId),
    wake(t, otherAgentId, { subject: other }),
  ]);
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
    "blocked",
    "reserved",
  ]);
  const { reason, runId } = results.find(({ outcome }) => outcome === "blocked");
  assert.equal(reason, "budget_unavailable");
  await drain(t);
  const { agentRuns } = await snapshot(t);
  assert.equal(agentRuns.length, 2);
  assert.equal(agentRuns.find(({ _id }) => _id === runId).state, "failed");
  await assertCalls(t, 1);
});

test("an over-bound prompt ends the run with nothing scheduled", async () => {
  const { t, agentId } = await setup(() => scripted(), {
    configuration: { maxInputTokensPerCall: 10 },
  });
  const result = await wake(t, agentId);
  const { agentRuns, usageReservations } = await snapshot(t);
  assert.deepEqual(result, {
    outcome: "blocked",
    reason: "prompt_overbound",
    runId: agentRuns[0]._id,
  });
  assert.equal(agentRuns[0].failureCode, "prompt_overbound");
  assert.deepEqual(usageReservations, []);
  assert.deepEqual(await jobs(t), []);
  await assertCalls(t, 0);
});

test("an over-bound shelf reads as wake unavailable and records nothing", async () => {
  const { t, agentId } = await setup(() => scripted(), {
    articles: wakeLimits.MAX_SHELF_SELECTION_SCAN + 1,
  });
  const before = await snapshot(t);
  assert.deepEqual(await wake(t, agentId), {
    outcome: "blocked",
    reason: "wake_unavailable",
    message: WAKE_UNAVAILABLE_MESSAGE,
  });
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(await jobs(t), []);
  await assertCalls(t, 0);
});

test("an invalid request key is a typed error with zero records", async () => {
  const { t, agentId } = await setup(() => scripted());
  const before = await snapshot(t);
  for (const requestKey of [
    " ",
    "k".repeat(wakeLimits.MAX_REQUEST_KEY_CHARS + 1),
  ]) {
    await assert.rejects(wake(t, agentId, { requestKey }), (error) => {
      assert.match(JSON.stringify(error.data), /invalid_wake_model_field/);
      return true;
    });
  }
  assert.deepEqual(await snapshot(t), before);
  await assertCalls(t, 0);
});

test("a provider or prompt lost before the drive releases the hold", async () => {
  for (const lose of ["provider", "prompt"]) {
    let provider = scripted();
    const { t, agentId } = await setup(() => provider);
    const { runId } = await wake(t, agentId);
    if (lose === "provider") provider = undefined;
    else {
      await t.action(makeFunctionReference("wakeBrowser:driveWakeInternal"), {
        runId,
        maxInputTokensPerCall: 10,
        maxOutputTokensPerCall: 500,
      });
    }
    await drain(t);
    const after = await snapshot(t);
    assert.equal(after.agentRuns[0].state, "cancelled");
    assert.equal(after.agentRuns[0].failureCode, "cancelled");
    assert.equal(after.agentRuns[0].resultSummary, CALL_NOT_STARTED_SUMMARY);
    assert.equal(after.usageReservations[0].state, "released");
    assert.deepEqual(balances(after), [
      [0, 0],
      [0, 0],
    ]);
    await assertCalls(t, 0);
  }
});

test("a pause before the drive cancels the run with zero calls", async () => {
  const { t, agentId } = await setup(() => scripted());
  await wake(t, agentId);
  await t.mutation((ctx) =>
    setGlobalModelPause(ctx, true, "subject:admin", Date.now()),
  );
  await drain(t);
  const after = await snapshot(t);
  assert.equal(after.agentRuns[0].failureCode, "paused");
  assert.equal(after.usageReservations[0].state, "released");
  await assertCalls(t, 0);
});

test("a deletion before the drive cancels the run with zero calls", async () => {
  const { t, agentId } = await setup(() => scripted(pass));
  const { runId } = await wake(t, agentId);
  assert.deepEqual(balances(await snapshot(t)), [
    [WORST, 0],
    [WORST, 0],
  ]);
  await t.mutation((ctx) =>
    deleteOwnedAgent(
      ctx,
      async () => ({ subjectId: owner, accountState: "active" }),
      agentId,
      Date.now(),
    ),
  );
  const deleted = await snapshot(t);
  assert.equal(deleted.agentRuns[0].state, "cancelled");
  assert.equal(deleted.agentRuns[0].failureCode, "cancelled");
  assert.equal(deleted.usageReservations[0].state, "released");
  assert.deepEqual(balances(deleted), [
    [0, 0],
    [0, 0],
  ]);

  await drain(t);
  await drive(t, runId);
  assert.equal(
    (await wake(t, agentId, { requestKey: "later" })).outcome,
    "blocked",
  );
  assert.deepEqual(await snapshot(t), deleted);
  await assertCalls(t, 0);
});

test("a configuration change before the drive keeps the reserved caps", async () => {
  const provider = scripted(pass);
  const { t, agentId, configurationId } = await setup(() => provider, {
    configuration: { maxOutputTokensPerCall: 100 },
  });
  await wake(t, agentId);
  await t.mutation((ctx) =>
    ctx.db.patch("modelConfiguration", configurationId, {
      maxInputTokensPerCall: 10,
      maxOutputTokensPerCall: 400,
      modelCallTimeoutMs: TIMEOUT * 2,
    }),
  );
  await drain(t);
  assert.equal(provider.requests[0].maxOutputTokens, 100);
  assert.equal(provider.requests[0].timeoutMs, TIMEOUT);
  assert.equal((await snapshot(t)).agentRuns[0].state, "passed");
  await assertCalls(t, 1);
});

test("a failed result commit is not retried and keeps the hold", async () => {
  // An outcome outside the closed shape is rejected by the commit's arguments.
  const provider = scripted(pass);
  const { t, agentId } = await setup(() => ({
    async generateOnce(request) {
      return { ...(await provider.generateOnce(request)), extra: true };
    },
  }));
  const { runId } = await wake(t, agentId);
  await assert.rejects(drive(t, runId));
  await drain(t);
  const after = await snapshot(t);
  assert.equal(after.agentRuns[0].state, "calling");
  assert.equal(after.usageReservations[0].state, "held");
  assert.deepEqual(after.posts, []);
  await assertCalls(t, 1);
});
