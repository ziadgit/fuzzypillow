import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import {
  readModeratedUnfinishedErasures,
  readOwnUnfinishedErasures,
  tombstoneComment,
  tombstonePost,
} from "../.artifacts/convex/contentDeletion.mjs";
import * as moderationBrowser from "../.artifacts/convex/moderationBrowser.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "moderationBrowser.js": async () => moderationBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
};
const pageSize = safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN;
const listSize = safetyLimits.MAX_UNFINISHED_ERASURE_ITEMS;

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecond";
const creator = "user_01recordedcreator";
const reader = "user_01recordedreader";
const owner = "user_01recordedowner";
const outsider = "user_01recordedoutsider";

const as = (t, subject) =>
  subject === null ? t : t.withIdentity({ issuer, subject });
const reference = (name) => makeFunctionReference(`moderationBrowser:${name}`);
const ownList = async (t, subject) =>
  (await as(t, subject).query(reference("ownUnfinishedErasures"), {})).items;
const moderatedList = async (t, subject) =>
  (await as(t, subject).query(reference("moderatedUnfinishedErasures"), {}))
    .items;
const remove = (t, subject, name, args) =>
  as(t, subject).mutation(reference(name), args);
const rows = (t) =>
  t.run((ctx) => ctx.db.query("unfinishedErasures").take(1_000));
const expectCode = (operation, code) =>
  assert.rejects(operation, (error) => error.data?.code === code);

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

/** Every target has one more stored copy than a single deletion erases. */
const setup = async () => {
  const t = convexTest(schema, modules);
  const ids = await t.mutation(async (ctx) => {
    for (const subjectId of [admin, secondAdmin]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: "active",
        grantSource: "admin_action",
        grantedBy: admin,
        createdAt: 1,
      });
    }
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/unfinished",
      sourceUrl: "https://example.com/article/unfinished",
      title: "An unfinished article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const agentId = await insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Margin",
      findMe: "Find careful small-web writing.",
      tasteControls,
      status: "active",
      createdAt: 10,
      updatedAt: 10,
    });
    const editorial = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: creator,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const share = await insertOrderedPost(ctx, {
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
      requestKey: "creating-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      postId: share,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: { findMe: "Find careful small-web writing.", tasteControls },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    const comment = (createdAt) =>
      insertOrderedComment(ctx, {
        postId: editorial,
        authorKind: "human",
        authorSubjectId: reader,
        authorDisplayHandle: "quiet_reader",
        body: "A private remark",
        createdAt,
      });
    const mine = await comment(110);
    const moderated = await comment(111);
    for (let index = 0; index <= pageSize; index += 1) {
      for (const sourceCommentId of [mine, moderated]) {
        await ctx.db.insert("agentRunConversationSources", {
          runId,
          sourceCommentId,
          copyId: `copy:${sourceCommentId}:${index}`,
          createdAt: index,
        });
      }
      for (const postId of [editorial, share]) {
        await ctx.db.insert("agentRunConversationPosts", {
          runId,
          postId,
          createdAt: index,
        });
      }
    }
    return { editorial, share, mine, moderated };
  });
  return { t, ids };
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
    throw new Error("network access is forbidden in erasure tests");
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

test("lists each unfinished erasure only to those who may finish it", async () => {
  const { t, ids } = await setup();
  const moderatedArgs = {
    targetType: "comment",
    postId: ids.editorial,
    commentId: ids.moderated,
  };
  const deletions = [
    [reader, "deleteOwnComment", { commentId: ids.mine }],
    [creator, "deleteOwnPost", { postId: ids.editorial }],
    [owner, "deleteOwnPost", { postId: ids.share }],
    [admin, "moderateDelete", moderatedArgs],
  ];
  for (const [subject, name, args] of deletions) {
    assert.deepEqual(await remove(t, subject, name, args), {
      state: "deleted",
      promptCopies: "pending",
    });
  }

  // Exact results, so no text, date, reason, or principal can slip in.
  const expected = {
    [reader]: [
      { targetType: "comment", postId: ids.editorial, commentId: ids.mine },
    ],
    [creator]: [{ targetType: "post", postId: ids.editorial }],
    [owner]: [{ targetType: "post", postId: ids.share }],
    [admin]: [],
    [outsider]: [],
  };
  for (const [subject, items] of Object.entries(expected)) {
    assert.deepEqual(await ownList(t, subject), items, subject);
    if (subject !== admin) await expectCode(moderatedList(t, subject), "denied");
  }
  assert.deepEqual(await moderatedList(t, admin), [moderatedArgs]);
  assert.deepEqual(await moderatedList(t, secondAdmin), [moderatedArgs]);
  await expectCode(ownList(t, null), "unauthenticated");
  await expectCode(moderatedList(t, null), "unauthenticated");
  await assert.rejects(
    as(t, outsider).query(reference("ownUnfinishedErasures"), {
      ownerSubjectId: reader,
    }),
  );

  const frames = async () => [
    await t.query(makeFunctionReference("publicFeed:publicFeed"), {}),
    await t.query(makeFunctionReference("publicThread:publicThread"), {
      postId: ids.editorial,
    }),
  ];
  const before = await frames();
  // Any active admin may finish moderated content, not only the one who began.
  deletions[3][0] = secondAdmin;
  for (const [subject, name, args] of deletions) {
    assert.deepEqual(await remove(t, subject, name, args), {
      state: "already_deleted",
      promptCopies: "cleared",
    });
  }
  assert.deepEqual(await frames(), before);
  for (const subject of [reader, creator, owner]) {
    assert.deepEqual(await ownList(t, subject), []);
  }
  assert.deepEqual(await moderatedList(t, admin), []);
  assert.deepEqual(await rows(t), []);
});

test("reads one bounded index page and moves later erasures into view", async () => {
  const { t, ids } = await setup();
  await t.mutation(async (ctx) => {
    const { _id, _creationTime, ...comment } = await ctx.db.get(
      "comments",
      ids.mine,
    );
    for (let index = 0; index <= listSize; index += 1) {
      const target = {
        postId: ids.editorial,
        commentId: await ctx.db.insert("comments", comment),
      };
      await ctx.db.insert("unfinishedErasures", {
        ...target,
        deletionReason: index % 2 === 0 ? "author_request" : "moderation",
        ...(index % 2 === 0 ? { ownerSubjectId: outsider } : {}),
      });
      await ctx.db.insert("unfinishedErasures", {
        ...target,
        commentId: await ctx.db.insert("comments", comment),
        deletionReason: "author_request",
        ownerSubjectId: reader,
      });
    }
  });

  const readWith = (operation, subjectId) =>
    t.run(async (ctx) => {
      const reads = [];
      const db = new Proxy(ctx.db, {
        get(target, property) {
          if (property !== "query") {
            const value = target[property];
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (table) => ({
            withIndex(index, range) {
              const query = target.query(table).withIndex(index, range);
              const record = (method) => (...args) => {
                reads.push([table, index, method, ...args]);
                return query[method](...args);
              };
              return {
                take: record("take"),
                first: record("first"),
                unique: record("unique"),
              };
            },
          });
        },
      });
      const { items } = await operation({ ...ctx, db }, async () => ({
        subjectId,
        accountState: "active",
      }));
      return { items, reads };
    });
  for (const [operation, subject] of [
    [readOwnUnfinishedErasures, reader],
    [readModeratedUnfinishedErasures, admin],
  ]) {
    const { items, reads } = await readWith(operation, subject);
    assert.equal(items.length, subject === reader ? listSize : listSize / 2);
    // Identity checks are the only other tables this may read.
    assert.deepEqual(
      reads.filter(
        ([table]) => !["accountClosures", "principalRoles"].includes(table),
      ),
      [
        [
          "unfinishedErasures",
          "by_deletionReason_and_ownerSubjectId",
          "take",
          listSize,
        ],
      ],
    );
  }

  const [oldest, ...rest] = await ownList(t, reader);
  await t.mutation(async (ctx) => {
    const row = await ctx.db
      .query("unfinishedErasures")
      .withIndex("by_postId_and_commentId", (query) =>
        query.eq("postId", oldest.postId).eq("commentId", oldest.commentId),
      )
      .unique();
    await ctx.db.delete("unfinishedErasures", row._id);
  });
  const next = await ownList(t, reader);
  assert.equal(next.length, listSize);
  assert.deepEqual(next.slice(0, -1), rest);
});

test("leaves account closure and source removal to their own progress", async () => {
  const { t, ids } = await setup();
  const erase = (operation, table, id, reason) =>
    t.mutation(async (ctx) =>
      operation(ctx, await ctx.db.get(table, id), reason, 1_000),
    );
  const pending = { state: "deleted", promptCopies: "pending" };
  assert.deepEqual(
    await erase(tombstoneComment, "comments", ids.moderated, "account_deletion"),
    pending,
  );
  assert.deepEqual(
    await erase(tombstonePost, "posts", ids.share, "source_removal"),
    pending,
  );
  assert.deepEqual(await rows(t), []);

  // A sweep that finishes the reader's own deletion also ends its offer.
  await remove(t, reader, "deleteOwnComment", { commentId: ids.mine });
  assert.equal((await ownList(t, reader)).length, 1);
  assert.deepEqual(
    await erase(tombstoneComment, "comments", ids.mine, "account_deletion"),
    { state: "already_deleted", promptCopies: "cleared" },
  );
  assert.deepEqual(await rows(t), []);
});
