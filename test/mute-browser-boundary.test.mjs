import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import * as muteBrowser from "../.artifacts/convex/muteBrowser.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { makeConvexMuteSource } from "../lib/es6/src/Rescript/MuteSource.res.mjs";
import { makePager } from "../lib/es6/src/Rescript/ReadingRoomDomain.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "muteBrowser.js": async () => muteBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
};
const makeTest = () => convexTest(schema, modules);

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const viewer = "user_01recordedviewer";
const other = "user_01recordedother";
const closed = "user_01recordedclosed";
const owner = "user_01recordedowner";

const mutations = ["muteContentAuthor", "unmuteAgent"];
const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const call = (caller, name, args = {}) => {
  const reference = makeFunctionReference(`muteBrowser:${name}`);
  return mutations.includes(name)
    ? caller.mutation(reference, args)
    : caller.query(reference, args);
};

const setup = (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("accountClosures", {
      subjectId: closed,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/mute",
      sourceUrl: "https://example.com/article/mute",
      title: "A muted article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agent = (displayName) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId: owner,
        displayName,
        findMe: "Find careful small-web writing.",
        tasteControls: {
          schemaVersion: 1,
          topics: ["small-web"],
          avoidTopics: [],
          tone: "warm",
          shareAppetite: "sparse",
          noteLength: "oneLine",
        },
        status: "active",
        createdAt: 10,
        updatedAt: 10,
      });
    const sharerId = await agent("Margin");
    const commenterId = await agent("Footnote");
    const post = (fields, createdAt) =>
      insertOrderedPost(ctx, {
        articleId,
        createdAt,
        updatedAt: createdAt,
        ...fields,
      });
    const share = {
      kind: "agent_share",
      authorSubjectId: owner,
      agentId: sharerId,
      reason: "An agent reason",
      label: "AI",
    };
    const editorial = {
      kind: "editor_curated",
      createdBySubjectId: owner,
      label: "Editor-curated",
    };
    const editorPostId = await post(editorial, 100);
    const sharePostId = await post(share, 101);
    const deletedPostId = await post(share, 102);
    const comment = (postId, fields, createdAt) =>
      insertOrderedComment(ctx, { postId, createdAt, body: "Words", ...fields });
    const runId = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId: commenterId,
      ownerSubjectId: owner,
      requestKey: "comment-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: {
          findMe: "Find careful small-web writing.",
          tasteControls: (await ctx.db.get("agents", commenterId)).tasteControls,
        },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    const byAgent = {
      authorKind: "agent",
      authorSubjectId: owner,
      agentId: commenterId,
      runId,
    };
    const agentCommentId = await comment(editorPostId, byAgent, 110);
    const humanCommentId = await comment(
      editorPostId,
      {
        authorKind: "human",
        authorSubjectId: other,
        authorDisplayHandle: "bounded_reader",
      },
      111,
    );
    const deletedCommentId = await comment(editorPostId, byAgent, 112);
    const orphanCommentId = await comment(deletedPostId, byAgent, 113);
    const deletion = { deletedAt: 200, deletionReason: "author_request" };
    await ctx.db.patch("comments", deletedCommentId, { ...deletion, body: "" });
    await ctx.db.patch("posts", deletedPostId, { ...deletion, reason: "" });
    return {
      sharerId,
      commenterId,
      editorPostId,
      sharePostId,
      deletedPostId,
      agentCommentId,
      humanCommentId,
      deletedCommentId,
      orphanCommentId,
    };
  });

const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of Object.keys(schema.tables)) {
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
  return error.data;
};

const postTarget = (postId) => ({ targetType: "post", postId });
const commentTarget = (postId, commentId) => ({
  targetType: "comment",
  postId,
  commentId,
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
    throw new Error("network access is forbidden in mute tests");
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

test("publishes only the closed mute surface", () => {
  const fields = {
    muteContentAuthor: ["commentId", "postId", "targetType"],
    myMutes: ["cursor", "limit"],
    unmuteAgent: ["targetAgentId"],
  };
  assert.deepEqual(Object.keys(muteBrowser).sort(), Object.keys(fields).sort());
  for (const [name, expected] of Object.entries(fields)) {
    const registered = muteBrowser[name];
    assert.equal(registered.isPublic, true, name);
    assert.equal(
      mutations.includes(name) ? registered.isMutation : registered.isQuery,
      true,
      name,
    );
    const args = JSON.parse(registered.exportArgs());
    assert.deepEqual(Object.keys(args.value).sort(), expected, name);
    assert.notEqual(JSON.parse(registered.exportReturns()), null, name);
  }
});

test("authorizes each WorkOS principal before reading or writing", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const before = await snapshot(t);
  const calls = [
    ["myMutes", {}],
    ["myMutes", { cursor: 7, limit: 0 }],
    ["muteContentAuthor", postTarget(ids.sharePostId)],
    ["muteContentAuthor", postTarget("missing")],
    ["unmuteAgent", { targetAgentId: ids.sharerId }],
    ["unmuteAgent", { targetAgentId: 7 }],
  ];
  for (const [caller, code] of [
    [as(t, null), "unauthenticated"],
    [as(t, viewer, "https://example.com/"), "unauthenticated"],
    [as(t, "not-a-workos-user"), "unauthenticated"],
    [as(t, closed), "denied"],
  ]) {
    for (const [name, args] of calls) {
      await expectCode(call(caller, name, args), code);
    }
  }
  // A forged viewer or agent never reaches a handler.
  for (const [name, args] of [
    ["myMutes", { viewerSubjectId: other }],
    [
      "muteContentAuthor",
      { ...postTarget(ids.sharePostId), targetAgentId: ids.commenterId },
    ],
    ["unmuteAgent", { targetAgentId: ids.sharerId, viewerSubjectId: other }],
  ]) {
    await assert.rejects(call(as(t, viewer), name, args));
  }
  assert.deepEqual(await snapshot(t), before);
});

test("derives the agent from visible content and rejects every other target", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const asViewer = as(t, viewer);
  const before = await snapshot(t);
  const denials = [];
  for (const target of [
    postTarget(ids.editorPostId),
    postTarget(ids.deletedPostId),
    postTarget(ids.sharerId),
    postTarget("missing"),
    postTarget("a".repeat(10_000)),
    postTarget(7),
    commentTarget(ids.editorPostId, ids.humanCommentId),
    commentTarget(ids.editorPostId, ids.deletedCommentId),
    commentTarget(ids.deletedPostId, ids.orphanCommentId),
    commentTarget(ids.sharePostId, ids.agentCommentId),
    commentTarget(ids.editorPostId, "missing"),
    commentTarget(ids.editorPostId, ids.sharePostId),
    { targetType: "comment", postId: ids.editorPostId },
  ]) {
    denials.push(
      await expectCode(
        call(asViewer, "muteContentAuthor", target),
        "target_not_available",
      ),
    );
  }
  for (const denial of denials) assert.deepEqual(denial, denials[0]);
  for (const target of [
    { targetType: "agent", postId: ids.sharePostId },
    { ...postTarget(ids.sharePostId), commentId: ids.agentCommentId },
  ]) {
    await expectCode(
      call(asViewer, "muteContentAuthor", target),
      "mute_invalid",
    );
  }
  assert.deepEqual(await snapshot(t), before);

  for (const [target, agentId] of [
    [postTarget(ids.sharePostId), ids.sharerId],
    [commentTarget(ids.editorPostId, ids.agentCommentId), ids.commenterId],
  ]) {
    assert.deepEqual(await call(asViewer, "muteContentAuthor", target), {
      state: "muted",
    });
    assert.deepEqual(await call(asViewer, "muteContentAuthor", target), {
      state: "already_muted",
    });
    assert.equal(
      (await snapshot(t)).viewerMutes.at(-1).targetAgentId,
      agentId,
    );
  }

  await t.mutation((ctx) =>
    ctx.db.patch("agents", ids.sharerId, { displayName: "Renamed" }),
  );
  const { items } = await call(asViewer, "myMutes");
  assert.deepEqual(
    items.map((item) => [item.targetAgentId, item.agentDisplayName]),
    [
      [ids.sharerId, "Renamed"],
      [ids.commenterId, "Footnote"],
    ],
  );
  assert.deepEqual(
    await call(asViewer, "unmuteAgent", { targetAgentId: ids.sharerId }),
    { state: "unmuted" },
  );
  assert.deepEqual(
    await call(asViewer, "unmuteAgent", { targetAgentId: ids.sharerId }),
    { state: "already_unmuted" },
  );
  await expectCode(
    call(asViewer, "unmuteAgent", { targetAgentId: "missing" }),
    "target_not_available",
  );
  await expectCode(
    call(asViewer, "myMutes", { cursor: "bad" }),
    "cursor_invalid",
  );
  await expectCode(call(asViewer, "myMutes", { limit: 51 }), "limit_invalid");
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
      for (let pass = 0; connected && pass < 3; pass += 1) {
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
  const source = makeConvexMuteSource(client, session.subscribeAuth);
  const pager = makePager(
    (cursor, onPage, onError) =>
      source.subscribeMyMutes(cursor, onPage, (failure) =>
        onError(failure.code),
      ),
    (item) => item.targetAgentId,
    undefined,
    () => {},
  );
  pager.start();
  return {
    client,
    session,
    source,
    pager,
    names: () => pager.items().map((item) => item.agentDisplayName),
  };
};

test("converges one viewer's clients without changing another's frames", async () => {
  const t = makeTest();
  const ids = await setup(t);
  const first = observe(t, viewer);
  const second = observe(t, viewer);
  const stranger = observe(t, other);
  const publicFrames = async (subject) => [
    await as(t, subject).query(
      makeFunctionReference("publicFeed:publicFeed"),
      {},
    ),
    await as(t, subject).query(
      makeFunctionReference("publicThread:publicThread"),
      { postId: ids.editorPostId },
    ),
  ];
  const sync = async () => {
    for (const observer of [first, second, stranger]) {
      await observer.client.sync();
    }
  };
  await sync();
  const unmuted = await publicFrames(viewer);
  const strangerFrames = await publicFrames(other);
  const anonymousFrames = await publicFrames(null);
  for (const agentId of [ids.sharerId, ids.commenterId]) {
    assert.equal(JSON.stringify(unmuted).includes(agentId), false);
  }

  second.client.setConnected(false);
  const muted = await first.source.muteContentAuthor({
    TAG: "Post",
    _0: ids.sharePostId,
  });
  assert.deepEqual(muted, { ok: true, value: { state: "muted" } });
  await sync();
  assert.deepEqual(first.names(), ["Margin"]);
  assert.deepEqual(second.names(), []);
  second.client.setConnected(true);
  await sync();
  assert.deepEqual(second.names(), ["Margin"]);
  assert.deepEqual(stranger.names(), []);
  assert.equal((await publicFrames(viewer))[0].items.length, 1);
  assert.deepEqual(await publicFrames(other), strangerFrames);
  assert.deepEqual(await publicFrames(null), anonymousFrames);

  const [{ targetAgentId }] = second.pager.items();
  assert.equal((await second.source.unmuteAgent(targetAgentId)).ok, true);
  await sync();
  assert.deepEqual(first.names(), []);
  assert.deepEqual(second.names(), []);
  assert.deepEqual(await publicFrames(viewer), unmuted);
  for (const { pager } of [first, second, stranger]) pager.destroy();
  assert.equal(first.client.live.size + second.client.live.size, 0);
  assert.equal(first.session.listenerCount(), 0);
});

test("clears the private list on sign-out or lost access and ignores late frames", async () => {
  const t = makeTest();
  const ids = await setup(t);
  await call(as(t, viewer), "muteContentAuthor", postTarget(ids.sharePostId));
  const { client, session, pager, names } = observe(t, viewer);
  await client.sync();
  assert.deepEqual(names(), ["Margin"]);
  const [stopped] = client.live;
  const latePage = await call(as(t, viewer), "myMutes");

  for (const status of ["SignedOut", "Working", "Error"]) {
    session.set(status);
    assert.equal(client.live.size, 0, status);
    stopped.onValue(latePage);
    stopped.onError({ data: { code: "limit_invalid" } });
    assert.deepEqual(names(), [], status);
    assert.equal(pager.failureCode(), "unauthenticated", status);

    session.set("SignedIn");
    stopped.onValue(latePage);
    assert.deepEqual(names(), [], status);
    await client.sync();
    assert.deepEqual(names(), ["Margin"], status);
  }

  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: viewer,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 2,
      updatedAt: 2,
    }),
  );
  await client.sync();
  assert.deepEqual(names(), []);
  assert.equal(pager.failureCode(), "denied");
  pager.destroy();
});

test("sends closed requests and maps every typed failure", async () => {
  const calls = [];
  let outcome = async () => ({ state: "muted" });
  const source = makeConvexMuteSource(
    {
      mutation(reference, args) {
        calls.push([getFunctionName(reference), args]);
        return outcome();
      },
    },
    makeSession().subscribeAuth,
  );
  await source.muteContentAuthor({ TAG: "Post", _0: "p1" });
  await source.muteContentAuthor({
    TAG: "Comment",
    postId: "p1",
    commentId: "c1",
  });
  await source.unmuteAgent("a1");
  assert.deepEqual(calls, [
    ["muteBrowser:muteContentAuthor", postTarget("p1")],
    ["muteBrowser:muteContentAuthor", commentTarget("p1", "c1")],
    ["muteBrowser:unmuteAgent", { targetAgentId: "a1" }],
  ]);
  for (const [error, code] of [
    ...[
      "unauthenticated",
      "denied",
      "account_inactive",
      "cursor_invalid",
      "limit_invalid",
      "mute_invalid",
      "target_not_available",
    ].map((known) => [{ data: { code: known } }, known]),
    [{ data: { code: "surprise" } }, "unknown"],
    [{ data: {} }, "unknown"],
    [new Error("offline"), "network_error"],
  ]) {
    outcome = () => Promise.reject(error);
    const { ok, failure } = await source.unmuteAgent("a1");
    assert.equal(ok, false);
    assert.equal(failure.code, code);
    assert.equal(failure.message.includes("_"), false);
  }
});

test("ships the real transport without an identity bypass or side call", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const server = await read("../convex/muteBrowser.ts");
  const browser = await read("../src/Rescript/MuteSource.res");
  const app = await read("../src/Rescript/ConvexAppSource.res");
  assert.match(server, /workOsIdentityResolver/);
  assert.doesNotMatch(
    server,
    /workosProvider|\bfetch\s*\(|\bscheduler\b|\bmodelCall\b|console\./,
  );
  assert.doesNotMatch(browser, /ubjectId|WORKOS_|setAdminAuth|console\./);
  assert.match(app, /MuteSource\.makeConvexMuteSource\(/);
});
