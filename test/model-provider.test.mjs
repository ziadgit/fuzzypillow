import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { createModelProvider } from "../.artifacts/convex/modelProvider.mjs";
import {
  callCostUnits,
  periodKey,
  snapshotModelPrice,
  tokenCostUnits,
} from "../.artifacts/convex/wakeCost.mjs";
import {
  createScriptedModelProvider,
  expectCounterCounts,
  getCounters,
  recordModelCall,
} from "./doubles/index.mjs";

const request = Object.freeze({
  prompt: "synthetic",
  maxOutputTokens: 32,
  timeoutMs: 1_000,
});
const usage = Object.freeze({ inputTokens: 4, outputTokens: 1 });

const transportReturning = (termination) => {
  const seen = [];
  const transport = async (received, signal) => {
    recordModelCall();
    seen.push({ received, signal });
    return termination;
  };
  return { seen, provider: createModelProvider(transport) };
};

describe("WK-05 adapter taxonomy", () => {
  const cases = [
    [
      "success",
      { kind: "completed", rawOutput: "pass", usage },
      { kind: "ok", rawOutput: "pass", usage },
    ],
    [
      "rejection before execution",
      { kind: "rejected_before_execution", evidenceClass: "authentication" },
      { kind: "definitive_failure", evidenceClass: "authentication" },
    ],
    [
      "free-text evidence",
      { kind: "rejected_before_execution", evidenceClass: "Bad key: abc" },
      { kind: "unknown", stage: "adapter_error" },
    ],
    [
      "connection loss",
      { kind: "connection_lost" },
      { kind: "unknown", stage: "connection" },
    ],
    [
      "ambiguous status",
      { kind: "ambiguous_status" },
      { kind: "unknown", stage: "ambiguous_status" },
    ],
    [
      "ambiguous status with its code",
      { kind: "ambiguous_status", httpStatus: 403 },
      { kind: "unknown", stage: "ambiguous_status", httpStatus: 403 },
    ],
    [
      "ambiguous status with a malformed code",
      { kind: "ambiguous_status", httpStatus: "403 secret" },
      { kind: "unknown", stage: "ambiguous_status" },
    ],
    [
      "unrecognised termination",
      { kind: "other" },
      { kind: "unknown", stage: "ambiguous_status" },
    ],
    [
      "no termination",
      undefined,
      { kind: "unknown", stage: "ambiguous_status" },
    ],
    [
      "output that is not text",
      { kind: "completed", rawOutput: null, usage },
      { kind: "unknown", stage: "adapter_error" },
    ],
    ...[
      undefined,
      null,
      {},
      { inputTokens: 4 },
      { inputTokens: -1, outputTokens: 1 },
      { inputTokens: 4, outputTokens: 0.5 },
      { inputTokens: "4", outputTokens: 1 },
    ].map((untrusted) => [
      `untrustworthy usage ${JSON.stringify(untrusted)}`,
      { kind: "completed", rawOutput: "pass", usage: untrusted },
      { kind: "unknown", stage: "missing_usage" },
    ]),
  ];

  for (const [name, termination, expected] of cases) {
    it(`classifies ${name} after exactly one attempt`, async () => {
      expectCounterCounts({ modelCalls: 1 });
      const { seen, provider } = transportReturning(termination);
      assert.deepEqual(await provider.generateOnce(request), expected);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0].received, request);
    });
  }

  it("does not retry or repeat the error when the transport throws", async () => {
    let attempts = 0;
    for (const transport of [
      () => {
        attempts += 1;
        throw new Error("private provider detail");
      },
      async () => {
        attempts += 1;
        throw new Error("private provider detail");
      },
    ]) {
      assert.deepEqual(
        await createModelProvider(transport).generateOnce(request),
        { kind: "unknown", stage: "adapter_error" },
      );
    }
    assert.equal(attempts, 2);
  });

  it("returns unknown at the timeout, aborts, and ignores a late answer", async () => {
    // The mock's reset does not undo its write through the accessors convex-test
    // installs, which would stop scheduled functions in every later test file.
    const { setTimeout, clearTimeout } = globalThis;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let signal;
      let answer;
      const provider = createModelProvider((_, received) => {
        signal = received;
        return new Promise((resolve) => {
          answer = resolve;
        });
      });
      const pending = provider.generateOnce(request);
      mock.timers.tick(request.timeoutMs - 1);
      assert.equal(signal.aborted, false);
      mock.timers.tick(1);
      assert.deepEqual(await pending, { kind: "unknown", stage: "timeout" });
      assert.equal(signal.aborted, true);
      answer({ kind: "completed", rawOutput: "late", usage });
    } finally {
      mock.timers.reset();
      Object.assign(globalThis, { setTimeout, clearTimeout });
    }
  });

  it("makes no attempt for a request outside its bounds", async () => {
    const { seen, provider } = transportReturning({ kind: "connection_lost" });
    for (const invalid of [
      { prompt: "" },
      { maxOutputTokens: 0 },
      { maxOutputTokens: 1.5 },
      { timeoutMs: 999 },
      { timeoutMs: 120_001 },
    ]) {
      assert.deepEqual(
        await provider.generateOnce({ ...request, ...invalid }),
        { kind: "definitive_failure", evidenceClass: "invalid_request" },
      );
    }
    assert.equal(seen.length, 0);
    assert.equal(getCounters().modelCalls, 0);
  });

  it("matches the scripted fake behind the same port", async () => {
    expectCounterCounts({ modelCalls: 2 });
    const expected = { kind: "ok", rawOutput: "pass", usage };
    const fake = createScriptedModelProvider({ script: [expected] });
    const { provider } = transportReturning({
      kind: "completed",
      rawOutput: "pass",
      usage,
    });
    assert.deepEqual(
      await fake.generateOnce(request),
      await provider.generateOnce(request),
    );
  });
});

describe("WK-06 ledger arithmetic", () => {
  it("rounds each token cost up to a whole unit", () => {
    for (const [tokens, price, units] of [
      [0, 1_000, 0],
      [1, 1, 1],
      [999_999, 1, 1],
      [1_000_000, 1, 1],
      [1_000_001, 1, 2],
      [300_000, 1_000, 300],
      [1_000, 1_000, 1],
      [1_000_000, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
      // A float product would lose the remainder and round down here.
      [1_000_001, 9_000_000_000, 9_000_009_000],
      [3, 3_333_333_333_333_334, 10_000_000_001],
    ]) {
      assert.equal(tokenCostUnits(tokens, price), units, `${tokens} @ ${price}`);
    }
  });

  it("adds the separately rounded input and output costs", () => {
    const prices = {
      inputPricePerMillionMinorUnits: 1_000,
      outputPricePerMillionMinorUnits: 1_000,
    };
    assert.equal(
      callCostUnits({ inputTokens: 300_000, outputTokens: 1_000 }, prices),
      301,
    );
    assert.equal(callCostUnits({ inputTokens: 1, outputTokens: 1 }, prices), 2);
  });

  it("rejects negative, fractional, free, and unsafe values", () => {
    for (const [tokens, price] of [
      [-1, 1],
      [0.5, 1],
      [1, 0],
      [1, -1],
      [1, 0.5],
      [Number.MAX_SAFE_INTEGER + 1, 1],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ]) {
      assert.throws(
        () => tokenCostUnits(tokens, price),
        { code: "invalid_wake_model_field" },
        `${tokens} @ ${price}`,
      );
    }
  });

  it("keeps the reserved price snapshot when configuration changes", () => {
    const configuration = {
      priceVersion: "fixture-v1",
      inputPricePerMillionMinorUnits: 2_000_000,
      outputPricePerMillionMinorUnits: 3_000_000,
      modelCallTimeoutMs: 1_000,
    };
    const snapshot = snapshotModelPrice(configuration);
    const caps = { inputTokens: 10, outputTokens: 5 };
    const worstCase = callCostUnits(caps, snapshot);
    configuration.priceVersion = "fixture-v2";
    configuration.inputPricePerMillionMinorUnits = 9_000_000;

    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(snapshot.providerPriceVersion, "fixture-v1");
    assert.equal(worstCase, 35);
    assert.equal(callCostUnits(caps, snapshot), worstCase);
    assert.equal(callCostUnits(caps, snapshotModelPrice(configuration)), 105);
  });
});

describe("WK-13 period keys", () => {
  it("follows the UTC calendar across day, month, and year boundaries", () => {
    for (const [instant, day, month] of [
      ["2026-12-31T23:59:59.999Z", "2026-12-31", "2026-12"],
      ["2027-01-01T00:00:00.000Z", "2027-01-01", "2027-01"],
      ["2028-02-29T12:00:00.000Z", "2028-02-29", "2028-02"],
      ["2026-12-28T23:30:00.000-02:00", "2026-12-29", "2026-12"],
    ]) {
      assert.equal(periodKey("utc_day", Date.parse(instant)), day);
      assert.equal(periodKey("utc_month", Date.parse(instant)), month);
    }
  });

  it("yields no key for an unresolved policy or an unusable clock", () => {
    for (const policy of [undefined, "", "utc_week", "UTC_DAY"]) {
      assert.equal(periodKey(policy, 0), undefined);
    }
    for (const now of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e16]) {
      assert.equal(periodKey("utc_day", now), undefined);
    }
  });
});
