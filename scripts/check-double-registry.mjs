import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  throw new Error(message);
};
const filesBelow = async (directory) => {
  let found = [];
  try {
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) found = found.concat(await filesBelow(relative));
      else found.push(relative);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return found;
};

await access(path.join(root, "test/doubles/index.mjs"));
const registry = await import(pathToFileURL(path.join(root, "test/doubles/index.mjs")).href);
const expectedExports = [
  "assertCounterCounts",
  "clearExpectedCounterCounts",
  "createDisplayHandle",
  "createFakeClock",
  "createFakeIdentityResolver",
  "createFakeWorkOsGateway",
  "createFakeTickDriver",
  "createInjectedPolicy",
  "createLedgerSpy",
  "createScriptedModelProvider",
  "createSyntheticArticleFixture",
  "expectCounterCounts",
  "getCounters",
  "recordMeteredRequest",
  "recordModelCall",
  "recordSourceFetch",
  "resetCounters",
];
for (const name of expectedExports) {
  if (typeof registry[name] !== "function") fail(`missing canonical test-double export ${name}`);
}

const productFiles = (await Promise.all(["convex", "src"].map(filesBelow))).flat().filter((file) =>
  /\.(?:ts|tsx|js|mjs|res)$/.test(file),
);
const forbiddenImport = /(?:test\/doubles|\.\.\/doubles\b)/;
const bundleMarkers = [
  registry.TEST_DOUBLE_REGISTRY_SENTINEL,
  "createFakeIdentityResolver",
  "createScriptedModelProvider",
];
for (const file of productFiles) {
  const contents = await readFile(path.join(root, file), "utf8");
  if (forbiddenImport.test(contents)) fail(`product source imports a test double: ${file}`);
  for (const [index, line] of contents.split("\n").entries()) {
    if (
      /(?:cooldown|action[_ -]?cap|abuse|spend|provider.?price|turn.?limit|budget)/i.test(line) &&
      /(?<![A-Za-z_])\d+(?:\.\d+)?(?![A-Za-z_])/.test(line)
    ) {
      fail(`numeric policy default found in product source ${file}:${index + 1}`);
    }
  }
}

for (const runnerPath of [
  "scripts/import-runner.mjs",
  "scripts/starter-runner.mjs",
]) {
  const runnerSource = await readFile(path.join(root, runnerPath), "utf8");
  if (forbiddenImport.test(runnerSource)) {
    fail(`local runner imports a test double: ${runnerPath}`);
  }
  if (
    /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from\s+["']node:https?/.test(
      runnerSource,
    )
  ) {
    fail(`local runner must not contain network primitives: ${runnerPath}`);
  }
}

const artifactFiles = (await Promise.all(["dist", ".artifacts/convex"].map(filesBelow))).flat();
for (const file of artifactFiles) {
  const contents = await readFile(path.join(root, file), "utf8");
  for (const marker of bundleMarkers) {
    if (contents.includes(marker)) fail(`test-double marker ${marker} found in product artifact ${file}`);
  }
}

const doubleSource = await readFile(path.join(root, "test/doubles/registry.mjs"), "utf8");
if (/\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|from\s+["']node:https?/.test(doubleSource)) {
  fail("shared test doubles must not contain network primitives");
}

console.log(
  `double registry verified: ${expectedExports.length} canonical exports, ${productFiles.length} product sources clean, ${artifactFiles.length} artifact(s) clean`,
);
