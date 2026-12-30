import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as abusePolicyBrowser from "../.artifacts/convex/abusePolicyBrowser.mjs";
import { importLimits } from "../.artifacts/convex/catalog.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
} from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as shelfBrowser from "../.artifacts/convex/shelfBrowser.mjs";
import { makeConvexAdminGrantSource } from "../lib/es6/src/Rescript/AdminGrantSource.res.mjs";
import { makeConvexReadingRoomSource } from "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs";
import { mountReadingRoom } from "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs";
import {
  makeConvexShelfSource,
  maxRemovalCalls,
} from "../lib/es6/src/Rescript/ShelfSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "abusePolicyBrowser.js": async () => abusePolicyBrowser,
  "publicFeed.js": async () => publicFeed,
  "shelfBrowser.js": async () => shelfBrowser,
};
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const revokedAdmin = "user_01recordedrevoked";
const closedAdmin = "user_01recordedclosed";
const reader = "user_01recordedreader";
const mutations = ["publishEditorPost", "withdraw", "withdrawSource", "removeForSource"];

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
      ["button", "a", "input", "textarea", "summary"].includes(this.tagName) ||
      this.attributes.tabindex !== undefined;
    if (focusable && this.isVisible) this.ownerDocument.focused = this;
  }

  click() {
    assert.ok(this.isVisible, `${this.textContent} must be visible to be clicked`);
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

const makeDocument = () => {
  const fake = {
    focused: null,
    createElement: (tagName) => new FakeElement(tagName, fake),
    getElementById: (id) =>
      findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isVisible ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const call = (caller, name, args = {}) => {
  const reference = makeFunctionReference(`shelfBrowser:${name}`);
  return mutations.includes(name)
    ? caller.mutation(reference, args)
    : caller.query(reference, args);
};

const insertArticle = (ctx, index, sourceName = "Synthetic Source") =>
  insertOrderedCandidateArticle(ctx, {
    articlePublicId: `${index}`.padStart(16, "0"),
    canonicalUrl: `https://example.com/article/${index}`,
    sourceUrl: `https://example.com/credit/${index}`,
    title: `Article title ${index}`,
    domain: "example.com",
    sourceName,
    status: "active",
    approvedAt: 1,
    createdAt: index,
    updatedAt: 1,
  });

/** Two articles of one source, one of another, and `posts` posts on the first. */
const setup = async ({ posts = 1, extraArticles = 0 } = {}) => {
  const t = convexTest(schema, modules);
  const ids = await t.mutation(async (ctx) => {
    for (const subjectId of [admin, revokedAdmin, closedAdmin]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: subjectId === revokedAdmin ? "revoked" : "active",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(subjectId === revokedAdmin ? { revokedAt: 2, revokedBy: admin } : {}),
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
    const first = await insertArticle(ctx, 1);
    const second = await insertArticle(ctx, 2);
    const other = await insertArticle(ctx, 3, "Other Source");
    for (let index = 0; index < extraArticles; index += 1) {
      await insertArticle(ctx, 10 + index, "Other Source");
    }
    for (let index = 0; index < posts; index += 1) {
      await insertOrderedPost(ctx, {
        articleId: first,
        kind: "editor_curated",
        createdBySubjectId: admin,
        label: "Editor-curated",
        createdAt: 20,
        updatedAt: 20,
      });
    }
    return { first, second, other };
  });
  return { t, ids };
};

const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(2_000));
  }
  return result;
};
const expectCode = async (operation, code) =>
  assert.rejects(operation, (error) => {
    assert.equal(error.data?.code, code, String(error));
    return true;
  });
const revoke = (t) =>
  t.mutation(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const grant = grants.find((row) => row.subjectId === admin);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: closedAdmin,
    });
  });
const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const open = async (t, subject) => {
  const document = makeDocument();
  globalThis.document = document;
  const live = new Set();
  const calls = [];
  const authListeners = new Set();
  let auth = subject === null ? "SignedOut" : "SignedIn";
  let caller = as(t, subject);
  const all = (role) =>
    findAll(document.body, (element) => element.attributes["data-role"] === role);
  const client = {
    calls,
    all,
    document,
    respond: (forward) => forward(),
    sync: async () => {
      for (let changed = true; changed; ) {
        const current = [...live];
        for (const entry of current) {
          const outcome = await caller.query(entry.query, entry.args).then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
          if (!live.has(entry)) continue;
          if ("value" in outcome) entry.onValue(outcome.value);
          else entry.onError(outcome.error);
        }
        changed = [...live].some((entry) => !current.includes(entry));
      }
    },
    setAuth: (next) => {
      auth = next;
      caller = as(t, next === "SignedIn" ? subject : null);
      for (const listener of [...authListeners]) listener(next);
    },
    section: () =>
      findAll(
        document.body,
        (element) => element.attributes["aria-labelledby"] === "shelf-records-heading",
      )[0],
    control: (articleId, role) =>
      findAll(
        document.getElementById(`shelf-row-${articleId}`),
        (element) => element.attributes["data-role"] === role,
      )[0],
    press: (articleId, role) => client.control(articleId, role).click(),
    status: () => all("shelf-status")[0].textContent,
    outcome: () => all("shelf-outcome")[0].textContent,
  };
  const transport = {
    onUpdate(query, args, onValue, onError) {
      const entry = { query, args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    // Convex delivers the changed frames before the mutation resolves.
    mutation: async (mutation, args) => {
      calls.push({ name: getFunctionName(mutation), args });
      return client.respond(async () => {
        const value = await caller.mutation(mutation, args);
        await client.sync();
        return value;
      });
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
  client.handle = mountReadingRoom(
    root,
    {
      ...makeConvexReadingRoomSource(transport, transport),
      subscribeAuth,
      subscribePublishedTheme: () => () => {},
    },
    ...Array(mountReadingRoom.length - 6).fill(undefined),
    makeConvexAdminGrantSource(transport, subscribeAuth),
    makeConvexShelfSource(transport, subscribeAuth),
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
    throw new Error("network access is forbidden in shelf tests");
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

test("publishes only the closed shelf surface", () => {
  const fields = {
    shelfRecords: ["cursor"],
    publishEditorPost: ["articleId"],
    withdraw: ["articleId", "reason"],
    withdrawSource: ["reason", "sourceName"],
    removeForSource: ["articleId"],
  };
  assert.deepEqual(Object.keys(shelfBrowser).sort(), Object.keys(fields).sort());
  for (const [name, expected] of Object.entries(fields)) {
    const registered = shelfBrowser[name];
    assert.equal(registered.isPublic, true, name);
    assert.equal(
      mutations.includes(name) ? registered.isMutation : registered.isQuery,
      true,
      name,
    );
    const args = JSON.parse(registered.exportArgs());
    assert.deepEqual(Object.keys(args.value).sort(), expected, name);
    assert.notEqual(JSON.parse(registered.exportReturns()), null, name);
  }
});

test("authorizes each WorkOS principal before validating or writing", async () => {
  const { t, ids } = await setup();
  const before = await snapshot(t);
  const requests = [
    ["shelfRecords", {}],
    ["shelfRecords", { cursor: 7 }],
    ["publishEditorPost", { articleId: ids.second }],
    ["publishEditorPost", { articleId: "missing" }],
    ["publishEditorPost", { articleId: 7 }],
    ["withdraw", { articleId: ids.first, reason: "editorial" }],
    ["withdraw", { articleId: 7, reason: 7 }],
    ["withdrawSource", { sourceName: "Synthetic Source", reason: "editorial" }],
    ["withdrawSource", { sourceName: 7, reason: 7 }],
    ["removeForSource", { articleId: ids.first }],
    ["removeForSource", { articleId: 7 }],
  ];
  for (const caller of [
    as(t, null),
    as(t, admin, "https://example.com/"),
    as(t, admin, "https://api.workos.com/user_management/client_other"),
    as(t, "not-a-workos-user"),
    as(t, reader),
    as(t, revokedAdmin),
    as(t, closedAdmin),
  ]) {
    for (const [name, args] of requests) {
      await expectCode(call(caller, name, args), "denied");
    }
  }
  for (const [name, args, code] of [
    ["shelfRecords", { cursor: 7 }, "cursor_invalid"],
    ["shelfRecords", { cursor: "shelf-v1:0000000000000001:missing" }, "cursor_invalid"],
    ["publishEditorPost", { articleId: 7 }, "invalid_article_id"],
    ["publishEditorPost", { articleId: "missing" }, "invalid_article_id"],
    ["withdraw", { articleId: "missing", reason: "editorial" }, "invalid_article_id"],
    ["withdraw", { articleId: ids.first, reason: "other" }, "invalid_withdrawal_reason"],
    ["withdrawSource", { sourceName: " ", reason: "editorial" }, "invalid_source_name"],
    ["removeForSource", { articleId: 7 }, "removal_invalid"],
    ["removeForSource", { articleId: "missing" }, "article_not_found"],
  ]) {
    await expectCode(call(as(t, admin), name, args), code);
  }
  assert.deepEqual(await snapshot(t), before);
});

test("lists every record in bounded pages with only the permitted fields", async () => {
  const { t, ids } = await setup({ extraArticles: 50 });
  const caller = as(t, admin);
  await call(caller, "withdraw", { articleId: ids.second, reason: "editorial" });
  await call(caller, "removeForSource", { articleId: ids.first });
  const first = await call(caller, "shelfRecords");
  assert.equal(first.items.length, 50);
  assert.deepEqual(first.items.slice(0, 3), [
    {
      articleId: ids.first,
      title: safetyLimits.REMOVED_ARTICLE_TITLE,
      domain: "example.com",
      sourceName: "Synthetic Source",
      sourceUrl: "https://example.com/credit/1",
      state: "removed",
    },
    {
      articleId: ids.second,
      title: "Article title 2",
      domain: "example.com",
      sourceName: "Synthetic Source",
      sourceUrl: "https://example.com/credit/2",
      state: "withdrawn",
    },
    {
      articleId: ids.other,
      title: "Article title 3",
      domain: "example.com",
      sourceName: "Other Source",
      sourceUrl: "https://example.com/credit/3",
      state: "active",
    },
  ]);
  const second = await call(caller, "shelfRecords", { cursor: first.nextCursor });
  assert.equal(second.items.length, 3);
  assert.equal(second.nextCursor, null);
  const seen = [...first.items, ...second.items].map((item) => item.articleId);
  assert.equal(new Set(seen).size, 53);

  for (const name of ["publicFeed:publicFeed", "publicFeed:publicLibrary"]) {
    const frame = JSON.stringify(await t.query(makeFunctionReference(name), {}));
    assert.doesNotMatch(
      frame,
      /withdraw|sourceRemoval|removal|editorial"|source_request|Removed at/i,
    );
    assert.ok(!frame.includes(ids.first) && !frame.includes(ids.second));
  }

  const client = await open(t, admin);
  assert.equal(client.status(), "50 records shown. More are available.");
  client.all("shelf-load-more")[0].click();
  await client.sync();
  assert.equal(client.all("shelf-row").length, 53);
  assert.equal(client.status(), "53 records shown.");
});

test("shows non-admins and visitors no row or control", async () => {
  const { t } = await setup();
  for (const [subject, message] of [
    [reader, "Only administrators can manage the shelf."],
    [revokedAdmin, "Only administrators can manage the shelf."],
    [null, "Sign in as an administrator to manage the shelf."],
  ]) {
    const client = await open(t, subject);
    assert.equal(client.status(), message);
    assert.equal(client.all("shelf-row").length, 0);
    const visible = findAll(
      client.section(),
      (element) =>
        element.isVisible &&
        (element.tagName === "button" || element.attributes.role === "alert"),
    );
    assert.deepEqual(visible, []);
    assert.deepEqual(client.calls, []);
  }
});

test("asks before every change, starts on the safe choice, and can be cancelled", async () => {
  const { t, ids } = await setup();
  const before = await snapshot(t);
  const client = await open(t, admin);
  for (const [role, question, hasReason] of [
    ["shelf-publish", /in the Feed as an Editor-curated post\?/, false],
    ["shelf-withdraw", /Withdraw this article/, true],
    ["shelf-withdraw-source", /every article from Synthetic Source/, true],
    ["shelf-remove", /all its posts.*cannot be undone/, false],
  ]) {
    const trigger = client.control(ids.first, role);
    trigger.click();
    const cancel = client.control(ids.first, "shelf-cancel");
    const group = client.control(ids.first, "shelf-confirm").parent;
    assert.equal(client.document.activeElement, cancel);
    assert.equal(group.attributes.role, "group");
    assert.match(
      client.document.getElementById(group.attributes["aria-labelledby"]).textContent,
      question,
    );
    const reason = client.control(ids.first, "shelf-reason");
    assert.equal(reason.isVisible, hasReason);
    assert.equal(
      findAll(group, (element) => element.attributes.for === reason.id).length,
      1,
    );
    // A live frame leaves the open question alone.
    await client.sync();
    assert.equal(client.document.activeElement, cancel);
    cancel.click();
    assert.equal(client.document.activeElement, trigger);
    assert.equal(group.isVisible, false);
  }
  assert.deepEqual(client.calls, []);
  assert.deepEqual(await snapshot(t), before);
});

test("withdraws one record, then the rest of its source, and keeps the posts", async () => {
  const { t, ids } = await setup();
  const client = await open(t, admin);
  assert.equal(client.handle.getLibraryItems().length, 3);
  client.press(ids.first, "shelf-withdraw");
  client.control(ids.first, "shelf-reason").value = "editorial";
  client.press(ids.first, "shelf-confirm");
  // A second press while the request runs sends nothing.
  client.press(ids.first, "shelf-confirm");
  assert.equal(
    client.control(ids.other, "shelf-withdraw").attributes["aria-disabled"],
    "true",
  );
  await settle();
  assert.deepEqual(client.calls, [
    {
      name: "shelfBrowser:withdraw",
      args: { articleId: ids.first, reason: "editorial" },
    },
  ]);
  assert.match(client.outcome(), /article was withdrawn.*posts stay readable/);
  assert.match(client.control(ids.first, "shelf-state").textContent, /^Withdrawn/);
  assert.equal(client.control(ids.first, "shelf-withdraw").isVisible, false);
  assert.equal(client.control(ids.first, "shelf-remove").isVisible, true);
  assert.equal(client.document.activeElement.id, `shelf-row-${ids.first}`);
  assert.equal(client.handle.getLibraryItems().length, 2);
  assert.equal(client.handle.getFeedItems().length, 1);

  client.press(ids.second, "shelf-withdraw-source");
  client.press(ids.second, "shelf-confirm");
  await settle();
  assert.deepEqual(client.calls.at(-1), {
    name: "shelfBrowser:withdrawSource",
    args: { sourceName: "Synthetic Source", reason: "source_request" },
  });
  assert.match(client.outcome(), /^1 article from Synthetic Source withdrawn/);
  assert.equal(client.handle.getLibraryItems().length, 1);
  const rows = (await snapshot(t)).candidateArticles;
  assert.deepEqual(
    rows.map((row) => [row.status, row.withdrawalReason]),
    [
      ["withdrawn", "editorial"],
      ["withdrawn", "source_request"],
      ["active", undefined],
    ],
  );
});

test("publishes editor-curated posts that a second reader sees live", async () => {
  const { t, ids } = await setup({ posts: 0 });
  const visitor = await open(t, null);
  const visitorDocument = globalThis.document;
  const client = await open(t, admin);
  const before = await snapshot(t);
  client.press(ids.first, "shelf-publish");
  client.press(ids.first, "shelf-confirm");
  // A second press while the request runs sends nothing.
  client.press(ids.first, "shelf-confirm");
  assert.equal(client.outcome(), "Publishing the post…");
  await settle();
  assert.deepEqual(client.calls, [
    { name: "shelfBrowser:publishEditorPost", args: { articleId: ids.first } },
  ]);
  assert.match(client.outcome(), /published in the Feed as an Editor-curated post/);
  assert.equal(client.document.activeElement.id, `shelf-row-${ids.first}`);
  const after = await snapshot(t);
  assert.equal(after.posts.length, 1);
  assert.equal(after.posts[0].createdBySubjectId, admin);
  assert.deepEqual({ ...after, posts: [] }, before);

  // Let the clock pass the first post's timestamp.
  await new Promise((resolve) => setTimeout(resolve, 5));
  client.press(ids.first, "shelf-publish");
  client.press(ids.first, "shelf-confirm");
  await settle();
  assert.match(client.outcome(), /already has an Editor-curated post/);
  assert.deepEqual(await snapshot(t), after);
  assert.deepEqual(
    await call(as(t, admin), "publishEditorPost", { articleId: ids.first }),
    { state: "existing", postId: after.posts[0]._id },
  );

  client.press(ids.other, "shelf-publish");
  client.press(ids.other, "shelf-confirm");
  await settle();
  globalThis.document = visitorDocument;
  await visitor.sync();
  for (const observer of [client, visitor]) {
    const items = observer.handle.getFeedItems();
    assert.deepEqual(
      items.map((item) => [item.article.title, item.label]),
      [
        ["Article title 3", "Editor-curated"],
        ["Article title 1", "Editor-curated"],
      ],
    );
    assert.ok(items[0].createdAt > items[1].createdAt);
    assert.ok(!JSON.stringify(items).includes(admin));
    assert.ok(!JSON.stringify(items).includes(ids.first));
  }
});

test("refuses to publish a record that left the shelf", async () => {
  const { t, ids } = await setup({ posts: 0 });
  const client = await open(t, admin);
  client.press(ids.first, "shelf-publish");
  await call(as(t, admin), "withdraw", { articleId: ids.first, reason: "editorial" });
  const before = await snapshot(t);
  client.press(ids.first, "shelf-confirm");
  await settle();
  assert.match(client.outcome(), /no longer on the shelf, so nothing was published/);
  assert.deepEqual(await snapshot(t), before);
  await client.sync();
  assert.equal(client.control(ids.first, "shelf-publish").isVisible, false);
});

test("a lost publish answer is safe to repeat and creates one post", async () => {
  const { t, ids } = await setup({ posts: 0 });
  const client = await open(t, admin);
  client.respond = async (forward) => {
    await forward();
    throw new Error("connection lost");
  };
  client.press(ids.first, "shelf-publish");
  client.press(ids.first, "shelf-confirm");
  await settle();
  assert.match(client.outcome(), /could not confirm.*safe to try again/);
  client.respond = (forward) => forward();
  client.press(ids.first, "shelf-publish");
  client.press(ids.first, "shelf-confirm");
  await settle();
  assert.match(client.outcome(), /already has an Editor-curated post/);
  assert.equal((await snapshot(t)).posts.length, 1);
});

test("ignores a publish answer that arrives after sign-out or lost access", async () => {
  for (const end of ["sign-out", "revocation"]) {
    const { t, ids } = await setup({ posts: 0 });
    const client = await open(t, admin);
    let answer;
    client.respond = () => new Promise((resolve) => (answer = resolve));
    client.press(ids.first, "shelf-publish");
    client.press(ids.first, "shelf-confirm");
    if (end === "sign-out") {
      client.setAuth("SignedOut");
    } else {
      await revoke(t);
      await client.sync();
    }
    assert.equal(client.all("shelf-publish").length, 0, end);
    answer({ state: "created", postId: "late" });
    await settle();
    assert.equal(client.outcome(), "", end);
    assert.equal(client.all("shelf-row").length, 0, end);
  }
});

test("repeats a removal until every post is gone", async () => {
  const { t, ids } = await setup({ posts: importLimits.MAX_WITHDRAW_SCAN + 2 });
  const client = await open(t, admin);
  client.press(ids.first, "shelf-remove");
  client.press(ids.first, "shelf-confirm");
  while (client.outcome() === "Removing the article…") await settle();
  assert.deepEqual(
    client.calls,
    Array(2).fill({
      name: "shelfBrowser:removeForSource",
      args: { articleId: ids.first },
    }),
  );
  assert.match(client.outcome(), /^Removal finished\. 502 posts removed now\./);
  assert.equal(client.handle.getFeedItems().length, 0);
  for (const role of [
    "shelf-publish",
    "shelf-withdraw",
    "shelf-withdraw-source",
    "shelf-remove",
    "shelf-continue",
  ]) {
    assert.equal(client.control(ids.first, role).isVisible, false, role);
  }
  assert.ok(!client.section().textContent.includes("Article title 1"));
});

test("never reports an interrupted removal as complete, and continues it later", async () => {
  const { t, ids } = await setup({ posts: importLimits.MAX_WITHDRAW_SCAN + 1 });
  const client = await open(t, admin);
  client.respond = (forward) =>
    client.calls.length === 1 ? forward() : Promise.reject(new Error("offline"));
  client.press(ids.first, "shelf-remove");
  client.press(ids.first, "shelf-confirm");
  while (client.outcome() === "Removing the article…") await settle();
  assert.equal(client.calls.length, 2);
  assert.match(client.outcome(), /^Removal is not finished/);

  // A later session is offered the rest from the stored state.
  const later = await open(t, admin);
  assert.match(
    later.control(ids.first, "shelf-state").textContent,
    /^Removal is not finished/,
  );
  assert.equal(later.control(ids.first, "shelf-remove").isVisible, false);
  later.press(ids.first, "shelf-continue");
  await settle();
  assert.match(later.outcome(), /^Removal finished\. 1 post removed now\./);
  assert.equal(later.document.activeElement.id, `shelf-row-${ids.first}`);
});

test("bounds the repeats and stops them when the session ends", async () => {
  const { t, ids } = await setup();
  const client = await open(t, admin);
  client.respond = async () => ({ state: "unfinished", removedPosts: 0 });
  client.press(ids.first, "shelf-remove");
  client.press(ids.first, "shelf-confirm");
  await settle();
  assert.equal(client.calls.length, maxRemovalCalls);
  assert.match(client.outcome(), /^Removal is not finished/);

  client.calls.length = 0;
  let answer;
  client.respond = () => new Promise((resolve) => (answer = resolve));
  client.press(ids.first, "shelf-remove");
  client.press(ids.first, "shelf-confirm");
  client.setAuth("SignedOut");
  answer({ state: "unfinished", removedPosts: 0 });
  await settle();
  assert.equal(client.calls.length, 1);
  assert.equal(client.outcome(), "");
  assert.equal(client.all("shelf-row").length, 0);
  assert.equal(client.status(), "Sign in as an administrator to manage the shelf.");
});

test("explains failures and clears the list when admin access is lost", async () => {
  const { t, ids } = await setup();
  const before = await snapshot(t);
  const client = await open(t, admin);
  for (const [error, message] of [
    [new Error("offline"), /could not confirm.*safe to try again/],
    [Object.assign(new Error(), { data: { code: "article_not_found" } }), /could not be found/],
    [Object.assign(new Error(), { data: { code: "denied" } }), /Only administrators/],
    [Object.assign(new Error(), { data: { code: "surprise" } }), /could not be saved/],
  ]) {
    client.respond = () => Promise.reject(error);
    client.press(ids.first, "shelf-withdraw");
    client.press(ids.first, "shelf-confirm");
    await settle();
    assert.match(client.outcome(), message);
    assert.equal(client.control(ids.first, "shelf-withdraw").isVisible, true);
  }
  assert.deepEqual(await snapshot(t), before);

  await revoke(t);
  await client.sync();
  assert.equal(client.all("shelf-row").length, 0);
  assert.equal(client.outcome(), "");
  assert.equal(client.status(), "Only administrators can manage the shelf.");
});

test("keeps the shelf controls labelled, live, and plain text", async () => {
  const { t, ids } = await setup();
  const client = await open(t, admin);
  for (const role of ["shelf-status", "shelf-outcome"]) {
    const [status] = client.all(role);
    assert.equal(status.attributes.role, "status");
    assert.equal(status.attributes["aria-live"], "polite");
  }
  const row = client.document.getElementById(`shelf-row-${ids.first}`);
  for (const button of findAll(row, (element) => element.tagName === "button")) {
    assert.equal(button.attributes.type, "button");
    assert.equal(button.attributes["aria-describedby"], `shelf-title-${ids.first}`);
  }
  const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
  const ui = await read("Rescript/ShelfUi.res");
  assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML|\.style\b|console/);
  const rules = (await read("theme.css")).match(/[^{}]*shelf-[^{}]*{[^}]*}/g);
  assert.ok(rules.length >= 5);
  assert.doesNotMatch(rules.join("\n"), /transition|animation|outline/);
});
