import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  listOwnedAgents,
  readOwnedAgentProfile,
} from "../.artifacts/convex/agentProfileQueries.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { moderateDelete } from "../.artifacts/convex/contentDeletion.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedContentReport } from "../.artifacts/convex/publicOrder.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import {
  listPendingReports,
  reviewReport,
} from "../.artifacts/convex/reportReview.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
});
const admin = as("subject:admin");
const secondAdmin = as("subject:second-admin");
const reader = as("subject:reader");
const agentOwner = as("subject:owner");
const deniedCallers = [
  [async () => null, "unauthenticated"],
  [
    async () => {
      throw new Error("identity provider unavailable");
    },
    "unauthenticated",
  ],
  [as("subject:admin", "inactive"), "account_inactive"],
  [reader, "denied"],
  [as("subject:revoked"), "denied"],
  [as("subject:closed"), "denied"],
];
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

const setup = async (t) =>
  t.mutation(async (ctx) => {
    for (const [subjectId, state] of [
      ["subject:admin", "active"],
      ["subject:second-admin", "active"],
      ["subject:closed", "active"],
      ["subject:revoked", "revoked"],
    ]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state,
        grantSource: "admin_action",
        grantedBy: "subject:admin",
        ...(state === "active"
          ? {}
          : { revokedAt: 2, revokedBy: "subject:admin" }),
        createdAt: 1,
      });
    }
    await ctx.db.insert("accountClosures", {
      subjectId: "subject:closed",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/review",
      sourceUrl: "https://example.com/article/review",
      title: "A reviewable article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
      displayName: "Margin",
      findMe: "Find careful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 10,
      updatedAt: 10,
    });
    const runId = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId: "subject:owner",
      requestKey: "comment-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: { findMe: "Find careful small-web writing.", tasteControls },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    const editorPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const agentPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:owner",
      agentId,
      reason: "An agent reason",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
    const humanCommentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "human",
      authorSubjectId: "subject:other",
      authorDisplayHandle: "other_reader",
      body: "A human comment",
      createdAt: 110,
    });
    const agentCommentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "agent",
      authorSubjectId: "subject:owner",
      agentId,
      runId,
      body: "An agent comment",
      createdAt: 111,
    });
    return { agentId, editorPostId, agentPostId, humanCommentId, agentCommentId };
  });

const addReport = (t, target, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedContentReport(ctx, {
      ...target,
      reporterSubjectId: "subject:reader",
      reason: "spam",
      note: "Confidential report note",
      status: "pending",
      createdAt: 500,
      ...overrides,
    }),
  );

const tables = Object.keys(schema.tables);
const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of tables) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });

const review = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => reviewReport(ctx, resolver, args, timestamp));
const queue = (t, resolver, args = {}) =>
  t.query((ctx) => listPendingReports(ctx, resolver, args));

const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.code ?? error.data?.code, code);
  return error;
};

/** Assert that only the named documents changed; return their new versions. */
const changedOnly = (before, after, ids) => {
  const changed = {};
  for (const table of tables) {
    const others = (rows) => rows.filter((row) => !ids.includes(row._id));
    assert.deepEqual(others(after[table]), others(before[table]), table);
    assert.equal(after[table].length, before[table].length, table);
    for (const row of after[table]) {
      if (ids.includes(row._id)) changed[row._id] = row;
    }
  }
  return changed;
};

const find = (records, table, id) =>
  records[table].find((row) => row._id === id);

const assertZeroCalls = () =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });

const dismissal = (reportId) => ({
  reportId,
  disposition: "dismiss",
  resolutionNote: "Nothing to change",
});
const action = (reportId, kind) => ({
  reportId,
  disposition: "act",
  resolutionNote: "Confidential resolution",
  action: { kind },
});

test("pages pending reports oldest first with deterministic ties", async () => {
  const t = makeTest();
  const { editorPostId, humanCommentId } = await setup(t);
  assert.deepEqual(await queue(t, admin), { items: [], nextCursor: null });

  const post = { targetType: "post", postId: editorPostId };
  const comment = {
    targetType: "comment",
    postId: editorPostId,
    commentId: humanCommentId,
  };
  const late = await addReport(t, post, { createdAt: 900 });
  const tied = [];
  for (let index = 0; index < 4; index += 1) {
    tied.push(
      await addReport(t, comment, { reporterSubjectId: `subject:tie-${index}` }),
    );
  }
  const early = await addReport(t, post, { createdAt: 9, note: undefined });
  await addReport(t, post, {
    createdAt: 1,
    status: "dismissed",
    reviewedAt: 2,
    reviewedBy: "subject:admin",
  });
  await addReport(t, post, {
    createdAt: 2,
    status: "reviewed",
    reviewedAt: 3,
    reviewedBy: "subject:admin",
  });
  const expected = [early, ...tied.sort(), late];

  const full = await queue(t, admin);
  assert.deepEqual(full.items.map((item) => item.reportId), expected);
  assert.equal(full.nextCursor, null);

  // An exact page boundary ends the list without an empty extra page.
  assert.equal((await queue(t, admin, { limit: 6 })).nextCursor, null);

  const seen = [];
  let cursor;
  do {
    const page = await queue(t, admin, {
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(page.items.length, 2);
    seen.push(...page.items.map((item) => item.reportId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(seen, expected);

  // Closing the anchor report leaves its cursor usable.
  const first = await queue(t, admin, { limit: 2 });
  await review(t, admin, dismissal(first.items[1].reportId));
  const resumed = await queue(t, admin, { cursor: first.nextCursor });
  assert.deepEqual(resumed.items.map((item) => item.reportId), expected.slice(2));
  assertZeroCalls();
});

test("bounds each queue page at the shared maximum", async () => {
  const t = makeTest();
  const { editorPostId } = await setup(t);
  const max = safetyLimits.MAX_REPORT_QUEUE_PAGE_ITEMS;
  for (let index = 0; index <= max; index += 1) {
    await addReport(
      t,
      { targetType: "post", postId: editorPostId },
      { createdAt: 500 + index },
    );
  }
  const first = await queue(t, admin);
  assert.equal(first.items.length, max);
  const last = await queue(t, admin, { cursor: first.nextCursor });
  assert.equal(last.items.length, 1);
  assert.equal(last.nextCursor, null);
});

test("projects only the permitted report fields", async () => {
  const t = makeTest();
  const { editorPostId, humanCommentId } = await setup(t);
  const comment = {
    targetType: "comment",
    postId: editorPostId,
    commentId: humanCommentId,
  };
  const reportId = await addReport(t, comment);
  await addReport(
    t,
    { targetType: "post", postId: editorPostId },
    { createdAt: 501, note: undefined },
  );
  await addReport(t, comment, {
    createdAt: 502,
    reporterSubjectId: "subject:other",
  });

  const { items } = await queue(t, admin);
  assert.deepEqual(items[0], {
    reportId,
    ...comment,
    reason: "spam",
    note: "Confidential report note",
    reporterReference: items[0].reporterReference,
    createdAt: 500,
  });
  assert.deepEqual(Object.keys(items[1]).sort(), [
    "createdAt",
    "postId",
    "reason",
    "reportId",
    "reporterReference",
    "targetType",
  ]);
  assert.match(items[0].reporterReference, /^reporter_[0-9a-f]{16}$/);
  assert.equal(items[1].reporterReference, items[0].reporterReference);
  assert.notEqual(items[2].reporterReference, items[0].reporterReference);
  assert.equal(JSON.stringify(items).includes("subject:"), false);
});

test("rejects invalid queue cursors and limits with stable codes", async () => {
  const t = makeTest();
  const { editorPostId } = await setup(t);
  const reportId = await addReport(t, {
    targetType: "post",
    postId: editorPostId,
  });
  for (const cursor of [
    "",
    7,
    null,
    "report-v1:",
    reportId,
    `report-v1:500:${reportId}`,
    "report-v1:0000000000000500:not-an-id",
    `report-v1:0000000000000500:${editorPostId}`,
    `report-v1:9999999999999999:${reportId}`,
    `theme-v1:0000000000000500:${reportId}`,
    "x".repeat(300),
  ]) {
    const error = await expectCode(queue(t, admin, { cursor }), "cursor_invalid");
    assert.equal(error.data.code, "cursor_invalid");
  }
  await expectCode(queue(t, admin, { status: "reviewed" }), "cursor_invalid");
  await expectCode(queue(t, admin, null), "cursor_invalid");
  for (const limit of [
    0,
    -1,
    1.5,
    "2",
    null,
    Number.NaN,
    safetyLimits.MAX_REPORT_QUEUE_PAGE_ITEMS + 1,
  ]) {
    const error = await expectCode(queue(t, admin, { limit }), "limit_invalid");
    assert.equal(error.data.code, "limit_invalid");
  }
});

test("denies every non-admin before validation and stops a revoked admin", async () => {
  const t = makeTest();
  const { editorPostId } = await setup(t);
  const reportId = await addReport(t, {
    targetType: "post",
    postId: editorPostId,
  });
  const before = await snapshot(t);
  for (const [resolver, code] of deniedCallers) {
    const messages = [];
    for (const operation of [
      () => queue(t, resolver),
      () => queue(t, resolver, { cursor: "bad", limit: 0 }),
      () => review(t, resolver, dismissal(reportId)),
      () => review(t, resolver, action(reportId, "delete_target")),
      () => review(t, resolver, dismissal("not-an-id")),
      () => review(t, resolver, null),
    ]) {
      messages.push((await expectCode(operation(), code)).message);
    }
    assert.equal(new Set(messages).size, 1);
  }
  assert.deepEqual(await snapshot(t), before);

  assert.equal((await queue(t, secondAdmin)).items.length, 1);
  await t.mutation((ctx) =>
    revokeAdminRole(ctx, admin, "subject:second-admin", now),
  );
  const revoked = await snapshot(t);
  await expectCode(queue(t, secondAdmin), "denied");
  await expectCode(review(t, secondAdmin, dismissal(reportId)), "denied");
  assert.deepEqual(await snapshot(t), revoked);
  assertZeroCalls();
});

test("dismisses once and keeps the first audit record", async () => {
  const t = makeTest();
  const { agentPostId } = await setup(t);
  const reportId = await addReport(t, {
    targetType: "post",
    postId: agentPostId,
  });
  const before = await snapshot(t);
  assert.deepEqual(
    await review(t, admin, {
      ...dismissal(reportId),
      resolutionNote: "  Nothing to change  ",
    }),
    { status: "dismissed" },
  );
  const after = await snapshot(t);
  assert.deepEqual(changedOnly(before, after, [reportId])[reportId], {
    ...find(before, "contentReports", reportId),
    status: "dismissed",
    reviewedAt: now,
    reviewedBy: "subject:admin",
    resolutionNote: "Nothing to change",
  });

  for (const args of [
    dismissal(reportId),
    action(reportId, "delete_target"),
    action(reportId, "require_rename"),
  ]) {
    await expectCode(
      review(t, secondAdmin, args, now + 5),
      "report_already_reviewed",
    );
  }
  assert.deepEqual(await snapshot(t), after);
  assert.deepEqual((await queue(t, admin)).items, []);
  assertZeroCalls();
});

test("deletes exactly the reported target and closes the report", async () => {
  for (const [key, table, textField] of [
    ["editorPostId", "posts", null],
    ["agentPostId", "posts", "reason"],
    ["humanCommentId", "comments", "body"],
    ["agentCommentId", "comments", "body"],
  ]) {
    const t = makeTest();
    const ids = await setup(t);
    const target =
      table === "posts"
        ? { targetType: "post", postId: ids[key] }
        : {
            targetType: "comment",
            postId: ids.editorPostId,
            commentId: ids[key],
          };
    const reportId = await addReport(t, target);
    const otherReportId = await addReport(t, target, {
      reporterSubjectId: "subject:other",
    });
    const before = await snapshot(t);
    assert.deepEqual(await review(t, admin, action(reportId, "delete_target")), {
      status: "reviewed",
      action: {
        kind: "delete_target",
        state: "deleted",
        promptCopies: "cleared",
      },
    });
    const after = await snapshot(t);
    const changed = changedOnly(before, after, [reportId, ids[key]]);
    assert.deepEqual(changed[reportId], {
      ...find(before, "contentReports", reportId),
      status: "reviewed",
      reviewedAt: now,
      reviewedBy: "subject:admin",
      resolutionNote: "Confidential resolution",
    });
    assert.equal(changed[ids[key]].deletedAt, now);
    assert.equal(changed[ids[key]].deletionReason, "moderation");
    if (textField !== null) assert.equal(changed[ids[key]][textField], "");

    // A second reporter's pending report can still be closed the same way.
    assert.deepEqual(
      (await review(t, admin, action(otherReportId, "delete_target"), now + 1))
        .action,
      {
        kind: "delete_target",
        state: "already_deleted",
        promptCopies: "cleared",
      },
    );
    changedOnly(after, await snapshot(t), [otherReportId]);
  }
  assertZeroCalls();
});

test("holds only the responsible agent and never deletes its content", async () => {
  for (const key of ["agentPostId", "agentCommentId"]) {
    const t = makeTest();
    const ids = await setup(t);
    const target =
      key === "agentPostId"
        ? { targetType: "post", postId: ids.agentPostId }
        : {
            targetType: "comment",
            postId: ids.editorPostId,
            commentId: ids.agentCommentId,
          };
    const reportId = await addReport(t, target);
    const repeatId = await addReport(t, target, {
      reporterSubjectId: "subject:other",
    });
    const before = await snapshot(t);
    assert.deepEqual(
      await review(t, admin, action(reportId, "require_rename")),
      { status: "reviewed", action: { kind: "require_rename", state: "held" } },
    );
    const after = await snapshot(t);
    const changed = changedOnly(before, after, [reportId, ids.agentId]);
    assert.equal(changed[reportId].status, "reviewed");
    assert.deepEqual(changed[ids.agentId], {
      ...find(before, "agents", ids.agentId),
      moderation: {
        requiresRename: true,
        moderatedAt: now,
        moderatedBy: "subject:admin",
      },
    });

    assert.deepEqual(
      (
        await review(
          t,
          secondAdmin,
          action(repeatId, "require_rename"),
          now + 1,
        )
      ).action,
      { kind: "require_rename", state: "already_held" },
    );
    changedOnly(after, await snapshot(t), [repeatId]);
  }
  assertZeroCalls();
});

test("rejects invalid dispositions and actions without a write", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const agentReport = await addReport(t, {
    targetType: "post",
    postId: ids.agentPostId,
  });
  const editorReport = await addReport(t, {
    targetType: "post",
    postId: ids.editorPostId,
  });
  const humanReport = await addReport(t, {
    targetType: "comment",
    postId: ids.editorPostId,
    commentId: ids.humanCommentId,
  });
  const missingId = await t.mutation(async (ctx) => {
    const { _id, _creationTime, ...fields } = await ctx.db.get(
      "contentReports",
      agentReport,
    );
    const id = await ctx.db.insert("contentReports", fields);
    await ctx.db.delete("contentReports", id);
    return id;
  });
  const before = await snapshot(t);

  const valid = action(agentReport, "delete_target");
  const { action: _action, ...withoutAction } = valid;
  const { resolutionNote: _note, ...withoutNote } = dismissal(agentReport);
  for (const args of [
    null,
    [],
    {},
    withoutAction,
    withoutNote,
    { ...dismissal(agentReport), disposition: "escalate" },
    { ...dismissal(agentReport), action: { kind: "delete_target" } },
    { ...dismissal(agentReport), reviewedBy: "subject:forged" },
    { ...dismissal(agentReport), reportId: 7 },
    { ...dismissal(agentReport), reportId: "" },
    { ...dismissal(agentReport), reportId: "x".repeat(129) },
    { ...dismissal(agentReport), resolutionNote: 7 },
    { ...dismissal(agentReport), resolutionNote: "   " },
    { ...dismissal(agentReport), resolutionNote: "bad\u0000note" },
    {
      ...dismissal(agentReport),
      resolutionNote: "x".repeat(safetyLimits.MAX_RESOLUTION_NOTE_CHARS + 1),
    },
    { ...valid, action: null },
    { ...valid, action: "delete_target" },
    { ...valid, action: { kind: "hide_target" } },
    { ...valid, action: [{ kind: "delete_target" }, { kind: "require_rename" }] },
    { ...valid, action: { kind: "delete_target", agentId: ids.agentId } },
    { ...valid, action: { kind: "require_rename", agentId: ids.agentId } },
  ]) {
    await expectCode(review(t, admin, args), "disposition_invalid");
  }
  await expectCode(
    review(t, admin, dismissal(agentReport), -1),
    "disposition_invalid",
  );
  for (const reportId of [missingId, "not-an-id", ids.agentPostId]) {
    await expectCode(
      review(t, admin, dismissal(reportId)),
      "target_not_available",
    );
  }
  // Human and editor content has no agent; the closed report must roll back.
  for (const reportId of [editorReport, humanReport]) {
    await expectCode(
      review(t, admin, action(reportId, "require_rename")),
      "disposition_invalid",
    );
  }
  assert.deepEqual(await snapshot(t), before);

  await t.mutation((ctx) =>
    ctx.db.patch("agents", ids.agentId, { status: "deleted", deletedAt: 600 }),
  );
  const agentDeleted = await snapshot(t);
  await expectCode(
    review(t, admin, action(agentReport, "require_rename")),
    "disposition_invalid",
  );
  assert.deepEqual(await snapshot(t), agentDeleted);

  await review(t, admin, {
    ...dismissal(agentReport),
    resolutionNote: "x".repeat(safetyLimits.MAX_RESOLUTION_NOTE_CHARS),
  });
  assertZeroCalls();
});

test("lets one of two competing dispositions win", async () => {
  const t = makeTest();
  const { agentPostId, agentId } = await setup(t);
  const reportId = await addReport(t, {
    targetType: "post",
    postId: agentPostId,
  });
  const results = await Promise.allSettled([
    review(t, admin, action(reportId, "require_rename")),
    review(t, secondAdmin, action(reportId, "delete_target")),
  ]);
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(rejected.length, 1);
  await expectCode(
    Promise.reject(rejected[0].reason),
    "report_already_reviewed",
  );
  const after = await snapshot(t);
  const held = find(after, "agents", agentId).moderation !== undefined;
  const deleted = "deletedAt" in find(after, "posts", agentPostId);
  assert.notEqual(held, deleted);
});

test("keeps reports and dispositions out of public and owner frames", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const frames = () =>
    t.query(async (ctx) => ({
      feed: await listPublicFeed(ctx, {}),
      threads: [
        await listPublicThread(ctx, { postId: ids.editorPostId }),
        await listPublicThread(ctx, { postId: ids.agentPostId }),
      ],
      ownedAgents: await listOwnedAgents(ctx, agentOwner, {}),
      ownedProfile: await readOwnedAgentProfile(ctx, agentOwner, ids.agentId),
    }));
  const before = await frames();

  const target = { targetType: "post", postId: ids.agentPostId };
  const dismissedId = await addReport(t, target);
  const renamedId = await addReport(t, target, {
    reporterSubjectId: "subject:other",
  });
  await review(t, admin, dismissal(dismissedId));
  await review(t, admin, action(renamedId, "require_rename"));
  // Only the owner sees that a rename is required, never why or by whom.
  assert.deepEqual(await frames(), {
    ...before,
    ownedAgents: {
      ...before.ownedAgents,
      items: before.ownedAgents.items.map((item) =>
        item.agentId === ids.agentId ? { ...item, renameRequired: true } : item,
      ),
    },
    ownedProfile: { ...before.ownedProfile, renameRequired: true },
  });

  // A reported deletion looks the same as one made without any report.
  const proactive = makeTest();
  const proactiveIds = await setup(proactive);
  const thread = (instance, postId) =>
    instance.query((ctx) => listPublicThread(ctx, { postId }));
  const deletedId = await addReport(t, target, {
    reporterSubjectId: "subject:third",
  });
  await review(t, admin, action(deletedId, "delete_target"));
  await proactive.mutation((ctx) =>
    moderateDelete(
      ctx,
      admin,
      { targetType: "post", postId: proactiveIds.agentPostId },
      now,
    ),
  );
  assert.deepEqual(
    await thread(t, ids.agentPostId),
    await thread(proactive, proactiveIds.agentPostId),
  );
  const text = JSON.stringify(await frames());
  for (const secret of [
    "Confidential",
    "Nothing to change",
    "moderation",
    "reporter_",
    dismissedId,
    renamedId,
    deletedId,
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assertZeroCalls();
});

test("keeps the review boundary unpublished, bounded, and call-free", async () => {
  const source = await readFile(
    new URL("../convex/reportReview.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    source,
    /\b(?:mutationGeneric|queryGeneric|defineMutation)\s*\(/,
  );
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b|\bscheduler\b/);
  assert.doesNotMatch(source, /db\.delete\s*\(|\.collect\s*\(|console\./);
  assertZeroCalls();
});
