import assert from "node:assert/strict";
import test from "node:test";
import { isProductFile, startLogUpdate, verifyLogUpdate } from "../scripts/build-log-update.mjs";
import { logPath } from "../scripts/build-log.mjs";
import { withReleaseTree } from "./release-tree.mjs";

const codes = (problems) => problems.map(({ code }) => code);
const entry = (heading, text = "Added notes (`convex/notes.ts`).") => `\n### ${heading}\n${text}\n`;
const setField = (text, label, value) => text.replace(new RegExp(`(\\*\\*${label}:\\*\\*) .*`), `$1 ${value}`);
const time = "2026-12-16T10:00:00Z";

// Commits one new product file, starts an update, and returns its log and SHA.
const startWithNotes = async ({ write, commit, read, tree }) => {
  await write("convex/notes.ts", "export const notes = 1;\n");
  const sha = commit("notes", time).slice(0, 7);
  await startLogUpdate(tree);
  return { sha, log: setField(await read(logPath), "Last updated", time) };
};

test("only work on the app is product evidence", () => {
  for (const file of ["convex/schema.ts", "src/App.res", "index.html", "vite.config.mjs", "vercel.json", ".github/workflows/ci.yml"]) {
    assert.ok(isProductFile(file), file);
  }
  for (const file of [
    "README.md",
    "convex/README.md",
    "convex/_generated/api.d.ts",
    "package.json",
    "package-lock.json",
    "skills-lock.json",
    ".agents/skills/a/run.ts",
    ".claude/settings.json",
    "docs/a.html",
    "test/a.test.mjs",
    "src/a.test.js",
    "scripts/check.mjs",
    logPath,
  ]) {
    assert.ok(!isProductFile(file), file);
  }
});

test("without new product work the log must stay the same", async () => {
  await withReleaseTree(async (repo) => {
    const { tree, write, commit, read } = repo;
    await write("README.md", "Docs only.\n");
    await write(".agents/skills/a/SKILL.md", "Tooling.\n");
    await write("convex/schema.ts", (await read("convex/schema.ts")).replace("({})", "( {} )"));
    commit("docs, tooling, and spacing", time);
    const log = await read(logPath);
    await startLogUpdate(tree);
    assert.deepEqual(await verifyLogUpdate(tree), []);
    assert.deepEqual(await verifyLogUpdate(tree), []);
    assert.equal(await read(logPath), log);

    await write(logPath, `${log}${entry("2026-12-16 - working tree", "Tidied (`convex/schema.ts`).")}`);
    assert.deepEqual(codes(await verifyLogUpdate(tree)), ["extra_entry"]);
    await write(logPath, setField(log, "Last updated", time));
    assert.deepEqual(codes(await verifyLogUpdate(tree)), ["lost_correction"]);
  });
});

test("new product work needs exactly one entry", async () => {
  await withReleaseTree(async (repo) => {
    const { tree, write, commit, read } = repo;
    const original = await read(logPath);
    const { sha, log } = await startWithNotes(repo);
    const check = async (text, refreshed) => {
      await write(logPath, text);
      return codes(await verifyLogUpdate(tree, refreshed));
    };
    const good = `${log}${entry(`2026-12-16 - ${sha}`)}`;
    assert.deepEqual(await check(good), []);
    assert.equal(await read(logPath), good);
    assert.deepEqual(await check(original), ["missing_entry", "stale_time"]);
    assert.deepEqual(await check(`${good}${entry(`2026-12-16 - ${sha}`)}`), ["extra_entry", "repeated_entry"]);
    assert.deepEqual(await check(`${log}${entry("2026-12-16 - working tree")}`), ["entry_boundary"]);
    assert.deepEqual(await check(good.replace("Added the schema", "Added a schema")), ["lost_entry"]);
    assert.deepEqual(await check(setField(good, "Project", "Other")), ["lost_correction"]);
    assert.deepEqual(await check(good.replace("error capture", "errors")), ["lost_correction"]);
    assert.deepEqual(await check(good.replace("error capture", "errors"), ["Partner evidence"]), []);
    assert.deepEqual(await check(setField(good, "Convex features", "schema, queries"), ["Convex features"]), []);
    assert.deepEqual(await check(good, ["Score"]), ["unknown_label"]);

    // Once committed, the same update has nothing left to add.
    await write(logPath, good);
    commit("log", "2026-12-16T11:00:00Z");
    await startLogUpdate(tree);
    assert.deepEqual(await verifyLogUpdate(tree), []);
  });
});

test("uncommitted product work gets one entry that later work may extend", async () => {
  await withReleaseTree(async ({ tree, write, read }) => {
    await write("convex/notes.ts", "export const notes = 1;\n", time);
    await startLogUpdate(tree);
    const log = setField(await read(logPath), "Last updated", time);
    const logged = `${log}${entry("2026-12-16 - working tree")}`;
    await write(logPath, logged);
    assert.deepEqual(await verifyLogUpdate(tree), []);

    await startLogUpdate(tree);
    assert.deepEqual(await verifyLogUpdate(tree), []);
    await write(logPath, `${logged}${entry("2026-12-16 - working tree")}`);
    assert.deepEqual(codes(await verifyLogUpdate(tree)), ["extra_entry"]);

    const later = "2026-12-16T12:00:00Z";
    await write(logPath, logged);
    await write("convex/notes.ts", "export const notes = 2;\n", later);
    await startLogUpdate(tree);
    await write(logPath, setField(logged.replace("Added notes", "Added two notes"), "Last updated", later));
    assert.deepEqual(await verifyLogUpdate(tree), []);
  });
});

test("a partner claim must follow the repository", async () => {
  await withReleaseTree(async (repo) => {
    const { tree, write, commit, read } = repo;
    await write("src/main.js", 'export const routes = ["/privacy", "/terms"];\n');
    const sha = commit("remove Sentry", time).slice(0, 7);
    await startLogUpdate(tree);
    const log = `${setField(await read(logPath), "Last updated", time)}${entry(`2026-12-16 - ${sha}`, "Removed error capture (`src/main.js`).")}`;
    await write(logPath, log);
    assert.deepEqual(codes(await verifyLogUpdate(tree)), ["unproven_partner"]);
    await write(logPath, log.replace("convex, sentry", "convex").replace(/- \*\*Sentry:.*\n/, ""));
    assert.deepEqual(await verifyLogUpdate(tree), []);
  });
});

test("private data may be redacted from an old entry, and only that", async () => {
  await withReleaseTree(async ({ tree, write, commit, read }) => {
    const log = await read(logPath);
    await write(logPath, log.replace("Added the schema", "Mailed jane@example.com about the schema"));
    commit("log with an address", time);
    await startLogUpdate(tree);
    const problems = await verifyLogUpdate(tree);
    assert.deepEqual(codes(problems), ["private_address"]);
    assert.ok(!JSON.stringify(problems).includes("jane"));
    await write(logPath, log.replace("Added the schema", "Mailed [redacted inbox] about the schema"));
    assert.deepEqual(await verifyLogUpdate(tree), []);
  });
});

test("an update may change no other file and no Git state", async () => {
  await withReleaseTree(async ({ tree, write, commit, git, remove }) => {
    await write("notes.txt", "Someone else's draft.\n");
    assert.deepEqual(codes(await verifyLogUpdate(tree)), ["missing_start"]);
    await startLogUpdate(tree);
    assert.deepEqual(await verifyLogUpdate(tree), []);

    await write("README.md", "New.\n");
    await write("index.html", "");
    await remove("notes.txt");
    await write(".env.local", "SAMPLE=1\n");
    const others = (await verifyLogUpdate(tree)).filter(({ code }) => code === "other_file");
    assert.deepEqual(others.map(({ path: file }) => file).sort(), [".env.local", "README.md", "index.html", "notes.txt"]);

    await startLogUpdate(tree);
    git(["add", "README.md"]);
    assert.ok(codes(await verifyLogUpdate(tree)).includes("git_state"));
    await startLogUpdate(tree);
    commit("not allowed", time);
    assert.ok(codes(await verifyLogUpdate(tree)).includes("git_state"));
  });
});
