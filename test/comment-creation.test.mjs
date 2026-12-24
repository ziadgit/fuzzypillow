import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { configureAbusePolicy } from "../.artifacts/convex/abuse-policy.mjs";
import { createHumanComment } from "../.artifacts/convex/comments.mjs";
import { surfaceLimits } from "../.artifacts/convex/public-feed.mjs";
import { listPublicThread } from "../.artifacts/convex/public-thread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/reading-room.mjs";
import {
  createDisplayHandle,
  createFakeIdentityResolver,
  getCounters,
} from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const subjectId = "subject:reader";
const publicDisplayHandle = createDisplayHandle(subjectId);
const configuration = {
  maxAgentsPerOwner: 10,
  maxCommentsPerWindow: 10,
  commentWindowMs: 60_000,
  maxReportsPerWindow: 10,
  reportWindowMs: 60_000,
  maxSuggestionsPerWindow: 10,
  suggestionWindowMs: 60_000,
};

const providerResolver = (options = {}) => {
  const principalId = options.principalId ?? subjectId;
  const accountState = options.accountState ?? "active";
  const handle = Object.hasOwn(options, "handle")
    ? options.handle
    : publicDisplayHandle;
  const failureMode = options.failureMode ?? "none";
  const double = createFakeIdentityResolver({
    failureMode,
    principals:
      failureMode === "none"
        ? [
            {
              token: "reader-token",
              principalId,
              roles: ["reader"],
              accountState,
              publicDisplayHandle: handle,
            },
          ]
        : [],
  });
  return async () => {
    const identity = await double.resolveIdentity({ token: "reader-token" });
    if (identity === null) return null;
    return {
      subjectId: identity.principalId,
      accountState: identity.accountState,
      ...(identity.publicDisplayHandle === undefined
        ? {}
        : { publicDisplayHandle: identity.publicDisplayHandle }),
    };
  };
};

const adminResolver = async () => ({
  subjectId: "subject:admin",
  accountState: "active",
});

const setup = async (
  t,
  { withPolicy = true, maxCommentsPerWindow = 10 } = {},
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
        adminResolver,
        { ...configuration, maxCommentsPerWindow },
        now,
      ),
    );
  }
  return t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/comment",
      sourceUrl: "https://example.com/article/comment",
      title: "A comment fixture",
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
    return { articleId, postId };
  });
};

const create = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => createHumanComment(ctx, resolver, args, timestamp));

const expectCode = async (operation, code) => {
  let error;
  try {
    await (typeof operation === "function" ? operation() : operation);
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

const assertOnlyCommentsChanged = (before, after, added = 1) => {
  for (const tableName of tableNames) {
    if (tableName === "comments") continue;
    assert.deepEqual(after[tableName], before[tableName], tableName);
  }
  assert.equal(after.comments.length, before.comments.length + added);
};

test("creates one server-owned human comment and exposes only its public projection", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  const before = await snapshot(t);
  const body = `  <strong>plain text</strong>\nsecond line  `;
  const result = await create(t, providerResolver(), {
    postId,
    body,
    requestKey: "reader-request-1",
  });

  const stored = await t.run((ctx) => ctx.db.get("comments", result.commentId));
  assert.equal(stored.postId, postId);
  assert.equal(stored.authorKind, "human");
  assert.equal(stored.authorSubjectId, subjectId);
  assert.equal(stored.authorDisplayHandle, publicDisplayHandle);
  assert.equal(stored.body, "<strong>plain text</strong>\nsecond line");
  assert.equal(stored.requestKey, "reader-request-1");
  assert.equal(stored.createdAt, now);
  assert.equal("updatedAt" in stored, false);
  assert.equal("label" in stored, false);
  assert.equal("agentId" in stored, false);
  assert.equal("runId" in stored, false);

  const thread = await t.run((ctx) => listPublicThread(ctx, { postId }));
  assert.deepEqual(thread.comments[0], {
    commentId: result.commentId,
    authorKind: "human",
    authorDisplayName: publicDisplayHandle,
    body: "<strong>plain text</strong>\nsecond line",
    createdAt: now,
    deleted: false,
  });
  const serialized = JSON.stringify(thread);
  assert.equal(serialized.includes(subjectId), false);
  assert.equal(serialized.includes("reader-request-1"), false);

  const after = await snapshot(t);
  assertOnlyCommentsChanged(before, after);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("checks authorization before validation and consumes no denied request key", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  const before = await snapshot(t);

  await expectCode(
    create(t, async () => null, { postId, body: 42 }),
    "unauthenticated",
  );
  await expectCode(
    create(t, providerResolver({ accountState: "inactive" }), {
      postId,
      body: "A reply",
    }),
    "account_inactive",
  );
  await expectCode(
    create(t, providerResolver({ handle: undefined }), {
      postId,
      body: "A reply",
    }),
    "author_handle_unavailable",
  );
  await expectCode(
    create(t, providerResolver({ failureMode: "resolver_failure" }), {
      postId,
      body: "A reply",
    }),
    "unauthenticated",
  );

  const invalidBodies = [
    "",
    "   ",
    42,
    "x".repeat(surfaceLimits.MAX_COMMENT_BODY_CHARS + 1),
  ];
  for (const body of invalidBodies) {
    await expectCode(
      create(t, providerResolver(), {
        postId,
        body,
        requestKey: "retry-key",
      }),
      "body_invalid",
    );
  }

  for (const field of [
    "authorSubjectId",
    "authorDisplayHandle",
    "authorKind",
    "label",
    "createdAt",
    "agentId",
    "runId",
  ]) {
    await expectCode(
      create(t, providerResolver(), {
        postId,
        body: "A reply",
        requestKey: "retry-key",
        [field]: "forged",
      }),
      "body_invalid",
    );
  }

  for (const requestKey of [
    "",
    "   ",
    42,
    undefined,
    "x".repeat(surfaceLimits.MAX_REQUEST_KEY_CHARS + 1),
  ]) {
    await expectCode(
      create(t, providerResolver(), {
        postId,
        body: "A reply",
        requestKey,
      }),
      "request_key_invalid",
    );
  }

  assert.deepEqual(await snapshot(t), before);
  const accepted = await create(t, providerResolver(), {
    postId,
    body: "The valid retry",
    requestKey: "retry-key",
  });
  assert.ok(accepted.commentId);
  const boundary = await create(t, providerResolver(), {
    postId,
    body: "x".repeat(surfaceLimits.MAX_COMMENT_BODY_CHARS),
  });
  assert.ok(boundary.commentId);

  const closed = makeTest();
  const { postId: closedPostId } = await setup(closed);
  const closedBefore = await snapshot(closed);
  await closed.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: now,
      updatedAt: now,
    }),
  );
  const closedAfterClosure = await snapshot(closed);
  await expectCode(
    create(closed, providerResolver(), {
      postId: closedPostId,
      body: "A reply",
    }),
    "denied",
  );
  assert.deepEqual(await snapshot(closed), closedAfterClosure);
  assert.equal(closedBefore.comments.length, 0);
});

test("deduplicates retries and distinct keys while preserving target rules", async () => {
  const t = makeTest();
  const { articleId, postId } = await setup(t);
  const resolver = providerResolver();

  const first = await create(t, resolver, {
    postId,
    body: "First",
    requestKey: "same-key",
  });
  const replay = await create(t, resolver, {
    postId,
    body: "Changed body is still a replay",
    requestKey: "same-key",
  });
  assert.equal(replay.commentId, first.commentId);
  await expectCode(
    create(t, async () => null, {
      postId,
      body: "Unauthorized replay",
      requestKey: "same-key",
    }),
    "unauthenticated",
  );

  const concurrent = await Promise.all([
    create(t, resolver, {
      postId,
      body: "Concurrent",
      requestKey: "concurrent-key",
    }),
    create(t, resolver, {
      postId,
      body: "Concurrent",
      requestKey: "concurrent-key",
    }),
  ]);
  assert.equal(concurrent[0].commentId, concurrent[1].commentId);

  const changed = await create(t, resolver, {
    postId,
    body: "Changed key",
    requestKey: "changed-key",
  });
  const absent = await create(t, resolver, {
    postId,
    body: "No key",
  });
  assert.notEqual(changed.commentId, first.commentId);
  assert.notEqual(absent.commentId, first.commentId);

  await t.run((ctx) =>
    ctx.db.patch("candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: now,
      withdrawalReason: "editorial",
      updatedAt: now,
    }),
  );
  const withdrawnPost = await create(t, resolver, {
    postId,
    body: "Withdrawn articles keep existing posts readable",
  });
  assert.ok(withdrawnPost.commentId);

  await t.run((ctx) =>
    ctx.db.patch("posts", postId, {
      deletedAt: now,
      deletionReason: "moderation",
    }),
  );
  const beforeDeleted = await snapshot(t);
  const deletedPostReplay = await create(t, resolver, {
    postId,
    body: "Replay after deletion",
    requestKey: "same-key",
  });
  assert.equal(deletedPostReplay.commentId, first.commentId);
  await expectCode(
    create(t, resolver, { postId, body: "Too late" }),
    "post_not_available",
  );
  await expectCode(
    create(t, resolver, { postId: "not-a-post-id", body: "No post" }),
    "post_not_available",
  );
  assert.deepEqual(await snapshot(t), beforeDeleted);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("comments").take(100))).length,
    5,
  );
});

test("fails closed without an abuse policy and applies the configured gate transactionally", async () => {
  const unconfigured = makeTest();
  const { postId } = await setup(unconfigured, { withPolicy: false });
  const before = await snapshot(unconfigured);
  await expectCode(
    create(unconfigured, providerResolver(), {
      postId,
      body: "No default limit",
    }),
    "abuse_policy_unconfigured",
  );
  assert.deepEqual(await snapshot(unconfigured), before);

  const limited = makeTest();
  const { postId: limitedPostId } = await setup(limited, {
    maxCommentsPerWindow: 1,
  });
  const limitedBefore = await snapshot(limited);
  const first = await create(limited, providerResolver(), {
    postId: limitedPostId,
    body: "First allowed comment",
    requestKey: "allowed-key",
  });
  const replay = await create(limited, providerResolver(), {
    postId: limitedPostId,
    body: "First allowed comment",
    requestKey: "allowed-key",
  });
  assert.equal(replay.commentId, first.commentId);
  await expectCode(
    create(limited, providerResolver(), {
      postId: limitedPostId,
      body: "Second comment",
      requestKey: "blocked-key",
    }),
    "abuse_limit",
  );
  const limitedAfter = await snapshot(limited);
  assertOnlyCommentsChanged(limitedBefore, limitedAfter);
  assert.deepEqual(limitedAfter.usageAccounts, []);
  assert.deepEqual(limitedAfter.usageReservations, []);
  assert.deepEqual(limitedAfter.agentRuns, []);
});

test("keeps the vendor-neutral boundary unpublished and free of edit/call paths", async () => {
  const source = await readFile(
    new URL("../convex/comments.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\b(?:updateComment|editComment)\b/);
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b/);
  assert.match(source, /requireCommentAuthor/);
  assert.match(source, /withAbusePolicy/);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
