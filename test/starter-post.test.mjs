import assert from "node:assert/strict";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  claimImportBatch,
  importChunk,
} from "../.artifacts/convex/importModel.mjs";
import {
  projectEditorCuratedFeedItem,
  seedEditorCuratedPost,
} from "../.artifacts/convex/starterPost.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/readingRoom.mjs";
import { createFakeIdentityResolver } from "./doubles/index.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const resolveFor = (identity, token) => async () => {
  const principal = await identity.resolveIdentity({ token });
  return principal === null
    ? null
    : {
        subjectId: principal.principalId,
        accountState: principal.accountState,
      };
};

const setup = async (t) => {
  const identity = createFakeIdentityResolver({
    principals: [
      {
        token: "admin-token",
        principalId: "subject:admin",
        roles: ["admin"],
        accountState: "active",
      },
      {
        token: "reader-token",
        principalId: "subject:reader",
        roles: ["reader"],
        accountState: "active",
      },
      {
        token: "inactive-token",
        principalId: "subject:inactive",
        roles: ["reader"],
        accountState: "inactive",
      },
    ],
  });
  await t.mutation(async (ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "subject:admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
  return {
    admin: resolveFor(identity, "admin-token"),
    reader: resolveFor(identity, "reader-token"),
    inactive: resolveFor(identity, "inactive-token"),
    anonymous: async () => null,
  };
};

const insertArticle = (t, overrides = {}) =>
  t.run(async (ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/starter",
      sourceUrl: "https://example.com/starter",
      title: "A synthetic starter article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );

const seed = (t, resolver, articleId, now = 100) =>
  t.mutation(async (ctx) =>
    seedEditorCuratedPost(ctx, resolver, { articleId }, now),
  );

const expectCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal(error.code, code);
    return true;
  });
};

const snapshot = async (t) => {
  const tables = [
    "candidateArticles",
    "posts",
    "comments",
    "agents",
    "agentRuns",
    "usageAccounts",
    "usageReservations",
    "usageLimitAdjustments",
    "modelConfiguration",
    "modelControlState",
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
  ];
  const result = {};
  for (const table of tables) {
    result[table] = await t.run(async (ctx) => ctx.db.query(table).take(1_000));
  }
  return result;
};

class SimulatedTransactionConflict extends Error {}

const createStarterRaceHarness = () => {
  const article = {
    _id: "candidateArticles|fixture",
    articlePublicId: "0123456789abcdef",
    canonicalUrl: "https://example.com/starter",
    sourceUrl: "https://example.com/starter",
    title: "A synthetic starter article",
    domain: "example.com",
    sourceName: "Synthetic Source",
    status: "active",
  };
  const adminRole = {
    _id: "principalRoles|admin",
    subjectId: "subject:admin",
    role: "admin",
    state: "active",
  };
  let version = 0;
  let post = null;

  const begin = () => {
    const snapshotVersion = version;
    const snapshotPost = post === null ? null : { ...post };
    const pendingInserts = [];
    const ctx = {
      db: {
        normalizeId: (_tableName, id) =>
          id === article._id ? article._id : null,
        get: async (_tableName, id) =>
          id === article._id ? { ...article } : null,
        query: (tableName) => ({
          withIndex: () => ({
            filter() {
              return this;
            },
            first: async () => null,
            unique: async () =>
              tableName === "principalRoles"
                ? { ...adminRole }
                : tableName === "posts"
                  ? snapshotPost
                  : null,
          }),
        }),
        insert: async (tableName, value) => {
          if (tableName !== "posts") throw new Error("unexpected insert");
          pendingInserts.push({ ...value });
          return "posts|created";
        },
        patch: async (tableName, _id, patch) => {
          if (tableName !== "posts" || pendingInserts.length === 0) {
            throw new Error("unexpected patch");
          }
          pendingInserts[0] = { ...pendingInserts[0], ...patch };
        },
      },
    };
    return {
      ctx,
      commit: async () => {
        if (version !== snapshotVersion) {
          throw new SimulatedTransactionConflict();
        }
        if (pendingInserts.length > 0) {
          post = { _id: "posts|created", ...pendingInserts[0] };
        }
        version += 1;
      },
    };
  };

  return {
    begin,
    get posts() {
      return post === null ? [] : [{ ...post }];
    },
  };
};

test("seeds one attributed editor-curated post with a public feed projection", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const articleId = await insertArticle(t);
  const before = await snapshot(t);

  const result = await seed(t, admin, articleId, 100);
  assert.equal(result.state, "created");

  const post = await t.run(async (ctx) => ctx.db.get("posts", result.postId));
  assert.equal(post._id, result.postId);
  assert.equal(post.articleId, articleId);
  assert.equal(post.kind, "editor_curated");
  assert.equal(post.createdBySubjectId, "subject:admin");
  assert.equal(post.label, "Editor-curated");
  assert.equal(post.createdAt, 100);
  assert.equal(post.updatedAt, 100);
  assert.equal("reason" in post, false);
  assert.equal("agentId" in post, false);
  assert.equal("authorSubjectId" in post, false);

  const article = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", articleId),
  );
  const projection = projectEditorCuratedFeedItem(post, article);
  assert.deepEqual(projection, {
    postId: result.postId,
    kind: "editor_curated",
    label: "Editor-curated",
    article: {
      articlePublicId: "0123456789abcdef",
      title: "A synthetic starter article",
      domain: "example.com",
      sourceUrl: "https://example.com/starter",
      sourceName: "Synthetic Source",
    },
    createdAt: 100,
  });
  assert.equal("createdBySubjectId" in projection, false);
  assert.equal(JSON.stringify(projection).includes("subject:admin"), false);

  const after = await snapshot(t);
  assert.equal(after.posts.length, before.posts.length + 1);
  for (const table of Object.keys(before)) {
    if (table !== "posts") {
      assert.deepEqual(after[table], before[table], table);
    }
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("denies non-admins and rejects every client-owned or request-key field", async () => {
  const t = makeTest();
  const { admin, reader, inactive, anonymous } = await setup(t);
  const articleId = await insertArticle(t);

  for (const resolver of [reader, inactive, anonymous]) {
    await expectCode(seed(t, resolver, articleId, 100), "denied");
  }
  for (const extra of [
    { requestKey: "repeat-key" },
    { label: "AI" },
    { createdBySubjectId: "subject:reader" },
    { createdAt: 999 },
  ]) {
    await expectCode(
      t.mutation(async (ctx) =>
        seedEditorCuratedPost(
          ctx,
          admin,
          { articleId, ...extra },
          100,
        ),
      ),
      "invalid_input",
    );
  }
  await expectCode(seed(t, admin, "not-a-convex-id", 100), "invalid_article_id");

  const posts = await t.run(async (ctx) => ctx.db.query("posts").take(10));
  assert.equal(posts.length, 0);
});

test("uses article uniqueness alone for idempotency without changing createdAt", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const articleId = await insertArticle(t);

  const first = await seed(t, admin, articleId, 100);
  const repeated = await seed(t, admin, articleId, 200);
  assert.equal(first.state, "created");
  assert.equal(repeated.state, "existing");
  assert.equal(repeated.postId, first.postId);
  await expectCode(
    t.mutation(async (ctx) =>
      seedEditorCuratedPost(
        ctx,
        admin,
        { articleId, requestKey: "repeat-key" },
        200,
      ),
    ),
    "invalid_input",
  );

  const stored = await t.run(async (ctx) => ctx.db.get("posts", first.postId));
  assert.equal(stored.createdAt, 100);
  assert.equal(stored.updatedAt, 100);
  const posts = await t.run(async (ctx) => ctx.db.query("posts").take(10));
  assert.equal(posts.length, 1);
});

test("resolves a conflicting seed race to one post and one existing result", async () => {
  const harness = createStarterRaceHarness();
  const admin = async () => ({
    subjectId: "subject:admin",
    accountState: "active",
  });
  const firstTransaction = harness.begin();
  const conflictingTransaction = harness.begin();

  const first = await seedEditorCuratedPost(
    firstTransaction.ctx,
    admin,
    { articleId: "candidateArticles|fixture" },
    100,
  );
  const conflicting = await seedEditorCuratedPost(
    conflictingTransaction.ctx,
    admin,
    { articleId: "candidateArticles|fixture" },
    101,
  );
  assert.equal(first.state, "created");
  assert.equal(conflicting.state, "created");

  await firstTransaction.commit();
  await assert.rejects(
    () => conflictingTransaction.commit(),
    (error) => error instanceof SimulatedTransactionConflict,
  );

  const retryTransaction = harness.begin();
  const retried = await seedEditorCuratedPost(
    retryTransaction.ctx,
    admin,
    { articleId: "candidateArticles|fixture" },
    102,
  );
  await retryTransaction.commit();
  assert.equal(retried.state, "existing");
  assert.equal(retried.postId, first.postId);
  assert.equal(harness.posts.length, 1);
  assert.equal(harness.posts[0].createdAt, 100);
});

test("requires an existing active shelf article", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const withdrawnId = await insertArticle(t, {
    articlePublicId: "fedcba9876543210",
    canonicalUrl: "https://example.com/withdrawn",
    sourceUrl: "https://example.com/withdrawn",
    status: "withdrawn",
    withdrawnAt: 2,
    withdrawalReason: "editorial",
  });
  const missingId = await insertArticle(t, {
    articlePublicId: "1111111111111111",
    canonicalUrl: "https://example.com/missing",
    sourceUrl: "https://example.com/missing",
  });
  await t.run(async (ctx) => ctx.db.delete("candidateArticles", missingId));

  await expectCode(seed(t, admin, missingId, 100), "article_not_available");
  await expectCode(seed(t, admin, withdrawnId, 100), "article_not_available");
  const posts = await t.run(async (ctx) => ctx.db.query("posts").take(10));
  assert.equal(posts.length, 0);
});

test("import remains inert and the separate seed adds only one post", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const manifest = [
    {
      sourceKey: "synthetic-source",
      sourceName: "Synthetic Source",
      siteUrl: "https://example.com/",
      attributionNote: "Synthetic attribution evidence for local tests only.",
      termsNote: "Synthetic reuse-terms evidence for local tests only.",
      approved: true,
      approvedBy: "synthetic-test-fixture",
      approvedAt: 1_730_000_000_000,
    },
  ];
  const batch = await t.mutation(async (ctx) =>
    claimImportBatch(
      ctx,
      admin,
      {
        batchKey: "fixture-v1-000000000001",
        fixtureVersion: 1,
        totalRecords: 50,
        sourceManifest: manifest,
      },
      10,
    ),
  );
  const imported = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: batch.batchKey,
        cursor: null,
        records: [
          {
            url: "https://example.com/imported-starter",
            title: "An imported synthetic starter",
            sourceKey: "synthetic-source",
          },
        ],
      },
      20,
    ),
  );
  assert.equal(imported.rowOutcomes[0].outcome, "inserted");
  assert.equal(
    await t.run(async (ctx) => ctx.db.query("posts").take(10)).then((posts) => posts.length),
    0,
  );

  const beforeSeed = await snapshot(t);
  const result = await seed(t, admin, imported.rowOutcomes[0].articleId, 30);
  assert.equal(result.state, "created");
  const afterSeed = await snapshot(t);
  assert.equal(afterSeed.posts.length, beforeSeed.posts.length + 1);
  for (const table of Object.keys(beforeSeed)) {
    if (table !== "posts") {
      assert.deepEqual(afterSeed[table], beforeSeed[table], table);
    }
  }
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
