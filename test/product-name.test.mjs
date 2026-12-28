import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (relativePath) =>
  readFile(new URL(relativePath, root), "utf8");
const retiredName = ["bal", "last"].join("");

const listFiles = async (relativeDirectory, suffix) => {
  const directory = new URL(`${relativeDirectory}/`, root);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(relativePath, suffix)));
    } else if (!suffix || entry.name.endsWith(suffix)) {
      files.push(relativePath);
    }
  }
  return files;
};

const countMatches = (contents) =>
  [...contents.matchAll(new RegExp(retiredName, "gi"))].length;

// Infrastructure identifiers that legitimately contain the retired name are
// not product mentions and must not be treated as history violations.
const allowedIdentifiers = [
  `https://github.com/ziadgit/${retiredName}`,
  `ziad-alhussin:${retiredName}`,
];
const countProductMentions = (contents) =>
  countMatches(
    allowedIdentifiers.reduce(
      (text, identifier) => text.split(identifier).join(""),
      contents,
    ),
  );

test("uses fuzzypillow consistently in every shipped runtime surface", async () => {
  const runtimeFiles = [
    "index.html",
    "package.json",
    "package-lock.json",
    "rescript.json",
    "src/theme.css",
    "src/sentry.js",
    ...(await listFiles("src/Rescript", ".res")),
    ...(await listFiles("convex", ".ts")),
  ];

  for (const relativePath of runtimeFiles) {
    const contents = await read(relativePath);
    assert.equal(
      countMatches(contents),
      0,
      `shipped runtime file contains the retired product name: ${relativePath}`,
    );
  }

  const packageJson = JSON.parse(await read("package.json"));
  const packageLock = JSON.parse(await read("package-lock.json"));
  const rescript = JSON.parse(await read("rescript.json"));
  assert.equal(packageJson.name, "fuzzypillow");
  assert.equal(packageLock.name, "fuzzypillow");
  assert.equal(packageLock.packages[""].name, "fuzzypillow");
  assert.equal(rescript.name, "fuzzypillow");

  const html = await read("index.html");
  assert.match(html, /<title>fuzzypillow<\/title>/);
  assert.match(html, /content="fuzzypillow: a slow reading room for the small web\."/);

  const app = await read("src/Rescript/App.res");
  assert.match(app, /setText\("fuzzypillow"\)/);

  const themeBrowser = await read("src/Rescript/ThemeBrowser.res");
  assert.match(themeBrowser, /data-fuzzypillow-theme/);

  const readingRoom = await read("src/Rescript/ReadingRoomUi.res");
  assert.match(readingRoom, /makeChild\("h1", "fuzzypillow"\)/);

  const browserSource = await read("src/Rescript/ConvexReadingRoomSource.res");
  assert.match(browserSource, /FUZZYPILLOW_CONVEX_URL/);

  const themeStyles = await read("src/theme.css");
  assert.match(themeStyles, /\[data-fuzzypillow-theme\]/);

  const reservedTokens = await read("src/Rescript/PresentationNames.res");
  assert.match(reservedTokens, /"fuzzypillow"/);

  const cursorBoundary = await read("convex/publicFeed.ts");
  assert.match(cursorBoundary, /fuzzypillow-public-cursor-v1/);

  const handleBoundary = await read("convex/workosIdentity.ts");
  assert.match(handleBoundary, /fuzzypillow-workos-handle/);

  const registry = await read("test/doubles/registry.mjs");
  assert.match(registry, /FUZZYPILLOW_TEST_DOUBLE_REGISTRY/);
});

test("keeps the retired product name only in recorded history", async () => {
  const listed = spawnSync("git", ["ls-files", "-z"], {
    cwd: new URL(".", root),
    encoding: "utf8",
  });
  if (listed.status !== 0) return;

  const trackedFiles = listed.stdout.split("\0").filter(Boolean);
  // Append-only decision records may keep the retired name, but only on a line
  // that explicitly marks it as history. Pinning an exact count would fail
  // every time a later decision legitimately records the rename.
  const historicalRecords = new Set([
    "DESIGN.md",
    "IDEA.md",
    "PROMPT.md",
    "SPEC_READY",
    "fix_plan.md",
    "progress.txt",
    "specs/PLAN.md",
  ]);
  const historyMarker = /retired|working title|former|rename/i;

  for (const relativePath of trackedFiles) {
    const contents = await read(relativePath);
    if (relativePath === "progress.txt") {
      // The build journal is append-only and chronological: entries written before
      // the rename are history and may name the working title. An entry written
      // on or after the rename day must not.
      const renameDay = "2026-12-27";
      for (const entry of contents.split("\n").filter(Boolean)) {
        const date = /^(\d{4}-\d{2}-\d{2})/.exec(entry)?.[1];
        if (!date || date < renameDay) continue;
        assert.equal(
          countMatches(entry),
          0,
          `build journal entry written after the rename mentions the retired product name: ${entry.slice(0, 80)}`,
        );
      }
      continue;
    }
    if (historicalRecords.has(relativePath)) {
      const lines = contents.split("\n");
      for (const [index, line] of lines.entries()) {
        if (countProductMentions(line) === 0) continue;
        assert.match(
          line,
          historyMarker,
          `recorded history mentions the retired product name without marking it as history: ${relativePath}:${index + 1}`,
        );
      }
      continue;
    }
    if (relativePath === "hackathon.md") {
      // The public repository was renamed to match the product, so the log
      // points at the current name and must contain no retired name at all.
      const currentRepo = "https://github.com/ziadgit/fuzzypillow";
      assert.ok(
        contents.includes(currentRepo),
        "the public log must name the current repository URL",
      );
      assert.equal(
        countMatches(contents),
        0,
        "the public log must not contain the retired product name",
      );
      continue;
    }
    assert.equal(
      countMatches(contents),
      0,
      `tracked file contains the retired product name outside recorded history: ${relativePath}`,
    );
  }
});

test("uses fuzzypillow in the public log header without rewriting log history", async () => {
  const contents = await read("hackathon.md");
  assert.match(contents, /^- \*\*Project:\*\* fuzzypillow$/m);
  assert.match(contents, /^## Log$/m);
  assert.match(contents, /^### 2026-12-23 - 652ac35$/m);
});
