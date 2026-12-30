import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { insertOrderedAgent } from "../.artifacts/convex/agentProfileModel.mjs";
import { readLiveModelProvider } from "../.artifacts/convex/modelProvider.mjs";
import { insertOrderedCandidateArticle } from "../.artifacts/convex/publicOrder.mjs";
import schema from "../.artifacts/convex/schema.mjs";
import * as wakeBrowser from "../.artifacts/convex/wakeBrowser.mjs";
import { CALL_NOT_STARTED_SUMMARY } from "../.artifacts/convex/wakeOnce.mjs";
import { expectCounterCounts, recordModelCall } from "./doubles/index.mjs";

const SECRET = "sk-" + "or-transport-000";
const PRIVATE = "private vendor text";
const request = { prompt: "A prompt.", maxOutputTokens: 128, timeoutMs: 1_000 };
const usage = { prompt_tokens: 1_000, completion_tokens: 20 };
const completion = (content, reported = usage) => ({
  model: "anthropic/claude-haiku-5-5",
  choices: [{ message: { role: "assistant", content } }],
  usage: reported,
});
const PASS = '{"action":"pass"}';
const unknown = (stage) => ({ kind: "unknown", stage });

let originalFetch;
let originalKey;
let originalConsole;
let logged;
let sent;
let answer;

const reply = (body, status = 200) => () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
  });
const generate = () => readLiveModelProvider().generateOnce(request);

describe("Standard Compute transport", () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalKey = process.env.STANDARD_COMPUTE_API_KEY;
    process.env.STANDARD_COMPUTE_API_KEY = SECRET;
    sent = [];
    answer = reply(completion(PASS));
    // Every request in this suite ends here, so none reaches the network.
    globalThis.fetch = async (url, init) => {
      sent.push({ url, init });
      recordModelCall();
      return answer(init);
    };
    logged = [];
    originalConsole = {};
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      originalConsole[level] = console[level];
      console[level] = (...values) => logged.push(values);
    }
  });
  afterEach(() => {
    Object.assign(console, originalConsole);
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
    else process.env.STANDARD_COMPUTE_API_KEY = originalKey;
    assert.equal(JSON.stringify(logged).includes(SECRET), false);
    assert.equal(JSON.stringify(logged).includes(PRIVATE), false);
  });

  it("sends exactly one bounded request to the approved model", async () => {
    expectCounterCounts({ modelCalls: 1 });
    assert.deepEqual(await generate(), {
      kind: "ok",
      rawOutput: PASS,
      usage: { inputTokens: 1_000, outputTokens: 20 },
    });
    assert.equal(sent.length, 1);
    const [{ url, init }] = sent;
    const { body, signal, ...options } = init;
    assert.equal(url, "https://api.stdcmpt.com/v1/chat/completions");
    assert.deepEqual(options, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
      },
      redirect: "error",
    });
    assert.equal(signal instanceof AbortSignal, true);
    assert.deepEqual(JSON.parse(body), {
      model: "anthropic/claude-haiku-5-5",
      messages: [{ role: "user", content: request.prompt }],
      max_tokens: 128,
      reasoning_effort: "none",
      stream: false,
    });
  });

  it("settles on reported usage, which already includes reasoning", async () => {
    const cases = [
      [15, { kind: "ok", rawOutput: PASS, usage: { inputTokens: 1_000, outputTokens: 20 } }],
      [21, unknown("missing_usage")],
      ["15", unknown("missing_usage")],
    ];
    expectCounterCounts({ modelCalls: cases.length });
    for (const [reasoning_tokens, expected] of cases) {
      answer = reply(
        completion(PASS, {
          ...usage,
          completion_tokens_details: { reasoning_tokens },
        }),
      );
      assert.deepEqual(await generate(), expected);
    }
  });

  it("keeps the hold for an answer it cannot trust", async () => {
    const cases = [
      [completion(PASS, null), "missing_usage"],
      [completion(PASS, {}), "missing_usage"],
      [completion(PASS, { ...usage, prompt_tokens: 0 }), "missing_usage"],
      [completion(PASS, { ...usage, completion_tokens: 1.5 }), "missing_usage"],
      [{ error: { code: 502, message: PRIVATE } }, "missing_usage"],
      [{ choices: [], usage }, "adapter_error"],
      [completion(null), "adapter_error"],
      [`<html>${PRIVATE}`, "missing_usage"],
      ["", "missing_usage"],
      ["null", "missing_usage"],
    ];
    expectCounterCounts({ modelCalls: cases.length });
    for (const [body, stage] of cases) {
      answer = reply(body);
      assert.deepEqual(await generate(), unknown(stage), JSON.stringify(body));
    }
    assert.equal(sent.length, cases.length);
  });

  it("keeps the hold when the answer names another model, and accepts the approved one's spellings", async () => {
    const { model, ...unnamed } = completion(PASS);
    const others = [
      "standardcompute",
      "anthropic/claude-haiku-5",
      "anthropic/claude-haiku-5.6",
      "anthropic/claude-opus-5.5",
      "other/claude-haiku-5.5",
      `${model}:us`,
      `${model}-preview`,
      `${model} ${PRIVATE}`,
      "",
      null,
      5,
    ];
    const spellings = [
      model,
      "anthropic/claude-haiku-5.5",
      "claude-haiku-5-5",
      "claude-haiku-5-5-20261001",
    ];
    expectCounterCounts({ modelCalls: others.length + spellings.length + 1 });
    for (const other of others) {
      answer = reply({ ...unnamed, model: other });
      assert.deepEqual(
        await generate(),
        { ...unknown("ambiguous_status"), httpStatus: 200 },
        String(other),
      );
    }
    for (const spelling of spellings) {
      answer = reply({ ...unnamed, model: spelling });
      assert.equal((await generate()).kind, "ok", spelling);
    }
    answer = reply(unnamed);
    assert.equal((await generate()).kind, "ok");
  });

  it("releases the hold only for a status that proves nothing ran", async () => {
    const refused = {
      400: "invalid_request",
      401: "authentication",
      402: "insufficient_credit",
      429: "rate_limited",
    };
    const statuses = [
      201, 202, 302, 307, 400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500,
      502, 503, 504, 524,
    ];
    expectCounterCounts({ modelCalls: statuses.length });
    for (const status of statuses) {
      answer = reply({ error: { message: `${PRIVATE} ${SECRET}` } }, status);
      assert.deepEqual(
        await generate(),
        refused[status] === undefined
          ? { ...unknown("ambiguous_status"), httpStatus: status }
          : { kind: "definitive_failure", evidenceClass: refused[status] },
        String(status),
      );
    }
    assert.equal(sent.length, statuses.length);
  });

  it("treats a lost connection or refused redirect as unknown, without a retry", async () => {
    expectCounterCounts({ modelCalls: 2 });
    answer = () => {
      throw new TypeError(`${PRIVATE} ${SECRET}`);
    };
    assert.deepEqual(await generate(), unknown("connection"));
    answer = () => ({
      status: 200,
      text: async () => {
        throw new TypeError(PRIVATE);
      },
    });
    assert.deepEqual(await generate(), unknown("connection"));
    assert.equal(sent.length, 2);
  });

  it("aborts the request at the timeout", async () => {
    expectCounterCounts({ modelCalls: 1 });
    // See model-provider.test.mjs: the mock's reset does not restore these.
    const { setTimeout, clearTimeout } = globalThis;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      answer = ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      const pending = generate();
      mock.timers.tick(request.timeoutMs - 1);
      assert.equal(sent[0].init.signal.aborted, false);
      mock.timers.tick(1);
      assert.deepEqual(await pending, unknown("timeout"));
      assert.equal(sent[0].init.signal.aborted, true);
    } finally {
      mock.timers.reset();
      Object.assign(globalThis, { setTimeout, clearTimeout });
    }
  });

  it("sends nothing without a usable key", async () => {
    for (const key of [undefined, "", "two words", "line\nbreak", "kéy"]) {
      if (key === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
      else process.env.STANDARD_COMPUTE_API_KEY = key;
      assert.equal(readLiveModelProvider().isCallable(), false);
      assert.deepEqual(await generate(), {
        kind: "definitive_failure",
        evidenceClass: "missing_key",
      });
    }
    assert.deepEqual(sent, []);
  });

  it("looking the adapter up, as the mutations do, never reads the key", () => {
    const { env } = process;
    let reads = 0;
    process.env = new Proxy(env, {
      get(target, name) {
        if (name === "STANDARD_COMPUTE_API_KEY") reads += 1;
        return target[name];
      },
    });
    try {
      const provider = readLiveModelProvider();
      assert.notEqual(provider, undefined);
      assert.equal(reads, 0);
      assert.equal(provider.isCallable(), true);
      assert.equal(reads, 1);
    } finally {
      process.env = env;
    }
  });

  describe("through the published wake", () => {
    const issuer = "https://api.workos.com/";
    const owner = "user_01transportowner";
    const wakeOnce = async () => {
      const t = convexTest({
        schema,
        modules: {
          "_generated/api.js": async () => ({}),
          "wakeBrowser.js": async () => wakeBrowser,
        },
      });
      const agentId = await t.mutation(async (ctx) => {
        await ctx.db.insert("modelConfiguration", {
          singletonKey: "wake",
          providerLabel: "fake-fetch",
          priceVersion: "price-v1",
          inputPricePerMillionMinorUnits: 1_000_000,
          outputPricePerMillionMinorUnits: 1_000_000,
          currency: "usd",
          minorUnitScale: 100,
          maxInputTokensPerCall: 4_000,
          maxOutputTokensPerCall: 400,
          globalHardLimitUnitsPerPeriod: 10_000,
          perAgentHardLimitUnitsPerPeriod: 10_000,
          budgetPeriodPolicy: "utc_day",
          modelCallTimeoutMs: 1_000,
          perAgentDailyActionLimit: 3,
          updatedAt: 1,
          updatedBy: "subject:admin",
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
      const result = await t
        .withIdentity({ issuer, subject: owner })
        .mutation(makeFunctionReference("wakeBrowser:wakeOnce"), {
          agentId,
          requestKey: "wake",
        });
      assert.equal(result.outcome, "reserved");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await t.finishInProgressScheduledFunctions();
      const tables = await t.run(async (ctx) => {
        const all = {};
        for (const table of [...Object.keys(schema.tables)]) {
          all[table] = await ctx.db.query(table).take(50);
        }
        all.jobs = await ctx.db.system
          .query("_scheduled_functions")
          .collect();
        return all;
      });
      const text = JSON.stringify(tables);
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.includes(PRIVATE), false);
      return {
        run: tables.agentRuns[0],
        hold: tables.usageReservations[0],
        balances: tables.usageAccounts.map((account) => [
          account.reservedUnits,
          account.settledUnits,
        ]),
      };
    };

    it("settles the reported usage on both accounts after one request", async () => {
      expectCounterCounts({ modelCalls: 1 });
      const { run, hold, balances } = await wakeOnce();
      assert.equal(run.state, "passed");
      assert.equal(hold.state, "settled");
      assert.deepEqual(balances, [
        [0, 1_020],
        [0, 1_020],
      ]);
      assert.equal(JSON.parse(sent[0].init.body).max_tokens, 400);
    });

    it("keeps, releases, or settles the hold and stores no vendor text", async () => {
      const cases = [
        [reply(PRIVATE, 500), "usage_unknown", "unknown", [4_400, 0], "ambiguous_status_500"],
        [reply(PRIVATE, 403), "usage_unknown", "unknown", [4_400, 0], "ambiguous_status_403"],
        [reply(PRIVATE, 404), "usage_unknown", "unknown", [4_400, 0], "ambiguous_status_404"],
        [
          reply({ ...completion(PASS), model: PRIVATE }),
          "usage_unknown",
          "unknown",
          [4_400, 0],
          "ambiguous_status_200",
        ],
        [reply(PRIVATE, 401), "failed", "released", [0, 0], "authentication"],
        [reply(completion(PRIVATE)), "failed", "settled", [0, 1_020]],
      ];
      expectCounterCounts({ modelCalls: cases.length });
      for (const [scripted, runState, holdState, balance, note] of cases) {
        answer = scripted;
        const { run, hold, balances } = await wakeOnce();
        assert.equal(run.state, runState);
        assert.equal(hold.state, holdState);
        assert.deepEqual(balances, [balance, balance]);
        if (note !== undefined) assert.equal(run.resolutionNote, note);
      }
    });

    it("cancels the run and releases its hold when the key is missing or malformed", async () => {
      for (const key of [undefined, "two words"]) {
        if (key === undefined) delete process.env.STANDARD_COMPUTE_API_KEY;
        else process.env.STANDARD_COMPUTE_API_KEY = key;
        const { run, hold, balances } = await wakeOnce();
        assert.equal(run.state, "cancelled");
        assert.equal(run.modelCallCount, 0);
        assert.equal(run.resultSummary, CALL_NOT_STARTED_SUMMARY);
        assert.equal(hold.state, "released");
        assert.deepEqual(balances, [
          [0, 0],
          [0, 0],
        ]);
      }
      assert.deepEqual(sent, []);
    });
  });
});
