import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { configureAbusePolicy } from "../.artifacts/convex/abusePolicy.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedPost,
  insertOrderedSourceSuggestion,
} from "../.artifacts/convex/publicOrder.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  reviewSourceSuggestion,
  sourceSuggestionLimits,
} from "../.artifacts/convex/sourceSuggestions.mjs";
import * as suggestionBrowser from "../.artifacts/convex/suggestionBrowser.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
  "suggestionBrowser.js": async () => suggestionBrowser,
};

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const viewer = "user_01recordedviewer";
const other = "user_01recordedother";
const closed = "user_01recordedclosed";
const admin = "user_01recordedadmin";
const resolver = (subjectId) => async () => ({ subjectId, accountState: "active" });
const reference = (name) => makeFunctionReference(`suggestionBrowser:${name}`);
const as = (t, subject, tokenIssuer = issuer) =>
  t.withIdentity({ issuer: tokenIssuer, subject });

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

  appendChild(child) {
    // Moving a node detaches it first, which drops its focus.
    if (child.parent !== null) {
      child.parent.children = child.parent.children.filter((entry) => entry !== child);
      if (this.ownerDocument.focused === child) this.ownerDocument.focused = null;
    }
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

  contains(other) {
    return findAll(this, (element) => element === other).length > 0;
  }

  get isHidden() {
    return this.attributes.hidden !== undefined || (this.parent?.isHidden ?? false);
  }

  focus() {
    const focusable =
      ["button", "a", "textarea", "input", "select"].includes(this.tagName) ||
      this.attributes.tabindex !== undefined;
    if (focusable && this.isConnected && !this.isHidden) this.ownerDocument.focused = this;
  }

  dispatch(type) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ type, preventDefault() {} });
    }
  }

  click() {
    this.focus();
    this.dispatch("click");
    if (this.attributes.type === "submit") this.parent.dispatch("submit");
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
    getElementById: (id) => findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isConnected ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const setup = async ({ maxSuggestionsPerWindow = 10 } = {}) => {
  const t = convexTest(schema, modules);
  const postId = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    });
    await ctx.db.insert("accountClosures", {
      subjectId: closed,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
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
    });
    return insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
  });
  if (maxSuggestionsPerWindow !== null) {
    await t.mutation((ctx) =>
      configureAbusePolicy(
        ctx,
        resolver(admin),
        {
          maxAgentsPerOwner: 10,
          maxCommentsPerWindow: 10,
          commentWindowMs: 60_000,
          maxReportsPerWindow: 10,
          reportWindowMs: 60_000,
          maxSuggestionsPerWindow,
          suggestionWindowMs: 60_000,
        },
        Date.now(),
      ),
    );
  }
  return { t, postId };
};

const suggest = (t, name, createdAt, submittedBy = viewer) =>
  t.mutation((ctx) =>
    insertOrderedSourceSuggestion(ctx, {
      submittedBy,
      submittedUrl: `https://example.com/${name}`,
      status: "pending",
      createdAt,
    }),
  );
const stored = (t) => t.run((ctx) => ctx.db.query("sourceSuggestions").take(200));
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
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const open = async (t, subject) => {
  const { mountReadingRoom } = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
  const { makeConvexReadingRoomSource } = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const { makeConvexSuggestionSource } = await import(
    "../lib/es6/src/Rescript/SuggestionSource.res.mjs"
  );
  const document = makeDocument();
  globalThis.document = document;
  const live = new Set();
  const authListeners = new Set();
  let auth = subject === null ? "SignedOut" : "SignedIn";
  const caller = subject === null ? t : as(t, subject);
  const client = {
    mutations: [],
    /** Replace to script one response; call `forward` for the real one. */
    respond: (forward) => forward(),
    sync: async () => {
      // Each page can open the next one.
      for (let turn = 0; turn < 3; turn += 1) {
        for (const entry of [...live]) {
          let value;
          try {
            value = await caller.query(entry.query, entry.args);
          } catch (error) {
            if (live.has(entry)) entry.onError(error);
            continue;
          }
          if (live.has(entry)) entry.onValue(value);
        }
      }
    },
    fail: (data) => {
      for (const entry of [...live]) {
        if (getFunctionName(entry.query) === "suggestionBrowser:mySuggestions") {
          entry.onError({ data });
        }
      }
    },
    liveNames: () => [...live].map((entry) => getFunctionName(entry.query)),
    setAuth: (next) => {
      auth = next;
      for (const listener of [...authListeners]) listener(next);
    },
    byId: (id) => document.getElementById(id),
    role: (role) =>
      findAll(document.body, (element) => element.attributes["data-role"] === role),
    section: () => client.byId("suggestions-heading").parent,
    outcome: () => client.role("suggestion-outcome")[0].textContent,
    listStatus: () => client.role("suggestion-list-status")[0].textContent,
    rows: () => client.role("suggestion-row").map((element) => element.textContent),
    focusedId: () => document.activeElement.id,
    fill: (url, note = "") => {
      client.byId("suggestion-url").value = url;
      client.byId("suggestion-note").value = note;
    },
    submit: async () => {
      client.byId("suggestion-submit").click();
      await settle();
    },
  };
  const transport = {
    onUpdate(query, args, onValue, onError) {
      const entry = { query, args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    mutation: (mutation, args) => {
      client.mutations.push({ name: getFunctionName(mutation), args });
      return client.respond(() => caller.mutation(mutation, args));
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
  // The suggestion source comes just before the last optional source.
  const omitted = Array(mountReadingRoom.length - 4).fill(undefined);
  client.handle = mountReadingRoom(
    root,
    {
      ...makeConvexReadingRoomSource(transport, transport),
      subscribeAuth,
      subscribePublishedTheme: () => () => {},
    },
    ...omitted,
    makeConvexSuggestionSource(transport, subscribeAuth),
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
    throw new Error("network access is forbidden in suggestion UI tests");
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

test("publishes validated reader functions", () => {
  for (const [name, kind, args] of [
    ["submitSuggestion", "isMutation", ["note", "submittedUrl"]],
    ["mySuggestions", "isQuery", ["cursor", "limit"]],
    ["withdrawSuggestion", "isMutation", ["suggestionId"]],
  ]) {
    const published = suggestionBrowser[name];
    assert.equal(published.isPublic, true);
    assert.equal(published[kind], true);
    assert.deepEqual(Object.keys(JSON.parse(published.exportArgs()).value).sort(), args);
    assert.notEqual(JSON.parse(published.exportReturns()), null);
  }
});

test("authorizes every principal before validating and returns typed errors", async () => {
  const { t } = await setup({ maxSuggestionsPerWindow: 1 });
  const theirs = await suggest(t, "theirs", 10, other);
  const before = await stored(t);
  const submittedUrl = "https://example.com/new";
  for (const [caller, code] of [
    [t, "unauthenticated"],
    [as(t, viewer, "https://example.com/"), "unauthenticated"],
    [as(t, "not-a-workos-user"), "unauthenticated"],
    [as(t, closed), "denied"],
  ]) {
    for (const args of [{ submittedUrl }, { submittedUrl: 7, note: 7 }]) {
      await expectCode(caller.mutation(reference("submitSuggestion"), args), code);
    }
    for (const args of [{}, { cursor: 7, limit: 0 }]) {
      await expectCode(caller.query(reference("mySuggestions"), args), code);
    }
    for (const suggestionId of [theirs, 7]) {
      await expectCode(
        caller.mutation(reference("withdrawSuggestion"), { suggestionId }),
        code,
      );
    }
  }
  const mine = as(t, viewer);
  for (const [args, code] of [
    [{ submittedUrl: "ftp://example.com/" }, "url_invalid"],
    [{ submittedUrl: 7 }, "url_invalid"],
    [{ submittedUrl, note: "two\nlines" }, "note_invalid"],
  ]) {
    await expectCode(mine.mutation(reference("submitSuggestion"), args), code);
  }
  await assert.rejects(
    mine.mutation(reference("submitSuggestion"), { submittedUrl, submittedBy: other }),
  );
  await expectCode(mine.query(reference("mySuggestions"), { limit: 0 }), "limit_invalid");
  await expectCode(mine.query(reference("mySuggestions"), { cursor: theirs }), "cursor_invalid");
  for (const suggestionId of [theirs, "missing", 7]) {
    await expectCode(mine.mutation(reference("withdrawSuggestion"), { suggestionId }), "denied");
  }
  assert.deepEqual(await stored(t), before);

  const created = await mine.mutation(reference("submitSuggestion"), { submittedUrl });
  assert.equal(created.state, "created");
  assert.deepEqual(await mine.mutation(reference("submitSuggestion"), { submittedUrl }), {
    ...created,
    state: "existing",
  });
  await expectCode(
    mine.mutation(reference("submitSuggestion"), { submittedUrl: `${submittedUrl}/2` }),
    "abuse_limit",
  );
  const page = await mine.query(reference("mySuggestions"), {});
  assert.deepEqual(
    page.items.map((item) => item.suggestionId),
    [created.suggestionId],
  );
  assert.deepEqual(
    await mine.mutation(reference("withdrawSuggestion"), { suggestionId: created.suggestionId }),
    { state: "withdrawn" },
  );
});

test("labels the form and sends, repeats, and withdraws a suggestion", async () => {
  const { t, postId } = await setup();
  await suggest(t, "theirs", 10, other);
  const before = await publicFrames(t, postId);
  const client = await open(t, viewer);
  assert.equal(client.listStatus(), "You have not suggested anything yet.");

  const controls = findAll(client.section(), (element) =>
    ["input", "button"].includes(element.tagName) && !element.isHidden,
  );
  assert.deepEqual(
    controls.map((element) => element.id),
    ["suggestion-url", "suggestion-note", "suggestion-submit"],
  );
  for (const [field, max] of [
    [controls[0], sourceSuggestionLimits.MAX_URL_CHARS],
    [controls[1], sourceSuggestionLimits.MAX_NOTE_CHARS],
  ]) {
    const [label] = findAll(client.section(), (element) => element.attributes.for === field.id);
    assert.notEqual(label.textContent, "");
    assert.equal(field.attributes.maxlength, String(max));
    assert.equal(client.byId(field.attributes["aria-describedby"]).attributes.role, "alert");
  }
  for (const element of controls) {
    assert.equal(element.attributes.tabindex, undefined);
    assert.equal(element.attributes.disabled, undefined);
  }
  assert.equal(client.role("suggestion-outcome")[0].attributes["aria-live"], "polite");

  client.fill("  https://example.com/new#part ", " <b>Good</b> writing ");
  await client.submit();
  assert.match(client.outcome(), /waiting for an administrator to review it/);
  assert.equal(client.focusedId(), "suggestion-submit");
  assert.equal(client.byId("suggestion-url").value, "");
  assert.equal(client.byId("suggestion-note").value, "");
  await client.sync();
  assert.equal(client.listStatus(), "1 suggestion shown.");
  assert.match(
    client.rows()[0],
    /^https:\/\/example\.com\/newYour note: <b>Good<\/b> writingWaiting for review · Sent /,
  );
  assert.equal(
    findAll(client.section(), (element) => ["a", "b"].includes(element.tagName)).length,
    0,
    "addresses and notes stay plain text",
  );

  client.fill("https://example.com/new");
  await client.submit();
  assert.match(client.outcome(), /already have this suggestion waiting/);

  const [button] = client.role("suggestion-withdraw");
  assert.equal(
    client.byId(button.attributes["aria-describedby"]).textContent,
    "https://example.com/new",
  );
  const rowId = button.parent.id;
  button.click();
  await settle();
  assert.equal(client.outcome(), "The suggestion was withdrawn.");
  await client.sync();
  assert.match(client.rows()[0], /Withdrawn/);
  assert.equal(client.role("suggestion-withdraw").length, 0);
  assert.equal(client.focusedId(), rowId, "focus stays on the withdrawn row");
  await client.sync();
  assert.equal(client.focusedId(), rowId);

  assert.deepEqual(
    client.mutations.map(({ name }) => name),
    [
      "suggestionBrowser:submitSuggestion",
      "suggestionBrowser:submitSuggestion",
      "suggestionBrowser:withdrawSuggestion",
    ],
  );
  assert.deepEqual(
    (await stored(t)).map(({ submittedBy, status }) => [submittedBy, status]),
    [
      [other, "pending"],
      [viewer, "withdrawn"],
    ],
  );
  assert.doesNotMatch(client.section().textContent, /theirs|user_01/);
  assert.deepEqual(await publicFrames(t, postId), before);
});

test("explains bad input before sending", async () => {
  const { t } = await setup();
  const client = await open(t, viewer);
  for (const [url, message] of [
    ["", /full web address/],
    ["example.com", /full web address/],
    ["ftp://example.com/", /full web address/],
    ["https://me:secret@example.com/", /user name or password/],
    [`https://example.com/${"a".repeat(sourceSuggestionLimits.MAX_URL_CHARS)}`, /at most 2048/],
  ]) {
    client.fill(url);
    await client.submit();
    assert.match(client.byId("suggestion-url-error").textContent, message);
    assert.equal(client.byId("suggestion-url").attributes["aria-invalid"], "true");
    assert.equal(client.focusedId(), "suggestion-url");
  }
  for (const [note, message] of [
    ["a".repeat(sourceSuggestionLimits.MAX_NOTE_CHARS + 1), /at most 500/],
    ["hidden\u200bmark", /plain text on one line/],
  ]) {
    client.fill("https://example.com/", note);
    await client.submit();
    assert.equal(client.byId("suggestion-url-error").textContent, "");
    assert.equal(client.byId("suggestion-url").attributes["aria-invalid"], undefined);
    assert.match(client.byId("suggestion-note-error").textContent, message);
    assert.equal(client.focusedId(), "suggestion-note");
  }
  assert.deepEqual(client.mutations, []);
  assert.deepEqual(await stored(t), []);
});

test("pages the whole history newest first and shows each outcome", async () => {
  const { t } = await setup();
  const max = sourceSuggestionLimits.MAX_HISTORY_PAGE_ITEMS;
  const ids = [];
  for (let index = 0; index <= max; index += 1) {
    ids.push(await suggest(t, `item-${index}`, index));
  }
  for (const [suggestionId, decision] of [
    [ids[max], "approve"],
    [ids[max - 1], "reject"],
  ]) {
    await t.mutation((ctx) =>
      reviewSourceSuggestion(
        ctx,
        resolver(admin),
        { suggestionId, decision, reviewNote: "Confidential." },
        1_000,
      ),
    );
  }
  const client = await open(t, viewer);
  assert.equal(client.rows().length, max);
  assert.equal(client.listStatus(), `${max} suggestions shown. More are available.`);
  assert.match(client.rows()[0], /item-50Approved · .* · Reviewed 1970-01-01 00:00 UTC/);
  assert.match(client.rows()[1], /item-49Not accepted/);
  assert.equal(client.role("suggestion-withdraw").length, max - 2);
  assert.doesNotMatch(client.section().textContent, /Confidential/);

  const [more] = client.role("suggestion-load-more");
  more.click();
  assert.equal(client.focusedId(), "suggestions-list-heading");
  await client.sync();
  assert.equal(client.rows().length, max + 1);
  assert.match(client.rows().at(-1), /item-0Waiting/);
  assert.equal(more.isHidden, true);
});

test("retries a lost response safely and ignores a second press", async () => {
  const { t } = await setup();
  const client = await open(t, viewer);
  let release;
  client.respond = async (forward) => {
    await forward();
    await new Promise((resolve) => (release = resolve));
    throw new Error("socket closed");
  };
  client.fill("https://example.com/new", "Please look");
  await client.submit();
  assert.equal(client.outcome(), "Sending your suggestion…");
  assert.equal(client.byId("suggestion-submit").attributes["aria-disabled"], "true");
  await client.sync();
  client.role("suggestion-withdraw")[0].click();
  await client.submit();
  assert.equal(client.mutations.length, 1);
  release();
  await settle();
  assert.match(client.outcome(), /could not confirm.*safe to try again/);
  assert.equal(client.byId("suggestion-url").value, "https://example.com/new");

  client.respond = async (forward) => {
    const result = await forward();
    client.byId("suggestion-url").value = "https://example.com/next";
    return result;
  };
  await client.submit();
  assert.match(client.outcome(), /already have this suggestion/);
  assert.equal(client.byId("suggestion-url").value, "https://example.com/next");
  assert.equal((await stored(t)).length, 1);
});

test("shows a readable message for every denial and load failure", async () => {
  const { t } = await setup({ maxSuggestionsPerWindow: null });
  await suggest(t, "mine", 10);
  const client = await open(t, viewer);
  client.fill("https://example.com/new");
  await client.submit();
  assert.match(client.outcome(), /temporarily unavailable/);

  const respondWith = (code) => {
    client.respond = async () => {
      throw { data: { code, message: "private detail" } };
    };
  };
  for (const [code, message] of [
    ["unauthenticated", /Sign in again/],
    ["denied", /This account cannot suggest/],
    ["account_inactive", /This account cannot suggest/],
    ["url_invalid", /address was not accepted/],
    ["note_invalid", /note was not accepted/],
    ["abuse_limit", /as many suggestions as allowed/],
    ["surprise", /could not be sent/],
  ]) {
    respondWith(code);
    await client.submit();
    assert.match(client.outcome(), message, code);
    assert.doesNotMatch(client.outcome(), /_|private detail/);
    assert.equal(client.byId("suggestion-url").value, "https://example.com/new");
  }
  for (const [code, message] of [
    ["unauthenticated", /Sign in again/],
    ["denied", /This account cannot withdraw/],
    ["suggestion_already_reviewed", /already been reviewed/],
    ["surprise", /could not be withdrawn/],
  ]) {
    respondWith(code);
    client.role("suggestion-withdraw")[0].click();
    await settle();
    assert.match(client.outcome(), message, code);
    assert.equal(client.focusedId(), client.role("suggestion-withdraw")[0].id);
  }

  const [retry] = client.role("suggestion-retry");
  client.fail({ code: "surprise" });
  assert.equal(client.listStatus(), "Your suggestions could not be loaded.");
  assert.equal(client.rows().length, 1, "a failed refresh keeps the last frame");
  retry.click();
  await client.sync();
  assert.equal(client.listStatus(), "1 suggestion shown.");
  assert.equal(retry.isHidden, true);
  client.fail({ code: "denied" });
  assert.match(client.listStatus(), /cannot see its suggestions/);
  assert.equal(client.rows().length, 0);
});

test("shows nothing to visitors and forgets everything at sign-out", async () => {
  const { t, postId } = await setup();
  await suggest(t, "mine", 10);
  const visitor = await open(t, null);
  assert.equal(visitor.section().isHidden, true);
  assert.equal(visitor.rows().length, 0);
  assert.ok(!visitor.liveNames().includes("suggestionBrowser:mySuggestions"));
  visitor.fill("https://example.com/new");
  await visitor.submit();
  assert.deepEqual(visitor.mutations, []);

  const client = await open(t, viewer);
  assert.equal(client.section().isHidden, false);
  client.byId(`thread-button-${postId}`).click();
  assert.equal(client.section().isHidden, true, "an open thread hides the form");
  client.setAuth("SignedOut");
  client.setAuth("SignedIn");

  const next = await open(t, viewer);
  next.fill("https://example.com/new", "A private note");
  let finish;
  next.respond = () => new Promise((resolve) => (finish = resolve));
  await next.submit();
  next.setAuth("SignedOut");
  assert.equal(next.section().isHidden, true);
  assert.equal(next.focusedId(), "feed-heading");
  assert.equal(next.rows().length, 0);
  assert.equal(next.byId("suggestion-url").value, "");
  assert.equal(next.byId("suggestion-note").value, "");
  assert.ok(!next.liveNames().includes("suggestionBrowser:mySuggestions"));
  finish({ state: "created" });
  await settle();
  assert.equal(next.outcome(), "");

  next.setAuth("SignedIn");
  await next.sync();
  assert.equal(next.rows().length, 1);
  assert.equal(next.byId("suggestion-submit").attributes["aria-disabled"], undefined);
  next.handle.destroy();
  assert.deepEqual(next.liveNames(), []);
});

test("ships the form in the app and styles its fields", async () => {
  const app = await readFile(new URL("../src/Rescript/App.res", import.meta.url), "utf8");
  assert.match(app, /~suggestionSource=Some\(source\.suggestions\)/);
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.match(css, /\.source-suggestions input/);
});
