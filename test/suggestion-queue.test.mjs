import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedSourceSuggestion,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  listMySourceSuggestions,
  reviewSourceSuggestion,
  sourceSuggestionLimits,
  withdrawSourceSuggestion,
} from "../.artifacts/convex/sourceSuggestions.mjs";
import * as suggestionBrowser from "../.artifacts/convex/suggestionBrowser.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "publicFeed.js": async () => publicFeed,
  "suggestionBrowser.js": async () => suggestionBrowser,
};
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecond";
const revokedAdmin = "user_01recordedrevoked";
const closedAdmin = "user_01recordedclosed";
const reader = "user_01recordedreader";
const otherReader = "user_01recordedother";
const max = sourceSuggestionLimits.MAX_QUEUE_PAGE_ITEMS;

const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const reference = makeFunctionReference("suggestionBrowser:suggestionQueue");
const queue = (t, args = {}, subject = admin) => as(t, subject).query(reference, args);
const resolverFor = (subjectId) => async () => ({ subjectId, accountState: "active" });

const suggest = (t, name, createdAt, { submittedBy = reader, ...fields } = {}) =>
  t.mutation((ctx) =>
    insertOrderedSourceSuggestion(ctx, {
      submittedBy,
      submittedUrl: `https://example.com/${name}`,
      status: "pending",
      createdAt,
      ...fields,
    }),
  );
const review = (t, args, now = 100) =>
  t.mutation((ctx) => reviewSourceSuggestion(ctx, resolverFor(admin), args, now));

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.mutation(async (ctx) => {
    for (const subjectId of [admin, secondAdmin, revokedAdmin, closedAdmin]) {
      const revoked = subjectId === revokedAdmin;
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: revoked ? "revoked" : "active",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(revoked ? { revokedAt: 2, revokedBy: admin } : {}),
        createdAt: 1,
      });
    }
    await ctx.db.insert("accountClosures", {
      subjectId: closedAdmin,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
  });
  return t;
};

const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(1_000));
  }
  return result;
};
const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.data?.code, code, String(error));
  return error.data;
};
const ids = (page) => page.items.map((item) => item.suggestionId);
const readAll = async (t, args) => {
  const items = [];
  let cursor;
  do {
    const page = await queue(t, { ...args, ...(cursor === undefined ? {} : { cursor }) });
    assert.ok(page.items.length <= args.limit);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
};

let previousClientId;
beforeEach(() => {
  previousClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
});
afterEach(() => {
  if (previousClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = previousClientId;
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("publishes a read-only suggestion queue", async () => {
  assert.deepEqual(Object.keys(suggestionBrowser).sort(), [
    "mySuggestions",
    "reviewSuggestion",
    "submitSuggestion",
    "suggestionQueue",
    "withdrawSuggestion",
  ]);
  const { suggestionQueue } = suggestionBrowser;
  assert.equal(suggestionQueue.isPublic, true);
  assert.equal(suggestionQueue.isQuery, true);
  assert.deepEqual(Object.keys(JSON.parse(suggestionQueue.exportArgs()).value).sort(), [
    "cursor",
    "limit",
    "status",
  ]);
  assert.notEqual(JSON.parse(suggestionQueue.exportReturns()), null);
  const source = await readFile(
    new URL("../convex/suggestionBrowser.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\bfetch\s*\(|\bmodelCall\b|\bscheduler\b|\.collect\s*\(/);
});

test("denies visitors and every non-admin before validating", async () => {
  const t = await setup();
  await suggest(t, "private", 10, { note: "Private note." });
  const before = await snapshot(t);
  const denials = [];
  for (const [caller, code] of [
    [as(t, null), "unauthenticated"],
    [as(t, admin, "https://example.com/"), "unauthenticated"],
    [as(t, "not-a-workos-user"), "unauthenticated"],
    [as(t, reader), "denied"],
    [as(t, revokedAdmin), "denied"],
    [as(t, closedAdmin), "denied"],
  ]) {
    for (const args of [{}, { status: "approved" }, { status: 7, cursor: 7, limit: 0 }]) {
      denials.push(await expectCode(caller.query(reference, args), code));
    }
  }
  assert.equal(new Set(denials.map((denial) => denial.message)).size, 1);
  assert.doesNotMatch(JSON.stringify(denials), /private|user_/i);
  assert.deepEqual(await snapshot(t), before);
});

test("pages each status oldest first with stable ties", async () => {
  const t = await setup();
  assert.deepEqual(await queue(t), { items: [], nextCursor: null });
  const late = await suggest(t, "late", 30);
  const tied = [];
  for (let index = 0; index < 4; index += 1) {
    tied.push(await suggest(t, `tie-${index}`, 20));
  }
  const early = await suggest(t, "early", 10);
  const approved = await suggest(t, "approved", 5);
  const rejected = await suggest(t, "rejected", 6);
  const withdrawn = await suggest(t, "withdrawn", 7);
  await review(t, { suggestionId: approved, decision: "approve" });
  await review(t, { suggestionId: rejected, decision: "reject" });
  await t.mutation((ctx) =>
    withdrawSourceSuggestion(ctx, resolverFor(reader), { suggestionId: withdrawn }),
  );

  const whole = await queue(t);
  assert.deepEqual(ids(whole), [early, ...tied.toSorted(), late]);
  assert.equal(whole.nextCursor, null);
  for (const limit of [1, 2, 3]) {
    assert.deepEqual(await readAll(t, { limit }), whole.items);
  }
  assert.deepEqual(await queue(t, { status: "pending" }), whole);
  assert.deepEqual(ids(await queue(t, { status: "approved" })), [approved]);
  assert.deepEqual(ids(await queue(t, { status: "rejected" })), [rejected]);
});

test("bounds each page at the shared maximum", async () => {
  const t = await setup();
  for (let index = 0; index <= max; index += 1) await suggest(t, `item-${index}`, index);
  const first = await queue(t);
  assert.equal(first.items.length, max);
  const rest = await queue(t, { cursor: first.nextCursor });
  assert.equal(rest.items.length, 1);
  assert.equal(rest.nextCursor, null);
});

test("rejects malformed input with stable codes", async () => {
  const t = await setup();
  const suggestionId = await suggest(t, "one", 10);
  const articleId = await t.mutation((ctx) => ctx.db.insert("candidateArticles", {
    articlePublicId: "0123456789abcdef",
    canonicalUrl: "https://example.com/shelf",
    sourceUrl: "https://example.com/shelf",
    title: "Shelf article",
    domain: "example.com",
    sourceName: "Synthetic Source",
    status: "active",
    approvedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    orderKey: "",
  }));
  for (const status of ["withdrawn", "reviewed", "", 7, null]) {
    await expectCode(queue(t, { status }), "invalid_input");
  }
  for (const limit of [0, -1, 1.5, "1", null, max + 1]) {
    await expectCode(queue(t, { limit }), "limit_invalid");
  }
  for (const cursor of [
    "",
    7,
    null,
    suggestionId,
    `suggestion-v1:10:${suggestionId}`,
    `suggestion-v1:9999999999999999:${suggestionId}`,
    `suggestion-v1:0000000000000010:${articleId}`,
    `report-v1:0000000000000010:${suggestionId}`,
    "x".repeat(5_000),
  ]) {
    await expectCode(queue(t, { cursor }), "cursor_invalid");
  }
});

test("shows review details to admins only, without either principal's identity", async () => {
  const t = await setup();
  const articleId = await t.mutation((ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/shelf",
      sourceUrl: "https://example.com/shelf",
      title: "Shelf article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  const feedReference = makeFunctionReference("publicFeed:publicFeed");
  const publicBefore = await t.query(feedReference, {});
  const suggestionId = await suggest(t, "one", 10, { note: "Reader's note." });
  await suggest(t, "two", 11);
  await suggest(t, "three", 12, { submittedBy: otherReader });
  await review(t, {
    suggestionId,
    decision: "approve",
    reviewNote: "Confidential review.",
    approvedArticleId: articleId,
  });

  const approved = await queue(t, { status: "approved" });
  const [item] = approved.items;
  assert.match(item.submitterReference, /^submitter_[0-9a-f]{16}$/);
  assert.deepEqual(item, {
    suggestionId,
    submittedUrl: "https://example.com/one",
    note: "Reader's note.",
    submitterReference: item.submitterReference,
    status: "approved",
    submittedAt: 10,
    reviewedAt: 100,
    reviewNote: "Confidential review.",
    approvedArticleId: articleId,
  });
  const pending = await queue(t);
  for (const row of pending.items) {
    assert.deepEqual(Object.keys(row).sort(), [
      "status",
      "submittedAt",
      "submittedUrl",
      "submitterReference",
      "suggestionId",
    ]);
  }
  assert.equal(pending.items[0].submitterReference, item.submitterReference);
  assert.notEqual(pending.items[1].submitterReference, item.submitterReference);
  assert.doesNotMatch(JSON.stringify([approved, pending]), /user_/);

  const own = await t.query((ctx) =>
    listMySourceSuggestions(ctx, resolverFor(reader), {}),
  );
  assert.doesNotMatch(
    JSON.stringify(own),
    /Confidential|submitter_|approvedArticleId|example\.com\/three/,
  );
  assert.deepEqual(await t.query(feedReference, {}), publicBefore);
});

test("reruns converge as suggestions arrive, close, and page", async () => {
  const t = await setup();
  const first = await suggest(t, "one", 10);
  const second = await suggest(t, "two", 20);
  const third = await suggest(t, "three", 30);
  const page = await queue(t, { limit: 2 });
  assert.deepEqual(ids(page), [first, second]);

  // The cursor's own row leaves the pending list; the next page is unaffected.
  await review(t, { suggestionId: second, decision: "reject" });
  await t.mutation((ctx) =>
    withdrawSourceSuggestion(ctx, resolverFor(reader), { suggestionId: first }),
  );
  const fourth = await suggest(t, "four", 40);
  assert.deepEqual(ids(await queue(t, { cursor: page.nextCursor })), [third, fourth]);

  const frames = await Promise.all([queue(t), queue(t, {}, secondAdmin)]);
  assert.deepEqual(ids(frames[0]), [third, fourth]);
  assert.deepEqual(frames[1], frames[0]);
  assert.deepEqual(ids(await queue(t, { status: "rejected" })), [second]);
});

test("stops a revoked admin's next frame and leaves other admins' frames alone", async () => {
  const t = await setup();
  await suggest(t, "one", 10);
  await suggest(t, "two", 20);
  const open = await queue(t, { limit: 1 }, secondAdmin);
  assert.equal(open.items.length, 1);
  await t.mutation((ctx) => revokeAdminRole(ctx, resolverFor(admin), secondAdmin, 50));
  await expectCode(queue(t, { limit: 1 }, secondAdmin), "denied");
  await expectCode(queue(t, { cursor: open.nextCursor }, secondAdmin), "denied");
  assert.equal((await queue(t)).items.length, 2);
});
