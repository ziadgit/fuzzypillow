// The compact test reporter must keep the two things a build agent needs:
// a failing suite still fails, and a failure still says what broke.
//
// This runs outside `node --test`, because node refuses to start a test run
// from inside one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const reporter = path.join(root, "scripts", "test-reporter.mjs");

const runSuite = (body) => {
  const directory = mkdtempSync(path.join(tmpdir(), "fuzzypillow-reporter-"));
  const file = path.join(directory, "suite.test.mjs");
  writeFileSync(file, body);
  const result = spawnSync(
    process.execPath,
    ["--test", `--test-reporter=${reporter}`, file],
    { cwd: directory, encoding: "utf8" },
  );
  rmSync(directory, { recursive: true, force: true });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

const cases = [
  {
    name: "a passing suite prints totals and no per-test lines",
    body: `import test from "node:test";
import assert from "node:assert/strict";
test("one", () => assert.equal(1, 1));
test("two", () => assert.equal(2, 2));
`,
    check: ({ status, output }) => {
      assert.equal(status, 0);
      assert.match(output, /pass 2/);
      assert.match(output, /fail 0/);
      // The default reporter's one line per passing test is what this replaces.
      assert.ok(!output.includes("one (") && !output.includes("two ("), output);
    },
  },
  {
    name: "a failing suite fails and names the file, line, and reason",
    body: `import test from "node:test";
import assert from "node:assert/strict";
test("passes", () => assert.equal(1, 1));
test("breaks", () => assert.equal(1, 2));
`,
    check: ({ status, output }) => {
      assert.equal(status, 1);
      assert.match(output, /fail 1/);
      assert.match(output, /FAIL suite\.test\.mjs:\d+ breaks/);
      assert.match(output, /1 !== 2/);
    },
  },
  {
    name: "a suite is counted as a suite, not as a passing test",
    body: `import { describe, test } from "node:test";
import assert from "node:assert/strict";
describe("a group", () => {
  test("inside", () => assert.ok(true));
});
test("outside", () => assert.ok(true));
`,
    check: ({ status, output }) => {
      assert.equal(status, 0);
      assert.match(output, /tests 2/);
      assert.match(output, /suites 1/);
      assert.match(output, /pass 2/);
    },
  },
  {
    name: "output a test writes itself is kept",
    body: `import test from "node:test";
import assert from "node:assert/strict";
test("speaks", () => {
  console.log("evidence from the suite");
  assert.ok(true);
});
`,
    check: ({ status, output }) => {
      assert.equal(status, 0);
      assert.match(output, /evidence from the suite/);
    },
  },
];

for (const { name, body, check } of cases) {
  try {
    check(runSuite(body));
    console.log(`ok - ${name}`);
  } catch (error) {
    console.log(`not ok - ${name}`);
    console.log(error.message);
    process.exitCode = 1;
  }
}
