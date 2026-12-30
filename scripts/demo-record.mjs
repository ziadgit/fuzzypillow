// Lints the first-demo record, its template, and rehearsal files (VE-12). It
// only reads, and its messages never repeat what a file says.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { scanPrivateData } from "./build-log.mjs";
import { parseSections } from "./story-packet.mjs";

const directory = "docs/demo";
export const recordPath = `${directory}/first-demo-record.md`;
export const templatePath = `${directory}/first-demo-record.template.md`;
const demoSpec = "specs/11-test-and-demo-plan.md";

const recordTitle = "# First demo record";
const rehearsalTitle = `${recordTitle}: REHEARSAL`;

const blockingGates = ["auth", "fixture", "provider", "action_cap", "fake_wake", "abuse"];
// It gates the later scheduler, so it is listed but never blocks a step (VE-06).
const gates = [...blockingGates, "scheduled_pacing"];

const liveSteps = new Set(["D3", "D6", "D7", "D9", "D12"]);
const cappedSteps = new Set(["D6", "D10", "D11a", "D11b", "D11c", "D11d", "D12", "D13", "D14"]);
const wakeSteps = ["D12", "D13"];
const stepGates = { D1: ["auth"], D2: ["fixture"], D6: ["abuse"], D10: ["abuse"] };
const modelSteps = new Set(["D11b", "D11c", "D12", "D13"]);

const headerRules = {
  Date: [
    (value) =>
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value,
    "must be a YYYY-MM-DD date",
  ],
  Operators: null,
  Environment: null,
  "Working tree": null,
  Checks: null,
  "Shelf data": [(value) => ["approved", "synthetic"].includes(value), "must be approved or synthetic"],
  "Batch key": [(value) => /^fixture-v\d+-[0-9a-f]{12}$/.test(value), "must be the import's batch key"],
  "Sign-in": [(value) => ["WorkOS", "stand-in"].includes(value), "must be WorkOS or stand-in"],
  "Model service": [(value) => ["live", "fake", "none"].includes(value), "must be live, fake, or none"],
  "Model label": null,
  "Price version": null,
  "Policy values": [
    (value) => /^(?:configured|injected): \S/.test(value),
    "must start with configured: or injected: and name their source",
  ],
  Network: null,
};
const proofFields = ["Reservation before call", "Share proof", "Pass proof"];
const totalFields = ["Settled total", "Owner usage"];
const closingFields = ["Open gates", "Result"];

const gateColumns = ["Gate", "Status", "Notes"];
const stepColumns = ["Step", "Status", "Both clients open before", "Tests", "Observed"];
const costColumns = [
  "Step", "Outcome", "Reservation", "Reserved", "Settled",
  "Global limit", "Global reserved", "Global settled",
  "Agent limit", "Agent reserved", "Agent settled",
];
const sectionTitles = ["Gates", "Steps", "Cost proof", "Closing"];

const maxCellLength = 500;
const longQuote = /"[^"]{161,}"|“[^”]{161,}”/;

const fakeHarness =
  /\bD-(?:END|SIGNIN)\b|rehearse:fake-wake|\.artifacts\/fake-wake|\buser_rehearsal_|\bfake[- ](?:wake|model|provider|harness)\b/i;

const loopback = /(?<![\w@.-])(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?![\w.-])/g;
const localBackendKey = /\b[\w-]+\\?\|[0-9a-f]{32,}\b/;
const principalId = /\b(?:user|org|session|client)_(?=\w*\d)[A-Za-z0-9]{8,}\b|\b(?:subject|principal)_?id\b["'`]?\s*[:=]/i;

const redactionProblems = (text) => {
  const visible = text.replace(loopback, (match) => " ".repeat(match.length));
  const problems = scanPrivateData(visible).map(({ line, message }) => ({ line, message }));
  for (const [index, line] of text.split("\n").entries()) {
    if (localBackendKey.test(line)) problems.push({ line: index + 1, message: "contains what looks like a backend key" });
    if (principalId.test(line)) problems.push({ line: index + 1, message: "contains what looks like a private principal id" });
  }
  return problems;
};

// The script's rows: D11 itself is only the heading of D11a to D11d.
export const demoSteps = (spec) => {
  const script = parseSections(spec).find(({ title }) => title.startsWith("The first-demo script"));
  const steps = (script?.lines ?? [])
    .map((line) => /^\s*- \*\*(D\d+[a-z]?) — /.exec(line)?.[1])
    .filter(Boolean);
  return steps.filter((step) => !steps.some((other) => other !== step && other.replace(/[a-z]$/, "") === step));
};

const isInteger = (value) => /^(?:0|[1-9]\d*)$/.test(value);
const unquote = (value) => /^`([^`]+)`$/.exec(value)?.[1];

// `suites` maps each test file that `npm test` runs to its text. A template has
// the same parts as a record, but its values are not checked.
export const demoRecordProblems = ({ file, text, steps, suites }) => {
  const problems = [];
  const report = (line, message) => problems.push({ line, message });
  const isTemplate = file === templatePath;
  const reportValue = isTemplate ? () => {} : report;
  const source = isTemplate
    ? text.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ""))
    : text;
  const lines = source.split(/\r?\n/).map((content, index) => ({ line: index + 1, content }));

  const isRehearsal = lines[0].content === rehearsalTitle;
  if (!isRehearsal && lines[0].content !== recordTitle) {
    report(1, `must start with "${recordTitle}" or "${rehearsalTitle}"`);
  }
  if (!isRehearsal && !isTemplate) {
    if (file !== recordPath) report(1, "must be marked REHEARSAL, because it is not the demo record");
    const mention = lines.find(({ content }) => fakeHarness.test(content));
    if (mention) report(mention.line, "names the fake harness, so the file must be marked REHEARSAL");
  }

  const sections = new Map([[null, { line: 1, lines: [] }]]);
  let current = sections.get(null);
  for (const entry of lines.slice(1)) {
    const title = /^## (.+)$/.exec(entry.content)?.[1];
    if (title === undefined) {
      if (entry.content.trim() !== "") current.lines.push(entry);
      continue;
    }
    if (!sectionTitles.includes(title)) report(entry.line, "is not a section of the record");
    if (sections.has(title)) report(entry.line, "repeats a section");
    current = { line: entry.line, lines: [] };
    sections.set(title, current);
  }
  const order = [...sections.keys()].filter((title) => sectionTitles.includes(title));
  for (const title of sectionTitles) {
    if (!sections.has(title)) report(lines.length, `needs the section ${title}`);
  }
  if (order.join() !== sectionTitles.filter((title) => sections.has(title)).join()) {
    report(1, "has its sections out of order");
  }

  const checkText = (line, value) => {
    if (value === "" || value === "—" || /\bTODO\b/.test(value)) reportValue(line, "has an unfilled value");
    if (value.length > maxCellLength || longQuote.test(value)) {
      report(line, "holds more text than an observation needs; give an article's title and link only");
    }
  };

  const readFields = (title, names, optional = []) => {
    const section = sections.get(title);
    const fields = new Map();
    if (!section) return fields;
    for (const { line, content } of section.lines) {
      if (content.startsWith("|")) continue;
      const [, name, value] = /^- \*\*([^*]+):\*\*(.*)$/.exec(content) ?? [];
      if (!names.includes(name)) report(line, "is not a line the record has");
      else if (fields.has(name)) report(line, `repeats ${name}`);
      else {
        fields.set(name, { line, value: value.trim() });
        if (!optional.includes(name) || value.trim() !== "—") checkText(line, value.trim());
      }
    }
    for (const name of names) if (!fields.has(name)) report(section.line, `needs the line ${name}`);
    return fields;
  };

  const readTable = (title, columns) => {
    const section = sections.get(title);
    if (!section) return [];
    const [heading, divider, ...rows] = section.lines
      .filter(({ content }) => content.startsWith("|"))
      .map(({ line, content }) => ({
        line,
        cells: content.split("|").slice(1, -1).map((cell) => cell.trim()),
      }));
    if (heading?.cells.join("|") !== columns.join("|") || !divider?.cells.every((cell) => /^-{3,}$/.test(cell))) {
      report(heading?.line ?? section.line, `needs a table with the columns ${columns.join(", ")}`);
      return [];
    }
    return rows.filter(({ line, cells }) => {
      if (cells.length !== columns.length) report(line, `needs ${columns.length} cells`);
      return cells.length === columns.length;
    });
  };

  const checkRows = (title, rows, expected) => {
    const names = rows.map(({ cells }) => cells[0]);
    for (const name of expected) {
      const count = names.filter((entry) => entry === name).length;
      if (count === 0) report(sections.get(title)?.line ?? lines.length, `${title} needs a row for ${name}`);
      if (count > 1) report(sections.get(title).line, `${title} repeats ${name}`);
    }
    for (const { line, cells } of rows) {
      if (!expected.includes(cells[0])) report(line, `is not a row ${title} should have`);
    }
    const known = names.filter((name) => expected.includes(name));
    if (known.join() !== expected.filter((name) => known.includes(name)).join()) {
      report(sections.get(title).line, `${title} has rows out of order`);
    }
  };

  const header = readFields(null, Object.keys(headerRules));
  for (const [name, { line, value }] of header) {
    const [accepts, message] = headerRules[name] ?? [];
    if (accepts && !accepts(value)) reportValue(line, `${name} ${message}`);
  }
  const isHeader = (name, value) => header.get(name)?.value === value;
  const usesFakeModel = isHeader("Model service", "fake");
  const substitutes = [
    ["Model service", usesFakeModel],
    ["Sign-in", isHeader("Sign-in", "stand-in")],
    ["Policy values", header.get("Policy values")?.value.startsWith("injected:")],
  ];
  for (const [name, isSubstitute] of substitutes) {
    if (isSubstitute && !isRehearsal) {
      reportValue(header.get(name).line, `${name} is a stand-in, so the file must be marked REHEARSAL`);
    }
  }

  const gateRows = readTable("Gates", gateColumns);
  checkRows("Gates", gateRows, gates);
  const gateStatus = new Map();
  for (const { line, cells: [gate, status, notes] } of gateRows) {
    gateStatus.set(gate, status);
    if (!["cleared", "open"].includes(status)) reportValue(line, "needs the status cleared or open");
    checkText(line, notes);
  }

  const stepRows = readTable("Steps", stepColumns);
  const failure = stepRows.find(({ cells }) => cells[1] === "FAIL")?.cells[0];
  const failedAt = steps.indexOf(failure);
  checkRows("Steps", stepRows, failedAt === -1 ? steps : steps.slice(0, failedAt + 1));
  const statuses = new Map();
  const blockedBy = new Set();
  for (const { line, cells: [step, status, open, tests, observed] } of stepRows) {
    statuses.set(step, status);
    checkText(line, observed);
    const gate = /^BLOCKED\(([^()]*)\)$/.exec(status)?.[1];
    if (gate !== undefined) {
      blockedBy.add(gate);
      if (!blockingGates.includes(gate)) reportValue(line, "must name exactly one gate that can block a step");
      else if (gateStatus.get(gate) !== "open") reportValue(line, "is blocked by a gate that is not open");
    } else if (!["PASS", "FAIL"].includes(status)) {
      reportValue(line, "needs the status PASS, FAIL, or BLOCKED(gate)");
    }
    if (!["yes", "no", "—"].includes(open)) reportValue(line, "must say yes, no, or — for both clients open");
    const cited = tests === "—" ? [] : tests.split(", ").map(unquote);
    if (cited.some((suite) => suites[suite] === undefined)) {
      reportValue(line, "must cite test files that npm test runs");
    }
    if (status !== "PASS") continue;
    if (liveSteps.has(step) && open !== "yes") {
      reportValue(line, "needs both clients open before its trigger");
    }
    if (cappedSteps.has(step) && cited.length === 0) reportValue(line, "must cite the tests that prove its limits");
    const modelGates = usesFakeModel ? ["fake_wake"] : ["provider", "action_cap"];
    const needed = stepGates[step] ?? (modelSteps.has(step) ? modelGates : []);
    if (needed.some((name) => gateStatus.get(name) !== "cleared")) {
      reportValue(line, "cannot be PASS while its gate is open");
    }
    if (modelSteps.has(step) && isHeader("Model service", "none")) {
      reportValue(line, "cannot be PASS without a model service");
    }
    if (step === "D1" && isHeader("Sign-in", "stand-in")) reportValue(line, "cannot be PASS with a stand-in sign-in");
    if (step === "D2" && isHeader("Shelf data", "synthetic")) reportValue(line, "cannot be PASS with synthetic records");
  }

  const costRows = readTable("Cost proof", costColumns);
  checkRows(
    "Cost proof",
    costRows,
    isTemplate ? wakeSteps : wakeSteps.filter((step) => statuses.get(step) === "PASS"),
  );
  const settled = [];
  let total = 0n;
  for (const { line, cells: [step, outcome, reservation, ...amounts] } of isTemplate ? [] : costRows) {
    if (step === "D13" && outcome === "action_cap_reached" && !usesFakeModel) {
      if ([reservation, ...amounts].some((cell) => cell !== "—")) {
        report(line, "was denied before any call, so it has no reservation");
      }
      continue;
    }
    const outcomes = usesFakeModel ? ["passed"] : ["passed", "shared"];
    if (!outcomes.includes(outcome)) report(line, "does not have an outcome this wake can have");
    if (reservation !== "created, settled") report(line, "needs a reservation that was created, settled");
    if (!amounts.every(isInteger)) {
      report(line, "needs whole numbers of units");
      continue;
    }
    const [reserved, actual, ...accounts] = amounts.map(BigInt);
    settled.push(actual);
    total += actual;
    if (reserved === 0n) report(line, "needs a reservation above zero");
    if (actual > reserved) report(line, "settles more than it reserved");
    for (const [name, [limit, held, used]] of [["global", accounts.slice(0, 3)], ["agent", accounts.slice(3)]]) {
      if (held + used > limit) report(line, `puts the ${name} account over its limit`);
      if (used !== total) report(line, `has a ${name} settled amount that is not the sum of the wakes so far`);
    }
  }
  const proof = readFields("Cost proof", [...proofFields, ...totalFields], totalFields);
  for (const name of proofFields) {
    const { line, value } = proof.get(name) ?? {};
    const [, suite, title] = /^`([^`]+)` "([^"]+)"$/.exec(value ?? "") ?? [];
    if (line && !suites[suite]?.includes(`test("${title}"`)) {
      reportValue(line, `${name} must be a test file in backticks and the quoted name of a test in it`);
    }
  }
  const sum = settled.length > 1 ? `${settled.join(" + ")} = ${total}` : `${total}`;
  for (const [name, expected] of [["Settled total", sum], ["Owner usage", `${total}`]]) {
    const field = proof.get(name);
    const isUnread = field?.value === "—" && statuses.get("D14") !== "PASS";
    if (field && !isUnread && field.value !== expected) {
      reportValue(field.line, `${name} must equal the settled units of every executed wake`);
    }
  }

  const closing = readFields("Closing", closingFields);
  const openGates = closing.get("Open gates");
  const expectedGates = gates.filter((gate) => blockedBy.has(gate)).join(", ") || "none";
  if (openGates && openGates.value !== expectedGates) {
    reportValue(openGates.line, "Open gates must list each gate that blocks a step, or none");
  }
  const result = closing.get("Result");
  const isComplete = !isRehearsal && steps.every((step) => statuses.get(step) === "PASS");
  if (result && result.value !== (isComplete ? "complete" : "not complete")) {
    reportValue(
      result.line,
      isComplete
        ? "Result must be complete, because every step is PASS"
        : "Result must be not complete, unless every step is PASS in the recorded run",
    );
  }

  for (const title of ["Gates", "Steps"]) {
    for (const { line, content } of sections.get(title)?.lines ?? []) {
      if (!content.startsWith("|")) report(line, "is not a line the record has");
    }
  }
  for (const title of [null, "Closing"]) {
    for (const { line, content } of sections.get(title)?.lines ?? []) {
      if (content.startsWith("|")) report(line, "is not a line the record has");
    }
  }

  return [...problems, ...redactionProblems(text)]
    .sort((left, right) => left.line - right.line)
    .map(({ line, message }) => `${file}:${line} ${message}`);
};

// `files` maps every path below docs/demo/ to its text. The record itself may be
// absent until the demo is run; the template may not.
export const demoFolderProblems = ({ files, spec, suites }) => {
  const steps = demoSteps(spec);
  if (steps.length === 0) return [`${demoSpec} has no demo steps`];
  const problems = files[templatePath] === undefined ? [`${templatePath} is missing`] : [];
  for (const [file, text] of Object.entries(files)) {
    if (file.endsWith(".md")) problems.push(...demoRecordProblems({ file, text, steps, suites }));
    else problems.push(`${file} is not Markdown, so it cannot be checked`);
  }
  return problems;
};

export const loadDemoFolder = async (root) => {
  const readAll = async (folder, options, accepts) => {
    const names = await readdir(path.join(root, folder), { withFileTypes: true, ...options });
    const found = names
      .filter((entry) => entry.isFile() && accepts(entry.name))
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort();
    return Object.fromEntries(
      await Promise.all(
        found.map(async (file) => [
          path.relative(root, file).split(path.sep).join("/"),
          await readFile(file, "utf8"),
        ]),
      ),
    );
  };
  const isSuite = (name) => name.endsWith(".test.mjs");
  return {
    files: await readAll(directory, { recursive: true }, (name) => name !== ".DS_Store"),
    spec: await readFile(path.join(root, demoSpec), "utf8"),
    suites: { ...(await readAll("test", {}, isSuite)), ...(await readAll("test/doubles", {}, isSuite)) },
  };
};
