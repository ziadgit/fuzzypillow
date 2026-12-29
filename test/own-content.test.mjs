import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { readOwnContent } from "../.artifacts/convex/contentDeletion.mjs";
import * as moderationBrowser from "../.artifacts/convex/moderationBrowser.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { makeConvexModerationSource } from "../lib/es6/src/Rescript/ModerationSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "moderationBrowser.js": async () => moderationBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
};
const makeTest = () => convexTest(schema, modules);
const { MAX_THREAD_PAGE_ITEMS } = publicFeed.surfaceLimits;

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const creator = "user_01recordedcreator";
const reader = "user_01recordedreader";
const owner = "user_01recordedowner";
const closed = "user_01recordedclosed";
const nothing = { canDeletePost: false, deletableCommentIds: [] };

const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const reference = (name) => makeFunctionReference(`moderationBrowser:${name}`);
const read = (caller, postId, commentIds) =>
  caller.query(reference("ownContent"), { postId, commentIds });

const setup = (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    });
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
      canonicalUrl: "https://example.com/article/own",
      sourceUrl: "https://example.com/article/own",
      title: "An owned article",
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
    const insertRun = (requestKey, link) =>
      ctx.db.insert("agentRuns", {
        orderKey: "",
        agentId,
        ownerSubjectId: owner,
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        state: "succeeded",
        candidateArticleIds: [articleId],
        modelCallCount: 1,
        actionCount: 1,
        ...link,
        claimPayload: {
          promptVersion: "fixture-v1",
          profile: { findMe: "Find careful small-web writing.", tasteControls },
        },
        createdAt: 90,
        updatedAt: 90,
        finishedAt: 90,
      });
    const share = (createdAt) =>
      insertOrderedPost(ctx, {
        articleId,
        kind: "agent_share",
        authorSubjectId: owner,
        agentId,
        reason: "An agent reason",
        label: "AI",
        createdAt,
        updatedAt: createdAt,
      });
    const editorial = (createdAt, extra = {}) =>
      insertOrderedPost(ctx, {
        articleId,
        kind: "editor_curated",
        createdBySubjectId: creator,
        label: "Editor-curated",
        createdAt,
        updatedAt: createdAt,
        ...extra,
      });
    const posts = {
      editorial: await editorial(100),
      linkedShare: await share(101),
      unlinkedShare: await share(102),
      deleted: await editorial(103, {
        deletedAt: 200,
        deletionReason: "moderation",
      }),
    };
    await insertRun("creating-run", { postId: posts.linkedShare });
    const commentRunId = await insertRun("comment-run", {});
    const human = (postId, authorSubjectId, createdAt) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "human",
        authorSubjectId,
        authorDisplayHandle: "bounded_reader",
        body: "A human comment",
        createdAt,
      });
    const comments = {
      readers: await human(posts.editorial, reader, 110),
      creators: await human(posts.editorial, creator, 111),
      agents: await insertOrderedComment(ctx, {
        postId: posts.editorial,
        authorKind: "agent",
        authorSubjectId: owner,
        agentId,
        runId: commentRunId,
        body: "An agent comment",
        createdAt: 112,
      }),
      deleted: await insertOrderedComment(ctx, {
        postId: posts.editorial,
        authorKind: "human",
        authorSubjectId: reader,
        body: "",
        deletedAt: 200,
        deletionReason: "author_request",
        createdAt: 113,
      }),
      onShare: await human(posts.linkedShare, reader, 114),
      onDeletedPost: await human(posts.deleted, reader, 115),
    };
    return { posts, comments };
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
  const error = await operation.then(
    () => undefined,
    (caught) => caught,
  );
  assert.ok(error, `expected ${code}`);
  assert.equal(error.data?.code ?? error.code, code, String(error));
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
    throw new Error("network access is forbidden in own-content tests");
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

test("answers exactly what the real deletion mutations then allow", async () => {
  const expected = {
    [reader]: ["comment:readers", "comment:onShare", "comment:onDeletedPost"],
    [creator]: ["post:editorial", "comment:creators"],
    [owner]: ["post:linkedShare"],
    [admin]: [],
  };
  for (const [subject, allowed] of Object.entries(expected)) {
    const t = makeTest();
    const { posts, comments } = await setup(t);
    const caller = as(t, subject);
    const commentNames = Object.keys(comments);
    const before = await snapshot(t);
    const reported = [];
    for (const [name, postId] of Object.entries(posts)) {
      const result = await read(caller, postId, Object.values(comments));
      assert.deepEqual(Object.keys(result).sort(), [
        "canDeletePost",
        "deletableCommentIds",
      ]);
      if (result.canDeletePost) reported.push(`post:${name}`);
      for (const id of result.deletableCommentIds) {
        reported.push(
          `comment:${commentNames.find((key) => comments[key] === id)}`,
        );
      }
    }
    assert.deepEqual(await snapshot(t), before, subject);

    const deleted = [];
    const attempt = async (label, name, args) => {
      try {
        const { state } = await caller.mutation(reference(name), args);
        if (state === "deleted") deleted.push(label);
      } catch (error) {
        assert.equal(error.data?.code, "denied", String(error));
      }
    };
    for (const [name, commentId] of Object.entries(comments)) {
      await attempt(`comment:${name}`, "deleteOwnComment", { commentId });
    }
    for (const [name, postId] of Object.entries(posts)) {
      await attempt(`post:${name}`, "deleteOwnPost", { postId });
    }
    assert.deepEqual(reported.sort(), [...allowed].sort(), subject);
    assert.deepEqual(deleted.sort(), [...allowed].sort(), subject);
  }
});

test("denies unresolved principals and rejects only malformed requests", async () => {
  const t = makeTest();
  const { posts, comments } = await setup(t);
  const ids = [comments.readers];
  for (const caller of [as(t, null), as(t, reader, "https://example.com/")]) {
    await expectCode(read(caller, posts.editorial, ids), "unauthenticated");
    await expectCode(read(caller, 7, 7), "unauthenticated");
  }
  await expectCode(read(as(t, closed), posts.editorial, ids), "denied");
  await expectCode(
    t.run((ctx) =>
      readOwnContent(
        ctx,
        async () => ({ subjectId: reader, accountState: "inactive" }),
        { postId: posts.editorial, commentIds: ids },
      ),
    ),
    "account_inactive",
  );

  const asReader = as(t, reader);
  const full = Array(MAX_THREAD_PAGE_ITEMS).fill(comments.readers);
  assert.deepEqual(await read(asReader, posts.editorial, full), {
    canDeletePost: false,
    deletableCommentIds: ids,
  });
  for (const commentIds of [[...full, comments.readers], "x", null]) {
    await expectCode(
      read(asReader, posts.editorial, commentIds),
      "deletion_invalid",
    );
  }
  await assert.rejects(
    asReader.query(reference("ownContent"), {
      postId: posts.editorial,
      commentIds: ids,
      subjectId: creator,
    }),
  );
});

test("hides why an id is not the caller's", async () => {
  const t = makeTest();
  const { posts, comments } = await setup(t);
  const missing = await t.mutation(async (ctx) => {
    const { _id, _creationTime, ...post } = await ctx.db.get(
      "posts",
      posts.editorial,
    );
    const postId = await ctx.db.insert("posts", post);
    await ctx.db.delete("posts", postId);
    const { _id: id, _creationTime: time, ...comment } = await ctx.db.get(
      "comments",
      comments.readers,
    );
    const commentId = await ctx.db.insert("comments", comment);
    await ctx.db.delete("comments", commentId);
    return { postId, commentId };
  });
  const malformed = ["missing", "", "x".repeat(500), 7, null, { id: "x" }];
  const asReader = as(t, reader);
  for (const commentId of [
    ...malformed,
    missing.commentId,
    posts.editorial,
    comments.creators,
    comments.agents,
    comments.deleted,
    comments.onShare,
  ]) {
    assert.deepEqual(await read(asReader, posts.editorial, [commentId]), nothing);
  }
  for (const postId of [
    ...malformed,
    missing.postId,
    comments.readers,
    posts.unlinkedShare,
  ]) {
    assert.deepEqual(await read(asReader, postId, [comments.readers]), nothing);
  }
});

test("leaves public frames identical for the author and a visitor", async () => {
  const t = makeTest();
  const { posts } = await setup(t);
  for (const [name, args] of [
    ["publicFeed:publicFeed", {}],
    ["publicThread:publicThread", { postId: posts.editorial }],
  ]) {
    const frame = makeFunctionReference(name);
    const visitor = await t.query(frame, args);
    assert.deepEqual(await as(t, creator).query(frame, args), visitor);
    assert.doesNotMatch(JSON.stringify(visitor), /user_01|ubjectId|[dD]eletable/);
    assert.equal(JSON.stringify(visitor).includes("canDelete"), false);
  }
});

const makeSession = () => {
  let status = "SignedIn";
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

test("updates live, clears on sign-out or lost access, and ignores late frames", async () => {
  const t = makeTest();
  const { posts, comments } = await setup(t);
  const caller = as(t, reader);
  const live = new Set();
  const client = {
    onUpdate(query, args, onValue, onError) {
      const subscription = { query, args, onValue, onError };
      live.add(subscription);
      return () => live.delete(subscription);
    },
    mutation: (mutation, args) => caller.mutation(mutation, args),
  };
  const sync = async () => {
    for (const { query, args, onValue, onError } of [...live]) {
      await caller.query(query, args).then(onValue, onError);
    }
  };
  const session = makeSession();
  const source = makeConvexModerationSource(client, session.subscribeAuth);
  let current;
  const failures = [];
  const stop = source.subscribeOwnContent(
    posts.editorial,
    [comments.readers, comments.creators],
    (value) => {
      current = value;
    },
    (failure) => failures.push(failure.code),
  );
  const [first] = live;
  assert.equal(getFunctionName(first.query), "moderationBrowser:ownContent");
  assert.deepEqual(first.args, {
    postId: posts.editorial,
    commentIds: [comments.readers, comments.creators],
  });
  const mine = { canDeletePost: false, deletableCommentIds: [comments.readers] };
  await sync();
  assert.deepEqual(current, mine);

  for (const status of ["SignedOut", "Working", "Error"]) {
    const [stopped] = live;
    session.set(status);
    assert.equal(live.size, 0, status);
    assert.deepEqual(current, nothing, status);
    assert.equal(failures.pop(), "unauthenticated", status);
    stopped.onValue(mine);
    stopped.onError({ data: { code: "denied" } });
    session.set("SignedIn");
    stopped.onValue(mine);
    assert.deepEqual(current, nothing, status);
    assert.deepEqual(failures, [], status);
    await sync();
    assert.deepEqual(current, mine, status);
  }

  assert.equal((await source.deleteOwnComment(comments.readers)).ok, true);
  await sync();
  assert.deepEqual(current, nothing);

  const [open] = live;
  open.onValue(mine);
  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: reader,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  await sync();
  assert.deepEqual(current, nothing);
  assert.deepEqual(failures, ["denied"]);
  stop();
  open.onValue(mine);
  assert.deepEqual(current, nothing);
  assert.equal(live.size + session.listenerCount(), 0);
});
