import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  logFormatPath,
  parseLogFormat,
  parsePartners,
  partnersPath,
  readBuildBreakContract,
  regenerateSnapshot,
  renderSnapshot,
  snapshotPath,
  snapshotRole,
} from "../scripts/build-break-contract.mjs";
import { checkReadinessRecord } from "../scripts/readiness-record.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

const partners = `# Partners

| id | Partner | Site | Docs | Agent docs |
|---|---|---|---|---|
| convex | Convex | https://convex.example | https://docs.example | https://agent.example |
| acme | Acme Tools | https://acme.example | https://docs.example | https://agent.example |

## Known signals
`;

const logFormat = `# Format

## Header format

\`\`\`markdown
# Sample log

- **Event:** Build Break
- **Live app:** https://a.example
- **Auth:** none
- **Started:** 2030-01-02T00:00:00Z

## Partner evidence

- **Convex:** schema (\`convex/schema.ts\`)

## Log
\`\`\`

## Field rules

- **Event:** Write \`Build Break\`.
- **Live app:** Use one public URL. Accept \`*.site.example\` or another
  host. Use \`not deployed\` when absent.
- **Auth:** Use \`Acme\`, \`Other\`, or
  \`none\`. Write \`Other\` with the package
  name in parentheses. The \`convex/auth.ts\` file proves it.
- **Started:** Use the first commit time. Write UTC ISO
  8601.

## Convex detection guide

| Evidence | Log as |
|---|---|
| \`defineSchema\` | schema, tables |
| \`gateway(\` in an action | Gateway; its argument is the model id |

## Backfill

- Put all work from before 2030-01-02, the first day of Build Break, in one
  entry.
`;

const withTree = async (files, run) => {
  const tree = await mkdtemp(path.join(os.tmpdir(), "build-break-contract-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
      await writeFile(path.join(tree, file), text);
    }
    return await run(tree);
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
};

const installed = { [partnersPath]: partners, [logFormatPath]: logFormat };
const codes = ({ problems }) => problems.map((problem) => `${problem.code} ${problem.path}`);

test("the checked-in snapshot equals the installed references", async () => {
  const { contract, problems } = await readBuildBreakContract(root);
  assert.deepEqual(problems, []);
  const snapshot = await readFile(path.join(root, snapshotPath), "utf8");
  assert.equal(snapshot, renderSnapshot(contract));
  assert.match(snapshot, /^Role: `pinned_test_vector_only`$/m);

  const { fields, sections, cutoff } = contract.logFormat;
  assert.equal(cutoff, "2026-12-14");
  assert.deepEqual(sections, ["Partner evidence", "Log"]);
  // The expected values restate BR-08, so a parser that drops one fails here.
  assert.deepEqual(
    fields.map(({ label, values }) => [label, ...values]),
    [
      ["Project"],
      ["Event", "Build Break"],
      ["What it does", "Not documented yet"],
      ["Live app", "not deployed"],
      ["Repo", "private", "none"],
      ["Frontend", "Codex Sites", "Convex static hosting", "Vercel", "Netlify", "Other", "not deployed"],
      ["Convex deployment", "unknown", "not deployed"],
      ["Components", "none"],
      ["Partner stack", "none yet"],
      ["Convex features", "none yet"],
      ["Auth", "Convex Auth", "WorkOS", "Clerk", "Better Auth", "Other", "none"],
      ["AI models", "none"],
      ["Started"],
      ["Last updated"],
    ],
  );
  const labelsWhere = (matches) => fields.filter(matches).map(({ label }) => label);
  assert.deepEqual(labelsWhere((field) => field.valuesOnly), ["Event", "Frontend", "Auth"]);
  assert.deepEqual(labelsWhere((field) => field.withPackageName === "Other"), ["Auth"]);
  assert.deepEqual(labelsWhere((field) => field.isUtcTimestamp), ["Started", "Last updated"]);
  assert.deepEqual(
    fields.filter(({ urlForms }) => urlForms.length > 0).map(({ label, urlForms }) => [label, ...urlForms]),
    [
      ["Live app", "*.convex.site", "*.chatgpt.site"],
      ["Convex deployment", "*.convex.cloud", "*.convex.site"],
    ],
  );
});

test("every rule comes from the reference text", () => {
  assert.deepEqual(
    parsePartners(partners).map(({ id, name }) => [id, name]),
    [["convex", "Convex"], ["acme", "Acme Tools"]],
  );
  const parsed = parseLogFormat(logFormat);
  assert.equal(parsed.title, "Sample log");
  assert.equal(parsed.cutoff, "2030-01-02");
  assert.deepEqual(parsed.features, ["schema", "tables", "Gateway"]);
  assert.deepEqual(parsed.fields.map(({ values }) => values), [
    ["Build Break"],
    ["not deployed"],
    ["Acme", "Other", "none"],
    [],
  ]);
});

test("a changed reference is a stale vector and stays the authority", async () => {
  await withTree(installed, async (tree) => {
    await regenerateSnapshot(tree);
    assert.deepEqual((await readBuildBreakContract(tree)).problems, []);

    await writeFile(path.join(tree, partnersPath), partners.replace("| acme |", "| zenith |"));
    const changed = await readBuildBreakContract(tree);
    assert.deepEqual(codes(changed), [`stale_vector ${partnersPath}`]);
    assert.match(changed.problems[0].message, /npm run regenerate:build-break-contract/);
    assert.deepEqual(changed.contract.partners.map(({ id }) => id), ["convex", "zenith"]);

    await writeFile(path.join(tree, logFormatPath), `${logFormat}\nA note.\n`);
    assert.deepEqual(codes(await readBuildBreakContract(tree)), [
      `stale_vector ${partnersPath}`,
      `stale_vector ${logFormatPath}`,
    ]);
  });
});

test("an edited or missing snapshot is a blocker", async () => {
  await withTree(installed, async (tree) => {
    assert.deepEqual(codes(await readBuildBreakContract(tree)), [`missing_vector ${snapshotPath}`]);
    await regenerateSnapshot(tree);
    const target = path.join(tree, snapshotPath);
    const snapshot = await readFile(target, "utf8");
    for (const [from, to] of [
      ["pinned_test_vector_only", "authority"],
      ["| acme | Acme Tools |", "| other | Other |"],
    ]) {
      await writeFile(target, snapshot.replace(from, to));
      assert.deepEqual(codes(await readBuildBreakContract(tree)), [`stale_vector ${snapshotPath}`]);
    }
  });
});

test("an absent reference blocks without falling back to the snapshot", async () => {
  for (const missing of [partnersPath, logFormatPath]) {
    await withTree(installed, async (tree) => {
      await regenerateSnapshot(tree);
      const before = await readFile(path.join(tree, snapshotPath), "utf8");
      await rm(path.join(tree, missing));
      const result = await readBuildBreakContract(tree);
      assert.deepEqual(codes(result), [`missing_reference ${missing}`]);
      assert.equal(result.contract, null);

      const regenerated = await regenerateSnapshot(tree);
      assert.deepEqual(codes(regenerated), [`missing_reference ${missing}`]);
      assert.equal(await readFile(path.join(tree, snapshotPath), "utf8"), before);
    });
  }
});

test("a reference that no longer parses is a blocker, not an empty catalog", async () => {
  const rows = partners.split("\n").filter((line) => /^\| (?:convex|acme) /.test(line));
  const cases = [
    [partnersPath, "", /no partner table/],
    [partnersPath, partners.replace("| id |", "| key |"), /no partner table/],
    [partnersPath, partners.replace("|---|---|---|---|---|\n", ""), /malformed partner table/],
    [partnersPath, partners.replace(`${rows.join("\n")}\n`, ""), /lists no partners/],
    [partnersPath, partners.replace("| acme | Acme Tools |", "| acme |"), /malformed partner row/],
    [partnersPath, partners.replace("| acme |", "| convex |"), /repeats a partner id/],
    [partnersPath, partners.replace("Acme Tools", "Convex"), /repeats a partner name/],
    [logFormatPath, "", /exactly one "Header format" section/],
    [logFormatPath, logFormat.replace("```markdown", "```text"), /no header template/],
    [logFormatPath, logFormat.replace("# Sample log\n", ""), /no title/],
    [logFormatPath, logFormat.replace("- **Auth:** none", "- Auth: none"), /malformed header line/],
    [logFormatPath, logFormat.replace("- **Auth:** none\n", ""), /do not match its header labels/],
    [logFormatPath, logFormat.replace("## Field rules", "## Fields"), /exactly one "Field rules"/],
    [logFormatPath, logFormat.replace("| Evidence |", "| Proof |"), /no detection table/],
    [logFormatPath, logFormat.replace("| schema, tables |", "|"), /malformed detection row/],
    [logFormatPath, logFormat.replace("before 2030-01-02", "before the event"), /no event cutoff/],
  ];
  for (const [file, text, expected] of cases) {
    assert.notEqual(text, installed[file]);
    await withTree(installed, async (tree) => {
      await regenerateSnapshot(tree);
      const before = await readFile(path.join(tree, snapshotPath), "utf8");
      await writeFile(path.join(tree, file), text);
      const result = await readBuildBreakContract(tree);
      assert.deepEqual(codes(result), [`unparseable_reference ${file}`]);
      assert.match(result.problems[0].message, expected);
      assert.equal(result.contract, null);
      assert.deepEqual(codes(await regenerateSnapshot(tree)), codes(result));
      assert.equal(await readFile(path.join(tree, snapshotPath), "utf8"), before);
    });
  }
});

test("regenerating from unchanged references leaves the file alone", async () => {
  await withTree(installed, async (tree) => {
    assert.equal((await regenerateSnapshot(tree)).changed, true);
    const target = path.join(tree, snapshotPath);
    const before = [await readFile(target, "utf8"), (await stat(target)).ino];
    assert.equal((await regenerateSnapshot(tree)).changed, false);
    assert.deepEqual([await readFile(target, "utf8"), (await stat(target)).ino], before);
    assert.deepEqual(await readdir(path.dirname(target)), [path.basename(target)]);
  });
});

test("only the named command regenerates the snapshot", async () => {
  const { scripts } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const command = "regenerate:build-break-contract";
  assert.equal(scripts[command], "node scripts/build-break-contract.mjs --regenerate");
  for (const [name, script] of Object.entries(scripts)) {
    if (name !== command) assert.doesNotMatch(script, /regenerate/, name);
  }
});

const commit = "a0c9d4c99e25fff95bc8a393b69a1070e9044a38";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const snapshotText = "pinned snapshot";
const evidenceText = "sentry proof";
const manifestKeys = ["alpha-blog", "beta-notes", "gamma-zine"];
const files = new Map([
  [snapshotPath, Buffer.from(snapshotText)],
  ["docs/legal/privacy-terms-skeleton.md", Buffer.from("privacy text")],
  ["src/sentry.ts", Buffer.from(evidenceText)],
  [
    "fixtures/approved-50-v1.json",
    Buffer.from(JSON.stringify({ fixtureVersion: 1, sources: manifestKeys.map((sourceKey) => ({ sourceKey, approved: true })) })),
  ],
]);
const sources = [
  { path: partnersPath, sha256: "1".repeat(64) },
  { path: logFormatPath, sha256: "2".repeat(64) },
];
const options = {
  installed: {
    contract: {
      logFormat: { cutoff: "2026-12-14" },
      partners: [
        { id: "sentry", name: "Sentry" },
        { id: "convex", name: "Convex" },
      ],
      sources,
    },
    problems: [],
  },
  readBytes: (file) => files.get(file) ?? null,
};

const readyRecord = () => ({
  status: "ready",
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
      status: "pass",
      state: "eligible",
      cutoff: "2026-12-14",
      earliestProductEvidenceAt: "2026-12-15T09:00:00Z",
    },
    partner: {
      status: "pass",
      id: "sentry",
      purpose: "operational error reporting",
      proofKind: "runtime SDK import",
      evidencePaths: ["src/sentry.ts"],
    },
    contract: { status: "pass", path: snapshotPath, role: snapshotRole, sources: structuredClone(sources) },
  },
  repository: { status: "pass", url: "https://github.com/ziadgit/fuzzypillow", confirmedOn: "2026-12-30" },
  hosting: { status: "pass", host: "Vercel" },
  auth: {
    status: "pass",
    decision: "email magic link through WorkOS",
    signupPolicy: "open to readers",
    displayHandlePolicy: "server-derived and bounded",
    accountClosure: "supported through fuzzypillow",
  },
  privacyTerms: {
    status: "pass",
    approvedText: "docs/legal/privacy-terms-skeleton.md",
    contactRoute: "ziadbc@gmail.com",
  },
  fixture: {
    status: "pass",
    manifestPath: "fixtures/approved-50-v1.json",
    sources: manifestKeys.map((sourceKey) => ({ sourceKey, termsApproved: true, attributionApproved: true })),
  },
  modelBudget: { status: "pass", provider: "Standard Compute", model: "anthropic/claude-haiku-5-5" },
  pacing: { status: "pass", policy: "no scheduled pacing" },
  abuse: { status: "pass", policy: "per-owner and per-source limits" },
  localCheck: { status: "pass" },
  productionSmoke: { status: "pass" },
  authorization: { state: "not_authorized" },
  warnings: [],
});

const render = (record) =>
  `# Private readiness\n\nPrivate team evidence.\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
const check = (mutate, base = options) => {
  const record = readyRecord();
  mutate(record);
  return checkReadinessRecord(render(record), base);
};
const codeList = (result) => result.problems.map(({ code }) => code);
const grantFor = (record) => {
  const dated = (value) => ({ value, date: "2026-12-30" });
  const { candidate: c } = record;
  return {
    environment: "production",
    liveModelCall: "none",
    authorizationDate: "2026-12-30",
    releaseCommit: dated(c.releaseCommit),
    publicUrl: dated(c.publicUrl),
    fixtureRevision: dated(c.fixtureRevision),
    providerBudgetVersion: dated(c.providerBudgetVersion),
    partnerEvidence: dated({ ...c.partnerEvidence }),
    privacyTextVersion: dated(c.privacyTextVersion),
  };
};

test("a synthetic-ready record is accepted and is not authorized by that alone", () => {
  const result = check(() => {});
  assert.deepEqual(result.problems, []);
  assert.equal(result.outcome, "ready_for_builder_release");
  assert.equal(result.authorization, "not_authorized");
});

test("the record needs exactly one json block of valid JSON", () => {
  assert.deepEqual(codeList(checkReadinessRecord("no block", options)), ["malformed_record"]);
  assert.deepEqual(codeList(checkReadinessRecord(render(readyRecord()) + render(readyRecord()), options)), [
    "malformed_record",
  ]);
  assert.deepEqual(codeList(checkReadinessRecord("```json\n{not json\n```\n", options)), ["malformed_record"]);
});

test("an unknown status or gate value is rejected", () => {
  assert.ok(codeList(check((r) => { r.status = "done"; })).includes("unknown_status"));
  assert.ok(codeList(check((r) => { r.repository.status = "PASS"; })).includes("unknown_gate_value"));
});

test("a missing required field is rejected", () => {
  assert.ok(codeList(check((r) => { delete r.productName; })).includes("missing_field"));
  assert.ok(codeList(check((r) => { delete r.hosting.host; })).includes("missing_field"));
});

test("a release commit must be a full lowercase 40-character SHA", () => {
  for (const bad of ["a0c9d4c", commit.toUpperCase(), `${commit}0`]) {
    assert.ok(codeList(check((r) => { r.candidate.releaseCommit = bad; })).includes("malformed_commit"), bad);
  }
});

test("a nonexistent or escaping evidence path is rejected", () => {
  assert.ok(codeList(check((r) => { r.buildBreak.partner.evidencePaths = ["src/missing.ts"]; })).includes("missing_evidence"));
  assert.ok(codeList(check((r) => { r.privacyTerms.approvedText = "../outside.md"; })).includes("missing_evidence"));
});

test("a ready record cannot contain an unknown, failed, or not-eligible gate", () => {
  for (const status of ["unknown", "fail"]) {
    assert.ok(codeList(check((r) => { r.localCheck.status = status; })).includes("ready_with_open_gate"), status);
  }
  const preCutoff = {
    status: "fail",
    state: "not_eligible",
    cutoff: "2026-12-14",
    earliestProductEvidenceAt: "2026-12-13T23:59:59Z",
  };
  assert.ok(codeList(check((r) => { r.buildBreak.eligibility = preCutoff; })).includes("ready_with_open_gate"));
  const blocked = check((r) => { r.status = "blocked"; r.buildBreak.eligibility = preCutoff; });
  assert.deepEqual(blocked.problems, []);
  assert.equal(blocked.outcome, "blocked");
});

test("the eligibility gate follows the earliest product-evidence date", () => {
  const at = (timestamp) => check((r) => { r.buildBreak.eligibility.earliestProductEvidenceAt = timestamp; });
  assert.deepEqual(at("2026-12-14T00:00:00Z").problems, []);
  assert.ok(codeList(at("2026-12-13T23:59:59Z")).includes("eligibility_mismatch"));
  assert.ok(codeList(at("2026-12-14")).includes("invalid_timestamp"));
});

test("a warning needs a dated entry, and a missing date is rejected", () => {
  const warned = (entry) => check((r) => { r.localCheck.status = "warning"; r.warnings = entry; });
  assert.deepEqual(warned([{ gate: "localCheck", text: "known gap", date: "2026-12-30" }]).problems, []);
  assert.ok(codeList(warned([{ gate: "localCheck", text: "known gap" }])).includes("missing_date"));
  assert.ok(codeList(warned([])).includes("missing_warning_entry"));
});

test("a stale vector role, a stale digest, or an absent reference is a blocker", () => {
  assert.ok(codeList(check((r) => { r.buildBreak.contract.role = "generated"; })).includes("stale_vector_role"));
  assert.ok(
    codeList(check((r) => { r.buildBreak.contract.sources[0].sha256 = "3".repeat(64); })).includes("stale_vector"),
  );
  const absent = {
    contract: null,
    problems: [{ code: "missing_reference", path: partnersPath, message: "is not installed" }],
  };
  assert.ok(codeList(check(() => {}, { ...options, installed: absent })).includes("missing_reference"));
});

test("secret-shaped values and private addresses are rejected", () => {
  const fakeKey = ["sk", "live", "abcdefgh12345678"].join("_");
  assert.ok(codeList(check((r) => { r.auth.decision = `uses ${fakeKey}`; })).includes("private_secret"));
  assert.ok(
    codeList(check((r) => { r.hosting.host = "Vercel STANDARD_COMPUTE_API_KEY=abc123def456"; })).includes("private_credential"),
  );
  assert.ok(codeList(check((r) => { r.auth.decision = "write ziad@example.org"; })).includes("private_address"));
  assert.ok(codeList(check((r) => { r.candidate.publicUrl = "https://fuzzypillow.local"; })).includes("private_host"));
  assert.ok(
    codeList(check((r) => { r.auth.accountClosure = "closed user_01MB2Q48T4XK1S4S8DPM5P23C7"; })).includes("private_principal"),
  );
});

test("a privacy contact route is required when privacy terms pass", () => {
  assert.ok(codeList(check((r) => { delete r.privacyTerms.contactRoute; })).includes("missing_contact_route"));
});

test("the fixture sources must match the approved manifest with both flags true", () => {
  assert.ok(codeList(check((r) => { r.fixture.sources.pop(); })).includes("fixture_mismatch"));
  assert.ok(codeList(check((r) => { r.fixture.sources[0].attributionApproved = false; })).includes("fixture_mismatch"));
  assert.ok(codeList(check((r) => { r.fixture.sources[0].sourceKey = "other"; })).includes("fixture_mismatch"));
});

test("the authorization states follow the BR-05 table", () => {
  const granted = (mutate = () => {}, status = "ready") =>
    check((r) => {
      r.status = status;
      r.authorization = { state: "granted", granted: grantFor(r) };
      mutate(r);
    });

  const complete = granted();
  assert.deepEqual(complete.problems, []);
  assert.equal(complete.authorization, "granted");
  assert.equal(complete.outcome, "release_authorized");

  const blocked = granted(() => {}, "blocked");
  assert.deepEqual(blocked.problems, []);
  assert.equal(blocked.authorization, "granted");
  assert.equal(blocked.outcome, "blocked");

  const undated = granted((r) => { delete r.authorization.granted.publicUrl.date; });
  assert.ok(codeList(undated).includes("authorization_incomplete"));
  assert.equal(undated.authorization, "not_authorized");

  const changes = {
    releaseCommit: (c) => { c.releaseCommit = "b".repeat(40); },
    publicUrl: (c) => { c.publicUrl = "https://other.vercel.app"; },
    fixtureRevision: (c) => { c.fixtureRevision = "fixture-v2"; },
    providerBudgetVersion: (c) => { c.providerBudgetVersion = "price:USD:changed"; },
    partnerEvidence: (c) => { c.partnerEvidence = { path: "src/sentry.ts", sha256: digest(evidenceText) }; },
    privacyTextVersion: (c) => { c.privacyTextVersion = "privacy text, revised"; },
  };
  for (const [field, change] of Object.entries(changes)) {
    const result = granted((r) => change(r.candidate));
    assert.ok(codeList(result).includes("authorization_mismatch"), field);
    assert.equal(result.authorization, "invalidated", field);
  }

  const invalidated = check((r) => {
    r.status = "blocked";
    r.authorization = { state: "invalidated", invalidatedAt: "2026-12-31", reason: "publicUrl changed" };
  });
  assert.deepEqual(invalidated.problems, []);
  assert.equal(invalidated.authorization, "invalidated");
  assert.equal(invalidated.outcome, "blocked");

  const reasonless = check((r) => {
    r.status = "blocked";
    r.authorization = { state: "invalidated", invalidatedAt: "2026-12-31" };
  });
  assert.ok(codeList(reasonless).includes("missing_field"));

  const readyInvalidated = check((r) => {
    r.authorization = { state: "invalidated", invalidatedAt: "2026-12-31", reason: "publicUrl changed" };
  });
  assert.ok(codeList(readyInvalidated).includes("invalidated_ready"));

  assert.ok(codeList(check((r) => { r.authorization = { state: "approved" }; })).includes("unknown_authorization_state"));
});

test("the private score cannot change any gate", () => {
  const failing = readyRecord();
  failing.localCheck.status = "fail";
  const base = checkReadinessRecord(render(failing), options);
  const scored = { ...failing, privateScore: { score: 100, summary: "very strong evidence" } };
  const withScore = checkReadinessRecord(render(scored), options);
  assert.deepEqual(withScore.gates, base.gates);
  assert.deepEqual(codeList(withScore), codeList(base));
  assert.equal(withScore.outcome, "rejected");
  assert.doesNotMatch(JSON.stringify(withScore), /very strong evidence/);

  const malformed = check((r) => { r.privateScore = { score: 101, summary: "x" }; });
  assert.ok(codeList(malformed).includes("malformed_private_score"));
});
