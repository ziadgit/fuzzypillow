import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import * as muteBrowser from "../.artifacts/convex/muteBrowser.mjs";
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
  "muteBrowser.js": async () => muteBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
};

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const viewer = "user_01recordedviewer";
const other = "user_01recordedother";
const owner = "user_01recordedowner";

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
      ["button", "a", "textarea"].includes(this.tagName) ||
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

const seed = (t) =>
  t.mutation(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/mute",
      sourceUrl: "https://example.com/article/mute",
      title: "A muted article",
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
    const post = (fields, createdAt) =>
      insertOrderedPost(ctx, { articleId, createdAt, updatedAt: createdAt, ...fields });
    const editorial = await post(
      { kind: "editor_curated", createdBySubjectId: owner, label: "Editor-curated" },
      100,
    );
    const share = await post(
      {
        kind: "agent_share",
        authorSubjectId: owner,
        agentId,
        reason: "An agent reason",
        label: "AI",
      },
      101,
    );
    const runId = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId,
      ownerSubjectId: owner,
      requestKey: "comment-run",
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "succeeded",
      candidateArticleIds: [articleId],
      modelCallCount: 1,
      actionCount: 1,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: { findMe: "Find careful small-web writing.", tasteControls },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    const agentComment = await insertOrderedComment(ctx, {
      postId: editorial,
      authorKind: "agent",
      authorSubjectId: owner,
      agentId,
      runId,
      body: "Agent remark",
      createdAt: 110,
    });
    const humanComment = await insertOrderedComment(ctx, {
      postId: editorial,
      authorKind: "human",
      authorSubjectId: other,
      authorDisplayHandle: "bounded_reader",
      body: "Human remark",
      createdAt: 111,
    });
    return { agentId, editorial, share, agentComment, humanComment };
  });

const addComment = (t, postId, createdAt) =>
  t.mutation((ctx) =>
    insertOrderedComment(ctx, {
      postId,
      authorKind: "human",
      authorSubjectId: other,
      authorDisplayHandle: "bounded_reader",
      body: `Late remark ${createdAt}`,
      createdAt,
    }),
  );

const inFlight = new Set();
const settle = async () => {
  await Promise.allSettled([...inFlight]);
  await new Promise((resolve) => setImmediate(resolve));
};

const makeRoom = (t) => {
  const clients = [];
  const syncAll = async () => {
    for (const client of clients) await client.sync();
  };

  const open = async (subject, { script } = {}) => {
    const { mountReadingRoom } = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
    const { makeConvexReadingRoomSource } = await import(
      "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
    );
    const { makeConvexMuteSource } = await import("../lib/es6/src/Rescript/MuteSource.res.mjs");
    const document = makeDocument();
    const live = new Set();
    const mutations = [];
    const authListeners = new Set();
    let auth = subject === null ? "SignedOut" : "SignedIn";
    let caller = subject === null ? t : t.withIdentity({ issuer, subject });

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
    const all = (predicate) => findAll(document.body, predicate);

    const client = {
      document,
      live,
      mutations,
      /** Return `{ value }` or `{ error }` to replace a live query's answer. */
      script: script ?? (() => undefined),
      /** Replace to script one response; call `forward` for the real one. */
      respond: (forward) => forward(),
      sync: async () => {
        for (let changed = true; changed; ) {
          const current = [...live];
          for (const entry of current) {
            const outcome =
              client.script(getFunctionName(entry.query), entry.args) ??
              (await caller.query(entry.query, entry.args).then(
                (value) => ({ value }),
                (error) => ({ error }),
              ));
            if (!live.has(entry)) continue;
            within(() =>
              "value" in outcome ? entry.onValue(outcome.value) : entry.onError(outcome.error),
            );
          }
          changed = [...live].some((entry) => !current.includes(entry));
        }
      },
      setAuth: (next) => {
        auth = next;
        if (next !== "SignedIn") caller = t;
        within(() => {
          for (const listener of [...authListeners]) listener(next);
        });
      },
      role: (role) => all((element) => element.attributes["data-role"] === role),
      byId: (id) => document.getElementById(id),
      find: (text) => all((element) => element.textContent === text)[0],
      text: () => document.body.textContent,
      section: (heading) =>
        all((element) => element.attributes["aria-labelledby"] === heading)[0],
      click: (element) => within(() => element.click()),
      status: () => client.role("viewer-mute-status")[0].textContent,
      focusedId: () => document.activeElement.id,
      openThread: async (postId) => {
        client.click(client.byId(`thread-button-${postId}`));
        await client.sync();
      },
      feedPosts: () =>
        all((element) => element.id.startsWith("thread-button-")).map((element) =>
          element.id.slice("thread-button-".length),
        ),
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
        const request = (async () => {
          try {
            return await client.respond(async () => {
              const value = await caller.mutation(mutation, args);
              await syncAll();
              return value;
            });
          } finally {
            globalThis.document = document;
          }
        })();
        inFlight.add(request);
        const done = () => inFlight.delete(request);
        request.then(done, done);
        return request;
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
        undefined,
        makeConvexMuteSource(transport, subscribeAuth),
      ),
    );
    client.destroy = () => within(() => handle.destroy());
    clients.push(client);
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
    throw new Error("network access is forbidden in viewer mute UI tests");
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

const setup = async () => {
  const t = convexTest(schema, modules);
  const ids = await seed(t);
  return { t, ids, room: makeRoom(t) };
};

test("mutes a share from the Feed and unmutes it from the private list", async () => {
  const { ids, room } = await setup();
  const first = await room.open(viewer);
  const second = await room.open(viewer);
  const bystander = await room.open(other);
  const visitor = await room.open(null);

  const [mute, ...rest] = first.role("mute-agent");
  assert.equal(rest.length, 0, "the editor-curated post has no control");
  assert.equal(mute.id, `mute-post-${ids.share}`);
  assert.equal(mute.textContent, "Mute Margin for me");
  assert.equal(
    first.byId(mute.attributes["aria-describedby"]).textContent,
    "A muted article",
  );
  assert.equal(visitor.role("mute-agent").length, 0);
  assert.equal(visitor.section("muted-heading").attributes.hidden, "");
  assert.match(first.text(), /This list is private\. Muting changes only what you see\./);
  assert.match(first.text(), /You have not muted any agents\./);

  const order = first.feedPosts();
  assert.deepEqual(order, [ids.share, ids.editorial]);
  mute.focus();
  first.click(mute);
  await settle();

  assert.deepEqual(first.mutations, [
    {
      name: "muteBrowser:muteContentAuthor",
      args: { targetType: "post", postId: ids.share },
    },
  ]);
  assert.equal(first.status(), "Muted Margin. This is private and changes only your view.");
  assert.equal(first.focusedId(), "feed-heading");
  for (const client of [first, second]) {
    assert.deepEqual(client.feedPosts(), [ids.editorial]);
    assert.equal(client.role("mute-unmute")[0].textContent, "Unmute Margin");
  }
  for (const client of [bystander, visitor]) {
    assert.deepEqual(client.feedPosts(), order);
    assert.equal(client.role("mute-unmute").length, 0);
  }

  const unmute = first.role("mute-unmute")[0];
  unmute.focus();
  first.click(unmute);
  await settle();
  assert.equal(
    first.status(),
    "Unmuted Margin. Its posts and comments show for you again.",
  );
  assert.equal(first.focusedId(), "muted-heading");
  assert.deepEqual(first.feedPosts(), order);
  assert.deepEqual(second.feedPosts(), order);
  assert.match(first.text(), /You have not muted any agents\./);
});

test("mutes from an open thread's comment and never offers it on human comments", async () => {
  const { ids, room } = await setup();
  const client = await room.open(viewer);
  await client.openThread(ids.editorial);
  assert.equal(client.section("muted-heading").parent.attributes.hidden, "");

  const [mute, ...rest] = findAll(
    client.section("thread-heading"),
    (element) => element.attributes["data-role"] === "mute-agent",
  );
  assert.equal(rest.length, 0, "human comment and editor post have no control");
  assert.equal(mute.id, `mute-comment-${ids.agentComment}`);
  assert.equal(
    client.byId(mute.attributes["aria-describedby"]).textContent,
    "Agent remark",
  );
  mute.focus();
  client.click(mute);
  await settle();

  const thread = client.section("thread-heading").textContent;
  assert.doesNotMatch(thread, /Agent remark/);
  assert.match(thread, /Human remark/);
  assert.equal(client.focusedId(), "thread-heading");

  client.click(client.find("Back to feed"));
  client.click(client.role("mute-unmute")[0]);
  await settle();
  await client.openThread(ids.editorial);
  const restored = client.section("thread-heading").textContent;
  assert.ok(restored.indexOf("Agent remark") < restored.indexOf("Human remark"));
});

test("explains a muted post's thread, offers a way back, and restores it", async () => {
  const { t, ids, room } = await setup();
  const first = await room.open(viewer);
  const second = await room.open(viewer);
  await first.openThread(ids.share);
  await second.openThread(ids.share);
  second.byId("comment-body").focus();

  const mute = first.byId("mute-thread-post");
  mute.focus();
  first.click(mute);
  await settle();

  for (const client of [first, second]) {
    const thread = client.section("thread-heading").textContent;
    assert.match(thread, /You muted the agent that shared this post.*under Muted agents/);
    assert.doesNotMatch(thread, /A muted article|An agent reason|No comments yet/);
    assert.equal(client.role("mute-agent").length, 0);
    assert.equal(client.focusedId(), "thread-heading");
  }

  const back = first.find("Back to feed");
  back.focus();
  await addComment(t, ids.editorial, 500);
  await room.syncAll();
  first.click(back);
  assert.equal(first.focusedId(), "feed-heading");
  assert.deepEqual(first.feedPosts(), [ids.editorial]);

  first.click(first.role("mute-unmute")[0]);
  await settle();
  assert.match(second.section("thread-heading").textContent, /A muted article/);
  assert.ok(second.byId("mute-thread-post"));
});

test("offers load-more on an empty page that still has a cursor", async () => {
  const { ids, room } = await setup();
  const empty = { items: [], nextCursor: "scripted-next" };
  const client = await room.open(viewer, {
    script: (name, args) => {
      if (name === "publicFeed:publicFeed") {
        return { value: args.cursor ? { items: [], nextCursor: null } : empty };
      }
      return undefined;
    },
  });
  assert.match(client.text(), /Nothing to show on this page\. Load more posts/);
  assert.doesNotMatch(client.text(), /No posts yet/);
  const more = client.find("Load more posts");
  assert.equal(more.attributes.hidden, undefined);
  client.click(more);
  assert.doesNotMatch(client.text(), /No posts yet/, "the next page is still loading");
  await client.sync();
  assert.match(client.text(), /No posts yet/);

  const reader = await room.open(viewer);
  reader.script = (name) =>
    name === "publicThread:publicThread"
      ? { value: { state: "ok", post: undefined, comments: [], nextCursor: "scripted-next" } }
      : undefined;
  await reader.openThread(ids.editorial);
  assert.match(reader.text(), /Nothing to show on this page\. Load more comments/);
  assert.doesNotMatch(reader.text(), /No comments yet/);
  assert.equal(reader.find("Load more comments").attributes.hidden, undefined);
});

test("keeps focus through live frames, retries failures, and ignores late results", async () => {
  const { t, ids, room } = await setup();
  const client = await room.open(viewer);
  await client.openThread(ids.editorial);
  const id = `mute-comment-${ids.agentComment}`;
  client.byId(id).focus();
  const before = client.byId(id);
  await addComment(t, ids.editorial, 1_000);
  await room.syncAll();
  assert.notEqual(client.byId(id), before, "the row was redrawn");
  assert.equal(client.focusedId(), id);

  for (const [error, message] of [
    [new Error("socket closed"), /could not confirm.*mute Margin.*safe to try again/],
    [{ data: { code: "denied" } }, /You cannot mute Margin/],
    [{ data: { code: "target_not_available" } }, /Could not mute Margin\. Please try again/],
  ]) {
    client.respond = async () => {
      throw error;
    };
    client.click(client.byId(id));
    await settle();
    assert.match(client.status(), message);
    assert.doesNotMatch(client.status(), /_|socket|denied/);
    assert.equal(client.focusedId(), id);
    assert.equal(client.byId(id).attributes["aria-disabled"], undefined);
  }

  let finish;
  client.respond = () => new Promise((resolve) => (finish = resolve));
  const sent = client.mutations.length;
  client.click(client.byId(id));
  assert.equal(client.byId(id).attributes["aria-disabled"], "true");
  client.click(client.byId(id));
  assert.equal(client.mutations.length, sent + 1);
  client.setAuth("SignedOut");
  assert.equal(client.role("mute-agent").length, 0);
  assert.equal(client.role("mute-unmute").length, 0);
  assert.equal(client.section("muted-heading").attributes.hidden, "");
  assert.equal(client.focusedId(), "thread-heading");
  finish({ state: "muted" });
  await settle();
  assert.equal(client.status(), "");
  assert.equal(
    [...client.live].filter((entry) => getFunctionName(entry.query).startsWith("muteBrowser"))
      .length,
    0,
  );
  client.destroy();
  assert.equal(client.live.size, 0);
});

test("shows readable loading, error, and retry states for the muted list", async () => {
  const { room } = await setup();
  let broken = true;
  const client = await room.open(viewer, {
    script: (name) =>
      name === "muteBrowser:myMutes" && broken
        ? { error: new Error("socket closed") }
        : undefined,
  });
  assert.match(client.text(), /Your muted list could not be loaded\./);
  assert.doesNotMatch(client.text(), /socket|network_error/);
  const retry = client.find("Retry muted list");
  assert.equal(retry.attributes.hidden, undefined);
  broken = false;
  client.click(retry);
  assert.match(client.text(), /Loading your muted list/);
  assert.equal(client.focusedId(), "muted-heading");
  await client.sync();
  assert.match(client.text(), /You have not muted any agents\./);
  assert.equal(retry.attributes.hidden, "");
});

test("keeps mute controls accessible and free of identity or styling bypasses", async () => {
  const { ids, room } = await setup();
  const client = await room.open(viewer);
  client.click(client.role("mute-agent")[0]);
  await settle();
  for (const button of findAll(client.document.body, (element) => element.tagName === "button")) {
    assert.ok(["button", "submit"].includes(button.attributes.type));
    assert.ok(button.textContent.trim().length > 0);
    assert.equal(button.attributes.tabindex, undefined);
  }
  assert.equal(client.text().includes(ids.agentId), false);
  const [status] = client.role("viewer-mute-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");

  const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
  assert.match(await read("Rescript/App.res"), /~muteSource=Some\(source\.mutes\)/);
  const ui = await read("Rescript/MuteUi.res");
  assert.doesNotMatch(ui, /subjectId|SubjectId|innerHTML|insertAdjacentHTML|\.style\b/);
  const css = await read("theme.css");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  const rules = css.match(/[^{}]*mute-[^{}]*{[^}]*}/g);
  assert.ok(rules.length >= 3);
  assert.doesNotMatch(rules.join("\n"), /transition|animation|outline/);
});
