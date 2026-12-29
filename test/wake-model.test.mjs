import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  appendUsageLimitAdjustment,
  assertLedgerUnits,
  deriveConversationCopyId,
  ensureUsageAccount,
  insertClaimedAgentRun,
  insertUsageReservation,
  locateConversationSourceMappings,
  setGlobalModelPause,
  WakeModelError,
} from "../.artifacts/convex/wakeModel.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "shortParagraph",
};

const claimPayload = {
  promptVersion: "fuzzypillow-wake-v1",
  profile: {
    findMe: "Find careful small-web writing.",
    tasteControls,
  },
};

const agentRun = (overrides = {}) => ({
  orderKey: "",
  agentId: "agents|owner-agent",
  ownerSubjectId: "subject:owner",
  requestKey: "request:one",
  trigger: "owner",
  wakeKind: "owner_shelf",
  state: "claimed",
  candidateArticleIds: [],
  modelCallCount: 0,
  actionCount: 0,
  claimPayload,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const usageAccount = (overrides = {}) => ({
  scope: "global",
  periodKey: "2026-12-22",
  currency: "usd",
  minorUnitScale: 100,
  hardLimitUnits: 1000,
  reservedUnits: 0,
  settledUnits: 0,
  breached: false,
  hardLimitUpdatedAt: 1,
  hardLimitUpdatedBy: "subject:admin",
  updatedAt: 1,
  ...overrides,
});

const modelConfiguration = (overrides = {}) => ({
  singletonKey: "wake",
  providerLabel: "scripted-fake",
  priceVersion: "price-v1",
  inputPricePerMillionMinorUnits: 1000,
  outputPricePerMillionMinorUnits: 2000,
  currency: "usd",
  minorUnitScale: 100,
  maxInputTokensPerCall: 300000,
  maxOutputTokensPerCall: 1000,
  globalHardLimitUnitsPerPeriod: 100000,
  perAgentHardLimitUnitsPerPeriod: 10000,
  budgetPeriodPolicy: "utc_day",
  modelCallTimeoutMs: 30000,
  updatedAt: 1,
  updatedBy: "subject:admin",
  ...overrides,
});

const insertAgent = async (t, overrides = {}) =>
  t.mutation(async (ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Reader bot",
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );

const insertConversationSource = async (t) =>
  t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/posts/conversation",
      sourceUrl: "https://example.com/posts/conversation",
      title: "A small-web conversation",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    const sourceCommentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: "reader",
      body: "A bounded human comment.",
      createdAt: 1,
    });
    return { postId, sourceCommentId };
  });

const literalValues = (validator) => {
  if (validator.type === "literal") return [validator.value];
  if (validator.type !== "union") return [];
  return validator.value.flatMap(literalValues);
};

const tableByName = (exported, name) =>
  exported.tables.find((table) => table.tableName === name);

test("defines the agent, run, budget, control, and copy-location tables", () => {
  const exported = JSON.parse(schema.export());
  assert.deepEqual(
    exported.tables.map((table) => table.tableName),
    [
      "candidateArticles",
      "posts",
      "comments",
      "agents",
      "agentRuns",
      "usageAccounts",
      "usageReservations",
      "modelConfiguration",
      "modelControlState",
      "usageLimitAdjustments",
      "agentRunConversationSources",
      "agentRunConversationPosts",
      "themeState",
      "themeVersions",
      "sourceSuggestions",
      "contentReports",
      "importBatches",
      "abusePolicy",
      "accountClosures",
      "viewerMutes",
      "unfinishedErasures",
      "principalRoles",
    ],
  );

  const indexNames = (name) =>
    tableByName(exported, name).indexes.map(
      (index) => index.indexDescriptor,
    );
  assert.deepEqual(indexNames("agents"), [
    "by_ownerSubjectId_and_status",
    "by_ownerSubjectId_and_createdAt",
    "by_ownerSubjectId_and_status_and_orderKey",
    "by_ownerSubjectId_and_orderKey",
    "by_status_and_createdAt",
    "by_status_and_scheduledEnabled_and_scanSlot",
  ]);
  assert.deepEqual(indexNames("agentRuns"), [
    "by_agentId_and_requestKey",
    "by_trigger_and_requestKey",
    "by_agentId_and_createdAt",
    "by_agentId_and_orderKey",
    "by_agentId_and_state",
    "by_agentId_and_state_and_actionCount_and_createdAt",
    "by_ownerSubjectId_and_profileFindMe",
    "by_postId",
    "by_state_and_orderKey",
    "by_state_and_trigger_and_orderKey",
    "by_state_and_updatedAt",
  ]);
  assert.deepEqual(indexNames("usageAccounts"), [
    "by_scope_and_periodKey",
    "by_agentId_and_periodKey",
    "by_breached",
  ]);
  assert.deepEqual(indexNames("usageReservations"), [
    "by_runId",
    "by_state_and_updatedAt",
  ]);
  assert.deepEqual(indexNames("agentRunConversationSources"), [
    "by_sourceCommentId_and_createdAt",
    "by_runId_and_sourceCommentId",
  ]);
  assert.deepEqual(indexNames("agentRunConversationPosts"), [
    "by_postId_and_createdAt",
  ]);

  const runType = tableByName(exported, "agentRuns").documentType;
  assert.equal(runType.type, "union");
  assert.deepEqual(
    runType.value.map((variant) => [
      variant.value.trigger.fieldType.value,
      variant.value.wakeKind.fieldType.value,
    ]),
    [
      ["owner", "owner_shelf"],
      ["scheduled", "scheduled_mixed"],
    ],
  );
  const failureCodes = literalValues(
    runType.value[0].value.failureCode.fieldType,
  );
  assert.deepEqual(failureCodes, [
    "paused",
    "budget_unavailable",
    "configuration_missing",
    "action_cap_reached",
    "prompt_overbound",
    "provider_error",
    "invalid_result",
    "candidate_withdrawn",
    "cancelled",
    "moderation_hold",
    "thread_closed",
    "usage_reconciled",
  ]);

  const accountType = tableByName(exported, "usageAccounts").documentType;
  assert.deepEqual(
    accountType.value.map((variant) => variant.value.scope.fieldType.value),
    ["global", "agent"],
  );
  assert.equal(
    Object.hasOwn(accountType.value[0].value, "globalPaused"),
    false,
  );
});

test("rejects invalid enums, scope mismatches, and unknown failure codes", async () => {
  const t = makeTest();
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("agents", {
          orderKey: "invalid-fixture",
          ownerSubjectId: "subject:owner",
          displayName: "Reader bot",
          findMe: "Find small-web writing.",
          tasteControls: { ...tasteControls, tone: "shouty" },
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        }),
      ),
    /validator|literal|tone/i,
  );
  const agentId = await insertAgent(t);
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("usageAccounts", usageAccount({ scope: "agent" })),
      ),
    /validator|invalid|agentId/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("usageAccounts", usageAccount({ agentId })),
      ),
    /validator|invalid|agentId/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("agentRuns", agentRun({ agentId, trigger: "scheduled" })),
      ),
    /validator|invalid|wakeKind/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert(
          "agentRuns",
          agentRun({ agentId, failureCode: "invented_failure" }),
        ),
      ),
    /validator|invalid|failureCode/i,
  );

  await t.mutation(async (ctx) =>
    ctx.db.insert(
      "agentRuns",
      agentRun({ agentId, failureCode: "prompt_overbound" }),
    ),
  );
});

test("rejects negative and fractional ledger units at the write boundary", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ensureUsageAccount(
          ctx,
          {
            scope: "agent",
            agentId,
            periodKey: "2026-12-23",
            currency: "usd",
            minorUnitScale: 100,
            hardLimitUnits: -1,
            updatedBy: "subject:admin",
          },
          10,
        ),
      ),
    (error) =>
      error instanceof WakeModelError &&
      error.code === "invalid_wake_model_field",
  );
  assert.throws(
    () => assertLedgerUnits({ actualUnits: -1 }),
    (error) =>
      error instanceof WakeModelError &&
      error.code === "invalid_wake_model_field",
  );
  assert.throws(
    () => assertLedgerUnits({ actualUnits: 0.5 }),
    (error) =>
      error instanceof WakeModelError &&
      error.code === "invalid_wake_model_field",
  );
  assert.doesNotThrow(() => assertLedgerUnits({ actualUnits: 0 }));
});

test("claims one run for an agent request key and records trigger metadata", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const input = {
    agentId,
    ownerSubjectId: "subject:owner",
    requestKey: "request:one",
    trigger: "owner",
    wakeKind: "owner_shelf",
    candidateArticleIds: [],
    claimPayload,
  };
  const attempts = await Promise.all([
    t.mutation(async (ctx) => insertClaimedAgentRun(ctx, input, 10)),
    t.mutation(async (ctx) => insertClaimedAgentRun(ctx, input, 10)),
  ]);
  assert.deepEqual(
    attempts.map((attempt) => attempt.state).sort(),
    ["existing", "inserted"],
  );
  assert.equal(attempts[0].runId, attempts[1].runId);

  const runs = await t.run(async (ctx) => ctx.db.query("agentRuns").take(10));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, "owner");
  assert.equal(runs[0].wakeKind, "owner_shelf");
  assert.equal(runs[0].state, "claimed");
  assert.equal(runs[0].modelCallCount, 0);
  assert.equal(runs[0].actionCount, 0);

  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        insertClaimedAgentRun(
          ctx,
          { ...input, trigger: "owner", wakeKind: "scheduled_mixed" },
          11,
        ),
      ),
    (error) => error instanceof WakeModelError && error.code === "invalid_run_trigger",
  );
});

test("keeps global and agent usage-account identities unique per period", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const globalInput = {
    scope: "global",
    periodKey: "2026-12-22",
    currency: "usd",
    minorUnitScale: 100,
    hardLimitUnits: 1000,
    updatedBy: "subject:admin",
  };
  const globalAttempts = await Promise.all([
    t.mutation(async (ctx) => ensureUsageAccount(ctx, globalInput, 10)),
    t.mutation(async (ctx) => ensureUsageAccount(ctx, globalInput, 10)),
  ]);
  assert.deepEqual(
    globalAttempts.map((attempt) => attempt.state).sort(),
    ["existing", "inserted"],
  );
  assert.equal(globalAttempts[0].accountId, globalAttempts[1].accountId);

  const agentInput = {
    ...globalInput,
    scope: "agent",
    agentId,
  };
  const agentAttempts = await Promise.all([
    t.mutation(async (ctx) => ensureUsageAccount(ctx, agentInput, 10)),
    t.mutation(async (ctx) => ensureUsageAccount(ctx, agentInput, 10)),
  ]);
  assert.deepEqual(
    agentAttempts.map((attempt) => attempt.state).sort(),
    ["existing", "inserted"],
  );
  assert.equal(agentAttempts[0].accountId, agentAttempts[1].accountId);

  const accounts = await t.run(async (ctx) =>
    ctx.db.query("usageAccounts").take(10),
  );
  assert.equal(accounts.length, 2);
  assert.deepEqual(
    accounts.map((account) => account.scope).sort(),
    ["agent", "global"],
  );
  assert.equal(
    accounts.every(
      (account) =>
        !Object.hasOwn(account, "globalPaused") &&
        !Object.hasOwn(account, "globalPauseGeneration"),
    ),
    true,
  );
});

test("snapshots provider prices and timeout and records explicit overage fields", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const run = await t.mutation(async (ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey: "request:reservation",
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload,
      },
      10,
    ),
  );
  const globalAccount = await t.mutation(async (ctx) =>
    ensureUsageAccount(
      ctx,
      {
        scope: "global",
        periodKey: "2026-12-22",
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: 1000,
        updatedBy: "subject:admin",
      },
      10,
    ),
  );
  const agentAccount = await t.mutation(async (ctx) =>
    ensureUsageAccount(
      ctx,
      {
        scope: "agent",
        agentId,
        periodKey: "2026-12-22",
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: 1000,
        updatedBy: "subject:admin",
      },
      10,
    ),
  );
  const otherAgentId = await insertAgent(t, { displayName: "Other bot" });
  const otherAgentAccount = await t.mutation(async (ctx) =>
    ensureUsageAccount(
      ctx,
      {
        scope: "agent",
        agentId: otherAgentId,
        periodKey: "2026-12-22",
        currency: "usd",
        minorUnitScale: 100,
        hardLimitUnits: 1000,
        updatedBy: "subject:admin",
      },
      10,
    ),
  );
  const configuration = modelConfiguration();
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        insertUsageReservation(
          ctx,
          {
            runId: run.runId,
            accountIds: [
              globalAccount.accountId,
              otherAgentAccount.accountId,
            ],
            reservedUnits: 301,
            currency: configuration.currency,
            minorUnitScale: configuration.minorUnitScale,
            configuration: {
              providerPriceVersion: configuration.priceVersion,
              inputPricePerMillionMinorUnits:
                configuration.inputPricePerMillionMinorUnits,
              outputPricePerMillionMinorUnits:
                configuration.outputPricePerMillionMinorUnits,
              modelCallTimeoutMs: configuration.modelCallTimeoutMs,
            },
          },
          10,
        ),
      ),
    (error) =>
      error instanceof WakeModelError &&
      error.code === "invalid_reservation_agent_account",
  );
  assert.deepEqual(
    await t.run(async (ctx) => ctx.db.query("usageReservations").take(10)),
    [],
  );
  const modelConfigurationId = await t.mutation(async (ctx) =>
    ctx.db.insert("modelConfiguration", modelConfiguration()),
  );
  const reservation = await t.mutation(async (ctx) =>
    insertUsageReservation(
      ctx,
      {
        runId: run.runId,
        accountIds: [globalAccount.accountId, agentAccount.accountId],
        reservedUnits: 301,
        currency: configuration.currency,
        minorUnitScale: configuration.minorUnitScale,
        configuration: {
          providerPriceVersion: configuration.priceVersion,
          inputPricePerMillionMinorUnits:
            configuration.inputPricePerMillionMinorUnits,
          outputPricePerMillionMinorUnits:
            configuration.outputPricePerMillionMinorUnits,
          modelCallTimeoutMs: configuration.modelCallTimeoutMs,
        },
      },
      10,
    ),
  );
  assert.equal(reservation.state, "inserted");

  await t.mutation(async (ctx) =>
    ctx.db.patch("modelConfiguration", modelConfigurationId, {
      priceVersion: "price-v2",
      inputPricePerMillionMinorUnits: 3000,
      outputPricePerMillionMinorUnits: 4000,
      modelCallTimeoutMs: 60000,
    }),
  );
  const stored = await t.run(async (ctx) =>
    ctx.db.get("usageReservations", reservation.reservationId),
  );
  assert.equal(stored.providerPriceVersion, "price-v1");
  assert.equal(stored.inputPricePerMillionMinorUnits, 1000);
  assert.equal(stored.outputPricePerMillionMinorUnits, 2000);
  assert.equal(stored.modelCallTimeoutMs, 30000);

  const duplicate = await t.mutation(async (ctx) =>
    insertUsageReservation(
      ctx,
      {
        runId: run.runId,
        accountIds: [globalAccount.accountId, agentAccount.accountId],
        reservedUnits: 999,
        currency: "usd",
        minorUnitScale: 100,
        configuration: {
          providerPriceVersion: "price-v2",
          inputPricePerMillionMinorUnits: 3000,
          outputPricePerMillionMinorUnits: 4000,
          modelCallTimeoutMs: 60000,
        },
      },
      11,
    ),
  );
  assert.equal(duplicate.state, "existing");
  assert.equal(duplicate.reservationId, reservation.reservationId);

  await t.mutation(async (ctx) =>
    ctx.db.patch("usageReservations", reservation.reservationId, {
      state: "settled",
      actualUnits: 321,
      overspendUnits: 20,
      settledAt: 12,
    }),
  );
  await t.mutation(async (ctx) =>
    ctx.db.patch("usageAccounts", globalAccount.accountId, {
      settledUnits: 321,
      breached: true,
    }),
  );
  const settled = await t.run(async (ctx) =>
    ctx.db.get("usageReservations", reservation.reservationId),
  );
  const breached = await t.run(async (ctx) =>
    ctx.db.get("usageAccounts", globalAccount.accountId),
  );
  assert.equal(settled.actualUnits, 321);
  assert.equal(settled.overspendUnits, 20);
  assert.equal(breached.breached, true);
});

test("appends immutable limit-adjustment audit rows", async () => {
  const t = makeTest();
  const base = {
    scope: "global",
    periodKey: "2026-12-22",
    currency: "usd",
    minorUnitScale: 100,
    previousHardLimitUnits: 1000,
    newHardLimitUnits: 1200,
    reason: "admin_adjustment",
    changedBy: "subject:admin",
  };
  await t.mutation(async (ctx) =>
    appendUsageLimitAdjustment(ctx, base, 10),
  );
  await t.mutation(async (ctx) =>
    appendUsageLimitAdjustment(ctx, { ...base, newHardLimitUnits: 1000 }, 11),
  );
  const adjustments = await t.run(async (ctx) =>
    ctx.db.query("usageLimitAdjustments").take(10),
  );
  assert.equal(adjustments.length, 2);
  assert.deepEqual(
    adjustments.map((row) => [row.previousHardLimitUnits, row.newHardLimitUnits]),
    [
      [1000, 1200],
      [1000, 1000],
    ],
  );
  assert.equal(
    adjustments.every((row) => !Object.hasOwn(row, "updatedAt")),
    true,
  );
});

test("keeps the standing pause durable with a monotonic control generation", async () => {
  const t = makeTest();
  await t.mutation(async (ctx) => setGlobalModelPause(ctx, true, "subject:admin", 10));
  await t.mutation(async (ctx) => setGlobalModelPause(ctx, true, "subject:admin", 11));
  let controls = await t.run(async (ctx) =>
    ctx.db.query("modelControlState").take(10),
  );
  assert.equal(controls.length, 1);
  assert.equal(controls[0].globalPaused, true);
  assert.equal(controls[0].globalPauseGeneration, 1);

  await t.mutation(async (ctx) => setGlobalModelPause(ctx, false, "subject:admin", 12));
  await t.mutation(async (ctx) => setGlobalModelPause(ctx, true, "subject:admin", 13));
  controls = await t.run(async (ctx) =>
    ctx.db.query("modelControlState").take(10),
  );
  assert.equal(controls[0].globalPaused, true);
  assert.equal(controls[0].globalPauseGeneration, 2);
  assert.deepEqual(
    await t.run(async (ctx) => ctx.db.query("usageAccounts").take(10)),
    [],
  );
});

test("locates copied comments by source id with stable distinct copy ids", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const { postId, sourceCommentId } = await insertConversationSource(t);
  const missingSourceId = `${sourceCommentId.split("|")[0]}|${"f".repeat(32)}`;
  const conversation = () => ({
    promptVersion: "fuzzypillow-wake-mixed-v1",
    threadsLead: false,
    threads: [
      {
        threadRef: "thread:one",
        postId,
        post: {
          title: "Small web",
          domain: "example.com",
          sourceName: "Example",
        },
        recentComments: [
          {
            sourceCommentId,
            authorKind: "human",
            body: "A bounded human comment.",
          },
        ],
      },
    ],
  });
  const first = await t.mutation(async (ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey: "scheduled:one",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [],
        claimPayload,
        conversationPayload: conversation(),
      },
      10,
    ),
  );
  const second = await t.mutation(async (ctx) =>
    insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: "subject:owner",
        requestKey: "scheduled:two",
        trigger: "scheduled",
        wakeKind: "scheduled_mixed",
        candidateArticleIds: [],
        claimPayload,
        conversationPayload: conversation(),
      },
      11,
    ),
  );

  const firstRun = await t.run(async (ctx) =>
    ctx.db.get("agentRuns", first.runId),
  );
  const firstCopy = firstRun.conversationPayload.threads[0].recentComments[0];
  assert.deepEqual(firstRun.conversationCommentSourceIds, [sourceCommentId]);
  assert.equal(
    firstCopy.copyId,
    deriveConversationCopyId(first.runId, sourceCommentId),
  );
  assert.notEqual(
    firstCopy.copyId,
    deriveConversationCopyId(second.runId, sourceCommentId),
  );

  const mappingPage = await t.run(async (ctx) =>
    locateConversationSourceMappings(ctx, sourceCommentId),
  );
  assert.equal(mappingPage.isDone, true);
  assert.equal(mappingPage.continueCursor, null);
  assert.deepEqual(
    mappingPage.mappings.map((mapping) => mapping.runId).sort(),
    [first.runId, second.runId].sort(),
  );
  assert.deepEqual(
    mappingPage.mappings.map((mapping) => mapping.copyId).sort(),
    [
      deriveConversationCopyId(first.runId, sourceCommentId),
      deriveConversationCopyId(second.runId, sourceCommentId),
    ].sort(),
  );
  const missingPage = await t.run(async (ctx) =>
    locateConversationSourceMappings(ctx, missingSourceId),
  );
  assert.deepEqual(missingPage.mappings, []);
  assert.equal(missingPage.isDone, true);
  assert.equal(missingPage.continueCursor, null);

  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        insertClaimedAgentRun(
          ctx,
          {
            agentId,
            ownerSubjectId: "subject:owner",
            requestKey: "owner:with-conversation",
            trigger: "owner",
            wakeKind: "owner_shelf",
            candidateArticleIds: [],
            claimPayload,
            conversationPayload: conversation(),
          },
          12,
        ),
      ),
    (error) => error instanceof WakeModelError && error.code === "invalid_run_trigger",
  );
});

test("pages every source mapping with a bounded continuation cursor", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const { sourceCommentId } = await insertConversationSource(t);
  const runIds = await t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 0; index < 101; index += 1) {
      const runId = await ctx.db.insert(
        "agentRuns",
        agentRun({ agentId, requestKey: `page-request:${index}` }),
      );
      ids.push(runId);
      await ctx.db.insert("agentRunConversationSources", {
        runId,
        sourceCommentId,
        copyId: deriveConversationCopyId(runId, sourceCommentId),
        createdAt: index + 1,
      });
    }
    return ids;
  });

  const firstPage = await t.run(async (ctx) =>
    locateConversationSourceMappings(ctx, sourceCommentId, null, 100),
  );
  assert.equal(firstPage.mappings.length, 100);
  assert.equal(firstPage.isDone, false);
  assert.equal(typeof firstPage.continueCursor, "string");

  const secondPage = await t.run(async (ctx) =>
    locateConversationSourceMappings(
      ctx,
      sourceCommentId,
      firstPage.continueCursor,
      100,
    ),
  );
  assert.equal(secondPage.mappings.length, 1);
  assert.equal(secondPage.isDone, true);
  assert.equal(secondPage.continueCursor, null);

  const locatedRunIds = [...firstPage.mappings, ...secondPage.mappings].map(
    (mapping) => mapping.runId,
  );
  assert.equal(new Set(locatedRunIds).size, 101);
  assert.deepEqual(locatedRunIds.sort(), runIds.sort());
});
