import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import * as adminThemes from "../.artifacts/convex/adminThemes.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  PRESET_TOKENS,
  themeLimits,
} from "../.artifacts/convex/themeModel.mjs";
import { readPublishedTheme } from "../.artifacts/convex/themes.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const issuer = "https://api.workos.com/";
const adminSubject = "user_01themeadmin";
const readerSubject = "user_01themereader";
const identity = (subject) => ({ issuer, subject });

const identityContext = (ctx, currentIdentity) => ({
  db: ctx.db,
  auth: {
    getUserIdentity: async () =>
      currentIdentity === null
        ? null
        : {
            ...currentIdentity,
            tokenIdentifier: `${currentIdentity.issuer}|${currentIdentity.subject}`,
          },
  },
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
      subjectId: adminSubject,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    }),
  );
};

const query = (t, currentIdentity, name, args = {}) =>
  t.run((ctx) =>
    adminThemes[name]._handler(identityContext(ctx, currentIdentity), args),
  );
const mutate = (t, currentIdentity, name, args = {}) =>
  t.mutation((ctx) =>
    adminThemes[name]._handler(identityContext(ctx, currentIdentity), args),
  );

const expectFailure = async (operation, code) => {
  const result = await operation;
  assert.equal(result.ok, false, `expected ${code}`);
  assert.equal(result.error.code, code);
  return result.error;
};

const successValue = (result) => {
  assert.equal(result.ok, true);
  return result.value;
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

test("exposes only authenticated admin theme operations with stable transport errors", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await mutate(t, identity(adminSubject), "saveThemeDraft", {
    tokens: PRESET_TOKENS,
  });
  const before = await snapshot(t);

  const operations = [
    ["adminThemeDraft", () => query(t, identity(readerSubject), "adminThemeDraft")],
    [
      "listThemeVersions",
      () => query(t, identity(readerSubject), "listThemeVersions"),
    ],
    [
      "saveThemeDraft",
      () =>
        mutate(t, identity(readerSubject), "saveThemeDraft", {
          tokens: PRESET_TOKENS,
        }),
    ],
    [
      "discardThemeDraft",
      () => mutate(t, identity(readerSubject), "discardThemeDraft"),
    ],
    [
      "publishThemeDraft",
      () => mutate(t, identity(readerSubject), "publishThemeDraft"),
    ],
    [
      "revertThemeToVersion",
      () =>
        mutate(t, identity(readerSubject), "revertThemeToVersion", {
          targetVersionNumber: 1,
        }),
    ],
  ];

  for (const [name, operation] of operations) {
    await expectFailure(operation(), "denied", name);
  }
  await expectFailure(
    query(t, null, "adminThemeDraft"),
    "unauthenticated",
    "adminThemeDraft",
  );
  await expectFailure(
    mutate(t, null, "publishThemeDraft"),
    "unauthenticated",
    "publishThemeDraft",
  );
  assert.deepEqual(await snapshot(t), before);

  const grant = await t.run((ctx) =>
    ctx.db.query("principalRoles").withIndex("by_subjectId_and_role", (query) =>
      query.eq("subjectId", adminSubject).eq("role", "admin"),
    ).unique(),
  );
  await t.mutation((ctx) =>
    ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 2,
      revokedBy: adminSubject,
    }),
  );
  const afterRevocation = await snapshot(t);
  for (const [name, operation] of operations) {
    await expectFailure(operation(), "denied", `revoked ${name}`);
  }
  assert.deepEqual(await snapshot(t), afterRevocation);

  const closed = makeTest();
  await setupAdmin(closed);
  await closed.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId: adminSubject,
      state: "closure_requested",
      identityClosure: "pending",
      requestedAt: 1,
      updatedAt: 1,
      progress: { stage: "not_started", processed: 0 },
    }),
  );
  await expectFailure(
    query(closed, identity(adminSubject), "adminThemeDraft"),
    "denied",
    "closed admin draft",
  );

  for (const name of [
    "adminThemeDraft",
    "listThemeVersions",
    "saveThemeDraft",
    "discardThemeDraft",
    "publishThemeDraft",
    "revertThemeToVersion",
  ]) {
    assert.equal(adminThemes[name].isPublic, true, name);
  }
  assert.equal(adminThemes.adminThemeDraft.isQuery, true);
  assert.equal(adminThemes.listThemeVersions.isQuery, true);
  for (const name of [
    "saveThemeDraft",
    "discardThemeDraft",
    "publishThemeDraft",
    "revertThemeToVersion",
  ]) {
    assert.equal(adminThemes[name].isMutation, true, name);
  }
  const expectedArgumentKeys = {
    adminThemeDraft: [],
    listThemeVersions: ["cursor"],
    saveThemeDraft: ["tokens"],
    discardThemeDraft: [],
    publishThemeDraft: [],
    revertThemeToVersion: ["targetVersionNumber"],
  };
  for (const [name, keys] of Object.entries(expectedArgumentKeys)) {
    const validator = JSON.parse(adminThemes[name].exportArgs());
    assert.equal(validator.type, "object", name);
    assert.deepEqual(Object.keys(validator.value), keys, name);
  }
  assertZeroCalls();
});

test("saves, publishes, reverts, and projects bounded history without private identities", async () => {
  const t = makeTest();
  await setupAdmin(t);

  assert.deepEqual(
    successValue(
      await query(t, identity(adminSubject), "adminThemeDraft"),
    ),
    { state: "empty" },
  );
  const saved = successValue(
    await mutate(t, identity(adminSubject), "saveThemeDraft", {
      tokens: PRESET_TOKENS,
    }),
  );
  assert.equal(Number.isSafeInteger(saved.draftUpdatedAt), true);
  assert.equal(Array.isArray(saved.warnings), true);

  const draft = successValue(
    await query(t, identity(adminSubject), "adminThemeDraft"),
  );
  assert.equal(draft.state, "saved");
  assert.match(draft.draftUpdatedByHandle, /^reader_[0-9a-f]{16}$/);
  assert.equal(draft.draftUpdatedByHandle.includes(adminSubject), false);
  assert.deepEqual(draft.draftTokens, PRESET_TOKENS);

  const invalid = await expectFailure(
    mutate(t, identity(adminSubject), "saveThemeDraft", {
      tokens: { ...PRESET_TOKENS, extra: true },
    }),
    "tokens_invalid",
  );
  assert.equal(Array.isArray(invalid.details.issues), true);

  const first = successValue(
    await mutate(t, identity(adminSubject), "publishThemeDraft"),
  );
  assert.equal(first.versionNumber, 1);
  assert.equal(Number.isSafeInteger(first.publishedAt), true);

  await mutate(t, identity(adminSubject), "saveThemeDraft", {
    tokens: changedTokens("#FCF8EE"),
  });
  const second = successValue(
    await mutate(t, identity(adminSubject), "publishThemeDraft"),
  );
  assert.equal(second.versionNumber, 2);

  const draftBeforeRevert = successValue(
    await query(t, identity(adminSubject), "adminThemeDraft"),
  );
  const reverted = successValue(
    await mutate(t, identity(adminSubject), "revertThemeToVersion", {
      targetVersionNumber: 1,
    }),
  );
  assert.equal(reverted.versionNumber, 3);
  assert.equal(typeof reverted.revertedFromVersionId, "string");
  assert.notEqual(reverted.revertedFromVersionId, "");
  assert.deepEqual(
    successValue(
      await query(t, identity(adminSubject), "adminThemeDraft"),
    ),
    draftBeforeRevert,
  );

  const history = successValue(
    await query(t, identity(adminSubject), "listThemeVersions"),
  );
  assert.deepEqual(
    history.items.map((item) => item.versionNumber),
    [3, 2, 1],
  );
  assert.equal(history.items[0].isCurrent, true);
  assert.equal(history.items[0].revertedFromVersionId, reverted.revertedFromVersionId);
  assert.equal(JSON.stringify(history).includes(adminSubject), false);
  assert.equal(JSON.stringify(history).includes("publishedBy"), false);
  assert.equal(history.nextCursor, null);

  await expectFailure(
    mutate(t, identity(adminSubject), "revertThemeToVersion", {
      targetVersionNumber: 3,
    }),
    "revert_target_is_current",
  );
  await expectFailure(
    mutate(t, identity(adminSubject), "revertThemeToVersion", {
      targetVersionNumber: 99,
    }),
    "revert_target_unknown",
  );
  await expectFailure(
    query(t, identity(adminSubject), "listThemeVersions", { cursor: "bad" }),
    "cursor_invalid",
  );

  await mutate(t, identity(adminSubject), "saveThemeDraft", {
    tokens: lowContrastTokens(),
  });
  const contrast = await expectFailure(
    mutate(t, identity(adminSubject), "publishThemeDraft"),
    "contrast_failure",
  );
  assert.equal(Array.isArray(contrast.details.pairs), true);
  assert.equal(
    contrast.details.pairs.some((pair) => pair.pair === "ink/background"),
    true,
  );
  assert.equal(
    (await t.run((ctx) => ctx.db.query("themeVersions").take(20))).length,
    3,
  );

  const published = await t.run((ctx) => readPublishedTheme(ctx));
  assert.equal(published.state, "published");
  assert.equal(JSON.stringify(published).includes("draft"), false);
  assert.equal(JSON.stringify(published).includes(adminSubject), false);
  assertZeroCalls();
});

test("bounds the admin history query to the fixed page size", async () => {
  const t = makeTest();
  await setupAdmin(t);
  await t.mutation(async (ctx) => {
    const ids = [];
    for (let versionNumber = 1; versionNumber <= 52; versionNumber += 1) {
      ids.push(
        await ctx.db.insert("themeVersions", {
          versionNumber,
          tokens: PRESET_TOKENS,
          publishedBy: adminSubject,
          publishedAt: versionNumber,
        }),
      );
    }
    await ctx.db.insert("themeState", {
      singletonKey: "community",
      publishedVersionId: ids.at(-1),
    });
  });

  const first = successValue(
    await query(t, identity(adminSubject), "listThemeVersions"),
  );
  assert.equal(first.items.length, themeLimits.MAX_THEME_HISTORY_ITEMS);
  assert.equal(first.items[0].versionNumber, 52);
  assert.equal(first.nextCursor, "theme-v1:3");
  const second = successValue(
    await query(t, identity(adminSubject), "listThemeVersions", {
      cursor: first.nextCursor,
    }),
  );
  assert.deepEqual(
    second.items.map((item) => item.versionNumber),
    [2, 1],
  );
  assert.equal(second.nextCursor, null);
  assertZeroCalls();
});

test("adapts the authenticated browser boundary and preserves typed failures", async () => {
  const sourceModule = await import(
    "../lib/es6/src/Rescript/AdminThemeSource.res.mjs"
  );
  assert.equal(
    typeof sourceModule.makeAdminThemeSourceForReadingRoomClient,
    "function",
  );
  const calls = [];
  const updates = [];
  const page = {
    items: [],
    nextCursor: null,
  };
  const client = {
    onUpdate(reference, args, onPage, onError) {
      const update = {
        name: getFunctionName(reference),
        args,
        onPage,
        onError,
      };
      updates.push(update);
      return () => {};
    },
    query(reference, args) {
      calls.push({ name: getFunctionName(reference), args, kind: "query" });
      return Promise.resolve({ ok: true, value: page });
    },
    mutation(reference, args) {
      calls.push({ name: getFunctionName(reference), args, kind: "mutation" });
      if (getFunctionName(reference) === "adminThemes:saveThemeDraft") {
        return Promise.resolve({
          ok: true,
          value: { draftUpdatedAt: 1, warnings: [] },
        });
      }
      if (getFunctionName(reference) === "adminThemes:discardThemeDraft") {
        return Promise.resolve({ ok: true, value: { state: "discarded" } });
      }
      if (getFunctionName(reference) === "adminThemes:publishThemeDraft") {
        return Promise.resolve({
          ok: true,
          value: { versionNumber: 1, publishedAt: 1 },
        });
      }
      return Promise.resolve({
        ok: true,
        value: {
          versionNumber: 2,
          revertedFromVersionId: "themeVersions|one",
        },
      });
    },
  };
  const source = sourceModule.makeConvexAdminThemeSource(client);
  const failures = [];
  const stop = source.subscribeDraft(
    (draft) => failures.push(draft),
    (failure) => failures.push(failure),
  );
  assert.equal(updates.length, 1);
  assert.equal(updates[0].name, "adminThemes:adminThemeDraft");
  assert.deepEqual(updates[0].args, {});
  updates[0].onPage({ ok: true, value: { state: "empty" } });
  updates[0].onPage({ ok: false, error: { code: "denied" } });
  updates[0].onPage({
    ok: false,
    error: {
      code: "tokens_invalid",
      details: { issues: [{ path: "palette", code: "bad_color" }] },
    },
  });
  updates[0].onPage({
    ok: false,
    error: {
      code: "contrast_failure",
      details: {
        pairs: [
          { pair: "ink/background", ratio: 4.48, floor: 4.5, pass: false },
        ],
      },
    },
  });
  assert.equal(failures[0].state, "empty");
  assert.equal(failures[1].code, "denied");
  assert.match(failures[1].message, /Administrator access/);
  assert.equal(failures[1].details, undefined);
  assert.equal(failures[2].code, "tokens_invalid");
  assert.deepEqual(failures[2].details, {
    issues: [{ path: "palette", code: "bad_color" }],
  });
  assert.equal(failures[3].code, "contrast_failure");
  assert.deepEqual(failures[3].details, {
    pairs: [
      { pair: "ink/background", ratio: 4.48, floor: 4.5, pass: false },
    ],
  });
  stop();

  assert.equal((await source.listHistory(undefined)).ok, true);
  assert.equal((await source.listHistory("theme-v1:3")).ok, true);
  assert.deepEqual(calls[0], {
    name: "adminThemes:listThemeVersions",
    args: {},
    kind: "query",
  });
  assert.deepEqual(calls[1], {
    name: "adminThemes:listThemeVersions",
    args: { cursor: "theme-v1:3" },
    kind: "query",
  });

  assert.equal((await source.saveDraft(PRESET_TOKENS)).ok, true);
  assert.equal((await source.discardDraft()).ok, true);
  assert.equal((await source.publishDraft()).ok, true);
  assert.equal((await source.revertVersion(1)).ok, true);
  assert.deepEqual(calls[2], {
    name: "adminThemes:saveThemeDraft",
    args: { tokens: PRESET_TOKENS },
    kind: "mutation",
  });
  assert.deepEqual(calls[3], {
    name: "adminThemes:discardThemeDraft",
    args: {},
    kind: "mutation",
  });
  assert.deepEqual(calls[4], {
    name: "adminThemes:publishThemeDraft",
    args: {},
    kind: "mutation",
  });
  assert.deepEqual(calls[5], {
    name: "adminThemes:revertThemeToVersion",
    args: { targetVersionNumber: 1 },
    kind: "mutation",
  });

  const failingClient = {
    mutation() {
      return Promise.reject({
        data: {
          code: "tokens_invalid",
          details: { issues: [{ path: "palette", code: "bad_color" }] },
        },
      });
    },
  };
  const failing = sourceModule.makeConvexAdminThemeSource(failingClient);
  const result = await failing.saveDraft(PRESET_TOKENS);
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, "tokens_invalid");
  assert.match(result.failure.message, /tokens are invalid/);
  assert.deepEqual(result.failure.details, {
    issues: [{ path: "palette", code: "bad_color" }],
  });
  assertZeroCalls();
});

test("keeps the admin boundary real, local, and free of publish or provider paths", async () => {
  const serverSource = await readFile(
    new URL("../convex/adminThemes.ts", import.meta.url),
    "utf8",
  );
  const browserSource = await readFile(
    new URL("../src/Rescript/AdminThemeSource.res", import.meta.url),
    "utf8",
  );
  assert.match(serverSource, /workOsIdentityResolver/);
  assert.match(serverSource, /queryGeneric/);
  assert.match(serverSource, /mutationGeneric/);
  assert.doesNotMatch(serverSource, /workosProvider/);
  assert.doesNotMatch(serverSource, /\b(?:fetch|modelCall)\s*\(/);
  assert.doesNotMatch(serverSource, /ctx\.db\.delete/);
  assert.doesNotMatch(serverSource, /convex\s+(?:dev|deploy|run)/);
  assert.doesNotMatch(browserSource, /subjectId|authorSubjectId|setAdminAuth/);
  assert.doesNotMatch(browserSource, /WORKOS_API_KEY|WORKOS_CLIENT_ID/);
  assert.doesNotMatch(browserSource, /adminThemes:[^"\n]*adminThemes:/);
  assertZeroCalls();
});
