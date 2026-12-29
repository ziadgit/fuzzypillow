import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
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

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const creator = "user_01recordedcreator";
const reader = "user_01recordedreader";
const owner = "user_01recordedowner";
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecondadmin";

/** Unlike a plain tree, this loses focus on detach, as a browser does. */
class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.parent = null;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.value = "";
    this.listeners = new Map();
    this.style = { setProperty() {} };
  }

  set textContent(value) {
    this.ownText = value;
    for (const child of this.children) child.parent = null;
    this.children = [];
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  get id() {
    return this.attributes.id ?? "";
  }

  get isConnected() {
    let node = this;
    while (node.parent !== null) node = node.parent;
    return node === this.ownerDocument.body;
  }

  contains(other) {
    for (let node = other; node !== null; node = node.parent) {
      if (node === this) return true;
    }
    return false;
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(name, listener) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }

  focus() {
    const focusable =
      ["button", "a", "input", "textarea"].includes(this.tagName) ||
      this.attributes.tabindex !== undefined;
    if (focusable && this.isConnected) this.ownerDocument.focused = this;
  }

  click() {
    this.focus();
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ type: "click", preventDefault() {} });
    }
  }
}

const findAll = (element, predicate, matches = []) => {
  if (predicate(element)) matches.push(element);
  for (const child of element.children) findAll(child, predicate, matches);
  return matches;
};

/** Each client is one browser window, so it needs its own document. */
const makeDocument = () => {
  const fake = {
    focused: null,
    createElement: (tagName) => new FakeElement(tagName, fake),
    getElementById: (id) =>
      findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isConnected ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const seed = (t, { humanComments = 2 } = {}) =>
  t.mutation(async (ctx) => {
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
    await ctx.db.insert("agentRuns", {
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
    const comments = [];
    for (let index = 0; index < humanComments; index += 1) {
      comments.push(
        await insertOrderedComment(ctx, {
          postId: editorial,
          authorKind: "human",
          authorSubjectId: index % 2 === 0 ? reader : creator,
          authorDisplayHandle: index % 2 === 0 ? "quiet_reader" : "kind_editor",
          body: `Human remark ${index}`,
          createdAt: 110 + index,
        }),
      );
    }
    return { agentId, editorial, share, comments };
  });

const addComment = (t, postId, createdAt) =>
  t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: creator,
      authorDisplayHandle: "kind_editor",
      body: `Late remark ${createdAt}`,
      createdAt,
    }),
  );

const inFlight = new Set();
const settle = async () => {
  // A deletion with copies left sends its next request after the last answer.
  do {
    await Promise.allSettled([...inFlight]);
    await new Promise((resolve) => setImmediate(resolve));
  } while (inFlight.size > 0);
};

const makeRoom = (t) => {
  const clients = [];
  const syncAll = async () => {
    for (const client of clients) await client.sync();
  };

  const open = async (subject, postId, { ownSource = true } = {}) => {
    const { mountReadingRoom } = await import(
      "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs"
    );
    const { makeConvexReadingRoomSource } = await import(
      "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
    );
    const { makeConvexModerationSource } = await import(
      "../lib/es6/src/Rescript/ModerationSource.res.mjs"
    );
    const document = makeDocument();
    const live = new Set();
    const mutations = [];
    const authListeners = new Set();
    let auth = subject === null ? "SignedOut" : "SignedIn";
    let caller =
      subject === null ? t : t.withIdentity({ issuer, subject });

    // The compiled UI reads the global document, so swap it in per client.
    const within = (action) => {
      const previous = globalThis.document;
      globalThis.document = document;
      try {
        return action();
      } finally {
        globalThis.document = previous;
      }
    };

    const client = {
      document,
      live,
      mutations,
      /** Replace to script one response; call `forward` for the real one. */
      respond: (forward) => forward(),
      sync: async (only) => {
        for (let changed = true; changed; ) {
          const current = [...live];
          for (const entry of current) {
            const outcome = await caller.query(entry.query, entry.args).then(
              (value) => ({ value }),
              (error) => ({ error }),
            );
            if (!live.has(entry)) continue;
            if (only !== undefined && getFunctionName(entry.query) !== only) {
              continue;
            }
            within(() =>
              "value" in outcome
                ? entry.onValue(outcome.value)
                : entry.onError(outcome.error),
            );
          }
          changed = [...live].some((entry) => !current.includes(entry));
        }
      },
      setAuth: (next) => {
        auth = next;
        caller =
          next === "SignedIn" && subject !== null
            ? t.withIdentity({ issuer, subject })
            : t;
        within(() => {
          for (const listener of [...authListeners]) listener(next);
        });
      },
      all: (role) =>
        findAll(document.body, (element) => element.attributes["data-role"] === role),
      byId: (id) => document.getElementById(id),
      click: (element) => within(() => element.click()),
      status: () => client.all("deletion-status")[0].textContent,
      thread: () =>
        findAll(
          document.body,
          (element) => element.attributes["aria-labelledby"] === "thread-heading",
        )[0],
      focusedId: () => document.activeElement.id,
      destroy: () => within(() => handle.destroy()),
    };

    const transport = {
      onUpdate(query, args, onValue, onError) {
        const entry = { query, args, onValue, onError };
        live.add(entry);
        return () => live.delete(entry);
      },
      // Convex delivers the changed frames before the mutation resolves.
      mutation: (mutation, args) => {
        mutations.push({ name: getFunctionName(mutation), args });
        const request = transport.respond(mutation, args);
        inFlight.add(request);
        const done = () => inFlight.delete(request);
        request.then(done, done);
        return request;
      },
      respond: async (mutation, args) => {
        try {
          return await client.respond(async () => {
            const value = await caller.mutation(mutation, args);
            await syncAll();
            return value;
          });
        } finally {
          globalThis.document = document;
        }
      },
      setAuth() {},
      subscribeToConnectionState(onState) {
        onState({ isWebSocketConnected: true, hasEverConnected: true });
        return () => {};
      },
      close: async () => {},
    };
    const subscribeAuth = (listener) => {
      authListeners.add(listener);
      listener(auth);
      return () => authListeners.delete(listener);
    };
    const source = {
      ...makeConvexReadingRoomSource(transport, transport),
      subscribeAuth,
      subscribePublishedTheme: () => () => {},
    };
    const root = document.body.appendChild(document.createElement("main"));
    const handle = within(() =>
      mountReadingRoom(
        root,
        source,
        undefined,
        undefined,
        ownSource ? makeConvexModerationSource(transport, subscribeAuth) : undefined,
      ),
    );
    clients.push(client);
    await client.sync();
    client.click(client.byId(`thread-button-${postId}`));
    await client.sync();
    return client;
  };
  return { open, syncAll };
};

let originalFetch;
let originalClientId;
let originalDocument;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in thread deletion tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

const setup = async (options) => {
  const t = convexTest(schema, modules);
  const ids = await seed(t, options);
  return { t, ids, room: makeRoom(t) };
};

test("deletes the reader's own comment after confirmation and converges on a second client", async () => {
  const { ids, room } = await setup();
  const mine = ids.comments[0];
  const first = await room.open(reader, ids.editorial);
  const second = await room.open(creator, ids.editorial);

  const [trigger, ...others] = first.all("deletion-open");
  assert.equal(others.length, 0);
  assert.equal(trigger.id, `delete-open-comment-${mine}`);
  assert.equal(trigger.textContent, "Delete your comment");
  assert.equal(
    first.byId(trigger.attributes["aria-describedby"]).textContent,
    "Human remark 0",
  );

  first.click(trigger);
  assert.equal(first.mutations.length, 0);
  const [group] = findAll(
    first.thread(),
    (element) => element.attributes.role === "group",
  );
  assert.match(
    first.byId(group.attributes["aria-labelledby"]).textContent,
    /Delete your comment\? This cannot be undone\./,
  );
  assert.equal(first.focusedId(), `delete-cancel-comment-${mine}`);
  first.click(first.all("deletion-cancel")[0]);
  assert.equal(first.mutations.length, 0);
  assert.equal(first.all("deletion-confirm").length, 0);
  assert.equal(first.focusedId(), `delete-open-comment-${mine}`);

  first.click(first.all("deletion-open")[0]);
  first.click(first.all("deletion-confirm")[0]);
  assert.equal(first.all("deletion-confirm")[0].attributes["aria-disabled"], "true");
  assert.equal(first.focusedId(), `delete-confirm-comment-${mine}`);
  first.click(first.all("deletion-confirm")[0]);
  await settle();

  assert.deepEqual(first.mutations, [
    { name: "moderationBrowser:deleteOwnComment", args: { commentId: mine } },
  ]);
  assert.equal(first.status(), "Comment deleted.");
  assert.equal(first.focusedId(), `comment-${mine}`);
  assert.equal(first.all("deletion-open").length, 0);
  for (const client of [first, second]) {
    assert.equal(client.byId(`comment-${mine}`).textContent, "Comment removed.");
    assert.doesNotMatch(client.thread().textContent, /Human remark 0|quiet_reader/);
  }
  assert.equal(second.status(), "");
});

for (const [kind, subject, key] of [
  ["editor-curated post", creator, "editorial"],
  ["agent share", owner, "share"],
]) {
  test(`deletes an owned ${kind} and closes it for a second client`, async () => {
    const { ids, room } = await setup();
    const postId = ids[key];
    const first = await room.open(subject, postId);
    const second = await room.open(null, postId);
    assert.equal(second.all("deletion-open").length, 0);

    const trigger = first.byId("delete-open-post");
    assert.equal(trigger.textContent, "Delete your post");
    first.click(trigger);
    first.click(first.byId("delete-cancel-post"));
    assert.equal(first.focusedId(), "delete-open-post");
    first.click(first.byId("delete-open-post"));
    first.click(first.byId("delete-confirm-post"));
    await settle();

    assert.deepEqual(first.mutations, [
      { name: "moderationBrowser:deleteOwnPost", args: { postId } },
    ]);
    assert.equal(first.status(), "Post deleted.");
    assert.equal(first.focusedId(), "thread-heading");
    for (const client of [first, second]) {
      assert.match(client.thread().textContent, /This post is no longer available/);
      assert.equal(client.all("deletion-open").length, 0);
      assert.equal(client.byId(`thread-button-${postId}`), null);
    }
  });
}

test("offers nothing to non-owners, visitors, or a room without the private source", async () => {
  const { ids, room } = await setup();
  const outsider = await room.open("user_01recordedoutsider", ids.editorial);
  const visitor = await room.open(null, ids.editorial);
  const unwired = await room.open(reader, ids.editorial, { ownSource: false });
  const agentOwner = await room.open(owner, ids.editorial);
  for (const client of [outsider, visitor, unwired, agentOwner]) {
    assert.match(client.thread().textContent, /Human remark 0/);
    assert.equal(client.all("deletion-open").length, 0);
  }
});

test("keeps an open confirmation and its focus through unrelated live frames", async () => {
  const { t, ids, room } = await setup();
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  client.click(client.byId(`delete-open-comment-${mine}`));

  let createdAt = 1_000;
  for (const focusId of [
    `delete-cancel-comment-${mine}`,
    `delete-confirm-comment-${mine}`,
  ]) {
    client.byId(focusId).focus();
    const before = client.byId(focusId);
    createdAt += 1;
    await addComment(t, ids.editorial, createdAt);
    // The new thread frame lands before its ownership answer does.
    await client.sync("publicThread:publicThread");
    assert.match(client.thread().textContent, new RegExp(`Late remark ${createdAt}`));
    assert.notEqual(client.byId(focusId), before, "the row was redrawn");
    assert.equal(client.focusedId(), focusId);
    await room.syncAll();
    assert.equal(client.focusedId(), focusId);
  }

  const textarea = client.byId("comment-body");
  textarea.focus();
  await addComment(t, ids.editorial, 2_000);
  await room.syncAll();
  assert.equal(client.document.activeElement, textarea, "focus is not stolen");
  assert.equal(client.all("deletion-confirm").length, 1);
});

test("asks about ownership one bounded page at a time and stops with the thread", async () => {
  const { t, ids, room } = await setup({ humanComments: 50 });
  await addComment(t, ids.editorial, 1_000);
  const client = await room.open(reader, ids.editorial);
  const requests = () =>
    [...client.live]
      .filter((entry) => getFunctionName(entry.query) === "moderationBrowser:ownContent")
      .map((entry) => entry.args.commentIds.length);
  assert.deepEqual(requests(), [50]);
  assert.equal(client.all("deletion-open").length, 25);

  const find = (text) =>
    findAll(client.thread(), (element) => element.textContent === text)[0];
  client.click(find("Load more comments"));
  await client.sync();
  assert.match(client.thread().textContent, /Late remark/);
  assert.deepEqual(requests(), [50, 1]);
  assert.equal(client.all("deletion-open").length, 25);

  client.click(find("Back to feed"));
  assert.deepEqual(requests(), []);
  client.destroy();
  assert.equal(client.live.size, 0);
});

test("removes controls on sign-out and ignores a result that arrives later", async () => {
  const { ids, room } = await setup();
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  let finish;
  client.respond = () => new Promise((resolve) => (finish = resolve));
  client.click(client.byId(`delete-open-comment-${mine}`));
  client.click(client.byId(`delete-confirm-comment-${mine}`));
  client.setAuth("SignedOut");
  for (const role of ["deletion-open", "deletion-confirm", "deletion-cancel"]) {
    assert.equal(client.all(role).length, 0, role);
  }
  assert.equal(client.focusedId(), `comment-${mine}`);
  assert.equal(client.status(), "");
  finish({ state: "deleted", promptCopies: "cleared" });
  await settle();
  assert.equal(client.status(), "");
  await client.sync();
  assert.equal(client.all("deletion-open").length, 0);
});

test("reports failures readably and never calls pending erasure finished", async () => {
  const { ids, room } = await setup();
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  const confirmId = `delete-confirm-comment-${mine}`;
  client.click(client.byId(`delete-open-comment-${mine}`));

  for (const [error, message] of [
    [new Error("socket closed"), /could not confirm.*safe to try again/],
    [{ data: { code: "denied" } }, /You cannot delete this comment/],
    [{ data: { code: "unauthenticated" } }, /Sign in again/],
    [{ data: { code: "deletion_invalid" } }, /could not be deleted/],
  ]) {
    client.respond = async () => {
      throw error;
    };
    client.click(client.byId(confirmId));
    await settle();
    assert.match(client.status(), message);
    assert.doesNotMatch(client.status(), /_|socket|denied|unauthenticated/);
    assert.equal(client.focusedId(), confirmId, "the retry keeps focus");
    assert.equal(client.byId(confirmId).attributes["aria-disabled"], undefined);
  }

  client.respond = async (forward) => ({
    ...(await forward()),
    promptCopies: "pending",
  });
  client.click(client.byId(confirmId));
  await settle();
  assert.match(client.status(), /no longer shown.*not finished/);
  assert.doesNotMatch(client.status(), /Comment deleted|pending/);

  const author = await room.open(creator, ids.editorial);
  author.respond = client.respond;
  author.click(author.byId("delete-open-post"));
  author.click(author.byId("delete-confirm-post"));
  await settle();
  assert.match(author.status(), /post is no longer shown.*not finished/);
  assert.equal(author.all("deletion-resume")[0].attributes.hidden, undefined);
});

test("offers to finish an unfinished erasure and keeps the offer across threads", async () => {
  const { ids, room } = await setup();
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  const [resume] = client.all("deletion-resume");
  assert.equal(resume.attributes.hidden, "");
  assert.equal(resume.attributes.type, "button");
  const offline = async () => {
    throw new Error("offline");
  };

  client.respond = async (forward) => {
    client.respond = offline;
    return { ...(await forward()), promptCopies: "pending" };
  };
  client.click(client.byId(`delete-open-comment-${mine}`));
  client.click(client.byId(`delete-confirm-comment-${mine}`));
  await settle();
  assert.equal(client.mutations.length, 2);
  assert.match(client.status(), /not finished.*Finish erasing stored copies/);
  assert.equal(resume.attributes.hidden, undefined);

  const back = findAll(
    client.thread(),
    (element) => element.textContent === "Back to feed",
  )[0];
  client.click(back);
  client.click(client.byId(`thread-button-${ids.share}`));
  await client.sync();
  assert.match(client.status(), /deleted content is not finished/);

  client.click(resume);
  assert.equal(resume.attributes["aria-disabled"], "true");
  client.click(resume);
  await settle();
  assert.equal(client.mutations.length, 3, "a second press sends nothing");
  assert.match(client.status(), /is not finished/);
  assert.equal(client.document.activeElement, resume);

  client.respond = (forward) => forward();
  client.click(resume);
  await settle();
  assert.deepEqual(client.mutations.at(-1), {
    name: "moderationBrowser:deleteOwnComment",
    args: { commentId: mine },
  });
  assert.equal(client.status(), "The remaining stored copies were erased.");
  assert.equal(resume.attributes.hidden, "");
  assert.equal(client.focusedId(), "thread-heading");
});

test("tells the reader when a deletion ends unfinished after they left its thread", async () => {
  const { ids, room } = await setup();
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  const [resume] = client.all("deletion-resume");
  let finish;
  client.respond = () => {
    client.respond = async () => {
      throw new Error("offline");
    };
    return new Promise((resolve) => (finish = resolve));
  };
  client.click(client.byId(`delete-open-comment-${mine}`));
  client.click(client.byId(`delete-confirm-comment-${mine}`));
  client.click(
    findAll(client.thread(), (element) => element.textContent === "Back to feed")[0],
  );
  client.click(client.byId(`thread-button-${ids.share}`));
  finish({ state: "deleted", promptCopies: "pending" });
  await settle();
  assert.match(client.status(), /is not finished/);
  assert.equal(resume.attributes.hidden, undefined);

  client.setAuth("SignedOut");
  assert.equal(resume.attributes.hidden, "", "a later session is offered nothing");
  assert.equal(client.status(), "");
});

/** Give one comment more stored copies than a single deletion erases. */
const addCopies = (t, sourceCommentId) =>
  t.mutation(async (ctx) => {
    const run = await ctx.db.query("agentRuns").first();
    for (
      let index = 0;
      index <= safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN;
      index += 1
    ) {
      await ctx.db.insert("agentRunConversationSources", {
        runId: run._id,
        sourceCommentId,
        copyId: `copy:${index}`,
        createdAt: index,
      });
    }
  });

test("offers an unfinished erasure again after a reload and after signing in", async () => {
  const { t, ids, room } = await setup();
  const mine = ids.comments[0];
  await addCopies(t, mine);
  const first = await room.open(reader, ids.editorial);
  const offers = (client) =>
    ["deletion-resume", "deletion-feed-resume"].map(
      (role) => client.all(role)[0].attributes.hidden === undefined,
    );
  let offeredWhileDeleting;
  first.respond = async (forward) => {
    first.respond = async () => {
      offeredWhileDeleting = offers(first)[0];
      throw new Error("offline");
    };
    return forward();
  };
  first.click(first.byId(`delete-open-comment-${mine}`));
  first.click(first.byId(`delete-confirm-comment-${mine}`));
  await settle();
  assert.equal(first.mutations.length, 2);
  assert.equal(offeredWhileDeleting, false, "a running deletion is not offered");
  assert.match(first.status(), /comment is no longer shown.*not finished/);
  first.destroy();
  assert.equal(first.live.size, 0);

  // A new page knows nothing except what the server lists.
  const other = await room.open(creator, ids.share);
  assert.deepEqual(offers(other), [false, false]);
  const client = await room.open(reader, ids.share);
  assert.deepEqual(offers(client), [true, true]);
  assert.match(client.status(), /deleted content is not finished/);
  const [feedResume] = client.all("deletion-feed-resume");
  const feedStatus = () => client.all("deletion-feed-status")[0].textContent;
  assert.equal(feedResume.parent.attributes.hidden, "", "one offer at a time");

  client.click(
    findAll(client.thread(), (element) => element.textContent === "Back to feed")[0],
  );
  assert.equal(feedResume.parent.attributes.hidden, undefined);
  assert.match(feedStatus(), /not finished/);

  client.setAuth("SignedOut");
  assert.deepEqual(offers(client), [false, false]);
  assert.equal(feedStatus(), "");
  client.setAuth("SignedIn");
  await client.sync();
  assert.deepEqual(offers(client), [true, true]);

  client.click(feedResume);
  await settle();
  assert.deepEqual(client.mutations, [
    { name: "moderationBrowser:deleteOwnComment", args: { commentId: mine } },
  ]);
  assert.equal(feedStatus(), "The remaining stored copies were erased.");
  assert.deepEqual(offers(client), [false, false]);
  assert.equal(client.focusedId(), "feed-heading");
  assert.deepEqual(
    await t.run((ctx) => ctx.db.query("unfinishedErasures").take(10)),
    [],
  );
  client.destroy();
  assert.equal(client.live.size, 0);
});

test("keeps the controls accessible and free of identity or styling bypasses", async () => {
  const { ids, room } = await setup();
  const client = await room.open(reader, ids.editorial);
  client.click(client.all("deletion-open")[0]);
  const buttons = findAll(client.thread(), (element) => element.tagName === "button");
  for (const button of buttons) {
    assert.ok(["button", "submit"].includes(button.attributes.type));
    assert.ok(button.textContent.trim().length > 0);
    assert.equal(button.attributes.tabindex, undefined);
  }
  for (const id of ids.comments) {
    assert.equal(client.thread().textContent.includes(id), false);
  }
  const [status] = client.all("deletion-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");
  assert.equal(
    findAll(client.document.body, (element) => element.attributes.style).length,
    0,
  );

  const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
  const ui = await read("Rescript/ThreadDeletionUi.res");
  assert.match(
    await read("Rescript/App.res"),
    /~moderationSource=Some\(source\.moderation\)/,
  );
  assert.doesNotMatch(ui, /subjectId|SubjectId|setAdminAuth/);
  assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML|\.style\b/);
  const css = await read("theme.css");
  assert.match(css, /:focus-visible\s*{\s*outline:\s*2px solid var\(--b-focus\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  const rules = css.match(/[^{}]*deletion-[^{}]*{[^}]*}/g);
  assert.ok(rules.length >= 3);
  assert.doesNotMatch(rules.join("\n"), /transition|animation|outline/);
});

const adminRoles = [
  "deletion-admin-open",
  "deletion-admin-confirm",
  "deletion-admin-cancel",
];
const adminControls = (client) => adminRoles.flatMap((role) => client.all(role));
const adminStatus = (client) => client.all("deletion-admin-status")[0].textContent;
const backToFeed = (client) =>
  client.click(
    findAll(client.thread(), (element) => element.textContent === "Back to feed")[0],
  );
const revoke = (t, subjectId) =>
  t.mutation((ctx) =>
    revokeAdminRole(
      ctx,
      async () => ({ subjectId: secondAdmin, accountState: "active" }),
      subjectId,
      1_000,
    ),
  );
const reportsIn = (t) => t.run((ctx) => ctx.db.query("contentReports").take(1));

test("offers admin deletion only to an active admin and never as deleting their own", async () => {
  const { t, ids, room } = await setup();
  const [readers, creators] = ids.comments;
  const mine = await t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId: ids.editorial,
      authorKind: "human",
      authorSubjectId: admin,
      authorDisplayHandle: "calm_admin",
      body: "An admin remark",
      createdAt: 500,
    }),
  );
  const client = await room.open(admin, ids.editorial);
  assert.deepEqual(
    client.all("deletion-admin-open").map((button) => [button.id, button.textContent]),
    [
      ["moderate-open-post", "Delete this post for everyone (admin)"],
      ...[readers, creators].map((id) => [
        `moderate-open-comment-${id}`,
        "Delete this comment for everyone (admin)",
      ]),
    ],
  );
  assert.deepEqual(
    client.all("deletion-open").map((button) => button.id),
    [`delete-open-comment-${mine}`],
  );

  for (const subject of [reader, creator, owner, null]) {
    const other = await room.open(subject, ids.editorial);
    assert.match(other.thread().textContent, /Human remark 0/);
    assert.equal(adminControls(other).length, 0, String(subject));
  }
  const unwired = await room.open(admin, ids.editorial, { ownSource: false });
  assert.equal(adminControls(unwired).length, 0);
});

test("waits for the ownership answer before offering admin deletion", async () => {
  const { t, ids, room } = await setup();
  const client = await room.open(admin, ids.editorial);
  const late = await t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId: ids.editorial,
      authorKind: "human",
      authorSubjectId: admin,
      authorDisplayHandle: "calm_admin",
      body: "An admin remark",
      createdAt: 500,
    }),
  );
  await client.sync("publicThread:publicThread");
  assert.match(client.thread().textContent, /An admin remark/);
  assert.equal(client.byId(`moderate-open-comment-${late}`), null);
  assert.equal(client.all("deletion-admin-open").length, 3, "the others stay");
  await client.sync();
  assert.equal(client.byId(`moderate-open-comment-${late}`), null);
  assert.ok(client.byId(`delete-open-comment-${late}`));
});

test("an admin deletes a comment after confirmation and every client sees a tombstone", async () => {
  const { t, ids, room } = await setup();
  const target = ids.comments[0];
  const first = await room.open(admin, ids.editorial);
  const second = await room.open(null, ids.editorial);
  const openId = `moderate-open-comment-${target}`;
  const confirmId = `moderate-confirm-comment-${target}`;

  assert.equal(
    first.byId(first.byId(openId).attributes["aria-describedby"]).textContent,
    "Human remark 0",
  );
  first.click(first.byId(openId));
  const [group] = findAll(
    first.thread(),
    (element) => element.attributes.role === "group",
  );
  assert.equal(
    first.byId(group.attributes["aria-labelledby"]).textContent,
    "Delete this comment for everyone, as an administrator? This cannot be undone.",
  );
  assert.equal(first.byId(confirmId).textContent, "Yes, delete comment for everyone");
  assert.equal(first.focusedId(), `moderate-cancel-comment-${target}`);
  first.click(first.all("deletion-admin-cancel")[0]);
  assert.equal(first.focusedId(), openId);
  assert.equal(first.all("deletion-admin-confirm").length, 0);
  assert.equal(first.mutations.length, 0);

  first.click(first.byId(openId));
  first.byId(confirmId).focus();
  await addComment(t, ids.editorial, 1_000);
  await room.syncAll();
  assert.equal(first.focusedId(), confirmId, "a live frame keeps the confirmation");
  first.click(first.byId(confirmId));
  assert.equal(first.byId(confirmId).attributes["aria-disabled"], "true");
  first.click(first.byId(confirmId));
  await settle();

  assert.deepEqual(first.mutations, [
    {
      name: "moderationBrowser:moderateDelete",
      args: { targetType: "comment", postId: ids.editorial, commentId: target },
    },
  ]);
  assert.equal(adminStatus(first), "Comment deleted for everyone.");
  assert.equal(first.status(), "");
  assert.equal(first.focusedId(), `comment-${target}`);
  for (const client of [first, second]) {
    assert.equal(client.byId(`comment-${target}`).textContent, "Comment removed.");
  }
  assert.equal(adminStatus(second), "");
  const stored = await t.run((ctx) => ctx.db.get("comments", target));
  assert.equal(stored.deletionReason, "moderation");
  assert.deepEqual(await reportsIn(t), []);
});

for (const [kind, key] of [
  ["editor-curated post", "editorial"],
  ["agent share", "share"],
]) {
  test(`an admin deletes an ${kind}, which leaves the Feed and closes its thread`, async () => {
    const { t, ids, room } = await setup();
    const postId = ids[key];
    const first = await room.open(admin, postId);
    const second = await room.open(reader, postId);
    assert.ok(second.byId(`thread-button-${postId}`));
    first.click(first.byId("moderate-open-post"));
    first.click(first.byId("moderate-confirm-post"));
    await settle();

    assert.deepEqual(first.mutations, [
      {
        name: "moderationBrowser:moderateDelete",
        args: { targetType: "post", postId },
      },
    ]);
    assert.equal(adminStatus(first), "Post deleted for everyone.");
    assert.equal(first.focusedId(), "thread-heading");
    for (const client of [first, second]) {
      assert.match(client.thread().textContent, /This post is no longer available/);
      assert.equal(client.byId(`thread-button-${postId}`), null);
      assert.equal(adminControls(client).length, 0);
    }
    assert.deepEqual(await reportsIn(t), []);
  });
}

test("explains admin deletion failures readably and keeps the retry focused", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin, ids.editorial);
  const confirmId = `moderate-confirm-comment-${ids.comments[0]}`;
  client.click(client.byId(`moderate-open-comment-${ids.comments[0]}`));
  for (const [error, message] of [
    [new Error("socket closed"), /could not confirm.*safe to try again/],
    [{ data: { code: "denied" } }, /Only administrators can delete this comment/],
    [{ data: { code: "unauthenticated" } }, /Sign in again/],
    [{ data: { code: "target_not_available" } }, /could not be deleted/],
  ]) {
    client.respond = async () => {
      throw error;
    };
    client.click(client.byId(confirmId));
    await settle();
    assert.match(adminStatus(client), message);
    assert.doesNotMatch(adminStatus(client), /_|socket|denied|unauthenticated/);
    assert.equal(client.focusedId(), confirmId);
    assert.equal(client.byId(confirmId).attributes["aria-disabled"], undefined);
  }
});

for (const [loss, lose] of [
  ["sign-out", async (t, client) => client.setAuth("SignedOut")],
  [
    "revocation",
    async (t, client) => {
      await revoke(t, admin);
      await client.sync();
    },
  ],
]) {
  test(`${loss} removes the admin controls and ignores a late result`, async () => {
    const { t, ids, room } = await setup();
    const target = ids.comments[0];
    const client = await room.open(admin, ids.editorial);
    let finish;
    client.respond = () => {
      // The server refuses the follow-up erasure once access is gone.
      client.respond = async () => {
        throw { data: { code: "denied" } };
      };
      return new Promise((resolve) => (finish = resolve));
    };
    client.click(client.byId(`moderate-open-comment-${target}`));
    client.click(client.byId(`moderate-confirm-comment-${target}`));
    assert.match(adminStatus(client), /Deleting the comment/);
    await lose(t, client);
    assert.equal(adminControls(client).length, 0);
    assert.equal(client.focusedId(), `comment-${target}`);
    assert.equal(adminStatus(client), "");
    finish({ state: "deleted", promptCopies: "pending" });
    await settle();
    assert.equal(adminStatus(client), "");
    assert.equal(client.all("deletion-admin-resume")[0].attributes.hidden, "");
    await client.sync();
    assert.equal(adminControls(client).length, 0);
  });
}

test("revocation leaves a former admin's own deletion running", async () => {
  const { t, ids, room } = await setup();
  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: reader,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
    }),
  );
  const mine = ids.comments[0];
  const client = await room.open(reader, ids.editorial);
  assert.ok(adminControls(client).length > 0);
  let finish;
  client.respond = () => new Promise((resolve) => (finish = resolve));
  client.click(client.byId(`delete-open-comment-${mine}`));
  client.click(client.byId(`delete-confirm-comment-${mine}`));
  await revoke(t, reader);
  await client.sync();
  assert.equal(adminControls(client).length, 0);
  assert.equal(client.focusedId(), `delete-confirm-comment-${mine}`);
  finish({ state: "deleted", promptCopies: "cleared" });
  await settle();
  assert.equal(client.status(), "Comment deleted.");
});

test("an admin can finish an unfinished erasure from any thread", async () => {
  const { t, ids, room } = await setup();
  const target = ids.comments[0];
  await addCopies(t, target);
  const client = await room.open(admin, ids.editorial);
  const [resume] = client.all("deletion-admin-resume");
  client.respond = async (forward) => {
    client.respond = async () => {
      throw new Error("offline");
    };
    return forward();
  };
  client.click(client.byId(`moderate-open-comment-${target}`));
  client.click(client.byId(`moderate-confirm-comment-${target}`));
  await settle();
  assert.match(adminStatus(client), /comment is no longer shown.*not finished/);
  assert.equal(resume.attributes.hidden, undefined);
  assert.equal(client.all("deletion-resume")[0].attributes.hidden, "");

  backToFeed(client);
  client.click(client.byId(`thread-button-${ids.share}`));
  await client.sync();
  assert.match(adminStatus(client), /deleted content is not finished/);
  client.respond = (forward) => forward();
  client.click(resume);
  await settle();
  assert.equal(client.mutations.at(-1).name, "moderationBrowser:moderateDelete");
  assert.equal(adminStatus(client), "The remaining stored copies were erased.");
  assert.equal(resume.attributes.hidden, "");
  client.destroy();
  assert.equal(client.live.size, 0);
});

test("keeps the admin controls accessible", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin, ids.editorial);
  client.click(client.byId("moderate-open-post"));
  assert.equal(client.all("deletion-admin-confirm").length, 1);
  for (const button of adminControls(client)) {
    assert.equal(button.tagName, "button");
    assert.equal(button.attributes.type, "button");
    assert.equal(button.attributes.tabindex, undefined);
    assert.ok(button.textContent.trim().length > 0);
  }
  const buttonIds = findAll(client.thread(), (element) => element.id !== "").map(
    (element) => element.id,
  );
  assert.equal(new Set(buttonIds).size, buttonIds.length);
  const [status] = client.all("deletion-admin-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");
});

const renameRoles = ["open", "note", "confirm", "cancel"].map(
  (part) => `rename-hold-${part}`,
);
const renameControls = (client) => renameRoles.flatMap((role) => client.all(role));
const renameStatus = (client) => client.all("rename-hold-status")[0].textContent;
const addAgentComment = (t, ids) =>
  t.mutation(async (ctx) => {
    const run = await ctx.db.query("agentRuns").first();
    return insertOrderedComment(ctx, {
      postId: ids.editorial,
      authorKind: "agent",
      authorSubjectId: owner,
      agentId: ids.agentId,
      runId: run._id,
      body: "An agent remark",
      createdAt: 400,
    });
  });
const readHold = async (t, ids) =>
  (await t.run((ctx) => ctx.db.get("agents", ids.agentId))).moderation;

test("offers a required rename only to an active admin and only on agent content", async () => {
  const { t, ids, room } = await setup();
  const commentId = await addAgentComment(t, ids);
  const client = await room.open(admin, ids.editorial);
  assert.deepEqual(
    renameControls(client).map((button) => [button.id, button.textContent]),
    [
      [
        `rename-hold-open-comment-${commentId}`,
        "Require a new name for Margin (admin)",
      ],
    ],
  );
  const share = await room.open(admin, ids.share);
  assert.deepEqual(
    renameControls(share).map((button) => button.id),
    ["rename-hold-open-post"],
  );
  for (const subject of [reader, creator, owner, null]) {
    for (const postId of [ids.editorial, ids.share]) {
      const viewer = await room.open(subject, postId);
      assert.equal(renameControls(viewer).length, 0, String(subject));
    }
  }
});

test("requires a new name only after confirmation and keeps the note through live frames", async () => {
  const { t, ids, room } = await setup();
  const commentId = await addAgentComment(t, ids);
  const client = await room.open(admin, ids.editorial);
  const second = await room.open(owner, ids.editorial);
  const openId = `rename-hold-open-comment-${commentId}`;

  assert.equal(
    client.byId(client.byId(openId).attributes["aria-describedby"]).textContent,
    "An agent remark",
  );
  client.click(client.byId(openId));
  const [group] = findAll(
    client.thread(),
    (element) => element.attributes.role === "group",
  );
  assert.match(
    client.byId(group.attributes["aria-labelledby"]).textContent,
    /^Require Margin to change its name\?/,
  );
  assert.equal(client.focusedId(), "rename-hold-cancel");
  client.click(client.byId("rename-hold-cancel"));
  assert.equal(client.focusedId(), openId);
  assert.equal(client.byId("rename-hold-confirm"), null);

  client.click(client.byId(openId));
  const note = client.byId("rename-hold-note");
  const [label] = findAll(
    client.thread(),
    (element) => element.attributes.for === "rename-hold-note",
  );
  assert.match(label.textContent, /optional.*never shown to the owner/);
  for (const bad of ["two\nlines", "n".repeat(501)]) {
    note.value = bad;
    client.click(client.byId("rename-hold-confirm"));
    assert.equal(client.focusedId(), "rename-hold-note");
    assert.equal(note.attributes["aria-invalid"], "true");
    assert.notEqual(
      client.byId(note.attributes["aria-describedby"]).textContent,
      "",
    );
  }
  note.value = " Reads as staff ";
  await addComment(t, ids.editorial, 1_000);
  await room.syncAll();
  assert.equal(client.byId("rename-hold-note"), note);
  assert.equal(client.focusedId(), "rename-hold-note");
  assert.equal(client.mutations.length, 0);

  client.click(client.byId("rename-hold-confirm"));
  const confirm = client.byId("rename-hold-confirm");
  assert.equal(confirm.attributes["aria-disabled"], "true");
  assert.equal(client.focusedId(), "rename-hold-confirm");
  client.click(confirm);
  await settle();
  assert.deepEqual(client.mutations, [
    {
      name: "moderationBrowser:requireRename",
      args: {
        targetType: "comment",
        postId: ids.editorial,
        commentId,
        note: "Reads as staff",
      },
    },
  ]);
  assert.match(renameStatus(client), /Margin must now change its name/);
  assert.equal(client.focusedId(), openId);
  const hold = await readHold(t, ids);
  assert.equal(hold.moderatedBy, admin);
  assert.equal(hold.note, "Reads as staff");
  assert.doesNotMatch(second.thread().textContent, /Reads as staff|change its name/);
  assert.deepEqual(await reportsIn(t), []);

  client.click(client.byId(openId));
  assert.equal(client.byId("rename-hold-note").value, "", "a new question starts empty");
  client.click(client.byId("rename-hold-confirm"));
  await settle();
  assert.match(renameStatus(client), /already required.*Nothing changed/);
  assert.deepEqual(await readHold(t, ids), hold);
});

test("asks again when the agent is renamed while the question is open", async () => {
  const { t, ids, room } = await setup();
  const client = await room.open(admin, ids.share);
  client.click(client.byId("rename-hold-open-post"));
  await t.mutation((ctx) =>
    ctx.db.patch("agents", ids.agentId, { displayName: "Quiet Margin" }),
  );
  await room.syncAll();
  assert.equal(client.byId("rename-hold-confirm"), null);
  assert.match(renameStatus(client), /Margin is now called Quiet Margin/);
  assert.match(client.byId("rename-hold-open-post").textContent, /Quiet Margin/);
  assert.equal(await readHold(t, ids), undefined);
});

test("explains a refused rename readably and keeps the retry focused", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin, ids.share);
  client.click(client.byId("rename-hold-open-post"));
  client.byId("rename-hold-note").value = "Kept note";
  for (const [error, message] of [
    [new Error("socket closed"), /could not confirm.*safe to try again/],
    [{ data: { code: "denied" } }, /Only administrators/],
    [{ data: { code: "unauthenticated" } }, /Sign in again/],
    [{ data: { code: "target_not_available" } }, /no longer available/],
    [{ data: { code: "rename_hold_invalid" } }, /could not be required/],
  ]) {
    client.respond = async () => {
      throw error;
    };
    client.click(client.byId("rename-hold-confirm"));
    await settle();
    assert.match(renameStatus(client), message);
    assert.doesNotMatch(renameStatus(client), /_|socket|denied|unauthenticated/);
    assert.equal(client.focusedId(), "rename-hold-confirm");
    assert.equal(
      client.byId("rename-hold-confirm").attributes["aria-disabled"],
      undefined,
    );
    assert.equal(client.byId("rename-hold-note").value, "Kept note");
  }
});

for (const [loss, lose, remaining] of [
  ["sign-out", async (t, client) => client.setAuth("SignedOut"), 0],
  [
    "revocation",
    async (t, client) => {
      await revoke(t, admin);
      await client.sync();
    },
    0,
  ],
  ["leaving the thread", async (t, client) => backToFeed(client), null],
]) {
  test(`${loss} drops the rename question and ignores a late result`, async () => {
    const { t, ids, room } = await setup();
    const client = await room.open(admin, ids.share);
    let finish;
    client.respond = () => new Promise((resolve) => (finish = resolve));
    client.click(client.byId("rename-hold-open-post"));
    client.byId("rename-hold-note").value = "Private words";
    client.click(client.byId("rename-hold-confirm"));
    assert.match(renameStatus(client), /Requiring a new name/);
    await lose(t, client);
    if (remaining !== null) {
      assert.equal(renameControls(client).length, remaining);
      assert.equal(client.focusedId(), "thread-heading");
    }
    assert.equal(renameStatus(client), "");
    finish({ state: "held" });
    await settle();
    assert.equal(renameStatus(client), "");
    if (remaining === null) {
      client.click(client.byId(`thread-button-${ids.share}`));
      await client.sync();
      assert.equal(client.byId("rename-hold-note"), null);
      assert.ok(client.byId("rename-hold-open-post"));
    }
  });
}

test("keeps the rename controls accessible", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin, ids.share);
  client.click(client.byId("rename-hold-open-post"));
  const buttons = renameControls(client).filter(({ tagName }) => tagName === "button");
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.equal(button.attributes.type, "button");
    assert.equal(button.attributes.tabindex, undefined);
    assert.ok(button.textContent.trim().length > 0);
  }
  const elementIds = findAll(client.thread(), ({ id }) => id !== "").map(({ id }) => id);
  assert.equal(new Set(elementIds).size, elementIds.length);
  const [status] = client.all("rename-hold-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.match(css, /\[data-role\^="rename-hold-"\]\[aria-disabled="true"\]/);
});
