import assert from "node:assert/strict";
import test from "node:test";
import { getFunctionName } from "convex/server";
import { getCounters } from "./doubles/registry.mjs";

class FakeElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.listeners = new Map();
  }

  set textContent(value) {
    this.ownText = value;
    this.children = [];
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === "id" && this.ownerDocument !== null) {
      this.ownerDocument._register(value, this);
    }
  }

  get id() {
    return this.attributes.id;
  }

  focus() {
    if (this.ownerDocument !== null) {
      this.ownerDocument.activeElement = this;
    }
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(name, listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  click() {
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ type: "click" });
    }
  }
}

const findAll = (element, predicate, matches = []) => {
  if (predicate(element)) matches.push(element);
  for (const child of element.children) {
    findAll(child, predicate, matches);
  }
  return matches;
};

const findByText = (root, text) =>
  findAll(root, (element) => element.textContent === text)[0] ?? null;

const countText = (root, text) => root.textContent.split(text).length - 1;

const article = (id, title, domain = "example.com") => ({
  articlePublicId: id.padStart(16, "0"),
  title,
  domain,
  sourceUrl: `https://${domain}/${id}`,
  sourceName: "Synthetic Source",
  excerpt: `A bounded excerpt for ${title}.`,
  publishedAt: 1_730_000_000_000,
});

const feedItem = (id, title, overrides = {}) => ({
  postId: `post-${id}`,
  label: "Editor-curated",
  kind: "editor_curated",
  article: article(id, title, overrides.domain),
  createdAt: 100 + Number(id),
  ...overrides,
});

const page = (items, nextCursor = null) => ({ items, nextCursor });

const createServer = () => {
  const feedSubscribers = new Map();
  const librarySubscribers = new Map();
  const statusSubscribers = new Set();
  let closeCount = 0;

  const addSubscriber = (subscribers, cursor, onPage, onError) => {
    const key = cursor ?? "first";
    const entry = { onPage, onError };
    const entries = subscribers.get(key) ?? [];
    entries.push(entry);
    subscribers.set(key, entries);
    return () => {
      const current = subscribers.get(key) ?? [];
      subscribers.set(
        key,
        current.filter((candidate) => candidate !== entry),
      );
    };
  };

  const publish = (subscribers, cursor, result) => {
    const key = cursor ?? "first";
    for (const subscriber of subscribers.get(key) ?? []) {
      subscriber.onPage(result);
    }
  };

  const publishError = (subscribers, cursor, code) => {
    const key = cursor ?? "first";
    for (const subscriber of subscribers.get(key) ?? []) {
      subscriber.onError(code);
    }
  };

  return {
    feedSubscribers,
    librarySubscribers,
    statusSubscribers,
    get closeCount() {
      return closeCount;
    },
    source() {
      return {
        subscribeFeed: (cursor, onPage, onError) =>
          addSubscriber(feedSubscribers, cursor, onPage, onError),
        subscribeLibrary: (cursor, onPage, onError) =>
          addSubscriber(librarySubscribers, cursor, onPage, onError),
        subscribeStatus: (onStatus) => {
          statusSubscribers.add(onStatus);
          onStatus("connected");
          return () => statusSubscribers.delete(onStatus);
        },
        close: () => {
          closeCount += 1;
        },
      };
    },
    publishFeed: (cursor, result) => publish(feedSubscribers, cursor, result),
    publishLibrary: (cursor, result) => publish(librarySubscribers, cursor, result),
    publishFeedError: (cursor, code) => publishError(feedSubscribers, cursor, code),
    publishLibraryError: (cursor, code) =>
      publishError(librarySubscribers, cursor, code),
    setStatus: (status) => {
      for (const subscriber of statusSubscribers) subscriber(status);
    },
  };
};

const installDom = () => {
  const previousDocument = globalThis.document;
  const elements = new Map();
  const fakeDocument = {
    activeElement: undefined,
    createElement: (tagName) => new FakeElement(tagName, fakeDocument),
    getElementById: (id) => elements.get(id) ?? null,
    _register: (id, element) => elements.set(id, element),
  };
  globalThis.document = fakeDocument;
  return () => {
    globalThis.document = previousDocument;
  };
};

const mount = async (source) => {
  const ui = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
  const root = new FakeElement("main");
  const handle = ui.mountReadingRoom(root, source);
  return { root, handle };
};

test("renders the live Feed and Library with public fields, plain text, and accessible semantics", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    server.publishFeed(
      undefined,
      page([
        feedItem("1", "A small-web note"),
        feedItem("2", "Another careful note"),
      ]),
    );
    server.publishLibrary(
      undefined,
      page([article("1", "A small-web note"), article("2", "Another careful note")]),
    );

    const feedList = findAll(root, (element) => element.tagName === "ol")[0];
    const libraryList = findAll(root, (element) => element.tagName === "ul")[0];
    assert.ok(feedList);
    assert.ok(libraryList);
    assert.match(root.textContent, /A small-web note/);
    assert.match(root.textContent, /Editor-curated/);
    assert.match(root.textContent, /example\.com/);
    assert.match(root.textContent, /0000000000000001/);
    assert.match(root.textContent, /Published: 1730000000000/);
    assert.equal(countText(feedList, "A small-web note"), 2);
    assert.equal(countText(libraryList, "A small-web note"), 2);
    assert.doesNotMatch(root.textContent, /subject:|postId|articleId|canonicalUrl/);

    assert.equal(feedList.attributes["aria-label"], "Chronological feed");
    assert.equal(libraryList.attributes["aria-label"], "Curated article library");

    const links = findAll(root, (element) => element.tagName === "a");
    assert.ok(links.length >= 4);
    assert.ok(links.every((link) => link.attributes.href.startsWith("https://")));
    assert.ok(links.every((link) => link.textContent.length > 0));

    const focusedBefore = findAll(root, (element) => element.id === "post-link-post-1")[0];
    assert.ok(focusedBefore);
    globalThis.document.activeElement = focusedBefore;
    server.publishFeed(
      undefined,
      page([
        feedItem("1", "A small-web note"),
        feedItem("2", "Another careful note"),
      ]),
    );
    const focusedAfter = globalThis.document.activeElement;
    assert.notEqual(focusedAfter, focusedBefore);
    assert.equal(focusedAfter.id, "post-link-post-1");

    server.publishFeed(undefined, page([feedItem("6", "<em>plain text</em>")]));
    assert.equal(findAll(root, (element) => element.tagName === "em").length, 0);
    assert.match(root.textContent, /<em>plain text<\/em>/);

    const buttons = findAll(root, (element) => element.tagName === "button");
    assert.ok(buttons.every((button) => button.attributes.type === "button"));
    assert.ok(buttons.every((button) => button.attributes.tabindex === undefined));
    assert.ok(
      buttons.every((button) => button.textContent.trim().length > 0),
      "every button needs an accessible name",
    );

    const statuses = findAll(root, (element) => element.attributes.role === "status");
    assert.ok(statuses.length >= 3);
    assert.ok(statuses.every((status) => status.attributes["aria-live"] === "polite"));
    assert.equal(
      findAll(root, (element) => element.attributes.style).length,
      0,
      "the reading surface must not inject motion or arbitrary styling",
    );

    handle.destroy();
    assert.equal(server.closeCount, 1);
  } finally {
    restore();
  }
});

test("distinguishes loading and calm empty states from failures", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root } = await mount(server.source());
    assert.match(root.textContent, /Loading the feed/);
    assert.match(root.textContent, /Loading the shelf/);
    assert.doesNotMatch(root.textContent, /Feed unavailable|Library unavailable/);

    server.publishFeed(undefined, page([]));
    server.publishLibrary(undefined, page([]));
    assert.match(root.textContent, /No posts yet/);
    assert.match(root.textContent, /shelf is empty/);
    const alerts = findAll(root, (element) => element.attributes.role === "alert");
    assert.ok(alerts.every((alert) => alert.attributes.hidden === ""));
    assert.equal(findByText(root, "Retry loading").attributes.hidden, "");
  } finally {
    restore();
  }
});

test("paginates by opaque cursor, dedupes overlapping frames, and keeps new posts above loaded content", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    server.publishFeed(
      undefined,
      page([feedItem("1", "First"), feedItem("2", "Second")], "cursor-1"),
    );
    server.publishLibrary(undefined, page([article("1", "First")]));

    const loadMore = findByText(root, "Load more posts");
    assert.ok(loadMore);
    assert.equal(loadMore.attributes.hidden, undefined);
    loadMore.click();
    assert.ok(server.feedSubscribers.has("cursor-1"));

    server.publishFeed(
      "cursor-1",
      page([feedItem("2", "Second"), feedItem("3", "Third")]),
    );
    const staleBoundaryFrame = server.feedSubscribers.get("cursor-1")[0];
    assert.ok(staleBoundaryFrame);
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-1", "post-2", "post-3"],
    );

    server.publishFeed(
      undefined,
      page([feedItem("4", "Newest"), feedItem("1", "First"), feedItem("2", "Second")], "cursor-2"),
    );
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-4", "post-1", "post-2", "post-3"],
      "the overlapping boundary item is rendered once per unique post",
    );

    server.publishFeed("cursor-2", page([feedItem("3", "Third")]));
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-4", "post-1", "post-2", "post-3"],
      "the replaced cursor chain converges without stale or duplicate pages",
    );
    staleBoundaryFrame.onPage(page([feedItem("99", "Stale post")]));
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-4", "post-1", "post-2", "post-3"],
      "a frame from a replaced cursor is ignored",
    );

    server.publishFeed(undefined, page([feedItem("4", "Newest"), feedItem("2", "Second")], "cursor-2"));
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-4", "post-2", "post-3"],
      "a deleted post does not come back from a stale local cache",
    );

    server.publishLibrary(undefined, page([]));
    assert.deepEqual(handle.getLibraryItems(), []);
    assert.equal(handle.getFeedItems().length, 3);
  } finally {
    restore();
  }
});

test("shows fixed readable errors, retries manually, and does not expose internal codes", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    server.publishFeedError(undefined, "query_error");
    assert.match(root.textContent, /Feed unavailable/);
    assert.match(root.textContent, /could not be loaded/);
    assert.doesNotMatch(root.textContent, /cursor_invalid|query_error|stack|post-/);

    const retry = findByText(root, "Retry loading");
    assert.ok(retry);
    assert.equal(retry.attributes.hidden, undefined);
    retry.click();
    server.publishFeed(undefined, page([feedItem("5", "Recovered")]));
    assert.deepEqual(
      handle.getFeedItems().map((item) => item.postId),
      ["post-5"],
    );
    assert.doesNotMatch(root.textContent, /Feed unavailable/);
  } finally {
    restore();
  }
});

test("marks reconnecting state stale and converges two independent observers without resurrection", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const first = await mount(server.source());
    const second = await mount(server.source());
    server.publishFeed(undefined, page([feedItem("1", "Shared")]));
    server.publishLibrary(undefined, page([article("1", "Shared")]));

    assert.equal(first.handle.getFeedItems().length, 1);
    assert.equal(second.handle.getFeedItems().length, 1);

    server.setStatus("reconnecting");
    assert.equal(first.root.attributes["data-stale"], "true");
    assert.equal(second.root.attributes["data-stale"], "true");
    assert.match(first.root.textContent, /Reconnecting/);

    server.publishFeed(undefined, page([feedItem("2", "New"), feedItem("1", "Shared")]));
    assert.deepEqual(
      first.handle.getFeedItems().map((item) => item.postId),
      ["post-2", "post-1"],
    );
    assert.deepEqual(
      second.handle.getFeedItems().map((item) => item.postId),
      ["post-2", "post-1"],
    );

    server.setStatus("connected");
    server.publishFeed(undefined, page([feedItem("2", "New")]));
    assert.deepEqual(
      first.handle.getFeedItems().map((item) => item.postId),
      ["post-2"],
    );
    assert.deepEqual(
      second.handle.getFeedItems().map((item) => item.postId),
      ["post-2"],
    );
    assert.equal(first.root.attributes["data-stale"], undefined);
    assert.equal(second.root.attributes["data-stale"], undefined);
  } finally {
    restore();
  }
});

test("adapts the installed Convex live client without network access or undefined cursor arguments", async () => {
  const sourceModule = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const calls = [];
  const fakeClient = {
    onUpdate: (reference, args, onPage, onError) => {
      calls.push({ kind: "update", name: getFunctionName(reference), args, onError });
      return () => {};
    },
    subscribeToConnectionState: (onStatus) => {
      calls.push({ kind: "status" });
      onStatus({ isWebSocketConnected: true, hasEverConnected: true });
      return () => {};
    },
    close: async () => {},
  };
  const source = sourceModule.makeConvexReadingRoomSource(fakeClient);
  let mappedError = null;
  source.subscribeFeed(undefined, () => {}, (code) => {
    mappedError = code;
  });
  source.subscribeFeed("opaque-cursor", () => {}, () => {});
  source.subscribeLibrary(undefined, () => {}, () => {});
  source.subscribeLibrary("opaque-cursor", () => {}, () => {});
  source.subscribeStatus(() => {});

  assert.deepEqual(
    calls.filter((call) => call.kind === "update").map((call) => [call.name, call.args]),
    [
      ["publicFeed:publicFeed", {}],
      ["publicFeed:publicFeed", { cursor: "opaque-cursor" }],
      ["publicFeed:publicLibrary", {}],
      ["publicFeed:publicLibrary", { cursor: "opaque-cursor" }],
    ],
  );
  calls[0].onError({ data: { code: "cursor_invalid" } });
  assert.equal(mappedError, "cursor_invalid");
  assert.equal(calls.some((call) => call.kind === "status"), true);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});
