import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  configureAbusePolicy,
  enforceAbuseLimit,
  withAbusePolicy,
} from "../.artifacts/convex/abusePolicy.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import { createFakeClock, getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const clock = createFakeClock(100_000);
const now = clock.now();
const windowMs = 60_000;
const subjectId = "subject:reader";
const configuration = {
  maxAgentsPerOwner: 1,
  maxCommentsPerWindow: 1,
  commentWindowMs: windowMs,
  maxReportsPerWindow: 1,
  reportWindowMs: windowMs,
  maxSuggestionsPerWindow: 1,
  suggestionWindowMs: windowMs,
};
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "shortParagraph",
};
const admin = async () => ({ subjectId: "subject:admin", accountState: "active" });
const reader = async () => ({ subjectId, accountState: "active" });
const anonymous = async () => null;

const setup = async (t) => {
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "subject:admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
};

const configure = (t, resolver = admin, values = configuration) =>
  t.mutation((ctx) => configureAbusePolicy(ctx, resolver, values, now));

const rejection = async (operation) => {
  try {
    await (typeof operation === "function" ? operation() : operation);
  } catch (error) {
    return error;
  }
  assert.fail("expected the operation to reject");
};

const expectCode = async (operation, code) => {
  const error = await rejection(operation);
  assert.equal(error?.code, code);
  return error;
};

const seedPost = async (t) => {
  const articleId = await t.run((ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/abuse-policy",
      sourceUrl: "https://example.com/abuse-policy",
      title: "An abuse-policy fixture",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  const postId = await t.run((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  return { articleId, postId };
};

const insertActionRecord = (ctx, action, { postId, createdAt, marker = "one" }) => {
  if (action === "agent_creation") {
    return insertOrderedAgent(ctx, {
      ownerSubjectId: subjectId,
      displayName: `Fixture bot ${marker}`,
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt,
      updatedAt: createdAt,
    });
  }
  if (action === "comment_creation") {
    return insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: subjectId,
      authorDisplayHandle: "reader",
      body: `Fixture comment ${marker}`,
      createdAt,
    });
  }
  if (action === "report_submission") {
    return ctx.db.insert("contentReports", {
      orderKey: "report-order",
      targetType: "post",
      postId,
      reporterSubjectId: subjectId,
      reason: "other",
      status: "pending",
      createdAt,
    });
  }
  return ctx.db.insert("sourceSuggestions", {
    orderKey: "suggestion-order",
    submittedBy: subjectId,
    submittedUrl: `https://example.com/suggestion-${marker}`,
    status: "pending",
    createdAt,
  });
};

const actionTable = {
  agent_creation: "agents",
  comment_creation: "comments",
  report_submission: "contentReports",
  suggestion_submission: "sourceSuggestions",
};

const countRecords = (t, action) =>
  t.run((ctx) => ctx.db.query(actionTable[action]).take(1_000));

test("configures one whole-object policy for admins without shipping defaults", async () => {
  const t = makeTest();
  await setup(t);
  await expectCode(configure(t, reader), "denied");
  await expectCode(configure(t, anonymous), "denied");
  await expectCode(
    configure(t, admin, { ...configuration, commentWindowMs: windowMs - 1 }),
    "invalid_abuse_policy",
  );
  await expectCode(
    configure(t, admin, { ...configuration, updatedBy: "forged-admin" }),
    "invalid_abuse_policy",
  );
  const { maxCommentsPerWindow, ...partial } = configuration;
  await expectCode(configure(t, admin, partial), "invalid_abuse_policy");

  const created = await configure(t);
  assert.equal(created.state, "created");
  const updated = await configure(t, admin, {
    ...configuration,
    maxCommentsPerWindow: 2,
  });
  assert.equal(updated.state, "updated");
  assert.equal(updated.policyId, created.policyId);

  const policies = await t.run((ctx) => ctx.db.query("abusePolicy").take(10));
  assert.equal(policies.length, 1);
  assert.equal(policies[0].maxCommentsPerWindow, 2);
  assert.equal(policies[0].updatedAt, now);
  assert.equal(policies[0].updatedBy, "subject:admin");
});

test("fails every enforcement point closed when policy is absent or malformed", async () => {
  const t = makeTest();
  const expected = {
    agent_creation: "agent_policy_unconfigured",
    comment_creation: "abuse_policy_unconfigured",
    report_submission: "abuse_policy_unconfigured",
    suggestion_submission: "abuse_policy_unconfigured",
  };
  for (const [action, code] of Object.entries(expected)) {
    const error = await expectCode(
      t.mutation((ctx) => enforceAbuseLimit(ctx, action, subjectId, now)),
      code,
    );
    assert.equal(error.details.action, action);
  }

  let writeRan = false;
  await expectCode(
    t.mutation((ctx) =>
      withAbusePolicy(ctx, "comment_creation", subjectId, now, async () => {
        writeRan = true;
      }),
    ),
    "abuse_policy_unconfigured",
  );
  assert.equal(writeRan, false);

  const malformedContext = {
    db: {
      query: (table) => {
        assert.equal(table, "abusePolicy");
        return {
          withIndex: () => ({
            unique: async () => ({ singletonKey: "abuse", maxAgentsPerOwner: 1 }),
          }),
        };
      },
    },
  };
  await expectCode(
    enforceAbuseLimit(
      malformedContext,
      "comment_creation",
      subjectId,
      now,
    ),
    "abuse_policy_unconfigured",
  );
});

test("enforces inclusive trailing-window boundaries at every write point", async () => {
  const windowed = [
    ["comment_creation", "abuse_limit"],
    ["report_submission", "abuse_limit"],
    ["suggestion_submission", "abuse_limit"],
  ];
  for (const [action, code] of windowed) {
    const t = makeTest();
    await setup(t);
    await configure(t);
    const { postId } = await seedPost(t);
    await t.run((ctx) =>
      insertActionRecord(ctx, action, {
        postId,
        createdAt: clock.now() - windowMs - 1,
        marker: "old",
      }),
    );
    await t.mutation((ctx) =>
      enforceAbuseLimit(ctx, action, subjectId, now),
    );
    await t.run((ctx) =>
      insertActionRecord(ctx, action, {
        postId,
        createdAt: clock.now() - windowMs,
        marker: "boundary",
      }),
    );
    const error = await expectCode(
      t.mutation((ctx) => enforceAbuseLimit(ctx, action, subjectId, now)),
      code,
    );
    assert.equal(error.details.action, action);
  }

  const t = makeTest();
  await setup(t);
  await configure(t);
  const { postId } = await seedPost(t);
  await t.run((ctx) =>
    insertActionRecord(ctx, "agent_creation", {
      postId,
      createdAt: clock.now() - windowMs - 1,
    }),
  );
  const agentError = await expectCode(
    t.mutation((ctx) =>
      enforceAbuseLimit(ctx, "agent_creation", subjectId, now),
    ),
    "agent_limit_reached",
  );
  assert.equal(agentError.details.action, "agent_creation");
});

test("serializes concurrent guarded writes so a limit cannot be exceeded", async () => {
  const cases = [
    ["agent_creation", "agent_limit_reached"],
    ["comment_creation", "abuse_limit"],
    ["report_submission", "abuse_limit"],
    ["suggestion_submission", "abuse_limit"],
  ];
  for (const [action, code] of cases) {
    const t = makeTest();
    await setup(t);
    await configure(t);
    const { postId } = await seedPost(t);
    const write = () =>
      t.mutation((ctx) =>
        withAbusePolicy(ctx, action, subjectId, now, () =>
          insertActionRecord(ctx, action, {
            postId,
            createdAt: now,
            marker: "concurrent",
          }),
        ),
      );
    const results = await Promise.allSettled([write(), write()]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const failed = results.find((result) => result.status === "rejected");
    assert.equal(failed?.reason?.code, code);
    assert.equal((await countRecords(t, action)).length, 1);
  }
});

test("bounds exhaustion scans and leaves wake and ledger paths untouched", async () => {
  const t = makeTest();
  await setup(t);
  await configure(t, admin, { ...configuration, maxCommentsPerWindow: 10_000 });
  const { postId } = await seedPost(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index < 500; index += 1) {
      await insertActionRecord(ctx, "comment_creation", {
        postId,
        createdAt: now,
        marker: `bounded-${index}`,
      });
    }
  });
  await expectCode(
    t.mutation((ctx) =>
      enforceAbuseLimit(ctx, "comment_creation", subjectId, now),
    ),
    "abuse_limit",
  );

  const wakeSource = await readFile(
    new URL("../convex/wakeModel.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(wakeSource, /abuse-policy|enforceAbuseLimit|withAbusePolicy/);
  const ledger = await t.run(async (ctx) => ({
    accounts: await ctx.db.query("usageAccounts").take(10),
    reservations: await ctx.db.query("usageReservations").take(10),
    runs: await ctx.db.query("agentRuns").take(10),
  }));
  assert.deepEqual(ledger, { accounts: [], reservations: [], runs: [] });
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
