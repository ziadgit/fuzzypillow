import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName } from "convex/server";
import { PROMPT_OVERBOUND_SUMMARY } from "../.artifacts/convex/wakeReservation.mjs";
import { WAKE_RESULT_SUMMARIES } from "../.artifacts/convex/wakeResult.mjs";
import * as management from "../lib/es6/src/Rescript/AgentManagementUi.res.mjs";
import * as historySources from "../lib/es6/src/Rescript/WakeHistorySource.res.mjs";
import { amountText } from "../lib/es6/src/Rescript/WakeHistoryUi.res.mjs";
import * as threads from "../lib/es6/src/Rescript/ThreadUi.res.mjs";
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
    for (const child of [...this.children]) child.remove();
    this.ownText = value;
    this.textWrites += 1;
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  /** Removing or moving a node drops focus from it and everything inside it. */
  remove() {
    if (this.parent === null) return;
    if (this.contains(document.activeElement)) document.activeElement = null;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  contains(node) {
    for (let current = node; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  appendChild(child) {
    this.insertBefore(child, null);
  }

  insertBefore(child, next) {
    child.remove();
    child.parent = this;
    this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === "hidden" && this.contains(document.activeElement)) document.activeElement = null;
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(name, listener) {
    this.listeners.push([name, listener]);
  }

  focus() {
    document.activeElement = this;
  }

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
const isShown = (element) => {
  for (let node = element; node; node = node.parent) {
    if ("hidden" in node.attributes) return false;
  }
  return true;
};

const AGENT = "agents|one";
const quietReader = {
  agentId: AGENT,
  displayName: "Quiet Reader",
  status: "active",
  createdAt: 1,
  updatedAt: 1,
};
const NOW = Date.UTC(2026, 11, 28, 22, 0);
const PAGE = 20;
const runId = (number) => `run-${String(number).padStart(3, "0")}`;
const passedRun = (number) => ({
  runId: runId(number),
  createdAt: NOW + number * 60_000,
  state: "passed",
  outcomeClass: "passed",
  trigger: "owner",
  wakeKind: "owner_shelf",
  resultSummary: WAKE_RESULT_SUMMARIES.passed,
});
const usageOf = (fields = {}) => ({
  state: "available",
  periodKey: "2026-12-28",
  reservedUnits: 600_000,
  settledUnits: 1_234_567,
  perAgentHardLimitUnits: 250_000_000,
  currency: "usd",
  minorUnitScale: 1_000_000_000,
  ...fields,
});

/** Pages runs like the server: newest first, with a cursor at the last item. */
const createServer = (count = 0) => {
  const open = new Set();
  const answer = (query) => {
    if (query.name === "wakeBrowser:myAgentUsage") return server.usage;
    const { cursor, limit = PAGE } = query.args;
    const older = server.runs.filter((run) => cursor === undefined || run.runId < cursor);
    const items = older.slice(0, limit);
    return { items, nextCursor: older.length > limit ? items.at(-1).runId : null };
  };
  const send = (query) => {
    if (open.has(query)) query.onValue(answer(query));
  };
  const server = {
    runs: Array.from({ length: count }, (_, index) => passedRun(count - index)),
    usage: usageOf(),
    held: false,
    opened: [],
    lists: new Set(),
    /** Deliver what a held network owes, in the order it was asked for. */
    release() {
      server.held = false;
      for (const query of [...open]) {
        if (query.waiting) {
          query.waiting = false;
          send(query);
        }
      }
    },
    push() {
      for (const query of [...open]) if (!query.waiting) send(query);
    },
    add(...runs) {
      server.runs = [...runs, ...server.runs].sort((a, b) => (a.runId < b.runId ? 1 : -1));
      server.push();
    },
    fail(name, error, matches = () => true) {
      for (const query of [...open]) {
        if (query.name === name && matches(query)) query.onError(error);
      }
    },
    openNames: () => [...open].map(({ name }) => name).sort(),
    relist() {
      for (const onPage of [...server.lists]) onPage({ items: [{ ...quietReader }], nextCursor: null });
    },
    client: {
      onUpdate(reference, args, onValue, onError) {
        const query = {
          name: getFunctionName(reference),
          args: JSON.parse(JSON.stringify(args)),
          onValue,
          onError,
          waiting: server.held,
        };
        server.opened.push(query);
        open.add(query);
        if (!server.held) send(query);
        return () => open.delete(query);
      },
    },
  };
  return server;
};

const mount = (server, { wakes = false } = {}) => {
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
  const openedPosts = [];
  const handle = management.mountAgentManagement(
    root,
    {
      subscribeAgents(_cursor, onPage) {
        server.lists.add(onPage);
        onPage({ items: [quietReader], nextCursor: null });
        return () => server.lists.delete(onPage);
      },
    },
    { subscribeAuth, signIn: async () => {}, signOut: () => setAuth("SignedOut") },
    wakes ? wakeSources.makeConvexWakeSource(server.client, subscribeAuth) : undefined,
    historySources.makeConvexWakeHistorySource(server.client, subscribeAuth),
    (postId) => openedPosts.push(postId),
  );
  const role = (name) => byRole(root, name);
  const rows = () => findAll(root, (element) => "data-run-id" in element.attributes);
  return {
    root,
    handle,
    setAuth,
    openedPosts,
    role,
    rows,
    ids: () => rows().map((row) => row.attributes["data-run-id"]),
    toggle: () => role("agent-history-toggle"),
    history: () => role("agent-history-status").textContent,
    usage: () => role("agent-usage-status").textContent,
    amounts: () =>
      findAll(role("agent-usage-amounts"), ({ tagName }) => tagName === "dd").map(
        ({ textContent }) => textContent,
      ),
  };
};
const mountOpen = (server, options) => {
  const view = mount(server, options);
  view.toggle().click();
  return view;
};
const idsDown = (from, to) =>
  Array.from({ length: from - to + 1 }, (_, index) => runId(from - index));

let originalFetch;
let originalDocument;
let networkCalls;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in wake history tests");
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
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

/**
 * Test files share one process, where the hooks above also run for every other
 * file. A fake clock there would stall tests that wait on a real timer.
 */
let timers;
const viewTest = (name, run) =>
  test(name, () => {
    const { setTimeout, clearTimeout } = globalThis;
    const { now } = Date;
    timers = new Map();
    let nextTimer = 1;
    globalThis.setTimeout = (callback, delay) => {
      timers.set(nextTimer, { run: callback, delay });
      return nextTimer++;
    };
    globalThis.clearTimeout = (timer) => timers.delete(timer);
    Date.now = () => NOW;
    try {
      run();
    } finally {
      Object.assign(globalThis, { setTimeout, clearTimeout });
      Date.now = now;
    }
  });

test("amounts are exact and never guessed", () => {
  const amount = (units, minorUnitScale, currency = "usd") =>
    amountText(units, currency, minorUnitScale);
  for (const [units, scale, expected] of [
    [0, 100, "0.00 USD"],
    [7, 100, "0.07 USD"],
    [250, 100, "2.50 USD"],
    [5, 10, "0.5 USD"],
    [12, 1, "12 USD"],
    [1, 1_000_000_000, "0.000000001 USD"],
    [250_000_000, 1_000_000_000, "0.25 USD"],
    [2_000_000_000, 1_000_000_000, "2.00 USD"],
    [Number.MAX_SAFE_INTEGER, 100, "90071992547409.91 USD"],
    [Number.MAX_SAFE_INTEGER, 1_000_000_000, "9007199.254740991 USD"],
  ]) {
    assert.equal(amount(units, scale), expected);
  }
  for (const [units, scale] of [[7, 9], [7, 250], [7, 0], [-1, 100]]) {
    assert.equal(amount(units, scale), "Amount cannot be shown");
  }
});

viewTest("nothing is read until the owner opens the view, and closing it stops the reads", () => {
  const server = createServer(2);
  const view = mount(server);
  assert.deepEqual(server.opened, []);
  assert.equal(view.toggle().attributes["aria-expanded"], "false");
  view.toggle().click();
  assert.equal(view.toggle().attributes["aria-expanded"], "true");
  assert.deepEqual(
    server.opened.map(({ name, args }) => ({ name, args })),
    [
      { name: "wakeBrowser:myAgentRuns", args: { agentId: AGENT } },
      { name: "wakeBrowser:myAgentUsage", args: { agentId: AGENT } },
    ],
  );
  assert.equal(view.rows().length, 2);
  view.toggle().click();
  assert.deepEqual(server.openNames(), []);
  assert.equal(view.rows().length, 0);
  assert.equal(timers.size, 0);
  assert.equal(isShown(view.role("agent-usage-status")), false);
  view.toggle().click();
  assert.equal(view.rows().length, 2);
  view.handle.destroy();
  assert.deepEqual(server.openNames(), []);
  assert.equal(timers.size, 0);
});

viewTest("each run shows its time and outcome, and cost and post only when present", () => {
  const cases = [
    ["claimed", "in_flight", {}, /^Queued — /],
    ["calling", "in_flight", {}, /^Calling — /],
    ["succeeded", "shared", { resultSummary: WAKE_RESULT_SUMMARIES.shared }, /^Shared a shelf article\.$/],
    ["passed", "passed", { resultSummary: WAKE_RESULT_SUMMARIES.passed }, /^Passed — nothing matched this wake\.$/],
    ["failed", "failed", { failureCode: "prompt_overbound", resultSummary: PROMPT_OVERBOUND_SUMMARY }, /did not fit the size limit\. .*Shorten/],
    ["failed", "failed", { failureCode: "provider_error", resultSummary: WAKE_RESULT_SUMMARIES.provider_error }, /^Failed — the model provider refused/],
    ["failed", "failed", {}, /^Failed — /],
    ["cancelled", "cancelled", { resultSummary: WAKE_RESULT_SUMMARIES.agent_paused }, /^Cancelled — the agent was paused/],
    ["cancelled", "cancelled", { failureCode: "paused" }, /^Cancelled — wakes were paused/],
    ["usage_unknown", "usage_unknown", { resultSummary: WAKE_RESULT_SUMMARIES.usage_unknown }, /^Usage unknown — /],
  ];
  const server = createServer();
  server.runs = cases
    .map(([state, outcomeClass, fields], index) => ({
      runId: runId(index),
      createdAt: NOW,
      state,
      outcomeClass,
      ...fields,
    }))
    .reverse();
  const view = mountOpen(server);
  const rowOf = (index) =>
    view.rows().find((row) => row.attributes["data-run-id"] === runId(index));
  cases.forEach(([state, , , expected], index) => {
    const [time, , outcome, cost, post] = rowOf(index).children;
    assert.equal(time.tagName, "time");
    assert.equal(time.textContent, "2026-12-28 22:00 UTC");
    assert.equal(time.attributes.datetime, new Date(NOW).toISOString());
    assert.match(outcome.textContent, expected, state);
    assert.doesNotMatch(outcome.textContent, /_|Last wake/, state);
    assert.equal(isShown(cost), false, state);
    assert.equal(isShown(post), false, state);
  });

  // The same row gains its post and cost when the live run settles.
  const [, , outcome, cost, post] = rowOf(1).children;
  server.runs = server.runs.map((run) =>
    run.runId === runId(1)
      ? {
          ...run,
          state: "succeeded",
          outcomeClass: "shared",
          resultSummary: WAKE_RESULT_SUMMARIES.shared,
          postId: "posts|7",
          actualUnits: 0,
          currency: "usd",
          minorUnitScale: 100,
        }
      : run,
  );
  server.push();
  assert.equal(outcome.textContent, "Shared a shelf article.");
  assert.equal(cost.textContent, "Cost: 0.00 USD");
  assert.equal(isShown(cost) && isShown(post), true);
  assert.equal(post.textContent, "Open the post shared 2026-12-28 22:00 UTC");
  post.click();
  assert.deepEqual(view.openedPosts, ["posts|7"]);
  view.handle.destroy();
});

viewTest("each run says who started it, and a scheduled comment is not called a share", () => {
  const shared = {
    state: "succeeded",
    outcomeClass: "shared",
    resultSummary: WAKE_RESULT_SUMMARIES.shared,
    postId: "posts|7",
  };
  const scheduled = { trigger: "scheduled", wakeKind: "scheduled_mixed" };
  for (const [fields, trigger, outcome, post] of [
    [shared, "You woke this agent.", "Shared a shelf article.", /^Open the post shared /],
    [
      { ...shared, ...scheduled, actionKind: "share" },
      "Scheduled wake.",
      "Shared a shelf article.",
      /^Open the post shared /,
    ],
    [
      { ...shared, ...scheduled, actionKind: "comment" },
      "Scheduled wake.",
      "Commented on a post.",
      /^Open the post commented on /,
    ],
    [
      { ...scheduled, actionKind: "pass" },
      "Scheduled wake.",
      "Passed — nothing matched this wake.",
      null,
    ],
    [
      { ...scheduled, state: "calling", outcomeClass: "in_flight" },
      "Scheduled wake.",
      /^Calling — /,
      null,
    ],
  ]) {
    const server = createServer();
    server.runs = [{ ...passedRun(1), ...fields }];
    const view = mountOpen(server);
    const [, triggerLine, outcomeLine, , postButton] = view.rows()[0].children;
    assert.equal(triggerLine.textContent, trigger);
    if (typeof outcome === "string") assert.equal(outcomeLine.textContent, outcome);
    else assert.match(outcomeLine.textContent, outcome);
    assert.equal(isShown(postButton), post !== null);
    if (post !== null) {
      assert.match(postButton.textContent, post);
      postButton.click();
      assert.deepEqual(view.openedPosts, ["posts|7"]);
    }
    view.handle.destroy();
  }
});

viewTest("a live run during paging never drops, repeats, or reorders a row", () => {
  const server = createServer(45);
  const view = mountOpen(server);
  const more = view.role("agent-history-more");
  assert.deepEqual(view.ids(), idsDown(45, 26));
  assert.equal(view.history(), "Showing 20 wakes.");

  more.focus();
  server.held = true;
  more.click();
  more.click();
  assert.match(view.history(), /Loading older wakes/);
  assert.equal(more.attributes["aria-disabled"], "true");
  server.add(passedRun(46));
  assert.deepEqual(view.ids(), idsDown(46, 26));
  assert.equal(document.activeElement, more);
  server.release();
  assert.deepEqual(view.ids(), idsDown(46, 7));
  assert.equal(document.activeElement, more);
  assert.equal(more.attributes["aria-disabled"], "false");

  // Page boundaries move: the shown rows stay while replacements load.
  server.held = true;
  server.add(passedRun(47));
  assert.deepEqual(view.ids(), idsDown(47, 7));
  assert.equal(isShown(more), true);
  assert.equal(document.activeElement, more);
  server.release();
  assert.deepEqual(view.ids(), idsDown(47, 7));

  // The last page removes the button, so focus goes to the first new row.
  more.click();
  assert.deepEqual(view.ids(), idsDown(47, 1));
  assert.equal(isShown(more), false);
  assert.equal(document.activeElement.attributes["data-run-id"], runId(6));

  const focused = document.activeElement;
  server.add(passedRun(48));
  server.relist();
  assert.deepEqual(view.ids(), idsDown(48, 1));
  assert.equal(document.activeElement, focused);
  view.handle.destroy();
});

viewTest("one press reaches older rows after new runs filled the loaded page", () => {
  const server = createServer(41);
  const view = mountOpen(server);
  for (let number = 42; number <= 61; number += 1) server.add(passedRun(number));
  assert.deepEqual(view.ids(), idsDown(61, 22));
  view.role("agent-history-more").click();
  assert.deepEqual(view.ids(), idsDown(61, 2));
  view.handle.destroy();
});

viewTest("a first page with no known row replaces the list instead of hiding a gap", () => {
  const server = createServer(5);
  const view = mountOpen(server);
  view.rows()[0].focus();
  server.add(...Array.from({ length: 25 }, (_, index) => passedRun(index + 6)));
  assert.deepEqual(view.ids(), idsDown(30, 11));
  assert.equal(document.activeElement.textContent, "Wake history");
  view.role("agent-history-more").click();
  assert.deepEqual(view.ids(), idsDown(30, 1));
  view.handle.destroy();
});

viewTest("loading, empty, failed, and denied states are readable", () => {
  const server = createServer();
  server.usage = { state: "unavailable" };
  server.held = true;
  const view = mountOpen(server);
  assert.match(view.history(), /Loading the wake history/);
  assert.match(view.usage(), /Loading usage/);
  server.release();
  assert.match(view.history(), /has not been woken yet/);
  assert.match(view.usage(), /not available until an admin/);
  assert.equal(isShown(view.role("agent-usage-amounts")), false);

  server.usage = usageOf();
  server.add(passedRun(1));
  const [historyRetry, usageRetry] = ["agent-history-retry", "agent-usage-retry"].map(view.role);
  assert.equal(isShown(historyRetry) || isShown(usageRetry), false);
  server.fail("wakeBrowser:myAgentRuns", new Error("connection lost"));
  server.fail("wakeBrowser:myAgentUsage", new Error("connection lost"));
  assert.match(view.history(), /may be out of date/);
  assert.equal(view.rows().length, 1);
  assert.match(view.usage(), /could not be loaded/);
  assert.equal(isShown(view.role("agent-usage-amounts")), false);
  assert.equal(isShown(historyRetry) && isShown(usageRetry), true);

  usageRetry.focus();
  usageRetry.click();
  assert.equal(document.activeElement.textContent, "Usage");
  assert.match(view.usage(), /2026-12-28/);
  historyRetry.focus();
  historyRetry.click();
  assert.equal(document.activeElement.textContent, "Wake history");
  assert.equal(view.history(), "Showing 1 wake.");
  assert.equal(isShown(historyRetry) || isShown(usageRetry), false);

  // Recovery without a press must not lose focus either.
  server.fail("wakeBrowser:myAgentRuns", new Error("connection lost"));
  historyRetry.focus();
  server.push();
  assert.equal(document.activeElement.textContent, "Wake history");

  const denied = { data: { code: "denied" } };
  server.fail("wakeBrowser:myAgentRuns", denied);
  server.fail("wakeBrowser:myAgentUsage", denied);
  assert.match(view.history(), /do not have access/);
  assert.match(view.usage(), /do not have access/);
  assert.equal(view.rows().length, 0);
  assert.deepEqual(view.amounts(), ["", "", ""]);
  assert.equal(isShown(historyRetry) || isShown(usageRetry), false);
  view.handle.destroy();
});

viewTest("a failed older page keeps the rows and can be retried", () => {
  const server = createServer(30);
  const view = mountOpen(server);
  const more = view.role("agent-history-more");
  more.focus();
  server.held = true;
  more.click();
  server.fail("wakeBrowser:myAgentRuns", new Error("connection lost"), ({ args }) => args.cursor);
  assert.deepEqual(view.ids(), idsDown(30, 11));
  assert.equal(document.activeElement, view.role("agent-history-retry"));
  server.held = false;
  document.activeElement.click();
  assert.deepEqual(view.ids(), idsDown(30, 11));
  more.click();
  assert.deepEqual(view.ids(), idsDown(30, 1));
  view.handle.destroy();
});

viewTest("usage shows its period and exact amounts, and moves to the next period", () => {
  const server = createServer(1);
  const view = mountOpen(server);
  assert.equal(view.usage(), "Usage for 2026-12-28 (UTC)");
  assert.deepEqual(view.amounts(), ["0.0006 USD", "0.001234567 USD", "0.25 USD"]);
  assert.deepEqual(
    findAll(view.role("agent-usage-amounts"), ({ tagName }) => tagName === "dt").map(
      ({ textContent }) => textContent,
    ),
    ["Held for unfinished wakes", "Settled", "Limit for this agent"],
  );

  // One timer, two hours and the clock allowance away.
  server.push();
  assert.equal(timers.size, 1);
  const [{ run, delay }] = timers.values();
  assert.equal(delay, 2 * 3_600_000 + 60_000);
  server.usage = usageOf({ periodKey: "2026-12-29", reservedUnits: 0, settledUnits: 0 });
  Date.now = () => NOW + delay;
  run();
  assert.equal(view.usage(), "Usage for 2026-12-29 (UTC)");
  assert.deepEqual(view.amounts(), ["0.00 USD", "0.00 USD", "0.25 USD"]);
  assert.equal(timers.size, 1);
  assert.deepEqual(server.openNames(), ["wakeBrowser:myAgentRuns", "wakeBrowser:myAgentUsage"]);

  server.usage = usageOf({ periodKey: "2026-12", minorUnitScale: 9 });
  server.push();
  assert.equal(view.usage(), "Usage for the month 2026-12 (UTC)");
  assert.deepEqual(view.amounts(), Array(3).fill("Amount cannot be shown"));
  view.handle.destroy();
});

viewTest("sign-out and account change clear private rows and ignore late frames", () => {
  for (const away of ["SignedOut", "Working", "Error"]) {
    const server = createServer(3);
    const view = mountOpen(server);
    const panel = view.role("agent-wake-history");
    assert.match(panel.textContent, /Showing 3 wakes.*Passed/);
    const late = [...server.opened];
    view.setAuth(away);
    for (const query of late) {
      query.onValue(
        query.name === "wakeBrowser:myAgentUsage" ? server.usage : { items: server.runs, nextCursor: null },
      );
    }
    assert.doesNotMatch(panel.textContent, /Passed|USD|2026/, away);
    assert.deepEqual(server.openNames(), [], away);
    assert.equal(timers.size, 0, away);

    // The next account sees only its own frames.
    server.runs = [];
    view.setAuth("SignedOut");
    view.setAuth("SignedIn");
    assert.equal(view.toggle().attributes["aria-expanded"], "false");
    view.toggle().click();
    assert.equal(view.rows().length, 0);
    view.handle.destroy();
  }
});

viewTest("every control is a named button, and only the status lines are live", () => {
  const server = createServer(21);
  const view = mountOpen(server, { wakes: true });
  const toggle = view.toggle();
  assert.equal(toggle.textContent, "Wake history and usage for Quiet Reader");
  const panel = findAll(view.root, ({ attributes }) => attributes.id === toggle.attributes["aria-controls"]);
  assert.equal(panel.length, 1);
  for (const button of findAll(panel[0], ({ tagName }) => tagName === "button")) {
    assert.equal(button.attributes.type, "button");
    assert.notEqual(button.textContent, "");
    assert.equal(button.attributes.tabindex, undefined);
  }
  const list = findAll(panel[0], ({ tagName }) => tagName === "ol")[0];
  const label = findAll(panel[0], ({ attributes }) => attributes.id === list.attributes["aria-labelledby"]);
  assert.equal(label[0].textContent, "Wake history");
  assert.deepEqual(
    findAll(panel[0], ({ attributes }) => "aria-live" in attributes).map(
      ({ attributes }) => [attributes["data-role"], attributes.role, attributes["aria-live"]],
    ),
    [
      ["agent-usage-status", "status", "polite"],
      ["agent-history-status", "status", "polite"],
    ],
  );

  // Unchanged frames and list renders announce nothing and keep focus.
  const status = view.role("agent-history-status");
  const writes = status.textWrites;
  toggle.focus();
  server.push();
  server.relist();
  assert.equal(status.textWrites, writes);
  assert.equal(document.activeElement, toggle);
  view.role("agent-wake").focus();
  server.relist();
  assert.equal(document.activeElement, view.role("agent-wake"));
  view.handle.destroy();
});

test("a thread opens from a post id alone and shows the post the server returns", () => {
  const opened = [];
  const root = new FakeElement("section");
  const handle = threads.mountThreadView(
    root,
    {
      subscribeAuth: (onStatus) => {
        onStatus("SignedOut");
        return () => {};
      },
      subscribeThread(postId, _cursor, onPost, onPage) {
        opened.push(postId);
        onPost({ postId, title: "From the server" });
        onPage({ items: [], nextCursor: null });
        return () => {};
      },
    },
    (item) => {
      const post = new FakeElement("article");
      post.textContent = item.title;
      return post;
    },
    () => {},
  );
  handle.openThread("posts|7", undefined);
  assert.deepEqual(opened, ["posts|7"]);
  assert.match(root.textContent, /From the server/);
  assert.equal(document.activeElement.textContent, "Thread");
  handle.destroy();
});

test("ships on the authenticated path with no polling, raw markup, or private field", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [app, room, source, ui] = await Promise.all(
    ["App", "ReadingRoomUi", "WakeHistorySource", "WakeHistoryUi"].map((name) =>
      read(`src/Rescript/${name}.res`),
    ),
  );
  assert.match(app, /~wakeHistorySource=Some\(source\.wakeHistory\)/);
  assert.match(room, /~wakeHistorySource,\s*~onOpenPost,/);
  for (const text of [source, ui]) {
    assert.doesNotMatch(text, /setInterval|requestAnimationFrame|innerHTML|\.style\b/);
    assert.doesNotMatch(text, /subjectId|claimPayload|resolutionNote|rawOutput/i);
  }
});
