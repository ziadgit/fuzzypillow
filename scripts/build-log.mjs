// Lints hackathon.md against the installed Build Break references and scans it
// for private data (BR-08). It only reads. Messages never repeat log text that
// the scan would flag, so the output is safe to share.
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildBreakContract } from "./build-break-contract.mjs";

export const logPath = "hackathon.md";

const personName = String.raw`\p{Lu}(?:['’]\p{Lu})?(?:c\p{Lu})?\p{Ll}+(?:-\p{Lu}\p{Ll}+)?(?!\p{L})`;
const fullName = String.raw`(?<name>${personName}(?:\s+\p{Lu}\.)?(?:\s+${personName}){1,2})`;

// Earlier kinds win: a match is blanked before the next kind is scanned.
const privateShapes = [
  ["secret", "a secret or record id", [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    /\b(?:sk|pk|rk)[-_][\w-]{16,}/g,
    /\b(?:gh[pousr]_|github_pat_|glpat-|npm_|whsec_|xox[a-z]-)[\w-]{8,}/g,
    /\bAKIA[A-Z0-9]{16}\b/g,
    /\bAIza[\w-]{30,}/g,
    /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g,
    /\b(?:prod|dev|preview):[\w:-]+\|\S+/g,
    /https?:\/\/[0-9a-f]{32}@\S+/g,
    /(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{32,}/g,
    /\b(?=[a-z]*\d)(?=\d*[a-z])(?:[a-z0-9]{31,32}|[0-9a-f]{64})\b/g,
  ]],
  ["credential", "a credential", [
    /\bhttps?:\/\/[^\s/@]+:[^\s/@]+@\S+/g,
    /\b(?:Bearer|Basic) (?=\S*\d)[\w.+/=-]{8,}/g,
    /\b(?:Set-)?Cookie:[ \t]*[\w.-]+=\S+/gi,
    /\b\w*(?:password|passwd|secret|token|api[_ -]?key|_key|_dsn)["'`]?[ \t]*=[ \t]*["'`]?[^\s"'`]{4,}/gi,
    /\b\w*(?:password|passwd|secret|token|api[_ -]?key|_key|_dsn)["'`]?:[ \t]*["'`]?(?=\S*\d)[^\s"'`]{6,}/gi,
  ]],
  ["address", "an email address, street address, or location", [
    /[^\s@<>()[\]"'`,;:]+@(?!\d+\.\d+\.\d+)(?:[\p{L}\d-]+\.)+\p{L}{2,}/gu,
    /\b\d{1,5}[ \t]+(?:[A-Z][\w'’.-]*\s+){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Square|Terrace|Highway)\b/g,
    /(?<![\w.])-?\d{1,3}\.\d{4,}[ \t]*,[ \t]*-?\d{1,3}\.\d{4,}/g,
  ]],
  ["phone", "a phone number", [
    /(?<![\w+])\+\d(?:[ ().-]{0,2}\d){7,14}(?!\d)/g,
    /(?<![\w./-])(?:\(\d{3}\)[ ]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])/g,
  ]],
  ["private_host", "a private host", [
    /\bhttps?:\/\/[^\s/.:]+(?=[/:\s)`]|$)/g,
    /\blocalhost:\d+/g,
    /(?<![\w.])(?:(?:10|127)\.\d{1,3}|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}(?!\.?\w)/g,
    /(?<![\w./-])(?:[a-z0-9-]+\.)+(?:local|internal|lan|corp|intranet|localdomain)\b(?!\.?\w)/gi,
    /(?<=https?:\/\/)(?:[a-z0-9-]+\.)+(?:local|internal|lan|corp|intranet|localdomain)\b(?!\.?\w)/gi,
  ]],
  ["sourced_name", "a person's name taken from a message", [
    new RegExp(String.raw`\bFrom:\**\s*["'“]?(?<name>${personName}(?:\s+${personName})*)`, "gu"),
    new RegExp(String.raw`${fullName}["'”]?\s+<`, "gu"),
    new RegExp(String.raw`\b(?:[Ee]?-?[Mm]ail|[Mm]essage|[Rr]eply|[Ll]etter|[Nn]ote|[Tt]ext)\s+(?:sent\s+)?(?:from|by)\s+["'“]?${fullName}`, "gu"),
    new RegExp(String.raw`${fullName}\s+(?:replied|emailed|messaged|texted|wrote:)`, "gu"),
  ]],
];

// `knownNames` are product names, such as partners, that look like a person's.
export const scanPrivateData = (text, knownNames = []) => {
  const problems = new Map();
  let remaining = text;
  for (const [kind, description, patterns] of privateShapes) {
    for (const pattern of patterns) {
      remaining = remaining.replace(pattern, (match, ...rest) => {
        const groups = typeof rest.at(-1) === "object" ? rest.pop() : {};
        const offset = rest.at(-2);
        const name = groups?.name?.replace(/\s+/g, " ");
        if (name && knownNames.some((known) => name === known || name.startsWith(`${known} `))) {
          return match;
        }
        const line = text.slice(0, offset).split("\n").length;
        problems.set(`${kind}:${line}`, {
          code: `private_${kind.replace("private_", "")}`,
          path: logPath,
          line,
          message: `contains what looks like ${description}`,
        });
        return match.replace(/[^\n]/g, " ");
      });
    }
  }
  return [...problems.values()].sort((left, right) => left.line - right.line);
};

const parseSections = (text) => {
  const sections = [{ title: null, line: 1, lines: [] }];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const title = /^## (.+?)\s*$/.exec(line)?.[1];
    if (title) sections.push({ title, line: index + 1, lines: [] });
    else sections.at(-1).lines.push({ line: index + 1, text: line });
  }
  return sections;
};

// Reads `- **Label:** value` items, joining indented continuation lines.
const parseItems = (lines, report) => {
  const items = [];
  for (const { line, text } of lines) {
    const item = /^- \*\*([^*]+):\*\*(.*)$/.exec(text);
    if (item) items.push({ line, label: item[1], value: item[2].trim() });
    else if (/^\s+\S/.test(text) && items.length > 0) items.at(-1).value += ` ${text.trim()}`;
    else if (text.trim() !== "") report(line, "stray_text", "is not a labelled item");
  }
  return items;
};

// One header field's line and value, or null when the log lacks it.
export const readLogField = (text, label) =>
  parseItems(parseSections(text)[0].lines, () => {}).find((item) => item.label === label) ?? null;

const parseTime = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 19) === value.slice(0, 19)
    ? time.getTime()
    : null;
};
const isDate = (value) => parseTime(`${value}T00:00:00Z`) !== null;

const publicUrl = (value) => {
  if (!/^https:\/\/[^\s@]+$/.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  const isPublic =
    /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(url.hostname) && scanPrivateData(value).length === 0;
  return isPublic ? url : null;
};

const isList = (value, isItem) => {
  const items = value.split(", ");
  return new Set(items).size === items.length && items.every(isItem);
};

const packageName = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;

// What each field accepts besides the reference's exact values.
const fieldRules = {
  Project: [(value) => value !== "", "the product name"],
  "What it does": [
    (value) => /^\S.*\.$/.test(value) && !/[.!?]\s+\p{Lu}/u.test(value),
    "one sentence",
  ],
  "Live app": [(value) => publicUrl(value) !== null, "one public https URL"],
  Repo: [
    (value) =>
      publicUrl(value) !== null && /^https:\/\/[^/]+(?:\/[\w.-]+){2,}$/.test(value) && !value.endsWith(".git"),
    "a normalized public https remote URL",
  ],
  "Convex deployment": [
    (value, { urlForms }) => {
      const url = publicUrl(value);
      return (
        url !== null && value === url.origin && urlForms.some((form) => url.hostname.endsWith(form.slice(1)))
      );
    },
    "a public Convex deployment URL",
  ],
  Components: [(value) => isList(value, (item) => packageName.test(item)), "package names, once each"],
  "Partner stack": [
    (value, _field, { partners }) => {
      const order = value.split(", ").map((id) => partners.findIndex((partner) => partner.id === id));
      return order.every((position, index) => position >= 0 && (index === 0 || position > order[index - 1]));
    },
    "catalog partner ids, once each, in catalog order",
  ],
  "Convex features": [
    (value, _field, { logFormat }) => isList(value, (item) => logFormat.features.includes(item)),
    "feature names from the detection guide, once each",
  ],
  "AI models": [
    (value) => isList(value, (item) => /^[\w@][\w.:/@-]*(?: \([^(),]+\))?$/.test(item)),
    "model ids, once each",
  ],
};

const fieldProblem = (value, field, contract) => {
  const { values, valuesOnly, withPackageName, isUtcTimestamp } = field;
  const quoted = values.map((item) => `\`${item}\``);
  if (isUtcTimestamp) return parseTime(value) === null ? "must be a UTC ISO 8601 time" : null;
  if (withPackageName) {
    const other = /^(.+) \(([^()]+)\)$/.exec(value);
    if (other?.[1] === withPackageName && packageName.test(other[2])) return null;
    if (values.includes(value) && value !== withPackageName) return null;
    return `must be ${quoted.join(", ")}, with a package name in parentheses after \`${withPackageName}\``;
  }
  if (values.includes(value)) return null;
  if (valuesOnly) return `must be ${quoted.join(", ")}`;
  const rule = fieldRules[field.label];
  if (!rule) return "has no lint rule; the reference added a field";
  const [accepts, description] = rule;
  const mixesValue = value.split(", ").some((item) => values.includes(item));
  return accepts(value, field, contract) && !mixesValue ? null : `must be ${[description, ...quoted].join(" or ")}`;
};

const orderProblems = (items, expected, report, noun, endLine) => {
  const seen = new Set();
  const known = [];
  for (const { line, label } of items) {
    if (!expected.includes(label)) report(line, `unknown_${noun}`, `is not a ${noun} the format has`);
    else if (seen.has(label)) report(line, `repeated_${noun}`, `repeats ${label}`);
    else known.push({ line, label });
    seen.add(label);
  }
  for (const label of expected) {
    if (!seen.has(label)) report(endLine, `missing_${noun}`, `needs ${label} before this line`);
  }
  const inOrder = expected.filter((label) => seen.has(label));
  const moved = known.find(({ label }, index) => label !== inOrder[index]);
  if (moved) report(moved.line, `misplaced_${noun}`, `has ${moved.label} out of order`);
};

const quoteFile = (file, knownNames) =>
  scanPrivateData(file, knownNames).length > 0 ? "a file" : `\`${file}\``;

const lintHeader = (items, contract, report) => {
  const values = new Map(items.map((item) => [item.label, item]));
  for (const field of contract.logFormat.fields) {
    const item = values.get(field.label);
    const problem = item && fieldProblem(item.value, field, contract);
    if (problem) report(item.line, "field_value", `${field.label} ${problem}`);
  }
  const deployment = values.get("Convex deployment");
  const isLive = publicUrl(values.get("Live app")?.value ?? "") !== null;
  if (deployment?.value === "unknown" && !isLive) {
    report(deployment.line, "field_value", "Convex deployment is `unknown` without a live app");
  }
  if (deployment?.value === "not deployed" && isLive) {
    report(deployment.line, "field_value", "Convex deployment must be a URL or `unknown` while the app is live");
  }
  const updated = values.get("Last updated");
  const started = parseTime(values.get("Started")?.value ?? "");
  const updatedTime = parseTime(updated?.value ?? "");
  if (started !== null && updatedTime !== null && started > updatedTime) {
    report(updated.line, "field_value", "Last updated is before Started");
  }
  return values;
};

const lintEvidence = async (section, stack, contract, existsNow, report) => {
  const items = parseItems(section.lines, report);
  const names = (stack?.value ?? "")
    .split(", ")
    .map((id) => contract.partners.find((partner) => partner.id === id)?.name)
    .filter(Boolean);
  orderProblems(items, names, report, "partner", section.line);
  for (const { line, value } of items) {
    const match = /^(\S.*?) \((`[^`]+`(?:, `[^`]+`)*)\)\.?$/.exec(value);
    if (!match) {
      report(line, "partner_evidence", "must say what the app does, then end with files in backticks inside parentheses");
      continue;
    }
    for (const [, file] of match[2].matchAll(/`([^`]+)`/g)) {
      if (!(await existsNow(file))) {
        report(line, "missing_file", `names ${quoteFile(file)}, which does not exist`);
      }
    }
  }
};

const filePattern =
  /^(?!\/|https?:)(?:[\w.@()[\]-]+\/)*(?:[\w.()[\]-]+\.(?:[cm]?[jt]sx?|resi?|json|md|css|html|ya?ml|toml|sh)|(?<=\/))$/;

const parseEntries = (section, cutoff, report) => {
  const entries = [];
  for (const { line, text } of section.lines) {
    if (text.startsWith("#")) {
      const heading = /^### (?:(before Build Break)|(\d{4}-\d{2}-\d{2})(?: - (?:(working tree)|([0-9a-f]{7,12})))?)$/.exec(text);
      const [, before, date, workingTree, sha] = heading ?? [];
      const isValid = Boolean(before) || (date !== undefined && isDate(date));
      if (!isValid) {
        report(line, "entry_heading", "must be a UTC date with a short SHA or `working tree`, a date alone without Git, or `before Build Break`");
      } else if (date && date < cutoff) {
        report(line, "entry_heading", `is dated before ${cutoff}; group it under \`before Build Break\``);
      }
      entries.push({ line, isValid, before: Boolean(before), date, workingTree: Boolean(workingTree), sha, heading: text, body: [] });
    } else if (entries.length > 0) entries.at(-1).body.push({ line, text });
    else if (text.trim() !== "") report(line, "stray_text", "comes before the first entry");
  }
  return entries;
};

// The log's parts for comparison. It reports nothing; `lintBuildLog` does that.
export const readLog = (text, { logFormat }) => {
  const [header, ...sections] = parseSections(text);
  const [evidence, log] = logFormat.sections.map((title) => sections.find((section) => section.title === title));
  const ignore = () => {};
  return {
    fields: parseItems(header.lines, ignore),
    evidence: parseItems(evidence?.lines ?? [], ignore),
    entries: parseEntries(log ?? { lines: [] }, logFormat.cutoff, ignore),
  };
};

const lintEntries = async (entries, { existsNow, readCommit, report }) => {
  const shas = new Set();
  let previous = null;
  for (const [index, entry] of entries.entries()) {
    const { line, date, sha } = entry;
    let commit = null;
    if (sha) {
      if (shas.has(sha)) report(line, "repeated_entry", "repeats an earlier entry's commit");
      shas.add(sha);
      commit = readCommit?.(sha) ?? null;
      if (!commit) report(line, "unknown_commit", "names a commit that is not in this branch's history");
      else if (new Date(commit.time).toISOString().slice(0, 10) !== date) {
        report(line, "entry_heading", "has a date that is not its commit's UTC date");
      }
    } else if (date && !entry.workingTree && readCommit) {
      report(line, "entry_heading", "needs a short SHA or `working tree`, because Git history exists");
    }
    if (entry.before && index > 0) report(line, "entry_order", "must be the first entry");
    if (date && entry.isValid) {
      const time = commit?.time ?? null;
      const isEarlier =
        previous &&
        (date < previous.date ||
          (date === previous.date && time !== null && previous.time !== null && time < previous.time));
      if (isEarlier) report(line, "entry_order", "is older than the entry above it");
      previous = { date, time };
    }
    entry.time = commit?.time ?? null;

    const body = entry.body.map(({ text }) => text).join("\n");
    if (body.trim() === "") {
      report(line, "empty_entry", "has no summary");
      continue;
    }
    let fileCount = 0;
    for (const { line: bodyLine, text } of entry.body) {
      for (const [, token] of text.matchAll(/`([^`]+)`/g)) {
        if (!filePattern.test(token)) continue;
        fileCount += 1;
        // An entry's files are the ones its commit had; later renames are fine.
        if (sha && !commit) continue;
        const exists = commit ? commit.files.has(token.replace(/\/$/, "")) : await existsNow(token);
        if (!exists) {
          const when = commit ? "was not in the entry's commit" : "does not exist";
          report(bodyLine, "missing_file", `names ${quoteFile(token)}, which ${when}`);
        }
      }
    }
    if (fileCount === 0) report(line, "entry_files", "names no implementing file");
  }
};

// `existsNow(file)` checks the working tree. `readCommit(sha)` returns a commit's
// time and paths, or null when it is unknown; it is null itself without Git.
export const lintBuildLog = async ({ text, contract, existsNow, readCommit }) => {
  const problems = [];
  const report = (line, code, message) => problems.push({ code, path: logPath, line, message });
  const { title, fields, sections: sectionTitles, cutoff } = contract.logFormat;
  const [header, ...sections] = parseSections(text);
  const endLine = text.trimEnd().split("\n").length;

  const first = header.lines.find((line) => line.text.trim() !== "");
  const isHeading = first?.text.startsWith("# ");
  if (first?.text.trimEnd() !== `# ${title}`) report(first?.line ?? 1, "title", `must start with \`# ${title}\``);
  const items = parseItems(header.lines.filter((line) => !isHeading || line !== first), report);
  orderProblems(items, fields.map(({ label }) => label), report, "label", sections[0]?.line ?? endLine);
  const values = lintHeader(items, contract, report);

  orderProblems(
    sections.map((section) => ({ line: section.line, label: section.title })),
    sectionTitles,
    report,
    "section",
    endLine,
  );
  const [evidence, log] = sectionTitles.map((name) => sections.find((section) => section.title === name));
  if (evidence) {
    await lintEvidence(evidence, values.get("Partner stack"), contract, existsNow, report);
  }
  if (log) {
    const entries = parseEntries(log, cutoff, report);
    if (entries.length === 0) report(log.line, "empty_log", "has no entries");
    await lintEntries(entries, { existsNow, readCommit, report });
    const updated = values.get("Last updated");
    const latest = Math.max(...entries.map(({ time }) => time ?? -Infinity));
    if (updated && parseTime(updated.value) !== null && parseTime(updated.value) < latest) {
      report(updated.line, "field_value", "Last updated is before the latest logged commit");
    }
  }
  return problems.sort((left, right) => left.line - right.line);
};

// Compares exact names, so a wrong letter case fails on every file system, and
// `..` never matches.
const createExistsNow = (root) => async (file) => {
  let directory = root;
  for (const part of file.replace(/\/$/, "").split("/")) {
    const names = await readdir(directory).catch(() => []);
    if (!names.includes(part)) return false;
    directory = path.join(directory, part);
  }
  return true;
};

const createReadCommit = (root) => {
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 2 ** 26 });
    return result.status === 0 ? result.stdout : null;
  };
  if (git("rev-parse", "--verify", "HEAD") === null) return null;
  return (sha) => {
    if (git("merge-base", "--is-ancestor", sha, "HEAD") === null) return null;
    const time = Date.parse(git("show", "-s", "--format=%cI", sha).trim());
    const files = git("ls-tree", "-r", "-t", "--name-only", "-z", sha).split("\0");
    return { time, files: new Set(files) };
  };
};

export const productNames = ({ partners, logFormat }) => [
  ...partners.map(({ name }) => name),
  ...logFormat.fields.flatMap(({ values }) => values),
];

export const checkBuildLog = async (root) => {
  const { contract, problems } = await readBuildBreakContract(root);
  let text;
  try {
    text = await readFile(path.join(root, logPath), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [...problems, { code: "missing_log", path: logPath, line: 1, message: "does not exist" }];
  }
  const found = scanPrivateData(text, contract ? productNames(contract) : []);
  // A drifted reference blocks the lint, but never the scan.
  if (problems.length > 0) return [...problems, ...found];
  const linted = await lintBuildLog({
    text,
    contract,
    existsNow: createExistsNow(root),
    readCommit: createReadCommit(root),
  });
  return [...linted, ...found].sort((left, right) => left.line - right.line);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problems = await checkBuildLog(root);
  if (problems.length > 0) {
    const place = (item) => (item.line ? `${item.path}:${item.line}` : item.path);
    console.error(problems.map((item) => `${place(item)} ${item.code}: ${item.message}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`${logPath} verified`);
  }
}
