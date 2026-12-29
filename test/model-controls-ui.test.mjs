import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { pacingLimits } from "../.artifacts/convex/pacingLimits.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeAdminBrowser from "../.artifacts/convex/wakeAdminBrowser.mjs";
import { makeConvexModelControlsSource } from "../lib/es6/src/Rescript/ModelControlsSource.res.mjs";
import * as modelControlsUi from "../lib/es6/src/Rescript/ModelControlsUi.res.mjs";
import { getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const reader = "user_01recordedreader";
const DAY = 86_400_000;
const settings = {
  providerLabel: "scripted-fake",
  inputPricePerMillionMinorUnits: 1000,
  outputPricePerMillionMinorUnits: 2000,
  currency: "usd",
  minorUnitScale: 100,
  maxInputTokensPerCall: 3000,
  maxOutputTokensPerCall: 500,
  globalHardLimitUnitsPerPeriod: 3000,
  perAgentHardLimitUnitsPerPeriod: 1500,
  budgetPeriodPolicy: "utc_day",
  modelCallTimeoutMs: 30_000,
  perAgentDailyActionLimit: 2,
};
const pacing = { cooldownFloorMs: pacingLimits.MIN_COOLDOWN_FLOOR_MS, maxThreadTurns: 2 };
const entries = Object.fromEntries(
  Object.entries(settings).map(([name, value]) => [name, String(value)]),
);
const blank = Object.fromEntries(Object.keys(settings).map((name) => [name, ""]));

const paceIds = ["pacing.cooldownFloorMs", "pacing.maxThreadTurns", "pacing"];
const paceEntries = [String(pacing.cooldownFloorMs), String(pacing.maxThreadTurns), ""];

const names = {
  view: "wakeAdminBrowser:currentModelConfiguration",
  agent: "wakeAdminBrowser:adminAgentUsage",
  pause: "wakeAdminBrowser:setGlobalModelPause",
  configure: "wakeAdminBrowser:configureModel",
  limit: "wakeAdminBrowser:setUsageAccountLimit",
  cap: "wakeAdminBrowser:setAgentDailyCap",
};
const as = (t, subject) => t.withIdentity({ issuer, subject });
const call = (t, name, args) => as(t, admin).mutation(makeFunctionReference(names[name]), args);
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(20));
const plain = (error) => {
  const { data } = error;
  return { data: typeof data === "string" ? JSON.parse(data) : data };
};
const settled = async () => {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

const setup = async (configuration) => {
  const t = convexTest(schema, {
    "_generated/api.js": async () => ({}),
    "wakeAdminBrowser.js": async () => wakeAdminBrowser,
  });
  const agentId = await t.run(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
    });
    return insertOrderedAgent(ctx, {
      ownerSubjectId: reader,
      displayName: "Quiet Reader",
      findMe: "Find small-web writing.",
      tasteControls: {
        schemaVersion: 1,
        topics: ["small-web"],
        avoidTopics: [],
        tone: "warm",
        shareAppetite: "sparse",
        noteLength: "oneLine",
      },
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  if (configuration !== undefined) await call(t, "configure", configuration);
  return { t, agentId };
};
const addAccount = (t, fields) =>
  t.run((ctx) =>
    ctx.db.insert("usageAccounts", {
      scope: "global",
      periodKey: new Date().toISOString().slice(0, 10),
      currency: "usd",
      minorUnitScale: 100,
      hardLimitUnits: 3000,
      reservedUnits: 0,
      settledUnits: 0,
      breached: false,
      hardLimitUpdatedAt: 1,
      hardLimitUpdatedBy: admin,
      updatedAt: 1,
      ...fields,
    }),
  );
const revoke = (t) =>
  t.run(async (ctx) => {
    const grant = await ctx.db.query("principalRoles").first();
    await ctx.db.patch("principalRoles", grant._id, {
      state: "revoked",
      revokedAt: 3,
      revokedBy: admin,
    });
  });

/** Like a browser, a hidden element can neither take nor keep focus. */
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
    return this.attributes.hidden === undefined && (this.parent?.isVisible ?? true);
  }
  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
  }
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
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
      ui.reads.push(name);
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
  Object.assign(ui, {
    all,
    byId: (id) => all().find((element) => element.attributes.id === `model-controls-${id}`),
    role: (role) =>
      all().find((element) => element.attributes["data-role"] === `model-controls-${role}`),
    text: (id) => ui.byId(id).textContent,
    sync: async () => {
      for (const entry of [...live]) {
        const outcome = await query(entry.name, entry.args).then(
          (value) => ({ value }),
          (error) => ({ error: plain(error) }),
        );
        if (!live.has(entry)) continue;
        if ("value" in outcome) entry.onValue(outcome.value);
        else entry.onError(outcome.error);
      }
    },
    setAuth: (next) => {
      status = next;
      for (const listener of [...authListeners]) listener(next);
    },
    type: (values) => {
      for (const [id, value] of Object.entries(values)) {
        ui.byId(id).value = value;
        ui.byId(id).listeners.input();
      }
    },
    press: async (role) => {
      const button = ui.role(role);
      assert.ok(button.isVisible, role);
      button.focus();
      button.listeners.click();
      await settled();
    },
    values: () => Object.fromEntries(Object.keys(settings).map((id) => [id, ui.byId(id).value])),
    pace: () => paceIds.map((id) => ui.byId(id).value),
    showAgent: async (agentId) => {
      ui.type({ "limit-scope": "agent", "limit-agent": agentId });
      await ui.press("limit-show");
      await ui.sync();
    },
  });
  ui.handle = modelControlsUi.mountModelControls(
    root,
    makeConvexModelControlsSource(transport, subscribeAuth),
    subscribeAuth,
  );
  return ui;
};
/** The change reaches the server, but its answer is lost. */
const loseAnswer = async (forward) => {
  await forward();
  throw new Error("connection lost");
};
const neverArrives = () => Promise.reject(new Error("offline"));

const originals = {};
let networkCalls;
beforeEach(() => {
  const { fetch, document, setTimeout, clearTimeout } = globalThis;
  Object.assign(originals, { fetch, document, setTimeout, clearTimeout });
  originals.clientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in model-controls tests");
  };
  timers = new Map();
  let nextTimer = 0;
  globalThis.setTimeout = (callback, delay, ...rest) => {
    // Only the page's own wait for the next day is this long.
    if (!(delay > 30_000)) return originals.setTimeout(callback, delay, ...rest);
    nextTimer += 1;
    timers.set(nextTimer, { callback, delay });
    return nextTimer;
  };
  globalThis.clearTimeout = (timer) =>
    timers.delete(timer) ? undefined : originals.clearTimeout(timer);
});
afterEach(() => {
  const { clientId: savedClientId, ...globals } = originals;
  Object.assign(globalThis, globals);
  if (savedClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = savedClientId;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("pauses and resumes before any configuration, and states the effect", async () => {
  const { t } = await setup();
  const ui = mount(t);
  assert.match(ui.text("status"), /^Loading/);
  assert.equal(ui.role("pause").isVisible, false);
  await ui.sync();
  assert.match(ui.text("config-state"), /not configured, so no agent can wake/);
  assert.match(ui.text("pause-state"), /not paused/);
  assert.match(ui.text("pause-effect"), /stops new wakes.*already under way finishes/);
  assert.equal(ui.role("pause").attributes["aria-describedby"], "model-controls-pause-effect");

  await ui.press("pause");
  assert.match(ui.text("pause-state"), /are paused/);
  assert.match(ui.text("pause-outcome"), /now paused/);
  assert.equal((await rows(t, "modelControlState"))[0].globalPaused, true);
  assert.deepEqual(await rows(t, "modelConfiguration"), []);
  await ui.press("resume");
  assert.match(ui.text("pause-state"), /not paused/);

  ui.respond = loseAnswer;
  await ui.press("pause");
  assert.match(ui.text("pause-outcome"), /now paused/);
  assert.deepEqual(ui.reads, [names.view]);
  assert.equal(ui.sent.length, 3);
  ui.respond = neverArrives;
  await ui.press("resume");
  assert.match(ui.text("pause-outcome"), /could not confirm.*not sent again/);
  await call(t, "pause", { paused: false });
  await ui.sync();
  assert.match(ui.text("pause-outcome"), /now allowed/);
  assert.equal(ui.sent.length, 4);
});

test("still offers the pause when the state cannot be loaded or a save is running", async () => {
  const { t } = await setup(settings);
  const ui = mount(t);
  const [entry] = ui.live;
  entry.onError(new Error("offline"));
  assert.match(ui.text("status"), /could not be loaded/);
  assert.match(ui.text("pause-state"), /not known/);
  assert.equal(ui.role("config-save").isVisible, false);
  assert.equal(ui.role("pause").isVisible, true);
  await ui.sync();
  assert.equal(ui.text("status"), "");

  let finish;
  ui.respond = () => new Promise((resolve) => (finish = resolve));
  await ui.press("config-save");
  await ui.press("config-save");
  await ui.press("config-discard");
  assert.equal(ui.role("config-save").attributes["aria-disabled"], "true");
  ui.respond = (forward) => forward();
  await ui.press("pause");
  assert.deepEqual(ui.sent.map(([name]) => name), [names.configure, names.pause]);
  assert.match(ui.text("pause-state"), /are paused/);
  finish({ priceVersion: "synthetic" });
  await settled();
  assert.equal(ui.role("config-save").attributes["aria-disabled"], "false");
});

test("enters a configuration with nothing prefilled and lists every problem", async () => {
  const { t } = await setup();
  const ui = mount(t);
  await ui.sync();
  assert.deepEqual(ui.values(), blank);

  await ui.press("config-save");
  assert.deepEqual(ui.sent, []);
  assert.equal(ui.role("config-issues").children.length, Object.keys(settings).length - 1);
  assert.equal(ui.document.activeElement, ui.byId("providerLabel"));

  ui.type({ ...entries, minorUnitScale: "10.5", maxInputTokensPerCall: "9007199254740993" });
  await ui.press("config-save");
  assert.deepEqual(ui.sent, []);
  assert.equal(ui.role("config-issues").children.length, 2);
  assert.equal(ui.document.activeElement, ui.byId("minorUnitScale"));
  assert.equal(ui.byId("minorUnitScale").attributes["aria-invalid"], "true");
  assert.match(ui.text("maxInputTokensPerCall-problem"), /whole number/);

  const rejected = { ...entries, minorUnitScale: "250", modelCallTimeoutMs: "5" };
  ui.type(rejected);
  await ui.press("config-save");
  assert.equal(ui.sent.length, 1);
  assert.match(ui.text("config-outcome"), /Correct the listed problems/);
  const issues = ui.role("config-issues");
  assert.equal(issues.isVisible, true);
  assert.match(issues.textContent, /Units in one whole currency amount: must be a power of ten\./);
  assert.match(issues.textContent, /in milliseconds: must be an integer from 1000 to 120000\./);
  assert.match(ui.text("modelCallTimeoutMs-problem"), /must be an integer/);
  assert.equal(ui.byId("currency").attributes["aria-invalid"], undefined);
  assert.deepEqual(ui.values(), rejected);
  assert.deepEqual(await rows(t, "modelConfiguration"), []);

  ui.type(entries);
  assert.equal(ui.text("globalHardLimitUnitsPerPeriod-readout"), "Equals 30.00 USD.");
  await ui.press("config-save");
  assert.deepEqual(ui.sent[1], [names.configure, settings]);
  assert.match(ui.text("config-outcome"), /^Configuration saved\./);
  assert.equal(ui.role("config-issues").isVisible, false);
  assert.match(ui.text("config-state"), /^Last saved \d{4}-/);
  assert.deepEqual(ui.values(), entries);

  ui.type({ perAgentDailyActionLimit: "" });
  await ui.press("config-save");
  assert.equal("perAgentDailyActionLimit" in ui.sent[2][1], false);
  assert.equal("perAgentDailyActionLimit" in (await rows(t, "modelConfiguration"))[0], false);

  ui.respond = () =>
    Promise.reject({
      data: {
        code: "config_invalid",
        details: {
          issues: [
            { field: "pacing.maxThreadTurns", message: "is wrong" },
            { field: "configuration", message: "is too large" },
          ],
        },
      },
    });
  await ui.press("config-save");
  assert.match(
    ui.role("config-issues").textContent,
    /Most agent comments in one thread \(optional\): is wrong\..*Configuration: is too large\./,
  );
  assert.match(ui.text("pacing.maxThreadTurns-problem"), /is wrong/);
});

test("sends stored pacing back, including pacing saved while editing", async () => {
  const { t } = await setup(settings);
  const ui = mount(t);
  await ui.sync();
  assert.match(ui.text("config-pace"), /Scheduling is not configured/);
  assert.deepEqual(ui.pace(), ["", "", ""]);
  ui.type({ providerLabel: "second-fake" });
  await call(t, "configure", { ...settings, pacing });
  await ui.sync();
  assert.equal(ui.byId("providerLabel").value, "second-fake");
  assert.match(ui.text("config-outcome"), /changed while you were editing/);
  assert.match(ui.text("config-pace"), /at least 1 hour, .*at most 2 agent comments/);
  assert.deepEqual(ui.pace(), paceEntries);
  await ui.press("config-save");
  assert.deepEqual(ui.sent[0][1], { ...settings, providerLabel: "second-fake", pacing });
  assert.deepEqual((await rows(t, "modelConfiguration"))[0].pacing, pacing);

  ui.type({ providerLabel: "third" });
  await ui.press("config-discard");
  assert.equal(ui.byId("providerLabel").value, "second-fake");
});

test("sets a pace only from two entered values, and keeps a refused entry", async () => {
  const { t } = await setup(settings);
  const ui = mount(t);
  await ui.sync();
  assert.equal(ui.byId("pacing").isVisible, false);

  ui.type({ "pacing.cooldownFloorMs": "5" });
  await ui.press("config-save");
  assert.deepEqual(ui.sent, []);
  assert.match(ui.text("pacing.maxThreadTurns-problem"), /is required when the other/);
  assert.equal(ui.document.activeElement, ui.byId("pacing.maxThreadTurns"));
  ui.type({ "pacing.maxThreadTurns": "1.5" });
  await ui.press("config-save");
  assert.deepEqual(ui.sent, []);
  assert.match(ui.text("pacing.maxThreadTurns-problem"), /whole number/);

  ui.type({ "pacing.maxThreadTurns": "0" });
  await ui.press("config-save");
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.role("config-issues").children.length, 2);
  assert.match(ui.text("pacing.cooldownFloorMs-problem"), /integer from 3600000 to 2592000000/);
  assert.equal(ui.byId("pacing.maxThreadTurns").attributes["aria-invalid"], "true");
  assert.deepEqual(ui.pace(), ["5", "0", ""]);
  assert.equal("pacing" in (await rows(t, "modelConfiguration"))[0], false);

  ui.type({ "pacing.cooldownFloorMs": "5400000", "pacing.maxThreadTurns": "4" });
  assert.equal(ui.text("pacing.cooldownFloorMs-readout"), "About 1 hour 30 minutes.");
  ui.respond = loseAnswer;
  await ui.press("config-save");
  assert.match(ui.text("config-outcome"), /^Configuration saved\./);
  assert.equal(ui.sent.length, 2);
  assert.deepEqual((await rows(t, "modelConfiguration"))[0].pacing, {
    cooldownFloorMs: 5_400_000,
    maxThreadTurns: 4,
  });
});

test("clears a stored pace only after an explicit choice", async () => {
  const { t } = await setup({ ...settings, pacing });
  const ui = mount(t);
  await ui.sync();
  assert.deepEqual(ui.pace(), paceEntries);
  assert.equal(ui.byId("pacing").isVisible, true);

  ui.type({ "pacing.cooldownFloorMs": "", "pacing.maxThreadTurns": "" });
  await ui.press("config-save");
  assert.deepEqual(ui.sent, []);
  assert.match(ui.text("pacing-problem"), /the choice to clear the pace/);
  assert.equal(ui.document.activeElement, ui.byId("pacing"));

  await ui.press("config-discard");
  assert.deepEqual(ui.pace(), paceEntries);
  ui.type({ pacing: "clear" });
  await ui.press("config-save");
  assert.deepEqual(ui.sent, [[names.configure, settings]]);
  assert.equal("pacing" in (await rows(t, "modelConfiguration"))[0], false);
  assert.match(ui.text("config-pace"), /Scheduling is not configured/);
  assert.deepEqual(ui.pace(), ["", "", ""]);
  assert.equal(ui.byId("pacing").isVisible, false);
});

test("lowers one agent's daily cap and never sends one above the limit", async () => {
  const { t, agentId } = await setup(settings);
  const cap = async () =>
    (await rows(t, "agents")).find(({ _id }) => _id === agentId).configuredDailyActionLimit;
  const ui = mount(t);
  await ui.sync();
  assert.match(ui.text("cap-effect"), /can only lower the configured daily limit/);
  assert.match(ui.text("cap-state"), /configured limit is 2 .*choose "One agent"/);
  assert.equal(ui.role("cap-save").isVisible, false);
  await ui.showAgent(agentId);
  assert.match(ui.text("cap-state"), /has no cap of its own/);
  for (const value of ["", "0", "3", "1.5"]) {
    ui.type({ "cap-limit": value });
    await ui.press("cap-save");
    assert.match(ui.text("cap-limit-problem"), /from 1 to 2, the configured limit/);
    assert.equal(ui.byId("cap-limit").value, value);
    assert.equal(ui.document.activeElement, ui.byId("cap-limit"));
  }
  assert.deepEqual(ui.sent, []);

  ui.type({ "cap-limit": "1" });
  await ui.press("cap-save");
  assert.deepEqual(ui.sent, [[names.cap, { agentId, dailyActionLimit: 1 }]]);
  assert.equal(await cap(), 1);
  assert.match(ui.text("cap-state"), new RegExp(`The cap for .*${agentId} is 1\\.$`));
  assert.match(ui.text("cap-outcome"), /is now 1\.$/);
  assert.equal(ui.byId("cap-limit").value, "");

  // Another admin lowers the limit before this page hears of it.
  ui.type({ "cap-limit": "2" });
  await call(t, "configure", { ...settings, perAgentDailyActionLimit: 1 });
  await ui.press("cap-save");
  assert.match(ui.text("cap-outcome"), /did not accept this cap/);
  assert.equal(ui.byId("cap-limit").value, "2");
  await call(t, "configure", settings);

  ui.respond = loseAnswer;
  await ui.press("cap-save");
  assert.match(ui.text("cap-outcome"), /is now 2\.$/);
  assert.equal(await cap(), 2);
  ui.respond = neverArrives;
  ui.type({ "cap-limit": "1" });
  await ui.press("cap-save");
  assert.match(ui.text("cap-outcome"), /does not show it.*not sent again/);
  assert.equal(ui.byId("cap-limit").value, "1");
  assert.deepEqual(ui.reads, [names.agent, names.agent]);
  assert.equal(ui.sent.length, 4);
  await call(t, "cap", { agentId, dailyActionLimit: 1 });
  await ui.sync();
  assert.match(ui.text("cap-outcome"), /is now 1\.$/);

  await call(t, "cap", { agentId, dailyActionLimit: 2 });
  await call(t, "configure", { ...settings, perAgentDailyActionLimit: 1 });
  await ui.sync();
  assert.match(ui.text("cap-state"), /because the saved cap of 2 is higher/);
  const { perAgentDailyActionLimit, ...withoutLimit } = settings;
  await call(t, "configure", withoutLimit);
  await ui.sync();
  assert.match(ui.text("cap-state"), /No daily limit is configured/);
  assert.equal(ui.role("cap-save").isVisible, false);
});

test("reads back a configuration save whose answer was lost, and never resends it", async () => {
  const { t } = await setup({ ...settings, pacing });
  const ui = mount(t);
  await ui.sync();
  ui.respond = loseAnswer;
  ui.type({ modelCallTimeoutMs: "20000" });
  await ui.press("config-save");
  assert.match(ui.text("config-outcome"), /^Configuration saved\./);
  assert.equal(ui.sent.length, 1);

  ui.respond = neverArrives;
  ui.type({ modelCallTimeoutMs: "25000" });
  await ui.press("config-save");
  assert.match(ui.text("config-outcome"), /does not show it.*not sent again/);
  assert.equal(ui.byId("modelCallTimeoutMs").value, "25000");
  assert.deepEqual(ui.reads, [names.view, names.view]);
  await call(t, "configure", { ...settings, pacing, modelCallTimeoutMs: 25_000 });
  await ui.sync();
  assert.match(ui.text("config-outcome"), /^Configuration saved\./);

  ui.read = neverArrives;
  ui.type({ modelCallTimeoutMs: "26000" });
  await ui.press("config-save");
  assert.match(ui.text("config-outcome"), /could not confirm whether/);
  assert.equal(ui.byId("modelCallTimeoutMs").value, "26000");
  assert.equal(ui.sent.length, 3);
});

test("changes a limit only with the committed units shown and a reason", async () => {
  const { t, agentId } = await setup(settings);
  await addAccount(t, { reservedUnits: 300, settledUnits: 102 });
  const ui = mount(t);
  await ui.sync();
  assert.match(ui.text("limit-state"), /^Account for all agents together, \d{4}-\d\d-\d\d \(UTC\)\.$/);
  assert.match(
    ui.role("limit-amounts").textContent,
    /Limit 30\.00 USD \(3000 units\) .*3\.00 USD \(300 units\) .*Committed \(held and settled\) 4\.02 USD \(402 units\) .* None/,
  );
  await ui.press("limit-save");
  assert.equal(ui.document.activeElement, ui.byId("limit-units"));
  assert.match(ui.text("limit-reason-problem"), /Choose a reason/);
  ui.type({ "limit-units": "401", "limit-reason": "admin_adjustment" });
  await ui.press("limit-save");
  assert.match(ui.text("limit-units-problem"), /at least the committed 4\.02 USD/);
  ui.type({ "limit-units": "500", "limit-reason": "" });
  await ui.press("limit-save");
  assert.equal(ui.document.activeElement, ui.byId("limit-reason"));
  assert.deepEqual(ui.sent, []);

  ui.type({ "limit-reason": "admin_adjustment" });
  await ui.press("limit-save");
  assert.deepEqual(ui.sent, [
    [names.limit, { scope: "global", hardLimitUnits: 500, reason: "admin_adjustment" }],
  ]);
  assert.match(ui.text("limit-outcome"), /changed from 30\.00 USD.* to 5\.00 USD \(500 units\)\.$/);
  assert.equal(ui.byId("limit-units").value, "");
  assert.equal(ui.byId("limit-reason").value, "");

  ui.type({ "limit-scope": "agent" });
  assert.equal(ui.role("limit-amounts").isVisible, false);
  await ui.press("limit-save");
  assert.match(ui.text("limit-outcome"), /Show an account first/);
  await ui.press("limit-show");
  assert.match(ui.text("limit-agent-problem"), /Enter an agent reference/);
  await ui.showAgent("unknown");
  assert.match(ui.text("limit-state"), /No agent has this reference/);
  await ui.showAgent(agentId);
  assert.match(ui.role("limit-amounts").textContent, /15\.00 USD \(1500 units\).*\(0 units\)/);
  ui.type({ "limit-units": "0", "limit-reason": "demo_budget_probe" });
  await ui.press("limit-save");
  assert.deepEqual(ui.sent[1][1], {
    scope: "agent",
    agentId,
    hardLimitUnits: 0,
    reason: "demo_budget_probe",
  });
  assert.match(ui.role("limit-amounts").textContent, /Limit 0\.00 USD/);
  assert.equal((await rows(t, "usageLimitAdjustments")).length, 2);

  // An edited reference no longer names the account shown.
  ui.type({ "limit-agent": `${agentId}x` });
  assert.equal(ui.role("limit-amounts").isVisible, false);
  assert.equal(ui.live.size, 1);
});

test("reads back a limit change whose answer was lost, and never repeats it", async () => {
  const { t, agentId } = await setup(settings);
  const ui = mount(t);
  await ui.sync();
  for (const show of [async () => {}, () => ui.showAgent(agentId)]) {
    await show();
    const before = (await rows(t, "usageLimitAdjustments")).length;
    ui.respond = loseAnswer;
    ui.type({ "limit-units": "700", "limit-reason": "admin_adjustment" });
    await ui.press("limit-save");
    assert.match(ui.text("limit-outcome"), /now shows the limit 7\.00 USD/);
    assert.equal((await rows(t, "usageLimitAdjustments")).length, before + 1);

    ui.respond = neverArrives;
    ui.type({ "limit-units": "800", "limit-reason": "admin_adjustment" });
    await ui.press("limit-save");
    assert.match(ui.text("limit-outcome"), /does not show it.*not sent again/);
    assert.equal(ui.byId("limit-units").value, "800");
    assert.equal((await rows(t, "usageLimitAdjustments")).length, before + 1);
  }
  assert.deepEqual(ui.reads, [names.view, names.view, names.agent, names.agent]);
  assert.equal(ui.sent.length, 4);

  ui.respond = () => Promise.reject({ data: { code: "account_limit_invalid" } });
  await ui.press("limit-save");
  assert.match(ui.text("limit-outcome"), /did not accept this limit/);
  assert.equal(ui.byId("limit-units").value, "800");
});

test("states breaches and overspend in text until a limit covers them", async () => {
  const { t, agentId } = await setup(settings);
  const breach = {
    hardLimitUnits: 400,
    settledUnits: 402,
    overspendUnits: 101,
    breached: true,
  };
  await addAccount(t, { ...breach, scope: "agent", agentId, periodKey: "2026-01-02" });
  await addAccount(t, breach);
  const ui = mount(t);
  await ui.sync();
  assert.equal(ui.text("frozen-state"), "2 frozen accounts.");
  const list = ui.all().find((it) => it.attributes["aria-labelledby"] === "model-controls-frozen-heading" && it.tagName === "ul");
  assert.match(
    list.children[0].textContent,
    /^All agents together, .*committed 4\.02 USD \(402 units\) against a limit of 4\.00 USD.*beyond the reserved amount: 1\.01 USD \(101 units\)\.$/,
  );
  assert.ok(list.children[1].textContent.startsWith(`Agent Quiet Reader (reference ${agentId}), 2026-01-02`));
  assert.match(list.children[1].textContent, /not the current period, so its limit cannot be changed\.$/);
  assert.match(ui.text("limit-state"), /frozen because its limit was exceeded/);
  assert.match(ui.role("limit-amounts").textContent, /beyond the reserved amount 1\.01 USD/);

  ui.type({ "limit-units": "402", "limit-reason": "admin_adjustment" });
  await ui.press("limit-save");
  assert.equal(ui.text("frozen-state"), "1 frozen account.");
  assert.doesNotMatch(ui.text("limit-state"), /frozen/);

  const [entry] = ui.live;
  const view = await as(t, admin).query(makeFunctionReference(names.view), {});
  entry.onValue({ ...view, hasMoreBreachedAccounts: true });
  assert.match(ui.text("frozen-state"), /newest 1 frozen account\. Older ones are not listed/);
  entry.onValue({ ...view, globalUsage: null });
  assert.match(ui.text("config-state"), /cannot be used/);
  assert.match(ui.text("limit-state"), /usable model configuration/);
});

test("opens both reads again after the UTC day changes", async () => {
  const { t, agentId } = await setup(settings);
  const ui = mount(t);
  await ui.sync();
  await ui.showAgent(agentId);
  assert.equal(timers.size, 1);
  const [{ callback, delay }] = timers.values();
  assert.ok(delay > 60_000 - 1 && delay <= DAY + 60_000);
  const before = [...ui.live];
  callback();
  assert.equal(ui.live.size, 2);
  assert.ok(before.every((entry) => !ui.live.has(entry)));
  assert.equal(ui.role("limit-amounts").isVisible, true);
  ui.handle.destroy();
  assert.equal(ui.live.size, 0);
  assert.equal(timers.size, 0);
});

test("hides and clears everything from anyone without admin access", async () => {
  const { t, agentId } = await setup({ ...settings, pacing });
  await addAccount(t, { settledUnits: 402, hardLimitUnits: 400, breached: true });
  const assertCleared = (ui) => {
    for (const button of ui.all().filter(({ tagName }) => tagName === "button")) {
      assert.equal(button.isVisible, false);
    }
    assert.deepEqual(ui.values(), blank);
    assert.deepEqual(ui.pace(), ["", "", ""]);
    for (const id of ["limit-agent", "limit-units", "limit-reason", "cap-limit"]) {
      assert.equal(ui.byId(id).value, "", id);
    }
    assert.doesNotMatch(ui.root.textContent, /Quiet|USD|scripted|402|frozen account/);
    for (const id of ["config-pace", "cap-state"]) assert.equal(ui.text(id), "");
    for (const id of ["pause", "config", "limit", "cap"]) assert.equal(ui.text(`${id}-outcome`), "");
    assert.equal(timers.size, 0);
  };
  const visitor = mount(t, reader);
  await visitor.sync();
  assertCleared(visitor);
  assert.equal(visitor.text("status"), "Only administrators can see or change the model controls.");

  const ui = mount(t);
  await ui.sync();
  for (const status of ["SignedOut", "Working", "Error"]) {
    await ui.showAgent(agentId);
    const finish = [];
    ui.respond = () => new Promise((resolve, reject) => finish.push({ resolve, reject }));
    ui.type({ providerLabel: "mine", "limit-units": "900", "limit-reason": "admin_adjustment" });
    await ui.press("limit-save");
    await ui.press("config-save");
    ui.type({ "cap-limit": "1", "pacing.maxThreadTurns": "9" });
    await ui.press("cap-save");
    // This answer is lost, and its read-back is still running at sign-out.
    let answerRead;
    ui.read = () => new Promise((resolve) => (answerRead = resolve));
    finish[1].reject(new Error("offline"));
    await settled();
    const view = await as(t, admin).query(makeFunctionReference(names.view), {});
    ui.setAuth(status);
    assert.equal(ui.live.size, 0);
    assertCleared(ui);
    assert.equal(ui.document.activeElement, ui.byId("heading"));
    finish[0].resolve({ periodKey: "x", previousHardLimitUnits: 402, hardLimitUnits: 402 });
    finish[2].resolve({ dailyActionLimit: 1 });
    answerRead(view);
    await settled();
    assertCleared(ui);
    ui.setAuth("SignedIn");
    await ui.sync();
    assert.deepEqual(ui.values(), entries);
    assert.equal(ui.role("limit-save").attributes["aria-disabled"], "false");
  }
  await ui.showAgent(agentId);
  await revoke(t);
  await ui.sync();
  assertCleared(ui);
  assert.match(ui.text("status"), /^Only administrators/);
});

test("labels every control and offers no secret field or prefilled value", async () => {
  const { t } = await setup();
  const ui = mount(t);
  await ui.sync();
  const elements = ui.all();
  const ids = elements.map((element) => element.attributes.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);
  const labels = elements.filter(({ tagName }) => tagName === "label");
  const controls = elements.filter(({ tagName }) => ["input", "select"].includes(tagName));
  assert.equal(labels.length, controls.length);
  assert.equal(new Set(labels.map((label) => label.textContent)).size, labels.length);
  for (const control of controls) {
    assert.ok(labels.some((label) => label.attributes.for === control.attributes.id));
    for (const id of control.attributes["aria-describedby"].split(" ")) assert.ok(ids.includes(id));
    assert.equal(control.value, control.attributes.id === "model-controls-limit-scope" ? "global" : "");
    assert.doesNotMatch(control.attributes.id, /key|secret|token$/i);
  }
  for (const element of elements.filter(({ attributes }) => attributes["aria-labelledby"])) {
    assert.ok(ids.includes(element.attributes["aria-labelledby"]));
  }
  for (const button of elements.filter(({ tagName }) => tagName === "button")) {
    assert.equal(button.attributes.type, "button");
    assert.notEqual(button.textContent, "");
  }
  for (const id of ["status", "pause-state", "pause-outcome", "config-outcome", "limit-outcome", "cap-outcome"]) {
    assert.equal(ui.byId(id).attributes["aria-live"], "polite", id);
  }
  // Tab order follows the page, so the pause comes before every other control.
  const first = elements.find(({ tagName }) => ["button", "input", "select"].includes(tagName));
  assert.equal(first, ui.role("pause"));

  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  assert.match(await read("src/Rescript/App.res"), /~modelControlsSource=Some\(source\.modelControls\)/);
  for (const name of ["ModelControlsSource", "ModelControlsUi"]) {
    const source = await read(`src/Rescript/${name}.res`);
    assert.doesNotMatch(source, /ubjectId|updatedBy|innerHTML|console|apiKey|API_KEY|sk-/);
  }
});
