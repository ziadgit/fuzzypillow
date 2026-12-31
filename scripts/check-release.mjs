// Runs the local checks, then reports every release gate (BR-13). It makes no
// request, opens no `.env` file, and changes nothing in Git. A gate that needs
// evidence this check cannot see is `unknown`, never `pass`.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildBreakContract } from "./build-break-contract.mjs";
import { createGit, findNewEvidence, isProductFile } from "./build-log-update.mjs";
import { checkBuildLog, logPath, readLogField } from "./build-log.mjs";
import { checkPartnerProof } from "./partner-proof.mjs";
import { checkReadinessRecord, isDate, parseReadinessRecord, readinessPath } from "./readiness-record.mjs";

const maxDetails = 5;
const fixturePath = "fixtures/approved-50-v1.json";
const privacyPath = "docs/legal/privacy-terms-skeleton.md";
const starterFiles = ["convex/starterPost.ts", "scripts/starter-runner.mjs"];
const hostFiles = ["vercel.json", "netlify.toml"];

const releaseCommand =
  /\b(?:git\s+(?:\S+\s+)*?(?:commit|push|tag)|gh\s+(?:release|pr|repo)|(?:npm|pnpm|yarn)\s+(?:publish|version)|convex\s+(?:dev|deploy|run|import|env)|vercel|netlify|wrangler|curl|wget|npx|(?:pnpm|yarn)\s+dlx)\b/;

// The package scripts a command starts, with npm's own pre and post scripts.
export const reachableScripts = (scripts, start) => {
  const found = new Set();
  const visit = (name) => {
    if (found.has(name) || !scripts[name]) return;
    found.add(name);
    visit(`pre${name}`);
    visit(`post${name}`);
    for (const [, run, test] of scripts[name].matchAll(/\bnpm\s+(?:run(?:-script)?\s+([\w:.-]+)|(test|t)\b)/g)) {
      visit(run ?? (test && "test"));
    }
  };
  visit(start);
  return [...found];
};

export const isReleaseReady = (gates) =>
  gates.length > 0 && gates.every(({ status }) => status === "pass" || status === "warning");

const describe = (item) =>
  `${item.line ? `${item.path}:${item.line}` : item.path} ${item.code}: ${item.message}`;

// `git@host:owner/name.git` and `https://host/owner/name.git` name one address.
const publicRemote = (remote) => {
  const match = /^(?:https:\/\/|git@|ssh:\/\/git@)(github\.com)[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote);
  return match ? `https://${match[1]}/${match[2]}` : null;
};

// The builder's dated confirmations live in the private record's builderSupplier
// block. Each gate reads its own entry; the entry's facts must agree with this check.
const builderConfirmations = [
  {
    id: "repository_visibility",
    key: "repositoryVisibility",
    factProblem: (entry, record, facts) =>
      entry.value !== "public"
        ? "the builder confirmed a value other than public"
        : facts.remote === record.repository?.url
          ? null
          : "the public origin remote does not match the record's repository address",
  },
  {
    id: "live_app",
    key: "liveApp",
    factProblem: (entry, record) =>
      entry.url === record.candidate?.publicUrl ? null : "the confirmed address is not the authorized public address",
  },
  {
    id: "partner_wiring",
    key: "partnerWiring",
    factProblem: (entry, record, facts) =>
      facts.partnerProblems.length > 0
        ? "the Build Break partner proof is incomplete"
        : facts.proven.includes(record.buildBreak?.partner?.id)
          ? null
          : "the selected partner is not proven in the repository",
  },
];

export const builderGates = (record, facts) => {
  const supplier = isObject(record?.builderSupplier) ? record.builderSupplier : {};
  const candidate = record?.candidate ?? {};
  const authorizedOn = record?.authorization?.granted?.authorizationDate;
  const mismatched = [];
  const gates = builderConfirmations.map(({ id, key, factProblem }) => {
    const unknown = (detail) => ({ id, status: "unknown", details: [detail] });
    const entry = supplier[key];
    if (!isObject(entry)) return unknown("the private readiness record holds no builder confirmation");
    if (isText(entry.releaseCommit) && entry.releaseCommit !== candidate.releaseCommit) {
      mismatched.push({ id, commit: entry.releaseCommit, expected: candidate.releaseCommit });
      return { id, status: "fail", details: [`the builder confirmation names ${entry.releaseCommit}, not the candidate`] };
    }
    if (entry.status !== "pass") return unknown("the builder has not confirmed this as a pass");
    if (!isText(entry.releaseCommit)) return unknown("the builder confirmation names no release commit");
    if (!isDate(entry.confirmedOn)) return unknown("the builder confirmation is undated");
    if (isDate(authorizedOn) && entry.confirmedOn < authorizedOn) {
      return unknown(`the builder confirmation of ${entry.confirmedOn} predates the authorization of ${authorizedOn}`);
    }
    const problem = factProblem(entry, record, facts);
    if (problem) return { id, status: "fail", details: [problem] };
    return { id, status: "pass", details: [`builder confirmed on ${entry.confirmedOn} for ${entry.releaseCommit}`] };
  });
  return { gates, mismatched };
};

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const readBytes = (root, file) => {
  try {
    return readFileSync(path.join(root, file));
  } catch {
    return null;
  }
};

const runLocalChecks = (root) =>
  spawnSync("npm", ["run", "check"], { cwd: root, stdio: "inherit" }).status === 0;

export const readReleaseGates = async (root, runChecks = runLocalChecks) => {
  const git = createGit(root);
  const gates = [];
  const add = (id, status, details) => gates.push({ id, status, details: [details].flat() });
  const read = (file) => readFile(path.join(root, file), "utf8").catch(() => null);
  const isFile = async (file) => stat(path.join(root, file)).then((info) => info.isFile() && info.size > 0, () => false);
  const missing = async (files) => {
    const results = await Promise.all(files.map(isFile));
    return files.filter((_, index) => !results[index]);
  };

  // Scripts are read before any runs, so a deploy command is never started.
  const { scripts = {} } = JSON.parse((await read("package.json")) ?? "{}");
  const reachable = [...new Set(["check", "check:release"].flatMap((name) => reachableScripts(scripts, name)))];
  const unsafe = reachable.filter((name) => releaseCommand.test(scripts[name]));
  const isSafe = unsafe.length === 0 && Boolean(scripts.check);
  const head = git("rev-parse", "HEAD")?.trim() ?? "";
  if (isSafe) {
    add("commands", "pass", "no local check runs a commit, push, deploy, or publish command");
    const passed = await runChecks(root);
    add("local_checks", passed ? "pass" : "fail", passed ? "npm run check passed" : "npm run check failed; see its output above");
  } else {
    const reasons = unsafe.map((name) => `package script ${name} runs a release or network command`);
    add("commands", "fail", reasons.length > 0 ? reasons : "package.json has no check script");
    add("local_checks", "fail", "npm run check was not started");
  }

  const isStable = git("rev-parse", "HEAD")?.trim() === head;
  if (!/^[0-9a-f]{40}$/.test(head)) add("commit", "fail", "there is no full release commit SHA");
  else add("commit", isStable ? "pass" : "fail", isStable ? head : "HEAD changed while the checks ran");

  const status = git("status", "--porcelain", "--untracked-files=normal");
  const dirty = (status ?? "").split("\n").filter(Boolean);
  if (status === null) add("clean_tree", "fail", "the Git status cannot be read");
  else add("clean_tree", dirty.length > 0 ? "fail" : "pass", dirty.length > 0 ? dirty.map((line) => `not committed: ${line.slice(3)}`) : "nothing is uncommitted");

  const log = await read(logPath);
  const remote = publicRemote(git("remote", "get-url", "origin")?.trim() ?? "");
  const repo = log === null ? null : readLogField(log, "Repo")?.value;
  if (remote === null) add("repository", "fail", "the origin remote is not a GitHub repository address");
  else add("repository", remote === repo ? "pass" : "fail", remote === repo ? remote : `the ${logPath} Repo field does not match the origin remote`);

  const { contract, problems } = await readBuildBreakContract(root);
  add("build_break_contract", problems.length > 0 ? "fail" : "pass", problems.length > 0 ? problems.map(describe) : "the installed references match the snapshot");

  const logProblems = await checkBuildLog(root);
  add("build_log", logProblems.length > 0 ? "fail" : "pass", logProblems.length > 0 ? logProblems.map(describe) : `${logPath} follows the format and has no private data`);

  if (log === null || problems.length > 0) {
    add("log_freshness", "fail", `needs ${logPath} and a current contract`);
  } else {
    const { commits, uncommitted, problem } = await findNewEvidence(root, log, contract);
    const unlogged = [
      ...(problem ? [describe(problem)] : []),
      ...commits.map(({ sha, files }) => `not logged: ${sha.slice(0, 7)} (${files[0]}${files.length > 1 ? `, and ${files.length - 1} more` : ""})`),
      ...uncommitted.map(({ file }) => `not logged: ${file}`),
    ];
    add("log_freshness", unlogged.length > 0 ? "fail" : "pass", unlogged.length > 0 ? unlogged : "the log covers the latest product work");
  }

  const partners = await checkPartnerProof(root);
  const added = partners.proven.filter(({ id }) => id !== "convex");
  const names = partners.proven.map(({ id }) => id).join(", ");
  if (partners.problems.length > 0) add("partners", "fail", partners.problems.map(describe));
  else if (added.length === 0 || added.length === partners.proven.length) {
    add("partners", "fail", "the repository must use Convex and one more Build Break partner");
  } else if (added.every(({ proofs }) => proofs.every(({ use }) => use === "tooling"))) {
    add("partners", "warning", `${names}; the added partner is build tooling only and must be described that way`);
  } else add("partners", "pass", names);

  const fixture = await read(fixturePath);
  let articleCount = null;
  try {
    articleCount = JSON.parse(fixture)?.articles?.length ?? null;
  } catch {}
  add("fixture", articleCount === 50 ? "pass" : "fail", articleCount === 50 ? fixturePath : `${fixturePath} is missing or does not hold 50 articles`);

  const noStarter = [...(await missing(starterFiles)), ...(scripts["seed:local"] ? [] : ["the seed:local package script"])];
  add("starter_post", noStarter.length > 0 ? "fail" : "pass", noStarter.length > 0 ? noStarter.map((item) => `missing: ${item}`) : starterFiles);

  const noHost = await missing(hostFiles);
  const noDeployment = [
    ...(noHost.length === hostFiles.length ? [`missing: ${hostFiles.join(" or ")}`] : []),
    ...(await missing([".env.example"])).map((file) => `missing: ${file}`),
  ];
  add("deployment_files", noDeployment.length > 0 ? "fail" : "pass", noDeployment.length > 0 ? noDeployment : "host configuration and the environment template exist");

  const tracked = git("ls-files", "-z")?.split("\0") ?? [];
  const exposed = [
    ...[".env", ".env.local"].filter((file) => git("check-ignore", "-q", "--no-index", file) === null).map((file) => `not ignored: ${file}`),
    ...tracked.filter((file) => /(?:^|\/)\.env(?!\.example$)[^/]*$/.test(file)).map((file) => `tracked: ${file}`),
  ];
  add("secret_files", exposed.length > 0 ? "fail" : "pass", exposed.length > 0 ? exposed : "environment files are ignored and untracked");

  const sources = await Promise.all(tracked.filter((file) => /^src\/.+\.(?:res|[jt]sx?)$/.test(file)).map(read));
  const noRoutes = ["/privacy", "/terms"].filter((route) => !sources.some((text) => text?.includes(`"${route}"`)));
  const privacy = await read(privacyPath);
  const approvedBy = /^\|\s*Approved by\s*\|\s*([^|]*?)\s*\|/m.exec(privacy ?? "")?.[1];
  const approvedAt = /^\|\s*Approved at\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|/m.exec(privacy ?? "")?.[1];
  if (noRoutes.length > 0) add("privacy_terms", "fail", noRoutes.map((route) => `missing: the ${route} page`));
  else if (approvedBy && approvedAt) add("privacy_terms", "pass", `${privacyPath} approved by ${approvedBy} on ${approvedAt}; /privacy and /terms are routed`);
  else add("privacy_terms", "unknown", `the approval block in ${privacyPath} is not complete`);

  const recordText = await read(readinessPath);
  const builder = builderGates(parseReadinessRecord(recordText ?? "").record, {
    remote,
    proven: partners.proven.map(({ id }) => id),
    partnerProblems: partners.problems,
  });
  if (recordText === null) {
    add("readiness_record", "fail", `missing: ${readinessPath} (the private record is not written)`);
    add("deployment_authorization", "fail", "not authorized: there is no readiness record");
  } else {
    const ignored = git("check-ignore", "-q", "--no-index", readinessPath) !== null;
    const tracked = (git("ls-files", "--", readinessPath) ?? "").trim() !== "";
    const parsed = parseReadinessRecord(recordText).record;
    const record = checkReadinessRecord(recordText, {
      installed: await readBuildBreakContract(root),
      readBytes: (file) => readBytes(root, file),
    });
    const problems = [
      ...(ignored ? [] : [`${readinessPath} is not ignored by Git`]),
      ...(tracked ? [`${readinessPath} is tracked by Git`] : []),
      ...record.problems.map(describe),
    ];
    if (problems.length > 0) add("readiness_record", "fail", problems);
    else if (record.outcome === "blocked") {
      const open = Object.entries(record.gates)
        .filter(([gate, status]) => gate !== "buildBreak.eligibility.state" && !["pass", "warning"].includes(status))
        .map(([gate, status]) => `${gate} is ${status}`);
      add("readiness_record", "fail", [`${readinessPath} is blocked`, ...open]);
    } else add("readiness_record", "pass", `${readinessPath} is valid: ${record.outcome}`);

    if (builder.mismatched.length > 0) {
      add(
        "deployment_authorization",
        "fail",
        builder.mismatched.map(
          ({ id, commit, expected }) => `authorization invalidated: the builder's ${id} confirmation names ${commit}, not ${expected}`,
        ),
      );
    } else if (record.problems.length > 0) {
      add("deployment_authorization", "fail", "not authorized: the readiness record is invalid");
    } else if (record.authorization === "granted") {
      const candidate = parsed.candidate.releaseCommit;
      const diff = git("diff", "--name-only", "--no-renames", candidate, "HEAD");
      const isAncestor = git("merge-base", "--is-ancestor", candidate, "HEAD") !== null;
      if (!isAncestor || diff === null) {
        add("deployment_authorization", "fail", `the authorized commit ${candidate} is not an ancestor of HEAD`);
      } else {
        const changed = diff.split("\n").filter((file) => file && isProductFile(file));
        if (changed.length > 0) {
          add("deployment_authorization", "fail", [
            `authorization invalidated: product files changed since ${candidate}`,
            ...changed.map((file) => `changed: ${file}`),
          ]);
        } else add("deployment_authorization", "pass", `authorized commit ${candidate} is an ancestor of HEAD with no product change`);
      }
    } else if (record.authorization === "invalidated") {
      add("deployment_authorization", "fail", "authorization is invalidated and must be granted again for the new candidate");
    } else add("deployment_authorization", "fail", "not authorized: the builder has not granted it");
  }
  for (const { id, status, details } of builder.gates) add(id, status, details);
  return gates;
};

export const formatGates = (gates) =>
  gates
    .flatMap(({ id, status, details }) => {
      const rest = details.length - maxDetails;
      const shown = [...details.slice(0, maxDetails), ...(rest > 0 ? [`and ${rest} more`] : [])];
      return shown.map((detail, index) => `${(index === 0 ? status : "").padEnd(8)}${index === 0 ? `${id}: ` : "  "}${detail}`);
    })
    .join("\n");

export const checkRelease = async (root) => {
  const gates = await readReleaseGates(root);
  console.log(formatGates(gates));
  const open = gates.filter((gate) => !isReleaseReady([gate]));
  if (open.length > 0) {
    console.error(`release blocked by ${open.length} open gates: ${open.map(({ id }) => id).join(", ")}`);
    process.exitCode = 1;
  } else console.log("every release gate is closed; the builder still authorizes and performs the release");
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkRelease(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}
