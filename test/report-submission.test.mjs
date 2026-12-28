import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { configureAbusePolicy } from "../.artifacts/convex/abusePolicy.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import { submitReport } from "../.artifacts/convex/reports.mjs";
import { surfaceLimits } from "../.artifacts/convex/publicFeed.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const readerSubjectId = "subject:reader";
const otherSubjectId = "subject:other";
const configuration = {
  maxAgentsPerOwner: 10,
  maxCommentsPerWindow: 10,
  commentWindowMs: 60_000,
  maxReportsPerWindow: 10,
  reportWindowMs: 60_000,
  maxSuggestionsPerWindow: 10,
  suggestionWindowMs: 60_000,
};

const reader = async () => ({ subjectId: readerSubjectId, accountState: "active" });
const otherReader = async () => ({ subjectId: otherSubjectId, accountState: "active" });
const anonymous = async () => null;
const inactive = async () => ({ subjectId: "subject:inactive", accountState: "inactive" });
const resolverFailure = async () => {
  throw new Error("identity provider unavailable");
};
const admin = async () => ({ subjectId: "subject:admin", accountState: "active" });

const setup = async (
  t,
  { withPolicy = true, maxReportsPerWindow = 10 } = {},
) => {
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "subject:admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
  if (withPolicy) {
    await t.mutation((ctx) =>
      configureAbusePolicy(
        ctx,
        admin,
        { ...configuration, maxReportsPerWindow },
        now,
      ),
    );
  }
  return t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/report",
      sourceUrl: "https://example.com/article/report",
      title: "A reportable article",
      domain: "example.com",
      sourceName: "Synthetic Source",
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
      createdAt: 100,
      updatedAt: 100,
    });
    const commentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: readerSubjectId,
      authorDisplayHandle: "reader",
      body: "A reportable comment",
      createdAt: 101,
    });
    const otherArticleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "fedcba9876543210",
      canonicalUrl: "https://example.com/article/other",
      sourceUrl: "https://example.com/article/other",
      title: "Another reportable article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const otherPostId = await insertOrderedPost(ctx, {
      articleId: otherArticleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const otherCommentId = await insertOrderedComment(ctx, {
      postId: otherPostId,
      authorKind: "human",
      authorSubjectId: otherSubjectId,
      authorDisplayHandle: "other_reader",
      body: "Another reportable comment",
      createdAt: 101,
    });
    return { articleId, postId, commentId, otherPostId, otherCommentId };
  });
};

const submit = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => submitReport(ctx, resolver, args, timestamp));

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

const publicSurfaces = (t, postId) =>
  t.run(async (ctx) => ({
    feed: await listPublicFeed(ctx, {}),
    thread: await listPublicThread(ctx, { postId }),
  }));

const assertOnlyReportsChanged = (before, after, added = 1) => {
  for (const tableName of tableNames) {
    if (tableName === "contentReports") continue;
    assert.deepEqual(after[tableName], before[tableName], tableName);
  }
  assert.equal(after.contentReports.length, before.contentReports.length + added);
};

const assertZeroCalls = () => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
};

test("creates one private pending report without changing its public target", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  const before = await snapshot(t);
  const publicBefore = await publicSurfaces(t, postId);

  const result = await submit(t, reader, {
    targetType: "post",
    postId,
    reason: "spam",
    note: "  This note stays administrator-confidential.  ",
  });
  assert.equal(result.status, "pending");
  assert.ok(result.reportId);

  const stored = await t.run((ctx) => ctx.db.get("contentReports", result.reportId));
  assert.deepEqual(stored, {
    _id: result.reportId,
    _creationTime: stored._creationTime,
    orderKey: `${String(now).padStart(16, "0")}:${result.reportId}`,
    targetType: "post",
    postId,
    reporterSubjectId: readerSubjectId,
    reason: "spam",
    note: "This note stays administrator-confidential.",
    status: "pending",
    createdAt: now,
  });

  const after = await snapshot(t);
  assertOnlyReportsChanged(before, after);
  assert.deepEqual(await publicSurfaces(t, postId), publicBefore);
  const publicJson = JSON.stringify(publicBefore);
  assert.equal(publicJson.includes(result.reportId), false);
  assert.equal(publicJson.includes(readerSubjectId), false);
  assert.equal(publicJson.includes("administrator-confidential"), false);
  assert.equal(publicJson.includes("spam"), false);
  assertZeroCalls();
});

test("deduplicates one reporter's pending target but separates reporters", async () => {
  const t = makeTest();
  const { postId, otherPostId } = await setup(t);

  const first = await submit(t, reader, {
    targetType: "post",
    postId,
    reason: "spam",
    note: "Original note",
  });
  const replay = await submit(t, reader, {
    targetType: "post",
    postId,
    reason: "other",
    note: "Changed replay note",
  });
  assert.deepEqual(replay, first);

  const unchanged = await t.run((ctx) =>
    ctx.db.get("contentReports", first.reportId),
  );
  assert.equal(unchanged.reason, "spam");
  assert.equal(unchanged.note, "Original note");
  assert.equal(unchanged.createdAt, now);

  await t.mutation((ctx) =>
    ctx.db.patch("contentReports", first.reportId, {
      status: "dismissed",
      reviewedAt: now,
      reviewedBy: "subject:admin",
    }),
  );
  const afterDismissal = await submit(t, reader, {
    targetType: "post",
    postId,
    reason: "broken_link",
  });
  assert.notEqual(afterDismissal.reportId, first.reportId);
  assert.equal(afterDismissal.status, "pending");

  const separate = await submit(t, otherReader, {
    targetType: "post",
    postId,
    reason: "misattributed",
  });
  assert.notEqual(separate.reportId, first.reportId);
  assert.notEqual(separate.reportId, afterDismissal.reportId);

  const concurrent = await Promise.all([
    submit(t, reader, { targetType: "post", postId: otherPostId, reason: "spam" }),
    submit(t, reader, { targetType: "post", postId: otherPostId, reason: "spam" }),
  ]);
  assert.equal(concurrent[0].reportId, concurrent[1].reportId);

  const reports = await t.run((ctx) => ctx.db.query("contentReports").take(100));
  assert.equal(reports.length, 4);
  assert.equal(
    reports.filter((report) => report.status === "pending").length,
    3,
  );
  assertZeroCalls();
});

test("reports an active comment only through its own post relationship", async () => {
  const t = makeTest();
  const { postId, commentId, otherPostId, otherCommentId } = await setup(t);

  const result = await submit(t, reader, {
    targetType: "comment",
    postId,
    commentId,
    reason: "other",
    note: "A bounded comment report",
  });
  const stored = await t.run((ctx) => ctx.db.get("contentReports", result.reportId));
  assert.equal(stored.targetType, "comment");
  assert.equal(stored.postId, postId);
  assert.equal(stored.commentId, commentId);
  assert.equal(stored.reporterSubjectId, readerSubjectId);
  assert.equal(stored.status, "pending");

  await expectCode(
    submit(t, reader, {
      targetType: "comment",
      postId,
      commentId: otherCommentId,
      reason: "other",
    }),
    "target_not_available",
  );
  await expectCode(
    submit(t, reader, {
      targetType: "comment",
      postId: otherPostId,
      commentId,
      reason: "other",
    }),
    "target_not_available",
  );
  assertZeroCalls();
});

test("authorizes before validating and rejects closed or malformed inputs", async () => {
  const t = makeTest();
  const { postId, commentId } = await setup(t);
  const before = await snapshot(t);

  await expectCode(
    submit(t, anonymous, { targetType: "post", reason: 42 }),
    "unauthenticated",
  );
  await expectCode(
    submit(t, inactive, { targetType: "post", reason: "spam" }),
    "account_inactive",
  );
  await expectCode(
    submit(t, resolverFailure, { targetType: "post", reason: "spam" }),
    "unauthenticated",
  );

  const invalidCases = [
    null,
    {},
    { targetType: "post", reason: "spam" },
    { targetType: "unknown", postId, reason: "spam" },
    { targetType: "post", postId: 42, reason: "spam" },
    { targetType: "comment", postId, reason: "spam" },
    { targetType: "comment", postId, commentId: 42, reason: "spam" },
    { targetType: "post", postId, commentId, reason: "spam" },
    { targetType: "post", postId },
    { targetType: "post", postId, reason: "unknown" },
    { targetType: "post", postId, reason: "spam", note: 42 },
    { targetType: "post", postId, reason: "spam", note: "" },
    { targetType: "post", postId, reason: "spam", note: "   " },
    {
      targetType: "post",
      postId,
      reason: "spam",
      note: "x".repeat(surfaceLimits.MAX_REPORT_NOTE_CHARS + 1),
    },
    { targetType: "post", postId, reason: "spam", note: "bad\u0000note" },
    {
      targetType: "post",
      postId,
      reason: "spam",
      reporterSubjectId: "subject:forged",
      status: "reviewed",
      createdAt: 999,
    },
  ];
  for (const args of invalidCases) {
    await expectCode(submit(t, reader, args), "report_invalid");
  }

  await expectCode(
    submit(t, reader, { targetType: "post", postId: "not-a-post", reason: "spam" }),
    "target_not_available",
  );
  await expectCode(
    submit(t, reader, {
      targetType: "comment",
      postId,
      commentId: "not-a-comment",
      reason: "spam",
    }),
    "target_not_available",
  );
  assert.deepEqual(await snapshot(t), before);

  const closed = makeTest();
  const { postId: closedPostId } = await setup(closed);
  await closed.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: readerSubjectId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: now,
      updatedAt: now,
    }),
  );
  await expectCode(
    submit(closed, reader, {
      targetType: "post",
      postId: closedPostId,
      reason: "spam",
    }),
    "denied",
  );
  assertZeroCalls();
});

test("fails closed without the configured abuse policy and enforces its limit", async () => {
  const unconfigured = makeTest();
  const { postId } = await setup(unconfigured, { withPolicy: false });
  const before = await snapshot(unconfigured);
  await expectCode(
    submit(unconfigured, reader, {
      targetType: "post",
      postId,
      reason: "spam",
    }),
    "abuse_policy_unconfigured",
  );
  assert.deepEqual(await snapshot(unconfigured), before);

  const limited = makeTest();
  const { postId: limitedPostId, otherPostId } = await setup(limited, {
    maxReportsPerWindow: 1,
  });
  const first = await submit(limited, reader, {
    targetType: "post",
    postId: limitedPostId,
    reason: "spam",
  });
  const replay = await submit(limited, reader, {
    targetType: "post",
    postId: limitedPostId,
    reason: "other",
  });
  assert.deepEqual(replay, first);
  await expectCode(
    submit(limited, reader, {
      targetType: "post",
      postId: otherPostId,
      reason: "spam",
    }),
    "abuse_limit",
  );
  assertZeroCalls();
});

test("rejects reports for deleted posts and comments", async () => {
  const deletedPost = makeTest();
  const { postId } = await setup(deletedPost);
  await deletedPost.mutation((ctx) =>
    ctx.db.patch("posts", postId, {
      deletedAt: now,
      deletionReason: "moderation",
    }),
  );
  const beforePost = await snapshot(deletedPost);
  await expectCode(
    submit(deletedPost, reader, {
      targetType: "post",
      postId,
      reason: "spam",
    }),
    "target_not_available",
  );
  assert.deepEqual(await snapshot(deletedPost), beforePost);

  const deletedComment = makeTest();
  const { postId: commentPostId, commentId } = await setup(deletedComment);
  await deletedComment.mutation(async (ctx) => {
    const comment = await ctx.db.get("comments", commentId);
    const { authorDisplayHandle: _handle, ...withoutHandle } = comment;
    await ctx.db.replace("comments", commentId, {
      ...withoutHandle,
      body: "",
      deletedAt: now,
      deletionReason: "moderation",
    });
  });
  const beforeComment = await snapshot(deletedComment);
  await expectCode(
    submit(deletedComment, reader, {
      targetType: "comment",
      postId: commentPostId,
      commentId,
      reason: "spam",
    }),
    "target_not_available",
  );
  assert.deepEqual(await snapshot(deletedComment), beforeComment);
  assertZeroCalls();
});

test("keeps the reader-report boundary private, unpublished, and call-free", async () => {
  const source = await readFile(
    new URL("../convex/reports.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b/);
  assert.match(source, /requireReader/);
  assert.match(source, /withAbusePolicy/);
  assert.doesNotMatch(source, /admin/i);
  assertZeroCalls();
});
