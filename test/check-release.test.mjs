import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { logFormatPath, partnersPath, readBuildBreakContract, snapshotPath, snapshotRole } from "../scripts/build-break-contract.mjs";
import { formatGates, isReleaseReady, reachableScripts, readReleaseGates } from "../scripts/check-release.mjs";
import { readinessPath } from "../scripts/readiness-record.mjs";
import { withReleaseTree } from "./release-tree.mjs";

// These gates wait for later stories or for the builder.
const external = [
  "fail deployment_authorization",
  "fail readiness_record",
  "unknown live_app",
  "unknown partner_wiring",
  "unknown privacy_terms",
  "unknown repository_visibility",
];
const openGates = (gates) =>
  gates.filter((gate) => gate.status !== "pass").map(({ id, status }) => `${status} ${id}`).sort();
const openIn = async (tree, passes = true) => openGates(await readReleaseGates(tree, () => passes));

test("only a pass or a warning closes a gate", () => {
  const gates = (...statuses) => statuses.map((status) => ({ id: "a", status, details: ["b"] }));
  assert.equal(isReleaseReady(gates("pass", "pass")), true);
  assert.equal(isReleaseReady(gates("pass", "warning")), true);
  assert.equal(isReleaseReady(gates("pass", "unknown")), false);
  assert.equal(isReleaseReady(gates("pass", "fail")), false);
  assert.equal(isReleaseReady([]), false);
});

test("a long list of missing evidence is cut short", () => {
  const details = Array.from({ length: 9 }, (_, index) => `item ${index}`);
  const lines = formatGates([{ id: "clean_tree", status: "fail", details }]).split("\n");
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^fail +clean_tree: item 0$/);
  assert.match(lines[5], /and 4 more$/);
});

test("a complete repository leaves open only the gates it cannot prove", async () => {
  await withReleaseTree(async ({ tree, git, write, commit }) => {
    const gates = await readReleaseGates(tree, () => true);
    assert.deepEqual(openGates(gates), external);
    assert.deepEqual(gates.find(({ id }) => id === "commit").details, [git(["rev-parse", "HEAD"])]);
    assert.deepEqual(await openIn(tree, false), ["fail local_checks", ...external].sort());

    // An unvalidated record is not proof: it fails its own gate and authorizes nothing.
    await write("docs/release/build-break-readiness.md", "status: ready\n");
    commit("record", "2026-12-16T10:00:00Z");
    assert.deepEqual(await openIn(tree), external);
  });
});

test("each missing or stale artifact opens its gate", async () => {
  const cases = [
    ["fail build_break_contract", async ({ remove }) => remove(partnersPath), ["fail build_log", "fail log_freshness", "fail partners"]],
    ["fail build_break_contract", async ({ read, write }) => write(logFormatPath, `${await read(logFormatPath)}\n`), ["fail build_log", "fail log_freshness", "fail partners"]],
    ["fail build_break_contract", async ({ remove }) => remove(snapshotPath), ["fail build_log", "fail log_freshness", "fail partners"]],
    ["fail build_log", async ({ remove }) => remove("hackathon.md"), ["fail log_freshness", "fail partners", "fail repository"]],
    ["fail build_log", async ({ read, write }) => write("hackathon.md", (await read("hackathon.md")).replace("Build Break\n", "Other\n"))],
    ["fail log_freshness", ({ write }) => write("convex/notes.ts", "export const notes = 1;\n")],
    ["fail partners", ({ write }) => write("index.html", "<p>Sentry</p>\n"), ["fail log_freshness"]],
    ["fail fixture", ({ write }) => write("fixtures/approved-50-v1.json", '{"articles":[1]}'), ["fail log_freshness"]],
    ["fail starter_post", ({ remove }) => remove("scripts/starter-runner.mjs")],
    ["fail deployment_files", ({ remove }) => remove(".env.example")],
    ["fail deployment_files", ({ remove }) => remove("vercel.json"), ["fail log_freshness"]],
    ["fail secret_files", ({ write }) => write(".gitignore", ".env\n.artifacts/\n")],
    ["fail privacy_terms", async ({ read, write }) => write("src/main.js", (await read("src/main.js")).replace('"/terms"', '"/rules"')), ["fail log_freshness"]],
    ["fail repository", ({ git }) => git(["remote", "remove", "origin"])],
    ["fail repository", ({ git }) => git(["remote", "set-url", "origin", "https://github.com/team/other"])],
  ];
  for (const [gate, change, alsoOpen = []] of cases) {
    await withReleaseTree(async (repo) => {
      await change(repo);
      const isCommitted = repo.git(["status", "--porcelain"]) === "";
      if (!isCommitted) {
        assert.ok((await openIn(repo.tree)).includes("fail clean_tree"), gate);
        repo.commit("change", "2026-12-16T10:00:00Z");
      }
      const id = gate.split(" ")[1];
      const expected = [...external.filter((item) => !item.endsWith(` ${id}`)), gate, ...alsoOpen].sort();
      assert.deepEqual(await openIn(repo.tree), expected, `${gate}: ${change}`);
    });
  }
});

test("a commit without product work does not make the log stale", async () => {
  await withReleaseTree(async ({ tree, write, commit }) => {
    await write("README.md", "Docs.\n");
    await write("test/a.test.mjs", "");
    commit("docs", "2026-12-16T10:00:00Z");
    assert.deepEqual(await openIn(tree), external);
  });
});

test("an added partner that is only build tooling is a warning", async () => {
  await withReleaseTree(async ({ tree, write, commit, read }) => {
    await write("src/main.js", 'export const routes = ["/privacy", "/terms"];\n');
    await write("vite.config.mjs", 'import { sentryVitePlugin } from "@sentry/vite-plugin";\nexport default { plugins: [sentryVitePlugin()] };\n');
    const sha = commit("tooling", "2026-12-16T10:00:00Z").slice(0, 7);
    const log = (await read("hackathon.md")).replace(/(Last updated:\*\*) .*/, "$1 2026-12-16T10:00:00Z");
    await write("hackathon.md", `${log}\n### 2026-12-16 - ${sha}\nMoved Sentry to the build (\`vite.config.mjs\`).\n`);
    commit("log", "2026-12-16T11:00:00Z");
    assert.deepEqual(await openIn(tree), [...external, "warning partners"].sort());
  });
});

test("a check that would release or use the network is never started", async () => {
  assert.deepEqual(
    reachableScripts({ check: "npm run a && npm test", a: "b", postcheck: "c", test: "d", other: "e" }, "check"),
    ["check", "postcheck", "a", "test"],
  );
  for (const command of [
    "git push",
    "git -C . commit -m x",
    "git tag v1",
    "npm publish",
    "npx convex deploy",
    "convex run a:b",
    "vercel --prod",
    "gh release create",
    "curl https://example.com",
  ]) {
    await withReleaseTree(async ({ tree, write, commit }) => {
      await write("package.json", JSON.stringify({ scripts: { check: "npm run ship", ship: `node a.mjs && ${command}`, "seed:local": "node a.mjs" } }));
      commit("scripts", "2026-12-16T10:00:00Z");
      let runs = 0;
      const gates = await readReleaseGates(tree, () => (runs += 1) > 0);
      assert.equal(runs, 0, command);
      assert.deepEqual(openGates(gates), ["fail commands", "fail local_checks", ...external].sort(), command);
    });
  }
});

const guard = (record) => `
import { appendFileSync } from "node:fs";
import net from "node:net";
import dns from "node:dns";
const refuse = () => { appendFileSync(${JSON.stringify(record)}, "network\\n"); throw new Error("network"); };
globalThis.fetch = refuse;
net.Socket.prototype.connect = refuse;
dns.lookup = refuse;
`;

test("both tools make no request and run only read-only Git commands", async () => {
  await withReleaseTree(async ({ tree, base, git }) => {
    const record = path.join(base, "commands.txt");
    const bin = path.join(base, "bin");
    await mkdir(bin);
    await writeFile(record, "");
    await writeFile(path.join(base, "guard.mjs"), guard(record));
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    for (const name of ["git", "npm", "npx", "convex", "vercel", "gh", "curl", "wget", "ssh"]) {
      const next = name === "git" ? `exec "${realGit}" "$@"` : "exit 0";
      await writeFile(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${record}"\n${next}\n`);
      await chmod(path.join(bin, name), 0o755);
    }
    const url = (file) => JSON.stringify(new URL(`../scripts/${file}`, import.meta.url).href);
    const program = `
      const { checkRelease } = await import(${url("check-release.mjs")});
      const { startLogUpdate, verifyLogUpdate } = await import(${url("build-log-update.mjs")});
      await checkRelease(process.cwd());
      await startLogUpdate(process.cwd());
      const problems = await verifyLogUpdate(process.cwd());
      if (problems.length > 0) throw new Error(JSON.stringify(problems));
    `;
    const state = () => [git(["status", "--porcelain"]), git(["for-each-ref"]), git(["ls-files", "--stage"])];
    const before = state();
    const result = spawnSync(
      process.execPath,
      ["--import", path.join(base, "guard.mjs"), "--input-type=module", "-e", program],
      { cwd: tree, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^release blocked by 6 open gates: /);
    assert.ok(!`${result.stdout}${result.stderr}`.includes("do-not-read"));
    assert.deepEqual(state(), before);

    const commands = (await readFile(record, "utf8")).trim().split("\n");
    assert.deepEqual(commands.filter((line) => !line.startsWith("git ")), ["npm run check"]);
    const used = new Set(
      commands.filter((line) => line.startsWith("git ")).map((line) => line.replace(/^git (?:-c \S+ )?/, "").split(" ")[0]),
    );
    const readOnly = ["check-ignore", "diff", "for-each-ref", "log", "ls-files", "ls-tree", "merge-base", "remote", "rev-parse", "show", "status", "symbolic-ref"];
    assert.deepEqual([...used].filter((name) => !readOnly.includes(name)), []);
    assert.deepEqual([...new Set(commands.filter((line) => / remote /.test(line)))], ["git -c core.quotePath=false remote get-url origin"]);
  });
});

const sourceKeys = ["alpha-blog", "beta-notes"];
const privacyPath = "docs/legal/privacy-terms-skeleton.md";
const digestOf = (text) => createHash("sha256").update(text).digest("hex");
const ignoreRules = ".env\n.env.*\n!.env.example\n.artifacts/\n";

const releaseInputs = async ({ write, commit }) => {
  await write(".gitignore", `${ignoreRules}${readinessPath}\n`);
  await write(privacyPath, "| Approved by | Ziad H |\n| Approved at | 2026-12-30 |\n");
  await write(
    "fixtures/approved-50-v1.json",
    JSON.stringify({
      sources: sourceKeys.map((sourceKey) => ({ sourceKey, approved: true })),
      articles: Array.from({ length: 50 }, (_, index) => index),
    }),
  );
  return commit("release inputs", "2026-12-16T10:00:00Z");
};

const recordText = async (tree, { sha, publicUrl = "https://sample.vercel.app", invalidated = false, mutate = () => {} }) => {
  const { contract } = await readBuildBreakContract(tree);
  const candidate = {
    releaseCommit: sha,
    publicUrl,
    fixtureRevision: "fixture-v1-test",
    providerBudgetVersion: "price:test",
    partnerEvidence: { path: snapshotPath, sha256: digestOf(await readFile(path.join(tree, snapshotPath), "utf8")) },
    privacyTextVersion: `${privacyPath} approved 2026-12-30`,
  };
  const dated = (value) => ({ value, date: "2026-12-16" });
  const granted = {
    environment: "production",
    liveModelCall: "none",
    authorizationDate: "2026-12-16",
    releaseCommit: dated(sha),
    publicUrl: dated("https://sample.vercel.app"),
    fixtureRevision: dated(candidate.fixtureRevision),
    providerBudgetVersion: dated(candidate.providerBudgetVersion),
    partnerEvidence: dated({ ...candidate.partnerEvidence }),
    privacyTextVersion: dated(candidate.privacyTextVersion),
  };
  const authorization = invalidated
    ? { state: "invalidated", invalidatedAt: "2026-12-17", reason: "publicUrl changed" }
    : { state: "granted", granted };
  const record = {
    status: "blocked",
    productName: "sample",
    candidate,
    buildBreak: {
      eligibility: { status: "pass", state: "eligible", cutoff: contract.logFormat.cutoff, earliestProductEvidenceAt: "2026-12-15T10:00:00Z" },
      partner: { status: "pass", id: "sentry", purpose: "error reporting", proofKind: "runtime SDK import", evidencePaths: ["src/main.js"] },
      contract: { status: "pass", path: snapshotPath, role: snapshotRole, sources: contract.sources },
    },
    repository: { status: "pass", url: "https://github.com/team/sample", confirmedOn: "2026-12-16" },
    hosting: { status: "pass", host: "Vercel" },
    auth: { status: "pass", decision: "email magic link", signupPolicy: "open", displayHandlePolicy: "bounded", accountClosure: "supported" },
    privacyTerms: { status: "pass", approvedText: privacyPath, contactRoute: "privacy-contact@example.org" },
    fixture: {
      status: "pass",
      manifestPath: "fixtures/approved-50-v1.json",
      sources: sourceKeys.map((sourceKey) => ({ sourceKey, termsApproved: true, attributionApproved: true })),
    },
    modelBudget: { status: "pass", provider: "Test provider", model: "test-model" },
    pacing: { status: "pass", policy: "no scheduled pacing" },
    abuse: { status: "pass", policy: "per-owner limits" },
    localCheck: { status: "unknown" },
    productionSmoke: { status: "unknown" },
    authorization,
    warnings: [],
  };
  mutate(record);
  return `# Record\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
};

const confirmed = (sha) => ({
  repositoryVisibility: { status: "pass", value: "public", confirmedOn: "2026-12-16", releaseCommit: sha },
  liveApp: { status: "pass", url: "https://sample.vercel.app", confirmedOn: "2026-12-16", releaseCommit: sha },
  partnerWiring: { status: "pass", confirmedOn: "2026-12-16", releaseCommit: sha },
});
const builderIds = ["partner_wiring", "live_app", "repository_visibility"];

const gateMap = async (tree) =>
  Object.fromEntries((await readReleaseGates(tree, () => false)).map(({ id, status, details }) => [id, { status, details }]));

test("a granted record is valid, and goes stale when product code changes after the candidate", async () => {
  await withReleaseTree(async ({ tree, write, commit }) => {
    const sha = await releaseInputs({ write, commit });
    await write(readinessPath, await recordText(tree, { sha }));

    let gates = await gateMap(tree);
    assert.equal(gates.privacy_terms.status, "pass");
    assert.equal(gates.readiness_record.status, "fail");
    assert.deepEqual(gates.readiness_record.details, [`${readinessPath} is blocked`, "localCheck is unknown", "productionSmoke is unknown"]);
    assert.equal(gates.deployment_authorization.status, "pass");

    await write("src/main.js", 'export const routes = ["/privacy", "/terms"];\nexport const changed = true;\n');
    commit("product change", "2026-12-17T10:00:00Z");
    gates = await gateMap(tree);
    assert.equal(gates.deployment_authorization.status, "fail");
    assert.ok(gates.deployment_authorization.details.includes("changed: src/main.js"));
  });
});

test("a builder-recorded invalidation fails the authorization gate and authorizes nothing", async () => {
  await withReleaseTree(async ({ tree, write, commit }) => {
    const sha = await releaseInputs({ write, commit });
    await write(readinessPath, await recordText(tree, { sha, invalidated: true }));
    const gates = await gateMap(tree);
    assert.equal(gates.deployment_authorization.status, "fail");
    assert.match(gates.deployment_authorization.details.join("\n"), /invalidated/);
    assert.equal(gates.readiness_record.status, "fail");
  });
});

test("the private record must stay ignored and untracked", async () => {
  await withReleaseTree(async ({ tree, write, commit, git }) => {
    const sha = await releaseInputs({ write, commit });
    await write(readinessPath, await recordText(tree, { sha }));
    await write(".gitignore", ignoreRules);
    assert.match((await gateMap(tree)).readiness_record.details.join("\n"), /is not ignored by Git/);

    await write(".gitignore", `${ignoreRules}${readinessPath}\n`);
    git(["add", "-f", readinessPath]);
    git(["commit", "-q", "-m", "track the record"]);
    assert.match((await gateMap(tree)).readiness_record.details.join("\n"), /is tracked by Git/);
  });
});

const gatesWith = (mutate) =>
  withReleaseTree(async ({ tree, write, commit }) => {
    const sha = await releaseInputs({ write, commit });
    await write(readinessPath, await recordText(tree, { sha, mutate: (record) => mutate(record, sha) }));
    return { sha, gates: await gateMap(tree) };
  });

test("the builder's dated confirmations pass for the candidate and the check's own facts", async () => {
  const { sha, gates } = await gatesWith((record, candidate) => {
    record.builderSupplier = confirmed(candidate);
  });
  for (const id of builderIds) assert.equal(gates[id].status, "pass", id);
  assert.deepEqual(gates.live_app.details, [`builder confirmed on 2026-12-16 for ${sha}`]);
});

test("a confirmation that is missing, undated, stale, unconfirmed or unnamed stays unknown", async () => {
  const cases = [
    ["live_app", (record) => delete record.builderSupplier],
    ["live_app", (record) => delete record.builderSupplier.liveApp.confirmedOn],
    ["live_app", (record) => (record.builderSupplier.liveApp.confirmedOn = "2026-02-30")],
    ["live_app", (record) => (record.builderSupplier.liveApp.confirmedOn = "2026-12-15")],
    ["live_app", (record) => delete record.builderSupplier.liveApp.releaseCommit],
    ["live_app", (record) => (record.builderSupplier.liveApp.status = "pending")],
    ["repository_visibility", (record) => delete record.builderSupplier.repositoryVisibility],
    ["partner_wiring", (record) => (record.builderSupplier.partnerWiring.confirmedOn = "2026-12-15")],
  ];
  for (const [id, mutate] of cases) {
    const { gates } = await gatesWith((record, sha) => {
      record.builderSupplier = confirmed(sha);
      mutate(record, sha);
    });
    assert.equal(gates[id].status, "unknown", `${id}: ${gates[id].details}`);
  }
});

test("a confirmation that contradicts the check fails its gate, and the gate never passes", async () => {
  const cases = [
    ["repository_visibility", (record) => (record.builderSupplier.repositoryVisibility.value = "private")],
    ["live_app", (record) => (record.builderSupplier.liveApp.url = "https://other.example.org")],
    ["partner_wiring", (record) => (record.buildBreak.partner.id = "unproven")],
  ];
  for (const [id, mutate] of cases) {
    const { gates } = await gatesWith((record, sha) => {
      record.builderSupplier = confirmed(sha);
      mutate(record, sha);
    });
    assert.equal(gates[id].status, "fail", id);
  }
});

test("a confirmation naming another commit fails its gate and invalidates the authorization", async () => {
  const other = "b".repeat(40);
  const { sha, gates } = await gatesWith((record, candidate) => {
    record.builderSupplier = confirmed(candidate);
    record.builderSupplier.liveApp.releaseCommit = other;
  });
  assert.equal(gates.live_app.status, "fail");
  assert.deepEqual(gates.live_app.details, [`the builder confirmation names ${other}, not the candidate`]);
  assert.equal(gates.deployment_authorization.status, "fail");
  assert.deepEqual(gates.deployment_authorization.details, [
    `authorization invalidated: the builder's live_app confirmation names ${other}, not ${sha}`,
  ]);
});

test("the builder confirmation block stays in the ignored private record and is never committed", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const ignored = spawnSync("git", ["check-ignore", "-q", "--no-index", readinessPath], { cwd: root });
  assert.equal(ignored.status, 0, "the private record must be git-ignored");
  const tracked = spawnSync("git", ["log", "--all", "--oneline", "--", readinessPath], { cwd: root, encoding: "utf8" });
  assert.equal(tracked.stdout.trim(), "", "the private record must never appear in history");
});

test("the real private record is ignored, untracked, and valid", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const gates = await gateMap(root);
  const details = gates.readiness_record.details.join("\n");
  assert.doesNotMatch(details, /not ignored|tracked by Git|missing|malformed|invalid/);
  assert.equal(gates.privacy_terms.status, "pass");
});
