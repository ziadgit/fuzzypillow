import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as abusePolicyBrowser from "../.artifacts/convex/abusePolicyBrowser.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import { revokeAdminRole } from "../.artifacts/convex/identity.mjs";
import * as moderationBrowser from "../.artifacts/convex/moderationBrowser.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import { insertOrderedContentReport } from "../.artifacts/convex/publicOrder.mjs";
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
  "abusePolicyBrowser.js": async () => abusePolicyBrowser,
  "moderationBrowser.js": async () => moderationBrowser,
  "publicFeed.js": async () => publicFeed,
  "publicThread.js": async () => publicThread,
};

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const secondAdmin = "user_01recordedsecond";
const reader = "user_01recordedreader";
const owner = "user_01recordedowner";
const queueName = "moderationBrowser:reportQueue";
const moderationApi = makeFunctionReference("moderationBrowser:moderateDelete");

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

const seed = (t, { extraReports = 0 } = {}) =>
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
      canonicalUrl: "https://example.com/article/reported",
      sourceUrl: "https://example.com/article/reported",
      title: "A reported article",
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
      tasteControls: {
        schemaVersion: 1,
        topics: ["small-web"],
        avoidTopics: [],
        tone: "warm",
        shareAppetite: "sparse",
        noteLength: "oneLine",
      },
      status: "active",
      createdAt: 10,
      updatedAt: 10,
    });
    const sharePostId = await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: owner,
      agentId,
      reason: "An agent reason",
      label: "AI",
      createdAt: 101,
      updatedAt: 101,
    });
    const commentIds = [];
    for (let index = 0; index < 2; index += 1) {
      commentIds.push(
        await insertOrderedComment(ctx, {
          postId: sharePostId,
          authorKind: "human",
          authorSubjectId: reader,
          authorDisplayHandle: "quiet_reader",
          body: `Reported remark ${index}`,
          createdAt: 110 + index,
        }),
      );
    }
    const base = {
      postId: sharePostId,
      reporterSubjectId: reader,
      status: "pending",
    };
    const reports = [
      await insertOrderedContentReport(ctx, {
        ...base,
        targetType: "post",
        reason: "misattributed",
        note: "<b>Not the author</b>",
        createdAt: Date.UTC(2026, 11, 28, 9, 5),
      }),
    ];
    for (const [index, commentId] of commentIds.entries()) {
      reports.push(
        await insertOrderedContentReport(ctx, {
          ...base,
          targetType: "comment",
          commentId,
          reason: index === 0 ? "spam" : "broken_link",
          createdAt: Date.UTC(2026, 11, 28, 10, index),
        }),
      );
    }
    for (let index = 0; index < extraReports; index += 1) {
      reports.push(
        await insertOrderedContentReport(ctx, {
          ...base,
          targetType: "post",
          reason: "other",
          reporterSubjectId: `user_01reporter${index}`,
          createdAt: Date.UTC(2026, 11, 28, 11, 0, index),
        }),
      );
    }
    return { agentId, sharePostId, commentIds, reports };
  });

const addReport = (t, ids, createdAt) =>
  t.mutation((ctx) =>
    insertOrderedContentReport(ctx, {
      targetType: "post",
      postId: ids.sharePostId,
      reporterSubjectId: `user_01late${createdAt}`,
      reason: "other",
      status: "pending",
      createdAt,
    }),
  );

const readAll = (t, table) => t.run((ctx) => ctx.db.query(table).take(1_000));

const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const makeRoom = (t) => {
  const clients = [];
  const syncAll = async () => {
    for (const client of clients) await client.sync();
  };

  const open = async (subject) => {
    const { mountReadingRoom } = await import(
      "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs"
    );
    const { makeConvexAdminGrantSource } = await import(
      "../lib/es6/src/Rescript/AdminGrantSource.res.mjs"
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
    const all = (role) =>
      findAll(document.body, (element) => element.attributes["data-role"] === role);

    const client = {
      document,
      live,
      mutations,
      all,
      respond: (forward) => forward(),
      /** Set to an error to fail the next queue frames. */
      queueError: null,
      sync: async () => {
        for (let changed = true; changed; ) {
          const current = [...live];
          for (const entry of current) {
            const isQueue = getFunctionName(entry.query) === queueName;
            const outcome =
              isQueue && client.queueError !== null
                ? { error: client.queueError }
                : await caller.query(entry.query, entry.args).then(
                    (value) => ({ value }),
                    (error) => ({ error }),
                  );
            if (!live.has(entry)) continue;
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
          next === "SignedIn" ? t.withIdentity({ issuer, subject }) : t;
        within(() => {
          for (const listener of [...authListeners]) listener(next);
        });
      },
      section: () =>
        findAll(
          document.body,
          (element) =>
            element.attributes["aria-labelledby"] === "report-review-heading",
        )[0],
      rowIds: () =>
        all("report-row").map((row) => row.id.replace("report-row-", "")),
      /** One control inside one report's row. */
      control: (reportId, role) =>
        findAll(
          document.getElementById(`report-row-${reportId}`),
          (element) => element.attributes["data-role"] === role,
        )[0],
      click: (element) => within(() => element.click()),
      press: (reportId, role) => client.click(client.control(reportId, role)),
      review: (reportId, note) => {
        client.press(reportId, "report-open");
        client.control(reportId, "report-note").value = note;
      },
      thread: () =>
        findAll(
          document.body,
          (element) => element.attributes["aria-labelledby"] === "thread-heading",
        )[0],
      /** One visible button inside the open thread. */
      threadButton: (label) =>
        findAll(
          client.thread(),
          (element) =>
            element.tagName === "button" &&
            element.isVisible &&
            element.textContent === label,
        )[0],
      queueStatus: () => all("report-queue-status")[0].textContent,
      outcome: () => all("report-outcome")[0].textContent,
      focused: () => document.activeElement,
      destroy: () => within(() => handle.destroy()),
    };

    const transport = {
      onUpdate(query, args, onValue, onError) {
        const entry = { query, args, onValue, onError };
        live.add(entry);
        return () => live.delete(entry);
      },
      // Convex delivers the changed frames before the mutation resolves.
      mutation: async (mutation, args) => {
        mutations.push({ name: getFunctionName(mutation), args });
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
    const root = document.body.appendChild(document.createElement("main"));
    const handle = within(() =>
      mountReadingRoom(
        root,
        {
          ...makeConvexReadingRoomSource(transport, transport),
          subscribeAuth,
          subscribePublishedTheme: () => () => {},
        },
        undefined,
        undefined,
        makeConvexModerationSource(transport, subscribeAuth),
        ...Array(mountReadingRoom.length - 9).fill(undefined),
        makeConvexAdminGrantSource(transport, subscribeAuth),
      ),
    );
    clients.push(client);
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
    throw new Error("network access is forbidden in report review tests");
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

test("shows an admin the permitted fields, oldest first, as plain text", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin);
  assert.equal(client.queueStatus(), "Loading reports…");
  assert.equal(client.section().attributes["aria-busy"], "true");
  await client.sync();
  assert.equal(client.section().attributes["aria-busy"], "false");
  assert.equal(client.queueStatus(), "3 reports waiting.");
  assert.deepEqual(client.rowIds(), ids.reports);

  const [post, comment] = client.all("report-row").map((row) => row.textContent);
  assert.match(post, /Reported post: Wrong attribution/);
  assert.match(post, /Reader's note: <b>Not the author<\/b>/);
  assert.match(post, /Reported: 2026-12-28 09:05 UTC/);
  assert.match(post, /Reporter reference: reporter_[0-9a-f]{16}/);
  assert.ok(post.includes(`Post reference: ${ids.sharePostId}`));
  assert.doesNotMatch(post, /Comment reference/);
  assert.match(comment, /Reported comment: Spam/);
  assert.ok(comment.includes(`Comment reference: ${ids.commentIds[0]}`));
  assert.doesNotMatch(
    client.section().textContent,
    /user_01|quiet_reader|Margin|Reported remark|broken_link|misattributed|pending/,
  );
});

test("shows non-admins and visitors no row, count, or control", async () => {
  const { room } = await setup();
  for (const [subject, message] of [
    [reader, "Only administrators can review reports."],
    [owner, "Only administrators can review reports."],
    [null, "Sign in as an administrator to review reports."],
  ]) {
    const client = await room.open(subject);
    await client.sync();
    assert.equal(client.queueStatus(), message);
    assert.deepEqual(client.rowIds(), []);
    assert.doesNotMatch(client.section().textContent, /\d|reporter_/);
    const visible = findAll(
      client.section(),
      (element) =>
        element.isVisible &&
        (element.tagName === "button" || element.attributes.role === "alert"),
    );
    assert.equal(visible.length, 0);
  }
});

test("requires a bounded plain-text note before any decision", async () => {
  const { ids, room } = await setup();
  const [reportId] = ids.reports;
  const client = await room.open(admin);
  await client.sync();
  client.press(reportId, "report-open");
  const note = client.control(reportId, "report-note");
  assert.equal(client.focused(), note);
  assert.equal(
    note.attributes.maxlength,
    String(safetyLimits.MAX_RESOLUTION_NOTE_CHARS),
  );
  for (const [value, message] of [
    ["", /Write a short note/],
    ["   ", /Write a short note/],
    ["x".repeat(safetyLimits.MAX_RESOLUTION_NOTE_CHARS + 1), /at most 500/],
    ["two\nlines", /one line/],
    ["hidden\u200Bmark", /hidden characters/],
  ]) {
    for (const role of ["report-dismiss", "report-delete", "report-rename"]) {
      note.value = value;
      client.press(reportId, role);
      const error = client.control(reportId, "report-note-error");
      assert.match(error.textContent, message);
      assert.equal(note.attributes["aria-describedby"], error.id);
      assert.equal(note.attributes["aria-invalid"], "true");
      assert.equal(client.focused(), note);
      assert.equal(client.control(reportId, "report-confirm").isVisible, false);
    }
  }
  assert.deepEqual(client.mutations, []);

  // The note is checked again when an open confirmation is accepted.
  note.value = "Looks wrong";
  client.press(reportId, "report-delete");
  assert.equal(note.attributes["aria-invalid"], undefined);
  assert.equal(client.control(reportId, "report-note-error").textContent, "");
  note.value = " ";
  client.press(reportId, "report-confirm");
  assert.deepEqual(client.mutations, []);
  assert.equal(client.focused(), note);

  client.press(reportId, "report-cancel");
  note.value = "Kept for later";
  client.press(reportId, "report-later");
  assert.equal(client.focused(), client.control(reportId, "report-open"));
  client.press(reportId, "report-open");
  assert.equal(note.value, "Kept for later");
});

test("dismisses, deletes, and requires a rename with two admins converging", async () => {
  const { t, ids, room } = await setup();
  const [postReport, spamReport, linkReport] = ids.reports;
  const first = await room.open(admin);
  const second = await room.open(secondAdmin);
  await room.syncAll();

  first.review(spamReport, "  Not spam  ");
  first.press(spamReport, "report-dismiss");
  first.press(spamReport, "report-dismiss");
  await settle();
  assert.deepEqual(first.mutations, [
    {
      name: "moderationBrowser:reviewReport",
      args: {
        reportId: spamReport,
        disposition: "dismiss",
        resolutionNote: "Not spam",
      },
    },
  ]);
  assert.equal(first.outcome(), "Report dismissed.");
  assert.equal(first.focused().id, `report-row-${linkReport}`);
  for (const client of [first, second]) {
    assert.deepEqual(client.rowIds(), [postReport, linkReport]);
    assert.equal(client.queueStatus(), "2 reports waiting.");
  }
  assert.equal(second.outcome(), "");

  first.review(linkReport, "Broken and abusive");
  first.press(linkReport, "report-delete");
  const cancel = first.control(linkReport, "report-cancel");
  assert.equal(first.focused(), cancel, "starts on the safe choice");
  const group = cancel.parent;
  assert.equal(group.attributes.role, "group");
  assert.match(
    first.document.getElementById(group.attributes["aria-labelledby"]).textContent,
    /Delete this comment for everyone.*cannot be undone/,
  );
  first.press(linkReport, "report-cancel");
  assert.equal(first.mutations.length, 1);
  assert.equal(first.focused(), first.control(linkReport, "report-delete"));
  first.press(linkReport, "report-delete");
  first.press(linkReport, "report-confirm");
  await settle();
  assert.deepEqual(first.mutations[1].args.action, { kind: "delete_target" });
  assert.equal(first.outcome(), "Report closed. The comment was deleted.");
  assert.equal(first.focused().id, `report-row-${postReport}`);

  second.review(postReport, "Name imitates staff");
  second.press(postReport, "report-rename");
  assert.equal(
    second.control(postReport, "report-confirm").textContent,
    "Yes, require new name",
  );
  assert.equal(second.mutations.length, 0);
  second.press(postReport, "report-confirm");
  await settle();
  assert.match(second.outcome(), /now required to change its name/);
  assert.equal(second.focused().id, "report-review-heading");
  for (const client of [first, second]) {
    assert.deepEqual(client.rowIds(), []);
    assert.equal(client.queueStatus(), "No reports are waiting.");
  }

  const comments = await readAll(t, "comments");
  assert.deepEqual(
    comments.map((comment) => comment.deletedAt !== undefined),
    [false, true],
  );
  const [agent] = await readAll(t, "agents");
  assert.equal(agent.moderation.requiresRename, true);
  assert.deepEqual(
    (await readAll(t, "contentReports")).map((report) => report.status),
    ["reviewed", "dismissed", "reviewed"],
  );
});

test("keeps notes, confirmations, and focus through live frames", async () => {
  const { t, ids, room } = await setup();
  const [postReport, spamReport, linkReport] = ids.reports;
  const first = await room.open(admin);
  const second = await room.open(secondAdmin);
  await room.syncAll();

  first.review(postReport, "Half a thought");
  first.review(linkReport, "Ready to delete");
  first.press(linkReport, "report-delete");
  const cancel = first.control(linkReport, "report-cancel");
  const late = await addReport(t, ids, Date.UTC(2026, 11, 29));
  const early = await addReport(t, ids, Date.UTC(2026, 11, 1));
  await room.syncAll();
  assert.deepEqual(first.rowIds(), [early, ...ids.reports, late]);
  assert.equal(first.focused(), cancel);
  assert.equal(cancel.isVisible, true);

  second.review(spamReport, "Handled");
  second.press(spamReport, "report-dismiss");
  await settle();
  assert.equal(first.focused(), cancel);
  assert.equal(first.control(linkReport, "report-note").value, "Ready to delete");
  assert.equal(first.control(postReport, "report-note").value, "Half a thought");
  assert.equal(first.outcome(), "", "an untouched report leaves quietly");

  // Another admin closes the report this admin is working on.
  second.review(linkReport, "Handled too");
  second.press(linkReport, "report-dismiss");
  await settle();
  assert.equal(first.focused().id, `report-row-${late}`);
  assert.match(first.outcome(), /no longer waiting/);
  assert.equal(first.control(postReport, "report-note").value, "Half a thought");
});

test("pages the queue, retries a failure without losing notes, and stops", async () => {
  const { ids, room } = await setup({ extraReports: 49 });
  const client = await room.open(admin);
  await client.sync();
  const [more] = client.all("report-load-more");
  const [retry] = client.all("report-retry");
  assert.equal(client.rowIds().length, 50);
  assert.equal(client.queueStatus(), "50 reports shown. More are waiting.");
  client.click(more);
  assert.notEqual(client.focused(), client.document.body);
  await client.sync();
  assert.deepEqual(client.rowIds(), ids.reports);
  assert.equal(client.queueStatus(), "52 reports waiting.");
  assert.equal(more.isVisible, false);

  client.review(ids.reports[0], "Unsent");
  client.queueError = new Error("socket closed");
  await client.sync();
  const [alert] = findAll(
    client.section(),
    (element) => element.attributes.role === "alert",
  );
  assert.equal(alert.isVisible, true);
  assert.equal(client.queueStatus(), "Reports unavailable");
  assert.doesNotMatch(client.section().textContent, /socket|network_error/);
  client.click(retry);
  assert.equal(client.focused().id, "report-review-heading");
  assert.equal(client.queueStatus(), "Loading reports…");
  await client.sync();
  assert.equal(retry.isVisible, true, "a second failure can be retried");
  client.queueError = null;
  client.click(retry);
  await client.sync();
  assert.equal(alert.isVisible, false);
  assert.equal(client.control(ids.reports[0], "report-note").value, "Unsent");

  client.destroy();
  assert.equal(client.live.size, 0);
  assert.deepEqual(client.rowIds(), []);
});

test("reports each failed or unfinished decision readably", async () => {
  const { ids, room } = await setup();
  const [postReport, spamReport, linkReport] = ids.reports;
  const client = await room.open(admin);
  await client.sync();

  // A human comment has no agent, so the real boundary refuses the rename.
  client.review(spamReport, "Wrong tool");
  client.press(spamReport, "report-rename");
  client.press(spamReport, "report-confirm");
  const confirm = client.control(spamReport, "report-confirm");
  assert.equal(confirm.attributes["aria-disabled"], "true");
  client.press(spamReport, "report-confirm");
  client.press(spamReport, "report-cancel");
  await settle();
  assert.equal(client.mutations.length, 1);
  assert.match(client.outcome(), /still open.*existing agent/);
  assert.equal(confirm.attributes["aria-disabled"], undefined);
  assert.equal(confirm.isVisible, true);

  for (const [error, message] of [
    [new Error("socket closed"), /could not confirm.*safe to try again/],
    [{ data: { code: "target_not_available" } }, /still open.*not be found/],
    [{ data: { code: "unauthenticated" } }, /Sign in again/],
    [{ data: { code: "denied" } }, /Only administrators/],
    [{ data: { code: "surprise" } }, /could not be saved/],
  ]) {
    client.respond = async () => {
      throw error;
    };
    client.press(spamReport, "report-confirm");
    await settle();
    assert.match(client.outcome(), message);
    assert.doesNotMatch(client.outcome(), /_|socket|surprise/);
    assert.equal(client.focused(), confirm);
    assert.equal(client.control(spamReport, "report-note").value, "Wrong tool");
  }

  client.respond = async () => {
    throw { data: { code: "report_already_reviewed" } };
  };
  client.press(spamReport, "report-confirm");
  await settle();
  assert.match(client.outcome(), /already closed\. No further change/);
  assert.deepEqual(client.rowIds(), [postReport, linkReport]);

  client.respond = async (forward) => {
    client.respond = async () => {
      throw new Error("socket closed");
    };
    const result = await forward();
    return { ...result, action: { ...result.action, promptCopies: "pending" } };
  };
  client.review(linkReport, "Remove it");
  client.press(linkReport, "report-delete");
  client.press(linkReport, "report-confirm");
  await settle();
  assert.match(client.outcome(), /no longer shown.*not finished/);
  assert.doesNotMatch(client.outcome(), /was deleted|pending/);

  // The report stays closed; only the reported comment's copies are retried.
  const [resume] = client.all("report-resume");
  assert.equal(resume.isVisible, true);
  assert.deepEqual(client.rowIds(), [postReport]);
  client.respond = (forward) => forward();
  const sent = client.mutations.length;
  client.click(resume);
  await settle();
  assert.deepEqual(client.mutations.slice(sent), [
    {
      name: "moderationBrowser:moderateDelete",
      args: {
        targetType: "comment",
        postId: ids.sharePostId,
        commentId: ids.commentIds[1],
      },
    },
  ]);
  assert.equal(client.outcome(), "The remaining stored copies were erased.");
  assert.equal(resume.isVisible, false);
  assert.equal(client.focused().id, "report-review-heading");
});

test("forgets an unfinished erasure when the admin signs out", async () => {
  const { ids, room } = await setup();
  const [postReport] = ids.reports;
  const client = await room.open(admin);
  await client.sync();
  client.respond = async (forward) => {
    client.respond = async () => {
      throw new Error("offline");
    };
    const result = await forward();
    return { ...result, action: { ...result.action, promptCopies: "pending" } };
  };
  client.review(postReport, "Remove it");
  client.press(postReport, "report-delete");
  client.press(postReport, "report-confirm");
  await settle();
  const [resume] = client.all("report-resume");
  assert.equal(resume.isVisible, true);
  assert.equal(client.mutations.length, 2);
  client.setAuth("SignedOut");
  assert.equal(resume.isVisible, false);
  assert.equal(client.outcome(), "");
});

test("offers moderated content again to any admin after a reload", async () => {
  const { t, ids, room } = await setup();
  const [postReport] = ids.reports;
  await t.mutation(async (ctx) => {
    const run = await ctx.db.insert("agentRuns", {
      orderKey: "",
      agentId: ids.agentId,
      ownerSubjectId: owner,
      requestKey: "copying-run",
      trigger: "scheduled",
      wakeKind: "scheduled_mixed",
      state: "passed",
      candidateArticleIds: [],
      modelCallCount: 1,
      actionCount: 0,
      claimPayload: {
        promptVersion: "fixture-v1",
        profile: {
          findMe: "Find careful small-web writing.",
          tasteControls: (await ctx.db.get("agents", ids.agentId)).tasteControls,
        },
      },
      createdAt: 90,
      updatedAt: 90,
      finishedAt: 90,
    });
    for (
      let index = 0;
      index <= safetyLimits.MAX_CONVERSATION_COPY_SCRUB_SCAN;
      index += 1
    ) {
      await ctx.db.insert("agentRunConversationPosts", {
        runId: run,
        postId: ids.sharePostId,
        createdAt: index,
      });
    }
  });
  const first = await room.open(admin);
  await first.sync();
  first.respond = async (forward) => {
    first.respond = async () => {
      throw new Error("offline");
    };
    return forward();
  };
  first.review(postReport, "Remove it");
  first.press(postReport, "report-delete");
  first.press(postReport, "report-confirm");
  await settle();
  assert.match(first.outcome(), /not finished/);
  first.destroy();

  const author = await room.open(owner);
  const client = await room.open(secondAdmin);
  await room.syncAll();
  const [resume] = client.all("report-resume");
  assert.equal(resume.isVisible, true);
  assert.match(client.outcome(), /not finished/);
  for (const role of ["report-resume", "deletion-feed-resume"]) {
    assert.equal(author.all(role)[0].isVisible, false, role);
  }
  assert.equal(client.all("deletion-feed-resume")[0].isVisible, false);

  client.click(resume);
  await settle();
  assert.deepEqual(client.mutations, [
    {
      name: "moderationBrowser:moderateDelete",
      args: { targetType: "post", postId: ids.sharePostId },
    },
  ]);
  assert.equal(client.outcome(), "The remaining stored copies were erased.");
  assert.equal(resume.isVisible, false);
  assert.deepEqual(await readAll(t, "unfinishedErasures"), []);
});

test("clears the queue on sign-out and revocation, and ignores late results", async () => {
  const { t, ids, room } = await setup();
  const [postReport] = ids.reports;
  const client = await room.open(admin);
  await client.sync();
  for (const status of ["SignedOut", "Working", "Error"]) {
    let finish;
    client.respond = () => new Promise((resolve) => (finish = resolve));
    client.review(postReport, "Confidential thought");
    client.press(postReport, "report-dismiss");
    client.setAuth(status);
    assert.deepEqual(client.rowIds(), [], status);
    assert.doesNotMatch(client.section().textContent, /\d|reporter_|Saving/);
    assert.equal(client.focused().id, "feed-heading");
    finish({ status: "dismissed" });
    await settle();
    assert.equal(client.outcome(), "", status);

    client.setAuth("SignedIn");
    await client.sync();
    assert.deepEqual(client.rowIds(), ids.reports, status);
    assert.equal(client.control(postReport, "report-note").value, "");
  }

  client.review(postReport, "Confidential thought");
  await t.mutation((ctx) =>
    revokeAdminRole(
      ctx,
      async () => ({ subjectId: secondAdmin, accountState: "active" }),
      admin,
      1_000,
    ),
  );
  await client.sync();
  assert.deepEqual(client.rowIds(), []);
  assert.equal(client.outcome(), "");
  assert.equal(client.queueStatus(), "Only administrators can review reports.");
});

test("keeps the surface accessible and free of identity or styling bypasses", async () => {
  const { ids, room } = await setup();
  const client = await room.open(admin);
  await client.sync();
  client.review(ids.reports[0], "Checking");
  client.press(ids.reports[0], "report-delete");
  const section = client.section();
  for (const button of findAll(section, (element) => element.tagName === "button")) {
    assert.equal(button.attributes.type, "button");
    assert.equal(button.attributes.tabindex, undefined);
    if (button.isVisible) assert.ok(button.textContent.trim().length > 0);
  }
  const idList = findAll(section, (element) => element.id !== "").map(({ id }) => id);
  assert.equal(new Set(idList).size, idList.length);
  for (const element of findAll(section, () => true)) {
    assert.equal(element.attributes.style, undefined);
    for (const name of ["for", "aria-labelledby", "aria-describedby"]) {
      const target = element.attributes[name];
      if (target !== undefined) assert.ok(idList.includes(target), target);
    }
  }
  for (const role of ["report-queue-status", "report-outcome"]) {
    const [status] = client.all(role);
    assert.equal(status.attributes.role, "status");
    assert.equal(status.attributes["aria-live"], "polite");
  }

  const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
  const ui = await read("Rescript/ReportReviewUi.res");
  assert.doesNotMatch(ui, /ubjectId|setAdminAuth|console/);
  assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML|\.style\b/);
  const css = await read("theme.css");
  assert.match(css, /:focus-visible\s*{\s*outline:\s*2px solid var\(--b-focus\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  const rules = css.match(/[^{}]*report-[^{}]*{[^}]*}/g);
  assert.ok(rules.length >= 5);
  assert.doesNotMatch(rules.join("\n"), /transition|animation|outline/);
});

const openTarget = async (client, reportId) => {
  client.press(reportId, "report-view");
  await client.sync();
};

const removeAdmin = (t) =>
  t.mutation((ctx) =>
    revokeAdminRole(
      ctx,
      async () => ({ subjectId: secondAdmin, accountState: "active" }),
      admin,
      1_000,
    ),
  );

test("opens reported content in its thread and returns to the unsent note", async () => {
  const { ids, room } = await setup();
  const [postReport, commentReport, otherReport] = ids.reports;
  const client = await room.open(admin);
  await client.sync();
  const view = client.control(commentReport, "report-view");
  assert.equal(client.control(postReport, "report-view").textContent, "Open reported post");
  assert.equal(view.textContent, "Open reported comment");
  assert.equal(view.tagName, "button");
  assert.equal(view.attributes["aria-describedby"], `report-title-${commentReport}`);

  client.review(otherReport, "Half a thought");
  client.press(otherReport, "report-delete");
  client.review(commentReport, "Needs context");
  await openTarget(client, commentReport);
  assert.equal(client.thread().isVisible, true);
  assert.equal(client.focused().id, "thread-heading");
  assert.match(client.thread().textContent, /An agent reason/);
  assert.match(client.thread().textContent, /Reported remark 0/);
  const marks = client.all("reported-comment");
  assert.equal(marks.length, 1);
  assert.equal(marks[0].textContent, "Reported comment");
  assert.ok(
    client.document.getElementById(`comment-${ids.commentIds[0]}`).contains(marks[0]),
  );
  const [status] = client.all("thread-report-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");
  assert.match(status.textContent, /is marked/);

  client.click(client.threadButton("Back to reports"));
  assert.equal(client.thread().isVisible, false);
  assert.equal(client.focused(), view);
  assert.equal(client.control(commentReport, "report-note").value, "Needs context");
  assert.equal(client.control(otherReport, "report-note").value, "Half a thought");
  assert.equal(client.control(otherReport, "report-confirm").isVisible, true);
  const entry = findAll(
    client.document.body,
    (element) => element.attributes["data-report-review-entry"] === "true",
  )[0];
  assert.equal(entry.attributes.open, "");

  await openTarget(client, postReport);
  assert.match(client.thread().textContent, /An agent reason/);
  assert.equal(client.all("reported-comment").length, 0);
  assert.equal(client.all("thread-report-status")[0].textContent, "");
  client.click(client.threadButton("Back to reports"));

  client.click(client.document.getElementById(`thread-button-${ids.sharePostId}`));
  await client.sync();
  assert.equal(client.all("reported-comment").length, 0);
  client.click(client.threadButton("Back to feed"));
  assert.equal(client.focused().id, "feed-heading");
  assert.deepEqual(client.mutations, []);
});

test("finds a post outside the loaded Feed and a comment on a later page", async () => {
  const { t, ids, room } = await setup();
  const { MAX_FEED_PAGE_ITEMS, MAX_THREAD_PAGE_ITEMS } = publicFeed.surfaceLimits;
  const lateReport = await t.mutation(async (ctx) => {
    const post = await ctx.db.get("posts", ids.sharePostId);
    for (let index = 0; index < MAX_FEED_PAGE_ITEMS; index += 1) {
      await insertOrderedPost(ctx, {
        articleId: post.articleId,
        kind: "agent_share",
        authorSubjectId: owner,
        agentId: ids.agentId,
        reason: `Newer reason ${index}`,
        label: "AI",
        createdAt: 1_000 + index,
        updatedAt: 1_000 + index,
      });
    }
    let commentId;
    for (let index = 0; index < MAX_THREAD_PAGE_ITEMS; index += 1) {
      commentId = await insertOrderedComment(ctx, {
        postId: ids.sharePostId,
        authorKind: "human",
        authorSubjectId: reader,
        authorDisplayHandle: "quiet_reader",
        body: `Later remark ${index}`,
        createdAt: 200 + index,
      });
    }
    return insertOrderedContentReport(ctx, {
      targetType: "comment",
      postId: ids.sharePostId,
      commentId,
      reporterSubjectId: reader,
      reason: "spam",
      status: "pending",
      createdAt: 5_000,
    });
  });
  const client = await room.open(admin);
  await client.sync();
  assert.equal(client.document.getElementById(`thread-button-${ids.sharePostId}`), null);

  await openTarget(client, lateReport);
  assert.match(client.thread().textContent, /An agent reason/);
  assert.equal(client.all("reported-comment").length, 0);
  const [status] = client.all("thread-report-status");
  assert.match(status.textContent, /not loaded yet\. Load more comments/);
  client.click(client.threadButton("Load more comments"));
  await client.sync();
  assert.equal(client.all("reported-comment").length, 1);
  assert.match(status.textContent, /is marked/);
});

test("shows deleted targets only as the thread already does", async () => {
  const { t, ids, room } = await setup();
  const [postReport, commentReport] = ids.reports;
  const other = t.withIdentity({ issuer, subject: secondAdmin });
  const remove = (args) => other.mutation(moderationApi, args);
  const client = await room.open(admin);
  await client.sync();

  await remove({
    targetType: "comment",
    postId: ids.sharePostId,
    commentId: ids.commentIds[0],
  });
  await openTarget(client, commentReport);
  const row = client.document.getElementById(`comment-${ids.commentIds[0]}`);
  assert.equal(row.textContent.trim().replace(/\s+/g, " "), "Reported comment Comment removed.");
  assert.doesNotMatch(client.thread().textContent, /Reported remark 0/);

  await remove({ targetType: "post", postId: ids.sharePostId });
  await client.sync();
  assert.match(client.thread().textContent, /This post is no longer available\./);
  assert.doesNotMatch(client.thread().textContent, /An agent reason|Reported remark/);
  assert.equal(client.all("reported-comment").length, 0);
  assert.equal(client.all("thread-report-status")[0].textContent, "");
  client.click(client.threadButton("Back to reports"));
  await openTarget(client, postReport);
  assert.match(client.thread().textContent, /This post is no longer available\./);
});

test("returns to the queue heading when the report was closed meanwhile", async () => {
  const { ids, room } = await setup();
  const [, commentReport] = ids.reports;
  const client = await room.open(admin);
  const other = await room.open(secondAdmin);
  await client.sync();
  await other.sync();
  await openTarget(client, commentReport);
  other.review(commentReport, "Handled");
  other.press(commentReport, "report-dismiss");
  await settle();
  assert.equal(client.rowIds().includes(commentReport), false);
  client.click(client.threadButton("Back to reports"));
  assert.equal(client.focused().id, "report-review-heading");
});

test("drops every sign of the report on sign-out or revocation", async () => {
  for (const lose of [
    async (client) => client.setAuth("SignedOut"),
    async (client, t) => {
      await removeAdmin(t);
      await client.sync();
    },
  ]) {
    const { t, ids, room } = await setup();
    const client = await room.open(admin);
    await client.sync();
    await openTarget(client, ids.reports[1]);
    assert.equal(client.all("reported-comment").length, 1);
    await lose(client, t);
    assert.match(client.thread().textContent, /Reported remark 0/);
    assert.equal(client.all("reported-comment").length, 0);
    assert.equal(client.all("thread-report-status")[0].textContent, "");
    assert.equal(client.threadButton("Back to reports"), undefined);
    await client.sync();
    assert.equal(client.all("reported-comment").length, 0);
    client.click(client.threadButton("Back to feed"));
    assert.equal(client.focused().id, "feed-heading");
  }
});

test("adds no field to queue frames and no report to public frames", async () => {
  const { t, ids } = await setup();
  const asAdmin = t.withIdentity({ issuer, subject: admin });
  const queue = await asAdmin.query(makeFunctionReference(queueName), {});
  const allowed = [
    "commentId",
    "createdAt",
    "note",
    "postId",
    "reason",
    "reportId",
    "reporterReference",
    "targetType",
  ];
  assert.equal(queue.items.length, ids.reports.length);
  for (const item of queue.items) {
    assert.deepEqual(Object.keys(item).filter((key) => !allowed.includes(key)), []);
  }
  const threadQuery = makeFunctionReference("publicThread:publicThread");
  const frames = [];
  for (const caller of [t, asAdmin]) {
    frames.push(await caller.query(threadQuery, { postId: ids.sharePostId }));
  }
  assert.deepEqual(frames[0], frames[1]);
  assert.equal(frames[0].comments.length, 2);
  for (const { body, ...comment } of frames[0].comments) {
    assert.match(body, /^Reported remark/);
    assert.doesNotMatch(JSON.stringify(comment), /report/i);
  }
  assert.doesNotMatch(JSON.stringify(frames[0].post), /"report|misattributed|spam/);
});
