// Prints the PUBLIC, unscored Build Break handoff (BR-14): four checklist rows and
// the commit advisory. Rows come from the checked-in log, the checked-in partner
// proof, and the eligibility and repository fields of the PRIVATE readiness record.
// It never reads the private score or summary, makes no request, and submits nothing.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readBuildBreakContract } from "./build-break-contract.mjs";
import { logPath, readLogField } from "./build-log.mjs";
import { checkPartnerProof } from "./partner-proof.mjs";
import { checkReadinessRecord, parseReadinessRecord, readinessPath } from "./readiness-record.mjs";

const isPublicUrl = (value) => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname.includes(".") &&
    !/\.(?:local|internal|lan|localdomain)$/.test(url.hostname)
  );
};

const isPublicRepo = (value) => typeof value === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(value);

// `readiness` is { record, outcome } from the private record; a rejected record is
// never trusted for any row. `proven` is provePartners' output: { id, name, proofs }.
export const buildChecklist = ({ log, readiness, proven, partners, cutoff, logCommitted }) => {
  const record = readiness.record !== null && readiness.outcome !== "rejected" ? readiness.record : null;
  const field = (label) => (log === null ? null : readLogField(log, label));
  const rows = [];
  const row = (id, label, status, text, evidence) => rows.push({ id, label, status, text, evidence });

  const repository = record?.repository;
  const publicRepo = repository?.status === "pass" && isPublicRepo(repository.url);
  row(
    1,
    "Public repository",
    publicRepo ? "ready" : "missing",
    publicRepo
      ? `${repository.url} is public, confirmed by the builder on ${repository.confirmedOn}`
      : "the readiness record does not confirm a public GitHub repository",
    [readinessPath],
  );

  const live = field("Live app")?.value ?? "";
  const publicApp = isPublicUrl(live);
  row(
    2,
    "Live public app URL",
    publicApp ? "ready" : "missing",
    publicApp ? `the log names ${live}` : `the log's Live app reads "${live || "nothing"}"; name one public https address once the app is live`,
    [logPath],
  );

  const claimed = (field("Partner stack")?.value ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  const named = (id) => partners.find((partner) => partner.id === id)?.name ?? id;
  const evidenced = proven.filter(({ id }) => claimed.includes(id));
  const evidencedIds = evidenced.map(({ id }) => id);
  const additional = evidencedIds.filter((id) => id !== "convex");
  const partnerReady = evidencedIds.includes("convex") && additional.length > 0;
  const gaps = claimed
    .filter((id) => partners.some((partner) => partner.id === id) && !evidencedIds.includes(id))
    .map(
      (id) =>
        `${named(id)} is in the Partner stack without repository evidence; a checked-in import, API host, or configuration file that the app or its build uses would count`,
    );
  const partnerText = partnerReady
    ? `the Partner stack holds ${evidencedIds.map(named).join(", ")}`
    : `the Partner stack needs Convex plus one additional partner with evidence; evidenced now: ${evidencedIds.map(named).join(", ") || "none"}`;
  row(
    3,
    "Partner stack",
    partnerReady ? "ready" : "missing",
    [partnerText, ...gaps].join("; "),
    evidenced.length > 0
      ? evidenced.flatMap(({ proofs }) => [...new Set(proofs.flatMap(({ files }) => files))].sort().slice(0, 3))
      : [logPath],
  );

  const earliest = record?.buildBreak?.eligibility?.earliestProductEvidenceAt;
  const day = typeof earliest === "string" ? earliest.slice(0, 10) : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) {
    row(4, "New-app cutoff", "missing", "the readiness record names no earliest product-evidence date", [readinessPath]);
  } else if (day >= cutoff) {
    row(4, "New-app cutoff", "ready", `earliest meaningful product evidence is ${day}, on or after the ${cutoff} cutoff`, [readinessPath]);
  } else {
    row(
      4,
      "New-app cutoff",
      "warning",
      `earliest meaningful product evidence is ${day}, before the ${cutoff} cutoff; Build Break requires a new app started on or after ${cutoff}`,
      [readinessPath],
    );
  }

  return {
    rows,
    advisory: { text: logCommitted ? "committed" : "not committed yet", evidence: [logPath] },
  };
};

export const renderChecklist = ({ rows, advisory }) => [
  ...rows.map(({ id, label, status, text, evidence }) => `${id}. [${status}] ${label}: ${text} (evidence: ${evidence.join(", ")})`),
  `5. [advisory] Log commit: ${advisory.text} (evidence: ${advisory.evidence.join(", ")})`,
];

const readText = async (file) => {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

const readRepoFile = (root, file) => {
  try {
    return readFileSync(path.join(root, file));
  } catch {
    return null;
  }
};

// Read-only Git queries; the log counts as committed only when tracked and clean.
export const isLogCommitted = (root) => {
  const options = { cwd: root, encoding: "utf8" };
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", logPath], options);
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", logPath], options);
  return status.status === 0 && tracked.status === 0 && status.stdout.trim() === "";
};

export const collectChecklist = async (root) => {
  const installed = await readBuildBreakContract(root);
  if (installed.problems.length > 0 || installed.contract === null) return { problems: installed.problems };
  const recordText = await readText(path.join(root, readinessPath));
  const readiness =
    recordText === null
      ? { record: null, outcome: null }
      : {
          record: parseReadinessRecord(recordText).record,
          outcome: checkReadinessRecord(recordText, { installed, readBytes: (file) => readRepoFile(root, file) }).outcome,
        };
  const { proven } = await checkPartnerProof(root);
  return buildChecklist({
    log: await readText(path.join(root, logPath)),
    readiness,
    proven,
    partners: installed.contract.partners,
    cutoff: installed.contract.logFormat.cutoff,
    logCommitted: isLogCommitted(root),
  });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = await collectChecklist(root);
  if (result.problems) {
    console.error(result.problems.map((item) => `${item.path} ${item.code}: ${item.message}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log(renderChecklist(result).join("\n"));
  }
}
