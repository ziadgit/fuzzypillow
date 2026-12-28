import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import {
  PRESET_TOKENS,
  shouldApplyPublishedThemeVersion,
  themeLimits,
} from "../.artifacts/convex/themeModel.mjs";
import {
  discardThemeDraft,
  listThemeVersions,
  publishThemeDraft,
  publishedTheme,
  readAdminThemeDraft,
  readPublishedTheme,
  revertThemeToVersion,
  saveThemeDraft,
} from "../.artifacts/convex/themes.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const now = 1_000_000;
const adminSubjectId = "subject:admin";
const readerSubjectId = "subject:reader";

const admin = async () => ({
  subjectId: adminSubjectId,
  accountState: "active",
  publicDisplayHandle: "theme-curator",
});
const adminWithoutHandle = async () => ({
  subjectId: adminSubjectId,
  accountState: "active",
});
const reader = async () => ({
  subjectId: readerSubjectId,
  accountState: "active",
  publicDisplayHandle: "reader",
});
const anonymous = async () => null;
const inactive = async () => ({
  subjectId: "subject:inactive",
  accountState: "inactive",
});

const tableNames = JSON.parse(schema.export()).tables.map(
  (table) => table.tableName,
);
const snapshot = (t) =>
  t.run(async (ctx) => {
    const records = {};
    for (const tableName of tableNames) {
      records[tableName] = await ctx.db.query(tableName).take(1_000);
    }
    return records;
  });

const setupAdmin = async (t) => {
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: adminSubjectId,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
};

const save = (t, resolver, args, timestamp = now) =>
  t.mutation((ctx) => saveThemeDraft(ctx, resolver, args, timestamp));
const discard = (t, resolver) =>
  t.mutation((ctx) => discardThemeDraft(ctx, resolver));
const publish = (t, resolver, timestamp = now) =>
  t.mutation((ctx) => publishThemeDraft(ctx, resolver, timestamp));
const revert = (t, resolver, targetVersionNumber, timestamp = now) =>
  t.mutation((ctx) =>
    revertThemeToVersion(ctx, resolver, { targetVersionNumber }, timestamp),
  );
const readDraft = (t, resolver) =>
  t.run((ctx) => readAdminThemeDraft(ctx, resolver));
const readPublished = (t) => t.run((ctx) => readPublishedTheme(ctx));
const readHistory = (t, resolver, args = {}) =>
  t.run((ctx) => listThemeVersions(ctx, resolver, args));

const expectCode = async (operation, code, label = "") => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}${label ? ` for ${label}` : ""}`);
  assert.equal(error.code, code, label);
  return error;
};

const clone = (value) => structuredClone(value);
const changedTokens = (background = "#FFFFFF") => {
  const tokens = clone(PRESET_TOKENS);
  tokens.palette.background = background;
  tokens.palette.surface = background;
  return tokens;
};
const lowContrastTokens = () => {
  const tokens = clone(PRESET_TOKENS);
  tokens.palette.background = "#FFFFFF";
  tokens.palette.surface = "#FFFFFF";
  tokens.palette.ink = "#777777";
  return tokens;
};
const assertZeroCalls = () => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
};

class SimulatedTransactionConflict extends Error {}

const createThemePublishRaceHarness = () => {
  const adminRole = {
    _id: "principalRoles|admin",
    subjectId: adminSubjectId,
    role: "admin",
    state: "active",
  };
  let revision = 0;
  let versions = [];
  let state = {
    _id: "themeState|community",
    singletonKey: "community",
    draftTokens: PRESET_TOKENS,
    draftUpdatedAt: 1,
    draftUpdatedBy: adminSubjectId,
    draftUpdatedByHandle: "theme-curator",
  };

  const begin = () => {
    const snapshotRevision = revision;
    const snapshotVersions = versions.map((version) => ({ ...version }));
    const snapshotState = { ...state };
    const pendingVersions = [];
    let pendingPointer;

    const versionBuilder = {
      gte: () => versionBuilder,
      lt: () => versionBuilder,
      eq: () => versionBuilder,
      order: () => versionBuilder,
      first: async () =>
        snapshotVersions.length === 0
          ? null
          : { ...snapshotVersions[snapshotVersions.length - 1] },
      unique: async () =>
        snapshotVersions.length === 0
          ? null
          : { ...snapshotVersions[snapshotVersions.length - 1] },
    };

    const ctx = {
      db: {
        query: (tableName) => ({
          withIndex: () => {
            if (tableName === "principalRoles") {
              return { unique: async () => ({ ...adminRole }) };
            }
            if (tableName === "themeState") {
              return { unique: async () => ({ ...snapshotState }) };
            }
            if (tableName === "themeVersions") return versionBuilder;
            if (tableName === "accountClosures") {
              return { first: async () => null };
            }
            throw new Error(`unexpected query: ${tableName}`);
          },
        }),
        insert: async (tableName, value) => {
          if (tableName !== "themeVersions") throw new Error("unexpected insert");
          const id = `themeVersions|${snapshotVersions.length + pendingVersions.length + 1}`;
          pendingVersions.push({ _id: id, ...value });
          return id;
        },
        patch: async (tableName, _id, patch) => {
          if (tableName !== "themeState") throw new Error("unexpected patch");
          pendingPointer = patch.publishedVersionId;
        },
      },
    };

    return {
      ctx,
      commit: async () => {
        if (snapshotRevision !== revision) {
          throw new SimulatedTransactionConflict();
        }
        versions = [...versions, ...pendingVersions];
        if (pendingPointer !== undefined) state.publishedVersionId = pendingPointer;
        revision += 1;
      },
    };
  };

  return {
    begin,
    get versions() {
      return versions.map((version) => ({ ...version }));
    },
    get state() {
      return { ...state };
    },
  };
};

test("saves and discards one admin-only shared draft without touching the published pointer", async () => {
  const t = makeTest();
  await setupAdmin(t);
  const before = await snapshot(t);

  assert.deepEqual(await readDraft(t, admin), { state: "empty" });
  await expectCode(save(t, reader, { tokens: PRESET_TOKENS }), "denied");
  await expectCode(save(t, anonymous, { tokens: PRESET_TOKENS }), "unauthenticated");
  await expectCode(save(t, inactive, { tokens: PRESET_TOKENS }), "account_inactive");
  await expectCode(
    save(t, adminWithoutHandle, { tokens: PRESET_TOKENS }),
    "denied",
  );
  await expectCode(
    save(t, admin, { tokens: { ...PRESET_TOKENS, extra: true } }),
    "tokens_invalid",
  );
  await expectCode(
    save(t, admin, {
      tokens: PRESET_TOKENS,
      draftUpdatedBy: "subject:forged",
    }),
    "tokens_invalid",
  );
  assert.deepEqual(await snapshot(t), before);

  const lowercase = clone(PRESET_TOKENS);
  lowercase.palette.background = lowercase.palette.background.toLowerCase();
  const saved = await save(t, admin, { tokens: lowercase });
  assert.equal(saved.draftUpdatedAt, now);
  assert.equal(Array.isArray(saved.warnings), true);
  const state = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal(state.draftTokens.palette.background, "#F5EFE3");
  assert.equal(state.draftUpdatedAt, now);
  assert.equal(state.draftUpdatedBy, adminSubjectId);
  assert.equal(state.draftUpdatedByHandle, "theme-curator");
  assert.equal(state.publishedVersionId, undefined);
  const renamedAdmin = async () => ({
    subjectId: adminSubjectId,
    accountState: "active",
    publicDisplayHandle: "renamed-curator",
  });
  assert.equal(
    (await readDraft(t, renamedAdmin)).draftUpdatedByHandle,
    "theme-curator",
  );
  assert.deepEqual(await readPublished(t), {
    state: "preset",
    tokens: PRESET_TOKENS,
  });
  assert.deepEqual(await readHistory(t, admin), { items: [], nextCursor: null });

  const firstTokens = changedTokens("#FFFFFF");
  const secondTokens = changedTokens("#FCF8EE");
  await Promise.all([
    save(t, admin, { tokens: firstTokens }, now + 1),
    save(t, admin, { tokens: secondTokens }, now + 2),
  ]);
  const finalState = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal([now + 1, now + 2].includes(finalState.draftUpdatedAt), true);
  assert.equal(finalState.draftUpdatedBy, adminSubjectId);
  assert.equal(finalState.draftUpdatedByHandle, "theme-curator");
  const finalFrame = await readDraft(t, admin);
  assert.equal(finalFrame.state, "saved");
  assert.equal(finalFrame.draftUpdatedAt, finalState.draftUpdatedAt);

  assert.deepEqual(await discard(t, admin), { state: "discarded" });
  assert.deepEqual(await discard(t, admin), { state: "discarded" });
  const discardedState = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  for (const field of [
    "draftTokens",
    "draftUpdatedAt",
    "draftUpdatedBy",
    "draftUpdatedByHandle",
  ]) {
    assert.equal(Object.hasOwn(discardedState, field), false, field);
  }
  assert.deepEqual(await readDraft(t, admin), { state: "empty" });
  assertZeroCalls();
});

test("fails closed for every unauthorized theme read and mutation", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await save(t, admin, { tokens: PRESET_TOKENS });
  const before = await snapshot(t);

  const operations = [
    ["saveThemeDraft", (resolver) => save(t, resolver, { tokens: PRESET_TOKENS })],
    ["discardThemeDraft", (resolver) => discard(t, resolver)],
    ["publishThemeDraft", (resolver) => publish(t, resolver)],
    ["revertThemeToVersion", (resolver) => revert(t, resolver, 1)],
    ["readAdminThemeDraft", (resolver) => readDraft(t, resolver)],
    ["listThemeVersions", (resolver) => readHistory(t, resolver)],
  ];
  for (const [name, operation] of operations) {
    await expectCode(operation(reader), "denied", name);
    await expectCode(operation(anonymous), "unauthenticated", name);
    await expectCode(operation(inactive), "account_inactive", name);
  }
  assert.deepEqual(await snapshot(t), before);

  const grant = await t.run((ctx) =>
    ctx.db.query("principalRoles").withIndex("by_subjectId_and_role", (query) =>
      query.eq("subjectId", adminSubjectId).eq("role", "admin"),
    ).unique(),
  );
  await t.mutation((ctx) =>
    ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 2,
      revokedBy: adminSubjectId,
    }),
  );
  const afterRevocation = await snapshot(t);
  for (const [name, operation] of operations) {
    await expectCode(operation(admin), "denied", name);
  }
  assert.deepEqual(await snapshot(t), afterRevocation);
  assertZeroCalls();
});

test("publishes only the persisted draft and leaves every failed publish atomic", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await expectCode(publish(t, admin), "draft_missing");
  await expectCode(publish(t, reader), "denied");

  await save(t, admin, { tokens: changedTokens("#FFFFFF") });
  const first = await publish(t, admin);
  assert.deepEqual(first, { versionNumber: 1, publishedAt: now });
  const versionsAfterFirst = await t.run((ctx) =>
    ctx.db.query("themeVersions").take(10),
  );
  assert.equal(versionsAfterFirst.length, 1);
  assert.equal(versionsAfterFirst[0].publishedBy, adminSubjectId);
  assert.deepEqual(await readPublished(t), {
    state: "published",
    versionNumber: 1,
    tokens: changedTokens("#FFFFFF"),
    publishedAt: now,
  });
  const publicJson = JSON.stringify(await readPublished(t));
  assert.equal(publicJson.includes(adminSubjectId), false);
  assert.equal(publicJson.includes("draft"), false);
  assert.equal(publicJson.includes("publishedBy"), false);
  assert.equal(shouldApplyPublishedThemeVersion(undefined, 1), true);
  assert.equal(shouldApplyPublishedThemeVersion(1, 1), false);
  assert.equal(shouldApplyPublishedThemeVersion(1, 2), true);

  // A draft write may re-run the public query, but its unchanged version is stale.
  await save(t, admin, { tokens: changedTokens("#FCF8EE") }, now + 10);
  assert.equal((await readPublished(t)).versionNumber, 1);
  assert.equal(shouldApplyPublishedThemeVersion(1, 1), false);
  const pointerBeforeDiscard = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  await discard(t, admin);
  const stateAfterDiscard = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal(
    stateAfterDiscard.publishedVersionId,
    pointerBeforeDiscard.publishedVersionId,
  );
  assert.equal(Object.hasOwn(stateAfterDiscard, "draftTokens"), false);
  assert.equal((await readPublished(t)).versionNumber, 1);
  await save(t, admin, { tokens: changedTokens("#FCF8EE") }, now + 11);

  // A lost response is reconciled with one public read-back, not a retry.
  assert.equal((await readPublished(t)).versionNumber, 1);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("themeVersions").take(10))).length,
    1,
  );

  const second = await publish(t, admin, now + 1);
  assert.deepEqual(second, { versionNumber: 2, publishedAt: now + 1 });
  const pointerBeforeFailure = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );

  await save(t, admin, { tokens: lowContrastTokens() }, now + 2);
  const contrastError = await expectCode(
    publish(t, admin, now + 3),
    "contrast_failure",
  );
  assert.equal(Array.isArray(contrastError.details.pairs), true);
  assert.equal(
    contrastError.details.pairs.some((pair) => pair.pair === "ink/background"),
    true,
  );
  assert.equal(
    contrastError.details.pairs.some((pair) => pair.pair === "ink/surface"),
    true,
  );
  const pointerAfterFailure = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal(pointerAfterFailure.publishedVersionId, pointerBeforeFailure.publishedVersionId);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("themeVersions").take(10))).length,
    2,
  );

  await t.mutation((ctx) =>
    ctx.db.patch("themeState", pointerAfterFailure._id, {
      draftTokens: { schemaVersion: 2 },
    }),
  );
  await expectCode(publish(t, admin, now + 4), "tokens_invalid");
  const pointerAfterInvalid = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal(pointerAfterInvalid.publishedVersionId, pointerBeforeFailure.publishedVersionId);
  assert.equal(
    (await t.run((ctx) => ctx.db.query("themeVersions").take(10))).length,
    2,
  );

  await save(t, admin, { tokens: changedTokens("#FCF8EE") }, now + 5);
  const concurrent = await Promise.all([
    publish(t, admin, now + 6),
    publish(t, admin, now + 7),
  ]);
  assert.deepEqual(
    concurrent.map((result) => result.versionNumber).sort((a, b) => a - b),
    [3, 4],
  );
  assert.equal(
    (await t.run((ctx) => ctx.db.query("themeVersions").take(10))).length,
    4,
  );
  assertZeroCalls();
});

test("serializes conflicting publishes into strictly increasing versions", async () => {
  const harness = createThemePublishRaceHarness();
  const firstTransaction = harness.begin();
  const conflictingTransaction = harness.begin();

  const first = await publishThemeDraft(firstTransaction.ctx, admin, 100);
  const conflicting = await publishThemeDraft(conflictingTransaction.ctx, admin, 101);
  assert.equal(first.versionNumber, 1);
  assert.equal(conflicting.versionNumber, 1);

  await firstTransaction.commit();
  await assert.rejects(
    () => conflictingTransaction.commit(),
    (error) => error instanceof SimulatedTransactionConflict,
  );

  const retryTransaction = harness.begin();
  const retried = await publishThemeDraft(retryTransaction.ctx, admin, 102);
  await retryTransaction.commit();
  assert.equal(retried.versionNumber, 2);
  assert.deepEqual(
    harness.versions.map((version) => version.versionNumber),
    [1, 2],
  );
  assert.equal(harness.state.publishedVersionId, harness.versions[1]._id);
  assertZeroCalls();
});

test("keeps immutable history, reverts as a new version, and converges two observers", async () => {
  const t = makeTest();
  await setupAdmin(t);
  const observe = async () => {
    const first = await readPublished(t);
    const second = await readPublished(t);
    assert.deepEqual(second, first);
    return first;
  };

  assert.equal((await observe()).state, "preset");
  await save(t, admin, { tokens: changedTokens("#FFFFFF") });
  await publish(t, admin, 10);
  await save(t, admin, { tokens: changedTokens("#FCF8EE") }, 20);
  await publish(t, admin, 20);
  await save(t, admin, { tokens: changedTokens("#F5EFE3") }, 30);
  await publish(t, admin, 30);
  const fourthDraft = changedTokens("#FCF8EE");
  await save(t, admin, { tokens: fourthDraft }, 40);

  const versionsBefore = await t.run((ctx) =>
    ctx.db.query("themeVersions").take(10),
  );
  const stateBefore = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  const firstVersionId = versionsBefore[0]._id;
  const reverted = await revert(t, admin, 1, 50);
  assert.equal(reverted.versionNumber, 4);
  assert.equal(reverted.revertedFromVersionId, firstVersionId);

  const versionsAfter = await t.run((ctx) =>
    ctx.db.query("themeVersions").take(10),
  );
  assert.equal(versionsAfter.length, 4);
  assert.deepEqual(
    versionsAfter.filter((version) => version.versionNumber <= 3),
    versionsBefore,
  );
  const stateAfter = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.deepEqual(stateAfter.draftTokens, stateBefore.draftTokens);
  assert.equal(stateAfter.draftUpdatedAt, stateBefore.draftUpdatedAt);
  assert.equal(stateAfter.draftUpdatedBy, stateBefore.draftUpdatedBy);
  assert.equal(stateAfter.draftUpdatedByHandle, stateBefore.draftUpdatedByHandle);
  assert.notEqual(stateAfter.publishedVersionId, stateBefore.publishedVersionId);

  const observed = await observe();
  assert.equal(observed.state, "published");
  assert.equal(observed.versionNumber, 4);
  assert.deepEqual(observed.tokens, changedTokens("#FFFFFF"));

  const history = await readHistory(t, admin);
  assert.deepEqual(
    history.items.map((item) => item.versionNumber),
    [4, 3, 2, 1],
  );
  assert.equal(history.items[0].isCurrent, true);
  assert.equal(history.items.slice(1).every((item) => item.isCurrent === false), true);
  assert.equal(history.items[0].revertedFromVersionId, firstVersionId);
  assert.equal(JSON.stringify(history).includes(adminSubjectId), false);
  assert.equal(JSON.stringify(history).includes("publishedBy"), false);
  assert.equal(history.nextCursor, null);

  const beforeFailedRevert = await snapshot(t);
  await expectCode(revert(t, admin, 4, 60), "revert_target_is_current");
  await expectCode(revert(t, admin, 99, 60), "revert_target_unknown");
  await expectCode(revert(t, reader, 1, 60), "denied");
  assert.deepEqual(await snapshot(t), beforeFailedRevert);

  const adminGrant = await t.run((ctx) =>
    ctx.db.query("principalRoles").withIndex("by_subjectId_and_role", (query) =>
      query.eq("subjectId", adminSubjectId).eq("role", "admin"),
    ).unique(),
  );
  await t.mutation((ctx) =>
    ctx.db.patch("principalRoles", adminGrant._id, {
      state: "revoked",
      revokedAt: 70,
      revokedBy: adminSubjectId,
    }),
  );
  await expectCode(readDraft(t, admin), "denied");
  await expectCode(readHistory(t, admin), "denied");
  assert.equal((await observe()).versionNumber, 4);
  assertZeroCalls();
});

test("bounds history pages with an opaque descending cursor", async () => {
  const t = makeTest();
  await setupAdmin(t);
  const versionIds = await t.mutation(async (ctx) => {
    const ids = [];
    for (let versionNumber = 1; versionNumber <= 52; versionNumber += 1) {
      ids.push(
        await ctx.db.insert("themeVersions", {
          versionNumber,
          tokens: PRESET_TOKENS,
          publishedBy: adminSubjectId,
          publishedAt: versionNumber,
        }),
      );
    }
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId: ids.at(-1),
    });
    return ids;
  });

  await expectCode(readHistory(t, reader), "denied");
  await expectCode(readHistory(t, admin, { cursor: "bad" }), "cursor_invalid");
  await expectCode(
    readHistory(t, admin, { cursor: "theme-v1:0" }),
    "cursor_invalid",
  );
  const firstPage = await readHistory(t, admin);
  assert.equal(firstPage.items.length, themeLimits.MAX_THEME_HISTORY_ITEMS);
  assert.deepEqual(
    firstPage.items.map((item) => item.versionNumber),
    Array.from({ length: themeLimits.MAX_THEME_HISTORY_ITEMS }, (_, index) =>
      52 - index,
    ),
  );
  assert.equal(firstPage.nextCursor, "theme-v1:3");
  assert.equal(firstPage.items[0].isCurrent, true);
  const state = await t.run((ctx) =>
    ctx.db.query("themeState").withIndex("by_singletonKey", (query) =>
      query.eq("singletonKey", "community"),
    ).unique(),
  );
  assert.equal(state.publishedVersionId, versionIds.at(-1));

  const secondPage = await readHistory(t, admin, { cursor: firstPage.nextCursor });
  assert.deepEqual(
    secondPage.items.map((item) => item.versionNumber),
    [2, 1],
  );
  assert.equal(secondPage.nextCursor, null);
  assertZeroCalls();
});

test("keeps theme operations independent from the global model pause", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await t.mutation((ctx) =>
    ctx.db.insert("modelControlState", {
      singletonKey: "modelControl",
      globalPaused: true,
      globalPauseGeneration: 1,
      updatedAt: 1,
      updatedBy: adminSubjectId,
    }),
  );
  await save(t, admin, { tokens: PRESET_TOKENS });
  assert.deepEqual(await publish(t, admin), {
    versionNumber: 1,
    publishedAt: now,
  });
  assertZeroCalls();
});

test("falls back to the preset when a stored published frame is invalid", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await t.mutation(async (ctx) => {
    const versionId = await ctx.db.insert("themeVersions", {
      versionNumber: 1,
      tokens: { schemaVersion: 2 },
      publishedBy: adminSubjectId,
      publishedAt: 1,
    });
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId: versionId,
    });
  });
  assert.deepEqual(await readPublished(t), {
    state: "preset",
    tokens: PRESET_TOKENS,
  });
  assertZeroCalls();
});

test("exposes only the public projection boundary and no deployment side effect", async () => {
  const source = await readFile(
    new URL("../convex/themes.ts", import.meta.url),
    "utf8",
  );
  assert.equal(typeof publishedTheme, "function");
  assert.match(source, /export const publishedTheme = queryGeneric/);
  assert.doesNotMatch(source, /\b(?:mutationGeneric|defineMutation)\s*\(/);
  assert.doesNotMatch(source, /\b(?:fetch|modelCall|readFile)\s*\(/);
  assert.doesNotMatch(source, /ctx\.db\.delete\(\s*"themeVersions"/);
  assert.doesNotMatch(source, /convex\s+(?:dev|deploy|run)/);
  assertZeroCalls();
});
