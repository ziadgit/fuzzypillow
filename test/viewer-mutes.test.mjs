import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  listOwnedAgents,
  readOwnedAgentProfile,
} from "../.artifacts/convex/agentProfileQueries.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { listPublicFeed } from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedViewerMute } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listMyMutes,
  setViewerMute,
} from "../.artifacts/convex/viewerMutes.mjs";
import { getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000;
const as = (subjectId, accountState = "active") => async () => ({
  subjectId,
  accountState,
});
const viewer = as("subject:viewer");
const otherViewer = as("subject:other-viewer");
const owner = as("subject:owner");
const deniedCallers = [
  [async () => null, "unauthenticated"],
  [
    async () => {
      throw new Error("identity provider unavailable");
    },
    "unauthenticated",
  ],
  [as("subject:viewer", "inactive"), "account_inactive"],
  [as("subject:closed"), "denied"],
];

const addAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId: "subject:owner",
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
      status: "active",
      createdAt: 10,
      updatedAt: 10,
      ...overrides,
    }),
  );

const addClosure = (t) =>
  t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: "subject:closed",
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );

const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of Object.keys(schema.tables)) {
      result[table] = await ctx.db.query(table).take(1_000);
    }
    return result;
  });

const setMute = (t, resolver, targetAgentId, muted, timestamp = now) =>
  t.mutation((ctx) =>
    setViewerMute(ctx, resolver, { targetAgentId, muted }, timestamp),
  );
const list = (t, resolver, args = {}) =>
  t.query((ctx) => listMyMutes(ctx, resolver, args));

const failure = async (operation) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, "expected a rejection");
  return { name: error.name, data: error.data };
};
const expectCode = async (operation, code) =>
  assert.equal((await failure(operation)).data?.code, code);

afterEach(() =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  }),
);

test("mutes and unmutes any existing agent, changing only the viewer's row", async () => {
  const t = makeTest();
  for (const status of ["active", "paused", "deleted"]) {
    const agentId = await addAgent(t, { status });
    const before = await snapshot(t);

    assert.deepEqual(await setMute(t, viewer, agentId, false), {
      state: "already_unmuted",
    });
    assert.deepEqual(await snapshot(t), before);

    assert.deepEqual(await setMute(t, viewer, agentId, true), {
      state: "muted",
    });
    const muted = await snapshot(t);
    assert.deepEqual({ ...muted, viewerMutes: [] }, before);
    assert.equal(muted.viewerMutes.length, 1);
    const { _id, _creationTime, orderKey, ...row } = muted.viewerMutes[0];
    assert.deepEqual(row, {
      viewerSubjectId: "subject:viewer",
      targetAgentId: agentId,
      createdAt: now,
    });
    assert.equal(orderKey, `${String(now).padStart(16, "0")}:${_id}`);

    assert.deepEqual(await setMute(t, viewer, agentId, true, now + 5), {
      state: "already_muted",
    });
    assert.deepEqual(await snapshot(t), muted);

    assert.deepEqual(await setMute(t, viewer, agentId, false), {
      state: "unmuted",
    });
    assert.deepEqual(await snapshot(t), before);
  }
});

test("keeps at most one row per viewer and agent under concurrent requests", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const race = async (muted) =>
    (
      await Promise.all(
        Array.from({ length: 5 }, () => setMute(t, viewer, agentId, muted)),
      )
    )
      .map((result) => result.state)
      .sort();

  assert.deepEqual(await race(true), [
    ...Array(4).fill("already_muted"),
    "muted",
  ]);
  assert.equal((await snapshot(t)).viewerMutes.length, 1);
  assert.deepEqual(await race(false), [
    ...Array(4).fill("already_unmuted"),
    "unmuted",
  ]);
  assert.equal((await snapshot(t)).viewerMutes.length, 0);

  await Promise.all(
    [true, false, true, false, true].map((muted) =>
      setMute(t, viewer, agentId, muted),
    ),
  );
  assert.ok((await snapshot(t)).viewerMutes.length <= 1);
});

test("denies signed-out, inactive, and closed principals with zero writes", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  await addClosure(t);
  await setMute(t, viewer, agentId, true);
  const before = await snapshot(t);
  for (const [resolver, code] of deniedCallers) {
    // Authorization comes first, so a bad target or argument reveals nothing.
    for (const target of [agentId, "not-an-agent"]) {
      await expectCode(setMute(t, resolver, target, true), code);
      await expectCode(setMute(t, resolver, target, false), code);
    }
    await expectCode(list(t, resolver), code);
    await expectCode(list(t, resolver, { cursor: "bad", limit: 0 }), code);
  }
  assert.deepEqual(await snapshot(t), before);
});

test("takes the viewer only from the resolved identity", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  await setMute(t, otherViewer, agentId, true);
  const before = await snapshot(t);
  for (const forged of [
    { viewerSubjectId: "subject:other-viewer" },
    { subjectId: "subject:other-viewer" },
    { createdAt: 1 },
    { orderKey: "" },
  ]) {
    await expectCode(
      t.mutation((ctx) =>
        setViewerMute(
          ctx,
          viewer,
          { targetAgentId: agentId, muted: false, ...forged },
          now,
        ),
      ),
      "mute_invalid",
    );
    await expectCode(list(t, viewer, forged), "cursor_invalid");
  }
  for (const args of [
    undefined,
    null,
    [],
    "mute",
    { targetAgentId: agentId },
    { targetAgentId: agentId, muted: "true" },
  ]) {
    await expectCode(
      t.mutation((ctx) => setViewerMute(ctx, viewer, args, now)),
      "mute_invalid",
    );
  }
  for (const timestamp of [-1, 1.5, Number.NaN]) {
    await expectCode(
      setMute(t, viewer, agentId, true, timestamp),
      "mute_invalid",
    );
  }

  // One viewer's unmute never reaches another viewer's row.
  assert.deepEqual(await setMute(t, viewer, agentId, false), {
    state: "already_unmuted",
  });
  assert.deepEqual(await snapshot(t), before);
});

test("rejects missing and malformed agent ids identically", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const missing = await addAgent(t);
  await t.mutation((ctx) => ctx.db.delete("agents", missing));
  await setMute(t, viewer, agentId, true);
  const before = await snapshot(t);
  const expected = await failure(setMute(t, viewer, missing, true));
  assert.equal(expected.data.code, "target_not_available");
  for (const target of [
    missing,
    before.viewerMutes[0]._id,
    "",
    "not-an-agent",
    "a".repeat(10_000),
    undefined,
    null,
    7,
    {},
  ]) {
    for (const muted of [true, false]) {
      assert.deepEqual(
        await failure(setMute(t, viewer, target, muted)),
        expected,
      );
    }
  }
  assert.deepEqual(await snapshot(t), before);
});

test("lists only the caller's mutes oldest first with exact ties", async () => {
  const t = makeTest();
  assert.deepEqual(await list(t, viewer), { items: [], nextCursor: null });
  assert.deepEqual(
    await t.query((ctx) => listMyMutes(ctx, viewer, undefined)),
    { items: [], nextCursor: null },
  );

  // Insert out of date order, with four rows sharing one timestamp.
  for (const createdAt of [900, 500, 500, 500, 500, 9]) {
    const agentId = await addAgent(t);
    await setMute(t, viewer, agentId, true, createdAt);
    await setMute(t, otherViewer, agentId, true, 500);
  }
  const rows = (await snapshot(t)).viewerMutes
    .filter((row) => row.viewerSubjectId === "subject:viewer")
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || (left._id < right._id ? -1 : 1),
    );
  const expected = rows.map((row) => ({
    targetAgentId: row.targetAgentId,
    agentDisplayName: "Margin",
    mutedAt: row.createdAt,
  }));
  assert.deepEqual(await list(t, viewer), {
    items: expected,
    nextCursor: null,
  });
  // An exact page boundary ends the list without an empty extra page.
  assert.equal((await list(t, viewer, { limit: 6 })).nextCursor, null);

  const seen = [];
  let cursor;
  do {
    const page = await list(t, viewer, {
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(page.items.length, 2);
    seen.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(seen, expected);

  // Unmuting the anchor row leaves its cursor usable.
  const first = await list(t, viewer, { limit: 2 });
  await setMute(t, viewer, first.items[1].targetAgentId, false);
  assert.deepEqual(
    (await list(t, viewer, { cursor: first.nextCursor })).items,
    expected.slice(2),
  );
});

test("bounds each page and rejects foreign or altered cursors", async () => {
  const t = makeTest();
  const max = safetyLimits.MAX_MUTES_PAGE_ITEMS;
  const agentId = await addAgent(t);
  // Rows are inserted directly, so one target is enough to fill pages.
  await t.mutation(async (ctx) => {
    for (const viewerSubjectId of ["subject:viewer", "subject:other-viewer"]) {
      for (let index = 0; index <= max; index += 1) {
        await insertOrderedViewerMute(ctx, {
          viewerSubjectId,
          targetAgentId: agentId,
          createdAt: 500 + index,
        });
      }
    }
  });
  const first = await list(t, viewer);
  assert.equal(first.items.length, max);
  const last = await list(t, viewer, { cursor: first.nextCursor });
  assert.deepEqual(last, {
    items: [
      { targetAgentId: agentId, agentDisplayName: "Margin", mutedAt: 500 + max },
    ],
    nextCursor: null,
  });

  const cursor = first.nextCursor;
  assert.match(cursor, /^[0-9a-f]+$/);
  assert.equal((await list(t, viewer)).nextCursor, cursor);
  const foreign = (await list(t, otherViewer)).nextCursor;
  assert.notEqual(foreign, cursor);
  const flipped = `${cursor.slice(0, -1)}${cursor.endsWith("0") ? "1" : "0"}`;
  for (const invalid of [
    foreign,
    flipped,
    cursor.slice(0, -2),
    cursor.slice(0, 24),
    cursor.toUpperCase(),
    "",
    "not-a-cursor",
    "ab".repeat(5_000),
    null,
    7,
  ]) {
    await expectCode(list(t, viewer, { cursor: invalid }), "cursor_invalid");
  }
  for (const limit of [0, -1, 1.5, max + 1, Number.NaN, "2", null]) {
    await expectCode(list(t, viewer, { limit }), "limit_invalid");
  }
  for (const args of [null, [], "list"]) {
    await expectCode(list(t, viewer, args), "cursor_invalid");
  }
});

test("shows a mute to nobody but the viewer", async () => {
  const t = makeTest();
  const agentId = await addAgent(t);
  const frames = async () => ({
    agents: await t.query((ctx) => listOwnedAgents(ctx, owner, {})),
    profile: await t.query((ctx) =>
      readOwnedAgentProfile(ctx, owner, agentId),
    ),
    ownerMutes: await list(t, owner),
    otherMutes: await list(t, otherViewer),
    feed: await t.query((ctx) => listPublicFeed(ctx, {})),
  });
  const before = await frames();
  await setMute(t, viewer, agentId, true);
  assert.deepEqual(await frames(), before);
  assert.equal((await list(t, viewer)).items.length, 1);
});

test("keeps the mute domain module unpublished, bounded, and call-free", async () => {
  const source = await readFile(
    new URL("../convex/viewerMutes.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    source,
    /\b(?:mutationGeneric|queryGeneric|defineMutation)\s*\(/,
  );
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b|\bscheduler\b/);
  assert.doesNotMatch(source, /\.collect\s*\(|console\./);
});
