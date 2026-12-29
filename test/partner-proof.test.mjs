import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  logFormatPath,
  parsePartners,
  parseSignals,
  partnersPath,
  readBuildBreakContract,
  snapshotPath,
} from "../scripts/build-break-contract.mjs";
import {
  checkPartnerProof,
  comparePartners,
  loadProofFiles,
  provePartners,
} from "../scripts/partner-proof.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { contract } = await readBuildBreakContract(root);
const { partners } = contract;
const hasGit = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root }).status === 0;

const page = '<script type="module" src="/src/main.js"></script>';
const sentryUse = 'import * as Sentry from "@sentry/browser";\nSentry.init({ dsn: import.meta.env.DSN });\n';
const manifest = (value) => JSON.stringify(value);

const prove = async (tree) => {
  const read = async (file) => tree[file] ?? null;
  const files = await loadProofFiles({ partners, paths: Object.keys(tree), read });
  return provePartners({ partners, files });
};
const brief = ({ proven }) =>
  proven.flatMap(({ id, proofs }) => proofs.map(({ kind, use, files }) => `${id} ${kind} ${use} ${files.join()}`));

const workflow = (steps, job = "") => `on: push
jobs:
  build:
    runs-on: ubuntu-latest
${job}    steps:
${steps}
`;

test("the parser reads each partner's known signals", () => {
  const signalsOf = (id) => partners.find((partner) => partner.id === id).signals;
  assert.deepEqual(signalsOf("sentry").packages, ["@sentry/*"]);
  assert.deepEqual(signalsOf("sentry").variables, ["SENTRY_DSN", "SENTRY_AUTH_TOKEN"]);
  assert.deepEqual(signalsOf("entire").files, [".entire/settings.json", ".entire/"]);
  assert.deepEqual(signalsOf("gitcafe").hosts, ["git.cafe/mcp", "git.cafe"]);
});

test("changed signal wording is an error, not a missing signal", async () => {
  const text = await readFile(path.join(root, partnersPath), "utf8");
  for (const [from, to, expected] of [
    ["## Known signals", "## Signals", /exactly one "Known signals"/],
    ["### Sentry", "### Sentinel", /unknown partner "Sentinel"/],
    ["### Sentry", "### Convex", /repeats the signals/],
    ["- Packages: `@sentry/*`", "- Libraries: `@sentry/*`", /malformed signal/],
    ["- Packages: `@sentry/*`", "- Packages: @sentry", /malformed signal/],
  ]) {
    assert.ok(text.includes(from));
    assert.throws(() => parseSignals(text.replace(from, to), parsePartners(text)), expected);
  }
});

test("each accepted kind of proof passes and names its files", async () => {
  const cases = {
    "an SDK call": [
      { "index.html": page, "src/main.js": 'import "./errors.js";', "src/errors.js": sentryUse },
      ["sentry import runtime src/errors.js"],
    ],
    "an SDK call behind a wrapper and a re-export": [
      {
        "index.html": page,
        "src/main.js": 'import { start } from "./index.js";\nstart();',
        "src/index.js": 'export { start } from "./errors.js";',
        "src/errors.js": 'import { init } from "@sentry/browser";\nexport const start = () => init({});',
      },
      ["sentry import runtime src/errors.js"],
    ],
    "a dynamic import": [
      { "index.html": page, "src/main.js": 'const load = async () => await import("supermemory");\nload();' },
      ["supermemory import runtime src/main.js"],
    ],
    "a Convex function": [
      {
        "convex/crawl.ts":
          'import Firecrawl from "@mendable/firecrawl-js";\nexport const run = internalAction({ handler: async () => new Firecrawl({}) });',
      },
      ["firecrawl import runtime convex/crawl.ts"],
    ],
    "compiled ReScript, reported by its source": [
      {
        "index.html": '<script src="/lib/es6/src/App.res.mjs"></script>',
        "src/App.res": "",
        "lib/es6/src/App.res.mjs": sentryUse,
      },
      ["sentry import runtime src/App.res"],
    ],
    "a registered Convex component": [
      {
        "convex/convex.config.ts":
          'import { defineApp } from "convex/server";\nimport workos from "@convex-dev/workos-authkit/convex.config";\nconst app = defineApp();\napp.use(workos);\nexport default app;',
      },
      [
        "convex import runtime convex/convex.config.ts",
        "convex component runtime convex/convex.config.ts",
        "workos component runtime convex/convex.config.ts",
      ],
    ],
    "an API-host call": [
      {
        "convex/video.ts":
          'const base = "https://api.hedra.com";\nexport const make = action({ handler: async () => fetch(`${base}/v1/videos`, { method: "POST" }) });',
      },
      ["hedra api_host runtime convex/video.ts"],
    ],
    "an API-host call through an imported address": [
      {
        "convex/video.ts": 'import { base } from "./hosts";\nexport const make = action({ handler: () => fetch(base + "/v1") });',
        "convex/hosts.ts": 'export const base = "https://api.instabox.sh";',
      },
      ["instabox api_host runtime convex/video.ts"],
    ],
    "tool configuration": [
      { ".entire/settings.json": '{"enabled":true}' },
      ["entire config tooling .entire/settings.json"],
    ],
    "configuration for an installed tool": [
      {
        "package.json": manifest({ devDependencies: { "@revyl/verify": "1.0.0" } }),
        "verify.config.ts": "export default { flows: ['login'] };",
      },
      ["revyl config tooling verify.config.ts"],
    ],
    "a build plugin": [
      {
        "vite.config.mjs":
          'import { sentryVitePlugin } from "@sentry/vite-plugin";\nexport default { plugins: [sentryVitePlugin()] };',
      },
      ["sentry import tooling vite.config.mjs"],
    ],
    "a CI action": [
      { ".github/workflows/ci.yml": workflow("      - uses: getsentry/action-release@v3") },
      ["sentry ci tooling .github/workflows/ci.yml"],
    ],
    "a CI command": [
      { ".github/workflows/ci.yml": workflow("      - name: Check\n        run: |\n          npm ci\n          CI=1 npx --yes @revyl/verify@1.2.0 run") },
      ["revyl ci tooling .github/workflows/ci.yml"],
    ],
    "a CI command inside a package script": [
      {
        "package.json": manifest({ scripts: { release: "npm run build && sentry-cli releases new" } }),
        ".github/workflows/ci.yml": workflow("      - run: npm run release"),
      },
      ["sentry ci tooling .github/workflows/ci.yml"],
    ],
  };
  for (const [name, [tree, expected]] of Object.entries(cases)) {
    assert.deepEqual(brief(await prove(tree)), expected, name);
  }
});

test("mentions, blanks, and dead integrations are not proof", async () => {
  const live = (text) => ({ "index.html": page, "src/main.js": text });
  const cases = {
    "a manifest dependency": { "package.json": manifest({ dependencies: { "@sentry/browser": "1.0.0" } }) },
    "a doc mention": { "README.md": sentryUse, "docs/setup.js": sentryUse },
    "an environment name": { ".env.example": "SENTRY_DSN=", ...live("const names = ['SENTRY_DSN'];") },
    "agent tooling": {
      ".claude/skills/sentry/run.js": sentryUse,
      ".agents/sentry.json": '{"on":true}',
      ".mcp.json": '{"mcpServers":{"treg":{"url":"https://treg.to/mcp"}}}',
    },
    "a test": { ...live('import "./a.test.js";'), "src/a.test.js": sentryUse, "test/main.js": sentryUse },
    "a file nothing reaches": { ...live("start();"), "src/errors.js": sentryUse },
    "a page script that is commented out": { "index.html": `<!-- ${page} -->`, "src/main.js": sentryUse },
    "a blank file": live(""),
    "an unused import": live('import * as Sentry from "@sentry/browser";'),
    "a type-only import": live('import type { Event } from "@sentry/browser";\nsend<Event>();'),
    "a placeholder mention": live('import * as Sentry from "@sentry/browser";\nvoid Sentry;\nconsole.log(Sentry);'),
    "a function nothing calls": live('import * as Sentry from "@sentry/browser";\nexport const start = () => Sentry.init({});'),
    "a switched-off branch": live('import * as Sentry from "@sentry/browser";\nif (false) Sentry.init({});'),
    "commented-out code": live(`/*\n${sentryUse}*/`),
    "an address that is not requested": live('const site = "https://api.hedra.com";\nshow(site);'),
    "an address in a request body": live('fetch("/save", { body: "https://api.hedra.com" });'),
    "another host": live('fetch("https://api.hedra.com.example.org/v1");'),
    "an unregistered component": {
      "convex/convex.config.ts": 'import workos from "@convex-dev/workos/convex.config";\nexport default make(workos);',
    },
    "blank configuration": { ".entire/settings.json": "{}", ".revyl/config.yml": "# later\n" },
    "configuration for a missing tool": { "verify.config.ts": "export default { flows: ['login'] };" },
    "a CI mention": { ".github/workflows/ci.yml": workflow("      # - run: npx sentry-cli\n      - run: echo sentry\n      - run: npm install @sentry/cli") },
    "a switched-off CI step": { ".github/workflows/ci.yml": workflow("      - run: sentry-cli info\n        if: false") },
    "a switched-off CI job": { ".github/workflows/ci.yml": workflow("      - run: sentry-cli info", "    if: false\n") },
    "a workflow without a trigger": { ".github/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - run: sentry-cli info" },
  };
  for (const [name, tree] of Object.entries(cases)) {
    assert.deepEqual(brief(await prove(tree)), [], name);
  }
});

test("a reached ReScript module without compiled output is a problem", async () => {
  const { problems } = await prove({
    "index.html": '<script src="/lib/es6/src/App.res.mjs"></script>',
    "src/App.res": "",
  });
  assert.deepEqual(problems.map(({ code, path: file }) => `${code} ${file}`), ["missing_build src/App.res"]);
});

test("claims are compared with proof and the installed catalog", () => {
  const proven = [{ id: "convex" }, { id: "workos" }];
  assert.deepEqual(comparePartners({ partners, proven, claimed: ["convex", "sentry", "acme"] }), {
    unknown: ["acme"],
    unproven: ["sentry"],
    omitted: ["workos"],
  });
  assert.deepEqual(comparePartners({ partners, proven, claimed: ["convex", "workos"] }), {
    unknown: [],
    unproven: [],
    omitted: [],
  });
});

test("a checkout is checked without opening a secret file", async () => {
  const tree = await mkdtemp(path.join(os.tmpdir(), "partner-proof-"));
  try {
    for (const file of [partnersPath, logFormatPath, snapshotPath]) {
      await cp(path.join(root, file), path.join(tree, file));
    }
    const write = async (file, text) => {
      await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
      await writeFile(path.join(tree, file), text);
    };
    await write("index.html", page);
    await write("src/main.js", sentryUse);
    await write(".env", "SECRET=1");
    await write(".env.config.js", 'import "@workos-inc/node";');
    await write("src/.env.js", "SECRET");
    await symlink("../.env", path.join(tree, "src/linked.js"));
    await write("hackathon.md", "# Hackathon log\n\n- **Partner stack:** convex, acme\n");
    const codes = ({ problems }) => problems.map(({ code, line }) => `${line ?? "-"} ${code}`);

    assert.deepEqual(codes(await checkPartnerProof(tree)), ["- missing_git"]);
    const git = (...args) => assert.equal(spawnSync("git", args, { cwd: tree }).status, 0);
    git("init", "-q");
    git("add", "-f", ".");
    await write("src/untracked.js", 'import "./main.js";');

    const opened = [];
    const readTree = async (file) => {
      opened.push(file);
      return readFile(path.join(tree, file), "utf8");
    };
    await checkPartnerProof(tree, readTree);
    assert.ok(opened.includes("src/main.js"));
    assert.ok(!opened.includes("src/untracked.js"));
    assert.deepEqual(opened.filter((file) => file.includes(".env")), []);

    const result = await checkPartnerProof(tree);
    assert.deepEqual(brief(result), ["sentry import runtime src/main.js"]);
    assert.deepEqual(codes(result), ["3 unknown_partner", "3 unproven_partner", "3 omitted_partner"]);
    assert.ok(!JSON.stringify(result).includes("SECRET"));

    await write("hackathon.md", "# Hackathon log\n\n- **Partner stack:** none yet\n");
    assert.deepEqual(codes(await checkPartnerProof(tree)), ["3 omitted_partner"]);
    await rm(path.join(tree, "hackathon.md"));
    assert.deepEqual(codes(await checkPartnerProof(tree)), ["- missing_log"]);
    await rm(path.join(tree, partnersPath));
    assert.deepEqual(await checkPartnerProof(tree).then(({ proven }) => proven), []);
    assert.deepEqual(codes(await checkPartnerProof(tree)), ["- missing_reference"]);
  } finally {
    await rm(tree, { recursive: true, force: true });
  }
});

test("this repository proves its partners, including WorkOS", { skip: !hasGit && "needs Git" }, async () => {
  const { proven, problems } = await checkPartnerProof(root);
  const filesOf = (id) =>
    proven.find((partner) => partner.id === id)?.proofs.filter(({ use }) => use === "runtime").flatMap(({ files }) => files);
  assert.deepEqual(proven.map(({ id }) => id), ["convex", "workos", "sentry"]);
  assert.ok(filesOf("convex").includes("convex/schema.ts"));
  assert.deepEqual(filesOf("workos"), ["convex/workosProvider.ts"]);
  assert.deepEqual(filesOf("sentry"), ["src/sentry.js"]);

  // The log may be corrected later; until then the omission must be reported.
  const log = await readFile(path.join(root, "hackathon.md"), "utf8");
  const listsWorkOs = /^- \*\*Partner stack:\*\*.*\bworkos\b/m.test(log);
  assert.deepEqual(problems.map(({ code, message }) => `${code} ${message}`), listsWorkOs ? [] : [
    "omitted_partner omits workos, which the repository uses",
  ]);
});
