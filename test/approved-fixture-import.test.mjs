import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { defineTestApp } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { validateFixture } from "../.artifacts/convex/catalog.mjs";
import { prepareApprovedSourceManifest } from "../.artifacts/convex/communityModel.mjs";
import { claimImportBatch, importChunk, readImportBatch, resumeImportBatch } from "../.artifacts/convex/importModel.mjs";
import { publicFeed, publicLibrary } from "../.artifacts/convex/publicFeed.mjs";
import { prepareFixtureImport, runFixtureImport } from "../scripts/import-runner.mjs";
import { createFakeIdentityResolver } from "./doubles/index.mjs";
import { getCounters } from "./doubles/registry.mjs";

const approvedFixtureUrl = new URL("../fixtures/approved-50-v1.json", import.meta.url);
const approvedFixtureBytes = await readFile(approvedFixtureUrl);
const approvedFixture = JSON.parse(approvedFixtureBytes.toString("utf8"));
const approvedFixtureSha256 = "fa85f9168be2563858e9d23ad3c13ccd59b4ee0f0b7060157a75298fc356bc7a";
const approvalNow = 1_800_000_000_000;

const publicApp = defineTestApp({ schema });
const { api, createTest } = publicApp.defineModules({ publicFeed: { publicFeed, publicLibrary } });

const watchedTables = [
  "candidateArticles", "posts", "comments", "agents", "agentRuns",
  "usageAccounts", "usageReservations", "usageLimitAdjustments",
  "agentRunConversationSources", "agentRunConversationPosts", "modelConfiguration", "modelControlState",
  "themeState", "themeVersions", "sourceSuggestions", "contentReports",
  "importBatches", "abusePolicy", "accountClosures", "viewerMutes",
  "unfinishedErasures", "principalRoles",
];

const setupAdmin = async (t) => {
  const identity = createFakeIdentityResolver({
    principals: [
      {
        token: "approved-fixture-admin-token",
        principalId: "subject:approved-fixture-admin",
        roles: ["admin"], accountState: "active",
      },
    ],
  });
  const admin = async () => {
    const principal = await identity.resolveIdentity({
      token: "approved-fixture-admin-token",
    });
    assert.ok(principal);
    return {
      subjectId: principal.principalId,
      accountState: principal.accountState,
    };
  };
  await t.mutation(async (ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "subject:approved-fixture-admin",
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
  return { admin };
};

const createDriver = (t, admin) => {
  let chunkCalls = 0;
  const rowOutcomes = [];
  return {
    get chunkCalls() {
      return chunkCalls;
    },
    rowOutcomes,
    async read({ batchKey }) {
      try {
        return await t.run(async (ctx) =>
          readImportBatch(ctx, admin, { batchKey }),
        );
      } catch (error) {
        if (error?.code === "batch_not_found") return null;
        throw error;
      }
    },
    async claim(args) {
      return t.mutation(async (ctx) =>
        claimImportBatch(ctx, admin, args, approvalNow),
      );
    },
    async resume(args) {
      return t.mutation(async (ctx) =>
        resumeImportBatch(ctx, admin, args, approvalNow),
      );
    },
    async chunk(args) {
      chunkCalls += 1;
      const result = await t.mutation(async (ctx) =>
        importChunk(ctx, admin, args, approvalNow),
      );
      rowOutcomes.push(...result.rowOutcomes);
      const { rowOutcomes: _rowOutcomes, nextCursor: _nextCursor, ...progress } =
        result;
      return { progress };
    },
  };
};

const snapshotCounts = async (t) => {
  const counts = {};
  for (const table of watchedTables) {
    counts[table] = await t.run(async (ctx) =>
      ctx.db.query(table).take(1_000),
    );
    counts[table] = counts[table].length;
  }
  return counts;
};

test("accepts only the builder-approved link-and-attribution fixture revision", async () => {
  assert.equal(
    createHash("sha256").update(approvedFixtureBytes).digest("hex"),
    approvedFixtureSha256,
  );
  assert.equal(approvedFixture.fixtureVersion, 1);
  assert.equal(approvedFixture.sources.length, 10);
  assert.equal(approvedFixture.articles.length, 50);

  const sourceKeys = new Set(approvedFixture.sources.map((source) => source.sourceKey));
  assert.equal(sourceKeys.size, 10);
  for (const source of approvedFixture.sources) {
    assert.equal(source.approved, true);
    assert.equal(source.approvedBy, "ziadgit");
    assert.match(source.attributionNote, /Credit .* and link to the original article\./u);
    assert.match(source.termsNote, /link-and-attribution listing only/u);
    assert.match(source.termsNote, /No excerpt, no quoted passage, no article body/u);
    const rows = approvedFixture.articles.filter(
      (article) => article.sourceKey === source.sourceKey,
    );
    assert.equal(rows.length, 5);
  }

  for (const article of approvedFixture.articles) {
    assert.equal(Object.hasOwn(article, "excerpt"), false);
    assert.equal(Object.hasOwn(article, "body"), false);
    assert.equal(Object.hasOwn(article, "content"), false);
  }

  const prepared = await prepareFixtureImport(approvedFixtureBytes, approvalNow);
  assert.equal(prepared.report.valid, true);
  assert.equal(prepared.report.batchKey, "fixture-v1-fa85f9168be2");
  assert.equal(prepared.report.rows.length, 50);
  assert.equal(prepared.sourceManifest.length, 10);
  assert.equal(prepared.records.length, 50);
  assert.doesNotMatch(
    JSON.stringify(prepared.report),
    /manuelmoreale|Manu – I write|attributionNote|termsNote/u,
  );
});

test("imports the approved revision idempotently with exact public projections", async () => {
  const t = createTest();
  const { admin } = await setupAdmin(t);
  const before = await snapshotCounts(t);
  const originalFetch = globalThis.fetch;
  let blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden during approved fixture import");
  };

  try {
    const validation = await validateFixture(approvedFixture, approvalNow);
    assert.equal(validation.valid, true);
    assert.equal(validation.rows.length, 50);

    const driver = createDriver(t, admin);
    const first = await runFixtureImport({
      bytes: approvedFixtureBytes,
      driver,
      now: approvalNow,
    });
    assert.equal(first.status, "completed");
    assert.equal(first.batchKey, "fixture-v1-fa85f9168be2");
    assert.deepEqual(first.progress.counts, {
      totalRecords: 50,
      processedRecords: 50,
      insertedRecords: 50,
      updatedRecords: 0,
      rejectedRecords: 0,
    });
    assert.equal(driver.chunkCalls, 5);
    assert.equal(driver.rowOutcomes.length, 50);
    assert.equal(
      driver.rowOutcomes.every((outcome) => outcome.outcome === "inserted"),
      true,
    );

    const articles = await t.run(async (ctx) =>
      ctx.db.query("candidateArticles").take(100),
    );
    assert.equal(articles.length, 50);
    assert.equal(
      articles.every((article) => article.metadata?.excerpt === undefined),
      true,
    );
    assert.equal(
      articles.every((article) => article.status === "active"),
      true,
    );
    assert.equal(
      new Set(articles.map((article) => article.articlePublicId)).size,
      50,
    );

    const library = await t.query(api.publicFeed.publicLibrary, { limit: 50 });
    assert.equal(library.items.length, 50);
    assert.equal(library.nextCursor, null);
    const expectedByPublicId = new Map(
      validation.rows.map((row) => [
        row.articlePublicId,
        {
          articlePublicId: row.articlePublicId,
          title: row.title,
          domain: row.domain,
          sourceUrl: row.sourceUrl,
          sourceName: row.sourceName,
          ...(row.publishedAt === undefined
            ? {}
            : { publishedAt: row.publishedAt }),
        },
      ]),
    );
    assert.deepEqual(
      library.items,
      library.items.map((item) => expectedByPublicId.get(item.articlePublicId)),
    );
    assert.equal(
      library.items.every((item) => !Object.hasOwn(item, "excerpt")),
      true,
    );
    for (const source of approvedFixture.sources) {
      assert.equal(
        articles.filter((article) => article.sourceName === source.sourceName).length,
        5,
      );
    }

    const batches = await t.run(async (ctx) =>
      ctx.db.query("importBatches").take(10),
    );
    assert.equal(batches.length, 1);
    assert.equal(batches[0].state, "completed");
    assert.equal(batches[0].sourceManifest.length, 10);
    assert.equal(
      batches[0].sourceManifest.every((source) => source.approved === true),
      true,
    );
    const expectedManifest = await prepareApprovedSourceManifest(
      approvedFixture.sources,
    );
    assert.deepEqual(batches[0].sourceManifest, expectedManifest.sourceManifest);
    assert.equal(
      batches[0].sourceManifestDigest,
      expectedManifest.sourceManifestDigest,
    );

    const second = await runFixtureImport({
      bytes: approvedFixtureBytes,
      driver,
      now: approvalNow + 1,
    });
    assert.equal(second.status, "completed");
    assert.deepEqual(second.progress.counts, first.progress.counts);
    assert.equal(driver.chunkCalls, 5);
    const articlesAfterSecondImport = await t.run(async (ctx) =>
      ctx.db.query("candidateArticles").take(100),
    );
    assert.deepEqual(articlesAfterSecondImport, articles);
    assert.equal(
      (await t.run(async (ctx) => ctx.db.query("importBatches").take(10))).length,
      1,
    );

    const after = await snapshotCounts(t);
    for (const table of watchedTables) {
      const expectedDelta =
        table === "candidateArticles" ? 50 : table === "importBatches" ? 1 : 0;
      assert.equal(
        after[table] - before[table],
        expectedDelta,
        `${table} changed outside the shelf import`,
      );
    }
    assert.equal(blockedNetworkCalls, 0);
    assert.deepEqual(getCounters(), {
      modelCalls: 0,
      sourceFetches: 0,
      meteredRequests: 0,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
