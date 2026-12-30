import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import {
  getFunctionName,
  internalActionGeneric,
  makeFunctionReference,
} from "convex/server";
import { convexTest } from "convex-test";
import { closeProviderAccount } from "../.artifacts/convex/accountClosure.mjs";
import * as accountClosureBrowser from "../.artifacts/convex/accountClosureBrowser.mjs";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { safetyLimits } from "../.artifacts/convex/communityModel.mjs";
import * as publicFeed from "../.artifacts/convex/publicFeed.mjs";
import {
  insertOrderedCandidateArticle,
  insertOrderedComment,
  insertOrderedPost,
  insertOrderedSourceSuggestion,
} from "../.artifacts/convex/publicOrder.mjs";
import * as publicThread from "../.artifacts/convex/publicThread.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as workosAuth from "../.artifacts/convex/workosAuth.mjs";
import { createWorkOsAccountCloser } from "../.artifacts/convex/workosProvider.mjs";
import {
  makeConvexAccountDeletionSource,
  maxDeletionCalls,
} from "../lib/es6/src/Rescript/AccountDeletionSource.res.mjs";
import { createFakeWorkOsGateway, getCounters } from "./doubles/index.mjs";

const clientId = "client_recorded_vector";
const issuer = `https://api.workos.com/user_management/${clientId}`;
const leaver = "user_01recordedleaver";
const other = "user_01recordedother";
const admin = "user_01recordedadmin";
const chunkSize = safetyLimits.MAX_ACCOUNT_SWEEP_SCAN;
const resultFields = [
  "deletedAgents",
  "identityClosure",
  "removedPosts",
  "state",
  "suggestionsWithdrawn",
  "sweptComments",
];
const nothing = {
  sweptComments: 0,
  removedPosts: 0,
  deletedAgents: 0,
  suggestionsWithdrawn: 0,
};
const unfinished = {
  state: "closure_requested",
  identityClosure: "pending",
  ...nothing,
};
const closed = { state: "closed", identityClosure: "completed" };

/** The real published functions, with only the WorkOS deletion replaced. */
const makeTest = (provider) =>
  convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "accountClosureBrowser.js": async () => accountClosureBrowser,
      "publicFeed.js": async () => publicFeed,
      "publicThread.js": async () => publicThread,
      "workosAuth.js": async () => ({
        ...workosAuth,
        deleteWorkOsAccountForClosure: internalActionGeneric({
          handler: (ctx, args) =>
            closeProviderAccount(
              {
                read: () =>
                  ctx.runQuery(
                    makeFunctionReference("workosAuth:workOsClosureTarget"),
                    args,
                  ),
                record: (outcome) =>
                  ctx.runMutation(
                    makeFunctionReference(
                      "workosAuth:recordWorkOsClosureInternal",
                    ),
                    { ...args, outcome },
                  ),
              },
              provider,
              args.subjectId,
            ),
        }),
      }),
    },
  });
const workOs = (failureMode = "none") => {
  const gateway = createFakeWorkOsGateway({ subjectId: leaver, failureMode });
  return { gateway, provider: createWorkOsAccountCloser(() => gateway) };
};
const as = (t, subject, tokenIssuer = issuer) =>
  subject === null ? t : t.withIdentity({ issuer: tokenIssuer, subject });
const call = (caller, name, args = {}) =>
  caller.action(makeFunctionReference(`accountClosureBrowser:${name}`), args);
const request = (t, subject = leaver) =>
  call(as(t, subject), "requestAccountDeletion");
const resume = (t, subject = admin, subjectId = leaver) =>
  call(as(t, subject), "resumeAccountDeletion", { subjectId });

const setup = (t) =>
  t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "bootstrap",
      createdAt: 1,
    });
    const articleId = await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "0123456789abcdef",
      canonicalUrl: "https://example.com/article/leave",
      sourceUrl: "https://example.com/article/leave",
      title: "A thread to leave",
      domain: "example.com",
      sourceName: "Synthetic Source",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const tasteControls = {
      schemaVersion: 1,
      topics: ["small-web"],
      avoidTopics: [],
      tone: "warm",
      shareAppetite: "sparse",
      noteLength: "oneLine",
    };
    const agent = (fields) =>
      insertOrderedAgent(ctx, {
        ownerSubjectId: leaver,
        displayName: "Margin",
        findMe: "Find careful small-web writing.",
        tasteControls,
        status: "active",
        createdAt: 10,
        updatedAt: 10,
        ...fields,
      });
    const agentId = await agent({});
    await agent({ status: "deleted", findMe: "", deletedAt: 11 });
    const postId = await insertOrderedPost(ctx, {
      articleId,
      kind: "editor_curated",
      createdBySubjectId: admin,
      label: "Editor-curated",
      createdAt: 2,
      updatedAt: 2,
    });
    await insertOrderedPost(ctx, {
      articleId,
      kind: "agent_share",
      authorSubjectId: leaver,
      agentId,
      reason: "An agent reason",
      label: "AI",
      createdAt: 3,
      updatedAt: 3,
    });
    const comment = (authorSubjectId, fields = {}) =>
      insertOrderedComment(ctx, {
        postId,
        authorKind: "human",
        authorSubjectId,
        authorDisplayHandle: "bounded_reader",
        body: "Words",
        createdAt: 100,
        ...fields,
      });
    await comment(leaver);
    await comment(leaver);
    await comment(leaver, {
      authorDisplayHandle: undefined,
      body: "",
      deletedAt: 101,
      deletionReason: "moderation",
    });
    await comment(other);
    for (const status of ["pending", "rejected"]) {
      await insertOrderedSourceSuggestion(ctx, {
        submittedBy: leaver,
        submittedUrl: `https://example.com/${status}`,
        note: "A note",
        status,
        createdAt: 20,
      });
    }
    return { postId };
  });

const addComments = async (t, postId, count) => {
  for (let start = 0; start < count; start += 250) {
    await t.mutation(async (ctx) => {
      for (let index = start; index < Math.min(count, start + 250); index += 1) {
        await insertOrderedComment(ctx, {
          postId,
          authorKind: "human",
          authorSubjectId: leaver,
          authorDisplayHandle: "bounded_reader",
          body: "Words",
          createdAt: 200 + index,
        });
      }
    });
  }
};
const snapshot = (t) =>
  t.run(async (ctx) => {
    const result = {};
    for (const table of Object.keys(schema.tables)) {
      result[table] = await ctx.db.query(table).take(2_000);
    }
    return result;
  });
const expectCode = async (operation, code) => {
  let error;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected ${code}`);
  assert.equal(error.data?.code, code, String(error));
  return error.data;
};

const makeSession = (initial = "SignedIn") => {
  let status = initial;
  const listeners = new Set();
  return {
    subscribeAuth: (notify) => {
      listeners.add(notify);
      notify(status);
      return () => listeners.delete(notify);
    },
    set: (next) => {
      status = next;
      for (const notify of [...listeners]) notify(status);
    },
    listenerCount: () => listeners.size,
  };
};
/** The browser source over one caller; `before` runs ahead of each call. */
const browse = (caller, { session = makeSession(), before = () => {} } = {}) => {
  const calls = [];
  const source = makeConvexAccountDeletionSource(
    {
      action: async (reference, args) => {
        calls.push([getFunctionName(reference), args]);
        await before(calls.length);
        return caller.action(reference, args);
      },
    },
    session.subscribeAuth,
  );
  return { calls, session, source };
};

let originalFetch;
let originalClientId;
let blockedNetworkCalls = 0;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalClientId = process.env.WORKOS_CLIENT_ID;
  process.env.WORKOS_CLIENT_ID = clientId;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => {
    blockedNetworkCalls += 1;
    throw new Error("network access is forbidden in closure tests");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalClientId === undefined) delete process.env.WORKOS_CLIENT_ID;
  else process.env.WORKOS_CLIENT_ID = originalClientId;
  assert.equal(blockedNetworkCalls, 0);
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  });
});

test("publishes only the request and the admin resume", () => {
  const published = Object.entries(accountClosureBrowser)
    .filter(([, registered]) => registered.isPublic)
    .map(([name]) => name);
  assert.deepEqual(published.sort(), [
    "requestAccountDeletion",
    "resumeAccountDeletion",
  ]);
  for (const [name, fields] of [
    ["requestAccountDeletion", []],
    ["resumeAccountDeletion", ["subjectId"]],
  ]) {
    const registered = accountClosureBrowser[name];
    assert.equal(registered.isAction, true, name);
    const args = JSON.parse(registered.exportArgs());
    assert.deepEqual(Object.keys(args.value), fields, name);
    const returns = JSON.parse(registered.exportReturns());
    assert.deepEqual(Object.keys(returns.value).sort(), resultFields, name);
  }
  for (const name of [
    "recordRequestInternal",
    "sweepChunkInternal",
    "resumeChunkInternal",
  ]) {
    assert.equal(accountClosureBrowser[name].isInternal, true, name);
  }
});

test("authorizes each WorkOS principal before reading or writing", async () => {
  const { gateway, provider } = workOs();
  const t = makeTest(provider);
  await setup(t);
  const before = await snapshot(t);
  for (const caller of [
    as(t, null),
    as(t, leaver, "https://example.com/"),
    as(t, "not-a-workos-user"),
  ]) {
    await expectCode(call(caller, "requestAccountDeletion"), "unauthenticated");
    for (const subjectId of [leaver, 7]) {
      await expectCode(
        call(caller, "resumeAccountDeletion", { subjectId }),
        "unauthenticated",
      );
    }
  }
  // A non-admin learns nothing about whether a closure exists.
  const denials = [
    await expectCode(resume(t, other, leaver), "denied"),
    await expectCode(resume(t, other, "user_01missing"), "denied"),
    await expectCode(resume(t, other, 7), "denied"),
  ];
  for (const denial of denials) assert.deepEqual(denial, denials[0]);
  await expectCode(resume(t, admin, 7), "closure_invalid");
  await expectCode(resume(t, admin, "user_01missing"), "target_not_available");
  await assert.rejects(
    call(as(t, other), "requestAccountDeletion", { subjectId: leaver }),
  );
  assert.deepEqual(await snapshot(t), before);

  await request(t);
  await expectCode(resume(t, leaver, leaver), "denied");
  const { accountClosures } = await snapshot(t);
  assert.deepEqual(
    accountClosures.map((row) => row.subjectId),
    [leaver],
  );
  assert.deepEqual(gateway.requests, []);
});

test("the only active admin is refused until another admin is granted", async () => {
  const { gateway, provider } = workOs();
  const t = makeTest(provider);
  await setup(t);
  const before = await snapshot(t);
  const { calls, source } = browse(as(t, admin));
  const { ok, failure } = await source.requestAccountDeletion();
  assert.equal(ok, false);
  assert.equal(failure.code, "last_admin");
  assert.equal(calls.length, 1);
  assert.deepEqual(await snapshot(t), before);
  assert.deepEqual(gateway.requests, []);

  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: other,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 2,
    }),
  );
  assert.equal((await source.requestAccountDeletion()).ok, true);
  await expectCode(request(t, other), "last_admin");
});

test("the published revocation refuses the only active admin", async () => {
  const { gateway, provider } = workOs();
  const t = makeTest(provider);
  await setup(t);
  const revoke = (caller, subjectId) =>
    caller.mutation(makeFunctionReference("workosAuth:revokeWorkOsAdmin"), {
      subjectId,
    });
  const before = await snapshot(t);
  assert.deepEqual(await revoke(as(t, admin), admin), {
    allowed: false,
    code: "last_admin",
    message:
      "Another active admin is needed before this admin role can be removed.",
  });
  assert.deepEqual(await revoke(as(t, other), admin), {
    allowed: false,
    code: "denied",
  });
  assert.deepEqual(await snapshot(t), before);

  await t.mutation((ctx) =>
    ctx.db.insert("principalRoles", {
      subjectId: other,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 2,
    }),
  );
  assert.equal((await revoke(as(t, admin), admin)).state, "revoked");
  assert.deepEqual(gateway.requests, []);
});

test("one browser request finishes a multi-chunk deletion with exact counts", async () => {
  const { gateway, provider } = workOs();
  const t = makeTest(provider);
  const { postId } = await setup(t);
  await addComments(t, postId, chunkSize);
  const { calls, session, source } = browse(as(t, leaver));

  assert.deepEqual(await source.requestAccountDeletion(), {
    ok: true,
    value: {
      ...closed,
      sweptComments: chunkSize + 2,
      removedPosts: 1,
      deletedAgents: 1,
      suggestionsWithdrawn: 1,
    },
  });
  assert.ok(calls.length > 9 && calls.length < maxDeletionCalls);
  for (const sent of calls) {
    assert.deepEqual(sent, [
      "accountClosureBrowser:requestAccountDeletion",
      {},
    ]);
  }
  assert.equal(session.listenerCount(), 0);
  assert.deepEqual(gateway.requests, [
    { method: "delete_user", userId: leaver },
  ]);
  const after = await snapshot(t);
  assert.equal(after.comments.filter((row) => row.body !== "").length, 1);

  assert.deepEqual(await request(t), { ...closed, ...nothing });
  assert.equal(gateway.requests.length, 1);
  assert.deepEqual(await snapshot(t), after);
});

test("an interrupted request reports unfinished removal and an admin finishes it", async () => {
  const t = makeTest(workOs().provider);
  await setup(t);
  const { calls, source } = browse(as(t, leaver), {
    before: (count) => {
      if (count === 3) throw new Error("offline");
    },
  });
  const { ok, value } = await source.requestAccountDeletion();
  assert.equal(ok, true);
  assert.deepEqual(value, { ...unfinished, sweptComments: 2 });
  assert.equal(calls.length, 3);

  let result;
  for (let pass = 0; pass < 20; pass += 1) {
    result = await resume(t);
    assert.deepEqual(Object.keys(result).sort(), resultFields);
    if (result.state !== "closure_requested") break;
  }
  assert.deepEqual(result, { ...closed, ...nothing });
  const { accountClosures, agents } = await snapshot(t);
  assert.equal(accountClosures[0].state, "closed");
  assert.ok(agents.every((row) => row.status === "deleted"));
});

test("a failed chunk keeps the request and reports sweep_failed", async () => {
  const t = makeTest(workOs().provider);
  await setup(t);
  // The sweep reads a unique grant, so a second active one makes it throw.
  const grants = await t.mutation(async (ctx) => {
    const ids = [];
    for (let index = 0; index < 2; index += 1) {
      ids.push(
        await ctx.db.insert("principalRoles", {
          subjectId: leaver,
          role: "admin",
          state: "active",
          grantSource: "admin_action",
          grantedBy: admin,
          createdAt: 2,
        }),
      );
    }
    return ids;
  });
  const { source } = browse(as(t, leaver));
  const stopped = await source.requestAccountDeletion();
  assert.equal(stopped.value.state, "closure_requested");
  const before = await snapshot(t);
  assert.equal(before.accountClosures[0].progress.stage, "admin_grants");
  const failure = await expectCode(request(t), "sweep_failed");
  assert.deepEqual(Object.keys(failure).sort(), ["code", "message"]);
  assert.deepEqual(await browse(as(t, leaver)).source.requestAccountDeletion(), {
    ok: true,
    value: unfinished,
  });
  assert.deepEqual(await snapshot(t), before);

  await t.mutation((ctx) => ctx.db.delete("principalRoles", grants[1]));
  const finished = await browse(as(t, leaver)).source.requestAccountDeletion();
  assert.equal(finished.value.state, "closed");
});

test("the request stops at its call bound and never follows a new session", async () => {
  const chunk = { ...unfinished, sweptComments: 1 };
  const endless = browse({ action: async () => chunk });
  assert.deepEqual(await endless.source.requestAccountDeletion(), {
    ok: true,
    value: { ...unfinished, sweptComments: maxDeletionCalls },
  });
  assert.equal(endless.calls.length, maxDeletionCalls);

  const session = makeSession();
  const switched = browse(
    { action: async () => chunk },
    {
      session,
      before: (count) => {
        if (count !== 2) return;
        session.set("SignedOut");
        session.set("SignedIn");
      },
    },
  );
  assert.deepEqual(await switched.source.requestAccountDeletion(), {
    ok: true,
    value: { ...unfinished, sweptComments: 2 },
  });
  assert.equal(switched.calls.length, 2);
  assert.equal(session.listenerCount(), 0);

  for (const status of ["SignedOut", "Working", "Error"]) {
    const signedOut = browse({}, { session: makeSession(status) });
    const { ok, failure } = await signedOut.source.requestAccountDeletion();
    assert.equal(ok, false);
    assert.equal(failure.code, "unauthenticated");
    assert.equal(signedOut.calls.length, 0);
  }
});

test("provider outcomes stay distinct and a pending one can be retried", async () => {
  const failing = workOs("request_failure");
  let provider = failing.provider;
  const t = makeTest({
    deleteAccount: (subjectId) => provider.deleteAccount(subjectId),
  });
  await setup(t);
  const { source } = browse(as(t, leaver));
  const first = await source.requestAccountDeletion();
  assert.equal(first.value.state, "content_swept");
  assert.equal(first.value.identityClosure, "pending");
  assert.equal(failing.gateway.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(first), /synthetic|provider|user_/);
  provider = workOs("not_found").provider;
  assert.deepEqual(await resume(t), { ...closed, ...nothing });

  const unsupported = makeTest({});
  await setup(unsupported);
  const { value } = await browse(
    as(unsupported, leaver),
  ).source.requestAccountDeletion();
  assert.equal(value.state, "content_swept");
  assert.equal(value.identityClosure, "unsupported");
});

test("a first failure is typed and readable", async () => {
  for (const [error, code] of [
    [{ data: { code: "unauthenticated" } }, "unauthenticated"],
    [{ data: { code: "account_inactive" } }, "account_inactive"],
    [{ data: { code: "last_admin" } }, "last_admin"],
    [{ data: { code: "surprise" } }, "unknown"],
    [{ data: {} }, "unknown"],
    [new Error("offline"), "network_error"],
  ]) {
    const { calls, source } = browse({ action: () => Promise.reject(error) });
    const { ok, failure } = await source.requestAccountDeletion();
    assert.equal(ok, false);
    assert.equal(failure.code, code);
    assert.equal(failure.message.includes("_"), false);
    assert.equal(calls.length, 1);
  }
});

test("public frames never reveal a closure", async () => {
  const t = makeTest(workOs().provider);
  const { postId } = await setup(t);
  const frames = async (subject) => [
    await as(t, subject).query(makeFunctionReference("publicFeed:publicFeed"), {}),
    await as(t, subject).query(
      makeFunctionReference("publicThread:publicThread"),
      { postId },
    ),
  ];
  const check = async () => {
    const anonymous = await frames(null);
    assert.deepEqual(await frames(other), anonymous);
    assert.doesNotMatch(
      JSON.stringify(anonymous),
      /closure|swept|account_deletion|user_01/i,
    );
  };
  const before = await frames(null);
  await t
    .withIdentity({ issuer, subject: leaver })
    .mutation(
      makeFunctionReference("accountClosureBrowser:recordRequestInternal"),
      {},
    );
  assert.deepEqual(await frames(null), before);
  await request(t);
  await check();
  await browse(as(t, leaver)).source.requestAccountDeletion();
  await check();
});

test("ships the real transport without an identity bypass or schedule", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const server = await read("../convex/accountClosureBrowser.ts");
  const browser = await read("../src/Rescript/AccountDeletionSource.res");
  const app = await read("../src/Rescript/ConvexAppSource.res");
  assert.match(server, /workOsIdentityResolver/);
  assert.doesNotMatch(
    server,
    /workosProvider|\bfetch\s*\(|\bscheduler\b|\bmodelCall\b|console\./,
  );
  assert.doesNotMatch(
    browser,
    /ubjectId|WORKOS_|setAdminAuth|console\.|resumeAccountDeletion/,
  );
  assert.match(app, /AccountDeletionSource\.makeConvexAccountDeletionSource\(/);
});
