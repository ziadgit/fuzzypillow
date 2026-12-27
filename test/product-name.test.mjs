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

test("uses fuzzypillow consistently in every shipped runtime surface", async () => {
  const runtimeFiles = [
    "index.html",
    "package.json",
    "package-lock.json",
    "rescript.json",
    "src/theme.css",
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

  const reservedTokens = await read("convex/communityModel.ts");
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
  const historicalCounts = new Map([
    ["DESIGN.md", 1],
    ["IDEA.md", 2],
    ["PROMPT.md", 1],
    ["SPEC_READY", 1],
    ["fix_plan.md", 1],
    ["progress.txt", 1],
    ["specs/PLAN.md", 1],
  ]);

  for (const relativePath of trackedFiles) {
    const contents = await read(relativePath);
    const historicalCount = historicalCounts.get(relativePath);
    if (historicalCount !== undefined) {
      assert.equal(
        countMatches(contents),
        historicalCount,
        `historical product-name record changed unexpectedly: ${relativePath}`,
      );
      continue;
    }
    if (relativePath === "hackathon.md") {
      const expectedRepo = `https://github.com/ziadgit/${retiredName}`;
      assert.match(contents, new RegExp(expectedRepo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(countMatches(contents), 1);
      assert.equal(
        contents.replace(expectedRepo, "").match(new RegExp(retiredName, "gi"))?.length ?? 0,
        0,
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
