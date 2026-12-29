import assert from "node:assert/strict";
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
} from "../scripts/build-break-contract.mjs";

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
