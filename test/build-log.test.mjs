import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  logFormatPath,
  partnersPath,
  readBuildBreakContract,
  snapshotPath,
} from "../scripts/build-break-contract.mjs";
import { checkBuildLog, lintBuildLog, logPath, scanPrivateData } from "../scripts/build-log.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { contract } = await readBuildBreakContract(root);
const hasGit = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root }).status === 0;

const goodLog = `# Hackathon log

- **Project:** Sample
- **Event:** Build Break
- **What it does:** Shares short notes
  between friends.
- **Live app:** https://sample.example.com
- **Repo:** https://github.com/team/sample
- **Frontend:** Vercel
- **Convex deployment:** https://calm-otter-123.convex.cloud
- **Components:** @convex-dev/agent, rate-limiter
- **Partner stack:** convex, sentry
- **Convex features:** schema, queries
- **Auth:** WorkOS
- **AI models:** none
- **Started:** 2026-12-15T01:00:00Z
- **Last updated:** 2026-12-17T09:00:00Z

## Partner evidence

- **Convex:** schema and queries (\`convex/schema.ts\`, \`convex/notes.ts\`)
- **Sentry:** error capture (\`src/sentry.js\`)

## Log

### before Build Break
Sketched the data model (\`convex/schema.ts\`).

### 2026-12-15 - aaaaaaa
Added notes (\`convex/old-notes.ts\`, \`convex/\`). Set \`SAMPLE_KEY\`.

### 2026-12-16 - bbbbbbb
Renamed the notes module (\`convex/notes.ts\`).

### 2026-12-17 - working tree
Added error capture (\`src/sentry.js\`).
`;

const current = new Set(["convex/schema.ts", "convex/notes.ts", "src/sentry.js"]);
const commits = {
  aaaaaaa: { time: Date.parse("2026-12-15T10:00:00Z"), files: new Set(["convex", "convex/old-notes.ts"]) },
  bbbbbbb: { time: Date.parse("2026-12-16T10:00:00Z"), files: new Set(["convex/notes.ts"]) },
  ccccccc: { time: Date.parse("2026-12-16T08:00:00Z"), files: new Set(["convex/notes.ts"]) },
};
const lint = (text, { readCommit = (sha) => commits[sha] ?? null } = {}) =>
  lintBuildLog({ text, contract, existsNow: async (file) => current.has(file), readCommit });
const brief = (problems) => problems.map(({ line, code }) => `${line} ${code}`);
const swap = (from, to, text = goodLog) => {
  assert.ok(text.includes(from), from);
  return text.replace(from, () => to);
};
const setField = (label, value) =>
  goodLog.replace(new RegExp(`(- \\*\\*${label}:\\*\\*) .*(?:\\n  .*)*`), (_, start) => `${start} ${value}`);

test("a good log has no problems", async () => {
  assert.deepEqual(await lint(goodLog), []);
  assert.deepEqual(await lint(goodLog.replaceAll("\n", "\r\n")), []);
  assert.deepEqual(scanPrivateData(goodLog), []);
});

test("each broken rule is reported at its line", async () => {
  const entry = (heading, body = "Added notes (`convex/notes.ts`).") => `### ${heading}\n${body}\n\n`;
  const lastEntry = "### 2026-12-17 - working tree";
  const cases = [
    ["# Hackathon log", "# Build log", ["1 title"]],
    ["- **Event:** Build Break\n", "", ["18 missing_label"]],
    ["- **Auth:** WorkOS", "- **Auth:** WorkOS\n- **Auth:** WorkOS", ["15 repeated_label"]],
    ["- **Auth:** WorkOS", "- **Auth:** WorkOS\n- **Score:** 10", ["15 unknown_label"]],
    ["- **Auth:** WorkOS\n- **AI models:** none", "- **AI models:** none\n- **Auth:** WorkOS", ["14 misplaced_label"]],
    ["- **Auth:** WorkOS", "- **Auth:** WorkOS\nLoose text", ["15 stray_text"]],
    ["## Partner evidence", "## Partners", ["19 unknown_section", "36 missing_section"]],
    ["## Log\n", "## Log\n\n## Log\n", ["24 empty_log", "26 repeated_section"]],
    ["- **Sentry:** error capture (`src/sentry.js`)\n", "", ["19 missing_partner"]],
    ["- **Sentry:** error", "- **WorkOS:** error", ["19 missing_partner", "22 unknown_partner"]],
    ["error capture (`src/sentry.js`)\n\n", "error capture\n\n", ["22 partner_evidence"]],
    ["- **Sentry:** error capture (`src/sentry.js`)", "- **Sentry:** error capture (`src/gone.js`)", ["22 missing_file"]],
    ["## Log\n", "## Log\n\nLoose text\n", ["26 stray_text"]],
    ["Added error capture (`src/sentry.js`).", "", ["35 empty_entry"]],
    ["Added error capture (`src/sentry.js`).", "Added error capture with `npm`.", ["35 entry_files"]],
    ["Added error capture (`src/sentry.js`).", "Added capture (`src/gone.js`).", ["36 missing_file"]],
    ["(`convex/notes.ts`).\n\n### 2026-12-17", "(`convex/old-notes.ts`).\n\n### 2026-12-17", ["33 missing_file"]],
    ["2026-12-16 - bbbbbbb", "2026-12-16 - ddddddd", ["32 unknown_commit"]],
    ["2026-12-16 - bbbbbbb", "2026-12-17 - bbbbbbb", ["32 entry_heading"]],
    ["2026-12-16 - bbbbbbb", `2026-12-16 - ${"b".repeat(40)}`, ["32 entry_heading"]],
    ["2026-12-16 - bbbbbbb", "2026-12-16", ["32 entry_heading"]],
    ["2026-12-16 - bbbbbbb", "Dec 16 - bbbbbbb", ["32 entry_heading"]],
    ["2026-12-17 - working tree", "2026-02-30 - working tree", ["35 entry_heading"]],
    ["2026-12-17 - working tree", "2026-12-14 - working tree", ["35 entry_order"]],
    ["2026-12-17 - working tree", "2026-12-13 - working tree", ["35 entry_heading", "35 entry_order"]],
    [lastEntry, `${entry("2026-12-16 - ccccccc")}${lastEntry}`, ["35 entry_order"]],
    [lastEntry, `${entry("2026-12-16 - bbbbbbb")}${lastEntry}`, ["35 repeated_entry"]],
    [lastEntry, `${entry("before Build Break")}${lastEntry}`, ["35 entry_order"]],
  ];
  for (const [from, to, expected] of cases) {
    assert.deepEqual(brief(await lint(swap(from, to))), expected, to || from);
  }
  const lines = goodLog.split("\n");
  [lines[20], lines[21]] = [lines[21], lines[20]];
  assert.deepEqual(brief(await lint(lines.join("\n"))), ["21 misplaced_partner"]);
  assert.equal(brief(await lint("")).at(0), "1 title");
});

test("every header field accepts only its allowed values", async () => {
  const matrix = {
    Project: [["Any name"], [""]],
    Event: [["Build Break"], ["build break", "Other"]],
    "What it does": [["Not documented yet", "Shares notes."], ["", "Shares notes", "Shares notes. Also chats."]],
    "Live app": [
      ["https://a.convex.site", "https://a.chatgpt.site", "https://example.com/app"],
      ["none", "http://example.com", "https://localhost", "https://10.0.0.1", "https://a.example.com, https://b.example.com"],
    ],
    Repo: [
      ["private", "none", "https://github.com/a/b"],
      ["not deployed", "git@github.com:a/b", "https://github.com/a/b.git", "https://github.com/a/b/", "https://github.com"],
    ],
    Frontend: [
      ["Codex Sites", "Convex static hosting", "Vercel", "Netlify", "Other", "not deployed"],
      ["vercel", "none", "Vercel, Netlify"],
    ],
    "Convex deployment": [
      ["unknown", "https://a.convex.cloud", "https://a.convex.site"],
      ["not deployed", "none", "https://example.com", "https://a.convex.cloud/x", "https://convex.cloud.example.com"],
    ],
    Components: [["none", "@convex-dev/agent"], ["none yet", "", "a, a", "none, a", "a,b"]],
    "Partner stack": [[], ["none", "sentry, convex", "convex, convex, sentry", "Convex, sentry", "convex, sentry, acme"]],
    "Convex features": [
      ["none yet", "queries, HTTP actions, full-text search"],
      ["none", "queries, queries", "magic", "none yet, queries"],
    ],
    Auth: [
      ["Convex Auth", "WorkOS", "Clerk", "Better Auth", "none", "Other (lucia)", "Other (@scope/auth)"],
      ["Other", "Other ()", "workos", "WorkOS (lucia)", "WorkOS, Clerk"],
    ],
    "AI models": [["none", "gpt-5.6", "anthropic/claude (Convex AI Gateway), b"], ["", "a, a", "none, a", "some model"]],
    Started: [["2026-12-15T01:00:00.000Z"], ["2026-12-15", "2026-12-15T01:00:00+01:00", "2026-02-30T01:00:00Z", "2026-12-18T01:00:00Z"]],
    "Last updated": [["2026-12-18T01:00:00Z"], ["none", "2026-12-16T09:00:00Z"]],
  };
  assert.deepEqual(Object.keys(matrix), contract.logFormat.fields.map(({ label }) => label));
  for (const [label, [good, bad]] of Object.entries(matrix)) {
    for (const value of good) assert.deepEqual(await lint(setField(label, value)), [], `${label}: ${value}`);
    for (const value of bad) {
      const problems = (await lint(setField(label, value))).filter(({ code }) => code === "field_value");
      assert.equal(problems.length, 1, `${label}: ${value}`);
      if (value.length > 6) assert.ok(!problems[0].message.includes(`"${value}"`));
    }
  }
  const empty = swap("- **Convex:** schema and queries (`convex/schema.ts`, `convex/notes.ts`)\n- **Sentry:** error capture (`src/sentry.js`)\n", "", setField("Partner stack", "none yet"));
  assert.deepEqual(await lint(empty), []);
  const offline = setField("Live app", "not deployed");
  assert.deepEqual(await lint(offline), []);
  assert.deepEqual(brief(await lint(swap("https://calm-otter-123.convex.cloud", "not deployed", offline))), []);
  assert.deepEqual(brief(await lint(swap("https://calm-otter-123.convex.cloud", "unknown", offline))), ["10 field_value"]);
});

test("a date alone is allowed only without Git history", async () => {
  const dated = goodLog.replace(/ - aaaaaaa| - bbbbbbb/g, "").replace("convex/old-notes.ts`, `convex/", "convex/notes.ts");
  assert.deepEqual(await lint(dated, { readCommit: null }), []);
  assert.deepEqual(brief(await lint(dated)), ["29 entry_heading", "32 entry_heading"]);
  assert.deepEqual(brief(await lint(goodLog, { readCommit: null })), ["29 unknown_commit", "32 unknown_commit"]);
});

const withRepository = async (run) => {
  const tree = await mkdtemp(path.join(os.tmpdir(), "build-log-"));
  const git = (...args) => {
    const result = spawnSync("git", args, {
      cwd: tree,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_COMMITTER_DATE: "2026-12-15T23:30:00-08:00",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    for (const file of [partnersPath, logFormatPath, snapshotPath]) {
      await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
      await cp(path.join(root, file), path.join(tree, file));
    }
    await mkdir(path.join(tree, "convex"));
    await writeFile(path.join(tree, "convex/old-name.ts"), "");
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    return await run(tree, git);
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
};

test("an entry's files are checked at its commit and evidence files now", async () => {
  await withRepository(async (tree, git) => {
    const sha = git("rev-parse", "--short", "HEAD");
    await rename(path.join(tree, "convex/old-name.ts"), path.join(tree, "convex/newName.ts"));
    const log = `${goodLog.slice(0, goodLog.indexOf("## Partner evidence"))}## Partner evidence

- **Convex:** queries (\`convex/newName.ts\`)

## Log

### 2026-12-16 - ${sha}
Added queries (\`convex/old-name.ts\`).
`.replace("convex, sentry", "convex");
    const check = async (text) => {
      await writeFile(path.join(tree, logPath), text);
      const problems = await checkBuildLog(tree);
      assert.equal(await readFile(path.join(tree, logPath), "utf8"), text);
      return problems.map(({ code, message }) => `${code}: ${message}`);
    };
    const status = git("status", "--porcelain");
    assert.deepEqual(await check(log), []);
    assert.equal(git("status", "--porcelain"), `${status}\n?? ${logPath}`);

    const missing = "missing_file: names `convex/old-name.ts`, which does not exist";
    assert.deepEqual(await check(log.replace("newName", "old-name")), [missing]);
    assert.equal((await check(log.replace("newName", "newname"))).length, 1);
    assert.equal((await check(log.replace("convex/newName.ts", "convex/../convex/newName.ts"))).length, 1);
    assert.deepEqual(await check(log.replace("`convex/old-name.ts`", "`convex/newName.ts`")), [
      "missing_file: names `convex/newName.ts`, which was not in the entry's commit",
    ]);
    assert.deepEqual(await check(log.replace("2026-12-16 -", "2026-12-15 -")), [
      "entry_heading: has a date that is not its commit's UTC date",
    ]);

    // A changed reference blocks the lint, but the scan still runs.
    await writeFile(path.join(tree, partnersPath), `${await readFile(path.join(tree, partnersPath), "utf8")}\n`);
    await writeFile(path.join(tree, logPath), `${log}\nMail someone@example.com\n`);
    assert.deepEqual((await checkBuildLog(tree)).map(({ code }) => code), ["stale_vector", "private_address"]);
    await rm(path.join(tree, logPath));
    assert.deepEqual((await checkBuildLog(tree)).map(({ code }) => code), ["stale_vector", "missing_log"]);
  });
});

test("private data is reported by kind and line and never repeated", () => {
  const key = "a1B2".repeat(9);
  const cases = {
    private_secret: [
      `sk-${key}`,
      `ghp_${key}`,
      `AKIA${"A1B2".repeat(4)}`,
      `${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)}`,
      `prod:calm-otter-123|${key}`,
      `https://${"0a".repeat(16)}@o1.ingest.example.com/2`,
      key,
      "k57a".repeat(8),
    ],
    private_credential: [
      "https://user:hunter22@example.com",
      "Bearer abc123def456",
      "Cookie: session=abc",
      "SAMPLE_API_KEY=abcd",
      "password: hunter22",
    ],
    private_address: ["claims-1949@example.com", "josé@example.co.uk", "12 North Main Street", "37.77493, -122.41942"],
    private_phone: ["+1 415 555 0100", "(415) 555-0100", "415.555.0100", "+442071838750"],
    private_host: ["db.internal", "https://intranet/wiki", "http://db.corp/x", "192.168.1.20", "10.0.0.4", "localhost:3210"],
    private_sourced_name: [
      "From: Jane",
      "From: Jane Doe",
      "Jane Doe <[redacted inbox]>",
      "a reply from Jane\nDoe",
      "an email from Seán O'Brien",
      "Mary-Ann McDonald replied",
    ],
  };
  for (const [code, samples] of Object.entries(cases)) {
    for (const sample of samples) {
      const problems = scanPrivateData(`First line.\nThen ${sample} arrived.`);
      assert.deepEqual(problems.map((item) => `${item.line} ${item.code}`), [`2 ${code}`], sample);
      for (const part of sample.split(/\s+/)) {
        if (part.length > 4) assert.ok(!JSON.stringify(problems).includes(part), sample);
      }
    }
  }
});

test("the lint does not repeat a private file name", async () => {
  const problems = await lint(swap("(`src/sentry.js`)\n", "(`src/jane@example.com.js`, `jane@example.com`)\n"));
  assert.deepEqual(brief(problems), ["22 missing_file", "22 missing_file"]);
  assert.ok(!JSON.stringify(problems).includes("jane"));
});

test("ordinary log text is not private data", () => {
  const knownNames = [...contract.partners.map(({ name }) => name), "Convex Auth"];
  for (const sample of [
    "`convex@latest`, `name@1.0.0`, `@convex-dev/agent@0.1.0-beta.rc`",
    "https://calm-otter-123.convex.cloud and https://sample.convex.site",
    "Built by Jane Doe",
    "Author: Jane Doe",
    "a human replied from Gmail",
    "an email from WorkOS, a message from Anchor Browser, a reply from Convex Auth",
    "[redacted inbox] received the magic link email",
    "`AGENTMAIL_INBOX_ID`, `SENTRY_DSN`, and token: refresh handling",
    "`.env.local`, `src/foo.internal.ts`, and `convex/_generated/api.d.ts`",
    "2026-12-14T17:02:11Z, 868/868 tests, version 10.1.0",
    `commit ${"3f2a91c0".repeat(5)}`,
  ]) {
    assert.deepEqual(scanPrivateData(sample, knownNames), [], sample);
  }
});

test("the real log has no deviations", { skip: !hasGit && "needs Git history" }, async () => {
  assert.deepEqual(await checkBuildLog(root), []);
});
