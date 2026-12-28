import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { enforceAbuseLimit } from "../.artifacts/convex/abusePolicy.mjs";
import * as abusePolicyBrowser from "../.artifacts/convex/abusePolicyBrowser.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
} from "../.artifacts/convex/readingRoom.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { makeConvexAbusePolicySource } from "../lib/es6/src/Rescript/AbusePolicySource.res.mjs";
import * as abusePolicyUi from "../lib/es6/src/Rescript/AbusePolicyUi.res.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = {
  "_generated/api.js": async () => ({}),
  "abusePolicyBrowser.js": async () => abusePolicyBrowser,
};
const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const admin = "user_01recordedadmin";
const revokedAdmin = "user_01recordedrevoked";
const closedAdmin = "user_01recordedclosed";
const reader = "user_01recordedreader";
const hour = 3_600_000;
const day = 24 * hour;
/** The builder's G-ABUSE decision, entered here the way an admin enters it. */
const approved = {
  maxAgentsPerOwner: 5,
  maxCommentsPerWindow: 30,
  commentWindowMs: hour,
  maxReportsPerWindow: 10,
  reportWindowMs: day,
  maxSuggestionsPerWindow: 5,
  suggestionWindowMs: day,
};
const current = makeFunctionReference("abusePolicyBrowser:currentPolicy");
const configure = makeFunctionReference("abusePolicyBrowser:configurePolicy");
const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const readPolicies = (t) => t.run((ctx) => ctx.db.query("abusePolicy").take(10));
const hasCode = (code) => (error) => {
  const data = typeof error.data === "string" ? JSON.parse(error.data) : error.data;
  assert.equal(data?.code, code);
  return true;
};

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    for (const subjectId of [admin, revokedAdmin, closedAdmin]) {
      const revoked = subjectId === revokedAdmin;
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: revoked ? "revoked" : "active",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(revoked ? { revokedAt: 2, revokedBy: admin } : {}),
        createdAt: 1,
      });
    }
    await ctx.db.insert("accountClosures", {
      subjectId: closedAdmin,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    });
  });
  return t;
};

let originalFetch;
let originalClientId;
let originalDocument;
let networkCalls;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalDocument = globalThis.document;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden in abuse policy tests");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.document = originalDocument;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

test("shows and changes the policy only for active admins", async () => {
  const t = await setup();
  assert.deepEqual(Object.keys(abusePolicyBrowser).sort(), ["configurePolicy", "currentPolicy"]);
  const denied = [
    [null],
    [reader],
    [revokedAdmin],
    [closedAdmin],
    [admin, "https://example.com/other-issuer"],
  ];
  const denyAll = async () => {
    for (const [subject, tokenIssuer] of denied) {
      const caller = as(t, subject, tokenIssuer);
      await assert.rejects(caller.query(current, {}), hasCode("denied"));
      await assert.rejects(caller.mutation(configure, approved), hasCode("denied"));
      // Authorization comes first, so a malformed value reveals nothing extra.
      await assert.rejects(
        caller.mutation(configure, { ...approved, maxAgentsPerOwner: "many" }),
        hasCode("denied"),
      );
    }
  };
  await denyAll();
  assert.deepEqual(await readPolicies(t), []);
  assert.deepEqual(await as(t, admin).query(current, {}), { policy: null });

  assert.deepEqual(await as(t, admin).mutation(configure, approved), { state: "created" });
  const [stored] = await readPolicies(t);
  assert.equal(stored.updatedBy, admin);
  const { policy } = await as(t, admin).query(current, {});
  assert.deepEqual(policy, { ...approved, updatedAt: stored.updatedAt });
  await denyAll();

  const { maxReportsPerWindow, ...partial } = approved;
  await assert.rejects(as(t, admin).mutation(configure, partial));
  await assert.rejects(as(t, admin).mutation(configure, { ...approved, updatedBy: reader }));
  for (const change of [
    { maxAgentsPerOwner: 0 },
    { maxAgentsPerOwner: safetyLimits.MAX_AGENT_COUNT_DOMAIN + 1 },
    { maxCommentsPerWindow: 1.5 },
    { reportWindowMs: safetyLimits.MIN_ABUSE_WINDOW_MS - 1 },
    { suggestionWindowMs: safetyLimits.MAX_ABUSE_WINDOW_MS + 1 },
  ]) {
    await assert.rejects(
      as(t, admin).mutation(configure, { ...approved, ...change }),
      hasCode("invalid_abuse_policy"),
    );
  }
  assert.deepEqual(await readPolicies(t), [stored]);
  assert.deepEqual(await as(t, admin).mutation(configure, approved), { state: "updated" });
  assert.equal((await readPolicies(t)).length, 1);
});

test("enforces the configured numbers at every point, at the exact window edge", async () => {
  const t = await setup();
  await as(t, admin).mutation(configure, approved);
  const now = 10 * day;
  const postId = await t.run(async (ctx) => {
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/limits",
      sourceUrl: "https://example.com/limits",
      title: "A limited article",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    return insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  const tasteControls = {
    schemaVersion: 1,
    topics: ["small-web"],
    avoidTopics: [],
    tone: "warm",
    shareAppetite: "sparse",
    noteLength: "oneLine",
  };
  const points = [
    ["agent_creation", approved.maxAgentsPerOwner, null, "agent_limit_reached", (ctx, createdAt, index) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId: reader,
        displayName: `Margin ${index}`,
        findMe: "Find small-web writing.",
        tasteControls,
        status: "active",
        createdAt,
        updatedAt: createdAt,
      })],
    ["comment_creation", approved.maxCommentsPerWindow, approved.commentWindowMs, "abuse_limit", (ctx, createdAt, index) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "human",
        authorSubjectId: reader,
        authorDisplayHandle: "quiet_reader",
        body: `Remark ${index}`,
        createdAt,
      })],
    ["report_submission", approved.maxReportsPerWindow, approved.reportWindowMs, "abuse_limit", (ctx, createdAt, index) =>
      ctx.db.insert("contentReports", {
        orderKey: `report-${index}`,
        targetType: "post",
        postId,
        reporterSubjectId: reader,
        reason: "other",
        status: "pending",
        createdAt,
      })],
    ["suggestion_submission", approved.maxSuggestionsPerWindow, approved.suggestionWindowMs, "abuse_limit", (ctx, createdAt, index) =>
      ctx.db.insert("sourceSuggestions", {
        orderKey: `suggestion-${index}`,
        submittedBy: reader,
        submittedUrl: `https://example.com/suggestion-${index}`,
        status: "pending",
        createdAt,
      })],
  ];
  for (const [action, limit, windowMs, code, insert] of points) {
    const attempt = (at) => t.mutation((ctx) => enforceAbuseLimit(ctx, action, reader, at));
    await t.run(async (ctx) => {
      for (let index = 1; index < limit; index += 1) await insert(ctx, now, index);
    });
    await attempt(now);
    await t.run((ctx) => insert(ctx, now, limit));
    await assert.rejects(attempt(now), { code }, action);
    if (windowMs === null) continue;
    await assert.rejects(attempt(now + windowMs), { code }, action);
    await attempt(now + windowMs + 1);
  }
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

const mount = (t, subject) => {
  const document = {
    activeElement: null,
    createElement: (tagName) => new FakeElement(tagName, document),
  };
  globalThis.document = document;
  const root = document.createElement("main");
  let status = "SignedIn";
  const authListeners = new Set();
  const live = new Set();
  const sent = [];
  const ui = { document, root, live, sent, respond: (forward) => forward() };
  const transport = {
    onUpdate(query, args, onValue, onError) {
      assert.equal(getFunctionName(query), "abusePolicyBrowser:currentPolicy");
      assert.deepEqual(args, {});
      const entry = { onValue, onError };
      live.add(entry);
      return () => live.delete(entry);
    },
    mutation(mutation, args) {
      assert.equal(getFunctionName(mutation), "abusePolicyBrowser:configurePolicy");
      sent.push(args);
      return ui.respond(async () => {
        const value = await as(t, subject).mutation(mutation, args);
        await ui.sync();
        return value;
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
    byId: (id) => all().find((element) => element.attributes.id === `abuse-policy-${id}`),
    role: (role) => all().find((element) => element.attributes["data-role"] === `abuse-policy-${role}`),
    sync: async () => {
      const outcome = await as(t, subject)
        .query(current, {})
        .then((value) => ({ value }), (error) => ({ error }));
      for (const entry of [...live]) {
        if ("value" in outcome) entry.onValue(outcome.value);
        else {
          const { data } = outcome.error;
          entry.onError({ data: typeof data === "string" ? JSON.parse(data) : data });
        }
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
      assert.ok(button.isVisible);
      button.focus();
      button.listeners.click();
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    values: () =>
      Object.fromEntries(Object.keys(approvedEntries).map((id) => [id, ui.byId(id).value])),
  });
  ui.handle = abusePolicyUi.mountAbusePolicy(
    root,
    makeConvexAbusePolicySource(transport, subscribeAuth),
    subscribeAuth,
  );
  return ui;
};

const approvedEntries = {
  agents: "5",
  comments: "30",
  "comments-period": "1",
  "comments-unit": "hours",
  reports: "10",
  "reports-period": "1",
  "reports-unit": "days",
  suggestions: "5",
  "suggestions-period": "1",
  "suggestions-unit": "days",
};

test("lets an admin enter, save, and later see the limits, with nothing prefilled", async () => {
  const t = await setup();
  const ui = mount(t, admin);
  assert.match(ui.role("status").textContent, /Loading/);
  assert.equal(ui.role("save").isVisible, false);
  await ui.sync();
  assert.match(ui.role("status").textContent, /^No limits are set/);
  for (const [id, value] of Object.entries(ui.values())) {
    assert.equal(value, id.endsWith("-unit") ? "minutes" : "", id);
  }

  ui.type({ ...approvedEntries, reports: "10x", "suggestions-period": "31" });
  await ui.press("save");
  assert.deepEqual(ui.sent, []);
  assert.equal(ui.document.activeElement, ui.byId("reports"));
  assert.equal(ui.byId("reports").attributes["aria-invalid"], "true");
  assert.match(ui.byId("reports-error").textContent, /whole number/);
  assert.match(ui.byId("suggestions-period-error").textContent, /30 days/);
  assert.equal(ui.byId("agents-error").textContent, "");

  ui.type(approvedEntries);
  await ui.press("save");
  assert.deepEqual(ui.sent, [approved]);
  assert.match(ui.role("outcome").textContent, /^Limits saved\./);
  assert.equal(ui.byId("reports").attributes["aria-invalid"], undefined);
  assert.deepEqual(ui.values(), approvedEntries);

  const later = mount(t, admin);
  await later.sync();
  assert.deepEqual(later.values(), approvedEntries);
  assert.match(later.role("status").textContent, /^Limits last saved \d{4}-\d\d-\d\d /);
  later.handle.destroy();
  assert.equal(later.live.size, 0);
});

test("keeps unsaved entries through another admin's change and failed saves", async () => {
  const t = await setup();
  await as(t, admin).mutation(configure, approved);
  const ui = mount(t, admin);
  await ui.sync();
  ui.type({ comments: "12" });
  await as(t, admin).mutation(configure, { ...approved, maxCommentsPerWindow: 20 });
  await ui.sync();
  assert.equal(ui.byId("comments").value, "12");
  assert.match(ui.role("outcome").textContent, /changed while you were editing/);

  for (const [error, message] of [
    [new Error("offline"), /could not confirm/],
    [{ data: { code: "invalid_abuse_policy" } }, /Nothing was changed/],
    [{ data: { code: "denied" } }, /Only administrators/],
    [{ data: { code: "surprise" } }, /could not be saved/],
  ]) {
    ui.respond = () => Promise.reject(error);
    await ui.press("save");
    assert.match(ui.role("outcome").textContent, message);
    assert.equal(ui.byId("comments").value, "12");
  }
  await ui.press("discard");
  assert.equal(ui.byId("comments").value, "20");

  let finish;
  ui.respond = (forward) => new Promise((resolve) => (finish = () => resolve(forward())));
  ui.type({ comments: "13" });
  await ui.press("save");
  const count = ui.sent.length;
  await ui.press("save");
  assert.equal(ui.sent.length, count);
  assert.equal(ui.role("save").attributes["aria-disabled"], "true");
  ui.type({ comments: "14" });
  finish();
  await ui.press("save");
  assert.equal(ui.byId("comments").value, "14");
  assert.match(ui.role("outcome").textContent, /later changes are not saved/);
  assert.equal((await readPolicies(t))[0].maxCommentsPerWindow, 13);
});

test("hides and clears the limits from everyone without admin access", async () => {
  const t = await setup();
  await as(t, admin).mutation(configure, approved);
  const assertCleared = (ui) => {
    assert.equal(ui.role("save").isVisible, false);
    for (const [id, value] of Object.entries(ui.values())) {
      assert.equal(value, id.endsWith("-unit") ? "minutes" : "", id);
    }
    assert.doesNotMatch(ui.role("status").textContent, /\d/);
    assert.equal(ui.role("outcome").textContent, "");
  };
  const visitor = mount(t, reader);
  await visitor.sync();
  assertCleared(visitor);
  assert.match(visitor.role("status").textContent, /^Only administrators/);

  const ui = mount(t, admin);
  await ui.sync();
  for (const status of ["SignedOut", "Working", "Error"]) {
    let finish;
    ui.respond = () => new Promise((resolve) => (finish = resolve));
    ui.type({ agents: "7" });
    await ui.press("save");
    ui.setAuth(status);
    assert.equal(ui.live.size, 0);
    assertCleared(ui);
    assert.equal(ui.document.activeElement.attributes.id, "abuse-policy-heading");
    finish({ state: "updated" });
    await new Promise((resolve) => setImmediate(resolve));
    assertCleared(ui);
    ui.setAuth("SignedIn");
    await ui.sync();
    assert.deepEqual(ui.values(), approvedEntries);
    assert.equal(ui.role("save").attributes["aria-disabled"], undefined);
  }
  await t.run(async (ctx) => {
    const grants = await ctx.db.query("principalRoles").take(10);
    const { _id } = grants.find((grant) => grant.subjectId === admin);
    await ctx.db.patch("principalRoles", _id, { state: "revoked", revokedAt: 3, revokedBy: admin });
  });
  await ui.sync();
  assertCleared(ui);
  assert.match(ui.role("status").textContent, /^Only administrators/);
});

test("labels every control and matches the server's bounds and window units", async () => {
  const t = await setup();
  const ui = mount(t, admin);
  const elements = ui.all();
  const ids = elements.map((element) => element.attributes.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);
  const labels = elements.filter((element) => element.tagName === "label");
  assert.equal(new Set(labels.map((label) => label.textContent)).size, 10);
  for (const control of elements.filter(({ tagName }) => ["input", "select"].includes(tagName))) {
    assert.ok(labels.some((label) => label.attributes.for === control.attributes.id));
    assert.ok(ids.includes(control.attributes["aria-describedby"]));
  }
  for (const role of ["status", "outcome"]) {
    assert.equal(ui.role(role).attributes["aria-live"], "polite");
  }
  assert.equal(abusePolicyUi.maxAgentCount, safetyLimits.MAX_AGENT_COUNT_DOMAIN);
  assert.equal(abusePolicyUi.minWindowMs, safetyLimits.MIN_ABUSE_WINDOW_MS);
  assert.equal(abusePolicyUi.maxWindowMs, safetyLimits.MAX_ABUSE_WINDOW_MS);
  const { parseCount, parseWindow, unitFor, unitMs } = abusePolicyUi;
  for (const text of ["", "0", "-1", "1.5", "1e2", "101", "5 per day"]) {
    assert.equal(parseCount(text, 100), undefined, text);
  }
  for (const [text, unit] of [["", "days"], ["0.5", "minutes"], ["31", "days"], [".5", "hours"]]) {
    assert.equal(parseWindow(text, unit), undefined, `${text} ${unit}`);
  }
  assert.equal(parseWindow("1.5", "hours"), 1.5 * hour);
  for (const windowMs of [60_000, 61_001, 90 * 60_000, hour, 36 * hour, day, 30 * day]) {
    const unit = unitFor(windowMs);
    assert.equal(parseWindow(String(windowMs / unitMs(unit)), unit), windowMs);
  }
});

test("ships no limit as a default in source", async () => {
  const limitDefault =
    /\b(?:maxAgentsPerOwner|max(?:Comments|Reports|Suggestions)PerWindow|(?:comment|report|suggestion)WindowMs)["']?\??\s*[:=]\s*[-+(]*\.?\d/;
  assert.match("maxAgentsPerOwner: 5", limitDefault);
  assert.match('"commentWindowMs"=3_600_000', limitDefault);
  for (const directory of ["convex/", "src/", "src/Rescript/", "scripts/"]) {
    const base = new URL(`../${directory}`, import.meta.url);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      assert.doesNotMatch(await readFile(new URL(entry.name, base), "utf8"), limitDefault, entry.name);
    }
  }
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  assert.match(await read("src/Rescript/App.res"), /~abusePolicySource=Some\(source\.abusePolicy\)/);
  for (const name of ["AbusePolicySource", "AbusePolicyUi"]) {
    assert.doesNotMatch(await read(`src/Rescript/${name}.res`), /ubjectId|updatedBy|innerHTML|console/);
  }
});
