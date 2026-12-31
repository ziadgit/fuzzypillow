import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import * as abusePolicyBrowser from "../.artifacts/convex/abusePolicyBrowser.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as workosAuth from "../.artifacts/convex/workosAuth.mjs";
import { isWorkOsUserId } from "../.artifacts/convex/workosProtocol.mjs";
import { makeConvexAdminGrantSource } from "../lib/es6/src/Rescript/AdminGrantSource.res.mjs";
import { isUserId } from "../lib/es6/src/Rescript/AdminGrantUi.res.mjs";
import { mountReadingRoom } from "../lib/es6/src/Rescript/ReadingRoomUi.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "abusePolicyBrowser.js": async () => abusePolicyBrowser,
  "workosAuth.js": async () => workosAuth,
};
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const reader = "user_01recordedreader";
const closed = "user_01recordedclosed";
const missing = "user_01recordedmissing";
const usersUrl = "https://api.workos.com/user_management/users/";
const denial = /^No one was made an admin\. The user ID may be wrong, the account may be closed, or the check may have failed\./;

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
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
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
      ["button", "input"].includes(this.tagName) || this.attributes.tabindex !== undefined;
    if (focusable && this.isShown) this.ownerDocument.focused = this;
  }
  click() {
    assert.ok(this.isShown, `${this.textContent} must be visible to be clicked`);
    this.focus();
    this.listeners.click({ type: "click", preventDefault() {} });
  }
}

const all = (element) => [element, ...element.children.flatMap(all)];
const settle = async () => {
  for (let turn = 0; turn < 30; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
const as = (t, subject) => (subject === null ? t : t.withIdentity({ issuer, subject }));
const grants = (t) => t.run((ctx) => ctx.db.query("principalRoles").take(20));

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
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
  });
  return t;
};

/** The whole reading room over the real published functions. */
const openRoom = async (t, subject, initialAuth = "SignedIn", form = "admin-grant") => {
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
  const idle = () => () => {};
  const source = {
    subscribeFeed: idle,
    subscribeLibrary: idle,
    subscribeThread: idle,
    subscribePublishedTheme: idle,
    subscribeStatus: idle,
    submitComment: async () => ({ ok: false }),
    subscribeAuth,
    initializeAuth: async () => {},
    signIn: async () => {},
    signOut() {},
    close() {},
  };
  const room = { document, live, sent: [], respond: (forward) => forward() };
  const client = {
    onUpdate(query, args, onValue, onError) {
      assert.equal(getFunctionName(query), "abusePolicyBrowser:currentPolicy");
      const entry = { query, args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    action(reference, args) {
      room.sent.push([getFunctionName(reference), args]);
      return room.respond(() => as(t, subject).action(reference, args));
    },
    mutation(reference, args) {
      room.sent.push([getFunctionName(reference), args]);
      return room.respond(() => as(t, subject).mutation(reference, args));
    },
  };
  const root = document.body.appendChild(document.createElement("main"));
  room.handle = mountReadingRoom(
    root,
    source,
    ...Array(mountReadingRoom.length - 6).fill(undefined),
    makeConvexAdminGrantSource(client, subscribeAuth),
  );
  const role = (name) =>
    all(document.body).find(
      (element) => element.attributes["data-role"] === `${form}-${name}`,
    );
  Object.assign(room, {
    byId: document.getElementById,
    section: () => document.getElementById(`${form}-heading`).parent,
    input: () => document.getElementById(`${form}-user`),
    problem: () => document.getElementById(`${form}-error`).textContent,
    status: () => role("status").textContent,
    open: () => role("open"),
    confirm: () => role("confirm"),
    cancel: () => role("cancel"),
    listenerCount: () => listeners.size,
    setAuth: (next) => {
      auth = next;
      for (const listener of [...listeners]) listener(next);
    },
    sync: async () => {
      for (const entry of [...live]) {
        await as(t, subject)
          .query(entry.query, entry.args)
          .then(entry.onValue, ({ data }) =>
            entry.onError({ data: typeof data === "string" ? JSON.parse(data) : data }),
          );
      }
    },
    ask: (userId) => {
      room.input().value = userId;
      room.open().click();
    },
    submit: async (userId) => {
      room.ask(userId);
      room.confirm().click();
      await settle();
    },
  });
  await room.sync();
  return room;
};

let lookups;
let workOsAnswer;
/**
 * The suites share one process, and hooks in other files block the network
 * before every test, so the WorkOS lookup is scripted inside each test body.
 */
const grantTest = (name, body) =>
  test(name, async () => {
    const original = { fetch: globalThis.fetch, document: globalThis.document };
    const env = ["WORKOS_CLIENT_ID", "WORKOS_API_KEY"].map((key) => [key, process.env[key]]);
    process.env.WORKOS_CLIENT_ID = clientId;
    process.env.WORKOS_API_KEY = "recorded-key-vector";
    lookups = [];
    workOsAnswer = (userId) =>
      userId === missing
        ? Response.json({ message: "not found" }, { status: 404 })
        : Response.json({ object: "user", id: userId });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, "GET");
      assert.ok(request.url.startsWith(usersUrl), "only the WorkOS user lookup is scripted");
      const userId = request.url.slice(usersUrl.length);
      lookups.push(userId);
      return workOsAnswer(userId);
    };
    try {
      await body();
      assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
    } finally {
      Object.assign(globalThis, original);
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

grantTest("an admin makes one existing user an admin, and a repeat changes nothing", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  room.ask(`  ${reader} `);
  assert.deepEqual(room.sent, [], "asking sends nothing");
  assert.equal(room.byId("admin-grant-question").textContent, `Make ${reader} an admin?`);
  assert.equal(room.document.activeElement, room.cancel());
  assert.equal(room.input().isShown, false, "the ID cannot change under the question");

  room.confirm().click();
  assert.match(room.status(), /^Adding the admin/);
  await settle();
  assert.equal(room.status(), `${reader} is now an admin.`);
  assert.deepEqual(room.sent, [["workosAuth:grantWorkOsAdmin", { subjectId: reader }]]);
  assert.deepEqual(lookups, [reader]);
  assert.equal(room.input().value, "");
  assert.equal(room.document.activeElement, room.input());
  const stored = await grants(t);
  assert.equal(stored.length, 2);
  assert.deepEqual(
    [stored[1].subjectId, stored[1].state, stored[1].grantSource, stored[1].grantedBy],
    [reader, "active", "admin_action", admin],
  );

  await room.submit(reader);
  assert.equal(room.status(), `${reader} was already an admin. Nothing changed.`);
  assert.deepEqual(await grants(t), stored);

  const added = await openRoom(t, reader);
  assert.ok(added.section().isShown, "the new admin has the control too");
});

grantTest("every denial reads the same and writes nothing", async () => {
  const t = await setup();
  const before = await grants(t);
  const room = await openRoom(t, admin);
  const seen = new Set();
  const tryDenied = async (userId) => {
    await room.submit(userId);
    assert.match(room.status(), denial);
    assert.ok(!room.status().includes(userId));
    seen.add(room.status());
    assert.equal(room.document.activeElement, room.input());
    assert.equal(room.input().value, userId, "the ID stays, ready to correct");
  };
  await tryDenied(missing);
  await tryDenied(closed);
  workOsAnswer = () => Response.json({ message: "synthetic outage" }, { status: 401 });
  await tryDenied(reader);
  delete process.env.WORKOS_API_KEY;
  await tryDenied(reader);
  assert.equal(seen.size, 1);
  assert.deepEqual(await grants(t), before);
});

grantTest("a mistyped ID is caught before a request, by the server's own rule", async () => {
  const room = await openRoom(await setup(), admin);
  for (const value of ["", "reader@example.com", "user_", "user_a b", `user_${"a".repeat(121)}`]) {
    assert.equal(isUserId(value), isWorkOsUserId(value), value);
    room.ask(value);
    assert.match(room.problem(), /^Enter a user ID/);
    assert.equal(room.input().attributes["aria-invalid"], "true");
    assert.equal(room.document.activeElement, room.input());
    assert.equal(room.confirm().isShown, false);
  }
  for (const value of [reader, `user_${"a".repeat(120)}`]) {
    assert.equal(isUserId(value), isWorkOsUserId(value), value);
  }
  room.ask(reader);
  assert.equal(room.problem(), "");
  assert.equal(room.input().attributes["aria-invalid"], undefined);
  assert.deepEqual(room.sent, []);
});

grantTest("cancelling sends nothing and keeps the typed ID", async () => {
  const room = await openRoom(await setup(), admin);
  room.ask(reader);
  room.cancel().click();
  assert.equal(room.confirm().isShown, false);
  assert.equal(room.document.activeElement, room.open());
  assert.equal(room.input().value, reader);
  assert.equal(room.status(), "");
  assert.deepEqual(room.sent, []);
});

grantTest("an unconfirmed request keeps the question open for a safe retry", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  // The grant lands, but its answer is lost.
  room.respond = async (forward) => {
    await forward();
    throw new Error("socket closed");
  };
  await room.submit(reader);
  for (const [error, expected] of [
    [null, /could not confirm.*safe to try again/],
    [{ data: { code: "surprise" } }, /could not confirm.*safe to try again/],
    [{ data: { code: "unauthenticated" } }, /^Sign in again/],
  ]) {
    if (error !== null) {
      room.respond = () => Promise.reject(error);
      room.confirm().click();
      await settle();
    }
    assert.match(room.status(), expected);
    assert.doesNotMatch(room.status(), /socket|surprise/);
    assert.equal(room.document.activeElement, room.confirm());
    assert.equal(room.confirm().attributes["aria-disabled"], undefined);
  }
  room.respond = (forward) => forward();
  room.confirm().click();
  await settle();
  assert.match(room.status(), /was already an admin/);
  assert.equal((await grants(t)).length, 2);
});

grantTest("one request runs at a time and it leaves moved focus alone", async () => {
  const room = await openRoom(await setup(), admin);
  let finish;
  room.respond = () => new Promise((resolve) => (finish = resolve));
  room.ask(reader);
  room.confirm().click();
  for (const button of [room.confirm(), room.cancel()]) {
    assert.equal(button.attributes["aria-disabled"], "true");
    assert.equal(button.attributes.disabled, undefined);
    button.click();
  }
  assert.equal(room.sent.length, 1);
  room.byId("feed-heading").focus();
  finish({ allowed: true, state: "inserted" });
  await settle();
  assert.match(room.status(), /is now an admin/);
  assert.equal(room.document.activeElement.id, "feed-heading");
});

grantTest("only an active admin ever sees the control", async () => {
  const t = await setup();
  for (const [subject, auth] of [
    [reader, "SignedIn"],
    [closed, "SignedIn"],
    [admin, "SignedOut"],
    [admin, "Working"],
    [admin, "Error"],
  ]) {
    const room = await openRoom(t, subject, auth);
    assert.equal(room.section().isShown, false, `${subject} ${auth}`);
    assert.equal(room.live.size > 0, auth === "SignedIn");
  }
});

grantTest("sign-out and lost access clear the control, and a late result is ignored", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  const assertCleared = () => {
    assert.equal(room.section().isShown, false);
    assert.ok(!room.section().textContent.includes(reader));
    assert.equal(room.input().value, "");
    assert.equal(room.status(), "");
  };
  let finish;
  room.respond = () => new Promise((resolve) => (finish = resolve));

  room.ask(reader);
  room.confirm().click();
  room.setAuth("SignedOut");
  assertCleared();
  assert.equal(room.document.activeElement.id, "feed-heading");
  finish({ allowed: true, state: "inserted" });
  await settle();
  assertCleared();

  room.setAuth("SignedIn");
  await room.sync();
  assert.ok(room.open().isShown, "a new session starts from the beginning");
  assert.equal(room.confirm().isShown, false);

  room.ask(reader);
  room.confirm().click();
  await t.run(async (ctx) => {
    const [grant] = await ctx.db.query("principalRoles").take(1);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 2,
      revokedBy: admin,
    });
  });
  await room.sync();
  assertCleared();
  finish({ allowed: true, state: "inserted" });
  await settle();
  assertCleared();

  const listenersBefore = room.listenerCount();
  assert.ok(listenersBefore > 0);
  room.handle.destroy();
  assert.equal(room.listenerCount(), 0);
  assert.equal(room.live.size, 0);
});

grantTest("a revoked admin's request is refused by the server", async () => {
  const t = await setup();
  const room = await openRoom(t, admin);
  room.ask(reader);
  await t.run(async (ctx) => {
    const [grant] = await ctx.db.query("principalRoles").take(1);
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 2,
      revokedBy: admin,
    });
  });
  room.confirm().click();
  await settle();
  assert.match(room.status(), denial);
  assert.deepEqual(lookups, [], "no lookup happens for someone who is not an admin");
  assert.equal((await grants(t)).length, 1);
});

grantTest("the control is named, labeled, and wired into the app", async () => {
  const room = await openRoom(await setup(), admin);
  const labels = all(room.section()).filter((element) => element.tagName === "label");
  assert.deepEqual(
    labels.map((label) => [label.attributes.for, label.textContent]),
    [["admin-grant-user", "WorkOS user ID of the new admin"]],
  );
  for (const id of room.input().attributes["aria-describedby"].split(" ")) {
    assert.ok(room.byId(id), id);
  }
  room.ask(reader);
  const group = room.confirm().parent;
  assert.equal(group.attributes.role, "group");
  assert.match(room.byId(group.attributes["aria-labelledby"]).textContent, /an admin\?$/);
  assert.match(
    room.byId(group.attributes["aria-describedby"]).textContent,
    /everything you can do as an admin.*adding or removing admins/,
  );
  const buttons = all(room.section()).filter((element) => element.tagName === "button");
  assert.equal(new Set(buttons.map((button) => button.textContent)).size, 3);
  for (const button of buttons) assert.equal(button.attributes.type, "button");
  const status = all(room.section()).find((element) => element.attributes.role === "status");
  assert.equal(status.attributes["aria-live"], "polite");

  const read = (name) =>
    readFile(new URL(`../src/Rescript/${name}.res`, import.meta.url), "utf8");
  assert.match(await read("App"), /~adminGrantSource=Some\(source\.adminGrant\)/);
  assert.match(await read("AdminGrantSource"), /"workosAuth:grantWorkOsAdmin"/);
  assert.doesNotMatch(await read("AdminGrantUi"), /ubjectId|innerHTML|setTimeout|console/);
});

const removalDenial = /^No admin was removed\. The user ID may be wrong, or this person may no longer be an admin\./;
const openRemoval = (t, subject, auth = "SignedIn") => openRoom(t, subject, auth, "admin-removal");
const setupTwoAdmins = async () => {
  const t = await setup();
  await t.run((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: reader,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 2,
    }),
  );
  return t;
};
const states = async (t) => (await grants(t)).map((grant) => [grant.subjectId, grant.state]);

grantTest("an admin removes another admin after confirming", async () => {
  const t = await setupTwoAdmins();
  const room = await openRemoval(t, admin);
  room.ask(` ${reader} `);
  assert.deepEqual(room.sent, []);
  assert.equal(room.byId("admin-removal-question").textContent, `Remove ${reader} as an admin?`);
  assert.equal(room.document.activeElement, room.cancel());
  assert.equal(room.byId("admin-grant-user").isShown, true, "the other form is left alone");
  room.cancel().click();
  assert.equal(room.document.activeElement, room.open());
  assert.deepEqual(room.sent, []);

  await room.submit(reader);
  assert.equal(room.status(), `${reader} is no longer an admin.`);
  assert.deepEqual(room.sent, [["workosAuth:revokeWorkOsAdmin", { subjectId: reader }]]);
  assert.equal(room.input().value, "");
  assert.equal(room.document.activeElement, room.input());
  assert.deepEqual(await states(t), [
    [admin, "active"],
    [reader, "revoked"],
  ]);
  await room.sync();
  assert.ok(room.section().isShown);
  assert.equal((await openRemoval(t, reader)).section().isShown, false);
  assert.deepEqual(lookups, []);
});

grantTest("removing one's own role clears both controls, whichever answer comes first", async () => {
  for (const frameFirst of [true, false]) {
    const t = await setupTwoAdmins();
    const room = await openRemoval(t, admin);
    if (frameFirst) {
      room.respond = async (forward) => {
        const answer = await forward();
        await room.sync();
        return answer;
      };
    }
    await room.submit(admin);
    if (!frameFirst) await room.sync();
    assert.deepEqual(await states(t), [
      [admin, "revoked"],
      [reader, "active"],
    ]);
    for (const form of ["admin-grant", "admin-removal"]) {
      const section = room.byId(`${form}-heading`).parent;
      assert.equal(section.isShown, false);
      assert.ok(!section.textContent.includes(admin));
      assert.equal(room.byId(`${form}-user`).value, "");
    }
    assert.equal(room.status(), "");
    assert.equal(room.document.activeElement.id, "feed-heading");
  }
});

grantTest("the last active admin is told to add another one first", async () => {
  const t = await setup();
  const before = await grants(t);
  const room = await openRemoval(t, admin);
  await room.submit(admin);
  assert.match(room.status(), /^Another active admin is needed.*Add one first/);
  assert.equal(room.document.activeElement, room.input());
  assert.ok(room.section().isShown);
  assert.deepEqual(await grants(t), before);
});

grantTest("every denied removal reads the same and writes nothing", async () => {
  const t = await setup();
  const room = await openRemoval(t, admin);
  const seen = new Set();
  const tryDenied = async (userId) => {
    await room.submit(userId);
    assert.match(room.status(), removalDenial);
    assert.ok(!room.status().includes(userId));
    assert.equal(room.input().value, userId);
    assert.equal(room.document.activeElement, room.input());
    seen.add(room.status());
  };
  for (const userId of [reader, closed, missing]) await tryDenied(userId);
  await t.run(async (ctx) => {
    const [grant] = await ctx.db.query("principalRoles").take(1);
    await ctx.db.patch("principalRoles", grant._id, { state: "revoked", revokedAt: 2, revokedBy: admin });
  });
  const before = await grants(t);
  await tryDenied(admin);
  assert.equal(seen.size, 1);
  assert.deepEqual(await grants(t), before);
});

grantTest("an unconfirmed removal can be retried safely", async () => {
  const t = await setupTwoAdmins();
  const room = await openRemoval(t, admin);
  room.respond = async (forward) => {
    await forward();
    throw new Error("socket closed");
  };
  await room.submit(reader);
  assert.match(room.status(), /could not confirm that this admin was removed.*safe to try again/);
  assert.equal(room.document.activeElement, room.confirm());
  room.respond = () => Promise.reject({ data: { code: "unauthenticated" } });
  room.confirm().click();
  await settle();
  assert.equal(room.status(), "Sign in again to remove an admin.");
  room.respond = (forward) => forward();
  room.confirm().click();
  await settle();
  assert.match(room.status(), removalDenial);
  assert.deepEqual(await states(t), [
    [admin, "active"],
    [reader, "revoked"],
  ]);
});

grantTest("the removal control is hidden from others and ignores a late result", async () => {
  const t = await setupTwoAdmins();
  for (const [subject, auth] of [
    [missing, "SignedIn"],
    [closed, "SignedIn"],
    [admin, "SignedOut"],
    [admin, "Working"],
  ]) {
    assert.equal((await openRemoval(t, subject, auth)).section().isShown, false);
  }
  const room = await openRemoval(t, admin);
  let finish;
  room.respond = () => new Promise((resolve) => (finish = resolve));
  const assertCleared = () => {
    assert.equal(room.section().isShown, false);
    assert.ok(!room.section().textContent.includes(reader));
    assert.equal(room.input().value, "");
    assert.equal(room.status(), "");
  };
  const loseAccess = [
    async () => room.setAuth("SignedOut"),
    async () => {
      await t.run(async (ctx) => {
        const [grant] = await ctx.db.query("principalRoles").take(1);
        await ctx.db.patch("principalRoles", grant._id, { state: "revoked", revokedAt: 3, revokedBy: admin });
      });
      await room.sync();
    },
  ];
  for (const lose of loseAccess) {
    room.setAuth("SignedIn");
    await room.sync();
    room.ask(reader);
    room.confirm().click();
    room.confirm().click();
    await lose();
    assertCleared();
    assert.equal(room.document.activeElement.id, "feed-heading");
    finish({ allowed: true, state: "revoked" });
    await settle();
    assertCleared();
  }
  assert.equal(room.sent.length, 2, "a repeated press sends nothing more");
});

grantTest("the removal control is labeled and shares no ID with the grant control", async () => {
  const room = await openRemoval(await setup(), admin);
  const label = all(room.section()).find((element) => element.tagName === "label");
  assert.equal(label.attributes.for, room.input().id);
  assert.equal(label.textContent, "WorkOS user ID of the admin to remove");
  for (const id of room.input().attributes["aria-describedby"].split(" ")) {
    assert.ok(all(room.section()).includes(room.byId(id)), id);
  }
  room.ask("not an id");
  assert.match(room.problem(), /^Enter a user ID/);
  assert.equal(room.document.activeElement, room.input());
  room.ask(reader);
  const group = room.confirm().parent;
  assert.equal(group.attributes.role, "group");
  assert.match(room.byId(group.attributes["aria-labelledby"]).textContent, /^Remove .* as an admin\?$/);
  assert.match(room.byId(group.attributes["aria-describedby"]).textContent, /lose admin access/);
  const ids = all(room.document.body).map((element) => element.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);
});
