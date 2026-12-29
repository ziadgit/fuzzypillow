import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import * as moderationBrowser from "../.artifacts/convex/moderationBrowser.mjs";
import { insertOrderedContentReport } from "../.artifacts/convex/publicOrder.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { makePager } from "../lib/es6/src/Rescript/ReadingRoomDomain.res.mjs";
import {
  makeConvexModerationSource,
  maxDeletionCalls,
} from "../lib/es6/src/Rescript/ModerationSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "moderationBrowser.js": async () => moderationBrowser,
};
const makeTest = () => convexTest(schema, modules);

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecond";
const revokedAdmin = "user_01recordedrevoked";
const closedAdmin = "user_01recordedclosed";
const reader = "user_01recordedreader";
const owner = "user_01recordedowner";

const mutations = [
  "reviewReport",
  "deleteOwnComment",
  "deleteOwnPost",
  "moderateDelete",
  "requireRename",
];
const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const call = (caller, name, args = {}) => {
  const reference = makeFunctionReference(`moderationBrowser:${name}`);
  return mutations.includes(name)
    ? caller.mutation(reference, args)
    : caller.query(reference, args);
};

const setup = (t) =>
  t.mutation(async (ctx) => {
    for (const subjectId of [admin, secondAdmin, revokedAdmin, closedAdmin]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: subjectId === revokedAdmin ? "revoked" : "active",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(subjectId === revokedAdmin
          ? { revokedAt: 2, revokedBy: admin }
          : {}),
        createdAt: 1,
      });
    }
    await ctx.db.insert("accountClosures", {
      subjectId: closedAdmin,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/moderation",
      sourceUrl: "https://example.com/article/moderation",
      title: "A moderated article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const tasteControls = {
      schemaVersion: 1,
      topics: ["small-web"],
      avoidTopics: [],
      tone: "warm",
      shareAppetite: "sparse",
      noteLength: "oneLine",
    };
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Margin",
      findMe: "Find careful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 10,
      updatedAt: 10,
    });
    const editorPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const agentPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "An agent reason",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
    await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId: owner,
      requestKey: "creating-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      postId: agentPostId,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: { findMe: "Find careful small-web writing.", tasteControls },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    const commentIds = [];
    for (let index = 0; index < 3; index += 1) {
      commentIds.push(
        await insertOrderedComment(ctx, {
          postId: editorPostId,
          authorKind: "human",
          authorSubjectId: reader,
          authorDisplayHandle: "bounded_reader",
          body: `Human comment ${index}`,
          createdAt: 110 + index,
        }),
      );
    }
    const reportIds = [];
    for (const [index, target] of [
      { targetType: "post", postId: agentPostId },
      ...commentIds.map((commentId) => ({
        targetType: "comment",
        postId: editorPostId,
        commentId,
      })),
    ].entries()) {
      reportIds.push(
        await insertOrderedContentReport(ctx, {
          ...target,
          reporterSubjectId: owner,
          reason: "spam",
          note: "Confidential report note",
          status: "pending",
          createdAt: 500 + index,
        }),
      );
    }
    return { agentId, editorPostId, agentPostId, commentIds, reportIds };
  });

const tables = Object.keys(schema.tables);
const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of tables) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });

const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.data?.code, code, String(error));
  assert.equal(typeof error.data.message, "string");
  return error.data;
};

const dismissal = (reportId) => ({
  reportId,
  disposition: "dismiss",
  resolutionNote: "Nothing to change",
});
const act = (reportId, kind) => ({
  reportId,
  disposition: "act",
  resolutionNote: "Handled",
  action: { kind },
});

let originalFetch;
let originalClientId;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in moderation tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("publishes only the closed moderation surface", () => {
  assert.deepEqual(
    Object.keys(moderationBrowser).sort(),
    [
      "moderatedUnfinishedErasures",
      "ownContent",
      "ownUnfinishedErasures",
      "reportQueue",
      ...mutations,
    ].sort(),
  );
  const fields = {
    moderatedUnfinishedErasures: [],
    ownContent: ["commentIds", "postId"],
    ownUnfinishedErasures: [],
    reportQueue: ["cursor", "limit"],
    reviewReport: ["action", "disposition", "reportId", "resolutionNote"],
    deleteOwnComment: ["commentId"],
    deleteOwnPost: ["postId"],
    moderateDelete: ["commentId", "postId", "targetType"],
    requireRename: ["commentId", "note", "postId", "targetType"],
  };
  for (const [name, expected] of Object.entries(fields)) {
    const registered = moderationBrowser[name];
    assert.equal(registered.isPublic, true, name);
    assert.equal(
      mutations.includes(name) ? registered.isMutation : registered.isQuery,
      true,
      name,
    );
    const args = JSON.parse(registered.exportArgs());
    assert.equal(args.type, "object", name);
    assert.deepEqual(Object.keys(args.value).sort(), expected, name);
    assert.notEqual(JSON.parse(registered.exportReturns()), null, name);
  }
});

test("authorizes each WorkOS principal before validating or writing", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const before = await snapshot(t);
  const reportId = ids.reportIds[0];
  const adminCalls = [
    ["reportQueue", {}],
    ["reportQueue", { cursor: 7, limit: 0 }],
    ["reviewReport", dismissal(reportId)],
    ["reviewReport", { reportId: 7, disposition: 7, resolutionNote: 7 }],
    ["moderateDelete", { targetType: "post", postId: ids.agentPostId }],
    ["moderateDelete", { targetType: 7, postId: 7 }],
    ["requireRename", { targetType: "post", postId: ids.agentPostId }],
    ["requireRename", { targetType: 7, postId: 7, note: 7 }],
  ];
  const ownCalls = [
    ["deleteOwnComment", { commentId: ids.commentIds[0] }],
    ["deleteOwnPost", { postId: ids.agentPostId }],
  ];
  const signedOut = [
    as(t, null),
    as(t, admin, "https://example.com/"),
    as(t, admin, "https://api.workos.com/user_management/client_other"),
    as(t, "not-a-workos-user"),
  ];
  for (const caller of signedOut) {
    for (const [name, args] of [...adminCalls, ...ownCalls]) {
      await expectCode(call(caller, name, args), "unauthenticated");
    }
  }
  for (const subject of [reader, owner, revokedAdmin, closedAdmin]) {
    for (const [name, args] of adminCalls) {
      await expectCode(call(as(t, subject), name, args), "denied");
    }
  }
  for (const [name, args] of ownCalls) {
    await expectCode(call(as(t, closedAdmin), name, args), "denied");
  }

  // Missing and cross-owner targets are indistinguishable, even to an admin.
  for (const [subject, name, field, targets] of [
    [owner, "deleteOwnComment", "commentId", [ids.commentIds[0], "missing"]],
    [admin, "deleteOwnComment", "commentId", [ids.commentIds[0], "missing"]],
    [reader, "deleteOwnPost", "postId", [ids.agentPostId, "missing"]],
    [admin, "deleteOwnPost", "postId", [ids.agentPostId, "missing"]],
  ]) {
    const denials = [];
    for (const target of targets) {
      denials.push(
        await expectCode(call(as(t, subject), name, { [field]: target }), "denied"),
      );
    }
    assert.deepEqual(denials[0], denials[1]);
  }

  // Forged server-owned fields never reach a handler.
  for (const [name, args] of [
    ["reviewReport", { ...dismissal(reportId), reviewedBy: admin }],
    ["moderateDelete", { ...adminCalls[4][1], deletionReason: "source_removal" }],
    ["deleteOwnComment", { ...ownCalls[0][1], subjectId: reader }],
    ["requireRename", { ...adminCalls[4][1], agentId: ids.agentId }],
    ["requireRename", { ...adminCalls[4][1], moderatedBy: admin }],
  ]) {
    await assert.rejects(call(as(t, admin), name, args));
  }
  assert.deepEqual(await snapshot(t), before);
});

test("returns closed frames and results through the published validators", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const asAdmin = as(t, admin);
  const page = await call(asAdmin, "reportQueue", { limit: 2 });
  assert.deepEqual(
    page.items.map((item) => item.reportId),
    ids.reportIds.slice(0, 2),
  );
  assert.deepEqual(Object.keys(page.items[1]).sort(), [
    "commentId",
    "createdAt",
    "note",
    "postId",
    "reason",
    "reportId",
    "reporterReference",
    "targetType",
  ]);
  assert.equal(JSON.stringify(page).includes("user_"), false);
  const rest = await call(asAdmin, "reportQueue", { cursor: page.nextCursor });
  assert.deepEqual(
    rest.items.map((item) => item.reportId),
    ids.reportIds.slice(2),
  );
  assert.equal(rest.nextCursor, null);

  assert.deepEqual(
    await call(asAdmin, "reviewReport", act(ids.reportIds[0], "require_rename")),
    { status: "reviewed", action: { kind: "require_rename", state: "held" } },
  );
  assert.deepEqual(
    await call(asAdmin, "reviewReport", act(ids.reportIds[1], "delete_target")),
    {
      status: "reviewed",
      action: {
        kind: "delete_target",
        state: "deleted",
        promptCopies: "cleared",
      },
    },
  );
  assert.deepEqual(
    await call(asAdmin, "reviewReport", dismissal(ids.reportIds[2])),
    { status: "dismissed" },
  );

  const deleted = { state: "deleted", promptCopies: "cleared" };
  const repeated = { state: "already_deleted", promptCopies: "cleared" };
  for (const [subject, name, args] of [
    [reader, "deleteOwnComment", { commentId: ids.commentIds[1] }],
    [owner, "deleteOwnPost", { postId: ids.agentPostId }],
    [
      admin,
      "moderateDelete",
      {
        targetType: "comment",
        postId: ids.editorPostId,
        commentId: ids.commentIds[2],
      },
    ],
    [admin, "deleteOwnPost", { postId: ids.editorPostId }],
  ]) {
    assert.deepEqual(await call(as(t, subject), name, args), deleted, name);
    assert.deepEqual(await call(as(t, subject), name, args), repeated, name);
  }
  const { comments, posts } = await snapshot(t);
  assert.ok(comments.every((comment) => comment.body === ""));
  assert.deepEqual(
    posts.map((post) => post.deletionReason),
    ["author_request", "author_request"],
  );
});

test("keeps validation and lifecycle codes across the transport", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const asAdmin = as(t, admin);
  await call(asAdmin, "reviewReport", dismissal(ids.reportIds[0]));
  const before = await snapshot(t);
  for (const [name, args, code] of [
    ["reportQueue", { cursor: "bad" }, "cursor_invalid"],
    ["reportQueue", { limit: 51 }, "limit_invalid"],
    ["reviewReport", dismissal(ids.reportIds[0]), "report_already_reviewed"],
    ["reviewReport", dismissal("missing"), "target_not_available"],
    ["reviewReport", act(ids.reportIds[1], "hide"), "disposition_invalid"],
    ["reviewReport", act(ids.reportIds[1], "require_rename"), "disposition_invalid"],
    ["moderateDelete", { targetType: "agent", postId: "x" }, "deletion_invalid"],
    ["moderateDelete", { targetType: "post", postId: "x" }, "target_not_available"],
    ["deleteOwnComment", { commentId: 7 }, "deletion_invalid"],
  ]) {
    await expectCode(call(asAdmin, name, args), code);
  }
  assert.deepEqual(await snapshot(t), before);
});

/** A browser session double; the real session owns tokens, not this status. */
const makeSession = (initial = "SignedIn") => {
  let status = initial;
  const listeners = new Set();
  return {
    subscribeAuth: (notify) => {
      listeners.add(notify);
      notify(status);
      return () => listeners.delete(notify);
    },
    set: (next) => {
      status = next;
      for (const notify of [...listeners]) notify(status);
    },
    listenerCount: () => listeners.size,
  };
};

/** A client whose live queries rerun the published functions on `sync`. */
const makeLiveClient = (caller) => {
  const live = new Set();
  let connected = true;
  return {
    live,
    setConnected: (value) => {
      connected = value;
    },
    onUpdate(reference, args, onValue, onError) {
      const subscription = { reference, args, onValue, onError };
      live.add(subscription);
      return () => live.delete(subscription);
    },
    mutation: (reference, args) => caller.mutation(reference, args),
    sync: async () => {
      for (let pass = 0; connected && pass < 4; pass += 1) {
        for (const subscription of [...live]) {
          let deliver;
          try {
            const { cursor } = subscription.args;
            const page = await caller.query(
              subscription.reference,
              cursor === undefined ? {} : { cursor },
            );
            deliver = () => subscription.onValue(page);
          } catch (error) {
            deliver = () => subscription.onError(error);
          }
          if (live.has(subscription)) deliver();
        }
      }
    },
  };
};

const observe = (t, subject) => {
  const client = makeLiveClient(as(t, subject));
  const session = makeSession();
  const source = makeConvexModerationSource(client, session.subscribeAuth);
  const pager = makePager(
    (cursor, onPage, onError) =>
      source.subscribeReportQueue(cursor, onPage, (failure) =>
        onError(failure.code),
      ),
    (item) => item.reportId,
    undefined,
    () => {},
  );
  pager.start();
  return {
    client,
    session,
    source,
    pager,
    ids: () => pager.items().map((item) => item.reportId),
  };
};

test("converges two admins after dispositions, deletion, reconnect, and revocation", async () => {
  const t = makeTest();
  const ids = await setup(t);
  // One more than a full page, so both observers hold overlapping live pages.
  const extraIds = await t.mutation(async (ctx) => {
    const inserted = [];
    for (let index = 0; index < 47; index += 1) {
      inserted.push(
        await insertOrderedContentReport(ctx, {
          targetType: "post",
          postId: ids.editorPostId,
          reporterSubjectId: `user_01reporter${index}`,
          reason: "other",
          status: "pending",
          createdAt: 600 + index,
        }),
      );
    }
    return inserted;
  });
  let expected = [...ids.reportIds, ...extraIds];
  const first = observe(t, admin);
  const second = observe(t, secondAdmin);
  const sync = async () => {
    await first.client.sync();
    await second.client.sync();
  };
  await sync();
  for (const { pager } of [first, second]) {
    assert.equal(pager.items().length, 50);
    pager.loadMore();
  }
  await sync();
  assert.deepEqual(first.ids(), expected);
  assert.deepEqual(second.ids(), expected);

  second.client.setConnected(false);
  const row = (observer, reportId) =>
    observer.pager.items().find((item) => item.reportId === reportId);
  const staleRow = row(second, ids.reportIds[1]);
  const reviewed = await first.source.reviewReport(
    row(first, ids.reportIds[1]),
    "DeleteTarget",
    "Handled",
  );
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.value.action.state, "deleted");
  expected = expected.filter((id) => id !== ids.reportIds[1]);
  await sync();
  assert.deepEqual(first.ids(), expected);
  assert.equal(second.ids().includes(ids.reportIds[1]), true);

  // The disconnected admin acts on a stale row and gets the typed outcome.
  const stale = await second.source.reviewReport(
    staleRow,
    "Dismiss",
    "Too late",
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.failure.code, "report_already_reviewed");
  second.client.setConnected(true);
  await sync();
  assert.deepEqual(second.ids(), expected);

  // A proactive deletion leaves the pending report for an explicit decision.
  const target = {
    TAG: "Comment",
    postId: ids.editorPostId,
    commentId: ids.commentIds[1],
  };
  assert.equal((await second.source.moderateDelete(target)).value.state, "deleted");
  assert.equal(
    (await first.source.moderateDelete(target)).value.state,
    "already_deleted",
  );
  await second.source.reviewReport(
    row(second, ids.reportIds[2]),
    "Dismiss",
    "Already gone",
  );
  expected = expected.filter((id) => id !== ids.reportIds[2]);
  await sync();
  assert.deepEqual(first.ids(), expected);
  assert.deepEqual(second.ids(), expected);

  await t.mutation((ctx) =>
    revokeAdminRole(
      ctx,
      async () => ({ subjectId: admin, accountState: "active" }),
      secondAdmin,
      1_000,
    ),
  );
  await sync();
  assert.deepEqual(second.ids(), []);
  assert.equal(second.pager.failureCode(), "denied");
  assert.deepEqual(first.ids(), expected);
  first.pager.destroy();
  second.pager.destroy();
  assert.equal(first.client.live.size + second.client.live.size, 0);
  assert.equal(first.session.listenerCount(), 0);
});

test("clears private rows on sign-out and ignores late frames", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const { client, session, pager, ids: visible } = observe(t, admin);
  await client.sync();
  assert.deepEqual(visible(), ids.reportIds);
  const [stopped] = client.live;
  const latePage = await call(as(t, admin), "reportQueue");

  for (const status of ["SignedOut", "Working", "Error"]) {
    session.set(status);
    assert.equal(client.live.size, 0, status);
    assert.deepEqual(visible(), [], status);
    assert.equal(pager.failureCode(), "unauthenticated", status);
    stopped.onValue(latePage);
    stopped.onError({ data: { code: "limit_invalid" } });
    assert.deepEqual(visible(), [], status);
    assert.equal(pager.failureCode(), "unauthenticated", status);

    session.set("SignedIn");
    session.set("SignedIn");
    assert.equal(client.live.size, 1, status);
    stopped.onValue(latePage);
    assert.deepEqual(visible(), [], status);
    await client.sync();
    assert.deepEqual(visible(), ids.reportIds, status);
    assert.equal(pager.hasFailed(), false, status);
  }
  pager.destroy();

  const signedOutClient = makeLiveClient(as(t, null));
  const signedOut = makeSession("SignedOut");
  const failures = [];
  const stop = makeConvexModerationSource(
    signedOutClient,
    signedOut.subscribeAuth,
  ).subscribeReportQueue(
    undefined,
    (page) => assert.deepEqual(page.items, []),
    (failure) => failures.push(failure.code),
  );
  assert.equal(signedOutClient.live.size, 0);
  assert.deepEqual(failures, ["unauthenticated"]);
  stop();
  signedOut.set("SignedIn");
  assert.equal(signedOutClient.live.size, 0);
});

const postReport = { reportId: "r1", targetType: "post", postId: "p1" };
const commentReport = {
  reportId: "r2",
  targetType: "comment",
  postId: "p1",
  commentId: "c1",
};

/** A source over scripted answers; the last answer repeats. */
const scripted = (answers, session = makeSession()) => {
  const calls = [];
  const source = makeConvexModerationSource(
    {
      mutation: async (reference, args) => {
        const answer = answers[Math.min(calls.length, answers.length - 1)];
        calls.push([getFunctionName(reference).split(":")[1], args]);
        const value = typeof answer === "function" ? await answer() : answer;
        if (value instanceof Error || value.data) throw value;
        return value;
      },
    },
    session.subscribeAuth,
  );
  return { calls, session, source };
};
const pending = { state: "deleted", promptCopies: "pending" };
const stillPending = { state: "already_deleted", promptCopies: "pending" };
const cleared = { state: "already_deleted", promptCopies: "cleared" };
const closedPending = {
  status: "reviewed",
  action: { kind: "delete_target", ...pending },
};
const deletions = [
  ["deleteOwnComment", "c1", { commentId: "c1" }],
  ["deleteOwnPost", "p1", { postId: "p1" }],
  [
    "moderateDelete",
    { TAG: "Post", _0: "p1" },
    { targetType: "post", postId: "p1" },
  ],
];

test("repeats the same deletion until its copies are cleared", async () => {
  for (const [name, target, args] of deletions) {
    const { calls, session, source } = scripted([pending, stillPending, cleared]);
    assert.deepEqual(await source[name](target), {
      ok: true,
      value: { state: "deleted", promptCopies: "cleared" },
    });
    assert.deepEqual(calls, [[name, args], [name, args], [name, args]]);
    assert.equal(session.listenerCount(), 0);
  }
});

test("reports an exhausted or interrupted deletion as unfinished, and resumes it", async () => {
  for (const [name, target] of deletions) {
    const unfinished = { ok: true, value: pending };

    const exhausted = scripted([pending, stillPending]);
    assert.deepEqual(await exhausted.source[name](target), unfinished);
    assert.equal(exhausted.calls.length, maxDeletionCalls);

    for (const error of [new Error("offline"), { data: { code: "denied" } }]) {
      const failing = scripted([pending, error, cleared]);
      assert.deepEqual(await failing.source[name](target), unfinished);
      assert.equal(failing.calls.length, 2, "a failure is not retried by itself");
      assert.deepEqual(await failing.source[name](target), {
        ok: true,
        value: cleared,
      });
    }

    const session = makeSession();
    const interrupted = scripted(
      [
        () => {
          session.set("SignedOut");
          session.set("SignedIn");
          return pending;
        },
        cleared,
      ],
      session,
    );
    assert.deepEqual(await interrupted.source[name](target), unfinished);
    assert.equal(interrupted.calls.length, 1, "a later session deletes nothing");
    assert.equal(session.listenerCount(), 0);
  }
});

test("closes a report once and clears the rest through proactive deletion", async () => {
  for (const [report, target] of [
    [postReport, { targetType: "post", postId: "p1" }],
    [commentReport, { targetType: "comment", postId: "p1", commentId: "c1" }],
  ]) {
    const { calls, source } = scripted([closedPending, stillPending, cleared]);
    const { value } = await source.reviewReport(report, "DeleteTarget", "Handled");
    assert.deepEqual(value, {
      status: "reviewed",
      action: { kind: "delete_target", state: "deleted", promptCopies: "cleared" },
    });
    assert.deepEqual(calls, [
      ["reviewReport", act(report.reportId, "delete_target")],
      ["moderateDelete", target],
      ["moderateDelete", target],
    ]);
  }

  const exhausted = scripted([closedPending, stillPending]);
  const bounded = await exhausted.source.reviewReport(
    postReport,
    "DeleteTarget",
    "Handled",
  );
  assert.deepEqual(bounded, { ok: true, value: closedPending });
  assert.equal(exhausted.calls.length, maxDeletionCalls);

  // A malformed comment report must never fall back to deleting its post.
  const { commentId: _commentId, ...unnamed } = commentReport;
  const malformed = scripted([closedPending, cleared]);
  await malformed.source.reviewReport(unnamed, "DeleteTarget", "Handled");
  assert.equal(malformed.calls.length, 1);
});

/** Give one target three pages of copies; only the last one holds its text. */
const addCopies = (t, ids, { postId, commentId }) =>
  t.mutation(async (ctx) => {
    const base = {
      orderKey: "",
      agentId: ids.agentId,
      ownerSubjectId: owner,
      candidateArticleIds: [],
      modelCallCount: 1,
      actionCount: 0,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: {
          findMe: "Find careful small-web writing.",
          tasteControls: (await ctx.db.get("agents", ids.agentId)).tasteControls,
        },
      },
      createdAt: 200,
      updatedAt: 200,
    };
    const emptyRunId = await ctx.db.insert("agentRuns", {
      ...base,
      requestKey: `empty:${commentId ?? postId}`,
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "passed",
    });
    const heldRunId = await ctx.db.insert("agentRuns", {
      ...base,
      requestKey: `held:${commentId ?? postId}`,
      trigger: "scheduled",
      wakeKind: "scheduled_mixed",
      state: "passed",
      conversationPayload: {
        promptVersion: "fuzzypillow-wake-mixed-v1",
        threadsLead: false,
        threads: [
          {
            threadRef: "thread:copied",
            postId,
            post: {
              title: commentId === undefined ? "Copied text" : "Kept title",
              domain: "example.com",
              sourceName: "Synthetic Source",
            },
            recentComments:
              commentId === undefined
                ? []
                : [
                    {
                      copyId: "copy:held",
                      sourceCommentId: commentId,
                      authorKind: "human",
                      displayName: "bounded_reader",
                      body: "Copied text",
                    },
                  ],
          },
        ],
      },
      conversationCommentSourceIds: commentId === undefined ? [] : [commentId],
    });
    const count = 2 * safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN + 1;
    for (let index = 0; index < count; index += 1) {
      const runId = index === count - 1 ? heldRunId : emptyRunId;
      if (commentId === undefined) {
        await ctx.db.insert("agentRunConversationPosts", {
          runId,
          postId,
          createdAt: index,
        });
      } else {
        await ctx.db.insert("agentRunConversationSources", {
          runId,
          sourceCommentId: commentId,
          copyId: `copy:${index}`,
          createdAt: index,
        });
      }
    }
  });

test("erases every stored page through the published functions", async () => {
  for (const [subject, targetOf, erase, names] of [
    [
      reader,
      (ids) => ({ postId: ids.editorPostId, commentId: ids.commentIds[1] }),
      (source, target) => source.deleteOwnComment(target.commentId),
      ["deleteOwnComment", "deleteOwnComment", "deleteOwnComment"],
    ],
    [
      owner,
      (ids) => ({ postId: ids.agentPostId }),
      (source, target) => source.deleteOwnPost(target.postId),
      ["deleteOwnPost", "deleteOwnPost", "deleteOwnPost"],
    ],
    [
      admin,
      (ids) => ({ postId: ids.editorPostId, commentId: ids.commentIds[0] }),
      (source, target) => source.moderateDelete({ TAG: "Comment", ...target }),
      ["moderateDelete", "moderateDelete", "moderateDelete"],
    ],
    [
      admin,
      (ids) => ({ postId: ids.agentPostId }),
      (source, target, ids) =>
        source.reviewReport(
          { reportId: ids.reportIds[0], targetType: "post", ...target },
          "DeleteTarget",
          "Handled",
        ),
      ["reviewReport", "moderateDelete", "moderateDelete"],
    ],
  ]) {
    const t = makeTest();
    const ids = await setup(t);
    const target = targetOf(ids);
    await addCopies(t, ids, target);
    const caller = as(t, subject);
    const calls = [];
    const source = makeConvexModerationSource(
      {
        mutation: (reference, args) => {
          calls.push(getFunctionName(reference).split(":")[1]);
          return caller.mutation(reference, args);
        },
      },
      makeSession().subscribeAuth,
    );
    const { ok, value } = await erase(source, target, ids);
    assert.equal(ok, true);
    const deletion = value.action ?? value;
    assert.equal(deletion.state, "deleted");
    assert.equal(deletion.promptCopies, "cleared");
    assert.deepEqual(calls, names);

    const stored = await snapshot(t);
    assert.equal(stored.agentRunConversationSources.length, 0);
    assert.equal(stored.agentRunConversationPosts.length, 0);
    assert.doesNotMatch(JSON.stringify(stored.agentRuns), /Copied text/);
    assert.equal(stored._scheduled_functions, undefined);
    const [report] = stored.contentReports;
    assert.equal(report.status, names[0] === "reviewReport" ? "reviewed" : "pending");
  }
});

test("sends closed requests and maps every typed failure", async () => {
  const calls = [];
  let outcome = async () => ({ state: "deleted", promptCopies: "cleared" });
  const source = makeConvexModerationSource(
    {
      mutation(reference, args) {
        calls.push([getFunctionName(reference), args]);
        return outcome();
      },
    },
    makeSession().subscribeAuth,
  );
  const result = await source.deleteOwnComment("c1");
  assert.deepEqual(result, {
    ok: true,
    value: { state: "deleted", promptCopies: "cleared" },
  });
  await source.deleteOwnPost("p1");
  await source.moderateDelete({ TAG: "Post", _0: "p1" });
  await source.moderateDelete({ TAG: "Comment", postId: "p1", commentId: "c1" });
  await source.reviewReport(postReport, "Dismiss", "Fine");
  await source.reviewReport(postReport, "DeleteTarget", "Handled");
  await source.reviewReport(postReport, "RequireRename", "Handled");
  assert.deepEqual(calls, [
    ["moderationBrowser:deleteOwnComment", { commentId: "c1" }],
    ["moderationBrowser:deleteOwnPost", { postId: "p1" }],
    ["moderationBrowser:moderateDelete", { targetType: "post", postId: "p1" }],
    [
      "moderationBrowser:moderateDelete",
      { targetType: "comment", postId: "p1", commentId: "c1" },
    ],
    [
      "moderationBrowser:reviewReport",
      { reportId: "r1", disposition: "dismiss", resolutionNote: "Fine" },
    ],
    ["moderationBrowser:reviewReport", act("r1", "delete_target")],
    ["moderationBrowser:reviewReport", act("r1", "require_rename")],
  ]);

  calls.length = 0;
  outcome = async () => ({ state: "held" });
  assert.deepEqual(
    await source.requireRename({ TAG: "Post", _0: "p1" }, "Reads as staff"),
    { ok: true, value: { state: "held" } },
  );
  await source.requireRename(
    { TAG: "Comment", postId: "p1", commentId: "c1" },
    undefined,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    [
      "moderationBrowser:requireRename",
      { targetType: "post", postId: "p1", note: "Reads as staff" },
    ],
    [
      "moderationBrowser:requireRename",
      { targetType: "comment", postId: "p1", commentId: "c1" },
    ],
  ]);

  for (const code of [
    "unauthenticated",
    "denied",
    "account_inactive",
    "cursor_invalid",
    "limit_invalid",
    "disposition_invalid",
    "deletion_invalid",
    "rename_hold_invalid",
    "target_not_available",
    "report_already_reviewed",
  ]) {
    outcome = () => Promise.reject({ data: { code } });
    const { ok, failure } = await source.deleteOwnPost("p1");
    assert.equal(ok, false);
    assert.equal(failure.code, code);
    assert.equal(failure.message.includes("_"), false);
  }
  for (const [error, code] of [
    [{ data: { code: "surprise" } }, "unknown"],
    [{ data: {} }, "unknown"],
    [new Error("offline"), "network_error"],
  ]) {
    outcome = () => Promise.reject(error);
    assert.equal((await source.deleteOwnPost("p1")).failure.code, code);
  }
});

test("ships the real transport without an identity bypass or side call", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const server = await read("../convex/moderationBrowser.ts");
  const browser = await read("../src/Rescript/ModerationSource.res");
  const app = await read("../src/Rescript/ConvexAppSource.res");
  assert.match(server, /workOsIdentityResolver/);
  assert.doesNotMatch(
    server,
    /workosProvider|\bfetch\s*\(|\bscheduler\b|\bmodelCall\b|console\./,
  );
  assert.doesNotMatch(browser, /setTimeout|setInterval/);
  assert.doesNotMatch(browser, /ubjectId|reviewedBy|WORKOS_|setAdminAuth|agentId/);
  assert.match(app, /ModerationSource\.makeConvexModerationSource\(/);
  assert.match(app, /~subscribeAuth=readingRoom\.subscribeAuth/);
});
