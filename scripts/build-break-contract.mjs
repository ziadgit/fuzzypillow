// Reads the installed Build Break references, the only source of partner ids and
// log rules, and compares them with the pinned snapshot (BR-01). The snapshot
// detects drift; its contents are never used in place of a reference.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const partnersPath = ".agents/skills/buildbreak/references/partners.md";
export const logFormatPath = ".agents/skills/buildbreak/references/log-format.md";
export const snapshotPath = "docs/release/build-break-contract.md";
export const snapshotRole = "pinned_test_vector_only";
const regenerateCommand = "npm run regenerate:build-break-contract";

const requireThat = (condition, message) => {
  if (!condition) throw new Error(message);
};
const isUnique = (values) => new Set(values).size === values.length;

export const parsePartners = (text) => {
  const lines = text.split("\n");
  const start = lines.indexOf("| id | Partner | Site | Docs | Agent docs |");
  requireThat(start >= 0, "has no partner table");
  requireThat(/^\|(?:-+\|){5}$/.test(lines[start + 1] ?? ""), "has a malformed partner table");
  const partners = [];
  for (const line of lines.slice(start + 2)) {
    if (line.trim() === "") break;
    const row = /^\| ([a-z0-9][a-z0-9-]*) \| ([^|]*[^|\s]) \| (https:\/\/[^|\s]+) \|(?: [^|]+ \|){2}$/.exec(line);
    requireThat(row, `has a malformed partner row "${line}"`);
    partners.push({ id: row[1], name: row[2], site: row[3] });
  }
  requireThat(partners.length > 0, "lists no partners");
  requireThat(isUnique(partners.map(({ id }) => id)), "repeats a partner id");
  requireThat(isUnique(partners.map(({ name }) => name)), "repeats a partner name");
  return partners;
};

// Headings inside a fenced sample belong to the sample.
const sectionLines = (text, title) => {
  const sections = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith("## ")) sections.push({ title: line.slice(3), lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  const matches = sections.filter((section) => section.title === title);
  requireThat(matches.length === 1, `needs exactly one "${title}" section`);
  return matches[0].lines;
};

const signalKinds = {
  Packages: "packages",
  "Environment variable names": "variables",
  Files: "files",
  "API or MCP hosts": "hosts",
};

// Known signals say where to look for a partner. None of them is proof alone.
export const parseSignals = (text, partners) => {
  const signals = new Map(
    partners.map(({ name }) => [name, { packages: [], variables: [], files: [], hosts: [] }]),
  );
  const seen = new Set();
  let current = null;
  for (const line of sectionLines(text, "Known signals")) {
    const name = /^### (.+)$/.exec(line)?.[1];
    if (name) {
      current = signals.get(name);
      requireThat(current, `has signals for an unknown partner "${name}"`);
      requireThat(!seen.has(name), `repeats the signals for "${name}"`);
      seen.add(name);
    } else if (current && line.trim() !== "") {
      const item = /^- ([^:]+): (`[^`]+`(?:, `[^`]+`)*)$/.exec(line);
      const kind = signalKinds[item?.[1]];
      requireThat(kind, `has a malformed signal "${line}"`);
      current[kind].push(...quoted(item[2]));
    }
  }
  return signals;
};

const parseCatalog = (text) => {
  const partners = parsePartners(text);
  const signals = parseSignals(text, partners);
  return partners.map((partner) => ({ ...partner, signals: signals.get(partner.name) }));
};

const parseTemplate = (lines) => {
  const start = lines.indexOf("```markdown");
  const end = lines.indexOf("```", start + 1);
  requireThat(start >= 0 && end > start, "has no header template");
  const template = lines.slice(start + 1, end).filter((line) => line !== "");
  const title = /^# (.+)$/.exec(template[0])?.[1];
  requireThat(title, "has no title in its header template");
  const firstSection = template.findIndex((line) => line.startsWith("## "));
  requireThat(firstSection > 0, "has no sections in its header template");
  const labels = template.slice(1, firstSection).map((line) => {
    const label = /^- \*\*([^*]+):\*\* \S/.exec(line)?.[1];
    requireThat(label, `has a malformed header line "${line}"`);
    return label;
  });
  const sections = template.filter((line) => line.startsWith("## ")).map((line) => line.slice(3));
  return { title, labels, sections };
};

const quoted = (text) => [...text.matchAll(/`([^`]+)`/g)].map(([, value]) => value);

// Allowed values are the quoted words in sentences that say what to write. Other
// sentences quote evidence files and calls.
const parseRule = (label, rule) => {
  const instructions = rule
    .split(/(?<=\.)\s+(?=[A-Z])/)
    .filter((sentence) => /^(?:Use|Write|Record)\b/.test(sentence));
  const isUrlForm = (value) => value.startsWith("*.");
  const values = [...new Set(instructions.flatMap(quoted))].filter((value) => !isUrlForm(value));
  const choices = instructions.find((sentence) => quoted(sentence).length > 0) ?? "";
  return {
    label,
    values,
    urlForms: [...new Set(quoted(rule).filter(isUrlForm))],
    // True when the rule offers the quoted values and nothing else.
    valuesOnly:
      values.length > 0 &&
      choices.replace(/`[^`]+`/g, "").replace(/\b(?:Use|Write|Record|or)\b|[\s,.]/g, "") === "",
    withPackageName:
      /Write `([^`]+)` with the package name in parentheses/.exec(rule)?.[1] ?? null,
    isUtcTimestamp: rule.includes("Write UTC ISO 8601"),
  };
};

const parseFieldRules = (lines) => {
  const rules = [];
  for (const line of lines) {
    const start = /^- \*\*([^*]+):\*\* (.+)$/.exec(line);
    if (start) rules.push({ label: start[1], text: start[2] });
    else if (line.trim() !== "") {
      requireThat(rules.length > 0 && line.startsWith("  "), `has a malformed field rule "${line}"`);
      rules.at(-1).text += ` ${line.trim()}`;
    }
  }
  return rules.map(({ label, text }) => parseRule(label, text));
};

// The names the detection guide allows for Convex features.
const parseFeatures = (lines) => {
  const start = lines.indexOf("| Evidence | Log as |");
  requireThat(start >= 0, "has no detection table");
  const features = [];
  for (const line of lines.slice(start + 2)) {
    if (line.trim() === "") break;
    const names = /^\| .+ \| ([^|;]+)(?:;[^|]*)? \|$/.exec(line)?.[1];
    requireThat(names, `has a malformed detection row "${line}"`);
    features.push(...names.split(", "));
  }
  requireThat(features.length > 0, "lists no Convex features");
  return [...new Set(features)];
};

export const parseLogFormat = (text) => {
  const { title, labels, sections } = parseTemplate(sectionLines(text, "Header format"));
  const fields = parseFieldRules(sectionLines(text, "Field rules"));
  const features = parseFeatures(sectionLines(text, "Convex detection guide"));
  requireThat(isUnique(labels), "repeats a header label");
  requireThat(
    labels.join("\n") === fields.map(({ label }) => label).join("\n"),
    "has field rules that do not match its header labels",
  );
  const cutoff = /\bbefore (\d{4}-\d{2}-\d{2}), the first day of Build Break\b/.exec(
    text.replace(/\s+/g, " "),
  )?.[1];
  requireThat(cutoff, "has no event cutoff date");
  return { title, fields, sections, features, cutoff };
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const readIfPresent = async (file) => {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

const readReferences = async (root) => {
  const problems = [];
  const sources = [];
  const parsed = {};
  for (const [key, file, parse] of [
    ["partners", partnersPath, parseCatalog],
    ["logFormat", logFormatPath, parseLogFormat],
  ]) {
    const bytes = await readIfPresent(path.join(root, file));
    if (bytes === null) {
      problems.push({ code: "missing_reference", path: file, message: "is not installed" });
      continue;
    }
    sources.push({ path: file, sha256: sha256(bytes) });
    try {
      parsed[key] = parse(bytes.toString("utf8"));
    } catch (error) {
      problems.push({ code: "unparseable_reference", path: file, message: error.message });
    }
  }
  return { contract: problems.length > 0 ? null : { ...parsed, sources }, problems };
};

const code = (values) => values.map((value) => `\`${value}\``).join(", ") || "—";

const otherText = ({ valuesOnly, withPackageName, isUtcTimestamp }) => {
  if (withPackageName) return `Only \`${withPackageName}\` takes more: the package name in parentheses`;
  if (valuesOnly) return "No";
  return isUtcTimestamp ? "UTC ISO 8601 time" : "Yes, under the reference's rule";
};

export const renderSnapshot = ({ partners, logFormat, sources }) =>
  [
    "# Build Break contract snapshot",
    "",
    `Role: \`${snapshotRole}\``,
    "",
    "Generated from the installed Build Break references to show when they change. The references are the only authority; nothing may read partner ids or log rules from this file.",
    "",
    `When a reference changes, review the change, then run \`${regenerateCommand}\`. Do not edit this file by hand.`,
    "",
    "## Sources",
    "",
    "| Path | SHA-256 |",
    "| --- | --- |",
    ...sources.map((source) => `| \`${source.path}\` | \`${source.sha256}\` |`),
    "",
    "## Event cutoff",
    "",
    `\`${logFormat.cutoff}\``,
    "",
    "## Partners",
    "",
    "| id | Partner |",
    "| --- | --- |",
    ...partners.map(({ id, name }) => `| ${id} | ${name} |`),
    "",
    "## Log header",
    "",
    `Title: \`${logFormat.title}\`. The labels keep this order.`,
    "",
    "| # | Label | Exact values | URL forms | Other text |",
    "| --- | --- | --- | --- | --- |",
    ...logFormat.fields.map(
      (field, index) =>
        `| ${index + 1} | ${field.label} | ${code(field.values)} | ${code(field.urlForms)} | ${otherText(field)} |`,
    ),
    "",
    "## Log sections",
    "",
    ...logFormat.sections.map((section, index) => `${index + 1}. ${section}`),
    "",
  ].join("\n");

const snapshotProblems = (contract, snapshot) => {
  const report = (problemCode, message, file = snapshotPath) => ({
    code: problemCode,
    path: file,
    message: `${message}; review it, then run ${regenerateCommand}`,
  });
  if (snapshot === null) return [report("missing_vector", "does not exist")];
  const changed = contract.sources.filter(
    (source) => !snapshot.includes(`| \`${source.path}\` | \`${source.sha256}\` |`),
  );
  if (changed.length > 0) {
    return changed.map((source) =>
      report("stale_vector", `does not match the digest in ${snapshotPath}`, source.path),
    );
  }
  return snapshot === renderSnapshot(contract)
    ? []
    : [report("stale_vector", "differs from the installed references")];
};

// `contract` comes only from the installed references, and is null when either
// one is missing or unreadable. Any problem blocks Build Break work.
export const readBuildBreakContract = async (root) => {
  const { contract, problems } = await readReferences(root);
  if (contract === null) return { contract, problems };
  const snapshot = await readIfPresent(path.join(root, snapshotPath));
  return { contract, problems: snapshotProblems(contract, snapshot?.toString("utf8") ?? null) };
};

export const regenerateSnapshot = async (root) => {
  const { contract, problems } = await readReferences(root);
  if (contract === null) return { changed: false, problems };
  const target = path.join(root, snapshotPath);
  const next = renderSnapshot(contract);
  if ((await readIfPresent(target))?.toString("utf8") === next) return { changed: false, problems };
  await mkdir(path.dirname(target), { recursive: true });
  const draft = `${target}.${process.pid}.tmp`;
  await writeFile(draft, next);
  await rename(draft, target);
  return { changed: true, problems };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const regenerate = process.argv.includes("--regenerate");
  const result = await (regenerate ? regenerateSnapshot : readBuildBreakContract)(root);
  if (result.problems.length > 0) {
    console.error(result.problems.map((item) => `${item.code}: ${item.path} ${item.message}`).join("\n"));
    process.exitCode = 1;
  } else if (regenerate) {
    console.log(`${snapshotPath} ${result.changed ? "regenerated" : "is already current"}`);
  } else {
    console.log("Build Break contract verified");
  }
}
