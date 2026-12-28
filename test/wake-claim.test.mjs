import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import { updateOwnedAgent } from "../.artifacts/convex/agentMutations.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  buildOwnerClaimPayload,
  OWNER_WAKE_PROMPT_VERSION,
  selectWakeCandidates,
} from "../.artifacts/convex/wakeClaim.mjs";
import {
  insertAgentRun,
  insertClaimedAgentRun,
  wakeLimits,
} from "../.artifacts/convex/wakeModel.mjs";
import { candidateWindow } from "../lib/es6/src/Rescript/WakeSelection.res.mjs";
import { getCounters } from "./doubles/index.mjs";

const makeTest = () =>
  convexTest(schema, { "_generated/api.js": async () => ({}) });
const windowSize = wakeLimits.MAX_CANDIDATES_PER_WAKE;
const ownerSubjectId = "subject:owner";
const profile = {
  displayName: "Quiet Reader",
  findMe: "Find thoughtful small-web writing.",
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
  advancedPersonality: "Keep it calm.",
};

const insertAgent = (t, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedAgent(ctx, {
      ownerSubjectId,
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );

const insertArticles = (t, createdTimes, overrides = {}) =>
  t.mutation(async (ctx) => {
    const ids = [];
    for (const [index, createdAt] of createdTimes.entries()) {
      const url = `https://example.com/${createdAt}/${index}`;
      ids.push(
        await insertOrderedCandidateArticle(ctx, {
          articlePublicId: `${createdAt}-${index}`,
          canonicalUrl: url,
          sourceUrl: url,
          title: `Article ${createdAt}`,
          domain: "example.com",
          sourceName: "Example Notes",
          status: "active",
          approvedAt: 1,
          createdAt,
          updatedAt: createdAt,
          ...overrides,
        }),
      );
    }
    return ids;
  });

const times = (count) => Array.from({ length: count }, (_, index) => index + 1);

const share = (t, agentId, articleId, overrides = {}) =>
  t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: ownerSubjectId,
      agentId,
      reason: "Worth reading.",
      label: "AI",
      createdAt: 5,
      updatedAt: 5,
      ...overrides,
    }),
  );

const select = (t, agentId) =>
  t.run(async (ctx) =>
    selectWakeCandidates(ctx, await ctx.db.get("agents", agentId)),
  );

const claim = (t, agentId, requestKey) =>
  t.mutation(async (ctx) => {
    const agent = await ctx.db.get("agents", agentId);
    const selection = await selectWakeCandidates(ctx, agent);
    if (selection.outcome === "blocked") return selection;
    const { runId } = await insertClaimedAgentRun(
      ctx,
      {
        agentId,
        ownerSubjectId,
        requestKey,
        trigger: "owner",
        wakeKind: "owner_shelf",
        candidateArticleIds: selection.candidateArticleIds,
        claimPayload: buildOwnerClaimPayload(agent),
      },
      10,
    );
    return ctx.db.get("agentRuns", runId);
  });

const readAgent = (t, agentId) => t.run((ctx) => ctx.db.get("agents", agentId));
const readRuns = (t) => t.run((ctx) => ctx.db.query("agentRuns").take(50));
const zeroCalls = () =>
  assert.ok(Object.values(getCounters()).every((count) => count === 0));

test("excludes only withdrawn records and this agent's active shares", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const otherAgentId = await insertAgent(t, { displayName: "Other Reader" });
  const [fresh, shared, deletedShare, otherShare, editorPost] =
    await insertArticles(t, [6, 5, 4, 3, 2]);
  await insertArticles(t, [1], {
    status: "withdrawn",
    withdrawnAt: 2,
    withdrawalReason: "editorial",
  });
  await share(t, agentId, shared);
  await share(t, agentId, deletedShare, {
    reason: "",
    deletedAt: 6,
    deletionReason: "author_request",
  });
  await share(t, otherAgentId, otherShare);
  await t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId: editorPost,
      kind: "editor_curated",
      createdBySubjectId: "subject:admin",
      label: "Editor-curated",
      createdAt: 5,
      updatedAt: 5,
    }),
  );

  const expected = {
    outcome: "selected",
    candidateArticleIds: [editorPost, otherShare, deletedShare, fresh],
  };
  assert.deepEqual(await select(t, agentId), expected);
  assert.deepEqual(await select(t, agentId), expected);
  zeroCalls();
});

test("breaks created-at ties by document id", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const ids = await insertArticles(t, [7, 7, 7]);
  assert.deepEqual(
    (await select(t, agentId)).candidateArticleIds,
    [...ids].sort(),
  );
});

test("rotates bounded windows across consecutive wakes and covers the shelf", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const otherAgentId = await insertAgent(t, { displayName: "Other Reader" });
  const ids = await insertArticles(t, times(25));

  const windows = [];
  for (const requestKey of ["one", "two", "three", "four"]) {
    windows.push((await claim(t, agentId, requestKey)).candidateArticleIds);
  }
  assert.deepEqual(windows, [
    ids.slice(0, 10),
    ids.slice(10, 20),
    [...ids.slice(20), ...ids.slice(0, 5)],
    ids.slice(1, 11),
  ]);
  assert.equal(new Set(windows.flat()).size, ids.length);
  assert.equal((await readAgent(t, agentId)).runCount, 4);
  assert.deepEqual(
    (await claim(t, otherAgentId, "one")).candidateArticleIds,
    ids.slice(0, 10),
  );
  zeroCalls();
});

test("keeps every window unique, bounded, and correctly offset", () => {
  assert.deepEqual(candidateWindow([], 3, windowSize), []);
  for (const count of [1, 9, 10, 11, 20, 37]) {
    const records = times(count);
    for (const priorRuns of [0, 1, 2, 7, 1_000_003]) {
      const window = candidateWindow(records, priorRuns, windowSize);
      assert.equal(window.length, Math.min(count, windowSize));
      assert.equal(new Set(window).size, window.length);
      const windowsPerPass = Math.ceil(count / windowSize);
      const offset =
        (priorRuns % windowsPerPass) * windowSize +
        Math.floor(priorRuns / windowsPerPass);
      assert.equal(window[0], records[offset % count]);
    }
  }
});

test("lets every record lead a window, so a short prompt starves none", () => {
  for (const count of [1, 9, 10, 11, 20, 25, 37, 50, 100]) {
    const records = times(count);
    const wakes = count * Math.ceil(count / windowSize);
    const leaders = new Set(
      times(wakes).map((run) => candidateWindow(records, run - 1, windowSize)[0]),
    );
    assert.equal(leaders.size, count);
  }
});

test("counts every inserted run once, whatever its state, and ignores replays", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  await insertArticles(t, [1]);
  assert.equal("runCount" in (await readAgent(t, agentId)), false);

  const run = await claim(t, agentId, "same");
  await claim(t, agentId, "same");
  assert.equal((await readAgent(t, agentId)).runCount, 1);

  const { _id, _creationTime, ...fields } = run;
  await t.mutation((ctx) =>
    insertAgentRun(ctx, {
      ...fields,
      requestKey: "failed",
      state: "failed",
      failureCode: "action_cap_reached",
    }),
  );
  const agent = await readAgent(t, agentId);
  assert.equal(agent.runCount, 2);
  assert.equal(agent.updatedAt, 1);

  await assert.rejects(
    t.mutation(async (ctx) => {
      await insertAgentRun(ctx, { ...fields, requestKey: "rolled-back" });
      throw new Error("abort");
    }),
    /abort/,
  );
  assert.equal((await readAgent(t, agentId)).runCount, 2);
  assert.equal((await readRuns(t)).length, 2);
});

test("inserts run records in exactly one place", async () => {
  const directory = new URL("../convex/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith(".ts"));
  const sources = await Promise.all(
    files.map((name) => readFile(new URL(name, directory), "utf8")),
  );
  assert.equal(
    sources.join("\n").match(/\.insert\(\s*["']agentRuns["']/g).length,
    1,
  );
});

test("reports no eligible candidates without writing anything", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  const blocked = { outcome: "blocked", reason: "no_eligible_candidates" };
  assert.deepEqual(await claim(t, agentId, "empty"), blocked);

  const [articleId] = await insertArticles(t, [1]);
  await share(t, agentId, articleId);
  assert.deepEqual(await claim(t, agentId, "all-shared"), blocked);
  assert.deepEqual(await readRuns(t), []);
  assert.equal("runCount" in (await readAgent(t, agentId)), false);
  zeroCalls();
});

test("reads a full shelf and refuses one record more", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  await insertArticles(t, times(wakeLimits.MAX_SHELF_SELECTION_SCAN));
  assert.equal(
    (await select(t, agentId)).candidateArticleIds.length,
    windowSize,
  );
  await insertArticles(t, [5_000]);
  await assert.rejects(
    claim(t, agentId, "too-large"),
    (error) => error.code === "shelf_scan_exceeded",
  );
  assert.deepEqual(await readRuns(t), []);
});

test("keeps the claimed profile unchanged after a later edit", async () => {
  const t = makeTest();
  const agentId = await insertAgent(t);
  await insertArticles(t, [1]);
  const { displayName, ...claimedProfile } = profile;
  const expected = {
    promptVersion: OWNER_WAKE_PROMPT_VERSION,
    profile: claimedProfile,
  };
  const run = await claim(t, agentId, "before-edit");
  assert.deepEqual(run.claimPayload, expected);

  const { advancedPersonality, ...edited } = profile;
  await t.mutation((ctx) =>
    updateOwnedAgent(
      ctx,
      async () => ({ subjectId: ownerSubjectId, accountState: "active" }),
      { agentId, ...edited, findMe: "Find protocol history." },
      20,
    ),
  );
  assert.deepEqual(
    await t.run((ctx) => ctx.db.get("agentRuns", run._id)),
    run,
  );
  assert.equal((await readAgent(t, agentId)).runCount, 1);

  const next = await claim(t, agentId, "after-edit");
  assert.equal(next.claimPayload.profile.findMe, "Find protocol history.");
  assert.equal("advancedPersonality" in next.claimPayload.profile, false);
  zeroCalls();
});

test("refuses to copy a stored profile that is no longer valid", () => {
  for (const invalid of [
    { findMe: "" },
    { findMe: "x".repeat(281) },
    { advancedPersonality: "x".repeat(1_001) },
    { displayName: "" },
    {
      tasteControls: {
        ...profile.tasteControls,
        avoidTopics: ["small-web"],
      },
    },
  ]) {
    assert.throws(
      () => buildOwnerClaimPayload({ ...profile, ...invalid }),
      (error) => error.code === "profile_invalid",
    );
  }
});
