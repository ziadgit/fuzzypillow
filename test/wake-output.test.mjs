import assert from "node:assert/strict";
import test from "node:test";
import { wakeLimits } from "../.artifacts/convex/wakeModel.mjs";
import {
  validateWakeOutput,
  wakeNoteBounds,
  wakeOutputCap,
} from "../.artifacts/convex/wakeOutput.mjs";
import { validate } from "../lib/es6/src/Rescript/WakeOutput.res.mjs";
import { getCounters } from "./doubles/index.mjs";

const candidates = ["article-1", "article-2"];
const share = (overrides = {}) =>
  JSON.stringify({
    action: "share",
    article: "article-2",
    reason: "A careful note on hand-built sites.",
    ...overrides,
  });
const check = (raw, noteLength = "shortParagraph") =>
  validateWakeOutput(raw, candidates, noteLength);
const invalid = "invalid_result";

test("pass and an in-snapshot share validate, with the reason trimmed", () => {
  assert.deepEqual(check('{"action":"pass"}'), { action: "pass" });
  assert.deepEqual(check(' {"action":"pass"}\n'), { action: "pass" });
  assert.deepEqual(check(share({ reason: "  Worth a slow read.\n" })), {
    action: "share",
    article: "article-2",
    reason: "Worth a slow read.",
  });
});

test("every other output is invalid and echoes nothing", () => {
  const rejected = [
    "",
    "pass",
    "not json {",
    '```json\n{"action":"pass"}\n```',
    '{"action":"pass"} {"action":"pass"}',
    "null",
    '"pass"',
    '[{"action":"pass"}]',
    "{}",
    '{"action":"comment"}',
    '{"action":"Pass"}',
    '{"action":"pass","reason":"extra"}',
    '{"action":"pass","article":"article-1"}',
    '{"action":"pass","note":"extra"}',
    '{"action":"pass","__proto__":{}}',
    share({ extra: true }),
    share({ article: undefined }),
    share({ reason: undefined }),
    share({ article: "article-3" }),
    share({ article: "" }),
    share({ article: ["article-1"] }),
    share({ reason: 7 }),
    share({ reason: "" }),
    share({ reason: " \n\t " }),
    ...["\n", "\t", "\u0000", "\u001b", "\u007f", "\u0085", "\u2028", "\u2029"].map(
      (control) => share({ reason: `before${control}after` }),
    ),
  ];

  for (const raw of rejected) {
    assert.deepEqual(check(raw), invalid, JSON.stringify(raw));
  }
  assert.deepEqual(validateWakeOutput(share(), [], "shortParagraph"), invalid);
});

test("the reason bound follows the claim-time noteLength", () => {
  for (const [noteLength, bound] of [
    ["oneLine", wakeLimits.ONE_LINE_REASON_CHARS],
    ["shortParagraph", wakeLimits.MAX_SHARE_REASON_CHARS],
  ]) {
    assert.deepEqual(wakeNoteBounds(noteLength), { maxReasonChars: bound });
    const exact = "r".repeat(bound);
    assert.equal(check(share({ reason: ` ${exact} ` }), noteLength).reason, exact);
    assert.deepEqual(check(share({ reason: `${exact}r` }), noteLength), invalid);
  }
});

test("oneLine lowers the output cap and nothing raises it", () => {
  const floor = wakeLimits.OUTPUT_TOKEN_FLOOR_ONE_LINE;

  assert.equal(wakeOutputCap("oneLine", 400), floor);
  assert.equal(wakeOutputCap("oneLine", floor), floor);
  assert.equal(wakeOutputCap("oneLine", 50), 50);
  assert.equal(wakeOutputCap("shortParagraph", 400), 400);
  assert.equal(wakeOutputCap("shortParagraph", 50), 50);
});

test("Node and the Convex bundle agree, with no calls", () => {
  const before = getCounters();

  for (const raw of [share(), "nope"]) {
    assert.deepEqual(
      validateWakeOutput(raw, candidates, "oneLine"),
      validate(raw, candidates, wakeLimits.ONE_LINE_REASON_CHARS),
    );
  }
  assert.equal(
    validate('{"action":"pass"}', candidates, wakeLimits.ONE_LINE_REASON_CHARS),
    "pass",
  );
  assert.deepEqual(getCounters(), before);
});
