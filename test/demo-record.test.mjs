import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  demoFolderProblems,
  demoRecordProblems,
  demoSteps,
  loadDemoFolder,
  recordPath,
  templatePath,
} from "../scripts/demo-record.mjs";

const real = await loadDemoFolder(fileURLToPath(new URL("..", import.meta.url)));
const steps = demoSteps(real.spec);
const rehearsalPath = "docs/demo/first-demo-rehearsal.md";
const suite = "test/sample.test.mjs";
const suites = { [suite]: 'test("reserves first", () => {});\ntest("shares", () => {});\ntest("passes", () => {});' };

const live = new Set(["D3", "D6", "D7", "D9", "D12"]);
const stepRow = (step) =>
  `| ${step} | PASS | ${live.has(step) ? "yes" : "—"} | \`${suite}\` | Seen as written for ${step}. |`;
const goodRecord = `# First demo record

- **Date:** 2026-01-02
- **Operators:** sample-operator
- **Environment:** One machine, two browser profiles, app at http://localhost:5183
- **Working tree:** Clean at the sample commit
- **Checks:** \`npm run check\` passed
- **Shelf data:** approved
- **Batch key:** fixture-v1-0123456789ab
- **Sign-in:** WorkOS
- **Model service:** live
- **Model label:** sample-model
- **Price version:** sample-prices-v1
- **Policy values:** configured: the builder's approved configuration
- **Network:** Only 127.0.0.1:3210 and localhost:5183

## Gates

| Gate | Status | Notes |
| --- | --- | --- |
${["auth", "fixture", "provider", "action_cap", "fake_wake", "abuse", "scheduled_pacing"]
  .map((gate) => `| ${gate} | cleared | Decided by the builder |`)
  .join("\n")}

## Steps

| Step | Status | Both clients open before | Tests | Observed |
| --- | --- | --- | --- | --- |
${steps.map(stepRow).join("\n")}

## Cost proof

| Step | Outcome | Reservation | Reserved | Settled | Global limit | Global reserved | Global settled | Agent limit | Agent reserved | Agent settled |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D12 | shared | created, settled | 60 | 10 | 900 | 0 | 10 | 300 | 0 | 10 |
| D13 | passed | created, settled | 60 | 20 | 900 | 0 | 30 | 300 | 0 | 30 |

- **Reservation before call:** \`${suite}\` "reserves first"
- **Share proof:** \`${suite}\` "shares"
- **Pass proof:** \`${suite}\` "passes"
- **Settled total:** 10 + 20 = 30
- **Owner usage:** 30

## Closing

- **Open gates:** none
- **Result:** complete
`;

// Every replacement must apply, so a case cannot pass by changing nothing.
const change = (text, ...edits) =>
  edits.reduce((current, [from, to]) => {
    assert.ok(current.includes(from), `nothing to replace: ${from}`);
    return current.replace(from, () => to);
  }, text);

const goodRehearsal = change(
  goodRecord,
  ["# First demo record", "# First demo record: REHEARSAL"],
  ["WorkOS", "stand-in"],
  ["service:** live", "service:** fake"],
  ["configured: the builder's approved configuration", "injected: printed by `npm run rehearse:fake-wake`"],
  ["| auth | cleared |", "| auth | open |"],
  ["| provider | cleared |", "| provider | open |"],
  ["| D1 | PASS |", "| D1 | BLOCKED(auth) |"],
  ["Seen as written for D2.", "Signed in as user_rehearsal_admin."],
  ["| D12 | shared |", "| D12 | passed |"],
  ["gates:** none", "gates:** auth"],
  ["Result:** complete", "Result:** not complete"],
);

const lint = (text, file = recordPath) => demoRecordProblems({ file, text, steps, suites });
const upTo = (text, last) =>
  text
    .split("\n")
    .filter((line) => {
      const step = /^\| (D\d+[a-z]?) \|/.exec(line)?.[1];
      return !step || steps.indexOf(step) <= steps.indexOf(last);
    })
    .join("\n");

test("the script has one row per step, with D11 split into its parts", () => {
  assert.equal(steps.join(), "D0,D1,D2,D3,D4,D5,D6,D7,D8,D9,D10,D11a,D11b,D11c,D11d,D12,D13,D14,D15,D16");
});

test("the files in docs/demo pass", () => {
  assert.deepEqual(demoFolderProblems(real), []);
});

test("the record may be absent, but the template may not", () => {
  const template = real.files[templatePath];
  const folder = (files) => demoFolderProblems({ ...real, files });
  assert.deepEqual(folder({ [templatePath]: template }), []);
  assert.match(folder({}).join(), /template\.md is missing/);
  assert.match(folder({ [templatePath]: template, "docs/demo/a.png": "" }).join(), /a\.png is not Markdown/);
  assert.match(folder({ [templatePath]: template.replace(/^\| D7 .*\n/m, "") }).join(), /needs a row for D7/);
  assert.match(folder({ [templatePath]: template.replace("- **Date:** TODO\n", "") }).join(), /needs the line Date/);
  assert.match(folder({ [templatePath]: template, [recordPath]: template }).join("\n"), /record\.md:\d+ has an unfilled value/);
});

test("a complete record and a rehearsal pass", () => {
  assert.deepEqual(lint(goodRecord), []);
  assert.deepEqual(lint(goodRehearsal, rehearsalPath), []);
  assert.deepEqual(lint(goodRehearsal), []);
});

test("honest incomplete runs pass", () => {
  const capReached = change(
    goodRecord,
    ["| D13 | passed | created, settled | 60 | 20 | 900 | 0 | 30 | 300 | 0 | 30 |", `| D13 | action_cap_reached |${" — |".repeat(9)}`],
    ["10 + 20 = 30", "10"],
    ["usage:** 30", "usage:** 10"],
  );
  assert.deepEqual(lint(capReached), []);

  const failed = change(
    upTo(goodRecord, "D7"),
    ["| D7 | PASS | yes |", "| D7 | FAIL | no |"],
    ["10 + 20 = 30", "—"],
    ["usage:** 30", "usage:** —"],
    ["Result:** complete", "Result:** not complete"],
  );
  assert.deepEqual(lint(failed), []);

  const blocked = change(
    goodRecord,
    ["| abuse | cleared |", "| abuse | open |"],
    ["| D6 | PASS | yes |", "| D6 | BLOCKED(abuse) | — |"],
    ["| D10 | PASS |", "| D10 | BLOCKED(abuse) |"],
    ["gates:** none", "gates:** abuse"],
    ["Result:** complete", "Result:** not complete"],
  );
  assert.deepEqual(lint(blocked), []);
});

test("each broken rule is reported", () => {
  const d12 = "| D12 | shared | created, settled | 60 | 10 | 900 | 0 | 10 | 300 | 0 | 10 |";
  const cases = [
    [/must start with/, ["# First demo record", "# Demo"]],
    [/needs the line Operators/, ["- **Operators:** sample-operator\n", ""]],
    [/repeats Checks/, ["- **Shelf data:** approved", "- **Checks:** again\n- **Shelf data:** approved"]],
    [/unfilled value/, ["sample-operator", "TODO"]],
    [/unfilled value/, ["sample-operator", ""]],
    [/Date must be/, ["2026-01-02", "2026-02-30"]],
    [/Batch key must be/, ["fixture-v1-0123456789ab", "fixture"]],
    [/Shelf data must be/, ["data:** approved", "data:** real"]],
    [/Policy values must start/, ["configured: the", "the"]],
    [/not a line the record has/, ["## Gates\n", "Loose text\n\n## Gates\n"]],
    [/not a line the record has/, ["## Cost proof\n", "Loose text\n\n## Cost proof\n"]],
    [/needs the section Closing/, ["## Closing", "## End"]],
    [/Gates needs a row for abuse/, ["| abuse | cleared | Decided by the builder |\n", ""]],
    [/status cleared or open/, ["| abuse | cleared |", "| abuse | maybe |"]],
    [/Steps needs a row for D11c/, [`${stepRow("D11c")}\n`, ""]],
    [/Steps repeats D4/, [stepRow("D4"), `${stepRow("D4")}\n${stepRow("D4")}`]],
    [/rows out of order/, [`${stepRow("D4")}\n${stepRow("D5")}`, `${stepRow("D5")}\n${stepRow("D4")}`]],
    [/not a row Steps should have/, [stepRow("D16"), `${stepRow("D16")}\n${stepRow("D17")}`]],
    [/needs 5 cells/, ["Seen as written for D4.", "One | two"]],
    [/PASS, FAIL, or BLOCKED/, ["| D4 | PASS |", "| D4 | SKIPPED |"]],
    [/PASS, FAIL, or BLOCKED/, ["| D4 | PASS |", "| D4 | BLOCKED |"]],
    [/exactly one gate/, ["| D4 | PASS |", "| D4 | BLOCKED(auth, abuse) |"]],
    [/exactly one gate/, ["| D4 | PASS |", "| D4 | BLOCKED(scheduled_pacing) |"]],
    [/exactly one gate/, ["| D4 | PASS |", "| D4 | BLOCKED(hosting) |"]],
    [/blocked by a gate that is not open/, ["| D1 | PASS |", "| D1 | BLOCKED(auth) |"]],
    ...["D3", "D6", "D7", "D9", "D12"].map((step) => [
      /both clients open before its trigger/,
      [`| ${step} | PASS | yes |`, `| ${step} | PASS | no |`],
    ]),
    [/must cite the tests/, [stepRow("D6"), stepRow("D6").replace(`\`${suite}\``, "—")]],
    [/must cite test files/, [stepRow("D4"), stepRow("D4").replace(suite, "test/gone.test.mjs")]],
    [/cannot be PASS while its gate is open/, ["| provider | cleared |", "| provider | open |"]],
    [/cannot be PASS with synthetic/, ["data:** approved", "data:** synthetic"]],
    [/cannot be PASS without a model/, ["service:** live", "service:** none"]],
    [/not a row Steps should have/, ["| D4 | PASS |", "| D4 | FAIL |"]],
    [/Cost proof needs a row for D12/, [`${d12}\n`, ""]],
    [/created, settled/, [d12, d12.replace("created, settled", "created")]],
    [/outcome this wake can have/, [d12, d12.replace("shared", "action_cap_reached")]],
    [/whole numbers/, [d12, d12.replace("| 10 |", "| 10.5 |")]],
    [/above zero/, [d12, d12.replace("| 60 |", "| 0 |")]],
    [/settles more than it reserved/, [d12, d12.replace("| 60 |", "| 9 |")]],
    [/global account over its limit/, [d12, d12.replace("| 900 | 0 |", "| 900 | 891 |")]],
    [/agent account over its limit/, [d12, d12.replace("| 300 |", "| 9 |")]],
    [/agent settled amount/, [d12, d12.replace(/10 \|$/, "11 |")]],
    [/no reservation/, ["| D13 | passed |", "| D13 | action_cap_reached |"]],
    [/Pass proof must be/, ['"passes"', '"never written"']],
    [/Settled total must equal/, ["10 + 20 = 30", "30"]],
    [/Settled total must equal/, ["10 + 20 = 30", "—"]],
    [/Owner usage must equal/, ["usage:** 30", "usage:** 31"]],
    [/Open gates must list/, ["gates:** none", "gates:** auth"]],
    [/Result must be complete/, ["Result:** complete", "Result:** not complete"]],
    [/more text than an observation/, ["Seen as written for D4.", "word ".repeat(120)]],
    [/more text than an observation/, ["Seen as written for D4.", `It said "${"word ".repeat(40)}"`]],
    [/marked REHEARSAL/, ["service:** live", "service:** fake"]],
    [/marked REHEARSAL/, ["Sign-in:** WorkOS", "Sign-in:** stand-in"]],
    [/marked REHEARSAL/, ["configured:", "injected:"]],
    [/marked REHEARSAL/, ["Seen as written for D4.", "Used D-END."]],
  ];
  for (const [expected, edit] of cases) {
    assert.match(lint(change(goodRecord, edit)).join("\n"), expected, edit.join(" -> "));
  }
});

test("a run that is not complete cannot claim to be", () => {
  const claims = [
    change(goodRecord, ["| abuse | cleared |", "| abuse | open |"], ["| D6 | PASS |", "| D6 | BLOCKED(abuse) |"]),
    change(upTo(goodRecord, "D7"), ["| D7 | PASS |", "| D7 | FAIL |"]),
    change(goodRehearsal, ["Result:** not complete", "Result:** complete"]),
    change(goodRecord, ["# First demo record", "# First demo record: REHEARSAL"]),
  ];
  for (const text of claims) assert.match(lint(text).join("\n"), /Result must be not complete/);
});

test("a rehearsal keeps its marks", () => {
  assert.match(lint(goodRecord, rehearsalPath).join("\n"), /it is not the demo record/);
  const cases = [
    [/stand-in sign-in/, ["| D1 | BLOCKED(auth) |", "| D1 | PASS |"]],
    [/outcome this wake can have/, ["| D12 | passed |", "| D12 | shared |"]],
    [/cannot be PASS while its gate is open/, ["| fake_wake | cleared |", "| fake_wake | open |"]],
  ];
  for (const [expected, edit] of cases) {
    assert.match(lint(change(goodRehearsal, edit), rehearsalPath).join("\n"), expected);
  }
});

test("private data is reported without being repeated", () => {
  const samples = [
    ["sk-", "sample0123456789abcd"].join(""),
    ["anonymous-agent|", "01ab".repeat(12)].join(""),
    ["user_01", "SAMPLEFIXTURE22"].join(""),
    "subjectId: sample-person",
    ["person", "example.com"].join("@"),
    ["http://sample:", "word@127.0.0.1:3210"].join(""),
    "http://192.168.1.20:3210",
  ];
  for (const sample of samples) {
    const problems = lint(change(goodRecord, ["Seen as written for D4.", `Saw ${sample} there.`])).join("\n");
    assert.match(problems, /contains what looks like/, sample);
    assert.ok(!problems.includes(sample), sample);
  }
});

test("ordinary observations are not private data", () => {
  for (const sample of [
    "Both clients used http://127.0.0.1:3210 and http://localhost:5183/library only.",
    "The import reported fixture-v1-0123456789ab with insertedRecords = 50.",
    "Denied with `configuration_missing`; the owner saw no user_facing error.",
    "The post linked to https://example.com/a-long-article-title-2026.",
    "Model anthropic/claude-haiku-5-5, commit 04b17e6, no token or key shown.",
    "The thread showed a comment by the reader's own handle, then a tombstone.",
  ]) {
    assert.deepEqual(lint(change(goodRecord, ["Seen as written for D4.", sample])), [], sample);
  }
});
