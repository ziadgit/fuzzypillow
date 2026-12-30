import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  IDENTITY_DENIALS,
  bootstrapAdminRole,
  ensureBootstrapAdminGrant,
  grantAdminRole,
  requireAdmin,
  requireAgentOwner,
  requireCommentOwner,
  requirePostOwner,
  requirePublicDisplayHandle,
  requireReader,
  requireSuggestionOwner,
  replaceAdminRole,
  resolveIdentity,
  revokeAdminRole,
} from "../.artifacts/convex/identity.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import {
  createDisplayHandle,
  createFakeIdentityResolver,
} from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "shortParagraph",
};

const makeIdentityDouble = () =>
  createFakeIdentityResolver({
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
        token: "other-token",
        principalId: "subject:other",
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

const resolverFor =
  (identityDouble, token, publicDisplayHandle) => async () => {
    const identity = await identityDouble.resolveIdentity({ token });
    if (identity === null) return null;
    return {
      subjectId: identity.principalId,
      accountState: identity.accountState,
      ...(publicDisplayHandle === undefined ? {} : { publicDisplayHandle }),
    };
  };

const insertAgent = (t, ownerSubjectId = "subject:reader") =>
  t.mutation(async (ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId,
      displayName: "Reader bot",
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    }),
  );

const insertOwnerSurfaces = async (t, agentId) => {
  const prepared = {
    articlePublicId: "0123456789abcdef",
    canonicalUrl: "https://example.com/posts/identity",
    sourceUrl: "https://example.com/posts/identity",
    title: "An identity fixture",
    domain: "example.com",
    sourceName: "Example Notes",
    status: "active",
    approvedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  return t.run(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, prepared);
    const editorPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
    const agentPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:reader",
      agentId,
      reason: "A small-web note worth sharing.",
      label: "AI",
      createdAt: 1,
      updatedAt: 1,
    });
    const commentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: "reader",
      body: "A bounded comment.",
      createdAt: 1,
    });
    const suggestionId = await ctx.db.insert("sourceSuggestions", {
      orderKey: "suggestion-order",
      submittedBy: "subject:reader",
      submittedUrl: "https://example.net/source",
      status: "pending",
      createdAt: 1,
    });
    return { articleId, editorPostId, agentPostId, commentId, suggestionId };
  });
};

const insertMissingOwnerSurfaceIds = async (t, agentId, articleId, editorPostId) =>
  t.run(async (ctx) => {
    const commentId = await insertOrderedComment(ctx, {
      postId: editorPostId,
      authorKind: "human",
      authorSubjectId: "subject:reader",
      authorDisplayHandle: "reader",
      body: "A temporary comment.",
      createdAt: 2,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:reader",
      agentId,
      reason: "A temporary share.",
      label: "AI",
      createdAt: 2,
      updatedAt: 2,
    });
    const suggestionId = await ctx.db.insert("sourceSuggestions", {
      orderKey: "suggestion-order",
      submittedBy: "subject:reader",
      submittedUrl: "https://example.net/temporary-source",
      status: "pending",
      createdAt: 2,
    });
    await ctx.db.delete("comments", commentId);
    await ctx.db.delete("posts", postId);
    await ctx.db.delete("sourceSuggestions", suggestionId);
    return { commentId, postId, suggestionId };
  });

class SimulatedTransactionConflict extends Error {}

const createRoleTransactionHarness = () => {
  let role = {
    _id: "role-admin",
    subjectId: "subject:admin",
    role: "admin",
    state: "active",
    grantSource: "bootstrap",
    createdAt: 1,
  };
  let version = 0;
  let committedWrites = 0;
  let conflicts = 0;

  const begin = () => {
    const snapshot = { ...role };
    const snapshotVersion = version;
    const pendingPatches = [];
    const pendingInserts = [];
    const ctx = {
      db: {
        query: (tableName) => ({
          withIndex: () => ({
            first: async () => null,
            unique: async () =>
              tableName === "principalRoles" && snapshot.state === "active"
                ? { ...snapshot }
                : null,
          }),
        }),
        patch: (tableName, _id, patch) => {
          if (tableName === "principalRoles") pendingPatches.push(patch);
        },
        insert: (tableName, value) => {
          pendingInserts.push({ tableName, value });
          return `${tableName}-guarded-write`;
        },
      },
    };
    return {
      ctx,
      commit: async () => {
        if (version !== snapshotVersion) {
          conflicts += 1;
          throw new SimulatedTransactionConflict();
        }
        for (const patch of pendingPatches) role = { ...role, ...patch };
        committedWrites += pendingInserts.length;
        version += 1;
      },
    };
  };

  return {
    begin,
    get committedWrites() {
      return committedWrites;
    },
    get conflicts() {
      return conflicts;
    },
    get role() {
      return { ...role };
    },
  };
};

test("defines auditable principal-role records and canonical indexes", async () => {
  const exported = JSON.parse(schema.export());
  const table = exported.tables.find(
    (entry) => entry.tableName === "principalRoles",
  );
  assert.ok(table);
  assert.deepEqual(
    table.indexes.map((index) => index.indexDescriptor),
    [
      "by_subjectId_and_role",
      "by_state_and_createdAt",
      "by_subjectId_and_role_and_state",
      "by_grantSource_and_createdAt",
    ],
  );

  const t = makeTest();
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("principalRoles", {
          subjectId: "subject:reader",
          role: "reader",
          state: "active",
          grantSource: "bootstrap",
          createdAt: 1,
        }),
      ),
    /validator|role|invalid|literal/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("principalRoles", {
          subjectId: "subject:reader",
          role: "admin",
          state: "active",
          grantSource: "bootstrap",
          grantedBy: "subject:admin",
          createdAt: 1,
        }),
      ),
    /validator|grantedBy|invalid|extra/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("principalRoles", {
          subjectId: "subject:reader",
          role: "admin",
          state: "active",
          grantSource: "admin_action",
          createdAt: 1,
        }),
      ),
    /validator|grantedBy|invalid|missing/i,
  );
  await assert.rejects(
    () =>
      t.mutation(async (ctx) =>
        ctx.db.insert("principalRoles", {
          subjectId: "subject:reader",
          role: "admin",
          state: "revoked",
          grantSource: "bootstrap",
          createdAt: 1,
          revokedAt: 2,
        }),
      ),
    /validator|revokedBy|invalid|missing/i,
  );
});

test("resolves identity, denies failures, and ignores resolver role claims", async () => {
  const t = makeTest();
  const identityDouble = makeIdentityDouble();
  const readerResolver = resolverFor(identityDouble, "reader-token");
  const adminResolver = resolverFor(identityDouble, "admin-token");
  const inactiveResolver = resolverFor(identityDouble, "inactive-token");
  const missingResolver = resolverFor(identityDouble, "missing-token");
  const failingResolver = resolverFor(
    createFakeIdentityResolver({ failureMode: "resolver_failure" }),
    "reader-token",
  );
  const forgedAdminResolver = async () => ({
    subjectId: "subject:reader",
    accountState: "active",
    roles: ["admin"],
  });

  assert.deepEqual(
    await t.run(async (ctx) => resolveIdentity(ctx, readerResolver)),
    {
      kind: "principal",
      subjectId: "subject:reader",
      accountState: "active",
    },
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireReader(ctx, readerResolver)),
    { allowed: true, subjectId: "subject:reader" },
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireReader(ctx, missingResolver)),
    IDENTITY_DENIALS.unauthenticated,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireReader(ctx, failingResolver)),
    IDENTITY_DENIALS.unauthenticated,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireReader(ctx, inactiveResolver)),
    IDENTITY_DENIALS.accountInactive,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, adminResolver)),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, forgedAdminResolver)),
    IDENTITY_DENIALS.denied,
  );

  await t.mutation(async (ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: "subject:reader",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireReader(ctx, readerResolver)),
    IDENTITY_DENIALS.denied,
  );
});

test("captures only bounded server-resolved public display handles", async () => {
  const t = makeTest();
  const identityDouble = makeIdentityDouble();
  const firstHandle = createDisplayHandle("subject:reader");
  const secondHandle = createDisplayHandle("subject:other");
  const firstResolver = resolverFor(
    identityDouble,
    "reader-token",
    firstHandle,
  );
  const secondResolver = resolverFor(
    identityDouble,
    "other-token",
    secondHandle,
  );
  const noHandleResolver = resolverFor(identityDouble, "reader-token");
  const oversizedHandleResolver = async () => ({
    subjectId: "subject:reader",
    accountState: "active",
    publicDisplayHandle: "x".repeat(65),
  });
  const subjectHandleResolver = async () => ({
    subjectId: "subject:reader",
    accountState: "active",
    publicDisplayHandle: "subject:reader",
  });
  const invalidHandles = [
    { name: "control character", value: "reader\u0000name" },
    { name: "reserved word", value: "site-admin" },
    { name: "format character", value: "reader\u200bname" },
    { name: "email-like value", value: "reader@example.com" },
    { name: "credential assignment", value: "api_key=not-public" },
    { name: "token assignment", value: "token:opaque-value" },
    { name: "client credential assignment", value: "client_secret=opaque" },
    { name: "authorization scheme", value: "Bearer opaque-value" },
    {
      name: "JWT shape",
      value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature",
    },
    {
      name: "URL credential",
      value: "https://reader:opaque@example.com/profile",
    },
    {
      name: "private key",
      value: `-----BEGIN ${"PRIVATE"} KEY-----`,
    },
  ];

  const first = await t.run(async (ctx) =>
    requirePublicDisplayHandle(ctx, firstResolver),
  );
  const second = await t.run(async (ctx) =>
    requirePublicDisplayHandle(ctx, secondResolver),
  );
  assert.deepEqual(first, {
    allowed: true,
    subjectId: "subject:reader",
    publicDisplayHandle: firstHandle,
  });
  assert.deepEqual(second, {
    allowed: true,
    subjectId: "subject:other",
    publicDisplayHandle: secondHandle,
  });
  assert.notEqual(first.publicDisplayHandle, second.publicDisplayHandle);
  assert.deepEqual(
    await t.run(async (ctx) =>
      requirePublicDisplayHandle(ctx, noHandleResolver),
    ),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requirePublicDisplayHandle(ctx, oversizedHandleResolver),
    ),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requirePublicDisplayHandle(ctx, subjectHandleResolver),
    ),
    IDENTITY_DENIALS.denied,
  );

  for (const invalidHandle of invalidHandles) {
    const invalidResolver = resolverFor(
      identityDouble,
      "reader-token",
      invalidHandle.value,
    );
    assert.deepEqual(
      await t.run(async (ctx) =>
        requirePublicDisplayHandle(ctx, invalidResolver),
      ),
      IDENTITY_DENIALS.denied,
      `${invalidHandle.name} must not be captured`,
    );
    const resolved = await t.run(async (ctx) =>
      resolveIdentity(ctx, invalidResolver),
    );
    assert.equal(resolved.kind, "principal");
    assert.equal(
      "publicDisplayHandle" in resolved,
      false,
      `${invalidHandle.name} must not be projected`,
    );
  }
});

test("derives ownership from server records with existence-hidden denials", async () => {
  const t = makeTest();
  const identityDouble = makeIdentityDouble();
  const readerResolver = resolverFor(identityDouble, "reader-token");
  const otherResolver = resolverFor(identityDouble, "other-token");
  const adminResolver = resolverFor(identityDouble, "admin-token");
  const agentId = await insertAgent(t);
  const { articleId, editorPostId, agentPostId, commentId, suggestionId } =
    await insertOwnerSurfaces(t, agentId);
  const missing = await insertMissingOwnerSurfaceIds(
    t,
    agentId,
    articleId,
    editorPostId,
  );
  const missingAgentId = await t.run(async (ctx) => {
    const id = await insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:reader",
      displayName: "Temporary bot",
      findMe: "Find small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
    await ctx.db.delete("agents", id);
    return id;
  });

  assert.deepEqual(
    await t.run(async (ctx) => requireAgentOwner(ctx, readerResolver, agentId)),
    { allowed: true, subjectId: "subject:reader" },
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAgentOwner(ctx, adminResolver, agentId)),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requireAgentOwner(ctx, otherResolver, agentId, {
        ownerSubjectId: "subject:reader",
      }),
    ),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requireCommentOwner(ctx, readerResolver, commentId),
    ),
    { allowed: true, subjectId: "subject:reader" },
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requirePostOwner(ctx, adminResolver, editorPostId),
    ),
    { allowed: true, subjectId: "subject:admin" },
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requirePostOwner(ctx, readerResolver, agentPostId),
    ),
    { allowed: true, subjectId: "subject:reader" },
  );
  assert.deepEqual(
    await t.run(async (ctx) =>
      requireSuggestionOwner(ctx, readerResolver, suggestionId),
    ),
    { allowed: true, subjectId: "subject:reader" },
  );

  const ownerCases = [
    {
      kind: "agent",
      helper: requireAgentOwner,
      existingId: agentId,
      missingId: missingAgentId,
    },
    {
      kind: "comment",
      helper: requireCommentOwner,
      existingId: commentId,
      missingId: missing.commentId,
    },
    {
      kind: "post",
      helper: requirePostOwner,
      existingId: agentPostId,
      missingId: missing.postId,
    },
    {
      kind: "suggestion",
      helper: requireSuggestionOwner,
      existingId: suggestionId,
      missingId: missing.suggestionId,
    },
  ];
  for (const ownerCase of ownerCases) {
    const existingDenial = await t.run(async (ctx) =>
      ownerCase.helper(ctx, otherResolver, ownerCase.existingId),
    );
    const missingDenial = await t.run(async (ctx) =>
      ownerCase.helper(ctx, otherResolver, ownerCase.missingId),
    );
    assert.deepEqual(
      existingDenial,
      IDENTITY_DENIALS.denied,
      `${ownerCase.kind} owner denial`,
    );
    assert.deepEqual(
      missingDenial,
      existingDenial,
      `${ownerCase.kind} existing/missing denial equivalence`,
    );
  }
});

test("bootstraps once and keeps admin grants transactional and auditable", async () => {
  const t = makeTest();
  const identityDouble = makeIdentityDouble();
  const adminResolver = resolverFor(identityDouble, "admin-token");
  const readerResolver = resolverFor(identityDouble, "reader-token");
  const targetResolver = resolverFor(identityDouble, "other-token");

  const deniedBootstrap = await t.mutation(async (ctx) =>
    bootstrapAdminRole(ctx, "subject:admin", 1, async () => false),
  );
  assert.deepEqual(deniedBootstrap, IDENTITY_DENIALS.denied);
  assert.deepEqual(
    await t.run(async (ctx) => ctx.db.query("principalRoles").take(10)),
    [],
  );

  const bootstrapAttempts = await Promise.all([
    t.mutation(async (ctx) =>
      bootstrapAdminRole(ctx, "subject:admin", 1, async () => true),
    ),
    t.mutation(async (ctx) =>
      bootstrapAdminRole(ctx, "subject:admin", 1, async () => true),
    ),
  ]);
  assert.deepEqual(bootstrapAttempts.map((grant) => grant.state).sort(), [
    "existing",
    "inserted",
  ]);
  const bootstrap = bootstrapAttempts.find(
    (grant) => grant.state === "inserted",
  );
  assert.ok(bootstrap);
  const repeatedBootstrap = await t.mutation(async (ctx) =>
    ensureBootstrapAdminGrant(ctx, "subject:admin", 2),
  );
  assert.equal(repeatedBootstrap.state, "existing");
  assert.equal(repeatedBootstrap.grantId, bootstrap.grantId);
  assert.deepEqual(
    await t.mutation(async (ctx) =>
      ensureBootstrapAdminGrant(ctx, "subject:other", 2),
    ),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, adminResolver)),
    { allowed: true, subjectId: "subject:admin" },
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, targetResolver)),
    IDENTITY_DENIALS.denied,
  );

  const grants = await Promise.all([
    t.mutation(async (ctx) =>
      grantAdminRole(ctx, adminResolver, "subject:other", 3),
    ),
    t.mutation(async (ctx) =>
      grantAdminRole(ctx, adminResolver, "subject:other", 3),
    ),
  ]);
  assert.deepEqual(grants.map((grant) => grant.state).sort(), [
    "existing",
    "inserted",
  ]);
  const activeTargetGrants = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role_and_state", (query) =>
        query
          .eq("subjectId", "subject:other")
          .eq("role", "admin")
          .eq("state", "active"),
      )
      .take(10),
  );
  assert.equal(activeTargetGrants.length, 1);

  const nonAdminGrant = await t.mutation(async (ctx) =>
    grantAdminRole(ctx, readerResolver, "subject:reader", 4),
  );
  assert.deepEqual(nonAdminGrant, IDENTITY_DENIALS.denied);
  const readerRoleRows = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role", (query) =>
        query.eq("subjectId", "subject:reader").eq("role", "admin"),
      )
      .take(10),
  );
  assert.equal(readerRoleRows.length, 0);
  assert.deepEqual(
    await t.mutation(async (ctx) =>
      revokeAdminRole(ctx, readerResolver, "subject:other", 4),
    ),
    IDENTITY_DENIALS.denied,
  );

  const revoked = await t.mutation(async (ctx) =>
    revokeAdminRole(ctx, adminResolver, "subject:other", 5),
  );
  assert.equal(revoked.state, "revoked");
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, targetResolver)),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.mutation(async (ctx) =>
      grantAdminRole(ctx, targetResolver, "subject:reader", 5),
    ),
    IDENTITY_DENIALS.denied,
  );
  const storedTargetGrant = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role", (query) =>
        query.eq("subjectId", "subject:other").eq("role", "admin"),
      )
      .first(),
  );
  assert.equal(storedTargetGrant.state, "revoked");
  assert.equal(storedTargetGrant.revokedAt, 5);
  assert.equal(storedTargetGrant.revokedBy, "subject:admin");
  assert.equal(storedTargetGrant.grantedBy, "subject:admin");

  const regranted = await t.mutation(async (ctx) =>
    grantAdminRole(ctx, adminResolver, "subject:other", 6),
  );
  assert.equal(regranted.state, "inserted");
  assert.notEqual(regranted.grantId, revoked.grantId);
  const targetHistory = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role", (query) =>
        query.eq("subjectId", "subject:other").eq("role", "admin"),
      )
      .take(10),
  );
  assert.equal(targetHistory.length, 2);
  assert.deepEqual(targetHistory.map((grant) => grant.state).sort(), [
    "active",
    "revoked",
  ]);

  const replacement = await t.mutation(async (ctx) =>
    replaceAdminRole(ctx, adminResolver, "subject:other", "subject:reader", 7),
  );
  assert.equal(replacement.allowed, true);
  assert.equal(replacement.state, "replaced");
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, targetResolver)),
    IDENTITY_DENIALS.denied,
  );
  assert.deepEqual(
    await t.run(async (ctx) => requireAdmin(ctx, readerResolver)),
    { allowed: true, subjectId: "subject:reader" },
  );
  const replacedOldGrant = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role", (query) =>
        query.eq("subjectId", "subject:other").eq("role", "admin"),
      )
      .take(10),
  );
  assert.equal(
    replacedOldGrant.find((grant) => grant.revokedAt === 7)?.revokedBy,
    "subject:admin",
  );
  const replacementGrant = await t.run(async (ctx) =>
    ctx.db
      .query("principalRoles")
      .withIndex("by_subjectId_and_role_and_state", (query) =>
        query
          .eq("subjectId", "subject:reader")
          .eq("role", "admin")
          .eq("state", "active"),
      )
      .unique(),
  );
  assert.equal(replacementGrant.grantedBy, "subject:admin");
});

test("never lands a guarded admin write when revocation races authorization", async () => {
  const harness = createRoleTransactionHarness();
  const adminResolver = async () => ({
    subjectId: "subject:admin",
    accountState: "active",
  });
  let revocationCommitted = false;
  let outcome;
  let attempts = 0;

  while (true) {
    attempts += 1;
    const transaction = harness.begin();
    const decision = await requireAdmin(transaction.ctx, adminResolver);
    if (decision.allowed) {
      if (!revocationCommitted) {
        const revocation = harness.begin();
        const revoked = await revokeAdminRole(
          revocation.ctx,
          async () => ({
            subjectId: "subject:second-admin",
            accountState: "active",
          }),
          "subject:admin",
          2,
        );
        await revocation.commit();
        assert.equal(revoked.state, "revoked");
        revocationCommitted = true;
      }
      await transaction.ctx.db.insert("sourceSuggestions", {
        orderKey: "suggestion-order",
        submittedBy: "subject:admin",
        submittedUrl: "https://example.net/guarded-write",
        status: "pending",
        createdAt: 2,
      });
    }
    try {
      await transaction.commit();
      outcome = decision;
      break;
    } catch (error) {
      if (!(error instanceof SimulatedTransactionConflict)) throw error;
    }
  }

  assert.equal(attempts, 2);
  assert.equal(harness.conflicts, 1);
  assert.equal(harness.committedWrites, 0);
  assert.deepEqual(outcome, IDENTITY_DENIALS.denied);
  assert.equal(harness.role.state, "revoked");
});

test("keeps the vendor-neutral identity boundary local and non-public", async () => {
  const source = await readFile(
    new URL("../convex/identity.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /from ["']\.\/_generated\/server["']/);
  assert.doesNotMatch(source, /\b(?:defineMutation|mutation)\s*\(/);
  assert.doesNotMatch(source, /\b(?:secret|apiKey|password)\b/i);
});
