import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { assertCounterCounts } from "./index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const guard = path.join(root, "test/doubles/counter-guard.mjs");
const fixture = path.join(root, "test/doubles/fixtures/counter-violation.fixture.mjs");

test("the aggregate guard rejects an isolated counter violation", () => {
  const result = spawnSync(
    process.execPath,
    ["--test", "--experimental-test-isolation=none", "--import", guard, fixture],
    { cwd: root, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  assert.match(`${result.stderr}\n${result.stdout}`, /counter invariant violated/);
});

test("the aggregate process has no leaked counters", () => {
  assertCounterCounts();
});
