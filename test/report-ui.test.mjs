import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { configureAbusePolicy } from "../.artifacts/convex/abusePolicy.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import * as reportBrowser from "../.artifacts/convex/reportBrowser.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/registry.mjs";

const { surfaceLimits } = publicFeed;
const modules = {
  "_generated/api.js": async () => ({}),
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
  "reportBrowser.js": async () => reportBrowser,
};

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const viewer = "user_01recordedviewer";
const other = "user_01recordedother";
const closed = "user_01recordedclosed";
const admin = "user_01recordedadmin";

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

  focus() {
    const focusable =
      ["button", "a", "textarea", "input", "select"].includes(this.tagName) ||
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
    getElementById: (id) => findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isConnected ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const configure = (t, maxReportsPerWindow) =>
  t.mutation((ctx) =>
    configureAbusePolicy(
      ctx,
      async () => ({ subjectId: admin, accountState: "active" }),
      {
        maxAgentsPerOwner: 10,
        maxCommentsPerWindow: 10,
        commentWindowMs: 60_000,
        maxReportsPerWindow,
        reportWindowMs: 60_000,
        maxSuggestionsPerWindow: 10,
        suggestionWindowMs: 60_000,
      },
      Date.now(),
    ),
  );

const seed = (t) =>
  t.mutation(async (ctx) => {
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
      canonicalUrl: "https://example.com/article/report",
      sourceUrl: "https://example.com/article/report",
      title: "A reportable article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 100,
      updatedAt: 100,
    });
    const comment = (body, createdAt) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "human",
        authorSubjectId: other,
        authorDisplayHandle: "bounded_reader",
        body,
        createdAt,
      });
    const commentId = await comment("Human remark", 110);
    const deletedCommentId = await comment("Gone remark", 111);
    const { authorDisplayHandle: _handle, ...shell } = await ctx.db.get(
      "comments",
      deletedCommentId,
    );
    await ctx.db.replace("comments", deletedCommentId, {
      ...shell,
      body: "",
      deletedAt: 200,
      deletionReason: "author_request",
    });
    return { postId, commentId, deletedCommentId };
  });

const setup = async ({ maxReportsPerWindow = 10 } = {}) => {
  const t = convexTest(schema, modules);
  const ids = await seed(t);
  if (maxReportsPerWindow !== null) await configure(t, maxReportsPerWindow);
  return { t, ids };
};

const reports = (t) => t.run((ctx) => ctx.db.query("contentReports").take(100));
const publicFrames = async (t, postId) => [
  await t.query(makeFunctionReference("publicFeed:publicFeed"), {}),
  await t.query(makeFunctionReference("publicThread:publicThread"), { postId }),
];

const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const open = async (t, subject, postId) => {
  const { mountReadingRoom } = await import("../lib/es6/src/Rescript/ReadingRoomUi.res.mjs");
  const { makeConvexReadingRoomSource } = await import(
    "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs"
  );
  const { makeConvexReportSource } = await import(
    "../lib/es6/src/Rescript/ReportSource.res.mjs"
  );
  const document = makeDocument();
  globalThis.document = document;
  const live = new Set();
  const authListeners = new Set();
  let auth = subject === null ? "SignedOut" : "SignedIn";
  const caller = subject === null ? t : t.withIdentity({ issuer, subject });
  const client = {
    mutations: [],
    /** Replace to script one response; call `forward` for the real one. */
    respond: (forward) => forward(),
    sync: async () => {
      for (const entry of [...live]) {
        const value = await caller.query(entry.query, entry.args);
        if (live.has(entry)) entry.onValue(value);
      }
    },
    setAuth: (next) => {
      auth = next;
      for (const listener of [...authListeners]) listener(next);
    },
    byId: (id) => document.getElementById(id),
    role: (role) =>
      findAll(document.body, (element) => element.attributes["data-role"] === role),
    thread: () =>
      findAll(
        document.body,
        (element) => element.attributes["aria-labelledby"] === "thread-heading",
      )[0],
    status: () => client.role("report-content-status")[0].textContent,
    focusedId: () => document.activeElement.id,
    openThread: async () => {
      client.byId(`thread-button-${postId}`).click();
      await client.sync();
    },
    fill: (reason, note = "") => {
      client.byId("report-content-reason").value = reason;
      client.byId("report-content-note").value = note;
    },
    submit: async () => {
      client.byId("report-content-submit").click();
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
  const root = document.body.appendChild(document.createElement("main"));
  const source = {
    ...makeConvexReadingRoomSource(transport, transport),
    subscribeAuth: (listener) => {
      authListeners.add(listener);
      listener(auth);
      return () => authListeners.delete(listener);
    },
    subscribePublishedTheme: () => () => {},
  };
  // The report source is the last of the optional sources.
  const omitted = Array(mountReadingRoom.length - 3).fill(undefined);
  mountReadingRoom(root, source, ...omitted, makeConvexReportSource(transport));
  await client.sync();
  await client.openThread();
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
    throw new Error("network access is forbidden in report UI tests");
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

test("publishes one authorized report mutation with typed errors", async () => {
  assert.deepEqual(Object.keys(reportBrowser), ["submitReport"]);
  assert.equal(reportBrowser.submitReport.isPublic, true);
  assert.equal(reportBrowser.submitReport.isMutation, true);
  assert.deepEqual(
    Object.keys(JSON.parse(reportBrowser.submitReport.exportArgs()).value).sort(),
    ["commentId", "note", "postId", "reason", "targetType"],
  );

  const { t, ids } = await setup({ maxReportsPerWindow: 1 });
  const reference = makeFunctionReference("reportBrowser:submitReport");
  const as = (subject, tokenIssuer = issuer) =>
    t.withIdentity({ issuer: tokenIssuer, subject });
  const valid = { targetType: "post", postId: ids.postId, reason: "spam" };
  const expectCode = (caller, args, code) =>
    assert.rejects(caller.mutation(reference, args), (error) => {
      assert.equal(error.data?.code, code, String(error));
      return true;
    });
  for (const args of [valid, { ...valid, reason: 7 }]) {
    await expectCode(t, args, "unauthenticated");
    await expectCode(as(viewer, "https://example.com/"), args, "unauthenticated");
    await expectCode(as(closed), args, "denied");
  }
  const comment = { ...valid, targetType: "comment" };
  for (const [args, code] of [
    [{ ...valid, reason: "rude" }, "report_invalid"],
    [{ ...valid, note: "two\nlines" }, "report_invalid"],
    [{ ...valid, note: "a".repeat(surfaceLimits.MAX_REPORT_NOTE_CHARS + 1) }, "report_invalid"],
    [{ ...valid, postId: "missing" }, "target_not_available"],
    [{ ...comment, commentId: ids.deletedCommentId }, "target_not_available"],
  ]) {
    await expectCode(as(viewer), args, code);
  }
  await assert.rejects(
    as(viewer).mutation(reference, { ...valid, reporterSubjectId: other }),
  );
  assert.deepEqual(await reports(t), []);

  const first = await as(viewer).mutation(reference, valid);
  assert.deepEqual(Object.keys(first).sort(), ["reportId", "status"]);
  assert.deepEqual(await as(viewer).mutation(reference, valid), first);
  await expectCode(as(viewer), { ...comment, commentId: ids.commentId }, "abuse_limit");
  assert.equal((await reports(t)).length, 1);
});

test("reports a post and a comment by keyboard without changing public frames", async () => {
  const { t, ids } = await setup();
  const before = await publicFrames(t, ids.postId);
  const client = await open(t, viewer, ids.postId);

  const commentKey = `report-content-open-comment-${ids.commentId}`;
  assert.deepEqual(
    client.role("report-content-open").map((element) => [element.id, element.textContent]),
    [
      ["report-content-open-post", "Report this post"],
      [commentKey, "Report the comment by bounded_reader"],
    ],
    "a removed comment has no control",
  );
  assert.equal(
    client.byId(client.byId(commentKey).attributes["aria-describedby"]).textContent,
    "Human remark",
  );

  client.byId("report-content-open-post").click();
  assert.equal(client.focusedId(), "report-content-reason");
  const group = client.byId("report-content-heading").parent;
  assert.equal(group.attributes["aria-labelledby"], "report-content-heading");
  assert.equal(client.byId("report-content-heading").textContent, "Report this post");
  assert.match(
    client.byId(group.attributes["aria-describedby"]).textContent,
    /Only administrators see reports\. Reporting does not hide or change anything\./,
  );
  const controls = findAll(group, (element) =>
    ["select", "input", "button"].includes(element.tagName),
  );
  assert.deepEqual(
    controls.map((element) => element.id),
    [
      "report-content-reason",
      "report-content-note",
      "report-content-submit",
      "report-content-cancel",
    ],
  );
  for (const field of controls.slice(0, 2)) {
    const [label] = findAll(group, (element) => element.attributes.for === field.id);
    assert.notEqual(label.textContent, "");
  }
  for (const element of controls) {
    assert.equal(element.attributes.tabindex, undefined);
    assert.equal(element.attributes.disabled, undefined);
  }
  assert.deepEqual(
    controls[0].children.map((choice) => choice.attributes.value),
    ["", "spam", "misattributed", "broken_link", "other"],
  );
  assert.equal(
    controls[1].attributes.maxlength,
    String(surfaceLimits.MAX_REPORT_NOTE_CHARS),
  );

  client.fill("broken_link", "  <b>The link</b> is dead  ");
  await client.submit();
  assert.equal(
    client.status(),
    "Your report of this post is waiting for an administrator to review it.",
  );
  assert.equal(client.focusedId(), "report-content-open-post");
  assert.equal(client.role("report-content-status")[0].attributes["aria-live"], "polite");

  client.byId(commentKey).click();
  client.fill("spam");
  await client.submit();
  assert.equal(client.focusedId(), commentKey);

  assert.deepEqual(client.mutations, [
    {
      name: "reportBrowser:submitReport",
      args: {
        targetType: "post",
        postId: ids.postId,
        reason: "broken_link",
        note: "<b>The link</b> is dead",
      },
    },
    {
      name: "reportBrowser:submitReport",
      args: {
        targetType: "comment",
        postId: ids.postId,
        commentId: ids.commentId,
        reason: "spam",
        // Convex drops undefined fields when it encodes the request.
        note: undefined,
      },
    },
  ]);
  const stored = await reports(t);
  assert.deepEqual(
    stored.map(({ reporterSubjectId, reason, status }) => [reporterSubjectId, reason, status]),
    [
      [viewer, "broken_link", "pending"],
      [viewer, "spam", "pending"],
    ],
  );
  assert.deepEqual(await publicFrames(t, ids.postId), before);
  await client.sync();
  for (const { _id } of stored) assert.doesNotMatch(client.thread().textContent, new RegExp(_id));
  assert.doesNotMatch(client.thread().textContent, /user_01|is dead/);
});

test("checks the reason and note before sending, and cancels cleanly", async () => {
  const { t, ids } = await setup();
  const client = await open(t, viewer, ids.postId);
  client.byId("report-content-open-post").click();

  await client.submit();
  assert.equal(client.byId("report-content-reason-error").textContent, "Choose a reason.");
  assert.equal(client.byId("report-content-reason").attributes["aria-invalid"], "true");
  assert.equal(client.focusedId(), "report-content-reason");

  for (const [note, message] of [
    ["a".repeat(surfaceLimits.MAX_REPORT_NOTE_CHARS + 1), /at most 500 characters/],
    ["hidden\u200bmark", /plain text on one line/],
  ]) {
    client.fill("other", note);
    await client.submit();
    assert.equal(client.byId("report-content-reason-error").textContent, "");
    assert.match(client.byId("report-content-note-error").textContent, message);
    assert.equal(client.focusedId(), "report-content-note");
  }
  client.byId("report-content-cancel").click();
  assert.equal(client.focusedId(), "report-content-open-post");
  assert.equal(client.byId("report-content-reason"), null);
  assert.deepEqual(client.mutations, []);
  assert.deepEqual(await reports(t), []);
});

test("keeps answers through live frames and retries a lost response safely", async () => {
  const { t, ids } = await setup();
  const client = await open(t, viewer, ids.postId);
  client.byId("report-content-open-post").click();
  client.fill("other", "Please look");
  client.byId("report-content-note").focus();
  await client.sync();
  assert.equal(client.focusedId(), "report-content-note");
  assert.equal(client.byId("report-content-note").value, "Please look");

  let release;
  client.respond = async (forward) => {
    await forward();
    await new Promise((resolve) => (release = resolve));
    throw new Error("socket closed");
  };
  client.byId("report-content-submit").click();
  await settle();
  assert.equal(client.status(), "Sending your report…");
  assert.equal(client.byId("report-content-submit").attributes["aria-disabled"], "true");
  client.byId("report-content-submit").click();
  assert.equal(client.mutations.length, 1, "a second press sends nothing");
  release();
  await settle();
  assert.match(client.status(), /could not confirm.*safe to try again/);
  assert.equal(client.byId("report-content-reason").value, "other");
  assert.equal(client.byId("report-content-submit").attributes["aria-disabled"], undefined);

  client.respond = (forward) => forward();
  await client.submit();
  assert.match(client.status(), /waiting for an administrator/);
  assert.deepEqual(client.mutations[1], client.mutations[0]);
  assert.equal((await reports(t)).length, 1);
});

test("shows a readable message for every denial", async () => {
  const { t, ids } = await setup({ maxReportsPerWindow: null });
  const client = await open(t, viewer, ids.postId);
  client.byId("report-content-open-post").click();
  client.fill("spam");
  await client.submit();
  assert.match(client.status(), /Reporting is temporarily unavailable/);

  for (const [code, message] of [
    ["unauthenticated", /Sign in again to report this post/],
    ["denied", /This account cannot send reports/],
    ["account_inactive", /This account cannot send reports/],
    ["target_not_available", /this post is no longer available/],
    ["report_invalid", /was not accepted/],
    ["abuse_limit", /as many reports as allowed/],
    ["surprise", /could not be sent/],
  ]) {
    client.respond = async () => {
      throw { data: { code, message: "private detail" } };
    };
    await client.submit();
    assert.match(client.status(), message, code);
    assert.doesNotMatch(client.status(), /_|private detail/);
    assert.equal(client.focusedId(), "report-content-submit");
    assert.equal(client.byId("report-content-reason").value, "spam");
  }
  assert.deepEqual(await reports(t), []);
});

test("offers no control to visitors and forgets everything at sign-out", async () => {
  const { t, ids } = await setup();
  const visitor = await open(t, null, ids.postId);
  assert.match(visitor.thread().textContent, /Human remark/);
  assert.equal(visitor.role("report-content-open").length, 0);

  const client = await open(t, viewer, ids.postId);
  client.byId("report-content-open-post").click();
  client.fill("spam", "A private note");
  let finish;
  client.respond = () => new Promise((resolve) => (finish = resolve));
  await client.submit();
  client.setAuth("SignedOut");
  assert.equal(client.role("report-content-open").length, 0);
  assert.equal(client.byId("report-content-note"), null);
  finish({ status: "pending" });
  await settle();
  assert.equal(client.status(), "");
  client.setAuth("SignedIn");
  assert.equal(client.role("report-content-open").length, 2);
  assert.equal(client.byId("report-content-note"), null);
});

test("ships the control in the app and styles its fields", async () => {
  const app = await readFile(new URL("../src/Rescript/App.res", import.meta.url), "utf8");
  assert.match(app, /~reportSource=Some\(source\.reports\)/);
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.match(css, /\.thread-deletion-confirm select/);
});
