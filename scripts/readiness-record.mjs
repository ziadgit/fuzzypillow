// Validates the PRIVATE release-readiness record (BR-03, BR-05). The record is a
// Markdown file with exactly one ```json block. The check reads only the bytes it
// is given, makes no request, and opens no environment file. The optional private
// score is validated for shape only and never reaches a gate.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildBreakContract, snapshotPath, snapshotRole } from "./build-break-contract.mjs";
import { scanPrivateData } from "./build-log.mjs";

export const readinessPath = "docs/release/build-break-readiness.md";

const gateStatuses = ["pass", "warning", "fail", "unknown"];
const authorizationStates = ["not_authorized", "granted", "invalidated"];
const gates = [
  "buildBreak.eligibility",
  "buildBreak.partner",
  "buildBreak.contract",
  "repository",
  "hosting",
  "auth",
  "privacyTerms",
  "fixture",
  "modelBudget",
  "pacing",
  "abuse",
  "localCheck",
  "productionSmoke",
];
const authorizedFields = [
  "releaseCommit",
  "publicUrl",
  "fixtureRevision",
  "providerBudgetVersion",
  "partnerEvidence",
  "privacyTextVersion",
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const at = (object, route) => route.split(".").reduce((node, key) => node?.[key], object);
const keyOf = (value) => (typeof value === "string" ? value : `${value?.path}|${value?.sha256}`);
const isRepoPath = (file) =>
  isText(file) && !path.isAbsolute(file) && !file.split("/").includes("..");

const isDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
};

const isUtcTimestamp = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) &&
  isDate(value.slice(0, 10));

export const parseReadinessRecord = (text) => {
  const blocks = [...text.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)];
  if (blocks.length !== 1) {
    return {
      record: null,
      problems: [
        { code: "malformed_record", path: readinessPath, message: `needs exactly one json block; found ${blocks.length}` },
      ],
    };
  }
  try {
    return { record: JSON.parse(blocks[0][1]), problems: [] };
  } catch {
    return {
      record: null,
      problems: [{ code: "malformed_record", path: readinessPath, message: "has a json block that is not valid JSON" }],
    };
  }
};

const validateRecord = (record, { installed, readBytes }) => {
  const problems = [];
  const report = (code, where, message) => problems.push({ code, path: where, message });
  const field = (route) => at(record, route);
  const text = (where) => {
    const ok = isText(field(where));
    if (!ok) report("missing_field", where, "is missing or empty");
    return ok;
  };
  const date = (where) => {
    const ok = isDate(field(where));
    if (!ok) report("missing_date", where, "needs a valid YYYY-MM-DD date");
    return ok;
  };
  const evidence = (where, file) => {
    if (!isText(file)) {
      report("missing_field", where, "needs an evidence path");
      return null;
    }
    if (!isRepoPath(file)) {
      report("missing_evidence", where, "needs a repository-relative path");
      return null;
    }
    const bytes = readBytes(file);
    if (bytes === null) report("missing_evidence", where, `names ${file}, which does not exist`);
    return bytes;
  };
  const gateStatus = (gate) => {
    const status = field(`${gate}.status`);
    if (!gateStatuses.includes(status)) {
      report("unknown_gate_value", `${gate}.status`, "must be pass, warning, fail, or unknown");
    }
    return status;
  };

  if (!isObject(record)) {
    report("malformed_record", "", "is not a JSON object");
    return { problems, authorization: "not_authorized", gates: {} };
  }
  if (!["blocked", "ready"].includes(record.status)) report("unknown_status", "status", "must be blocked or ready");
  text("productName");

  const commit = field("candidate.releaseCommit");
  if (text("candidate.releaseCommit") && !/^[0-9a-f]{40}$/.test(commit)) {
    report("malformed_commit", "candidate.releaseCommit", "must be a full 40-character lowercase commit SHA");
  }
  if (text("candidate.publicUrl")) {
    let url = null;
    try {
      url = new URL(field("candidate.publicUrl"));
    } catch {
      url = null;
    }
    if (url?.protocol !== "https:") report("invalid_url", "candidate.publicUrl", "must be an https address");
    else if (!url.hostname.includes(".") || /\.(?:local|internal|lan|localdomain)$/.test(url.hostname)) {
      report("private_host", "candidate.publicUrl", "must be a public host name");
    }
  }
  for (const key of ["fixtureRevision", "providerBudgetVersion", "privacyTextVersion"]) text(`candidate.${key}`);
  const partnerEvidence = field("candidate.partnerEvidence");
  if (!isObject(partnerEvidence)) {
    report("missing_field", "candidate.partnerEvidence", "needs a path and sha256");
  } else {
    const bytes = evidence("candidate.partnerEvidence.path", partnerEvidence.path);
    if (bytes && sha256(bytes) !== partnerEvidence.sha256) {
      report("digest_mismatch", "candidate.partnerEvidence.sha256", "does not match the evidence file");
    }
  }

  for (const problem of installed?.problems ?? []) report(problem.code, problem.path, problem.message);
  const contract = installed?.contract ?? null;

  const earliest = field("buildBreak.eligibility.earliestProductEvidenceAt");
  const state = field("buildBreak.eligibility.state");
  const eligibilityStatus = gateStatus("buildBreak.eligibility");
  if (!isUtcTimestamp(earliest)) {
    report("invalid_timestamp", "buildBreak.eligibility.earliestProductEvidenceAt", "needs a UTC timestamp ending in Z");
  }
  if (!["eligible", "not_eligible"].includes(state)) {
    report("unknown_eligibility_state", "buildBreak.eligibility.state", "must be eligible or not_eligible");
  }
  if (contract) {
    if (field("buildBreak.eligibility.cutoff") !== contract.cutoff) {
      report("cutoff_mismatch", "buildBreak.eligibility.cutoff", "does not match the installed event cutoff");
    }
    if (isUtcTimestamp(earliest)) {
      const [expectedStatus, expectedState] =
        earliest.slice(0, 10) >= contract.cutoff ? ["pass", "eligible"] : ["fail", "not_eligible"];
      if (eligibilityStatus !== expectedStatus || state !== expectedState) {
        report("eligibility_mismatch", "buildBreak.eligibility", "does not match the earliest product-evidence date");
      }
    }
  }

  const partner = field("buildBreak.partner.id");
  if (text("buildBreak.partner.id") && contract && !contract.partners.some(({ id }) => id === partner)) {
    report("unknown_partner", "buildBreak.partner.id", "is not in the installed partner catalog");
  }
  if (partner === "convex") report("host_as_partner", "buildBreak.partner.id", "is the host, not the additional partner");
  text("buildBreak.partner.purpose");
  text("buildBreak.partner.proofKind");
  const partnerPaths = field("buildBreak.partner.evidencePaths");
  if (!Array.isArray(partnerPaths) || partnerPaths.length === 0) {
    report("missing_field", "buildBreak.partner.evidencePaths", "needs at least one evidence path");
  } else {
    partnerPaths.forEach((file, index) => evidence(`buildBreak.partner.evidencePaths.${index}`, file));
  }
  gateStatus("buildBreak.partner");

  evidence("buildBreak.contract.path", field("buildBreak.contract.path"));
  if (field("buildBreak.contract.path") !== snapshotPath) {
    report("stale_vector", "buildBreak.contract.path", `must name ${snapshotPath}`);
  }
  if (field("buildBreak.contract.role") !== snapshotRole) {
    report("stale_vector_role", "buildBreak.contract.role", `must be ${snapshotRole}`);
  }
  const pairs = (list) =>
    (Array.isArray(list) ? list : []).map((source) => `${source?.path}|${source?.sha256}`).sort().join("\n");
  if (contract && pairs(field("buildBreak.contract.sources")) !== pairs(contract.sources)) {
    report("stale_vector", "buildBreak.contract.sources", "does not match the installed references; review and regenerate");
  }
  gateStatus("buildBreak.contract");

  const repositoryUrl = field("repository.url");
  if (typeof repositoryUrl !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repositoryUrl)) {
    report("invalid_url", "repository.url", "must be a public GitHub https address");
  }
  if (gateStatus("repository") === "pass") date("repository.confirmedOn");

  text("hosting.host");
  gateStatus("hosting");
  for (const key of ["decision", "signupPolicy", "displayHandlePolicy", "accountClosure"]) text(`auth.${key}`);
  gateStatus("auth");

  evidence("privacyTerms.approvedText", field("privacyTerms.approvedText"));
  if (gateStatus("privacyTerms") === "pass" && !isText(field("privacyTerms.contactRoute"))) {
    report("missing_contact_route", "privacyTerms.contactRoute", "is required when privacy terms pass");
  }

  const recorded = Array.isArray(field("fixture.sources")) ? field("fixture.sources") : [];
  const manifestBytes = evidence("fixture.manifestPath", field("fixture.manifestPath"));
  if (manifestBytes) {
    let manifest = null;
    try {
      manifest = JSON.parse(manifestBytes.toString("utf8"));
    } catch {
      manifest = null;
    }
    if (!Array.isArray(manifest?.sources)) {
      report("fixture_mismatch", "fixture.manifestPath", "is not a readable approved manifest");
    } else {
      const approved = manifest.sources.filter((source) => source?.approved === true).map(({ sourceKey }) => sourceKey);
      const keys = recorded.map((source) => source?.sourceKey);
      const matches =
        approved.length === manifest.sources.length &&
        new Set(keys).size === keys.length &&
        [...approved].sort().join("\n") === [...keys].sort().join("\n");
      if (!matches) report("fixture_mismatch", "fixture.sources", "does not match the approved manifest");
    }
    for (const [index, source] of recorded.entries()) {
      if (source?.termsApproved !== true || source?.attributionApproved !== true) {
        report("fixture_mismatch", `fixture.sources.${index}`, "needs both terms and attribution approval");
      }
    }
  }
  gateStatus("fixture");

  text("modelBudget.provider");
  text("modelBudget.model");
  gateStatus("modelBudget");
  text("pacing.policy");
  gateStatus("pacing");
  text("abuse.policy");
  gateStatus("abuse");
  gateStatus("localCheck");
  gateStatus("productionSmoke");

  const warnings = Array.isArray(field("warnings")) ? field("warnings") : null;
  if (!warnings) report("missing_field", "warnings", "must be a list, empty if there are none");
  for (const [index, entry] of (warnings ?? []).entries()) {
    const where = `warnings.${index}`;
    if (!gates.includes(entry?.gate)) report("unknown_gate_value", `${where}.gate`, "must name a release gate");
    if (!isText(entry?.text)) report("missing_field", `${where}.text`, "is missing or empty");
    if (!isDate(entry?.date)) report("missing_date", `${where}.date`, "needs a valid YYYY-MM-DD date");
  }

  const statuses = Object.fromEntries(gates.map((gate) => [gate, field(`${gate}.status`)]));
  for (const gate of gates) {
    if (statuses[gate] === "warning" && !(warnings ?? []).some((entry) => entry?.gate === gate)) {
      report("missing_warning_entry", gate, "a warning needs a dated entry in warnings");
    }
    if (record.status === "ready" && !["pass", "warning"].includes(statuses[gate])) {
      report("ready_with_open_gate", `${gate}.status`, "must be pass or an acknowledged warning for a ready record");
    }
  }
  if (record.status === "ready" && state === "not_eligible") {
    report("ready_with_open_gate", "buildBreak.eligibility.state", "is not_eligible, so the record cannot be ready");
  }

  let authorization = "not_authorized";
  const auth = field("authorization");
  if (!isObject(auth) || !authorizationStates.includes(auth.state)) {
    report("unknown_authorization_state", "authorization.state", "must be not_authorized, granted, or invalidated");
  } else if (auth.state === "invalidated") {
    date("authorization.invalidatedAt");
    text("authorization.reason");
    authorization = "invalidated";
  } else if (auth.state === "granted") {
    if (record.status !== "ready") report("authorization_requires_ready", "status", "a granted authorization needs a ready record");
    let complete = isObject(field("authorization.granted")) && text("authorization.granted.environment");
    complete = text("authorization.granted.liveModelCall") && complete;
    complete = date("authorization.granted.authorizationDate") && complete;
    let mismatch = false;
    for (const key of authorizedFields) {
      const entry = field(`authorization.granted.${key}`);
      if (!isObject(entry) || !isDate(entry.date) || entry.value === undefined) {
        report("authorization_incomplete", `authorization.granted.${key}`, "needs its value and its own date");
        complete = false;
      } else if (keyOf(entry.value) !== keyOf(field(`candidate.${key}`))) {
        mismatch = true;
      }
    }
    if (complete && mismatch) {
      report("authorization_mismatch", "authorization", "no longer matches the candidate; set state to invalidated with a date and reason");
      authorization = "invalidated";
    } else if (complete) {
      authorization = "granted";
    }
  }
  if (record.status === "ready" && authorization === "invalidated") {
    report("invalidated_ready", "status", "must return to blocked until checks and authorization are repeated");
  }

  if (field("privateScore") !== undefined) {
    const score = field("privateScore");
    if (!isObject(score) || !Number.isInteger(score.score) || score.score < 0 || score.score > 100 || !isText(score.summary)) {
      report("malformed_private_score", "privateScore", "needs an integer score from 0 to 100 and a summary");
    }
  }

  return { problems, authorization, gates: { ...statuses, "buildBreak.eligibility.state": state ?? null } };
};

// Scans the whole Markdown, except the approved contact route and the digests the
// record already checks against files, so the scan reports only unexpected text.
const scanRecordText = (text, record) => {
  const allowed = [];
  const collect = (node) => {
    if (typeof node === "string") {
      if (/^[0-9a-f]{64}$/.test(node)) allowed.push(node);
    } else if (Array.isArray(node)) node.forEach(collect);
    else if (isObject(node)) Object.values(node).forEach(collect);
  };
  collect(record);
  if (isText(record?.privacyTerms?.contactRoute)) allowed.push(record.privacyTerms.contactRoute);
  let scanned = text;
  for (const value of allowed) scanned = scanned.split(value).join(" ".repeat(value.length));
  const problems = scanPrivateData(scanned).map(({ code, line, message }) => ({
    code,
    path: readinessPath,
    line,
    message,
  }));
  for (const match of scanned.matchAll(/\buser_[0-9A-Za-z]{8,}/g)) {
    problems.push({
      code: "private_principal",
      path: readinessPath,
      line: scanned.slice(0, match.index).split("\n").length,
      message: "contains what looks like a private principal id",
    });
  }
  return problems;
};

export const checkReadinessRecord = (text, options) => {
  const { record, problems: parseProblems } = parseReadinessRecord(text);
  if (record === null) return { problems: parseProblems, authorization: "not_authorized", outcome: "rejected", gates: {} };
  const checked = validateRecord(record, options);
  const problems = [...checked.problems, ...scanRecordText(text, record)];
  const outcome =
    problems.length > 0
      ? "rejected"
      : record.status !== "ready"
        ? "blocked"
        : checked.authorization === "granted"
          ? "release_authorized"
          : "ready_for_builder_release";
  return { problems, authorization: checked.authorization, outcome, gates: checked.gates };
};

const readRepoFile = (root, file) => {
  try {
    return readFileSync(path.join(root, file));
  } catch {
    return null;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const text = await readFile(path.join(root, readinessPath), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text === null) {
    console.error(`missing_record: ${readinessPath} does not exist; the release is blocked`);
    process.exitCode = 1;
  } else {
    const result = checkReadinessRecord(text, {
      installed: await readBuildBreakContract(root),
      readBytes: (file) => readRepoFile(root, file),
    });
    if (result.problems.length > 0) {
      console.error(
        result.problems
          .map((item) => `${item.path}${item.line ? `:${item.line}` : ""} ${item.code}: ${item.message}`)
          .join("\n"),
      );
      process.exitCode = 1;
    } else {
      console.log(`Readiness record valid: ${result.outcome}, authorization ${result.authorization}`);
    }
  }
}
