import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";
import { convexTest } from "convex-test";
import {
  closeProviderAccount,
  readProviderClosure,
  recordProviderClosure,
  requestAccountClosure,
  sweepAccountClosure,
} from "../.artifacts/convex/accountClosure.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as workosAuth from "../.artifacts/convex/workosAuth.mjs";
import {
  createWorkOsAccountCloser,
  readWorkOsConfig,
} from "../.artifacts/convex/workosProvider.mjs";
import { createFakeWorkOsGateway, getCounters } from "./doubles/index.mjs";

const modules = { "_generated/api.js": async () => ({}) };
const makeTest = () => convexTest({ schema, modules });
const subjectId = "user_01leaver";
const now = 1_000;
const secret = "PRIVATE-provider-credential";
const pending = { state: "content_swept", identityClosure: "pending" };
const closed = { state: "closed", identityClosure: "completed" };
const unsupported = { state: "content_swept", identityClosure: "unsupported" };

const request = (t, subject = subjectId) =>
  t.mutation(async (ctx) => {
    await requestAccountClosure(
      ctx,
      async () => ({ subjectId: subject, accountState: "active" }),
      1,
    );
    const rows = await ctx.db.query("accountClosures").take(10);
    return rows.find((row) => row.subjectId === subject)._id;
  });
const sweepAll = async (t, subject = subjectId) => {
  for (let pass = 0; pass < 20; pass += 1) {
    const { state } = await t.mutation((ctx) =>
      sweepAccountClosure(ctx, subject, 2),
    );
    if (state === "content_swept") return;
  }
  assert.fail("the sweep did not complete");
};
const swept = async (t, subject) => {
  const closureId = await request(t, subject);
  await sweepAll(t, subject);
  return closureId;
};
const snapshot = async (t) => {
  const result = {};
  for (const table of Object.keys(schema.tables)) {
    result[table] = await t.run((ctx) => ctx.db.query(table).take(100));
  }
  return result;
};
const closureRow = (t, closureId) =>
  t.run((ctx) => ctx.db.get("accountClosures", closureId));
const store = (t, closureId, subject = subjectId, timestamp = now) => ({
  read: () => t.run((ctx) => readProviderClosure(ctx, closureId, subject)),
  record: (outcome) =>
    t.mutation((ctx) =>
      recordProviderClosure(ctx, closureId, subject, outcome, timestamp),
    ),
});
const workOs = (failureMode = "none") => {
  const gateway = createFakeWorkOsGateway({ subjectId, failureMode });
  return { gateway, provider: createWorkOsAccountCloser(() => gateway) };
};
const deletion = [{ method: "delete_user", userId: subjectId }];

afterEach(() =>
  assert.deepEqual(getCounters(), {
    modelCalls: 0,
    sourceFetches: 0,
    meteredRequests: 0,
  }),
);

test("a deleted or already missing account closes, and a repeat calls nothing", async () => {
  for (const mode of ["none", "not_found"]) {
    const t = makeTest();
    const closureId = await swept(t);
    const before = await snapshot(t);
    const { gateway, provider } = workOs(mode);
    const run = () =>
      closeProviderAccount(store(t, closureId), provider, subjectId);

    assert.deepEqual(await run(), closed);
    const after = await snapshot(t);
    assert.deepEqual(after, {
      ...before,
      accountClosures: [
        { ...before.accountClosures[0], ...closed, updatedAt: now },
      ],
    });
    assert.deepEqual(await run(), closed);
    assert.deepEqual(gateway.requests, deletion);
    assert.deepEqual(await snapshot(t), after);
  }
});

test("a failure stays pending with a bounded code and can be retried", async () => {
  const leaky = () => {
    throw new Error(secret);
  };
  for (const [provider, lastErrorCode] of [
    [workOs("request_failure").provider, "provider_closure_failed"],
    [{ deleteAccount: async () => leaky() }, "provider_closure_failed"],
    [createWorkOsAccountCloser(leaky), "provider_closure_failed"],
    [
      createWorkOsAccountCloser(() => readWorkOsConfig({})),
      "provider_unconfigured",
    ],
  ]) {
    const t = makeTest();
    const closureId = await swept(t);
    const before = await closureRow(t, closureId);
    const result = await closeProviderAccount(
      store(t, closureId),
      provider,
      subjectId,
    );
    assert.deepEqual(result, pending);
    const failed = await closureRow(t, closureId);
    assert.deepEqual(failed, { ...before, lastErrorCode, updatedAt: now });
    assert.doesNotMatch(
      JSON.stringify([result, failed]),
      /PRIVATE|synthetic|WorkOS/,
    );

    assert.deepEqual(
      await closeProviderAccount(
        store(t, closureId, subjectId, now + 1),
        workOs().provider,
        subjectId,
      ),
      closed,
    );
    assert.deepEqual(await closureRow(t, closureId), {
      ...before,
      ...closed,
      updatedAt: now + 1,
    });
  }
});

test("a provider without account deletion is recorded as unsupported", async () => {
  const t = makeTest();
  const closureId = await swept(t);
  await store(t, closureId).record("failed");
  assert.deepEqual(
    await closeProviderAccount(store(t, closureId), {}, subjectId),
    unsupported,
  );
  const row = await closureRow(t, closureId);
  assert.equal(row.state, "content_swept");
  assert.equal("lastErrorCode" in row, false);

  const { gateway, provider } = workOs();
  assert.deepEqual(
    await closeProviderAccount(store(t, closureId), provider, subjectId),
    unsupported,
  );
  assert.deepEqual(gateway.requests, []);
});

test("nothing reaches the provider before the sweep completes", async () => {
  const t = makeTest();
  const closureId = await request(t);
  const { gateway, provider } = workOs();
  const open = { state: "closure_requested", identityClosure: "pending" };
  const run = () =>
    closeProviderAccount(store(t, closureId), provider, subjectId);
  for (let pass = 0; pass < 20; pass += 1) {
    const before = await snapshot(t);
    assert.deepEqual(await run(), open);
    assert.deepEqual(await store(t, closureId).record("completed"), open);
    assert.deepEqual(await snapshot(t), before);
    assert.deepEqual(gateway.requests, []);
    const { state } = await t.mutation((ctx) =>
      sweepAccountClosure(ctx, subjectId, 2),
    );
    if (state === "content_swept") break;
  }
  assert.deepEqual(await run(), closed);
  assert.deepEqual(gateway.requests, deletion);
});

test("a lost record is settled by the next attempt", async () => {
  const t = makeTest();
  const closureId = await swept(t);
  const lost = {
    ...store(t, closureId),
    record: async () => {
      throw new Error("injected failure");
    },
  };
  await assert.rejects(
    closeProviderAccount(lost, workOs().provider, subjectId),
    /injected failure/,
  );
  assert.deepEqual(await store(t, closureId).read(), pending);
  assert.deepEqual(
    await closeProviderAccount(
      store(t, closureId),
      workOs("not_found").provider,
      subjectId,
    ),
    closed,
  );
});

test("a late outcome never changes a settled closure", async () => {
  for (const [first, settled] of [
    ["completed", closed],
    ["unsupported", unsupported],
  ]) {
    const t = makeTest();
    const closureId = await swept(t);
    assert.deepEqual(await store(t, closureId).record(first), settled);
    const before = await snapshot(t);
    for (const late of ["failed", "unconfigured", "unsupported", "completed"]) {
      assert.deepEqual(
        await store(t, closureId, subjectId, now + 1).record(late),
        settled,
      );
    }
    assert.deepEqual(await snapshot(t), before);
  }
});

test("a closure and subject that do not match reach neither provider nor row", async () => {
  const t = makeTest();
  const closureId = await swept(t);
  const before = await snapshot(t);
  const { gateway, provider } = workOs();
  const mismatched = store(t, closureId, "user_01other");
  assert.equal(
    await closeProviderAccount(mismatched, provider, "user_01other"),
    null,
  );
  await assert.rejects(mismatched.record("completed"), (error) => {
    assert.equal(error.data.code, "target_not_available");
    return true;
  });
  assert.deepEqual(gateway.requests, []);
  assert.deepEqual(await snapshot(t), before);
});

test("a subject WorkOS did not issue fails without connecting", async () => {
  let connections = 0;
  const provider = createWorkOsAccountCloser(() => {
    connections += 1;
    return createFakeWorkOsGateway({ subjectId });
  });
  assert.equal(await provider.deleteAccount("subject:other"), "failed");
  assert.equal(connections, 0);
});

test("the internal action records an unconfigured provider without a live call", async () => {
  const t = makeTest();
  const closureId = await swept(t);
  const previous = process.env.WORKOS_API_KEY;
  delete process.env.WORKOS_API_KEY;
  try {
    const result = await workosAuth.deleteWorkOsAccountForClosure._handler(
      {
        runQuery: (_reference, args) =>
          t.run((ctx) => workosAuth.workOsClosureTarget._handler(ctx, args)),
        runMutation: (_reference, args) =>
          t.mutation((ctx) =>
            workosAuth.recordWorkOsClosureInternal._handler(ctx, args),
          ),
      },
      { closureId, subjectId },
    );
    assert.deepEqual(result, pending);
  } finally {
    if (previous !== undefined) process.env.WORKOS_API_KEY = previous;
  }
  assert.equal(
    (await closureRow(t, closureId)).lastErrorCode,
    "provider_unconfigured",
  );
});

test("the closure path logs nothing", async () => {
  for (const file of ["accountClosure", "workosAuth", "workosProvider"]) {
    const source = await readFile(
      new URL(`../convex/${file}.ts`, import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(source, /console\./, file);
  }
});
