import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../.artifacts/convex/schema.mjs";
import { makeConvexAbusePolicySource } from "../lib/es6/src/Rescript/AbusePolicySource.res.mjs";
import { makeConvexAdminGrantSource } from "../lib/es6/src/Rescript/AdminGrantSource.res.mjs";
import { makeConvexAdminThemeSource } from "../lib/es6/src/Rescript/AdminThemeSource.res.mjs";
import { makeConvexReadingRoomSource } from "../lib/es6/src/Rescript/ConvexReadingRoomSource.res.mjs";
import { makeConvexImportProgressSource } from "../lib/es6/src/Rescript/ImportProgressSource.res.mjs";
import { makeConvexModelControlsSource } from "../lib/es6/src/Rescript/ModelControlsSource.res.mjs";
import { makeConvexModerationSource } from "../lib/es6/src/Rescript/ModerationSource.res.mjs";
import { mountReadingRoom } from "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs";
import { makeConvexRunQueueSource } from "../lib/es6/src/Rescript/RunQueueSource.res.mjs";
import { makeConvexShelfSource } from "../lib/es6/src/Rescript/ShelfSource.res.mjs";
import { makeConvexSuggestionSource } from "../lib/es6/src/Rescript/SuggestionSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const artifacts = new URL("../.artifacts/convex/", import.meta.url);
const modules = { "_generated/api.js": async () => ({}) };
for (const file of await readdir(artifacts)) {
  if (/^\w+\.mjs$/.test(file)) {
    modules[file.replace(".mjs", ".js")] = () => import(new URL(file, artifacts));
  }
}
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const revokedAdmin = "user_01recordedrevoked";
const reader = "user_01recordedreader";
const accessQuery = "abusePolicyBrowser:currentPolicy";
const panelTitles = [
  "Theme editor (admin)",
  "Report review (admin)",
  "Source suggestions (admin)",
  "Shelf records (admin)",
  "Community limits (admin)",
  "Model controls (admin)",
  "Model runs (admin)",
];

/** Like a browser, a hidden or detached element can neither take nor keep focus. */
class FakeElement {
  constructor(tagName, ownerDocument) {
    Object.assign(this, { tagName, ownerDocument, parent: null, children: [] });
    Object.assign(this, { attributes: {}, ownText: "", value: "", listeners: {} });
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
  get isShown() {
    if (this.attributes.hidden !== undefined) return false;
    return this.parent === null ? this === this.ownerDocument.body : this.parent.isShown;
  }
  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
  }
  remove() {
    if (this.parent === null) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, before) {
    child.remove();
    const index = before === null ? this.children.length : this.children.indexOf(before);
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
    this.listeners[name] = listener;
  }
  focus() {
    const focusable =
      ["button", "input", "select", "summary", "textarea"].includes(this.tagName) ||
      this.attributes.tabindex !== undefined;
    if (focusable && this.isShown) this.ownerDocument.focused = this;
  }
}

const all = (element) => [element, ...element.children.flatMap(all)];
const settle = async () => {
  for (let turn = 0; turn < 30; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const as = (t, subject) => (subject === null ? t : t.withIdentity({ issuer, subject }));
const setGrant = (t, subjectId, state) =>
  t.run(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const grant = grants.find((row) => row.subjectId === subjectId);
    if (grant !== undefined) await ctx.db.delete("principalRoles", grant._id);
    await ctx.db.insert("principalRoles", {
      subjectId,
      role: "admin",
      state,
      grantSource: "admin_action",
      grantedBy: admin,
      ...(state === "revoked" ? { revokedAt: 2, revokedBy: admin } : {}),
      createdAt: 1,
    });
  });
const setup = async () => {
  const t = convexTest(schema, modules);
  await setGrant(t, admin, "active");
  await setGrant(t, revokedAdmin, "revoked");
  return t;
};

const openRooms = [];

/** The reading room with every admin panel, over the real published queries. */
const openRoom = async (t, subject, initialAuth = subject === null ? "SignedOut" : "SignedIn") => {
  const document = {
    focused: null,
    createElement: (tagName) => new FakeElement(tagName, document),
    getElementById: (id) => all(document.body).find((element) => element.id === id) ?? null,
    get activeElement() {
      return document.focused?.isShown ? document.focused : document.body;
    },
  };
  document.body = new FakeElement("body", document);
  globalThis.document = document;

  let auth = initialAuth;
  const listeners = new Set();
  const live = new Set();
  const subscribeAuth = (listener) => {
    listeners.add(listener);
    listener(auth);
    return () => listeners.delete(listener);
  };
  const forbidden = async (reference) =>
    assert.fail(`showing the panels must not call ${getFunctionName(reference)}`);
  const client = {
    onUpdate(query, args, onValue, onError) {
      const entry = { name: getFunctionName(query), query, args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    mutation: forbidden,
    action: forbidden,
    query: (reference, args) => {
      assert.equal(getFunctionName(reference), "adminThemes:listThemeVersions");
      return as(t, auth === "SignedIn" ? subject : null).query(reference, args);
    },
    setAuth() {},
    subscribeToConnectionState: () => () => {},
    close: async () => {},
  };
  const root = document.body.appendChild(document.createElement("main"));
  const handle = mountReadingRoom(
    root,
    { ...makeConvexReadingRoomSource(client, client), subscribeAuth },
    makeConvexAdminThemeSource(client),
    undefined,
    makeConvexModerationSource(client, subscribeAuth),
    undefined,
    undefined,
    makeConvexAbusePolicySource(client, subscribeAuth),
    makeConvexModelControlsSource(client, subscribeAuth),
    makeConvexRunQueueSource(client, subscribeAuth),
    undefined,
    undefined,
    undefined,
    makeConvexImportProgressSource(client, subscribeAuth),
    makeConvexAdminGrantSource(client, subscribeAuth),
    makeConvexShelfSource(client, subscribeAuth),
    makeConvexSuggestionSource(client, subscribeAuth),
  );
  const summaries = () => all(root).filter((element) => element.tagName === "summary");
  const room = {
    root,
    document,
    handle,
    live,
    summary: (title) => summaries().find((element) => element.textContent === title),
    shownTitles: () =>
      summaries()
        .filter((element) => element.isShown)
        .map((element) => element.textContent),
    /** Everything on screen that names an admin or sits inside an admin panel or group. */
    shownAdminParts: () => {
      const panels = [
        ...summaries().map((element) => element.parent),
        ...all(root).filter((element) => element.attributes.class === "admin-group"),
      ];
      return all(root).filter(
        (element) =>
          element.isShown &&
          (/\badmin\b/i.test(element.ownText) || panels.some((panel) => panel.contains(element))),
      );
    },
    focusedId: () => document.activeElement.id,
    setAuth: (next) => {
      auth = next;
      for (const listener of [...listeners]) listener(next);
    },
    sync: async () => {
      for (let changed = true; changed; ) {
        const current = [...live];
        const outcomes = [];
        for (const { query, args } of current) {
          outcomes.push(
            await as(t, auth === "SignedIn" ? subject : null)
              .query(query, args)
              .then(
                (value) => ({ value }),
                (error) => ({
                  error: {
                    data: typeof error.data === "string" ? JSON.parse(error.data) : error.data,
                  },
                }),
              ),
          );
        }
        // Convex delivers one change to every listener in the order they subscribed.
        for (const [index, entry] of current.entries()) {
          if (!live.has(entry)) continue;
          if ("value" in outcomes[index]) entry.onValue(outcomes[index].value);
          else entry.onError(outcomes[index].error);
        }
        changed = [...live].some((entry) => !current.includes(entry));
      }
      await settle();
    },
  };
  openRooms.push(room);
  return room;
};

const panelTest = (name, body) =>
  test(name, async () => {
    const original = { fetch: globalThis.fetch, document: globalThis.document };
    const originalClientId = process.env.WORKOS_CLIENT_ID;
    process.env.WORKOS_CLIENT_ID = clientId;
    let networkCalls = 0;
    globalThis.fetch = async () => {
      networkCalls += 1;
      throw new Error("network access is forbidden in admin panel tests");
    };
    try {
      await body();
      assert.equal(networkCalls, 0);
      assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
    } finally {
      // An open room keeps a timer for the next UTC day.
      for (const room of openRooms.splice(0)) room.handle.destroy();
      Object.assign(globalThis, original);
      if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
      else process.env.WORKOS_CLIENT_ID = originalClientId;
    }
  });

panelTest("signed-out visitors and readers see no admin title or control", async () => {
  const t = await setup();
  for (const [subject, auth] of [
    [null, "SignedOut"],
    [reader, "SignedIn"],
    [revokedAdmin, "SignedIn"],
    [admin, "SignedOut"],
    [admin, "Working"],
    [admin, "Error"],
  ]) {
    const room = await openRoom(t, subject, auth);
    assert.deepEqual(room.shownAdminParts(), [], `${subject} ${auth} before an answer`);
    await room.sync();
    assert.deepEqual(room.shownAdminParts(), [], `${subject} ${auth}`);
    room.handle.destroy();
  }
});

panelTest("an admin gets all seven panels, but only once the server has answered", async () => {
  const room = await openRoom(await setup(), admin);
  assert.deepEqual(room.shownAdminParts(), []);
  await room.sync();
  assert.deepEqual(room.shownTitles(), panelTitles);
  for (const title of panelTitles) {
    assert.equal(room.summary(title).parent.attributes.open, undefined, `${title} starts closed`);
  }
});

panelTest("an administrator's controls form one group at the end of the room, below the Library", async () => {
  const room = await openRoom(await setup(), admin);
  await room.sync();
  const children = room.root.children;
  const group = children.at(-1);
  assert.equal(group.attributes.class, "admin-group");
  assert.equal(group.children[0].textContent, "Administration");
  const library = room.document.getElementById("library-heading").parent;
  const readersColumn = children.slice(children.indexOf(library) + 1, -1);
  assert.ok(readersColumn.length > 0, "the reader's sections sit between the Library and the group");
  for (const title of panelTitles) {
    const summary = room.summary(title);
    assert.ok(group.contains(summary), `${title} sits in the admin group`);
    assert.equal(
      readersColumn.some((element) => element.contains(summary)),
      false,
      `${title} is not in the reader's column`,
    );
  }
  assert.ok(group.contains(room.document.getElementById("import-progress-heading")));
  assert.equal(children.filter((element) => element.attributes.class === "admin-group").length, 1);
});

panelTest("a reader's page carries no admin group, heading, or panel", async () => {
  const room = await openRoom(await setup(), reader);
  await room.sync();
  const group = room.root.children.at(-1);
  assert.equal(group.attributes.class, "admin-group");
  assert.equal(group.isShown, false);
  assert.equal(room.document.getElementById("admin-group-heading").isShown, false);
  assert.deepEqual(room.shownAdminParts(), []);
});

panelTest("a failed check shows nothing, and a later one keeps the last answer", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  const failChecks = () => {
    for (const entry of [...room.live]) {
      if (entry.name === accessQuery) entry.onError(new Error("server error"));
    }
  };
  failChecks();
  assert.deepEqual(room.shownTitles(), []);
  await room.sync();
  failChecks();
  assert.deepEqual(room.shownTitles(), panelTitles);
});

panelTest("a grant shows the panels to a reader whose page is already open", async () => {
  const t = await setup();
  const room = await openRoom(t, reader);
  await room.sync();
  assert.deepEqual(room.shownTitles(), []);
  room.document.getElementById("feed-heading").focus();
  await setGrant(t, reader, "active");
  await room.sync();
  assert.deepEqual(room.shownTitles(), panelTitles);
  assert.equal(room.focusedId(), "feed-heading", "new panels do not take focus");
  const editor = room.summary("Theme editor (admin)").parent;
  const button = (label) =>
    all(editor).find((element) => element.tagName === "button" && element.textContent === label);
  assert.equal(button("Save draft").attributes.disabled, undefined, "the editor is usable");
});

panelTest("sign-out and revocation hide every panel and ignore late answers", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  await room.sync();
  const earlier = [...room.live].filter((entry) => entry.name === accessQuery);
  const answer = await as(t, admin).query(earlier[0].query, {});

  room.setAuth("SignedOut");
  assert.deepEqual(room.shownAdminParts(), []);
  for (const entry of earlier) entry.onValue(answer);
  assert.deepEqual(room.shownAdminParts(), []);

  room.setAuth("SignedIn");
  assert.deepEqual(room.shownAdminParts(), [], "a new session waits for its own answer");
  await room.sync();
  assert.deepEqual(room.shownTitles(), panelTitles);

  await setGrant(t, admin, "revoked");
  await room.sync();
  assert.deepEqual(room.shownAdminParts(), []);

  await setGrant(t, admin, "active");
  await room.sync();
  const last = [...room.live].filter((entry) => entry.name === accessQuery);
  room.handle.destroy();
  for (const entry of last) entry.onValue(answer);
  assert.deepEqual(room.shownTitles(), []);
});

panelTest("focus leaves a panel that is hidden, and stays put otherwise", async () => {
  for (const end of ["sign-out", "revocation"]) {
    for (const title of panelTitles) {
      const t = await setup();
      const room = await openRoom(t, admin);
      await room.sync();
      const lose = async () => {
        if (end === "sign-out") {
          room.setAuth("SignedOut");
        } else {
          await setGrant(t, admin, "revoked");
          await room.sync();
        }
      };
      const panel = room.summary(title).parent;
      const control =
        all(panel).find(
          (element) => ["button", "input", "select"].includes(element.tagName) && element.isShown,
        ) ?? room.summary(title);
      control.focus();
      assert.equal(room.document.activeElement, control, title);
      await lose();
      assert.equal(room.focusedId(), "feed-heading", `${title} ${end}`);
    }
  }
  const threaded = await openRoom(await setup(), admin);
  await threaded.sync();
  const feed = [...threaded.live].find((entry) => entry.name === "publicFeed:publicFeed");
  const empty = await as(convexTest(schema, modules), null).query(feed.query, feed.args);
  feed.onValue({
    ...empty,
    items: [
      {
        postId: "post-1",
        label: "Editor-curated",
        kind: "editor_curated",
        article: {
          articlePublicId: "0000000000000001",
          title: "Synthetic title",
          sourceUrl: "https://example.com/1",
          sourceName: "Synthetic Source",
          domain: "example.com",
        },
        createdAt: 1,
      },
    ],
  });
  threaded.document.getElementById("thread-button-post-1").listeners.click({});
  threaded.summary("Model runs (admin)").focus();
  threaded.setAuth("SignedOut");
  assert.equal(threaded.focusedId(), "thread-heading", "the feed is hidden behind a thread");

  const room = await openRoom(await setup(), admin);
  await room.sync();
  const outside = room.document.body.appendChild(room.document.createElement("button"));
  outside.focus();
  room.setAuth("SignedOut");
  assert.equal(room.document.activeElement, outside);
});
