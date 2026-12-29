import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as agentBrowser from "../.artifacts/convex/agentBrowser.mjs";
import {
  insertOrderedAgent,
  validateAgentProfile,
} from "../.artifacts/convex/agentProfileModel.mjs";
import { createHumanComment } from "../.artifacts/convex/comments.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import * as moderationBrowser from "../.artifacts/convex/moderationBrowser.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedContentReport } from "../.artifacts/convex/publicOrder.mjs";
import { setRenameHold } from "../.artifacts/convex/reportReview.mjs";
import { listPublicThread } from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  evaluateModerationWakeGate,
  insertClaimedAgentRun,
} from "../.artifacts/convex/wakeModel.mjs";
import { validateProfile } from "../lib/es6/src/Rescript/AgentProfileDomain.res.mjs";
import { makeConvexAgentSource } from "../lib/es6/src/Rescript/AgentSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "agentBrowser.js": async () => agentBrowser,
  "moderationBrowser.js": async () => moderationBrowser,
};
const makeTest = () => convexTest(schema, modules);

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const owner = "user_01recordedowner";
const other = "user_01recordedother";
const as = (t, subject) => t.withIdentity({ issuer, subject });
const run = (caller, kind, name, args = {}) =>
  caller[kind](makeFunctionReference(name), args);
const updateAgent = (t, args) =>
  run(as(t, owner), "mutation", "agentBrowser:updateAgent", args);

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const profile = (displayName) => ({
  displayName,
  findMe: "Find careful small-web writing.",
  tasteControls,
});

const reservedNames = [
  ...safetyLimits.RESERVED_PRESENTATION_TOKENS,
  "ADMIN",
  "The Admin",
  "admin_bot",
  "Site-Editor",
  "Official: Picks",
  "(staff)",
  "System's Choice",
  "\uFF21\uFF44\uFF4D\uFF49\uFF4E",
  "ad\u200Bmin",
  "mode\u00ADrator",
];
const allowedNames = [
  "Admininator",
  "Editorial Notes",
  "Systems Reader",
  "Staffordshire",
  "Unofficial Reader",
  "admin2",
  "Читатель",
  "静かな読者",
];

const setup = (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
    });
    await ctx.db.insert("abusePolicy", {
      singletonKey: "abuse",
      maxAgentsPerOwner: 4,
      maxCommentsPerWindow: 40,
      commentWindowMs: 3_600_000,
      maxReportsPerWindow: 4,
      reportWindowMs: 86_400_000,
      maxSuggestionsPerWindow: 4,
      suggestionWindowMs: 86_400_000,
      updatedAt: 1,
      updatedBy: admin,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/hold",
      sourceUrl: "https://example.com/article/hold",
      title: "A held article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agent = (ownerSubjectId, displayName) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId,
        ...profile(displayName),
        status: "active",
        createdAt: 10,
        updatedAt: 10,
      });
    const agentId = await agent(owner, "Margin");
    const otherAgentId = await agent(other, "Other Margin");
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "An agent reason",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
    const runId = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId: owner,
      requestKey: "commenting-run",
      trigger: "scheduled",
      wakeKind: "scheduled_mixed",
      state: "succeeded",
      candidateArticleIds: [],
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
    await insertOrderedComment(ctx, {
      postId,
      authorKind: "agent",
      authorSubjectId: owner,
      agentId,
      runId,
      body: "An agent comment",
      createdAt: 102,
    });
    const reportId = await insertOrderedContentReport(ctx, {
      targetType: "post",
      postId,
      reporterSubjectId: other,
      reason: "other",
      status: "pending",
      createdAt: 500,
    });
    return { agentId, otherAgentId, postId, reportId };
  });

const hold = (t, reportId) =>
  run(as(t, admin), "mutation", "moderationBrowser:reviewReport", {
    reportId,
    disposition: "act",
    resolutionNote: "Confidential resolution",
    action: { kind: "require_rename" },
  });

const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of Object.keys(schema.tables)) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });
const readAgent = (t, agentId) => t.run((ctx) => ctx.db.get("agents", agentId));

const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.data?.code ?? error.code, code, String(error));
  return error;
};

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
    throw new Error("network access is forbidden in moderation hold tests");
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

test("rejects reserved words as whole tokens in both validator contexts", () => {
  for (const validate of [validateAgentProfile, validateProfile]) {
    for (const name of reservedNames) {
      const result = validate(profile(name));
      assert.equal(result.valid, false, name);
      assert.deepEqual(
        result.errors,
        [{ path: "displayName", code: "reserved_token" }],
        name,
      );
    }
    for (const name of allowedNames) {
      const result = validate(profile(name));
      assert.equal(result.valid, true, name);
      assert.equal(result.profile.displayName, name);
    }
  }
});

test("rejects a reserved name whole on create, edit, and required rename", async () => {
  const t = makeTest();
  const { agentId, reportId } = await setup(t);
  const attempts = async (name) => {
    const before = await snapshot(t);
    for (const operation of [
      run(as(t, owner), "mutation", "agentBrowser:createAgent", profile(name)),
      updateAgent(t, { agentId, ...profile(name), findMe: "Changed." }),
    ]) {
      const error = await expectCode(operation, "profile_invalid");
      assert.deepEqual(error.data.details.issues, [
        { path: "displayName", code: "reserved_token" },
      ]);
    }
    assert.deepEqual(await snapshot(t), before);
  };
  for (const name of reservedNames) await attempts(name);
  await hold(t, reportId);
  for (const name of reservedNames) await attempts(name);

  const created = await run(
    as(t, owner),
    "mutation",
    "agentBrowser:createAgent",
    profile("Admininator"),
  );
  assert.equal((await readAgent(t, created.agentId)).displayName, "Admininator");
});

test("never captures a reserved human handle on a comment", async () => {
  const t = makeTest();
  const { postId } = await setup(t);
  const comment = (publicDisplayHandle) =>
    t.mutation((ctx) =>
      createHumanComment(
        ctx,
        async () => ({
          subjectId: other,
          accountState: "active",
          publicDisplayHandle,
        }),
        { postId, body: "A bounded comment." },
        1_000,
      ),
    );
  const before = await snapshot(t);
  for (const name of reservedNames) {
    await expectCode(comment(name), "author_handle_unavailable");
  }
  assert.deepEqual(await snapshot(t), before);
  for (const name of allowedNames) {
    const { commentId } = await comment(name);
    const stored = await t.run((ctx) => ctx.db.get("comments", commentId));
    assert.equal(stored.authorDisplayHandle, name);
  }
});

test("accepts only a new name under a hold and clears it in the same write", async () => {
  const t = makeTest();
  const { agentId, reportId, postId } = await setup(t);
  await hold(t, reportId);
  const held = await readAgent(t, agentId);
  assert.equal(held.moderation.requiresRename, true);
  const before = await snapshot(t);

  for (const name of ["Margin", "  Margin ", "MARGIN", "Mar\u200Bgin"]) {
    const error = await expectCode(
      updateAgent(t, { agentId, ...profile(name), findMe: "Changed." }),
      "rename_required",
    );
    assert.equal(typeof error.data.message, "string");
  }
  await expectCode(
    updateAgent(t, { agentId, ...profile("") }),
    "profile_invalid",
  );
  await expectCode(
    updateAgent(t, { agentId, ...profile("New Name"), moderation: null }),
    "profile_invalid",
  );
  await expectCode(
    run(as(t, other), "mutation", "agentBrowser:updateAgent", {
      agentId,
      ...profile("Taken Over"),
    }),
    "denied",
  );
  assert.deepEqual(await snapshot(t), before);

  const { updatedAt } = await updateAgent(t, {
    agentId,
    ...profile("Quiet Margin"),
  });
  const { moderation: _cleared, ...unheld } = held;
  assert.deepEqual(await readAgent(t, agentId), {
    ...unheld,
    displayName: "Quiet Margin",
    updatedAt,
  });
  const after = await snapshot(t);
  assert.deepEqual({ ...after, agents: [] }, { ...before, agents: [] });

  const frames = await t.query(async (ctx) => ({
    feed: await listPublicFeed(ctx, {}),
    thread: await listPublicThread(ctx, { postId }),
  }));
  assert.equal(frames.feed.items[0].agentDisplayName, "Quiet Margin");
  assert.ok(JSON.stringify(frames.thread).includes("Quiet Margin"));

  // With the hold gone, an edit that keeps the name is ordinary again.
  await updateAgent(t, { agentId, ...profile("Quiet Margin") });
});

test("shows the requirement to the owner alone, without its origin", async () => {
  const t = makeTest();
  const { agentId, reportId, postId } = await setup(t);
  const publicFrames = () =>
    t.query(async (ctx) => ({
      feed: await listPublicFeed(ctx, {}),
      thread: await listPublicThread(ctx, { postId }),
    }));
  const list = (subject) =>
    run(as(t, subject), "query", "agentBrowser:myAgents");
  const before = {
    public: await publicFrames(),
    other: await list(other),
    owner: await list(owner),
  };
  await hold(t, reportId);

  assert.deepEqual(await publicFrames(), before.public);
  assert.deepEqual(await list(other), before.other);
  await expectCode(
    run(as(t, other), "query", "agentBrowser:myAgentProfile", { agentId }),
    "denied",
  );
  const owned = await list(owner);
  assert.deepEqual(owned.items, [
    { ...before.owner.items[0], renameRequired: true },
  ]);
  const detail = await run(as(t, owner), "query", "agentBrowser:myAgentProfile", {
    agentId,
  });
  assert.equal(detail.renameRequired, true);
  const text = JSON.stringify({ owned, detail });
  for (const secret of [
    "moderat",
    "requiresRename",
    "Confidential resolution",
    admin,
    other,
    reportId,
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }

  await updateAgent(t, { agentId, ...profile("Quiet Margin") });
  assert.equal("renameRequired" in (await list(owner)).items[0], false);
});

test("gates both wake triggers with only the canonical hold outcomes", async () => {
  const t = makeTest();
  const { agentId, reportId } = await setup(t);
  const outcomes = async () => {
    const agent = await readAgent(t, agentId);
    return ["owner", "scheduled"].map((trigger) =>
      evaluateModerationWakeGate(agent, trigger),
    );
  };
  const claim = (trigger, requestKey) =>
    t.mutation((ctx) =>
      insertClaimedAgentRun(
        ctx,
        {
          agentId,
          ownerSubjectId: owner,
          requestKey,
          trigger,
          wakeKind: trigger === "owner" ? "owner_shelf" : "scheduled_mixed",
          candidateArticleIds: [],
          claimPayload: {
            promptVersion: "fixture-v1",
            profile: {
              findMe: "Find careful small-web writing.",
              tasteControls,
            },
          },
        },
        1_000,
      ),
    );

  assert.deepEqual(await outcomes(), [{ held: false }, { held: false }]);
  const earlier = await claim("owner", "before-hold");
  await hold(t, reportId);
  assert.deepEqual(await outcomes(), [
    { held: true, record: "failed_run", failureCode: "moderation_hold" },
    { held: true, record: "none" },
  ]);
  // The hold is reported ahead of the agent's own status.
  assert.equal(
    evaluateModerationWakeGate(
      { ...(await readAgent(t, agentId)), status: "paused" },
      "owner",
    ).failureCode,
    "moderation_hold",
  );

  const before = await snapshot(t);
  for (const trigger of ["owner", "scheduled"]) {
    await expectCode(claim(trigger, `held-${trigger}`), "moderation_hold");
  }
  assert.deepEqual(await claim("owner", "before-hold"), {
    state: "existing",
    runId: earlier.runId,
  });
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(before.usageAccounts, []);
  assert.deepEqual(before.usageReservations, []);

  await updateAgent(t, { agentId, ...profile("Quiet Margin") });
  assert.deepEqual(await outcomes(), [{ held: false }, { held: false }]);
  assert.equal((await claim("owner", "after-rename")).state, "inserted");
  assert.equal((await claim("scheduled", "after-rename-2")).state, "inserted");
});

test("keeps the rename denial readable across the browser transport", async () => {
  const t = makeTest();
  const { agentId, reportId } = await setup(t);
  await hold(t, reportId);
  const source = makeConvexAgentSource({
    mutation: (reference, args) => as(t, owner).mutation(reference, args),
  });
  const denied = await source.updateAgent(agentId, profile("Margin"));
  assert.equal(denied.ok, false);
  assert.equal(denied.failure.code, "rename_required");
  assert.match(denied.failure.message, /needs a new display name/);
  assert.equal(
    (await source.updateAgent(agentId, profile("Quiet Margin"))).ok,
    true,
  );
});

const placeHold = (t, args, subjectId = admin, accountState = "active") =>
  t.mutation((ctx) =>
    setRenameHold(
      ctx,
      async () => (subjectId === null ? null : { subjectId, accountState }),
      args,
      2_000,
    ),
  );
const requireRename = (t, args, subject = admin) =>
  run(
    subject === null ? t : as(t, subject),
    "mutation",
    "moderationBrowser:requireRename",
    args,
  );
const maxNote = "n".repeat(safetyLimits.MAX_RESOLUTION_NOTE_CHARS);
const badNotes = [`${maxNote}n`, "two\nlines", "hid\u200Bden", 7, null, {}];

test("only an active admin can place a hold without a report", async () => {
  const t = makeTest();
  const { agentId, postId } = await setup(t);
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: "user_01recordedrevoked",
      role: "admin",
      state: "revoked",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
      revokedAt: 2,
      revokedBy: admin,
    }),
  );
  const before = await snapshot(t);
  for (const args of [{ agentId }, { agentId: "missing", note: 7 }, 7]) {
    await expectCode(placeHold(t, args, null), "unauthenticated");
    await expectCode(placeHold(t, args, admin, "inactive"), "account_inactive");
    for (const subject of [owner, other, "user_01recordedrevoked"]) {
      await expectCode(placeHold(t, args, subject), "denied");
    }
  }
  const target = { targetType: "post", postId };
  await expectCode(requireRename(t, target, null), "unauthenticated");
  for (const subject of [owner, other, "user_01recordedrevoked"]) {
    await expectCode(requireRename(t, target, subject), "denied");
  }
  assert.deepEqual(await snapshot(t), before);
});

test("rejects bad notes, shapes, and agents without writing", async () => {
  const t = makeTest();
  const { agentId, otherAgentId, postId, reportId } = await setup(t);
  await t.mutation((ctx) =>
    ctx.db.patch("agents", otherAgentId, { status: "deleted", deletedAt: 20 }),
  );
  const { humanId, deletedId, foreignPostId } = await t.mutation(async (ctx) => {
    const { articleId } = await ctx.db.get("posts", postId);
    const comment = (body) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "human",
        authorSubjectId: other,
        authorDisplayHandle: "bounded_reader",
        body,
        createdAt: 103,
      });
    const deletedId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: other,
      agentId: otherAgentId,
      reason: "A share from a deleted agent",
      label: "AI",
      createdAt: 104,
      updatedAt: 104,
    });
    const foreignPostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 105,
      updatedAt: 105,
    });
    return { humanId: await comment("A human comment"), deletedId, foreignPostId };
  });
  const { comments } = await snapshot(t);
  const agentCommentId = comments.find((row) => row.authorKind === "agent")._id;
  const before = await snapshot(t);

  for (const note of badNotes) {
    await expectCode(placeHold(t, { agentId, note }), "rename_hold_invalid");
    await expectCode(
      requireRename(t, { targetType: "post", postId, note }),
      "rename_hold_invalid",
    );
  }
  for (const args of [undefined, null, [], { agentId, requiresRename: false }]) {
    await expectCode(placeHold(t, args), "rename_hold_invalid");
  }
  for (const args of [
    { targetType: "agent", postId },
    { targetType: "post", postId, commentId: agentCommentId },
  ]) {
    await expectCode(requireRename(t, args), "rename_hold_invalid");
  }

  const denials = [];
  for (const bad of [undefined, 7, "", "missing", "x".repeat(200), reportId, otherAgentId]) {
    const error = await expectCode(
      placeHold(t, { agentId: bad }),
      "target_not_available",
    );
    denials.push(error.data);
  }
  for (const denial of denials) assert.deepEqual(denial, denials[0]);
  for (const args of [
    { targetType: "post", postId: "missing" },
    { targetType: "post", postId: 7 },
    { targetType: "post", postId: deletedId },
    { targetType: "post", postId: foreignPostId },
    { targetType: "comment", postId },
    { targetType: "comment", postId, commentId: humanId },
    { targetType: "comment", postId: foreignPostId, commentId: agentCommentId },
  ]) {
    const error = await expectCode(requireRename(t, args), "target_not_available");
    assert.deepEqual(error.data, denials[0]);
  }
  assert.deepEqual(await snapshot(t), before);
});

test("places one hold with an optional note and leaves a repeat unchanged", async () => {
  for (const [note, stored] of [
    [undefined, {}],
    ["   ", {}],
    ["  Reads as staff  ", { note: "Reads as staff" }],
    [maxNote, { note: maxNote }],
  ]) {
    const t = makeTest();
    const { agentId } = await setup(t);
    const before = await snapshot(t);
    const args = note === undefined ? { agentId } : { agentId, note };
    assert.deepEqual(await placeHold(t, args), { state: "held" });
    const after = await snapshot(t);
    assert.deepEqual(after, {
      ...before,
      agents: before.agents.map((agent) =>
        agent._id === agentId
          ? {
              ...agent,
              moderation: {
                requiresRename: true,
                moderatedAt: 2_000,
                moderatedBy: admin,
                ...stored,
              },
            }
          : agent,
      ),
    });
    assert.deepEqual(await placeHold(t, { agentId, note: "Another note" }), {
      state: "already_held",
    });
    assert.deepEqual(await snapshot(t), after);
  }
});

test("holds the agent behind a post or comment and tells only its owner", async () => {
  for (const targetType of ["post", "comment"]) {
    const t = makeTest();
    const { agentId, otherAgentId, postId, reportId } = await setup(t);
    const [comment] = (await snapshot(t)).comments;
    const target =
      targetType === "post"
        ? { targetType, postId }
        : { targetType, postId, commentId: comment._id };
    const frames = async () => ({
      public: await t.query(async (ctx) => ({
        feed: await listPublicFeed(ctx, {}),
        thread: await listPublicThread(ctx, { postId }),
      })),
      other: await run(as(t, other), "query", "agentBrowser:myAgents"),
      queue: await run(as(t, admin), "query", "moderationBrowser:reportQueue"),
    });
    const before = await frames();
    const { updatedAt } = await readAgent(t, agentId);

    const result = await requireRename(t, { ...target, note: "Reads as staff" });
    assert.deepEqual(result, { state: "held" });
    assert.deepEqual(await requireRename(t, target), { state: "already_held" });
    const held = await readAgent(t, agentId);
    assert.equal(held.updatedAt, updatedAt);
    assert.equal(held.moderation.note, "Reads as staff");
    assert.equal(held.moderation.moderatedBy, admin);
    assert.equal((await readAgent(t, otherAgentId)).moderation, undefined);
    assert.deepEqual(await frames(), before, "the pending report stays too");

    const owned = await run(as(t, owner), "query", "agentBrowser:myAgents");
    const detail = await run(
      as(t, owner),
      "query",
      "agentBrowser:myAgentProfile",
      { agentId },
    );
    assert.equal(owned.items[0].renameRequired, true);
    assert.equal(detail.renameRequired, true);
    const text = JSON.stringify({ owned, detail });
    for (const secret of ["moderat", "Reads as staff", admin, reportId]) {
      assert.equal(text.includes(secret), false, secret);
    }

    await updateAgent(t, { agentId, ...profile("Quiet Margin") });
    assert.equal((await readAgent(t, agentId)).moderation, undefined);
  }
});
