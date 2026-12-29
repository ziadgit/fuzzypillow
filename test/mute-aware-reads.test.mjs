import assert from "node:assert/strict";
import test from "node:test";
import { defineTestApp } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listPublicFeed,
  publicFeed,
  publicLibrary,
} from "../.artifacts/convex/publicFeed.mjs";
import {
  listPublicThread,
  publicThread,
} from "../.artifacts/convex/publicThread.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import { setViewerMute } from "../.artifacts/convex/viewerMutes.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { getCounters } from "./doubles/registry.mjs";

const app = defineTestApp({ schema });
const { api, createTest } = app.defineModules({
  publicFeed: { publicFeed, publicLibrary },
  publicThread: { publicThread },
});

const SCAN = safetyLimits.MAX_MUTE_FILTER_SCAN;
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
});
const viewer = as("subject:viewer");
const anonymous = async () => null;

const setup = async (t) =>
  t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/shared",
      sourceUrl: "https://example.com/article/shared",
      title: "A shared article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agent = (displayName) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId: "subject:owner",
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
    return { articleId, loud: await agent("Loud"), calm: await agent("Calm") };
  });

/** `agentId` null seeds an editor-curated post. */
const addPosts = (t, fixture, agentId, createdAt, count = 1) =>
  t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(
        await insertOrderedPost(ctx, {
          articleId: fixture.articleId,
          createdAt,
          updatedAt: createdAt,
          ...(agentId === null
            ? {
                kind: "editor_curated",
                createdBySubjectId: "subject:admin",
                label: "Editor-curated",
              }
            : {
                kind: "agent_share",
                authorSubjectId: "subject:owner",
                agentId,
                reason: "Worth a slow afternoon.",
                label: "AI",
              }),
        }),
      );
    }
    return ids;
  });

const addComments = (t, postId, agentId, createdAt, count = 1) =>
  t.mutation(async (ctx) => {
    const runId =
      agentId === null
        ? null
        : await ctx.db.insert("agentRuns", {
            orderKey: "",
            agentId,
            ownerSubjectId: "subject:owner",
            requestKey: `run-${createdAt}`,
            trigger: "owner",
            wakeKind: "owner_shelf",
            state: "claimed",
            candidateArticleIds: [],
            modelCallCount: 0,
            actionCount: 0,
            claimPayload: {
              promptVersion: "fixture-v1",
              profile: {
                findMe: "Find careful small-web writing.",
                tasteControls: (await ctx.db.get("agents", agentId))
                  .tasteControls,
              },
            },
            createdAt,
            updatedAt: createdAt,
          });
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(
        await insertOrderedComment(ctx, {
          postId,
          authorSubjectId: "subject:owner",
          body: "A reply",
          createdAt,
          ...(agentId === null
            ? { authorKind: "human", authorDisplayHandle: "reader" }
            : { authorKind: "agent", agentId, runId }),
        }),
      );
    }
    return ids;
  });

const mute = (t, targetAgentId, muted = true) =>
  t.mutation((ctx) =>
    setViewerMute(ctx, viewer, { targetAgentId, muted }, 1_000),
  );
const feed = (t, resolver, args = {}) =>
  t.query((ctx) => listPublicFeed(ctx, args, resolver));
const thread = (t, resolver, args) =>
  t.query((ctx) => listPublicThread(ctx, args, resolver));
const feedIds = (page) => page.items.map((item) => item.postId);
const commentIds = (page) => page.comments.map((comment) => comment.commentId);

const walk = async (read, ids, limit) => {
  const seen = [];
  let cursor;
  do {
    const page = await read({ limit, ...(cursor ? { cursor } : {}) });
    seen.push(...ids(page));
    cursor = page.nextCursor;
  } while (cursor !== null);
  return seen;
};

test("filters only the muting viewer's frames and leaves every other caller unchanged", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const [editor] = await addPosts(t, fixture, null, 100);
  const [loudPost] = await addPosts(t, fixture, fixture.loud, 101);
  const [calmPost] = await addPosts(t, fixture, fixture.calm, 102);
  const [human] = await addComments(t, editor, null, 200);
  const [loudLive, loudGone] = await addComments(
    t,
    editor,
    fixture.loud,
    201,
    2,
  );
  const [calm] = await addComments(t, editor, fixture.calm, 202);
  await t.run(async (ctx) => {
    const stored = await ctx.db.get("comments", loudGone);
    await ctx.db.replace("comments", loudGone, {
      ...stored,
      body: "",
      deletedAt: 300,
      deletionReason: "moderation",
    });
  });
  const library = await t.query(api.publicFeed.publicLibrary, {});
  const before = JSON.stringify([
    await feed(t, viewer),
    await thread(t, viewer, { postId: editor }),
    await thread(t, viewer, { postId: loudPost }),
  ]);
  const publicFrames = async (resolver) =>
    JSON.stringify([
      await feed(t, resolver),
      await thread(t, resolver, { postId: editor }),
      await thread(t, resolver, { postId: loudPost }),
    ]);
  assert.equal(await publicFrames(anonymous), before);

  await mute(t, fixture.loud);
  assert.deepEqual(feedIds(await feed(t, viewer)), [calmPost, editor]);
  const filtered = await thread(t, viewer, { postId: editor });
  assert.deepEqual(commentIds(filtered), [human, calm]);
  assert.equal(commentIds(filtered).includes(loudLive), false);
  assert.deepEqual(await thread(t, viewer, { postId: loudPost }), {
    state: "post_muted",
  });
  assert.deepEqual(await t.query(api.publicFeed.publicLibrary, {}), library);

  for (const resolver of [
    anonymous,
    async () => {
      throw new Error("identity provider unavailable");
    },
    as("subject:viewer", "inactive"),
    as("subject:other-viewer"),
    as("subject:owner"),
  ]) {
    assert.equal(await publicFrames(resolver), before);
  }
  const serialized = JSON.stringify([await feed(t, viewer), filtered]);
  for (const privateField of [
    "subject:",
    "agentId",
    "viewerSubjectId",
    "targetAgentId",
    "muted",
    fixture.loud,
    fixture.calm,
  ]) {
    assert.equal(serialized.includes(privateField), false, privateField);
  }

  await t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: "subject:viewer",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );
  assert.equal(await publicFrames(viewer), before);

  await t.run((ctx) =>
    ctx.db.patch("posts", loudPost, {
      reason: "",
      deletedAt: 400,
      deletionReason: "moderation",
    }),
  );
  assert.deepEqual(await thread(t, anonymous, { postId: loudPost }), {
    state: "post_deleted",
  });
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("pages visible rows through ties and exact boundaries in both orders", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const posts = [];
  const comments = [];
  const [host] = await addPosts(t, fixture, null, 50);
  for (const agentId of [null, fixture.loud, null, fixture.loud, null]) {
    posts.push(...(await addPosts(t, fixture, agentId, 100)));
  }
  for (const agentId of [fixture.loud, null, fixture.loud, null, fixture.loud]) {
    comments.push(...(await addComments(t, host, agentId, 100 + comments.length)));
  }
  await mute(t, fixture.loud);
  const visiblePosts = [posts[0], posts[2], posts[4]].sort().reverse();
  for (const limit of [1, 2, 3]) {
    assert.deepEqual(
      await walk((args) => feed(t, viewer, args), feedIds, limit),
      [...visiblePosts, host],
    );
    assert.deepEqual(
      await walk(
        (args) => thread(t, viewer, { postId: host, ...args }),
        commentIds,
        limit,
      ),
      [comments[1], comments[3]],
    );
  }
  assert.equal((await feed(t, viewer, { limit: 4 })).nextCursor, null);
  assert.equal(
    (await thread(t, viewer, { postId: host, limit: 2 })).nextCursor,
    null,
  );
});

test("stops at the scan bound with a cursor that keeps moving forward", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const [oldest] = await addPosts(t, fixture, null, 100);
  await addPosts(t, fixture, fixture.loud, 200, SCAN + 5);
  const [newest] = await addPosts(t, fixture, null, 300);
  await addComments(t, oldest, fixture.loud, 400, SCAN);
  const [reply] = await addComments(t, oldest, null, 500);
  await mute(t, fixture.loud);

  const short = await feed(t, viewer);
  assert.deepEqual(feedIds(short), [newest]);
  assert.equal(typeof short.nextCursor, "string");
  const rest = await feed(t, viewer, { cursor: short.nextCursor });
  assert.deepEqual(feedIds(rest), [oldest]);
  assert.equal(rest.nextCursor, null);

  const empty = await thread(t, viewer, { postId: oldest });
  assert.deepEqual(empty.comments, []);
  assert.equal(typeof empty.nextCursor, "string");
  const after = await thread(t, viewer, {
    postId: oldest,
    cursor: empty.nextCursor,
  });
  assert.deepEqual(commentIds(after), [reply]);
  assert.equal(after.nextCursor, null);
});

test("reads a bounded number of rows and looks mutes up by index only", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const [host] = await addPosts(t, fixture, null, 50);
  await addPosts(t, fixture, fixture.loud, 200, SCAN + 5);
  await addComments(t, host, fixture.loud, 400, SCAN + 5);
  await mute(t, fixture.loud);

  const instrument = (ctx, log) => {
    const wrap = (table, query) => ({
      withIndex: (name, range) => {
        log.indexes.push(`${table}.${name}`);
        return wrap(table, query.withIndex(name, range));
      },
      order: (direction) => wrap(table, query.order(direction)),
      first: () => query.first(),
      unique: () => query.unique(),
      async *[Symbol.asyncIterator]() {
        for await (const row of query) {
          log.rows += 1;
          yield row;
        }
      },
    });
    const db = {
      get: (...args) => ctx.db.get(...args),
      normalizeId: (...args) => ctx.db.normalizeId(...args),
      query: (table) => wrap(table, ctx.db.query(table)),
    };
    return { auth: ctx.auth, db };
  };
  for (const read of [
    (ctx) => listPublicFeed(ctx, {}, viewer),
    (ctx) => listPublicThread(ctx, { postId: host }, viewer),
  ]) {
    const log = { rows: 0, indexes: [] };
    await t.query((ctx) => read(instrument(ctx, log)));
    assert.equal(log.rows, SCAN);
    assert.equal(
      log.indexes.filter((name) => name.startsWith("viewerMutes.")).join(),
      "viewerMutes.by_viewer_and_target",
    );
  }
});

test("keeps cursors valid across mute, unmute, and anchor deletion", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const posts = [];
  for (const [index, agentId] of [
    null,
    fixture.loud,
    null,
    fixture.loud,
    null,
  ].entries()) {
    posts.unshift(...(await addPosts(t, fixture, agentId, 100 + index)));
  }
  const [newest, loudHigh, middle, loudLow, oldest] = posts;

  const first = await feed(t, viewer, { limit: 2 });
  assert.deepEqual(feedIds(first), [newest, loudHigh]);
  await mute(t, fixture.loud);
  const next = { limit: 2, cursor: first.nextCursor };
  assert.deepEqual(feedIds(await feed(t, viewer, next)), [middle, oldest]);
  await mute(t, fixture.loud, false);
  assert.deepEqual(feedIds(await feed(t, viewer, next)), [middle, loudLow]);

  await mute(t, fixture.loud);
  const muted = await feed(t, viewer, { limit: 2 });
  assert.deepEqual(feedIds(muted), [newest, middle]);
  await t.run((ctx) =>
    ctx.db.patch("posts", middle, {
      deletedAt: 500,
      deletionReason: "moderation",
    }),
  );
  assert.deepEqual(
    feedIds(await feed(t, viewer, { limit: 2, cursor: muted.nextCursor })),
    [oldest],
  );
});

test("published queries resolve the WorkOS viewer and rerun from current mutes", async () => {
  const t = createTest();
  const fixture = await setup(t);
  const [post] = await addPosts(t, fixture, fixture.loud, 100);
  const subject = "user_01HVIEWER0000000000000000";
  const reader = t.withIdentity({
    issuer: "https://api.workos.com/",
    subject,
  });
  const read = async (client) => ({
    feed: feedIds(await client.query(api.publicFeed.publicFeed, {})),
    thread: (
      await client.query(api.publicThread.publicThread, { postId: post })
    ).state,
  });
  const visible = { feed: [post], thread: "ok" };
  assert.deepEqual(await read(reader), visible);
  for (const muted of [true, false, true]) {
    await t.mutation((ctx) =>
      setViewerMute(
        ctx,
        as(subject),
        { targetAgentId: fixture.loud, muted },
        1_000,
      ),
    );
    assert.deepEqual(
      await read(reader),
      muted ? { feed: [], thread: "post_muted" } : visible,
    );
    assert.deepEqual(await read(t), visible);
  }
});
