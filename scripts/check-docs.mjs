// Doc lints: every spec test item is mapped to its tests (VE-15), and every REF
// in the demo script names a requirement that exists (VE-07). The demo record has
// its own rules in demo-record.mjs (VE-12).
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { demoFolderProblems, loadDemoFolder, recordPath } from "./demo-record.mjs";
import { loadInputs, parseBacklog, parseSections } from "./story-packet.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mapPath = "docs/testing/test-map.md";
const demoSpec = "specs/11-test-and-demo-plan.md";

const doubleExports = {
  "D-ID": "createFakeIdentityResolver",
  "D-WORKOS": "createFakeWorkOsGateway",
  "D-PROV": "createScriptedModelProvider",
  "D-CLOCK": "createFakeClock",
  "D-TICK": "createFakeTickDriver",
  "D-LEDGER": "createLedgerSpy",
  "D-HANDLE": "createDisplayHandle",
  "D-POL": "createInjectedPolicy",
  "D-FIX": "createSyntheticArticleFixture",
  "D-END": "createLocalFakeProviderEndpoint",
  "D-SIGNIN": "createLocalSignInStandIn",
};

export const specTestItems = (text) =>
  parseSections(text)
    .filter(({ title }) => title.startsWith("Test plan"))
    .flatMap(({ lines }) => lines.map((line) => /^(\d+[a-z]?)\. /.exec(line)?.[1]))
    .filter(Boolean);

const importedDoubles = (text) =>
  [...text.matchAll(/^import \{([^}]*)\} from "\.\/(?:doubles\/)?(?:index|registry)\.mjs";/gm)]
    .map(([, names]) => names)
    .join();

// Every suite runs under the counter guard, so D-CNT always applies.
export const doublesUsedBy = (suiteTexts) => {
  const imported = suiteTexts.map(importedDoubles).join();
  return [
    ...(suiteTexts.length > 0 ? ["D-CNT"] : []),
    ...Object.entries(doubleExports)
      .filter(([, name]) => new RegExp(`\\b${name}\\b`).test(imported))
      .map(([code]) => code),
  ];
};

const cellItems = (cell) => (cell === "—" ? [] : cell.split(", "));
const unquote = (text) => /^`([^`]+)`$/.exec(text)?.[1] ?? text;

export const parseTestMap = (text) =>
  parseSections(text)
    .filter(({ title }) => /^`specs\/.+`$/.test(title))
    .flatMap(({ title, line: start, lines }) =>
      lines.flatMap((line, offset) => {
        if (!/^\| \d/.test(line)) return [];
        const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
        const [item, covers, suites, doubles, commands, planned] = cells;
        return [
          {
            spec: unquote(title),
            line: start + offset,
            item,
            covers,
            suites: cellItems(suites ?? "").map(unquote),
            doubles: cellItems(doubles ?? ""),
            commands: cellItems(commands ?? "").map(unquote),
            planned: cellItems(planned ?? ""),
            isComplete: cells.length === 6 && cells.every((cell) => cell !== ""),
          },
        ];
      }),
    );

// `files` maps each named suite to its text; a missing file is left out.
export const testMapProblems = ({ map, specs, backlog, files, scripts }) => {
  const rows = parseTestMap(map);
  const problems = [];
  const stories = new Map(parseBacklog(backlog).stories.map((story) => [story.id, story]));
  const registered = new Set(specs[demoSpec]?.match(/(?<=^ {2}- \*\*)D-[A-Z]+/gm) ?? []);

  for (const [spec, text] of Object.entries(specs)) {
    const expected = specTestItems(text);
    if (expected.length === 0) problems.push(`${spec} has no numbered test items`);
    const mapped = rows.filter((row) => row.spec === spec).map(({ item }) => item);
    for (const item of expected) {
      const count = mapped.filter((entry) => entry === item).length;
      if (count === 0) problems.push(`${spec} test item ${item} is missing`);
      if (count > 1) problems.push(`${spec} test item ${item} is mapped ${count} times`);
    }
    for (const item of mapped) {
      if (!expected.includes(item)) problems.push(`${spec} has no test item ${item}`);
    }
  }

  for (const row of rows) {
    const report = (message) => problems.push(`${mapPath}:${row.line} ${message}`);
    if (!specs[row.spec]) report(`names an unknown spec ${row.spec}`);
    if (!row.isComplete) {
      report("needs six filled cells");
      continue;
    }
    if (row.suites.length === 0 && row.planned.length === 0) {
      report("names neither a suite nor a planned story");
    }
    if ((row.suites.length === 0) !== (row.commands.length === 0)) {
      report("must name a command exactly when it names a suite");
    }
    for (const suite of row.suites) {
      if (!/^(?:test\/(?:doubles\/)?[\w-]+\.test|scripts\/[\w-]+)\.mjs$/.test(suite)) {
        report(`names ${suite}, which the check does not run`);
      } else if (files[suite] === undefined) report(`names a missing file ${suite}`);
    }
    for (const command of row.commands) {
      const script = /^npm (?:run )?([\w:]+)$/.exec(command)?.[1];
      const runsInCheck =
        script === "check" ||
        scripts.check.split(" && ").some((step) => /^npm (?:run )?(\S+)$/.exec(step)?.[1] === script);
      if (!scripts[script] || !runsInCheck) report(`names ${command}, which the check does not run`);
    }
    const used = doublesUsedBy(
      row.suites
        .filter((suite) => suite.startsWith("test/") && files[suite] !== undefined)
        .map((suite) => files[suite]),
    );
    if (used.join() !== row.doubles.join()) {
      report(`must list the doubles its suites use: ${used.join(", ") || "—"}`);
    }
    for (const double of row.doubles) {
      if (!registered.has(double)) report(`names ${double}, which spec 11 does not register`);
    }
    for (const id of row.planned) {
      const story = stories.get(id);
      if (!story) report(`plans an unknown story ${id}`);
      else if (story.done) report(`still plans ${id}, which is done`);
    }
  }
  return problems;
};

const referenceAtom = /^([A-Z]{2})-(\d{2})(?:\([a-z]\)|((?:\/\d{2}(?:-\d{2})?)+))?$/;

export const expandReference = (atom) => {
  const match = referenceAtom.exec(atom);
  if (!match) throw new Error(`malformed reference "${atom}"`);
  const [, prefix, first, series = ""] = match;
  const numbers = [Number(first)];
  for (const member of series.split("/").slice(1)) {
    const [from, to = from] = member.split("-").map(Number);
    if (to < from) throw new Error(`reversed range in "${atom}"`);
    for (let number = from; number <= to; number += 1) numbers.push(number);
  }
  return numbers.map((number) => `${prefix}-${String(number).padStart(2, "0")}`);
};

// A field runs to the end of its sentence, or to the parenthesis that encloses it.
const referenceFields = (line) =>
  [...line.matchAll(/\bREF\b:?\s*/g)].map((match) => {
    const rest = line.slice(match.index + match[0].length);
    let depth = 0;
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === "(") depth += 1;
      else if (rest[index] === ")" && depth === 0) return rest.slice(0, index);
      else if (rest[index] === ")") depth -= 1;
      else if (rest[index] === "." && /^(?:\s|$)/.test(rest.slice(index + 1))) {
        return rest.slice(0, index);
      }
    }
    return rest;
  });

export const demoReferenceProblems = (specs) => {
  const script = parseSections(specs[demoSpec]).find(({ title }) =>
    title.startsWith("The first-demo script"),
  );
  if (!script) return [`${demoSpec} has no first-demo script`];
  const owners = new Map(
    [...script.lines.join("\n").matchAll(/`([A-Z]{2})`→spec (\d{2})/g)].map(([, prefix, number]) => [
      prefix,
      Object.keys(specs).find((file) => file.startsWith(`specs/${number}-`)),
    ]),
  );
  const problems = [];
  let count = 0;
  for (const [offset, line] of script.lines.entries()) {
    if (!/^\s*- \*\*D\d+/.test(line)) continue;
    for (const field of referenceFields(line)) {
      for (const atom of field.split(",").map((part) => part.trim())) {
        const report = (message) => problems.push(`${demoSpec}:${script.line + offset} ${message}`);
        try {
          for (const id of expandReference(atom)) {
            count += 1;
            const owner = specs[owners.get(id.slice(0, 2))];
            if (owner === undefined) report(`unknown prefix in "${atom}"`);
            else if (!new RegExp(`^(?:- \\*\\*|### )${id}\\b`, "m").test(owner)) {
              report(`${id} is not defined by its spec`);
            }
          }
        } catch (error) {
          report(error.message);
        }
      }
    }
  }
  if (count === 0) problems.push(`${demoSpec} has no REF fields`);
  return problems;
};

export const loadDocs = async () => {
  const read = (file) => readFile(path.join(root, file), "utf8");
  const { backlog, specs } = await loadInputs();
  const map = await read(mapPath);
  const files = {};
  for (const suite of new Set(parseTestMap(map).flatMap(({ suites }) => suites))) {
    const exists = await access(path.join(root, suite)).then(() => true, () => false);
    if (exists) files[suite] = await read(suite);
  }
  return { map, specs, backlog, files, scripts: JSON.parse(await read("package.json")).scripts };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const docs = await loadDocs();
  const demo = await loadDemoFolder(root);
  const problems = [
    ...testMapProblems(docs),
    ...demoReferenceProblems(docs.specs),
    ...demoFolderProblems(demo),
  ];
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    const rows = parseTestMap(docs.map);
    const planned = rows.filter((row) => row.planned.length > 0).length;
    console.log(`docs verified: ${rows.length} spec test items mapped, ${planned} with planned work`);
    console.log(`demo record ${demo.files[recordPath] === undefined ? "not written yet" : "verified"}`);
  }
}
