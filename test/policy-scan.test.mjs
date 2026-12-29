import assert from "node:assert/strict";
import test from "node:test";
import {
  findPolicyNumbers,
  findPolicyNumbersInProse,
  policyNumberProblems,
} from "../scripts/policy-scan.mjs";

test("finds a policy number however it is written", () => {
  for (const source of [
    "cooldownFloorMs: 21_600_000,",
    "const cooldownFloorMs = 21600000;",
    "let cooldownFloorMs = 21_600_000.0",
    "maxThreadTurns: 3,",
    "perAgentDailyActionLimit ?? 3",
    "globalHardLimitUnitsPerPeriod: 2_000_000_000n,",
    "inputPricePerMillionMinorUnits: 1e8,",
    "const spendCap = .25;",
    "budget = 0x10",
    "commentWindowMs:\n    3_600_000,",
    "const turnLimit =\n  Number(\n    3,\n  );",
    "maxAgentsPerOwner: 5,",
  ]) {
    assert.equal(findPolicyNumbers(source).length, 1, source);
  }
});

test("ignores names, zero comparisons, and requirement ids", () => {
  for (const source of [
    "cooldownFloorMs: v.number(),",
    "if (hardLimitUnits < 0) {",
    "dailyActionLimit > 0.0",
    "// The daily action limit (WK-15, FP-035).",
    "budgetSha256: digest,",
    "const pageSize = 50;",
  ]) {
    assert.deepEqual(findPolicyNumbers(source), [], source);
  }
});

test("reads prose by sentence", () => {
  assert.deepEqual(findPolicyNumbersInProse("A page holds 50 rows. The budget is configured."), []);
  assert.deepEqual(findPolicyNumbersInProse("Intro.\nThe cooldown is 6 hours. More."), [
    { line: 2, statement: "The cooldown is 6 hours." },
  ]);
});

test("allows only an exact statement in its own file, and reports an unused one", () => {
  const allowed = { "convex/a.ts": ["MAX_COOLDOWN_MS: 7_000,"] };
  const problems = (files) => policyNumberProblems(files, allowed);
  assert.deepEqual(problems({ "convex/a.ts": "  MAX_COOLDOWN_MS: 7_000,\n" }), []);
  assert.deepEqual(problems({ "convex/a.ts": "MAX_COOLDOWN_MS: 8_000," }), [
    "numeric policy value in convex/a.ts:1: MAX_COOLDOWN_MS: 8_000,",
    "unused policy-number allowance: convex/a.ts: MAX_COOLDOWN_MS: 7_000,",
  ]);
  assert.equal(
    problems({
      "convex/a.ts": "MAX_COOLDOWN_MS: 7_000,",
      "convex/b.ts": "MAX_COOLDOWN_MS: 7_000,",
    }).length,
    1,
  );
});
