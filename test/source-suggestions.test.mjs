import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { configureAbusePolicy } from "../.artifacts/convex/abuse-policy.mjs";
import {
  reviewSourceSuggestion,
  sourceSuggestionLimits,
  submitSourceSuggestion,
} from "../.artifacts/convex/source-suggestions.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/reading-room.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const adminSubjectId = "subject:admin";
const readerSubjectId = "subject:reader";
const otherReaderSubjectId = "subject:other";
const configuration = {
  maxAgentsPerOwner: 10,
  maxCommentsPerWindow: 10,
  commentWindowMs: 60_000,
  maxReportsPerWindow: 10,
  reportWindowMs: 60_000,
  maxSuggestionsPerWindow: 10,
  suggestionWindowMs: 60_000,
};
const admin = async () => ({
  subjectId: adminSubjectId,
  accountState: "active",
});
const reader = async () => ({
  subjectId: readerSubjectId,
  accountState: "active",
});
const otherReader = async () => ({
  subjectId: otherReaderSubjectId,
  accountState: "active",
});
const anonymous = async () => null;
const inactive = async () => ({
  subjectId: "subject:inactive",
  accountState: "inactive",
});

const setup = async (t, { withPolicy = true } = {}) => {
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: adminSubjectId,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
  if (withPolicy) {
    await t.mutation((ctx) =>
      configureAbusePolicy(ctx, admin, configuration, now),
    );
  }
};

const submit = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => submitSourceSuggestion(ctx, resolver, args, timestamp));
const review = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => reviewSourceSuggestion(ctx, resolver, args, timestamp));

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

const tableNames = JSON.parse(schema.export()).tables.map(
  (table) => table.tableName,
);
const snapshot = (t) =>
  t.run(async (ctx) => {
    const records = {};
    for (const tableName of tableNames) {
      records[tableName] = await ctx.db.query(tableName).take(1_000);
    }
    return records;
  });

const insertArticle = (t) =>
  t.run((ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/approved/article",
      sourceUrl: "https://example.com/approved/article",
      title: "An already imported article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );

const assertOnlySuggestionsChanged = (before, after, added = 1) => {
  for (const tableName of tableNames) {
    if (tableName === "sourceSuggestions") continue;
    assert.deepEqual(after[tableName], before[tableName], tableName);
  }
  assert.equal(after.sourceSuggestions.length, before.sourceSuggestions.length + added);
};

test("submits canonical, server-owned suggestions with private duplicate handling", async () => {
  const t = makeTest();
  await setup(t);
  const before = await snapshot(t);

  const created = await submit(t, reader, {
    submittedUrl: " https://example.com/suggested#fragment ",
    note: "  A useful small-web source.  ",
  });
  assert.equal(created.state, "created");
  assert.equal(created.status, "pending");

  const stored = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", created.suggestionId),
  );
  assert.equal(stored.submittedBy, readerSubjectId);
  assert.equal(stored.submittedUrl, "https://example.com/suggested");
  assert.equal(stored.note, "A useful small-web source.");
  assert.equal(stored.status, "pending");
  assert.equal(stored.createdAt, now);
  assert.equal("reviewedAt" in stored, false);
  assert.equal("reviewedBy" in stored, false);
  assert.equal("approvedArticleId" in stored, false);

  const duplicate = await submit(t, reader, {
    submittedUrl: "https://example.com/suggested",
    note: "A changed duplicate note is not a new submission.",
  });
  assert.deepEqual(duplicate, {
    suggestionId: created.suggestionId,
    state: "existing",
    status: "pending",
  });
  const unchanged = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", created.suggestionId),
  );
  assert.equal(unchanged.note, "A useful small-web source.");
  assert.equal(unchanged.createdAt, now);

  const concurrentDuplicates = await Promise.all([
    submit(t, reader, { submittedUrl: "https://example.com/suggested" }),
    submit(t, reader, { submittedUrl: "https://example.com/suggested" }),
  ]);
  assert.equal(concurrentDuplicates[0].suggestionId, created.suggestionId);
  assert.equal(concurrentDuplicates[1].suggestionId, created.suggestionId);

  const separate = await submit(t, otherReader, {
    submittedUrl: "https://example.com/suggested",
    note: "A private note from another reader.",
  });
  assert.equal(separate.state, "created");
  assert.notEqual(separate.suggestionId, created.suggestionId);
  assert.equal(JSON.stringify(separate).includes("A useful small-web source."), false);
  assert.equal(JSON.stringify(separate).includes(readerSubjectId), false);

  const after = await snapshot(t);
  assertOnlySuggestionsChanged(before, after, 2);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("fails closed for invalid input, denied identities, and missing abuse policy", async () => {
  const t = makeTest();
  await setup(t, { withPolicy: false });
  const before = await snapshot(t);

  await expectCode(
    submit(t, anonymous, { submittedUrl: 42 }),
    "unauthenticated",
  );
  await expectCode(
    submit(t, inactive, { submittedUrl: "https://example.com/source" }),
    "account_inactive",
  );

  const invalidCases = [
    [{ submittedUrl: "not-a-url" }, "url_invalid"],
    [{ submittedUrl: "javascript:alert(1)" }, "url_invalid"],
    [{ submittedUrl: "https://user:pass@example.com/source" }, "url_invalid"],
    [
      { submittedUrl: `https://example.com/${"x".repeat(2_048)}` },
      "url_invalid",
    ],
    [{ submittedUrl: "https://example.com/source", note: "" }, "note_invalid"],
    [{ submittedUrl: "https://example.com/source", note: "   " }, "note_invalid"],
    [
      {
        submittedUrl: "https://example.com/source",
        note: "x".repeat(sourceSuggestionLimits.MAX_NOTE_CHARS + 1),
      },
      "note_invalid",
    ],
    [
      { submittedUrl: "https://example.com/source", note: "bad\u0000note" },
      "note_invalid",
    ],
    [
      {
        submittedUrl: "https://example.com/source",
        submittedBy: "subject:forged",
        status: "approved",
        createdAt: 999,
      },
      "invalid_input",
    ],
  ];
  for (const [args, code] of invalidCases) {
    await expectCode(submit(t, reader, args), code);
  }

  await expectCode(
    submit(t, reader, { submittedUrl: "https://example.com/source" }),
    "abuse_policy_unconfigured",
  );
  assert.deepEqual(await snapshot(t), before);
});

test("reviews suggestions as an admin without importing or creating an article", async () => {
  const t = makeTest();
  await setup(t);
  const articleId = await insertArticle(t);
  const submitted = await submit(t, reader, {
    submittedUrl: "https://example.com/suggested",
    note: "Please consider this source.",
  });
  const beforeReview = await snapshot(t);

  await expectCode(
    review(t, reader, {
      suggestionId: submitted.suggestionId,
      decision: "approve",
    }),
    "denied",
  );
  await expectCode(
    review(t, anonymous, {
      suggestionId: submitted.suggestionId,
      decision: "approve",
    }),
    "unauthenticated",
  );
  await expectCode(
    review(t, admin, {
      suggestionId: submitted.suggestionId,
      decision: "invalid",
    }),
    "invalid_input",
  );
  await expectCode(
    review(t, admin, {
      suggestionId: submitted.suggestionId,
      decision: "reject",
      approvedArticleId: articleId,
    }),
    "invalid_input",
  );
  await expectCode(
    review(t, admin, {
      suggestionId: submitted.suggestionId,
      decision: "approve",
      approvedArticleId: "not-a-candidate-id",
    }),
    "article_not_available",
  );
  assert.deepEqual(await snapshot(t), beforeReview);

  const reviewed = await review(t, admin, {
    suggestionId: submitted.suggestionId,
    decision: "approve",
    reviewNote: "Imported separately; link the approved shelf row.",
    approvedArticleId: articleId,
  });
  assert.deepEqual(reviewed, {
    suggestionId: submitted.suggestionId,
    status: "approved",
    approvedArticleId: articleId,
  });
  assert.equal(JSON.stringify(reviewed).includes(readerSubjectId), false);
  assert.equal(JSON.stringify(reviewed).includes("Please consider"), false);

  const stored = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", submitted.suggestionId),
  );
  assert.equal(stored.status, "approved");
  assert.equal(stored.reviewedAt, now);
  assert.equal(stored.reviewedBy, adminSubjectId);
  assert.equal(stored.reviewNote, "Imported separately; link the approved shelf row.");
  assert.equal(stored.approvedArticleId, articleId);
  assert.equal(stored.submittedBy, readerSubjectId);
  assert.equal(stored.createdAt, now);

  const afterReview = await snapshot(t);
  assertOnlySuggestionsChanged(beforeReview, afterReview, 0);
  const article = await t.run((ctx) => ctx.db.get("candidateArticles", articleId));
  assert.equal(article.title, "An already imported article");
  assert.equal(article.importBatchId, undefined);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });

  await expectCode(
    review(t, admin, {
      suggestionId: submitted.suggestionId,
      decision: "reject",
    }),
    "suggestion_already_reviewed",
  );
  assert.deepEqual(await snapshot(t), afterReview);
});

test("keeps terminal suggestions closed and creates an explicit new submission", async () => {
  const t = makeTest();
  await setup(t);
  const first = await submit(t, reader, {
    submittedUrl: "https://example.com/suggested",
  });
  const rejected = await review(t, admin, {
    suggestionId: first.suggestionId,
    decision: "reject",
    reviewNote: "Not part of the curated shelf.",
  });
  assert.equal(rejected.status, "rejected");

  const oldRecord = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", first.suggestionId),
  );
  const resubmitted = await submit(t, reader, {
    submittedUrl: "https://example.com/suggested",
  });
  assert.equal(resubmitted.state, "created");
  assert.notEqual(resubmitted.suggestionId, first.suggestionId);
  assert.equal(resubmitted.status, "pending");

  const terminal = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", first.suggestionId),
  );
  const replacement = await t.run((ctx) =>
    ctx.db.get("sourceSuggestions", resubmitted.suggestionId),
  );
  assert.equal(terminal.status, "rejected");
  assert.equal(terminal.reviewedAt, now);
  assert.equal(replacement.status, "pending");
  assert.equal(replacement.reviewedAt, undefined);
  assert.deepEqual(oldRecord, terminal);
});

test("keeps the source-suggestion boundary server-only and inert", async () => {
  const source = await readFile(
    new URL("../convex/source-suggestions.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b/);
  assert.doesNotMatch(source, /ctx\.db\.insert\(\s*"candidateArticles"/);
  assert.doesNotMatch(source, /importChunk|claimImportBatch/);
  assert.match(source, /requireReader/);
  assert.match(source, /requireAdmin/);
  assert.match(source, /withAbusePolicy/);
});
