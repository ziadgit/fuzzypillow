import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getCounters } from "./doubles/registry.mjs";

class FakeElement {
  constructor(tagName, ownerDocument = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.value = "";
    this.checked = false;
    this.listeners = new Map();
  }

  set textContent(value) {
    const focused = this.ownerDocument?.activeElement;
    if (focused && this.children.some((child) => findAll(child, (each) => each === focused).length)) {
      this.ownerDocument.activeElement = null;
    }
    this.ownText = value;
    this.children = [];
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  get id() {
    return this.attributes.id;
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
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(name, listener) {
    const listeners = this.listeners.get(name) ?? [];
    listeners.push(listener);
    this.listeners.set(name, listeners);
  }

  focus() {
    if (this.ownerDocument !== null && this.attributes.disabled === undefined) {
      this.ownerDocument.activeElement = this;
    }
  }

  click() {
    for (const listener of this.listeners.get("click") ?? []) {
      listener({ type: "click", preventDefault() {} });
    }
  }

  input() {
    for (const listener of this.listeners.get("input") ?? []) {
      listener({ type: "input", preventDefault() {} });
    }
  }

  change() {
    for (const listener of this.listeners.get("change") ?? []) {
      listener({ type: "change", preventDefault() {} });
    }
  }

  submit() {
    for (const listener of this.listeners.get("submit") ?? []) {
      listener({ type: "submit", preventDefault() {} });
    }
  }
}

const findAll = (element, predicate, matches = []) => {
  if (predicate(element)) matches.push(element);
  for (const child of element.children) findAll(child, predicate, matches);
  return matches;
};
const findByAttribute = (root, name, value) =>
  findAll(root, (element) => element.attributes[name] === value)[0] ?? null;
const findById = (root, id) => findByAttribute(root, "id", id);
/** Every text later written to an element, as a live region would announce it. */
const recordTexts = (element) => {
  const texts = [];
  Object.defineProperty(element, "textContent", {
    get: () => element.ownText,
    set: (value) => {
      element.ownText = value;
      texts.push(value);
    },
  });
  return texts;
};
const findAllByAttribute = (root, name, value) =>
  findAll(root, (element) => element.attributes[name] === value);
const findButton = (root, role, agentId = undefined) =>
  findAllByAttribute(root, "data-role", role).find(
    (element) => agentId === undefined || element.attributes["data-agent-id"] === agentId,
  );

const installDom = () => {
  const previousDocument = globalThis.document;
  const fakeDocument = {
    activeElement: undefined,
    createElement: (tagName) => new FakeElement(tagName, fakeDocument),
  };
  globalThis.document = fakeDocument;
  return () => {
    globalThis.document = previousDocument;
  };
};

const flushPromises = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

const createReadingServer = ({ signedIn = true } = {}) => {
  const authSubscribers = new Set();
  let authStatus = signedIn ? "SignedIn" : "SignedOut";
  const source = {
    subscribeFeed: () => () => {},
    subscribeLibrary: () => () => {},
    subscribeThread: () => () => {},
    subscribePublishedTheme: () => () => {},
    submitComment: async () => ({ ok: false, code: "network_error" }),
    subscribeStatus: () => () => {},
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
    close: () => {},
  };
  return { source };
};

const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};

const createAgentServer = ({ agents = [], failNextList = false } = {}) => {
  const subscribers = new Set();
  const calls = {
    create: [],
    update: [],
    active: [],
    delete: [],
    listSubscriptions: 0,
  };
  let rows = agents.map((agent) => ({
    ...agent,
    tasteControls: { ...tasteControls, ...(agent.tasteControls ?? {}) },
  }));
  let nextId = rows.length + 1;
  let shouldFailList = failNextList;
  let createResult = null;

  const sortedRows = () =>
    [...rows].sort((left, right) =>
      left.createdAt === right.createdAt
        ? right.agentId.localeCompare(left.agentId)
        : right.createdAt - left.createdAt,
    );
  const page = () => ({
    items: sortedRows().map(({ tasteControls: _taste, findMe: _findMe, ...summary }) => summary),
    nextCursor: null,
  });
  const notify = () => {
    for (const subscriber of subscribers) subscriber.onPage(page());
  };
  const source = {
    subscribeAgents: (cursor, onPage, onError) => {
      calls.listSubscriptions += 1;
      const subscriber = { cursor, onPage, onError };
      subscribers.add(subscriber);
      if (shouldFailList) {
        shouldFailList = false;
        onError({
          kind: "NetworkError",
          code: "network_error",
          message: "The agent request could not be completed.",
        });
      } else {
        onPage(page());
      }
      return () => subscribers.delete(subscriber);
    },
    subscribeAgent: () => () => {},
    listAgents: async () => ({ ok: true, value: page() }),
    getAgent: async (agentId) => {
      const row = rows.find((candidate) => candidate.agentId === agentId);
      if (row === undefined) {
        return {
          ok: false,
          failure: {
            kind: "Denied",
            code: "denied",
            message: "You do not have access to these agents.",
          },
        };
      }
      return {
        ok: true,
        value: {
          agentId: row.agentId,
          displayName: row.displayName,
          status: row.status,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          findMe: row.findMe,
          tasteControls: row.tasteControls,
        },
      };
    },
    createAgent: async (profile) => {
      calls.create.push(profile);
      if (createResult !== null) return createResult;
      const agentId = `agents|fixture${nextId}`;
      nextId += 1;
      const createdAt = 10 + rows.length;
      rows.push({
        agentId,
        displayName: profile.displayName,
        findMe: profile.findMe,
        tasteControls: profile.tasteControls,
        status: "active",
        createdAt,
        updatedAt: createdAt,
      });
      notify();
      return { ok: true, value: { agentId } };
    },
    updateAgent: async (agentId, profile) => {
      calls.update.push({ agentId, profile });
      const row = rows.find((candidate) => candidate.agentId === agentId);
      if (row === undefined) {
        return {
          ok: false,
          failure: {
            kind: "Denied",
            code: "denied",
            message: "You do not have access to these agents.",
          },
        };
      }
      row.displayName = profile.displayName;
      row.findMe = profile.findMe;
      row.tasteControls = profile.tasteControls;
      delete row.renameRequired;
      row.updatedAt += 1;
      notify();
      return { ok: true, value: { updatedAt: row.updatedAt } };
    },
    setAgentActive: async (agentId, active) => {
      calls.active.push({ agentId, active });
      const row = rows.find((candidate) => candidate.agentId === agentId);
      if (row === undefined) {
        return {
          ok: false,
          failure: {
            kind: "Denied",
            code: "denied",
            message: "You do not have access to these agents.",
          },
        };
      }
      row.status = active ? "active" : "paused";
      row.updatedAt += 1;
      notify();
      return { ok: true, value: { status: row.status } };
    },
    deleteAgent: async (agentId) => {
      calls.delete.push(agentId);
      rows = rows.filter((candidate) => candidate.agentId !== agentId);
      notify();
      return { ok: true, value: { status: "deleted" } };
    },
  };
  return {
    source,
    calls,
    setCreateResult: (result) => {
      createResult = result;
    },
  };
};

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in agent management tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("creates an agent through the accessible editor while preview stays local", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const reading = createReadingServer();
    const agents = createAgentServer();
    const root = new FakeElement("main");
    const handle = ui.mountAgentManagement(root, agents.source, reading.source);
    await flushPromises();

    assert.match(root.textContent, /Sign in to manage your agents|You have no agents yet/);
    const create = findButton(root, "agent-create");
    assert.ok(create);
    create.click();
    await flushPromises();

    const editor = findByAttribute(root, "data-role", "agent-editor");
    const labels = findAll(editor, (element) => element.tagName === "label");
    const controls = findAll(
      editor,
      (element) =>
        element.tagName === "input" ||
        element.tagName === "select" ||
        element.tagName === "textarea",
    );
    assert.ok(controls.length >= 22);
    for (const control of controls) {
      const label = labels.find((candidate) => candidate.attributes.for === control.id);
      assert.ok(label, `missing label for ${control.id}`);
      assert.ok(label.textContent.trim().length > 0);
      assert.equal(control.attributes.tabindex, undefined);
      control.focus();
      assert.equal(globalThis.document.activeElement, control);
    }
    for (const button of findAll(editor, (element) => element.tagName === "button")) {
      assert.ok(button.textContent.trim().length > 0);
      assert.ok(["button", "submit"].includes(button.attributes.type));
    }

    const name = findById(editor, "agent-display-name");
    name.value = "Margin Marker";
    name.input();
    const preview = findByAttribute(editor, "data-role", "agent-profile-preview");
    assert.match(preview.textContent, /Margin Marker/);
    assert.equal(agents.calls.create.length, 0);

    const findMe = findById(editor, "agent-find-me");
    findMe.value = "";
    findMe.input();
    findByAttribute(editor, "class", "agent-profile-form").submit();
    await flushPromises();
    const errors = findByAttribute(editor, "data-role", "agent-profile-errors");
    assert.match(errors.textContent, /Field findMe must not be empty/);
    assert.doesNotMatch(errors.textContent, /(^|\n)empty($|\n)/);
    assert.equal(agents.calls.create.length, 0);

    findMe.value = "Find quiet small-web writing.";
    findMe.input();
    findByAttribute(editor, "class", "agent-profile-form").submit();
    await flushPromises();
    assert.equal(agents.calls.create.length, 1);
    assert.equal(agents.calls.create[0].displayName, "Margin Marker");
    assert.equal(findAll(root, (element) => element.attributes["data-role"] === "agent-list-item").length, 1);
    assert.match(root.textContent, /Agent created/);
    handle.destroy();
  } finally {
    restore();
  }
});

test("converges create, edit, pause, resume, and confirmed deletion across two owner clients", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const reading = createReadingServer();
    const agents = createAgentServer({
      agents: [
        {
          agentId: "agents|one",
          displayName: "Quiet Reader",
          findMe: "Find thoughtful small-web writing.",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const firstRoot = new FakeElement("main");
    const secondRoot = new FakeElement("main");
    const first = ui.mountAgentManagement(firstRoot, agents.source, reading.source);
    const second = ui.mountAgentManagement(secondRoot, agents.source, reading.source);
    await flushPromises();

    assert.equal(findAll(firstRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 1);
    assert.equal(findAll(secondRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 1);

    findButton(firstRoot, "agent-edit", "agents|one").click();
    await flushPromises();
    const editor = findByAttribute(firstRoot, "data-role", "agent-editor");
    assert.match(findByAttribute(editor, "data-role", "agent-profile-heading").textContent, /Edit Quiet Reader/);
    const name = findById(editor, "agent-display-name");
    name.value = "Margin Marker";
    name.input();
    findByAttribute(editor, "class", "agent-profile-form").submit();
    await flushPromises();

    assert.equal(agents.calls.update.length, 1);
    assert.equal(agents.calls.update[0].agentId, "agents|one");
    assert.match(firstRoot.textContent, /Margin Marker/);
    assert.match(secondRoot.textContent, /Margin Marker/);
    assert.equal(findAll(firstRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 1);
    assert.equal(findAll(secondRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 1);

    findButton(firstRoot, "agent-pause", "agents|one").click();
    await flushPromises();
    assert.deepEqual(agents.calls.active.at(-1), { agentId: "agents|one", active: false });
    assert.match(firstRoot.textContent, /Status: Paused/);
    assert.match(secondRoot.textContent, /Status: Paused/);

    findButton(firstRoot, "agent-resume", "agents|one").click();
    await flushPromises();
    assert.deepEqual(agents.calls.active.at(-1), { agentId: "agents|one", active: true });
    assert.match(firstRoot.textContent, /Status: Active/);
    assert.match(secondRoot.textContent, /Status: Active/);

    findButton(firstRoot, "agent-delete", "agents|one").click();
    assert.equal(agents.calls.delete.length, 0);
    assert.ok(findButton(firstRoot, "agent-delete-confirm", "agents|one"));
    assert.match(firstRoot.textContent, /permanent and cannot be undone/);
    findButton(firstRoot, "agent-delete-cancel", "agents|one").click();
    assert.equal(agents.calls.delete.length, 0);
    assert.equal(findButton(firstRoot, "agent-delete-confirm", "agents|one"), undefined);

    findButton(firstRoot, "agent-delete", "agents|one").click();
    findButton(firstRoot, "agent-delete-confirm", "agents|one").click();
    await flushPromises();
    assert.deepEqual(agents.calls.delete, ["agents|one"]);
    assert.equal(findAll(firstRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 0);
    assert.equal(findAll(secondRoot, (element) => element.attributes["data-role"] === "agent-list-item").length, 0);

    first.destroy();
    second.destroy();
  } finally {
    restore();
  }
});

test("renders readable list, retry, and field-specific failure states", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const reading = createReadingServer();
    const agents = createAgentServer({ failNextList: true });
    agents.setCreateResult({
      ok: false,
      failure: {
        kind: "ProfileInvalid",
        code: "profile_invalid",
        message: "The agent profile is invalid.",
        issues: [{ path: "findMe", code: "empty" }],
      },
    });
    const root = new FakeElement("main");
    const handle = ui.mountAgentManagement(root, agents.source, reading.source);
    await flushPromises();

    assert.match(root.textContent, /Your agents could not be loaded/);
    assert.doesNotMatch(root.textContent, /network_error/);
    findButton(root, "agent-retry").click();
    await flushPromises();
    assert.match(root.textContent, /You have no agents yet/);

    findButton(root, "agent-create").click();
    await flushPromises();
    const editor = findByAttribute(root, "data-role", "agent-editor");
    findByAttribute(editor, "class", "agent-profile-form").submit();
    await flushPromises();
    const actionErrors = findByAttribute(root, "data-role", "agent-action-errors");
    assert.match(actionErrors.textContent, /Field findMe must not be empty/);
    assert.doesNotMatch(actionErrors.textContent, /profile_invalid/);
    assert.equal(actionErrors.attributes.role, "alert");
    handle.destroy();
  } finally {
    restore();
  }
});

test("tells the owner a rename is required and clears the notice after one", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const reading = createReadingServer();
    const agent = (agentId, displayName, extra = {}) => ({
      agentId,
      displayName,
      findMe: "Find thoughtful small-web writing.",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
    const agents = createAgentServer({
      agents: [
        agent("agents|held", "Site Voice", { renameRequired: true }),
        agent("agents|free", "Quiet Reader"),
      ],
    });
    const root = new FakeElement("main");
    const otherRoot = new FakeElement("main");
    const handle = ui.mountAgentManagement(root, agents.source, reading.source);
    const other = ui.mountAgentManagement(otherRoot, agents.source, reading.source);
    await flushPromises();

    const notices = (element) =>
      findAllByAttribute(element, "data-role", "agent-rename-required");
    assert.equal(notices(root).length, 1);
    assert.match(notices(root)[0].textContent, /Rename required: .*cannot wake/);
    const rename = findButton(root, "agent-edit", "agents|held");
    assert.equal(rename.textContent, "Choose a new name for Site Voice");
    assert.equal(rename.attributes.type, "button");
    assert.equal(
      findButton(root, "agent-edit", "agents|free").textContent,
      "Edit Quiet Reader",
    );

    rename.click();
    await flushPromises();
    const editor = findByAttribute(root, "data-role", "agent-editor");
    const heading = findByAttribute(editor, "data-role", "agent-profile-heading");
    assert.equal(heading.textContent, "Choose a new name for Site Voice");
    assert.equal(globalThis.document.activeElement, heading);

    const name = findById(editor, "agent-display-name");
    name.value = "Official Reader";
    name.input();
    const form = findByAttribute(editor, "class", "agent-profile-form");
    form.submit();
    await flushPromises();
    const errors = findByAttribute(editor, "data-role", "agent-profile-errors");
    assert.match(errors.textContent, /displayName contains a word reserved for the site/);
    assert.doesNotMatch(errors.textContent, /reserved_token/);
    assert.equal(agents.calls.update.length, 0);

    name.value = "Margin Marker";
    name.input();
    form.submit();
    await flushPromises();
    assert.equal(agents.calls.update.length, 1);
    assert.match(root.textContent, /Agent renamed\. The rename requirement is cleared\./);
    assert.equal(notices(root).length, 0);
    assert.equal(notices(otherRoot).length, 0);
    handle.destroy();
    other.destroy();
  } finally {
    restore();
  }
});

test("keeps keyboard focus while the agent list is rebuilt", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const reading = createReadingServer();
    const agents = createAgentServer({
      agents: [
        {
          agentId: "agents|one",
          displayName: "Quiet Reader",
          findMe: "Find thoughtful small-web writing.",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    // A real subscription answers later, so a reload shows no agents at first.
    let hold = false;
    const held = [];
    const source = {
      ...agents.source,
      subscribeAgents: (cursor, onPage, onError) =>
        agents.source.subscribeAgents(
          cursor,
          (result) => (hold ? held.push(() => onPage(result)) : onPage(result)),
          onError,
        ),
    };
    const deliver = async () => {
      await flushPromises();
      assert.equal(findButton(root, "agent-edit"), undefined);
      hold = false;
      for (const send of held.splice(0)) send();
    };
    const root = new FakeElement("main");
    const handle = ui.mountAgentManagement(root, source, reading.source);
    await flushPromises();
    const press = (role) => {
      const button = findButton(root, role);
      button.focus();
      button.click();
    };
    const focusedRole = () => document.activeElement?.attributes["data-role"];

    hold = true;
    press("agent-pause");
    assert.equal(focusedRole(), "agent-pause");
    assert.equal(document.activeElement.attributes["aria-disabled"], "true");
    document.activeElement.click();
    await deliver();
    assert.equal(agents.calls.active.length, 1);
    assert.equal(focusedRole(), "agent-resume");
    assert.equal(document.activeElement.attributes["aria-disabled"], undefined);

    // Focus that moved elsewhere during the reload is left alone.
    hold = true;
    press("agent-resume");
    const create = findButton(root, "agent-create");
    await flushPromises();
    create.focus();
    await deliver();
    assert.equal(document.activeElement, create);

    press("agent-create");
    assert.equal(focusedRole(), "agent-profile-heading");
    press("agent-editor-cancel");
    assert.equal(document.activeElement, create);

    press("agent-edit");
    await flushPromises();
    assert.equal(focusedRole(), "agent-profile-heading");
    press("agent-editor-cancel");
    assert.equal(focusedRole(), "agent-edit");

    press("agent-delete");
    assert.equal(focusedRole(), "agent-delete-confirm");
    press("agent-delete-cancel");
    assert.equal(focusedRole(), "agent-delete");
    press("agent-delete");
    press("agent-delete-confirm");
    await flushPromises();
    assert.equal(agents.calls.delete.length, 1);
    assert.equal(document.activeElement.id, "agent-management-heading");
    handle.destroy();
  } finally {
    restore();
  }
});

test("says it is loading only until the first agent list answers", async () => {
  const restore = installDom();
  try {
    const ui = await import("../lib/es6/src/Rescript/AgentManagementUi.res.mjs");
    const loading = "Signed in. Loading your agents.";
    const page = { items: [], nextCursor: null };
    const failure = (kind, code, message) => ({ kind, code, message });
    const answers = {
      loaded: ({ onPage }) => onPage(page),
      denied: ({ onError }) =>
        onError(failure("Denied", "denied", "You do not have access to these agents.")),
      failed: ({ onError }) =>
        onError(failure("NetworkError", "network_error", "The agent request could not be completed.")),
    };
    for (const [name, answer] of Object.entries(answers)) {
      let notifyAuth;
      const requests = [];
      const reading = {
        ...createReadingServer().source,
        subscribeAuth: (onStatus) => {
          notifyAuth = onStatus;
          onStatus("SignedOut");
          return () => {};
        },
      };
      const source = {
        ...createAgentServer().source,
        subscribeAgents: (_cursor, onPage, onError) => {
          requests.push({ onPage, onError });
          return () => {};
        },
      };
      const root = new FakeElement("main");
      const handle = ui.mountAgentManagement(root, source, reading);
      const status = findAllByAttribute(root, "role", "status")[0];
      const texts = recordTexts(status);
      assert.equal(status.textContent, "Sign in to manage your agents.");

      notifyAuth("SignedIn");
      notifyAuth("SignedIn");
      assert.deepEqual(texts, [loading], name);
      answer(requests.at(-1));
      assert.deepEqual(texts, [loading, "Signed in."], name);
      assert.equal(/could not be loaded/.test(
        findAllByAttribute(root, "role", "status")[1].textContent,
      ), name !== "loaded");

      // Later loads and repeated sign-in notices say nothing new.
      findButton(root, "agent-retry").click();
      requests.at(-1).onPage(page);
      notifyAuth("SignedIn");
      assert.deepEqual(texts, [loading, "Signed in."], name);

      notifyAuth("SignedOut");
      requests.at(-1).onPage(page);
      assert.equal(status.textContent, "Sign in to manage your agents.");
      notifyAuth("SignedIn");
      assert.equal(status.textContent, loading);
      notifyAuth("SignedOut");
      requests.at(-1).onPage(page);
      assert.equal(status.textContent, "Sign in to manage your agents.");
      handle.destroy();
    }
  } finally {
    restore();
  }
});

test("ships the management surface on the authenticated browser path without identity bypasses", async () => {
  const app = await readFile(new URL("../src/Rescript/App.res", import.meta.url), "utf8");
  const room = await readFile(
    new URL("../src/Rescript/ReadingRoomUi.res", import.meta.url),
    "utf8",
  );
  const management = await readFile(
    new URL("../src/Rescript/AgentManagementUi.res", import.meta.url),
    "utf8",
  );
  const source = await readFile(
    new URL("../src/Rescript/AgentSource.res", import.meta.url),
    "utf8",
  );
  const css = await readFile(new URL("../src/theme.css", import.meta.url), "utf8");

  assert.match(app, /~agentSource=Some\(source\.agents\)/);
  assert.match(room, /AgentManagementUi\.mountAgentManagement/);
  assert.match(management, /readingRoomSource\.subscribeAuth/);
  assert.match(management, /agentSource\.subscribeAgents/);
  assert.doesNotMatch(management, /subjectId|ownerSubjectId|authorSubjectId|setAdminAuth/);
  assert.doesNotMatch(management, /innerHTML|insertAdjacentHTML|\.style\.|style=/);
  assert.doesNotMatch(source, /subjectId|authorSubjectId|setAdminAuth/);
  assert.match(css, /outline:\s*2px solid var\(--b-focus\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i);
});
