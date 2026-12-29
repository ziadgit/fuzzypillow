import assert from "node:assert/strict";
import test from "node:test";
import {
  demoReferenceProblems,
  expandReference,
  loadDocs,
  specTestItems,
  testMapProblems,
} from "../scripts/check-docs.mjs";

const demoSpec = "specs/11-test-and-demo-plan.md";
const imports = (names) => `import { ${names} } from "./doubles/index.mjs";`;
const row = "| 1 | Order | `test/a.test.mjs` | D-CNT, D-CLOCK | `npm test` | — |";
const planned = "| 1a | Later | — | — | — | FP-002 |";
const docs = (rows = [row, planned], changes = {}) => ({
  map: ["# Test map", "", `## \`${demoSpec}\``, "", ...rows].join("\n"),
  specs: {
    [demoSpec]: [
      "## Requirements",
      "  - **D-CNT — Counters:** all.",
      "  - **D-CLOCK — Clock:** time.",
      "## Test plan (this spec's own)",
      "1. Order.",
      "1a. Later.",
      "## Acceptance",
      "2. Not a test item.",
    ].join("\n"),
  },
  backlog: "- [x] FP-001 — Done.\n- [ ] FP-002 — Open.",
  files: { "test/a.test.mjs": imports("createFakeClock") },
  scripts: { check: "npm test && npm run lint", test: "node --test", lint: "x", dev: "vite" },
  ...changes,
});

test("maps every numbered test item in the real specs", async () => {
  const real = await loadDocs();
  assert.deepEqual(testMapProblems(real), []);
  assert.equal(Object.keys(real.specs).length, 14);
  for (const text of Object.values(real.specs)) assert.ok(specTestItems(text).length > 0);
});

test("reports missing, repeated, and unknown items", () => {
  assert.deepEqual(testMapProblems(docs()), []);
  const problem = (rows) => testMapProblems(docs(rows)).join("\n");
  assert.match(problem([row]), /test item 1a is missing/);
  assert.match(problem([row, row, planned]), /test item 1 is mapped 2 times/);
  assert.match(problem([row, planned, planned.replace("1a", "9")]), /has no test item 9/);
});

test("reports each unusable cell", () => {
  const cases = [
    [row.replace("Order", ""), /six filled cells/],
    [row.replace("a.test.mjs", "b.test.mjs"), /missing file test\/b\.test\.mjs/],
    [row.replace("test/a.test.mjs", "test/other/a.test.mjs"), /the check does not run/],
    [row.replace("npm test", "npm run dev"), /npm run dev, which the check does not run/],
    [row.replace("`npm test`", "—"), /must name a command/],
    [row.replace(", D-CLOCK", ""), /must list the doubles its suites use: D-CNT, D-CLOCK/],
    ["| 1 | Order | — | — | — | — |", /neither a suite nor a planned story/],
    ["| 1 | Order | — | — | — | FP-001 |", /still plans FP-001, which is done/],
    ["| 1 | Order | — | — | — | FP-999 |", /unknown story FP-999/],
  ];
  for (const [changed, expected] of cases) {
    assert.match(testMapProblems(docs([changed, planned])).join("\n"), expected, changed);
  }
  const onlyNamed = docs([row, planned], {
    files: { "test/a.test.mjs": 'const name = "createFakeClock";' },
  });
  assert.match(testMapProblems(onlyNamed).join("\n"), /doubles its suites use: D-CNT$/);
  const unregistered = docs([row.replace("D-CLOCK", "D-CLOCK, D-PROV"), planned], {
    files: { "test/a.test.mjs": imports("createFakeClock, createScriptedModelProvider") },
  });
  assert.match(testMapProblems(unregistered).join("\n"), /D-PROV, which spec 11 does not register/);
});

test("expands the REF grammar exactly", () => {
  assert.deepEqual(expandReference("FC-04"), ["FC-04"]);
  assert.deepEqual(expandReference("IA-01/02/13"), ["IA-01", "IA-02", "IA-13"]);
  assert.deepEqual(expandReference("WK-10/12-14"), ["WK-10", "WK-12", "WK-13", "WK-14"]);
  assert.deepEqual(expandReference("WK-10(a)"), ["WK-10"]);
  for (const atom of ["WK-1", "WK-100", "WK-10a", "WK-10(ab)", "WK-10/", "WK-10//12", "WK-10/14-12", "WK-10/12-", "WK-10-12", "wk-10", "", "see WK-10"]) {
    assert.throws(() => expandReference(atom), /malformed|reversed/, atom);
  }
});

test("resolves every REF in the demo script and rejects a bad one", async () => {
  const { specs } = await loadDocs();
  assert.deepEqual(demoReferenceProblems(specs), []);
  const problem = (field) =>
    demoReferenceProblems({
      ...specs,
      [demoSpec]: specs[demoSpec].replace("REF FC-04, TE-02, SF-06.", `REF ${field}.`),
    }).join("\n");
  assert.equal(problem("FC-04 "), "");
  assert.match(problem("FC-99"), /FC-99 is not defined/);
  assert.match(problem("SL-01"), /unknown prefix/);
  assert.match(problem("FC-04, , TE-02"), /malformed reference ""/);
  assert.match(problem("FC-04 and more"), /malformed reference "FC-04 and more"/);
});
