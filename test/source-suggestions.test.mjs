import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { configureAbusePolicy } from "../.artifacts/convex/abusePolicy.mjs";
import {
  listMySourceSuggestions,
  reviewSourceSuggestion,
  sourceSuggestionLimits,
  submitSourceSuggestion,
  withdrawSourceSuggestion,
} from "../.artifacts/convex/sourceSuggestions.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/readingRoom.mjs";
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

const list = (t, resolver, args) =>
  t.query((ctx) => listMySourceSuggestions(ctx, resolver, args));
const withdraw = (t, resolver, args) =>
  t.mutation((ctx) => withdrawSourceSuggestion(ctx, resolver, args));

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

const source = (name) => `https://example.com/${name}`;
const noCalls = { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 };

test("lists only the reader's own suggestions, newest first, without review details", async () => {
  const t = makeTest();
  await setup(t);
  const articleId = await insertArticle(t);
  assert.deepEqual(await list(t, reader), { items: [], nextCursor: null });

  const first = await submit(t, reader, { submittedUrl: source("one"), note: "Mine." });
  const foreign = await submit(t, otherReader, {
    submittedUrl: source("theirs"),
    note: "Private to the other reader.",
  });
  // The last two share a timestamp, so only the id breaks the tie.
  const second = await submit(t, reader, { submittedUrl: source("two") }, now + 1);
  const third = await submit(t, reader, { submittedUrl: source("three") }, now + 1);
  await review(
    t,
    admin,
    {
      suggestionId: first.suggestionId,
      decision: "approve",
      reviewNote: "Admin-only note.",
      approvedArticleId: articleId,
    },
    now + 2,
  );
  const before = await snapshot(t);

  const { items, nextCursor } = await list(t, reader, {});
  assert.equal(nextCursor, null);
  assert.deepEqual(items.at(-1), {
    suggestionId: first.suggestionId,
    submittedUrl: source("one"),
    note: "Mine.",
    status: "approved",
    submittedAt: now,
    reviewedAt: now + 2,
  });
  assert.deepEqual(
    new Set(items.slice(0, 2).map((item) => item.suggestionId)),
    new Set([second.suggestionId, third.suggestionId]),
  );
  for (const item of items.slice(0, 2)) {
    assert.deepEqual(Object.keys(item).sort(), [
      "status",
      "submittedAt",
      "submittedUrl",
      "suggestionId",
    ]);
  }

  const paged = [];
  let cursor;
  do {
    const page = await list(t, reader, {
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(page.items.length, 1);
    paged.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(paged, items);

  const theirs = await list(t, otherReader, {});
  assert.deepEqual(
    theirs.items.map((item) => item.suggestionId),
    [foreign.suggestionId],
  );
  assert.doesNotMatch(JSON.stringify(theirs), /Mine|example\.com\/(?:one|two|three)/);
  // An admin's own history is not the review queue.
  assert.deepEqual(await list(t, admin, {}), { items: [], nextCursor: null });

  await expectCode(list(t, anonymous, { limit: 0 }), "unauthenticated");
  await expectCode(list(t, inactive, {}), "account_inactive");
  for (const limit of [0, -1, 1.5, "1", null, sourceSuggestionLimits.MAX_HISTORY_PAGE_ITEMS + 1]) {
    await expectCode(list(t, reader, { limit }), "limit_invalid");
  }
  const foreignCursor = await expectCode(
    list(t, reader, { cursor: foreign.suggestionId }),
    "cursor_invalid",
  );
  for (const bad of ["", "nonsense", 7, null, articleId, "x".repeat(5_000)]) {
    const error = await expectCode(list(t, reader, { cursor: bad }), "cursor_invalid");
    assert.equal(error.message, foreignCursor.message);
  }
  for (const args of [null, [], { submittedBy: otherReaderSubjectId }]) {
    await expectCode(list(t, reader, args), "invalid_input");
  }
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(getCounters(), noCalls);
});

test("withdraws one own pending suggestion and changes only its status", async () => {
  const t = makeTest();
  await setup(t);
  const mine = await submit(t, reader, { submittedUrl: source("one"), note: "Mine." });
  const kept = await submit(t, reader, { submittedUrl: source("two") });
  await submit(t, otherReader, { submittedUrl: source("one") });
  const before = await snapshot(t);

  assert.deepEqual(await withdraw(t, reader, { suggestionId: mine.suggestionId }), {
    state: "withdrawn",
  });
  const after = await snapshot(t);
  assert.deepEqual(after, {
    ...before,
    sourceSuggestions: before.sourceSuggestions.map((row) =>
      row._id === mine.suggestionId ? { ...row, status: "withdrawn" } : row,
    ),
  });

  assert.deepEqual(await withdraw(t, reader, { suggestionId: mine.suggestionId }), {
    state: "already_withdrawn",
  });
  await expectCode(
    review(t, admin, { suggestionId: mine.suggestionId, decision: "approve" }),
    "suggestion_already_reviewed",
  );
  assert.deepEqual(await snapshot(t), after);

  const { items } = await list(t, reader, {});
  assert.deepEqual(
    Object.fromEntries(items.map((item) => [item.suggestionId, item.status])),
    { [mine.suggestionId]: "withdrawn", [kept.suggestionId]: "pending" },
  );

  // A withdrawn suggestion stays closed; the same URL needs a new submission.
  const again = await submit(t, reader, { submittedUrl: source("one") });
  assert.equal(again.state, "created");
  assert.notEqual(again.suggestionId, mine.suggestionId);
  assert.deepEqual(getCounters(), noCalls);
});

test("refuses withdrawal of foreign, missing, reviewed, and invalid targets without a write", async () => {
  const t = makeTest();
  await setup(t);
  const articleId = await insertArticle(t);
  const foreign = await submit(t, otherReader, {
    submittedUrl: source("theirs"),
    note: "Private to the other reader.",
  });
  const reviewed = [];
  for (const decision of ["approve", "reject"]) {
    const { suggestionId } = await submit(t, reader, { submittedUrl: source(decision) });
    await review(t, admin, { suggestionId, decision });
    reviewed.push(suggestionId);
  }
  const missing = await t.run(async (ctx) => {
    const row = await ctx.db.get("sourceSuggestions", foreign.suggestionId);
    const { _id, _creationTime, ...document } = row;
    const id = await ctx.db.insert("sourceSuggestions", document);
    await ctx.db.delete("sourceSuggestions", id);
    return id;
  });
  const before = await snapshot(t);
  const target = { suggestionId: foreign.suggestionId };

  await expectCode(withdraw(t, anonymous, target), "unauthenticated");
  await expectCode(withdraw(t, inactive, target), "account_inactive");
  const denial = await expectCode(withdraw(t, reader, target), "denied");
  assert.doesNotMatch(denial.message, /theirs|Private|subject:/);
  // Administrators review suggestions; they cannot withdraw a reader's.
  await expectCode(withdraw(t, admin, target), "denied");
  for (const suggestionId of [missing, articleId, "", "nonsense", 7, null, "x".repeat(5_000)]) {
    const error = await expectCode(withdraw(t, reader, { suggestionId }), "denied");
    assert.equal(error.message, denial.message);
  }
  await expectCode(withdraw(t, reader, {}), "denied");
  for (const args of [
    undefined,
    null,
    [],
    { ...target, submittedBy: otherReaderSubjectId },
    { ...target, status: "withdrawn" },
  ]) {
    await expectCode(withdraw(t, reader, args), "invalid_input");
  }
  for (const suggestionId of reviewed) {
    await expectCode(withdraw(t, reader, { suggestionId }), "suggestion_already_reviewed");
  }
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(getCounters(), noCalls);
});

test("lets exactly one of a concurrent withdrawal and review win", async () => {
  for (const withdrawFirst of [true, false]) {
    const t = makeTest();
    await setup(t);
    const { suggestionId } = await submit(t, reader, { submittedUrl: source("race") });
    const operations = [
      () => withdraw(t, reader, { suggestionId }),
      () => review(t, admin, { suggestionId, decision: "approve" }),
    ];
    if (!withdrawFirst) operations.reverse();
    const results = await Promise.allSettled(operations.map((run) => run()));
    const failures = results.filter((result) => result.status === "rejected");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason.code, "suggestion_already_reviewed");
    const row = await t.run((ctx) => ctx.db.get("sourceSuggestions", suggestionId));
    assert.ok(row.status === "withdrawn" || row.status === "approved");
    assert.equal("reviewedBy" in row, row.status === "approved");
  }
});

test("keeps the source-suggestion boundary server-only and inert", async () => {
  const source = await readFile(
    new URL("../convex/sourceSuggestions.ts", import.meta.url),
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
