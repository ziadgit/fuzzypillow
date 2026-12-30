import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { claimImportBatch } from "../.artifacts/convex/importModel.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import {
  readAdminImportProgress,
} from "../.artifacts/convex/importProgress.mjs";
import { createFakeIdentityResolver } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const setup = async (t) => {
  const identity = createFakeIdentityResolver({
    principals: [
      {
        token: "admin-token",
        principalId: "subject:progress-admin",
        roles: ["admin"],
        accountState: "active",
      },
      {
        token: "reader-token",
        principalId: "subject:progress-reader",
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
      subjectId: "subject:progress-admin",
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

const expectDenied = async (operation) => {
  await assert.rejects(operation, (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal(error.code, "denied");
    assert.doesNotMatch(error.message, /batch|import|manifest/i);
    return true;
  });
};

test("serves only the narrow admin progress projection", async () => {
  const t = makeTest();
  const { admin } = await setup(t);
  const claimed = await t.mutation(async (ctx) =>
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

  const progress = await t.run(async (ctx) =>
    readAdminImportProgress(ctx, admin, { batchKey: claimed.batchKey }),
  );
  assert.deepEqual(Object.keys(progress).sort(), [
    "counts",
    "createdAt",
    "cursor",
    "sourceManifestDigest",
    "state",
    "updatedAt",
  ]);
  assert.deepEqual(progress.counts, {
    totalRecords: 50,
    processedRecords: 0,
    insertedRecords: 0,
    updatedRecords: 0,
    rejectedRecords: 0,
  });
  assert.equal(progress.state, "running");
  assert.equal(progress.cursor, null);
  assert.match(progress.sourceManifestDigest, /^[0-9a-f]{64}$/);

  const serialized = JSON.stringify(progress);
  for (const forbidden of [
    "batchId",
    "batchKey",
    '"sourceManifest":',
    "attributionNote",
    "termsNote",
    "approvedBy",
    "rowOutcomes",
    "articleId",
    "canonicalUrl",
    "sourceUrl",
    "title",
    "excerpt",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test("denies progress to non-admins and to a revoked admin on re-run", async () => {
  const t = makeTest();
  const { admin, reader, anonymous } = await setup(t);
  const claimed = await t.mutation(async (ctx) =>
    claimImportBatch(
      ctx,
      admin,
      {
        batchKey: "fixture-v1-000000000002",
        fixtureVersion: 1,
        totalRecords: 50,
        sourceManifest: manifest,
      },
      10,
    ),
  );

  await expectDenied(
    t.run(async (ctx) =>
      readAdminImportProgress(ctx, reader, {
        batchKey: claimed.batchKey,
      }),
    ),
  );
  await expectDenied(
    t.run(async (ctx) =>
      readAdminImportProgress(ctx, anonymous, {
        batchKey: claimed.batchKey,
      }),
    ),
  );
  await expectDenied(
    t.run(async (ctx) =>
      readAdminImportProgress(ctx, reader, {
        batchKey: "fixture-v1-000000000099",
      }),
    ),
  );

  const revoked = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: "subject:progress-successor",
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: "subject:progress-admin",
      createdAt: 20,
    });
    return revokeAdminRole(ctx, admin, "subject:progress-admin", 20);
  });
  assert.equal(revoked.state, "revoked");
  await expectDenied(
    t.run(async (ctx) =>
      readAdminImportProgress(ctx, admin, { batchKey: claimed.batchKey }),
    ),
  );
});

test("keeps the progress boundary local and free of public query definitions", async () => {
  const source = await readFile(
    new URL("../convex/importProgress.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:defineQuery|queryGeneric|defineMutation|mutationGeneric)\s*\(/);
  assert.doesNotMatch(
    source,
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from ["']node:https?["']/,
  );
  assert.doesNotMatch(source, /process\.env|import\.meta\.env/);

  const app = await readFile(
    new URL("../src/Rescript/App.res", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(app, /ImportProgress/);

  const ui = await readFile(
    new URL("../src/Rescript/ImportProgress.res", import.meta.url),
    "utf8",
  );
  assert.match(ui, /textContent/);
  assert.doesNotMatch(ui, /innerHTML|outerHTML|insertAdjacentHTML/);
});
