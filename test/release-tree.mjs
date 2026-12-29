// A synthetic repository with all the release evidence a local check can see.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logFormatPath, partnersPath, snapshotPath } from "../scripts/build-break-contract.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

const app = {
  "package.json": JSON.stringify({
    scripts: { check: "node check.mjs", "check:release": "node release.mjs", "seed:local": "node seed.mjs" },
  }),
  ".gitignore": ".env\n.env.*\n!.env.example\n.artifacts/\n",
  ".env.example": "SENTRY_DSN=\n",
  "index.html": '<script type="module" src="/src/main.js"></script>\n',
  "vercel.json": '{"rewrites":[{"source":"/callback","destination":"/index.html"}]}\n',
  "convex/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
  "convex/starterPost.ts": "export const starter = 1;\n",
  "scripts/starter-runner.mjs": "export const run = 1;\n",
  "src/main.js":
    'import * as Sentry from "@sentry/browser";\nSentry.init({});\nexport const routes = ["/privacy", "/terms"];\n',
  "fixtures/approved-50-v1.json": JSON.stringify({ articles: Array.from({ length: 50 }, (_, index) => index) }),
};

const logText = (sha) => `# Hackathon log

- **Project:** Sample
- **Event:** Build Break
- **What it does:** Shares short notes.
- **Live app:** not deployed
- **Repo:** https://github.com/team/sample
- **Frontend:** Vercel
- **Convex deployment:** not deployed
- **Components:** none
- **Partner stack:** convex, sentry
- **Convex features:** schema
- **Auth:** none
- **AI models:** none
- **Started:** 2026-12-15T10:00:00Z
- **Last updated:** 2026-12-15T10:00:00Z

## Partner evidence

- **Convex:** schema (\`convex/schema.ts\`)
- **Sentry:** error capture (\`src/main.js\`)

## Log

### 2026-12-15 - ${sha}
Added the schema (\`convex/schema.ts\`).
`;

export const withReleaseTree = async (run) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "release-tree-"));
  const tree = path.join(base, "repository");
  const git = (args, time = "2026-12-15T10:00:00Z") => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time };
    for (const role of ["AUTHOR", "COMMITTER"]) {
      env[`GIT_${role}_NAME`] = "Test";
      env[`GIT_${role}_EMAIL`] = "test@example.com";
    }
    const result = spawnSync("git", args, { cwd: tree, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = async (file, text, time) => {
    const target = path.join(tree, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
    if (time) await utimes(target, new Date(time), new Date(time));
  };
  const commit = (message, time) => {
    git(["add", "-A"]);
    git(["commit", "-q", "-m", message], time);
    return git(["rev-parse", "HEAD"]);
  };
  try {
    for (const file of [partnersPath, logFormatPath, snapshotPath]) {
      await cp(path.join(root, file), path.join(tree, file));
    }
    for (const [file, text] of Object.entries(app)) await write(file, text);
    git(["init", "-q"]);
    git(["remote", "add", "origin", "git@github.com:team/sample.git"]);
    const sha = commit("app");
    await write("hackathon.md", logText(sha.slice(0, 7)));
    commit("log", "2026-12-15T11:00:00Z");
    // Opening this file fails, so a check that reads it fails too.
    await write(".env", "SAMPLE_VALUE=do-not-read\n");
    await chmod(path.join(tree, ".env"), 0);
    return await run({
      tree,
      base,
      git,
      write,
      commit,
      read: (file) => readFile(path.join(tree, file), "utf8"),
      remove: (file) => rm(path.join(tree, file), { recursive: true }),
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
};
