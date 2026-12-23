import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  cancelImportBatch,
  claimImportBatch,
  completeImportBatch,
  importChunk,
  markImportBatchFailed,
  readImportBatch,
  resumeImportBatch,
  withdrawArticle,
  withdrawArticlesBySource,
} from "../.artifacts/convex/import-model.mjs";
import { importLimits } from "../.artifacts/convex/catalog.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/reading-room.mjs";
import { createFakeIdentityResolver } from "./doubles/index.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const sourceManifest = (overrides = {}) => [
  {
    sourceKey: "synthetic-source",
    sourceName: "Synthetic Source",
    siteUrl: "https://example.com/",
    attributionNote: "Synthetic attribution evidence for local tests only.",
    termsNote: "Synthetic reuse-terms evidence for local tests only.",
    approved: true,
    approvedBy: "synthetic-test-fixture",
    approvedAt: 1_730_000_000_000,
    ...overrides,
  },
];

const batchKey = (number = 1) =>
  `fixture-v1-${number.toString(16).padStart(12, "0")}`;

const claimArgs = (number = 1, manifest = sourceManifest()) => ({
  batchKey: batchKey(number),
  fixtureVersion: 1,
  totalRecords: importLimits.FIXTURE_ARTICLE_COUNT,
  sourceManifest: manifest,
});

const articleRow = (index, overrides = {}) => ({
  url: `https://example.com/import/${index}`,
  title: `Synthetic article ${index}`,
  sourceKey: "synthetic-source",
  excerpt: "A bounded synthetic excerpt.",
  publishedAt: 1,
  language: "en",
  ...overrides,
});

const articleRows = (count = importLimits.FIXTURE_ARTICLE_COUNT, start = 0) =>
  Array.from({ length: count }, (_, index) => articleRow(start + index));

const expectCode = async (operation, code) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal(error.code, code);
    return true;
  });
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
    ],
  });
  const resolverFor = (token) => async () => {
    const principal = await identity.resolveIdentity({ token });
    return principal === null
      ? null
      : {
          subjectId: principal.principalId,
          accountState: principal.accountState,
        };
  };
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
    admin: resolverFor("admin-token"),
    reader: resolverFor("reader-token"),
    anonymous: async () => null,
  };
};

const claim = (t, resolver, number = 1, manifest = sourceManifest()) =>
  t.mutation(async (ctx) =>
    claimImportBatch(ctx, resolver, claimArgs(number, manifest), 10),
  );

const snapshotCounts = async (t) => {
  const tables = [
    "candidateArticles",
    "posts",
    "comments",
    "agents",
    "agentRuns",
    "usageAccounts",
    "usageReservations",
    "sourceSuggestions",
    "contentReports",
    "importBatches",
  ];
  const result = {};
  for (const table of tables) {
    result[table] = await t.run(async (ctx) => ctx.db.query(table).take(1_000));
  }
  return result;
};

test("claims a v1 batch once and persists an immutable approved manifest", async () => {
  const t = makeTest();
  const { admin } = await setup(t);

  const first = await claim(t, admin);
  assert.equal(first.state, "running");
  assert.deepEqual(first.counts, {
    totalRecords: importLimits.FIXTURE_ARTICLE_COUNT,
    processedRecords: 0,
    insertedRecords: 0,
    updatedRecords: 0,
    rejectedRecords: 0,
  });
  assert.equal(first.cursor, null);

  const repeated = await claim(t, admin);
  assert.equal(repeated.batchId, first.batchId);
  assert.deepEqual(repeated.counts, first.counts);

  const stored = await t.run(async (ctx) => ctx.db.get("importBatches", first.batchId));
  assert.equal(stored.sourceManifest.length, 1);
  assert.equal(stored.sourceManifest[0].sourceKey, "synthetic-source");
  assert.match(stored.sourceManifestDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    await t.run(async (ctx) => ctx.db.query("importBatches").take(10)),
    [stored],
  );

  await expectCode(
    t.mutation(async (ctx) =>
      claimImportBatch(
        ctx,
        admin,
        {
          ...claimArgs(2),
          batchKey: batchKey(1),
          sourceManifest: sourceManifest({ sourceName: "Changed Source" }),
        },
        10,
      ),
    ),
    "source_manifest_mismatch",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      claimImportBatch(
        ctx,
        admin,
        { ...claimArgs(2), totalRecords: 49 },
        10,
      ),
    ),
    "invalid_total_records",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      claimImportBatch(
        ctx,
        admin,
        { ...claimArgs(2), batchKey: "not-a-batch-key" },
        10,
      ),
    ),
    "invalid_batch_key",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      claimImportBatch(
        ctx,
        admin,
        {
          ...claimArgs(2),
          sourceManifest: sourceManifest({ approved: false }),
        },
        10,
      ),
    ),
    "invalid_source_manifest",
  );
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("imports fifty records in bounded chunks with honest committed counters", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimed = await claim(t, admin);
  let cursor = null;

  for (let offset = 0; offset < importLimits.FIXTURE_ARTICLE_COUNT; offset += 10) {
    const result = await t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimed.batchKey, cursor, records: articleRows(10, offset) },
        20 + offset,
      ),
    );
    assert.equal(result.state, offset === 40 ? "completed" : "running");
    assert.equal(
      result.counts.processedRecords,
      offset + 10,
    );
    assert.equal(result.counts.insertedRecords, offset + 10);
    assert.equal(result.counts.rejectedRecords, 0);
    assert.equal(result.rowOutcomes.length, 10);
    assert.equal(
      result.rowOutcomes.every((outcome) => outcome.outcome === "inserted"),
      true,
    );
    cursor = result.nextCursor;
  }

  assert.equal(cursor, null);
  const completed = await t.run(async (ctx) =>
    ctx.db.get("importBatches", claimed.batchId),
  );
  assert.equal(completed.state, "completed");
  assert.equal(completed.processedRecords, 50);
  assert.equal(completed.insertedRecords, 50);
  assert.equal(completed.cursor, undefined);
  assert.equal(completed.completedAt, 60);

  const articles = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(100),
  );
  assert.equal(articles.length, 50);
  assert.equal(
    articles.every((article) => article.importBatchId === claimed.batchId),
    true,
  );
  assert.equal(
    articles.every((article) => article.approvedAt === sourceManifest()[0].approvedAt),
    true,
  );

  const delta = await snapshotCounts(t);
  assert.equal(delta.posts.length, 0);
  assert.equal(delta.comments.length, 0);
  assert.equal(delta.agents.length, 0);
  assert.equal(delta.agentRuns.length, 0);
  assert.equal(delta.usageAccounts.length, 0);
  assert.equal(delta.usageReservations.length, 0);
  assert.equal(delta.sourceSuggestions.length, 0);
  assert.equal(delta.contentReports.length, 0);

  const repeatedCompletion = await t.mutation(async (ctx) =>
    completeImportBatch(ctx, admin, { batchKey: claimed.batchKey }, 70),
  );
  assert.equal(repeatedCompletion.state, "completed");
  assert.equal(repeatedCompletion.counts.insertedRecords, 50);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("rejects invalid rows and refreshes only approved metadata fields", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const firstBatch = await claim(t, admin);
  const mixed = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: firstBatch.batchKey,
        cursor: null,
        records: [
          articleRow(0),
          articleRow(1, { title: " " }),
          articleRow(2, { sourceKey: "unknown-source" }),
          articleRow(3, {
            url: "https://example.com/import/0",
            title: "Duplicate synthetic article",
          }),
          articleRow(4),
        ],
      },
      20,
    ),
  );
  assert.deepEqual(
    mixed.rowOutcomes.map((outcome) => outcome.outcome),
    ["inserted", "rejected", "rejected", "rejected", "inserted"],
  );
  assert.equal(mixed.rowOutcomes[1].reasonCode, "title_missing");
  assert.equal(mixed.rowOutcomes[2].reasonCode, "unknown_source_key");
  assert.equal(mixed.rowOutcomes[3].reasonCode, "duplicate_in_fixture");
  assert.equal(mixed.counts.processedRecords, 5);
  assert.equal(mixed.counts.insertedRecords, 2);
  assert.equal(mixed.counts.rejectedRecords, 3);

  const original = await t.run(async (ctx) =>
    ctx.db
      .query("candidateArticles")
      .withIndex("by_canonicalUrl", (query) =>
        query.eq("canonicalUrl", "https://example.com/import/0"),
      )
      .unique(),
  );
  const originalValues = {
    articlePublicId: original.articlePublicId,
    canonicalUrl: original.canonicalUrl,
    sourceUrl: original.sourceUrl,
    sourceName: original.sourceName,
    approvedAt: original.approvedAt,
    createdAt: original.createdAt,
    importBatchId: original.importBatchId,
  };

  const refreshBatch = await claim(t, admin, 2);
  const refreshed = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: refreshBatch.batchKey,
        cursor: null,
        records: [
          articleRow(0, {
            title: "Refreshed synthetic article",
            excerpt: "A refreshed bounded excerpt.",
          }),
        ],
      },
      30,
    ),
  );
  assert.equal(refreshed.rowOutcomes[0].outcome, "refreshed");
  assert.equal(refreshed.counts.insertedRecords, 0);
  assert.equal(refreshed.counts.updatedRecords, 1);

  const afterRefresh = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", original._id),
  );
  assert.equal(afterRefresh.title, "Refreshed synthetic article");
  assert.equal(afterRefresh.metadata.excerpt, "A refreshed bounded excerpt.");
  assert.equal(afterRefresh.articlePublicId, originalValues.articlePublicId);
  assert.equal(afterRefresh.canonicalUrl, originalValues.canonicalUrl);
  assert.equal(afterRefresh.sourceUrl, originalValues.sourceUrl);
  assert.equal(afterRefresh.sourceName, originalValues.sourceName);
  assert.equal(afterRefresh.approvedAt, originalValues.approvedAt);
  assert.equal(afterRefresh.createdAt, originalValues.createdAt);
  assert.equal(afterRefresh.importBatchId, originalValues.importBatchId);

  const unchangedBatch = await claim(t, admin, 3);
  const unchanged = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: unchangedBatch.batchKey,
        cursor: null,
        records: [
          articleRow(0, {
            title: "Refreshed synthetic article",
            excerpt: "A refreshed bounded excerpt.",
          }),
        ],
      },
      40,
    ),
  );
  assert.equal(unchanged.rowOutcomes[0].outcome, "unchanged");
  assert.equal(unchanged.counts.updatedRecords, 1);

  const conflictBatch = await claim(t, admin, 4, sourceManifest({ sourceName: "Other Source" }));
  const conflict = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: conflictBatch.batchKey,
        cursor: null,
        records: [articleRow(0)],
      },
      50,
    ),
  );
  assert.equal(conflict.rowOutcomes[0].outcome, "rejected");
  assert.equal(conflict.rowOutcomes[0].reasonCode, "attribution_conflict");
  const afterConflict = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", original._id),
  );
  assert.equal(afterConflict.title, "Refreshed synthetic article");

  const withdrawn = await t.mutation(async (ctx) =>
    withdrawArticle(
      ctx,
      admin,
      { articleId: original._id, reason: "source_request" },
      60,
    ),
  );
  assert.equal(withdrawn.state, "withdrawn");
  const withdrawnBatch = await claim(t, admin, 5);
  const afterWithdrawal = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      { batchKey: withdrawnBatch.batchKey, cursor: null, records: [articleRow(0)] },
      70,
    ),
  );
  assert.equal(afterWithdrawal.rowOutcomes[0].reasonCode, "record_withdrawn");
  const stillWithdrawn = await t.run(async (ctx) =>
    ctx.db.get("candidateArticles", original._id),
  );
  assert.equal(stillWithdrawn.status, "withdrawn");
  assert.equal(stillWithdrawn.withdrawalReason, "source_request");
  assert.equal(stillWithdrawn.title, "Refreshed synthetic article");
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("rejects a public-id collision without persisting the colliding row", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimed = await claim(t, admin);
  const first = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      { batchKey: claimed.batchKey, cursor: null, records: [articleRow(0)] },
      20,
    ),
  );
  const articleId = first.rowOutcomes[0].articleId;
  const article = await t.run(async (ctx) => ctx.db.get("candidateArticles", articleId));
  const originalDigest = globalThis.crypto.subtle.digest;
  globalThis.crypto.subtle.digest = async () =>
    Uint8Array.from(
      Buffer.from(article.articlePublicId.padEnd(64, "0"), "hex"),
    ).buffer;
  try {
    const collision = await t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimed.batchKey, cursor: first.nextCursor, records: [articleRow(1)] },
        30,
      ),
    );
    assert.equal(collision.rowOutcomes[0].outcome, "rejected");
    assert.equal(collision.rowOutcomes[0].reasonCode, "public_id_collision");
  } finally {
    globalThis.crypto.subtle.digest = originalDigest;
  }
  const articles = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(articles.length, 1);
});

test("denies every import and withdrawal operation to non-admin principals", async () => {
  const t = makeTest();
  const { admin, reader, anonymous } = await setup(t);
  const claimed = await claim(t, admin);
  await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      { batchKey: claimed.batchKey, cursor: null, records: [articleRow(0)] },
      20,
    ),
  );
  const article = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").first(),
  );
  const before = await snapshotCounts(t);

  for (const resolver of [reader, anonymous]) {
    await expectCode(
      claim(t, resolver, 2),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        importChunk(
          ctx,
          resolver,
          { batchKey: claimed.batchKey, cursor: null, records: [articleRow(1)] },
          30,
        ),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        completeImportBatch(ctx, resolver, { batchKey: claimed.batchKey }, 30),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        markImportBatchFailed(
          ctx,
          resolver,
          {
            batchKey: claimed.batchKey,
            errorCode: "database",
            errorSummary: "Synthetic failure.",
          },
          30,
        ),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        cancelImportBatch(ctx, resolver, { batchKey: claimed.batchKey }, 30),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        resumeImportBatch(ctx, resolver, claimArgs(1), 30),
      ),
      "denied",
    );
    await expectCode(
      t.run(async (ctx) =>
        readImportBatch(ctx, resolver, { batchKey: claimed.batchKey }),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        withdrawArticle(
          ctx,
          resolver,
          { articleId: article._id, reason: "editorial" },
          30,
        ),
      ),
      "denied",
    );
    await expectCode(
      t.mutation(async (ctx) =>
        withdrawArticlesBySource(
          ctx,
          resolver,
          { sourceName: "Synthetic Source", reason: "editorial" },
          30,
        ),
      ),
      "denied",
    );
  }

  const after = await snapshotCounts(t);
  assert.equal(after.candidateArticles.length, before.candidateArticles.length);
  assert.equal(after.importBatches.length, before.importBatches.length);
  const storedBatch = await t.run(async (ctx) =>
    ctx.db.get("importBatches", claimed.batchId),
  );
  assert.equal(storedBatch.state, "running");
  assert.equal(storedBatch.processedRecords, 1);
});

test("enforces cursor continuity and resumes failed or cancelled batches explicitly", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimed = await claim(t, admin);

  await expectCode(
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimed.batchKey, cursor: "offset:0", records: [articleRow(0)] },
        20,
      ),
    ),
    "cursor_mismatch",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimed.batchKey, cursor: null, records: [] },
        20,
      ),
    ),
    "chunk_empty",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        {
          batchKey: claimed.batchKey,
          cursor: null,
          records: articleRows(importLimits.MAX_BATCH_CHUNK_RECORDS + 1),
        },
        20,
      ),
    ),
    "chunk_too_large",
  );

  const first = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      { batchKey: claimed.batchKey, cursor: null, records: articleRows(2) },
      30,
    ),
  );
  assert.equal(first.counts.processedRecords, 2);
  assert.equal(first.cursor, "offset:2");

  await expectCode(
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimed.batchKey, cursor: null, records: articleRows(2, 2) },
        40,
      ),
    ),
    "cursor_mismatch",
  );
  const articlesAfterStale = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(articlesAfterStale.length, 2);

  const failed = await t.mutation(async (ctx) =>
    markImportBatchFailed(
      ctx,
      admin,
      {
        batchKey: claimed.batchKey,
        errorCode: "database",
        errorSummary: "Synthetic injected failure.",
      },
      50,
    ),
  );
  assert.equal(failed.state, "failed");
  assert.equal(failed.counts.processedRecords, 2);
  assert.equal(failed.cursor, "offset:2");
  assert.equal(failed.errorCode, "database");

  const resumed = await t.mutation(async (ctx) =>
    resumeImportBatch(ctx, admin, claimArgs(1), 60),
  );
  assert.equal(resumed.state, "running");
  assert.equal(resumed.counts.processedRecords, 2);
  assert.equal(resumed.cursor, "offset:2");

  const second = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      {
        batchKey: claimed.batchKey,
        cursor: resumed.cursor,
        records: articleRows(2, 2),
      },
      70,
    ),
  );
  assert.equal(second.counts.processedRecords, 4);
  assert.equal(second.cursor, "offset:4");

  const cancelled = await t.mutation(async (ctx) =>
    cancelImportBatch(ctx, admin, { batchKey: claimed.batchKey }, 80),
  );
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.counts.processedRecords, 4);
  assert.equal(cancelled.cursor, "offset:4");
  assert.equal(cancelled.errorCode, "cancelled");

  const resumedAgain = await t.mutation(async (ctx) =>
    resumeImportBatch(ctx, admin, claimArgs(1), 90),
  );
  assert.equal(resumedAgain.state, "running");
  assert.equal(resumedAgain.counts.processedRecords, 4);
  assert.equal(resumedAgain.cursor, "offset:4");
  assert.equal(resumedAgain.errorCode, undefined);

  await expectCode(
    t.mutation(async (ctx) =>
      completeImportBatch(ctx, admin, { batchKey: claimed.batchKey }, 100),
    ),
    "batch_not_complete",
  );
  await expectCode(
    t.mutation(async (ctx) =>
      markImportBatchFailed(
        ctx,
        admin,
        {
          batchKey: claimed.batchKey,
          errorCode: "database",
          errorSummary: "api_key=must-not-persist",
        },
        100,
      ),
    ),
    "invalid_error_summary",
  );

  await t.mutation(async (ctx) =>
    ctx.db.patch("importBatches", claimed.batchId, {
      processedRecords: 45,
      insertedRecords: 45,
      updatedRecords: 0,
      rejectedRecords: 0,
      cursor: "offset:45",
    }),
  );
  await expectCode(
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        {
          batchKey: claimed.batchKey,
          cursor: "offset:45",
          records: articleRows(10, 45),
        },
        110,
      ),
    ),
    "total_exceeded",
  );
});

test("rolls back a failed chunk transaction and resumes without gaps", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimed = await claim(t, admin);

  await assert.rejects(
    t.mutation(async (ctx) => {
      let inserts = 0;
      const db = new Proxy(ctx.db, {
        get(target, property) {
          if (property === "insert") {
            return async (...args) => {
              inserts += 1;
              if (inserts >= 2) throw new Error("injected database failure");
              return Reflect.apply(target.insert, target, args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const failingContext = new Proxy(ctx, {
        get(target, property) {
          return property === "db"
            ? db
            : Reflect.get(target, property, target);
        },
      });
      return importChunk(
        failingContext,
        admin,
        { batchKey: claimed.batchKey, cursor: null, records: articleRows(2) },
        20,
      );
    }),
    /injected database failure/,
  );

  const afterFailure = await snapshotCounts(t);
  assert.equal(afterFailure.candidateArticles.length, 0);
  const failedBatch = await t.run(async (ctx) =>
    ctx.db.get("importBatches", claimed.batchId),
  );
  assert.equal(failedBatch.processedRecords, 0);
  assert.equal(failedBatch.insertedRecords, 0);

  const resumed = await t.mutation(async (ctx) =>
    importChunk(
      ctx,
      admin,
      { batchKey: claimed.batchKey, cursor: null, records: articleRows(2) },
      30,
    ),
  );
  assert.equal(resumed.counts.insertedRecords, 2);
  assert.equal(resumed.counts.processedRecords, 2);
  const articles = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(articles.length, 2);
});

test("withdraws a source within the bounded scan and refuses an oversized scan", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  await t.mutation(async (ctx) => {
    for (let index = 0; index < 2; index += 1) {
      await insertOrderedCandidateArticle(ctx, {
        articlePublicId: index.toString(16).padStart(16, "0"),
        canonicalUrl: `https://example.com/withdraw/${index}`,
        sourceUrl: `https://example.com/withdraw/${index}`,
        title: `Withdrawable ${index}`,
        domain: "example.com",
        sourceName: "Withdrawable Source",
        status: "active",
        approvedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      });
    }
  });

  const withdrawn = await t.mutation(async (ctx) =>
    withdrawArticlesBySource(
      ctx,
      admin,
      { sourceName: "Withdrawable Source", reason: "source_request" },
      20,
    ),
  );
  assert.equal(withdrawn.withdrawnCount, 2);
  assert.equal(withdrawn.articlePublicIds.length, 2);
  const withdrawnArticles = await t.run(async (ctx) =>
    ctx.db
      .query("candidateArticles")
      .withIndex("by_status_and_sourceName", (query) =>
        query.eq("status", "withdrawn").eq("sourceName", "Withdrawable Source"),
      )
      .take(10),
  );
  assert.equal(withdrawnArticles.length, 2);
  assert.equal(
    withdrawnArticles.every((article) => article.withdrawalReason === "source_request"),
    true,
  );

  await t.mutation(async (ctx) => {
    for (let index = 0; index <= importLimits.MAX_WITHDRAW_SCAN; index += 1) {
      await insertOrderedCandidateArticle(ctx, {
        articlePublicId: (index + 100).toString(16).padStart(16, "0"),
        canonicalUrl: `https://example.com/oversized/${index}`,
        sourceUrl: `https://example.com/oversized/${index}`,
        title: `Oversized ${index}`,
        domain: "example.com",
        sourceName: "Oversized Source",
        status: "active",
        approvedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      });
    }
  });
  await expectCode(
    t.mutation(async (ctx) =>
      withdrawArticlesBySource(
        ctx,
        admin,
        { sourceName: "Oversized Source", reason: "editorial" },
        30,
      ),
    ),
    "withdraw_scan_exceeded",
  );
  const oversizedActive = await t.run(async (ctx) =>
    ctx.db
      .query("candidateArticles")
      .withIndex("by_status_and_sourceName", (query) =>
        query.eq("status", "active").eq("sourceName", "Oversized Source"),
      )
      .take(importLimits.MAX_WITHDRAW_SCAN + 1),
  );
  assert.equal(oversizedActive.length, importLimits.MAX_WITHDRAW_SCAN + 1);
});

test("keeps the import protocol local, non-public, and network-free", async () => {
  const source = await readFile(
    new URL("../convex/import-model.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /from ["']\.\/_generated\/server["']/);
  assert.doesNotMatch(source, /\b(?:defineMutation|defineQuery)\s*\(/);
  assert.doesNotMatch(
    source,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from ["']node:https?["']/,
  );
});

test("serializes concurrent claims and stale chunk submissions", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimAttempts = await Promise.all([
    claim(t, admin),
    claim(t, admin),
  ]);
  assert.equal(new Set(claimAttempts.map((batch) => batch.batchId)).size, 1);
  const batches = await t.run(async (ctx) =>
    ctx.db.query("importBatches").take(10),
  );
  assert.equal(batches.length, 1);

  const chunkAttempts = await Promise.allSettled([
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimAttempts[0].batchKey, cursor: null, records: [articleRow(0)] },
        20,
      ),
    ),
    t.mutation(async (ctx) =>
      importChunk(
        ctx,
        admin,
        { batchKey: claimAttempts[0].batchKey, cursor: null, records: [articleRow(1)] },
        20,
      ),
    ),
  ]);
  assert.equal(chunkAttempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  const rejected = chunkAttempts.find((attempt) => attempt.status === "rejected");
  assert.ok(rejected);
  assert.equal(rejected.reason.code, "cursor_mismatch");

  const articles = await t.run(async (ctx) =>
    ctx.db.query("candidateArticles").take(10),
  );
  assert.equal(articles.length, 1);
  const stored = await t.run(async (ctx) =>
    ctx.db.get("importBatches", claimAttempts[0].batchId),
  );
  assert.equal(stored.processedRecords, 1);
  assert.equal(stored.insertedRecords, 1);
});
