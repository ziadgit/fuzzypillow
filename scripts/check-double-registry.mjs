import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { policyNumberProblems } from "./policy-scan.mjs";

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
  "createLocalFakeProviderEndpoint",
  "createLocalSignInStandIn",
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
  "createLocalFakeProviderEndpoint",
  "createLocalSignInStandIn",
  "fakeWakeAddress",
  "fakeSignIn",
  registry.fakeSignInClient.clientId,
];
for (const file of productFiles) {
  const contents = await readFile(path.join(root, file), "utf8");
  if (forbiddenImport.test(contents)) fail(`product source imports a test double: ${file}`);
  if (/fake-?(?:wake|sign-?in)/i.test(contents)) {
    fail(`product source names the rehearsal harness: ${file}`);
  }
  // The builder's recorded decisions are an approval record, not configuration.
  if (contents.includes("fix_plan")) fail(`product source refers to the backlog: ${file}`);
}

const scannedFiles = [
  ...productFiles,
  ...(await Promise.all(["scripts", "docs"].map(filesBelow))).flat(),
  "README.md",
].filter((file) => file !== path.join("scripts", "policy-scan.mjs"));
const policyProblems = policyNumberProblems(
  Object.fromEntries(
    await Promise.all(
      scannedFiles.map(async (file) => [
        file.split(path.sep).join("/"),
        await readFile(path.join(root, file), "utf8"),
      ]),
    ),
  ),
);
if (policyProblems.length > 0) fail(policyProblems.join("\n"));

for (const runnerPath of [
  "scripts/import-runner.mjs",
  "scripts/live-import-driver.mjs",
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
