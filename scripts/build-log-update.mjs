// Verifies one hackathon.md update made with the installed Build Break skill
// (BR-09). `--start` records the repository before the update; a plain run
// compares it with the result. It never edits the log and never opens a secret
// file.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildBreakContract } from "./build-break-contract.mjs";
import { checkBuildLog, logPath, productNames, readLog, scanPrivateData } from "./build-log.mjs";
import { checkPartnerProof } from "./partner-proof.mjs";

const startPath = ".artifacts/build-log-update.json";
const evidenceLabel = "Partner evidence";

// Optional locks are off so that reading the status never rewrites the index.
export const createGit = (root) => (...args) => {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return result.status === 0 ? result.stdout : null;
};

// The skill counts work on the app itself. Docs, dependency files, generated
// files, and agent tooling are not progress, and neither are tests or the
// repository's own scripts when nothing in the app changed.
export const isProductFile = (file) =>
  (/^(?:convex|src|public|fixtures|\.github\/workflows)\//.test(file) ||
    /^(?:index\.html|vercel\.json|netlify\.toml|[^/]+\.config\.[cm]?[jt]s)$/.test(file)) &&
  !/(?:^|\/)(?:_generated|__tests__|tests?|node_modules)\/|\.(?:test|spec)\.[^/]+$|\.mdx?$/.test(file);

const seconds = (time) => Math.floor(time / 1000);
const ignoreSpacing = ["-w", "--ignore-blank-lines", "--no-renames", "--no-ext-diff", "--numstat"];

// A file whose spacing alone changed is left out or counted as 0 and 0.
const changedProductFiles = (numstat) =>
  numstat
    .split("\n")
    .map((line) => /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line))
    .filter((row) => row && `${row[1]}${row[2]}` !== "00" && isProductFile(row[3]))
    .map((row) => row[3]);

const loggedCommit = (git, entry) => {
  if (entry.sha) return git("rev-parse", "--verify", "--quiet", `${entry.sha}^{commit}`)?.trim() ?? null;
  // A `working tree` entry covers everything up to the commit that added it.
  const added = git("log", "--reverse", "--format=%H", `-S${entry.heading}`, "--", logPath);
  return added?.split("\n")[0] || git("rev-parse", "HEAD")?.trim() || null;
};

// Product work the log does not cover yet, newest commit first.
export const findNewEvidence = async (root, text, contract) => {
  const git = createGit(root);
  const failed = (message) => ({ commits: [], uncommitted: [], problem: { code: "unknown_evidence", path: logPath, message } });
  const { fields, entries } = readLog(text, contract);
  const last = entries.findLast((entry) => entry.sha || entry.workingTree);
  const since = last ? loggedCommit(git, last) : null;
  if (last && (since === null || git("merge-base", "--is-ancestor", since, "HEAD") === null)) {
    return failed("has a latest entry whose commit is not in this branch's history");
  }
  const log = git("log", ...ignoreSpacing, "--format=%x00%H %cI", since ? `${since}..HEAD` : "HEAD");
  const tracked = git("diff", ...ignoreSpacing, "HEAD");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  if (log === null || tracked === null || untracked === null) return failed("cannot be compared without Git history");

  const start = entries.some((entry) => entry.before) ? Date.parse(contract.logFormat.cutoff) : -Infinity;
  const commits = log
    .split("\0")
    .slice(1)
    .map((block) => {
      const [, sha, time] = /^(\S+) (\S+)/.exec(block);
      return { sha, time: Date.parse(time), files: changedProductFiles(block) };
    })
    .filter(({ files, time }) => files.length > 0 && time >= start);

  const updated = Date.parse(fields.find(({ label }) => label === "Last updated")?.value ?? "");
  const uncommitted = [];
  for (const file of [...changedProductFiles(tracked), ...untracked.split("\0").filter(isProductFile)]) {
    const time = await lstat(path.join(root, file)).then(({ mtimeMs }) => mtimeMs, () => null);
    // An entry for uncommitted work already covers what is older than its time.
    const isLogged = last?.workingTree && (time === null || seconds(time) <= seconds(updated));
    if (!isLogged) uncommitted.push({ file, time });
  }
  return { commits, uncommitted, problem: null };
};

const secretFile = /(?:^|\/)\.env[^/]*$|\.(?:pem|key|p12|pfx)$|(?:^|\/)(?:credentials?|secrets?)(?:\.[^/]*)?$/i;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// Files are recorded by digest. Secret files and links are recorded by size and
// time only, so they are never opened.
export const captureState = async (root) => {
  const git = createGit(root);
  const listed = git("ls-files", "--cached", "--others", "--exclude-standard", "-z") ?? "";
  const local = (await readdir(root)).filter((name) => name.startsWith(".env"));
  const files = {};
  for (const file of new Set([...listed.split("\0").filter(Boolean), ...local])) {
    const target = path.join(root, file);
    const info = await lstat(target).catch(() => null);
    if (info === null) continue;
    files[file] =
      info.isFile() && !secretFile.test(file) ? sha256(await readFile(target)) : `${info.size} ${info.mtimeMs}`;
  }
  const refs = [["symbolic-ref", "-q", "HEAD"], ["rev-parse", "HEAD"], ["for-each-ref"], ["ls-files", "--stage"]];
  return {
    text: files[logPath] ? await readFile(path.join(root, logPath), "utf8") : null,
    files,
    git: sha256(refs.map((args) => git(...args)).join("\0")),
  };
};

const entryLines = ({ line, heading, body }) => {
  const lines = [{ line, text: heading }, ...body];
  while (lines.at(-1).text.trim() === "") lines.pop();
  return lines;
};

// `refreshed` names the header fields, or `Partner evidence`, whose facts
// changed. Any other changed value counts as a lost correction.
export const compareLogUpdate = ({ before, after, evidence, refreshed = [], contract }) => {
  const problems = [];
  const report = (code, message, line) => problems.push({ code, path: logPath, line, message });
  const others = Object.keys({ ...before.files, ...after.files }).filter(
    (file) => file !== logPath && before.files[file] !== after.files[file],
  );
  for (const file of others) {
    problems.push({ code: "other_file", path: file, message: `changed; an update may change only ${logPath}` });
  }
  if (before.git !== after.git) {
    problems.push({ code: "git_state", path: ".", message: "has a changed branch, ref, or index; an update may not touch Git" });
  }
  if (evidence.problem) problems.push(evidence.problem);
  if (after.text === null) report("missing_log", "does not exist");
  if (before.text === null || after.text === null || evidence.problem) return problems;

  const { commits, uncommitted } = evidence;
  const hasEvidence = commits.length + uncommitted.length > 0;
  const old = readLog(before.text, contract);
  const next = readLog(after.text, contract);
  // Redacting private data is the one change an old line may always have.
  const redacted = new Set(scanPrivateData(before.text, productNames(contract)).map(({ line }) => line));
  const itemAfter = (items, label) => items.find((item) => item.label === label);

  for (const { label, value, line } of old.fields) {
    const item = itemAfter(next.fields, label);
    // The partner check compares `Partner stack` with the repository itself.
    const mayChange =
      refreshed.includes(label) ||
      redacted.has(line) ||
      label === "Partner stack" ||
      (label === "Last updated" && hasEvidence);
    if (item?.value !== value && !mayChange) {
      report("lost_correction", `changes ${label}; restore it, or name it with --refreshed if its facts changed`, item?.line);
    }
  }
  for (const { label, value, line } of old.evidence) {
    const item = itemAfter(next.evidence, label);
    const isGone = [...value.matchAll(/`([^`]+)`/g)].some(([, file]) => !file.endsWith("/") && !after.files[file]);
    if (item && item.value !== value && !isGone && !refreshed.includes(evidenceLabel) && !redacted.has(line)) {
      report("lost_correction", `changes a ${evidenceLabel} line; restore it, or name it with --refreshed if its facts changed`, item.line);
    }
  }

  const isSame = (entry, other) => {
    const [left, right] = [entryLines(entry), other ? entryLines(other) : []];
    return left.length === right.length && left.every(({ line, text }, index) => text === right[index].text || redacted.has(line));
  };
  const added = next.entries.length - old.entries.length;
  let isRevised = false;
  for (const [index, entry] of old.entries.entries()) {
    if (isSame(entry, next.entries[index])) continue;
    // More of the same uncommitted work may extend its own entry instead.
    isRevised =
      index === old.entries.length - 1 &&
      added === 0 &&
      entry.workingTree &&
      next.entries[index]?.heading === entry.heading &&
      commits.length === 0 &&
      uncommitted.length > 0;
    if (!isRevised) report("lost_entry", `changes or removes the entry that was on line ${entry.line}`, next.entries[index]?.line);
  }

  const expected = hasEvidence && !isRevised ? 1 : 0;
  if (added < expected) report("missing_entry", "needs one new entry for product work it does not cover");
  if (added > expected) {
    const reason = expected === 0 ? "without new product work" : "where one covers the new product work";
    report("extra_entry", `adds ${added} ${added === 1 ? "entry" : "entries"} ${reason}`, next.entries.at(-1).line);
  }
  if (added === 1 && expected === 1) {
    const entry = next.entries.at(-1);
    const isNewest = uncommitted.length > 0 ? entry.workingTree : entry.sha && commits[0].sha.startsWith(entry.sha);
    if (!isNewest) {
      const label = uncommitted.length > 0 ? "`working tree`" : commits[0].sha.slice(0, 7);
      report("entry_boundary", `must label the new entry ${label}, the newest product work`, entry.line);
    }
  }
  if (hasEvidence) {
    const updated = itemAfter(next.fields, "Last updated");
    const newest = Math.max(...commits.map(({ time }) => time), ...uncommitted.map(({ time }) => time ?? -Infinity));
    if (Date.parse(updated?.value) < seconds(newest) * 1000) {
      report("stale_time", "has a Last updated time before the newest product work", updated.line);
    }
  }
  return problems;
};

export const startLogUpdate = async (root) => {
  const target = path.join(root, startPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(await captureState(root)));
};

export const verifyLogUpdate = async (root, refreshed = []) => {
  const { contract, problems } = await readBuildBreakContract(root);
  if (problems.length > 0) return problems;
  const known = [...contract.logFormat.fields.map(({ label }) => label), evidenceLabel];
  const unknown = refreshed.filter((label) => !known.includes(label));
  if (unknown.length > 0) {
    return [{ code: "unknown_label", path: logPath, message: `has no label ${unknown.join(", ")}` }];
  }
  const saved = await readFile(path.join(root, startPath), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (saved === null) {
    return [{ code: "missing_start", path: startPath, message: "does not exist; run npm run log-update:start before the update" }];
  }
  const before = JSON.parse(saved);
  const after = await captureState(root);
  const evidence = await findNewEvidence(root, before.text ?? "", contract);
  const found = [
    ...compareLogUpdate({ before, after, evidence, refreshed, contract }),
    ...(await checkBuildLog(root)),
    ...(await checkPartnerProof(root)).problems,
  ];
  const isRepeat = (item, index) =>
    found.findIndex(({ code, path: file, line, message }) =>
      code === item.code && file === item.path && line === item.line && message === item.message) < index;
  return found.filter((item, index) => !isRepeat(item, index));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--start") {
    await startLogUpdate(root);
    console.log(`recorded the repository before the ${logPath} update`);
  } else if (args.length === 0 || (args.length === 2 && args[0] === "--refreshed")) {
    const refreshed = (args[1] ?? "").split(",").map((label) => label.trim()).filter(Boolean);
    const problems = await verifyLogUpdate(root, refreshed);
    if (problems.length > 0) {
      const place = (item) => (item.line ? `${item.path}:${item.line}` : item.path);
      console.error(problems.map((item) => `${place(item)} ${item.code}: ${item.message}`).join("\n"));
      process.exitCode = 1;
    } else console.log(`${logPath} update verified`);
  } else {
    console.error('usage: build-log-update.mjs [--start | --refreshed "Label, Label"]');
    process.exitCode = 1;
  }
}
