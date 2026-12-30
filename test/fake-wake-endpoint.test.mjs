import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { build } from "esbuild";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import {
  createLocalFakeProviderEndpoint,
  expectCounterCounts,
  fakeWakeDemoPolicy,
  stageFakeWakeProject,
} from "./doubles/index.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const issuer = "https://api.workos.com/";
const admin = "user_01rehearsaladmin";
const owner = "user_01rehearsalowner";
const SECRET = "sk-" + "or-rehearsal-000";
const LOCAL = "http://127.0.0.1:3210";
// 100 x 1 + 5 x 2 demo units
const PASS_COST = 110;
const call = { prompt: "A prompt.", maxOutputTokens: 100, timeoutMs: 1_000 };

// Captured before any suite replaces it. Hooks at the top level of a file run for
// every suite in this process, so these stay inside `describe`.
const networkFetch = globalThis.fetch;

let endpoint;
let port;
let script;
let staged;
let modules;
let originalFetch;
let originalEnv;
let fetched;

const send = (options, body = JSON.stringify(call)) =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/generate-once",
        method: "POST",
        ...options,
        headers: { "content-type": "application/json", ...options.headers },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      },
    );
    request.on("error", reject);
    request.end(body);
  });

const as = (t, subject) => t.withIdentity({ issuer, subject });
const rows = (t, table) => t.run((ctx) => ctx.db.query(table).take(50));
const setup = async () => {
  const t = convexTest({
    schema,
    modules: {
      "_generated/api.js": async () => ({}),
      "wakeBrowser.js": async () => modules.wakeBrowser,
      "wakeAdminBrowser.js": async () => modules.wakeAdminBrowser,
    },
  });
  const agentId = await t.mutation(async (ctx) => {
    await ctx.db.insert("principalRoles", {
      subjectId: admin,
      role: "admin",
      state: "active",
      grantSource: "admin_action",
      grantedBy: admin,
      createdAt: 1,
    });
    await insertOrderedCandidateArticle(ctx, {
      articlePublicId: "article-1",
      canonicalUrl: "https://example.com/1",
      sourceUrl: "https://example.com/1",
      title: "Article 1",
      domain: "example.com",
      sourceName: "Example Notes",
      status: "active",
      approvedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    return insertOrderedAgent(ctx, {
      ownerSubjectId: owner,
      displayName: "Quiet Reader",
      findMe: "Find thoughtful small-web writing.",
      tasteControls: {
        schemaVersion: 1,
        topics: ["small-web"],
        avoidTopics: [],
        tone: "warm",
        shareAppetite: "sparse",
        noteLength: "shortParagraph",
      },
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    });
  });
  return { t, agentId };
};
const configure = (t) =>
  as(t, admin).mutation(
    makeFunctionReference("wakeAdminBrowser:configureModel"),
    fakeWakeDemoPolicy.values,
  );
const wake = (t, agentId, requestKey) =>
  as(t, owner).mutation(makeFunctionReference("wakeBrowser:wakeOnce"), {
    agentId,
    requestKey,
  });
/** The drive makes a real loopback request, so wait for its run to end. */
const drain = async (t) => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  await t.finishInProgressScheduledFunctions();
};

describe("D-END local fake-provider endpoint", () => {
  before(async () => {
    script = [];
    endpoint = createLocalFakeProviderEndpoint({ script });
    ({ port } = await endpoint.listen(0));
    const directory = await mkdtemp(path.join(root, ".artifacts/fake-wake-test-"));
    staged = { directory };
    staged = await stageFakeWakeProject({ directory, port });
    const names = ["wakeBrowser", "wakeAdminBrowser", "wakeScheduler", "fakeWakeProvider"];
    await build({
      entryPoints: names.map((name) => path.join(directory, `convex/${name}.ts`)),
      bundle: true,
      platform: "neutral",
      conditions: ["convex"],
      format: "esm",
      outdir: path.join(directory, "bundle"),
      outExtension: { ".js": ".mjs" },
      logLevel: "silent",
    });
    modules = Object.fromEntries(
      await Promise.all(
        names.map(async (name) => [
          name,
          await import(pathToFileURL(path.join(directory, `bundle/${name}.mjs`)).href),
        ]),
      ),
    );
  });
  after(async () => {
    await endpoint?.close();
    if (staged) await rm(staged.directory, { recursive: true, force: true });
  });
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    process.env.CONVEX_CLOUD_URL = LOCAL;
    process.env.STANDARD_COMPUTE_API_KEY = SECRET;
    fetched = [];
    globalThis.fetch = (url, init) => {
      fetched.push({ url: String(url), init });
      return networkFetch(url, init);
    };
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const name of ["CONVEX_CLOUD_URL", "STANDARD_COMPUTE_API_KEY"]) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  it("the endpoint listens on loopback only and refuses anything but one plain call", async () => {
    const other = createLocalFakeProviderEndpoint();
    assert.equal((await other.listen(0)).address, "127.0.0.1");
    await other.close();

    const calls = endpoint.requests.length;
    for (const [status, options, body] of [
      [403, { headers: { host: "rebound.example.com" } }],
      [403, { headers: { origin: "http://localhost:5173" } }],
      [404, { path: "/" }],
      [405, { method: "GET" }, ""],
      [415, { headers: { "content-type": "text/plain" } }],
      [400, { headers: { authorization: `Bearer ${SECRET}` } }],
      [400, { headers: { cookie: "session=1" } }],
      [400, { headers: { "x-api-key": SECRET } }],
      [400, {}, "not json"],
      [400, {}, "null"],
      [400, {}, JSON.stringify({ ...call, apiKey: SECRET })],
      [400, {}, JSON.stringify({ ...call, prompt: "" })],
      [400, {}, JSON.stringify({ ...call, maxOutputTokens: 0 })],
    ]) {
      assert.equal(await send(options, body), status, JSON.stringify([options, body]));
    }
    assert.equal(endpoint.requests.length, calls);
  });

  it("the staged adapter keeps the provider contract for every termination", async () => {
    const provider = modules.fakeWakeProvider.readLiveModelProvider();
    const usage = { inputTokens: 7, outputTokens: 3 };
    const first = endpoint.requests.length;
    const cases = [
      [
        { kind: "completed", rawOutput: "text", usage },
        { kind: "ok", rawOutput: "text", usage },
      ],
      [
        { kind: "completed", rawOutput: "text" },
        { kind: "unknown", stage: "missing_usage" },
      ],
      [
        { kind: "rejected_before_execution", evidenceClass: "refused" },
        { kind: "definitive_failure", evidenceClass: "refused" },
      ],
      [{ kind: "ambiguous_status" }, { kind: "unknown", stage: "ambiguous_status" }],
      [{ kind: "surprise" }, { kind: "unknown", stage: "ambiguous_status" }],
    ];
    for (const [index, [termination]] of cases.entries()) {
      script[first + index] = termination;
    }
    for (const [, outcome] of cases) {
      assert.deepEqual(await provider.generateOnce(call), outcome);
    }
    expectCounterCounts({ modelCalls: cases.length });
    assert.deepEqual(endpoint.requests.at(-1), { outputCap: 100, timeoutMs: 1_000 });
    assert.equal(JSON.stringify(endpoint.requests).includes(call.prompt), false);

    globalThis.fetch = async () => {
      throw new TypeError("connection refused");
    };
    assert.deepEqual(await provider.generateOnce(call), {
      kind: "unknown",
      stage: "connection",
    });
  });

  it("D12 and D13 pass through the published wake with settled holds and no posts", async () => {
    const { t, agentId } = await setup();
    // Nothing applies until an admin saves the injected values.
    assert.equal((await wake(t, agentId, "early")).reason, "configuration_missing");
    await configure(t);

    for (const [index, requestKey] of ["d12", "d13"].entries()) {
      assert.equal((await wake(t, agentId, requestKey)).outcome, "reserved");
      await drain(t);
      const runs = await rows(t, "agentRuns");
      assert.equal(runs.length, index + 1);
      assert.ok(runs.every((run) => run.state === "passed" && run.modelCallCount === 1));
      const reservations = await rows(t, "usageReservations");
      assert.deepEqual(
        reservations.map(({ state, actualUnits }) => [state, actualUnits]),
        Array(index + 1).fill(["settled", PASS_COST]),
      );
      assert.ok(reservations.every((hold) => hold.actualUnits <= hold.reservedUnits));
      for (const account of await rows(t, "usageAccounts")) {
        assert.equal(account.reservedUnits, 0);
        assert.equal(account.settledUnits, PASS_COST * (index + 1));
        assert.ok(account.settledUnits <= account.hardLimitUnits);
      }
      assert.deepEqual(await rows(t, "posts"), []);
      assert.deepEqual(await rows(t, "comments"), []);
    }
    expectCounterCounts({ modelCalls: 2 });

    assert.equal(fetched.length, 2);
    for (const { url, init } of fetched) {
      assert.equal(url, `http://127.0.0.1:${port}/generate-once`);
      assert.deepEqual(Object.keys(init.headers), ["content-type"]);
      assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), [
        "maxOutputTokens",
        "prompt",
        "timeoutMs",
      ]);
      assert.equal(init.body.includes(SECRET), false);
      assert.doesNotMatch(init.body, /hardLimit|PricePer|LOCAL FAKE/);
    }
  });

  it("a staged copy on a hosted or unidentified deployment refuses every wake", async () => {
    const { t, agentId } = await setup();
    await configure(t);
    for (const url of [
      undefined,
      "",
      "https://happy-otter-123.convex.cloud",
      "http://127.0.0.1.example.com",
      "http://localhost@example.com",
    ]) {
      if (url === undefined) delete process.env.CONVEX_CLOUD_URL;
      else process.env.CONVEX_CLOUD_URL = url;
      assert.equal(modules.fakeWakeProvider.readLiveModelProvider(), undefined);
      assert.equal((await wake(t, agentId, "hosted")).reason, "configuration_missing");
    }
    assert.deepEqual(await rows(t, "agentRuns"), []);
    assert.deepEqual(fetched, []);
  });

  it("only the staged copy reaches the endpoint, and it type-checks", async () => {
    assert.deepEqual(staged.rewired, ["wakeBrowser.ts", "wakeScheduler.ts"]);
    const checked = spawnSync(
      path.join(root, "node_modules/.bin/tsc"),
      ["--noEmit", "-p", path.join(staged.directory, "convex/tsconfig.json")],
      { encoding: "utf8" },
    );
    assert.equal(checked.status, 0, checked.stdout);

    for (const directory of ["convex", "src", "src/Rescript", ".artifacts/convex"]) {
      for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const text = await readFile(path.join(root, directory, entry.name), "utf8");
        assert.doesNotMatch(text, /fake-?wake/i, `${directory}/${entry.name}`);
      }
    }
    for (const directory of [root, path.join(root, ".artifacts/convex/fake-wake"), path.join(root, "../elsewhere")]) {
      await assert.rejects(stageFakeWakeProject({ directory }), /under \.artifacts/);
    }
  });

  it("the demo values are injected and are not the approved configuration", async () => {
    assert.equal(fakeWakeDemoPolicy.source, "injected_test_fixture");
    const approved = JSON.parse(
      await readFile(path.join(root, "fixtures/approved-model-configuration-v1.json"), "utf8"),
    );
    const { values } = fakeWakeDemoPolicy;
    for (const name of [
      "providerLabel",
      "currency",
      "inputPricePerMillionMinorUnits",
      "outputPricePerMillionMinorUnits",
      "globalHardLimitUnitsPerPeriod",
      "perAgentHardLimitUnitsPerPeriod",
      "perAgentDailyActionLimit",
    ]) {
      assert.notEqual(values[name], approved[name], name);
    }
    assert.equal("pacing" in values, false);
  });
});
