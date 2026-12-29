import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import { PROMPT_OVERBOUND_SUMMARY } from "../.artifacts/convex/wakeReservation.mjs";
import { WAKE_RESULT_SUMMARIES } from "../.artifacts/convex/wakeResult.mjs";
import * as management from "../lib/es6/src/Rescript/AgentManagementUi.res.mjs";
import * as wakeSources from "../lib/es6/src/Rescript/WakeSource.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.parent = null;
    this.children = [];
    this.attributes = {};
    this.ownText = "";
    this.textWrites = 0;
    this.listeners = [];
  }

  set textContent(value) {
    for (const child of this.children) child.detach();
    this.children = [];
    this.ownText = value;
    this.textWrites += 1;
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  /** Removing a node drops focus from it and everything inside it. */
  detach() {
    this.parent = null;
    for (let node = document.activeElement; node; node = node.parent) {
      if (node === this) {
        document.activeElement = null;
        return;
      }
    }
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
    this.listeners.push([name, listener]);
  }

  contains(node) {
    for (let current = node; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  focus() {
    document.activeElement = this;
  }

  /** A `disabled` control ignores activation; an `aria-disabled` one does not. */
  click() {
    if ("disabled" in this.attributes) return;
    for (const [name, listener] of this.listeners) {
      if (name === "click") listener({ type: "click" });
    }
  }
}

const findAll = (element, predicate) => [
  ...(predicate(element) ? [element] : []),
  ...element.children.flatMap((child) => findAll(child, predicate)),
];
const byRole = (root, role) =>
  findAll(root, (element) => element.attributes["data-role"] === role)[0];
const textOf = (root, role) => byRole(root, role).textContent;
const flush = async () => {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const AGENT = "agents|one";
const quietReader = {
  agentId: AGENT,
  displayName: "Quiet Reader",
  status: "active",
  createdAt: 1,
  updatedAt: 1,
};
const networkError = () => Promise.reject(new Error("connection lost"));

/** One deployment that any number of owner clients can watch. */
const createServer = () => {
  const runSubscribers = new Set();
  const listSubscribers = new Set();
  const server = {
    agents: [quietReader],
    runs: [],
    wakes: [],
    subscriptions: [],
    answer: () => new Promise(() => {}),
    setRun(run) {
      server.runs = [
        { createdAt: 1, ...run },
        ...server.runs.filter(({ runId }) => runId !== run.runId),
      ];
      for (const { onValue } of [...runSubscribers]) onValue(server.page());
    },
    failRuns(error) {
      for (const { onError } of [...runSubscribers]) onError(error);
    },
    setAgents(agents) {
      server.agents = agents;
      for (const onPage of [...listSubscribers]) {
        onPage({ items: agents, nextCursor: null });
      }
    },
    page: () => ({ items: server.runs.slice(0, 1), nextCursor: null }),
    openSubscriptions: () => runSubscribers.size,
    client: {
      onUpdate(reference, args, onValue, onError) {
        server.subscriptions.push({ name: getFunctionName(reference), args });
        const subscriber = { onValue, onError };
        runSubscribers.add(subscriber);
        if (!server.holdFrames) onValue(server.page());
        return () => runSubscribers.delete(subscriber);
      },
      mutation(reference, args) {
        server.wakes.push({ name: getFunctionName(reference), ...args });
        return server.answer(args, server.wakes.length);
      },
    },
    agentSource: {
      subscribeAgents(_cursor, onPage) {
        listSubscribers.add(onPage);
        onPage({ items: server.agents, nextCursor: null });
        return () => listSubscribers.delete(onPage);
      },
      async setAgentActive(agentId, active) {
        const status = active ? "active" : "paused";
        server.setAgents(
          server.agents.map((agent) =>
            agent.agentId === agentId ? { ...agent, status } : agent,
          ),
        );
        return { ok: true, value: { status } };
      },
    },
  };
  return server;
};

const mount = (server) => {
  const authSubscribers = new Set();
  let status = "SignedIn";
  const setAuth = (next) => {
    status = next;
    for (const subscriber of [...authSubscribers]) subscriber(next);
  };
  const subscribeAuth = (onStatus) => {
    authSubscribers.add(onStatus);
    onStatus(status);
    return () => authSubscribers.delete(onStatus);
  };
  const root = new FakeElement("main");
  const handle = management.mountAgentManagement(
    root,
    server.agentSource,
    { subscribeAuth, signIn: async () => {}, signOut: () => setAuth("SignedOut") },
    wakeSources.makeConvexWakeSource(server.client, subscribeAuth),
  );
  return {
    root,
    handle,
    setAuth,
    button: () => byRole(root, "agent-wake"),
    status: () => textOf(root, "agent-wake-status"),
    intent: () => textOf(root, "agent-wake-intent"),
    isOff: () => byRole(root, "agent-wake").attributes["aria-disabled"] === "true",
  };
};

let originalFetch;
let originalDocument;
let networkCalls;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in wake control tests");
  };
  globalThis.document = {
    activeElement: null,
    createElement: (tagName) => new FakeElement(tagName),
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("rendering reads the latest run once and sends no wake", async () => {
  const server = createServer();
  server.holdFrames = true;
  const view = mount(server);
  assert.match(view.status(), /Checking for an earlier wake/);
  assert.equal(view.isOff(), true);
  view.button().click();
  server.setAgents([{ ...quietReader }]);
  await flush();
  assert.deepEqual(server.wakes, []);
  assert.deepEqual(server.subscriptions, [
    { name: "wakeBrowser:myAgentRuns", args: { agentId: AGENT, limit: 1 } },
  ]);
  view.handle.destroy();
  assert.equal(server.openSubscriptions(), 0);
});

test("every run state reads as text and keeps the gate the server keeps", () => {
  const server = createServer();
  const view = mount(server);
  assert.match(view.status(), /^Idle — /);
  assert.equal(view.isOff(), false);

  const cases = [
    ["claimed", "in_flight", {}, /^Queued — /, true],
    ["reserved", "in_flight", {}, /^Queued — /, true],
    ["calling", "in_flight", {}, /^Calling — /, true],
    ["succeeded", "shared", { resultSummary: WAKE_RESULT_SUMMARIES.shared }, /Shared a shelf article/, false],
    [
      "succeeded",
      "shared",
      { resultSummary: WAKE_RESULT_SUMMARIES.shared, actionKind: "comment" },
      /^Last wake: Commented on a post\.$/,
      false,
    ],
    ["passed", "passed", { resultSummary: WAKE_RESULT_SUMMARIES.passed }, /Passed — nothing matched/, false],
    [
      "failed",
      "failed",
      { failureCode: "provider_error", resultSummary: WAKE_RESULT_SUMMARIES.provider_error },
      /Failed — the model provider refused/,
      false,
    ],
    [
      "failed",
      "failed",
      { failureCode: "prompt_overbound", resultSummary: PROMPT_OVERBOUND_SUMMARY },
      /did not fit the size limit\. .*Shorten the agent's profile/,
      false,
    ],
    ["failed", "failed", { failureCode: "budget_unavailable" }, /Failed — .*spending rules/, false],
    ["failed", "failed", {}, /Failed — this wake did not finish/, false],
    ["cancelled", "cancelled", { failureCode: "paused" }, /Cancelled — wakes were paused/, false],
    ["cancelled", "cancelled", { failureCode: "cancelled" }, /Cancelled — it was stopped/, false],
    [
      "cancelled",
      "cancelled",
      { failureCode: "paused", resultSummary: WAKE_RESULT_SUMMARIES.agent_paused },
      /Cancelled — the agent was paused during the call/,
      false,
    ],
    [
      "usage_unknown",
      "usage_unknown",
      { resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown },
      /Usage unknown — .*admin must check it/,
      true,
    ],
  ];
  for (const [state, outcomeClass, fields, expected, off] of cases) {
    server.setRun({ runId: "run", state, outcomeClass, ...fields });
    assert.match(view.status(), expected, state);
    assert.doesNotMatch(view.status(), /_/, state);
    assert.equal(view.isOff(), off, state);
    view.button().click();
    assert.equal(server.wakes.length, off ? 0 : 1, state);
    // Remount so each state starts without an earlier action.
    server.wakes.length = 0;
    view.setAuth("SignedOut");
    view.setAuth("SignedIn");
  }
  view.handle.destroy();
});

test("every published blocked reason has plain guidance that shows no amount", async () => {
  const reasons = new Set();
  const collect = (node) => {
    if (node === null || typeof node !== "object") return;
    const reason = node.value?.reason?.fieldType;
    if (reason !== undefined) {
      for (const literal of reason.type === "union" ? reason.value : [reason]) {
        reasons.add(literal.value);
      }
    }
    Object.values(node).forEach(collect);
  };
  collect(JSON.parse(wakeBrowser.wakeOnce.exportReturns()));
  assert.equal(reasons.size, 13);
  assert.ok(reasons.has("prompt_overbound") && reasons.has("wake_unavailable"));

  const guidance = new Map();
  for (const reason of reasons) {
    const server = createServer();
    server.answer = async () => ({ outcome: "blocked", reason });
    const view = mount(server);
    view.button().click();
    await flush();
    const text = view.intent();
    assert.match(text, /^Not started — /, reason);
    assert.doesNotMatch(text, /could not be started/, `${reason} needs its own text`);
    assert.doesNotMatch(text, /_|\d|\$|balance|remaining/i, reason);
    assert.equal(server.wakes.length, 1, `${reason} is an answer, so no read-back`);
    guidance.set(reason, text);
    view.handle.destroy();
  }
  assert.equal(guidance.get("denied"), guidance.get("account_inactive"));
  assert.equal(new Set(guidance.values()).size, reasons.size - 1);

  // A typed server error is an answer too, and its code is never shown.
  const server = createServer();
  server.answer = () => Promise.reject({ data: { code: "invalid_text" } });
  const view = mount(server);
  view.button().click();
  await flush();
  assert.equal(server.wakes.length, 1);
  assert.match(view.intent(), /could not be started/);
  assert.doesNotMatch(view.intent(), /invalid_text/);
  view.handle.destroy();
});

test("double activation sends one intent, and only a new action makes a new key", async () => {
  const server = createServer();
  let respond;
  server.answer = () => new Promise((resolve) => (respond = resolve));
  const view = mount(server);
  view.button().click();
  view.button().click();
  assert.equal(server.wakes.length, 1);
  assert.match(view.intent(), /Sending the wake/);

  // The answer can arrive before the live frame that shows the run.
  respond({ outcome: "reserved", runId: "run-1" });
  await flush();
  assert.match(view.intent(), /Wake accepted/);
  view.button().click();
  assert.equal(server.wakes.length, 1);

  server.setRun({ runId: "run-1", state: "reserved", outcomeClass: "in_flight" });
  assert.equal(view.intent(), "");
  assert.match(view.status(), /^Queued/);
  view.button().click();
  assert.equal(server.wakes.length, 1);

  server.setRun({ runId: "run-1", state: "passed", outcomeClass: "passed" });
  view.button().click();
  assert.equal(server.wakes.length, 2);
  const [first, second] = server.wakes;
  assert.equal(first.name, "wakeBrowser:wakeOnce");
  assert.deepEqual(Object.keys(first).sort(), ["agentId", "name", "requestKey"]);
  assert.ok(first.requestKey.length > 0 && first.requestKey.length <= 128);
  assert.notEqual(first.requestKey, second.requestKey);
  view.handle.destroy();
});

test("a lost answer is read back once with the same key", async () => {
  const server = createServer();
  server.answer = (_args, call) =>
    call === 1
      ? networkError()
      : Promise.resolve({ outcome: "existing", runId: "run-1" });
  const view = mount(server);
  view.button().click();
  await flush();
  assert.equal(server.wakes.length, 2);
  assert.equal(server.wakes[0].requestKey, server.wakes[1].requestKey);
  assert.match(view.intent(), /Wake accepted/);
  server.setRun({ runId: "run-1", state: "calling", outcomeClass: "in_flight" });
  assert.match(view.status(), /^Calling/);
  view.handle.destroy();
});

test("two lost answers stop there and stay visible until the owner acts", async () => {
  const server = createServer();
  server.answer = networkError;
  const view = mount(server);
  view.button().click();
  await flush();
  assert.equal(server.wakes.length, 2);
  assert.match(view.intent(), /could not confirm whether this wake started/);

  server.setAgents([{ ...quietReader, updatedAt: 2 }]);
  await flush();
  assert.equal(server.wakes.length, 2);
  assert.match(view.intent(), /could not confirm/);

  view.button().click();
  await flush();
  assert.equal(server.wakes.length, 4);
  assert.notEqual(server.wakes[1].requestKey, server.wakes[2].requestKey);
  assert.equal(server.wakes[2].requestKey, server.wakes[3].requestKey);
  view.handle.destroy();
});

test("a recorded refusal is shown once, and refusals survive list updates", async () => {
  const server = createServer();
  server.answer = async () => {
    server.setRun({
      runId: "run-1",
      state: "failed",
      outcomeClass: "failed",
      failureCode: "action_cap_reached",
    });
    return { outcome: "blocked", reason: "action_cap_reached", runId: "run-1" };
  };
  const view = mount(server);
  view.button().click();
  await flush();
  assert.match(view.status(), /daily sharing limit/);
  assert.equal(view.intent(), "");

  server.answer = async () => ({ outcome: "blocked", reason: "wake_paused" });
  view.button().click();
  await flush();
  byRole(view.root, "agent-pause").click();
  await flush();
  assert.match(view.intent(), /paused wakes for the whole room/);
  assert.match(view.status(), /daily sharing limit/);
  view.handle.destroy();
});

test("sign-out during a wake clears it and sends no read-back", async () => {
  const server = createServer();
  let reject;
  server.answer = () => new Promise((_, fail) => (reject = fail));
  const view = mount(server);
  view.button().click();
  view.setAuth("SignedOut");
  assert.equal(view.button(), undefined);
  assert.equal(server.openSubscriptions(), 0);
  reject(new Error("connection lost"));
  await flush();
  assert.equal(server.wakes.length, 1);

  // The wake went on without this client, and signing in shows its real state.
  server.setRun({ runId: "run-1", state: "calling", outcomeClass: "in_flight" });
  view.setAuth("SignedIn");
  assert.match(view.status(), /^Calling/);
  assert.equal(view.intent(), "");
  assert.equal(server.wakes.length, 1);
  view.handle.destroy();
});

test("the owner's second client follows the wake by subscription alone", async () => {
  const server = createServer();
  server.answer = async () => {
    server.setRun({ runId: "run-1", state: "reserved", outcomeClass: "in_flight" });
    return { outcome: "reserved", runId: "run-1" };
  };
  const first = mount(server);
  const second = mount(server);
  first.button().click();
  await flush();
  for (const [state, outcomeClass, expected] of [
    ["reserved", "in_flight", /^Queued/],
    ["calling", "in_flight", /^Calling/],
    ["succeeded", "shared", /Shared a shelf article/],
  ]) {
    server.setRun({ runId: "run-1", state, outcomeClass });
    assert.match(second.status(), expected);
    assert.equal(second.status(), first.status());
    assert.equal(second.isOff(), first.isOff());
  }
  assert.equal(server.subscriptions.length, 2);
  assert.equal(server.wakes.length, 1);
  first.handle.destroy();
  second.handle.destroy();
});

test("paused, held, and unreadable agents say why waking is off", async () => {
  const server = createServer();
  const view = mount(server);
  const hint = () => textOf(view.root, "agent-wake-hint");
  assert.equal(hint(), "");
  server.setAgents([{ ...quietReader, status: "paused" }]);
  assert.match(hint(), /Resume it before waking it/);
  assert.equal(view.isOff(), true);
  server.setAgents([{ ...quietReader, renameRequired: true }]);
  assert.match(hint(), /needs a new display name/);
  assert.equal(view.isOff(), true);
  server.setAgents([{ ...quietReader, displayName: "Margin Marker" }]);
  assert.equal(hint(), "");
  assert.equal(view.button().textContent, "Wake Margin Marker");
  assert.equal(view.isOff(), false);

  server.failRuns(new Error("connection lost"));
  assert.match(view.status(), /could not be loaded, so waking is off/);
  assert.equal(view.isOff(), true);
  view.button().click();
  assert.equal(server.wakes.length, 0);
  server.setRun({ runId: "run-1", state: "passed", outcomeClass: "passed" });
  assert.equal(view.isOff(), false);

  server.setAgents([]);
  assert.equal(view.button(), undefined);
  assert.equal(server.openSubscriptions(), 0);
  view.handle.destroy();
});

test("the control keeps focus, has a name, and announces only changes", async () => {
  const server = createServer();
  const view = mount(server);
  const button = view.button();
  assert.equal(button.tagName, "button");
  assert.equal(button.attributes.type, "button");
  assert.equal(button.attributes.tabindex, undefined);
  assert.equal(button.textContent, "Wake Quiet Reader");
  for (const id of button.attributes["aria-describedby"].split(" ")) {
    assert.equal(
      findAll(view.root, (element) => element.attributes.id === id).length,
      1,
      id,
    );
  }
  for (const role of ["agent-wake-status", "agent-wake-intent"]) {
    assert.equal(byRole(view.root, role).attributes.role, "status");
    assert.equal(byRole(view.root, role).attributes["aria-live"], "polite");
  }

  button.focus();
  button.click();
  assert.equal(view.isOff(), true);
  assert.equal("disabled" in button.attributes, false);
  const status = byRole(view.root, "agent-wake-status");
  const writes = status.textWrites;
  server.setAgents([{ ...quietReader, updatedAt: 2 }]);
  assert.equal(document.activeElement, view.button());
  assert.equal(status.textWrites, writes);

  // An update elsewhere never pulls focus to the control.
  byRole(view.root, "agent-create").focus();
  server.setAgents([{ ...quietReader, updatedAt: 3 }]);
  assert.equal(document.activeElement, byRole(view.root, "agent-create"));
  view.handle.destroy();
});

test("ships on the authenticated path with no polling, motion, or private field", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [app, room, source, ui, css] = await Promise.all([
    read("src/Rescript/App.res"),
    read("src/Rescript/ReadingRoomUi.res"),
    read("src/Rescript/WakeSource.res"),
    read("src/Rescript/WakeUi.res"),
    read("src/theme.css"),
  ]);
  assert.match(app, /~wakeSource=Some\(source\.wakes\)/);
  assert.match(room, /mountAgentManagement\([^)]*~wakeSource,?\s*\)/);
  for (const text of [source, ui]) {
    assert.doesNotMatch(text, /setInterval|setTimeout|requestAnimationFrame/);
    assert.doesNotMatch(text, /subjectId|reservedUnits|hardLimit|claimPayload/i);
    assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|\.style\b/);
  }
  assert.match(css, /\.agent-management button\[aria-disabled="true"\]/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});
