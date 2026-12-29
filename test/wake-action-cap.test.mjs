import assert from "node:assert/strict";
import test from "node:test";
import {
  internalActionGeneric,
  makeFunctionReference,
  mutationGeneric,
} from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import {
  createDriveWakeHandler,
  createWakeOnceHandler,
} from "../.artifacts/convex/wakeOnce.mjs";
import { workOsIdentityResolver } from "../.artifacts/convex/workosIdentity.mjs";
import {
  createScriptedModelProvider,
  expectCounterCounts,
} from "./doubles/index.mjs";

// The builder's recorded G-ACTION-CAP value, saved at runtime as an admin would.
const APPROVED_LIMIT = 3;
const NOON = Date.UTC(2026, 11, 28, 12);
const NEXT_DAY = Date.UTC(2026, 11, 29);
const issuer = "https://api.workos.com/";
const adminId = "user_01capadmin";
const owner = "user_01capowner";
const usage = { inputTokens: 1000, outputTokens: 100 };
const settings = {
  providerLabel: "scripted-fake",
  inputPricePerMillionMinorUnits: 1000,
  outputPricePerMillionMinorUnits: 1000,
  currency: "usd",
  minorUnitScale: 100,
  maxInputTokensPerCall: 300_000,
  maxOutputTokensPerCall: 500,
  globalHardLimitUnitsPerPeriod: 100_000,
  perAgentHardLimitUnitsPerPeriod: 100_000,
  budgetPeriodPolicy: "utc_day",
  modelCallTimeoutMs: 30_000,
};
const ok = (value) => ({
  kind: "ok",
  rawOutput: JSON.stringify(value),
  usage,
});
const pass = ok({ action: "pass" });
const share = (article) =>
  ok({ action: "share", article, reason: "A calm essay." });

/** Shared top-level hooks would reach every test file, so each test sets its own clock. */
const setClock = (context, start) => {
  const original = Date.now;
  let current = start;
  Date.now = () => current;
  context.after(() => {
    Date.now = original;
  });
  return (next) => {
    current = next;
  };
};

const insertAgent = (t, displayName) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName,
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
    }),
  );

/** The published modules with only the live provider lookup replaced. */
const setup = async () => {
  const script = [];
  const readProvider = () => ({
    generateOnce: (request) =>
      createScriptedModelProvider({ script: [script.shift()] }).generateOnce(
        request,
      ),
  });
  const t = convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "wakeAdminBrowser.js": async () => wakeAdminBrowser,
      "wakeBrowser.js": async () => ({
        ...wakeBrowser,
        wakeOnce: mutationGeneric({
          handler: createWakeOnceHandler(workOsIdentityResolver, readProvider),
        }),
        driveWakeInternal: internalActionGeneric({
          handler: createDriveWakeHandler(readProvider),
        }),
      }),
    },
  });
  const articleIds = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: adminId,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: adminId,
      createdAt: 1,
    });
    const ids = [];
    for (let index = 1; index <= 8; index += 1) {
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
  return { t, script, articleIds, agentId: await insertAgent(t, "Quiet Reader") };
};
const saveLimit = (t, limit, extra = {}) =>
  t.withIdentity({ issuer, subject: adminId }).mutation(
    makeFunctionReference("wakeAdminBrowser:configureModel"),
    limit === undefined
      ? settings
      : { ...settings, ...extra, perAgentDailyActionLimit: limit },
  );
let intents = 0;
const wake = (t, agentId) => {
  intents += 1;
  return t
    .withIdentity({ issuer, subject: owner })
    .mutation(makeFunctionReference("wakeBrowser:wakeOnce"), {
      agentId,
      requestKey: `intent:${intents}`,
    });
};
const drain = async (t) => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await t.finishInProgressScheduledFunctions();
};
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(50));
const readRun = (t, runId) => t.run((ctx) => ctx.db.get("agentRuns", runId));
/** Wake once, let the scripted call finish, and check how the run ended. */
const finishWake = async ({ t, script }, agentId, outcome, state) => {
  script.push(outcome);
  const result = await wake(t, agentId);
  assert.equal(result.outcome, "reserved");
  await drain(t);
  assert.deepEqual(script, []);
  const run = await readRun(t, result.runId);
  assert.equal(run.state, state);
  assert.equal(run.actionCount, state === "succeeded" ? 1 : 0);
};
const assertUnconfigured = async (t, agentId) => {
  const before = await rows(t, "agentRuns");
  assert.deepEqual(await wake(t, agentId), {
    outcome: "blocked",
    reason: "configuration_missing",
  });
  assert.deepEqual(await rows(t, "agentRuns"), before);
};
/** A capped wake leaves one failed run and touches no post or ledger row. */
const assertCapped = async (t, agentId) => {
  const tables = ["posts", "usageAccounts", "usageReservations"];
  const read = () => Promise.all(tables.map((table) => rows(t, table)));
  const before = await read();
  const { runId, ...result } = await wake(t, agentId);
  assert.deepEqual(result, {
    outcome: "blocked",
    reason: "action_cap_reached",
  });
  const run = await readRun(t, runId);
  assert.equal(run.state, "failed");
  assert.equal(run.failureCode, "action_cap_reached");
  assert.equal(run.modelCallCount, 0);
  assert.equal(run.actionCount, 0);
  await drain(t);
  assert.deepEqual(await read(), before);
};

test("a manual wake stays closed until an admin saves the daily limit", async (context) => {
  setClock(context, NOON);
  const room = await setup();
  const { t, agentId } = room;
  await assertUnconfigured(t, agentId);
  await saveLimit(t, undefined);
  await assertUnconfigured(t, agentId);
  assert.deepEqual(await rows(t, "usageAccounts"), []);

  await saveLimit(t, APPROVED_LIMIT);
  await finishWake(room, agentId, pass, "passed");

  await saveLimit(t, undefined);
  await assertUnconfigured(t, agentId);
  expectCounterCounts({ modelCalls: 1 });
});

test("the approved limit allows exactly three shares per agent per UTC day", async (context) => {
  const moveTo = setClock(context, NOON);
  const room = await setup();
  const { t, script, agentId, articleIds } = room;
  await saveLimit(t, APPROVED_LIMIT);

  // More wakes without an action than the limit, so any that counted would show.
  await finishWake(room, agentId, pass, "passed");
  await finishWake(room, agentId, pass, "passed");
  await finishWake(room, agentId, ok({ action: "comment" }), "failed");
  await finishWake(
    room,
    agentId,
    { kind: "definitive_failure", evidenceClass: "authentication" },
    "failed",
  );
  for (const article of articleIds.slice(0, APPROVED_LIMIT - 1)) {
    await finishWake(room, agentId, share(article), "succeeded");
  }

  // Two wakes race for the last action, and only one may take it.
  script.push(share(articleIds[APPROVED_LIMIT - 1]));
  const raced = await Promise.all([wake(t, agentId), wake(t, agentId)]);
  assert.deepEqual(
    raced.map((result) => result.reason ?? result.outcome).sort(),
    ["reserved", "wake_in_flight"],
  );
  await drain(t);
  assert.equal((await rows(t, "posts")).length, APPROVED_LIMIT);

  // Refused wakes do not reopen the day. convex-test reports a frozen clock up
  // to one millisecond late, so the last check stays a second before midnight.
  await assertCapped(t, agentId);
  moveTo(NEXT_DAY - 1000);
  await assertCapped(t, agentId);

  const otherAgentId = await insertAgent(t, "Other Reader");
  await finishWake(room, otherAgentId, share(articleIds[0]), "succeeded");

  moveTo(NEXT_DAY);
  await finishWake(room, agentId, share(articleIds[3]), "succeeded");
  expectCounterCounts({ modelCalls: APPROVED_LIMIT + 6 });
});

test("a saved change to the limit applies to the next manual wake", async (context) => {
  setClock(context, NOON);
  const room = await setup();
  const { t, agentId, articleIds } = room;
  await saveLimit(t, 1);
  await finishWake(room, agentId, share(articleIds[0]), "succeeded");
  await assertCapped(t, agentId);

  await saveLimit(t, 2);
  await finishWake(room, agentId, share(articleIds[1]), "succeeded");
  await assertCapped(t, agentId);

  await saveLimit(t, 1);
  await assertCapped(t, agentId);
  expectCounterCounts({ modelCalls: 2 });
});

test("a manual wake behaves the same with and without pacing", async (context) => {
  setClock(context, NOON);
  const pacing = {
    cooldownFloorMs: pacingLimits.MIN_COOLDOWN_FLOOR_MS,
    maxThreadTurns: 1,
  };
  for (const extra of [{}, { pacing }]) {
    const room = await setup();
    const { t, agentId, articleIds } = room;
    await saveLimit(t, 2, extra);
    // The second share lands inside the cooldown, which binds scheduled wakes only.
    await finishWake(room, agentId, share(articleIds[0]), "succeeded");
    await finishWake(room, agentId, share(articleIds[1]), "succeeded");
    await assertCapped(t, agentId);
  }
  expectCounterCounts({ modelCalls: 4 });
});
