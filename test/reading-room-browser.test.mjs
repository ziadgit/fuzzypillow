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
    this.value = "";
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
    // A browser moves focus off a control that becomes disabled.
    if (name === "disabled" && this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
    if (name === "id" && this.ownerDocument !== null) {
      this.ownerDocument._register(value, this);
    }
  }

  get id() {
    return this.attributes.id;
  }

  focus() {
    if (this.ownerDocument !== null && this.attributes.disabled === undefined) {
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

  submit() {
    for (const listener of this.listeners.get("submit") ?? []) {
      listener({
        type: "submit",
        preventDefault() {},
      });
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

const humanComment = (id, body, createdAt = 100) => ({
  commentId: `comment-${id}`,
  authorKind: "human",
  authorDisplayName: "reader_one",
  body,
  createdAt,
  deleted: false,
});

const agentComment = (id, body, createdAt = 101) => ({
  commentId: `comment-${id}`,
  authorKind: "agent",
  authorDisplayName: "Margin",
  aiLabel: "AI",
  body,
  createdAt,
  deleted: false,
});

const tombstone = (id, createdAt = 100) => ({
  commentId: `comment-${id}`,
  createdAt,
  deleted: true,
});

const page = (items, nextCursor = null) => ({ items, nextCursor });

const createServer = () => {
  const feedSubscribers = new Map();
  const librarySubscribers = new Map();
  const threadSubscribers = new Map();
  const statusSubscribers = new Set();
  const authSubscribers = new Set();
  const commentRequests = [];
  let authStatus = "SignedOut";
  let commentResults = [{ ok: true, commentId: "comments|1" }];
  let closeCount = 0;

  const addSubscriber = (
    subscribers,
    cursor,
    onPage,
    onError,
    onPost = () => {},
  ) => {
    const key = cursor ?? "first";
    const entry = { onPage, onError, onPost };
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

  const threadKey = (postId, cursor) => `${postId}:${cursor ?? "first"}`;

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

  const publishThread = (
    postId,
    cursor,
    result,
    post = feedItem("1", "A threaded note"),
  ) => {
    const key = threadKey(postId, cursor);
    for (const subscriber of threadSubscribers.get(key) ?? []) {
      subscriber.onPost(post);
      subscriber.onPage(result);
    }
  };

  const publishThreadError = (postId, cursor, code) => {
    const key = threadKey(postId, cursor);
    for (const subscriber of threadSubscribers.get(key) ?? []) {
      subscriber.onError(code);
    }
  };

  return {
    feedSubscribers,
    librarySubscribers,
    threadSubscribers,
    statusSubscribers,
    authSubscribers,
    commentRequests,
    get closeCount() {
      return closeCount;
    },
    source() {
      return {
        subscribeFeed: (cursor, onPage, onError) =>
          addSubscriber(feedSubscribers, cursor, onPage, onError),
        subscribeLibrary: (cursor, onPage, onError) =>
          addSubscriber(librarySubscribers, cursor, onPage, onError),
        subscribeThread: (postId, cursor, onPost, onPage, onError) =>
          addSubscriber(
            threadSubscribers,
            threadKey(postId, cursor),
            onPage,
            onError,
            onPost,
          ),
        subscribePublishedTheme: () => () => {},
        submitComment: async (postId, body, requestKey) => {
          commentRequests.push({ postId, body, requestKey });
          return commentResults.shift() ?? { ok: false, code: "network_error" };
        },
        subscribeStatus: (onStatus) => {
          statusSubscribers.add(onStatus);
          onStatus("connected");
          return () => statusSubscribers.delete(onStatus);
        },
        subscribeAuth: (onStatus) => {
          authSubscribers.add(onStatus);
          onStatus(authStatus);
          return () => authSubscribers.delete(onStatus);
        },
        initializeAuth: async () => {},
        signIn: async () => {
          authStatus = "Working";
          for (const subscriber of authSubscribers) subscriber(authStatus);
        },
        signOut: () => {
          authStatus = "SignedOut";
          for (const subscriber of authSubscribers) subscriber(authStatus);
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
    publishThread,
    publishThreadError,
    setAuthStatus: (status) => {
      authStatus = status;
      for (const subscriber of authSubscribers) subscriber(status);
    },
    setCommentResults: (results) => {
      commentResults = [...results];
    },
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
    assert.doesNotMatch(root.textContent, /0000000000000001/);
    assert.match(root.textContent, /Published: 27 October 2024/);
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
    assert.ok(
      buttons.every((button) => ["button", "submit"].includes(button.attributes.type)),
    );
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

const withPublishedAt = (id, publishedAt) => {
  const { publishedAt: _, ...undated } = article(id, `Article ${id}`);
  return publishedAt === undefined ? undated : { ...undated, publishedAt };
};

const publishedDates = (element) =>
  findAll(element, ({ tagName }) => tagName === "time").map((time) => [
    time.attributes.datetime,
    time.textContent,
  ]);

const datedSurfaces = {
  Feed: (server, root, record) => {
    server.publishFeed(undefined, page([feedItem("1", "Dated", { article: record })]));
    return findAll(root, ({ tagName }) => tagName === "ol")[0];
  },
  Library: (server, root, record) => {
    server.publishLibrary(undefined, page([record]));
    return findAll(root, ({ tagName }) => tagName === "ul")[0];
  },
  Thread: (server, root, record) => {
    const post = feedItem("1", "Dated", { article: record });
    server.publishFeed(undefined, page([post]));
    findByText(root, "Open thread").click();
    server.publishThread("post-1", undefined, page([]), post);
    return findAll(
      root,
      ({ attributes }) => attributes["aria-labelledby"] === "thread-heading",
    )[0];
  },
};

const withDatedSurface = async (show, record, check) => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    check(show(server, root, record), server, root);
    handle.destroy();
  } finally {
    restore();
  }
};

for (const [name, show] of Object.entries(datedSurfaces)) {
  test(`${name}: shows a calendar date and keeps the article id out of the text`, async () => {
    const record = withPublishedAt("1", 1_783_926_000_000);
    await withDatedSurface(show, record, (surface) => {
      assert.deepEqual(publishedDates(surface), [["2026-07-13", "13 July 2026"]]);
      assert.match(surface.textContent, /Published: 13 July 2026/);
      assert.doesNotMatch(surface.textContent, /1783926000000|0000000000000001/);
      assert.equal(findAll(surface, ({ tagName }) => tagName === "code").length, 0);
      const shown = findAll(
        surface,
        ({ attributes }) => attributes["data-article-public-id"] === record.articlePublicId,
      );
      assert.equal(shown.length, 1);
    });
  });

  test(`${name}: shows nothing for an absent or unusable date`, async () => {
    for (const publishedAt of [
      undefined,
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      253_402_300_800_000,
      8_640_000_000_000_001,
    ]) {
      await withDatedSurface(show, withPublishedAt("1", publishedAt), (surface) => {
        assert.deepEqual(publishedDates(surface), [], String(publishedAt));
        assert.match(surface.textContent, /Article 1/);
        assert.doesNotMatch(surface.textContent, /Published|Invalid|NaN/);
      });
    }
  });

  test(`${name}: a day boundary reads the same in every time zone`, async () => {
    const midnight = Date.UTC(2026, 0, 1);
    const previousZone = process.env.TZ;
    try {
      const localDays = new Set();
      for (const zone of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
        process.env.TZ = zone;
        localDays.add(new Date(midnight).getDate());
        await withDatedSurface(show, withPublishedAt("1", midnight - 1), (surface) =>
          assert.deepEqual(publishedDates(surface), [["2025-12-31", "31 December 2025"]]),
        );
        await withDatedSurface(show, withPublishedAt("1", midnight), (surface) =>
          assert.deepEqual(publishedDates(surface), [["2026-01-01", "1 January 2026"]]),
        );
      }
      assert.equal(localDays.size, 2, "the zones must disagree about the local day");
    } finally {
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });
}

test("a changed date updates the keyed Library row and keeps focus on its link", async () => {
  await withDatedSurface(
    datedSurfaces.Library,
    withPublishedAt("1", Date.UTC(2026, 0, 1)),
    (library, server) => {
      const linkId = "article-link-0000000000000001";
      globalThis.document.getElementById(linkId).focus();
      server.publishLibrary(undefined, page([withPublishedAt("1", Date.UTC(2026, 1, 2))]));
      assert.deepEqual(publishedDates(library), [["2026-02-02", "2 February 2026"]]);
      assert.equal(library.children.length, 1);
      assert.equal(globalThis.document.activeElement.id, linkId);
      assert.equal(
        globalThis.document.activeElement,
        findAll(library, ({ tagName }) => tagName === "a")[0],
      );
    },
  );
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

test("opens with the name, a plain description, and a labelled connection status, with the Feed first below", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    const header = findAll(root, ({ tagName }) => tagName === "header")[0];
    assert.equal(root.children[0], header);
    const [title, tagline, connection] = header.children;
    assert.equal(title.tagName, "h1");
    assert.equal(title.textContent, "fuzzypillow");
    assert.equal(
      tagline.textContent,
      "A slow reading room for the small web. Read the links below, and comment when you have something to add.",
    );
    assert.equal(connection.attributes.role, "status");
    assert.equal(root.children[1].attributes["aria-labelledby"], "feed-heading");

    assert.equal(connection.textContent, "Connection: Live. New posts appear here as they arrive.");
    server.setStatus("connecting");
    assert.equal(connection.textContent, "Connection: Connecting…");
    server.setStatus("connected");
    assert.equal(connection.textContent, "Connection: Live. New posts appear here as they arrive.");
    server.setStatus("reconnecting");
    assert.equal(connection.textContent, "Connection: Reconnecting. Updates will resume automatically.");
    server.setStatus("offline");
    assert.equal(connection.textContent, "Connection: Offline. Reconnect to refresh this view.");
    handle.destroy();
  } finally {
    restore();
  }
});

test("empty and failed states read as sentences that say what to do next", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    server.publishFeed(undefined, page([]));
    server.publishLibrary(undefined, page([]));
    assert.match(root.textContent, /No posts yet\. Check back later; new posts appear here as they arrive\./);
    assert.match(root.textContent, /The shelf is empty for now\. Articles appear here once an administrator adds them\./);

    server.publishLibraryError(undefined, "query_error");
    assert.match(root.textContent, /The shelf could not be loaded\. Select Retry loading below to try again\./);
    assert.doesNotMatch(root.textContent, /Library unavailable|query_error/);
    handle.destroy();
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

test("lists Feed entries as titled rows with a badge, a source line, and a plain reason, with no ordinal text", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root, handle } = await mount(server.source());
    const agentPost = (id, title) =>
      feedItem(id, title, {
        kind: "agent_share",
        label: "AI",
        agentDisplayName: "Margin",
        reason: `A plain reason for ${title}.`,
      });
    server.publishFeed(undefined, page([agentPost("1", "Titled note"), feedItem("2", "Second note")], "cursor-1"));

    const feedList = findAll(root, ({ tagName, attributes }) => tagName === "ol" && attributes["aria-label"] === "Chronological feed")[0];
    const rows = feedList.children;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.tagName === "li"));
    assert.doesNotMatch(feedList.textContent, /(^|\s)\d+\.\s/, "no ordinal number is shown");

    const [entry] = rows;
    const parts = entry.children[0].children;
    const tags = parts.map((part) => part.tagName);
    const texts = parts.map((part) => part.textContent);
    const badge = parts.find((part) => part.tagName === "span");
    assert.equal(badge.textContent, "AI");
    assert.equal(parts.filter((part) => part.tagName === "li").length, 0);
    const title = tags.indexOf("h3");
    const source = tags.indexOf("p");
    const reason = texts.indexOf("A plain reason for Titled note.");
    assert.ok(title >= 0 && source > title && reason > source, "title, source, reason follow in order");
    assert.equal(parts[reason].children.length, 0, "the reason is plain text");
    assert.equal(texts[title], "Titled note");
    assert.match(texts[source], /^Source: Synthetic Source · example\.com$/);

    const loadMore = findByText(root, "Load more posts");
    assert.ok(loadMore);
    loadMore.click();
    server.publishFeed("cursor-1", page([feedItem("3", "Third note")]));
    assert.equal(feedList.children.length, 3, "Load more appends a row to the list");
    assert.equal(feedList.children[2].children[0].children.find((part) => part.tagName === "h3").textContent, "Third note");
    handle.destroy();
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
    assert.match(
      root.textContent,
      /The feed could not be loaded\. Select Retry loading below to try again\./,
    );
    assert.doesNotMatch(root.textContent, /Feed unavailable/);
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

test("opens a live oldest-first thread and replaces deleted comments with bare tombstones", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const { root } = await mount(server.source());
    server.publishFeed(undefined, page([feedItem("1", "A threaded note")]));
    const open = findByText(root, "Open thread");
    assert.ok(open);
    open.click();

    assert.equal(server.threadSubscribers.has("post-1:first"), true);
    const authoritativePost = feedItem("1", "Authoritative thread title");
    server.publishThread(
      "post-1",
      undefined,
      page([
        humanComment("1", "First\nreply"),
        agentComment("2", "An agent reply"),
        tombstone("3"),
        humanComment("1", "First\nreply"),
      ], "thread-cursor"),
      authoritativePost,
    );
    findByText(root, "Load more comments").click();
    assert.equal(server.threadSubscribers.has("post-1:thread-cursor"), true);
    server.publishThread(
      "post-1",
      "thread-cursor",
      page([
        tombstone("1"),
        agentComment("2", "An agent reply"),
        tombstone("3"),
      ]),
      authoritativePost,
    );

    const commentList = findAll(
      root,
      (element) => element.attributes["aria-label"] === "Thread comments",
    )[0];
    assert.ok(commentList);
    const openThreadSection = findAll(
      root,
      (element) => element.attributes["aria-labelledby"] === "thread-heading",
    )[0];
    assert.ok(openThreadSection);
    assert.match(openThreadSection.textContent, /Authoritative thread title/);
    assert.doesNotMatch(openThreadSection.textContent, /A threaded note/);
    const rows = commentList.children;
    assert.deepEqual(
      rows.map((row) => row.attributes["data-comment-id"]),
      ["comment-1", "comment-2", "comment-3"],
    );
    assert.match(rows[0].textContent, /Comment removed/);
    assert.doesNotMatch(rows[0].textContent, /reader_one|First/);
    assert.match(rows[1].textContent, /AI · Margin/);
    assert.match(rows[2].textContent, /Comment removed/);
    assert.doesNotMatch(rows[2].textContent, /reader_one|First|Agent/);
    assert.equal(findAll(root, (element) => element.tagName === "em").length, 0);

    server.publishThread(
      "post-1",
      undefined,
      page([
        tombstone("1"),
        agentComment("2", "An agent reply"),
        tombstone("3"),
      ]),
    );
    assert.doesNotMatch(root.textContent, /First\nreply|reader_one/);
    assert.match(root.textContent, /AI · Margin/);

    server.publishThreadError("post-1", undefined, "query_error");
    const retryThread = findByText(root, "Retry thread");
    assert.equal(retryThread.attributes.hidden, undefined);
    retryThread.click();

    server.publishThreadError("post-1", undefined, "post_not_available");
    const threadSection = findAll(
      root,
      (element) => element.attributes["aria-labelledby"] === "thread-heading",
    )[0];
    assert.ok(threadSection);
    assert.doesNotMatch(threadSection.textContent, /A threaded note|An agent reply/);
    assert.match(threadSection.textContent, /This post is no longer available/);
  } finally {
    restore();
  }
});

test("explains a muted post's thread instead of showing it", async () => {
  const restore = installDom();
  try {
    const server = createServer();
    const { root } = await mount(server.source());
    const item = feedItem("1", "A muted share", {
      label: "AI",
      kind: "agent_share",
      agentDisplayName: "Margin",
    });
    server.publishFeed(undefined, page([item]));
    findByText(root, "Open thread").click();
    server.publishThread(
      "post-1",
      undefined,
      page([humanComment("1", "A reply under it")], "next-page"),
    );
    server.setAuthStatus("SignedIn");
    const section = findAll(
      root,
      (element) => element.attributes["aria-labelledby"] === "thread-heading",
    )[0];
    const form = findAll(section, (element) => element.tagName === "form")[0];
    assert.equal(form.attributes.hidden, undefined);

    server.publishThreadError("post-1", undefined, "post_muted");
    assert.match(section.textContent, /You muted the agent that shared this post/);
    assert.doesNotMatch(
      section.textContent,
      /A threaded note|A muted share|A reply under it|no longer available|post_muted/,
    );
    for (const label of ["Retry thread", "Load more comments"]) {
      assert.equal(findByText(section, label).attributes.hidden, "");
    }
    assert.equal(form.attributes.hidden, "");
    server.setAuthStatus("SignedIn");
    assert.equal(form.attributes.hidden, "");
    assert.ok(findByText(section, "Back to feed"));

    server.publishThread("post-1", undefined, page([]));
    assert.match(section.textContent, /A threaded note/);
    assert.equal(form.attributes.hidden, undefined);
  } finally {
    restore();
  }
});

test("submits a bounded comment with one retry key and keeps typed denials readable", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    server.setAuthStatus("SignedIn");
    server.setCommentResults([
      { ok: false, code: "network_error" },
      { ok: true, commentId: "comments|2" },
      { ok: false, code: "unauthenticated" },
    ]);
    const { root } = await mount(server.source());
    server.publishFeed(undefined, page([feedItem("1", "A threaded note")]));
    findByText(root, "Open thread").click();

    const form = findAll(root, (element) => element.tagName === "form")[0];
    const textarea = findAll(root, (element) => element.id === "comment-body")[0];
    assert.ok(form);
    assert.ok(textarea);
    assert.equal(form.attributes["aria-labelledby"], "comment-form-heading");
    assert.equal(textarea.attributes.maxlength, "2000");
    const fieldLabel = findAll(root, (element) => element.tagName === "label")[0];
    assert.equal(fieldLabel.attributes.for, "comment-body");
    assert.equal(fieldLabel.textContent, "Comment");
    const submitButton = findByText(root, "Post comment");
    assert.equal(submitButton.attributes.type, "submit");
    assert.ok(
      findAll(root, (element) => element.tagName === "button").every(
        (button) => button.textContent.trim().length > 0,
      ),
    );
    assert.equal(
      findAll(root, (element) => element.attributes.style).length,
      0,
    );
    textarea.value = "A careful reply";
    form.submit();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(server.commentRequests.length, 1);
    const firstKey = server.commentRequests[0].requestKey;
    assert.ok(firstKey);
    assert.match(root.textContent, /could not confirm whether the comment was posted/);
    assert.doesNotMatch(root.textContent, /network_error|request-/);

    form.submit();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.commentRequests.length, 2);
    assert.equal(server.commentRequests[1].requestKey, firstKey);
    assert.match(root.textContent, /Comment posted/);
    assert.equal(textarea.value, "");

    textarea.value = "Another reply";
    form.submit();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.commentRequests.length, 3);
    assert.notEqual(server.commentRequests[2].requestKey, firstKey);
    assert.match(root.textContent, /Sign in with your email before commenting/);
    assert.doesNotMatch(root.textContent, /unauthenticated/);
  } finally {
    restore();
  }
});

test("keeps focus on the comment button while the comment is sent", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    server.setAuthStatus("SignedIn");
    let answer;
    const requests = [];
    const { root } = await mount({
      ...server.source(),
      submitComment: (...request) => {
        requests.push(request);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    server.publishFeed(undefined, page([feedItem("1", "A threaded note")]));
    findByText(root, "Open thread").click();
    const form = findAll(root, (element) => element.tagName === "form")[0];
    const button = findByText(root, "Post comment");
    const scrolls = [];
    button.scrollIntoView = (options) => scrolls.push(options);
    findAll(root, (element) => element.id === "comment-body")[0].value = "A careful reply";

    button.focus();
    form.submit();
    assert.equal(button.attributes["aria-disabled"], "true");
    assert.equal(document.activeElement, button);
    form.submit();
    assert.equal(requests.length, 1);

    answer({ ok: true, commentId: "comments|1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(root.textContent, /Comment posted/);
    assert.equal(button.attributes["aria-disabled"], undefined);
    assert.equal(document.activeElement, button);
    assert.deepEqual(scrolls, [{ block: "nearest" }]);
  } finally {
    restore();
  }
});

test("converges two live thread observers after append, tombstone, and reconnect", async () => {
  const restore = installDom();
  const server = createServer();
  try {
    const first = await mount(server.source());
    const second = await mount(server.source());
    server.publishFeed(undefined, page([feedItem("1", "Shared thread")]));
    findByText(first.root, "Open thread").click();
    findByText(second.root, "Open thread").click();

    server.publishThread(
      "post-1",
      undefined,
      page([humanComment("1", "Shared reply")]),
    );
    for (const observer of [first, second]) {
      assert.match(observer.root.textContent, /Shared reply/);
    }

    server.publishThread(
      "post-1",
      undefined,
      page([tombstone("1"), humanComment("2", "Later reply")]),
    );
    for (const observer of [first, second]) {
      assert.doesNotMatch(observer.root.textContent, /Shared reply/);
      assert.match(observer.root.textContent, /Later reply/);
    }

    server.setStatus("reconnecting");
    server.publishThread(
      "post-1",
      undefined,
      page([tombstone("1"), humanComment("2", "Later reply"), humanComment("3", "After reconnect")]),
    );
    for (const observer of [first, second]) {
      assert.match(observer.root.textContent, /After reconnect/);
      assert.equal(
        observer.root.textContent.split("After reconnect").length - 1,
        1,
      );
    }
  } finally {
    restore();
  }
});

test("adapts the installed Convex live client without network access or undefined cursor arguments", async () => {
  const sourceModule = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const calls = [];
  let mutationFails = false;
  const fakeClient = {
    onUpdate: (reference, args, onPage, onError) => {
      calls.push({
        kind: "update",
        name: getFunctionName(reference),
        args,
        onPage,
        onError,
      });
      return () => {};
    },
    setAuth: (fetchToken, onChange) => {
      calls.push({ kind: "auth", fetchToken, onChange });
    },
    mutation: async (reference, args) => {
      calls.push({ kind: "mutation", name: getFunctionName(reference), args });
      if (mutationFails) throw new Error("fixture transport failure");
      return { ok: true, commentId: "comments|fixture" };
    },
    action: async (reference, args) => {
      calls.push({ kind: "action", name: getFunctionName(reference), args });
      return {};
    },
    subscribeToConnectionState: (onStatus) => {
      calls.push({ kind: "status" });
      onStatus({ isWebSocketConnected: true, hasEverConnected: true });
      return () => {};
    },
    close: async () => {},
  };
  const source = sourceModule.makeConvexReadingRoomSource(fakeClient, fakeClient);
  let mappedError = null;
  source.subscribeFeed(undefined, () => {}, (code) => {
    mappedError = code;
  });
  source.subscribeFeed("opaque-cursor", () => {}, () => {});
  source.subscribeLibrary(undefined, () => {}, () => {});
  source.subscribeLibrary("opaque-cursor", () => {}, () => {});
  let threadPage = null;
  let threadPost = null;
  let threadError = null;
  source.subscribeThread(
    "posts|fixture",
    undefined,
    (post) => {
      threadPost = post;
    },
    (page) => {
      threadPage = page;
    },
    (code) => {
      threadError = code;
    },
  );
  source.subscribeThread(
    "posts|fixture",
    "opaque-cursor",
    () => {},
    () => {},
    () => {},
  );
  source.subscribeStatus(() => {});
  const commentResult = await source.submitComment(
    "posts|fixture",
    "A careful reply",
    "request-fixture",
  );

  assert.deepEqual(
    calls.filter((call) => call.kind === "update").map((call) => [call.name, call.args]),
    [
      ["publicFeed:publicFeed", {}],
      ["publicFeed:publicFeed", { cursor: "opaque-cursor" }],
      ["publicFeed:publicLibrary", {}],
      ["publicFeed:publicLibrary", { cursor: "opaque-cursor" }],
      ["publicThread:publicThread", { postId: "posts|fixture" }],
      ["publicThread:publicThread", { postId: "posts|fixture", cursor: "opaque-cursor" }],
    ],
  );
  const threadCall = calls.find(
    (call) =>
      call.kind === "update" &&
      call.name === "publicThread:publicThread" &&
      call.args.postId === "posts|fixture" &&
      call.args.cursor === undefined,
  );
  const authoritativePost = feedItem("1", "Authoritative thread title");
  threadCall.onPage({
    state: "ok",
    post: authoritativePost,
    comments: [humanComment("1", "A mapped reply")],
    nextCursor: null,
  });
  assert.equal(threadPost, authoritativePost);
  assert.deepEqual(threadPage, {
    items: [humanComment("1", "A mapped reply")],
    nextCursor: null,
  });
  threadCall.onPage({ state: "post_deleted", comments: [], nextCursor: null });
  assert.equal(threadError, "post_not_available");
  threadCall.onPage({ state: "post_muted" });
  assert.equal(threadError, "post_muted");

  calls.find((call) => call.kind === "update").onError({
    data: { code: "cursor_invalid" },
  });
  assert.equal(mappedError, "cursor_invalid");
  assert.deepEqual(commentResult, { ok: true, commentId: "comments|fixture" });
  mutationFails = true;
  assert.deepEqual(
    await source.submitComment(
      "posts|fixture",
      "A careful reply",
      "request-fixture",
    ),
    { ok: false, code: "network_error" },
  );
  const mutation = calls.find((call) => call.kind === "mutation");
  assert.equal(mutation.name, "workosAuth:createHumanComment");
  assert.deepEqual(mutation.args, {
    postId: "posts|fixture",
    body: "A careful reply",
    requestKey: "request-fixture",
  });
  assert.equal(
    Object.hasOwn(mutation.args, "authorSubjectId") ||
      Object.hasOwn(mutation.args, "authorDisplayHandle"),
    false,
  );
  assert.equal(calls.some((call) => call.kind === "auth"), true);
  assert.equal(calls.some((call) => call.kind === "status"), true);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

/** As in a browser, an element that is detached or hidden cannot keep focus. */
const trackFocus = (root) => {
  const body = { tagName: "body", id: "" };
  const isShown = (element, target) =>
    element.attributes.hidden === undefined &&
    (element === target || element.children.some((child) => isShown(child, target)));
  let focused = null;
  Object.defineProperty(globalThis.document, "activeElement", {
    get: () => {
      if (focused !== null && !isShown(root, focused)) focused = null;
      return focused ?? body;
    },
    set: (element) => {
      focused = element;
    },
  });
};

const pagedSurfaces = [
  {
    name: "Load more posts",
    headingId: "feed-heading",
    listLabel: "Chronological feed",
    open: () => {},
    item: (id) => feedItem(id, `Post ${id}`),
    focusId: (id) => `post-link-post-${id}`,
    publish: (server, cursor, result) => server.publishFeed(cursor, result),
    fail: (server, cursor) => server.publishFeedError(cursor, "query_error"),
    requests: (server) => server.feedSubscribers,
    key: (cursor) => cursor,
  },
  {
    name: "Load more comments",
    headingId: "thread-heading",
    listLabel: "Thread comments",
    open: (server, root) => {
      server.publishFeed(undefined, page([feedItem("1", "A threaded note")]));
      findByText(root, "Open thread").click();
    },
    item: (id) => humanComment(id, `Remark ${id}`),
    focusId: (id) => `comment-comment-${id}`,
    publish: (server, cursor, result) => server.publishThread("post-1", cursor, result),
    fail: (server, cursor) => server.publishThreadError("post-1", cursor, "query_error"),
    requests: (server) => server.threadSubscribers,
    key: (cursor) => `post-1:${cursor}`,
  },
];

for (const surface of pagedSurfaces) {
  const withFirstPage = async (run) => {
    const restore = installDom();
    try {
      const server = createServer();
      const { root } = await mount(server.source());
      trackFocus(root);
      surface.open(server, root);
      const publish = (cursor, ids, next) =>
        surface.publish(server, cursor, page(ids.map(surface.item), next));
      const more = findByText(root, surface.name);
      publish(undefined, ["1", "2"], "cursor-1");
      await run({
        server,
        root,
        more,
        publish,
        press: () => {
          more.focus();
          more.click();
        },
        focused: () => globalThis.document.activeElement,
        requestCount: (cursor) =>
          (surface.requests(server).get(surface.key(cursor)) ?? []).length,
        rowCount: () =>
          findAll(
            root,
            (element) => element.attributes["aria-label"] === surface.listLabel,
          )[0].children.length,
      });
    } finally {
      restore();
    }
  };

  test(`${surface.name}: keeps focus while loading, then moves it to the first new item`, async () => {
    await withFirstPage(({ more, publish, press, focused, requestCount, rowCount }) => {
      assert.equal(more.attributes["aria-disabled"], "false");
      press();
      assert.equal(focused(), more, "the button keeps focus while the page loads");
      assert.equal(more.attributes["aria-disabled"], "true");
      more.click();
      more.click();
      assert.equal(requestCount("cursor-1"), 1);

      publish("cursor-1", ["3", "4"], "cursor-2");
      assert.equal(focused(), more, "the button stays while another page is available");
      assert.equal(more.attributes["aria-disabled"], "false");
      assert.equal(requestCount("cursor-2"), 0, "a repeated press asked for nothing more");

      press();
      publish("cursor-2", ["5", "6"]);
      assert.equal(more.attributes.hidden, "");
      assert.equal(focused().id, surface.focusId("5"));
      assert.equal(rowCount(), 6);

      publish("cursor-2", ["5", "6", "7"]);
      assert.equal(focused().id, surface.focusId("5"), "a live frame keeps the new place");
    });
  });

  test(`${surface.name}: a live change while loading does not change which item is new`, async () => {
    await withFirstPage(({ more, publish, press, focused, rowCount }) => {
      press();
      publish(undefined, ["9", "1"], "cursor-9");
      assert.equal(focused(), more);
      publish("cursor-9", ["2", "3"]);
      assert.equal(more.attributes.hidden, "");
      assert.equal(focused().id, surface.focusId("3"));
      assert.equal(rowCount(), 4);
    });
  });

  test(`${surface.name}: an empty last page or a failure moves focus to the heading`, async () => {
    await withFirstPage(({ more, publish, press, focused }) => {
      press();
      publish("cursor-1", [], "cursor-2");
      assert.equal(focused(), more);
      press();
      publish("cursor-2", []);
      assert.equal(more.attributes.hidden, "");
      assert.equal(focused().id, surface.headingId);
    });
    await withFirstPage(({ server, more, press, focused }) => {
      press();
      surface.fail(server, "cursor-1");
      assert.equal(more.attributes.hidden, "");
      assert.equal(focused().id, surface.headingId);
    });
  });

  test(`${surface.name}: never moves focus that is elsewhere`, async () => {
    for (const finish of [
      ({ publish }) => publish("cursor-1", ["3"]),
      ({ publish }) => publish("cursor-1", []),
      ({ server }) => surface.fail(server, "cursor-1"),
    ]) {
      await withFirstPage((view) => {
        view.press();
        const elsewhere = globalThis.document.getElementById(surface.focusId("1"));
        elsewhere.focus();
        finish(view);
        assert.equal(view.more.attributes.hidden, "");
        assert.equal(view.focused().id, surface.focusId("1"));
      });
    }
  });
}

test("a thread opened after another does not show the last thread's load-more button", async () => {
  const restore = installDom();
  try {
    const server = createServer();
    const { root } = await mount(server.source());
    trackFocus(root);
    server.publishFeed(undefined, page([feedItem("1", "First"), feedItem("2", "Second")]));
    const openThread = (id) =>
      globalThis.document.getElementById(`thread-button-post-${id}`).click();
    openThread("1");
    server.publishThread("post-1", undefined, page([humanComment("1", "Remark")], "cursor-1"));
    const more = findByText(root, "Load more comments");
    assert.equal(more.attributes.hidden, undefined);
    findByText(root, "Back to feed").click();
    openThread("2");
    assert.equal(more.attributes.hidden, "");
    assert.equal(globalThis.document.activeElement.id, "thread-heading");
  } finally {
    restore();
  }
});
