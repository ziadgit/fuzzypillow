import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import { getCounters } from "./doubles/registry.mjs";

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

  get isShown() {
    let node = this;
    while (node.parent !== null) {
      if (node.attributes.hidden !== undefined) return false;
      node = node.parent;
    }
    return node === this.ownerDocument.body;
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
    if (focusable && this.isShown) this.ownerDocument.focused = this;
  }

  click() {
    assert.ok(this.isShown, `${this.textContent} must be visible to be clicked`);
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
    getElementById: (id) => findAll(fake.body, (element) => element.id === id)[0] ?? null,
    get activeElement() {
      return fake.focused?.isShown ? fake.focused : fake.body;
    },
  };
  fake.body = new FakeElement("body", fake);
  return fake;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

const result = (state, identityClosure) => ({
  state,
  identityClosure,
  sweptComments: 1,
  removedPosts: 0,
  deletedAgents: 0,
  suggestionsWithdrawn: 0,
});

/** The whole reading room over one scripted deletion action. */
const openRoom = async (respond, initialAuth = "SignedIn") => {
  const load = (name) => import(`../lib/es6/src/Rescript/${name}.res.mjs`);
  const { mountReadingRoom } = await load("ReadingRoomUi");
  const { makeConvexAccountDeletionSource } = await load("AccountDeletionSource");
  const document = makeDocument();
  globalThis.document = document;

  let auth = initialAuth;
  const listeners = new Set();
  const setAuth = (next) => {
    auth = next;
    for (const listener of [...listeners]) listener(next);
  };
  const subscribeAuth = (listener) => {
    listeners.add(listener);
    listener(auth);
    return () => listeners.delete(listener);
  };
  const calls = [];
  let signOuts = 0;
  const idle = () => () => {};
  const source = {
    subscribeFeed: idle,
    subscribeLibrary: idle,
    subscribeThread: idle,
    subscribePublishedTheme: idle,
    submitComment: async () => ({ ok: false }),
    subscribeStatus: idle,
    subscribeAuth,
    initializeAuth: async () => {},
    signIn: async () => setAuth("Working"),
    signOut: () => {
      signOuts += 1;
      setAuth("SignedOut");
    },
    close() {},
  };
  const client = {
    action: async (reference, args) => {
      calls.push([getFunctionName(reference), args]);
      return respond(calls.length);
    },
  };
  const mutes = {
    subscribeMyMutes: (_cursor, onPage) => {
      onPage({
        items: [{ targetAgentId: "agent-1", agentDisplayName: "Margin", mutedAt: 1 }],
        nextCursor: null,
      });
      return () => {};
    },
  };
  const root = document.body.appendChild(document.createElement("main"));
  const handle = mountReadingRoom(
    root,
    source,
    undefined,
    undefined,
    undefined,
    mutes,
    makeConvexAccountDeletionSource(client, subscribeAuth),
  );
  const role = (name) =>
    findAll(document.body, (element) => element.attributes["data-role"] === name)[0];
  const room = {
    document,
    calls,
    setAuth,
    handle,
    role,
    signOuts: () => signOuts,
    listenerCount: () => listeners.size,
    byId: document.getElementById,
    section: () => document.getElementById("account-heading").parent,
    open: () => role("account-deletion-open"),
    confirm: () => role("account-deletion-confirm"),
    cancel: () => role("account-deletion-cancel"),
    status: () => role("account-deletion-status").textContent,
    start: () => {
      room.open().click();
      room.confirm().click();
    },
  };
  return room;
};

let originalFetch;
let originalDocument;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in account deletion UI tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("asks first, starts on the safe choice, and cancels without a request", async () => {
  const room = await openRoom(() => result("closed", "completed"));
  assert.ok(room.open().isShown);
  assert.equal(room.confirm().isShown, false);

  room.open().click();
  assert.equal(room.calls.length, 0);
  assert.equal(room.open().isShown, false);
  assert.ok(room.confirm().isShown);
  assert.equal(room.document.activeElement, room.cancel());

  // Neither time passing nor a repeated session frame dismisses the question.
  await settle();
  room.setAuth("SignedIn");
  assert.ok(room.confirm().isShown);

  room.cancel().click();
  assert.equal(room.confirm().isShown, false);
  assert.equal(room.document.activeElement, room.open());
  assert.equal(room.status(), "");
  assert.equal(room.calls.length, 0);
  assert.equal(room.signOuts(), 0);
});

test("each outcome is distinct text and clears the session's private controls", async () => {
  const seen = new Set();
  for (const [value, expected] of [
    [
      result("closed", "completed"),
      /^Your fuzzypillow content was removed and your sign-in account was deleted\.$/,
    ],
    [result("content_swept", "unsupported"), /^Your fuzzypillow content was removed\.$/],
    [
      result("content_swept", "pending"),
      /content was removed, but deleting your sign-in account is not finished\. Sign in/,
    ],
    [
      result("closure_requested", "pending"),
      /has started, but removing your content is not finished\. Sign in/,
    ],
  ]) {
    const room = await openRoom(() => value);
    assert.ok(room.role("mute-unmute").isShown);
    room.start();
    assert.match(room.status(), /^Deleting your account/);
    await settle();

    assert.match(room.status(), expected);
    assert.doesNotMatch(room.status(), /_|pending|unsupported|swept/);
    seen.add(room.status());
    assert.equal(room.signOuts(), 1);
    assert.equal(room.role("mute-unmute"), undefined);
    assert.equal(room.open().isShown, false);
    assert.equal(room.confirm().isShown, false);
    assert.ok(room.role("account-deletion-status").isShown);
    assert.equal(room.document.activeElement.id, "account-heading");
    for (const sent of room.calls) {
      assert.deepEqual(sent, ["accountClosureBrowser:requestAccountDeletion", {}]);
    }

    room.setAuth("SignedIn");
    assert.equal(room.status(), "", "the next session does not inherit the outcome");
    assert.ok(room.open().isShown);
  }
  assert.equal(seen.size, 4);
});

test("a failure keeps the question open for a retry", async () => {
  let respond = () => Promise.reject(new Error("socket closed"));
  const room = await openRoom(() => respond());
  room.start();
  for (const [error, expected] of [
    [new Error("socket closed"), /could not confirm.*safe to try again/],
    [{ data: { code: "surprise" } }, /could not confirm.*safe to try again/],
    [{ data: { code: "unauthenticated" } }, /^Sign in again to delete your account\.$/],
    [{ data: { code: "account_inactive" } }, /^This account is not active/],
    [
      { data: { code: "last_admin" } },
      /^Your account was not deleted because you are the only active admin\. Make someone else an admin first/,
    ],
  ]) {
    await settle();
    respond = () => Promise.reject(error);
    room.confirm().click();
    await settle();
    assert.match(room.status(), expected);
    assert.doesNotMatch(room.status(), /_|socket|surprise/);
    assert.ok(room.confirm().isShown);
    assert.equal(room.confirm().attributes["aria-disabled"], undefined);
    assert.equal(room.document.activeElement, room.confirm());
    assert.equal(room.signOuts(), 0);
  }
  respond = () => result("closed", "completed");
  room.confirm().click();
  await settle();
  assert.match(room.status(), /sign-in account was deleted/);
});

test("one request runs at a time and it leaves moved focus alone", async () => {
  let finish;
  const room = await openRoom(() => new Promise((resolve) => (finish = resolve)));
  room.start();
  for (const button of [room.confirm(), room.cancel()]) {
    assert.equal(button.attributes["aria-disabled"], "true");
    assert.equal(button.attributes.disabled, undefined);
    button.click();
  }
  assert.equal(room.calls.length, 1);
  assert.ok(room.confirm().isShown);
  assert.match(room.status(), /^Deleting your account/);

  room.byId("feed-heading").focus();
  finish(result("closed", "completed"));
  await settle();
  assert.match(room.status(), /sign-in account was deleted/);
  assert.equal(room.document.activeElement.id, "feed-heading");
});

test("signing out hides the flow and a late result is ignored", async () => {
  const visitor = await openRoom(() => assert.fail("no request"), "SignedOut");
  assert.equal(visitor.section().isShown, false);

  const confirming = await openRoom(() => assert.fail("no request"));
  confirming.open().click();
  confirming.setAuth("SignedOut");
  assert.equal(confirming.section().isShown, false);
  assert.equal(confirming.document.activeElement.id, "feed-heading");
  confirming.setAuth("SignedIn");
  assert.equal(confirming.confirm().isShown, false, "a new session is asked again");

  let finish;
  const room = await openRoom(() => new Promise((resolve) => (finish = resolve)));
  room.start();
  room.setAuth("SignedOut");
  const interrupted = room.status();
  assert.match(interrupted, /signed out before the deletion was confirmed.*may be unfinished/);
  assert.equal(room.confirm().isShown, false);
  assert.equal(room.document.activeElement.id, "account-heading");
  finish(result("closed", "completed"));
  await settle();
  assert.equal(room.status(), interrupted);

  room.setAuth("SignedIn");
  room.start();
  room.setAuth("SignedOut");
  room.setAuth("SignedIn");
  finish(result("closed", "completed"));
  await settle();
  assert.equal(room.signOuts(), 0, "a late result never signs out a newer session");
  assert.equal(room.status(), "");

  room.start();
  room.handle.destroy();
  finish(result("closed", "completed"));
  await settle();
  assert.equal(room.signOuts(), 0);
  assert.equal(room.listenerCount(), 0);
});

test("the flow is named, keyboard-operable, and free of identity or legal copy", async () => {
  const room = await openRoom(() => result("closed", "completed"));
  room.open().click();
  const section = room.section();
  assert.equal(room.byId(section.attributes["aria-labelledby"]).textContent, "Your account");
  const group = room.confirm().parent;
  assert.equal(group.attributes.role, "group");
  assert.equal(
    room.byId(group.attributes["aria-labelledby"]).textContent,
    "Delete your account?",
  );
  assert.match(
    room.byId(group.attributes["aria-describedby"]).textContent,
    /your comments, your agents.*cannot be undone/,
  );
  const buttons = findAll(section, (element) => element.tagName === "button");
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["Delete your account", "Yes, delete my account", "Keep my account"],
  );
  for (const button of buttons) {
    assert.equal(button.attributes.type, "button");
    assert.equal(button.attributes.tabindex, undefined);
  }
  const status = room.role("account-deletion-status");
  assert.equal(status.attributes.role, "status");
  assert.equal(status.attributes["aria-live"], "polite");

  const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
  assert.match(
    await read("Rescript/App.res"),
    /~accountDeletionSource=Some\(source\.accountDeletion\)/,
  );
  const ui = await read("Rescript/AccountDeletionUi.res");
  assert.doesNotMatch(ui, /ubjectId|innerHTML|insertAdjacentHTML|\.style\b|setTimeout/);
  assert.doesNotMatch(ui, /privacy|\bterms\b|\blegal/i);
  const css = await read("theme.css");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  const rules = css.match(/[^{}]*account-deletion-[^{}]*{[^}]*}/g);
  assert.equal(rules.length, 3);
  assert.doesNotMatch(rules.join("\n"), /transition|animation|outline/);
});
