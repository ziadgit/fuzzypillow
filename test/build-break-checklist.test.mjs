import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { logFormatPath, partnersPath, snapshotPath, snapshotRole } from "../scripts/build-break-contract.mjs";
import { buildChecklist, collectChecklist, renderChecklist } from "../scripts/build-break-checklist.mjs";
import { checkReadinessRecord, parseReadinessRecord } from "../scripts/readiness-record.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const digest = (text) => createHash("sha256").update(text).digest("hex");
const snapshotText = "pinned snapshot";
const commit = "a0c9d4c99e25fff95bc8a393b69a1070e9044a38";
const sources = [
  { path: partnersPath, sha256: "1".repeat(64) },
  { path: logFormatPath, sha256: "2".repeat(64) },
];
const files = new Map([
  [snapshotPath, Buffer.from(snapshotText)],
  ["docs/legal/privacy-terms-skeleton.md", Buffer.from("privacy text")],
  ["src/sentry.ts", Buffer.from("sentry proof")],
  ["fixtures/approved-50-v1.json", Buffer.from(JSON.stringify({ sources: [{ sourceKey: "alpha-blog", approved: true }] }))],
]);
const partners = [
  { id: "convex", name: "Convex" },
  { id: "workos", name: "WorkOS" },
  { id: "sentry", name: "Sentry" },
];
const installed = { contract: { logFormat: { cutoff: "2026-12-14" }, partners, sources }, problems: [] };
const options = { installed, readBytes: (file) => files.get(file) ?? null };

const recordFor = ({ earliest = "2026-12-15T09:00:00Z", repository = "pass", privateScore } = {}) => {
  const eligible = earliest.slice(0, 10) >= "2026-12-14";
  const record = {
    status: "blocked",
    productName: "fuzzypillow",
    candidate: {
      releaseCommit: commit,
      publicUrl: "https://fuzzypillow.vercel.app",
      fixtureRevision: "fixture-v1-fa85f9168be2",
      providerBudgetVersion: "price:USD:1000000000:100000000:500000000",
      partnerEvidence: { path: snapshotPath, sha256: digest(snapshotText) },
      privacyTextVersion: "docs/legal/privacy-terms-skeleton.md approved 2026-12-30",
    },
    buildBreak: {
      eligibility: {
        status: eligible ? "pass" : "fail",
        state: eligible ? "eligible" : "not_eligible",
        cutoff: "2026-12-14",
        earliestProductEvidenceAt: earliest,
      },
      partner: { status: "pass", id: "sentry", purpose: "error reporting", proofKind: "runtime SDK import", evidencePaths: ["src/sentry.ts"] },
      contract: { status: "pass", path: snapshotPath, role: snapshotRole, sources: structuredClone(sources) },
    },
    repository: {
      status: repository,
      url: "https://github.com/ziadgit/fuzzypillow",
      ...(repository === "pass" ? { confirmedOn: "2026-12-30" } : {}),
    },
    hosting: { status: "pass", host: "Vercel" },
    auth: { status: "pass", decision: "email magic link", signupPolicy: "open", displayHandlePolicy: "bounded", accountClosure: "supported" },
    privacyTerms: { status: "pass", approvedText: "docs/legal/privacy-terms-skeleton.md", contactRoute: "ziadbc@gmail.com" },
    fixture: {
      status: "pass",
      manifestPath: "fixtures/approved-50-v1.json",
      sources: [{ sourceKey: "alpha-blog", termsApproved: true, attributionApproved: true }],
    },
    modelBudget: { status: "pass", provider: "Standard Compute", model: "anthropic/claude-haiku-5-5" },
    pacing: { status: "pass", policy: "no scheduled pacing" },
    abuse: { status: "pass", policy: "per-owner and per-source limits" },
    localCheck: { status: "pass" },
    productionSmoke: { status: "unknown" },
    authorization: { state: "not_authorized" },
    warnings: [],
  };
  if (privateScore) record.privateScore = privateScore;
  return record;
};

const render = (record) => `# Private readiness\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;

const readinessFrom = (record) => {
  const text = render(record);
  return { record: parseReadinessRecord(text).record, outcome: checkReadinessRecord(text, options).outcome };
};

const logWith = ({ live = "https://fuzzypillow.vercel.app", stack = "convex, workos, sentry" } = {}) =>
  `# Hackathon log\n\n- **Project:** fuzzypillow\n- **Live app:** ${live}\n- **Partner stack:** ${stack}\n`;

const proven = [
  { id: "convex", name: "Convex", proofs: [{ kind: "import", use: "runtime", files: ["convex/schema.ts"] }] },
  { id: "workos", name: "WorkOS", proofs: [{ kind: "import", use: "runtime", files: ["convex/workosProvider.ts"] }] },
  { id: "sentry", name: "Sentry", proofs: [{ kind: "import", use: "runtime", files: ["src/sentry.ts"] }] },
];

const checklist = (overrides = {}) =>
  buildChecklist({
    log: logWith(),
    readiness: readinessFrom(recordFor()),
    proven,
    partners,
    cutoff: "2026-12-14",
    logCommitted: true,
    ...overrides,
  });
const statuses = (result) => result.rows.map(({ status }) => status);

const recordPath = "docs/release/build-break-readiness.md";

test("a synthetic completed project yields four deterministic rows and the advisory with evidence", () => {
  const result = checklist();
  assert.deepEqual(statuses(result), ["ready", "ready", "ready", "ready"]);
  assert.deepEqual(result.rows[0].evidence, [recordPath]);
  assert.deepEqual(result.rows[1].evidence, ["hackathon.md"]);
  assert.deepEqual(result.rows[2].evidence, ["convex/schema.ts", "convex/workosProvider.ts", "src/sentry.ts"]);
  assert.equal(result.advisory.text, "committed");
  assert.deepEqual(renderChecklist(result), renderChecklist(checklist()));
  assert.equal(renderChecklist(result).length, 5);
});

test("a private or unknown repository is missing", () => {
  for (const repository of ["fail", "unknown"]) {
    const result = checklist({ readiness: readinessFrom(recordFor({ repository })) });
    assert.equal(result.rows[0].status, "missing", repository);
  }
});

test("a repository without a readiness record is missing", () => {
  const result = checklist({ readiness: { record: null, outcome: null } });
  assert.equal(result.rows[0].status, "missing");
  assert.equal(result.rows[3].status, "missing");
});

test("a rejected readiness record is never trusted", () => {
  const rejected = { ...readinessFrom(recordFor()), outcome: "rejected" };
  const result = checklist({ readiness: rejected });
  assert.equal(result.rows[0].status, "missing");
  assert.equal(result.rows[3].status, "missing");
});

test("a log that says not deployed makes the live URL missing", () => {
  const result = checklist({ log: logWith({ live: "not deployed" }) });
  assert.equal(result.rows[1].status, "missing");
  assert.deepEqual(result.rows[1].evidence, ["hackathon.md"]);
  assert.match(result.rows[1].text, /not deployed/);
});

test("a live URL on localhost or a private host is not public", () => {
  for (const live of ["http://localhost:5173", "https://app.internal", "https://fuzzypillow"]) {
    assert.equal(checklist({ log: logWith({ live }) }).rows[1].status, "missing", live);
  }
  assert.equal(checklist({ log: logWith({ live: "https://fuzzypillow.vercel.app" }) }).rows[1].status, "ready");
});

test("the partner stack needs Convex plus one additional evidenced partner", () => {
  assert.equal(checklist({ log: logWith({ stack: "convex" }) }).rows[2].status, "missing");
  assert.equal(checklist({ log: logWith({ stack: "sentry" }) }).rows[2].status, "missing");
  assert.equal(checklist({ log: logWith({ stack: "convex, sentry" }) }).rows[2].status, "ready");
});

test("a partner listed without evidence is named with what would count", () => {
  const result = checklist({ proven: proven.filter(({ id }) => id !== "workos") });
  assert.equal(result.rows[2].status, "ready");
  assert.match(result.rows[2].text, /WorkOS is in the Partner stack without repository evidence/);
  assert.match(result.rows[2].text, /import, API host, or configuration file/);
});

test("a pre-cutoff history is a warning with the cutoff text, while the private record stays not eligible", () => {
  const record = recordFor({ earliest: "2026-12-01T09:00:00Z" });
  const text = render(record);
  const checked = checkReadinessRecord(text, options);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.gates["buildBreak.eligibility"], "fail");
  assert.equal(checked.gates["buildBreak.eligibility.state"], "not_eligible");

  const result = checklist({ readiness: { record: parseReadinessRecord(text).record, outcome: checked.outcome } });
  assert.equal(result.rows[3].status, "warning");
  assert.match(result.rows[3].text, /2026-12-01/);
  assert.match(result.rows[3].text, /on or after 2026-12-14/);
  assert.notEqual(result.rows[3].status, "ready");
});

test("the advisory never reads committed while the log has uncommitted changes", () => {
  const result = checklist({ logCommitted: false });
  assert.equal(result.advisory.text, "not committed yet");
  assert.equal(renderChecklist(result).at(-1), "5. [advisory] Log commit: not committed yet (evidence: hackathon.md)");
});

test("the output has no score, ranking, or judging words and never shows the private score", () => {
  const record = recordFor({ privateScore: { score: 87, summary: "judges will love it" } });
  const result = checklist({ readiness: readinessFrom(record) });
  const text = renderChecklist(result).join("\n");
  assert.doesNotMatch(text, /score|rank|judg|prize|winner|predict|guarantee|87|will love/i);
});

test("the command reports the four rows and the advisory for the real repository", async () => {
  const result = await collectChecklist(root);
  assert.equal(result.problems, undefined);
  const lines = renderChecklist(result);
  assert.equal(lines.length, 5);
  for (const line of lines.slice(0, 4)) assert.match(line, /^[1-4]\. \[(ready|missing|warning)\] /);
  assert.doesNotMatch(lines.join("\n"), /undefined/);
  assert.match(lines[3], /^4\. \[ready\] New-app cutoff: .* on or after the 2026-12-14 cutoff/);
  assert.match(lines[4], /^5\. \[advisory\] Log commit: (committed|not committed yet)/);
});
