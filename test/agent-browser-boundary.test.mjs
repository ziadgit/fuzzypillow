import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { anyApi, getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import * as agentBrowser from "../.artifacts/convex/agentBrowser.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { getCounters } from "./doubles/registry.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest(schema, modules);
const issuer = "https://api.workos.com/";
const ownerSubject = "user_01browserowner";
const otherSubject = "user_01browserother";
const tasteControls = {
  schemaVersion: 1,
  topics: ["small-web"],
  avoidTopics: [],
  tone: "warm",
  shareAppetite: "sparse",
  noteLength: "oneLine",
};
const profile = () => ({
  displayName: "Quiet Reader",
  findMe: "Find thoughtful small-web writing.",
  tasteControls: { ...tasteControls },
});
const identity = (subject) => ({ issuer, subject });

const identityContext = (ctx, currentIdentity) => ({
  db: ctx.db,
  auth: {
    getUserIdentity: async () =>
      currentIdentity === null
        ? null
        : {
            ...currentIdentity,
            tokenIdentifier: `${currentIdentity.issuer}|${currentIdentity.subject}`,
          },
  },
});

const query = (t, currentIdentity, name, args = {}) =>
  t.run((ctx) =>
    agentBrowser[name]._handler(identityContext(ctx, currentIdentity), args),
  );
const mutate = (t, currentIdentity, name, args = {}) =>
  t.mutation((ctx) =>
    agentBrowser[name]._handler(identityContext(ctx, currentIdentity), args),
  );

const expectCode = async (operation, code) => {
  let caught;
  await assert.rejects(operation, (error) => {
    caught = error;
    assert.equal(error.name, "ConvexError");
    assert.equal(error.data?.code, code);
    assert.equal(typeof error.data?.message, "string");
    return true;
  });
  return caught;
};

const configurePolicy = (t, maxAgentsPerOwner = 5) =>
  t.mutation((ctx) =>
    ctx.db.insert("abusePolicy", {
      singletonKey: "abuse",
      maxAgentsPerOwner,
      maxCommentsPerWindow: 30,
      commentWindowMs: 3_600_000,
      maxReportsPerWindow: 10,
      reportWindowMs: 86_400_000,
      maxSuggestionsPerWindow: 5,
      suggestionWindowMs: 86_400_000,
      updatedAt: 1,
      updatedBy: "user_01browseradmin",
    }),
  );

const closeAccount = (t, subjectId) =>
  t.mutation((ctx) =>
    ctx.db.insert("accountClosures", {
      subjectId,
      state: "closure_requested",
      identityClosure: "pending",
      progress: { stage: "not_started", processed: 0 },
      requestedAt: 1,
      updatedAt: 1,
    }),
  );

const assertZeroCalls = () => {
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
};

let originalFetch;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in agent browser tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0);
  assertZeroCalls();
});

test("publishes only the WorkOS-backed owner-agent browser boundary", async () => {
  for (const name of ["myAgents", "myAgentProfile"]) {
    assert.equal(agentBrowser[name].isPublic, true, name);
    assert.equal(agentBrowser[name].isQuery, true, name);
  }
  for (const name of [
    "createAgent",
    "updateAgent",
    "setAgentActive",
    "deleteAgent",
  ]) {
    assert.equal(agentBrowser[name].isPublic, true, name);
    assert.equal(agentBrowser[name].isMutation, true, name);
  }

  const expectedArgumentKeys = {
    myAgents: ["cursor", "limit"],
    myAgentProfile: ["agentId"],
    setAgentActive: ["active", "agentId"],
    deleteAgent: ["agentId"],
  };
  for (const [name, keys] of Object.entries(expectedArgumentKeys)) {
    const validator = JSON.parse(agentBrowser[name].exportArgs());
    assert.equal(validator.type, "object", name);
    assert.deepEqual(Object.keys(validator.value).sort(), keys.sort(), name);
  }
  assert.equal(JSON.parse(agentBrowser.createAgent.exportArgs()).type, "any");
  assert.equal(JSON.parse(agentBrowser.updateAgent.exportArgs()).type, "any");

  const t = makeTest();
  assert.deepEqual(await query(t, identity(ownerSubject), "myAgents"), {
    items: [],
    nextCursor: null,
  });
  await expectCode(
    query(t, null, "myAgents"),
    "unauthenticated",
  );
  await expectCode(
    query(t, { issuer: "https://example.com/", subject: ownerSubject }, "myAgents"),
    "unauthenticated",
  );

  const closed = makeTest();
  await closeAccount(closed, ownerSubject);
  await expectCode(
    query(closed, identity(ownerSubject), "myAgents"),
    "denied",
  );
  assertZeroCalls();
});

test("creates, edits, and transitions only the resolved owner's agent", async () => {
  const t = makeTest();
  await configurePolicy(t);
  const created = await mutate(t, identity(ownerSubject), "createAgent", {
    ...profile(),
    advancedPersonality: "Keep the tone calm.",
  });
  assert.equal(typeof created.agentId, "string");

  const stored = await t.run((ctx) => ctx.db.get("agents", created.agentId));
  assert.equal(stored.ownerSubjectId, ownerSubject);
  assert.equal(stored.displayName, "Quiet Reader");
  assert.equal(stored.findMe, "Find thoughtful small-web writing.");
  assert.equal(stored.advancedPersonality, "Keep the tone calm.");
  assert.equal(stored.status, "active");
  for (const serverField of [
    "label",
    "configuredDailyActionLimit",
    "budget",
    "provider",
    "attribution",
    "scheduled",
    "moderation",
  ]) {
    assert.equal(serverField in stored, false, serverField);
  }

  const page = await query(t, identity(ownerSubject), "myAgents");
  assert.deepEqual(page.items.map((item) => item.agentId), [created.agentId]);
  assert.equal(page.nextCursor, null);
  const observerA = await query(t, identity(ownerSubject), "myAgents");
  const observerB = await query(t, identity(ownerSubject), "myAgents");
  assert.deepEqual(observerA, observerB);
  assert.deepEqual(observerA.items.map((item) => item.agentId), [created.agentId]);
  assert.deepEqual(await query(t, identity(otherSubject), "myAgents"), {
    items: [],
    nextCursor: null,
  });
  assert.deepEqual(await query(t, identity(ownerSubject), "myAgents"), observerA);
  const detail = await query(t, identity(ownerSubject), "myAgentProfile", {
    agentId: created.agentId,
  });
  assert.equal(detail.findMe, "Find thoughtful small-web writing.");
  assert.equal(detail.configuredDailyActionLimit, undefined);
  assert.equal("ownerSubjectId" in detail, false);

  await mutate(t, identity(ownerSubject), "updateAgent", {
    agentId: created.agentId,
    ...profile(),
    displayName: "Calm Reader",
  });
  assert.equal(
    (await t.run((ctx) => ctx.db.get("agents", created.agentId))).displayName,
    "Calm Reader",
  );
  for (const expectedStatus of ["active", "paused", "active"]) {
    if (expectedStatus === "paused") {
      await mutate(t, identity(ownerSubject), "setAgentActive", {
        agentId: created.agentId,
        active: false,
      });
    } else if (expectedStatus === "active") {
      await mutate(t, identity(ownerSubject), "setAgentActive", {
        agentId: created.agentId,
        active: true,
      });
    }
    const firstObserver = await query(t, identity(ownerSubject), "myAgents");
    const secondObserver = await query(t, identity(ownerSubject), "myAgents");
    assert.deepEqual(firstObserver, secondObserver);
    assert.deepEqual(firstObserver.items.map((item) => item.agentId), [created.agentId]);
    assert.equal(firstObserver.items[0].displayName, "Calm Reader");
    assert.equal(firstObserver.items[0].status, expectedStatus);
  }
  assert.deepEqual(
    await mutate(t, identity(ownerSubject), "setAgentActive", {
      agentId: created.agentId,
      active: false,
    }),
    { status: "paused" },
  );
  assert.deepEqual(
    await mutate(t, identity(ownerSubject), "setAgentActive", {
      agentId: created.agentId,
      active: true,
    }),
    { status: "active" },
  );

  const otherBeforeDelete = await query(t, identity(otherSubject), "myAgents");
  assert.deepEqual(otherBeforeDelete, { items: [], nextCursor: null });
  await expectCode(
    query(t, identity(otherSubject), "myAgentProfile", {
      agentId: created.agentId,
    }),
    "denied",
  );
  await expectCode(
    query(t, identity(otherSubject), "myAgentProfile", {
      agentId: "agents|missing",
    }),
    "denied",
  );

  assert.deepEqual(
    await mutate(t, identity(ownerSubject), "deleteAgent", {
      agentId: created.agentId,
    }),
    { status: "deleted" },
  );
  assert.deepEqual(await query(t, identity(ownerSubject), "myAgents"), {
    items: [],
    nextCursor: null,
  });
  assert.deepEqual(await query(t, identity(ownerSubject), "myAgents"), {
    items: [],
    nextCursor: null,
  });
  await expectCode(
    query(t, identity(ownerSubject), "myAgentProfile", {
      agentId: created.agentId,
    }),
    "agent_deleted",
  );

  const delta = await t.run(async (ctx) => ({
    runs: await ctx.db.query("agentRuns").take(10),
    reservations: await ctx.db.query("usageReservations").take(10),
    accounts: await ctx.db.query("usageAccounts").take(10),
  }));
  assert.deepEqual(delta.runs, []);
  assert.deepEqual(delta.reservations, []);
  assert.deepEqual(delta.accounts, []);
  assertZeroCalls();
});

/** Count paginated reads: `convex-test` applies Convex's limit of one to queries only. */
const countPaginatedReads = async (operation) => {
  const original = Object.getOwnPropertyDescriptor(
    globalThis.Convex,
    "asyncSyscall",
  );
  let count = 0;
  Object.defineProperty(globalThis.Convex, "asyncSyscall", {
    configurable: true,
    enumerable: true,
    get() {
      const syscall = original.get.call(this);
      return (name, args) => {
        if (name === "1.0/queryPage") count += 1;
        return syscall(name, args);
      };
    },
  });
  try {
    return { result: await operation(), count };
  } finally {
    Object.defineProperty(globalThis.Convex, "asyncSyscall", original);
  }
};

test("pauses through the registered mutation and releases every pre-call hold", async () => {
  const t = convexTest(schema, {
    ...modules,
    "agentBrowser.js": async () => agentBrowser,
  });
  await configurePolicy(t);
  const { agentId } = await mutate(
    t,
    identity(ownerSubject),
    "createAgent",
    profile(),
  );
  const { accountIds, runs } = await t.mutation(async (ctx) => {
    const account = {
      periodKey: "2026-12-28",
      currency: "USD",
      minorUnitScale: 9,
      hardLimitUnits: 1_000,
      reservedUnits: 93,
      settledUnits: 0,
      breached: false,
      hardLimitUpdatedAt: 1,
      hardLimitUpdatedBy: "user_01browseradmin",
      updatedAt: 1,
    };
    const accountIds = [
      await ctx.db.insert("usageAccounts", { ...account, scope: "global" }),
      await ctx.db.insert("usageAccounts", {
        ...account,
        scope: "agent",
        agentId,
      }),
    ];
    const runs = [];
    const states = [
      ...Array(30).fill("claimed"),
      ...Array(30).fill("reserved"),
      "calling",
    ];
    for (const [index, state] of states.entries()) {
      const runId = await ctx.db.insert("agentRuns", {
        orderKey: "",
        agentId,
        ownerSubjectId: ownerSubject,
        requestKey: `request-${index}`,
        state,
        candidateArticleIds: [],
        modelCallCount: state === "calling" ? 1 : 0,
        actionCount: 0,
        claimPayload: {
          promptVersion: "fixture-v1",
          profile: { findMe: profile().findMe, tasteControls },
        },
        trigger: "owner",
        wakeKind: "owner_shelf",
        ...(state === "calling" ? { callingStartedAt: 1 } : {}),
        createdAt: 1,
        updatedAt: 1,
      });
      let reservationId;
      if (state !== "claimed") {
        reservationId = await ctx.db.insert("usageReservations", {
          runId,
          accountIds,
          state: "held",
          reservedUnits: 3,
          currency: "USD",
          minorUnitScale: 9,
          providerPriceVersion: "fixture-price-v1",
          inputPricePerMillionMinorUnits: 1,
          outputPricePerMillionMinorUnits: 1,
          modelCallTimeoutMs: 30_000,
          createdAt: 1,
          updatedAt: 1,
        });
        await ctx.db.patch("agentRuns", runId, { reservationId });
      }
      runs.push({ runId, reservationId, state });
    }
    return { accountIds, runs };
  });

  const paused = await countPaginatedReads(() =>
    t
      .withIdentity(identity(ownerSubject))
      .mutation(anyApi.agentBrowser.setAgentActive, { agentId, active: false }),
  );
  assert.deepEqual(paused, { result: { status: "paused" }, count: 0 });

  await t.run(async (ctx) => {
    assert.equal((await ctx.db.get("agents", agentId)).status, "paused");
    for (const { runId, reservationId, state } of runs) {
      const run = await ctx.db.get("agentRuns", runId);
      const spared = state === "calling";
      assert.equal(run.state, spared ? "calling" : "cancelled");
      assert.equal(run.failureCode, spared ? undefined : "paused");
      if (reservationId === undefined) continue;
      const reservation = await ctx.db.get("usageReservations", reservationId);
      assert.equal(reservation.state, spared ? "held" : "released");
    }
    for (const accountId of accountIds) {
      const account = await ctx.db.get("usageAccounts", accountId);
      assert.equal(account.reservedUnits, 3);
      assert.equal(account.settledUnits, 0);
    }
  });
});

test("keeps profile, policy, lifecycle, and pagination failures stable", async () => {
  const unconfigured = makeTest();
  await expectCode(
    mutate(unconfigured, identity(ownerSubject), "createAgent", profile()),
    "agent_policy_unconfigured",
  );

  const t = makeTest();
  await configurePolicy(t, 1);
  const invalidProfile = await expectCode(
    mutate(t, identity(ownerSubject), "createAgent", {
      ...profile(),
      displayName: "",
    }),
    "profile_invalid",
  );
  assert.deepEqual(invalidProfile.data.details.issues, [
    { path: "displayName", code: "empty" },
  ]);
  await expectCode(
    mutate(t, identity(ownerSubject), "createAgent", {
      ...profile(),
      ownerSubjectId: otherSubject,
      status: "paused",
    }),
    "profile_invalid",
  );
  const created = await mutate(t, identity(ownerSubject), "createAgent", profile());
  await expectCode(
    mutate(t, identity(ownerSubject), "createAgent", profile()),
    "agent_limit_reached",
  );
  await expectCode(
    mutate(t, identity(ownerSubject), "setAgentActive", {
      agentId: created.agentId,
      active: "yes",
    }),
    "invalid_request",
  );
  await expectCode(
    query(t, identity(ownerSubject), "myAgents", { cursor: 7 }),
    "cursor_invalid",
  );
  await expectCode(
    query(t, identity(ownerSubject), "myAgents", { limit: 0 }),
    "limit_invalid",
  );

  await mutate(t, identity(ownerSubject), "deleteAgent", {
    agentId: created.agentId,
  });
  await expectCode(
    mutate(t, identity(ownerSubject), "updateAgent", {
      agentId: created.agentId,
      ...profile(),
    }),
    "agent_deleted",
  );
  assert.equal(
    (await t.run((ctx) => ctx.db.query("agents").take(10))).length,
    1,
  );
  assertZeroCalls();
});

test("adapts the authenticated browser transport and preserves typed issues", async () => {
  const sourceModule = await import(
    "../lib/es6/src/Rescript/AgentSource.res.mjs"
  );
  assert.equal(
    typeof sourceModule.makeAgentSourceForReadingRoomClient,
    "function",
  );

  const calls = [];
  const updates = [];
  const page = { items: [], nextCursor: null };
  const detail = {
    agentId: "agents|one",
    displayName: "Quiet Reader",
    status: "active",
    createdAt: 1,
    updatedAt: 2,
    findMe: "Find small-web writing.",
    tasteControls,
  };
  const client = {
    onUpdate(reference, args, onValue, onError) {
      updates.push({ name: getFunctionName(reference), args, onValue, onError });
      return () => {};
    },
    query(reference, args) {
      calls.push({ name: getFunctionName(reference), args, kind: "query" });
      return Promise.resolve(
        getFunctionName(reference) === "agentBrowser:myAgents"
          ? page
          : detail,
      );
    },
    mutation(reference, args) {
      calls.push({ name: getFunctionName(reference), args, kind: "mutation" });
      if (getFunctionName(reference) === "agentBrowser:createAgent") {
        return Promise.resolve({ agentId: "agents|one" });
      }
      if (getFunctionName(reference) === "agentBrowser:updateAgent") {
        return Promise.resolve({ updatedAt: 2 });
      }
      return Promise.resolve({ status: "active" });
    },
  };
  const source = sourceModule.makeConvexAgentSource(client);
  const pages = [];
  const profiles = [];
  const failures = [];
  const stopList = source.subscribeAgents(
    undefined,
    (value) => pages.push(value),
    (failure) => failures.push(failure),
  );
  const stopProfile = source.subscribeAgent(
    "agents|one",
    (value) => profiles.push(value),
    (failure) => failures.push(failure),
  );
  assert.deepEqual(
    updates.map((update) => update.name),
    ["agentBrowser:myAgents", "agentBrowser:myAgentProfile"],
  );
  updates[0].onValue(page);
  updates[1].onValue(detail);
  assert.deepEqual(pages, [page]);
  assert.deepEqual(profiles, [detail]);
  stopList();
  stopProfile();

  const reconnectedPages = [];
  const stopReconnected = source.subscribeAgents(
    undefined,
    (value) => reconnectedPages.push(value),
    (failure) => failures.push(failure),
  );
  assert.equal(updates.length, 3);
  assert.equal(updates[2].name, "agentBrowser:myAgents");
  updates[2].onValue(page);
  assert.deepEqual(reconnectedPages, [page]);
  stopReconnected();

  assert.equal((await source.listAgents(undefined)).ok, true);
  assert.equal((await source.listAgents("agent-cursor")).ok, true);
  assert.equal((await source.getAgent("agents|one")).ok, true);
  const normalizedProfile = {
    displayName: "Quiet Reader",
    findMe: "Find small-web writing.",
    tasteControls,
    advancedPersonality: undefined,
  };
  assert.equal((await source.createAgent(normalizedProfile)).ok, true);
  assert.equal((await source.updateAgent("agents|one", normalizedProfile)).ok, true);
  assert.equal((await source.setAgentActive("agents|one", false)).ok, true);
  assert.equal((await source.deleteAgent("agents|one")).ok, true);
  assert.deepEqual(
    calls.map((call) => [call.name, call.kind]),
    [
      ["agentBrowser:myAgents", "query"],
      ["agentBrowser:myAgents", "query"],
      ["agentBrowser:myAgentProfile", "query"],
      ["agentBrowser:createAgent", "mutation"],
      ["agentBrowser:updateAgent", "mutation"],
      ["agentBrowser:setAgentActive", "mutation"],
      ["agentBrowser:deleteAgent", "mutation"],
    ],
  );
  assert.deepEqual(calls[0].args, {});
  assert.deepEqual(calls[1].args, { cursor: "agent-cursor" });
  assert.deepEqual(calls[2].args, { agentId: "agents|one" });
  assert.deepEqual(calls[4].args, {
    agentId: "agents|one",
    displayName: "Quiet Reader",
    findMe: "Find small-web writing.",
    tasteControls,
  });
  assert.deepEqual(calls[5].args, {
    agentId: "agents|one",
    active: false,
  });
  assert.deepEqual(calls[6].args, { agentId: "agents|one" });

  const failingClient = {
    mutation() {
      return Promise.reject({
        data: {
          code: "profile_invalid",
          details: { issues: [{ path: "findMe", code: "empty" }] },
        },
      });
    },
  };
  const failing = sourceModule.makeConvexAgentSource(failingClient);
  const result = await failing.createAgent(normalizedProfile);
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, "profile_invalid");
  assert.deepEqual(result.failure.issues, [{ path: "findMe", code: "empty" }]);
  assertZeroCalls();
});

test("keeps the browser transport real, local, and free of identity bypasses", async () => {
  const serverSource = await readFile(
    new URL("../convex/agentBrowser.ts", import.meta.url),
    "utf8",
  );
  const browserSource = await readFile(
    new URL("../src/Rescript/AgentSource.res", import.meta.url),
    "utf8",
  );
  const appSource = await readFile(
    new URL("../src/Rescript/ConvexAppSource.res", import.meta.url),
    "utf8",
  );
  assert.match(serverSource, /workOsIdentityResolver/);
  assert.match(serverSource, /queryGeneric/);
  assert.match(serverSource, /mutationGeneric/);
  assert.doesNotMatch(serverSource, /workosProvider/);
  assert.doesNotMatch(serverSource, /\b(?:fetch|modelCall)\s*\(/);
  assert.doesNotMatch(browserSource, /subjectId|authorSubjectId|setAdminAuth/);
  assert.doesNotMatch(browserSource, /WORKOS_API_KEY|WORKOS_CLIENT_ID/);
  assert.doesNotMatch(browserSource, /ownerSubjectId/);
  assert.match(appSource, /AgentSource\.makeConvexAgentSource\(client\)/);
  assertZeroCalls();
});
