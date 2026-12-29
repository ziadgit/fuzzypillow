import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";
import { getFunctionName } from "convex/server";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import * as management from "../lib/es6/src/Rescript/AgentManagementUi.res.mjs";
import * as schedulingSources from "../lib/es6/src/Rescript/SchedulingSource.res.mjs";
import {
  durationText,
  maxWaitDays,
  parseWait,
} from "../lib/es6/src/Rescript/SchedulingUi.res.mjs";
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
    this.value = "";
    this.checked = false;
  }

  set textContent(value) {
    for (const child of [...this.children]) child.remove();
    this.ownText = value;
    this.textWrites += 1;
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  /** Removing or hiding a node drops focus from it and everything inside it. */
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
    child.remove();
    child.parent = this;
    this.children.push(child);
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

  dispatch(type) {
    for (const [name, listener] of this.listeners) if (name === type) listener({ type });
  }

  focus() {
    document.activeElement = this;
  }

  click() {
    if (!("disabled" in this.attributes)) this.dispatch("click");
  }

  enter(value) {
    this.value = value;
    this.dispatch("input");
  }

  check(checked) {
    this.checked = checked;
    this.dispatch("input");
  }
}

const findAll = (element, predicate) => [
  ...(predicate(element) ? [element] : []),
  ...element.children.flatMap((child) => findAll(child, predicate)),
];
const isShown = (element) => {
  for (let node = element; node; node = node.parent) {
    if ("hidden" in node.attributes) return false;
  }
  return true;
};
const flush = async () => {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const AGENT = "agents|one";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FLOOR = 2 * HOUR;
const ACTED_AT = Date.UTC(2026, 11, 28, 22, 0);
const quietReader = {
  agentId: AGENT,
  displayName: "Quiet Reader",
  status: "active",
  createdAt: 1,
  updatedAt: 1,
};
const rejection = (code) => Promise.reject({ data: { code } });
const lost = () => Promise.reject(new Error("connection lost"));

/** One deployment with the server's rules, watched by any number of clients. */
const createServer = (fields = {}) => {
  const open = new Set();
  const lists = new Set();
  const server = {
    floor: FLOOR,
    actedAt: ACTED_AT,
    scheduled: { enabled: false },
    saves: [],
    reads: 0,
    view() {
      const { enabled, cooldownMs } = server.scheduled;
      const own = cooldownMs === undefined ? {} : { ownerCooldownMs: cooldownMs };
      if (server.floor === null) return { enabled, pacingConfigured: false, ...own };
      const effectiveCooldownMs = Math.max(server.floor, cooldownMs ?? 0);
      return {
        enabled,
        pacingConfigured: true,
        ...own,
        effectiveCooldownMs,
        ...(server.actedAt === null
          ? {}
          : { nextEligibleAt: server.actedAt + effectiveCooldownMs }),
      };
    },
    push() {
      for (const { onValue } of [...open]) onValue(server.view());
    },
    fail(error) {
      for (const { onError } of [...open]) onError(error);
    },
    set(changes) {
      Object.assign(server, changes);
      server.push();
    },
    apply({ enabled, cooldownMs }) {
      const changed = cooldownMs !== undefined && cooldownMs !== server.scheduled.cooldownMs;
      if (enabled || changed) {
        if (server.floor === null) return rejection("pacing_unconfigured");
        if (
          cooldownMs !== undefined &&
          (cooldownMs < server.floor || cooldownMs > pacingLimits.MAX_OWNER_COOLDOWN_MS)
        ) {
          return rejection("slowdown_invalid");
        }
      }
      const scheduled = { enabled, ...(cooldownMs === undefined ? {} : { cooldownMs }) };
      server.set({ scheduled });
      return Promise.resolve({ scheduled });
    },
    answer: (args) => server.apply(args),
    read: async () => server.view(),
    opened: [],
    openCount: () => open.size,
    relist(agent = quietReader) {
      for (const onPage of [...lists]) onPage({ items: [{ ...agent }], nextCursor: null });
    },
    agentSource: {
      subscribeAgents(_cursor, onPage) {
        lists.add(onPage);
        onPage({ items: [quietReader], nextCursor: null });
        return () => lists.delete(onPage);
      },
    },
    client: {
      onUpdate(reference, args, onValue, onError) {
        assert.equal(getFunctionName(reference), "agentBrowser:myAgentScheduling");
        assert.deepEqual(args, { agentId: AGENT });
        const query = { onValue, onError };
        server.opened.push(query);
        open.add(query);
        if (!server.held) onValue(server.view());
        return () => open.delete(query);
      },
      query(reference, args) {
        assert.equal(getFunctionName(reference), "agentBrowser:myAgentScheduling");
        assert.deepEqual(args, { agentId: AGENT });
        server.reads += 1;
        return server.read();
      },
      mutation(reference, args) {
        assert.equal(getFunctionName(reference), "agentBrowser:setAgentScheduling");
        // The transport drops undefined fields.
        const sent = JSON.parse(JSON.stringify(args));
        server.saves.push(sent);
        return server.answer(sent);
      },
    },
    ...fields,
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
    undefined,
    undefined,
    undefined,
    schedulingSources.makeConvexSchedulingSource(server.client, subscribeAuth),
  );
  const role = (name) =>
    findAll(root, ({ attributes }) => attributes["data-role"] === name)[0];
  const part = (name) => role(`agent-schedule-${name}`);
  return {
    root,
    handle,
    setAuth,
    panel: () => role("agent-scheduling"),
    part,
    text: (name) => part(name).textContent,
    entry: () => [part("enabled").checked, part("amount").value, part("unit").value],
    async save() {
      part("save").click();
      await flush();
    },
  };
};

afterEach(() => {
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

/**
 * Test files share one process, where another file's hooks also run here, so
 * each test installs its own document.
 */
const viewTest = (name, run) =>
  test(name, async () => {
    const { document, fetch } = globalThis;
    let networkCalls = 0;
    globalThis.fetch = async () => {
      networkCalls += 1;
      throw new Error("network access is forbidden in scheduling tests");
    };
    globalThis.document = {
      activeElement: null,
      createElement: (tagName) => new FakeElement(tagName),
    };
    try {
      await run();
    } finally {
      Object.assign(globalThis, { document, fetch });
    }
    assert.equal(networkCalls, 0);
  });

test("waits read and parse exactly within the server's ceiling", () => {
  assert.equal(maxWaitDays * DAY, pacingLimits.MAX_OWNER_COOLDOWN_MS);
  for (const [ms, expected] of [
    [HOUR, "1 hour"],
    [6 * HOUR, "6 hours"],
    [DAY + 90 * 60_000, "1 day 1 hour 30 minutes"],
    [90 * DAY, "90 days"],
    [HOUR + 1, "1 hour 1 minute"],
  ]) {
    assert.equal(durationText(ms), expected);
  }
  const ok = (text, unit) => {
    const parsed = parseWait(text, unit);
    assert.equal(parsed.TAG, "Ok", text);
    return parsed._0;
  };
  assert.equal(ok("", "hours"), undefined);
  assert.equal(ok("1.5", "hours"), 1.5 * HOUR);
  assert.equal(ok("90", "days"), 90 * DAY);
  for (const text of ["0", "-1", "91", "1e3", "soon", "1,5", "."]) {
    assert.equal(parseWait(text, "days").TAG, "Error", text);
  }
});

viewTest("every state reads as text without a balance or a blocking reason", () => {
  const cases = [
    [{}, /^Scheduled waking is off\./, /at least 2 hours/, /^$/, true],
    [
      { scheduled: { enabled: true } },
      /^Scheduled waking is on\.$/,
      /at least 2 hours/,
      /^Earliest possible scheduled wake: 2026-12-29 00:00 UTC\. This is not a promise/,
      true,
    ],
    [
      { scheduled: { enabled: true, cooldownMs: DAY } },
      /on\.$/,
      /at least 1 day after/,
      /2026-12-29 22:00 UTC/,
      true,
    ],
    [
      { scheduled: { enabled: true, cooldownMs: HOUR } },
      /on\.$/,
      /at least 2 hours .*saved wait of 1 hour is shorter than the community's/,
      /2026-12-29 00:00 UTC/,
      true,
    ],
    [{ scheduled: { enabled: true }, actedAt: null }, /on\.$/, /2 hours/, /not shared, commented, or had a scheduled wake yet.*not a promise/, true],
    [{ floor: null }, /inactive — pacing is not configured by admins\.$/, /^$/, /^$/, false],
    [
      { floor: null, scheduled: { enabled: true } },
      /inactive — pacing is not configured by admins\. Your choice/,
      /^$/,
      /^$/,
      true,
    ],
  ];
  for (const [fields, state, wait, next, editable] of cases) {
    const server = createServer(fields);
    const view = mount(server);
    assert.match(view.text("state"), state);
    assert.match(view.text("wait"), wait);
    assert.match(view.text("next"), next);
    assert.equal(isShown(view.part("save")), editable);
    assert.doesNotMatch(
      view.panel().textContent,
      /_|\$|USD|budget|balance|spend|paused|blocked|limit reached/i,
    );
    assert.match(view.text("limit"), /only slow this agent down/);
    assert.deepEqual(server.saves, []);
    view.handle.destroy();
  }

  const server = createServer({ held: true });
  const view = mount(server);
  assert.match(view.text("state"), /^Loading/);
  assert.equal(isShown(view.part("save")), false);
  server.fail(new Error("connection lost"));
  assert.match(view.text("state"), /could not be loaded/);
  server.push();
  assert.match(view.text("state"), /is off/);
  server.fail({ data: { code: "denied" } });
  assert.match(view.text("state"), /do not have access/);
  assert.equal(view.text("wait"), "");
  view.handle.destroy();
});

viewTest("turning on, slowing down, and turning off each send the whole choice", async () => {
  const server = createServer();
  const view = mount(server);
  view.part("enabled").check(true);
  await view.save();
  assert.equal(view.text("outcome"), "Schedule saved.");
  assert.match(view.text("state"), /is on/);

  view.part("amount").enter("3");
  view.part("unit").enter("days");
  await view.save();
  assert.match(view.text("wait"), /at least 3 days/);
  assert.deepEqual(view.entry(), [true, "3", "days"]);

  view.part("enabled").check(false);
  await view.save();
  assert.match(view.text("state"), /is off/);
  view.part("amount").enter("");
  await view.save();
  assert.deepEqual(server.saves, [
    { agentId: AGENT, enabled: true },
    { agentId: AGENT, enabled: true, cooldownMs: 3 * DAY },
    { agentId: AGENT, enabled: false, cooldownMs: 3 * DAY },
    { agentId: AGENT, enabled: false },
  ]);
  assert.equal(server.reads, 0);
  view.handle.destroy();
});

viewTest("an untouched wait is sent back exactly as stored", async () => {
  const cooldownMs = FLOOR + 1;
  const server = createServer({ scheduled: { enabled: true, cooldownMs } });
  const view = mount(server);
  view.part("enabled").check(false);
  await view.save();
  assert.deepEqual(server.saves, [{ agentId: AGENT, enabled: false, cooldownMs }]);
  view.handle.destroy();
});

viewTest("without pacing the owner can still turn participation off", async () => {
  const server = createServer({ floor: null, scheduled: { enabled: true, cooldownMs: DAY } });
  const view = mount(server);
  view.part("amount").enter("2");
  await view.save();
  assert.match(view.text("outcome"), /admins have not configured pacing/);
  view.part("discard").click();
  view.part("enabled").check(false);
  view.part("save").focus();
  await view.save();
  assert.deepEqual(server.scheduled, { enabled: false, cooldownMs: DAY });
  assert.equal(isShown(view.part("save")), false);
  assert.equal(document.activeElement.textContent, "Scheduled waking for Quiet Reader");
  view.handle.destroy();
});

viewTest("a rejected save keeps the entry and is sent once", async () => {
  const server = createServer();
  const view = mount(server);
  view.part("enabled").check(true);
  view.part("amount").enter("1");
  await view.save();
  assert.match(view.text("outcome"), /^Not saved — .*community's shortest wait/);
  assert.equal(view.part("amount").attributes["aria-invalid"], "true");
  assert.notEqual(view.text("problem"), "");
  assert.deepEqual(view.entry(), [true, "1", "hours"]);
  server.push();
  server.relist();
  assert.deepEqual(view.entry(), [true, "1", "hours"]);
  assert.match(view.text("state"), /is off/);
  assert.equal(server.saves.length, 1);

  for (const [code, expected] of [
    ["unauthenticated", /sign in again/],
    ["denied", /do not have access/],
    ["account_inactive", /do not have access/],
    ["agent_deleted", /do not have access/],
    ["something_new", /Please try again/],
  ]) {
    server.answer = () => rejection(code);
    await view.save();
    assert.match(view.text("outcome"), expected, code);
    assert.doesNotMatch(view.text("outcome"), /_/, code);
    assert.deepEqual(view.entry(), [true, "1", "hours"], code);
  }
  assert.equal(server.reads, 0);

  // A wait the browser can already refuse is never sent.
  const sent = server.saves.length;
  view.part("amount").enter("soon");
  await view.save();
  assert.equal(server.saves.length, sent);
  assert.match(view.text("problem"), /up to 90 days/);
  assert.equal(document.activeElement, view.part("amount"));
  view.handle.destroy();
});

viewTest("a lost answer is read back once and never sent again", async () => {
  // The save happened, but its answer and the live frame did not arrive.
  const landed = createServer();
  landed.answer = ({ enabled }) => {
    landed.scheduled = { enabled };
    return lost();
  };
  let view = mount(landed);
  view.part("enabled").check(true);
  await view.save();
  assert.equal(view.text("outcome"), "Schedule saved.");
  assert.match(view.text("state"), /is on/);
  assert.deepEqual([landed.saves.length, landed.reads], [1, 1]);
  view.handle.destroy();

  for (const [read, expected] of [
    [undefined, /saved schedule does not show it.*still here/],
    [lost, /could not confirm whether.*still here/],
  ]) {
    const server = createServer({ answer: lost, ...(read && { read }) });
    view = mount(server);
    view.part("enabled").check(true);
    view.part("amount").enter("5");
    await view.save();
    assert.match(view.text("outcome"), expected);
    assert.deepEqual(view.entry(), [true, "5", "hours"]);
    assert.match(view.text("state"), /is off/);
    server.push();
    await flush();
    assert.deepEqual([server.saves.length, server.reads], [1, 1]);

    // A later live frame can still confirm it.
    server.set({ scheduled: { enabled: true, cooldownMs: 5 * HOUR } });
    assert.equal(view.text("outcome"), "Schedule saved.");
    assert.equal(server.saves.length, 1);
    view.handle.destroy();
  }
});

viewTest("a second press waits, and edits made during a save stay unsaved", async () => {
  const server = createServer();
  let respond;
  server.answer = () => new Promise((resolve) => (respond = resolve));
  const view = mount(server);
  view.part("enabled").check(true);
  view.part("save").focus();
  view.part("save").click();
  view.part("save").click();
  assert.equal(server.saves.length, 1);
  assert.equal(view.part("save").attributes["aria-disabled"], "true");
  assert.equal("disabled" in view.part("save").attributes, false);
  assert.equal(document.activeElement, view.part("save"));
  view.part("amount").enter("9");
  respond({ scheduled: { enabled: true } });
  await flush();
  assert.match(view.text("outcome"), /later changes are not saved yet/);
  assert.deepEqual(view.entry(), [true, "9", "hours"]);
  assert.equal(view.part("save").attributes["aria-disabled"], "false");
  view.handle.destroy();
});

viewTest("the owner's second client follows a save and keeps its own entry", async () => {
  const server = createServer();
  const [first, second] = [mount(server), mount(server)];
  first.part("enabled").check(true);
  await first.save();
  for (const name of ["state", "wait", "next"]) {
    assert.equal(second.text(name), first.text(name));
  }
  assert.deepEqual(second.entry(), first.entry());

  second.part("amount").enter("4");
  first.part("enabled").check(false);
  await first.save();
  assert.match(second.text("state"), /is off/);
  assert.deepEqual(second.entry(), [false, "4", "hours"]);
  assert.match(second.text("outcome"), /changed while you were editing/);
  second.part("discard").click();
  assert.deepEqual(second.entry(), [false, "", "hours"]);
  first.handle.destroy();
  second.handle.destroy();
  assert.equal(server.openCount(), 0);
});

viewTest("sign-out and account change clear the schedule, the entry, and late answers", async () => {
  for (const away of ["SignedOut", "Working", "Error"]) {
    const server = createServer({ scheduled: { enabled: true, cooldownMs: 3 * DAY } });
    let reject;
    server.answer = () => new Promise((_, fail) => (reject = fail));
    const view = mount(server);
    const panel = view.panel();
    const [enabled, amount] = [view.part("enabled"), view.part("amount")];
    amount.enter("7");
    view.part("save").click();
    const late = [...server.opened];
    view.setAuth(away);
    for (const { onValue } of late) onValue(server.view());
    reject(new Error("connection lost"));
    await flush();
    assert.doesNotMatch(panel.textContent, /is on|3 days|2026|saved\./, away);
    assert.deepEqual([enabled.checked, amount.value], [false, ""], away);
    assert.deepEqual([server.openCount(), server.reads], [0, 0], away);

    // The next account sees only its own frame.
    server.scheduled = { enabled: false };
    view.setAuth("SignedOut");
    view.setAuth("SignedIn");
    assert.match(view.text("state"), /is off/);
    assert.equal(view.text("outcome"), "");
    assert.deepEqual(view.entry(), [false, "", "hours"]);
    view.handle.destroy();
  }
});

viewTest("controls are labelled, described, and keep focus, and only changes are announced", () => {
  const server = createServer();
  const view = mount(server);
  const panel = view.panel();
  const byId = (id) => findAll(view.root, ({ attributes }) => attributes.id === id);
  assert.equal(panel.attributes.role, "group");
  assert.equal(
    byId(panel.attributes["aria-labelledby"])[0].textContent,
    "Scheduled waking for Quiet Reader",
  );
  const controls = findAll(panel, ({ tagName }) => ["input", "select", "button"].includes(tagName));
  assert.deepEqual(
    controls.map(({ attributes }) => attributes["data-role"]),
    ["enabled", "amount", "unit", "save", "discard"].map((name) => `agent-schedule-${name}`),
  );
  for (const control of controls) {
    assert.equal(control.attributes.tabindex, undefined);
    for (const id of control.attributes["aria-describedby"].split(" ")) {
      assert.equal(byId(id).length, 1, id);
    }
    if (control.tagName === "button") {
      assert.equal(control.attributes.type, "button");
      assert.notEqual(control.textContent, "");
    } else {
      const labels = findAll(panel, ({ attributes }) => attributes.for === control.attributes.id);
      assert.equal(labels.length, 1);
      assert.notEqual(labels[0].textContent, "");
    }
  }
  assert.deepEqual(
    findAll(panel, ({ attributes }) => "aria-live" in attributes).map(({ attributes }) => [
      attributes["data-role"],
      attributes.role,
      attributes["aria-live"],
    ]),
    ["state", "outcome"].map((name) => [`agent-schedule-${name}`, "status", "polite"]),
  );

  const writes = view.part("state").textWrites;
  view.part("amount").focus();
  view.part("amount").enter("4");
  server.push();
  server.relist({ ...quietReader, displayName: "Calm Reader" });
  assert.equal(view.part("state").textWrites, writes);
  assert.equal(document.activeElement, view.part("amount"));
  assert.equal(view.part("amount").value, "4");
  assert.match(panel.textContent, /^Scheduled waking for Calm Reader/);
  view.handle.destroy();
});

test("ships on the authenticated path with no polling, motion, or raw markup", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const [app, room, source, ui, css] = await Promise.all([
    ...["App", "ReadingRoomUi", "SchedulingSource", "SchedulingUi"].map((name) =>
      read(`src/Rescript/${name}.res`),
    ),
    read("src/theme.css"),
  ]);
  assert.match(app, /~schedulingSource=Some\(source\.scheduling\)/);
  assert.match(room, /mountAgentManagement\([^)]*~schedulingSource,/);
  for (const text of [source, ui]) {
    assert.doesNotMatch(text, /setInterval|setTimeout|requestAnimationFrame/);
    assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|\.style\b|subjectId/i);
  }
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});
