import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as abusePolicyBrowser from "../.artifacts/convex/abusePolicyBrowser.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
  insertOrderedSourceSuggestion,
} from "../.artifacts/convex/publicOrder.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as shelfBrowser from "../.artifacts/convex/shelfBrowser.mjs";
import { sourceSuggestionLimits } from "../.artifacts/convex/sourceSuggestions.mjs";
import * as suggestionBrowser from "../.artifacts/convex/suggestionBrowser.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "abusePolicyBrowser.js": async () => abusePolicyBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
  "shelfBrowser.js": async () => shelfBrowser,
  "suggestionBrowser.js": async () => suggestionBrowser,
};

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecond";
const revokedAdmin = "user_01recordedrevoked";
const closedAdmin = "user_01recordedclosed";
const reader = "user_01recordedreader";
const queueName = "suggestionBrowser:suggestionQueue";
const shelfName = "shelfBrowser:shelfRecords";
const reviewReference = makeFunctionReference("suggestionBrowser:reviewSuggestion");
const max = sourceSuggestionLimits.MAX_QUEUE_PAGE_ITEMS;
const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });

/** Like a browser, a detached or hidden element can neither take nor keep focus. */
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
    return this.ownText + this.children.map((child) => child.textContent).join(" ");
  }

  get id() {
    return this.attributes.id ?? "";
  }

  get isVisible() {
    let node = this;
    while (node.parent !== null) {
      if (node.attributes.hidden !== undefined) return false;
      node = node.parent;
    }
    return node === this.ownerDocument.body;
  }

  contains(other) {
    for (let node = other; node !== null; node = node.parent) {
      if (node === this) return true;
    }
    return false;
  }

  remove() {
    if (this.parent === null) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
    if (this.contains(this.ownerDocument.focused)) this.ownerDocument.focused = null;
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  insertBefore(child, before) {
    child.remove();
    const index = before === null ? this.children.length : this.children.indexOf(before);
    assert.ok(index >= 0);
    this.children.splice(index, 0, child);
    child.parent = this;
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
      ["button", "a", "input", "select", "textarea"].includes(this.tagName) ||
      this.attributes.tabindex !== undefined;
    if (focusable && this.isVisible) this.ownerDocument.focused = this;
  }

  dispatch(type) {
    assert.ok(this.isVisible, `${this.textContent} must be visible to be used`);
    this.focus();
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ type, preventDefault() {} });
    }
  }
}

const findAll = (element, predicate, matches = []) => {
  if (predicate(element)) matches.push(element);
  for (const child of element.children) findAll(child, predicate, matches);
  return matches;
};

const makeDocument = () => {
  const fake = {
    focused: null,
    createElement: (tagName) => new FakeElement(tagName, fake),
    getElementById: (id) => findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isVisible ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const addArticle = (t, name, index, fields = {}) =>
  t.mutation((ctx) =>
    insertOrderedCandidateArticle(ctx, {
      articlePublicId: index.toString(16).padStart(16, "0"),
      canonicalUrl: `https://example.com/shelf/${name}`,
      sourceUrl: `https://example.com/shelf/${name}`,
      title: `Shelf ${name}`,
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: index,
      updatedAt: index,
      ...fields,
    }),
  );
const suggest = (t, name, createdAt, fields = {}) =>
  t.mutation((ctx) =>
    insertOrderedSourceSuggestion(ctx, {
      submittedBy: reader,
      submittedUrl: `https://example.com/${name}`,
      status: "pending",
      createdAt,
      ...fields,
    }),
  );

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
  const articleId = await addArticle(t, "article", 1);
  const withdrawnId = await addArticle(t, "withdrawn", 2, {
    status: "withdrawn",
    withdrawnAt: 3,
    withdrawalReason: "editorial",
  });
  const postId = await t.mutation((ctx) =>
    insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    }),
  );
  return { t, articleId, withdrawnId, postId };
};

const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(1_000));
  }
  return result;
};
const stored = (t, id) => t.run((ctx) => ctx.db.get("sourceSuggestions", id));
const publicFrames = async (t, postId) => [
  await t.query(makeFunctionReference("publicFeed:publicFeed"), {}),
  await t.query(makeFunctionReference("publicFeed:publicLibrary"), {}),
  await t.query(makeFunctionReference("publicThread:publicThread"), { postId }),
];
const expectCode = (operation, code) =>
  assert.rejects(operation, (error) => {
    assert.equal(error.data?.code, code, String(error));
    return true;
  });
const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const open = async (t, subject) => {
  const { mountReadingRoom } = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
  const { makeConvexAdminGrantSource } = await import(
    "../lib/es6/src/Rescript/AdminGrantSource.res.mjs"
  );
  const { makeConvexReadingRoomSource } = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const { makeConvexShelfSource } = await import("../lib/es6/src/Rescript/ShelfSource.res.mjs");
  const { makeConvexSuggestionSource } = await import(
    "../lib/es6/src/Rescript/SuggestionSource.res.mjs"
  );
  const document = makeDocument();
  const live = new Set();
  const authListeners = new Set();
  let auth = subject === null ? "SignedOut" : "SignedIn";
  const caller = subject === null ? t : as(t, subject);
  // The compiled UI reads the global document, so swap it in per client.
  const within = (action) => {
    globalThis.document = document;
    return action();
  };
  const client = {
    mutations: [],
    /** Replace to script one response; call `forward` for the real one. */
    respond: (forward) => forward(),
    /** Query names mapped to the error their next frames report. */
    errors: {},
    sync: async () => {
      for (let changed = true; changed; ) {
        const current = [...live];
        for (const entry of current) {
          const error = client.errors[getFunctionName(entry.query)];
          const outcome =
            error !== undefined
              ? { error }
              : await caller.query(entry.query, entry.args).then(
                  (value) => ({ value }),
                  (failure) => ({ error: failure }),
                );
          if (!live.has(entry)) continue;
          within(() =>
            "value" in outcome ? entry.onValue(outcome.value) : entry.onError(outcome.error),
          );
        }
        changed = [...live].some((entry) => !current.includes(entry));
      }
    },
    liveNames: () => [...live].map((entry) => getFunctionName(entry.query)),
    /** Shelf subscriptions beyond the one the separate shelf panel holds. */
    shelfReads: () => client.liveNames().filter((name) => name === shelfName).length - 1,
    setAuth: (next) => {
      auth = next;
      within(() => {
        for (const listener of [...authListeners]) listener(next);
      });
    },
    byId: (id) => document.getElementById(id),
    role: (role) =>
      findAll(document.body, (element) => element.attributes["data-role"] === role),
    section: () => client.byId("suggestion-review-heading").parent,
    status: () => client.role("suggestion-review-status")[0].textContent,
    outcome: () => client.role("suggestion-review-outcome")[0].textContent,
    rowIds: () =>
      client
        .role("suggestion-review-row")
        .map((row) => row.id.replace("suggestion-review-row-", "")),
    /** One control inside one suggestion's row. */
    control: (id, part) =>
      findAll(
        client.byId(`suggestion-review-row-${id}`),
        (element) => element.attributes["data-role"] === `suggestion-review-${part}`,
      )[0],
    click: (element) => within(() => element.dispatch("click")),
    press: async (id, part) => {
      client.click(client.control(id, part));
      await settle();
    },
    /** Open one suggestion's form and load the shelf choices. */
    review: async (id, note = "") => {
      await client.press(id, "open");
      client.control(id, "note").value = note;
      await client.sync();
    },
    show: async (view) => {
      const select = client.byId("suggestion-review-view");
      select.value = view;
      within(() => select.dispatch("change"));
      await client.sync();
    },
    focusedId: () => document.activeElement.id,
    destroy: () => within(() => handle.destroy()),
  };
  const transport = {
    onUpdate(query, args, onValue, onError) {
      const entry = { query, args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    mutation: async (mutation, args) => {
      client.mutations.push({ name: getFunctionName(mutation), args });
      try {
        // Convex delivers the changed frames before the mutation resolves.
        return await client.respond(async () => {
          const value = await caller.mutation(mutation, args);
          await client.sync();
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
  const root = document.body.appendChild(document.createElement("main"));
  // The admin, shelf, and suggestion sources come just before the last optional source.
  const omitted = Array(mountReadingRoom.length - 6).fill(undefined);
  const handle = within(() =>
    mountReadingRoom(
      root,
      {
        ...makeConvexReadingRoomSource(transport, transport),
        subscribeAuth,
        subscribePublishedTheme: () => () => {},
      },
      ...omitted,
      makeConvexAdminGrantSource(transport, subscribeAuth),
      makeConvexShelfSource(transport, subscribeAuth),
      makeConvexSuggestionSource(transport, subscribeAuth),
    ),
  );
  await client.sync();
  return client;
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
    throw new Error("network access is forbidden in suggestion review tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("publishes a validated review that authorizes before validating", async () => {
  const { reviewSuggestion } = suggestionBrowser;
  assert.equal(reviewSuggestion.isPublic, true);
  assert.equal(reviewSuggestion.isMutation, true);
  assert.deepEqual(Object.keys(JSON.parse(reviewSuggestion.exportArgs()).value).sort(), [
    "approvedArticleId",
    "decision",
    "reviewNote",
    "suggestionId",
  ]);
  assert.notEqual(JSON.parse(reviewSuggestion.exportReturns()), null);

  const { t, articleId, withdrawnId } = await setup();
  const suggestionId = await suggest(t, "one", 10);
  const before = await snapshot(t);
  for (const [caller, code] of [
    [t, "unauthenticated"],
    [as(t, admin, "https://example.com/"), "unauthenticated"],
    [as(t, "not-a-workos-user"), "unauthenticated"],
    [as(t, reader), "denied"],
    [as(t, revokedAdmin), "denied"],
    [as(t, closedAdmin), "denied"],
  ]) {
    for (const args of [
      { suggestionId, decision: "approve" },
      { suggestionId: 7, decision: 7, reviewNote: 7, approvedArticleId: 7 },
    ]) {
      await expectCode(caller.mutation(reviewReference, args), code);
    }
  }
  const mine = as(t, admin);
  const approve = { suggestionId, decision: "approve" };
  for (const [args, code] of [
    [{ ...approve, suggestionId: "missing" }, "denied"],
    [{ ...approve, decision: "import" }, "invalid_input"],
    [{ ...approve, reviewNote: "two\nlines" }, "note_invalid"],
    [{ ...approve, approvedArticleId: withdrawnId }, "article_not_available"],
    [{ ...approve, approvedArticleId: suggestionId }, "article_not_available"],
    [{ suggestionId, decision: "reject", approvedArticleId: articleId }, "invalid_input"],
  ]) {
    await expectCode(mine.mutation(reviewReference, args), code);
  }
  await assert.rejects(mine.mutation(reviewReference, { ...approve, reviewedBy: reader }));
  assert.deepEqual(await snapshot(t), before);

  assert.deepEqual(
    await mine.mutation(reviewReference, { ...approve, approvedArticleId: articleId }),
    { suggestionId, status: "approved", approvedArticleId: articleId },
  );
  await expectCode(mine.mutation(reviewReference, approve), "suggestion_already_reviewed");
});

test("approves with a note and a shelf article, changing nothing else", async () => {
  const { t, articleId, postId } = await setup();
  const first = await suggest(t, "one", Date.UTC(2026, 11, 28, 9, 5), {
    note: "<b>Good</b> writing",
  });
  const second = await suggest(t, "two", Date.UTC(2026, 11, 28, 10));
  const before = await snapshot(t);
  const frames = await publicFrames(t, postId);
  const client = await open(t, admin);
  assert.equal(client.status(), "2 pending suggestions shown.");
  assert.deepEqual(client.rowIds(), [first, second]);
  const text = client.byId(`suggestion-review-row-${first}`).textContent;
  assert.match(text, /https:\/\/example\.com\/one/);
  assert.match(text, /Reader's note: <b>Good<\/b> writing/);
  assert.match(text, /Sent: 2026-12-28 09:05 UTC/);
  assert.match(text, /Reader reference: submitter_[0-9a-f]{16}/);
  assert.doesNotMatch(client.section().textContent, /user_01/);
  assert.equal(
    findAll(client.section(), (element) => ["a", "b"].includes(element.tagName)).length,
    0,
    "addresses and notes stay plain text",
  );
  assert.equal(client.shelfReads(), 0, "the shelf loads only for a review");

  await client.review(first, "  Fits the shelf  ");
  assert.equal(client.focusedId(), `suggestion-review-note-${first}`);
  assert.equal(client.shelfReads(), 1);
  const article = client.control(first, "article");
  assert.deepEqual(
    article.children.map((option) => [option.attributes.value, option.textContent]),
    [
      ["", "No article"],
      [articleId, "Shelf article (example.com)"],
    ],
    "withdrawn records are not offered",
  );
  article.value = articleId;
  await client.press(first, "approve");
  assert.equal(client.outcome(), "Suggestion approved. Nothing was added to the shelf.");
  assert.deepEqual(client.rowIds(), [second]);
  assert.equal(client.focusedId(), `suggestion-review-row-${second}`);
  assert.equal(client.shelfReads(), 0);

  const after = await snapshot(t);
  const [reviewed] = after.sourceSuggestions;
  assert.deepEqual(reviewed, {
    ...before.sourceSuggestions[0],
    status: "approved",
    reviewNote: "Fits the shelf",
    approvedArticleId: articleId,
    reviewedBy: admin,
    reviewedAt: reviewed.reviewedAt,
  });
  assert.deepEqual(
    { ...after, sourceSuggestions: after.sourceSuggestions.slice(1) },
    { ...before, sourceSuggestions: before.sourceSuggestions.slice(1) },
  );
  assert.deepEqual(await publicFrames(t, postId), frames);

  await client.review(second);
  client.control(second, "article").value = articleId;
  await client.press(second, "reject");
  assert.equal(client.outcome(), "Suggestion rejected.");
  assert.equal(client.status(), "No suggestions are waiting.");
  assert.equal(client.focusedId(), "suggestion-review-heading");
  const { args } = client.mutations.at(-1);
  assert.equal(args.decision, "reject");
  assert.equal(args.approvedArticleId, undefined, "a rejection never sends the chosen article");

  await client.show("approved");
  assert.equal(client.status(), "1 approved suggestion shown.");
  assert.equal(client.focusedId(), "suggestion-review-view");
  const approved = client.byId(`suggestion-review-row-${first}`).textContent;
  assert.match(approved, /Reviewed: .* UTC/);
  assert.match(approved, /Decision note: Fits the shelf/);
  assert.ok(approved.includes(`Shelf article reference: ${articleId}`));
  assert.equal(client.role("suggestion-review-open").length, 0);
  await client.show("rejected");
  assert.deepEqual(client.rowIds(), [second]);
});

test("labels every control and explains a bad note before sending", async () => {
  const { t } = await setup();
  const id = await suggest(t, "one", 10);
  const client = await open(t, admin);
  await client.review(id);
  const controls = findAll(
    client.section(),
    (element) => ["button", "input", "select"].includes(element.tagName) && element.isVisible,
  );
  assert.deepEqual(
    controls.map((element) => element.attributes["data-role"].replace("suggestion-review-", "")),
    ["view", "note", "article", "approve", "reject", "later"],
  );
  for (const element of controls) {
    assert.equal(element.attributes.tabindex, undefined);
    assert.equal(element.attributes.disabled, undefined);
    if (element.tagName === "button") {
      assert.equal(element.attributes.type, "button");
      assert.equal(
        client.byId(element.attributes["aria-describedby"]).textContent,
        "https://example.com/one",
      );
    } else {
      const [label] = findAll(client.section(), (entry) => entry.attributes.for === element.id);
      assert.notEqual(label.textContent, "");
    }
  }
  const note = client.control(id, "note");
  assert.equal(note.attributes.maxlength, String(sourceSuggestionLimits.MAX_REVIEW_NOTE_CHARS));
  for (const [value, message] of [
    ["a".repeat(sourceSuggestionLimits.MAX_REVIEW_NOTE_CHARS + 1), /at most 500/],
    ["hidden\u200bmark", /plain text on one line/],
  ]) {
    note.value = value;
    await client.press(id, "approve");
    assert.match(client.byId(note.attributes["aria-describedby"]).textContent, message);
    assert.equal(note.attributes["aria-invalid"], "true");
    assert.equal(client.focusedId(), note.id);
  }
  assert.deepEqual(client.mutations, []);
  await client.press(id, "later");
  assert.equal(client.control(id, "open").isVisible, true);
  assert.equal(client.control(id, "approve").isVisible, false);
  assert.equal(client.shelfReads(), 0);
});

test("two admins converge when one decides first", async () => {
  const { t } = await setup();
  const first = await suggest(t, "one", 10);
  const second = await suggest(t, "two", 20);
  const mine = await open(t, admin);
  const theirs = await open(t, secondAdmin);
  await mine.review(first, "My draft");
  await mine.review(second, "Second draft");
  await theirs.review(first);
  await theirs.press(first, "reject");

  await mine.press(first, "approve");
  assert.match(mine.outcome(), /already been reviewed or withdrawn\. No further change/);
  assert.deepEqual(mine.rowIds(), [second], "a stale row leaves before the next frame");
  assert.equal((await stored(t, first)).status, "rejected");
  await mine.sync();
  assert.equal(mine.control(second, "note").value, "Second draft");

  await theirs.sync();
  await theirs.review(second);
  await theirs.press(second, "approve");
  await mine.sync();
  assert.match(mine.outcome(), /you were reviewing is no longer waiting/);
  assert.deepEqual(mine.rowIds(), []);
  assert.equal((await stored(t, second)).reviewedBy, secondAdmin);
});

test("keeps the chosen article visible when it leaves the shelf", async () => {
  const { t, articleId } = await setup();
  const id = await suggest(t, "one", 10);
  const client = await open(t, admin);
  await client.review(id);
  const article = client.control(id, "article");
  article.value = articleId;
  await t.run((ctx) =>
    ctx.db.patch("candidateArticles", articleId, {
      status: "withdrawn",
      withdrawnAt: 5,
      withdrawalReason: "editorial",
    }),
  );
  await client.sync();
  assert.equal(article.value, articleId);
  assert.match(article.textContent, /earlier choice \(not in this list now\)/);
  await client.press(id, "approve");
  assert.match(client.outcome(), /not on the shelf now, so nothing was saved/);
  assert.equal((await stored(t, id)).status, "pending");
  article.value = "";
  await client.press(id, "approve");
  assert.equal((await stored(t, id)).status, "approved");
});

test("pages suggestions and shelf articles, and retries failed loads", async () => {
  const { t } = await setup();
  for (let index = 0; index <= max; index += 1) await suggest(t, `item-${index}`, index);
  for (let index = 0; index < 60; index += 1) await addArticle(t, `extra-${index}`, 10 + index);
  const client = await open(t, admin);
  assert.equal(client.status(), `${max} pending suggestions shown. More are available.`);
  client.click(client.role("suggestion-review-load-more")[0]);
  await client.sync();
  assert.equal(client.rowIds().length, max + 1);
  assert.equal(client.role("suggestion-review-load-more")[0].isVisible, false);

  const [id] = client.rowIds();
  await client.review(id, "Kept note");
  const article = client.control(id, "article");
  for (let page = 0; page < 5 && client.control(id, "more-articles").isVisible; page += 1) {
    await client.press(id, "more-articles");
    await client.sync();
  }
  assert.equal(article.children.length, 62, "every active record and the empty choice");
  assert.equal(client.focusedId(), article.id);

  client.errors = {
    [queueName]: { data: { code: "surprise" } },
    [shelfName]: { data: { code: "surprise" } },
  };
  await client.sync();
  assert.equal(client.status(), "Suggestions unavailable");
  assert.equal(client.rowIds().length, max + 1);
  assert.match(client.control(id, "article-status").textContent, /could not be loaded/);
  client.errors = {};
  await client.press(id, "more-articles");
  client.click(client.role("suggestion-review-retry")[0]);
  await client.sync();
  assert.equal(client.status(), `${max} pending suggestions shown. More are available.`);
  assert.equal(client.control(id, "note").value, "Kept note");
  assert.notEqual(client.control(id, "article-status").textContent, "Loading shelf articles…");
});

test("reports every failure readably and survives a lost response", async () => {
  const { t } = await setup();
  const id = await suggest(t, "one", 10);
  const client = await open(t, admin);
  await client.review(id, "Kept note");
  for (const [code, message] of [
    ["unauthenticated", /Sign in again/],
    ["denied", /not available/],
    ["account_inactive", /no longer review/],
    ["article_not_available", /not on the shelf now/],
    ["note_invalid", /note was not accepted/],
    ["surprise", /could not be saved/],
  ]) {
    client.respond = async () => {
      throw { data: { code, message: "private detail" } };
    };
    await client.press(id, "approve");
    assert.match(client.outcome(), message, code);
    assert.doesNotMatch(client.outcome(), /_|private detail/);
    assert.equal(client.control(id, "note").value, "Kept note");
  }

  let release;
  client.respond = async () => {
    await as(t, admin).mutation(reviewReference, { suggestionId: id, decision: "approve" });
    await new Promise((resolve) => (release = resolve));
    throw new Error("socket closed");
  };
  const sent = client.mutations.length;
  await client.press(id, "approve");
  assert.equal(client.outcome(), "Saving the decision…");
  assert.equal(client.control(id, "approve").attributes["aria-disabled"], "true");
  await client.press(id, "reject");
  assert.equal(client.mutations.length, sent + 1);
  release();
  await settle();
  assert.match(client.outcome(), /could not confirm.*safe to try again/);
  client.respond = (forward) => forward();
  await client.press(id, "approve");
  assert.match(client.outcome(), /No further change was made/);
  assert.deepEqual(client.rowIds(), []);
});

test("shows visitors and non-admins no row or control", async () => {
  const { t } = await setup();
  await suggest(t, "private", 10);
  for (const [subject, message] of [
    [null, "Sign in as an administrator to review suggestions."],
    [reader, "Only administrators can review suggestions."],
    [revokedAdmin, "Only administrators can review suggestions."],
    [closedAdmin, "Only administrators can review suggestions."],
  ]) {
    const client = await open(t, subject);
    assert.equal(client.status(), message);
    assert.deepEqual(client.rowIds(), []);
    assert.doesNotMatch(client.section().textContent, /private|submitter_/);
    const visible = findAll(
      client.section(),
      (element) =>
        element.isVisible &&
        (["button", "input", "select"].includes(element.tagName) ||
          element.attributes.role === "alert"),
    );
    assert.equal(visible.length, 0);
  }
});

test("clears the panel and ignores late results when access ends", async () => {
  const { t } = await setup();
  const id = await suggest(t, "private", 10);
  const revoked = await open(t, secondAdmin);
  await revoked.review(id, "Private draft");
  await t.mutation((ctx) =>
    revokeAdminRole(
      ctx,
      async () => ({ subjectId: admin, accountState: "active" }),
      secondAdmin,
      50,
    ),
  );
  await revoked.sync();
  assert.equal(revoked.status(), "Only administrators can review suggestions.");
  assert.deepEqual(revoked.rowIds(), []);
  assert.equal(revoked.focusedId(), "feed-heading");
  assert.equal(revoked.shelfReads(), 0);

  const client = await open(t, admin);
  await client.review(id, "Private draft");
  let finish;
  client.respond = () => new Promise((resolve) => (finish = resolve));
  await client.press(id, "approve");
  client.setAuth("SignedOut");
  assert.equal(client.status(), "Sign in as an administrator to review suggestions.");
  assert.deepEqual(client.rowIds(), []);
  assert.doesNotMatch(client.section().textContent, /private/);
  for (const name of [queueName, shelfName]) assert.ok(!client.liveNames().includes(name));
  finish({ suggestionId: id, status: "approved" });
  await settle();
  assert.equal(client.outcome(), "");

  client.setAuth("SignedIn");
  await client.sync();
  assert.deepEqual(client.rowIds(), [id]);
  assert.equal(client.control(id, "note").value, "");
  await client.review(id);
  client.destroy();
  assert.deepEqual(client.liveNames(), []);
});

test("styles the review fields", async () => {
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.match(css, /\.source-suggestions select/);
});
