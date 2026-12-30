import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import * as abusePolicy from "../.artifacts/convex/abusePolicy.mjs";
import {
  requestAccountClosure,
  resumeAccountClosure,
  sweepAccountClosure,
} from "../.artifacts/convex/accountClosure.mjs";
import * as agentMutations from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import * as agentQueries from "../.artifacts/convex/agentProfileQueries.mjs";
import {
  listOwnedAgentRuns,
  readOwnedAgentUsage,
  requireOwnedAgent,
} from "../.artifacts/convex/agentRunQueries.mjs";
import {
  readOwnedAgentScheduling,
  setOwnedAgentScheduling,
} from "../.artifacts/convex/agentScheduling.mjs";
import { createHumanComment } from "../.artifacts/convex/comments.mjs";
import * as deletion from "../.artifacts/convex/contentDeletion.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import * as identity from "../.artifacts/convex/identity.mjs";
import * as imports from "../.artifacts/convex/importModel.mjs";
import { readAdminImportProgress } from "../.artifacts/convex/importProgress.mjs";
import {
  listPublicFeed,
  listPublicLibrary,
} from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedContentReport,
  insertOrderedPost,
  insertOrderedViewerMute,
} from "../.artifacts/convex/publicOrder.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import * as reportReview from "../.artifacts/convex/reportReview.mjs";
import { submitReport } from "../.artifacts/convex/reports.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listShelfRecords,
  removeArticleForSource,
} from "../.artifacts/convex/sourceRemoval.mjs";
import * as suggestions from "../.artifacts/convex/sourceSuggestions.mjs";
import { seedEditorCuratedPost } from "../.artifacts/convex/starterPost.mjs";
import { PRESET_TOKENS } from "../.artifacts/convex/themeModel.mjs";
import * as themes from "../.artifacts/convex/themes.mjs";
import * as mutes from "../.artifacts/convex/viewerMutes.mjs";
import {
  readAdminAgentUsage,
  readAdminWakeConfiguration,
} from "../.artifacts/convex/wakeConfigurationView.mjs";
import { claimOwnerWake } from "../.artifacts/convex/wakeClaim.mjs";
import * as configuration from "../.artifacts/convex/wakeConfiguration.mjs";
import { requestOwnerWake } from "../.artifacts/convex/wakeOnce.mjs";
import * as recovery from "../.artifacts/convex/wakeRecovery.mjs";
import {
  listAdminRunQueue,
  readAdminQueuedRun,
} from "../.artifacts/convex/wakeRunQueue.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const leaver = "subject:leaver";
const as = (subjectId, accountState = "active", extra = {}) => async () => ({
  subjectId,
  accountState,
  publicDisplayHandle: "bounded_reader",
  ...extra,
});
const anonymous = async () => null;
const other = as("subject:other");
const admin = as("subject:admin");

const profile = {
  displayName: "Margin",
  findMe: "Find careful small-web writing.",
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
};
const policy = {
  maxAgentsPerOwner: 10,
  maxCommentsPerWindow: 10,
  commentWindowMs: 60_000,
  maxReportsPerWindow: 10,
  reportWindowMs: 60_000,
  maxSuggestionsPerWindow: 10,
  suggestionWindowMs: 60_000,
};

/** The leaver is a reader, an agent owner, a post owner, and an admin. */
const setup = (t) =>
  t.mutation(async (ctx) => {
    for (const subjectId of ["subject:admin", leaver]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: "active",
        ...(subjectId === leaver
          ? { grantSource: "admin_action", grantedBy: "subject:admin" }
          : { grantSource: "bootstrap" }),
        createdAt: 1,
      });
    }
    await abusePolicy.configureAbusePolicy(ctx, admin, policy, 1);

    const addArticle = (index) =>
      insertOrderedCandidateArticle(ctx, {
        articlePublicId: `0123456789abcde${index}`,
        canonicalUrl: `https://example.com/article/${index}`,
        sourceUrl: `https://example.com/article/${index}`,
        title: `Article ${index}`,
        domain: "example.com",
        sourceName: "Synthetic Source",
        status: "active",
        approvedAt: 1,
        createdAt: index,
        updatedAt: index,
      });
    const articleId = await addArticle(1);
    const unusedArticleId = await addArticle(2);

    const addAgent = (ownerSubjectId, displayName) =>
      insertOrderedAgent(ctx, {
        ...profile,
        displayName,
        ownerSubjectId,
        status: "active",
        createdAt: 10,
        updatedAt: 10,
      });
    const agentId = await addAgent(leaver, "Leaving agent");
    const otherAgentId = await addAgent("subject:other", "Staying agent");

    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: leaver,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const shareId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: "subject:other",
      agentId: otherAgentId,
      reason: "A careful note.",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
    const commentId = await insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: leaver,
      authorDisplayHandle: "bounded_reader",
      body: "A comment that stays until the sweep.",
      createdAt: 110,
    });
    const suggestionId = await ctx.db.insert("sourceSuggestions", {
      orderKey: "suggestion-order",
      submittedBy: leaver,
      submittedUrl: "https://example.org/suggested",
      note: "A private note.",
      status: "pending",
      createdAt: 120,
    });
    const reportId = await insertOrderedContentReport(ctx, {
      targetType: "comment",
      postId,
      commentId,
      reporterSubjectId: "subject:other",
      reason: "other",
      status: "pending",
      createdAt: 130,
    });
    // A second agent of another owner, so public reads show no muted content.
    const mutedAgentId = await addAgent("subject:other", "Muted agent");
    await insertOrderedViewerMute(ctx, {
      viewerSubjectId: leaver,
      targetAgentId: mutedAgentId,
      createdAt: 140,
    });

    const saveDraft = (timestamp) =>
      themes.saveThemeDraft(ctx, admin, { tokens: PRESET_TOKENS }, timestamp);
    await saveDraft(150);
    await themes.publishThemeDraft(ctx, admin, 151);
    await saveDraft(152);
    await themes.publishThemeDraft(ctx, admin, 153);
    await saveDraft(154);

    return {
      articleId,
      unusedArticleId,
      agentId,
      otherAgentId,
      mutedAgentId,
      postId,
      shareId,
      commentId,
      suggestionId,
      reportId,
    };
  });

const requestClosure = (t, resolver, timestamp = now) =>
  t.mutation((ctx) => requestAccountClosure(ctx, resolver, timestamp));

const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of Object.keys(schema.tables)) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });

const denialCodes = new Set(["unauthenticated", "denied", "account_inactive"]);

/** One outcome shape for boundaries that throw and helpers that return a denial. */
const outcome = async (operation) => {
  try {
    const value = await operation;
    if (value?.outcome === "blocked") return { code: value.reason };
    return value?.allowed === false ? { code: value.code } : { value };
  } catch (error) {
    const code = error.code ?? error.data?.code;
    if (code === undefined) throw error;
    return { code };
  }
};

const withArgs = (operation, args) => (ctx, resolver, ids) =>
  operation(ctx, resolver, typeof args === "function" ? args(ids) : args, now);

/**
 * Every boundary that authorizes a principal, keyed by its export name. An open
 * principal must get past authorization with the same arguments; import rows
 * then stop at validation and the wake claim at its configuration gate, which
 * `opens` names.
 */
const principalBoundaries = {
  configureAbusePolicy: { run: withArgs(abusePolicy.configureAbusePolicy, policy) },
  readAdminAbusePolicy: { run: abusePolicy.readAdminAbusePolicy },
  createOwnedAgent: { run: withArgs(agentMutations.createOwnedAgent, profile) },
  updateOwnedAgent: {
    run: withArgs(agentMutations.updateOwnedAgent, ({ agentId }) => ({
      ...profile,
      agentId,
    })),
  },
  setOwnedAgentActive: {
    run: (ctx, resolver, { agentId }) =>
      agentMutations.setOwnedAgentActive(ctx, resolver, agentId, false, now),
  },
  deleteOwnedAgent: {
    run: withArgs(agentMutations.deleteOwnedAgent, ({ agentId }) => agentId),
  },
  claimOwnerWake: {
    run: withArgs(claimOwnerWake, ({ agentId }) => ({
      agentId,
      requestKey: "wake",
    })),
    opens: "configuration_missing",
  },
  requestOwnerWake: {
    run: (ctx, resolver, { agentId }) =>
      requestOwnerWake(ctx, resolver, { agentId, requestKey: "wake" }, now, {
        providerReady: false,
        scheduleDrive: () => assert.fail("a blocked wake schedules nothing"),
      }),
    opens: "configuration_missing",
  },
  configureModel: {
    run: withArgs(configuration.configureModel, {}),
    opens: "config_invalid",
  },
  setAdminModelPause: { run: withArgs(configuration.setAdminModelPause, true) },
  setAgentDailyCap: {
    run: withArgs(configuration.setAgentDailyCap, ({ agentId }) => ({
      agentId,
      dailyActionLimit: 1,
    })),
    opens: "configuration_missing",
  },
  setUsageAccountLimit: {
    run: withArgs(configuration.setUsageAccountLimit, {}),
    opens: "account_limit_invalid",
  },
  requireOperator: { run: configuration.requireOperator },
  readAdminWakeConfiguration: {
    run: (ctx, resolver) => readAdminWakeConfiguration(ctx, resolver, now),
  },
  readAdminAgentUsage: { run: withArgs(readAdminAgentUsage, {}) },
  markCallUsageUnknown: {
    run: withArgs(recovery.markCallUsageUnknown, {}),
    opens: "recovery_invalid",
  },
  reconcileUnknownUsage: {
    run: withArgs(recovery.reconcileUnknownUsage, {}),
    opens: "reconciliation_invalid",
  },
  listAdminRunQueue: {
    run: withArgs(listAdminRunQueue, {}),
    opens: "state_invalid",
  },
  readAdminQueuedRun: { run: withArgs(readAdminQueuedRun, {}) },
  listOwnedAgents: { run: withArgs(agentQueries.listOwnedAgents, {}) },
  readOwnedAgentProfile: {
    run: withArgs(agentQueries.readOwnedAgentProfile, ({ agentId }) => agentId),
  },
  listOwnedAgentRuns: {
    run: withArgs(listOwnedAgentRuns, ({ agentId }) => ({ agentId })),
  },
  readOwnedAgentUsage: {
    run: withArgs(readOwnedAgentUsage, ({ agentId }) => agentId),
  },
  requireOwnedAgent: {
    run: withArgs(requireOwnedAgent, ({ agentId }) => agentId),
  },
  readOwnedAgentScheduling: {
    run: withArgs(readOwnedAgentScheduling, ({ agentId }) => agentId),
  },
  setOwnedAgentScheduling: {
    run: withArgs(setOwnedAgentScheduling, ({ agentId }) => ({
      agentId,
      enabled: true,
    })),
    opens: "pacing_unconfigured",
  },
  createHumanComment: {
    run: withArgs(createHumanComment, ({ postId }) => ({
      postId,
      body: "One more thought.",
    })),
  },
  deleteOwnComment: {
    run: withArgs(deletion.deleteOwnComment, ({ commentId }) => ({ commentId })),
  },
  deleteOwnPost: {
    run: withArgs(deletion.deleteOwnPost, ({ postId }) => ({ postId })),
  },
  readOwnContent: {
    run: withArgs(deletion.readOwnContent, ({ postId, commentId }) => ({
      postId,
      commentIds: [commentId],
    })),
  },
  readOwnUnfinishedErasures: { run: deletion.readOwnUnfinishedErasures },
  readModeratedUnfinishedErasures: {
    run: deletion.readModeratedUnfinishedErasures,
  },
  moderateDelete: {
    run: withArgs(deletion.moderateDelete, ({ shareId }) => ({
      targetType: "post",
      postId: shareId,
    })),
  },
  requireReader: { run: identity.requireReader },
  requirePublicDisplayHandle: { run: identity.requirePublicDisplayHandle },
  requireCommentAuthor: { run: identity.requireCommentAuthor },
  requireAdmin: { run: identity.requireAdmin },
  requireAgentOwner: {
    run: withArgs(identity.requireAgentOwner, ({ agentId }) => agentId),
  },
  requireCommentOwner: {
    run: withArgs(identity.requireCommentOwner, ({ commentId }) => commentId),
  },
  requirePostOwner: {
    run: withArgs(identity.requirePostOwner, ({ postId }) => postId),
  },
  requireSuggestionOwner: {
    run: withArgs(
      identity.requireSuggestionOwner,
      ({ suggestionId }) => suggestionId,
    ),
  },
  grantAdminRole: { run: withArgs(identity.grantAdminRole, "subject:new-admin") },
  revokeAdminRole: { run: withArgs(identity.revokeAdminRole, "subject:admin") },
  resumeAccountClosure: {
    run: withArgs(resumeAccountClosure, { subjectId: "subject:other" }),
    opens: "target_not_available",
  },
  replaceAdminRole: {
    run: (ctx, resolver) =>
      identity.replaceAdminRole(
        ctx,
        resolver,
        "subject:admin",
        "subject:new-admin",
        now,
      ),
  },
  ...Object.fromEntries(
    [
      "claimImportBatch",
      "resumeImportBatch",
      "readImportBatch",
      "importChunk",
      "completeImportBatch",
      "markImportBatchFailed",
      "cancelImportBatch",
      "withdrawArticlesBySource",
    ].map((name) => [
      name,
      { run: withArgs(imports[name], {}), opens: "invalid_input" },
    ]),
  ),
  withdrawArticle: {
    run: withArgs(imports.withdrawArticle, ({ unusedArticleId }) => ({
      articleId: unusedArticleId,
      reason: "editorial",
    })),
  },
  removeArticleForSource: {
    run: withArgs(removeArticleForSource, ({ unusedArticleId }) => ({
      articleId: unusedArticleId,
    })),
  },
  listShelfRecords: { run: withArgs(listShelfRecords, {}) },
  readLatestImportBatch: { run: imports.readLatestImportBatch },
  readAdminImportProgress: { run: readAdminImportProgress },
  listPendingReports: { run: withArgs(reportReview.listPendingReports, {}) },
  reviewReport: {
    run: withArgs(reportReview.reviewReport, ({ reportId }) => ({
      reportId,
      disposition: "dismiss",
      resolutionNote: "No action needed.",
    })),
  },
  setRenameHold: {
    run: withArgs(reportReview.setRenameHold, ({ agentId }) => ({ agentId })),
  },
  requireContentRename: {
    run: withArgs(reportReview.requireContentRename, ({ shareId }) => ({
      targetType: "post",
      postId: shareId,
    })),
  },
  submitReport: {
    run: withArgs(submitReport, ({ shareId }) => ({
      targetType: "post",
      postId: shareId,
      reason: "spam",
    })),
  },
  submitSourceSuggestion: {
    run: withArgs(suggestions.submitSourceSuggestion, {
      submittedUrl: "https://example.org/another",
    }),
  },
  reviewSourceSuggestion: {
    run: withArgs(suggestions.reviewSourceSuggestion, ({ suggestionId }) => ({
      suggestionId,
      decision: "reject",
    })),
  },
  seedEditorCuratedPost: {
    run: withArgs(seedEditorCuratedPost, ({ unusedArticleId }) => ({
      articleId: unusedArticleId,
    })),
  },
  readAdminThemeDraft: { run: themes.readAdminThemeDraft },
  saveThemeDraft: {
    run: withArgs(themes.saveThemeDraft, { tokens: PRESET_TOKENS }),
  },
  discardThemeDraft: { run: themes.discardThemeDraft },
  publishThemeDraft: {
    run: (ctx, resolver) => themes.publishThemeDraft(ctx, resolver, now),
  },
  listThemeVersions: { run: withArgs(themes.listThemeVersions, {}) },
  revertThemeToVersion: {
    run: withArgs(themes.revertThemeToVersion, { targetVersionNumber: 1 }),
  },
  setViewerMute: {
    run: withArgs(mutes.setViewerMute, ({ otherAgentId }) => ({
      targetAgentId: otherAgentId,
      muted: true,
    })),
  },
  muteContentAuthor: {
    run: withArgs(mutes.muteContentAuthor, ({ shareId }) => ({
      targetType: "post",
      postId: shareId,
    })),
  },
  listMySourceSuggestions: {
    run: withArgs(suggestions.listMySourceSuggestions, {}),
  },
  listSuggestionQueue: { run: withArgs(suggestions.listSuggestionQueue, {}) },
  withdrawSourceSuggestion: {
    run: withArgs(suggestions.withdrawSourceSuggestion, ({ suggestionId }) => ({
      suggestionId,
    })),
  },
  listMyMutes: { run: withArgs(mutes.listMyMutes, {}) },
};

/** Resolver-taking exports that are not principal-gated, and why. */
const ungated = {
  resolveIdentity: "resolves identity without authorizing",
  requestAccountClosure: "the closure request itself",
  createMuteCheck: "public reads fall back to the anonymous view",
  listPublicFeed: "public read",
  listPublicThread: "public read",
};

afterEach(() =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  }),
);

test("a first request adds one closure row and changes nothing else", async () => {
  const t = makeTest();
  await setup(t);
  const before = await snapshot(t);

  assert.deepEqual(await requestClosure(t, as(leaver)), {
    subjectId: leaver,
    state: "closure_requested",
    identityClosure: "pending",
  });

  const after = await snapshot(t);
  assert.deepEqual({ ...after, accountClosures: [] }, before);
  assert.equal(after.accountClosures.length, 1);
  const { _id, _creationTime, ...row } = after.accountClosures[0];
  assert.deepEqual(row, {
    subjectId: leaver,
    state: "closure_requested",
    identityClosure: "pending",
    progress: { stage: "not_started", processed: 0 },
    requestedAt: now,
    updatedAt: now,
  });
});

test("repeat and concurrent requests return the one row unchanged", async () => {
  const t = makeTest();
  const results = await Promise.all([
    requestClosure(t, as(leaver), now),
    requestClosure(t, as(leaver), now + 1),
  ]);
  assert.deepEqual(results[0], results[1]);
  const before = await snapshot(t);
  assert.equal(before.accountClosures.length, 1);

  assert.deepEqual(
    await t.run((ctx) => identity.requireReader(ctx, as(leaver))),
    { allowed: false, code: "denied" },
  );
  assert.deepEqual(await requestClosure(t, as(leaver), now + 2), results[0]);
  assert.deepEqual(await snapshot(t), before);
});

test("a repeat request reports the progress already recorded", async () => {
  for (const [state, identityClosure] of [
    ["content_swept", "pending"],
    ["content_swept", "unsupported"],
    ["closed", "completed"],
  ]) {
    const t = makeTest();
    await t.mutation((ctx) =>
      ctx.db.insert("accountClosures", {
        subjectId: leaver,
        state,
        identityClosure,
        progress: { stage: "complete", processed: 0 },
        requestedAt: 1,
        updatedAt: 2,
      }),
    );
    const before = await snapshot(t);
    assert.deepEqual(await requestClosure(t, as(leaver)), {
      subjectId: leaver,
      state,
      identityClosure,
    });
    assert.deepEqual(await snapshot(t), before);
  }
});

test("only the resolved active principal can be closed", async () => {
  const t = makeTest();
  await setup(t);
  const before = await snapshot(t);
  for (const [resolver, code] of [
    [anonymous, "unauthenticated"],
    [
      async () => {
        throw new Error("identity provider unavailable");
      },
      "unauthenticated",
    ],
    [as(""), "unauthenticated"],
    [as("x".repeat(257)), "unauthenticated"],
    [as(leaver, "suspended"), "unauthenticated"],
    [as(leaver, "inactive"), "account_inactive"],
  ]) {
    await assert.rejects(requestClosure(t, resolver), (error) => {
      assert.equal(error.data.code, code);
      return true;
    });
    assert.deepEqual(await snapshot(t), before);
  }

  // Extra identity fields never reach the row, and no argument names a subject.
  assert.equal(requestAccountClosure.length, 3);
  await requestClosure(
    t,
    as("subject:other", "active", {
      targetSubjectId: leaver,
      state: "closed",
      identityClosure: "completed",
      role: "admin",
    }),
  );
  const { accountClosures } = await snapshot(t);
  assert.deepEqual(
    accountClosures.map(({ subjectId, state }) => ({ subjectId, state })),
    [{ subjectId: "subject:other", state: "closure_requested" }],
  );
});

const grantAdmins = (t, ...subjectIds) =>
  t.mutation(async (ctx) => {
    for (const subjectId of subjectIds) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: "active",
        grantSource: "admin_action",
        grantedBy: "subject:founder",
        createdAt: 1,
      });
    }
  });

test("the only active admin is refused and nothing is written", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver);
  const before = await snapshot(t);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await outcome(requestClosure(t, as(leaver))), {
      code: "last_admin",
    });
    assert.deepEqual(await snapshot(t), before);
  }
  assert.equal(
    (await t.run((ctx) => identity.requireAdmin(ctx, as(leaver)))).allowed,
    true,
  );

  // A reader is unaffected, and a new admin lifts the refusal.
  assert.equal((await requestClosure(t, other)).state, "closure_requested");
  const granted = await t.mutation((ctx) =>
    identity.grantAdminRole(ctx, as(leaver), "subject:admin", now),
  );
  assert.equal(granted.state, "inserted");
  assert.equal(
    (await requestClosure(t, as(leaver))).state,
    "closure_requested",
  );
});

test("a revoked admin neither counts nor is refused", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver, "subject:admin");
  await t.mutation((ctx) =>
    identity.revokeAdminRole(ctx, admin, leaver, now),
  );
  assert.deepEqual(await outcome(requestClosure(t, admin)), {
    code: "last_admin",
  });
  assert.equal(
    (await requestClosure(t, as(leaver))).state,
    "closure_requested",
  );
});

test("two admins closing at once leave exactly one", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver, "subject:admin");
  const results = await Promise.all([
    outcome(requestClosure(t, as(leaver))),
    outcome(requestClosure(t, admin)),
  ]);
  assert.deepEqual(
    results.map(({ code }) => code).sort(),
    ["last_admin", undefined],
  );
  assert.equal((await snapshot(t)).accountClosures.length, 1);
});

test("a closed admin does not count, before or after the grant is revoked", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver, "subject:admin");
  const first = await requestClosure(t, as(leaver));
  const roles = (await snapshot(t)).principalRoles;
  assert.ok(roles.every(({ state }) => state === "active"));
  assert.deepEqual(await outcome(requestClosure(t, admin)), {
    code: "last_admin",
  });
  // The closed admin's own repeat still answers instead of being refused.
  assert.deepEqual(await requestClosure(t, as(leaver), now + 1), first);

  let state = "closure_requested";
  for (let chunk = 0; chunk < 20 && state === "closure_requested"; chunk += 1) {
    ({ state } = await t.mutation((ctx) =>
      sweepAccountClosure(ctx, leaver, now + 2),
    ));
  }
  assert.equal(state, "content_swept");
  assert.deepEqual(await outcome(requestClosure(t, admin)), {
    code: "last_admin",
  });
});

test("an admin scan that reaches its bound refuses", async () => {
  const t = makeTest();
  const closedAdmins = Array.from(
    { length: safetyLimits.MAX_ACTIVE_ADMIN_SCAN },
    (_, index) => `subject:closed-${index}`,
  );
  await grantAdmins(t, ...closedAdmins, leaver, "subject:admin");
  await t.mutation(async (ctx) => {
    for (const subjectId of closedAdmins) {
      await ctx.db.insert("accountClosures", {
        subjectId,
        state: "closure_requested",
        identityClosure: "pending",
        progress: { stage: "not_started", processed: 0 },
        requestedAt: 1,
        updatedAt: 1,
      });
    }
  });
  assert.deepEqual(await outcome(requestClosure(t, as(leaver))), {
    code: "last_admin",
  });
  // Self-revocation shares the bound; revoking someone else never scans.
  assert.deepEqual(await revokeAdmin(t, as(leaver), leaver), lastAdminRefusal);
  assert.equal(
    (await revokeAdmin(t, as(leaver), closedAdmins[0])).state,
    "revoked",
  );
});

const revokeAdmin = (t, resolver, subjectId) =>
  t.mutation((ctx) => identity.revokeAdminRole(ctx, resolver, subjectId, now));

const lastAdminRefusal = {
  allowed: false,
  code: "last_admin",
  message:
    "Another active admin is needed before this admin role can be removed.",
};

/** Admins who can still act: an active grant and no closure request. */
const activeAdmins = async (t) => {
  const { principalRoles, accountClosures } = await snapshot(t);
  const closed = new Set(accountClosures.map(({ subjectId }) => subjectId));
  return principalRoles
    .filter(({ state, subjectId }) => state === "active" && !closed.has(subjectId))
    .map(({ subjectId }) => subjectId);
};

test("the only active admin cannot revoke their own grant", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver);
  const before = await snapshot(t);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(
      await revokeAdmin(t, as(leaver), leaver),
      lastAdminRefusal,
    );
    assert.deepEqual(await snapshot(t), before);
  }
  // Callers who are not admins learn nothing about how many admins remain.
  for (const [resolver, code] of [
    [other, "denied"],
    [anonymous, "unauthenticated"],
    [as(leaver, "inactive"), "account_inactive"],
  ]) {
    assert.deepEqual(await revokeAdmin(t, resolver, leaver), {
      allowed: false,
      code,
    });
  }
  assert.deepEqual(await snapshot(t), before);
});

test("either of two admins can be revoked, by themselves or the other", async () => {
  for (const actor of ["subject:admin", leaver]) {
    const t = makeTest();
    await grantAdmins(t, leaver, "subject:admin");
    const revoked = await revokeAdmin(t, as(actor), leaver);
    assert.equal(revoked.allowed, true);
    assert.equal(revoked.state, "revoked");
    const row = (await snapshot(t)).principalRoles.find(
      ({ subjectId }) => subjectId === leaver,
    );
    assert.equal(row.state, "revoked");
    assert.equal(row.revokedAt, now);
    assert.equal(row.revokedBy, actor);
    assert.deepEqual(await activeAdmins(t), ["subject:admin"]);
    assert.deepEqual(
      await revokeAdmin(t, admin, "subject:admin"),
      lastAdminRefusal,
    );
  }
});

test("concurrent revocations leave exactly one active admin", async () => {
  for (const [targets, refusal] of [
    [[leaver, "subject:admin"], "last_admin"],
    [["subject:admin", leaver], "denied"],
  ]) {
    const t = makeTest();
    await grantAdmins(t, leaver, "subject:admin");
    const results = await Promise.all([
      outcome(revokeAdmin(t, as(leaver), targets[0])),
      outcome(revokeAdmin(t, admin, targets[1])),
    ]);
    assert.deepEqual(
      results.map(({ code }) => code).sort(),
      [refusal, undefined],
    );
    assert.equal((await activeAdmins(t)).length, 1);
  }
});

test("a revocation racing a closure request leaves one active admin", async () => {
  for (const target of ["subject:admin", leaver]) {
    for (const closureFirst of [true, false]) {
      const t = makeTest();
      await grantAdmins(t, leaver, "subject:admin");
      const closure = () => outcome(requestClosure(t, as(leaver)));
      const revocation = () => outcome(revokeAdmin(t, admin, target));
      const results = await Promise.all(
        closureFirst ? [closure(), revocation()] : [revocation(), closure()],
      );
      const [closureResult, revocationResult] = closureFirst
        ? results
        : results.toReversed();
      if (target === leaver) {
        // Both remove the same admin, so both can succeed.
        assert.equal(closureResult.code, undefined);
        assert.equal(revocationResult.code, undefined);
        assert.deepEqual(await activeAdmins(t), ["subject:admin"]);
      } else {
        assert.equal(closureResult.code, closureFirst ? undefined : "last_admin");
        assert.equal(
          revocationResult.code,
          closureFirst ? "last_admin" : undefined,
        );
        assert.equal((await activeAdmins(t)).length, 1);
      }
    }
  }
});

test("a closed admin's unrevoked grant does not allow a self-revocation", async () => {
  const t = makeTest();
  await grantAdmins(t, leaver, "subject:admin");
  await requestClosure(t, as(leaver));
  const before = await snapshot(t);
  assert.ok(before.principalRoles.every(({ state }) => state === "active"));
  assert.deepEqual(
    await revokeAdmin(t, admin, "subject:admin"),
    lastAdminRefusal,
  );
  assert.deepEqual(await snapshot(t), before);

  // The closed admin's own grant can still be revoked, and a new admin lifts it.
  assert.equal((await revokeAdmin(t, admin, leaver)).state, "revoked");
  await grantAdmins(t, "subject:other");
  assert.equal((await revokeAdmin(t, admin, "subject:admin")).state, "revoked");
  assert.deepEqual(await activeAdmins(t), ["subject:other"]);
});

test("an inactive principal with a closure row still writes nothing", async () => {
  const t = makeTest();
  await requestClosure(t, as(leaver));
  const before = await snapshot(t);
  assert.deepEqual(
    await outcome(requestClosure(t, as(leaver, "inactive"), now + 1)),
    { code: "account_inactive" },
  );
  assert.deepEqual(await snapshot(t), before);
});

test("the denial table covers every boundary that takes a resolver", async () => {
  const directory = new URL("../convex/", import.meta.url);
  const found = new Set();
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".ts")) continue;
    const source = await readFile(new URL(file, directory), "utf8");
    for (const [, name, parameters] of source.matchAll(
      /export const (\w+) = (?:async )?(?:<\w+>)?\(([^)]*)\)/g,
    )) {
      if (parameters.includes("IdentityResolver")) found.add(name);
    }
    // A published mutation without the resolver would escape the scan above.
    for (const [block, name] of source.matchAll(
      /export const (\w+) = mutationGeneric\(\{[\s\S]*?\n\}\);/g,
    )) {
      assert.match(block, /workOsIdentityResolver/, `${file} ${name}`);
    }
  }
  assert.deepEqual(
    [...found].sort(),
    [...Object.keys(principalBoundaries), ...Object.keys(ungated)].sort(),
  );
});

for (const [name, { run, opens }] of Object.entries(principalBoundaries)) {
  test(`${name} is open before the request and denied after it`, async () => {
    const open = makeTest();
    const openIds = await setup(open);
    const allowed = await outcome(
      open.mutation((ctx) => run(ctx, as(leaver), openIds)),
    );
    assert.equal(allowed.code, opens);
    assert.ok(!denialCodes.has(allowed.code));

    const t = makeTest();
    const ids = await setup(t);
    await requestClosure(t, as(leaver));
    const before = await snapshot(t);
    assert.deepEqual(
      await outcome(t.mutation((ctx) => run(ctx, as(leaver), ids))),
      { code: "denied" },
    );
    assert.deepEqual(await snapshot(t), before);
  });
}

test("a write racing the request lands before it or not at all", async () => {
  for (const closureFirst of [true, false]) {
    const t = makeTest();
    const { postId } = await setup(t);
    const comment = () =>
      outcome(
        t.mutation((ctx) =>
          createHumanComment(
            ctx,
            as(leaver),
            { postId, body: "Racing the closure." },
            now,
          ),
        ),
      );
    const closure = () => requestClosure(t, as(leaver));
    const results = await Promise.all(
      closureFirst ? [closure(), comment()] : [comment(), closure()],
    );
    const written = results[closureFirst ? 1 : 0];
    const { comments, accountClosures } = await snapshot(t);
    assert.equal(accountClosures.length, 1);
    assert.equal(comments.length, written.code === undefined ? 2 : 1);
    assert.deepEqual(await comment(), { code: "denied" });
  }
});

test("admins, other principals, and public reads are unaffected", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const publicFrames = (resolver) =>
    t.query(async (ctx) => ({
      feed: await listPublicFeed(ctx, {}, resolver),
      library: await listPublicLibrary(ctx, {}),
      thread: await listPublicThread(ctx, { postId: ids.postId }, resolver),
      theme: await themes.readPublishedTheme(ctx),
    }));
  const before = await publicFrames(anonymous);
  await requestClosure(t, as(leaver));

  for (const resolver of [anonymous, other, admin, as(leaver)]) {
    assert.deepEqual(await publicFrames(resolver), before);
  }
  assert.doesNotMatch(JSON.stringify(before), /closure|subject:/);

  for (const name of ["createHumanComment", "submitSourceSuggestion", "listMyMutes"]) {
    const result = await outcome(
      t.mutation((ctx) => principalBoundaries[name].run(ctx, other, ids)),
    );
    assert.equal(result.code, undefined, name);
  }
  // An admin can still moderate the closed principal's content and grant.
  const moderated = await outcome(
    t.mutation((ctx) =>
      deletion.moderateDelete(
        ctx,
        admin,
        { targetType: "comment", postId: ids.postId, commentId: ids.commentId },
        now,
      ),
    ),
  );
  assert.equal(moderated.code, undefined);
  const revoked = await t.mutation((ctx) =>
    identity.revokeAdminRole(ctx, admin, leaver, now),
  );
  assert.equal(revoked.state, "revoked");
});

test("the request stays unpublished", async () => {
  const source = await readFile(
    new URL("../convex/accountClosure.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /(?:query|mutation|action)Generic|httpAction/i);
});
