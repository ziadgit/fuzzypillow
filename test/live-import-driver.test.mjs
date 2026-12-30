import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test, { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import * as importOperator from "../.artifacts/convex/importOperator.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import { prepareFixtureImport, runFixtureImport } from "../scripts/import-runner.mjs";
import { createDriver } from "../scripts/live-import-driver.mjs";
import { getCounters } from "./doubles/registry.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixturePath = "fixtures/approved-50-v1.json";
const bytes = await readFile(new URL(`../${fixturePath}`, import.meta.url));
const batchKey = "fixture-v1-fa85f9168be2";
const target = "quiet-otter-123";
const secret = "synthetic-key-material";
const key = `dev:${target}|${secret}`;
const productionKey = `prod:${target}|${secret}`;
const localTarget = "http://127.0.0.1:3210";
const localKey = `anonymous-agent|${secret}`;
const admin = "user_01recordedadmin";
const revokedAdmin = "user_01recordedrevoked";
const reader = "user_01recordedreader";
const options = ["--target", target, "--admin", admin];
const localOptions = ["--target", localTarget, "--admin", admin];
const modules = {
  "_generated/api.js": async () => ({}),
  "importOperator.js": async () => importOperator,
};
const functionNames = [
  "claimInternal",
  "resumeInternal",
  "readInternal",
  "chunkInternal",
  "completeInternal",
  "markFailedInternal",
];

const originalFetch = globalThis.fetch;
let networkCalls = 0;
beforeEach(() => {
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    throw new Error("network access is forbidden");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(networkCalls, 0);
  assert.deepEqual(getCounters(), { modelCalls: 0, sourceFetches: 0, meteredRequests: 0 });
});

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    for (const subjectId of [admin, revokedAdmin]) {
      await ctx.db.insert("principalRoles", {
        subjectId,
        role: "admin",
        state: subjectId === admin ? "active" : "revoked",
        grantSource: "admin_action",
        grantedBy: admin,
        ...(subjectId === admin ? {} : { revokedAt: 2, revokedBy: admin }),
        createdAt: 1,
      });
    }
  });
  return t;
};

/** A client with the official one's methods, over the real import functions. */
const fakeClient = (t, { afterCall = () => {} } = {}) => {
  const calls = [];
  let caller = t;
  const run = (type) => async (reference, args) => {
    const name = getFunctionName(reference);
    calls.push(name);
    const value = await caller[type](reference, args);
    afterCall(name, calls);
    return value;
  };
  return {
    calls,
    setAdminAuth(adminKey, identity) {
      calls.adminKey = adminKey;
      caller = t.withIdentity(identity);
    },
    query: run("query"),
    mutation: run("mutation"),
  };
};

const open = async (client, overrides = {}) => {
  const shown = [];
  const urls = [];
  const driver = await createDriver({
    options,
    key,
    show: (line) => shown.push(line),
    makeClient: (url) => {
      urls.push(url);
      return client;
    },
    readAuthorization: async () => null,
    productChanged: () => false,
    ...overrides,
  });
  return { driver, shown, urls };
};

const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(100));
const chunksIn = (calls) => calls.filter((name) => name.endsWith(":chunkInternal")).length;
const refusesWith = (operation, code) =>
  assert.rejects(operation, (error) => {
    assert.equal(error.code, code);
    assert.doesNotMatch(`${error.stack}${JSON.stringify(error)}`, new RegExp(secret));
    return true;
  });
const claimArgs = async () => {
  const { sourceManifest, records } = await prepareFixtureImport(bytes);
  return {
    records,
    claim: { batchKey, fixtureVersion: 1, totalRecords: records.length, sourceManifest },
  };
};

test("imports the approved revision once and repeats as a completed-batch no-op", async () => {
  const t = await setup();
  const client = fakeClient(t, {
    afterCall: (name, calls) => {
      if (calls.length === 1) assert.equal(shown.length, 1, "the target is shown first");
    },
  });
  const { driver, shown, urls } = await open(client);
  const first = await runFixtureImport({ bytes, driver });
  assert.equal(first.status, "completed");
  assert.equal(first.progress.counts.insertedRecords, 50);
  assert.equal(chunksIn(client.calls), 5);
  assert.deepEqual(urls, [`https://${target}.convex.cloud`]);
  assert.equal(client.calls.adminKey, key);
  assert.match(shown[0], new RegExp(`50 records \\(${batchKey}\\).*development.*${target}`));
  assert.doesNotMatch(JSON.stringify([shown, first]), new RegExp(secret));

  const stored = await rows(t, "candidateArticles");
  assert.equal(stored.length, 50);
  const again = await runFixtureImport({ bytes, driver });
  assert.deepEqual(again.progress, first.progress);
  assert.equal(chunksIn(client.calls), 5);
  assert.deepEqual(await rows(t, "candidateArticles"), stored);
  assert.equal((await rows(t, "importBatches")).length, 1);
});

test("resumes after a lost response without applying a row twice", async () => {
  const t = await setup();
  const client = fakeClient(t, {
    afterCall: (name, calls) => {
      if (name.endsWith(":chunkInternal") && chunksIn(calls) === 2) {
        throw new Error(`lost response for ${secret}`);
      }
    },
  });
  const { driver } = await open(client);
  const result = await runFixtureImport({ bytes, driver });
  assert.equal(result.status, "completed");
  assert.equal(result.progress.counts.insertedRecords, 50);
  assert.equal(result.progress.counts.rejectedRecords, 0);
  assert.equal(chunksIn(client.calls), 5);
});

test("covers read, claim, chunk, mark-failed, resume, and complete", async () => {
  const t = await setup();
  const { driver } = await open(fakeClient(t));
  const { claim, records } = await claimArgs();
  await refusesWith(() => driver.read({ batchKey }), "import_not_announced");
  await driver.announce({ batchKey, totalRecords: 50 });

  assert.equal(await driver.read({ batchKey }), null);
  await refusesWith(() => driver.resume(claim), "batch_not_found");
  const claimed = await driver.claim(claim);
  assert.equal(claimed.state, "running");
  assert.equal(Object.hasOwn(claimed, "batchId"), false);
  await refusesWith(() => driver.complete({ batchKey }), "batch_not_complete");

  const chunk = await driver.chunk({ batchKey, cursor: null, records: records.slice(0, 10) });
  assert.equal(chunk.progress.counts.processedRecords, 10);
  assert.deepEqual(chunk.rowOutcomes[0], { index: 0, outcome: "inserted" });
  await refusesWith(
    () => driver.chunk({ batchKey, cursor: null, records: records.slice(0, 10) }),
    "cursor_mismatch",
  );

  const failed = await driver.markFailed({
    batchKey,
    errorCode: "database",
    errorSummary: "Synthetic stop.",
  });
  assert.equal(failed.state, "failed");
  const resumed = await driver.resume(claim);
  assert.equal(resumed.state, "running");
  assert.deepEqual(resumed.counts, chunk.progress.counts);
  assert.equal((await runFixtureImport({ bytes, driver })).status, "completed");
  assert.equal((await driver.complete({ batchKey })).state, "completed");
});

test("keeps every import function from browsers and non-admins", async () => {
  assert.deepEqual(Object.keys(importOperator).sort(), [...functionNames].sort());
  for (const name of functionNames) {
    assert.equal(importOperator[name].isInternal, true, name);
    assert.notEqual(importOperator[name].isPublic, true, name);
  }

  const t = await setup();
  const { claim, records } = await claimArgs();
  const argsFor = {
    claimInternal: claim,
    resumeInternal: claim,
    readInternal: { batchKey },
    chunkInternal: { batchKey, cursor: null, records: records.slice(0, 1) },
    completeInternal: { batchKey },
    markFailedInternal: { batchKey, errorCode: "database", errorSummary: "Synthetic stop." },
  };
  const issuer = "https://api.workos.com/";
  for (const caller of [
    t,
    t.withIdentity({ issuer, subject: reader }),
    t.withIdentity({ issuer, subject: revokedAdmin }),
    t.withIdentity({ issuer: "https://convex.test", subject: admin }),
  ]) {
    for (const name of functionNames) {
      const type = name === "readInternal" ? "query" : "mutation";
      await assert.rejects(
        caller[type](makeFunctionReference(`importOperator:${name}`), argsFor[name]),
        (error) => error.data?.code === "denied",
        name,
      );
    }
  }
  const { driver } = await open(fakeClient(t), {
    options: ["--target", target, "--admin", reader],
  });
  await refusesWith(() => runFixtureImport({ bytes, driver }), "denied");
  assert.deepEqual(await rows(t, "importBatches"), []);
  assert.deepEqual(await rows(t, "candidateArticles"), []);
});

test("refuses a missing, malformed, or mismatched target before making a client", async () => {
  const makeClient = () => assert.fail("no client may be made");
  for (const [overrides, code] of [
    [{ options: ["--admin", admin] }, "target_missing"],
    [{ options: ["--target"] }, "target_missing"],
    [{ options: ["--target", "https://example.com", "--admin", admin] }, "target_invalid"],
    [{ options: ["--target", "other-otter-456", "--admin", admin] }, "target_mismatch"],
    [{ options: ["--target", target] }, "admin_invalid"],
    [{ options: [...options, "--force", "yes"] }, "invalid_option"],
    [{ options: [...options, "--target", target] }, "invalid_option"],
    [{ key: "" }, "deploy_key_missing"],
    [{ key: `${target}|${secret}` }, "deploy_key_unsupported"],
    [{ key: `preview:team:project|${secret}` }, "deploy_key_unsupported"],
  ]) {
    await refusesWith(() => open(null, { makeClient, ...overrides }), code);
  }
});

test("refuses production without a current authorization that names it", async () => {
  const record = {
    deployment: target,
    batchKey,
    releaseCommitSha: "a".repeat(40),
    authorizedAt: "2026-12-29",
  };
  for (const overrides of [
    {},
    { readAuthorization: async () => ({ ...record, deployment: "other-otter-456" }) },
    { readAuthorization: async () => ({ ...record, batchKey: "fixture-v1-000000000000" }) },
    { readAuthorization: async () => ({ ...record, releaseCommitSha: "HEAD" }) },
    { readAuthorization: async () => ({ ...record, authorizedAt: undefined }) },
    { readAuthorization: async () => record, productChanged: () => true },
  ]) {
    const { driver, shown, urls } = await open(null, { key: productionKey, ...overrides });
    await refusesWith(() => runFixtureImport({ bytes, driver }), "production_not_authorized");
    assert.deepEqual([shown, urls], [[], []]);
  }

  const t = await setup();
  const { driver, shown } = await open(fakeClient(t), {
    key: productionKey,
    readAuthorization: async () => record,
    productChanged: (commit) => commit !== record.releaseCommitSha,
  });
  assert.equal((await runFixtureImport({ bytes, driver })).status, "completed");
  assert.match(shown[0], /PRODUCTION/);
});

test("imports into the local backend once and repeats as a completed-batch no-op", async () => {
  const t = await setup();
  const client = fakeClient(t, {
    afterCall: (name, calls) => {
      if (calls.length === 1) assert.equal(shown.length, 1, "the target is shown first");
    },
  });
  const { driver, shown, urls } = await open(client, {
    options: localOptions,
    key: localKey,
    readAuthorization: () => assert.fail("a local import needs no production authorization"),
  });
  const first = await runFixtureImport({ bytes, driver });
  assert.equal(first.status, "completed");
  assert.equal(first.progress.counts.insertedRecords, 50);
  assert.deepEqual(urls, [localTarget]);
  assert.equal(client.calls.adminKey, localKey);
  assert.deepEqual(shown, [
    `Importing 50 records (${batchKey}) into the LOCAL backend at ${localTarget}`,
  ]);
  assert.doesNotMatch(JSON.stringify([shown, first]), new RegExp(secret));

  const again = await runFixtureImport({ bytes, driver });
  assert.deepEqual(again.progress, first.progress);
  assert.equal(chunksIn(client.calls), 5);
  assert.equal((await rows(t, "candidateArticles")).length, 50);
});

test("accepts only a literal loopback address as a local target", async () => {
  const makeClient = () => assert.fail("no client may be made");
  for (const port of [1, 3210, 65535]) {
    await open(null, {
      makeClient,
      key: localKey,
      options: ["--target", `http://127.0.0.1:${port}`, "--admin", admin],
    });
  }
  for (const address of [
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
    "http://127.0.0.1:3210/",
    "http://127.0.0.1:3210/path",
    "http://127.0.0.1:3210@example.com",
    "http://127.0.0.1:3210\n",
    "http://user@127.0.0.1:3210",
    "http://127.0.0.1.example.com:3210",
    "http://127.0.0.2:3210",
    "http://0.0.0.0:3210",
    "http://192.168.1.10:3210",
    "http://localhost:3210",
    "http://[::1]:3210",
    "https://127.0.0.1:3210",
    "http://example.com:3210",
    `https://${target}.convex.cloud`,
  ]) {
    await refusesWith(
      () => open(null, { makeClient, key: localKey, options: ["--target", address, "--admin", admin] }),
      "target_invalid",
    );
  }
});

test("never pairs a cloud key with a local target or a local key with a cloud one", async () => {
  const makeClient = () => assert.fail("no client may be made");
  for (const [overrides, code] of [
    [{ options: localOptions, key }, "target_mismatch"],
    [{ options: localOptions, key: productionKey }, "target_mismatch"],
    [{ options, key: localKey }, "target_mismatch"],
    [{ options: localOptions, key: "" }, "deploy_key_missing"],
    [{ options: localOptions, key: `${target}|${secret}` }, "deploy_key_unsupported"],
    [{ options: localOptions, key: `preview:team:project|${secret}` }, "deploy_key_unsupported"],
    [{ options: localOptions, key: "anonymous-agent|" }, "deploy_key_unsupported"],
  ]) {
    await refusesWith(() => open(null, { makeClient, ...overrides }), code);
  }
});

test("the official client sends the key only to the named deployment and hides its errors", async () => {
  const requests = [];
  const { driver } = await open(null, {
    makeClient: (url) =>
      new ConvexHttpClient(url, {
        logger: false,
        fetch: async (address, init) => {
          requests.push({ address, init });
          return new Response(`bad key ${secret}`, { status: 401 });
        },
      }),
  });
  await refusesWith(() => runFixtureImport({ bytes, driver }), "transport_failed");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].address, `https://${target}.convex.cloud/api/query`);
  assert.equal(JSON.parse(requests[0].init.body).path, "importOperator:readInternal");
  const [scheme, sent] = requests[0].init.headers.Authorization.split(" ");
  assert.equal(scheme, "Convex");
  assert.ok(sent.startsWith(`${key}:`));
  assert.deepEqual(JSON.parse(atob(sent.slice(key.length + 1))), {
    subject: admin,
    issuer: "https://api.workos.com/",
  });
});

test("the command line loads the driver and prints only the refusal code", () => {
  const run = (extra, deployKey) =>
    spawnSync(
      process.execPath,
      [
        "scripts/import-runner.mjs", "run", fixturePath,
        "--driver", "scripts/live-import-driver.mjs", ...extra,
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, CONVEX_DEPLOY_KEY: deployKey } },
    );
  // Every case is refused before a client exists, so nothing is contacted.
  for (const [extra, deployKey, code] of [
    [["--admin", admin], key, "target_missing"],
    [["--target", "other-otter-456", "--admin", admin], key, "target_mismatch"],
    [options, productionKey, "production_not_authorized"],
    [localOptions, key, "target_mismatch"],
    [localOptions, undefined, "deploy_key_missing"],
  ]) {
    const result = run(extra, deployKey);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stderr), { error: code });
    assert.equal(result.stdout, "");
  }
});
