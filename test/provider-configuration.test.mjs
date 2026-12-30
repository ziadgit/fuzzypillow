import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import {
  internalActionGeneric,
  makeFunctionReference,
  mutationGeneric,
} from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  STANDARD_COMPUTE_MODEL_ID,
  readStandardComputeConfig,
} from "../.artifacts/convex/standardComputeConfig.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import { periodKey } from "../.artifacts/convex/wakeCost.mjs";
import {
  createDriveWakeHandler,
  createWakeOnceHandler,
} from "../.artifacts/convex/wakeOnce.mjs";
import { workOsIdentityResolver } from "../.artifacts/convex/workosIdentity.mjs";
import { amountText } from "../lib/es6/src/Rescript/WakeHistoryUi.res.mjs";
import {
  createScriptedModelProvider,
  expectCounterCounts,
} from "./doubles/index.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const approved = JSON.parse(
  await read("fixtures/approved-model-configuration-v1.json"),
);
const issuer = "https://api.workos.com/";
const admin = "user_01provideradmin";
const owner = "user_01providerowner";
const SECRET = "sk-" + "or-fixture-000";
const WORST = 600_000;
const PRICE_VERSION = "price:USD:1000000000:100000000:500000000";
const configureReference = makeFunctionReference(
  "wakeAdminBrowser:configureModel",
);

let originalFetch;
let originalKey;
let fetches;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalKey = process.env.STANDARD_COMPUTE_API_KEY;
  delete process.env.STANDARD_COMPUTE_API_KEY;
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("network access is forbidden in provider tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
  else process.env.STANDARD_COMPUTE_API_KEY = originalKey;
  assert.equal(fetches, 0);
});

const as = (t, subject) => t.withIdentity({ issuer, subject });
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(50));
const setup = async (script = []) => {
  const double = createScriptedModelProvider({ script });
  const requests = [];
  const readProvider = () => ({
    generateOnce(request) {
      requests.push(request);
      return double.generateOnce(request);
    },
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
  const agentId = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
    });
    await insertOrderedCandidateArticle(ctx, {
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
    return insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      findMe: "Find thoughtful small-web writing.",
      tasteControls: {
        schemaVersion: 1,
        topics: ["small-web"],
        avoidTopics: [],
        tone: "warm",
        shareAppetite: "sparse",
        noteLength: "shortParagraph",
      },
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  return { t, agentId, requests };
};
const configure = (t, overrides = {}) =>
  as(t, admin).mutation(configureReference, { ...approved, ...overrides });
const wake = (t, agentId, requestKey) =>
  as(t, owner).mutation(makeFunctionReference("wakeBrowser:wakeOnce"), {
    agentId,
    requestKey,
  });
const drain = async (t) => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await t.finishInProgressScheduledFunctions();
};
const passAt = (inputTokens, outputTokens) => ({
  kind: "ok",
  rawOutput: '{"action":"pass"}',
  usage: { inputTokens, outputTokens },
});

test("the approved configuration is exactly the recorded decision", () => {
  assert.equal(STANDARD_COMPUTE_MODEL_ID, "anthropic/claude-haiku-5-5");
  assert.deepEqual(approved, {
    providerLabel: `Standard Compute: ${STANDARD_COMPUTE_MODEL_ID}`,
    inputPricePerMillionMinorUnits: 100_000_000,
    outputPricePerMillionMinorUnits: 500_000_000,
    currency: "USD",
    minorUnitScale: 1_000_000_000,
    maxInputTokensPerCall: 4_000,
    maxOutputTokensPerCall: 400,
    globalHardLimitUnitsPerPeriod: 2_000_000_000,
    perAgentHardLimitUnitsPerPeriod: 250_000_000,
    budgetPeriodPolicy: "utc_day",
    modelCallTimeoutMs: 30_000,
    perAgentDailyActionLimit: 3,
    pacing: { cooldownFloorMs: 21_600_000, maxThreadTurns: 3 },
  });
  for (const [units, text] of [
    [approved.globalHardLimitUnitsPerPeriod, "2.00 USD"],
    [approved.perAgentHardLimitUnitsPerPeriod, "0.25 USD"],
    [WORST, "0.0006 USD"],
  ]) {
    assert.equal(amountText(units, "USD", approved.minorUnitScale), text);
  }
});

test("reads the key at call time and refuses one it cannot send", () => {
  assert.equal(readStandardComputeConfig(), undefined);
  for (const unusable of ["", "  ", "two words", "line\nbreak", "kéy"]) {
    process.env.STANDARD_COMPUTE_API_KEY = unusable;
    assert.equal(readStandardComputeConfig(), undefined);
  }
  for (const key of [SECRET, `${SECRET}1`]) {
    process.env.STANDARD_COMPUTE_API_KEY = ` ${key}\n`;
    assert.deepEqual(readStandardComputeConfig(), {
      apiKey: key,
      modelId: STANDARD_COMPUTE_MODEL_ID,
    });
  }
});

test("nothing applies until an admin saves it, and no secret reaches a record or view", async () => {
  process.env.STANDARD_COMPUTE_API_KEY = SECRET;
  const { t, agentId } = await setup();
  assert.deepEqual(await wake(t, agentId, "early"), {
    outcome: "blocked",
    reason: "configuration_missing",
  });
  await assert.rejects(as(t, owner).mutation(configureReference, approved));
  assert.deepEqual(await rows(t, "modelConfiguration"), []);

  assert.deepEqual(await configure(t), {
    state: "created",
    priceVersion: PRICE_VERSION,
  });
  const view = await as(t, admin).query(
    makeFunctionReference("wakeAdminBrowser:currentModelConfiguration"),
    {},
  );
  const text = JSON.stringify([view, await rows(t, "modelConfiguration")]);
  assert.equal(text.includes(approved.providerLabel), true);
  assert.equal(text.includes(PRICE_VERSION), true);
  assert.equal(text.includes(SECRET), false);
});

test("one call at the exact caps reserves and settles the worst case", async () => {
  expectCounterCounts({ modelCalls: 1 });
  const { t, agentId, requests } = await setup([passAt(4_000, 400)]);
  await configure(t);
  const before = Date.now();
  assert.equal((await wake(t, agentId, "first")).outcome, "reserved");
  const days = [before, Date.now()].map((now) => periodKey("utc_day", now));

  const [reservation] = await rows(t, "usageReservations");
  assert.equal(reservation.reservedUnits, WORST);
  assert.equal(reservation.providerPriceVersion, PRICE_VERSION);
  const accounts = await rows(t, "usageAccounts");
  assert.deepEqual(
    accounts.map(({ scope, hardLimitUnits, reservedUnits }) => [
      scope,
      hardLimitUnits,
      reservedUnits,
    ]),
    [
      ["global", 2_000_000_000, WORST],
      ["agent", 250_000_000, WORST],
    ],
  );
  assert.ok(accounts.every((account) => days.includes(account.periodKey)));

  // A new price gets a new version and leaves the used one's hold alone.
  const { priceVersion } = await configure(t, {
    outputPricePerMillionMinorUnits: 600_000_000,
  });
  assert.notEqual(priceVersion, PRICE_VERSION);
  assert.deepEqual(await rows(t, "usageReservations"), [reservation]);

  await drain(t);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].maxOutputTokens, 400);
  assert.equal(requests[0].timeoutMs, 30_000);
  assert.deepEqual(
    (await rows(t, "usageAccounts")).map((account) => [
      account.reservedUnits,
      account.settledUnits,
    ]),
    [
      [0, WORST],
      [0, WORST],
    ],
  );
});

test("each approved limit admits its last whole call and refuses one unit more", async () => {
  // Four first calls, and one last call within each limit.
  expectCounterCounts({ modelCalls: 6 });
  for (const scope of ["global", "agent"]) {
    for (const [excess, outcome] of [
      [0, "reserved"],
      [1, "blocked"],
    ]) {
      const { t, agentId } = await setup([passAt(1, 1), passAt(1, 1)]);
      await configure(t);
      await wake(t, agentId, "first");
      await drain(t);
      await t.mutation(async (ctx) => {
        for (const account of await ctx.db.query("usageAccounts").take(5)) {
          if (account.scope !== scope) continue;
          await ctx.db.patch("usageAccounts", account._id, {
            settledUnits: account.hardLimitUnits - WORST + excess,
          });
        }
      });
      const result = await wake(t, agentId, "last");
      assert.equal(result.outcome, outcome, `${scope} + ${excess}`);
      if (outcome === "blocked") {
        assert.equal(result.reason, "budget_unavailable");
        assert.equal((await rows(t, "usageReservations")).length, 1);
      }
      await drain(t);
    }
  }
});

test("an absent or unknown period policy cannot be saved", async () => {
  const { t, agentId } = await setup();
  const { budgetPeriodPolicy: _omitted, ...without } = approved;
  for (const args of [without, { ...approved, budgetPeriodPolicy: "daily" }]) {
    await assert.rejects(
      as(t, admin).mutation(configureReference, args),
      (error) => JSON.stringify(error.data).includes("budgetPeriodPolicy"),
    );
  }
  assert.deepEqual(await wake(t, agentId, "none"), {
    outcome: "blocked",
    reason: "configuration_missing",
  });
});
