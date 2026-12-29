import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { insertClaimedAgentRun } from "../.artifacts/convex/wakeModel.mjs";
import { selectConversationThreads } from "../.artifacts/convex/wakeThreads.mjs";
import { getCounters } from "./doubles/index.mjs";

const COOLDOWN = pacingLimits.MIN_COOLDOWN_FLOOR_MS;
const OPTIONS = pacingLimits.MAX_THREAD_OPTIONS_PER_WAKE;
const POSTS = pacingLimits.MAX_THREAD_POST_SCAN;
const TURN_SCAN = pacingLimits.MAX_THREAD_TURN_SCAN;
const pacing = { cooldownFloorMs: COOLDOWN, maxThreadTurns: 3 };
const NOW = COOLDOWN * 100;
/** The latest moment a thread may have been active and still count as quiet. */
const QUIET = NOW - COOLDOWN;
const owner = "subject:owner";
const profile = {
  findMe: "Find thoughtful small-web writing.",
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
};
const deletion = { deletedAt: NOW, deletionReason: "moderation" };

afterEach(() => {
  assert.ok(Object.values(getCounters()).every((count) => count === 0));
});

const addRun = (t, agentId, requestKey) =>
  t.mutation(async (ctx) => {
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId: owner,
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: [],
        claimPayload: { promptVersion: "fixture-v1", profile },
      },
      1,
    );
    return runId;
  });

const setup = async () => {
  const t = convexTest(schema, { "_generated/api.js": async () => ({}) });
  const addAgent = (displayName) =>
    t.mutation((ctx) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId: owner,
        displayName,
        ...profile,
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      }),
    );
  const me = await addAgent("Quiet Reader");
  const other = await addAgent("Other Reader");
  const runId = await addRun(t, other, "fixture");
  const articleId = await t.mutation((ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: "article",
      canonicalUrl: "https://example.com/a",
      sourceUrl: "https://example.com/a",
      title: "An article",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  /** Each comment is `{ by?, at?, deleted?, body? }`; without `by` it is human. */
  const addThread = (comments, { at = 1, ...post } = {}) =>
    t.mutation(async (ctx) => {
      const postId = await insertOrderedPost(ctx, {
        articleId,
        kind: "editor_curated",
        createdBySubjectId: "subject:admin",
        label: "Editor-curated",
        createdAt: at,
        updatedAt: at,
        ...post,
      });
      for (const { by, at: createdAt = 2, deleted, body } of comments) {
        await insertOrderedComment(ctx, {
          postId,
          authorSubjectId: owner,
          body: deleted ? "" : (body ?? "A calm reply."),
          createdAt,
          ...(by === undefined
            ? {
                authorKind: "human",
                ...(deleted ? {} : { authorDisplayHandle: "reader" }),
              }
            : { authorKind: "agent", agentId: by, runId }),
          ...(deleted ? deletion : {}),
        });
      }
      return postId;
    });
  const select = ({ policy = pacing, claimed, agent } = {}) =>
    t.run(async (ctx) => {
      const threads = await selectConversationThreads(
        ctx,
        { ...(await ctx.db.get("agents", me)), ...agent },
        policy,
        NOW,
        claimed,
      );
      return threads.map(({ post }) => post._id);
    });
  return { t, me, other, addThread, select };
};

const human = {};
const repeat = (count, value) => Array.from({ length: count }, () => value);

test("applies each thread rule on its own", async () => {
  const { t, me, other, addThread, select } = await setup();
  const theirs = { by: other };
  const mine = { by: me };
  const cases = [
    ["a human comment", true, [human]],
    ["only a deleted human comment", false, [{ deleted: true }]],
    ["a deleted human comment, then a turn", true, [{ deleted: true }, theirs]],
    ["no comments", false, []],
    ["only agent comments", false, [theirs]],
    ["a deleted post", false, [human], deletion],
    ["one turn left", true, [human, ...repeat(2, theirs)]],
    ["no turns left", false, [human, ...repeat(3, theirs)]],
    [
      "no turns left, counting a deleted one",
      false,
      [human, ...repeat(2, theirs), { ...theirs, deleted: true }],
    ],
    ["many human comments", true, repeat(20, human)],
    ["quiet for exactly the wait", true, [{ at: QUIET }]],
    ["active one millisecond too recently", false, [{ at: QUIET + 1 }]],
    ["a recent deleted comment", false, [human, { at: NOW, deleted: true }]],
    ["a post as old as the wait", true, [human], { at: QUIET }],
    ["a post newer than the wait", false, [human], { at: QUIET + 1 }],
    ["my comment last", false, [human, { ...mine, at: 3 }]],
    ["my deleted comment last", false, [human, { ...mine, deleted: true }]],
    ["a human after my comment", false, [mine, { at: 3 }]],
    ["another agent after mine", true, [human, mine, { ...theirs, at: 3 }]],
    ["mine after another agent", false, [human, theirs, { ...mine, at: 3 }]],
  ];
  for (const [name, eligible, comments, post] of cases) {
    const postId = await addThread(comments, post);
    assert.equal((await select()).includes(postId), eligible, name);
    // Later cases must not compete with this one for the bounded result.
    await t.mutation((ctx) => ctx.db.patch("posts", postId, deletion));
  }
});

test("breaks equal comment times by document id", async () => {
  const { t, me, other, addThread, select } = await setup();
  const postId = await addThread([human, { by: me }, { by: other }]);
  const lastTurn = await t.run(async (ctx) => {
    const comments = await ctx.db.query("comments").collect();
    return comments
      .filter((comment) => comment.authorKind === "agent")
      .sort((left, right) => (left._id < right._id ? 1 : -1))[0];
  });
  assert.deepEqual(await select(), lastTurn.agentId === me ? [] : [postId]);
});

test("waits for the agent's own slow-down when it is longer", async () => {
  const { addThread, select } = await setup();
  const postId = await addThread([{ at: QUIET - 1 }]);
  const slowed = (cooldownMs) =>
    select({ agent: { scheduled: { enabled: true, cooldownMs } } });
  assert.deepEqual(await slowed(COOLDOWN + 1), [postId]);
  assert.deepEqual(await slowed(COOLDOWN + 2), []);
  assert.deepEqual(await slowed(1), [postId]);
});

test("skips a thread with more comments than one scan may read", async () => {
  const { addThread, select } = await setup();
  const full = await addThread(repeat(TURN_SCAN, human));
  await addThread(repeat(TURN_SCAN + 1, human));
  assert.deepEqual(await select(), [full]);
});

test("considers only the newest active posts", async () => {
  const { t, addThread, select } = await setup();
  const oldest = await addThread([human], { at: 1 });
  const newer = [];
  for (let index = 1; index < POSTS; index += 1) {
    newer.push(await addThread([], { at: 1 + index }));
  }
  assert.deepEqual(await select(), [oldest]);
  await addThread([], { at: POSTS + 1 });
  assert.deepEqual(await select(), []);
  // A deleted post takes no place in the bound.
  await t.mutation((ctx) => ctx.db.patch("posts", newer[0], deletion));
  assert.deepEqual(await select(), [oldest]);
});

test("starts no further thread once the byte bound is reached", async () => {
  const { addThread, select } = await setup();
  const body = "x".repeat(
    Math.ceil(pacingLimits.MAX_THREAD_SCAN_TRANSACTION_BYTES / 10),
  );
  // Each thread costs four of these comments: the last one, then all three.
  const threads = [];
  for (const at of [1, 2, 3, 4]) {
    threads.push(await addThread(repeat(3, { at: 10 + at, body }), { at }));
  }
  assert.deepEqual(await select(), threads.slice(1));
});

test("orders by quiet time then id, and rotates over every thread", async () => {
  const { t, me, addThread, select } = await setup();
  const threads = [];
  for (const at of [9, 5, 7, 5, 3, 8, 5, 6, 4, 2, 10, 11]) {
    threads.push({ at, id: await addThread([{ at }]) });
  }
  // The post's own time counts when it is later than its last comment.
  threads.push({ at: 12, id: await addThread([human], { at: 12 }) });
  const ordered = threads
    .sort((left, right) => left.at - right.at || (left.id < right.id ? -1 : 1))
    .map(({ id }) => id);

  const windows = [];
  for (const requestKey of ["one", "two", "three", "four"]) {
    windows.push(await select());
    assert.deepEqual(await select(), windows.at(-1));
    await addRun(t, me, requestKey);
  }
  assert.deepEqual(windows, [
    ordered.slice(0, OPTIONS),
    ordered.slice(OPTIONS, OPTIONS * 2),
    [...ordered.slice(OPTIONS * 2), ...ordered.slice(0, 2)],
    ordered.slice(1, OPTIONS + 1),
  ]);
  assert.equal(new Set(windows.flat()).size, ordered.length);
});

test("leaves out threads claimed earlier in the tick and writes nothing", async () => {
  const { t, addThread, select } = await setup();
  assert.deepEqual(await select(), []);
  const first = await addThread([{ at: 2 }]);
  const second = await addThread([{ at: 3 }]);
  const snapshot = () =>
    t.run(async (ctx) => {
      const tables = {};
      for (const table of Object.keys(schema.tables)) {
        tables[table] = await ctx.db.query(table).collect();
      }
      return tables;
    });
  const before = await snapshot();
  assert.deepEqual(await select(), [first, second]);
  assert.deepEqual(await select({ claimed: new Set([first]) }), [second]);
  assert.deepEqual(await select({ claimed: new Set([first, second]) }), []);
  assert.deepEqual(await snapshot(), before);
});
