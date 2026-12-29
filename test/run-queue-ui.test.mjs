import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import { reserveWakeBudget } from "../.artifacts/convex/wakeBudget.mjs";
import { insertAgentRun, wakeLimits } from "../.artifacts/convex/wakeModel.mjs";
import { makeConvexRunQueueSource } from "../lib/es6/src/Rescript/RunQueueSource.res.mjs";
import { mountRunQueue } from "../lib/es6/src/Rescript/RunQueueUi.res.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const second = "user_01recordedsecond";
const owner = "user_01recordedowner";
const PRIVATE = "PRIVATE-MARKER";
const NOTE = "Checked the usage page.";
const TIMEOUT = 45_000;
const STALE = TIMEOUT + wakeLimits.STALE_CALL_GRACE_MS;
const PAGE = wakeLimits.MAX_RUN_HISTORY_PAGE_ITEMS;
// ceil(300,000 x 1,000 / 1M) + ceil(500 x 1,000 / 1M)
const WORST = 301;

const names = {
  queue: "wakeAdminBrowser:adminRunQueue",
  run: "wakeAdminBrowser:adminQueuedRun",
  recover: "wakeAdminBrowser:markCallUsageUnknown",
  reconcile: "wakeAdminBrowser:reconcileUnknownUsage",
};
const as = (t, subject) => t.withIdentity({ issuer, subject });
const mutate = (t, name, args, subject = second) =>
  as(t, subject).mutation(makeFunctionReference(names[name]), args);
const readRun = (t, runId) =>
  as(t, admin).query(makeFunctionReference(names.run), { runId });
const patch = (t, table, id, fields) => t.run((ctx) => ctx.db.patch(table, id, fields));
const plain = ({ data }) => ({ data: typeof data === "string" ? JSON.parse(data) : data });
const settled = async () => {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

const profile = {
  findMe: PRIVATE,
  tasteControls: {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  },
};
const setup = async () => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
  });
  const agentId = await t.run(async (ctx) => {
    for (const subjectId of [admin, second]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: "active",
        grantSource: "admin_action",
        grantedBy: admin,
        createdAt: 1,
      });
    }
    await ctx.db.insert("modelConfiguration", {
      singletonKey: "wake",
      providerLabel: "scripted-fake",
      priceVersion: "price-v1",
      inputPricePerMillionMinorUnits: 1000,
      outputPricePerMillionMinorUnits: 1000,
      currency: "usd",
      minorUnitScale: 100,
      maxInputTokensPerCall: 300_000,
      maxOutputTokensPerCall: 500,
      globalHardLimitUnitsPerPeriod: WORST * 10,
      perAgentHardLimitUnitsPerPeriod: WORST * 10,
      budgetPeriodPolicy: "utc_day",
      modelCallTimeoutMs: TIMEOUT,
      updatedAt: 1,
      updatedBy: admin,
    });
    return insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      ...profile,
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  return { t, agentId };
};
const addRun = (t, agentId, fields = {}) =>
  t.run((ctx) =>
    insertAgentRun(ctx, {
      agentId,
      ownerSubjectId: owner,
      requestKey: PRIVATE,
      trigger: "owner",
      wakeKind: "owner_shelf",
      state: "claimed",
      candidateArticleIds: [],
      modelCallCount: 0,
      actionCount: 0,
      claimPayload: { promptVersion: PRIVATE, profile },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...fields,
    }),
  );
/** A call that started `age` milliseconds ago and has not finished. */
const addCall = async (t, agentId, age = STALE) => {
  const startedAt = Date.now() - age;
  const runId = await addRun(t, agentId, { createdAt: startedAt, updatedAt: startedAt });
  const { reservationId } = await t.run((ctx) => reserveWakeBudget(ctx, runId, startedAt));
  await patch(t, "agentRuns", runId, {
    state: "calling",
    modelCallCount: 1,
    callingStartedAt: startedAt,
    reservationId,
  });
  return { runId, reservationId };
};
/** A call whose cost is unknown, with its full hold still in place. */
const addUnknown = async (t, agentId, reservation = {}) => {
  const ids = await addCall(t, agentId);
  await patch(t, "agentRuns", ids.runId, { state: "usage_unknown" });
  await patch(t, "usageReservations", ids.reservationId, { state: "unknown", ...reservation });
  return ids;
};
const revoke = (t) =>
  t.run(async (ctx) => {
    const grant = await ctx.db.query("principalRoles").first();
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: second,
    });
  });

/** Like a browser, a hidden or removed element can neither take nor keep focus. */
class FakeElement {
  constructor(tagName, owner) {
    Object.assign(this, { tagName, owner, parent: null, children: [], attributes: {} });
    Object.assign(this, { ownText: "", value: "", listeners: {} });
  }
  set textContent(value) {
    this.ownText = value;
    this.children = [];
  }
  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join(" ");
  }
  get isVisible() {
    if (this.attributes.hidden !== undefined) return false;
    return this.parent === null ? this.isRoot === true : this.parent.isVisible;
  }
  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
  }
  appendChild(child) {
    this.insertBefore(child, null);
  }
  insertBefore(child, next) {
    child.remove();
    child.parent = this;
    this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
  }
  remove() {
    if (this.parent === null) return;
    if (this.contains(this.owner.activeElement)) this.owner.activeElement = null;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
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
    if (this.isVisible) this.owner.activeElement = this;
  }
}

let timers;
const mount = (t, subject = admin) => {
  const document = {
    activeElement: null,
    createElement: (tagName) => new FakeElement(tagName, document),
  };
  globalThis.document = document;
  const root = document.createElement("main");
  root.isRoot = true;
  let status = "SignedIn";
  const authListeners = new Set();
  const live = new Set();
  const ui = { document, root, live, sent: [], reads: [] };
  const query = (name, args) => as(t, subject).query(makeFunctionReference(name), args);
  // Tests replace these to lose an answer, delay it, or fail a read.
  ui.respond = (forward) => forward();
  ui.read = (forward) => forward();
  const transport = {
    onUpdate(reference, args, onValue, onError) {
      const entry = { name: getFunctionName(reference), args, onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    query(reference, args) {
      const name = getFunctionName(reference);
      ui.reads.push([name, args]);
      return ui.read(() => query(name, args));
    },
    mutation(reference, args) {
      const name = getFunctionName(reference);
      ui.sent.push([name, JSON.parse(JSON.stringify(args))]);
      return ui.respond(async () => {
        try {
          const value = await as(t, subject).mutation(makeFunctionReference(name), args);
          await ui.sync();
          return value;
        } catch (error) {
          throw plain(error);
        }
      });
    },
  };
  const subscribeAuth = (listener) => {
    authListeners.add(listener);
    listener(status);
    return () => authListeners.delete(listener);
  };
  const all = (element = root) => [element, ...element.children.flatMap((child) => all(child))];
  const byRole = (role, within = root) =>
    all(within).find((element) => element.attributes["data-role"] === `run-queue-${role}`);
  Object.assign(ui, {
    all,
    byRole,
    byId: (id) => all().find((element) => element.attributes.id === `run-queue-${id}`),
    text: (role) => byRole(role).textContent,
    rows: () => all().filter((element) => element.attributes["data-role"] === "run-queue-row"),
    ids: () => ui.rows().map((row) => row.attributes["data-run-id"]),
    row: (runId) => ui.rows().find((row) => row.attributes["data-run-id"] === runId),
    offers: (runId) =>
      ["recover", "settle", "release"].filter((role) => byRole(role, ui.row(runId)).isVisible),
    results: () => byRole("results").children.map((line) => line.textContent),
    // Repeats until no new page subscription appears.
    sync: async () => {
      let before;
      do {
        before = new Set(live);
        for (const entry of before) {
          const outcome = await query(entry.name, entry.args).then(
            (value) => ({ value }),
            (error) => ({ error: plain(error) }),
          );
          if (!live.has(entry)) continue;
          if ("value" in outcome) entry.onValue(outcome.value);
          else entry.onError(outcome.error);
        }
      } while ([...live].some((entry) => !before.has(entry)));
    },
    setAuth: (next) => {
      status = next;
      for (const listener of [...authListeners]) listener(next);
    },
    filter: async (name, value) => {
      ui.byId(name).value = value;
      ui.byId(name).listeners.input();
      await ui.sync();
    },
    type: (runId, name, value) => {
      const input = byRole(name, ui.row(runId));
      assert.ok(input.isVisible, name);
      input.value = value;
      input.listeners.input?.();
    },
    press: async (role, runId) => {
      const button = byRole(role, runId === undefined ? root : ui.row(runId));
      assert.ok(button.isVisible, role);
      button.focus();
      button.listeners.click();
      await settled();
    },
    /** Fill one decision and stop at its confirmation. */
    prepare: async (runId, role, units, note = NOTE) => {
      await ui.press(role, runId);
      if (units !== undefined) ui.type(runId, "units", units);
      ui.type(runId, "note", note);
      await ui.press("review", runId);
    },
  });
  ui.handle = mountRunQueue(root, makeConvexRunQueueSource(transport, subscribeAuth), subscribeAuth);
  return ui;
};
/** The change reaches the server, but its answer is lost. */
const loseAnswer = async (forward) => {
  await forward();
  throw new Error("connection lost");
};
const neverArrives = () => Promise.reject(new Error("offline"));

// A failed `assert.equal` would print the whole element tree.
const assertFocus = (ui, element) => {
  const { activeElement } = ui.document;
  assert.ok(activeElement === element, `focus is on ${JSON.stringify(activeElement?.attributes)}`);
};

let clockOffset;
/** Hooks would reach every other test file, so each test here sets its own globals. */
const pageTest = (name, run) =>
  test(name, async () => {
    const { fetch, document, setTimeout, clearTimeout } = globalThis;
    const realNow = Date.now;
    const savedClientId = process.env.WORKOS_CLIENT_ID;
    process.env.WORKOS_CLIENT_ID = clientId;
    let networkCalls = 0;
    clockOffset = 0;
    Date.now = () => realNow.call(Date) + clockOffset;
    globalThis.fetch = async () => {
      networkCalls += 1;
      throw new Error("network access is forbidden in run queue tests");
    };
    timers = new Map();
    let nextTimer = 0;
    globalThis.setTimeout = (callback, delay, ...rest) => {
      // Only the page's own wait for a recovery is this long.
      if (!(delay > 30_000)) return setTimeout(callback, delay, ...rest);
      nextTimer += 1;
      timers.set(nextTimer, { callback, delay });
      return nextTimer;
    };
    globalThis.clearTimeout = (timer) => (timers.delete(timer) ? undefined : clearTimeout(timer));
    try {
      await run();
    } finally {
      Object.assign(globalThis, { fetch, document, setTimeout, clearTimeout });
      Date.now = realNow;
      if (savedClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
      else process.env.WORKOS_CLIENT_ID = savedClientId;
    }
    assert.equal(networkCalls, 0);
    assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
  });

pageTest("filters by state and trigger, and loads older runs", async () => {
  const { t, agentId } = await setup();
  const base = Date.now() - 100_000;
  const ids = [];
  for (let index = 0; index < PAGE + 2; index += 1) {
    ids.unshift(await addRun(t, agentId, { state: "passed", createdAt: base + index }));
  }
  const scheduled = await addRun(t, agentId, {
    state: "failed",
    failureCode: "budget_unavailable",
    trigger: "scheduled",
    wakeKind: "scheduled_mixed",
  });
  const ui = mount(t);
  assert.match(ui.text("status"), /^Loading/);
  await ui.sync();
  assert.equal(ui.byId("state").value, "usage_unknown");
  assert.equal(ui.text("status"), "No runs match these filters.");

  await ui.filter("state", "failed");
  assert.deepEqual(ui.ids(), [scheduled]);
  assert.match(ui.row(scheduled).textContent, /Woken by the schedule.*Failure: budget unavailable/);
  await ui.filter("trigger", "owner");
  assert.deepEqual(ui.ids(), []);
  assert.deepEqual([...ui.live].map(({ args }) => args.trigger), ["owner"]);

  await ui.filter("trigger", "");
  await ui.filter("state", "passed");
  assert.deepEqual(ui.ids(), ids.slice(0, PAGE));
  assert.match(ui.text("status"), /Older ones are available/);
  await ui.press("more");
  await ui.sync();
  assert.deepEqual(ui.ids(), ids);
  assert.equal(ui.text("status"), `Showing ${PAGE + 2} runs.`);
  assert.equal(ui.byRole("more").isVisible, false);
  assertFocus(ui, ui.row(ids[PAGE - 1]));
  assert.deepEqual(ui.sent, []);
  assert.doesNotMatch(ui.root.textContent, /PRIVATE|recordedowner/);

  const [entry] = ui.live;
  entry.onError(new Error("offline"));
  assert.match(ui.text("status"), /could not be loaded/);
  assert.equal(ui.rows().length, PAGE + 2);
  await ui.press("retry");
  await ui.sync();
  assert.equal(ui.rows().length, PAGE);
  assert.equal(ui.byRole("retry").isVisible, false);
});

pageTest("offers recovery only once the server allows it", async () => {
  const { t, agentId } = await setup();
  const { runId, reservationId } = await addCall(t, agentId, 0);
  const ui = mount(t);
  await ui.filter("state", "calling");
  assert.deepEqual(ui.offers(runId), []);
  assert.match(ui.row(runId).textContent, /may still finish.*after \d{4}-/);
  assert.equal(timers.size, 1);
  const [{ callback, delay }] = timers.values();
  assert.ok(delay > STALE - 30_000 && delay <= STALE);
  clockOffset = STALE;
  callback();
  assert.deepEqual(ui.offers(runId), ["recover"]);
  assert.doesNotMatch(ui.row(runId).textContent, /may still finish/);

  // This browser's clock is ahead, so the server still refuses.
  await ui.prepare(runId, "recover");
  assert.match(ui.byId(`question-${runId}`).textContent, /3\.01 USD \(301 units\) stays held.*not called again/);
  ui.respond = async (forward) => {
    clockOffset = 0;
    try {
      return await forward();
    } finally {
      clockOffset = STALE;
    }
  };
  await ui.press("confirm", runId);
  assert.match(ui.results()[0], /Not saved\..*may still finish/);
  ui.respond = (forward) => forward();
  await ui.press("confirm", runId);
  assert.deepEqual(ui.sent.at(-1), [names.recover, { runId, resolutionNote: NOTE }]);
  assert.match(ui.results()[0], /now marked as unknown/);
  assert.deepEqual(ui.ids(), []);
  assertFocus(ui, ui.byId("heading"));

  await ui.filter("state", "usage_unknown");
  assert.deepEqual(ui.offers(runId), ["settle", "release"]);
  assert.match(ui.row(runId).textContent, /Detail: stale call/);
  assert.match(ui.row(runId).textContent, /administrator reference user_01recordedadmin/);
  await patch(t, "agentRuns", runId, { reservationId: undefined });
  await patch(t, "usageReservations", reservationId, { runId: await addRun(t, agentId) });
  await ui.sync();
  assert.deepEqual(ui.offers(runId), []);
});

pageTest("settles only entered units, with late reported units as evidence", async () => {
  const { t, agentId } = await setup();
  const { runId, reservationId } = await addUnknown(t, agentId, { reportedActualUnits: 101 });
  const ui = mount(t);
  await ui.sync();
  assert.match(ui.row(runId).textContent, /Late report from the provider: 1\.01 USD \(101 units\)\. This is evidence only/);

  await ui.press("settle", runId);
  assertFocus(ui, ui.byRole("units", ui.row(runId)));
  assert.equal(ui.byRole("units", ui.row(runId)).value, "");
  await ui.press("review", runId);
  assert.match(ui.byRole("units-problem", ui.row(runId)).textContent, /whole number/);
  assert.match(ui.byRole("note-problem", ui.row(runId)).textContent, /short note/);
  for (const bad of ["-1", "1.5", "1e3", "9007199254740993", "101 units"]) {
    ui.type(runId, "units", bad);
    ui.type(runId, "note", NOTE);
    await ui.press("review", runId);
    assert.equal(ui.byRole("units", ui.row(runId)).attributes["aria-invalid"], "true", bad);
    assertFocus(ui, ui.byRole("units", ui.row(runId)));
  }
  ui.type(runId, "units", "400");
  assert.equal(ui.byRole("units-readout", ui.row(runId)).textContent, "Equals 4.00 USD (400 units).");
  for (const bad of [" ", "two\nlines", "x".repeat(safetyLimits.MAX_RESOLUTION_NOTE_CHARS + 1)]) {
    ui.type(runId, "note", bad);
    await ui.press("review", runId);
    assert.equal(ui.byRole("note", ui.row(runId)).attributes["aria-invalid"], "true");
  }
  ui.type(runId, "note", `  ${NOTE} `);
  await ui.press("review", runId);
  const question = ui.byId(`question-${runId}`);
  assert.match(question.textContent, /at 4\.00 USD \(400 units\)\?.*more than the held.*cannot be undone.*Checked/);
  assertFocus(ui, ui.byRole("back", ui.row(runId)));
  await ui.press("back", runId);
  assert.equal(ui.byRole("units", ui.row(runId)).value, "400");
  await ui.press("review", runId);
  assert.deepEqual(ui.sent, []);

  await patch(t, "usageAccounts", (await t.run((ctx) => ctx.db.query("usageAccounts").first()))._id, {
    hardLimitUnits: 350,
  });
  await ui.press("confirm", runId);
  assert.deepEqual(ui.sent, [
    [names.reconcile, { reservationId, decision: "settle", actualUnits: 400, resolutionNote: NOTE }],
  ]);
  assert.match(ui.results()[0], /^Quiet Reader, .*Settled at 4\.00 USD.*0\.99 USD \(99 units\) beyond.*1 account is frozen/);
  assert.deepEqual(ui.ids(), []);
  await ui.filter("state", "failed");
  assert.equal(ui.results().length, 1);
  assert.match(ui.row(runId).textContent, /Settled cost: 4\.00 USD.*beyond the held amount: 0\.99 USD.*settled it at/);
  assert.deepEqual(ui.offers(runId), []);
});

pageTest("releases a hold once and keeps each result visible", async () => {
  const { t, agentId } = await setup();
  const first = await addUnknown(t, agentId);
  const other = await addUnknown(t, agentId);
  const ui = mount(t);
  await ui.sync();
  await ui.press("release", first.runId);
  assert.equal(ui.byRole("units", ui.row(first.runId)).isVisible, false);
  await ui.press("later", first.runId);
  assertFocus(ui, ui.byRole("release", ui.row(first.runId)));

  await ui.prepare(first.runId, "release");
  let finish;
  ui.respond = (forward) => new Promise((resolve) => (finish = () => resolve(forward())));
  await ui.press("confirm", first.runId);
  await ui.press("confirm", first.runId);
  await ui.press("back", first.runId);
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.byRole("confirm", ui.row(first.runId)).attributes["aria-disabled"], "true");
  // Hiding the run and showing it again must not allow a second decision.
  await ui.filter("state", "failed");
  await ui.filter("state", "usage_unknown");
  await ui.press("confirm", first.runId);
  assert.equal(ui.sent.length, 1);
  finish();
  await settled();
  assert.deepEqual(ui.sent[0][1], {
    reservationId: first.reservationId,
    decision: "release",
    resolutionNote: NOTE,
  });
  assert.deepEqual(ui.ids(), [other.runId]);
  assert.match(ui.results()[0], /hold was released/);

  ui.respond = (forward) => forward();
  await ui.prepare(other.runId, "settle", "0");
  await ui.press("confirm", other.runId);
  assert.equal(ui.results().length, 2);
  assert.match(ui.results()[0], /Settled at 0\.00 USD/);
  assert.equal((await readRun(t, other.runId)).reservation.actualUnits, 0);
});

pageTest("reports a decision another admin already made", async () => {
  const { t, agentId } = await setup();
  const late = await addUnknown(t, agentId);
  const open = await addUnknown(t, agentId);
  const ui = mount(t);
  await ui.sync();
  const settleElsewhere = ({ reservationId }) =>
    mutate(t, "reconcile", { reservationId, decision: "settle", actualUnits: 7, resolutionNote: "Mine." });

  // The other decision has not reached this page when this one is sent.
  await ui.prepare(late.runId, "release");
  await settleElsewhere(late);
  await ui.press("confirm", late.runId);
  assert.match(ui.results()[0], /Not saved\. This run had already changed\. An administrator settled it at 0\.07 USD/);
  assert.equal(ui.byRole("row-status", ui.row(late.runId)).textContent.startsWith("Not saved."), true);
  assert.deepEqual(ui.offers(late.runId), []);

  // Here it arrives while the form is open.
  await ui.prepare(open.runId, "settle", "5");
  await settleElsewhere(open);
  await ui.sync();
  await settled();
  assert.deepEqual(ui.ids(), []);
  assert.match(ui.results()[0], /changed while you were deciding\. An administrator settled it at 0\.07 USD/);
  assert.equal(ui.sent.length, 1);
  assertFocus(ui, ui.byId("heading"));
});

pageTest("reads a lost answer back once and never sends it again", async () => {
  const { t, agentId } = await setup();
  const { runId } = await addUnknown(t, agentId);
  const next = await addUnknown(t, agentId);
  const ui = mount(t);
  await ui.sync();
  await ui.prepare(runId, "settle", "9");
  ui.respond = loseAnswer;
  await ui.press("confirm", runId);
  assert.match(ui.results()[0], /Settled at 0\.09 USD/);
  assert.deepEqual(ui.reads, [[names.run, { runId }]]);

  ui.respond = neverArrives;
  await ui.prepare(next.runId, "release");
  await ui.press("confirm", next.runId);
  assert.match(ui.results()[0], /could not confirm.*does not show it.*not sent again/);
  ui.read = neverArrives;
  await ui.press("confirm", next.runId);
  assert.match(ui.results()[0], /could not confirm whether.*not sent again/);
  assert.equal(ui.reads.length, 3);
  assert.equal(ui.sent.length, 3);

  // The request arrives late after all.
  ui.read = (forward) => forward();
  await mutate(
    t,
    "reconcile",
    { reservationId: next.reservationId, decision: "release", resolutionNote: NOTE },
    admin,
  );
  await ui.sync();
  await settled();
  assert.match(ui.results()[0], /now shows your decision\. An administrator released its hold/);
  assert.equal(ui.sent.length, 3);
});

pageTest("keeps an open decision while newer runs push it past the loaded page", async () => {
  const { t, agentId } = await setup();
  const { runId } = await addUnknown(t, agentId);
  const ui = mount(t);
  await ui.sync();
  await ui.press("settle", runId);
  ui.type(runId, "units", "12");
  for (let index = 0; index <= PAGE; index += 1) {
    await addRun(t, agentId, { state: "usage_unknown" });
  }
  await ui.sync();
  assert.equal(ui.rows().length, PAGE + 1);
  assert.equal(ui.ids().at(-1), runId);
  assert.equal(ui.byRole("units", ui.row(runId)).value, "12");
  assert.deepEqual(ui.results(), []);
  assertFocus(ui, ui.byRole("units", ui.row(runId)));
});

pageTest("clears everything on sign-out or lost access", async () => {
  const { t, agentId } = await setup();
  const { runId } = await addUnknown(t, agentId);
  const done = await addUnknown(t, agentId);
  const assertCleared = (ui) => {
    assert.deepEqual(ui.rows(), []);
    assert.deepEqual(ui.results(), []);
    assert.equal(timers.size, 0);
    assert.doesNotMatch(ui.root.textContent, /Quiet|USD|user_01/);
    for (const element of ui.all().filter(({ tagName }) => ["button", "select"].includes(tagName))) {
      assert.equal(element.isVisible, false);
    }
  };
  const visitor = mount(t, owner);
  await visitor.sync();
  assertCleared(visitor);
  assert.equal(visitor.text("status"), "Only administrators can see model runs.");

  const ui = mount(t);
  await ui.sync();
  await ui.prepare(done.runId, "release");
  await ui.press("confirm", done.runId);
  assert.equal(ui.results().length, 1);
  for (const status of ["SignedOut", "Working", "Error"]) {
    await ui.prepare(runId, "release");
    let finish;
    ui.respond = () => new Promise((resolve) => (finish = resolve));
    await ui.press("confirm", runId);
    ui.setAuth(status);
    assert.equal(ui.live.size, 0);
    assertCleared(ui);
    assertFocus(ui, ui.byId("heading"));
    finish({ state: "released" });
    await settled();
    assertCleared(ui);
    ui.setAuth("SignedIn");
    await ui.sync();
    assert.deepEqual(ui.offers(runId), ["settle", "release"]);
  }
  ui.respond = (forward) => forward();
  await ui.prepare(runId, "release");
  await revoke(t);
  await ui.press("confirm", runId);
  assert.match(ui.results()[0], /Only administrators can decide/);
  await ui.sync();
  await settled();
  assertCleared(ui);
  assert.equal((await t.run((ctx) => ctx.db.get(runId))).state, "usage_unknown");
  ui.handle.destroy();
  assert.equal(ui.live.size, 0);
});

pageTest("names every control and works in reading order", async () => {
  const { t, agentId } = await setup();
  const { runId } = await addUnknown(t, agentId);
  await addUnknown(t, agentId);
  const ui = mount(t);
  await ui.sync();
  await ui.press("settle", runId);
  const elements = ui.all();
  const ids = elements.map((element) => element.attributes.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);
  const labels = elements.filter(({ tagName }) => tagName === "label");
  for (const control of elements.filter(({ tagName }) => ["input", "select"].includes(tagName))) {
    assert.ok(labels.some((label) => label.attributes.for === control.attributes.id));
  }
  for (const { attributes } of elements) {
    for (const name of ["aria-labelledby", "aria-describedby"]) {
      for (const id of attributes[name]?.split(" ") ?? []) assert.ok(ids.includes(id), id);
    }
  }
  for (const button of elements.filter(({ tagName }) => tagName === "button")) {
    assert.equal(button.attributes.type, "button");
    if (button.isVisible) assert.notEqual(button.textContent, "");
  }
  for (const role of ["status", "results"]) {
    assert.equal(ui.byRole(role).attributes["aria-live"], "polite");
  }
  const reachable = ui
    .all(ui.row(runId))
    .filter(({ tagName, isVisible }) => isVisible && ["button", "input"].includes(tagName))
    .map(({ attributes }) => attributes["data-role"]);
  assert.deepEqual(reachable, ["units", "note", "review", "later"].map((role) => `run-queue-${role}`));

  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  assert.match(await read("src/Rescript/App.res"), /~runQueueSource=Some\(source\.runQueue\)/);
  for (const name of ["RunQueueSource", "RunQueueUi"]) {
    assert.doesNotMatch(await read(`src/Rescript/${name}.res`), /innerHTML|console|apiKey|API_KEY|sk-/);
  }
});
